#!/usr/bin/env node
// Derives base Kiroshi from a release input: a clean checkout of the upstream release, the
// Kiroshi change set applied and checked, the web app built with the upstream toolchain in a
// clean environment, the on-demand assets listed for retention and a report of every change
// against the clean input. See derivation/README.md.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, release as osRelease, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { ChangeSetError, formatDiagnostic, IntegrationError, planChangeSet, validateChangeSet, writePlan } from "./change-set.mjs";
import { compareBranding, reviewedFor, scanBranding } from "./branding.mjs";
import { checkIdentity, noticeText } from "./identity.mjs";
import { checkLocalToolchain, checkOriginRelative, digestTree, git, InputError, loadReleaseInput, PrerequisiteError, sha256Text } from "./release-input.mjs";
import { compareTrees } from "./compare-output.mjs";
import { analyzeManifest, fillBuildData, stylesheetReferences, unlistedFiles } from "./retention.mjs";
import { acceptedSummary, capture, checkRelease, CHECKS as UPSTREAM_CHECKS, cleanEnvironment, emptyDirectory, fetchRelease, kiroshiRevision, kiroshiRoot, linkToolchain, progress, renderUpstreamCi, resolveRemote, runStep, tally, upstreamCi, upstreamCiFailure } from "./upstream-build.mjs";

const USAGE = `Usage: node scripts/kiroshi-build.mjs <command> --input <file> [options]

Derives base Kiroshi from a release input: the upstream web app with Kiroshi's
identity, notices, extension runtime and asset retention, and an empty
extension registry.

Commands:
  check     Fetch the release and check every integration location of the change
            set against it; build nothing
  apply     Apply the change set to an existing clean checkout of the release
            commit (--checkout), to work on the changes
  build     Check, apply, build and report into an empty directory

Options:
  --input <file>     Release input, such as release-inputs/v0.1.18.json (required)
  --out <dir>        Empty or new output directory (build)
  --checkout <dir>   Clean checkout of the release commit (apply)
  --stock <dir>      Stock reference output of the same input, to compare files (build)
  --repo <url|dir>   Fetch upstream from here instead of the input's upstream
  --change-set <f>   Change set module (default: derivation/change-set.mjs)
  --branding-review <f>
                     Reviewed lines that still name T3 Code
                     (default: derivation/branding-review.json)
  --store <dir>      pnpm content store to reuse (default: <out>/cache/pnpm-store)
  --checks <list>    Upstream checks after the build, comma-separated:
                     typecheck, boot, unit, browser, or none
                     (default: typecheck,boot,unit)
  --workers <n>      Most parallel workers for installs and tests (default: 4)
  --json             Print the report as JSON on standard output
  -h, --help         Show this help

Exit codes:
  0  passed
  1  the build, an output check or an upstream check failed
  2  invalid usage, release input or change set
  3  a prerequisite was not met; nothing was built
  4  an integration location is missing, ambiguous or incompatible; nothing was built

Example:
  node scripts/kiroshi-build.mjs build --input release-inputs/v0.1.18.json \\
    --out /var/tmp/kiroshi-v0.1.18 --stock /var/tmp/stock-v0.1.18`;

const DEFAULT_CHANGE_SET = "derivation/change-set.mjs";
// The stock reference's upstream checks, and a type check of the changed web app with the
// release's own compiler, which covers the files and edits Kiroshi adds.
const CHECKS = {
  typecheck: { summary: "Type-check the changed web app with the release's TypeScript", cwd: ".", command: ["effect-tsgo", "vp", "check", "--no-fmt", "--no-lint", "apps/web"] },
  ...UPSTREAM_CHECKS,
};

