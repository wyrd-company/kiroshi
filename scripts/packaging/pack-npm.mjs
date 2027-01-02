#!/usr/bin/env node
// Builds the exact publishable `@wyrd-company/kiroshi` npm package tarball from one accepted
// Kiroshi revision, release input, and verified frontend dist folder.
//
// Usage:
//   node scripts/packaging/pack-npm.mjs \
//     --version <semver> \
//     --frontend-dist <dir> \
//     --release-input <release-inputs/*.json> \
//     --out <dir> \
//     [--revision <40-hex-sha>]
//
// - Resolves `@wyrd-company/kiroshi-service-contract` cleanly by stripping TypeScript types into
//   pure ESM `.mjs` files inside `node_modules/@wyrd-company/kiroshi-service-contract/` and
//   declaring `bundleDependencies`, so clean installations outside this checkout need no workspace
//   `link:` protocol and hit no Node.js node_modules type-stripping restrictions.
// - Bundles `frontend/dist/`, `frontend/provenance.json`, `LICENSE`, and `NOTICE.txt`.
// - Audits the generated tarball for absence of dev state, test files, secrets, symlinks,
//   frontend source maps, and workspace link specifiers, and writes `npm-artifact.json` with
//   SHA-256 and SHA-512 SRI digests.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { buildId, listing } from "../../packages/service/src/builds.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const HEX40 = /^[0-9a-f]{40}$/u;

const FORBIDDEN_TAR_PATTERNS = [
  /(?:^|\/)\.env(?:\.|$)/u,
  /(?:^|\/)\.git(?:\/|$)/u,
  /(?:^|\/)test\//u,
  /(?:^|\/)controller\.lock$/u,
  /(?:^|\/)supervisor\.lock$/u,
  /(?:^|\/)signing-key\.pem$/u,
  /(?:^|\/)agent-key\.pem$/u,
  /(?:^|\/)controller-key\.pem$/u,
  /\.pem$/u,
  /\.key$/u,
  /(?:^|\/)credentials\//u,
];

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha512Sri(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

function readGitRevision(cwd) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
}

/**
 * Compiles `packages/service-contract/src/*.ts` into pure ESM `.mjs` inside `targetDir`,
 * rewriting sibling `.ts` import/export specifiers to `.mjs`.
 */
