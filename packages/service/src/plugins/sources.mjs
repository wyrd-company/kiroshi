// Package source fetcher for npm, the packages of GitHub organizations, other npm-compatible
// registries, private authenticated registries, and local development directories. Credentials stay
// strictly on the Controller, never cross to another origin or persist to Agent records, and
// lifecycle scripts are never executed.
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { packDirectoryToTarball, sha512Integrity, verifyIntegrity } from "./tarball.mjs";

const DEFAULT_MAX_TARBALL_BYTES = 16 * 1024 * 1024;
export const NPM_REGISTRY = "https://registry.npmjs.org";
export const GITHUB_API = "https://api.github.com";
export const GITHUB_REGISTRY = "https://npm.pkg.github.com";
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The sites that plugins are listed from. A package is downloaded from the addresses `serves` accepts,
 * and a token goes to those that `takesToken` accepts. Both are asked again for each redirect.
 */
export const NPM = { title: "npm", serves: ({ origin }) => origin === NPM_REGISTRY, takesToken: () => false };
export const GITHUB = {
  title: "GitHub",
  // GitHub sends a download on to where it keeps the file, such as pkg-npm.githubusercontent.com.
  serves: ({ origin, protocol, hostname, port }) => origin === GITHUB_REGISTRY || (protocol === "https:" && port === "" && hostname.endsWith(".githubusercontent.com")),
  takesToken: ({ origin }) => origin === GITHUB_API || origin === GITHUB_REGISTRY,
};

/** The source that lists an installed package, `npm` or `github:<organization>`, or undefined for one from a folder or another registry. */
export function sourceOf({ kind, registryUrl, organization }) {
  if (kind === "github-organization") return `github:${organization}`;
  return kind === "public-registry" && URL.parse(registryUrl)?.origin === NPM_REGISTRY ? "npm" : undefined;
}

/** Where a package came from, in words that tell every two such places apart. */
export function placeOf({ kind, registryUrl, organization }) {
  if (kind === "local") return "a folder";
  if (kind === "github-organization") return `the GitHub organization \`${organization}\``;
  const { origin, href } = new URL(registryUrl);
  return origin === NPM_REGISTRY ? "npm" : `the registry \`${href.replace(/\/+$/u, "")}\``;
}

export function isNpmPackageName(name) {
  return typeof name === "string" && name.length <= 214 &&
    /^(?:@[a-z0-9._~'!()*-]+\/[a-z0-9_~'!()*-]|[a-z0-9~'!()*-])[a-z0-9._~'!()*-]*$/i.test(name);
}

export function npmSha512(integrity) {
  if (typeof integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/u.test(integrity)) return integrity;
}

export class PackageSourceError extends Error {
  /** `retryAfterMs` is for how long the source wants no more requests, or null when it refused them without a time. */
  constructor(code, message, status = 400, { retryAfterMs, pluginId } = {}) {
    super(message);
    this.name = "PackageSourceError";
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.pluginId = pluginId;
  }
}

/**
 * For how long a site that had too many requests asks to wait, or null when it does not say, or undefined
 * for any other answer. `Retry-After` is a number of seconds or a date. GitHub also answers 403, and can
 * say instead when its limit starts again, in seconds since 1970.
 */
function pauseAfter({ status, headers }) {
  const after = headers.get("retry-after");
  const isUsedUp = headers.get("x-ratelimit-remaining") === "0";
  if (status !== 429 && !(status === 403 && (after !== null || isUsedUp))) return undefined;
  let until = Date.parse(after);
  if (/^\d+$/u.test(after ?? "")) until = Date.now() + Number(after) * 1000;
  else if (after === null && isUsedUp) until = Number.parseInt(headers.get("x-ratelimit-reset"), 10) * 1000;
  return Number.isFinite(until) ? Math.max(until - Date.now(), 0) : null;
}

// Only packages may redirect, and only to addresses that the site serves them from.
async function fetchBytes(site, url, { maxBytes, token, tarball = false, oversized = "source_unreachable" }) {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let target = URL.parse(url);
  for (let redirects = 0; ; redirects += 1) {
    if (tarball && (target === null || !site.serves(target) || target.username || target.password)) {
      throw new PackageSourceError("invalid_package", `The package's address is none that ${site.title} serves packages from.`);
    }
    const isAuthorized = token !== undefined && site.takesToken(target);
    try {
      const response = await fetch(target, { redirect: "manual", signal, ...(isAuthorized && { headers: { Authorization: `Bearer ${token.trim()}` } }) });
      if (response.ok) {
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > maxBytes) throw new PackageSourceError(oversized, `The answer of ${site.title} is too large.`);
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, size);
      }
      await response.body?.cancel();
      if (tarball && [301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (redirects === 3 || !location) throw new PackageSourceError("invalid_package", `A redirect of ${site.title} was refused.`);
        target = URL.parse(location, target);
        continue;
      }
      const pause = pauseAfter(response);
      if (pause !== undefined) throw new PackageSourceError("source_unreachable", `${site.title} takes no more requests for now.`, 400, { retryAfterMs: pause });
      if (isAuthorized && (response.status === 401 || response.status === 403)) throw new PackageSourceError("source_refused", `${site.title} does not accept the token.`);
      if (response.status === 404) {
        if (!tarball) return null;
        throw new PackageSourceError("invalid_package", `${site.title} has no file for the package.`);
      }
    } catch (error) {
      if (error instanceof PackageSourceError) throw error;
    }
    throw new PackageSourceError("source_unreachable", `${site.title} is not available right now.`);
  }
}

