// Tests that timeline intervals report the end event that actually followed each action.
import assert from "node:assert/strict";
import { test } from "node:test";

import { computeTimeline } from "./timeline.mjs";

const at = (seconds) => new Date(Date.UTC(2026, 11, 15, 20, 0, 0) + seconds * 1000).toISOString();
const act = (seconds, action, extra = {}) => ({ at: at(seconds), action, ...extra });
const pageEvent = (seconds, event, extra = {}) => ({ at: at(seconds), event, ...extra });
const find = (rows, trial, from, toPrefix) => rows.find((r) => r.trial === trial && r.from === from && r.to.startsWith(toPrefix));

const actions = [
  act(0, "trial-start", { trial: "restart", label: "T1" }),
  act(1, "vite-start-command"),
  act(3, "vite-port-open"),
  act(123.811, "app-not-ready", { tag: "T1-after-restart" }),
  act(124, "trial-start", { trial: "hang", label: "T1" }),
  act(125, "desktop-launch"),
  act(139.41, "app-ready"),
  act(140, "desktop-launch"),
  act(235.822, "app-not-ready"),
  act(236, "trial-end", { trial: "hang", label: "T1" }),
  act(240, "trial-start", { trial: "switch", label: "T2" }),
  act(241, "vite-start-command"),
  act(241.5, "menu-activate", { viewItem: "3" }),
  act(242, "picker-confirm"),
  act(258.743, "app-ready"),
  act(260, "trial-end", { trial: "switch", label: "T2" }),
  // The O1 shape: a failed Try again, then a separate server start that recovers the window.
  act(300, "trial-start", { trial: "outage", label: "T3" }),
  act(317.037, "ui-click", { target: '[aria-label="Settings"]' }),
  act(317.977, "page-title", { title: "Custom frontend unavailable" }),
  act(318.227, "ui-clicktext", { target: "Try again" }),
  act(320.417, "after-try-again", { title: "Custom frontend unavailable" }),
  act(324.864, "vite-start-command"),
  act(342.812, "app-ready"),
  act(350, "trial-end", { trial: "outage", label: "T3" }),
];
const page = [
  pageEvent(2.8, "document-request"),
  pageEvent(2.9, "response", { type: "Document", status: 200 }),
  pageEvent(242.04, "document-request"),
  pageEvent(242.1, "response", { type: "Document", status: 200 }),
  pageEvent(317.302, "document-request"),
  pageEvent(317.678, "document-request"),
  pageEvent(317.884, "response", { type: "Document", status: 503 }),
  pageEvent(318.241, "document-request"),
  pageEvent(318.447, "response", { type: "Document", status: 503 }),
  pageEvent(326.731, "document-request"),
  pageEvent(326.9, "response", { type: "Document", status: 200 }),
];
const { rows } = computeTimeline(actions, page);

test("a dev server start that times out is reported as app-not-ready", () => {
  const r = find(rows, "restart T1", "vite-start-command", "app-");
  assert.equal(r.to, "app-not-ready (DOM check timed out)");
  assert.equal(r.ms, 122811);
});

test("each desktop launch reports its own outcome", () => {
  const launches = rows.filter((r) => r.trial === "hang T1" && r.from === "desktop-launch");
  assert.deepEqual(launches.map((r) => [r.to, r.ms]), [["app-ready (DOM check)", 14410], ["app-not-ready (DOM check timed out)", 95822]]);
});

test("a failed Try again keeps its own outcome and is not credited with a later server start", () => {
  const retry = find(rows, "outage T3", "ui-clicktext Try again", "after-try-again");
  assert.equal(retry.to, "after-try-again: Custom frontend unavailable");
  assert.equal(retry.ms, 2190);
  assert.equal(rows.some((r) => r.from === "ui-clicktext Try again" && r.to.startsWith("app-ready")), false);
  const restart = find(rows, "outage T3", "vite-start-command", "app-ready");
  assert.equal(restart.ms, 17948);
  assert.equal(find(rows, "outage T3", "ui-clicktext Try again", "document-request").ms, 14);
});

test("a server start is not credited with the picker confirmation that followed it", () => {
  const start = find(rows, "switch T2", "vite-start-command", "document-request without user action");
  assert.equal(start.ms, null);
  assert.match(start.to, /none before menu-activate/);
  assert.match(find(rows, "switch T2", "vite-start-command", "app-ready, app-not-ready").to, /none before menu-activate/);
  assert.equal(find(rows, "switch T2", "picker-confirm", "app-ready").ms, 16743);
});

test("a cancelled document request gets no response; the last request gets its own", () => {
  assert.equal(find(rows, "outage T3", 'ui-click [aria-label="Settings"]', "last of 2 document requests").ms, 641);
  const responses = rows.filter((r) => r.trial === "outage T3" && r.from === "document-request" && r.to.startsWith("document response"));
  assert.deepEqual(responses.slice(0, 2).map((r) => [r.fromAt, r.to]), [
    [at(317.302), `document response (none; the next document request at ${at(317.678)} replaced it)`],
    [at(317.678), "document response 503"],
  ]);
});

test("opening the picker is not credited with the confirmation's document request", () => {
  assert.equal(rows.some((r) => r.from === "menu-activate View item 3"), false);
  assert.equal(find(rows, "switch T2", "picker-confirm", "document-request").ms, 40);
});

test("a trial that stopped early does not take the next trial's events", () => {
  assert.equal(rows.some((r) => r.trial === "restart T1" && r.from === "desktop-launch"), false);
});
