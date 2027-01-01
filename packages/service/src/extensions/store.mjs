// The Controller store's private files: JSON records that only the service account can read,
// written whole and durably so a crash leaves either the old or the new record.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const ACTIVE_LOCKS = new Set();
const WAIT_SAB = new Int32Array(new SharedArrayBuffer(4));

const HAS_FLOCK = (() => {
  if (process.platform !== "linux") return false;
  try {
    return spawnSync("flock", ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
})();

function killGroupQuiet(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

/**
 * Acquires kernel-enforced exclusive `flock(2)` locks on `flockPath` (ownership) and `probePath`
 * (status observation). Neither file is unlinked so all processes and containers sharing a mounted
 * volume contend on the same inodes.
 *
 * Separating the ownership lock (`flockPath`) from the observation lock (`probePath`) ensures that
 * non-blocking status probes (`isStoreLockHeld`, which take a shared lock on `probePath`) can
 * never cause a sole owner's non-blocking ownership acquisition on `flockPath` to fail. Once the
 * owner holds `flockPath`, it waits briefly for any transient shared status probe on `probePath`
 * to finish, then holds both locks in a tiny child blocked on our stdin pipe: closing or killing
 * it releases synchronously in `release()`, and abrupt process or container death closes the pipe
 * and all FDs in the kernel, releasing both locks automatically.
 */
function acquireKernelFlock(flockPath, probePath) {
  for (const path of [flockPath, probePath]) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR, 0o600);
    closeSync(fd);
  }
  const statusFile = `${flockPath}.${process.pid}.${randomUUID()}.status`;
  const holder = spawn(
    "sh",
    [
      "-c",
      'flock -n -E 75 "$1" flock "$2" sh -c \'printf OK > "$1.tmp" && mv "$1.tmp" "$1"; exec cat\' _ "$3"; rc=$?; if [ "$rc" -eq 75 ]; then printf BUSY > "$3.tmp" && mv "$3.tmp" "$3"; elif [ "$rc" -ne 0 ]; then printf ERROR > "$3.tmp" && mv "$3.tmp" "$3"; fi',
      "_",
      flockPath,
      probePath,
      statusFile,
    ],
    {
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
    },
  );
  holder.stdin?.on("error", () => {});
  holder.unref();

  let status = null;
  const deadline = Date.now() + 5_000;
  try {
    while (Date.now() < deadline) {
      if (existsSync(statusFile)) {
        status = readFileSync(statusFile, "utf8").trim();
        break;
      }
      Atomics.wait(WAIT_SAB, 0, 0, 5);
    }
  } finally {
    rmSync(statusFile, { force: true });
    rmSync(`${statusFile}.tmp`, { force: true });
  }

  if (status !== "OK") {
    killGroupQuiet(holder.pid);
    try {
      holder.stdin?.destroy();
    } catch {}
    if (status === "BUSY") return null;
    throw new Error(`Timed out acquiring kernel flock on ${flockPath}.`);
  }

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      killGroupQuiet(holder.pid);
      try {
        holder.stdin?.destroy();
      } catch {}
      // Confirm kernel release synchronously before returning so immediate re-acquisition succeeds.
      for (let i = 0; i < 40; i += 1) {
        const ownerFree = spawnSync("flock", ["-n", flockPath, "true"], { stdio: "ignore" }).status === 0;
        const probeFree = spawnSync("flock", ["-s", "-n", probePath, "true"], { stdio: "ignore" }).status === 0;
        if (ownerFree && probeFree) break;
        Atomics.wait(WAIT_SAB, 0, 0, 5);
      }
    },
  };
}

/**
 * Reports whether `dir/filename` is currently held by a live owner (across processes and containers
 * sharing the same volume on Linux via `flock(2)`). Uses a shared probe on the companion status
 * lock file so status readers never collide with each other or block a sole owner's acquisition.
 */
export function isStoreLockHeld(dir, filename = "controller.lock") {
  const lockPath = join(resolve(dir), filename);
  if (ACTIVE_LOCKS.has(lockPath)) return true;
  if (HAS_FLOCK) {
    const probePath = `${lockPath}.status.flock`;
    if (!existsSync(probePath)) return false;
    try {
      return spawnSync("flock", ["-s", "-n", probePath, "true"], { stdio: "ignore" }).status !== 0;
    } catch {
      return false;
    }
  }
  const existing = readLockPayload(lockPath);
  return Boolean(existing && existing !== "missing" && isLockHolderAlive(existing));
}

/** Reads Linux `/proc/<pid>/stat` state and start-time tick (field 22), or null if unavailable. */
export function readLinuxProcStat(pid) {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return null;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/u);
    // After `)` the fields start at field 3 (state), so field 22 (starttime) is index 19.
    return { state: fields[0] ?? null, startTime: fields[19] ?? null };
  } catch {
    return null;
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error?.code === "EPERM";
  }
  const proc = readLinuxProcStat(pid);
  if (proc && (proc.state === "Z" || proc.state === "X")) return false;
  return true;
}

