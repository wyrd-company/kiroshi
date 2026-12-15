// Release inputs: the upstream T3 Code release a Kiroshi build starts from.
//
// A release input file in release-inputs/ names an upstream tag, the commit it must resolve
// to, the toolchain and lockfile at that commit, the matching Desktop and server downloads,
// and how every build variable the web app reads is set. This module validates those files
// and holds the checks that run before anything is built from them. It has no dependencies
// beyond Node.js and Git, so it runs on a clean machine before the upstream toolchain exists.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const SCHEMA_VERSION = 1;

// Capabilities a release needs before Kiroshi can build from it. Each probe reads a file at
// the release commit; a probe with `contains` also needs that text in the file. A release
// that fails any probe is rejected before its dependencies are installed.
export const REQUIRED_CAPABILITIES = [
  {
    id: "desktop-custom-frontend",
    summary: "Desktop loads a custom frontend from a build folder or a signed development URL (View → Use Custom Frontend…)",
    introducedIn: "7198bdf27eace7697d224556ce066c715bb6f6e9",
    probes: [
      { path: "apps/desktop/src/app/DesktopCustomFrontend.ts" },
      { path: "apps/desktop/src/electron/FrontendServer.ts" },
      { path: "apps/desktop/src/window/DesktopApplicationMenu.ts", contains: "Use Custom Frontend…" },
      { path: "apps/desktop/src/preload.ts", contains: "restoreBundledFrontend" },
      { path: "packages/shared/src/devProxy.ts" },
      { path: "apps/web/vite/desktopFrontend.ts" },
    ],
  },
];

// Where the web build reads its variables, as the release routine design lists them.
export const BUILD_INPUT_SOURCES = ["apps/web/vite.config.ts", "apps/web/vite", "scripts/lib/public-config.ts", "apps/web/src"];
// Vite sets these itself. They cannot be supplied from the environment.
export const VITE_BUILT_INS = new Set(["BASE_URL", "DEV", "MODE", "PROD", "SSR"]);
// Files the upstream build merges into its environment from the checkout root.
export const FORBIDDEN_ENV_FILES = [".env", ".env.local"];

const HEX40 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;
const VERSION = /^\d+\.\d+\.\d+$/;
// A stable or prerelease version, such as 0.1.16 or 0.1.17-nightly.20261215.6275.
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const VAR_NAME = /^[A-Z_][A-Z0-9_]*$/;

// An error the caller can fix by changing the release input or the command line.
export class InputError extends Error {}
// A release, toolchain or machine that does not meet a prerequisite. Nothing was built.
export class PrerequisiteError extends Error {
  constructor(check, message) {
    super(message);
    this.check = check;
  }
}

