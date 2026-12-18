import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { TRIALS } from "./cross-release-rules.mjs";
import { assess } from "./decisions.mjs";
import { summarize } from "./summary.mjs";
import { checkpointProblems, fingerprintOf, landingInOrder, MISMATCH_WORK, mismatchProblems, untimedLoads, watchesAcceptedIn, watchesHeldAt, watchProblems, watchRequests, watchState, workItems } from "./transitions.mjs";

test("a watching Desktop's handover is in order only as release, watch acceptance, then its document", () => {
  const base = { releasedMs: 1000, watchAcceptedMs: 1150, documentMs: 1156, documentsBeforeRelease: 0 };
  assert.equal(landingInOrder(base), true);
  assert.equal(landingInOrder({ ...base, documentMs: 1149.5 }), true, "1 ms covers the log's whole milliseconds");
  assert.equal(landingInOrder({ ...base, watchAcceptedMs: 990 }), false, "a watch accepted before the release");
  assert.equal(landingInOrder({ ...base, documentMs: 1100 }), false, "a document before the watch");
  assert.equal(landingInOrder({ ...base, watchAcceptedMs: null }), false, "no watch accepted");
  assert.equal(landingInOrder({ ...base, documentsBeforeRelease: 1 }), false, "a document before the release without a Reload probe");
  assert.equal(landingInOrder({ ...base, documentsBeforeRelease: 1, reloadProbe: true }), true, "only a Reload probe's unavailable page may come before the release");
  assert.equal(landingInOrder({ ...base, reloadProbe: true }), false, "a Reload probe that made no document");
});

test("the mismatch page must name both versions, offer the restore and start neither the stock app nor the extension runtime", () => {
  const page = { builtFor: "0.1.17-nightly.20261215.6275", installed: "0.1.16", action: "Restore Bundled Frontend", stockApp: false, extensionRuntime: false };
  const expected = { builtFor: "0.1.17-nightly.20261215.6275", installed: "0.1.16" };
  assert.deepEqual(mismatchProblems(page, expected), []);
  assert.deepEqual(mismatchProblems(null, expected), ["the window does not show Kiroshi's mismatch page"]);
  assert.equal(mismatchProblems({ ...page, builtFor: "0.1.16" }, expected).length, 1);
  assert.equal(mismatchProblems({ ...page, installed: "Unknown" }, expected).length, 1);
  assert.equal(mismatchProblems({ ...page, action: null }, expected).length, 1);
  assert.deepEqual(mismatchProblems({ ...page, stockApp: true, extensionRuntime: true }, expected), ["the stock app started behind it", "the extension runtime started"]);
});

test("work on the mismatch page counts the route, turn, approval and terminal command, not the draft it cannot show", () => {
  const items = { route: "pass", draft: "fail: composer holds null", turn: "pass", approval: "pass", terminalCommand: "pass" };
  assert.deepEqual(workItems(items, MISMATCH_WORK), { items: { route: "pass", turn: "pass", approval: "pass", terminalCommand: "pass" }, passed: true });
  assert.equal(workItems(items).passed, false, "elsewhere the draft counts");
  assert.equal(workItems({ ...items, turn: "fail: completed" }, MISMATCH_WORK).passed, false);
  assert.equal(workItems({}, []).passed, false, "nothing checked is not a pass");
});

test("the fingerprint is the one Desktop's trust dialog shows for the saved key", () => {
  assert.equal(fingerprintOf(createHash, "key"), createHash("sha256").update("key").digest("hex").slice(0, 24).replace(/(.{4})(?=.)/gu, "$1 "));
  assert.match(fingerprintOf(createHash, "key"), /^([0-9a-f]{4} ){5}[0-9a-f]{4}$/u);
});

// The rollback's variant start as the run at 4514efd recorded it, with each Desktop's own watch: the
// release at 0, the older Desktop's watch accepted at 120 and its document at 1050, the newer
// Desktop's at 118 and 125; both follow the service afterwards.
const variantEvidence = () => ({
  fromMs: 0,
  toMs: 3000,
  service: { accepted: 2, open: 2 },
  desktops: {
    older: { follows: true, documentMs: 1050, expectedHeld: 1, restoredAtMs: -5000, accepted: [{ startMs: 100, headersMs: 120 }], requested: 1, held: 1, lingering: 0 },
    newer: { follows: true, documentMs: 125, expectedHeld: 1, restoredAtMs: -9000, accepted: [{ startMs: 101, headersMs: 118 }], requested: 1, held: 1, lingering: 0 },
  },
});

