#!/usr/bin/env node
// Release staging and verification automation for Kiroshi (Tasks 24–27).
//
// Binds ONE accepted Kiroshi revision, release input, checks record, release notes, and verified
// frontend build across all three delivery formats under the same semantic version:
//   1. npm package (`@wyrd-company/kiroshi`)
//   2. GHCR container image (`ghcr.io/wyrd-company/kiroshi`)
//   3. Dev Container Feature (`ghcr.io/wyrd-company/kiroshi-features/kiroshi`)
//
// `verifyReleaseManifest` refuses:
//   - Moved inputs (changed git revision, mutated release-input file, or tampered artifact digests).
//   - Incomplete releases (missing or non-passing required checks, missing notes, missing artifacts).
//   - Cross-format drift (Feature version or integrity digest differing from the staged npm package).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { auditNpmTarball, packKiroshiNpm } from "./pack-npm.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FEATURE_SRC_DIR = join(REPO_ROOT, "packaging", "devcontainer-feature", "src", "kiroshi");

export const REQUIRED_CHECKS = [
  "docs",
  "scripts",
  "service",
  "changeSet",
  "frontendExtensions",
  "serviceContract",
  "serviceClient",
];

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha512Sri(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

function readGitHead(repoRoot) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
}

function isWorktreeClean(repoRoot) {
  return execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" }).trim() === "";
}

/**
 * Stages the Dev Container Feature archive (`devcontainer-feature-kiroshi.tgz`) and collection
 * metadata (`devcontainer-collection.json`) pinned to the exact npm version and SHA-512 integrity.
 */
export function stageDevContainerFeature({
  version,
  npmIntegrity,
  npmRegistry = "https://registry.npmjs.org",
  outDir,
  repoRoot = REPO_ROOT,
}) {
  const featureSrc = join(repoRoot, "packaging", "devcontainer-feature", "src", "kiroshi");
  const featureStage = join(outDir, "feature-stage", "kiroshi");
  rmSync(join(outDir, "feature-stage"), { recursive: true, force: true });
  mkdirSync(featureStage, { recursive: true });
  cpSync(featureSrc, featureStage, { recursive: true });

  const metaPath = join(featureStage, "devcontainer-feature.json");
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  meta.version = version;
  meta.options.version.default = version;
  meta.options.packageIntegrity.default = npmIntegrity;
  meta.options.npmRegistry.default = npmRegistry;
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");

  const tarballName = `devcontainer-feature-kiroshi-${version}.tgz`;
  const tarballPath = join(outDir, tarballName);
  execFileSync("tar", ["-czf", tarballPath, "-C", featureStage, "."], { stdio: "ignore" });
  const tarballBytes = readFileSync(tarballPath);

  const collection = {
    sourceInformation: {
      source: "kiroshi-release-stage",
    },
    features: [meta],
  };
  const collectionPath = join(outDir, "devcontainer-collection.json");
  writeFileSync(collectionPath, `${JSON.stringify(collection, null, 2)}\n`, "utf8");

  return {
    featureId: meta.id,
    version,
    npmVersion: version,
    npmIntegrity,
    tarball: tarballName,
    tarballPath,
    sha256: sha256Hex(tarballBytes),
    integrity: sha512Sri(tarballBytes),
    collectionPath,
    collectionSha256: sha256Hex(readFileSync(collectionPath)),
    metadata: meta,
  };
}

/**
 * Stages a complete release candidate from one accepted revision, release input, frontend build,
 * checks record, and release notes into `outDir/release-manifest.json`.
 */