// Returns every problem with a parsed release input, or an empty list.
export function validateReleaseInput(input) {
  const problems = [];
  const need = (condition, message) => {
    if (!condition) problems.push(message);
  };
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isObject(input)) return ["the release input must be a JSON object"];

  need(input.schema === SCHEMA_VERSION, `schema must be ${SCHEMA_VERSION}`);
  need(typeof input.upstream === "string" && input.upstream.length > 0, "upstream must name the upstream Git repository");
  need(typeof input.tag === "string" && /^v/.test(input.tag) && RELEASE_VERSION.test(input.tag.slice(1)), "tag must be a release tag such as v0.1.16");
  need(typeof input.commit === "string" && HEX40.test(input.commit), "commit must be a full 40-character commit hash");
  need(typeof input.tree === "string" && HEX40.test(input.tree), "tree must be the commit's full 40-character tree hash");
  need(typeof input.version === "string" && RELEASE_VERSION.test(input.version), "version must be the release version, such as 0.1.16");
  if (typeof input.tag === "string" && typeof input.version === "string") {
    need(input.tag === `v${input.version}`, `tag ${input.tag} must be v followed by version ${input.version}`);
  }

  const toolchain = input.toolchain;
  need(isObject(toolchain), "toolchain must list node and packageManager");
  if (isObject(toolchain)) {
    need(typeof toolchain.node === "string" && VERSION.test(toolchain.node), "toolchain.node must be an exact Node.js version");
    need(
      typeof toolchain.packageManager === "string" && /^pnpm@\d+\.\d+\.\d+$/.test(toolchain.packageManager),
      "toolchain.packageManager must be an exact pnpm version, such as pnpm@12.26.0",
    );
  }

  need(isObject(input.lockfile), "lockfile must name the lockfile and its sha256");
  if (isObject(input.lockfile)) {
    need(input.lockfile.path === "pnpm-lock.yaml", "lockfile.path must be pnpm-lock.yaml");
    need(typeof input.lockfile.sha256 === "string" && SHA256.test(input.lockfile.sha256), "lockfile.sha256 must be a sha256 hex digest");
  }

  for (const kind of ["desktop", "server"]) {
    const release = input[kind];
    need(isObject(release), `${kind} must name its version and downloads`);
    if (!isObject(release)) continue;
    need(release.version === input.version, `${kind}.version must equal version ${input.version}`);
    need(typeof release.release === "string" && /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/tag\/[^/]+$/.test(release.release), `${kind}.release must be the GitHub release page`);
    need(isObject(release.assets) && Object.keys(release.assets).length > 0, `${kind}.assets must list at least one platform`);
    for (const [platform, asset] of Object.entries(isObject(release.assets) ? release.assets : {})) {
      const where = `${kind}.assets.${platform}`;
      need(isObject(asset) && typeof asset.name === "string" && asset.name.length > 0, `${where}.name must name the download`);
      if (!isObject(asset)) continue;
      need(Number.isInteger(asset.size) && asset.size > 0, `${where}.size must be the byte count`);
      need(typeof asset.sha256 === "string" && SHA256.test(asset.sha256), `${where}.sha256 must be a sha256 hex digest`);
      if (kind === "desktop") {
        need(typeof asset.sha512 === "string" && SHA512_BASE64.test(asset.sha512), `${where}.sha512 must be the base64 sha512 digest the update manifest lists`);
        need(typeof asset.updateManifest === "string" && /^(?:latest|nightly)[\w.-]*\.yml$/.test(asset.updateManifest), `${where}.updateManifest must name the platform update manifest, such as latest-linux.yml`);
      } else {
        need(asset.checksums === "SHA256SUMS", `${where}.checksums must be SHA256SUMS`);
      }
    }
  }

  if (input.reference !== undefined) {
    need(isObject(input.reference), "reference must record the expected build output");
    if (isObject(input.reference)) {
      need(typeof input.reference.canonicalSha256 === "string" && SHA256.test(input.reference.canonicalSha256), "reference.canonicalSha256 must be a sha256 hex digest");
      need(Number.isInteger(input.reference.files) && input.reference.files > 0, "reference.files must be the number of output files");
    }
  }

  const build = input.build;
  need(isObject(build), "build must give the workspace and its environment");
  if (isObject(build)) {
    need(build.workspace === "apps/web", "build.workspace must be apps/web");
    need(isObject(build.environment), "build.environment must classify each build variable as a string value or null for unset");
    for (const [name, value] of Object.entries(isObject(build.environment) ? build.environment : {})) {
      need(VAR_NAME.test(name), `build.environment key ${name} must be an environment variable name`);
      need(value === null || typeof value === "string", `build.environment.${name} must be a string value or null for unset`);
    }
    if (isObject(build.environment) && typeof input.version === "string") {
      need(build.environment.APP_VERSION === input.version, `build.environment.APP_VERSION must be ${input.version}`);
    }
  }
  return problems;
}

