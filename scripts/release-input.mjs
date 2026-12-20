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

import { SIGNING_PROTOCOL_SOURCE } from "../packages/service/src/protocol.mjs";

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
  {
    id: "signed-frontend-protocol",
    summary:
      "Desktop verifies signed frontend responses with the t3code-frontend-v1 proof, headers, watch path, key type, heartbeat and size limit the Kiroshi service implements (packages/service/src/protocol.mjs)",
    introducedIn: "7198bdf27eace7697d224556ce066c715bb6f6e9",
    probes: SIGNING_PROTOCOL_SOURCE.map((line) => ({ path: "packages/shared/src/devProxy.ts", contains: line })),
  },
];

// Where the web build reads its variables, as the release routine design lists them.
export const BUILD_INPUT_SOURCES = ["apps/web/vite.config.ts", "apps/web/vite", "scripts/lib/public-config.ts", "apps/web/src"];
// Vite sets these itself. They cannot be supplied from the environment.
export const VITE_BUILT_INS = new Set(["BASE_URL", "DEV", "MODE", "PROD", "SSR"]);
// Variables the build runner sets itself: PATH, so upstream commands run the checked toolchain,
// and HOME, a scratch directory. A release input cannot set them.
export const RUNNER_CONTROLLED = ["PATH", "HOME"];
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
// Check-run conclusions that fail upstream CI. A failed run blocks a build unless the release
// input accepts it by name, URL and conclusion.
export const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);
const ACCEPTED_RUN_FIELDS = ["name", "url", "conclusion", "reason"];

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

  const page = typeof input.upstream === "string" && typeof input.tag === "string" ? releasePage(input) : null;
  for (const kind of ["desktop", "server"]) {
    const release = input[kind];
    need(isObject(release), `${kind} must name its version and downloads`);
    if (!isObject(release)) continue;
    need(release.version === input.version, `${kind}.version must equal version ${input.version}`);
    need(typeof release.release === "string" && /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/tag\/[^/]+$/.test(release.release), `${kind}.release must be the GitHub release page`);
    if (page) need(release.release === page, `${kind}.release must be ${page}, the release page of ${input.tag} in ${input.upstream}`);
    else need(typeof release.release === "string" && release.release.endsWith(`/releases/tag/${input.tag}`), `${kind}.release must be the release page of ${input.tag}`);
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

  if (isObject(input.desktop) && isObject(input.server)) {
    need(input.desktop.release === input.server.release, "desktop.release and server.release must be the same release page");
  }

  if (input.reference !== undefined) {
    need(isObject(input.reference), "reference must record the expected build output");
    if (isObject(input.reference)) {
      need(typeof input.reference.canonicalSha256 === "string" && SHA256.test(input.reference.canonicalSha256), "reference.canonicalSha256 must be a sha256 hex digest");
      need(Number.isInteger(input.reference.files) && input.reference.files > 0, "reference.files must be the number of output files");
    }
  }

  if (input.upstreamCi !== undefined) {
    const ci = input.upstreamCi;
    const accepted = isObject(ci) ? ci.accepted : undefined;
    need(isObject(ci) && Object.keys(ci).every((key) => key === "accepted"), "upstreamCi may only hold accepted");
    need(Array.isArray(accepted) && accepted.length > 0, "upstreamCi.accepted must list at least one failed upstream check run");
    const prerelease = typeof input.version === "string" && input.version.includes("-");
    need(prerelease, `upstreamCi.accepted is allowed only in a prerelease input; ${input.version} is a stable release, which must pass upstream CI`);
    const repository = typeof input.upstream === "string" ? input.upstream.match(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] : undefined;
    for (const [index, entry] of (Array.isArray(accepted) ? accepted : []).entries()) {
      const where = `upstreamCi.accepted[${index}]`;
      need(isObject(entry) && ACCEPTED_RUN_FIELDS.every((key) => typeof entry[key] === "string" && entry[key].trim().length > 0) && Object.keys(entry).every((key) => ACCEPTED_RUN_FIELDS.includes(key)), `${where} must give exactly name, url, conclusion and reason`);
      if (!isObject(entry)) continue;
      need(FAILED_CONCLUSIONS.has(entry.conclusion), `${where}.conclusion must be a failed conclusion: ${[...FAILED_CONCLUSIONS].join(", ")}`);
      need(
        repository !== undefined && typeof entry.url === "string" && entry.url.startsWith(`https://github.com/${repository}/actions/runs/`) && /^\/actions\/runs\/\d+\/job\/\d+$/.test(entry.url.slice(`https://github.com/${repository}`.length)),
        `${where}.url must be a GitHub Actions job of ${input.upstream}, such as https://github.com/<owner>/<repo>/actions/runs/<run>/job/<job>`,
      );
    }
  }

  const build = input.build;
  need(isObject(build), "build must give the workspace and its environment");
  if (isObject(build)) {
    need(build.workspace === "apps/web", "build.workspace must be apps/web");
    need(isObject(build.environment), "build.environment must classify each build variable as a string value or null for unset");
    for (const [name, value] of Object.entries(isObject(build.environment) ? build.environment : {})) {
      need(VAR_NAME.test(name), `build.environment key ${name} must be an environment variable name`);
      need(!RUNNER_CONTROLLED.includes(name), `build.environment.${name} is set by the build runner and cannot be set by the release input`);
      need(value === null || typeof value === "string", `build.environment.${name} must be a string value or null for unset`);
    }
    if (isObject(build.environment) && typeof input.version === "string") {
      need(build.environment.APP_VERSION === input.version, `build.environment.APP_VERSION must be ${input.version}`);
    }
  }
  return problems;
}

