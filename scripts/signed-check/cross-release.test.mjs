import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { observationsOf, prescribedStates, prescribedTransitions, TIMELINE, TRIALS, valueAt } from "./cross-release-rules.mjs";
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
// A synthetic run that follows the prescribed matrix as the live run records it: each Desktop's own
// watch requests and document loads, one timed row per prescribed document, and every observation
// each transition's case needs. Its saved verdicts and summaries are the ones the live run saves.
// Each control then changes one thing.
const SIDE_NAMES = ["older", "newer"];
const VERSIONS = { "known-good": "0.1.16", candidate: "0.1.17-nightly.20261215.6275" };
const LISTINGS = { "known-good": "a".repeat(64), candidate: "b".repeat(64) };
const FINGERPRINT = "aa27 c5cc 90fc 1b3c 73e6 e01f";
const STAGING = "https://kiroshi.lan:8443";
const ROUTES = { older: "/#/project/older-thread", newer: "/#/project/newer-thread" };
const allWork = () => ({ route: "pass", draft: "pass", turn: "pass", approval: "pass", terminalCommand: "pass" });
// On the mismatch page the stock app is not running, so the draft is not on screen.
const mismatchWork = () => ({ ...allWork(), draft: "fail: composer holds null" });
const CROSS_PART_NAMES = ["version-mismatch", "cross-version-promotion", "cross-version-rollback"];