test("each Desktop's network log gives its own watch requests, which it accepted and which it still holds", () => {
  const fetches = [
    { path: "/assets/index.js", startMs: 5, headersMs: 6, endMs: 7, status: 200, netError: null },
    { path: "/@t3code/desktop-frontend", startMs: 10, headersMs: 12, endMs: 50, status: 200, netError: null },
    { path: "/@t3code/desktop-frontend", startMs: 51, headersMs: null, endMs: 52, status: null, netError: "ERR_CONNECTION_REFUSED" },
    { path: "/@t3code/desktop-frontend", startMs: 60, headersMs: 63, endMs: 64, status: 503, netError: null },
    { path: "/@t3code/desktop-frontend", startMs: 70, headersMs: 75, endMs: null, status: 200, netError: null },
  ];
  const watches = watchRequests(fetches);
  assert.equal(watches.length, 4, "only the watch path counts");
  assert.equal(watchesHeldAt(watches, 30), 1);
  assert.equal(watchesHeldAt(watches, 55), 0, "an ended watch is not held, and a refused one never was");
  assert.equal(watchesHeldAt(watches, 80), 1);
  assert.deepEqual(watchesAcceptedIn(watches, 51, 100), [{ startMs: 70, headersMs: 75 }], "a 503 answer is not acceptance");
  // Restored at 80, the watch accepted at 75 is left open and followed by nothing.
  assert.deepEqual(watchState(watches, { fromMs: 80, toMs: 90, restoredAtMs: 80 }), { accepted: [], requested: 0, held: 1, lingering: 1 });
  assert.deepEqual(watchState(watches, { fromMs: 50, toMs: 90, restoredAtMs: 40 }), { accepted: [{ startMs: 70, headersMs: 75 }], requested: 3, held: 1, lingering: 0 });
});

test("each Desktop's own watch must be accepted before its own document, and each must hold what the case expects", () => {
  assert.deepEqual(watchProblems(variantEvidence()), []);
  const broken = (change) => {
    const evidence = variantEvidence();
    change(evidence);
    return watchProblems(evidence);
  };
  // The reviewer's control: the first service-wide watch stood in for both Desktops. With each
  // Desktop's own watch, the older Desktop's watch accepted after its document is late.
  assert.match(broken((e) => (e.desktops.older.accepted = [{ startMs: 1060, headersMs: 1070 }])).join("; "), /older: its document started 20\.0 ms before its own watch was accepted/u);
  assert.match(broken((e) => (e.desktops.newer.documentMs = 100)).join("; "), /newer: its document started 18\.0 ms before its own watch/u, "an early document");
  assert.match(broken((e) => (e.desktops.older.accepted = [])).join("; "), /older: no watch of its own was accepted/u, "a missing watch");
  assert.match(broken((e) => (e.desktops.older.accepted = [], e.desktops.newer.accepted.push({ startMs: 102, headersMs: 119 }))).join("; "), /older: no watch of its own[\s\S]*newer: accepted 2 watches, not one/u, "the older Desktop's watch attributed to the newer one");
  assert.match(broken((e) => (e.desktops.older.follows = false, e.desktops.older.expectedHeld = 0)).join("; "), /older: accepted 1 watch though it does not follow/u, "a Desktop without a watcher that accepted one");
  // The reviewer's control: the end state with one or no open watch instead of two.
  assert.match(broken((e) => (e.desktops.older.held = 0, e.service.open = 1)).join("; "), /older: follows with 0 watches afterwards, not 1/u);
  assert.match(broken((e) => (e.service.open = 1)).join("; "), /the service holds 1 open watches and the Desktops 2/u);
  assert.match(broken((e) => (e.service.open = 0)).join("; "), /the service holds 0 open watches/u);
  assert.match(broken((e) => (e.service.accepted = 1)).join("; "), /the service accepted 1 watches and the Desktops 2/u);
  assert.match(broken((e) => (e.desktops.newer.accepted = null)).join("; "), /newer: its network log was not read/u);
  // A Desktop that restored and does not follow may hold the stream it left open, but must not ask for a watch.
  const idle = (change) => broken((e) => {
    Object.assign(e.desktops.older, { follows: false, documentMs: null, expectedHeld: 0, accepted: [], requested: 0, held: 1, lingering: 1 });
    e.service.accepted = 1;
    change(e);
  });
  assert.deepEqual(idle(() => {}), [], "a stream left open at its restore, followed by nothing");
  assert.match(idle((e) => (e.desktops.older.requested = 2)).join("; "), /older: asked for 2 watches though it does not follow/u, "a Desktop that still follows after its restore");
  assert.match(idle((e) => (e.desktops.older.lingering = 0)).join("; "), /older: follows with 1 watch afterwards, not 0/u, "a held stream accepted after the restore");
  assert.deepEqual(watchProblems(undefined), ["no watch evidence was recorded"]);
});

