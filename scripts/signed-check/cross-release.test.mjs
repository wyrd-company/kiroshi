import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { assess } from "./decisions.mjs";
import { summarize } from "./summary.mjs";
import { checkpointProblems, fingerprintOf, landingInOrder, MISMATCH_WORK, mismatchProblems, untimedLoads, watchesAcceptedIn, watchesHeldAt, watchProblems, watchRequests, workItems } from "./transitions.mjs";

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
    older: { follows: true, documentMs: 1050, expectedHeld: 1, accepted: [{ startMs: 100, headersMs: 120 }], held: 1 },
    newer: { follows: true, documentMs: 125, expectedHeld: 1, accepted: [{ startMs: 101, headersMs: 118 }], held: 1 },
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
  assert.match(broken((e) => (e.desktops.older.held = 0, e.service.open = 1)).join("; "), /older: holds 0 watches afterwards, not 1/u);
  assert.match(broken((e) => (e.service.open = 1)).join("; "), /the service holds 1 open watches and the Desktops 2/u);
  assert.match(broken((e) => (e.service.open = 0)).join("; "), /the service holds 0 open watches/u);
  assert.match(broken((e) => (e.service.accepted = 1)).join("; "), /the service accepted 1 watches and the Desktops 2/u);
  assert.match(broken((e) => (e.desktops.newer.accepted = null)).join("; "), /newer: its network log was not read/u);
  assert.deepEqual(watchProblems(undefined), ["no watch evidence was recorded"]);
});

test("watch checkpoints after restore and reselection require the expected watches on each Desktop and the service", () => {
  const afterRestore = { label: "after restore", atMs: 10, expected: { older: 0, newer: 0 }, held: { older: 0, newer: 0 }, serviceOpen: 0 };
  assert.deepEqual(checkpointProblems(afterRestore), []);
  assert.deepEqual(checkpointProblems({ ...afterRestore, held: { older: 1, newer: 0 }, serviceOpen: 1 }), ["older holds 1 watch, not 0"], "a watch that outlived the restore");
  const afterReselection = { label: "after reselection", atMs: 20, expected: { older: 1, newer: 0 }, held: { older: 1, newer: 0 }, serviceOpen: 1 };
  assert.deepEqual(checkpointProblems(afterReselection), []);
  assert.deepEqual(checkpointProblems({ ...afterReselection, held: { older: 0, newer: 0 } }), ["older holds 0 watches, not 1", "the service holds 1 open watches and the Desktops 0"], "a reselection that left no watch");
  assert.deepEqual(checkpointProblems({ ...afterReselection, held: { older: null, newer: 0 } }), ["older: its network log was not read, so its watches are unknown", "the service holds 1 open watches and the Desktops 0"]);
});

test("every new document needs both its DOM check time and its visible frame time", () => {
  const load = { trigger: "older: Reload probe in interval 1", usable: true, domReadyMs: 210, visibleMs: 300 };
  assert.deepEqual(untimedLoads([load]), []);
  assert.deepEqual(untimedLoads([{ ...load, visibleMs: null }]), ["older: Reload probe in interval 1: no visible frame"], "missing visibility");
  assert.deepEqual(untimedLoads([{ ...load, domReadyMs: null }]), ["older: Reload probe in interval 1: no DOM check time"]);
  assert.deepEqual(untimedLoads([{ ...load, usable: false }]), ["older: Reload probe in interval 1: never shown"]);
});

// A handover record as cross-release.mjs saves it, with every gate held.
const handover = ({ probe = null, interval = null, gates = {}, inOrder = true } = {}) => ({
  label: "promotion",
  interval,
  probe: probe ? { probe, interval, ...(probe === "reload" ? { intermediate: { unavailable: true } } : { sameDocument: true, unavailable: false, view: { ok: true } }) } : null,
  gates: { watchAccepted: true, order: inOrder, landed: true, documents: true, work: true, idleUntouched: true, idleWork: true, ...gates },
  chronology: { inOrder },
  summary: { probe: probe ? { probe, interval, unavailable: probe === "reload" ? true : false } : null },
});
const crossRun = (trials, extra = {}) => ({
  parts: [
    { part: "version-mismatch", result: "passed", handover: { gates: { noWatch: true, idleUntouched: true, idleWork: true }, chronology: { inOrder: false } } },
    { part: "cross-version-promotion", result: "passed", trials },
    { part: "cross-version-rollback", result: "passed", trials: trials.map(({ label, probe, interval, rollback }) => ({ label, probe, interval, rollback })), handover: handover(), ...extra },
  ],
});
const trial = (probe, interval, promotion = handover({ probe, interval })) => ({ probe, interval, label: probe ? `${probe} in interval ${interval}` : "variant", promotion, rollback: handover() });
const partOf = (run, name) => run.parts.find((part) => part.part === name);
const keysOf = (items) => items.map((item) => item.key).sort();