/** Reads JSON from a site that lists plugins, or null when nothing is there. */
export async function readSiteJson(site, url, { packageMetadata = false, token } = {}) {
  const bytes = await fetchBytes(site, url, {
    token,
    maxBytes: (packageMetadata ? 16 : 4) * 1024 * 1024,
    oversized: packageMetadata ? "invalid_package" : "source_unreachable",
  });
  if (bytes === null) return null;
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new PackageSourceError("source_unreachable", `${site.title} returned invalid JSON.`);
  }
}

async function fetchBounded(url, { headers = {}, maxBytes = DEFAULT_MAX_TARBALL_BYTES, expectedOrigin = null } = {}) {
  const targetUrl = new URL(url);
  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    throw new PackageSourceError("invalid_source", `Unsupported registry protocol: ${targetUrl.protocol}`);
  }
  const sendHeaders = { ...headers };
  if (expectedOrigin && targetUrl.origin !== expectedOrigin) {
    delete sendHeaders.Authorization;
  }

  const response = await fetch(targetUrl, { headers: sendHeaders, redirect: "manual" }).catch(() => {
    throw new PackageSourceError("source_unreachable", `The registry at ${targetUrl.host} does not answer.`, 502);
  });
  if (response.status >= 300 && response.status < 400) {
    throw new PackageSourceError("registry_error", `Registry redirect refused (${response.status}) to prevent credential or host leakage.`, 502);
  }
  if (response.status === 401 || response.status === 403) {
    throw new PackageSourceError("registry_auth_failed", `Registry authentication failed (${response.status}).`, response.status);
  }
  if (!response.ok) {
    throw new PackageSourceError("registry_error", `Registry returned HTTP ${response.status} for ${targetUrl.pathname}.`, 502);
  }
  const raw = Buffer.from(await response.arrayBuffer());
  if (raw.byteLength > maxBytes) {
    throw new PackageSourceError("tarball_too_large", `Package payload exceeds maximum byte limit (${maxBytes}).`, 413);
  }
  return raw;
}

