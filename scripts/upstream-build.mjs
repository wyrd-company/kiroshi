// The steps every build of an upstream release shares: fetching and checking the release,
// linking the recorded toolchain, a clean process environment, logged steps, upstream checks
// and upstream CI. scripts/stock-reference.mjs and scripts/kiroshi-build.mjs both use them.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkBuildInputs,
  checkCapabilities,
  checkDeclaredToolchain,
  checkNoEnvFiles,
  checkTagRevision,
  classifyBuildInputs,
  FAILED_CONCLUSIONS,
  findEnvFiles,
  git,
  InputError,
  PrerequisiteError,
  probeCapabilities,
  readAtCommit,
  resolveTag,
  runnerEnvironment,
  scanBuildInputsAtCommit,
} from "./release-input.mjs";

export const CHECKS = {
  boot: { summary: "Boot the built web client in headless Chromium (CI: Build)", cwd: ".", command: ["node", "apps/web/scripts/verify-built-boot.ts"], browser: true },
  unit: { summary: "Web unit tests (CI: Test Web, unit project)", cwd: "apps/web", command: (workers) => ["vp", "test", "run", "--project", "unit", `--maxWorkers=${workers}`] },
  browser: {
    summary: "Web browser tests in headless Chromium (CI: Test Web, browser project)",
    cwd: "apps/web",
    command: (workers) => ["vp", "test", "run", "--project", "browser", `--maxWorkers=${workers}`],
    browser: true,
  },
};
export { FAILED_CONCLUSIONS };
export const SYSTEM_PATH = ["/usr/bin", "/bin"].join(delimiter);
export const kiroshiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const progress = (message) => process.stderr.write(`${message}\n`);

export function which(command, pathValue = process.env.PATH ?? "") {
  for (const directory of pathValue.split(delimiter)) {
    if (directory && existsSync(join(directory, command))) return join(directory, command);
  }
  return null;
}

export function emptyDirectory(path) {
  if (existsSync(path)) {
    if (!statSync(path).isDirectory() || readdirSync(path).length > 0) {
      throw new InputError(`${path} is not empty. Choose a new or empty directory so the reference starts clean.`);
    }
  } else mkdirSync(path, { recursive: true });
}

export function kiroshiRevision() {
  try {
    const revision = git(["-C", kiroshiRoot, "rev-parse", "HEAD"]).trim();
    const dirty = git(["-C", kiroshiRoot, "status", "--porcelain", "--untracked-files=no"]).trim().length > 0;
    return { revision, dirty };
  } catch {
    return { revision: null, dirty: null };
  }
}

