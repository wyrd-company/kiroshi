import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { assess } from "./decisions.mjs";
import { summarize } from "./summary.mjs";
import { fingerprintOf, landingInOrder, MISMATCH_WORK, mismatchProblems, workItems } from "./transitions.mjs";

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
