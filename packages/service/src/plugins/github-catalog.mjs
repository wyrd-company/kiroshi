// The plugins among the npm packages of one GitHub organization. GitHub's metadata leaves out the `kiroshi`
// manifest, so it is read from the package itself, once its bytes match the hash that the metadata gives.
import { comparePackageVersions, isSameRelease } from "@wyrd-company/kiroshi-service-contract";

import { createCache, hasKeyword, inspectPublishedRelease, latestCompatibility, publishedPlugin, releaseIn } from "./listing.mjs";
import { downloadListed, GITHUB, GITHUB_API, GITHUB_REGISTRY, isNpmPackageName, PackageSourceError, readSiteJson } from "./sources.mjs";
import { readTarballEntries } from "./tarball.mjs";

const PAGE_SIZE = 100;
/** How many packages are read at once. */
const AT_ONCE = 4;

/** What a package says in its `package.json`, or nothing when it cannot be unpacked. */
function packageJson(bytes) {
  try {
    return JSON.parse(readTarballEntries(bytes).get("package.json"));
  } catch {
    return undefined;
  }
}

/** `token` resolves to the token to use now. Nothing here keeps it. */
export function createGithubCatalog({ organization, token, clock = Date.now, controllerRuntime = null }) {
  const source = `github:${organization}`;
  const listings = new Map();
  const latest = new Map();
  /** What each package that was downloaded says of itself, by the hash of its bytes, which stays true. */
  const contents = new Map();
  const cached = createCache(clock);

  /** One version of a package of this organization, `latest` unless another is asked for, or undefined when GitHub has none. */
  async function readVersion(name, secret, requestedVersion) {
    if (!isNpmPackageName(name) || !name.startsWith(`@${organization}/`)) return undefined;
    const packument = await readSiteJson(GITHUB, `${GITHUB_REGISTRY}/${encodeURIComponent(name)}`, { packageMetadata: true, token: secret });
    const record = releaseIn(name, packument, requestedVersion);
    // It is there, and what looks a package up by its name must not take it for one that is not.
    if (packument !== null && !record && requestedVersion === undefined) throw new PackageSourceError("invalid_package", "The package has no latest version.");
    return record;
  }

  async function readManifestMetadata(record, secret) {
    const { dist } = record.metadata;
    const said = await cached(contents, dist?.integrity, 512, async () => packageJson((await downloadListed(GITHUB, dist?.tarball, dist?.integrity, { token: secret })).bytes), Infinity);
    return { ...said, dist };
  }

  async function publishedRelease(name, record, secret) {
    const metadata = await readManifestMetadata(record, secret);
    const plugin = publishedPlugin(source, name, { ...record, metadata });
    return plugin && { metadata, plugin };
  }

  /** The newest version of a package, or undefined when it is no plugin or is broken. Without its exact name, a plugin needs the keyword. */
  async function latestPlugin(name, secret, isExact = false) {
    try {
      const record = await cached(latest, name, 512, () => readVersion(name, secret));
      if (!record || (!isExact && !hasKeyword(record.metadata))) return undefined;
      return (await publishedRelease(name, record, secret))?.plugin;
    } catch (error) {
      if (error instanceof PackageSourceError && error.code === "invalid_package") return undefined;
      throw error;
    }
  }

  async function packageNames(secret) {
    const names = [];
    for (let page = 1; ; page += 1) {
      const packages = await readSiteJson(GITHUB, `${GITHUB_API}/orgs/${organization}/packages?package_type=npm&per_page=${PAGE_SIZE}&page=${page}`, { token: secret });
      if (packages === null) throw new PackageSourceError("source_refused", "GitHub knows no such organization.");
      if (!Array.isArray(packages)) throw new PackageSourceError("source_unreachable", "GitHub returned an invalid listing.");
      names.push(...packages.map((entry) => `@${organization}/${entry?.name}`));
      if (packages.length < PAGE_SIZE) return names;
    }
  }

  async function readAll() {
    const secret = await token();
    const names = await packageNames(secret);
    const plugins = [];
    let refused = 0;
    for (let index = 0; index < names.length; index += AT_ONCE) {
      // GitHub that does not answer, or takes no more requests, ends the look.
      const batch = await Promise.all(names.slice(index, index + AT_ONCE).map((name) => latestPlugin(name, secret).catch((error) => {
        if (!(error instanceof PackageSourceError) || error.code !== "source_refused") throw error;
        refused += 1;
      })));
      plugins.push(...batch.filter(Boolean));
    }
    // Some tokens can name every package and read none.
    if (refused > 0 && refused === names.length) throw new PackageSourceError("source_refused", "GitHub does not let the token read a package.");
    return plugins;
  }

  return {
    token,

    /** The version that a package's `latest` tag names and when it was published, or undefined when there is no such package. */
    async latest(name, { currentVersion } = {}) {
      const secret = await token();
      const record = await cached(latest, name, 512, () => readVersion(name, secret));
      if (!record) return undefined;
      if (controllerRuntime && currentVersion !== undefined && comparePackageVersions(record.version, currentVersion) > 0 && !isSameRelease(record.version, currentVersion)) {
        try {
          const metadata = await readManifestMetadata(record, secret);
          return latestCompatibility(name, { ...record, metadata }, controllerRuntime);
        } catch (error) {
          if (error instanceof PackageSourceError && error.code === "invalid_package") return { version: record.version, publishedAt: record.publishedAt };
          throw error;
        }
      }
      return { version: record.version, publishedAt: record.publishedAt };
    },

    /** The organization's plugins that match the words, or the package that has exactly this name. */
    async list(query) {
      if (query.startsWith(`@${organization}/`)) {
        const plugin = await latestPlugin(query, await token(), true);
        if (plugin) return [plugin];
      }
      const plugins = await cached(listings, "", 1, readAll);
      const words = query.toLowerCase();
      return plugins.filter(({ title, pluginId, packageName, description }) => [title, pluginId, packageName, description].join(" ").toLowerCase().includes(words));
    },

    async get(name, version) {
      const secret = await token();
      const record = await readVersion(name, secret, version);
      if (!record) throw new PackageSourceError("unknown_version", "That version is no longer available from GitHub.");
      const metadata = await readManifestMetadata(record, secret);
      const inspected = inspectPublishedRelease(source, name, { ...record, metadata }, controllerRuntime);
      if (inspected.status === "ok") return { metadata, plugin: inspected.plugin };
      if (inspected.status === "requires_newer_kiroshi") {
        throw new PackageSourceError("incompatible_upgrade", inspected.message, 409, { pluginId: inspected.pluginId });
      }
      throw new PackageSourceError("invalid_package", "That version does not publish a valid Kiroshi plugin.");
    },
  };
}
