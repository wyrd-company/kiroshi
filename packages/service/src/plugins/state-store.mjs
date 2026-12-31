// What each plugin keeps for a thread, for the team and for a person on this Controller. A value belongs
// to the owner that the plugin named when it wrote it, and is found through that owner alone. Its revision
// rises by one with each write, so that a write can name the value it was made from.
import { join } from "node:path";

import { readRecord, writeRecord } from "../extensions/store.mjs";

export const PLUGIN_STATE_FILE = "plugin-state.json";

/** Where the file keeps an owner's plugins. Kiroshi 0.6 knew `users` alone, and their data stays where it is. */
function pathOf({ team, thread, userId }) {
  if (team) return ["team"];
  return thread ? ["threads", thread.environmentId, thread.threadId] : ["users", userId];
}

/** Where the file keeps the revision of what is at `path`. Kiroshi 0.6 wrote none, and what it left is at revision 1. */
const revisionOf = (path) => ["revisions", ...path];

const member = (object, name) => (object !== undefined && Object.hasOwn(object, name) ? object[name] : undefined);

/** `object` with the value at `path` replaced. Every name is the object's own member, also one like `__proto__`. */
function withValue(object = {}, [name, ...rest], value) {
  return Object.fromEntries([...Object.entries(object), [name, rest.length === 0 ? value : withValue(member(object, name), rest, value)]]);
}

/** A `scope` is `{ thread }`, `{ team: true }` or `{ userId }`, as the Controller resolved it from the call. */
export function createStateStore({ dir }) {
  const file = join(dir, PLUGIN_STATE_FILE);
  let stored = readRecord(file, {});

  const read = (path) => {
    const values = path.slice(0, -1).reduce(member, stored);
    const key = path.at(-1);
    if (values === undefined || !Object.hasOwn(values, key)) return { key, exists: false, revision: null, value: null };
    return { key, exists: true, revision: revisionOf(path).reduce(member, stored) ?? 1, value: values[key] };
  };

  return {
    /** A value as the contract's `StateReadResult`. */
    read: (scope, pluginId, key) => read([...pathOf(scope), pluginId, key]),

    /**
     * Saves a value, and keeps it only once it is on disk, or answers what is there when that is not at
     * `expectedRevision`, which is null for a key that must not exist. Without one it saves in any case.
     */
    write(scope, pluginId, key, value, expectedRevision) {
      const path = [...pathOf(scope), pluginId, key];
      const current = read(path);
      if (expectedRevision !== undefined && expectedRevision !== current.revision) return { written: false, current };
      const revision = (current.revision ?? 0) + 1;
      const next = withValue(withValue(stored, path, value), revisionOf(path), revision);
      writeRecord(file, next);
      stored = next;
      return { key, written: true, revision };
    },
  };
}