function parseArgs(argv) {
  const options = { checks: "typecheck,boot,unit", workers: "4", "change-set": DEFAULT_CHANGE_SET, "branding-review": BRANDING_REVIEW };
  const flags = new Set(["json", "help"]);
  const valued = new Set(["input", "out", "checkout", "stock", "repo", "change-set", "branding-review", "store", "checks", "workers"]);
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

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** The generators the change set's `generate` changes name. */
const GENERATORS = {
  notice: noticeText,
  releaseVersion: ({ input }) => `// Version from the Kiroshi release input.\nexport const RELEASE_VERSION = ${JSON.stringify(input.version)};\n`,
};

async function loadChangeSet(file) {
  const path = resolve(kiroshiRoot, file);
  const module = await import(pathToFileURL(path).href);
  return { file: relative(kiroshiRoot, path), sha256: sha256(readFileSync(path)), changeSet: validateChangeSet(module.default, { generators: GENERATORS }) };
}

async function generatorContext(input, checkout) {
  const brand = await import(pathToFileURL(join(kiroshiRoot, "derivation", "web", "kiroshi", "brand.ts")).href);
  const licensePath = join(checkout, "LICENSE");
  return { input, upstreamLicense: existsSync(licensePath) ? readFileSync(licensePath, "utf8") : "", notice: brand.KIROSHI_UNOFFICIAL_NOTICE };
}

/** Plans the change set against a checkout and records each change's result. Throws IntegrationError on any failed location. */
async function integrate(loaded, input, checkout, report) {
  const plan = planChangeSet(loaded.changeSet, { checkout, kiroshiRoot, generators: GENERATORS, context: await generatorContext(input, checkout) });
  report.integration = { changeSet: loaded.file, changeSetSha256: loaded.sha256, changes: plan.results, diagnostics: plan.diagnostics };
  if (plan.diagnostics.length > 0) throw new IntegrationError(plan.diagnostics);
  return plan;
}

const BRANDING_REVIEW = "derivation/branding-review.json";

/** Compares the changed source's remaining "T3 Code" lines with the list reviewed for the release. */
function reviewBranding(checkout, list, tag) {
  const occurrences = reviewedFor(JSON.parse(readFileSync(resolve(kiroshiRoot, list), "utf8")).occurrences, tag);
  const found = scanBranding(checkout);
  const { unreviewed, stale } = compareBranding(found, occurrences);
  const counts = {};
  for (const entry of occurrences) counts[entry.reason] = (counts[entry.reason] ?? 0) + 1;
  return { list: relative(kiroshiRoot, resolve(kiroshiRoot, list)), found: found.length, reviewed: counts, unreviewed, stale };
}

/** Stages the applied changes and records the source difference against the release commit. */
function recordDifference(checkout, commit, out) {
  git(["-C", checkout, "add", "--all"]);
  const tree = git(["-C", checkout, "write-tree"]).trim();
  const patch = git(["-C", checkout, "diff", "--cached", "--binary", "--full-index", commit]);
  const stat = git(["-C", checkout, "diff", "--cached", "--numstat", commit]).trim();
  const status = git(["-C", checkout, "diff", "--cached", "--name-status", commit]).trim();
  const files = status
    ? status.split("\n").map((line) => {
        const [change, path] = line.split("\t");
        const counts = stat.split("\n").find((entry) => entry.endsWith(`\t${path}`))?.split("\t") ?? [];
        return { path, change: { A: "added", M: "modified", D: "deleted" }[change] ?? change, added: counts[0] === "-" ? null : Number(counts[0]), removed: counts[1] === "-" ? null : Number(counts[1]) };
      })
    : [];
  if (out) writeFileSync(join(out, "kiroshi.patch"), patch);
  return { tree, patchSha256: sha256(patch), patch: out ? "kiroshi.patch" : null, files };
}

function writeReports(out, report) {
  writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, "report.md"), renderMarkdown(report));
}

