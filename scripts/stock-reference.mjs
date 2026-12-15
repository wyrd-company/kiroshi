#!/usr/bin/env node
// Builds the stock T3 Code web app from a release input, with no Kiroshi changes, as the clean
// reference that derived builds are compared with. See release-inputs/README.md.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, platform, release as osRelease, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
  checkBuildInputs,
  checkCapabilities,
  checkDeclaredToolchain,
  checkLocalToolchain,
  checkNoEnvFiles,
  checkOriginRelative,
  checkReleaseMetadata,
  checkTagRevision,
  classifyBuildInputs,
  digestFile,
  digestTree,
  findEnvFiles,
  git,
  InputError,
  loadReleaseInput,
  parseSha256Sums,
  parseUpdateManifest,
  PrerequisiteError,
  probeCapabilities,
  readAtCommit,
  resolveTag,
  runnerEnvironment,
  scanBuildInputsAtCommit,
  sha256Text,
  verifyAsset,
} from "./release-input.mjs";

const USAGE = `Usage: node scripts/stock-reference.mjs <command> --input <file> [options]

Builds the stock T3 Code web app from a release input, unchanged, as the clean
reference for Kiroshi builds.

Commands:
  check     Check the release input and its upstream release; build nothing
  build     Check, then build the web app into an empty directory and report
  desktop   Download the matching Desktop and server releases and verify them
            against GitHub's asset digests, the update manifest and SHA256SUMS

Options:
  --input <file>     Release input, such as release-inputs/v0.1.16.json (required)
  --out <dir>        Empty or new output directory (build, desktop)
  --repo <url|dir>   Fetch upstream from here instead of the input's upstream
  --store <dir>      pnpm content store to reuse (default: <out>/cache/pnpm-store)
  --checks <list>    Upstream checks after the build, comma-separated:
                     boot, unit, browser, or none (default: boot,unit)
  --workers <n>      Most parallel workers for installs and tests (default: 4)
  --platform <id>    Desktop and server platform (default: linux-x64)
  --json             Print the report as JSON on standard output
  -h, --help         Show this help

Exit codes:
  0  passed
  1  the build, an output check or an upstream check failed
  2  invalid usage or an invalid release input
  3  a prerequisite was not met; nothing was built

Example:
  node scripts/stock-reference.mjs build --input release-inputs/v0.1.16.json \\
    --out /var/tmp/stock-v0.1.16`;

const CHECKS = {
  boot: { summary: "Boot the built web client in headless Chromium (CI: Build)", cwd: ".", command: ["node", "apps/web/scripts/verify-built-boot.ts"], browser: true },
  unit: { summary: "Web unit tests (CI: Test Web, unit project)", cwd: "apps/web", command: (workers) => ["vp", "test", "run", "--project", "unit", `--maxWorkers=${workers}`] },
  browser: {
    summary: "Web browser tests in headless Chromium (CI: Test Web, browser project)",
    cwd: "apps/web",
    command: (workers) => ["vp", "test", "run", "--project", "browser", `--maxWorkers=${workers}`],
    browser: true,
  },
};
const FAILED_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);
const SYSTEM_PATH = ["/usr/bin", "/bin"].join(delimiter);
const kiroshiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const options = { checks: "boot,unit", workers: "4", platform: "linux-x64" };
  const flags = new Set(["json", "help"]);
  const valued = new Set(["input", "out", "repo", "store", "checks", "workers", "platform"]);
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
      if (flags.has(name)) options[name] = true;
      else if (valued.has(name)) {
        const value = inline ?? argv[++index];
        if (value === undefined) throw new InputError(`--${name} needs a value. Run with --help for usage.`);
        options[name] = value;
      } else throw new InputError(`Unknown option ${arg}. Run with --help for usage.`);
    } else positional.push(arg);
  }
  options.command = positional[0];
  if (positional.length > 1) throw new InputError(`Unexpected argument ${positional[1]}. Run with --help for usage.`);
  return options;
}

const progress = (message) => process.stderr.write(`${message}\n`);

