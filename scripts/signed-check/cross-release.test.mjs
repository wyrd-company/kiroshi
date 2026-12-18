import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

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
// A run as cross-release.mjs records it: each transition's watch evidence per Desktop, a checkpoint
// after each Restore Bundled Frontend, every new document timed and each Desktop's documents counted.
// Each Desktop "follows" (accepts its own watch before its document and holds it), is "idle" (no
// watch) or "holds" a watch it accepted earlier.
const evidence = (sides) => {
  const desktops = Object.fromEntries(Object.entries(sides).map(([side, state]) => [side, state === "follows" ? { follows: true, documentMs: 200, expectedHeld: 1, restoredAtMs: null, accepted: [{ startMs: 100, headersMs: 120 }], requested: 2, held: 1, lingering: 0 } : { follows: false, documentMs: null, expectedHeld: state === "holds" ? 1 : 0, restoredAtMs: null, accepted: [], requested: 0, held: state === "holds" ? 1 : 0, lingering: 0 }]));
  const values = Object.values(desktops);
  return { fromMs: 0, toMs: 3000, service: { accepted: values.reduce((sum, desk) => sum + desk.accepted.length, 0), open: values.reduce((sum, desk) => sum + desk.held, 0) }, desktops };
};
const checkpoint = (older, newer) => ({ label: "after restore", side: "newer", fromMs: 0, atMs: 1, expected: { older, newer }, held: { older, newer }, lingering: { older: 0, newer: 0 }, requested: { older: 0, newer: 0 }, serviceOpen: older + newer, quiet: { untilMs: 50, requested: 0 } });
// A handover record with every gate held and the order shown.
const handover = (sides, { probe = null, interval = null } = {}) => ({
  label: "handover",
  interval,
  probe: probe ? { probe, interval, ...(probe === "reload" ? { intermediate: { unavailable: true, load: { usable: true, domReadyMs: 210, visibleMs: 300 } } } : { sameDocument: true, unavailable: false, view: { ok: true } }) } : null,
  gates: { watchAccepted: true, order: true, landed: true, documents: true, work: true, ownWatch: true },
  chronology: { inOrder: true },
  summary: { probe: probe ? { probe, interval, unavailable: probe === "reload" } : null },
  watchEvidence: evidence(sides),
});
const trial = (probe, interval) => {
  const variant = probe === null;
  return {
    probe,
    interval,
    variant,
    label: variant ? "variant" : `${probe} in interval ${interval}`,
    promotion: handover({ older: "follows", newer: "idle" }, { probe, interval }),
    olderRestore: variant ? undefined : { checkpoint: checkpoint(0, 0) },
    newerReturn: { trigger: "the newer Desktop's user chooses the service again", watchEvidence: evidence({ newer: "follows", older: variant ? "holds" : "idle" }) },
    rollback: handover(variant ? { newer: "follows", older: "follows" } : { newer: "follows", older: "idle" }),
    newerRestore: { checkpoint: checkpoint(variant ? 1 : 0, 0) },
    olderReturn: variant ? undefined : { trigger: "the older Desktop's user chooses the service again", watchEvidence: evidence({ older: "follows", newer: "idle" }) },
  };
};
const timed = (part, desktop, kind, trigger) => ({ part, desktop, kind, trigger, usable: true, domReadyMs: 240, visibleMs: 330 });
const counts = (older, newer) => ({ older: { loaded: older, recorded: older }, newer: { loaded: newer, recorded: newer } });
const crossRun = (trials = [trial("navigate", 1), trial("navigate", 2), trial("reload", 1), trial("reload", 2), trial(null, null)]) => ({
  kind: "kiroshi-signed-cross-release-check",
  loads: [timed("setup", "older", "bundled", "older: Desktop start"), timed("setup", "newer", "bundled", "newer: Desktop start"), timed("cross-version-promotion", "older", "mismatch", "older: promotion"), timed("cross-version-promotion", "older", "unavailable", "older: Reload probe")],
  parts: [
    { part: "setup", result: "passed" },
    { part: "version-mismatch", result: "passed", selection: { watchEvidence: evidence({ newer: "follows", older: "idle" }) }, restore: { checkpoint: checkpoint(0, 0) }, handover: { label: "restart", gates: { noWatch: true, idleUntouched: true, ownWatch: true }, watchEvidence: evidence({ older: "idle", newer: "idle" }) }, documentCounts: counts(0, 2) },
    { part: "cross-version-promotion", result: "passed", selections: [{ trigger: "first selection", watchEvidence: evidence({ older: "follows", newer: "idle" }) }], trials, documentCounts: counts(14, 9) },
    { part: "cross-version-rollback", result: "passed", trials: trials.map(({ label, probe, interval, variant, rollback, newerRestore, olderReturn }) => ({ label, probe, interval, variant, rollback, newerRestore, olderReturn })), handover: handover({ older: "follows", newer: "idle" }), documentCounts: counts(1, 0) },
  ],
});
const partOf = (run, name) => run.parts.find((part) => part.part === name);
const keysOf = (items) => items.map((item) => item.key).sort();
const variantOf = (run) => partOf(run, "cross-version-promotion").trials.find((item) => item.variant);

