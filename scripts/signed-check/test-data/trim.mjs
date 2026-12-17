#!/usr/bin/env node
// Trims a saved signed-check or capture-sounds trial results.json to the fields decisions.mjs
// reads, keeping their values as recorded, for the regression tests in signed-check.test.mjs.
//
//   node scripts/signed-check/test-data/trim.mjs <results.json> <out.json>
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [source, out] = process.argv.slice(2);
const text = readFileSync(source);
const run = JSON.parse(text);
const pick = (object, keys) => Object.fromEntries(keys.filter((key) => object?.[key] !== undefined).map((key) => [key, object[key]]));
const PART_KEYS = ["part", "result", "failures", "error", "observed", "kiroshi", "bundled", "trials", "longBlock", "reload", "pickerSameSession", "handover", "cycles", "coverage", "exceptions", "crashParity"];
const trimmed = {
  source: { sha256: createHash("sha256").update(text).digest("hex"), kind: run.kind, result: run.result, startedAt: run.startedAt },
  kind: run.kind,
  result: run.result,
  provenance: run.kind === "kiroshi-signed-check" ? { kiroshiRevision: run.provenance.kiroshiRevision, builds: { kiroshi: pick(run.provenance.builds.kiroshi, ["listingSha256", "revision"]) }, speech: run.provenance.speech } : pick(run.provenance, ["kiroshiRevision", "build"]),
  parts: run.parts.map((part) => {
    const kept = pick(part, PART_KEYS);
    // The at-use part's walks are large; the decisions read only coverage and exceptions.
    if (kept.coverage) kept.coverage = kept.coverage.map((group) => ({ ...group, steps: group.steps.map((step) => pick(step, ["step", "blocked", "during", "afterReturn"])) }));
    if (kept.exceptions) kept.exceptions = kept.exceptions.map((exception) => pick(exception, ["step", "duringOutage", "worksAfterReturn", "afterReturn"]));
    if (kept.trials) kept.trials = kept.trials.map((trial) => pick(trial, ["trial", "probe", "interval", "name", "promotion", "rollback", "summary", "reloadAfterMs", "documentsLoaded", "workCheck", "unavailablePage", "recovery", "landing", "shows"]));
    return kept;
  }),
  measurements: run.measurements ? { retentionCost: run.measurements.retentionCost } : undefined,
};
writeFileSync(out, `${JSON.stringify(trimmed, null, 1)}\n`);
