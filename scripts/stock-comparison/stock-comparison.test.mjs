// Tests the stock comparison's decisions on synthetic observations, with negative controls, and
// that every change in the change set names the surface it reaches and what compares it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import changeSet from "../../derivation/change-set.mjs";
import { CHANGED_SURFACES, EVIDENCE, surfaceOf } from "./changed-surfaces.mjs";
import { STEPS } from "./scenario.mjs";
import { brandOccurrences, comparable, diagnosticsView, differences, identityAudit, normalizeText, NOTICE, settle, volatileView } from "./verdict.mjs";

const ACTUAL_REVIEW = JSON.parse(readFileSync(new URL("./identity-review.json", import.meta.url), "utf8"));

const REVIEW = { reasons: ["author", "desktop"], contexts: [{ context: "<time> ¦ [T3 Code]", reason: "author" }] };

/** One step as both arms record it; `kiroshi` overrides parts of the Kiroshi arm. */
function step(id, facts, { kiroshi = {}, bundled = {} } = {}) {
  const arm = (overrides, frontend) => ({ frontend, checks: [{ name: "shown", ok: true, observed: "yes" }], facts: structuredClone(facts), identity: [], ...overrides });
  return { id, title: id, surfaces: [], bundled: arm(bundled, "bundled"), kiroshi: arm(kiroshi, "kiroshi") };
}

test("normalizing removes what differs between any two runs", () => {
  const text = "Thread 6aa062be-3d27-4a52-9345-61e6a6bc90a3 at 7:10 PM, Worked for 5.2s on 950ab83fb76e, worktree t3-95573319-2a7ca4a9aa18be04 on t3/95573319, 3 minutes ago";
  assert.equal(normalizeText(text, { hosts: ["950ab83fb76e"] }), "Thread <id> at <time>, Worked for <elapsed> on <local-host>, worktree t3-<worktree> on t3/<worktree>, <ago>");
  assert.equal(normalizeText("Working for 2m 40s"), "Working for <elapsed>");
  // A clock time glued to the word before it, as the snooze menu shows "In 1 hour8:41 PM".
  assert.equal(normalizeText("In 1 hour8:41 PM"), "In 1 hour<time>");
  assert.equal(normalizeText("now\n2m\nSettle"), "<ago>\n<ago>\nSettle");
  // Text that only looks like a number stays.
  assert.equal(normalizeText("12 passed, clamp(12, 0, 10)"), "12 passed, clamp(12, 0, 10)");
});

test("the app's name and Kiroshi's notice row are set aside for parity", () => {
  const bundled = { title: "T3 Code (Beta)", lines: ["Legal", "Open source licenses"], heading: "Welcome to T3 Code" };
  const kiroshi = { title: "Kiroshi (Beta)", lines: ["Legal", "Kiroshi", NOTICE, "Open source licenses"], heading: "Welcome to Kiroshi" };
  assert.deepEqual(differences(comparable(bundled), comparable(kiroshi)), []);
});

test("only the five intentional Rose preset contexts are set aside; factual T3 Chat references stay compared", () => {
  const bundled = {
    lines: ["T3 Code", "T3 Chat", "Grove"],
    controls: [
      "button: Use T3 Chat light mode [pressed=true]",
      "button: Use T3 Chat dark mode [pressed=true]",
      "button: Use T3 Chat theme [pressed=false]",
      "button: Duplicate T3 Chat",
    ],
  };
  const kiroshi = {
    lines: ["Kiroshi", "Rose", "Grove"],
    controls: [
      "button: Use Rose light mode [pressed=true]",
      "button: Use Rose dark mode [pressed=true]",
      "button: Use Rose theme [pressed=false]",
      "button: Duplicate Rose",
    ],
  };
  assert.deepEqual(differences(comparable(bundled), comparable(kiroshi)), []);
  // Negative control: a factual account or service reference to T3 Chat is not masked.
  const factualBundled = { lines: ["Sign in with T3 Chat"] };
  const factualRenamed = { lines: ["Sign in with Rose"] };
  assert.equal(differences(comparable(factualBundled), comparable(factualRenamed))[0].path, "lines[0]");
});

test("a volatile view compares its words and controls, not its numbers", () => {
  const a = volatileView({ lines: ["Resource monitor", "Server 12.5% 312 MB", "host-a"], controls: ["button: Collapse 1 row"] }, "host-a");
  const b = volatileView({ lines: ["Resource monitor", "Server 3.1% 98.2 MB", "host-b"], controls: ["button: Collapse 12 rows"] }, "host-b");
  assert.deepEqual(differences(comparable(a), comparable(b)), [{ path: "controls[0]", bundled: "button: Collapse # row", kiroshi: "button: Collapse # rows" }]);
  assert.deepEqual(a._values, ["Server #% # MB"]);
  // A word that changes still shows.
  const c = volatileView({ lines: ["Resource monitor", "Kiroshi tools"], controls: [] });
  assert.equal(differences(comparable({ ...a, controls: [] }), comparable({ ...c })).length, 1);
});

