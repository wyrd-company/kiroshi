import { isApiValue, validatePluginManifest } from "@wyrd-company/kiroshi-service-contract";

import { isNpmPackageName, NPM_REGISTRY, npmSha512, PackageSourceError, readNpmJson } from "./sources.mjs";

const KEYWORD = "kiroshi-plugin";
const KEYWORD_SEARCH = `keywords:${KEYWORD}`;
const MAX_SEARCH_LENGTH = 64;
const PAGE_SIZE = 250;
const CACHE_TTL_MS = 15 * 60 * 1000;

function plainText(value, length) {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, " ").trim().slice(0, length).toWellFormed();
  return text || undefined;
}

function packageOwner(packageName, packument) {
  if (packageName.startsWith("@")) return { kind: "scope", name: packageName.slice(1, packageName.indexOf("/")) };
  if (!Array.isArray(packument.maintainers)) return undefined;
  const names = [...new Set(packument.maintainers.map((entry) => plainText(entry?.name, 214)).filter(Boolean))];
  if (names.length) return { kind: "maintainers", names };
}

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
export function createNpmCatalog({ clock = Date.now } = {}) {
  const listings = new Map();
  const latest = new Map();
  const releases = new Map();

  function cached(entries, key, limit, read) {
    const previous = entries.get(key);
    if (previous?.expires > clock()) return previous.result;
    entries.delete(key);
    if (entries.size >= limit) entries.delete(entries.keys().next().value);
    const entry = { expires: clock() + CACHE_TTL_MS, result: read() };
    entries.set(key, entry);
    entry.result.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
    });
    return entry.result;
  }

  async function readVersion(name, requestedVersion) {
    const packument = await readNpmJson(`${NPM_REGISTRY}/${encodeURIComponent(name)}`, { packageMetadata: true });
    const version = requestedVersion ?? packument?.["dist-tags"]?.latest;
    if (!isApiValue("PackageVersion", version)) return undefined;
    const metadata = packument?.versions?.[version];
    if (!metadata) return undefined;
    return { metadata, version, owner: packageOwner(name, packument), publishedAt: packument.time?.[version] };
  }

  const publishedRelease = (name, record, downloads) => {
    const { metadata, version, owner, publishedAt } = record;
    if (metadata.name !== name || metadata.version !== version) return undefined;

    // A version can be selected before latest moves. Remember its exact metadata, not the tag.
    return cached(releases, `${name}@${version}`, 512, async () => {
      const validated = validatePluginManifest(metadata);
      if (!validated.ok) return undefined;
      const { manifest } = validated;
      const plugin = { source: "npm", packageName: name, version, publishedAt, pluginId: manifest.pluginId, owner };
      if (!isApiValue("PublishedPlugin", plugin)) return undefined;

      const title = plainText(manifest.configuration?.title, 100);
      const description = plainText(manifest.configuration?.description, 500) ?? plainText(metadata.description, 500);
      const [repository, weekly] = await Promise.all([
        provenanceRepository(metadata),
        validDownloads(downloads) ? downloads : weeklyDownloads(name),
      ]);
      return { metadata, plugin: {
        ...plugin,
        ...(title && { title }),
        ...(description && { description }),
        ...(repository && { repository }),
        ...(weekly !== undefined && { weeklyDownloads: weekly }),
      } };
    });
  };

  async function latestRelease(name, exact, downloads) {
    const record = await cached(latest, name, 256, () => readVersion(name));
    if (!record) return undefined;
    const { keywords } = record.metadata;
    if (!exact && (!Array.isArray(keywords) || !keywords.includes(KEYWORD))) return undefined;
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
      return record && { version: record.version, publishedAt: record.publishedAt };
    },

    async list(query) {
      try {
        const plugins = await cached(listings, query, 32, () => list(query));
        return { sources: [{ source: "npm", state: "listed" }], plugins };
      } catch (error) {
        if (!(error instanceof PackageSourceError)) throw error;
        return { sources: [{ source: "npm", state: "unreachable" }], plugins: [] };
      }
    },

    async get(name, version) {
      const previous = releases.get(`${name}@${version}`);
      if (previous?.expires > clock()) {
        const release = await previous.result;
        if (release) return release;
      }
      const record = await readVersion(name, version);
      if (!record) throw new PackageSourceError("unknown_version", "That version is no longer available from npm.");
      const release = await publishedRelease(name, record);
      if (!release) throw new PackageSourceError("invalid_package", "That version does not publish a valid Kiroshi plugin.");
      return release;
    },
  };
}