export function loadReleaseInput(path) {
  let input;
  try {
    input = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new InputError(`Cannot read release input ${path}: ${error.message}`);
  }
  const problems = validateReleaseInput(input);
  if (problems.length > 0) {
    throw new InputError(`Release input ${path} is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
  return input;
}

export const git = (args, options = {}) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, ...options });

// Resolves a tag in a remote or local repository to the commit it names, peeling annotated
// tags. Returns null when the repository has no such tag.
export function resolveTag(repository, tag) {
  const lines = git(["ls-remote", "--tags", repository, `refs/tags/${tag}`, `refs/tags/${tag}^{}`])
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(/\s+/));
  const peeled = lines.find(([, ref]) => ref === `refs/tags/${tag}^{}`);
  const direct = lines.find(([, ref]) => ref === `refs/tags/${tag}`);
  return (peeled ?? direct)?.[0] ?? null;
}

export function checkTagRevision(input, resolvedCommit) {
  if (resolvedCommit === null) {
    throw new PrerequisiteError("tag-revision", `Tag ${input.tag} does not exist in ${input.upstream}. Check the tag name in the release input.`);
  }
  if (resolvedCommit !== input.commit) {
    throw new PrerequisiteError(
      "tag-revision",
      `Tag ${input.tag} resolves to ${resolvedCommit} in ${input.upstream}, but the release input expects ${input.commit}. ` +
        "The tag was moved or the input names the wrong commit: confirm the release upstream before changing the input.",
    );
  }
}

// Reads a file at a commit in a local repository, or returns null when it is absent.
export function readAtCommit(gitDir, commit, path) {
  try {
    return git(["--git-dir", gitDir, "show", `${commit}:${path}`]);
  } catch {
    return null;
  }
}

export function listAtCommit(gitDir, commit, paths) {
  return git(["--git-dir", gitDir, "ls-tree", "-r", "--name-only", commit, "--", ...paths]).split("\n").filter(Boolean);
}

// Returns one entry per required capability with the probes the release fails.
export function probeCapabilities(read, capabilities = REQUIRED_CAPABILITIES) {
  return capabilities.map((capability) => {
    const missing = [];
    for (const probe of capability.probes) {
      const text = read(probe.path);
      if (text === null) missing.push(`${probe.path} is absent`);
      else if (probe.contains !== undefined && !text.includes(probe.contains)) missing.push(`${probe.path} does not contain "${probe.contains}"`);
    }
    return { id: capability.id, summary: capability.summary, introducedIn: capability.introducedIn, missing };
  });
}

export function checkCapabilities(input, results) {
  const failed = results.filter((result) => result.missing.length > 0);
  if (failed.length === 0) return;
  throw new PrerequisiteError(
    "capabilities",
    failed
      .map(
        (result) =>
          `${input.tag} (${input.commit.slice(0, 12)}) lacks ${result.id}: ${result.summary}. ` +
          `Upstream added it in ${result.introducedIn.slice(0, 10)}. Missing: ${result.missing.join("; ")}. ` +
          "Choose a release whose Desktop has this capability.",
      )
      .join("\n"),
  );
}

// Finds every environment variable a source file reads: process.env and import.meta.env
// members, the repository environment object the web config builds, and the quoted names
// scripts/lib/public-config.ts looks up.
export function scanBuildVariables(path, text) {
  const names = new Set();
  const member = /\b(?:process\.env|import\.meta\.env|repoEnv|baseEnv)(?:\?\.|\.)([A-Za-z_][A-Za-z0-9_]*)/g;
  const indexed = /\b(?:process\.env|import\.meta\.env|repoEnv|baseEnv)\??\.?\[\s*["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\s*\]/g;
  for (const pattern of [member, indexed]) for (const match of text.matchAll(pattern)) names.add(match[1]);
  if (path === "scripts/lib/public-config.ts") {
    for (const match of text.matchAll(/["']([A-Z][A-Z0-9_]*_[A-Z0-9_]+)["']/g)) names.add(match[1]);
  }
  for (const name of VITE_BUILT_INS) names.delete(name);
  return names;
}

export function isBuildSource(path) {
  return /\.(?:[cm]?[jt]sx?)$/.test(path) && !/\.(?:test|browser\.test)\.[cm]?[jt]sx?$/.test(path) && !path.includes("/__tests__/");
}

// Scans the build sources at a commit, returning each variable with the files that read it.
export function scanBuildInputsAtCommit(gitDir, commit) {
  const found = new Map();
  for (const path of listAtCommit(gitDir, commit, BUILD_INPUT_SOURCES).filter(isBuildSource)) {
    for (const name of scanBuildVariables(path, readAtCommit(gitDir, commit, path) ?? "")) {
      if (!found.has(name)) found.set(name, new Set());
      found.get(name).add(path);
    }
  }
  return found;
}

// Splits the scanned variables into those the release input sets, leaves unset and omits.
export function classifyBuildInputs(scanned, environment) {
  const set = {};
  const unset = [];
  const unclassified = [];
  for (const name of [...scanned.keys()].sort()) {
    if (!Object.hasOwn(environment, name)) unclassified.push({ name, files: [...scanned.get(name)].sort() });
    else if (environment[name] === null) unset.push(name);
    else set[name] = environment[name];
  }
  const notRead = Object.keys(environment)
    .filter((name) => !scanned.has(name))
    .sort();
  return { set, unset, unclassified, notRead };
}

export function checkBuildInputs(input, classification) {
  if (classification.unclassified.length === 0) return;
  throw new PrerequisiteError(
    "build-inputs",
    `${input.tag} reads build variables the release input does not classify:\n` +
      classification.unclassified.map(({ name, files }) => `  - ${name} (read in ${files.join(", ")})`).join("\n") +
      "\nAdd each to build.environment with its value, or null to keep it unset, after checking how the build uses it.",
  );
}

// Compares the toolchain and lockfile the release commit declares with the release input.
export function checkDeclaredToolchain(input, { packageJson, lockfile }) {
  const problems = [];
  let manifest;
  try {
    manifest = JSON.parse(packageJson ?? "");
  } catch {
    problems.push("package.json at the release commit cannot be read");
  }
  if (manifest) {
    if (manifest.engines?.node !== input.toolchain.node) {
      problems.push(`package.json engines.node is ${manifest.engines?.node}, the release input says ${input.toolchain.node}`);
    }
    if (manifest.packageManager !== input.toolchain.packageManager) {
      problems.push(`package.json packageManager is ${manifest.packageManager}, the release input says ${input.toolchain.packageManager}`);
    }
  }
  if (lockfile === null) problems.push(`${input.lockfile.path} is absent at the release commit`);
  else {
    const digest = createHash("sha256").update(lockfile).digest("hex");
    if (digest !== input.lockfile.sha256) problems.push(`${input.lockfile.path} sha256 is ${digest}, the release input says ${input.lockfile.sha256}`);
  }
  if (problems.length > 0) {
    throw new PrerequisiteError("declared-toolchain", `${input.tag} does not match the release input:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

export function checkNoEnvFiles(input, read) {
  const present = FORBIDDEN_ENV_FILES.filter((path) => read(path) !== null);
  if (present.length > 0) {
    throw new PrerequisiteError(
      "env-files",
      `${input.tag} commits ${present.join(" and ")}, which the web build merges into its environment. Classify every value they set before building.`,
    );
  }
}

// Compares the running toolchain with the release input.
export function checkLocalToolchain(input, { nodeVersion, pnpmVersion }) {
  const problems = [];
  if (nodeVersion !== `v${input.toolchain.node}`) {
    problems.push(`Node.js is ${nodeVersion}; install Node.js ${input.toolchain.node} and put it first on PATH`);
  }
  const wantedPnpm = input.toolchain.packageManager.slice("pnpm@".length);
  if (pnpmVersion !== undefined && pnpmVersion !== wantedPnpm) {
    problems.push(`pnpm resolves to ${pnpmVersion} in the checkout; pnpm ${wantedPnpm} is required`);
  }
  if (problems.length > 0) throw new PrerequisiteError("local-toolchain", problems.join("\n"));
}

export function sha256Text(text) {
  return createHash("sha256").update(text).digest("hex");
}

export async function digestFile(path, algorithm = "sha256", encoding = "hex") {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest(encoding);
}

// Rewrites JSON with its object keys sorted, so two documents that differ only in key order
// produce the same text.
export function canonicalJson(text) {
  const sort = (value) =>
    Array.isArray(value)
      ? value.map(sort)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sort(value[key])]))
        : value;
  return JSON.stringify(sort(JSON.parse(text)));
}