test("Settings → Diagnostics compares its structure, not the machine's processes", () => {
  const page = (lead, rows) => ({ route: "#/settings/diagnostics", lines: ["Diagnostics", lead, "Resource monitor", ...rows, "Resource History", "Trace Diagnostics", "Latest Failures"], controls: rows.map((row) => `button: Send SIGINT to ${row}`) });
  const bundled = diagnosticsView(page("Live native counters", ["bash", "bash", "node-MainThread"]));
  const kiroshi = diagnosticsView(page("Live native counters", ["No process resource samples found for this window."]));
  assert.deepEqual(differences(comparable(bundled), comparable(kiroshi)), []);
  // A section that is missing, or different text before the first section, is still a mismatch.
  const missing = diagnosticsView({ ...page("Live native counters", []), lines: ["Diagnostics", "Live native counters", "Resource monitor", "Trace Diagnostics", "Latest Failures"] });
  assert.equal(differences(comparable(bundled), comparable(missing))[0].path, "sections[1]");
  assert.equal(differences(comparable(bundled), comparable(diagnosticsView(page("Kiroshi counters", []))))[0].path, "lead[1]");
});

test("any other difference is a mismatch, with its path", () => {
  const base = { controls: ["button: Approve", "button: Decline"], lines: ["Done"], box: [0, 0, 250, 900], focus: "editor in main" };
  const cases = [
    [{ ...base, controls: ["button: Approve"] }, "controls[1]"],
    [{ ...base, controls: ["button: Approve", "button: Decline", "button: Kiroshi tools"] }, "controls[2]"],
    [{ ...base, lines: ["Done", "Extra line"] }, "lines[1]"],
    [{ ...base, box: [0, 0, 251, 900] }, "box[2]"],
    [{ ...base, focus: "body" }, "focus"],
    // The name in place of a different word is still a mismatch: only the name itself is set aside.
    [{ ...base, lines: ["Kiroshi"] }, "lines[0]"],
  ];
  for (const [kiroshi, path] of cases) {
    const found = differences(comparable(base), comparable(kiroshi));
    assert.equal(found.length, 1, JSON.stringify(found));
    assert.equal(found[0].path, path);
  }
});

test("mentions of the name carry their line, and the line before when alone", () => {
  assert.deepEqual(brandOccurrences("7:10 PM\nT3 Code\nDone"), [{ name: "T3 Code", context: "<time> ¦ [T3 Code]" }]);
  assert.deepEqual(brandOccurrences("Restart T3 Code Desktop to update"), [{ name: "T3 Code", context: "Restart [T3 Code] Desktop to update" }]);
  assert.deepEqual(brandOccurrences(`Kiroshi home ${NOTICE}`).map((item) => item.context), ["[Kiroshi] home <unofficial-build notice>"]);
});

test("the identity audit needs a reviewed reason for every T3 Code mention Kiroshi shows", () => {
  const identity = (text) => [{ surface: "thread", occurrences: brandOccurrences(text), notice: "unofficial label beside the name" }];
  const reviewed = step("thread", {}, { kiroshi: { identity: identity("7:10 PM\nT3 Code\nDone") }, bundled: { identity: identity("7:10 PM\nT3 Code\nDone") } });
  const audit = identityAudit([reviewed], REVIEW);
  assert.equal(audit.passed, true);
  assert.equal(audit.mentions[0].kind, "inherited");
  assert.equal(audit.notices.length, 1);
  // Negative control: a mention nobody reviewed keeps the audit open.
  const unreviewed = step("about", {}, { kiroshi: { identity: identity("About T3 Code") } });
  const open = identityAudit([reviewed, unreviewed], REVIEW);
  assert.equal(open.passed, false);
  assert.deepEqual(open.unreviewed.map((row) => [row.context, row.kind]), [["About [T3 Code]", "changed"]]);
  // What the Kiroshi arm showed on the bundled frontend, before the switch, is not Kiroshi's.
  const before = step("setup", {}, { kiroshi: { frontend: "bundled", identity: identity("About T3 Code") } });
  assert.equal(identityAudit([before], REVIEW).passed, true);
  // A reason the branding review does not define is not a review.
  assert.equal(identityAudit([reviewed], { ...REVIEW, contexts: [{ context: "<time> ¦ [T3 Code]", reason: "looks fine" }] }).passed, false);
  // A question for the operator keeps the audit open, as awaiting a ruling rather than unreviewed.
  const asked = identityAudit([unreviewed], { ...REVIEW, contexts: [{ context: "About [T3 Code]", reason: null, question: "Keep it?" }] });
  assert.equal(asked.passed, false);
  assert.deepEqual([asked.unreviewed.length, asked.awaiting.map((row) => row.question)], [0, ["Keep it?"]]);
});

