import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32 } from "node:zlib";

import { writeProject, zip } from "./fixtures.mjs";
import { summarize } from "./summary.mjs";

const passed = (part) => ({ part, case: part, result: "passed" });

test("the check passes only when every part ran and passed with no filter", () => {
  assert.equal(summarize({ parts: [passed("provenance"), passed("setup"), passed("service-outage")] }).result, "passed");
  assert.equal(summarize({ parts: [] }).result, "failed", "an empty run cannot pass");
  assert.equal(summarize({ parts: [passed("setup"), { part: "at-use", result: "skipped" }] }).result, "failed", "a skipped part cannot pass");
  assert.equal(summarize({ parts: [passed("setup"), { part: "at-use", result: "failed", failures: ["x"] }] }).result, "failed");
  assert.equal(summarize({ partsFilter: "at-use", parts: [passed("setup"), passed("at-use")] }).result, "failed", "a filtered run cannot pass");
});

test("the report presents failures, exceptions, handovers and measurements", () => {
  const { markdown, passed: count, total } = summarize({
    parts: [
      { part: "service-outage", case: "service-outage", result: "failed", failures: ["files: content missing"] },
      { part: "same-version-restart", case: "restart", result: "passed", handover: { noListenerMs: 3000, secondIntervalMs: 3100, watchAcceptedAfterReleaseMs: 100, windowShowsBuildAfterReleaseMs: 1000, documentsLoaded: 1, workCheck: { route: "pass" } } },
      { part: "at-use", case: "first use", result: "passed", firstUse: [{ id: "PDF preview", ok: false }, { id: "image file preview", ok: true }], exceptions: [{ step: "PDF preview", duringOutage: "Setting up fake worker failed", worksAfterReturn: true, recoveredBy: "reload" }] },
    ],
    loads: [{ index: 1, part: "first-selection", trigger: "picker", kind: "kiroshi", usable: true, domReadyMs: 5000, visibleMs: 5100 }],
    measurements: { coldStarts: 5, medians: { bundled: { domReadyMs: 900, visibleMs: 1000, heapMb: 40.2, nodes: 1300, requests: 130, rendererPssMb: 180 } } },
  });
  assert.equal(count, 2);
  assert.equal(total, 3);
  assert.match(markdown, /# Signed Desktop check: failed/u);
  assert.match(markdown, /files: content missing/u);
  assert.match(markdown, /\| PDF preview \| Setting up fake worker failed \| yes \| reload \|/u);
  assert.match(markdown, /Worked during the outage: image file preview\./u);
  assert.match(markdown, /\| same-version-restart \| 3000 ms \| 3100 ms \| 100 ms \| 1000 ms \| 1 \|/u);
  assert.match(markdown, /\| bundled \| 900 ms \| 1000 ms \| — \| 40\.2 MB \| 1300 \| 130 \| 180 MB \|/u);
  assert.match(markdown, /\| 1 \| first-selection \| picker \| kiroshi \| yes \| 5000 ms \| 5100 ms \|/u);
});

test("the synthetic archives are well-formed stored zips", () => {
  const archive = zip([["a.txt", "alpha"], ["dir/b.xml", "<b/>"]]);
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  const end = archive.length - 22;
  assert.equal(archive.readUInt32LE(end), 0x06054b50);
  assert.equal(archive.readUInt16LE(end + 10), 2);
  let offset = archive.readUInt32LE(end + 16);
  const names = [];
  for (let index = 0; index < 2; index += 1) {
    assert.equal(archive.readUInt32LE(offset), 0x02014b50);
    const size = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString();
    const data = archive.subarray(local + 30 + nameLength, local + 30 + nameLength + size);
    assert.equal(crc32(data), archive.readUInt32LE(offset + 16));
    names.push(`${name}=${data}`);
    offset += 46 + nameLength;
  }
  assert.deepEqual(names, ["a.txt=alpha", "dir/b.xml=<b/>"]);
});

test("the synthetic project holds a file for each preview the check opens", () => {
  const root = mkdtempSync(join(tmpdir(), "signed-check-fixtures-"));
  try {
    const project = writeProject(root);
    for (const file of ["src/greeting.ts", "docs/table.csv", "docs/sample.pdf", "docs/mark.png", "docs/report.docx", "docs/book.epub", "docs/sample.db", "docs/scripts.md"]) {
      assert.ok(readFileSync(join(project, file)).length > 0, file);
    }
    assert.equal(readFileSync(join(project, "docs", "book.epub")).subarray(30, 38).toString(), "mimetype", "an EPUB starts with its stored mimetype");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
