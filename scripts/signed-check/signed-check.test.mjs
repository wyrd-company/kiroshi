import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32 } from "node:zlib";


import { tiff, writeProject, writeReplayMath, zip } from "./fixtures.mjs";
import { summarize } from "./summary.mjs";
import { proxyFetches } from "./netlog.mjs";
import { atUseCoverage, proxyRequestsIn } from "./walk.mjs";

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
  assert.match(coverage["diff rendering"].unproven.join("\n"), /diff: no request for the group's files was seen during the outage/u);
  assert.equal(coverage["device previews"].status, "blocked");
  assert.equal(coverage["voice input"].status, "failed", "a group no step covers fails");
});

test("at-use outage proof comes only from a request during the outage, by the window or in Desktop's network log", () => {
  const inventory = { "voice input": ["assets/pcmWorklet-CCCCCCCC.js"] };
  const steps = [{ id: "voice", covers: [{ group: "voice input", files: "pcmWorklet" }] }];
  const afterReturn = [{ id: "voice", ok: true, observed: "transcribed", requests: [], serviceRequests: [{ path: "/assets/pcmWorklet-CCCCCCCC.js", status: 200, failure: null, answered: true }] }];
  const voiceOf = (outage) => atUseCoverage({ inventory, steps, outage, afterReturn })[0];
  // A fetch after the return, even by the same step, does not show the outage's first use.
  const unseen = voiceOf([{ id: "voice", ok: false, observed: "not listening", requests: [] }]);
  assert.equal(unseen.status, "unproven");
  assert.match(unseen.unproven[0], /a request after the service returned does not show the outage's/u);
  // Desktop's network log shows the refused fetch in the step's time.
  const logged = voiceOf([{ id: "voice", ok: false, observed: "not listening", requests: [], proxyRequests: proxyRequestsIn([{ path: "/assets/pcmWorklet-CCCCCCCC.js", startMs: 1500, endMs: 1501, netError: "ERR_CONNECTION_REFUSED", status: null }], 1000, 2000) }]);
  assert.equal(logged.status, "exercised");
  assert.deepEqual(logged.steps[0].during.seenBy, ["Desktop's network log"]);
  // A fetch outside the step's time is not the step's.
  assert.equal(voiceOf([{ id: "voice", ok: false, requests: [], proxyRequests: proxyRequestsIn([{ path: "/assets/pcmWorklet-CCCCCCCC.js", startMs: 2500, endMs: 2501, netError: "ERR_CONNECTION_REFUSED", status: null }], 1000, 2000) }]).status, "unproven");
  // A step with no outage record at all fails.
  assert.equal(voiceOf([]).status, "failed");
});

test("run 7's voice input and PNG paste, replayed: no outage request was seen, so neither group is proven, as the reviewer's control shows", () => {
  const saved = JSON.parse(readFileSync(new URL("./test-data/run7-at-use-voice-png.json", import.meta.url), "utf8"));
  const coverageOf = (outage) => Object.fromEntries(atUseCoverage({ inventory: saved.inventory, steps: saved.steps, outage, afterReturn: saved.afterReturn, afterReturnLoad: saved.afterReturnLoad }).map((group) => [group.group, group]));
  const real = coverageOf(saved.outage);
  assert.equal(real["voice input"].status, "unproven");
  assert.equal(real["app styles, image attachments and diff rendering"].status, "unproven", "the PNG paste's compression worker had no outage request");
  assert.equal(real["image attachments"].status, "exercised", "the HEIC paste's outage request was seen");
  // The reviewer's control: the voice step's outage observation removed entirely.
  const removed = coverageOf(saved.outage.filter((record) => !/voice input/u.test(record.id)));
  assert.equal(removed["voice input"].status, "failed");
  assert.match(removed["voice input"].problems.join("\n"), /did not run during the outage/u);
});

test("Desktop's network log yields each fetch from the service with its time and outcome", () => {
  const log = { constants: { logEventTypes: { REQUEST_ALIVE: 1, URL_REQUEST_START_JOB: 2, HTTP_TRANSACTION_READ_RESPONSE_HEADERS: 3 }, logEventPhase: { PHASE_BEGIN: 1, PHASE_END: 2, PHASE_NONE: 0 }, netError: { ERR_CONNECTION_REFUSED: -102 }, timeTickOffset: "1700000000000" }, events: [
    { type: 1, phase: 1, time: "10", source: { id: 7 } },
    { type: 2, phase: 1, time: "11", source: { id: 7 }, params: { url: "http://127.0.0.1:3780/assets/pcmWorklet-ClyX_HQW.js", method: "GET" } },
    { type: 1, phase: 2, time: "13", source: { id: 7 }, params: { net_error: -102 } },
    { type: 2, phase: 1, time: "20", source: { id: 8 }, params: { url: "http://127.0.0.1:3780/assets/index.js", method: "GET" } },
    { type: 3, phase: 0, time: "21", source: { id: 8 }, params: { headers: ["HTTP/1.1 200 OK", "content-type: text/javascript"] } },
    { type: 1, phase: 2, time: "22", source: { id: 8 } },
    { type: 2, phase: 1, time: "30", source: { id: 9 }, params: { url: "https://elsewhere.example/x.js", method: "GET" } },
  ] };
  // A log still being written has no closing brackets.
  const text = JSON.stringify(log).replace(/\]\}$/u, "");
  assert.deepEqual(proxyFetches(text, "http://127.0.0.1:3780"), [
    { path: "/assets/pcmWorklet-ClyX_HQW.js", startMs: 1700000000011, headersMs: null, endMs: 1700000000013, netError: "ERR_CONNECTION_REFUSED", status: null },
    { path: "/assets/index.js", startMs: 1700000000020, headersMs: 1700000000021, endMs: 1700000000022, netError: null, status: 200 },
  ]);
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

const { assess, chronologyOf, DECISIONS } = await import("./decisions.mjs");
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

test("run 7 under the recorded decisions: three checks deferred, ordered handover reloads accepted, missing proof blocked", () => {
  const run = assess(savedRun(), { wayland: savedTrial() });
  assert.equal(runResult(run), "blocked");
  const signIn = partOf(run, "sign-in");
  assert.equal(signIn.result, "deferred");
  assert.deepEqual(signIn.deferred.map((item) => [item.key, item.decision]), [["sign-in-completion", "operator-2026-12-17-final-acceptance"]]);
  const atUse = partOf(run, "at-use");
  assert.equal(atUse.result, "blocked");
  assert.deepEqual(keysOf(atUse.deferred).sort(), ["ios-device-frames", "mcp-signed-in-images"]);
  // Run 7 saw no outage request for voice input's worklet or the PNG paste's worker; the capture
  // sounds are covered by the trial.
  assert.deepEqual(keysOf(atUse.blocked).sort(), ["at-use-outage-proof:app styles, image attachments and diff rendering", "at-use-outage-proof:voice input"]);
  assert.ok(keysOf(atUse.pending).includes("first-use-exception:capture sounds"));
  assert.ok(keysOf(atUse.pending).includes("linux-speech-switch"));
  assert.equal(atUse.pending.filter((item) => item.key.startsWith("first-use-exception:")).length, 16, "14 features and the two capture sounds");
  const promotion = partOf(run, "same-version-promotion");
  assert.equal(promotion.result, "passed");
  assert.ok(promotion.accepted.some((item) => item.key === "handover-reload-before-acceptance" && item.decision === "operator-2026-12-17-handover"));
  assert.ok(promotion.accepted.some((item) => item.key === "handover-reload-no-listener" && item.decision === "operator-2026-12-15-fresh-document"));
  assert.equal(promotion.accepted.filter((item) => item.key === "handover-single-reload").length, 8);
  for (const name of ["same-version-restart", "fresh-loads"]) assert.equal(partOf(run, name).result, "passed", name);
  // Run 7 saved no release, watch or document times for these handovers, so their order cannot be
  // shown and no decision applies.
  for (const name of ["failed-promotion", "repeated-loads"]) {
    assert.equal(partOf(run, name).result, "blocked", name);
    assert.ok(partOf(run, name).blocked.every((item) => item.key === "handover-chronology"));
    assert.deepEqual(partOf(run, name).accepted, []);
  }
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
  assert.ok(keysOf(partOf(plain, "at-use").blocked).includes("capture-sounds-x11"));
  const final = assess(savedRun(), { wayland: savedTrial(), finalAcceptance: true });
  assert.equal(runResult(final), "blocked");
  assert.equal(partOf(final, "sign-in").result, "blocked");
  assert.deepEqual(keysOf(partOf(final, "at-use").blocked).filter((key) => !key.startsWith("at-use-outage-proof:")).sort(), ["ios-device-frames", "mcp-signed-in-images"]);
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
  assert.ok(keysOf(partOf(run, "at-use").blocked).includes("at-use-missing:voice input"));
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
  assert.ok(keysOf(partOf(assess(savedRun(), { wayland: other }), "at-use").blocked).includes("capture-sounds-x11"));
  const unrecovered = savedTrial();
  unrecovered.parts.find((part) => part.part === "signed-recovery").result = "failed";
  assert.ok(keysOf(partOf(assess(savedRun(), { wayland: unrecovered }), "at-use").blocked).includes("capture-sounds-x11"));
});

test("a run whose only shortfall is deferred evidence is deferred, not passed", () => {
  const run = { parts: [passed("setup"), { part: "sign-in", case: "sign-in", result: "passed", kiroshi: { modal: { heading: ["Sign in to T3 Code"] } } }] };
  assess(run);
  assert.equal(partOf(run, "sign-in").result, "deferred");
  assert.equal(summarize(run).result, "deferred");
  assert.equal(DECISIONS.find((decision) => decision.effect === "defer").keys.length, 3, "exactly the three checks the operator moved");
});

test("a handover is settled only in order: release, then watch acceptance, then the replacement's document", () => {
  const restartOf = (run) => partOf(run, "same-version-restart");
  // Run 7's restart, as saved: watch 153 ms after the release, document 7.6 ms after that.
  assert.equal(chronologyOf(restartOf(savedRun()).handover), true);
  // The reviewer's early-watch control at 18cdce0, with only the staging watch hold skipped: the
  // watch was accepted 2,258 ms before the release and the replacement's document began 2,252 ms
  // before it, while every gate the check had then still held.
  const early = savedRun();
  const record = restartOf(early).handover;
  record.timeline["watch released"] = "2026-12-17T15:31:24.809Z";
  record.watchAcceptedAfterReleaseMs = -2258;
  record.load.state.timeOrigin = 1797521482557.4;
  record.summary.watchAcceptedAfterReleaseMs = -2258;
  assert.equal(chronologyOf(record), false);
  const settled = restartOf(assess(early));
  assert.equal(settled.result, "failed");
  assert.deepEqual(keysOf(settled.violations), ["handover-chronology"]);
  assert.deepEqual(settled.accepted, [], "no decision applies to a handover out of order");
  // A document that starts before the watch was accepted, even after the release, is out of order.
  const late = savedRun();
  restartOf(late).handover.load.state.timeOrigin = Date.parse(restartOf(late).handover.timeline["watch released"]) + 100;
  assert.equal(restartOf(assess(late)).result, "failed");
  // A record made since the order was gated says so itself.
  assert.equal(chronologyOf({ gates: { order: true }, chronology: { inOrder: false } }), false);
  assert.equal(chronologyOf({ summary: { chronology: { inOrder: true } } }), true);
  // Without the times, the order cannot be shown: missing evidence, and no decision applies.
  const bare = savedRun();
  delete restartOf(bare).handover.load;
  const unknown = restartOf(assess(bare));
  assert.equal(unknown.result, "blocked");
  assert.deepEqual(keysOf(unknown.blocked), ["handover-chronology"]);
  assert.deepEqual(unknown.accepted, []);
});

test("renderer memory reads in MiB from either field name, in the table and the retention delta", () => {
  const measurements = (field) => ({ coldStarts: 5, medians: { "kiroshi-signed": { domReadyMs: 2101, visibleMs: 2218, heapMb: 117.6, nodes: 2942, requests: 796, [field]: 352.77 }, "kiroshi-signed-without-retention": { domReadyMs: 2145, visibleMs: 2253, heapMb: 91.3, nodes: 2269, requests: 143, [field]: 275.84 } }, retentionCost: { heapMb: 26.3, [field]: 76.93, requests: 653 } });
  for (const field of ["rendererPssMb", "rendererPssMiB"]) {
    const { markdown } = summarize({ parts: [passed("measurements")], measurements: measurements(field) });
    assert.match(markdown, /\| kiroshi-signed \| 2101 ms \| 2218 ms \| — \| 117\.6 MB \| 2942 \| 796 \| 353 MiB \|/u, field);
    assert.match(markdown, /26\.3 MB JS heap, 77 MiB renderer PSS, 653 signed requests/u, field);
    assert.doesNotMatch(markdown, /undefined/u, field);
  }
});