test("after Restore Bundled Frontend no Desktop asks for a watch, and each follows with what the case expects", () => {
  const zero = { older: 0, newer: 0 };
  const afterRestore = { label: "after restore", side: "older", fromMs: 5, atMs: 10, expected: { older: 0, newer: 0 }, held: zero, lingering: zero, requested: zero, serviceOpen: 0, quiet: { untilMs: 90, requested: 0 } };
  assert.deepEqual(checkpointProblems(afterRestore), []);
  assert.deepEqual(checkpointProblems({ ...afterRestore, held: { older: 1, newer: 0 }, lingering: { older: 1, newer: 0 }, serviceOpen: 1 }), [], "the stream stock Desktop leaves open at its restore");
  assert.deepEqual(checkpointProblems({ ...afterRestore, held: { older: 1, newer: 0 }, serviceOpen: 1 }), ["older follows with 1 watch, not 0"], "a watch accepted after the restore");
  assert.deepEqual(checkpointProblems({ ...afterRestore, requested: { older: 1, newer: 0 } }), ["older asked for 1 watch after the restore"], "a watcher that kept running");
  const variant = { ...afterRestore, expected: { older: 1, newer: 0 }, held: { older: 1, newer: 1 }, lingering: { older: 0, newer: 1 }, serviceOpen: 2 };
  assert.deepEqual(checkpointProblems(variant), [], "the older Desktop still follows from its mismatch page while the newer one restored");
  assert.deepEqual(checkpointProblems({ ...variant, held: { older: 0, newer: 1 }, serviceOpen: 1 }), ["older follows with 0 watches, not 1"], "the variant's end state with the older Desktop's watch missing");
  assert.deepEqual(checkpointProblems({ ...variant, serviceOpen: 1 }), ["the service holds 1 open watches and the Desktops 2"]);
  assert.deepEqual(checkpointProblems({ ...afterRestore, held: { older: null, newer: 0 } }), ["older: its network log was not read, so its watches are unknown"]);
  assert.deepEqual(checkpointProblems({ ...afterRestore, quiet: { untilMs: 90, requested: 2 } }), ["older asked for 2 watches after its restore and before its user chose the service again"], "a watcher that came back before the user chose the service");
  assert.deepEqual(checkpointProblems({ ...afterRestore, quiet: undefined }), ["older: whether it asked for a watch before its user chose the service again was not recorded"]);
});

test("every new document needs both its DOM check time and its visible frame time", () => {
  const load = { trigger: "older: Reload probe in interval 1", usable: true, domReadyMs: 210, visibleMs: 300 };
  assert.deepEqual(untimedLoads([load]), []);
  assert.deepEqual(untimedLoads([{ ...load, visibleMs: null }]), ["older: Reload probe in interval 1: no visible frame"], "missing visibility");
  assert.deepEqual(untimedLoads([{ ...load, domReadyMs: null }]), ["older: Reload probe in interval 1: no DOM check time"]);
  assert.deepEqual(untimedLoads([{ ...load, usable: false }]), ["older: Reload probe in interval 1: never shown"]);
});

