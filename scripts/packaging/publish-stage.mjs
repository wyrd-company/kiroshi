#!/usr/bin/env node
// Staged publication pipeline for a Kiroshi release: the npm package and the OCI container image.
// The Dev Container Feature is released on its own; see push-devcontainer-feature.mjs.
//
// Safety guard:
//   By default, REFUSES any non-loopback registry host (including registry.npmjs.org and ghcr.io)
//   unless `--allow-live-registry` is explicitly passed.
//
// Invariants enforced:
//   - Always runs `verifyReleaseManifest` before touching any registry.
//   - Publishes `@wyrd-company/kiroshi@<version>` under a staging dist-tag (`staging`) during Stage 1,
//     never moving npm `latest` until both pinned artifacts succeed in Stage 3 (`promoteLatest`).
//   - Reconciles an already-published npm version before/after a lost-response PUT or HTTP 409:
//     resumes on exact SHA-512 integrity match, refuses on conflicting integrity.
//   - Binds durable checkpoints (`publish-state.json`) to normalized npm + OCI destinations,
//     revision, and all artifact digests — refusing mismatched resume before
//     skipping any stage.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { buildKiroshiImageAsync } from "./build-image.mjs";
import { normalizeRegistryUrl, verifyReleaseManifest } from "./release-stage.mjs";

const execFileAsync = promisify(execFile);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const PUBLIC_REGISTRY_HOSTS = new Set(["registry.npmjs.org", "ghcr.io", "docker.io", "index.docker.io", "registry-1.docker.io"]);