/**
 * Checks whether the exact process described by a lock payload is still alive in this container/host.
 * Guards against Linux PID reuse and container rebuilds where a new container starts from PID 1
 * while mounting a persistent volume containing an ungracefully abandoned lock file.
 */
export function isLockHolderAlive(payload) {
  if (!payload || typeof payload !== "object" || !Number.isInteger(payload.pid)) return false;
  if (typeof payload.hostname === "string" && payload.hostname !== osHostname()) return false;
  if (!isProcessAlive(payload.pid)) return false;
  if (typeof payload.startTime === "string") {
    const proc = readLinuxProcStat(payload.pid);
    if (proc?.startTime && proc.startTime !== payload.startTime) return false;
  }
  return true;
}

export function localLockIdentity(lockId) {
  const proc = readLinuxProcStat(process.pid);
  return {
    pid: process.pid,
    lockId,
    hostname: osHostname(),
    ...(proc?.startTime ? { startTime: proc.startTime } : {}),
    acquiredAt: new Date().toISOString(),
  };
}

function writeTempLockPayload(folder, prefix, payload) {
  const tempPath = join(folder, `${prefix}.${process.pid}.${randomUUID()}.tmp`);
  const fd = openSync(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(payload)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return tempPath;
}

function readLockPayload(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && Number.isInteger(parsed.pid) && typeof parsed.lockId === "string") {
      return parsed;
    }
    return null;
  } catch (error) {
    if (error?.code === "ENOENT") return "missing";
    return null;
  }
}

/**
 * Acquires an exclusive lock on a Controller store directory (`controller.lock`), enforcing
 * single-Controller ownership both within one Node.js process and across simultaneous OS processes.
 *
 * Writes the full PID/lockId payload to a private temporary file and syncs it BEFORE publishing
 * via atomic `linkSync`, so no competing process can ever observe an empty or half-written lock
 * file. Stale-lock reclamation for dead PIDs is serialized through an atomic `.reclaim` gate and
 * re-checks the lock payload inside that gate so a live lock can never be unlinked.
 */
