#!/usr/bin/env node
// Staged publication pipeline for Kiroshi across npm, OCI container image, and OCI Dev Container
// Feature + collection metadata.
//
// Safety guard:
//   By default, REFUSES any non-loopback registry host (including registry.npmjs.org and ghcr.io)
//   unless `--allow-live-registry` is explicitly passed. Automated verification always targets
//   isolated loopback test registries only.
//
// Features:
//   - Always runs `verifyReleaseManifest` before touching any registry (refuses moved inputs or
//     incomplete releases).
//   - Supports `--order image-first` and `--order feature-first` to verify tag separation in both
//     publication orders (`wyrd-company/kiroshi:latest` vs `wyrd-company/kiroshi-features:latest`).
//   - Tracks durable stage checkpoints in `<stageDir>/publish-state.json` so a failed stage leaves
//     `latest` tags untouched and a subsequent retry safely resumes without corrupting completed
//     stages.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { buildKiroshiImageAsync } from "./build-image.mjs";
import { verifyReleaseManifest } from "./release-stage.mjs";

const execFileAsync = promisify(execFile);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const PUBLIC_REGISTRY_HOSTS = new Set(["registry.npmjs.org", "ghcr.io", "docker.io", "index.docker.io", "registry-1.docker.io"]);

function sha256Digest(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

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

/** Publishes the staged npm tarball to an npm registry via the standard npm PUT protocol. */
export async function publishNpmTarball({ npmRegistry, manifest, stageRoot, token = null }) {
  const tarballPath = join(stageRoot, manifest.npm.tarball);
  const tarballBytes = readFileSync(tarballPath);
  const pkgName = manifest.npm.name;
  const version = manifest.npm.version;
  const encodedName = pkgName.replace("/", "%2f");
  const tarballFilename = basename(tarballPath);
  const pkgJson = JSON.parse(execFileSync("tar", ["-xOzf", tarballPath, "package/package.json"], { encoding: "utf8" }));

  const base = npmRegistry.replace(/\/$/u, "");
  const tarballUrl = `${base}/${pkgName}/-/${tarballFilename}`;
  const doc = {
    _id: pkgName,
    name: pkgName,
    description: pkgJson.description ?? "",
    "dist-tags": { latest: version },
    versions: {
      [version]: {
        ...pkgJson,
        _id: `${pkgName}@${version}`,
        dist: {
          shasum: sha1Hex(tarballBytes),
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
  if (!res.ok) {
    throw new Error(`npm publish to ${base} failed with HTTP ${res.status}: ${await res.text()}`);
  }
  return { package: `${pkgName}@${version}`, integrity: manifest.npm.integrity, registry: base };
}

/** Uploads a single blob to an OCI Distribution v2 registry and returns `{ digest, size }`. */
async function pushOciBlob(ociBaseUrl, repository, bytes) {
  const digest = sha256Digest(bytes);
  const head = await fetch(`${ociBaseUrl}/v2/${repository}/blobs/${digest}`, { method: "HEAD" });
  if (head.status === 200) {
    return { digest, size: bytes.length };
  }
  const init = await fetch(`${ociBaseUrl}/v2/${repository}/blobs/uploads/`, { method: "POST" });
  if (init.status !== 202) {
    throw new Error(`OCI blob upload init failed for ${repository}: HTTP ${init.status}`);
  }
  const location = init.headers.get("location");
  const uploadUrl = new URL(location, ociBaseUrl);
  uploadUrl.searchParams.set("digest", digest);
  const put = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(bytes.length),
    },
    body: bytes,
  });
  if (put.status !== 201) {
    throw new Error(`OCI blob upload PUT failed for ${repository}: HTTP ${put.status} ${await put.text()}`);
  }
  return { digest, size: bytes.length };
}

/** Pushes an OCI manifest (`application/vnd.oci.image.manifest.v1+json`) to `<repository>:<reference>`. */
async function pushOciManifest(ociBaseUrl, repository, reference, manifestObj) {
  const body = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const res = await fetch(`${ociBaseUrl}/v2/${repository}/manifests/${reference}`, {
    method: "PUT",
    headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
    body,
  });
  if (res.status !== 201) {
    throw new Error(`OCI manifest PUT failed for ${repository}:${reference}: HTTP ${res.status} ${await res.text()}`);
  }
  return res.headers.get("docker-content-digest") ?? sha256Digest(body);
}

/**
 * Pushes the Dev Container Feature OCI artifact to
 * `<ociBaseUrl>/v2/<featureRepository>/manifests/<tag>`.
 */
async function pushDevContainerFeatureArtifact({ ociBaseUrl, manifest, stageRoot }) {
  const repo = manifest.feature.featureRepository;
  const tarballPath = join(stageRoot, manifest.feature.tarball);
  const tarballBytes = readFileSync(tarballPath);
  const emptyConfig = Buffer.from("{}", "utf8");

  const configBlob = await pushOciBlob(ociBaseUrl, repo, emptyConfig);
  const layerBlob = await pushOciBlob(ociBaseUrl, repo, tarballBytes);

  const ociManifest = {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: {
      mediaType: "application/vnd.devcontainers",
      digest: configBlob.digest,
      size: configBlob.size,
    },
    layers: [
      {
        mediaType: "application/vnd.devcontainers.layer.v1.tar",
        digest: layerBlob.digest,
        size: layerBlob.size,
        annotations: {
          "org.opencontainers.image.title": `devcontainer-feature-${manifest.feature.featureId}.tgz`,
        },
      },
    ],
    annotations: {
      "dev.containers.metadata": JSON.stringify(
        JSON.parse(readFileSync(join(stageRoot, manifest.feature.collectionFile), "utf8")).features[0],
      ),
      "io.wyrd.kiroshi.npm.version": manifest.npm.version,
      "io.wyrd.kiroshi.npm.integrity": manifest.npm.integrity,
    },
  };

  const digest = await pushOciManifest(ociBaseUrl, repo, manifest.feature.tag, ociManifest);
  return { reference: `${repo}:${manifest.feature.tag}`, digest };
}

/**
 * Pushes the Dev Container collection metadata (`devcontainer-collection.json`) to the separate
 * collection namespace `<collectionRepository>:latest`, keeping `<image.repository>:latest` untouched.
 */
async function pushDevContainerCollectionMetadata({ ociBaseUrl, manifest, stageRoot }) {
  const repo = manifest.feature.collectionRepository;
  const collectionBytes = readFileSync(join(stageRoot, manifest.feature.collectionFile));
  const emptyConfig = Buffer.from("{}", "utf8");

  const configBlob = await pushOciBlob(ociBaseUrl, repo, emptyConfig);
  const layerBlob = await pushOciBlob(ociBaseUrl, repo, collectionBytes);

  const ociManifest = {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: {
      mediaType: "application/vnd.devcontainers",
      digest: configBlob.digest,
      size: configBlob.size,
    },
    layers: [
      {
        mediaType: "application/vnd.devcontainers.collection.layer.v1+json",
        digest: layerBlob.digest,
        size: layerBlob.size,
        annotations: {
          "org.opencontainers.image.title": "devcontainer-collection.json",
        },
      },
    ],
  };

  const digest = await pushOciManifest(ociBaseUrl, repo, manifest.feature.collectionLatestTag, ociManifest);
  return { reference: `${repo}:${manifest.feature.collectionLatestTag}`, digest };
}

/**
 * Runs the staged publication pipeline with durable checkpointing and safe retry.
 */
export async function publishReleaseStage({
  manifestPath,
  npmRegistry,
  ociRegistry,
  order = "image-first",
  failStage = null,
  allowLiveRegistry = false,
  allowDirty = false,
  npmToken = null,
  repoRoot = undefined,
}) {
  if (!["image-first", "feature-first"].includes(order)) {
    throw new Error(`Invalid --order ${JSON.stringify(order)}. Expected image-first or feature-first.`);
  }
  assertSafeRegistryTarget(npmRegistry, { allowLiveRegistry, label: "npm registry" });
  const ociHost = assertSafeRegistryTarget(ociRegistry, { allowLiveRegistry, label: "OCI registry" });
  const ociBaseUrl = ociRegistry.includes("://") ? ociRegistry.replace(/\/$/u, "") : `http://${ociRegistry.replace(/\/$/u, "")}`;
  const ociHostPort = new URL(ociBaseUrl).host;

  // Always verify release manifest (refuses moved inputs or incomplete releases before publishing anything).
  const { manifest, stageRoot } = verifyReleaseManifest(manifestPath, {
    ...(repoRoot ? { repoRoot } : {}),
    allowDirty,
  });

  const statePath = join(stageRoot, "publish-state.json");
  let state = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, "utf8"))
    : {
        version: manifest.version,
        kiroshiRevision: manifest.kiroshiRevision,
        npmIntegrity: manifest.npm.integrity,
        order,
        completed: false,
        stages: {},
      };

  // Refuse resuming a publish-state file belonging to a different revision or package digest.
  if (
    state.version !== manifest.version ||
    state.kiroshiRevision !== manifest.kiroshiRevision ||
    state.npmIntegrity !== manifest.npm.integrity
  ) {
    throw new Error("Existing publish-state.json belongs to a different release revision or npm digest.");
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
    const res = await publishNpmTarball({ npmRegistry, manifest, stageRoot, token: npmToken });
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
    const npmUrl = new URL(npmRegistry);
    const buildNetwork = LOOPBACK_HOSTS.has(npmUrl.hostname.toLowerCase()) ? "host" : null;
    const built = await buildKiroshiImageAsync({
      tag: pinnedRef,
      version: manifest.npm.version,
      revision: manifest.kiroshiRevision,
      npmRegistry,
      integrity: manifest.npm.integrity,
      network: buildNetwork,
      ...(repoRoot ? { repoRoot } : {}),
    });
    await execFileAsync("docker", ["push", pinnedRef]);
    recordStage("image", { status: "passed", reference: pinnedRef, imageId: built.imageId, ociHost });
    return state.stages.image;
  };

  const runFeature = async () => {
    if (state.stages.feature?.status === "passed") return state.stages.feature;
    if (failStage === "feature") {
      recordStage("feature", { status: "failed", reason: "simulated_stage_failure" });
      throw new Error("Stage feature failed (simulated failure before promotion).");
    }
    const res = await pushDevContainerFeatureArtifact({ ociBaseUrl, manifest, stageRoot });
    recordStage("feature", { status: "passed", ...res });
    return state.stages.feature;
  };

  // Stage 1: npm package must exist in registry first so both formats can consume it by version + digest.
  await runNpm();

  // Stages 2 & 3: publish container image and Dev Container Feature in the requested order.
  if (order === "image-first") {
    await runImage();
    await runFeature();
  } else {
    await runFeature();
    await runImage();
  }

  // Stage 4: advertise `latest` tags ONLY after all three pinned artifacts succeeded.
  if (state.stages.promoteLatest?.status !== "passed") {
    const pinnedImageRef = `${ociHostPort}/${manifest.image.repository}:${manifest.image.tag}`;
    const latestImageRef = `${ociHostPort}/${manifest.image.repository}:${manifest.image.latestTag}`;
    if (order === "image-first") {
      await execFileAsync("docker", ["tag", pinnedImageRef, latestImageRef]);
      await execFileAsync("docker", ["push", latestImageRef]);
      const col = await pushDevContainerCollectionMetadata({ ociBaseUrl, manifest, stageRoot });
      recordStage("promoteLatest", { status: "passed", order, imageLatest: latestImageRef, collectionLatest: col.reference });
    } else {
      const col = await pushDevContainerCollectionMetadata({ ociBaseUrl, manifest, stageRoot });
      await execFileAsync("docker", ["tag", pinnedImageRef, latestImageRef]);
      await execFileAsync("docker", ["push", latestImageRef]);
      recordStage("promoteLatest", { status: "passed", order, imageLatest: latestImageRef, collectionLatest: col.reference });
    }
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
      order: { type: "string" },
      "fail-stage": { type: "string" },
      "allow-live-registry": { type: "boolean" },
      "allow-dirty": { type: "boolean" },
    },
  });
  if (!values.manifest || !values["npm-registry"] || !values["oci-registry"]) {
    process.stderr.write(
      "Usage: publish-stage.mjs --manifest <release-manifest.json> --npm-registry <url> --oci-registry <url> [--order image-first|feature-first] [--fail-stage npm|image|feature]\n",
    );
    process.exit(2);
  }
  publishReleaseStage({
    manifestPath: values.manifest,
    npmRegistry: values["npm-registry"],
    ociRegistry: values["oci-registry"],
    order: values.order ?? "image-first",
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