test("reverted T3 Chat preset names fail the real identity review, and Welcome is the sole notice exception", () => {
  const withNotice = (surface, text) => ({ surface, occurrences: brandOccurrences(text), notice: "unofficial label beside the name" });
  const withoutNotice = (surface, text) => ({ surface, occurrences: brandOccurrences(text), notice: null });
  const welcomeOnly = step("identity-surfaces", {}, { kiroshi: { identity: [withNotice("appearance", "Rose\nUse Rose light mode"), withoutNotice("welcome route", "Welcome to Kiroshi")] } });
  const ok = identityAudit([welcomeOnly], ACTUAL_REVIEW);
  assert.equal(ok.passed, true);
  assert.deepEqual(ok.approvedNoticeExceptions, ["identity-surfaces (welcome route)"]);
  assert.deepEqual(ok.unexpectedWithoutNotice, []);
  // Negative control: any other Kiroshi surface lacking the notice opens the audit.
  const missingNotice = step("identity-surfaces", {}, { kiroshi: { identity: [withoutNotice("about", "Kiroshi")] } });
  const badNotice = identityAudit([welcomeOnly, missingNotice], ACTUAL_REVIEW);
  assert.equal(badNotice.passed, false);
  assert.deepEqual(badNotice.unexpectedWithoutNotice, ["identity-surfaces (about)"]);
  // Negative control: reverting any of the five Rose contexts to T3 Chat flags an unreviewed mention.
  for (const reverted of ["T3 Chat", "Use T3 Chat light mode", "Use T3 Chat dark mode", "Use T3 Chat theme", "Duplicate T3 Chat"]) {
    const regress = step("identity-surfaces", {}, { kiroshi: { identity: [withNotice("appearance", reverted)] } });
    const audit = identityAudit([regress], ACTUAL_REVIEW);
    assert.equal(audit.passed, false, `expected ${reverted} to fail the audit`);
    assert.equal(audit.unreviewed.length, 1, `expected ${reverted} to be unreviewed`);
  }
});

test("settling: a failed check or a mismatch fails, an unreviewed mention waits for a decision", () => {
  const facts = { lines: ["Done"] };
  assert.equal(settle({ steps: [step("same", facts)], review: REVIEW }).result, "passed");
  const failedCheck = step("check", facts, { kiroshi: { checks: [{ name: "draft kept", ok: false, observed: "empty composer" }] } });
  assert.equal(settle({ steps: [failedCheck], review: REVIEW }).steps[0].failures[0], "kiroshi: draft kept: empty composer");
  const mismatch = settle({ steps: [step("mismatch", facts, { kiroshi: { facts: { lines: ["Done", "Kiroshi tools"] } } })], review: REVIEW });
  assert.equal(mismatch.result, "failed");
  assert.equal(mismatch.steps[0].mismatches[0].path, "lines[1]");
  const missingArm = { id: "missing", title: "missing", bundled: step("x", facts).bundled, kiroshi: null };
  assert.equal(settle({ steps: [missingArm], review: REVIEW }).result, "failed");
  const errored = step("error", facts, { bundled: { error: "Timeout" } });
  assert.equal(settle({ steps: [errored], review: REVIEW }).result, "failed");
  const unreviewed = step("identity", facts, { kiroshi: { identity: [{ surface: "about", occurrences: brandOccurrences("About T3 Code"), notice: null }] } });
  assert.equal(settle({ steps: [unreviewed], review: REVIEW }).result, "pending-decision");
  // Host names are each arm's own.
  const hosts = settle({ steps: [step("hosts", { env: "aaaaaaaaaaaa" }, { kiroshi: { facts: { env: "bbbbbbbbbbbb" } } })], review: REVIEW, hosts: { bundled: "aaaaaaaaaaaa", kiroshi: "bbbbbbbbbbbb" } });
  assert.equal(hosts.result, "passed");
});

test("every change in the change set names the surface it reaches and what compares it", () => {
  const ids = changeSet.changes.map((change) => change.id);
  for (const id of ids) {
    const matches = CHANGED_SURFACES.filter((entry) => entry.changes.test(id));
    assert.equal(matches.length, 1, `${id} matches ${matches.length} entries`);
  }
  const stepIds = new Set(STEPS.map((item) => item.id));
  for (const entry of CHANGED_SURFACES) {
    assert.ok(ids.some((id) => entry.changes.test(id)), `${entry.changes} matches no change`);
    for (const id of entry.steps) assert.ok(stepIds.has(id), `${entry.surface}: no step ${id}`);
    for (const key of entry.elsewhere) assert.ok(key in EVIDENCE, `${entry.surface}: no evidence ${key}`);
    assert.ok(entry.steps.length + entry.elsewhere.length > 0, `${entry.surface}: nothing compares it`);
  }
  assert.equal(surfaceOf("identity/no-such-change"), null);
});