function sha1Hex(bytes) {
  return createHash("sha1").update(bytes).digest("hex");
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

/** Enforces that automated/test publication cannot accidentally hit public registries. */
export function assertSafeRegistryTarget(urlOrHost, { allowLiveRegistry = false, label = "registry" } = {}) {
  let host;
  try {
    host = urlOrHost.includes("://") ? new URL(urlOrHost).hostname : new URL(`http://${urlOrHost}`).hostname;
  } catch {
    throw new Error(`Invalid ${label} target: ${urlOrHost}`);
  }
  const lower = host.toLowerCase();
  if (!allowLiveRegistry) {
    if (PUBLIC_REGISTRY_HOSTS.has(lower) || !LOOPBACK_HOSTS.has(lower)) {
      throw new Error(
        `Refusing to publish to non-loopback ${label} host "${host}" without --allow-live-registry. Use an isolated local test registry for verification.`,
      );
    }
  }
  return host;
}

/**
 * Checks whether `pkgName@version` is already published at `npmRegistry`.
 * Returns `"absent"`, `"matched"` (exact SHA-512 integrity match), or throws on conflicting version.
 */
async function reconcileExistingNpmVersion({ npmRegistry, pkgName, version, expectedIntegrity, expectedShasum, token = null }) {
  const base = normalizeRegistryUrl(npmRegistry);
  const encodedName = pkgName.replace("/", "%2f");
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(`${base}/${encodedName}`, { method: "GET", headers });
  if (res.status === 404) return "absent";
  if (!res.ok) {
    throw new Error(`Failed querying existing npm package metadata from ${base}: HTTP ${res.status}`);
  }
  const doc = await res.json();
  const existing = doc?.versions?.[version];
  if (!existing) return "absent";

  const publishedIntegrity = existing?.dist?.integrity ?? null;
  const publishedShasum = existing?.dist?.shasum ?? null;
  if (publishedIntegrity === expectedIntegrity && (!publishedShasum || publishedShasum === expectedShasum)) {
    return "matched";
  }
  throw new Error(
    `Conflicting npm version ${pkgName}@${version} already published in ${base} (published integrity=${publishedIntegrity}, expected=${expectedIntegrity}).`,
  );
}

/**
 * Publishes the staged npm tarball under the non-default `staging` dist-tag (never moving `latest`
 * before OCI artifacts succeed). Reconciles an already-published version before PUTting or on 409.
 */
export async function publishNpmTarball({ npmRegistry, manifest, stageRoot, stagingTag = "staging", token = null }) {
  const tarballPath = join(stageRoot, manifest.npm.tarball);
  const tarballBytes = readFileSync(tarballPath);
  const pkgName = manifest.npm.name;
  const version = manifest.npm.version;
  const expectedShasum = sha1Hex(tarballBytes);
  const base = normalizeRegistryUrl(npmRegistry);

  const preCheck = await reconcileExistingNpmVersion({
    npmRegistry: base,
    pkgName,
    version,
    expectedIntegrity: manifest.npm.integrity,
    expectedShasum,
    token,
  });
  if (preCheck === "matched") {
    return { package: `${pkgName}@${version}`, integrity: manifest.npm.integrity, registry: base, tag: stagingTag, reconciled: true };
  }

  const encodedName = pkgName.replace("/", "%2f");
  const tarballFilename = basename(tarballPath);
  const pkgJson = JSON.parse(execFileSync("tar", ["-xOzf", tarballPath, "package/package.json"], { encoding: "utf8" }));

  const tarballUrl = `${base}/${pkgName}/-/${tarballFilename}`;
  const doc = {
    _id: pkgName,
    name: pkgName,
    description: pkgJson.description ?? "",
    "dist-tags": { [stagingTag]: version },
    versions: {
      [version]: {
        ...pkgJson,
        _id: `${pkgName}@${version}`,
        dist: {
          shasum: expectedShasum,
          integrity: manifest.npm.integrity,
          tarball: tarballUrl,
        },
      },
    },
    _attachments: {
      [tarballFilename]: {
        content_type: "application/octet-stream",
        data: tarballBytes.toString("base64"),
        length: tarballBytes.length,
      },
    },
  };

  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(`${base}/${encodedName}`, {
    method: "PUT",
    headers,
    body: JSON.stringify(doc),
  });
  if (res.status === 409) {
    const postCheck = await reconcileExistingNpmVersion({
      npmRegistry: base,
      pkgName,
      version,
      expectedIntegrity: manifest.npm.integrity,
      expectedShasum,
      token,
    });
    if (postCheck === "matched") {
      return { package: `${pkgName}@${version}`, integrity: manifest.npm.integrity, registry: base, tag: stagingTag, reconciled: true };
    }
  }
  if (!res.ok) {
    throw new Error(`npm publish to ${base} failed with HTTP ${res.status}: ${await res.text()}`);
  }
  return { package: `${pkgName}@${version}`, integrity: manifest.npm.integrity, registry: base, tag: stagingTag, reconciled: false };
}

/** Promotes npm `dist-tags.latest` to `version` after all pinned artifacts have succeeded. */
export async function promoteNpmLatestTag({ npmRegistry, pkgName, version, token = null }) {
  const base = normalizeRegistryUrl(npmRegistry);
  const encodedName = pkgName.replace("/", "%2f");
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;

  const res = await fetch(`${base}/-/package/${encodedName}/dist-tags/latest`, {
    method: "PUT",
    headers,
    body: JSON.stringify(version),
  });
  if (!res.ok) {
    throw new Error(`Promoting npm latest dist-tag for ${pkgName}@${version} at ${base} failed with HTTP ${res.status}: ${await res.text()}`);
  }
  return { package: pkgName, distTag: "latest", version, registry: base };
}

/**
 * Runs the staged publication pipeline with destination-bound checkpoints and safe retry.
 */
export async function publishReleaseStage({
  manifestPath,
  npmRegistry,
  ociRegistry,
  failStage = null,
  allowLiveRegistry = false,
  allowDirty = false,
  npmToken = null,
  repoRoot = undefined,
}) {
  assertSafeRegistryTarget(npmRegistry, { allowLiveRegistry, label: "npm registry" });
  const ociHost = assertSafeRegistryTarget(ociRegistry, { allowLiveRegistry, label: "OCI registry" });
  const normalizedNpmRegistry = normalizeRegistryUrl(npmRegistry);
  const ociBaseUrl = normalizeRegistryUrl(ociRegistry);
  const ociHostPort = new URL(ociBaseUrl).host;

  // Always verify release manifest (refuses moved inputs, incomplete releases, or archive drift).
  const { manifest, stageRoot } = verifyReleaseManifest(manifestPath, {
    ...(repoRoot ? { repoRoot } : {}),
    allowDirty,
  });

  const expectedBinding = {
    version: manifest.version,
    kiroshiRevision: manifest.kiroshiRevision,
    npmRegistry: normalizedNpmRegistry,
    ociRegistry: ociBaseUrl,
    npmSha256: manifest.npm.sha256,
    npmIntegrity: manifest.npm.integrity,
  };

  const statePath = join(stageRoot, "publish-state.json");
  let state = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, "utf8"))
    : {
        ...expectedBinding,
        completed: false,
        stages: {},
      };

  // Refuse resuming a checkpoint bound to different destinations, revision, or artifact digests.
  for (const [key, expectedVal] of Object.entries(expectedBinding)) {
    if (state[key] !== expectedVal) {
      throw new Error(
        `Checkpoint mismatch on ${key}: existing publish-state.json is bound to ${JSON.stringify(state[key])}, not ${JSON.stringify(expectedVal)}. Refusing to skip stages across different destinations or artifacts.`,
      );
    }
  }

  const recordStage = (name, value) => {
    state.stages[name] = { ...value, at: new Date().toISOString() };
    writeJsonAtomic(statePath, state);
  };

  const runNpm = async () => {
    if (state.stages.npm?.status === "passed") return state.stages.npm;
    if (failStage === "npm") {
      recordStage("npm", { status: "failed", reason: "simulated_stage_failure" });
      throw new Error("Stage npm failed (simulated failure before promotion).");
    }
    const res = await publishNpmTarball({ npmRegistry: normalizedNpmRegistry, manifest, stageRoot, token: npmToken });
    recordStage("npm", { status: "passed", ...res });
    return state.stages.npm;
  };

  const runImage = async () => {
    if (state.stages.image?.status === "passed") return state.stages.image;
    if (failStage === "image") {
      recordStage("image", { status: "failed", reason: "simulated_stage_failure" });
      throw new Error("Stage image failed (simulated failure before promotion).");
    }
    const pinnedRef = `${ociHostPort}/${manifest.image.repository}:${manifest.image.tag}`;
    const npmUrl = new URL(normalizedNpmRegistry);
    const buildNetwork = LOOPBACK_HOSTS.has(npmUrl.hostname.toLowerCase()) ? "host" : null;
    const built = await buildKiroshiImageAsync({
      tag: pinnedRef,
      version: manifest.npm.version,
      revision: manifest.kiroshiRevision,
      npmRegistry: normalizedNpmRegistry,
      sha256: manifest.npm.sha256,
      integrity: manifest.npm.integrity,
      network: buildNetwork,
      ...(repoRoot ? { repoRoot } : {}),
    });
    await execFileAsync("docker", ["push", pinnedRef]);
    recordStage("image", { status: "passed", reference: pinnedRef, imageId: built.imageId, ociHost });
    return state.stages.image;
  };

  // Stage 1: publish pinned npm package under `staging` tag (never moves npm `latest` yet).
  await runNpm();

  // Stage 2: publish the pinned container image.
  await runImage();

  // Stage 3: promote npm `latest` and image `:latest` ONLY after both pinned artifacts succeeded.
  if (state.stages.promoteLatest?.status !== "passed") {
    const pinnedImageRef = `${ociHostPort}/${manifest.image.repository}:${manifest.image.tag}`;
    const latestImageRef = `${ociHostPort}/${manifest.image.repository}:${manifest.image.latestTag}`;
    await execFileAsync("docker", ["tag", pinnedImageRef, latestImageRef]);
    await execFileAsync("docker", ["push", latestImageRef]);
    const npmLatest = await promoteNpmLatestTag({
      npmRegistry: normalizedNpmRegistry,
      pkgName: manifest.npm.name,
      version: manifest.npm.version,
      token: npmToken,
    });
    recordStage("promoteLatest", {
      status: "passed",
      npmLatest: `${npmLatest.package}@${npmLatest.version}`,
      imageLatest: latestImageRef,
    });
  }

  state.completed = true;
  state.completedAt = new Date().toISOString();
  writeJsonAtomic(statePath, state);
  return state;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      manifest: { type: "string" },
      "npm-registry": { type: "string" },
      "oci-registry": { type: "string" },
      "fail-stage": { type: "string" },
      "allow-live-registry": { type: "boolean" },
      "allow-dirty": { type: "boolean" },
    },
  });
  if (!values.manifest || !values["npm-registry"] || !values["oci-registry"]) {
    process.stderr.write(
      "Usage: publish-stage.mjs --manifest <release-manifest.json> --npm-registry <url> --oci-registry <url> [--fail-stage npm|image]\n",
    );
    process.exit(2);
  }
  publishReleaseStage({
    manifestPath: values.manifest,
    npmRegistry: values["npm-registry"],
    ociRegistry: values["oci-registry"],
    failStage: values["fail-stage"] ?? null,
    allowLiveRegistry: Boolean(values["allow-live-registry"]),
    allowDirty: Boolean(values["allow-dirty"]),
  })
    .then((state) => {
      process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`publish-stage: ${error.message}\n`);
      process.exit(1);
    });
}