test("ordered cross-release handovers settle under the recorded decisions; version-mismatch needs none", () => {
  const run = assess(crossRun([trial("navigate", 1), trial("navigate", 2), trial("reload", 1), trial("reload", 2), trial(null, null)]));
  assert.equal(partOf(run, "version-mismatch").result, "passed");
  assert.deepEqual(partOf(run, "version-mismatch").accepted, []);
  const promotion = partOf(run, "cross-version-promotion");
  assert.equal(promotion.result, "passed");
  assert.deepEqual(keysOf(promotion.accepted), ["handover-reload-before-acceptance", "handover-reload-no-listener", ...Array(5).fill("handover-single-reload")].sort());
  assert.equal(promotion.accepted.find((item) => item.key === "handover-reload-no-listener").decision, "operator-2026-12-15-fresh-document");
  assert.equal(promotion.accepted.find((item) => item.key === "handover-reload-before-acceptance").decision, "operator-2026-12-17-handover");
  const rollback = partOf(run, "cross-version-rollback");
  assert.equal(rollback.result, "passed");
  assert.deepEqual(keysOf(rollback.accepted), Array(6).fill("handover-single-reload"), "five rollbacks and the end-state restart");
  assert.equal(summarize(run).result, "passed");
});

test("negative controls: a broken gate, an untouched Desktop that changed or an unshown order fails the cross-release part", () => {
  let run = assess(crossRun([trial("reload", 2, handover({ probe: "reload", interval: 2, gates: { idleUntouched: false } }))]));
  assert.equal(partOf(run, "cross-version-promotion").result, "failed", "the Desktop without a watcher reloaded");
  assert.deepEqual(keysOf(partOf(run, "cross-version-promotion").violations), ["handover-sequence"]);
  assert.deepEqual(partOf(run, "cross-version-promotion").accepted, [], "no decision applies once its conditions failed");
  run = assess(crossRun([trial("navigate", 1, handover({ probe: "navigate", interval: 1, gates: { landed: false } }))]));
  assert.equal(partOf(run, "cross-version-promotion").result, "failed", "the older Desktop did not land on the mismatch page");
  const unordered = handover({ probe: "reload", interval: 1 });
  unordered.chronology = { inOrder: false };
  run = assess(crossRun([trial("reload", 1, unordered)]));
  assert.deepEqual(keysOf(partOf(run, "cross-version-promotion").violations), ["handover-chronology"]);
  run = assess(crossRun([trial("navigate", 2)], { handover: handover({ gates: { work: false } }) }));
  assert.equal(partOf(run, "cross-version-rollback").result, "failed", "the end-state restart lost work");
  run = assess(crossRun([{ ...trial("navigate", 2), promotion: null }]));
  assert.deepEqual(keysOf(partOf(run, "cross-version-promotion").blocked), ["handover-chronology"], "a missing record blocks");
});

test("the cross-release report names both releases, the accepted upstream CI failure with its reason, the staging service and each sequence", () => {
  const release = (tag, version, desktop, accepted = []) => ({ desktop, releaseInput: { tag, commit: "c".repeat(40), sha256: "d".repeat(64), version }, build: { kind: "kiroshi-build", revision: "e".repeat(40), sameRevision: true, files: 2028, listingSha256: "f".repeat(64) }, downloads: [{ kind: "desktop", name: "T3-Code.AppImage", size: 1, sha256: "a".repeat(64) }], downloadsVerifiedAt: "e".repeat(40), image: { name: "image", id: "sha256:1" }, upstreamCi: { status: accepted.length ? "accepted" : "passed", accepted } });
  const run = assess(crossRun([trial(null, null)]));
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
});
