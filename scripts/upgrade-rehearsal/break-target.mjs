#!/usr/bin/env node
// Failure fixture for the upgrade rehearsal: an upstream release in which one integration target
// of the Kiroshi change set is removed or duplicated, as an upstream change could. It commits the
// change on top of the release in a local repository, writes a release input for that commit and
// runs the documented build against it. The fixture passes when the build refuses it before
// building: exit code 4, a diagnostic that names the change, its extension point, the upstream
// file and the reason, and no build output. See scripts/upgrade-rehearsal/README.md.
//
//   node scripts/upgrade-rehearsal/break-target.mjs --input <release input> --change <id> \
//     --mode remove|duplicate --out <dir> [--repo <url|dir>] [--change-set <file>]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { git, loadReleaseInput } from "../release-input.mjs";
import { emptyDirectory, kiroshiRevision, kiroshiRoot } from "../upstream-build.mjs";

export const EXPECTED_CODE = { remove: "missing-anchor", duplicate: "ambiguous-anchor" };

/** Removes or duplicates the one occurrence of `anchor` in `text`. */
export function breakTarget(text, anchor, mode) {
  const occurrences = text.split(anchor).length - 1;
  if (occurrences !== 1) throw new Error(`The target occurs ${occurrences} times; the fixture needs a release where it occurs once.`);
  // A replacement function keeps any $ in the anchor literal.
  if (mode === "remove") return text.replace(anchor, () => "");
  if (mode === "duplicate") return text.replace(anchor, () => `${anchor}${anchor}`);
  throw new Error(`Unknown mode ${mode}; use remove or duplicate.`);
}

/** Checks a refused build against the change it broke. Returns the problems, or an empty list. */
export function judgeRefusal({ status, report, outputPresent, change, mode }) {
  const problems = [];
  if (status !== 4) problems.push(`The build exited with ${status}, not 4`);
  if (report?.result !== "rejected") problems.push(`The report result is ${report?.result ?? "missing"}, not rejected`);
  const diagnostic = report?.integration?.diagnostics?.find((entry) => entry.change === change.id);
  if (!diagnostic) problems.push(`No diagnostic names ${change.id}`);
  else {
    if (diagnostic.point !== change.point) problems.push(`The diagnostic names extension point ${diagnostic.point}, not ${change.point}`);
    if (diagnostic.file !== change.file) problems.push(`The diagnostic names ${diagnostic.file}, not ${change.file}`);
    if (diagnostic.code !== EXPECTED_CODE[mode]) problems.push(`The diagnostic code is ${diagnostic.code}, not ${EXPECTED_CODE[mode]}`);
  }
  if (outputPresent.length > 0) problems.push(`The refused build left output: ${outputPresent.join(", ")}`);
  return problems;
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      input: { type: "string" },
      change: { type: "string" },
      mode: { type: "string" },
      out: { type: "string" },
      repo: { type: "string" },
      "change-set": { type: "string", default: "derivation/change-set.mjs" },
    },
  });
  for (const name of ["input", "change", "mode", "out"]) {
    if (!options[name]) {
      process.stderr.write(`break-target needs --${name}. See the usage at the top of this file.\n`);
      process.exit(2);
    }
  }
  if (!EXPECTED_CODE[options.mode]) {
    process.stderr.write("Choose --mode remove or --mode duplicate.\n");
    process.exit(2);
  }
  const inputFile = resolve(options.input);
  const input = loadReleaseInput(inputFile);
  const changeSetFile = resolve(kiroshiRoot, options["change-set"]);
  const changeSet = (await import(pathToFileURL(changeSetFile).href)).default;
  const change = changeSet.changes.find((entry) => entry.id === options.change);
  if (!change || change.kind !== "edit" || !change.point) {
    process.stderr.write(`${options.change} is not an edit change that mounts an extension point.\n`);
    process.exit(2);
  }

  const out = resolve(options.out);
  emptyDirectory(out);
  const upstream = join(out, "upstream");
  process.stderr.write(`==> fetch ${input.tag} into ${upstream}\n`);
  git(["init", "--quiet", upstream]);
  git(["-C", upstream, "fetch", "--quiet", "--depth=1", "--no-tags", options.repo ?? input.upstream, `+refs/tags/${input.tag}:refs/tags/${input.tag}`]);
  const released = git(["-C", upstream, "rev-parse", `refs/tags/${input.tag}^{commit}`]).trim();
  if (released !== input.commit) throw new Error(`${input.tag} resolves to ${released}, but the release input expects ${input.commit}.`);
  git(["-C", upstream, "checkout", "--quiet", "--detach", released]);

  process.stderr.write(`==> ${options.mode} the target of ${change.id} in ${change.file}\n`);
  const path = join(upstream, change.file);
  writeFileSync(path, breakTarget(readFileSync(path, "utf8"), change.anchor, options.mode));
  // The commit exists only in this local fixture. Its identity is a placeholder; a workstation's
  // Git configuration or wrapper may still record its own committer.
  const identity = ["-c", "user.name=Kiroshi rehearsal", "-c", "user.email=rehearsal@kiroshi.invalid"];
  git(["-C", upstream, ...identity, "commit", "--quiet", "--all", "--no-verify", "-m", `Rehearsal fixture: ${options.mode} the ${change.point} target of ${change.id}`]);
  const commit = git(["-C", upstream, "rev-parse", "HEAD"]).trim();
  const tree = git(["-C", upstream, "rev-parse", "HEAD^{tree}"]).trim();
  git(["-C", upstream, "tag", "--force", input.tag, commit]);

  const fixtureInput = join(out, "input.json");
  writeFileSync(fixtureInput, `${JSON.stringify({ ...input, commit, tree }, null, 2)}\n`);
  const build = join(out, "build");
  process.stderr.write(`==> build from the fixture with the documented command\n`);
  const command = ["scripts/kiroshi-build.mjs", "build", "--input", fixtureInput, "--repo", upstream, "--change-set", relative(kiroshiRoot, changeSetFile), "--out", build, "--checks", "none"];
  const run = spawnSync(process.execPath, command, { cwd: kiroshiRoot, encoding: "utf8" });
  writeFileSync(join(out, "build.log"), `${run.stdout}${run.stderr}`);
  const reportFile = join(build, "report.json");
  const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : null;
  const outputPresent = ["source/apps/web/dist", "dist.sha256", "kiroshi.patch"].filter((name) => existsSync(join(build, name)));
  const problems = judgeRefusal({ status: run.status, report, outputPresent, change, mode: options.mode });
  const result = {
    result: problems.length === 0 ? "passed" : "failed",
    kiroshi: kiroshiRevision(),
    input: relative(kiroshiRoot, inputFile),
    release: { tag: input.tag, commit: input.commit },
    fixture: { commit, tree, mode: options.mode, change: change.id, point: change.point, file: change.file },
    command: `node ${command.join(" ")}`,
    exitCode: run.status,
    failure: report?.failure ?? null,
    diagnostics: report?.integration?.diagnostics ?? [],
    outputPresent,
    problems,
  };
  writeFileSync(join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  for (const diagnostic of result.diagnostics) process.stdout.write(`diagnostic: ${diagnostic.change} (extension point ${diagnostic.point}, ${diagnostic.file}): ${diagnostic.code}\n`);
  for (const problem of problems) process.stdout.write(`FAIL ${problem}\n`);
  process.stdout.write(`${result.result}: ${options.mode} ${change.id} refused with exit ${run.status} and no output (${join(out, "result.json")})\n`);
  process.exit(problems.length === 0 ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
