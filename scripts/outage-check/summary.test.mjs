// Tests for scripts/outage-check/summary.mjs with a synthetic run, and with the alterations review
// round 1 used to show the earlier checks passing a bad run. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { test } from "node:test";

import { summarize } from "./summary.mjs";

const retained = new Set(["/assets/view.js", "/assets/pdf.css"]);
const step = (id, extra = {}) => ({
  id,
  kind: id.startsWith("route") ? "route" : "panel",
  documentLoads: 0,
  windowKept: true,
  errorPage: false,
  unavailablePage: false,
  preloadErrors: [],
  fallbacksApplied: [],
  failedRequests: [],
  check: { ok: true, observed: "ok" },
  signature: { path: `/${id}`, headings: [id] },
  document: 1,
  declared: [],
  ...extra,
});
const terminalWasm = { asset: "^/assets/ghostty-[\\w-]{8}\\.wasm$", symptom: "Unable to load libghostty-vt" };

function passingRun() {
  const steps = [
    step("route settings"),
    step("panel pdf", { preloadErrors: ["Unable to preload CSS for http://x.invalid/assets/pdf.css"], fallbacksApplied: ["/assets/pdf.css"], failedRequests: [{ path: "/assets/pdf.css", status: 502 }] }),
    step("panel terminal", {
      check: { ok: false, observed: "Unable to load libghostty-vt (502)" },
      declared: [terminalWasm],
      failedRequests: [{ path: "/assets/ghostty-AbCd1234.wasm", status: 502 }],
      recovery: { ok: true, inPlace: { ok: true, observed: "works", document: 1 }, afterReload: null },
    }),
    step("panel diff", { declared: [{ asset: "^/assets/worker-[\\w-]{8}\\.js$", symptom: null }], failedRequests: [{ path: "/assets/worker-AbCd1234.js", status: 502 }] }),
  ];
  return {
    builds: {
      stock: { walks: { up: { steps: steps.map((entry) => ({ ...entry, check: { ok: true, observed: "ok" } })) } }, terminal: { before: true, running: true, opened: true } },
      kiroshi: {
        measurements: [{ attribution: { splash: true, sidebarLabel: true, sidebarDescription: true } }],
        bootError: { heading: "Kiroshi failed to start", notice: true, reload: true },
        terminal: { before: true, running: true, opened: true },
        walks: {
          outage: {
            retentionBefore: { state: "complete", js: { total: 2, retained: 2, failed: [] }, css: { total: 1, retained: 1, failed: [] } },
            windowLostAt: null,
            document: 1,
            steps,
            importAll: { chunks: 785, imported: 785, fetchFailures: [], evaluationErrors: [], requests: 0, windowKept: true },
            recovery: { windowKept: true, documentLoadsInPlace: 0, reloads: 0 },
          },
        },
      },
    },
  };
}

const failed = (checks) => checks.filter((check) => check.result === "failed").map((check) => check.name);

test("passes a run whose only failed feature failed because an asset fetched at use did, and recovered", () => {
  const checks = summarize(passingRun(), retained);
  assert.deepEqual(failed(checks), []);
  assert.equal(checks.find((check) => check.result === "recorded").detail, "panel terminal: /assets/ghostty-AbCd1234.wasm (Unable to load libghostty-vt (502))");
});

test("fails each alteration review round 1 made to a recorded run", () => {
  const alter = (change) => {
    const run = passingRun();
    change(run.builds.kiroshi.walks.outage);
    return failed(summarize(run, retained));
  };
  const imports = "kiroshi: every retained chunk imports and evaluates during the outage with no request";
  assert.deepEqual(alter((walk) => (walk.importAll.imported = 784)), [imports]);
  assert.deepEqual(alter((walk) => walk.importAll.evaluationErrors.push({ path: "/assets/other.js", message: "boom" })), [imports]);
  assert.deepEqual(alter((walk) => (walk.importAll.requests = 1)), [imports]);
  assert.deepEqual(alter((walk) => walk.steps[1].preloadErrors.push("Unable to preload CSS for http://x.invalid/assets/other.css")), ["kiroshi: every preload error was a held stylesheet's failure that its copy answered"]);
});