// Vite writes its build manifest with worker entries in completion order, which varies between
// runs of the same build. These files are compared by their canonical JSON as well.
export const isOrderUnstable = (path) => path.startsWith(".vite/") && path.endsWith(".json");

// Lists every file under a directory with its size and sha256, sorted by path, and the sha256
// of the listing in sha256sum format, which identifies the whole tree. The canonical digest
// replaces each order-unstable file's digest with that of its canonical JSON, so two builds of
// the same input share it.
export async function digestTree(directory) {
  const files = [];
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) files.push({ path: relative(directory, path).split(sep).join("/"), size: stat.size });
    }
  };
  walk(directory);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of files) {
    file.sha256 = await digestFile(join(directory, file.path));
    if (isOrderUnstable(file.path)) file.canonicalSha256 = sha256Text(canonicalJson(readFileSync(join(directory, file.path), "utf8")));
  }
  const listing = files.map((file) => `${file.sha256}  ${file.path}\n`).join("");
  const canonicalListing = files.map((file) => `${file.canonicalSha256 ?? file.sha256}  ${file.path}\n`).join("");
  return {
    files,
    listing,
    sha256: sha256Text(listing),
    canonicalSha256: sha256Text(canonicalListing),
    bytes: files.reduce((sum, file) => sum + file.size, 0),
  };
}