// ---- Settlement of a cross-release run's parts ----
//
// A synthetic run that follows the prescribed matrix, built from its sources: each Desktop's own watch
// requests and document loads, and one timed row per prescribed document. Its saved summaries are
// computed from those sources, as the live run computes them. Each control then changes one thing.
const SIDE_NAMES = ["older", "newer"];
function syntheticRun() {
  let clock = 1_000_000;
  const tick = (ms = 100) => (clock += ms);
  const iso = (ms) => new Date(ms).toISOString();
  const loads = [];
  const documentEvents = { older: [], newer: [] };
  const watchRequests = { older: [], newer: [] };
  const alive = [];
  const restoredAt = { older: null, newer: null };
  const parts = [];
  const beginPart = (name) => {
    const part = { part: name, case: name, result: "passed", startedAt: iso(tick()) };
    parts.push(part);
    return part;
  };
  const endPart = (part) => {
    part.finishedAt = iso(tick());
    if (part.part === "setup") return;
    const [from, to] = [Date.parse(part.startedAt), Date.parse(part.finishedAt)];
    part.documentCounts = Object.fromEntries(SIDE_NAMES.map((side) => [side, { loaded: documentEvents[side].filter((event) => event.ms >= from && event.ms <= to).length, recorded: loads.filter((row) => row.part === part.part && row.desktop === side).length }]));
  };
  const load = (part, desktop, step, kind) => {
    const timeOrigin = tick(10);
    const row = { index: loads.length + 1, part: part.part, desktop, step, kind, trigger: `${desktop}: ${step}`, usable: true, domReadyMs: 240, visibleMs: 330, timeOrigin };
    loads.push(row);
    documentEvents[desktop].push({ ms: timeOrigin + 50, at: iso(timeOrigin + 50), path: "/" });
    tick(100);
    return { ...row };
  };
  const accept = (side) => {
    const watch = { startMs: tick(5), headersMs: tick(5), endMs: null, status: 200, netError: null };
    watchRequests[side].push(watch);
    alive.push(watch);
  };
  const stopProcess = () => {
    const at = tick(5);
    for (const watch of alive.splice(0)) watch.endMs = at;
  };
  const desk = (side, { follows, expectedHeld, documentMs = null, fromMs, toMs }) => ({ follows, expectedHeld, restoredAtMs: restoredAt[side], documentMs, ...watchState(watchRequests[side], { fromMs, toMs, restoredAtMs: restoredAt[side] }) });
  const selection = (part, side, step, kind, others) => {
    const fromMs = tick();
    accept(side);
    const row = load(part, side, step, kind);
    const toMs = tick();
    const accepted = 1;
    return { trigger: step, load: row, watchEvidence: { fromMs, toMs, service: { accepted, open: alive.length }, desktops: Object.fromEntries(SIDE_NAMES.map((name) => [name, desk(name, name === side ? { follows: true, expectedHeld: 1, documentMs: row.timeOrigin, fromMs, toMs } : { follows: false, expectedHeld: others, fromMs, toMs })])) } };
  };
  const restore = (part, side, step, expected) => {
    const fromMs = tick();
    restoredAt[side] = fromMs;
    const row = load(part, side, step, "bundled");
    const atMs = tick();
    return { trigger: step, load: row, checkpoint: { label: step, side, fromMs, atMs, expected, restoredAtMs: { ...restoredAt }, held: null, lingering: null, requested: null, serviceOpen: alive.length } };
  };
  const handover = (part, label, followers, { probe = null, interval = null, probeStep = null } = {}) => {
    stopProcess();
    const record = { label, interval, gates: { watchAccepted: true, order: true, landed: true, documents: true, work: true }, chronology: { inOrder: true }, desktops: {}, summary: { probe: null } };
    if (probe === "navigate") record.probe = { probe, interval, sameDocument: true, unavailable: false, view: { ok: true } };
    if (probe === "reload") record.probe = { probe, interval, intermediate: { unavailable: true, load: load(part, "older", probeStep, "unavailable") } };
    if (probe) record.summary.probe = { probe, interval, unavailable: probe === "reload" };
    const fromMs = tick();
    for (const { side, step, kind } of followers) {
      accept(side);
      record.desktops[side] = { load: load(part, side, step, kind) };
    }
    const toMs = tick();
    record.watchEvidence = { fromMs, toMs, service: { accepted: followers.length, open: alive.length }, desktops: Object.fromEntries(SIDE_NAMES.map((name) => {
      const follower = followers.find((item) => item.side === name);
      return [name, desk(name, { follows: Boolean(follower), expectedHeld: follower ? 1 : 0, documentMs: follower ? record.desktops[name].load.timeOrigin : null, fromMs, toMs })];
    })) };
    return record;
  };
  const setup = beginPart("setup");
  load(setup, "older", "start", "bundled");
  load(setup, "newer", "start", "bundled");
  endPart(setup);
  const mismatch = beginPart("version-mismatch");
  mismatch.selection = selection(mismatch, "newer", "selection", "mismatch", 0);
  mismatch.restore = restore(mismatch, "newer", "restore", { older: 0, newer: 0 });
  mismatch.handover = handover(mismatch, "restart", []);
  endPart(mismatch);
  const promotion = beginPart("cross-version-promotion");
  promotion.trials = [];
  promotion.selections = [];
  for (const { key, probe, interval, variant } of TRIALS) {
    const trial = { probe, interval, variant, label: key };
    promotion.trials.push(trial);
    if (key === "navigate-1") promotion.selections.push((trial.olderSelection = selection(promotion, "older", "first selection", "kiroshi", 0)));
    trial.promotion = handover(promotion, "promotion", [{ side: "older", step: `${key}: promotion`, kind: "mismatch" }], { probe, interval, probeStep: `${key}: reload probe` });
    if (!variant) trial.olderRestore = restore(promotion, "older", `${key}: older restores`, { older: 0, newer: 0 });
    trial.newerReturn = selection(promotion, "newer", `${key}: newer chooses`, "kiroshi", variant ? 1 : 0);
    trial.rollback = handover(promotion, "rollback", [{ side: "newer", step: `${key}: rollback`, kind: "mismatch" }, ...(variant ? [{ side: "older", step: `${key}: rollback`, kind: "kiroshi" }] : [])]);
    trial.newerRestore = restore(promotion, "newer", `${key}: newer restores`, { older: variant ? 1 : 0, newer: 0 });
    if (!variant) trial.olderReturn = selection(promotion, "older", `${key}: older chooses`, "kiroshi", 0);
  }
  endPart(promotion);
  const rollback = beginPart("cross-version-rollback");
  rollback.handover = handover(rollback, "end restart", [{ side: "older", step: "end restart", kind: "kiroshi" }]);
  endPart(rollback);
  rollback.trials = promotion.trials.map(({ probe, interval, variant, label, rollback: record, newerRestore, olderReturn }) => ({ probe, interval, variant, label, rollback: record, newerRestore, olderReturn }));
  const results = { kind: "kiroshi-signed-cross-release-check", startedAt: iso(1_000_000), finishedAt: iso(tick()), parts: [{ part: "provenance", result: "passed" }, ...parts], loads, documentEvents, watchRequests };
  // The saved checkpoints, as the live run fills them from the logs at the end.
  for (const record of [mismatch.restore, ...promotion.trials.flatMap((trial) => [trial.olderRestore, trial.newerRestore])].filter(Boolean)) {
    const checkpoint = record.checkpoint;
    const states = Object.fromEntries(SIDE_NAMES.map((name) => [name, watchState(watchRequests[name], { fromMs: checkpoint.fromMs, toMs: checkpoint.atMs, restoredAtMs: checkpoint.restoredAtMs[name] })]));
    for (const key of ["held", "lingering", "requested"]) checkpoint[key] = Object.fromEntries(SIDE_NAMES.map((name) => [name, states[name][key]]));
    const next = [mismatch.selection, ...promotion.trials.flatMap((trial) => [trial.olderSelection, trial.newerReturn, trial.olderReturn])].filter((item) => item && item.watchEvidence.desktops[checkpoint.side].follows && item.watchEvidence.fromMs > checkpoint.fromMs).map((item) => item.watchEvidence.fromMs);
    const untilMs = Math.min(Date.parse(results.finishedAt), ...next);
    checkpoint.quiet = { untilMs, requested: watchRequests[checkpoint.side].filter((watch) => watch.startMs >= checkpoint.fromMs && watch.startMs < untilMs).length };
  }
  // As saved: the rollback part's trials are copies, as they are in results.json.
  return JSON.parse(JSON.stringify(results));
}
const partOf = (run, name) => run.parts.find((part) => part.part === name);
const keysOf = (items) => items.map((item) => item.key).sort();
const trialOf = (run, name, key) => partOf(run, name).trials.find((trial) => (trial.variant ? "variant" : `${trial.probe}-${trial.interval}`) === key);
const settle = (run, finalAcceptance = false) => assess(structuredClone(run), { finalAcceptance });
const rowIndex = (run, desktop, step) => run.loads.findIndex((row) => row.desktop === desktop && row.step === step);

