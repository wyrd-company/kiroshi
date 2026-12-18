// Tests the stock comparison's decisions on synthetic observations, with negative controls, and
// that every change in the change set names the surface it reaches and what compares it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import changeSet from "../../derivation/change-set.mjs";
import { CHANGED_SURFACES, EVIDENCE, surfaceOf } from "./changed-surfaces.mjs";
import { classifyPreviewPixels, STEPS } from "./scenario.mjs";
import { split, surface } from "./surface.mjs";
import { brandOccurrences, comparable, diagnosticsView, differences, identityAudit, normalizeText, NOTICE, reportMarkdown, settle, volatileView } from "./verdict.mjs";

const ACTUAL_REVIEW = JSON.parse(readFileSync(new URL("./identity-review.json", import.meta.url), "utf8"));
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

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

test("Settings → Diagnostics compares its structure and stable controls, not live process rows", () => {
  const stable = ["button: Close", "button: 15m [pressed=true disabled=false]", "button: Open logs folder", "button: host-a"];
  const page = (lead, rows, extraControls = []) => ({
    route: "#/settings/diagnostics",
    lines: ["Diagnostics", lead, "Resource monitor", ...rows, "Resource History", "Trace Diagnostics", "Latest Failures"],
    controls: [...extraControls, ...rows.flatMap((row) => [`button: Collapse ${row}`, "button: Send SIGINT", "button: Send SIGKILL", "button: Show full error [expanded=false]", "button: Copy trace ID"])],
  });
  const bundled = diagnosticsView(page("Live native counters", ["bash", "node-MainThread"], stable), "host-a");
  const kiroshi = diagnosticsView(page("Live native counters", ["No process resource samples found for this window."], ["button: Close", "button: 15m [pressed=true disabled=false]", "button: Open logs folder", "button: host-b"]), "host-b");
  assert.deepEqual(differences(comparable(bundled), comparable(kiroshi)), []);
  // Negative control: dropping a stable control such as Open logs folder fails parity.
  const missingOpenLogs = diagnosticsView(page("Live native counters", [], stable.filter((control) => control !== "button: Open logs folder")), "host-a");
  const missingControlDiff = differences(comparable(bundled), comparable(missingOpenLogs));
  assert.ok(missingControlDiff.some((diff) => diff.path.startsWith("controls[") && diff.bundled === "button: Open logs folder"));
  // Negative control: changing a stable control's state fails parity.
  const flippedRange = diagnosticsView(page("Live native counters", [], stable.map((control) => (control.includes("15m") ? "button: 15m [pressed=false disabled=false]" : control))), "host-a");
  assert.equal(differences(comparable(bundled), comparable(flippedRange))[0].path, "controls[1]");
  // A section that is missing, or different text before the first section, is still a mismatch.
  const missing = diagnosticsView({ ...page("Live native counters", [], stable), lines: ["Diagnostics", "Live native counters", "Resource monitor", "Trace Diagnostics", "Latest Failures"] }, "host-a");
  assert.equal(differences(comparable(bundled), comparable(missing))[0].path, "sections[1]");
  assert.equal(differences(comparable(bundled), comparable(diagnosticsView(page("Kiroshi counters", [], stable), "host-a")))[0].path, "lead[1]");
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

test("surface() collector requires actual visible notice text and distinguishes an offscreen sidebar", async () => {
  // Executes the real surface.mjs page.evaluate callback against a minimal DOM fixture.
  async function runSurface({ brandText, brandTitle = null, unofficialLabel = null, sidebarX = 0, pageText = "" }) {
    const makeEl = ({ tag = "DIV", text = "", attrs = {}, rect = { x: 0, y: 0, width: 100, height: 20 }, children = [] }) => {
      const boxRect = { ...rect, left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height };
      const el = {
        tagName: tag,
        innerText: text,
        textContent: text,
        attrs,
        children,
        rect: boxRect,
        getClientRects: () => (rect.width > 0 && rect.height > 0 ? [boxRect] : []),
        getBoundingClientRect: () => boxRect,
        getAttribute: (name) => (name in attrs ? attrs[name] : null),
        hasAttribute: (name) => name in attrs && attrs[name] !== null,
        contains: (other) => other === el || children.some((child) => child.contains(other)),
        closest: () => null,
        querySelectorAll: () => [],
      };
      return el;
    };
    const labelEl = unofficialLabel ? makeEl({ tag: "SPAN", text: unofficialLabel, attrs: { "data-kiroshi-unofficial": "" }, rect: { x: sidebarX + 80, y: 12, width: 60, height: 16 } }) : null;
    const brandEl = makeEl({
      tag: "A",
      text: [brandText, unofficialLabel].filter(Boolean).join(" "),
      attrs: { "aria-label": "Kiroshi home", ...(brandTitle !== null ? { title: brandTitle } : {}) },
      rect: { x: sidebarX + 12, y: 10, width: 140, height: 24 },
      children: labelEl ? [labelEl] : [],
    });
    const sidebarEl = makeEl({ tag: "DIV", text: brandEl.textContent, attrs: { "data-slot": "sidebar-container" }, rect: { x: sidebarX, y: 0, width: 256, height: 900 }, children: [brandEl] });
    const mainEl = makeEl({ tag: "MAIN", text: pageText || "Hello", rect: { x: 256, y: 0, width: 1184, height: 900 } });
    const bodyEl = makeEl({ tag: "BODY", text: `${sidebarEl.textContent}\n${mainEl.textContent}`, rect: { x: 0, y: 0, width: 1440, height: 900 }, children: [sidebarEl, mainEl] });
    const textNodesFor = (root) => {
      if (root === brandEl) return [{ textContent: brandText, parentElement: brandEl }, ...(labelEl ? [{ textContent: unofficialLabel, parentElement: labelEl }] : [])];
      if (root === labelEl) return [{ textContent: unofficialLabel, parentElement: labelEl }];
      return [
        { textContent: brandText, parentElement: brandEl },
        ...(labelEl ? [{ textContent: unofficialLabel, parentElement: labelEl }] : []),
        { textContent: mainEl.textContent, parentElement: mainEl },
      ];
    };
    const fakePage = {
      async evaluate(fn, arg) {
        const saved = { document: globalThis.document, window: globalThis.window, location: globalThis.location, getComputedStyle: globalThis.getComputedStyle, NodeFilter: globalThis.NodeFilter };
        globalThis.window = { innerWidth: 1440, innerHeight: 900 };
        globalThis.location = { hash: "#/env/thread" };
        globalThis.getComputedStyle = () => ({ visibility: "visible", opacity: "1" });
        globalThis.NodeFilter = { SHOW_TEXT: 4 };
        globalThis.document = {
          title: "Kiroshi (Beta)",
          body: bodyEl,
          activeElement: bodyEl,
          querySelectorAll(selector) {
            if (selector.includes('aria-label$=" home"')) return [brandEl];
            if (selector === '[data-slot="sidebar-container"]') return [sidebarEl];
            if (selector === "main") return [mainEl];
            if (selector === "[data-kiroshi-unofficial]") return labelEl ? [labelEl] : [];
            if (selector.includes("[aria-label]")) return [brandEl];
            return [];
          },
          createTreeWalker(root) {
            const nodes = textNodesFor(root);
            let idx = -1;
            return {
              currentNode: null,
              nextNode() {
                idx += 1;
                if (idx >= nodes.length) return false;
                this.currentNode = nodes[idx];
                return true;
              },
            };
          },
        };
        try {
          return fn(arg);
        } finally {
          Object.assign(globalThis, saved);
        }
      },
    };
    const raw = await surface(fakePage, { notice: NOTICE });
    return split(raw, { surfaceName: "thread", occurrences: brandOccurrences });
  }

  // Negative control: a plain Kiroshi home link with no title, no unofficial label, and no full notice fails.
  const plain = await runSurface({ brandText: "Kiroshi" });
  assert.equal(plain.identity.notice, null);
  const plainAudit = identityAudit([step("resume-thread", {}, { kiroshi: { identity: [plain.identity] } })], ACTUAL_REVIEW);
  assert.equal(plainAudit.passed, false);
  assert.deepEqual(plainAudit.unexpectedWithoutNotice, ["resume-thread (thread)"]);

  // Collapsed offscreen sidebar (x = -256, width = 256) with notice intact: not counted as visible, distinguished as offscreen.
  const offscreen = await runSurface({ brandText: "Kiroshi", brandTitle: NOTICE, unofficialLabel: "unofficial", sidebarX: -256 });
  assert.equal(offscreen.identity.notice, null);
  assert.equal(offscreen.identity.sidebarOffscreen, true);
  assert.ok(offscreen.identity.offscreenNotice);
  const offscreenAudit = identityAudit([step("shortcuts", {}, { kiroshi: { identity: [offscreen.identity] } })], ACTUAL_REVIEW);
  assert.equal(offscreenAudit.passed, true);
  assert.equal(offscreenAudit.notices.length, 0);
  assert.deepEqual(offscreenAudit.offscreenSidebar, ["shortcuts (thread)"]);

  // Negative control: offscreen sidebar whose notice was also removed fails.
  const offscreenNoNotice = await runSurface({ brandText: "Kiroshi", sidebarX: -256 });
  const offscreenFail = identityAudit([step("shortcuts", {}, { kiroshi: { identity: [offscreenNoNotice.identity] } })], ACTUAL_REVIEW);
  assert.equal(offscreenFail.passed, false);
  assert.deepEqual(offscreenFail.unexpectedWithoutNotice, ["shortcuts (thread)"]);

  // Negative control: title-only open sidebar (rendered unofficial label removed) fails.
  const titleOnlyOpen = await runSurface({ brandText: "Kiroshi", brandTitle: NOTICE, unofficialLabel: null, sidebarX: 0 });
  assert.equal(titleOnlyOpen.identity.notice, null);
  const titleOnlyOpenAudit = identityAudit([step("resume-thread", {}, { kiroshi: { identity: [titleOnlyOpen.identity] } })], ACTUAL_REVIEW);
  assert.equal(titleOnlyOpenAudit.passed, false);
  assert.deepEqual(titleOnlyOpenAudit.unexpectedWithoutNotice, ["resume-thread (thread)"]);

  // Negative control: title-only collapsed offscreen sidebar fails.
  const titleOnlyCollapsed = await runSurface({ brandText: "Kiroshi", brandTitle: NOTICE, unofficialLabel: null, sidebarX: -256 });
  assert.equal(titleOnlyCollapsed.identity.notice, null);
  assert.equal(titleOnlyCollapsed.identity.sidebarOffscreen, true);
  assert.equal(titleOnlyCollapsed.identity.offscreenNotice, null);
  const titleOnlyCollapsedAudit = identityAudit([step("shortcuts", {}, { kiroshi: { identity: [titleOnlyCollapsed.identity] } })], ACTUAL_REVIEW);
  assert.equal(titleOnlyCollapsedAudit.passed, false);
  assert.deepEqual(titleOnlyCollapsedAudit.unexpectedWithoutNotice, ["shortcuts (thread)"]);

  // Negative control: unofficial label without the full home-link title fails both open and collapsed.
  for (const [stepId, sidebarX] of [["resume-thread", 0], ["shortcuts", -256]]) {
    const labelOnly = await runSurface({ brandText: "Kiroshi", brandTitle: null, unofficialLabel: "unofficial", sidebarX });
    assert.equal(labelOnly.identity.notice, null);
    assert.equal(labelOnly.identity.offscreenNotice, null);
    const labelOnlyAudit = identityAudit([step(stepId, {}, { kiroshi: { identity: [labelOnly.identity] } })], ACTUAL_REVIEW);
    assert.equal(labelOnlyAudit.passed, false);
    assert.deepEqual(labelOnlyAudit.unexpectedWithoutNotice, [`${stepId} (thread)`]);
  }

  // Saved-observation guard: identityAudit itself rejects partial sidebar notices without both label and title.
  const partialOpen = step("resume-thread", {}, { kiroshi: { identity: [{ surface: "thread", occurrences: [], notice: "sidebar home link title: full unofficial-build notice", sidebarOffscreen: false, offscreenNotice: null }] } });
  assert.equal(identityAudit([partialOpen], ACTUAL_REVIEW).passed, false);
  const partialCollapsed = step("shortcuts", {}, { kiroshi: { identity: [{ surface: "thread", occurrences: [], notice: null, sidebarOffscreen: true, offscreenNotice: "sidebar home link title: full unofficial-build notice" }] } });
  assert.equal(identityAudit([partialCollapsed], ACTUAL_REVIEW).passed, false);

  // Visible sidebar with both rendered unofficial label and full home-link title passes and counts as visible.
  const visible = await runSurface({ brandText: "Kiroshi", brandTitle: NOTICE, unofficialLabel: "unofficial", sidebarX: 0 });
  assert.ok(visible.identity.notice?.includes("full unofficial-build notice"));
  assert.ok(visible.identity.notice?.includes('sidebar unofficial label: "unofficial"'));
  const visibleAudit = identityAudit([step("resume-thread", {}, { kiroshi: { identity: [visible.identity] } })], ACTUAL_REVIEW);
  assert.equal(visibleAudit.passed, true);
  assert.equal(visibleAudit.notices.length, 1);
  // Welcome remains the sole approved notice exception.
  assert.deepEqual(ACTUAL_REVIEW.noticeExceptions.map((entry) => entry.surface), ["identity-surfaces (welcome route)"]);
});

test("preview canvas classification rejects blank and stale frames and recognizes both fixture markers", () => {
  const makeFrame = (bandRgb, { withText = true, bg = [255, 255, 255, 255] } = {}) => {
    const width = 40;
    const height = 30;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let px = bg;
        if (bandRgb && y < 6) px = [...bandRgb, 255];
        else if (withText && y >= 10 && y < 12 && x >= 4 && x < 24) px = [0, 0, 0, 255];
        rgba.set(px, (y * width + x) * 4);
      }
    }
    return { rgba, width, height };
  };
  const blankWhite = makeFrame(null, { withText: false });
  assert.equal(classifyPreviewPixels(blankWhite.rgba, blankWhite.width, blankWhite.height).marker, "blank");
  const blankTransparent = makeFrame(null, { withText: false, bg: [0, 0, 0, 0] });
  assert.equal(classifyPreviewPixels(blankTransparent.rgba, blankTransparent.width, blankTransparent.height).marker, "blank");
  const frame1 = makeFrame([0, 102, 204]);
  assert.equal(classifyPreviewPixels(frame1.rgba, frame1.width, frame1.height).marker, "frame1");
  const frame2 = makeFrame([0, 136, 68]);
  assert.equal(classifyPreviewPixels(frame2.rgba, frame2.width, frame2.height).marker, "frame2");
  // Stale check: frame 1 does not satisfy frame 2.
  assert.notEqual(classifyPreviewPixels(frame1.rgba, frame1.width, frame1.height).marker, "frame2");
  // 8-bit and 16-bit Q16 RGB buffers (from Desktop Xvfb region captures of native webview slots) classify identically.
  const rgbFrom = ({ rgba, width, height }, bytesPerChannel = 1) => {
    const rgb = new Uint8Array(width * height * 3 * bytesPerChannel);
    for (let i = 0, j = 0; i < rgba.length; i += 4) {
      for (let c = 0; c < 3; c += 1) {
        rgb[j++] = rgba[i + c];
        if (bytesPerChannel === 2) rgb[j++] = rgba[i + c];
      }
    }
    return rgb;
  };
  for (const bytes of [1, 2]) {
    assert.equal(classifyPreviewPixels(rgbFrom(blankWhite, bytes), blankWhite.width, blankWhite.height, { stride: 3 }).marker, "blank");
    assert.equal(classifyPreviewPixels(rgbFrom(frame1, bytes), frame1.width, frame1.height, { stride: 3 }).marker, "frame1");
    assert.equal(classifyPreviewPixels(rgbFrom(frame2, bytes), frame2.width, frame2.height, { stride: 3 }).marker, "frame2");
  }
});