function renderMarkdown(report) {
  const lines = [];
  const input = report.input;
  const list = (items, empty = "none") => (items.length === 0 ? empty : items.map((item) => `\`${item}\``).join(", "));
  lines.push(`# Kiroshi ${input.tag}`, "", `Result: **${report.result}**${report.failure ? ` (${report.failure})` : ""}${report.upstreamCi?.status === "accepted" ? `, with an accepted upstream CI failure: ${acceptedSummary(report.upstreamCi)}` : ""}`, "");
  lines.push("## Input", "", "| Field | Value |", "| --- | --- |");
  lines.push(`| Release input | \`${report.inputFile}\` (sha256 \`${report.inputSha256}\`) |`);
  lines.push(`| Upstream | ${report.upstream?.repository ?? input.upstream} |`);
  lines.push(`| Tag and commit | \`${input.tag}\` → \`${report.upstream?.commit ?? "not resolved"}\` |`);
  lines.push(`| Tree | \`${report.upstream?.tree ?? "not fetched"}\` |`);
  lines.push(`| Kiroshi revision | \`${report.kiroshi.revision}\`${report.kiroshi.dirty ? " with uncommitted changes" : ""} |`);
  if (report.integration) lines.push(`| Change set | \`${report.integration.changeSet}\` (sha256 \`${report.integration.changeSetSha256}\`) |`);
  lines.push(`| Started | ${report.startedAt} |`, `| Finished | ${report.finishedAt ?? "unfinished"} |`, "");
  lines.push("## Prerequisites", "");
  for (const item of report.prerequisites) lines.push(`- **${item.check}**: ${item.result}${typeof item.detail === "string" ? ` — ${item.detail.replaceAll("\n", " ")}` : ""}`);
  lines.push("");
  if (report.integration) {
    lines.push("## Changes applied to the clean checkout", "", "Every change, in the order applied. See the change set for each change's anchor and text.", "");
    lines.push("| Change | Purpose | Kind | File | Result |", "| --- | --- | --- | --- | --- |");
    for (const change of report.integration.changes) lines.push(`| \`${change.id}\` | ${change.purpose} | ${change.kind}${change.files ? ` (${change.files} files)` : ""} | \`${change.file}\` | ${change.result}${change.code ? `: ${change.code}` : ""} |`);
    lines.push("");
    if (report.integration.diagnostics.length > 0) {
      lines.push("### Integration failures", "");
      for (const diagnostic of report.integration.diagnostics) lines.push(`- ${formatDiagnostic(diagnostic)}`);
      lines.push("");
    }
  }
  if (report.sourceDifference) {
    const difference = report.sourceDifference;
    lines.push("## Source difference against the release commit", "");
    lines.push(`The complete difference is \`${difference.patch}\` (sha256 \`${difference.patchSha256}\`). The changed source has tree \`${difference.tree}\`; the same input and change set always give the same tree.`, "");
    lines.push("| File | Change | Lines added | Lines removed |", "| --- | --- | --- | --- |");
    for (const file of difference.files) lines.push(`| \`${file.path}\` | ${file.change} | ${file.added ?? "binary"} | ${file.removed ?? "binary"} |`);
    lines.push("");
  }
  if (report.toolchain) {
    lines.push("## Toolchain", "");
    for (const [name, value] of Object.entries(report.toolchain)) lines.push(`- ${name}: \`${value}\``);
    lines.push("");
  }
  if (report.buildEnvironment) {
    lines.push("## Build environment", "", "Every other variable is absent from the build's environment.", "");
    for (const [name, value] of Object.entries(report.buildEnvironment.effective)) lines.push(`- \`${name}=${value}\``);
    lines.push("", `Read by the build and left unset: ${report.buildEnvironment.unset.map((name) => `\`${name}\``).join(", ")}.`, "");
  }
  if (report.steps.length > 0) {
    lines.push("## Steps", "", "| Step | Command | Exit | Seconds |", "| --- | --- | --- | --- |");
    for (const step of report.steps) lines.push(`| ${step.name} | \`${step.command.join(" ")}\` | ${step.exitCode} | ${Math.round(step.durationMs / 1000)} |`);
    lines.push("");
  }
  if (report.output) {
    const output = report.output;
    lines.push("## Output", "");
    lines.push(`- Directory: \`${output.directory}\``);
    lines.push(`- Files: ${output.files}, ${output.bytes} bytes`);
    lines.push(`- Listing sha256: \`${output.sha256}\` (\`${output.listing}\`; run \`sha256sum -c\` on it inside the build folder)`);
    lines.push(`- Canonical sha256: \`${output.canonicalSha256}\`; it reads ${list(output.orderUnstable, "no file")} with sorted keys`);
    lines.push(`- index.html at the root with origin-relative URLs: ${output.originRelative.length === 0 ? "yes" : output.originRelative.join("; ")}`);
    lines.push(`- Tracked source unchanged by install and build: ${report.sourceUnchanged ? "yes" : "no"}`, "");
  }
  if (report.branding) {
    const branding = report.branding;
    lines.push("## T3 Code in the changed source", "");
    lines.push(`${branding.found} lines of the web app's source still name T3 Code. Each is reviewed in \`${branding.list}\`: ${Object.entries(branding.reviewed).map(([reason, count]) => `${count} ${reason}`).join(", ")}. Unreviewed: ${branding.unreviewed.length}. No longer present: ${branding.stale.length}.`, "");
    for (const entry of branding.unreviewed) lines.push(`- Unreviewed \`${entry.file}\`: \`${entry.text}\``);
    for (const entry of branding.stale) lines.push(`- No longer present \`${entry.file}\`: \`${entry.text}\``);
    if (branding.unreviewed.length + branding.stale.length > 0) lines.push("");
  }
  if (report.identity) {
    const identity = report.identity;
    lines.push("## Identity and notices", "");
    lines.push(`- Title: \`${identity.title}\``);
    lines.push(`- Checked ${identity.scanned} output files against ${identity.protectedFiles} protected upstream brand files and the T3 wordmark outline`);
    lines.push(`- Problems: ${identity.problems.length === 0 ? "none" : identity.problems.join("; ")}`, "");
  }
  if (report.retention) {
    const retention = report.retention;
    lines.push("## Retention", "");
    lines.push(`After first render the window retains ${retention.retain.js.length} on-demand JavaScript chunks and ${retention.retain.css.length} stylesheets (${list(retention.retain.css)}), listed in index.html. ${retention.workerChunks.length} chunks load only inside workers and are not retained in the window.`, "");
    lines.push("### Assets fetched at use", "", "These load when a feature first needs them, through the service. Retention does not cover them.", "");
    lines.push("| Kind | Files | Features |", "| --- | --- | --- |");
    const groups = new Map();
    for (const asset of retention.atUse) {
      const key = asset.kind;
      const group = groups.get(key) ?? { files: 0, features: new Set() };
      group.files += 1;
      for (const feature of asset.features.length > 0 ? asset.features : asset.usedBy) group.features.add(feature);
      groups.set(key, group);
    }
    for (const [kind, group] of [...groups.entries()].sort()) lines.push(`| ${kind} | ${group.files} | ${[...group.features].sort().join("; ")} |`);
    lines.push("", `Stylesheets also reference ${retention.stylesheetReferences.length} files, such as fonts for other scripts, that load when text first needs them: ${list([...new Set(retention.stylesheetReferences.map((reference) => reference.file))])}.`);
    lines.push("", `Files outside the manifest, served from the build folder's root: ${list(retention.unlisted.map((file) => file.file))}.`, "");
    lines.push("`report.json` lists every asset with the chunks that use it.", "");
  }
  if (report.comparison) {
    const comparison = report.comparison;
    lines.push("## Output compared with the stock reference", "");
    lines.push(`Stock reference: \`${comparison.stock}\`, which matches the release input's reference: ${comparison.stockMatchesReference ? "yes" : "no"}.`, "");
    lines.push("Files are matched by name and content with the output hashes removed, because a changed chunk renames every chunk that imports it. Source maps are left out. The source difference above is the record of what changed; this shows where it reached the output.", "");
    lines.push(`- Unchanged names: ${comparison.unchanged}`);
    lines.push(`- Only in Kiroshi (${comparison.onlyDerived.length}): ${list(comparison.onlyDerived)}`);
    lines.push(`- Only in stock (${comparison.onlyStock.length}): ${list(comparison.onlyStock)}`);
    lines.push(`- Changed (${comparison.changed.length}): ${list(comparison.changed)}`);
    lines.push(`- Scripts that a heuristic finds differ only in minified names, which shift when an imported chunk changes (${comparison.renamedOnly.length}): ${list(comparison.renamedOnly)}. The heuristic compares tokens exactly except short names renamed one to one within the file; a rename can still change meaning, so the source difference decides.`, "");
  }
  if (report.checks.length > 0) {
    lines.push("## Upstream checks run on the changed source", "", "| Check | Result | Seconds | Summary |", "| --- | --- | --- | --- |");
    for (const check of report.checks) lines.push(`| ${check.name} | ${check.result} | ${Math.round(check.durationMs / 1000)} | ${check.summary}${check.tally ? ` — ${check.tally}` : ""} |`);
    lines.push("");
  }
  if (report.upstreamCi) lines.push(...renderUpstreamCi(report.upstreamCi));
  return `${lines.join("\n")}\n`;
}