function which(command, pathValue = process.env.PATH ?? "") {
  for (const directory of pathValue.split(delimiter)) {
    if (directory && existsSync(join(directory, command))) return join(directory, command);
  }
  return null;
}

function emptyDirectory(path) {
  if (existsSync(path)) {
    if (!statSync(path).isDirectory() || readdirSync(path).length > 0) {
      throw new InputError(`${path} is not empty. Choose a new or empty directory so the reference starts clean.`);
    }
  } else mkdirSync(path, { recursive: true });
}

function kiroshiRevision() {
  try {
    const revision = git(["-C", kiroshiRoot, "rev-parse", "HEAD"]).trim();
    const dirty = git(["-C", kiroshiRoot, "status", "--porcelain", "--untracked-files=no"]).trim().length > 0;
    return { revision, dirty };
  } catch {
    return { revision: null, dirty: null };
  }
}

// Fetches only the release tag into a new repository and checks its commit and tree.
function fetchRelease(input, repository, directory) {
  git(["init", "--quiet", directory]);
  git(["-C", directory, "fetch", "--quiet", "--depth=1", "--no-tags", repository, `+refs/tags/${input.tag}:refs/tags/${input.tag}`]);
  const commit = git(["-C", directory, "rev-parse", `refs/tags/${input.tag}^{commit}`]).trim();
  checkTagRevision(input, commit);
  const tree = git(["-C", directory, "rev-parse", `${commit}^{tree}`]).trim();
  if (tree !== input.tree) {
    throw new PrerequisiteError("tag-revision", `Commit ${commit} has tree ${tree}, but the release input expects ${input.tree}. The fetched source is not the recorded release.`);
  }
  return { commit, tree };
}

// Runs every check that reads the release commit, before any of its code runs, and appends
// each result to `results`.
function checkRelease(input, gitDir, results) {
  const record = (check, run, describe) => {
    try {
      const value = run();
      results.push({ check, result: "passed", ...(describe ? { detail: describe(value) } : {}) });
      return value;
    } catch (error) {
      if (error instanceof PrerequisiteError) results.push({ check, result: "failed", detail: error.message });
      throw error;
    }
  };
  const read = (path) => readAtCommit(gitDir, input.commit, path);
  record(
    "capabilities",
    () => {
      const probes = probeCapabilities(read);
      checkCapabilities(input, probes);
      return probes;
    },
    (probes) => probes.map((probe) => `${probe.id} present`).join(", "),
  );
  record(
    "env-files",
    () => checkNoEnvFiles(input, { present: findEnvFiles(gitDir, input.commit, input.build.workspace), viteConfig: read(`${input.build.workspace}/vite.config.ts`) }),
    () => `no dotenv file the build loads at the release commit (.env and .env.local at the root, .env* in ${input.build.workspace}) and no envDir`,
  );
  record(
    "declared-toolchain",
    () => checkDeclaredToolchain(input, { packageJson: read("package.json"), lockfile: read(input.lockfile.path) }),
    () => `node ${input.toolchain.node}, ${input.toolchain.packageManager}, lockfile sha256 ${input.lockfile.sha256}`,
  );
  const classification = record(
    "build-inputs",
    () => {
      const result = classifyBuildInputs(scanBuildInputsAtCommit(gitDir, input.commit), input.build.environment);
      checkBuildInputs(input, result);
      return result;
    },
    (result) => `${Object.keys(result.set).length + result.unset.length} variables read, ${Object.keys(result.set).length} set, ${result.unset.length} unset`,
  );
  return { classification };
}

function resolveRemote(input, repository, results) {
  progress(`==> resolve ${input.tag} in ${repository}`);
  const resolved = resolveTag(repository, input.tag);
  try {
    checkTagRevision(input, resolved);
    results.push({ check: "tag-revision", result: "passed", detail: `${input.tag} -> ${resolved}` });
  } catch (error) {
    results.push({ check: "tag-revision", result: "failed", detail: error.message });
    throw error;
  }
}