test("a cross-release run whose own sources show every prescribed part, trial, document and watch settles under the recorded decisions", () => {
  for (const finalAcceptance of [false, true]) {
    const run = settle(syntheticRun(), finalAcceptance);
    assert.deepEqual(run.parts.map((part) => `${part.part} ${part.result}`), ["provenance passed", "setup passed", "version-mismatch passed", "cross-version-promotion passed", "cross-version-rollback passed"], JSON.stringify(run.parts.map((part) => [part.part, part.violations, part.blocked])));
    assert.deepEqual(partOf(run, "version-mismatch").accepted, []);
    const promotion = partOf(run, "cross-version-promotion");
    assert.deepEqual(keysOf(promotion.accepted), ["handover-reload-before-acceptance", "handover-reload-no-listener", ...Array(5).fill("handover-single-reload")].sort());
    assert.equal(promotion.accepted.find((item) => item.key === "handover-reload-no-listener").decision, "operator-2026-12-15-fresh-document");
    assert.equal(promotion.accepted.find((item) => item.key === "handover-reload-before-acceptance").decision, "operator-2026-12-17-handover");
    assert.deepEqual(keysOf(partOf(run, "cross-version-rollback").accepted), Array(6).fill("handover-single-reload"), "five rollbacks and the end-state restart");
    assert.equal(summarize(run).result, "passed");
  }
});