export function bundleServiceContract(contractRoot, targetDir, version) {
  const srcDir = join(contractRoot, "src");
  const outSrcDir = join(targetDir, "src");
  mkdirSync(outSrcDir, { recursive: true });

  const tsFiles = readdirSync(srcDir)
    .filter((name) => name.endsWith(".ts"))
    .sort();
  if (tsFiles.length === 0) {
    throw new Error(`No TypeScript sources found in ${srcDir}.`);
  }

  for (const file of tsFiles) {
    const raw = readFileSync(join(srcDir, file), "utf8");
    const stripped = stripTypeScriptTypes(raw, { mode: "strip" });
    const rewritten = stripped.replace(/(from\s+["']\.\/[^"']+)\.ts(["'])/gu, "$1.mjs$2");
    writeFileSync(join(outSrcDir, file.replace(/\.ts$/u, ".mjs")), rewritten, "utf8");
  }

  const contractPkg = JSON.parse(readFileSync(join(contractRoot, "package.json"), "utf8"));
  const manifest = {
    name: contractPkg.name,
    version,
    description: contractPkg.description,
    license: contractPkg.license ?? "Apache-2.0",
    type: "module",
    exports: {
      ".": "./src/index.mjs",
    },
    engines: {
      node: ">=26.15.1",
    },
  };
  writeFileSync(join(targetDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  if (existsSync(join(REPO_ROOT, "LICENSE"))) {
    cpSync(join(REPO_ROOT, "LICENSE"), join(targetDir, "LICENSE"));
  }
}

function copyTreeNoSymlinks(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src).sort()) {
    const from = join(src, name);
    const to = join(dest, name);
    const info = lstatSync(from);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to package symbolic link: ${from}`);
    }
    if (info.isDirectory()) {
      copyTreeNoSymlinks(from, to);
    } else if (info.isFile()) {
      cpSync(from, to);
    }
  }
}

/** Audits the contents of a packed `.tgz` archive for required assets and forbidden dev/secret files. */
export function auditNpmTarball(tarballPath) {
  const entries = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const normalized = entries.map((entry) => entry.replace(/^package\//u, ""));
  const entrySet = new Set(normalized);

  const required = [
    "package.json",
    "LICENSE",
    "NOTICE.txt",
    "bin/kiroshi-service.mjs",
    "src/main.mjs",
    "src/config/index.mjs",
    "src/config/configuration.schema.v1.json",
    "src/supervisor.mjs",
    "src/version.mjs",
    "frontend/dist/index.html",
    "frontend/dist/NOTICE.txt",
    "frontend/provenance.json",
    "node_modules/@wyrd-company/kiroshi-service-contract/package.json",
    "node_modules/@wyrd-company/kiroshi-service-contract/src/index.mjs",
  ];
  const missing = required.filter((path) => !entrySet.has(path));
  if (missing.length > 0) {
    throw new Error(`Packed npm tarball is missing required entries: ${missing.join(", ")}`);
  }

  const forbidden = normalized.filter((path) => FORBIDDEN_TAR_PATTERNS.some((pattern) => pattern.test(path)));
  if (forbidden.length > 0) {
    throw new Error(`Packed npm tarball contains forbidden dev/secret entries: ${forbidden.join(", ")}`);
  }

  const pkgJsonText = execFileSync("tar", ["-xOzf", tarballPath, "package/package.json"], { encoding: "utf8" });
  const pkg = JSON.parse(pkgJsonText);
  for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (typeof spec !== "string" || spec.startsWith("link:") || spec.startsWith("workspace:") || spec.startsWith("file:")) {
      throw new Error(`Packed package.json has non-publishable dependency specifier ${dep}: ${spec}`);
    }
  }
  if (!Array.isArray(pkg.bundleDependencies) || !pkg.bundleDependencies.includes("@wyrd-company/kiroshi-service-contract")) {
    throw new Error("Packed package.json must list @wyrd-company/kiroshi-service-contract in bundleDependencies.");
  }

  // Ensure no TypeScript sources remain inside bundled node_modules (Node 26 rejects .ts in node_modules).
  const tsInNodeModules = normalized.filter((path) => path.startsWith("node_modules/") && path.endsWith(".ts"));
  if (tsInNodeModules.length > 0) {
    throw new Error(`Bundled node_modules contains TypeScript files: ${tsInNodeModules.join(", ")}`);
  }

  // Ensure no source maps are shipped in frontend/dist/.
  const frontendSourceMaps = normalized.filter((path) => path.startsWith("frontend/dist/") && /\.map$/iu.test(path));
  if (frontendSourceMaps.length > 0) {
    throw new Error(
      `Packed npm tarball contains forbidden source maps in frontend/dist/: ${frontendSourceMaps.slice(0, 10).join(", ")}${frontendSourceMaps.length > 10 ? ` (+${frontendSourceMaps.length - 10} more)` : ""}`,
    );
  }

  return { entryCount: normalized.length, entries: normalized, packageJson: pkg };
}

/**
 * Stages and packs `@wyrd-company/kiroshi@<version>` into `outDir`.
 * Returns the artifact descriptor written to `<outDir>/npm-artifact.json`.
 */
export function packKiroshiNpm({
  version,
  frontendDist,
  releaseInputFile,
  outDir,
  revision = null,
  repoRoot = REPO_ROOT,
}) {
  if (!SEMVER.test(version ?? "")) {
    throw new Error(`--version must be a valid semantic version, got ${JSON.stringify(version)}.`);
  }
  const distDir = resolve(frontendDist);
  if (!existsSync(join(distDir, "index.html"))) {
    throw new Error(`Frontend dist folder ${distDir} has no index.html at its root.`);
  }
  const distNoticePath = join(distDir, "NOTICE.txt");
  if (!existsSync(distNoticePath)) {
    throw new Error(`Frontend dist folder ${distDir} is missing required NOTICE.txt.`);
  }
  const distNoticeText = readFileSync(distNoticePath, "utf8");
  if (!distNoticeText.includes("unofficial build of the T3 Code web app")) {
    throw new Error(`${distNoticePath} does not contain the Kiroshi unofficial-build statement.`);
  }
  if (!distNoticeText.includes("MIT License")) {
    throw new Error(`${distNoticePath} does not contain the upstream MIT License notice.`);
  }

  const inputPath = resolve(releaseInputFile);
  if (!existsSync(inputPath)) {
    throw new Error(`Release input file not found: ${inputPath}`);
  }
  const inputRaw = readFileSync(inputPath, "utf8");
  const releaseInput = JSON.parse(inputRaw);
  const kiroshiRevision = revision ?? readGitRevision(repoRoot);
  if (!HEX40.test(kiroshiRevision)) {
    throw new Error(`Kiroshi revision must be a 40-character git commit SHA, got ${JSON.stringify(kiroshiRevision)}.`);
  }

  const output = resolve(outDir);
  const stageDir = join(output, "stage");
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  const serviceRoot = join(repoRoot, "packages", "service");
  const contractRoot = join(repoRoot, "packages", "service-contract");
  const servicePkg = JSON.parse(readFileSync(join(serviceRoot, "package.json"), "utf8"));
  const rootLicensePath = join(repoRoot, "LICENSE");
  if (!existsSync(rootLicensePath)) {
    throw new Error(`Root LICENSE file not found at ${rootLicensePath}.`);
  }

  // Copy runtime-only service files (never test/, node_modules/, or local dev state).
  copyTreeNoSymlinks(join(serviceRoot, "bin"), join(stageDir, "bin"));
  copyTreeNoSymlinks(join(serviceRoot, "src"), join(stageDir, "src"));
  if (existsSync(join(serviceRoot, "docs"))) {
    copyTreeNoSymlinks(join(serviceRoot, "docs"), join(stageDir, "docs"));
  }
  cpSync(join(serviceRoot, "README.md"), join(stageDir, "README.md"));
  cpSync(rootLicensePath, join(stageDir, "LICENSE"));
  cpSync(distNoticePath, join(stageDir, "NOTICE.txt"));

  // Bundle compiled pure-ESM service-contract inside package node_modules.
  const bundledContractDir = join(stageDir, "node_modules", "@wyrd-company", "kiroshi-service-contract");
  bundleServiceContract(contractRoot, bundledContractDir, version);

  // Copy verified frontend dist and record exact build provenance.
  const stagedFrontendDist = join(stageDir, "frontend", "dist");
  copyTreeNoSymlinks(distDir, stagedFrontendDist);
  const distListing = listing(stagedFrontendDist);
  const frontendBuildId = buildId(distListing);
  const frontendFileCount = distListing.split("\n").filter(Boolean).length;

  const provenance = {
    schema: 1,
    kiroshiVersion: version,
    kiroshiRevision,
    releaseInput: {
      path: relative(repoRoot, inputPath).split(sep).join("/"),
      tag: releaseInput.tag,
      commit: releaseInput.commit,
      tree: releaseInput.tree,
      version: releaseInput.version,
      sha256: sha256Hex(Buffer.from(inputRaw, "utf8")),
    },
    frontendBuild: {
      id: frontendBuildId,
      files: frontendFileCount,
      noticeSha256: sha256Hex(readFileSync(distNoticePath)),
    },
    nodeVersion: releaseInput.toolchain?.node ?? "26.15.1",
  };
  writeFileSync(join(stageDir, "frontend", "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`, "utf8");

  // Build clean publishable package.json with pinned runtime dependencies and bundled contract.
  const runtimeDeps = {};
  for (const [dep, spec] of Object.entries(servicePkg.dependencies ?? {})) {
    if (dep === "@wyrd-company/kiroshi-service-contract") {
      runtimeDeps[dep] = version;
    } else {
      runtimeDeps[dep] = spec;
    }
  }
  const packedManifest = {
    name: "@wyrd-company/kiroshi",
    version,
    description: servicePkg.description,
    license: servicePkg.license ?? "Apache-2.0",
    type: "module",
    bin: {
      kiroshi: "./bin/kiroshi-service.mjs",
      "kiroshi-service": "./bin/kiroshi-service.mjs",
    },
    exports: {
      ".": "./src/main.mjs",
      "./config": "./src/config/index.mjs",
      "./protocol": "./src/protocol.mjs",
      "./runtime": "./src/runtime/index.mjs",
      "./plugins": "./src/plugins/index.mjs",
      "./supervisor": "./src/supervisor.mjs",
      "./version": "./src/version.mjs",
    },
    files: ["bin/", "src/", "frontend/", "docs/", "README.md", "LICENSE", "NOTICE.txt"],
    dependencies: runtimeDeps,
    bundleDependencies: ["@wyrd-company/kiroshi-service-contract"],
    engines: {
      node: `>=${releaseInput.toolchain?.node ?? "26.15.1"}`,
    },
    // The Dev Container Feature reads it: this Agent answers on the local socket, so an update can wait
    // for its calls and is kept only once it has started. Add `stateReadableFrom`, the oldest release that
    // can read what this one saves, when an older one cannot: an update from before it is then refused.
    kiroshiUpdate: { handoff: 1 },
    repository: {
      type: "git",
      url: "https://github.com/wyrd-company/kiroshi.git",
    },
    publishConfig: {
      access: "public",
    },
  };
  writeFileSync(join(stageDir, "package.json"), `${JSON.stringify(packedManifest, null, 2)}\n`, "utf8");

  // Pack tarball using npm pack inside stageDir (never touches repo checkout).
  const packOut = execFileSync("npm", ["pack", "--json", "--pack-destination", output], {
    cwd: stageDir,
    encoding: "utf8",
    env: { ...process.env, npm_config_loglevel: "error" },
  });
  const packMeta = JSON.parse(packOut);
  const entry = Array.isArray(packMeta) ? packMeta[0] : packMeta;
  const tarballFilename = entry.filename;
  const tarballPath = join(output, tarballFilename);
  const tarballBytes = readFileSync(tarballPath);
  const sha256 = sha256Hex(tarballBytes);
  const integrity = sha512Sri(tarballBytes);

  const audit = auditNpmTarball(tarballPath);

  const artifact = {
    schema: 1,
    name: packedManifest.name,
    version,
    tarball: tarballFilename,
    tarballPath,
    size: tarballBytes.length,
    sha256,
    integrity,
    entryCount: audit.entryCount,
    provenance,
  };
  writeFileSync(join(output, "npm-artifact.json"), `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  return artifact;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      version: { type: "string" },
      "frontend-dist": { type: "string" },
      "release-input": { type: "string" },
      out: { type: "string" },
      revision: { type: "string" },
    },
  });
  if (!values.version || !values["frontend-dist"] || !values["release-input"] || !values.out) {
    process.stderr.write(
      "Usage: pack-npm.mjs --version <semver> --frontend-dist <dir> --release-input <file> --out <dir> [--revision <sha>]\n",
    );
    process.exit(2);
  }
  try {
    const artifact = packKiroshiNpm({
      version: values.version,
      frontendDist: values["frontend-dist"],
      releaseInputFile: values["release-input"],
      outDir: values.out,
      revision: values.revision ?? null,
    });
    process.stdout.write(`${JSON.stringify(artifact, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`pack-npm: ${error.message}\n`);
    process.exit(1);
  }
}
