// Data one plugin's users share on this Controller. Each entry has its own revision, and a change
// names the revision it was made from, so nobody overwrites or deletes a change they have not seen.
import { join } from "node:path";

import { readRecord, writeRecord } from "../extensions/store.mjs";

export const SHARED_STATE_FILE = "plugin-shared-state.json";
export const MAX_SHARED_PLUGIN_BYTES = 4 * 1024 * 1024;
/** Leaves a page room for its envelope within a worker's 256 KB message. */
const MAX_PAGE_BYTES = 192 * 1024;

const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

export function createSharedStore({ dir, clock = Date.now, maxPluginBytes = MAX_SHARED_PLUGIN_BYTES }) {
  const file = join(dir, SHARED_STATE_FILE);
  // Maps, because keys are the plugin's own and can be names an object inherits.
  const plugins = new Map(
    Object.entries(readRecord(file, { plugins: {} }).plugins).map(([pluginId, { revision, entries }]) => [
      pluginId,
      { revision, entries: new Map(entries.map((entry) => [entry.key, entry])) },
    ]),
  );

  const entryOf = (pluginId, key) => plugins.get(pluginId)?.entries.get(key) ?? null;

  /** Saves the plugin's data with one change applied, and keeps the change only once it is on disk. */
  function commit(pluginId, next) {
    const saved = [...plugins].filter(([id]) => id !== pluginId);
    saved.push([pluginId, next]);
    writeRecord(file, {
      plugins: Object.fromEntries(saved.map(([id, { revision, entries }]) => [id, { revision, entries: [...entries.values()] }])),
    });
    plugins.set(pluginId, next);
  }

  return {
    read: entryOf,

    /** One page of entries in key order, sized as `present` shows them. `next` is the `after` of the following page. */
    list(pluginId, { prefix = "", after = "" }, present = (entry) => entry) {
      const keys = [...(plugins.get(pluginId)?.entries.keys() ?? [])].filter((key) => key.startsWith(prefix) && key > after).sort();
      const entries = [];
      let bytes = 0;
      for (const key of keys) {
        const entry = present(entryOf(pluginId, key));
        bytes += bytesOf(entry) + 1; // The comma between entries.
        if (entries.length > 0 && bytes > MAX_PAGE_BYTES) return { entries, next: entries.at(-1).key };
        entries.push(entry);
      }
      return { entries, next: null };
    },

    /** Saves a value, or answers `conflict` when the entry is not at `expectedRevision`, or `full`. */
    write(pluginId, { key, value, expectedRevision, userId }) {
      const current = entryOf(pluginId, key);
      if ((current?.revision ?? null) !== expectedRevision) return { outcome: "conflict", current };
      const plugin = plugins.get(pluginId) ?? { revision: 0, entries: new Map() };
      const revision = plugin.revision + 1;
      const entry = { key, value, revision, updatedAt: new Date(clock()).toISOString(), userId };
      const entries = new Map(plugin.entries).set(key, entry);
      let bytes = 0;
      for (const each of entries.values()) bytes += bytesOf(each);
      // A change that shrinks an entry is always allowed, so a full plugin can be tidied.
      if (bytes > maxPluginBytes && (current === null || bytesOf(entry) > bytesOf(current))) return { outcome: "full" };
      commit(pluginId, { revision, entries });
      return { outcome: "written", entry };
    },

    /** Deletes an entry for good, or answers `conflict` when it is not at `expectedRevision`. */
    delete(pluginId, { key, expectedRevision }) {
      const current = entryOf(pluginId, key);
      if (current?.revision !== expectedRevision) return { outcome: "conflict", current };
      const plugin = plugins.get(pluginId);
      const entries = new Map(plugin.entries);
      entries.delete(key);
      // The plugin's revision stays, so a key created again never matches a revision read before.
      commit(pluginId, { revision: plugin.revision, entries });
      return { outcome: "deleted" };
    },
  };
}
