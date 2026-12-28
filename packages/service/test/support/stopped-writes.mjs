// Stops a Controller in the middle of a change: from one durable write on, every later one fails,
// so its store is left as a process that ended there leaves it.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

/** Lets `count` durable writes through and refuses the rest until `restore()`. A write is a rename into place, or the removal of `removed`. With `before`, the write of that name is refused as well, and with `once` it is the only one. With `undone`, that write is made and fails all the same, as when the disk does not confirm it, and so many more pass before the rest is refused. The worker host's journal is not counted, because checking a plugin's code writes it before the change begins. */
export function stopWritesAfter(count, { removed = [], before = null, once = false, undone = null } = {}) {
  const { renameSync, rmSync } = fs;
  const passed = [];
  let stopped = null;
  let left = undone;
  const step = (path) => {
    if (basename(path) === "worker-journal.json") return;
    if (once && stopped !== null) return;
    if (stopped !== null && left > 0) {
      left -= 1;
      return;
    }
    if (stopped === null && passed.length < count && basename(path) !== before) return void passed.push(basename(path));
    stopped ??= basename(path);
    throw new Error(`The Controller stopped before ${basename(path)}.`);
  };
  fs.renameSync = (from, to) => {
    if (undone !== null && stopped === null && basename(to) === before) renameSync(from, to);
    step(to);
    renameSync(from, to);
  };
  fs.rmSync = (path, options) => {
    if (removed.includes(basename(path))) step(`removal of ${basename(path)}`);
    rmSync(path, options);
  };
  syncBuiltinESMExports();
  return {
    passed,
    /** The write it stopped before, or null when all of them passed. */
    stopped: () => stopped,
    restore() {
      Object.assign(fs, { renameSync, rmSync });
      syncBuiltinESMExports();
    },
  };
}