export function acquireStoreLock(dir, filename = "controller.lock") {
  const folder = privateDirectory(resolve(dir));
  const lockPath = join(folder, filename);
  const reclaimPath = `${lockPath}.reclaim`;
  const lockId = randomUUID();

  if (ACTIVE_LOCKS.has(lockPath)) {
    throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
  }

  if (HAS_FLOCK) {
    const checkReclaimGate = () => {
      const reclaimHolder = readLockPayload(reclaimPath);
      if (reclaimHolder !== "missing") {
        if (reclaimHolder !== null && isLockHolderAlive(reclaimHolder)) {
          throw new Error(`Controller store ${folder} is already locked (recovery in progress by PID ${reclaimHolder.pid}).`);
        }
        throw new Error(
          `Controller store ${folder} is already locked by an abandoned recovery gate (${reclaimPath}); verify no Controller is running and remove the stale lock files before restarting.`,
        );
      }
    };

    checkReclaimGate();
    const kernelLock = acquireKernelFlock(`${lockPath}.flock`, `${lockPath}.status.flock`);
    if (!kernelLock) {
      const existing = readLockPayload(lockPath);
      const pidNote = existing && existing !== "missing" ? ` (PID ${existing.pid})` : "";
      throw new Error(`Controller store ${folder} is already locked by another running instance${pidNote}.`);
    }

    try {
      checkReclaimGate();
      const existing = readLockPayload(lockPath);
      if (existing === null) {
        throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
      }
      const tempPath = writeTempLockPayload(folder, filename, localLockIdentity(lockId));
      try {
        renameSync(tempPath, lockPath);
      } catch (renameErr) {
        try {
          unlinkSync(tempPath);
        } catch {}
        throw renameErr;
      }
      ACTIVE_LOCKS.add(lockPath);
    } catch (error) {
      kernelLock.release();
      throw error;
    }

    let released = false;
    return {
      path: lockPath,
      release() {
        if (released) return;
        released = true;
        ACTIVE_LOCKS.delete(lockPath);
        try {
          const current = readLockPayload(lockPath);
          if (current && current !== "missing" && current.lockId === lockId) unlinkSync(lockPath);
        } catch {}
        kernelLock.release();
      },
    };
  }

  const tempPath = writeTempLockPayload(folder, filename, localLockIdentity(lockId));

  const tryPublish = () => {
    if (ACTIVE_LOCKS.has(lockPath)) {
      throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
    }
    linkSync(tempPath, lockPath);
    ACTIVE_LOCKS.add(lockPath);
  };

  try {
    try {
      tryPublish();
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (ACTIVE_LOCKS.has(lockPath)) {
        throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
      }
      const existing = readLockPayload(lockPath);
      if (existing === null) {
        // Never unlink an unreadable/unrecognized lock file as stale.
        throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
      }
      if (existing !== "missing" && isLockHolderAlive(existing)) {
        throw new Error(`Controller store ${folder} is already locked by running Controller PID ${existing.pid}.`);
      }

      // Serialize stale-lock reclamation through an atomic reclaim gate so two simultaneous
      // recoverers can never unlink each other's newly published live lock. Never auto-unlink
      // an existing reclaim gate during concurrent acquisition: fail closed if an abandoned
      // gate is present so no two processes can race past it.
      const reclaimId = randomUUID();
      const reclaimTemp = writeTempLockPayload(folder, `${filename}.reclaim`, localLockIdentity(reclaimId));
      let holdsReclaim = false;
      try {
        try {
          linkSync(reclaimTemp, reclaimPath);
          holdsReclaim = true;
        } catch (reclaimErr) {
          if (reclaimErr?.code !== "EEXIST") throw reclaimErr;
          const reclaimHolder = readLockPayload(reclaimPath);
          if (reclaimHolder !== null && reclaimHolder !== "missing" && isLockHolderAlive(reclaimHolder)) {
            throw new Error(`Controller store ${folder} is already locked (recovery in progress by PID ${reclaimHolder.pid}).`);
          }
          throw new Error(
            `Controller store ${folder} is already locked by an abandoned recovery gate (${reclaimPath}); verify no Controller is running and remove the stale lock files before restarting.`,
          );
        }

        // Re-check inside the reclaim gate before unlinking `controller.lock`.
        const rechecked = readLockPayload(lockPath);
        if (rechecked === null) {
          throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
        }
        if (rechecked !== "missing") {
          if (isLockHolderAlive(rechecked)) {
            throw new Error(`Controller store ${folder} is already locked by running Controller PID ${rechecked.pid}.`);
          }
          try {
            unlinkSync(lockPath);
          } catch (uErr) {
            if (uErr?.code !== "ENOENT") throw uErr;
          }
        }

        try {
          tryPublish();
        } catch (retryErr) {
          if (retryErr?.code === "EEXIST") {
            throw new Error(`Controller store ${folder} is already locked by another running Controller instance.`);
          }
          throw retryErr;
        }
      } finally {
        try {
          unlinkSync(reclaimTemp);
        } catch {}
        if (holdsReclaim) {
          try {
            const current = readLockPayload(reclaimPath);
            if (current && current !== "missing" && current.lockId === reclaimId) unlinkSync(reclaimPath);
          } catch {}
        }
      }
    }
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {}
  }

  let released = false;
  return {
    path: lockPath,
    release() {
      if (released) return;
      released = true;
      ACTIVE_LOCKS.delete(lockPath);
      try {
        const current = readLockPayload(lockPath);
        if (current && current !== "missing" && current.lockId === lockId) unlinkSync(lockPath);
      } catch {}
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

/** What a private JSON record holds as a file. */
export const recordText = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Replaces a private JSON record. */
export function writeRecord(file, value) {
  writePrivateFile(file, recordText(value));
}

/** What memory holds goes back to what was stored, with every object that something else refers to still the same one. */
function putBack(value, was) {
  if (isDeepStrictEqual(value, was)) return value;
  const fits = value !== null && was !== null && typeof value === "object" && typeof was === "object" && Array.isArray(value) === Array.isArray(was) && !Object.isFrozen(value);
  if (!fits) return was;
  if (Array.isArray(value)) value.length = Math.min(value.length, was.length);
  else for (const key of Object.keys(value)) if (!Object.hasOwn(was, key)) delete value[key];
  for (const key of Object.keys(was)) value[key] = putBack(value[key], was[key]);
  return value;
}

/**
 * A record that is changed in memory and then saved. When the write fails, memory goes back to what was stored
 * last before the caller hears of it. So both always agree, and the same change can be made again.
 * `keep` says that something else stored what memory holds now, and `undo` takes back what was not saved.
 */
export function heldRecord(file, value) {
  let stored = recordText(value);
  const undo = () => void putBack(value, JSON.parse(stored));
  return {
    undo,
    save() {
      const text = recordText(value);
      try {
        writePrivateFile(file, text);
      } catch (error) {
        undo();
        throw error;
      }
      stored = text;
    },
    keep() {
      stored = recordText(value);
    },
  };
}

/** Writes one part of a change, and then lets it hold in memory as well. */
export function savePart({ file, content, done }) {
  writeRecord(file, content);
  done();
}

/** The files that took nothing at the last attempt. */
const failing = new Set();

/** Logs why something failed. A file that takes nothing is named once, and again after a write to it has worked. */
export function logFailure(log, event, error, fields = {}) {
  if (!error.repeated) log(event, { ...fields, message: error.message });
}

/** Replaces a private file: writes a new one with mode 600, syncs it, then renames it over the old one. */
export function writePrivateFile(file, data) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
    failing.delete(file);
  } catch (error) {
    // Every retry on a full disk would leave another one.
    rmSync(temporary, { force: true });
    error.repeated = failing.has(file);
    failing.add(file);
    throw error;
  }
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
