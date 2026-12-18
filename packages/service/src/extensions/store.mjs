// The Controller store's private files: JSON records that only the service account can read,
// written whole and durably so a crash leaves either the old or the new record.
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";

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