async function fetchRegistryVersionMeta(registryOrigin, baseUrl, packageName, version, headers) {
  const encodedName = encodeURIComponent(packageName).replaceAll("%2F", "/");
  const versionUrl = `${baseUrl.replace(/\/+$/, "")}/${encodedName}/${encodeURIComponent(version)}`;
  try {
    const raw = await fetchBounded(versionUrl, { headers, expectedOrigin: registryOrigin, maxBytes: 2 * 1024 * 1024 });
    return JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (error instanceof PackageSourceError && error.code === "registry_auth_failed") throw error;
    // Fall back to packument endpoint (`/<name>` -> `versions[version]`).
    const packumentUrl = `${baseUrl.replace(/\/+$/, "")}/${encodedName}`;
    const raw = await fetchBounded(packumentUrl, { headers, expectedOrigin: registryOrigin, maxBytes: 4 * 1024 * 1024 });
    const packument = JSON.parse(raw.toString("utf8"));
    const meta = packument?.versions?.[version];
    if (!meta || typeof meta !== "object") {
      throw new PackageSourceError("not_found", `Package ${packageName}@${version} was not found in registry.`, 404);
    }
    return meta;
  }
}

async function downloadAndHashTarball({ url, expectedIntegrity, headers, registryOrigin, maxTarballBytes }) {
  const bytes = await fetchBounded(url, { headers, expectedOrigin: registryOrigin, maxBytes: maxTarballBytes });
  const computed = sha512Integrity(bytes);
  if (expectedIntegrity && !verifyIntegrity(bytes, expectedIntegrity)) {
    throw new PackageSourceError("integrity_mismatch", `Tarball integrity mismatch for ${url}.`, 502);
  }
  return { bytes, integrity: expectedIntegrity ?? computed };
}

/** Downloads a package or a locked dependency from a site that lists plugins, when its bytes match the hash that the metadata gives. */
export async function downloadListed(site, url, integrity, { token, maxBytes = DEFAULT_MAX_TARBALL_BYTES } = {}) {
  if (!npmSha512(integrity)) throw new PackageSourceError("invalid_package", "The package has no SHA-512 integrity hash.");
  const bytes = await fetchBytes(site, url, { maxBytes, token, tarball: true, oversized: "invalid_package" });
  if (!verifyIntegrity(bytes, integrity)) throw new PackageSourceError("invalid_package", "The package does not match its integrity hash.");
  return { bytes, integrity };
}