// The reviewer's controls of review round 2, on a run that otherwise passes, each in both modes.
// Every one must keep the run from passing and drop the decisions that depended on it.
const CONTROLS = {
  "missing-bundled-row": (run) => run.loads.splice(rowIndex(run, "older", "start"), 1),
  "missing-unavailable-1-row": (run) => run.loads.splice(rowIndex(run, "older", "reload-1: reload probe"), 1),
  "missing-unavailable-2-row": (run) => run.loads.splice(rowIndex(run, "older", "reload-2: reload probe"), 1),
  "missing-restore-row": (run) => run.loads.splice(rowIndex(run, "newer", "restore"), 1),
  "missing-final-restart-row": (run) => run.loads.splice(rowIndex(run, "older", "end restart"), 1),
  // A second row for one document, with the saved count raised to match, so only the duplicate shows.
  "duplicate-row": (run) => {
    run.loads.push({ ...run.loads[rowIndex(run, "newer", "selection")], index: run.loads.length + 1 });
    partOf(run, "version-mismatch").documentCounts.newer.recorded += 1;
  },
  // A document the Desktop loaded that no row records, with the saved count raised to match.
  "unrecorded-document": (run) => {
    const part = partOf(run, "version-mismatch");
    run.documentEvents.newer.push({ ms: Date.parse(part.finishedAt) - 1, at: part.finishedAt, path: "/" });
    part.documentCounts.newer.loaded += 1;
  },
  "adjusted-document-counts-only": (run) => (partOf(run, "version-mismatch").documentCounts.newer.loaded += 1),
  "missing-desktop-only": (run) => variantEvidenceOf(run).forEach((evidence) => delete evidence.desktops.older),
  "duplicate-setup-part": (run) => run.parts.push(structuredClone(partOf(run, "setup"))),
  // A wrong kind in the row and in the record that refers to it, so only the prescribed kind shows it.
  "wrong-kind-row": (run) => {
    run.loads[rowIndex(run, "older", "navigate-2: promotion")].kind = "kiroshi";
    trialOf(run, "cross-version-promotion", "navigate-2").promotion.desktops.older.load.kind = "kiroshi";
  },
  "missing-dom-time": (run) => (run.loads[rowIndex(run, "older", "reload-1: reload probe")].domReadyMs = null),
  "missing-visible-time": (run) => (run.loads[rowIndex(run, "older", "reload-2: reload probe")].visibleMs = null),
  "empty-document-counts": (run) => (partOf(run, "cross-version-promotion").documentCounts = {}),
  "adjusted-document-counts": (run) => {
    run.loads.splice(rowIndex(run, "older", "reload-1: reload probe"), 1);
    partOf(run, "cross-version-promotion").documentCounts.older.recorded -= 1;
  },
  "missing-document-events": (run) => delete run.documentEvents.older,
  "missing-reload-2-trial": (run) => ["cross-version-promotion", "cross-version-rollback"].forEach((name) => partOf(run, name).trials.splice(3, 1)),
  "duplicate-trial": (run) => partOf(run, "cross-version-promotion").trials.push(structuredClone(trialOf(run, "cross-version-promotion", "navigate-1"))),
  "substituted-trial": (run) => Object.assign(trialOf(run, "cross-version-promotion", "reload-2"), { probe: "navigate", interval: 3 }),
  "missing-all-promotion-trials": (run) => (partOf(run, "cross-version-promotion").trials = []),
  "missing-rollback-part": (run) => run.parts.splice(run.parts.indexOf(partOf(run, "cross-version-rollback")), 1),
  "missing-mismatch-part": (run) => run.parts.splice(run.parts.indexOf(partOf(run, "version-mismatch")), 1),
  "missing-setup-part": (run) => run.parts.splice(run.parts.indexOf(partOf(run, "setup")), 1),
  "missing-provenance-part": (run) => run.parts.splice(run.parts.indexOf(partOf(run, "provenance")), 1),
  "missing-end-restart": (run) => delete partOf(run, "cross-version-rollback").handover,
  "missing-watch-source": (run) => delete run.watchRequests.older,
  "wrong-watch-source": (run) => ([run.watchRequests.older, run.watchRequests.newer] = [run.watchRequests.newer, run.watchRequests.older]),
  "missing-restore-desktop": (run) => ["cross-version-promotion", "cross-version-rollback"].forEach((name) => delete trialOf(run, name, "variant").newerRestore.checkpoint.expected.older),
  "missing-unavailable-reference": (run) => delete trialOf(run, "cross-version-promotion", "reload-1").promotion.probe.intermediate.load,
};
const variantEvidenceOf = (run) => ["cross-version-promotion", "cross-version-rollback"].map((name) => trialOf(run, name, "variant").rollback.watchEvidence);
Object.assign(CONTROLS, {
  "wrong-desktop": (run) => variantEvidenceOf(run).forEach(({ desktops }) => (desktops.newer.accepted.push(...desktops.older.accepted), (desktops.older.accepted = []))),
  "missing-watch": (run) => variantEvidenceOf(run).forEach(({ desktops }) => (desktops.older.accepted = [])),
  "late-watch": (run) => variantEvidenceOf(run).forEach(({ desktops }) => (desktops.older.accepted[0].headersMs = Math.round(desktops.older.documentMs) + 100)),
  "open-0": (run) => variantEvidenceOf(run).forEach((evidence) => (evidence.service.open = 0)),
  "open-1": (run) => variantEvidenceOf(run).forEach((evidence) => (evidence.service.open = 1)),
  "missing-desktop": (run) => variantEvidenceOf(run).forEach((evidence) => {
    evidence.service.accepted -= evidence.desktops.older.accepted.length;
    evidence.service.open -= evidence.desktops.older.held;
    delete evidence.desktops.older;
  }),
  "empty-desktops": (run) => variantEvidenceOf(run).forEach((evidence) => Object.assign(evidence, { service: { open: 0, accepted: 0 }, desktops: {} })),
  // The source itself, not the summary: the older Desktop's own watch in the variant came after its document.
  "late-watch-in-source": (run) => {
    const evidence = trialOf(run, "cross-version-promotion", "variant").rollback.watchEvidence;
    const watch = run.watchRequests.older.find((item) => item.headersMs === evidence.desktops.older.accepted[0].headersMs);
    watch.headersMs = evidence.desktops.older.documentMs + 20;
  },
  // A restored Desktop that asked for a watch before its user chose the service again.
  "request-after-restore": (run) => {
    const checkpoint = trialOf(run, "cross-version-promotion", "navigate-2").olderRestore.checkpoint;
    run.watchRequests.older.push({ startMs: checkpoint.atMs + 1, headersMs: null, endMs: checkpoint.atMs + 2, status: null, netError: "ERR_CONNECTION_REFUSED" });
  },
});

