#!/usr/bin/env node
// Extracts, as recorded, a saved run's at-use step records for voice input and the PNG and HEIC
// pastes, with the build report's at-use files for their groups, for the first-use regression
// tests in signed-check.test.mjs.
//
//   node scripts/signed-check/test-data/extract-at-use.mjs <results.json> <kiroshi build>/report.json <out.json>
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";

const [results, report, out] = process.argv.slice(2);
const text = readFileSync(results);
const run = JSON.parse(text);
const retention = JSON.parse(readFileSync(report, "utf8")).retention;
const groups = ["voice input", "app styles, image attachments and diff rendering", "image attachments"];
const inventory = {};
for (const item of retention.atUse) for (const feature of item.features) if (groups.includes(feature)) (inventory[feature] ??= []).push(item.file);
const atUse = run.parts.find((part) => part.part === "at-use");
const ids = atUse.firstUse.map((record) => record.id).filter((id) => /voice input|paste a PNG|paste a HEIC/u.test(id));
const keep = (record) => ({ id: record.id, covers: record.covers, ok: record.ok, observed: record.observed, blocked: record.blocked, startedMs: record.startedMs, endedMs: record.endedMs, requests: record.requests, serviceRequests: record.serviceRequests });
const extract = {
  source: { sha256: createHash("sha256").update(text).digest("hex"), note: "run 7 at a3f1b3d, published results.json; the at-use records of the voice input, PNG paste and HEIC paste steps, as recorded" },
  inventory,
  steps: ids.map((id) => ({ id, covers: atUse.firstUse.find((record) => record.id === id).covers })),
  outage: atUse.firstUse.filter((record) => ids.includes(record.id)).map(keep),
  afterReturn: atUse.afterReturn.filter((record) => ids.includes(record.id)).map(keep),
  afterReturnLoad: (atUse.afterReturnLoad ?? []).filter((request) => /pcmWorklet|imageCompression|heic-to/u.test(request.path)),
};
writeFileSync(out, `${JSON.stringify(extract, null, 1)}\n`);
process.stdout.write(`${ids.length} steps, ${statSync(out).size} bytes\n`);