// Fetches only the release tag into a new repository and checks its commit and tree.
export function fetchRelease(input, repository, directory) {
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
export function checkRelease(input, gitDir, results) {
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

export function resolveRemote(input, repository, results) {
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
export function linkToolchain(directory) {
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

export function cleanEnvironment(home, source, toolchainBin, extra = {}) {
  return runnerEnvironment({ path: [join(source, "node_modules", ".bin"), toolchainBin, SYSTEM_PATH].join(delimiter), home }, extra);
}

export function runStep(report, logs, name, command, { cwd, env }) {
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
  if (step.exitCode !== 0) {
    if (step.error) progress(step.error);
    const logTail = readFileSync(log, "utf8").trimEnd().split("\n").slice(-80).join("\n");
    if (logTail) progress(`    Last lines of ${name}.log:\n${logTail}`);
  }
  return step;
}

export function capture(command, args, options) {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
  } catch (error) {
    return null;
  }
}

/**
 * Reads upstream CI for the release commit and judges it against the failed runs the release
 * input accepts. Each accepted entry must match one completed failed run by name, URL and
 * conclusion. The status is `passed` when every run passed, `accepted` when every failure matches
 * an entry and every entry matches a failure, `unavailable` when CI cannot be read and nothing is
 * accepted, and `failed` otherwise, including runs still queued or running, entries that match
 * no failure and CI that cannot be read while entries wait for it.
 */
export function upstreamCi(commit, accepted = []) {
  if (!which("gh")) return judgeUpstreamCi({ unreadable: "gh is not installed" }, accepted);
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
    return judgeUpstreamCi({ runs }, accepted);
  } catch (error) {
    return judgeUpstreamCi({ unreadable: (error.stderr || error.message || "").toString().trim().split("\n")[0] }, accepted);
  }
}

export function judgeUpstreamCi({ runs, unreadable }, accepted = []) {
  if (unreadable !== undefined || runs.length === 0) {
    const reason = unreadable ?? "no check runs at the release commit";
    if (accepted.length === 0) return { status: "unavailable", reason };
    return { status: "failed", reason: `${reason}, so the accepted failures cannot be matched`, accepted: accepted.map((entry) => ({ ...entry, matched: false })) };
  }
  const counts = {};
  for (const run of runs) counts[run.conclusion || run.status] = (counts[run.conclusion || run.status] ?? 0) + 1;
  const failed = runs.filter((run) => FAILED_CONCLUSIONS.has(run.conclusion) || run.status !== "completed");
  const matches = (entry, run) => run.status === "completed" && entry.name === run.name && entry.url === run.url && entry.conclusion === run.conclusion;
  const unmatched = failed.filter((run) => !accepted.some((entry) => matches(entry, run)));
  const stale = accepted.filter((entry) => !failed.some((run) => matches(entry, run)));
  const result = { total: runs.length, counts, failed, runs };
  if (accepted.length === 0) return { status: failed.length === 0 ? "passed" : "failed", ...result };
  const status = unmatched.length === 0 && stale.length === 0 ? "accepted" : "failed";
  return { status, ...result, accepted: accepted.map((entry) => ({ ...entry, matched: !stale.includes(entry) })), unmatched, stale };
}

/** Names each accepted failure, for the last line of a report and of a command's output. */
export function acceptedSummary(ci) {
  return (ci?.accepted ?? []).map((entry) => `${entry.name} (${entry.conclusion}, ${entry.url})`).join("; ");
}

/** The upstream CI result a later check carries forward: its status, failed runs and accepted entries. */
export function upstreamCiRecord(ci) {
  if (!ci) return null;
  return {
    status: ci.status,
    ...(ci.reason ? { reason: ci.reason } : {}),
    failed: (ci.failed ?? []).map(({ name, status, conclusion, url }) => ({ name, status, conclusion, url })),
    ...(ci.accepted ? { accepted: ci.accepted } : {}),
  };
}

/** Why upstream CI failed the build, or null when it did not. */
export function upstreamCiFailure(ci) {
  if (ci?.status !== "failed") return null;
  if (!ci.accepted) return "upstream CI reports failed check runs at the release commit";
  const parts = [];
  if (ci.reason) parts.push(ci.reason);
  const pending = (ci.unmatched ?? []).filter((run) => run.status !== "completed");
  const failures = (ci.unmatched ?? []).filter((run) => run.status === "completed");
  if (failures.length > 0) parts.push(`failed runs the release input does not accept: ${failures.map((run) => run.name).join(", ")}`);
  if (pending.length > 0) parts.push(`runs not finished: ${pending.map((run) => run.name).join(", ")}`);
  if ((ci.stale ?? []).length > 0) parts.push(`accepted entries that match no failed run: ${ci.stale.map((entry) => entry.name).join(", ")}`);
  return `upstream CI at the release commit does not match the accepted failures: ${parts.join("; ")}`;
}

/** The report section for upstream CI. An accepted failure is named on its last line. */
export function renderUpstreamCi(ci) {
  const lines = ["## Upstream CI at the release commit", ""];
  if (ci.total === undefined) lines.push(`${ci.status === "unavailable" ? "Unavailable" : "Failed"}: ${ci.reason}`);
  else {
    lines.push(`${ci.status}: ${ci.total} check runs, ${Object.entries(ci.counts).map(([key, count]) => `${count} ${key}`).join(", ")}.`);
    for (const run of ci.failed) lines.push(`- ${run.name}: ${run.conclusion || run.status} ${run.url}`);
  }
  if (ci.accepted) {
    lines.push("", "Failed runs the release input accepts:", "");
    for (const entry of ci.accepted) lines.push(`- ${entry.matched ? "Matched" : "Not matched"}: ${entry.name}, ${entry.conclusion}, ${entry.url}. ${entry.reason}`);
  }
  if (ci.status === "accepted") lines.push("", `Accepted upstream CI failure: ${acceptedSummary(ci)}`);
  return [...lines, ""];
}

export function tally(log) {
  const text = readFileSync(log, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
  const files = text.match(/Test Files\s+([^\n]+)/)?.[1]?.trim();
  const tests = text.match(/\n\s+Tests\s+([^\n]+)/)?.[1]?.trim();
  return files ? `files ${files}; tests ${tests}` : text.includes("booted and mounted React") ? "booted and mounted React" : undefined;
}