// Links the running Node.js and the pnpm on PATH into one directory, so the upstream commands
// see only the recorded toolchain and the system directories.
function linkToolchain(directory) {
  const pnpm = which("pnpm");
  if (!pnpm) throw new PrerequisiteError("local-toolchain", "pnpm is not on PATH. Install pnpm; it switches itself to the version the release pins.");
  mkdirSync(directory, { recursive: true });
  const links = { node: process.execPath, pnpm };
  if (!which("git", SYSTEM_PATH)) {
    const gitBinary = which("git");
    if (!gitBinary) throw new PrerequisiteError("local-toolchain", "git is not on PATH. Install Git.");
    links.git = gitBinary;
  }
  for (const [name, target] of Object.entries(links)) symlinkSync(realpathSync(target), join(directory, name));
  return Object.fromEntries(Object.entries(links).map(([name, target]) => [name, realpathSync(target)]));
}

function cleanEnvironment(home, source, toolchainBin, extra = {}) {
  return runnerEnvironment({ path: [join(source, "node_modules", ".bin"), toolchainBin, SYSTEM_PATH].join(delimiter), home }, extra);
}

function runStep(report, logs, name, command, { cwd, env }) {
  const log = join(logs, `${name}.log`);
  progress(`==> ${name}: ${command.join(" ")} (log: ${log})`);
  const started = Date.now();
  const fd = openSync(log, "w");
  let run;
  try {
    run = spawnSync(command[0], command.slice(1), { cwd, env, stdio: ["ignore", fd, fd] });
  } finally {
    closeSync(fd);
  }
  const step = { name, command, cwd, env, exitCode: run.status ?? (run.signal ? 128 : 1), durationMs: Date.now() - started, log };
  if (run.signal) step.signal = run.signal;
  if (run.error) step.error = run.error.message;
  report.steps.push(step);
  if (run.signal === "SIGINT" || run.signal === "SIGTERM") {
    progress(`Stopped by ${run.signal}.`);
    process.exit(130);
  }
  progress(`    ${step.exitCode === 0 ? "done" : `failed with exit code ${step.exitCode}`} in ${Math.round(step.durationMs / 1000)}s`);
  return step;
}

function capture(command, args, options) {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
  } catch (error) {
    return null;
  }
}

function upstreamCi(commit) {
  if (!which("gh")) return { status: "unavailable", reason: "gh is not installed" };
  try {
    const raw = execFileSync("gh", ["api", "--paginate", `repos/pingdotgg/t3code/commits/${commit}/check-runs?per_page=100`, "--jq", ".check_runs[] | [.name, .status, (.conclusion // \"\"), .html_url] | @tsv"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const runs = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, status, conclusion, url] = line.split("\t");
        return { name, status, conclusion, url };
      });
    const counts = {};
    for (const run of runs) counts[run.conclusion || run.status] = (counts[run.conclusion || run.status] ?? 0) + 1;
    const failed = runs.filter((run) => FAILED_CONCLUSIONS.has(run.conclusion) || run.status !== "completed");
    return { status: failed.length === 0 && runs.length > 0 ? "passed" : runs.length === 0 ? "unavailable" : "failed", total: runs.length, counts, failed, runs };
  } catch (error) {
    return { status: "unavailable", reason: (error.stderr || error.message || "").toString().trim().split("\n")[0] };
  }
}

function writeReports(out, report) {
  writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, "report.md"), renderMarkdown(report));
}