test("negative controls: every missing, duplicate, wrong or inconsistent part, trial, row, count, record or source keeps the run from passing, in both modes", () => {
  for (const [name, change] of Object.entries(CONTROLS)) {
    for (const finalAcceptance of [false, true]) {
      const run = syntheticRun();
      change(run);
      const settled = settle(run, finalAcceptance);
      const result = summarize(settled).result;
      assert.notEqual(result, "passed", `${name}${finalAcceptance ? " at final acceptance" : ""} passed`);
      assert.ok(["failed", "blocked"].includes(result), `${name}: ${result}`);
    }
  }
});

test("missing proof blocks and a contradiction fails; a removed rollback part leaves no decision behind", () => {
  const resultOf = (name) => {
    const run = syntheticRun();
    CONTROLS[name](run);
    return Object.fromEntries(settle(run).parts.map((part) => [part.part, part]));
  };
  assert.equal(resultOf("missing-reload-2-trial")["cross-version-promotion"].result, "blocked");
  assert.equal(resultOf("missing-watch-source")["cross-version-rollback"].result, "blocked");
  assert.equal(resultOf("missing-bundled-row").setup.result, "blocked");
  let parts = resultOf("missing-rollback-part");
  assert.equal(parts["cross-version-rollback"].result, "blocked", "the missing part is settled as blocked");
  assert.deepEqual(parts["cross-version-rollback"].accepted, []);
  assert.equal(resultOf("duplicate-trial")["cross-version-promotion"].result, "failed");
  assert.equal(resultOf("wrong-watch-source")["cross-version-promotion"].result, "failed");
  parts = resultOf("late-watch-in-source");
  assert.equal(parts["cross-version-rollback"].result, "failed");
  assert.equal(parts["cross-version-rollback"].accepted.length, 5, "the late variant rollback gets no decision; the other four and the end restart do");
  parts = resultOf("missing-desktop");
  assert.equal(parts["cross-version-rollback"].result, "failed", "counts adjusted to the deleted Desktop do not hide its own requests");
  assert.match(parts["cross-version-rollback"].violations.map((item) => item.message).join("\n"), /the saved record has no older Desktop/u);
  assert.equal(resultOf("request-after-restore")["cross-version-promotion"].result, "failed");
  assert.equal(resultOf("substituted-trial")["cross-version-promotion"].result, "failed", "a trial the matrix does not prescribe is a contradiction");
  for (const name of ["duplicate-row", "unrecorded-document", "adjusted-document-counts-only", "missing-restore-desktop", "late-watch", "missing-unavailable-reference"]) {
    const part = Object.values(resultOf(name)).find((item) => item.result === "failed");
    assert.ok(part, `${name} fails its part`);
  }
  assert.equal(resultOf("missing-desktop-only")["cross-version-rollback"].result, "failed");
  assert.equal(resultOf("duplicate-setup-part").setup.result, "failed");
  assert.equal(resultOf("missing-setup-part").setup.result, "blocked");
  assert.equal(resultOf("missing-provenance-part").provenance.result, "blocked");
  assert.equal(resultOf("wrong-kind-row")["cross-version-promotion"].result, "failed");
});