test("a cross-release run with each Desktop's own watch shown settles under the recorded decisions; version-mismatch needs none", () => {
  const run = assess(crossRun());
  assert.deepEqual(run.parts.map((part) => `${part.part} ${part.result}`), ["setup passed", "version-mismatch passed", "cross-version-promotion passed", "cross-version-rollback passed"]);
  assert.deepEqual(partOf(run, "version-mismatch").accepted, []);
  const promotion = partOf(run, "cross-version-promotion");
  assert.deepEqual(keysOf(promotion.accepted), ["handover-reload-before-acceptance", "handover-reload-no-listener", ...Array(5).fill("handover-single-reload")].sort());
  assert.equal(promotion.accepted.find((item) => item.key === "handover-reload-no-listener").decision, "operator-2026-12-15-fresh-document");
  assert.equal(promotion.accepted.find((item) => item.key === "handover-reload-before-acceptance").decision, "operator-2026-12-17-handover");
  assert.deepEqual(keysOf(partOf(run, "cross-version-rollback").accepted), Array(6).fill("handover-single-reload"), "five rollbacks and the end-state restart");
  assert.equal(summarize(run).result, "passed");
});

test("negative controls: a missing, misattributed or late watch, a wrong end state or an untimed document fails before any decision applies", () => {
  const failsWith = (change, name, key) => {
    const run = crossRun();
    change(run);
    const part = partOf(assess(run), name);
    assert.equal(part.result, "failed", `${key}: ${part.result}`);
    assert.ok(keysOf(part.violations).includes(key), `${key}: ${JSON.stringify(part.violations)}`);
    return part;
  };
  // The reviewer's control: the variant's older Desktop is credited with the newer one's watch. Its
  // own watch, accepted after its document, is late, and that rollback gets no decision.
  let part = failsWith((run) => (variantOf(run).rollback.watchEvidence.desktops.older.accepted = [{ startMs: 210, headersMs: 230 }]), "cross-version-rollback", "cross-watch-sequence");
  assert.equal(part.accepted.length, 5, "the late rollback is not accepted; the other four and the end-state restart are");
  // The reviewer's control: the variant ends with one or no open watch instead of two.
  failsWith((run) => (variantOf(run).rollback.watchEvidence.service.open = 1), "cross-version-rollback", "cross-watch-sequence");
  failsWith((run) => (variantOf(run).rollback.watchEvidence.desktops.older.held = 0, variantOf(run).rollback.watchEvidence.service.open = 1), "cross-version-rollback", "cross-watch-sequence");
  // An early document: the older Desktop's mismatch page before its own watch.
  failsWith((run) => (partOf(run, "cross-version-promotion").trials[0].promotion.watchEvidence.desktops.older.documentMs = 110), "cross-version-promotion", "cross-watch-sequence");
  // A misattributed watch: the Desktop without a watcher accepted one during the promotion.
  failsWith((run) => (partOf(run, "cross-version-promotion").trials[1].promotion.watchEvidence.desktops.newer.accepted = [{ startMs: 100, headersMs: 121 }]), "cross-version-promotion", "cross-watch-sequence");
  // A watch that outlived Restore Bundled Frontend, and a reselection that left no watch.
  failsWith((run) => (partOf(run, "cross-version-promotion").trials[2].olderRestore.checkpoint.held.older = 1, partOf(run, "cross-version-promotion").trials[2].olderRestore.checkpoint.serviceOpen = 1), "cross-version-promotion", "cross-watch-state");
  failsWith((run) => (partOf(run, "cross-version-promotion").trials[2].olderRestore.checkpoint.requested.older = 1), "cross-version-promotion", "cross-watch-state");
  failsWith((run) => (partOf(run, "cross-version-promotion").trials[3].newerReturn.watchEvidence.desktops.newer.held = 0), "cross-version-promotion", "cross-watch-sequence");
  failsWith((run) => (partOf(run, "version-mismatch").restore.checkpoint.held.newer = 1), "version-mismatch", "cross-watch-state");
  // Missing visibility, and a document recorded without its times.
  failsWith((run) => (run.loads.find((load) => load.kind === "unavailable").visibleMs = null), "cross-version-promotion", "cross-document-timing");
  failsWith((run) => (partOf(run, "cross-version-rollback").documentCounts.older.loaded = 2), "cross-version-rollback", "cross-document-count");
  // A handover gate that failed still fails.
  failsWith((run) => (partOf(run, "cross-version-promotion").trials[0].promotion.gates.landed = false), "cross-version-promotion", "handover-sequence");
});