// The GitHub release page of the input's tag in its upstream repository, or null when the
// upstream is not a GitHub repository.
export function releasePage(input) {
  const match = input.upstream.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  return match ? `https://github.com/${match[1]}/${match[2]}/releases/tag/${input.tag}` : null;
}

// Checks that GitHub's record of a release is the input's tag and that each named asset is
// served from that tag, before anything is downloaded.
export function checkReleaseMetadata(input, releaseUrl, metadata, names) {
  const base = releaseUrl.replace("/releases/tag/", "/releases/download/");
  const problems = [];
  if (metadata?.tag_name !== input.tag) problems.push(`GitHub returned release ${metadata?.tag_name ?? "(none)"} for ${releaseUrl}, not ${input.tag}`);
  for (const name of names) {
    const record = metadata?.assets?.find((asset) => asset.name === name);
    if (!record) problems.push(`release ${input.tag} has no asset ${name}`);
    else if (record.browser_download_url !== `${base}/${name}`) problems.push(`asset ${name} is served from ${record.browser_download_url}, not ${base}/${name}`);
  }
  if (problems.length > 0) {
    throw new PrerequisiteError("release-record", `The release record does not match ${input.tag}; nothing was downloaded:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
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

// The caller's environment without Git's repository and configuration variables, such as
// GIT_DIR and GIT_WORK_TREE, which would redirect every command to another repository. Each
// command names its repository explicitly instead.
export function gitEnvironment(base = process.env) {
  return { ...Object.fromEntries(Object.entries(base).filter(([name]) => !name.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" };
}

export const git = (args, options = {}) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, ...options, env: gitEnvironment(options.env) });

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

// Finds every environment variable a source file reads from process.env or import.meta.env:
// member and string-indexed reads, destructured names, reads through an alias assigned from
// either object, reads of the repository environment object the web config builds, and the
// quoted names scripts/lib/public-config.ts looks up. Any other use of the environment, such as
// a computed index, a rest element or passing the object on, is returned as unrecognized,
// because its variables cannot be listed.
export function scanEnvUses(path, text) {
  const names = new Set();
  const unrecognized = [];
  const lines = text.split("\n");
  const flag = (index) => {
    const line = text.slice(0, index).split("\n").length;
    unrecognized.push({ line, text: lines[line - 1].trim() });
  };
  const readAfter = (after) => {
    const member = after.match(/^\s*\??\.\s*([A-Za-z_$][\w$]*)/);
    if (member) return member[1];
    const indexed = after.match(/^\s*(?:\?\.)?\[\s*(["'`])([A-Za-z_][A-Za-z0-9_]*)\1\s*\]/);
    return indexed ? indexed[2] : null;
  };
  const aliases = new Map();
  for (const match of text.matchAll(/\b(?:process\.env|import\.meta\.env)\b/g)) {
    const read = readAfter(text.slice(match.index + match[0].length));
    if (read) {
      names.add(read);
      continue;
    }
    const before = text.slice(0, match.index).replace(/\s+$/, "");
    if (/\bObject\.assign\(\s*$/.test(before)) continue; // the target of a write
    if (!before.endsWith("=") || "=!<>+-*/%&|^?".includes(before.at(-2))) {
      flag(match.index);
      continue;
    }
    const target = before.slice(0, -1).replace(/\s+$/, "");
    if (target.endsWith("}")) {
      let depth = 0;
      let open = target.length - 1;
      for (; open >= 0; open -= 1) {
        if (target[open] === "}") depth += 1;
        else if (target[open] === "{" && --depth === 0) break;
      }
      const entries = [];
      let current = "";
      let nested = 0;
      for (const character of target.slice(open + 1, -1)) {
        if ("{[(".includes(character)) nested += 1;
        if ("}])".includes(character)) nested -= 1;
        if (character === "," && nested === 0) {
          entries.push(current);
          current = "";
        } else current += character;
      }
      entries.push(current);
      for (const entry of entries.map((item) => item.trim()).filter(Boolean)) {
        const key = entry.match(/^(?:(["'])([A-Za-z_][A-Za-z0-9_]*)\1|([A-Za-z_$][\w$]*))\s*(?:[:=,]|$)/);
        if (entry.startsWith("...") || !key) flag(match.index);
        else names.add(key[2] ?? key[3]);
      }
      continue;
    }
    const alias = target.match(/(?:^|[\s(,{;])([A-Za-z_$][\w$]*)$/);
    if (alias) aliases.set(alias[1], match.index);
    else flag(match.index);
  }
  // Reads through an alias, such as `baseEnv = process.env`, and the repository environment
  // the web config merges from its env files and the process environment.
  for (const alias of new Set([...aliases.keys(), "repoEnv", "baseEnv"])) {
    for (const use of text.matchAll(new RegExp(`(?<![\\w$.])${alias.replaceAll("$", "\\$")}(?![\\w$])`, "g"))) {
      const read = readAfter(text.slice(use.index + use[0].length));
      if (read) names.add(read);
      else if (aliases.has(alias) && use.index < aliases.get(alias) && /^\s*=/.test(text.slice(use.index + use[0].length))) continue; // its declaration
      else if (aliases.has(alias) && path !== "scripts/lib/public-config.ts") flag(use.index);
    }
  }
  if (path === "scripts/lib/public-config.ts") {
    for (const match of text.matchAll(/["']([A-Z][A-Z0-9_]*_[A-Z0-9_]+)["']/g)) names.add(match[1]);
  }
  for (const name of VITE_BUILT_INS) names.delete(name);
  return { names, unrecognized };
}

export const scanBuildVariables = (path, text) => scanEnvUses(path, text).names;

export function isBuildSource(path) {
  return /\.(?:[cm]?[jt]sx?)$/.test(path) && !/\.(?:test|browser\.test)\.[cm]?[jt]sx?$/.test(path) && !path.includes("/__tests__/");
}

// Scans the build sources at a commit, returning each variable with the files that read it and
// every use of the environment the scan cannot list.
export function scanBuildInputsAtCommit(gitDir, commit) {
  const variables = new Map();
  const unrecognized = [];
  for (const path of listAtCommit(gitDir, commit, BUILD_INPUT_SOURCES).filter(isBuildSource)) {
    const scan = scanEnvUses(path, readAtCommit(gitDir, commit, path) ?? "");
    for (const name of scan.names) {
      if (!variables.has(name)) variables.set(name, new Set());
      variables.get(name).add(path);
    }
    for (const use of scan.unrecognized) unrecognized.push({ path, ...use });
  }
  return { variables, unrecognized };
}

// The environment for an upstream command: the input's values, then the runner's own PATH
// and HOME, which no value can replace.
export function runnerEnvironment({ path, home }, values = {}) {
  return { ...values, PATH: path, HOME: home };
}

// Splits the scanned variables into those the release input sets, leaves unset and omits.
// PATH and HOME belong to the runner.
export function classifyBuildInputs({ variables, unrecognized = [] }, environment) {
  const set = {};
  const unset = [];
  const unclassified = [];
  for (const name of [...variables.keys()].sort()) {
    if (RUNNER_CONTROLLED.includes(name)) continue;
    if (!Object.hasOwn(environment, name)) unclassified.push({ name, files: [...variables.get(name)].sort() });
    else if (environment[name] === null) unset.push(name);
    else set[name] = environment[name];
  }
  const notRead = Object.keys(environment)
    .filter((name) => !variables.has(name))
    .sort();
  return { set, unset, unclassified, unrecognized, notRead };
}

export function checkBuildInputs(input, classification) {
  const problems = [
    ...classification.unclassified.map(({ name, files }) => `${name} (read in ${files.join(", ")}) has no classification; add it to build.environment with its value, or null to keep it unset`),
    ...classification.unrecognized.map(({ path, line, text }) => `${path}:${line} uses the environment in a way the scan cannot list (${text}); check which variables it reads`),
  ];
  if (problems.length === 0) return;
  throw new PrerequisiteError("build-inputs", `${input.tag} reads build variables the release input does not account for:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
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

// Lists the dotenv files the build would load at a commit: the repository root's .env and
// .env.local, which scripts/lib/public-config.ts merges, and every .env file in the build
// workspace, which Vite loads for the build's mode. .env.example is documentation only.
export function findEnvFiles(gitDir, commit, workspace) {
  const list = (directory) =>
    git(["--git-dir", gitDir, "ls-tree", "--name-only", commit, ...(directory ? [`${directory}/`] : [])]).split("\n").filter(Boolean);
  const isWorkspaceEnv = (path) => /^\.env(?:\..+)?$/.test(path.split("/").pop()) && path.split("/").pop() !== ".env.example";
  return [...list("").filter((path) => FORBIDDEN_ENV_FILES.includes(path)), ...list(workspace).filter(isWorkspaceEnv)];
}

export function checkNoEnvFiles(input, { present, viteConfig }) {
  const problems = present.map((path) => `${path} is committed, and the web build loads its values regardless of the process environment`);
  if (viteConfig !== null && /\benvDir\b/.test(viteConfig)) problems.push(`${input.build.workspace}/vite.config.ts sets envDir, so the build may load dotenv files from elsewhere`);
  if (problems.length > 0) {
    throw new PrerequisiteError("env-files", `${input.tag} gives the build values outside the release input:\n${problems.map((p) => `  - ${p}`).join("\n")}\nClassify every value they set before building.`);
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

// Checks a record that `stock-reference.mjs desktop` wrote before its files are trusted: it
// verified both downloads for the input's tag and platform from an unmodified Kiroshi checkout at
// the given revision, with the digests the input names. Returns the verified assets by kind.
export function checkDownloadRecord(record, { input, revision, platform }) {
  const problems = [];
  if (record.result !== "verified" || record.tag !== input.tag || record.platform !== platform) {
    problems.push(`the record is ${record.result} for ${record.tag} ${record.platform}, not verified for ${input.tag} ${platform}`);
  }
  if (record.kiroshi?.revision !== revision) problems.push(`the downloads were verified at ${record.kiroshi?.revision}, not at ${revision}`);
  if (record.kiroshi?.dirty !== false) problems.push(`the downloads were verified from a checkout with uncommitted changes (dirty: ${record.kiroshi?.dirty})`);
  const verified = Object.fromEntries((record.assets ?? []).map((asset) => [asset.kind, asset]));
  for (const kind of ["desktop", "server"]) {
    const wanted = input[kind].assets[platform];
    if (verified[kind]?.result !== "verified" || verified[kind].name !== wanted?.name || verified[kind].local?.sha256 !== wanted?.sha256) {
      problems.push(`the verified ${kind} download is not ${wanted?.name} with sha256 ${wanted?.sha256}`);
    }
  }
  if (problems.length > 0) throw new PrerequisiteError("download-record", `The download record cannot be used:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  return verified;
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