test("incomplete and preflight-failed runs fail in settled result, JSON, Markdown report and CLI exit code", () => {
  const empty = settle({ steps: [], review: REVIEW, expectedSteps: 18, notes: ["Stopped: missing build"] });
  assert.equal(empty.result, "failed");
  const emptyMd = reportMarkdown({ result: empty.result, startedAt: "2026-12-18T00:00:00Z", steps: [], notes: ["Stopped: missing build"] }, empty);
  assert.equal(emptyMd.split("\n")[0], "# Stock comparison: failed");

  const partial = settle({ steps: [step("same", { lines: ["Done"] })], review: REVIEW, expectedSteps: 18 });
  assert.equal(partial.result, "failed");
  assert.equal(reportMarkdown({ result: partial.result, startedAt: "2026-12-18T00:00:00Z", steps: [] }, partial).split("\n")[0], "# Stock comparison: failed");

  const filtered = settle({ steps: [step("same", { lines: ["Done"] })], review: REVIEW, stepsFilter: "shortcuts" });
  assert.equal(filtered.result, "failed");

  // Exercise the actual CLI on fresh and reused output directories across initialization and preflight failures.
  const scratch = mkdtempSync(join(tmpdir(), "kcmp-cli-preflight-"));
  try {
    const runCli = (args) => {
      try {
        execFileSync(process.execPath, [join(REPO_ROOT, "scripts/stock-comparison/compare.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return 0;
      } catch (error) {
        return error.status;
      }
    };
    const assertFailedArtifacts = (dir) => {
      const json = JSON.parse(readFileSync(join(dir, "results.json"), "utf8"));
      const md = readFileSync(join(dir, "report.md"), "utf8");
      assert.equal(json.result, "failed");
      assert.equal(json.settled.result, "failed");
      assert.equal(md.split("\n")[0], "# Stock comparison: failed");
      assert.ok(json.notes.some((note) => note.startsWith("Stopped:")));
    };
    const seedPassing = (dir) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "results.json"), JSON.stringify({ kind: "kiroshi-stock-comparison", result: "passed", settled: { result: "passed" } }, null, 2));
      writeFileSync(join(dir, "report.md"), "# Stock comparison: passed\n\nStale passing report.\n");
    };

    const freshOut = join(scratch, "fresh");
    assert.equal(
      runCli([
        "--input", join(REPO_ROOT, "release-inputs/v0.1.16.json"),
        "--kiroshi", join(scratch, "missing-build"),
        "--downloads", join(scratch, "missing-downloads"),
        "--image", "ksc9-signed2:0.1.16",
        "--out", freshOut,
      ]),
      1,
    );
    assertFailedArtifacts(freshOut);

    // Missing release input on a reused output directory must overwrite stale passing JSON and Markdown.
    const missingInputOut = join(scratch, "reused-missing-input");
    seedPassing(missingInputOut);
    assert.equal(
      runCli([
        "--input", join(scratch, "nonexistent-input.json"),
        "--kiroshi", join(scratch, "missing-build"),
        "--downloads", join(scratch, "missing-downloads"),
        "--image", "ksc9-signed2:0.1.16",
        "--out", missingInputOut,
      ]),
      1,
    );
    assertFailedArtifacts(missingInputOut);

    // Malformed release input JSON on a reused output directory must overwrite stale passing JSON and Markdown.
    const badInputFile = join(scratch, "bad-input.json");
    writeFileSync(badInputFile, "{not-valid-json\n");
    const badInputOut = join(scratch, "reused-bad-input");
    seedPassing(badInputOut);
    assert.equal(
      runCli([
        "--input", badInputFile,
        "--kiroshi", join(scratch, "missing-build"),
        "--downloads", join(scratch, "missing-downloads"),
        "--image", "ksc9-signed2:0.1.16",
        "--out", badInputOut,
      ]),
      1,
    );
    assertFailedArtifacts(badInputOut);

    // Unreadable release input (when not running as root) must also fail cleanly on a reused output directory.
    if (process.getuid?.() !== 0) {
      const unreadableInput = join(scratch, "unreadable-input.json");
      writeFileSync(unreadableInput, "{}");
      chmodSync(unreadableInput, 0o000);
      const unreadableOut = join(scratch, "reused-unreadable-input");
      seedPassing(unreadableOut);
      assert.equal(
        runCli([
          "--input", unreadableInput,
          "--kiroshi", join(scratch, "missing-build"),
          "--downloads", join(scratch, "missing-downloads"),
          "--image", "ksc9-signed2:0.1.16",
          "--out", unreadableOut,
        ]),
        1,
      );
      assertFailedArtifacts(unreadableOut);
      chmodSync(unreadableInput, 0o600);
    }

    // Invalid --steps regex on a reused output directory must take the same failure path.
    const badStepsOut = join(scratch, "reused-bad-steps");
    seedPassing(badStepsOut);
    assert.equal(
      runCli([
        "--input", join(REPO_ROOT, "release-inputs/v0.1.16.json"),
        "--kiroshi", join(scratch, "missing-build"),
        "--downloads", join(scratch, "missing-downloads"),
        "--image", "ksc9-signed2:0.1.16",
        "--steps", "[unclosed",
        "--out", badStepsOut,
      ]),
      1,
    );
    assertFailedArtifacts(badStepsOut);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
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