function newReport(kind, input, inputFile) {
  return {
    kind,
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
}

function recordPrerequisiteFailure(report, error) {
  if (!report.prerequisites.some((item) => item.check === error.check && item.result === "failed")) report.prerequisites.push({ check: error.check, result: "failed", detail: error.message });
  progress(`Prerequisite not met (${error.check}):\n${error.message}`);
}

async function build(options, input, inputFile) {
  if (!options.out) throw new InputError("build needs --out <dir>, an empty or new directory for the build.");
  const out = resolve(options.out);
  const workers = Number(options.workers);
  if (!Number.isInteger(workers) || workers < 1) throw new InputError("--workers must be a positive whole number.");
  const checks = options.checks === "none" ? [] : options.checks.split(",").map((name) => name.trim());
  for (const name of checks) if (!CHECKS[name]) throw new InputError(`Unknown check ${name}. Use typecheck, boot, unit, browser or none.`);
  const stockDir = options.stock ? resolve(options.stock) : null;
  if (stockDir && !existsSync(join(stockDir, "source", input.build.workspace, "dist", "index.html"))) throw new InputError(`${stockDir} holds no stock reference build. Pass the --out directory of scripts/stock-reference.mjs build.`);
  const loaded = await loadChangeSet(options["change-set"]);
  emptyDirectory(out);

  const source = join(out, "source");
  const home = join(out, "home");
  const logs = join(out, "logs");
  const store = resolve(options.store ?? join(out, "cache", "pnpm-store"));
  const browsers = join(out, "cache", "ms-playwright");
  const toolchainBin = join(out, "toolchain", "bin");
  for (const directory of [home, logs, store]) mkdirSync(directory, { recursive: true });
  const repository = options.repo ?? input.upstream;
  const report = newReport("kiroshi-build", input, inputFile);
  const finish = (result, failure, code) => {
    report.result = result;
    if (failure) report.failure = failure;
    report.finishedAt = new Date().toISOString();
    writeReports(out, report);
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else {
      process.stdout.write(`${result}: Kiroshi ${input.tag}${failure ? ` (${failure})` : ""}\nreport: ${join(out, "report.md")}\n`);
      if (report.upstreamCi?.status === "accepted") process.stdout.write(`accepted upstream CI failure: ${acceptedSummary(report.upstreamCi)}\n`);
    }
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

    progress(`==> check and apply the change set ${loaded.file}`);
    const plan = await integrate(loaded, input, source, report);
    writePlan(plan, source);
    report.sourceDifference = recordDifference(source, input.commit, out);
    report.branding = reviewBranding(source, options["branding-review"], input.tag);
    if (report.branding.unreviewed.length + report.branding.stale.length > 0) {
      return finish("failed", `branding: ${report.branding.unreviewed.length} unreviewed and ${report.branding.stale.length} stale T3 Code lines; see ${report.branding.list}`, 1);
    }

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

    const unstaged = git(["-C", source, "diff", "--name-only"]).trim();
    const untracked = git(["-C", source, "ls-files", "--others", "--exclude-standard"]).trim();
    const changed = [unstaged, untracked].filter(Boolean).join("\n");
    report.sourceUnchanged = changed.length === 0;
    const dist = join(source, input.build.workspace, "dist");
    const indexPath = join(dist, "index.html");
    if (!existsSync(indexPath)) return finish("failed", "the build wrote no index.html", 1);

    progress("==> list on-demand assets and write them into index.html");
    const manifest = JSON.parse(readFileSync(join(dist, ".vite", "manifest.json"), "utf8"));
    const analysis = analyzeManifest(manifest);
    writeFileSync(indexPath, fillBuildData(readFileSync(indexPath, "utf8"), { version: 1, release: input.tag, retain: analysis.retain }));
    report.retention = { ...analysis, stylesheetReferences: stylesheetReferences(dist, analysis.retain.css), unlisted: unlistedFiles(dist, manifest) };

    const tree = await digestTree(dist);
    const sourceMaps = tree.files.filter((file) => /\.map$/iu.test(file.path)).map((file) => file.path);
    writeFileSync(join(out, "dist.sha256"), tree.listing);
    report.output = {
      directory: dist,
      files: tree.files.length,
      bytes: tree.bytes,
      sha256: tree.sha256,
      canonicalSha256: tree.canonicalSha256,
      orderUnstable: tree.files.filter((file) => file.canonicalSha256).map((file) => file.path),
      listing: "dist.sha256",
      originRelative: checkOriginRelative(readFileSync(indexPath, "utf8")),
    };
    report.identity = checkIdentity(dist, source, loaded.changeSet);
    if (stockDir) {
      const stockTree = await digestTree(join(stockDir, "source", input.build.workspace, "dist"));
      report.comparison = {
        stock: stockDir,
        stockMatchesReference: !input.reference || (stockTree.canonicalSha256 === input.reference.canonicalSha256 && stockTree.files.length === input.reference.files),
        ...compareTrees(join(stockDir, "source", input.build.workspace, "dist"), stockTree.listing, dist, tree.listing),
      };
    }
    if (!report.sourceUnchanged) return finish("failed", `install or build changed source files: ${changed.split("\n").join(", ")}`, 1);
    if (report.output.originRelative.length > 0) return finish("failed", report.output.originRelative.join("; "), 1);
    if (sourceMaps.length > 0) {
      return finish(
        "failed",
        `build emitted ${sourceMaps.length} source map file${sourceMaps.length === 1 ? "" : "s"}: ${sourceMaps.slice(0, 5).join(", ")}${sourceMaps.length > 5 ? ", ..." : ""}`,
        1,
      );
    }
    if (report.identity.problems.length > 0) return finish("failed", `identity: ${report.identity.problems.join("; ")}`, 1);
    if (report.comparison && !report.comparison.stockMatchesReference) return finish("failed", `${stockDir} does not match the stock reference the release input records`, 1);

    const playwrightEnv = cleanEnvironment(home, source, toolchainBin, { PLAYWRIGHT_BROWSERS_PATH: browsers });
    const playwright = join(source, input.build.workspace, "node_modules", "playwright");
    const browsersInstall = runStep(report, logs, "install-chromium", ["node", join(playwright, "cli.js"), "install", "--only-shell", "chromium"], { cwd: source, env: playwrightEnv });
    if (browsersInstall.exitCode !== 0) return finish("failed", "Chromium for the frontend checks could not be installed", 1);

    const gateCommand = ["node", join(kiroshiRoot, "scripts", "version-check", "built-check.mjs"), dist, input.version, playwright];
    const gate = runStep(report, logs, "check-desktop-version", gateCommand, { cwd: source, env: playwrightEnv });
    report.checks.push({
      name: "desktop-version",
      summary: "Exercise the built document's release gate with synthetic bridge responses",
      result: gate.exitCode === 0 ? "passed" : "failed",
      command: gateCommand,
      exitCode: gate.exitCode,
      durationMs: gate.durationMs,
      log: gate.log,
    });
    if (gate.exitCode !== 0) return finish("failed", "the built Desktop release gate failed; see check-desktop-version.log", 1);
    for (const name of checks) {
      const check = CHECKS[name];
      const command = typeof check.command === "function" ? check.command(workers) : check.command;
      const env = cleanEnvironment(home, source, toolchainBin, { PLAYWRIGHT_BROWSERS_PATH: browsers });
      const step = runStep(report, logs, `check-${name}`, command, { cwd: join(source, check.cwd), env });
      report.checks.push({ name, summary: check.summary, command, exitCode: step.exitCode, durationMs: step.durationMs, log: step.log, result: step.exitCode === 0 ? "passed" : "failed", tally: tally(step.log) });
    }
    progress("==> read upstream CI for the release commit");
    report.upstreamCi = upstreamCi(input.commit, input.upstreamCi?.accepted ?? []);
    const failedChecks = report.checks.filter((check) => check.result !== "passed").map((check) => check.name);
    if (failedChecks.length > 0) return finish("failed", `upstream checks failed on the changed source: ${failedChecks.join(", ")}`, 1);
    if (report.upstreamCi.status === "failed") return finish("failed", upstreamCiFailure(report.upstreamCi), 1);
    return finish("passed", undefined, 0);
  } catch (error) {
    if (error instanceof PrerequisiteError) {
      recordPrerequisiteFailure(report, error);
      return finish("rejected", `prerequisite ${error.check} not met`, 3);
    }
    if (error instanceof IntegrationError) {
      progress(`Integration failed:\n${error.message}`);
      return finish("rejected", `${error.diagnostics.length} integration location${error.diagnostics.length === 1 ? "" : "s"} failed`, 4);
    }
    throw error;
  }
}

async function check(options, input, inputFile) {
  const loaded = await loadChangeSet(options["change-set"]);
  const repository = options.repo ?? input.upstream;
  const report = { kind: "kiroshi-check", inputFile, input: { tag: input.tag, commit: input.commit }, repository, prerequisites: [] };
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-check-"));
  let code = 0;
  try {
    checkLocalToolchain(input, { nodeVersion: process.version });
    report.prerequisites.push({ check: "local-node", result: "passed", detail: process.version });
    resolveRemote(input, repository, report.prerequisites);
    progress(`==> fetch ${input.tag}`);
    fetchRelease(input, repository, scratch);
    checkRelease(input, join(scratch, ".git"), report.prerequisites);
    git(["-C", scratch, "checkout", "--quiet", "--detach", input.commit]);
    const plan = await integrate(loaded, input, scratch, report);
    writePlan(plan, scratch);
    report.sourceDifference = recordDifference(scratch, input.commit, null);
    report.branding = reviewBranding(scratch, options["branding-review"], input.tag);
    report.result = report.branding.unreviewed.length + report.branding.stale.length === 0 ? "passed" : "failed";
    if (report.result === "failed") code = 1;
  } catch (error) {
    if (error instanceof PrerequisiteError) {
      recordPrerequisiteFailure(report, error);
      report.result = "rejected";
      code = 3;
    } else if (error instanceof IntegrationError) {
      report.result = "rejected";
      code = 4;
    } else throw error;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const item of report.prerequisites) process.stdout.write(`${item.result === "passed" ? "PASS" : "FAIL"} ${item.check}${typeof item.detail === "string" ? `: ${item.detail.split("\n")[0]}` : ""}\n`);
    for (const change of report.integration?.changes ?? []) process.stdout.write(`${change.result === "failed" ? "FAIL" : "PASS"} change ${change.id} (${change.file})${change.code ? `: ${change.code}` : ""}\n`);
    for (const diagnostic of report.integration?.diagnostics ?? []) process.stdout.write(`  ${formatDiagnostic(diagnostic)}\n`);
    if (report.sourceDifference) process.stdout.write(`source difference: ${report.sourceDifference.files.length} files, tree ${report.sourceDifference.tree}, patch sha256 ${report.sourceDifference.patchSha256}\n`);
    if (report.branding) {
      const { found, unreviewed, stale } = report.branding;
      process.stdout.write(`${unreviewed.length + stale.length === 0 ? "PASS" : "FAIL"} branding: ${found} lines name T3 Code, ${unreviewed.length} unreviewed, ${stale.length} stale (${report.branding.list})\n`);
      for (const entry of unreviewed) process.stdout.write(`  unreviewed ${entry.file}: ${entry.text}\n`);
      for (const entry of stale) process.stdout.write(`  stale ${entry.file}: ${entry.text}\n`);
    }
    process.stdout.write(`${report.result}: ${input.tag} at ${input.commit} with ${loaded.file}\n`);
  }
  return code;
}