/** A folder's package.json, or undefined when it has none that can be read. Its check says so later. */
function readPackageJson(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Fetches or packs a plugin package and any locked dependencies from:
 * - `public-registry`: `{ kind: "public-registry", registryUrl, packageName, version }`
 * - `private-registry`: `{ kind: "private-registry", registryUrl, packageName, version, authToken }`
 * - `github-organization`: `{ kind: "github-organization", organization, packageName, version }`, with its `metadata`
 * - `local`: `{ kind: "local", directory, lockedDependencies?: [{ name, version, directory }] }`
 *
 * Lifecycle scripts are never executed on any source. `metadata` is what the list read of the version, with
 * the `token` for GitHub. Such a package is held to the addresses and the hash of its source. `versionFor`
 * answers the version that a folder's package gets in place of its own, or undefined to keep that. It gets
 * the package.json and a function that says what the package's hash would be with a version. The version
 * that the folder has stays in the source.
 */
export async function fetchPackageSource(source, { maxTarballBytes = DEFAULT_MAX_TARBALL_BYTES, metadata, token, versionFor } = {}) {
  if (!source || typeof source !== "object") {
    throw new PackageSourceError("invalid_source", "Package source must be an object.");
  }

  if (source.kind === "local") {
    if (typeof source.directory !== "string" || source.directory.length === 0) {
      throw new PackageSourceError("invalid_source", "Local package source requires a `directory` path.");
    }
    const dir = resolve(source.directory);
    let stat;
    try {
      stat = statSync(dir);
    } catch {
      throw new PackageSourceError("not_found", `There is no folder ${dir} on the Controller.`, 404);
    }
    if (!stat.isDirectory()) {
      throw new PackageSourceError("invalid_source", `${dir} on the Controller is not a folder.`);
    }
    const own = readPackageJson(dir);
    const pack = (version) => packDirectoryToTarball(dir, { version });
    const version = versionFor?.(own, (candidate) => sha512Integrity(pack(candidate)));
    const primaryBytes = pack(version);
    if (primaryBytes.byteLength > maxTarballBytes) {
      throw new PackageSourceError("tarball_too_large", "Packed local package exceeds maximum byte limit.", 413);
    }
    const dependencies = [];
    for (const dep of source.lockedDependencies ?? []) {
      const depDir = resolve(dep.directory);
      const depBytes = packDirectoryToTarball(depDir);
      dependencies.push({
        name: dep.name,
        version: dep.version,
        integrity: sha512Integrity(depBytes),
        tarballBytes: depBytes,
      });
    }
    return {
      sourceDescriptor: { kind: "local", directory: dir, ...(version !== undefined && { version: own.version }) },
      primary: {
        name: null,
        version: null,
        integrity: sha512Integrity(primaryBytes),
        tarballBytes: primaryBytes,
      },
      dependencies,
    };
  }

  const isListed = metadata !== undefined;
  if (source.kind === "public-registry" || source.kind === "private-registry" || (source.kind === "github-organization" && isListed)) {
    const registryUrl = source.kind === "github-organization" ? GITHUB_REGISTRY : source.registryUrl;
    if (typeof registryUrl !== "string" || typeof source.packageName !== "string" || typeof source.version !== "string") {
      throw new PackageSourceError("invalid_source", "Registry source requires `registryUrl`, `packageName`, and `version`.");
    }
    const registryOrigin = new URL(registryUrl).origin;
    const headers = { Accept: "application/json" };
    if (source.kind === "private-registry") {
      if (typeof source.authToken !== "string" || source.authToken.trim().length === 0) {
        throw new PackageSourceError("registry_auth_failed", "Private registry source requires a non-empty `authToken`.", 401);
      }
      headers.Authorization = `Bearer ${source.authToken.trim()}`;
    }

    const meta = metadata ?? await fetchRegistryVersionMeta(registryOrigin, registryUrl, source.packageName, source.version, headers);
    const site = source.kind === "github-organization" ? GITHUB : NPM;
    const download = isListed
      ? (url, integrity) => downloadListed(site, url, integrity, { token, maxBytes: maxTarballBytes })
      : (url, integrity) => downloadAndHashTarball({ url, expectedIntegrity: typeof integrity === "string" ? integrity : null, headers, registryOrigin, maxTarballBytes });

    const tarballUrl = meta?.dist?.tarball;
    if (typeof tarballUrl !== "string" || tarballUrl.length === 0) {
      throw new PackageSourceError(isListed ? "invalid_package" : "registry_error", `Registry metadata for ${source.packageName}@${source.version} lacks dist.tarball.`, 502);
    }
    const primary = await download(tarballUrl, meta.dist.integrity);

    const dependencies = [];
    const lockedList = Array.isArray(meta.lockedDependencies) ? meta.lockedDependencies : [];
    for (const dep of lockedList) {
      if (!dep || typeof dep.name !== "string" || typeof dep.version !== "string" || typeof dep.tarball !== "string") {
        throw new PackageSourceError(isListed ? "invalid_package" : "registry_error", "Malformed locked dependency entry in registry metadata.", 502);
      }
      const downloaded = await download(dep.tarball, dep.integrity);
      dependencies.push({
        name: dep.name,
        version: dep.version,
        integrity: downloaded.integrity,
        tarballBytes: downloaded.bytes,
      });
    }

    // Credentials are strictly withheld from persisted source descriptors.
    return {
      sourceDescriptor: {
        kind: source.kind,
        ...(source.kind === "github-organization" ? { organization: source.organization } : { registryUrl }),
        packageName: source.packageName,
        version: source.version,
      },
      primary: {
        name: source.packageName,
        version: source.version,
        integrity: primary.integrity,
        tarballBytes: primary.bytes,
      },
      dependencies,
    };
  }

  throw new PackageSourceError("invalid_source", `Unsupported package source kind: ${String(source.kind)}`);
}