function renderMarkdown(report) {
  const lines = [];
  const input = report.input;
  lines.push(`# Stock reference ${input.tag}`, "");
  lines.push(`Result: **${report.result}**${report.failure ? ` (${report.failure})` : ""}`, "");
  lines.push("## Input", "");
  lines.push(`| Field | Value |`, `| --- | --- |`);
  lines.push(`| Release input | \`${report.inputFile}\` (sha256 \`${report.inputSha256}\`) |`);
  lines.push(`| Upstream | ${report.upstream?.repository ?? input.upstream} |`);
  lines.push(`| Tag and commit | \`${input.tag}\` → \`${report.upstream?.commit ?? "not resolved"}\` |`);
  lines.push(`| Tree | \`${report.upstream?.tree ?? "not fetched"}\` |`);
  lines.push(`| Lockfile sha256 | \`${input.lockfile.sha256}\` |`);
  lines.push(`| Kiroshi revision | \`${report.kiroshi.revision}\`${report.kiroshi.dirty ? " with uncommitted changes" : ""} |`);
  lines.push(`| Started | ${report.startedAt} |`, `| Finished | ${report.finishedAt ?? "unfinished"} |`, "");
  lines.push("## Prerequisites", "");
  for (const item of report.prerequisites) lines.push(`- **${item.check}**: ${item.result}${item.detail && typeof item.detail === "string" ? ` — ${item.detail.replaceAll("\n", " ")}` : ""}`);
  lines.push("");
  if (report.toolchain) {
    lines.push("## Toolchain", "");
    for (const [name, value] of Object.entries(report.toolchain)) lines.push(`- ${name}: \`${value}\``);
    lines.push("");
  }
  if (report.buildEnvironment) {
    lines.push("## Build environment", "");
    lines.push("Every other variable is absent from the build's environment.", "");
    for (const [name, value] of Object.entries(report.buildEnvironment.effective)) lines.push(`- \`${name}=${value}\``);
    lines.push("", `Read by the build and left unset: ${report.buildEnvironment.unset.map((name) => `\`${name}\``).join(", ")}.`, "");
  }
  if (report.steps.length > 0) {
    lines.push("## Steps", "", "| Step | Command | Exit | Seconds |", "| --- | --- | --- | --- |");
    for (const step of report.steps) lines.push(`| ${step.name} | \`${step.command.join(" ")}\` | ${step.exitCode} | ${Math.round(step.durationMs / 1000)} |`);
    lines.push("");
  }
  if (report.output) {
    lines.push("## Output", "");
    lines.push(`- Directory: \`${report.output.directory}\``);
    lines.push(`- Files: ${report.output.files}, ${report.output.bytes} bytes`);
    lines.push(`- Listing sha256: \`${report.output.sha256}\` (\`${report.output.listing}\`; run \`sha256sum -c\` on it inside the build folder)`);
    lines.push(`- Canonical sha256: \`${report.output.canonicalSha256}\`, the same for every build of this input; it reads ${report.output.orderUnstable.map((path) => `\`${path}\``).join(", ") || "no file"} with sorted keys`);
    lines.push(`- index.html at the root with origin-relative URLs: ${report.output.originRelative.length === 0 ? "yes" : report.output.originRelative.join("; ")}`);
    if (report.output.matchesRecordedReference !== undefined) lines.push(`- Matches the reference the release input records: ${report.output.matchesRecordedReference ? "yes" : "no"}`);
    lines.push(`- Tracked source unchanged after install and build: ${report.sourceUnchanged ? "yes" : "no"}`, "");
  }
  if (report.checks.length > 0) {
    lines.push("## Upstream checks run here", "", "| Check | Result | Seconds | Summary |", "| --- | --- | --- | --- |");
    for (const check of report.checks) lines.push(`| ${check.name} | ${check.result} | ${Math.round(check.durationMs / 1000)} | ${check.summary}${check.tally ? ` — ${check.tally}` : ""} |`);
    lines.push("");
  }
  if (report.upstreamCi) {
    lines.push("## Upstream CI at the release commit", "");
    if (report.upstreamCi.status === "unavailable") lines.push(`Unavailable: ${report.upstreamCi.reason}`);
    else {
      lines.push(`${report.upstreamCi.status}: ${report.upstreamCi.total} check runs, ${Object.entries(report.upstreamCi.counts).map(([key, count]) => `${count} ${key}`).join(", ")}.`);
      for (const run of report.upstreamCi.failed) lines.push(`- ${run.name}: ${run.conclusion || run.status} ${run.url}`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function tally(log) {
  const text = readFileSync(log, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
  const files = text.match(/Test Files\s+([^\n]+)/)?.[1]?.trim();
  const tests = text.match(/\n\s+Tests\s+([^\n]+)/)?.[1]?.trim();
  return files ? `files ${files}; tests ${tests}` : text.includes("booted and mounted React") ? "booted and mounted React" : undefined;
}

async function build(options, input, inputFile) {
  if (!options.out) throw new InputError("build needs --out <dir>, an empty or new directory for the reference.");
  const out = resolve(options.out);
  emptyDirectory(out);
  const workers = Number(options.workers);
  if (!Number.isInteger(workers) || workers < 1) throw new InputError("--workers must be a positive whole number.");
  const checks = options.checks === "none" ? [] : options.checks.split(",").map((name) => name.trim());
  for (const name of checks) if (!CHECKS[name]) throw new InputError(`Unknown check ${name}. Use boot, unit, browser or none.`);

  const source = join(out, "source");
  const home = join(out, "home");
  const logs = join(out, "logs");
  const store = resolve(options.store ?? join(out, "cache", "pnpm-store"));
  const browsers = join(out, "cache", "ms-playwright");
  const toolchainBin = join(out, "toolchain", "bin");
  for (const directory of [home, logs, store]) mkdirSync(directory, { recursive: true });
  const repository = options.repo ?? input.upstream;
  const report = {
    kind: "stock-reference",
    result: "failed",
    startedAt: new Date().toISOString(),
    inputFile,
    inputSha256: sha256Text(readFileSync(resolve(kiroshiRoot, inputFile))),
    input,
    kiroshi: kiroshiRevision(),
    upstream: null,
    prerequisites: [],
    steps: [],
    checks: [],
  };
  const finish = (result, failure, code) => {
    report.result = result;
    if (failure) report.failure = failure;
    report.finishedAt = new Date().toISOString();
    writeReports(out, report);
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(`${result}: stock reference ${input.tag}${failure ? ` (${failure})` : ""}\nreport: ${join(out, "report.md")}\n`);
    return code;
  };

  try {
    checkLocalToolchain(input, { nodeVersion: process.version });
    report.prerequisites.push({ check: "local-node", result: "passed", detail: process.version });
    resolveRemote(input, repository, report.prerequisites);
    progress(`==> fetch ${input.tag} into ${source}`);
    const fetched = fetchRelease(input, repository, source);
    report.upstream = { repository, tag: input.tag, ...fetched, fetchedAt: new Date().toISOString() };
    progress("==> check the release before running any of its code");
    const { classification } = checkRelease(input, join(source, ".git"), report.prerequisites);
    git(["-C", source, "checkout", "--quiet", "--detach", input.commit]);

    const set = Object.fromEntries(Object.entries(input.build.environment).filter(([, value]) => value !== null));
    const linked = linkToolchain(toolchainBin);
    const baseEnv = cleanEnvironment(home, source, toolchainBin);
    const buildEnv = cleanEnvironment(home, source, toolchainBin, set);
    const pnpmVersion = capture("pnpm", ["--version"], { cwd: source, env: baseEnv });
    checkLocalToolchain(input, { nodeVersion: process.version, pnpmVersion });
    report.prerequisites.push({ check: "local-pnpm", result: "passed", detail: pnpmVersion });

    const install = runStep(report, logs, "install", ["pnpm", "install", "--frozen-lockfile", `--store-dir=${store}`, `--child-concurrency=${workers}`, `--workspace-concurrency=${workers}`], { cwd: source, env: baseEnv });
    if (install.exitCode !== 0) return finish("failed", "install failed", 1);
    report.toolchain = {
      node: process.version,
      pnpm: pnpmVersion,
      vitePlus: capture("vp", ["--version"], { cwd: source, env: baseEnv })?.split("\n").map((line) => line.trim()).filter(Boolean).join("; ") ?? "unknown",
      git: capture("git", ["--version"], { env: baseEnv }) ?? "unknown",
      links: Object.entries(linked).map(([name, target]) => `${name} -> ${target}`).join("; "),
      os: `${platform()} ${osRelease()} ${arch()}`,
    };
    report.buildEnvironment = { effective: buildEnv, set: classification.set, unset: classification.unset, notRead: classification.notRead };

    const built = runStep(report, logs, "build", ["vp", "build"], { cwd: join(source, input.build.workspace), env: buildEnv });
    if (built.exitCode !== 0) return finish("failed", "build failed", 1);

    const changed = git(["-C", source, "status", "--porcelain"]).trim();
    report.sourceUnchanged = changed.length === 0;
    const dist = join(source, input.build.workspace, "dist");
    const indexPath = join(dist, "index.html");
    const tree = existsSync(indexPath) ? await digestTree(dist) : null;
    if (tree) writeFileSync(join(out, "dist.sha256"), tree.listing);
    report.output = {
      directory: dist,
      files: tree?.files.length ?? 0,
      bytes: tree?.bytes ?? 0,
      sha256: tree?.sha256 ?? null,
      canonicalSha256: tree?.canonicalSha256 ?? null,
      orderUnstable: tree?.files.filter((file) => file.canonicalSha256).map((file) => file.path) ?? [],
      listing: "dist.sha256",
      originRelative: tree ? checkOriginRelative(readFileSync(indexPath, "utf8")) : ["index.html is missing from the build folder root"],
    };
    if (input.reference) {
      report.output.matchesRecordedReference = report.output.canonicalSha256 === input.reference.canonicalSha256 && report.output.files === input.reference.files;
    }
    if (!report.sourceUnchanged) return finish("failed", `install or build changed tracked files: ${changed.split("\n").join(", ")}`, 1);
    if (report.output.originRelative.length > 0) return finish("failed", report.output.originRelative.join("; "), 1);
    if (report.output.matchesRecordedReference === false) {
      return finish(
        "failed",
        `the output (${report.output.files} files, canonical sha256 ${report.output.canonicalSha256}) differs from the reference the release input records (${input.reference.files} files, ${input.reference.canonicalSha256})`,
        1,
      );
    }

    if (checks.some((name) => CHECKS[name].browser)) {
      const playwrightEnv = cleanEnvironment(home, source, toolchainBin, { PLAYWRIGHT_BROWSERS_PATH: browsers });
      const browsersInstall = runStep(report, logs, "install-chromium", ["node", "apps/web/node_modules/playwright/cli.js", "install", "--only-shell", "chromium"], { cwd: source, env: playwrightEnv });
      if (browsersInstall.exitCode !== 0) return finish("failed", "Chromium for the upstream checks could not be installed", 1);
    }
    for (const name of checks) {
      const check = CHECKS[name];
      const command = typeof check.command === "function" ? check.command(workers) : check.command;
      const env = cleanEnvironment(home, source, toolchainBin, { PLAYWRIGHT_BROWSERS_PATH: browsers });
      const step = runStep(report, logs, `check-${name}`, command, { cwd: join(source, check.cwd), env });
      report.checks.push({ name, summary: check.summary, command, exitCode: step.exitCode, durationMs: step.durationMs, log: step.log, result: step.exitCode === 0 ? "passed" : "failed", tally: tally(step.log) });
    }
    progress("==> read upstream CI for the release commit");
    report.upstreamCi = upstreamCi(input.commit);
    const failedChecks = report.checks.filter((check) => check.result !== "passed").map((check) => check.name);
    if (failedChecks.length > 0) return finish("failed", `upstream checks failed: ${failedChecks.join(", ")}`, 1);
    if (report.upstreamCi.status === "failed") return finish("failed", "upstream CI reports failed check runs at the release commit", 1);
    return finish("passed", undefined, 0);
  } catch (error) {
    if (error instanceof PrerequisiteError) {
      if (!report.prerequisites.some((item) => item.check === error.check && item.result === "failed")) {
        report.prerequisites.push({ check: error.check, result: "failed", detail: error.message });
      }
      progress(`Prerequisite not met (${error.check}):\n${error.message}`);
      return finish("rejected", `prerequisite ${error.check} not met`, 3);
    }
    throw error;
  }
}

async function check(options, input, inputFile) {
  const repository = options.repo ?? input.upstream;
  const report = { kind: "stock-reference-check", inputFile, input: { tag: input.tag, commit: input.commit }, repository, prerequisites: [] };
  const scratch = mkdtempSync(join(tmpdir(), "stock-reference-check-"));
  let code = 0;
  try {
    checkLocalToolchain(input, { nodeVersion: process.version });
    report.prerequisites.push({ check: "local-node", result: "passed", detail: process.version });
    resolveRemote(input, repository, report.prerequisites);
    progress(`==> fetch ${input.tag}`);
    fetchRelease(input, repository, scratch);
    const { classification } = checkRelease(input, join(scratch, ".git"), report.prerequisites);
    report.buildEnvironment = { set: classification.set, unset: classification.unset, notRead: classification.notRead };
    report.result = "passed";
  } catch (error) {
    if (!(error instanceof PrerequisiteError)) throw error;
    if (!report.prerequisites.some((item) => item.check === error.check && item.result === "failed")) {
      report.prerequisites.push({ check: error.check, result: "failed", detail: error.message });
    }
    report.result = "rejected";
    progress(`Prerequisite not met (${error.check}):\n${error.message}`);
    code = 3;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const item of report.prerequisites) process.stdout.write(`${item.result === "passed" ? "PASS" : "FAIL"} ${item.check}${typeof item.detail === "string" ? `: ${item.detail.split("\n")[0]}` : ""}\n`);
    process.stdout.write(`${report.result}: ${input.tag} at ${input.commit}\n`);
  }
  return code;
}

async function download(url, path) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) throw new PrerequisiteError("download", `Download of ${url} failed with HTTP ${response.status}. Check the release page lists it.`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(path));
}

// Reads a GitHub release with its asset digests, through gh when it is installed.
async function releaseMetadata(releaseUrl) {
  const [, owner, repo, tag] = releaseUrl.match(/github\.com\/([^/]+)\/([^/]+)\/releases\/tag\/([^/]+)$/);
  const path = `repos/${owner}/${repo}/releases/tags/${tag}`;
  if (which("gh")) {
    const viaGh = capture("gh", ["api", path], {});
    if (viaGh) return JSON.parse(viaGh);
  }
  const response = await fetch(`https://api.github.com/${path}`, { headers: { accept: "application/vnd.github+json" } });
  if (!response.ok) throw new PrerequisiteError("download", `Cannot read release ${tag} from GitHub (HTTP ${response.status}). Its asset digests are needed before anything is installed.`);
  return response.json();
}

