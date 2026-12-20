// Package source fetcher for public npm-compatible registries, private authenticated registries,
// and local development directories. Credentials stay strictly on the Controller, never cross to
// another origin or persist to Agent records, and lifecycle scripts are never executed.
import { statSync } from "node:fs";
import { resolve } from "node:path";

import { packDirectoryToTarball, sha512Integrity, verifyIntegrity } from "./tarball.mjs";

const DEFAULT_MAX_TARBALL_BYTES = 16 * 1024 * 1024;

export class PackageSourceError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "PackageSourceError";
    this.code = code;
    this.status = status;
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

  const response = await fetch(targetUrl, { headers: sendHeaders, redirect: "manual" });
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

/**
 * Fetches or packs a plugin package and any locked dependencies from:
 * - `public-registry`: `{ kind: "public-registry", registryUrl, packageName, version }`
 * - `private-registry`: `{ kind: "private-registry", registryUrl, packageName, version, authToken }`
 * - `local`: `{ kind: "local", directory, lockedDependencies?: [{ name, version, directory }] }`
 *
 * Lifecycle scripts are never executed on any source.
 */
export async function fetchPackageSource(source, { maxTarballBytes = DEFAULT_MAX_TARBALL_BYTES } = {}) {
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
      throw new PackageSourceError("not_found", `Local package directory does not exist: ${dir}`, 404);
    }
    if (!stat.isDirectory()) {
      throw new PackageSourceError("invalid_source", `Local package path is not a directory: ${dir}`);
    }
    const primaryBytes = packDirectoryToTarball(dir);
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
      sourceDescriptor: { kind: "local", directory: dir },
      primary: {
        name: null,
        version: null,
        integrity: sha512Integrity(primaryBytes),
        tarballBytes: primaryBytes,
      },
      dependencies,
    };
  }

  if (source.kind === "public-registry" || source.kind === "private-registry") {
    if (typeof source.registryUrl !== "string" || typeof source.packageName !== "string" || typeof source.version !== "string") {
      throw new PackageSourceError("invalid_source", "Registry source requires `registryUrl`, `packageName`, and `version`.");
    }
    const registryOrigin = new URL(source.registryUrl).origin;
    const headers = { Accept: "application/json" };
    if (source.kind === "private-registry") {
      if (typeof source.authToken !== "string" || source.authToken.trim().length === 0) {
        throw new PackageSourceError("registry_auth_failed", "Private registry source requires a non-empty `authToken`.", 401);
      }
      headers.Authorization = `Bearer ${source.authToken.trim()}`;
    }

    const meta = await fetchRegistryVersionMeta(registryOrigin, source.registryUrl, source.packageName, source.version, headers);
    const tarballUrl = meta?.dist?.tarball;
    if (typeof tarballUrl !== "string" || tarballUrl.length === 0) {
      throw new PackageSourceError("registry_error", `Registry metadata for ${source.packageName}@${source.version} lacks dist.tarball.`, 502);
    }
    const primary = await downloadAndHashTarball({
      url: tarballUrl,
      expectedIntegrity: typeof meta.dist.integrity === "string" ? meta.dist.integrity : null,
      headers,
      registryOrigin,
      maxTarballBytes,
    });

    const dependencies = [];
    const lockedList = Array.isArray(meta.lockedDependencies) ? meta.lockedDependencies : [];
    for (const dep of lockedList) {
      if (!dep || typeof dep.name !== "string" || typeof dep.version !== "string" || typeof dep.tarball !== "string") {
        throw new PackageSourceError("registry_error", "Malformed locked dependency entry in registry metadata.", 502);
      }
      const downloaded = await downloadAndHashTarball({
        url: dep.tarball,
        expectedIntegrity: typeof dep.integrity === "string" ? dep.integrity : null,
        headers,
        registryOrigin,
        maxTarballBytes,
      });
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
        registryUrl: source.registryUrl,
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