test("a run saved without each Desktop's own watch or the documents' times blocks, and no decision applies", () => {
  const run = crossRun();
  for (const part of run.parts) delete part.documentCounts;
  for (const item of [partOf(run, "version-mismatch").selection, partOf(run, "version-mismatch").handover, ...partOf(run, "cross-version-promotion").trials.flatMap((entry) => [entry.promotion, entry.rollback, entry.newerReturn, entry.olderReturn]), partOf(run, "cross-version-rollback").handover]) if (item) delete item.watchEvidence;
  for (const entry of partOf(run, "cross-version-promotion").trials) delete entry.promotion.probe?.intermediate?.load;
  run.loads = run.loads.filter((load) => load.part !== "setup");
  const settled = assess(run);
  assert.deepEqual(settled.parts.map((part) => `${part.part} ${part.result}`), ["setup blocked", "version-mismatch blocked", "cross-version-promotion blocked", "cross-version-rollback blocked"]);
  assert.ok(settled.parts.every((part) => part.accepted.length === 0), "no decision applies without the evidence");
  assert.match(partOf(settled, "cross-version-promotion").blocked[0].message, /reload in interval 1: the Reload probe's unavailable page, timed/u);
  assert.match(partOf(settled, "setup").blocked[0].message, /the older Desktop's first start on its bundled frontend, timed/u);
});

test("the cross-release report names both releases, the accepted upstream CI failure with its reason, the staging service and each sequence", () => {
  const release = (tag, version, desktop, accepted = []) => ({ desktop, releaseInput: { tag, commit: "c".repeat(40), sha256: "d".repeat(64), version }, build: { kind: "kiroshi-build", revision: "e".repeat(40), sameRevision: true, files: 2028, listingSha256: "f".repeat(64) }, downloads: [{ kind: "desktop", name: "T3-Code.AppImage", size: 1, sha256: "a".repeat(64) }], downloadsVerifiedAt: "e".repeat(40), image: { name: "image", id: "sha256:1" }, upstreamCi: { status: accepted.length ? "accepted" : "passed", accepted } });
  const run = assess(crossRun([trial(null, null)]));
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
  partOf(run, "cross-version-promotion").trials[0].sequence = [{ at: "2026-12-17T12:00:00.000Z", desktop: "older", observed: "the candidate build's mismatch page" }];
  const { markdown } = summarize(run);
  assert.match(markdown, /^# Signed cross-release check: passed/u);
  assert.match(markdown, /candidate build, for the newer Desktop: v0\.1\.17-nightly\.20261215\.6275/u);
  assert.match(markdown, /Upstream CI for the release commit: accepted; accepted: Check the update feed \(failure, https:\/\/github\.com\/pingdotgg\/t3code\/actions\/runs\/49561174672\/job\/152608047494\): Accepted for the upgrade rehearsal only/u);
  assert.match(markdown, /Staging service: https:\/\/kiroshi\.lan:8443/u);
  assert.match(markdown, /\| cross-version-promotion variant \|/u, "a trial without a probe is named by its label");
  assert.match(markdown, /### cross-version-promotion, variant\n\n\| Time \| Who \| Observed \|[\s\S]*\| 12:00:00\.000 \| older \| the candidate build's mismatch page \|/u);
  assert.match(markdown, /## Each Desktop's own watches[\s\S]*\| cross-version-promotion \| variant: rollback \| older \| yes \| 120 ms \| 80 ms \| 1, following 1 of 1 \| 2 \/ 2 \| none \|/u, "each Desktop's own watch in the variant's rollback");
  assert.match(markdown, /\| cross-version-promotion \| variant: newer restores \| older, newer \| — \| — \| — \| older 1, following 1 of 1, asked for 0; newer 0, following 0 of 0, asked for 0 \| — \/ 1 \| none \|/u);
});