test("fails a stylesheet error its copy did not answer, and a script preload error", () => {
  const run = passingRun();
  run.builds.kiroshi.walks.outage.steps[1].fallbacksApplied = [];
  assert.ok(failed(summarize(run, retained)).includes("kiroshi: every preload error was a held stylesheet's failure that its copy answered"));
  const script = passingRun();
  script.builds.kiroshi.walks.outage.steps[0].preloadErrors.push("Failed to fetch dynamically imported module: http://x.invalid/assets/view.js");
  assert.ok(failed(summarize(script, retained)).includes("kiroshi: every preload error was a held stylesheet's failure that its copy answered"));
});

test("fails a request for a retained chunk, a broken feature with no asset failure, a route that differs, and a missing recovery", () => {
  const cases = [
    [(walk) => walk.steps[0].failedRequests.push({ path: "/assets/view.js", status: 502 }), "kiroshi: no retained chunk or stylesheet was requested during the outage"],
    [(walk) => (walk.steps[0].check = { ok: false, observed: "blank" }), "kiroshi: every route and panel works during the outage, except where a declared asset fetched at use failed and the feature showed its message"],
    [(walk) => (walk.steps[0].signature = { path: "/", headings: [] }), "kiroshi: every route shows the same path and headings as stock"],
    [(walk) => (walk.steps[2].recovery = { ok: false, inPlace: { ok: false, observed: "still failing", document: 1 }, afterReload: null }), "kiroshi: every feature that failed during the outage works again once assets return"],
    [(walk) => (walk.retentionBefore.js.retained = 1), "kiroshi: retention completed before the outage"],
    [(walk) => (walk.steps[0].documentLoads = 1), "kiroshi: the window stayed loaded through every route and panel"],
  ];
  for (const [change, name] of cases) {
    const run = passingRun();
    change(run.builds.kiroshi.walks.outage);
    assert.ok(failed(summarize(run, retained)).includes(name), name);
  }
});

test("fails a stock reference that did not open its intended content, and missing attribution", () => {
  const run = passingRun();
  run.builds.stock.walks.up.steps[0].check = { ok: false, observed: "wrong page" };
  run.builds.kiroshi.measurements[0].attribution.sidebarLabel = false;
  run.builds.kiroshi.bootError.heading = "T3 Code failed to start";
  assert.deepEqual(failed(summarize(run, retained)), [
    "stock reference: every route and panel opens with its intended content while assets are served",
    "kiroshi: the splash screen and every window's sidebar say the build is unofficial",
    "kiroshi: a failed start shows Kiroshi's name, the notice and native recovery",
  ]);
});

test("fails a terminal comparison whose stock terminal did not work before the outage", () => {
  const run = passingRun();
  run.builds.stock.terminal = { before: false, running: false, opened: false };
  run.builds.kiroshi.terminal.opened = false;
  assert.deepEqual(failed(summarize(run, retained)), ["stock reference: a terminal runs a command before the outage", "kiroshi: a new terminal opened during the outage works, as in stock"]);
  run.builds.kiroshi.terminal.running = false;
  assert.ok(failed(summarize(run, retained)).includes("kiroshi: a terminal opened before the outage keeps working during it"));
});

const BROKEN = "kiroshi: every route and panel works during the outage, except where a declared asset fetched at use failed and the feature showed its message";
const STRAY = "kiroshi: every failed request for an asset fetched at use is one its step declares";
const IN_PLACE = "kiroshi: every failed feature was retried in the loaded document before any reload";

