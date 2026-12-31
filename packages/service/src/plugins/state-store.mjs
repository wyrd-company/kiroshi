// What each plugin keeps for a thread, for the team and for a person on this Controller. A value belongs
// to the owner that the plugin named when it wrote it, and is found through that owner alone.
import { join } from "node:path";

import { readRecord, writeRecord } from "../extensions/store.mjs";

export const PLUGIN_STATE_FILE = "plugin-state.json";

/** Where the file keeps an owner's plugins. Kiroshi 0.6 knew `users` alone, and their data stays where it is. */
function pathOf({ team, thread, userId }) {
  if (team) return ["team"];
  return thread ? ["threads", thread.environmentId, thread.threadId] : ["users", userId];
}

const member = (object, name) => (object !== undefined && Object.hasOwn(object, name) ? object[name] : undefined);

/** `object` with the value at `path` replaced. Every name is the object's own member, also one like `__proto__`. */
function withValue(object = {}, [name, ...rest], value) {
  return Object.fromEntries([...Object.entries(object), [name, rest.length === 0 ? value : withValue(member(object, name), rest, value)]]);
}

/** A `scope` is `{ thread }`, `{ team: true }` or `{ userId }`, as the Controller resolved it from the call. */
export function createStateStore({ dir }) {
  const file = join(dir, PLUGIN_STATE_FILE);
  let stored = readRecord(file, {});

  return {
    read(scope, pluginId, key) {
      const values = [...pathOf(scope), pluginId].reduce(member, stored);
      const exists = values !== undefined && Object.hasOwn(values, key);
      return { exists, value: exists ? values[key] : null };
    },

    /** Saves a value, and keeps it only once it is on disk. */
    write(scope, pluginId, key, value) {
      const next = withValue(stored, [...pathOf(scope), pluginId, key], value);
      writeRecord(file, next);
      stored = next;
    },
  };
}