export function stageRelease({
  version,
  frontendDist,
  releaseInputFile,
  checksFile,
  notesFile,
  outDir,
  revision = null,
  npmRegistry = "https://registry.npmjs.org",
  allowDirty = false,
  repoRoot = REPO_ROOT,
}) {
  if (!allowDirty && !isWorktreeClean(repoRoot)) {
    throw new Error("Refusing to stage release from a dirty git working tree.");
  }
  const headRevision = readGitHead(repoRoot);
  const kiroshiRevision = revision ?? headRevision;
  if (kiroshiRevision !== headRevision) {
    throw new Error(`Requested revision ${kiroshiRevision} does not match current HEAD ${headRevision}.`);
  }

  const inputPath = resolve(releaseInputFile);
  if (!existsSync(inputPath)) throw new Error(`Release input not found: ${inputPath}`);
  const inputBytes = readFileSync(inputPath);
  const releaseInput = JSON.parse(inputBytes.toString("utf8"));

  if (!checksFile || !existsSync(resolve(checksFile))) {
    throw new Error("A checks record JSON file (--checks) is required to stage a release.");
  }
  const checks = JSON.parse(readFileSync(resolve(checksFile), "utf8"));
  for (const required of REQUIRED_CHECKS) {
    if (checks?.[required]?.status !== "passed") {
      throw new Error(`Incomplete release: required check "${required}" is missing or did not pass.`);
    }
  }
  if (checks.revision && checks.revision !== kiroshiRevision) {
    throw new Error(`Checks record revision ${checks.revision} does not match staged revision ${kiroshiRevision}.`);
  }

  if (!notesFile || !existsSync(resolve(notesFile))) {
    throw new Error("Release notes file (--notes) is required to stage a release.");
  }
  const notesText = readFileSync(resolve(notesFile), "utf8").trim();
  if (!notesText) throw new Error("Release notes file is empty.");

  const output = resolve(outDir);
  mkdirSync(output, { recursive: true });

  const npmOutDir = join(output, "npm");
  const npmArtifact = packKiroshiNpm({
    version,
    frontendDist,
    releaseInputFile: inputPath,
    outDir: npmOutDir,
    revision: kiroshiRevision,
    repoRoot,
  });

  const featureOutDir = join(output, "feature");
  mkdirSync(featureOutDir, { recursive: true });
  const featureArtifact = stageDevContainerFeature({
    version,
    npmIntegrity: npmArtifact.integrity,
    npmRegistry,
    outDir: featureOutDir,
    repoRoot,
  });

  const stagedNotesPath = join(output, "RELEASE_NOTES.md");
  writeFileSync(stagedNotesPath, `${notesText}\n`, "utf8");
  const stagedChecksPath = join(output, "checks.json");
  writeFileSync(stagedChecksPath, `${JSON.stringify({ ...checks, revision: kiroshiRevision }, null, 2)}\n`, "utf8");

  const manifest = {
    schema: 1,
    version,
    kiroshiRevision,
    stagedAt: new Date().toISOString(),
    releaseInput: {
      path: relative(repoRoot, inputPath).split(sep).join("/"),
      absolutePath: inputPath,
      tag: releaseInput.tag,
      commit: releaseInput.commit,
      tree: releaseInput.tree,
      version: releaseInput.version,
      sha256: sha256Hex(inputBytes),
    },
    notes: {
      path: "RELEASE_NOTES.md",
      sha256: sha256Hex(readFileSync(stagedNotesPath)),
    },
    checks: {
      path: "checks.json",
      sha256: sha256Hex(readFileSync(stagedChecksPath)),
      required: REQUIRED_CHECKS,
    },
    npm: {
      name: npmArtifact.name,
      version: npmArtifact.version,
      tarball: relative(output, npmArtifact.tarballPath).split(sep).join("/"),
      artifactFile: relative(output, join(npmOutDir, "npm-artifact.json")).split(sep).join("/"),
      sha256: npmArtifact.sha256,
      integrity: npmArtifact.integrity,
      provenance: npmArtifact.provenance,
    },
    image: {
      repository: "wyrd-company/kiroshi",
      tag: version,
      latestTag: "latest",
      npmVersion: npmArtifact.version,
      npmSha256: npmArtifact.sha256,
      npmIntegrity: npmArtifact.integrity,
    },
    feature: {
      collectionRepository: "wyrd-company/kiroshi-features",
      featureRepository: "wyrd-company/kiroshi-features/kiroshi",
      featureId: featureArtifact.featureId,
      tag: version,
      collectionLatestTag: "latest",
      npmVersion: npmArtifact.version,
      npmIntegrity: npmArtifact.integrity,
      tarball: relative(output, featureArtifact.tarballPath).split(sep).join("/"),
      sha256: featureArtifact.sha256,
      integrity: featureArtifact.integrity,
      collectionFile: relative(output, featureArtifact.collectionPath).split(sep).join("/"),
      collectionSha256: featureArtifact.collectionSha256,
    },
  };

  const manifestPath = join(output, "release-manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifestPath, manifest };
}

/**
 * Verifies a staged `release-manifest.json` against the current repository, release input,
 * checks, notes, npm tarball, and Dev Container Feature archive. Throws on any moved input,
 * tampered digest, cross-format mismatch, or incomplete release.
 */
export function verifyReleaseManifest(manifestPath, { repoRoot = REPO_ROOT, allowDirty = false } = {}) {
  const absManifest = resolve(manifestPath);
  const stageRoot = dirname(absManifest);
  if (!existsSync(absManifest)) {
    throw new Error(`Release manifest not found: ${absManifest}`);
  }
  const manifest = JSON.parse(readFileSync(absManifest, "utf8"));

  if (!allowDirty && !isWorktreeClean(repoRoot)) {
    throw new Error("Refusing verification on a dirty git working tree.");
  }
  const currentHead = readGitHead(repoRoot);
  if (currentHead !== manifest.kiroshiRevision) {
    throw new Error(`Moved revision: HEAD is ${currentHead}, release manifest is bound to ${manifest.kiroshiRevision}.`);
  }

  // Verify release input has not moved since staging.
  const inputPath = existsSync(manifest.releaseInput.absolutePath)
    ? manifest.releaseInput.absolutePath
    : join(repoRoot, manifest.releaseInput.path);
  if (!existsSync(inputPath)) {
    throw new Error(`Release input missing: ${inputPath}`);
  }
  const currentInputSha = sha256Hex(readFileSync(inputPath));
  if (currentInputSha !== manifest.releaseInput.sha256) {
    throw new Error(`Moved release input: ${inputPath} sha256 changed from ${manifest.releaseInput.sha256} to ${currentInputSha}.`);
  }

  // Verify release notes and required checks are intact and complete.
  const notesPath = join(stageRoot, manifest.notes?.path ?? "");
  if (!manifest.notes?.path || !existsSync(notesPath)) {
    throw new Error("Incomplete release: staged release notes are missing.");
  }
  if (sha256Hex(readFileSync(notesPath)) !== manifest.notes.sha256) {
    throw new Error("Staged release notes digest mismatch.");
  }

  const checksPath = join(stageRoot, manifest.checks?.path ?? "");
  if (!manifest.checks?.path || !existsSync(checksPath)) {
    throw new Error("Incomplete release: staged checks record is missing.");
  }
  const checksBytes = readFileSync(checksPath);
  if (sha256Hex(checksBytes) !== manifest.checks.sha256) {
    throw new Error("Staged checks record digest mismatch.");
  }
  const checks = JSON.parse(checksBytes.toString("utf8"));
  if (checks.revision !== manifest.kiroshiRevision) {
    throw new Error(`Checks record revision ${checks.revision} does not match manifest revision ${manifest.kiroshiRevision}.`);
  }
  for (const required of REQUIRED_CHECKS) {
    if (checks?.[required]?.status !== "passed") {
      throw new Error(`Incomplete release: required check "${required}" did not pass.`);
    }
  }

  // Verify npm tarball digest, provenance, and clean audit.
  const npmTarballPath = join(stageRoot, manifest.npm.tarball);
  if (!existsSync(npmTarballPath)) {
    throw new Error(`Incomplete release: npm tarball missing at ${npmTarballPath}`);
  }
  const npmBytes = readFileSync(npmTarballPath);
  if (sha256Hex(npmBytes) !== manifest.npm.sha256 || sha512Sri(npmBytes) !== manifest.npm.integrity) {
    throw new Error("Tampered npm tarball: digest does not match release manifest.");
  }
  auditNpmTarball(npmTarballPath);

  // Verify exact version & digest alignment across npm, image, and Dev Container Feature.
  if (
    manifest.image.tag !== manifest.version ||
    manifest.image.npmVersion !== manifest.npm.version ||
    manifest.image.npmIntegrity !== manifest.npm.integrity
  ) {
    throw new Error("Cross-format mismatch: image binding diverges from staged npm package.");
  }
  if (
    manifest.feature.tag !== manifest.version ||
    manifest.feature.npmVersion !== manifest.npm.version ||
    manifest.feature.npmIntegrity !== manifest.npm.integrity
  ) {
    throw new Error("Cross-format mismatch: Dev Container Feature binding diverges from staged npm package.");
  }
  if (manifest.image.repository === manifest.feature.collectionRepository) {
    throw new Error("Registry namespace collision: container image and Feature collection must not share the same repository.");
  }

  // Verify staged Feature archive & collection metadata.
  const featureTarballPath = join(stageRoot, manifest.feature.tarball);
  const collectionPath = join(stageRoot, manifest.feature.collectionFile);
  if (!existsSync(featureTarballPath) || !existsSync(collectionPath)) {
    throw new Error("Incomplete release: staged Dev Container Feature archive or collection metadata is missing.");
  }
  if (sha256Hex(readFileSync(featureTarballPath)) !== manifest.feature.sha256) {
    throw new Error("Tampered Dev Container Feature archive: digest mismatch.");
  }
  if (sha256Hex(readFileSync(collectionPath)) !== manifest.feature.collectionSha256) {
    throw new Error("Tampered Dev Container collection metadata: digest mismatch.");
  }
  const collection = JSON.parse(readFileSync(collectionPath, "utf8"));
  const featureEntry = collection.features?.find((f) => f.id === "kiroshi");
  if (!featureEntry || featureEntry.version !== manifest.version || featureEntry.options?.packageIntegrity?.default !== manifest.npm.integrity) {
    throw new Error("Dev Container collection metadata does not pin the staged npm version and integrity.");
  }

  return { ok: true, manifest, stageRoot };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: "string" },
      "frontend-dist": { type: "string" },
      "release-input": { type: "string" },
      checks: { type: "string" },
      notes: { type: "string" },
      out: { type: "string" },
      manifest: { type: "string" },
      "npm-registry": { type: "string" },
      "allow-dirty": { type: "boolean" },
    },
  });
  const cmd = positionals[0];
  try {
    if (cmd === "stage") {
      const res = stageRelease({
        version: values.version,
        frontendDist: values["frontend-dist"],
        releaseInputFile: values["release-input"],
        checksFile: values.checks,
        notesFile: values.notes,
        outDir: values.out,
        npmRegistry: values["npm-registry"] ?? "https://registry.npmjs.org",
        allowDirty: Boolean(values["allow-dirty"]),
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (cmd === "verify") {
      const res = verifyReleaseManifest(values.manifest, { allowDirty: Boolean(values["allow-dirty"]) });
      process.stdout.write(`${JSON.stringify({ ok: res.ok, version: res.manifest.version, revision: res.manifest.kiroshiRevision }, null, 2)}\n`);
    } else {
      process.stderr.write("Usage: release-stage.mjs <stage|verify> ...\n");
      process.exit(2);
    }
  } catch (error) {
    process.stderr.write(`release-stage: ${error.message}\n`);
    process.exit(1);
  }
}
