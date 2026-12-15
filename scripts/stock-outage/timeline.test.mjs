// Tests that timeline intervals report the end event that actually happened.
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
  act(241, "menu-activate", { viewItem: "3" }),
  act(242, "picker-confirm"),
  act(243, "vite-start-command"),
  act(250, "trial-end", { trial: "switch", label: "T2" }),
];
const page = [
  pageEvent(2.8, "document-request"),
  pageEvent(2.9, "response", { type: "Document", status: 200 }),
  pageEvent(242.04, "document-request"),
  pageEvent(242.1, "response", { type: "Document", status: 200 }),
];
const { rows } = computeTimeline(actions, page);

test("a dev server start that times out is reported as app-not-ready", () => {
  const r = find(rows, "restart T1", "vite-start-command", "app-");
  assert.equal(r.to, "app-not-ready");
  assert.equal(r.ms, 122811);
});

test("each desktop launch reports its own outcome", () => {
  const launches = rows.filter((r) => r.trial === "hang T1" && r.from === "desktop-launch");
  assert.deepEqual(launches.map((r) => [r.to, r.ms]), [["app-ready", 14410], ["app-not-ready", 95822]]);
});

test("a readiness wait with no end event stays missing", () => {
  const r = find(rows, "switch T2", "vite-start-command", "app-ready or app-not-ready");
  assert.equal(r.to, "app-ready or app-not-ready (missing)");
  assert.equal(r.ms, null);
});

test("opening the picker is not credited with the confirmation's document request", () => {
  assert.equal(rows.some((r) => r.from === "menu-activate View item 3"), false);
  const r = find(rows, "switch T2", "picker-confirm", "document-request");
  assert.equal(r.ms, 40);
});

test("a trial that stopped early does not take the next trial's events", () => {
  assert.equal(rows.some((r) => r.trial === "restart T1" && r.from === "desktop-launch"), false);
});
