// Newer versions of the installed plugins: the Controller looks for each at the source it came from,
// and keeps what it found in memory. A plugin from a folder or from another registry has no source
// to look at.
import { comparePackageVersions, isApiValue, isSameRelease } from "@wyrd-company/kiroshi-service-contract";

import { PackageSourceError, sourceOf } from "../plugins/sources.mjs";
import { StoredSecretError } from "./stored-secrets.mjs";

/** How often the Controller looks by itself. */
const LOOK_EVERY_MS = 6 * 60 * 60 * 1000;
/** For how long a look at a package is recent enough for an owner who reads the installed plugins. */
const RECENT_MS = 15 * 60 * 1000;

/** `catalogOf` gives what lists a source, or undefined for one that an owner removed. `changed` is called with the ID of a plugin whose update was found or is gone. */
export function createPluginUpdates({ plugins, catalogOf, changed, clock = Date.now, log = () => {} }) {
  /** The `latest` version of each package, by its source and name, and when the Controller looked last. */
  const looked = new Map();
  let looking = null;
  let timer = null;
  /** When each source takes requests again after it refused one for being too many. Nothing asks it before. */
  const resumesAt = new Map();

  /** Where an installed plugin came from, while the Controller still looks there: the source, what lists it, and the package. */
  function originOf({ pinned: { source: descriptor } }) {
    const source = sourceOf(descriptor);
    const catalog = source && catalogOf(source);
    return catalog && { source, catalog, packageName: descriptor.packageName, key: `${source} ${descriptor.packageName}` };
  }

  /** The newer version of an installed plugin that this Kiroshi can install, or null when none is known. */
  function updateOf(plugin) {
    const latest = looked.get(originOf(plugin)?.key)?.latest;
    if (!latest || latest.requiresNewerKiroshi) return null;
    return comparePackageVersions(latest.version, plugin.version) > 0 && !isSameRelease(latest.version, plugin.version)
      ? { version: latest.version, publishedAt: latest.publishedAt }
      : null;
  }

  /** A newer version of an installed plugin that requires a newer Kiroshi, or null when none is known. */
  function incompatibleUpdateOf(plugin) {
    const latest = looked.get(originOf(plugin)?.key)?.latest;
    if (!latest?.requiresNewerKiroshi) return null;
    if (latest.pluginId && latest.pluginId !== plugin.pluginId) return null;
    return comparePackageVersions(latest.version, plugin.version) > 0 && !isSameRelease(latest.version, plugin.version)
      ? { version: latest.version, publishedAt: latest.publishedAt }
      : null;
  }

  async function lookAt(pluginId, { source, catalog, packageName, key }, began) {
    const known = looked.get(key)?.latest;
    looked.set(key, { at: clock(), latest: known });
    const currentVersion = plugins.getInstalledPlugin(pluginId)?.version;
    let latest;
    try {
      latest = await catalog.latest(packageName, { currentVersion });
    } catch (error) {
      // What was known stays when the source does not answer, or its token cannot be read.
      if (!(error instanceof PackageSourceError || error instanceof StoredSecretError)) throw error;
      log("plugin-update-look-failed", { pluginId, reason: error.code });
      // Without a time from the source it is the next of the regular looks, counted from the start of this one.
      if (error.retryAfterMs !== undefined) resumesAt.set(source, error.retryAfterMs === null ? began + LOOK_EVERY_MS : clock() + error.retryAfterMs);
      return;
    }
    const before = plugins.getInstalledPlugin(pluginId);
    const wasUpdate = before && updateOf(before);
    const wasIncompatible = before && incompatibleUpdateOf(before);
    const base = latest && { version: latest.version, publishedAt: latest.publishedAt };
    const next = base && isApiValue("PluginUpdate", base)
      ? { ...base, ...(latest.requiresNewerKiroshi && { requiresNewerKiroshi: true, ...(latest.pluginId && { pluginId: latest.pluginId }) }) }
      : undefined;
    looked.set(key, { at: clock(), latest: next });
    if (before && (wasUpdate?.version !== updateOf(before)?.version || wasIncompatible?.version !== incompatibleUpdateOf(before)?.version)) changed(pluginId);
  }

  /** Looks for a newer version of each plugin that was not looked at within `recentMs`, one after another, because npm refuses a burst. Once a source refuses, its other plugins wait until it takes requests again. */
  function look(recentMs = 0) {
    looking ??= (async () => {
      const began = clock();
      for (const plugin of plugins.listInstalledPlugins()) {
        const origin = originOf(plugin);
        if (!origin || clock() < (resumesAt.get(origin.source) ?? -Infinity)) continue;
        if (clock() - (looked.get(origin.key)?.at ?? -Infinity) >= recentMs) await lookAt(plugin.pluginId, origin, began);
      }
    })()
      .catch((error) => log("plugin-update-look-failed", { message: error.message }))
      .finally(() => (looking = null));
    return looking;
  }

  return {
    updateOf,
    incompatibleUpdateOf,
    /** Looks now, and from now on every six hours. */
    start() {
      timer = setInterval(look, LOOK_EVERY_MS).unref();
      void look();
    },
    /** An owner reads the installed plugins. What this finds reaches their window as an event. */
    ownerReads: () => void look(RECENT_MS),
    close: () => clearInterval(timer),
  };
}
