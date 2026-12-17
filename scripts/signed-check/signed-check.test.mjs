import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32 } from "node:zlib";


import { tiff, writeProject, writeReplayMath, zip } from "./fixtures.mjs";
import { summarize } from "./summary.mjs";
import { atUseCoverage } from "./walk.mjs";

const passed = (part) => ({ part, case: part, result: "passed" });

test("the check passes only when every part ran and passed with no filter", () => {
  assert.equal(summarize({ parts: [passed("provenance"), passed("setup"), passed("service-outage")] }).result, "passed");
  assert.equal(summarize({ parts: [] }).result, "failed", "an empty run cannot pass");
  assert.equal(summarize({ parts: [passed("setup"), { part: "at-use", result: "skipped" }] }).result, "failed", "a skipped part cannot pass");
  assert.equal(summarize({ parts: [passed("setup"), { part: "at-use", result: "failed", failures: ["x"] }] }).result, "failed");
  assert.equal(summarize({ partsFilter: "at-use", parts: [passed("setup"), passed("at-use")] }).result, "failed", "a filtered run cannot pass");
});

test("missing evidence and pending decisions keep a run from passing, below failures", () => {
  const blocked = { part: "sign-in", result: "blocked", blocked: ["needs a test account"] };
  const pendingPart = { part: "at-use", result: "pending-decision", pending: ["PDF preview failed during the outage"] };
  assert.equal(summarize({ parts: [passed("setup"), pendingPart] }).result, "pending-decision");
  assert.equal(summarize({ parts: [passed("setup"), pendingPart, blocked] }).result, "blocked");
  assert.equal(summarize({ parts: [blocked, { part: "x", result: "failed", failures: ["y"] }] }).result, "failed");
  const { markdown } = summarize({ parts: [passed("setup"), pendingPart, blocked] });
  assert.match(markdown, /## Blocked: evidence this check could not get[\s\S]*\| sign-in \| needs a test account \|/u);
  assert.match(markdown, /## Pending operator decisions[\s\S]*\| at-use \| PDF preview failed during the outage \|/u);
  assert.match(markdown, /Parts: 0 failed, 1 blocked, 1 pending-decision, 0 deferred, 1 passed\./u);
});

test("at-use coverage counts a group only when its own step requested its files, during the outage and after", () => {
  const inventory = { "PDF preview": ["assets/pdf.worker.min-AAAAAAAA.mjs", "assets/x.bcmap"], "diff rendering": ["assets/worker-BBBBBBBB.js"], "device previews": ["assets/phone.glb"], "voice input": ["assets/pcmWorklet-CCCCCCCC.js"] };
  const steps = [
    { id: "markdown", covers: [] },
    { id: "pdf", covers: [{ group: "PDF preview", files: "pdf\\.worker" }] },
    { id: "diff", covers: [{ group: "diff rendering", files: "/worker-" }] },
    { id: "device", covers: [{ group: "device previews", files: "\\.glb$" }] },
  ];
  const request = (path, answered) => ({ path, status: answered ? 200 : 502, failure: null, answered });
  const outage = [
    { id: "markdown", ok: true, requests: [request("/assets/worker-BBBBBBBB.js", false)] },
    { id: "pdf", ok: false, observed: "Setting up fake worker failed", requests: [request("/assets/pdf.worker.min-AAAAAAAA.mjs", false)] },
    { id: "diff", ok: true, requests: [] },
    { id: "device", ok: true, blocked: "needs a simulator", requests: [] },
  ];
  const afterReturn = [
    { id: "pdf", ok: true, observed: "shown", requests: [request("/assets/pdf.worker.min-AAAAAAAA.mjs", true)] },
    { id: "diff", ok: true, observed: "shown", requests: [request("/assets/worker-BBBBBBBB.js", true)] },
  ];
  const coverage = Object.fromEntries(atUseCoverage({ inventory, steps, outage, afterReturn }).map((group) => [group.group, group]));
  assert.equal(coverage["PDF preview"].status, "exercised");
  assert.deepEqual(coverage["PDF preview"].steps[0].during.requested, ["/assets/pdf.worker.min-AAAAAAAA.mjs"]);
  assert.equal(coverage["diff rendering"].status, "failed");
  assert.match(coverage["diff rendering"].problems.join("\n"), /first requested by "markdown"/u);
  assert.match(coverage["diff rendering"].notes.join("\n"), /diff: no request for the group's files was visible during the outage/u);
  assert.equal(coverage["device previews"].status, "blocked");
  assert.equal(coverage["voice input"].status, "failed", "a group no step covers fails");
});

test("at-use coverage takes a fetch only the service saw when the same step made it after the return", () => {
  const inventory = { "voice input": ["assets/pcmWorklet-CCCCCCCC.js"], "image attachments": ["assets/heic-to-DDDDDDDD.js"] };
  const steps = [{ id: "voice", covers: [{ group: "voice input", files: "pcmWorklet" }] }, { id: "heic", covers: [{ group: "image attachments", files: "heic-to" }] }];
  const outage = [{ id: "voice", ok: false, observed: "not listening", requests: [] }, { id: "heic", ok: false, observed: "could not be read", requests: [] }];
  const afterReturn = [
    { id: "voice", ok: true, observed: "transcribed", requests: [], serviceRequests: [{ path: "/assets/pcmWorklet-CCCCCCCC.js", status: 200, failure: null, answered: true }] },
    { id: "heic", ok: true, observed: "shown", requests: [] },
  ];
  const coverage = Object.fromEntries(atUseCoverage({ inventory, steps, outage, afterReturn, afterReturnLoad: [{ path: "/assets/heic-to-DDDDDDDD.js", status: 200, failure: null, answered: true }] }).map((group) => [group.group, group]));
  assert.equal(coverage["voice input"].status, "exercised");
  assert.match(coverage["voice input"].notes[0], /no request for the group's files was visible during the outage, where the step failed/u);
  assert.equal(coverage["image attachments"].status, "failed", "a file the document loaded on its own does not show the step needs it");
});

test("the report presents failures, exceptions, handovers and measurements", () => {
  const { markdown, passed: count, total } = summarize({
    parts: [
      { part: "service-outage", case: "service-outage", result: "failed", failures: ["files: content missing"] },
      { part: "same-version-restart", case: "restart", result: "passed", handover: { noListenerMs: 3000, secondIntervalMs: 3100, watchAcceptedAfterReleaseMs: 100, windowShowsBuildAfterReleaseMs: 1000, documentsLoaded: 1, workCheck: { route: "pass" } } },
      { part: "at-use", case: "first use", result: "pending-decision", pending: ["PDF preview failed during the outage"], coverage: [{ group: "PDF preview", status: "exercised", problems: [], steps: [{ step: "PDF preview", during: { worked: false, observed: "Setting up fake worker failed", requested: ["/assets/pdf.worker.min-AAAAAAAA.mjs"] }, afterReturn: { worked: true, observed: "shown", requested: ["/assets/pdf.worker.min-AAAAAAAA.mjs"] }, blocked: null }] }], exceptions: [{ step: "PDF preview", duringOutage: "Setting up fake worker failed", worksAfterReturn: true, recoveredBy: "reload" }] },
    ],
    loads: [{ index: 1, part: "first-selection", trigger: "picker", kind: "kiroshi", usable: true, domReadyMs: 5000, visibleMs: 5100 }],
    measurements: { coldStarts: 5, medians: { bundled: { domReadyMs: 900, visibleMs: 1000, heapMb: 40.2, nodes: 1300, requests: 130, rendererPssMiB: 180 } } },
  });
  assert.equal(count, 1);
  assert.equal(total, 3);
  assert.match(markdown, /# Signed Desktop check: failed/u);
  assert.match(markdown, /files: content missing/u);
  assert.match(markdown, /\| PDF preview \| Setting up fake worker failed \| yes \| reload \|/u);
  assert.match(markdown, /\| PDF preview \| exercised \| PDF preview \| failed: Setting up fake worker failed \| pdf\.worker\.min-AAAAAAAA\.mjs \| worked: shown; loaded pdf\.worker\.min-AAAAAAAA\.mjs \|/u);
  assert.match(markdown, /\| same-version-restart \| 3000 ms \| 3100 ms \| 100 ms \| 1000 ms \| 1 \|/u);
  assert.match(markdown, /\| bundled \| 900 ms \| 1000 ms \| — \| 40\.2 MB \| 1300 \| 130 \| 180 MiB \|/u);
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
    for (const file of ["src/greeting.ts", "docs/table.csv", "docs/sample.pdf", "docs/mark.png", "docs/mark.tiff", "docs/report.docx", "docs/book.epub", "docs/sample.db", "docs/scripts.md"]) {
      assert.ok(readFileSync(join(project, file)).length > 0, file);
    }
    assert.equal(readFileSync(join(project, "docs", "book.epub")).subarray(30, 38).toString(), "mimetype", "an EPUB starts with its stored mimetype");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the synthetic TIFF is a 16 by 16 baseline RGB image", () => {
  const image = tiff();
  assert.equal(image.subarray(0, 4).toString("latin1"), "II*\0");
  const entries = new Map(Array.from({ length: image.readUInt16LE(8) }, (_, index) => [image.readUInt16LE(10 + index * 12), image.subarray(18 + index * 12, 22 + index * 12)]));
  assert.equal(entries.get(256).readUInt16LE(0), 16);
  assert.equal(entries.get(257).readUInt16LE(0), 16);
  assert.equal(entries.get(262).readUInt16LE(0), 2, "RGB");
  assert.equal(image.length - entries.get(273).readUInt32LE(0), entries.get(279).readUInt32LE(0), "the strip runs to the end");
});

test("the math transcript changes only the stock showcase's metadata and final reply", () => {
  const root = mkdtempSync(join(tmpdir(), "signed-check-replay-"));
  try {
    const scripts = join(root, "upstream", "apps", "server", "scripts");
    mkdirSync(join(scripts, "dev-replay"), { recursive: true });
    writeFileSync(join(scripts, "dev-replay-agent.ts"), "// agent\n");
    const stock = [
      JSON.stringify({ type: "transcript_start", scenario: "dev_replay_showcase", metadata: { generatedBy: "hand-written" } }),
      '{"type":"emit_inbound","frame":{"text":"\\u2713 kept as written"}}',
      JSON.stringify({ type: "emit_inbound", frame: { kind: "notification", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "## Done\n\nReplay." } } } } }),
      "",
    ];
    writeFileSync(join(scripts, "dev-replay", "showcase_transcript.ndjson"), stock.join("\n"));
    const recorded = writeReplayMath(join(root, "out"), join(root, "upstream"));
    const written = readFileSync(join(root, "out", "replay-math", "dev-replay", "showcase_transcript.ndjson"), "utf8").split("\n");
    assert.deepEqual(recorded.syntheticTranscript.changedLines, [1, 3]);
    assert.equal(written[1], stock[1], "other lines stay byte for byte");
    assert.equal(JSON.parse(written[0]).scenario, "synthetic_math_reply");
    assert.match(JSON.parse(written[2]).frame.params.update.content.text, /^## Done\n\nReplay\.\n\nThe helper[\s\S]*\$\$\\frac\{a \+ b\}\{2\}\$\$\n$/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- Decisions, on the saved results of run 7 and the capture-sounds trial at a3f1b3d ----
// test-data/ holds those runs' published results.json trimmed by test-data/trim.mjs to the fields
// decisions.mjs reads, with the values as recorded.

const { assess, DECISIONS } = await import("./decisions.mjs");
const savedRun = () => {
  const run = JSON.parse(readFileSync(new URL("./test-data/run7-a3f1b3d.json", import.meta.url), "utf8"));
  // As reassess.mjs does: observed failures, errors and skips stand, everything else is settled again.
  for (const part of run.parts) if (part.result !== "skipped") part.result = part.failures?.length || part.error ? "failed" : "passed";
  return run;
};
const savedTrial = () => JSON.parse(readFileSync(new URL("./test-data/wayland-a3f1b3d.json", import.meta.url), "utf8"));
const partOf = (run, name) => run.parts.find((part) => part.part === name);
const keysOf = (items) => items.map((item) => item.key);
// The trimmed runs keep only part of the provenance and measurements, which these reports skip.
const report = (run) => summarize({ ...run, provenance: null, measurements: null });
const runResult = (run) => report(run).result;

test("run 7 under the recorded decisions: three checks deferred, handover reloads accepted, other judgments pending", () => {
  const run = assess(savedRun(), { wayland: savedTrial() });
  assert.equal(runResult(run), "pending-decision");
  const signIn = partOf(run, "sign-in");
  assert.equal(signIn.result, "deferred");
  assert.deepEqual(signIn.deferred.map((item) => [item.key, item.decision]), [["sign-in-completion", "operator-2026-12-17-final-acceptance"]]);
  const atUse = partOf(run, "at-use");
  assert.equal(atUse.result, "pending-decision");
  assert.deepEqual(keysOf(atUse.deferred).sort(), ["ios-device-frames", "mcp-signed-in-images"]);
  assert.deepEqual(atUse.blocked, [], "the capture-sounds trial covers the capture sounds");
  assert.ok(keysOf(atUse.pending).includes("first-use-exception:capture sounds"));
  assert.ok(keysOf(atUse.pending).includes("linux-speech-switch"));
  assert.equal(atUse.pending.filter((item) => item.key.startsWith("first-use-exception:")).length, 16, "14 features and the two capture sounds");
  const promotion = partOf(run, "same-version-promotion");
  assert.equal(promotion.result, "passed");
  assert.ok(promotion.accepted.some((item) => item.key === "handover-reload-before-acceptance" && item.decision === "operator-2026-12-17-handover"));
  assert.ok(promotion.accepted.some((item) => item.key === "handover-reload-no-listener" && item.decision === "operator-2026-12-15-fresh-document"));
  assert.equal(promotion.accepted.filter((item) => item.key === "handover-single-reload").length, 8);
  for (const name of ["same-version-restart", "failed-promotion", "repeated-loads", "fresh-loads"]) assert.equal(partOf(run, name).result, "passed", name);
  assert.ok(partOf(run, "fresh-loads").accepted.some((item) => item.key === "crash-landing" && item.decision === "epic-2026-12-17-crash-landing"));
  // Outside the 2026-12-17 handover decision: watch reconnects, a changed key and the memory cost.
  assert.deepEqual(keysOf(partOf(run, "watch-reconnect").pending), ["watch-reconnect-reload", "watch-reconnect-reload"]);
  assert.deepEqual(keysOf(partOf(run, "private-https").pending), ["watch-reconnect-reload"]);
  assert.deepEqual(keysOf(partOf(run, "identity-change").pending), ["changed-key-recovery"]);
  assert.deepEqual(keysOf(partOf(run, "measurements").pending), ["retention-memory-cost"]);
  const { markdown } = report(run);
  assert.match(markdown, /## Deferred to final acceptance[\s\S]*\| sign-in \| Completing stock T3 Connect sign-in/u);
  assert.match(markdown, /## Accepted under recorded decisions[\s\S]*operator-2026-12-17-handover/u);
});

test("without the capture-sounds trial the capture sounds block, and at final acceptance nothing is deferred", () => {
  const plain = assess(savedRun());
  assert.equal(runResult(plain), "blocked");
  assert.deepEqual(keysOf(partOf(plain, "at-use").blocked), ["capture-sounds-x11"]);
  const final = assess(savedRun(), { wayland: savedTrial(), finalAcceptance: true });
  assert.equal(runResult(final), "blocked");
  assert.equal(partOf(final, "sign-in").result, "blocked");
  assert.deepEqual(keysOf(partOf(final, "at-use").blocked).sort(), ["ios-device-frames", "mcp-signed-in-images"]);
  assert.ok(final.parts.every((part) => (part.deferred ?? []).length === 0));
});

test("negative controls: broken conditions fail, and a new gap or another build is not covered", () => {
  // A handover whose recorded sequence did not hold is a failure, never an accepted reload.
  let run = savedRun();
  partOf(run, "same-version-promotion").trials[3].promotion.gates.work = false;
  run = assess(run, { wayland: savedTrial() });
  assert.equal(partOf(run, "same-version-promotion").result, "failed");
  assert.ok(!partOf(run, "same-version-promotion").accepted.some((item) => item.key === "handover-reload-before-acceptance"));
  // A second document on an ordinary restart breaks the single-reload condition.
  run = savedRun();
  partOf(run, "same-version-restart").handover.gates.documents = false;
  assert.equal(partOf(assess(run), "same-version-restart").result, "failed");
  // Lost work after a watch reconnect fails; the handover decision does not reach it.
  run = savedRun();
  partOf(run, "watch-reconnect").trials[0].workCheck.draft = "fail: composer holds \"\"";
  assert.equal(partOf(assess(run), "watch-reconnect").result, "failed");
  // A fresh load that did not recover by itself fails.
  run = savedRun();
  partOf(run, "fresh-loads").trials[0].recovery.automatic = false;
  assert.equal(partOf(assess(run), "fresh-loads").result, "failed");
  // A feature that stays broken after the return fails, and a newly missing group blocks.
  run = savedRun();
  partOf(run, "at-use").exceptions[0].worksAfterReturn = false;
  const voice = partOf(run, "at-use").coverage.find((group) => group.group === "voice input");
  voice.status = "blocked";
  voice.steps[0].blocked = "no microphone";
  run = assess(run, { wayland: savedTrial() });
  assert.equal(partOf(run, "at-use").result, "failed");
  assert.deepEqual(keysOf(partOf(run, "at-use").blocked), ["at-use-missing:voice input"]);
  // A deferred group whose coverage failed is a failure, not a deferral.
  run = savedRun();
  const mcp = partOf(run, "at-use").coverage.find((group) => group.group === "Use in another app (MCP) dialog");
  mcp.status = "failed";
  mcp.problems = ["the dialog did not open"];
  run = assess(run, { wayland: savedTrial() });
  assert.equal(partOf(run, "at-use").result, "failed");
  assert.ok(!keysOf(partOf(run, "at-use").deferred).includes("mcp-signed-in-images"));
  // A capture-sounds trial of another build, or one whose recovery failed, does not cover them.
  const other = savedTrial();
  other.provenance.build.listingSha256 = "0".repeat(64);
  assert.deepEqual(keysOf(partOf(assess(savedRun(), { wayland: other }), "at-use").blocked), ["capture-sounds-x11"]);
  const unrecovered = savedTrial();
  unrecovered.parts.find((part) => part.part === "signed-recovery").result = "failed";
  assert.deepEqual(keysOf(partOf(assess(savedRun(), { wayland: unrecovered }), "at-use").blocked), ["capture-sounds-x11"]);
});

test("a run whose only shortfall is deferred evidence is deferred, not passed", () => {
  const run = { parts: [passed("setup"), { part: "sign-in", case: "sign-in", result: "passed", kiroshi: { modal: { heading: ["Sign in to T3 Code"] } } }] };
  assess(run);
  assert.equal(partOf(run, "sign-in").result, "deferred");
  assert.equal(summarize(run).result, "deferred");
  assert.equal(DECISIONS.find((decision) => decision.effect === "defer").keys.length, 3, "exactly the three checks the operator moved");
});