async function fetchVerified(metadata, base, name, path) {
  const record = metadata.assets.find((asset) => asset.name === name);
  if (!record) throw new PrerequisiteError("download", `Release ${metadata.tag_name} has no asset ${name}. Check the release page.`);
  await download(`${base}/${name}`, path);
  const sha256 = await digestFile(path);
  if (record.digest !== `sha256:${sha256}`) {
    throw new PrerequisiteError("download", `${name} has sha256 ${sha256}, but GitHub records ${record.digest ?? "no digest"} for it. Do not install from this release until the difference is explained.`);
  }
  return { url: record.browser_download_url, size: record.size, digest: record.digest };
}

async function desktop(options, input, inputFile) {
  if (!options.out) throw new InputError("desktop needs --out <dir>, an empty or new directory for the downloads.");
  const out = resolve(options.out);
  emptyDirectory(out);
  const report = { kind: "stock-desktop", inputFile, tag: input.tag, platform: options.platform, kiroshi: kiroshiRevision(), verifiedAt: new Date().toISOString(), assets: [], result: "failed" };
  let code = 0;
  try {
    for (const kind of ["desktop", "server"]) {
      const release = input[kind];
      const asset = release.assets[options.platform];
      if (!asset) throw new InputError(`The release input lists no ${kind} download for ${options.platform}. Choose one of: ${Object.keys(release.assets).join(", ")}.`);
      progress(`==> read ${release.release} and its asset digests`);
      const metadata = await releaseMetadata(release.release);
      checkReleaseMetadata(input, release.release, metadata, [asset.name, kind === "desktop" ? asset.updateManifest : asset.checksums]);
      const base = release.release.replace("/releases/tag/", "/releases/download/");
      const published = { github: metadata.assets.find((record) => record.name === asset.name) ?? null };
      const links = { release: release.release };
      if (kind === "desktop") {
        progress(`==> download ${asset.updateManifest}`);
        const manifestPath = join(out, asset.updateManifest);
        const manifestFile = await fetchVerified(metadata, base, asset.updateManifest, manifestPath);
        const manifest = parseUpdateManifest(readFileSync(manifestPath, "utf8"));
        published.manifest = { name: asset.updateManifest, version: manifest.version, entry: manifest.files.find((file) => file.name === asset.name) ?? null, file: manifestFile };
        links.updateManifest = manifestFile.url;
      } else {
        progress(`==> download ${asset.checksums}`);
        const sumsPath = join(out, asset.checksums);
        const sumsFile = await fetchVerified(metadata, base, asset.checksums, sumsPath);
        published.sums = parseSha256Sums(readFileSync(sumsPath, "utf8")).get(asset.name);
        published.sumsFile = sumsFile;
        links.checksums = sumsFile.url;
      }
      progress(`==> download ${asset.name}`);
      const assetPath = join(out, asset.name);
      await download(`${base}/${asset.name}`, assetPath);
      links.asset = published.github?.browser_download_url ?? `${base}/${asset.name}`;
      const actual = {
        size: statSync(assetPath).size,
        sha256: await digestFile(assetPath),
        sha512: await digestFile(assetPath, "sha512", "base64"),
        sha512Hex: await digestFile(assetPath, "sha512", "hex"),
      };
      const entry = {
        kind,
        name: asset.name,
        path: assetPath,
        local: actual,
        published: {
          githubSize: published.github?.size ?? null,
          githubDigest: published.github?.digest ?? null,
          ...(kind === "desktop"
            ? { manifest: published.manifest.name, manifestVersion: published.manifest.version ?? null, manifestSha512: published.manifest.entry?.sha512 ?? null, manifestSize: published.manifest.entry?.size ?? null }
            : { checksums: asset.checksums, checksumsSha256: published.sums ?? null }),
        },
        links,
      };
      report.assets.push(entry);
      verifyAsset(kind, release, asset, { github: published.github ?? undefined, manifest: published.manifest, sums: published.sums }, actual);
      entry.result = "verified";
    }
    report.result = "verified";
  } catch (error) {
    if (!(error instanceof PrerequisiteError)) throw error;
    report.failure = error.message;
    progress(error.message);
    code = 3;
  }
  writeFileSync(join(out, "desktop.json"), `${JSON.stringify(report, null, 2)}\n`);
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const asset of report.assets) {
      process.stdout.write(`${asset.result ?? "MISMATCH"} ${asset.kind} ${asset.name}: ${asset.local.size} bytes, sha256 ${asset.local.sha256}${asset.kind === "desktop" ? `, sha512 ${asset.local.sha512Hex}, ${asset.published.manifest} version ${asset.published.manifestVersion}` : `, listed in ${asset.published.checksums}`}\n`);
    }
    process.stdout.write(`${report.result}: ${input.tag} ${options.platform} (${join(out, "desktop.json")})\n`);
  }
  return code;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    progress(error.message);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.command) {
    progress(USAGE);
    return 2;
  }
  const commands = { build, check, desktop };
  const command = commands[options.command];
  try {
    if (!command) throw new InputError(`Unknown command ${options.command}. Use check, build or desktop.`);
    if (!options.input) throw new InputError(`${options.command} needs --input <file>, such as release-inputs/v0.1.16.json.`);
    const inputPath = resolve(options.input);
    const insideKiroshi = relative(kiroshiRoot, inputPath);
    const inputFile = insideKiroshi.startsWith("..") ? inputPath : insideKiroshi;
    const input = loadReleaseInput(inputPath);
    return await command(options, input, inputFile);
  } catch (error) {
    if (error instanceof InputError) {
      progress(error.message);
      return 2;
    }
    if (error instanceof PrerequisiteError) {
      progress(`Prerequisite not met (${error.check}):\n${error.message}`);
      return 3;
    }
    throw error;
  }
}

process.exitCode = await main();
