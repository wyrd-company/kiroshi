#!/usr/bin/env node
// Release staging and verification automation for Kiroshi (Tasks 24–27).
//
// Binds ONE accepted Kiroshi revision, release input, checks record (bound to that revision),
// passing derivation build report (`report.json` from `scripts/kiroshi-build.mjs build`), release
// notes, and verified frontend dist across all three delivery formats under one semantic version:
//   1. npm package (`@wyrd-company/kiroshi`)
//   2. GHCR container image (`ghcr.io/wyrd-company/kiroshi`)
//   3. Dev Container Feature (`ghcr.io/wyrd-company/kiroshi-features/kiroshi`)
//
// `verifyReleaseManifest` inspects the actual packed npm tarball, embedded `provenance.json`,
// archived `devcontainer-feature.json`, `devcontainer-collection.json`, checks record, derivation
// report, release notes, and release input — refusing moved inputs, incomplete releases, or any
// cross-format version/digest/registry drift.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { buildId, listing } from "../../packages/service/src/builds.mjs";
import { auditNpmTarball, packKiroshiNpm } from "./pack-npm.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HEX40 = /^[0-9a-f]{40}$/u;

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

export function normalizeRegistryUrl(urlText) {
  const parsed = new URL(urlText.includes("://") ? urlText : `http://${urlText}`);
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}`;
}

function readGitHead(repoRoot) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
}

function isWorktreeClean(repoRoot) {
  return execFileSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" }).trim() === "";
}

function readTarJsonEntry(tarballPath, candidateEntries) {
  const listingText = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" });
  const entries = new Set(listingText.split("\n").map((l) => l.trim()).filter(Boolean));
  const target = candidateEntries.find((name) => entries.has(name));
  if (!target) {
    throw new Error(`Archive ${tarballPath} is missing expected entry (${candidateEntries.join(" or ")}).`);
  }
  return JSON.parse(execFileSync("tar", ["-xOzf", tarballPath, target], { encoding: "utf8" }));
}

/**
 * Validates that a derivation build report (`report.json` produced by `scripts/kiroshi-build.mjs build`)
 * passed cleanly for `kiroshiRevision` and `releaseInput` (matching `inputSha256`) and matches the
 * exact SHA-256 listing digest and file count of `frontendDist`.
 */
export function validateDerivationReport({
  report,
  kiroshiRevision,
  releaseInput,
  inputSha256,
  distSha256,
  distFiles,
  allowDirty = false,
}) {
  if (!report || typeof report !== "object") {
    throw new Error("Derivation report is missing or invalid JSON.");
  }
  if (report.kind !== "kiroshi-build") {
    throw new Error(`Derivation report kind must be "kiroshi-build", got ${JSON.stringify(report.kind)}.`);
  }
  if (report.result !== "passed") {
    throw new Error(`Derivation report did not pass (result=${JSON.stringify(report.result)}).`);
  }
  if (report.kiroshi?.revision !== kiroshiRevision) {
    throw new Error(`Derivation report revision ${JSON.stringify(report.kiroshi?.revision)} does not match staged revision ${kiroshiRevision}.`);
  }
  if (!allowDirty && report.kiroshi?.dirty) {
    throw new Error("Derivation report was built from a dirty Kiroshi checkout.");
  }
  if (report.inputSha256 !== inputSha256) {
    throw new Error(`Derivation report inputSha256 ${JSON.stringify(report.inputSha256)} does not match release input sha256 ${inputSha256}.`);
  }
  if (
    report.input?.tag !== releaseInput.tag ||
    report.input?.commit !== releaseInput.commit ||
    report.input?.tree !== releaseInput.tree ||
    report.input?.version !== releaseInput.version
  ) {
    throw new Error(
      `Derivation report release input (${report.input?.tag}@${report.input?.commit}) does not match ${releaseInput.tag}@${releaseInput.commit}.`,
    );
  }
  if (report.output?.sha256 !== distSha256) {
    throw new Error(`Frontend dist sha256 ${distSha256} does not match derivation report output sha256 ${JSON.stringify(report.output?.sha256)}.`);
  }
  if (report.output?.files !== distFiles) {
    throw new Error(`Frontend dist file count ${distFiles} does not match derivation report output files ${JSON.stringify(report.output?.files)}.`);
  }
  if (Array.isArray(report.identity?.problems) && report.identity.problems.length > 0) {
    throw new Error(`Derivation report recorded identity problems: ${report.identity.problems.join("; ")}`);
  }
}

/**
 * Stages the Dev Container Feature archive (`devcontainer-feature-kiroshi-<version>.tgz`) and
 * collection metadata (`devcontainer-collection.json`) pinned to the exact npm version, SHA-512
 * integrity, and normalized npm registry URL.
 */
export function stageDevContainerFeature({
  version,
  npmIntegrity,
  npmRegistry = "https://registry.npmjs.org",
  outDir,
  repoRoot = REPO_ROOT,
}) {
  const normalizedNpmRegistry = normalizeRegistryUrl(npmRegistry);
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
  meta.options.npmRegistry.default = normalizedNpmRegistry;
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
    npmRegistry: normalizedNpmRegistry,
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
 * Stages a complete release candidate from one accepted revision, release input, passing
 * derivation build report, verified frontend dist, revision-bound checks record, and release notes.
 */
export function stageRelease({
  version,
  frontendDist,
  derivationReportFile,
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
  const inputSha256 = sha256Hex(inputBytes);
  const releaseInput = JSON.parse(inputBytes.toString("utf8"));

  if (!checksFile || !existsSync(resolve(checksFile))) {
    throw new Error("A checks record JSON file (--checks) is required to stage a release.");
  }
  const checksRaw = readFileSync(resolve(checksFile), "utf8");
  const checks = JSON.parse(checksRaw);
  if (typeof checks.revision !== "string" || !HEX40.test(checks.revision)) {
    throw new Error("Incomplete release: checks record must explicitly specify a 40-character git revision.");
  }
  if (checks.revision !== kiroshiRevision) {
    throw new Error(`Checks record revision ${checks.revision} does not match staged revision ${kiroshiRevision}.`);
  }
  for (const required of REQUIRED_CHECKS) {
    if (checks?.[required]?.status !== "passed") {
      throw new Error(`Incomplete release: required check "${required}" is missing or did not pass.`);
    }
  }

  if (!derivationReportFile || !existsSync(resolve(derivationReportFile))) {
    throw new Error("A passing derivation report JSON file (--derivation-report) from scripts/kiroshi-build.mjs build is required to stage a release.");
  }
  const derivationReportRaw = readFileSync(resolve(derivationReportFile), "utf8");
  const derivationReport = JSON.parse(derivationReportRaw);
  const distDir = resolve(frontendDist);
  const distListing = listing(distDir);
  const distSha256 = buildId(distListing);
  const distFiles = distListing.split("\n").filter(Boolean).length;
  validateDerivationReport({
    report: derivationReport,
    kiroshiRevision,
    releaseInput,
    inputSha256,
    distSha256,
    distFiles,
    allowDirty,
  });

  if (!notesFile || !existsSync(resolve(notesFile))) {
    throw new Error("Release notes file (--notes) is required to stage a release.");
  }
  const notesText = readFileSync(resolve(notesFile), "utf8").trim();
  if (!notesText) throw new Error("Release notes file is empty.");

  const output = resolve(outDir);
  mkdirSync(output, { recursive: true });
  const normalizedNpmRegistry = normalizeRegistryUrl(npmRegistry);

  const npmOutDir = join(output, "npm");
  const npmArtifact = packKiroshiNpm({
    version,
    frontendDist: distDir,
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
    npmRegistry: normalizedNpmRegistry,
    outDir: featureOutDir,
    repoRoot,
  });

  const stagedNotesPath = join(output, "RELEASE_NOTES.md");
  writeFileSync(stagedNotesPath, `${notesText}\n`, "utf8");
  const stagedChecksPath = join(output, "checks.json");
  writeFileSync(stagedChecksPath, `${JSON.stringify(checks, null, 2)}\n`, "utf8");
  const stagedReportPath = join(output, "derivation-report.json");
  writeFileSync(stagedReportPath, `${JSON.stringify(derivationReport, null, 2)}\n`, "utf8");

  const manifest = {
    schema: 2,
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
      sha256: inputSha256,
    },
    derivationReport: {
      path: "derivation-report.json",
      sha256: sha256Hex(readFileSync(stagedReportPath)),
      outputSha256: distSha256,
      outputFiles: distFiles,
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
      npmRegistry: normalizedNpmRegistry,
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
 * Verifies a staged `release-manifest.json` deeply against the current repository, release input,
 * derivation report, checks, notes, packed npm archive contents, archived Feature metadata, and
 * collection metadata. Throws on any moved input, tampered digest, cross-format mismatch, or
 * incomplete release.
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
  const currentInputBytes = readFileSync(inputPath);
  const currentInputSha = sha256Hex(currentInputBytes);
  if (currentInputSha !== manifest.releaseInput.sha256) {
    throw new Error(`Moved release input: ${inputPath} sha256 changed from ${manifest.releaseInput.sha256} to ${currentInputSha}.`);
  }
  const releaseInput = JSON.parse(currentInputBytes.toString("utf8"));

  // Verify derivation report is present, intact, and bound to this revision & release input.
  const reportPath = join(stageRoot, manifest.derivationReport?.path ?? "");
  if (!manifest.derivationReport?.path || !existsSync(reportPath)) {
    throw new Error("Incomplete release: staged derivation report is missing.");
  }
  const reportBytes = readFileSync(reportPath);
  if (sha256Hex(reportBytes) !== manifest.derivationReport.sha256) {
    throw new Error("Staged derivation report digest mismatch.");
  }
  const derivationReport = JSON.parse(reportBytes.toString("utf8"));
  validateDerivationReport({
    report: derivationReport,
    kiroshiRevision: manifest.kiroshiRevision,
    releaseInput,
    inputSha256: currentInputSha,
    distSha256: manifest.derivationReport.outputSha256,
    distFiles: manifest.derivationReport.outputFiles,
    allowDirty,
  });

  // Verify release notes and required checks are intact and bound to this revision.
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
  if (typeof checks.revision !== "string" || checks.revision !== manifest.kiroshiRevision) {
    throw new Error(`Checks record revision ${JSON.stringify(checks.revision)} does not match manifest revision ${manifest.kiroshiRevision}.`);
  }
  for (const required of REQUIRED_CHECKS) {
    if (checks?.[required]?.status !== "passed") {
      throw new Error(`Incomplete release: required check "${required}" did not pass.`);
    }
  }

  // Verify npm tarball digest, audit, packed package.json, and embedded frontend/provenance.json.
  const npmTarballPath = join(stageRoot, manifest.npm.tarball);
  if (!existsSync(npmTarballPath)) {
    throw new Error(`Incomplete release: npm tarball missing at ${npmTarballPath}`);
  }
  const npmBytes = readFileSync(npmTarballPath);
  if (sha256Hex(npmBytes) !== manifest.npm.sha256 || sha512Sri(npmBytes) !== manifest.npm.integrity) {
    throw new Error("Tampered npm tarball: digest does not match release manifest.");
  }
  const npmAudit = auditNpmTarball(npmTarballPath);
  if (npmAudit.packageJson.name !== "@wyrd-company/kiroshi" || npmAudit.packageJson.version !== manifest.version) {
    throw new Error(
      `Packed npm package.json (${npmAudit.packageJson.name}@${npmAudit.packageJson.version}) does not match release version ${manifest.version}.`,
    );
  }
  if (npmAudit.packageJson.dependencies?.["@wyrd-company/kiroshi-service-contract"] !== manifest.version) {
    throw new Error("Packed npm package.json bundled service-contract version does not match release version.");
  }
  const packedProvenance = readTarJsonEntry(npmTarballPath, ["package/frontend/provenance.json"]);
  if (
    packedProvenance.kiroshiVersion !== manifest.version ||
    packedProvenance.kiroshiRevision !== manifest.kiroshiRevision ||
    packedProvenance.releaseInput?.tag !== manifest.releaseInput.tag ||
    packedProvenance.releaseInput?.commit !== manifest.releaseInput.commit ||
    packedProvenance.releaseInput?.sha256 !== manifest.releaseInput.sha256 ||
    packedProvenance.frontendBuild?.id !== manifest.derivationReport.outputSha256 ||
    packedProvenance.frontendBuild?.files !== manifest.derivationReport.outputFiles
  ) {
    throw new Error("Packed npm frontend/provenance.json does not match the release manifest and derivation report.");
  }

  // Verify exact version & digest alignment across npm, image, and Dev Container Feature.
  if (
    manifest.npm.version !== manifest.version ||
    manifest.image.tag !== manifest.version ||
    manifest.image.npmVersion !== manifest.version ||
    manifest.image.npmSha256 !== manifest.npm.sha256 ||
    manifest.image.npmIntegrity !== manifest.npm.integrity
  ) {
    throw new Error("Cross-format mismatch: image binding diverges from staged npm package.");
  }
  if (
    manifest.feature.tag !== manifest.version ||
    manifest.feature.npmVersion !== manifest.version ||
    manifest.feature.npmIntegrity !== manifest.npm.integrity ||
    !manifest.feature.npmRegistry
  ) {
    throw new Error("Cross-format mismatch: Dev Container Feature binding diverges from staged npm package.");
  }
  if (manifest.image.repository === manifest.feature.collectionRepository) {
    throw new Error("Registry namespace collision: container image and Feature collection must not share the same repository.");
  }

  // Verify staged Feature archive digests AND inspect archived devcontainer-feature.json inside the tarball.
  const featureTarballPath = join(stageRoot, manifest.feature.tarball);
  const collectionPath = join(stageRoot, manifest.feature.collectionFile);
  if (!existsSync(featureTarballPath) || !existsSync(collectionPath)) {
    throw new Error("Incomplete release: staged Dev Container Feature archive or collection metadata is missing.");
  }
  const featureBytes = readFileSync(featureTarballPath);
  if (sha256Hex(featureBytes) !== manifest.feature.sha256 || sha512Sri(featureBytes) !== manifest.feature.integrity) {
    throw new Error("Tampered Dev Container Feature archive: digest mismatch.");
  }
  const archivedFeature = readTarJsonEntry(featureTarballPath, ["./devcontainer-feature.json", "devcontainer-feature.json"]);
  const normalizedFeatureReg = normalizeRegistryUrl(manifest.feature.npmRegistry);
  if (
    archivedFeature.id !== "kiroshi" ||
    archivedFeature.version !== manifest.version ||
    archivedFeature.options?.version?.default !== manifest.version ||
    archivedFeature.options?.packageIntegrity?.default !== manifest.npm.integrity ||
    normalizeRegistryUrl(archivedFeature.options?.npmRegistry?.default ?? "") !== normalizedFeatureReg
  ) {
    throw new Error("Archived devcontainer-feature.json does not match the release version, npm integrity, and npm registry.");
  }

  if (sha256Hex(readFileSync(collectionPath)) !== manifest.feature.collectionSha256) {
    throw new Error("Tampered Dev Container collection metadata: digest mismatch.");
  }
  const collection = JSON.parse(readFileSync(collectionPath, "utf8"));
  const featureEntry = collection.features?.find((f) => f.id === "kiroshi");
  if (
    !featureEntry ||
    featureEntry.version !== manifest.version ||
    featureEntry.options?.version?.default !== manifest.version ||
    featureEntry.options?.packageIntegrity?.default !== manifest.npm.integrity ||
    normalizeRegistryUrl(featureEntry.options?.npmRegistry?.default ?? "") !== normalizedFeatureReg
  ) {
    throw new Error("Dev Container collection metadata does not match the archived Feature and staged npm release.");
  }

  return { ok: true, manifest, stageRoot };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      version: { type: "string" },
      "frontend-dist": { type: "string" },
      "derivation-report": { type: "string" },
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
        derivationReportFile: values["derivation-report"],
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
