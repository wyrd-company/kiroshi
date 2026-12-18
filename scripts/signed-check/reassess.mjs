#!/usr/bin/env node
// Settles a saved signed-check run against the decisions recorded now, without running anything
// or changing the run's own files. It reads the run's results.json, keeps every observation and
// every failure, error and skip, settles the rest with decisions.mjs as a new run would, and
// writes the settled results and a report beside them in a new folder.
//
//   node scripts/signed-check/reassess.mjs --results <run>/results.json --out <new dir>
//     [--wayland-evidence <capture-sounds trial results.json>] [--final-acceptance] [--report-only]
//
// --report-only settles nothing: it writes the saved run's own results again as a report in the
// current wording, such as renderer memory in MiB from either field name.
//
// It exits as the check does: 0 passed, 3 only deferred evidence, 1 otherwise.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { assess } from "./decisions.mjs";
import { summarize } from "./summary.mjs";

const { values: options } = parseArgs({ options: { results: { type: "string" }, out: { type: "string" }, "wayland-evidence": { type: "string" }, "final-acceptance": { type: "boolean" }, "report-only": { type: "boolean" } } });
if (!options.results || !options.out) {
  process.stderr.write("reassess needs --results and --out. See the usage at the top of this file.\n");
  process.exit(2);
}

/** A saved run with its parts back to what they observed: failures, errors and skips stand. */
export function reopen(saved) {
  const results = structuredClone(saved);
  for (const part of results.parts ?? []) {
    if (part.result === "skipped") continue;
    part.result = part.failures?.length || part.error ? "failed" : "passed";
  }
  return results;
}

const text = readFileSync(resolve(options.results));
const wayland = options["wayland-evidence"] ? JSON.parse(readFileSync(resolve(options["wayland-evidence"]), "utf8")) : null;
const results = options["report-only"] ? JSON.parse(text) : assess(reopen(JSON.parse(text)), { finalAcceptance: Boolean(options["final-acceptance"]), wayland });
results.reassessed = { at: new Date().toISOString(), from: { file: "results.json", sha256: createHash("sha256").update(text).digest("hex"), result: JSON.parse(text).result }, wayland: options["wayland-evidence"] ? { sha256: createHash("sha256").update(readFileSync(resolve(options["wayland-evidence"]))).digest("hex") } : null };
const summary = summarize(results);
results.result = summary.result;
results.summary = summary;
const out = resolve(options.out);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
const note = options["report-only"]
  ? `Re-rendered ${results.reassessed.at} from a saved run (results.json sha256 \`${results.reassessed.from.sha256}\`, recorded result ${results.reassessed.from.result}) in the report's current wording, with nothing settled again: every part's result is the run's own. Screenshots and logs are the saved run's.\n\n`
  : `Reassessed ${results.reassessed.at} from a saved run (results.json sha256 \`${results.reassessed.from.sha256}\`, recorded result ${results.reassessed.from.result}) against the decisions recorded in scripts/signed-check/decisions.mjs. No observation, failure, error or skip was changed; screenshots and logs are the saved run's.\n\n`;
writeFileSync(join(out, "report.md"), summary.markdown.replace(/^(# Signed Desktop check: \S+\n\n)/u, `$1${note}`));
process.stdout.write(`${summary.result}: ${summary.passed}/${summary.total} parts\n`);
process.exit(summary.result === "passed" ? 0 : summary.result === "deferred" ? 3 : 1);