test("fails a broken view that only an unrelated failed request could explain", () => {
  // Review round 2: the expanded diff missing its body while an unrelated image returned 502.
  const run = passingRun();
  const diff = run.builds.kiroshi.walks.outage.steps[3];
  diff.check = { ok: false, observed: "no diff body" };
  diff.failedRequests = [{ path: "/assets/spinner-AbCd1234.gif", status: 502 }];
  assert.deepEqual(failed(summarize(run, retained)), [STRAY, BROKEN, "kiroshi: every feature that failed during the outage works again once assets return", IN_PLACE]);
});

test("fails a broken view whose declared asset failed but whose message is another feature's", () => {
  const run = passingRun();
  run.builds.kiroshi.walks.outage.steps[2].check = { ok: false, observed: "Could not load the text viewer." };
  assert.deepEqual(failed(summarize(run, retained)), [BROKEN]);
});

test("fails a declared asset that explains no broken view in a step that works, only when undeclared", () => {
  const run = passingRun();
  assert.deepEqual(failed(summarize(run, retained)), [], "the diff worker is declared for the diff, which works");
  run.builds.kiroshi.walks.outage.steps[0].failedRequests.push({ path: "/assets/worker-AbCd1234.js", status: 502 });
  assert.deepEqual(failed(summarize(run, retained)), [STRAY], "the same worker failing in a step that does not declare it");
});

test("fails recovery tried after a reload, in another document, or retried after the reload although it worked in place", () => {
  const cases = [
    (walk) => (walk.steps[2].recovery = { ok: true, inPlace: null, afterReload: { ok: true, observed: "works", document: 2 } }),
    (walk) => (walk.steps[2].recovery.inPlace.document = 2),
    (walk) => (walk.steps[2].recovery.afterReload = { ok: true, observed: "works", document: 2 }),
    (walk) => (walk.recovery.documentLoadsInPlace = 1),
    (walk) => (walk.recovery.reloads = 2),
  ];
  for (const change of cases) {
    const run = passingRun();
    change(run.builds.kiroshi.walks.outage);
    assert.deepEqual(failed(summarize(run, retained)), [IN_PLACE], String(change));
  }
});

test("records a feature that works only after the reload, which came after every retry in place", () => {
  const run = passingRun();
  const terminal = run.builds.kiroshi.walks.outage.steps[2];
  terminal.recovery = { ok: true, inPlace: { ok: false, observed: "still failing", document: 1 }, afterReload: { ok: true, observed: "works", document: 2 } };
  run.builds.kiroshi.walks.outage.recovery.reloads = 1;
  const checks = summarize(run, retained);
  assert.deepEqual(failed(checks), []);
  assert.equal(checks.find((check) => check.name === "kiroshi: features that work again only after reloading the window once assets return").detail, "panel terminal: works after the reload; in the loaded window: still failing");
});

test("fails a step that ran in another document", () => {
  const run = passingRun();
  run.builds.kiroshi.walks.outage.steps[0].document = 2;
  assert.deepEqual(failed(summarize(run, retained)), ["kiroshi: the window stayed loaded through every route and panel"]);
});

test("fails a run that walked only some steps", () => {
  const run = passingRun();
  run.stepsFilter = "Settings";
  assert.deepEqual(failed(summarize(run, retained)), ["the walk covered every route and panel"]);
});

test("accepts a declared message the page shows when the check's own text is another feature's", () => {
  const run = passingRun();
  const terminal = run.builds.kiroshi.walks.outage.steps[2];
  terminal.check = { ok: false, observed: "Could not load the text viewer." };
  assert.deepEqual(failed(summarize(run, retained)), [BROKEN]);
  terminal.shown = ["Unable to load libghostty-vt"];
  assert.deepEqual(failed(summarize(run, retained)), []);
});

test("fails when neither build's new terminal opens", () => {
  const run = passingRun();
  run.builds.kiroshi.terminal.opened = false;
  run.builds.stock.terminal.opened = false;
  assert.deepEqual(failed(summarize(run, retained)), ["kiroshi: a new terminal opened during the outage works, as in stock"]);
});
