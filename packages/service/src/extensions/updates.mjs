// Newer versions of the installed plugins: the Controller looks for each at the source it came from,
// and keeps what it found in memory. A plugin from a folder or from another registry has no source
// to look at.
import { comparePackageVersions, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { NPM_REGISTRY, PackageSourceError } from "../plugins/sources.mjs";

/** How often the Controller looks by itself. */
const LOOK_EVERY_MS = 6 * 60 * 60 * 1000;
/** For how long a look at a package is recent enough for an owner who reads the installed plugins. */
const RECENT_MS = 15 * 60 * 1000;

/** Whether a package came from npm, from the list or by its name and address under Advanced. */
export const isFromNpm = ({ kind, registryUrl }) => kind === "public-registry" && URL.parse(registryUrl)?.origin === NPM_REGISTRY;

/** `changed` is called with the ID of a plugin whose update was found or is gone. */
export function createPluginUpdates({ plugins, npm, changed, clock = Date.now, log = () => {} }) {
  /** The `latest` version of each package, by name, and when the Controller looked last. */
  const looked = new Map();
  let looking = null;
  let timer = null;
  /** When npm takes requests again after it refused one for being too many. Nothing asks it before. */
  let resumesAt = -Infinity;

  /** The newer version of an installed plugin, or null when none is known. */
  function updateOf({ version, pinned: { source } }) {
    const latest = isFromNpm(source) ? looked.get(source.packageName)?.latest : undefined;
    return latest && comparePackageVersions(latest.version, version) > 0 ? latest : null;
  }

  async function lookAt({ pluginId, pinned: { source: { packageName } } }, began) {
    const known = looked.get(packageName)?.latest;
    looked.set(packageName, { at: clock(), latest: known });
    let latest;
    try {
      latest = await npm.latest(packageName);
    } catch (error) {
      // What was known stays when npm does not answer.
      if (!(error instanceof PackageSourceError)) throw error;
      log("plugin-update-look-failed", { pluginId, reason: error.code });
      // Without a time from npm it is the next of the regular looks, counted from the start of this one.
      if (error.retryAfterMs !== undefined) resumesAt = error.retryAfterMs === null ? began + LOOK_EVERY_MS : clock() + error.retryAfterMs;
      return;
    }
    const before = plugins.getInstalledPlugin(pluginId);
    const was = before && updateOf(before);
    looked.set(packageName, { at: clock(), latest: isApiValue("PluginUpdate", latest) ? latest : undefined });
    if (before && was?.version !== updateOf(before)?.version) changed(pluginId);
  }

  /** Looks for a newer version of each plugin that was not looked at within `recentMs`, one after another, because npm refuses a burst. Once npm refuses, the rest waits until it takes requests again. */
  function look(recentMs = 0) {
    looking ??= (async () => {
      const began = clock();
      for (const plugin of plugins.listInstalledPlugins()) {
        if (clock() < resumesAt) break;
        const { source } = plugin.pinned;
        if (isFromNpm(source) && clock() - (looked.get(source.packageName)?.at ?? -Infinity) >= recentMs) await lookAt(plugin, began);
      }
    })()
      .catch((error) => log("plugin-update-look-failed", { message: error.message }))
      .finally(() => (looking = null));
    return looking;
  }

  return {
    updateOf,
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