// Checks that index.html sits at the root and references its assets by origin-relative URLs,
// as Desktop serves a build folder at its own t3code://app origin.
export function checkOriginRelative(indexHtml) {
  const problems = [];
  for (const match of indexHtml.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/g)) {
    const url = match[1];
    if (url.startsWith("#") || url.startsWith("data:")) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) problems.push(`index.html references ${url}, which is not origin-relative`);
    else if (!url.startsWith("/")) problems.push(`index.html references ${url}, which is relative to the page rather than the origin`);
  }
  return problems;
}

// Parses an electron-builder update manifest such as latest-linux.yml: its version and the
// files it lists with their sha512 and size.
export function parseUpdateManifest(text) {
  const files = [];
  let version;
  let current = null;
  for (const line of text.split("\n")) {
    const top = line.match(/^version:\s*['"]?([^'"\s]+)['"]?\s*$/);
    if (top) version = top[1];
    const start = line.match(/^\s+-\s+url:\s*(\S+)\s*$/);
    if (start) {
      current = { name: start[1] };
      files.push(current);
      continue;
    }
    const field = line.match(/^\s+(sha512|size):\s*(\S+)\s*$/);
    if (field && current) current[field[1]] = field[1] === "size" ? Number(field[2]) : field[2];
    else if (/^\S/.test(line)) current = null;
  }
  return { version, files };
}

// Parses a sha256sum file into a map from file name to digest.
export function parseSha256Sums(text) {
  const sums = new Map();
  for (const line of text.split("\n")) {
    const match = line.match(/^([0-9a-f]{64})\s+\*?(\S.*)$/);
    if (match) sums.set(match[2].trim(), match[1]);
  }
  return sums;
}

// Checks a downloaded release file against the release input and the release's own records:
// GitHub's asset digest and size, and for Desktop the entry and version in the platform update
// manifest, for the server the SHA256SUMS line. Every listed comparison must hold.
export function verifyAsset(kind, release, asset, published, actual) {
  const problems = [];
  const compare = (label, value, expected, source) => {
    if (expected === undefined || expected === null) problems.push(`${source} does not list its ${label}`);
    else if (value !== expected) problems.push(`${label} is ${value}, ${source} says ${expected}`);
  };
  compare("size", actual.size, asset.size, "the release input");
  compare("sha256", actual.sha256, asset.sha256, "the release input");
  compare("size", actual.size, published.github?.size, "the GitHub release asset");
  compare("sha256", actual.sha256, published.github?.digest?.replace(/^sha256:/, ""), "the GitHub release asset digest");
  if (kind === "desktop") {
    compare("sha512", actual.sha512, asset.sha512, "the release input");
    compare("version", published.manifest?.version, release.version, "the release");
    compare("sha512", actual.sha512, published.manifest?.entry?.sha512, `${asset.updateManifest}`);
    compare("size", actual.size, published.manifest?.entry?.size, `${asset.updateManifest}`);
  } else {
    compare("sha256", actual.sha256, published.sums, asset.checksums);
  }
  if (problems.length > 0) {
    throw new PrerequisiteError(`${kind}-download`, `${kind} download ${asset.name} does not match; do not install it:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}