test("the cross-release report names both releases, the accepted upstream CI failure with its reason, the staging service and each sequence", () => {
  const release = (tag, version, desktop, accepted = []) => ({ desktop, releaseInput: { tag, commit: "c".repeat(40), sha256: "d".repeat(64), version }, build: { kind: "kiroshi-build", revision: "e".repeat(40), sameRevision: true, files: 2028, listingSha256: "f".repeat(64) }, downloads: [{ kind: "desktop", name: "T3-Code.AppImage", size: 1, sha256: "a".repeat(64) }], downloadsVerifiedAt: "e".repeat(40), image: { name: "image", id: "sha256:1" }, upstreamCi: { status: accepted.length ? "accepted" : "passed", accepted } });
  const run = settle(syntheticRun());
  assert.equal(run.parts.filter((part) => part.result !== "passed").length, 0);
  run.title = "Signed cross-release check";
  run.provenance = {
    kiroshiRevision: "e".repeat(40),
    releases: { "known-good": release("v0.1.16", "0.1.16", "older"), candidate: release("v0.1.17-nightly.20261215.6275", "0.1.17-nightly.20261215.6275", "newer", [{ name: "Check the update feed", conclusion: "failure", url: "https://github.com/pingdotgg/t3code/actions/runs/49561174672/job/152608047494", reason: "Accepted for the upgrade rehearsal only" }]) },
    staging: { origin: "https://kiroshi.lan:8443", fingerprint: "abcd", state: "work/state, new for this run", publishedPorts: {}, networks: ["x-net"] },
    desktops: { older: { update: { currentVersion: "0.1.16" }, autoUpdate: "T3CODE_DISABLE_AUTO_UPDATE=1", command: "AppRun", container: "x-older" } },
    serviceImage: "node",
    node: { runtime: "v26.14.0" },
    docker: "29",
  };
  partOf(run, "cross-version-promotion").trials.find((trial) => trial.variant).sequence = [{ at: "2026-12-17T12:00:00.000Z", desktop: "older", observed: "the candidate build's mismatch page" }];
  const { markdown } = summarize(run);
  assert.match(markdown, /^# Signed cross-release check: passed/u);
  assert.match(markdown, /candidate build, for the newer Desktop: v0\.1\.17-nightly\.20261215\.6275/u);
  assert.match(markdown, /Upstream CI for the release commit: accepted; accepted: Check the update feed \(failure, https:\/\/github\.com\/pingdotgg\/t3code\/actions\/runs\/49561174672\/job\/152608047494\): Accepted for the upgrade rehearsal only/u);
  assert.match(markdown, /Staging service: https:\/\/kiroshi\.lan:8443/u);
  assert.match(markdown, /\| cross-version-promotion variant \|/u, "a trial without a probe is named by its label");
  assert.match(markdown, /### cross-version-promotion, variant\n\n\| Time \| Who \| Observed \|[\s\S]*\| 12:00:00\.000 \| older \| the candidate build's mismatch page \|/u);
  assert.match(markdown, /## Each Desktop's own watches[\s\S]*\| cross-version-promotion \| variant: rollback \| older \| yes \| 130 ms \| 10 ms \| 1, following 1 of 1 \| 2 \/ 2 \| none \|/u, "each Desktop's own watch in the variant's rollback");
  assert.match(markdown, /\| cross-version-promotion \| variant: newer restores \| older, newer \| — \| — \| — \| older 1, following 1 of 1, asked for 0; newer 1 \(1 left open at its restore\), following 0 of 0, asked for 0 \| — \/ 2 \| none \|/u);
});

/** Parameters of cross-release.mjs's functions that reuse the name of one of its top-level functions. */
export function shadowedParameters(source) {
  const topLevel = new Set([...source.matchAll(/^(?:async\s+)?function\s+(\w+)|^const\s+(\w+)\s*=\s*(?:async\s*)?\(/gmu)].map((match) => match[1] ?? match[2]));
  const found = [];
  for (const match of source.matchAll(/(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/gu)) {
    const names = match[2].replace(/=\s*[^,}]+/gu, "").match(/[A-Za-z_$][\w$]*/gu) ?? [];
    for (const name of names) if (topLevel.has(name)) found.push(`${match[1]}(${name})`);
  }
  return found;
}

test("no function of the live run takes a parameter that hides one of its own functions", () => {
  // At 1308285 chooseService's `step` option hid the sequence recorder, and the live run stopped.
  assert.deepEqual(shadowedParameters(readFileSync(new URL("./cross-release.mjs", import.meta.url), "utf8")), []);
  assert.deepEqual(shadowedParameters("const step = (a) => a;\nasync function chooseService(entry, { others = {}, step } = {}) {}\n"), ["chooseService(step)"]);
});