async function apply(options, input) {
  if (!options.checkout) throw new InputError("apply needs --checkout <dir>, a clean checkout of the release commit.");
  const checkout = resolve(options.checkout);
  const loaded = await loadChangeSet(options["change-set"]);
  let head;
  try {
    head = git(["-C", checkout, "rev-parse", "HEAD"]).trim();
  } catch {
    throw new InputError(`${checkout} is not a Git checkout.`);
  }
  if (head !== input.commit) throw new PrerequisiteError("clean-checkout", `${checkout} is at ${head}, not the release commit ${input.commit}.`);
  const dirty = git(["-C", checkout, "status", "--porcelain"]).trim();
  if (dirty) throw new PrerequisiteError("clean-checkout", `${checkout} has changes, so applying the change set again would add to them. Start from a clean checkout of ${input.commit}:\n${dirty}`);
  const report = { prerequisites: [] };
  try {
    const plan = await integrate(loaded, input, checkout, report);
    writePlan(plan, checkout);
  } catch (error) {
    if (Array.isArray(error.undoFailures)) {
      // A write failed after the plan passed. Report that error, then what the undo left.
      progress(`failed: could not write ${error.path ?? "a planned file"}: ${error.message}`);
      if (error.undoFailures.length === 0) progress(`Every earlier change was undone, so ${checkout} is as it was.`);
      else progress(`These changes could not be undone and are still in ${checkout}:\n${error.undoFailures.map((failure) => `  ${failure.path}: ${failure.message}`).join("\n")}`);
      return 1;
    }
    if (!(error instanceof IntegrationError)) throw error;
    process.stdout.write(`${error.message}\nrejected: nothing was written\n`);
    return 4;
  }
  for (const change of report.integration.changes) process.stdout.write(`applied ${change.id} (${change.file})\n`);
  process.stdout.write(`applied ${report.integration.changes.length} changes to ${checkout}. The build fills index.html's retention list after vp build; see derivation/README.md.\n`);
  return 0;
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
  const commands = { build, check, apply };
  const command = commands[options.command];
  try {
    if (!command) throw new InputError(`Unknown command ${options.command}. Use check, apply or build.`);
    if (!options.input) throw new InputError(`${options.command} needs --input <file>, such as release-inputs/v0.1.18.json.`);
    const inputPath = resolve(options.input);
    const insideKiroshi = relative(kiroshiRoot, inputPath);
    const inputFile = insideKiroshi.startsWith("..") ? inputPath : insideKiroshi;
    const input = loadReleaseInput(inputPath);
    return await command(options, input, inputFile);
  } catch (error) {
    if (error instanceof InputError || error instanceof ChangeSetError) {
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
