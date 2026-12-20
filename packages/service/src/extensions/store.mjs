// The Controller store's private files: JSON records that only the service account can read,
// written whole and durably so a crash leaves either the old or the new record.
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ACTIVE_LOCKS = new Set();

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Acquires an exclusive lock on a Controller store directory (`controller.lock`), enforcing
 * single-Controller ownership both within one Node.js process and across OS processes. Reclaims
 * stale lock files left by dead processes (e.g. after SIGKILL). Hold the returned handle until
 * shutdown and call `release()`.
 */
export function acquireStoreLock(dir, filename = "controller.lock") {
  const folder = privateDirectory(resolve(dir));
  const lockPath = join(folder, filename);
  const lockId = randomUUID();

  const tryCreate = () => {
    if (ACTIVE_LOCKS.has(lockPath)) {
      throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
    }
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ pid: process.pid, lockId, acquiredAt: new Date().toISOString() })}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    ACTIVE_LOCKS.add(lockPath);
  };

  try {
    tryCreate();
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    if (ACTIVE_LOCKS.has(lockPath)) {
      throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
    }
    let existing = null;
    try {
      existing = JSON.parse(readFileSync(lockPath, "utf8"));
    } catch {}
    if (existing && isProcessAlive(existing.pid)) {
      throw new Error(`Controller store ${folder} is already locked by running Controller PID ${existing.pid}.`);
    }
    // Stale lock from a crashed process: remove and retry exclusively once.
    try {
      unlinkSync(lockPath);
    } catch (unlinkErr) {
      if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
    }
    try {
      tryCreate();
    } catch (retryError) {
      if (retryError?.code === "EEXIST") {
        throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
      }
      throw retryError;
    }
  }

  let released = false;
  return {
    path: lockPath,
    release() {
      if (released) return;
      released = true;
      ACTIVE_LOCKS.delete(lockPath);
      try {
        const current = JSON.parse(readFileSync(lockPath, "utf8"));
        if (current?.lockId === lockId) unlinkSync(lockPath);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          try {
            unlinkSync(lockPath);
          } catch {}
        }
      }
    },
  };
}

/** Creates a folder only the service account can open, and restricts it if it exists. */
export function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** Throws when another account can read or write the file. */
export function checkPrivate(file) {
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) throw new Error(`${file} is readable by other accounts (mode ${mode.toString(8)}). Run chmod 600 on it.`);
}

/** Reads a private JSON record, or returns `fallback` when it does not exist. */
export function readRecord(file, fallback) {
  let text;
  try {
    checkPrivate(file);
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
  return JSON.parse(text);
}

/** Replaces a private JSON record: writes a new file with mode 600, syncs it, then renames it over the old one. */
export function writeRecord(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, file);
  const folder = openSync(dirname(file), "r");
  try {
    fsyncSync(folder);
  } finally {
    closeSync(folder);
  }
}

/** Deletes a file and confirms it is gone. */
export function deleteRecord(file) {
  rmSync(file, { force: true });
  try {
    statSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error(`${file} is still present after deletion.`);
}
