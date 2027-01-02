import { createCache, hasKeyword, inspectPublishedRelease, KEYWORD, latestCompatibility, publishedPlugin, releaseIn } from "./listing.mjs";
import { isNpmPackageName, NPM, NPM_REGISTRY, npmSha512, PackageSourceError, readSiteJson } from "./sources.mjs";

const KEYWORD_SEARCH = `keywords:${KEYWORD}`;
const MAX_SEARCH_LENGTH = 64;
const PAGE_SIZE = 250;

const readNpmJson = (url, options) => readSiteJson(NPM, url, options);

function repositoryFromStatement(statement, packageRef, digest) {
  const [subject] = Array.isArray(statement?.subject) ? statement.subject : [];
  const [type, predicate] = [statement?._type, statement?.predicateType];
  if (statement?.subject?.length !== 1 || subject?.name !== packageRef || subject?.digest?.sha512 !== digest) return undefined;

  let repository;
  if (type === "https://in-toto.io/Statement/v1" && predicate === "https://slsa.dev/provenance/v1") {
    repository = statement.predicate?.buildDefinition?.externalParameters?.workflow?.repository;
  } else if (type === "https://in-toto.io/Statement/v0.1" && predicate === "https://slsa.dev/provenance/v0.2") {
    repository = statement.predicate?.invocation?.configSource?.uri;
    if (typeof repository === "string") repository = repository.replace(/^git\+/u, "").split("@refs/")[0];
  }
  if (typeof repository !== "string" || repository.length > 512) return undefined;
  const url = URL.parse(repository);
  if (url?.protocol === "https:" && url.href.length <= 512 && !url.username && !url.password && !url.search && !url.hash) return url.href;
}

async function provenanceRepository(metadata) {
  const integrity = npmSha512(metadata.dist?.integrity);
  if (!metadata.dist?.attestations?.provenance || !integrity) return undefined;
  const digest = Buffer.from(integrity.slice(7), "base64").toString("hex");
  const purlName = metadata.name.replace(/^@/u, "%40");
  const packageRef = `pkg:npm/${purlName}@${metadata.version}`;
  // Read npm's verified provenance through its own endpoint. Package URLs are untrusted input.
  const url = `${NPM_REGISTRY}/-/npm/v1/attestations/${encodeURIComponent(metadata.name)}@${encodeURIComponent(metadata.version)}`;
  const result = await readNpmJson(url).catch(() => null);
  if (!Array.isArray(result?.attestations)) return undefined;
  for (const entry of result.attestations) {
    const payload = entry?.bundle?.dsseEnvelope?.payload;
    if (typeof payload !== "string" || typeof entry.predicateType !== "string" || !entry.predicateType.startsWith("https://slsa.dev/provenance/")) continue;
    try {
      const statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
      if (statement?.predicateType !== entry.predicateType) continue;
      const repository = repositoryFromStatement(statement, packageRef, digest);
      if (repository) return repository;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}

const validDownloads = (count) => Number.isSafeInteger(count) && count >= 0;

async function weeklyDownloads(name) {
  const url = `https://api.npmjs.org/downloads/point/last-week/${name}`;
  const result = await readNpmJson(url).catch(() => null);
  if (result?.package === name && validDownloads(result.downloads)) return result.downloads;
}

/** npm is the Controller's built-in source. The cache is shared by owners of this Controller. */
export function createNpmCatalog({ clock = Date.now, controllerRuntime = null } = {}) {
  const listings = new Map();
  const latest = new Map();
  const releases = new Map();
  const cached = createCache(clock);

  async function readVersion(name, requestedVersion) {
    const packument = await readNpmJson(`${NPM_REGISTRY}/${encodeURIComponent(name)}`, { packageMetadata: true });
    return releaseIn(name, packument, requestedVersion);
  }

  const publishedRelease = (name, record, downloads) =>
    // A version can be selected before latest moves. Remember its exact metadata, not the tag.
    cached(releases, `${name}@${record.version}`, 512, async () => {
      const plugin = publishedPlugin("npm", name, record);
      if (!plugin) return undefined;
      const [repository, weekly] = await Promise.all([
        provenanceRepository(record.metadata),
        validDownloads(downloads) ? downloads : weeklyDownloads(name),
      ]);
      return { metadata: record.metadata, plugin: { ...plugin, ...(repository && { repository }), ...(weekly !== undefined && { weeklyDownloads: weekly }) } };
    });

  async function latestRelease(name, exact, downloads) {
    const record = await cached(latest, name, 256, () => readVersion(name));
    if (!record) return undefined;
    if (!exact && !hasKeyword(record.metadata)) return undefined;
    return publishedRelease(name, record, downloads);
  }

  async function list(query) {
    if (isNpmPackageName(query)) {
      const release = await latestRelease(query, true).catch((error) => {
        // A large packument can prevent exact lookup while the keyword search is still available.
        if (!(error instanceof PackageSourceError) || error.code !== "invalid_package") throw error;
      });
      if (release) return [release.plugin];
    }

    const text = query ? `${KEYWORD_SEARCH} ${query}` : KEYWORD_SEARCH;
    if (text.length > MAX_SEARCH_LENGTH) return [];
    const candidates = new Map();
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const url = new URL("/-/v1/search", NPM_REGISTRY);
      url.search = new URLSearchParams({
        text,
        size: PAGE_SIZE,
        from: offset,
      });
      const page = await readNpmJson(url);
      if (!Array.isArray(page?.objects) || !Number.isSafeInteger(page.total) || page.total < 0) {
        throw new PackageSourceError("source_unreachable", "npm returned an invalid listing.");
      }
      for (const result of page.objects) {
        const name = result?.package?.name;
        if (isNpmPackageName(name)) candidates.set(name, result.downloads?.weekly);
      }
      if (offset + PAGE_SIZE >= page.total || page.objects.length === 0) break;
    }

    const plugins = [];
    // A search page can contain hundreds of names. Avoid opening a connection for all of them at once.
    const names = [...candidates.keys()];
    for (let index = 0; index < names.length; index += 8) {
      const batch = await Promise.all(names.slice(index, index + 8).map((name) => latestRelease(name, false, candidates.get(name)).catch((error) => {
        // Anyone can publish a package with the keyword, so one that npm gives no details of leaves the others listed.
        if (!(error instanceof PackageSourceError)) throw error;
      })));
      for (const release of batch) if (release) plugins.push(release.plugin);
    }
    return plugins;
  }

  return {
    /** The version that a package's `latest` tag names and when it was published, or undefined when there is no such package. */
    async latest(name) {
      const record = await cached(latest, name, 256, () => readVersion(name));
      return record && latestCompatibility(name, record, controllerRuntime);
    },

    list: (query) => cached(listings, query, 32, () => list(query)),

    async get(name, version) {
      const previous = releases.get(`${name}@${version}`);
      if (previous?.expires > clock()) {
        const release = await previous.result;
        if (release) return release;
      }
      const record = await readVersion(name, version);
      if (!record) throw new PackageSourceError("unknown_version", "That version is no longer available from npm.");
      const release = await publishedRelease(name, record);
      if (!release) {
        const inspected = inspectPublishedRelease("npm", name, record, controllerRuntime);
        if (inspected.status === "requires_newer_kiroshi") {
          throw new PackageSourceError("incompatible_upgrade", inspected.message, 409, { pluginId: inspected.pluginId });
        }
        throw new PackageSourceError("invalid_package", "That version does not publish a valid Kiroshi plugin.");
      }
      return release;
    },
  };
}