function syntheticRun() {
  let clock = 1_000_000;
  const tick = (ms = 100) => (clock += ms);
  const iso = (ms) => new Date(ms).toISOString();
  const loads = [];
  const documentEvents = { older: [], newer: [] };
  const watchRequests = { older: [], newer: [] };
  const alive = [];
  const restoredAt = { older: null, newer: null };
  const current = { older: null, newer: null };
  // Each Desktop's route: the work it holds now. Each trial builds new work on both Desktops.
  const route = { ...ROUTES };
  let markers = 0;
  let active = "known-good";
  const parts = [];
  const beginPart = (name) => {
    const part = { part: name, case: name, result: "passed", startedAt: iso(tick()) };
    parts.push(part);
    return part;
  };
  const endPart = (part) => {
    part.finishedAt = iso(tick());
    if (!CROSS_PART_NAMES.includes(part.part)) return;
    const [from, to] = [Date.parse(part.startedAt), Date.parse(part.finishedAt)];
    part.documentCounts = Object.fromEntries(SIDE_NAMES.map((side) => [side, { loaded: documentEvents[side].filter((event) => event.ms >= from && event.ms <= to).length, recorded: loads.filter((row) => row.part === part.part && row.desktop === side).length }]));
  };
  const load = (part, desktop, step, kind) => {
    const timeOrigin = tick(10);
    const path = part.part === "setup" ? "/#/welcome" : route[desktop];
    const row = { index: loads.length + 1, part: part.part, desktop, step, trigger: `${desktop}: ${step}`, kind, usable: true, domReadyMs: 240, visibleMs: 330, timeOrigin, path, title: kind === "unavailable" ? "Custom frontend unavailable" : "Kiroshi", unavailable: kind === "unavailable" };
    loads.push(row);
    // The window's own load event, at the document's address. The setup's first documents load
    // before the check attaches to the window, as in the live run.
    if (part.part !== "setup") documentEvents[desktop].push({ ms: timeOrigin + 50, at: iso(timeOrigin + 50), path });
    current[desktop] = timeOrigin;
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
  const mismatchPage = (side) => ({ ready: true, heading: "Kiroshi failed to start", builtFor: VERSIONS[active], installed: VERSIONS[side === "older" ? "known-good" : "candidate"], action: "Restore Bundled Frontend", stockApp: false, extensionRuntime: false });
  const choice = (part, side, step, kind, others, work) => {
    const fromMs = tick();
    accept(side);
    const row = load(part, side, step, kind);
    const record = { trigger: step, kind, served: active, picker: { origin: STAGING, dialog: { decision: "trust" }, pickerError: null }, fingerprintPrompt: true, savedFingerprint: FINGERPRINT, savedServer: STAGING, serviceFingerprint: FINGERPRINT, load: row, page: kind === "mismatch" ? mismatchPage(side) : null, retention: kind === "kiroshi" ? "complete" : null, servedBuild: active, workRoute: work ? route[side] : null, work: work ? (kind === "mismatch" ? mismatchWork() : allWork()) : null };
    record.gates = { fingerprintPrompt: true, fingerprint: true, landed: true, servedBuild: true, [kind === "kiroshi" ? "retention" : "mismatchPage"]: true, ...(work ? { work: true } : {}), ownWatch: true };
    record.passed = true;
    const toMs = tick();
    record.watchEvidence = { fromMs, toMs, service: { accepted: 1, open: alive.length }, desktops: Object.fromEntries(SIDE_NAMES.map((name) => [name, desk(name, name === side ? { follows: true, expectedHeld: 1, documentMs: row.timeOrigin, fromMs, toMs } : { follows: false, expectedHeld: others, fromMs, toMs })])) };
    return record;
  };
  const restore = (part, side, step, expected) => {
    const pageBefore = mismatchPage(side);
    const fromMs = tick();
    restoredAt[side] = fromMs;
    const row = load(part, side, step, "bundled");
    const atMs = tick();
    return { trigger: step, pageBefore, load: row, saved: null, customFrontend: false, workRoute: route[side], work: allWork(), gates: { bundled: true, sourceCleared: true, work: true, watchesAfter: true }, passed: true, checkpoint: { label: step, side, fromMs, atMs, expected, restoredAtMs: { ...restoredAt }, held: null, lingering: null, requested: null, serviceOpen: alive.length } };
  };
  const handover = (part, label, served, { followers = [], work = {}, probe = null, interval = null, probeStep = null } = {}) => {
    const record = { label, replacement: {}, served, probe: null, interval, timeline: {}, timelineMs: {}, desktops: {} };
    const at = (key) => {
      const ms = tick();
      record.timeline[TIMELINE[key]] = iso(ms);
      record.timelineMs[key] = ms;
      return ms;
    };
    // Each Desktop's document when the handover starts, marked so a later reload shows.
    const before = Object.fromEntries(SIDE_NAMES.map((side) => [side, { timeOrigin: current[side], marker: `marker-${(markers += 1)}` }]));
    record.replacementReady = { event: "ready", fingerprint: FINGERPRINT, build: LISTINGS[served] };
    const stopped = at("stopped");
    stopProcess();
    at("ended");
    const prober = followers[0]?.side;
    const probeRun = () => {
      const startedMs = tick();
      if (probe === "navigate") record.probe = { probe, interval, desktop: prober, action: "in-app navigation to #/settings/tools", target: "#/settings/tools", startedMs, before: { ...before[prober] }, after: { ...before[prober], unavailable: false }, sameDocument: true, unavailable: false, view: { ok: true, observed: "#/settings/tools shows Tools" } };
      else {
        const row = load(part, prober, probeStep, "unavailable");
        record.probe = { probe, interval, desktop: prober, action: "View → Reload", startedMs, intermediate: { unavailable: true, title: "Custom frontend unavailable", timeOrigin: row.timeOrigin, load: row } };
      }
      record.probe.endedMs = tick();
    };
    if (probe && interval === 1) probeRun();
    const listening = at("listening");
    at("answering");
    if (probe && interval === 2) probeRun();
    const released = at("released");
    active = served;
    for (const { side, step, kind } of followers) {
      accept(side);
      const reloadProbe = probe === "reload" && side === prober;
      record.desktops[side] = { landing: kind, reloadProbe, load: load(part, side, step, kind), page: kind === "mismatch" ? mismatchPage(side) : null, documentsLoaded: reloadProbe ? 2 : 1, documentsBeforeRelease: reloadProbe ? 1 : 0, expectedDocuments: reloadProbe ? 2 : 1, inOrder: true, servedBuild: served, pageProblems: [] };
    }
    for (const side of SIDE_NAMES) {
      const follower = followers.find((item) => item.side === side);
      if (!follower) record.desktops[side] = { landing: "none: no watcher", before: { ...before[side] }, after: { ...before[side], unavailable: false }, untouched: true, customFrontend: false, documentsLoaded: 0, saved: null };
      const items = work[side] ? (follower?.kind === "mismatch" ? mismatchWork() : allWork()) : null;
      Object.assign(record.desktops[side], { ...(items ? { workRoute: route[side], routeBefore: route[side] } : {}), work: items, workKept: items ? workItems(items, follower?.kind === "mismatch" ? MISMATCH_WORK : undefined) : { items: {}, passed: true } });
    }
    const toMs = tick();
    record.statusAfter = { open: alive.length, held: 0, stalled: false, holding: false };
    record.watchEvidence = { fromMs: released, toMs, service: { accepted: followers.length, open: alive.length }, desktops: Object.fromEntries(SIDE_NAMES.map((name) => {
      const follower = followers.find((item) => item.side === name);
      return [name, desk(name, { follows: Boolean(follower), expectedHeld: follower ? 1 : 0, documentMs: follower ? record.desktops[name].load.timeOrigin : null, fromMs: released, toMs })];
    })) };
    record.chronology = { releasedAt: iso(released), documents: Object.fromEntries(followers.map(({ side }) => [side, { documentsBeforeRelease: record.desktops[side].documentsBeforeRelease, inOrder: true }])), inOrder: followers.length ? true : null };
    record.gates = followers.length ? { watchAccepted: true, order: true, landed: true, documents: true, work: true, ownWatch: true } : { noWatch: true, ownWatch: true };
    if (probe) record.gates.probe = true;
    record.passed = true;
    record.noListenerMs = listening - stopped;
    record.secondIntervalMs = released - listening;
    record.summary = { noListenerMs: record.noListenerMs, secondIntervalMs: record.secondIntervalMs, probe: record.probe ? { probe, interval, unavailable: record.probe.unavailable ?? record.probe.intermediate?.unavailable ?? null, sameDocument: record.probe.sameDocument ?? null, view: record.probe.view?.observed ?? null } : null, gates: record.gates, chronology: record.chronology, work: true };
    return record;
  };
  const bundled = () => ({ frontend: "bundled", build: null, saved: null });
  const kiroshi = (build) => ({ frontend: "kiroshi", build, saved: STAGING });

  endPart(beginPart("provenance"));
  const setup = beginPart("setup");
  setup.staging = { origin: STAGING, fingerprint: FINGERPRINT, build: LISTINGS["known-good"], publishedPorts: {}, networks: ["run-net"] };
  load(setup, "older", "start", "bundled");
  load(setup, "newer", "start", "bundled");
  setup.desktops = Object.fromEntries(SIDE_NAMES.map((side) => {
    const version = VERSIONS[side === "older" ? "known-good" : "candidate"];
    return [side, { release: version, update: { currentVersion: version, enabled: false, status: "disabled" }, autoUpdate: "off: T3CODE_DISABLE_AUTO_UPDATE=1" }];
  }));
  endPart(setup);
  const mismatch = beginPart("version-mismatch");
  mismatch.start = { newer: bundled(), older: bundled(), served: "known-good" };
  mismatch.work = { label: "mismatch", route: route.newer };
  mismatch.selection = choice(mismatch, "newer", "selection", "mismatch", 0, true);
  mismatch.restore = restore(mismatch, "newer", "restore", { older: 0, newer: 0 });
  mismatch.handover = handover(mismatch, "restart", "known-good", { work: { newer: true } });
  mismatch.endState = { newer: bundled(), older: bundled(), watchers: 0 };
  endPart(mismatch);
  const promotion = beginPart("cross-version-promotion");
  promotion.trials = [];
  promotion.selections = [];
  for (const { key, probe, interval, variant } of TRIALS) {
    const trial = { probe, interval, variant, label: key };
    promotion.trials.push(trial);
    if (key === "navigate-1") promotion.selections.push((trial.olderSelection = choice(promotion, "older", "first selection", "kiroshi", 0, false)));
    for (const side of SIDE_NAMES) route[side] = `/#/project/${side}-${key}`;
    trial.work = { older: route.older, newer: route.newer };
    trial.start = { older: kiroshi("known-good"), newer: bundled(), served: "known-good" };
    trial.promotion = handover(promotion, "promotion", "candidate", { followers: [{ side: "older", step: `${key}: promotion`, kind: "mismatch" }], work: { older: true, newer: true }, probe, interval, probeStep: `${key}: reload probe` });
    if (!variant) trial.olderRestore = restore(promotion, "older", `${key}: older restores`, { older: 0, newer: 0 });
    trial.newerReturn = choice(promotion, "newer", `${key}: newer chooses`, "kiroshi", variant ? 1 : 0, true);
    trial.endState = { older: variant ? { frontend: "mismatch page", build: "candidate", saved: STAGING } : bundled(), newer: kiroshi("candidate") };
    trial.rollback = handover(promotion, "rollback", "known-good", { followers: [{ side: "newer", step: `${key}: rollback`, kind: "mismatch" }, ...(variant ? [{ side: "older", step: `${key}: rollback`, kind: "kiroshi" }] : [])], work: { older: true, newer: true } });
    trial.newerRestore = restore(promotion, "newer", `${key}: newer restores`, { older: variant ? 1 : 0, newer: 0 });
    if (!variant) trial.olderReturn = choice(promotion, "older", `${key}: older chooses`, "kiroshi", 0, true);
    trial.rollbackEndState = { older: kiroshi("known-good"), newer: bundled() };
  }
  endPart(promotion);
  const rollback = beginPart("cross-version-rollback");
  // New work on the older Desktop; the newer Desktop still holds the variant's.
  route.older = "/#/project/older-rollback-end";
  rollback.work = { older: route.older, newer: route.newer };
  rollback.handover = handover(rollback, "end restart", "known-good", { followers: [{ side: "older", step: "end restart", kind: "kiroshi" }], work: { older: true, newer: true } });
  rollback.endState = { older: kiroshi("known-good"), newer: bundled() };
  endPart(rollback);
  rollback.trials = promotion.trials.map(({ probe, interval, variant, label, rollback: record, newerRestore, olderReturn, rollbackEndState }) => ({ probe, interval, variant, label, rollback: record, newerRestore, olderReturn: olderReturn ?? null, endState: rollbackEndState }));
  const releases = Object.fromEntries(Object.entries(VERSIONS).map(([role, version]) => [role, { desktop: role === "known-good" ? "older" : "newer", releaseInput: { tag: `v${version}`, commit: "c".repeat(40), sha256: "d".repeat(64), version }, build: { kind: "kiroshi-build", revision: "e".repeat(40), sameRevision: true, files: 2028, listingSha256: LISTINGS[role] }, downloads: [{ kind: "desktop", name: "T3-Code.AppImage", size: 1, sha256: `${role}-desktop` }, { kind: "server", name: "t3code-server.tgz", size: 1, sha256: `${role}-server` }], downloadsVerifiedAt: "e".repeat(40), image: { name: "image", id: "sha256:1", labels: { "dev.kiroshi.release.version": version, "dev.kiroshi.desktop.sha256": `${role}-desktop`, "dev.kiroshi.server.sha256": `${role}-server` } }, upstreamCi: { status: "passed", accepted: [] } }]));
  const provenance = { kiroshiRevision: "e".repeat(40), releases, staging: setup.staging, desktops: setup.desktops, serviceImage: "node", node: { runtime: "v26.14.0" }, docker: "29" };
  const results = { kind: "kiroshi-signed-cross-release-check", startedAt: iso(1_000_000), finishedAt: iso(tick()), provenance, parts, loads, documentEvents, watchRequests };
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
const rowOf = (run, desktop, step) => run.loads[rowIndex(run, desktop, step)];
const MODES = [false, true];

test("a cross-release run whose own observations show every prescribed part, trial, document and transition settles under the recorded decisions", () => {
  for (const finalAcceptance of MODES) {
    const run = settle(syntheticRun(), finalAcceptance);
    assert.deepEqual(run.parts.map((part) => `${part.part} ${part.result}`), ["provenance passed", "setup passed", "version-mismatch passed", "cross-version-promotion passed", "cross-version-rollback passed"], JSON.stringify(run.parts.map((part) => [part.part, part.violations, part.blocked])));
    assert.deepEqual(partOf(run, "version-mismatch").accepted, []);
    const promotion = partOf(run, "cross-version-promotion");
    assert.deepEqual(keysOf(promotion.accepted), ["handover-reload-before-acceptance", "handover-reload-no-listener", ...Array(5).fill("handover-single-reload")].sort());
    assert.equal(promotion.accepted.find((item) => item.key === "handover-reload-no-listener").decision, "operator-2026-12-15-fresh-document");
    assert.equal(promotion.accepted.find((item) => item.key === "handover-reload-before-acceptance").decision, "operator-2026-12-17-handover");
    assert.match(promotion.accepted.find((item) => item.key === "handover-reload-no-listener").message, /^cross-version promotion, reload-1:/u, "the no-listener decision applies to the Reload in the first interval");
    assert.match(promotion.accepted.find((item) => item.key === "handover-reload-before-acceptance").message, /^cross-version promotion, reload-2:/u);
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
    run.documentEvents.newer.push({ ms: Date.parse(part.finishedAt) - 1, at: part.finishedAt, path: ROUTES.newer });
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
  "missing-unavailable-reference": (run) => ["cross-version-promotion"].forEach((name) => delete trialOf(run, name, "reload-1").promotion.probe.intermediate.load),
};
const variantRollbacks = (run) => ["cross-version-promotion", "cross-version-rollback"].map((name) => trialOf(run, name, "variant").rollback);
const variantEvidenceOf = (run) => variantRollbacks(run).map((record) => record.watchEvidence);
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

// Review round 3: the alterations that still passed at f302403, the reviewer's eight and the epic
// holder's ten. Each changes an observation that a decision's case needs, in every copy the run saved.
const eventOfRow = (run, desktop, step) => {
  const row = rowOf(run, desktop, step);
  return run.documentEvents[desktop].find((event) => event.ms >= row.timeOrigin && event.ms < row.timeOrigin + 100);
};
const ROUND_3 = {
  // The reviewer's eight.
  "substitute-second-navigation-observation": (run) => {
    const [first, second] = ["navigate-1", "navigate-2"].map((key) => trialOf(run, "cross-version-promotion", key).promotion);
    second.probe = structuredClone(first.probe);
    second.summary.probe = structuredClone(first.summary.probe);
  },
  "delete-second-navigation-observation": (run) => {
    const second = trialOf(run, "cross-version-promotion", "navigate-2").promotion;
    delete second.probe;
    delete second.summary.probe;
  },
  "substitute-reload-interval-in-observation": (run) => {
    const second = trialOf(run, "cross-version-promotion", "reload-2").promotion;
    second.interval = 1;
    second.probe.interval = 1;
    second.summary.probe.interval = 1;
  },
  "substitute-actual-document-event": (run) => (eventOfRow(run, "newer", "selection").path = "/another-document"),
  "drop-variant-status-open-to-one": (run) => variantRollbacks(run).forEach((record) => (record.statusAfter.open = 1)),
  "invalidate-variant-work-observation": (run) => variantRollbacks(run).forEach((record) => {
    record.desktops.older.workKept.items.draft = "fail: composer was empty";
    record.desktops.older.work.draft = "fail: composer was empty";
  }),
  "substitute-older-load-with-newer-actual-event": (run) => {
    const events = run.documentEvents.older;
    events[events.indexOf(eventOfRow(run, "older", "reload-2: reload probe"))] = structuredClone(eventOfRow(run, "newer", "reload-2: newer chooses"));
  },
  "substitute-two-watch-status-with-one-watch-status": (run) => {
    const donor = trialOf(run, "cross-version-promotion", "navigate-1").rollback.statusAfter;
    variantRollbacks(run).forEach((record) => (record.statusAfter = structuredClone(donor)));
  },
  // The epic holder's ten, besides those above.
  "replace-older-unavailable-event-with-newer-selection": (run) => {
    const events = run.documentEvents.older;
    events[events.indexOf(eventOfRow(run, "older", "reload-1: reload probe"))] = structuredClone(eventOfRow(run, "newer", "selection"));
  },
  "both-older-drafts-fail": (run) => variantRollbacks(run).forEach((record) => (record.desktops.older.work.draft = "fail: composer was empty")),
  "mismatch-page-stock-app": (run) => (partOf(run, "version-mismatch").selection.page.stockApp = true),
  "restore-custom-frontend": (run) => (partOf(run, "version-mismatch").restore.customFrontend = true),
  "variant-older-served-candidate": (run) => variantRollbacks(run).forEach((record) => (record.desktops.older.servedBuild = "candidate")),
  "navigation-unavailable": (run) => (trialOf(run, "cross-version-promotion", "navigate-1").promotion.probe.unavailable = true),
  "release-five-seconds-after-document": (run) => {
    const record = trialOf(run, "cross-version-promotion", "navigate-1").promotion;
    record.timeline["watch released"] = new Date(record.desktops.older.load.timeOrigin + 5000).toISOString();
  },
};

test("negative controls: every missing, duplicate, wrong or inconsistent part, trial, row, count, record, observation or source keeps the run from passing, in both modes", () => {
  for (const [name, change] of Object.entries({ ...CONTROLS, ...ROUND_3 })) {
    for (const finalAcceptance of MODES) {
      const run = syntheticRun();
      change(run);
      const settled = settle(run, finalAcceptance);
      const result = summarize(settled).result;
      assert.notEqual(result, "passed", `${name}${finalAcceptance ? " at final acceptance" : ""} passed`);
      assert.ok(["failed", "blocked"].includes(result), `${name}: ${result}`);
    }
  }
});

test("review round 3: each altered observation fails its part, a deleted one blocks it, and neither leaves a decision on it", () => {
  const settledOf = (name, finalAcceptance) => {
    const run = syntheticRun();
    ROUND_3[name](run);
    return Object.fromEntries(settle(run, finalAcceptance).parts.map((part) => [part.part, part]));
  };
  const expected = {
    "substitute-second-navigation-observation": ["cross-version-promotion", "failed", /cross-version promotion, navigate-2: .*not the trial's navigate in interval 2/u],
    "delete-second-navigation-observation": ["cross-version-promotion", "blocked", /cross-version promotion, navigate-2: .*probe\.probe/u],
    "substitute-reload-interval-in-observation": ["cross-version-promotion", "failed", /cross-version promotion, reload-2: .*not the trial's reload in interval 2/u],
    "substitute-actual-document-event": ["version-mismatch", "failed", /selection row shows \/#\/project\/newer-thread, but the document its own record shows then is \/another-document/u],
    "drop-variant-status-open-to-one": ["cross-version-rollback", "failed", /rollback after variant: .*status after the handover shows 1 open watches, and its watch record 2/u],
    "invalidate-variant-work-observation": ["cross-version-rollback", "failed", /rollback after variant: .*older: work .*composer was empty/u],
    "substitute-older-load-with-newer-actual-event": ["cross-version-promotion", "failed", /older Desktop's own record shows 0 documents for its reload-2: reload probe row/u],
    "substitute-two-watch-status-with-one-watch-status": ["cross-version-rollback", "failed", /rollback after variant: .*status after the handover shows 1 open watches/u],
    "replace-older-unavailable-event-with-newer-selection": ["cross-version-promotion", "failed", /reload-1: reload probe row, not one/u],
    "both-older-drafts-fail": ["cross-version-rollback", "failed", /rollback after variant: .*older: work .*composer was empty/u],
    "mismatch-page-stock-app": ["version-mismatch", "failed", /first selection: .*the stock app started behind it/u],
    "restore-custom-frontend": ["version-mismatch", "failed", /Restore Bundled Frontend: .*shows a custom frontend/u],
    "variant-older-served-candidate": ["cross-version-rollback", "failed", /rollback after variant: .*older: the window shows the candidate build, not the known-good build/u],
    "navigation-unavailable": ["cross-version-promotion", "failed", /navigate-1: .*its navigation showed Desktop's unavailable page/u],
    "release-five-seconds-after-document": ["cross-version-promotion", "failed", /navigate-1: its timeline gives watch released at/u],
  };
  for (const [name, [partName, result, message]] of Object.entries(expected)) {
    for (const finalAcceptance of MODES) {
      const parts = settledOf(name, finalAcceptance);
      const part = parts[partName];
      assert.equal(part.result, result, `${name}: ${JSON.stringify([part.violations, part.blocked])}`);
      assert.match([...part.violations, ...part.blocked].map((item) => item.message).join("\n"), message, name);
      assert.deepEqual(part.accepted, [], `${name}: no decision applies in the part`);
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
  assert.deepEqual(parts["cross-version-rollback"].accepted, [], "no decision applies in a part with a contradiction");
  parts = resultOf("missing-desktop");
  assert.equal(parts["cross-version-rollback"].result, "failed", "counts adjusted to the deleted Desktop do not hide its own requests");
  assert.match(parts["cross-version-rollback"].violations.map((item) => item.message).join("\n"), /the saved record has no older Desktop/u);
  assert.equal(resultOf("request-after-restore")["cross-version-promotion"].result, "failed");
  assert.equal(resultOf("substituted-trial")["cross-version-promotion"].result, "failed", "a trial the matrix does not prescribe is a contradiction");
  assert.equal(resultOf("missing-unavailable-reference")["cross-version-promotion"].result, "blocked", "a Reload probe with no reference to its document is missing proof");
  for (const name of ["duplicate-row", "unrecorded-document", "adjusted-document-counts-only", "missing-restore-desktop", "late-watch"]) {
    const part = Object.values(resultOf(name)).find((item) => item.result === "failed");
    assert.ok(part, `${name} fails its part`);
  }
  assert.equal(resultOf("missing-desktop-only")["cross-version-rollback"].result, "failed");
  assert.equal(resultOf("duplicate-setup-part").setup.result, "failed");
  parts = resultOf("missing-setup-part");
  assert.deepEqual(CROSS_PART_NAMES.map((name) => `${name} ${parts[name].result}`), CROSS_PART_NAMES.map((name) => `${name} blocked`), "without the staging service the choices cannot be judged: missing proof, not a contradiction");
  assert.deepEqual(CROSS_PART_NAMES.flatMap((name) => parts[name].accepted), []);
  assert.equal(parts.setup.result, "blocked");
  const run = syntheticRun();
  delete run.provenance.releases.candidate;
  parts = Object.fromEntries(settle(run).parts.map((part) => [part.part, part]));
  assert.deepEqual(["provenance", ...CROSS_PART_NAMES].map((name) => `${name} ${parts[name].result}`), ["provenance", ...CROSS_PART_NAMES].map((name) => `${name} blocked`), "without the candidate's release nothing it serves can be judged");
  assert.equal(resultOf("missing-provenance-part").provenance.result, "blocked");
  assert.equal(resultOf("wrong-kind-row")["cross-version-promotion"].result, "failed");
});

// ---- Every observation, in every case ----
//
// Not only the alterations the reviews tried: each observation a transition's case needs, deleted
// in turn and given a wrong value in turn, in every prescribed transition and every copy of it.

/** The records of a transition in a run: the promotion part's, and the rollback part's copy. */
const recordsOf = (run, transition) => {
  if (!transition.trial) return [partOf(run, transition.part)[transition.field]];
  const records = [trialOf(run, "cross-version-promotion", transition.trial)[transition.field]];
  if (transition.part === "cross-version-rollback") records.push(trialOf(run, "cross-version-rollback", transition.trial)[transition.field]);
  return records;
};
const change = (record, path, apply) => {
  const keys = path.split(".");
  const last = keys.pop();
  apply(keys.reduce((item, key) => item[key], record), last);
};
/** Wrong values for an observation: the other boolean, a time or count far off either way, another text. */
const wrongValues = (value) => (typeof value === "boolean" ? [!value] : typeof value === "number" ? [value + 1e7, value - 1e7] : typeof value === "string" ? [`${value}-altered`] : value === null ? ["altered"] : []);
const observedPaths = (transition) => observationsOf(transition).map((path) => path.replace(/\?$/u, ""));

test("every observation a transition's case needs is required: deleted in turn, it blocks its part, which then takes no decision", () => {
  const base = syntheticRun();
  let checked = 0;
  for (const transition of prescribedTransitions()) {
    for (const path of observedPaths(transition)) {
      const run = structuredClone(base);
      for (const record of recordsOf(run, transition)) change(record, path, (holder, key) => delete holder[key]);
      for (const finalAcceptance of MODES) {
        const part = partOf(settle(run, finalAcceptance), transition.part);
        assert.ok(["blocked", "failed"].includes(part.result), `${transition.label} without ${path}: ${part.result}`);
        assert.ok(part.blocked.some((item) => item.message.includes(`${transition.label}: `) && item.message.includes(path)), `${transition.label} without ${path}: ${JSON.stringify(part.blocked)}`);
        assert.deepEqual(part.accepted, [], `${transition.label} without ${path}: a decision applied`);
      }
      checked += 1;
    }
  }
  assert.ok(checked > 800, `only ${checked} observations`);
});

test("every observation a transition's case needs is judged: a wrong value fails its part, which then takes no decision", () => {
  const base = syntheticRun();
  let checked = 0;
  for (const transition of prescribedTransitions()) {
    for (const path of observedPaths(transition)) {
      const original = valueAt(recordsOf(base, transition)[0], path);
      for (const wrong of wrongValues(original)) {
        const run = structuredClone(base);
        for (const record of recordsOf(run, transition)) change(record, path, (holder, key) => (holder[key] = wrong));
        for (const finalAcceptance of MODES) {
          const part = partOf(settle(run, finalAcceptance), transition.part);
          assert.equal(part.result, "failed", `${transition.label} with ${path} ${JSON.stringify(original)} -> ${JSON.stringify(wrong)}: ${part.result}`);
          assert.deepEqual(part.accepted, [], `${transition.label} with ${path} altered: a decision applied`);
        }
        checked += 1;
      }
    }
  }
  assert.ok(checked > 800, `only ${checked} wrong values`);
});

test("every document's path and each Desktop's own record of it identify it: a deleted path blocks, another Desktop's document fails", () => {
  const base = syntheticRun();
  for (const row of base.loads.filter((item) => item.part !== "setup")) {
    const at = rowIndex(base, row.desktop, row.step);
    let run = structuredClone(base);
    delete run.loads[at].path;
    assert.equal(partOf(settle(run), row.part).result, "blocked", `${row.desktop} ${row.step} without its path`);
    run = structuredClone(base);
    run.loads[at].path = "/#/another/thread";
    assert.equal(partOf(settle(run), row.part).result, "failed", `${row.desktop} ${row.step} with another path`);
    // The Desktop's own record of this document moved to the other Desktop's record.
    run = structuredClone(base);
    const other = row.desktop === "older" ? "newer" : "older";
    const event = eventOfRow(run, row.desktop, row.step);
    run.documentEvents[row.desktop].splice(run.documentEvents[row.desktop].indexOf(event), 1);
    run.documentEvents[other].push(event);
    assert.equal(partOf(settle(run), row.part).result, "failed", `${row.desktop} ${row.step} recorded by the other Desktop`);
  }
});

test("every prescribed start and end state is required and judged", () => {
  const base = syntheticRun();
  for (const state of prescribedStates()) {
    const holders = (run) => (state.trial ? [trialOf(run, "cross-version-promotion", state.trial)[state.field], ...(state.field === "rollbackEndState" ? [trialOf(run, "cross-version-rollback", state.trial).endState] : [])] : [partOf(run, state.part)[state.field]]);
    for (const [side, expected] of Object.entries(state.expect)) {
      for (const key of Object.keys(expected)) {
        let run = structuredClone(base);
        holders(run).forEach((value) => delete value[side][key]);
        assert.equal(partOf(settle(run), state.part).result, "blocked", `${state.label} without the ${side} Desktop's ${key}`);
        run = structuredClone(base);
        holders(run).forEach((value) => (value[side][key] = wrongValues(value[side][key])[0]));
        assert.equal(partOf(settle(run), state.part).result, "failed", `${state.label} with a wrong ${side} ${key}`);
      }
    }
  }
});

test("the releases, the Desktops' versions and update state, and the staging service are required and judged", () => {
  const facts = {
    setup: ["staging.origin", "staging.fingerprint", "staging.build", "desktops.older.release", "desktops.newer.update.currentVersion", "desktops.older.update.enabled", "desktops.newer.update.status"],
    provenance: ["known-good.desktop", "known-good.releaseInput.version", "candidate.build.listingSha256", "candidate.upstreamCi.status", "known-good.image.labels.dev\\.kiroshi\\.release\\.version", "candidate.image.labels.dev\\.kiroshi\\.server\\.sha256", "known-good.downloads.0.sha256"],
  };
  const base = syntheticRun();
  const holder = (run, name) => (name === "setup" ? partOf(run, "setup") : run.provenance.releases);
  // A path's steps, with an escaped dot inside a label's name.
  const at = (value, path, apply) => {
    const keys = path.split(/(?<!\\)\./u).map((key) => key.replaceAll("\\.", "."));
    const last = keys.pop();
    apply(keys.reduce((item, key) => item[key], value), last);
  };
  for (const [name, paths] of Object.entries(facts)) {
    for (const path of paths) {
      let run = structuredClone(base);
      at(holder(run, name), path, (item, key) => delete item[key]);
      assert.ok(["blocked", "failed"].includes(partOf(settle(run), name).result), `${name} without ${path}`);
      run = structuredClone(base);
      at(holder(run, name), path, (item, key) => (item[key] = wrongValues(item[key])[0]));
      // The origin and fingerprint are judged where each Desktop saved them, in the later parts.
      assert.ok(["blocked", "failed"].includes(summarize(settle(run)).result), `${name} with a wrong ${path}`);
    }
  }
  let run = structuredClone(base);
  partOf(run, "setup").staging.publishedPorts = { "8443/tcp": [{ HostPort: "8443" }] };
  assert.equal(partOf(settle(run), "setup").result, "failed", "a staging service that publishes a port");
  run = structuredClone(base);
  run.provenance.releases.candidate.releaseInput.version = "0.1.15";
  assert.equal(partOf(settle(run), "provenance").result, "failed", "a candidate release older than the known-good build's");
});

/** Every saved verdict and summary in a run: each record's gates, pass, summary and saved counts. */
const VERDICT_KEYS = ["gates", "passed", "summary", "inOrder", "documentsLoaded", "documentsBeforeRelease", "expectedDocuments", "untouched", "workKept", "pageProblems", "sameDocument", "noListenerMs", "secondIntervalMs", "documents", "watchAcceptedAt"];
const stripVerdicts = (value) => {
  if (Array.isArray(value)) value.forEach(stripVerdicts);
  else if (value && typeof value === "object") for (const key of Object.keys(value)) VERDICT_KEYS.includes(key) ? delete value[key] : stripVerdicts(value[key]);
};

test("the live run's verdicts and summaries only cross-check the observations: without them the run still settles, and one that contradicts them fails", () => {
  const stripped = syntheticRun();
  for (const name of CROSS_PART_NAMES) {
    const part = partOf(stripped, name);
    for (const key of ["selection", "restore", "handover", "trials", "selections"]) stripVerdicts(part[key]);
  }
  for (const finalAcceptance of MODES) {
    const run = settle(stripped, finalAcceptance);
    assert.equal(summarize(run).result, "passed", JSON.stringify(run.parts.map((part) => [part.part, part.violations, part.blocked])));
    assert.equal(partOf(run, "cross-version-promotion").accepted.length, 7);
    assert.equal(partOf(run, "cross-version-rollback").accepted.length, 6);
  }
  // Each gate the live run saved as failed fails its part, in every record.
  const base = syntheticRun();
  for (const transition of prescribedTransitions()) {
    for (const gate of Object.keys(recordsOf(base, transition)[0].gates)) {
      const run = structuredClone(base);
      for (const record of recordsOf(run, transition)) record.gates[gate] = false;
      assert.equal(partOf(settle(run), transition.part).result, "failed", `${transition.label} with its ${gate} check failed`);
    }
  }
  const contradictions = {
    "a summary's probe in another interval": (run) => (trialOf(run, "cross-version-promotion", "reload-2").promotion.summary.probe.interval = 1),
    "a summary's work kept though it was lost": (run) => (trialOf(run, "cross-version-promotion", "navigate-1").promotion.summary.work = false),
    "a saved document count": (run) => (trialOf(run, "cross-version-promotion", "reload-1").promotion.desktops.older.documentsBeforeRelease = 0),
    "a saved work verdict": (run) => (trialOf(run, "cross-version-promotion", "navigate-1").promotion.desktops.newer.workKept.items.draft = "fail"),
    "a saved untouched verdict": (run) => (trialOf(run, "cross-version-promotion", "navigate-1").promotion.desktops.newer.untouched = false),
    "a saved navigation verdict": (run) => (trialOf(run, "cross-version-promotion", "navigate-2").promotion.probe.sameDocument = false),
    "a saved order": (run) => variantRollbacks(run).forEach((record) => (record.chronology.inOrder = false)),
    "a saved interval length": (run) => (trialOf(run, "cross-version-promotion", "navigate-1").promotion.noListenerMs += 5000),
  };
  for (const [name, alter] of Object.entries(contradictions)) {
    const run = syntheticRun();
    alter(run);
    assert.equal(summarize(settle(run)).result, "failed", name);
  }
});

test("each transition happens inside its part, after the one before it", () => {
  let run = syntheticRun();
  const first = trialOf(run, "cross-version-promotion", "navigate-2").olderRestore;
  first.checkpoint.atMs = trialOf(run, "cross-version-promotion", "navigate-2").newerReturn.watchEvidence.fromMs + 5;
  assert.match(partOf(settle(run), "cross-version-promotion").violations.map((item) => item.message).join("\n"), /began before navigate-2: the older Desktop's Restore Bundled Frontend ended/u);
  run = syntheticRun();
  partOf(run, "cross-version-rollback").handover.watchEvidence.toMs += 1e6;
  assert.match(partOf(settle(run), "cross-version-rollback").violations.map((item) => item.message).join("\n"), /the end-state restart: it lies outside the cross-version-rollback part/u);
});

// ---- Each rule on its own ----
//
// Several rules can catch the same alteration, so a test that only expects the run not to pass
// cannot show that each rule works. Each alteration below is aimed at one rule and expects that
// rule's own finding.
const promotionOf = (run, key) => trialOf(run, "cross-version-promotion", key).promotion;
const bothCopies = (run, key, field) => ["cross-version-promotion", "cross-version-rollback"].map((name) => trialOf(run, name, key)[field]);
const eventIn = (run, desktop, ms) => run.documentEvents[desktop].push({ ms, at: new Date(ms).toISOString(), path: ROUTES[desktop] });
const setMoment = (record, key, ms) => {
  record.timelineMs[key] = ms;
  record.timeline[TIMELINE[key]] = new Date(ms).toISOString();
};
const RULES = [
  ["the rollback part's copy differs", (run) => (trialOf(run, "cross-version-rollback", "variant").rollback.statusAfter.open = 1), "cross-version-rollback", /trial variant: its rollback differs from the one cross-version-promotion recorded/u],
  ["the rollback part's end state differs", (run) => (trialOf(run, "cross-version-rollback", "navigate-1").endState.newer.saved = STAGING), "cross-version-rollback", /trial navigate-1: its endState differs/u],
  ["a duplicate row", CONTROLS["duplicate-row"], "version-mismatch", /2 rows for the newer Desktop's selection document/u],
  ["a Reload probe's row that is not the unavailable page", (run) => (rowOf(run, "older", "reload-1: reload probe").unavailable = false), "cross-version-promotion", /reload-1: reload probe document was not Desktop's unavailable page/u],
  ["an untagged row", (run) => delete rowOf(run, "newer", "restore").step, "version-mismatch", /each of the newer Desktop's 1 untagged rows/u],
  ["a row of a step the case does not prescribe", (run) => (rowOf(run, "newer", "restore").step = "another step"), "version-mismatch", /a newer Desktop row the case does not prescribe here/u],
  ["rows out of order", (run) => {
    const [promoted, restored] = [rowOf(run, "older", "navigate-1: promotion"), rowOf(run, "older", "navigate-1: older restores")];
    [promoted.step, restored.step] = [restored.step, promoted.step];
  }, "cross-version-promotion", /the older Desktop's documents are not in the prescribed order/u],
  ["a record's row of another kind", (run) => (partOf(run, "version-mismatch").selection.load.kind = "kiroshi"), "version-mismatch", /a record refers to document row 3, which is another document/u],
  ["a record that refers to another document", (run) => (partOf(run, "version-mismatch").restore.load = structuredClone(rowOf(run, "newer", "selection"))), "version-mismatch", /Restore Bundled Frontend: .*its record does not refer to the newer Desktop's restore row/u],
  ["a part without its end", (run) => delete partOf(run, "cross-version-promotion").finishedAt, "cross-version-promotion", /the cross-version-promotion part's start and end/u],
  ["no record of a Desktop's documents", (run) => delete run.documentEvents.older, "cross-version-promotion", /the older Desktop's own record of the documents it loaded/u],
  ["a document no row records", CONTROLS["unrecorded-document"], "version-mismatch", /the newer Desktop loaded 3 documents in version-mismatch and the case prescribes 2/u],
  ["a document before any of the Desktop's rows", (run) => eventIn(run, "older", Date.parse(partOf(run, "version-mismatch").startedAt) + 1), "version-mismatch", /the older Desktop loaded a document at .* that none of its rows in version-mismatch began/u],
  ["a document between parts", (run) => eventIn(run, "newer", Date.parse(partOf(run, "version-mismatch").finishedAt) + 50), "cross-version-promotion", /the newer Desktop loaded a document at .*, outside every part/u],
  ["a record saved as failed", (run) => (partOf(run, "version-mismatch").selection.passed = false), "version-mismatch", /the live run recorded it as failed/u],
  ["a check saved as failed", (run) => (partOf(run, "version-mismatch").restore.gates.work = false), "version-mismatch", /the live run recorded failed checks: work/u],
  ["a restore whose document began before it", (run) => (partOf(run, "version-mismatch").restore.checkpoint.fromMs = rowOf(run, "newer", "restore").timeOrigin + 1), "version-mismatch", /its bundled document began outside the restore/u],
  ["moments out of order", (run) => setMoment(promotionOf(run, "navigate-1"), "answering", promotionOf(run, "navigate-1").timelineMs.listening - 1), "cross-version-promotion", /replacement answering came before replacement listening/u],
  ["a window that ends before the release", (run) => (promotionOf(run, "variant").watchEvidence.toMs = promotionOf(run, "variant").timelineMs.released - 1), "cross-version-promotion", /its watch window ends before the release/u],
  ["a chronology with another release", (run) => (promotionOf(run, "navigate-2").chronology.releasedAt = new Date(0).toISOString()), "cross-version-promotion", /its chronology gives the release at 1970/u],
  ["a summary with another interval length", (run) => (promotionOf(run, "navigate-1").summary.noListenerMs += 1), "cross-version-promotion", /its summary saved noListenerMs/u],
  ["a saved interval length", (run) => (promotionOf(run, "navigate-1").secondIntervalMs += 1), "cross-version-promotion", /it saved secondIntervalMs/u],
  ["saved page problems", (run) => (promotionOf(run, "navigate-1").desktops.older.pageProblems = ["another problem"]), "cross-version-promotion", /older: it saved the page's problems/u],
  ["a second document after the release", (run) => eventIn(run, "older", promotionOf(run, "navigate-1").desktops.older.load.timeOrigin + 60), "cross-version-promotion", /older: its own record shows 2 documents from the old process's stop to the end, not 1/u],
  ["a document before the release", (run) => eventIn(run, "older", promotionOf(run, "navigate-1").timelineMs.stopped + 1), "cross-version-promotion", /older: its own record shows 1 documents before the release, not 0/u],
  ["a saved out-of-order landing", (run) => (promotionOf(run, "navigate-1").desktops.older.inOrder = false), "cross-version-promotion", /older: the live run found its release, watch and document out of order/u],
  ["an idle Desktop's document changed", (run) => Object.assign(promotionOf(run, "navigate-1").desktops.newer, { after: { ...promotionOf(run, "navigate-1").desktops.newer.after, marker: "another" }, untouched: false }), "cross-version-promotion", /newer: its document changed though it has no watcher/u],
  ["an idle Desktop's new document", (run) => eventIn(run, "newer", promotionOf(run, "navigate-1").timelineMs.released + 1), "cross-version-promotion", /newer: its own record shows 1 documents though it has no watcher/u],
  ["a saved order", (run) => (promotionOf(run, "navigate-1").chronology.inOrder = false), "cross-version-promotion", /the live run found its order to be false/u],
  ["a probe where none is prescribed", (run) => bothCopies(run, "navigate-1", "rollback").forEach((record) => (record.probe = structuredClone(promotionOf(run, "navigate-1").probe))), "cross-version-rollback", /it recorded a navigate probe, which the case does not prescribe here/u],
  ["an interval where no probe is prescribed", (run) => bothCopies(run, "navigate-1", "rollback").forEach((record) => (record.interval = 2)), "cross-version-rollback", /it recorded interval 2, though no probe is prescribed here/u],
  ["a navigation that left its document", (run) => Object.assign(promotionOf(run, "navigate-1").probe, { after: { ...promotionOf(run, "navigate-1").probe.after, marker: "another" }, sameDocument: false }), "cross-version-promotion", /its navigation left the document it began in/u],
  ["a document during a navigation", (run) => eventIn(run, "older", promotionOf(run, "navigate-1").probe.startedMs + 1), "cross-version-promotion", /the older Desktop's own record shows 1 documents during its navigation/u],
  ["a saved same-document verdict", (run) => (promotionOf(run, "navigate-1").probe.sameDocument = false), "cross-version-promotion", /it saved sameDocument false/u],
  ["a navigation in a document no row shows", (run) => {
    const probe = promotionOf(run, "navigate-2").probe;
    probe.before.timeOrigin += 1;
    probe.after.timeOrigin += 1;
  }, "cross-version-promotion", /its navigation began in a document none of the older Desktop's rows shows/u],
  ["a Reload probe without the unavailable page", (run) => (promotionOf(run, "reload-1").probe.intermediate.unavailable = false), "cross-version-promotion", /its Reload probe did not record Desktop's unavailable page/u],
  ["a Reload probe whose document began before it", (run) => (promotionOf(run, "reload-2").probe.startedMs = rowOf(run, "older", "reload-2: reload probe").timeOrigin + 1), "cross-version-promotion", /its Reload probe's document began at .*, outside the probe/u],
  ["a Reload probe's document with another title", (run) => (rowOf(run, "older", "reload-2: reload probe").title = "Kiroshi"), "cross-version-promotion", /its Reload probe's document is titled "Kiroshi"/u],
  ["a Reload probe's document loaded after it", (run) => (promotionOf(run, "reload-1").probe.endedMs = rowOf(run, "older", "reload-1: reload probe").timeOrigin + 49), "cross-version-promotion", /its Reload probe's document loaded at .*, outside the probe/u],
  ["a summary with other checks", (run) => (promotionOf(run, "navigate-1").summary.gates = { ...promotionOf(run, "navigate-1").gates, extra: true }), "cross-version-promotion", /its summary's checks are not its record's/u],
  ["a summary with another chronology", (run) => (promotionOf(run, "navigate-1").summary.chronology = { ...promotionOf(run, "navigate-1").chronology, watchAcceptedAt: "another" }), "cross-version-promotion", /its summary's chronology is not its record's/u],
  ["a choice that ends before it begins", (run) => (partOf(run, "version-mismatch").selection.watchEvidence.toMs = partOf(run, "version-mismatch").selection.watchEvidence.fromMs - 1), "version-mismatch", /the newer Desktop's first selection: it ended before it began/u],
  ["a handover without a Desktop's documents", (run) => delete run.documentEvents.newer, "version-mismatch", /the restart no Desktop follows: the newer Desktop's own record of its documents/u],
  ["a handover without its follower's row", (run) => run.loads.splice(rowIndex(run, "older", "end restart"), 1), "cross-version-rollback", /the end-state restart: the timed older document its watch must precede/u],
  ["a document outside its choice", (run) => (partOf(run, "version-mismatch").selection.watchEvidence.toMs = rowOf(run, "newer", "selection").timeOrigin - 1), "version-mismatch", /newer: its document began outside the transition's window/u],
  ["a third Desktop", (run) => (partOf(run, "version-mismatch").selection.watchEvidence.desktops.third = structuredClone(partOf(run, "version-mismatch").selection.watchEvidence.desktops.older)), "version-mismatch", /the saved record names Desktops the case does not have: third/u],
  ["a missing start state", (run) => delete trialOf(run, "cross-version-promotion", "navigate-2").start, "cross-version-promotion", /navigate-2: the start/u],
  ["a start on another build", (run) => (trialOf(run, "cross-version-promotion", "navigate-2").start.served = "candidate"), "cross-version-promotion", /navigate-2: the start: the service served "candidate", not the known-good build/u],
  // Round 4: the work each Desktop holds, by what it showed before anything navigated.
  ["the final restart's newer draft lost (the reviewer's control)", (run) => (partOf(run, "cross-version-rollback").handover.desktops.newer.work.draft = "fail: composer was empty"), "cross-version-rollback", /the end-state restart: .*newer: work .*composer was empty/u],
  ["the final restart's newer turn stopped", (run) => (partOf(run, "cross-version-rollback").handover.desktops.newer.work.turn = "fail: completed"), "cross-version-rollback", /the end-state restart: .*newer: work .*fail: completed/u],
  ["recreated work at the final restart", (run) => {
    const part = partOf(run, "cross-version-rollback");
    part.work.newer = "/#/project/newer-recreated";
    Object.assign(part.handover.desktops.newer, { workRoute: part.work.newer, routeBefore: part.work.newer });
  }, "cross-version-rollback", /the end-state restart: .*newer: it checked the work at \/#\/project\/newer-recreated, not the variant trial's work it carries/u],
  ["the final restart without the variant's work", (run) => delete trialOf(run, "cross-version-promotion", "variant").work, "cross-version-rollback", /the end-state restart: .*the route of the newer Desktop's work from the variant trial/u],
  ["a route lost before a handover", (run) => (promotionOf(run, "navigate-1").desktops.older.routeBefore = "/#/settings/tools"), "cross-version-promotion", /navigate-1: .*older: it showed \/#\/settings\/tools as the handover began, not its work's route/u],
  ["an idle Desktop's route lost before a handover", (run) => (partOf(run, "cross-version-rollback").handover.desktops.newer.routeBefore = "/#/draft/another"), "cross-version-rollback", /the end-state restart: .*newer: it showed \/#\/draft\/another as the handover began/u],
  ["another trial's work in a handover", (run) => Object.assign(promotionOf(run, "navigate-2").desktops.newer, { workRoute: "/#/project/newer-navigate-1", routeBefore: "/#/project/newer-navigate-1" }), "cross-version-promotion", /navigate-2: .*newer: it checked the work at \/#\/project\/newer-navigate-1, not the work its trial or part built/u],
  ["another trial's work in a choice", (run) => (trialOf(run, "cross-version-promotion", "navigate-2").newerReturn.workRoute = "/#/project/newer-navigate-1"), "cross-version-promotion", /navigate-2: the newer Desktop chooses the service: newer: it checked the work at/u],
  ["other work in a restore", (run) => (partOf(run, "version-mismatch").restore.workRoute = "/#/project/another"), "version-mismatch", /Restore Bundled Frontend: newer: it checked the work at \/#\/project\/another/u],
  ["a part without the work it built", (run) => delete partOf(run, "version-mismatch").work, "version-mismatch", /the route of the newer Desktop's work its trial or part built/u],
  ["lost work beside missing proof at the final restart", (run) => {
    const desk = partOf(run, "cross-version-rollback").handover.desktops.newer;
    delete desk.routeBefore;
    desk.work.draft = "fail: composer was empty";
  }, "cross-version-rollback", /the end-state restart: newer: work observed lost: draft "fail: composer was empty"/u],
  ["lost work beside missing proof at a Restore", (run) => bothCopies(run, "variant", "newerRestore").forEach((record) => {
    delete record.workRoute;
    record.work.approval = "fail: approval was lost";
  }), "cross-version-rollback", /variant: the newer Desktop's Restore Bundled Frontend: newer: work observed lost: approval/u],
  // The boundaries of each interval, exactly.
  ["a first-interval probe before the old process ended", (run) => (promotionOf(run, "navigate-1").probe.startedMs = promotionOf(run, "navigate-1").timelineMs.ended - 1), "cross-version-promotion", /navigate-1: .*outside interval 1/u],
  ["a first-interval probe after the replacement listened", (run) => (promotionOf(run, "reload-1").probe.endedMs = promotionOf(run, "reload-1").timelineMs.listening + 1), "cross-version-promotion", /reload-1: .*outside interval 1/u],
  ["a second-interval probe before the replacement answered", (run) => (promotionOf(run, "navigate-2").probe.startedMs = promotionOf(run, "navigate-2").timelineMs.answering - 1), "cross-version-promotion", /navigate-2: .*outside interval 2/u],
  ["a second-interval probe after the release", (run) => (promotionOf(run, "reload-2").probe.endedMs = promotionOf(run, "reload-2").timelineMs.released + 1), "cross-version-promotion", /reload-2: .*outside interval 2/u],
];

test("each rule finds the alteration aimed at it, in both modes, and the part takes no decision", () => {
  for (const [name, alter, partName, message] of RULES) {
    for (const finalAcceptance of MODES) {
      const run = syntheticRun();
      alter(run);
      const part = partOf(settle(run, finalAcceptance), partName);
      assert.ok(["failed", "blocked"].includes(part.result), `${name}: ${part.result}`);
      if (/^lost work/u.test(name)) assert.equal(part.result, "failed", `${name}: lost work fails even beside missing proof`);
      assert.match([...part.violations, ...part.blocked].map((item) => item.message).join("\n"), message, `${name}: ${JSON.stringify([...part.violations, ...part.blocked].map((item) => item.message))}`);
      assert.deepEqual(part.accepted, [], `${name}: a decision applied`);
    }
  }
});

test("a required observation recorded as null is missing", () => {
  const base = syntheticRun();
  for (const transition of prescribedTransitions()) {
    for (const path of observationsOf(transition).filter((item) => !item.endsWith("?"))) {
      const run = structuredClone(base);
      for (const record of recordsOf(run, transition)) change(record, path, (holder, key) => (holder[key] = null));
      const part = partOf(settle(run), transition.part);
      assert.ok(part.blocked.some((item) => item.message.includes(`${transition.label}: `) && item.message.includes(path)), `${transition.label} with ${path} null: ${part.result}`);
      assert.deepEqual(part.accepted, []);
    }
  }
});

// What each kind of transition must hold, written out here rather than read from the rules, so a rule
// that stops requiring an observation fails this test.
const CHOICE = ["served", "kind", "picker.dialog.decision", "fingerprintPrompt", "savedFingerprint", "serviceFingerprint", "savedServer", "servedBuild", "load.index", "load.timeOrigin", "load.desktop", "watchEvidence.fromMs", "watchEvidence.toMs", "watchEvidence.service.accepted", "watchEvidence.service.open"];
// The work a record checked, by its route, and for a handover the route each Desktop showed first.
const WORKED = (prefix = "") => [`${prefix}workRoute`];
const HELD = (side) => [`desktops.${side}.workRoute`, `desktops.${side}.routeBefore`];
const PAGE = (prefix) => ["builtFor", "installed", "action", "stockApp", "extensionRuntime"].map((key) => `${prefix}.${key}`);
const WORK_OF = (prefix, items = ["route", "draft", "turn", "approval", "terminalCommand"]) => items.map((key) => `${prefix}.${key}`);
const ON_MISMATCH = ["route", "turn", "approval", "terminalCommand"];
const HANDOVER = ["served", "replacementReady.build", "replacementReady.fingerprint", "timelineMs.stopped", "timelineMs.ended", "timelineMs.listening", "timelineMs.answering", "timelineMs.released", "timeline.old process stopped", "timeline.old process ended", "timeline.replacement listening", "timeline.replacement answering", "timeline.watch released", "statusAfter.open", "statusAfter.held", "statusAfter.holding", "statusAfter.stalled", "watchEvidence.fromMs", "watchEvidence.toMs", "watchEvidence.service.accepted", "watchEvidence.service.open", "chronology.releasedAt"];
const IDLE = (side) => [`desktops.${side}.landing`, `desktops.${side}.customFrontend`, `desktops.${side}.saved?`, `desktops.${side}.before.timeOrigin`, `desktops.${side}.before.marker`, `desktops.${side}.after.timeOrigin`, `desktops.${side}.after.marker`, `desktops.${side}.after.unavailable`];
const FOLLOWER = (side) => [`desktops.${side}.landing`, `desktops.${side}.servedBuild`, `desktops.${side}.reloadProbe`, `desktops.${side}.load.index`, `desktops.${side}.load.timeOrigin`, `desktops.${side}.load.desktop`];
const PROBE = ["interval", "probe.probe", "probe.interval", "probe.desktop", "probe.action", "probe.startedMs", "probe.endedMs"];
const REQUIRED = {
  "the newer Desktop's first selection": [...CHOICE, ...PAGE("page"), ...WORKED(), ...WORK_OF("work", ON_MISMATCH)],
  "navigate-1: the older Desktop's first selection": [...CHOICE, "retention"],
  "navigate-2: the older Desktop chooses the service": [...CHOICE, "retention", ...WORKED(), ...WORK_OF("work")],
  "the newer Desktop's Restore Bundled Frontend": [...PAGE("pageBefore"), "saved?", "customFrontend", "load.index", "load.timeOrigin", "load.desktop", ...WORKED(), ...WORK_OF("work"), "checkpoint.fromMs", "checkpoint.atMs", "checkpoint.serviceOpen"],
  "variant: the newer Desktop's Restore Bundled Frontend": [...PAGE("pageBefore"), "saved?", "customFrontend", "load.index", "load.timeOrigin", "load.desktop", ...WORKED(), ...WORK_OF("work"), "checkpoint.fromMs", "checkpoint.atMs", "checkpoint.serviceOpen"],
  "the restart no Desktop follows": [...HANDOVER, ...IDLE("older"), ...IDLE("newer"), ...HELD("newer"), ...WORK_OF("desktops.newer.work")],
  "cross-version promotion, navigate-1": [...HANDOVER, ...FOLLOWER("older"), ...HELD("older"), ...PAGE("desktops.older.page"), ...WORK_OF("desktops.older.work", ON_MISMATCH), ...IDLE("newer"), ...HELD("newer"), ...WORK_OF("desktops.newer.work"), ...PROBE, "probe.target", "probe.view.ok", "probe.unavailable", "probe.before.timeOrigin", "probe.before.marker", "probe.after.timeOrigin", "probe.after.marker", "probe.after.unavailable"],
  "cross-version promotion, reload-2": [...HANDOVER, ...FOLLOWER("older"), ...HELD("older"), ...PAGE("desktops.older.page"), ...WORK_OF("desktops.older.work", ON_MISMATCH), ...IDLE("newer"), ...HELD("newer"), ...WORK_OF("desktops.newer.work"), ...PROBE, "probe.intermediate.unavailable", "probe.intermediate.timeOrigin", "probe.intermediate.load.index", "probe.intermediate.load.timeOrigin", "probe.intermediate.load.desktop"],
  "cross-version rollback after variant": [...HANDOVER, ...FOLLOWER("older"), ...HELD("older"), ...WORK_OF("desktops.older.work"), ...FOLLOWER("newer"), ...HELD("newer"), ...PAGE("desktops.newer.page"), ...WORK_OF("desktops.newer.work", ON_MISMATCH)],
  // The final restart checks the newer Desktop's work as well: the variant's, which it still holds.
  "the end-state restart": [...HANDOVER, ...FOLLOWER("older"), ...HELD("older"), ...WORK_OF("desktops.older.work"), ...IDLE("newer"), ...HELD("newer"), ...WORK_OF("desktops.newer.work")],
};

test("each kind of transition requires the observations its case needs, as written out here", () => {
  const transitions = prescribedTransitions();
  for (const [label, expected] of Object.entries(REQUIRED)) {
    const transition = transitions.find((item) => item.label === label);
    assert.ok(transition, label);
    assert.deepEqual([...observationsOf(transition)].sort(), [...expected].sort(), label);
  }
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
