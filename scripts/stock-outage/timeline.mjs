#!/usr/bin/env node
// Computes trial timings from retained events only: timeline.mjs <evidence directory>
// Reads logs/actions.jsonl (harness actions, each timed when it happened) and
// logs/cdp-events.jsonl (Desktop's page events seen through DevTools) and prints, per trial, the
// interval between a named start event and the end event that actually followed it. Nothing is
// estimated: an interval whose end event is missing is reported as missing, and a readiness wait
// that timed out is reported as app-not-ready, never as app-ready.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const READY = new Set(["app-ready", "app-not-ready"]);

// The label for an interval's end: the event that ended it, or what was expected when none did.
const endLabel = (expected, event) => {
  if (!event) return `${expected} (missing)`;
  if (READY.has(event.action)) return event.action;
  if (event.action === "page-title") return `page-title ${event.title}`;
  return expected;
};

export function computeTimeline(actionRecords, pageRecords) {
  const actions = actionRecords.map((a) => ({ ...a, t: Date.parse(a.at), source: "action" }));
  const page = pageRecords
    .filter((e) => ["document-request", "response", "load"].includes(e.event) && (e.event !== "response" || e.type === "Document"))
    .map((e) => ({ ...e, t: Date.parse(e.at), source: "page" }));
  const events = [...actions, ...page].sort((a, b) => a.t - b.t);
  const after = (start, test, until = Infinity) => events.find((e) => e.t >= start.t && e.t <= until && test(e));
  const row = (trial, label, from, fromEvent, expected, toEvent) => ({
    trial,
    label,
    from,
    fromAt: fromEvent?.at ?? null,
    to: endLabel(expected, toEvent),
    toAt: toEvent?.at ?? null,
    ms: fromEvent && toEvent ? toEvent.t - fromEvent.t : null,
  });

  const rows = [];
  const trials = actions.filter((a) => a.action === "trial-start");
  for (const start of trials) {
    // A trial ends at its trial-end, or at the next trial-start when it stopped early.
    const end = actions.find((a) => a.t >= start.t && ((a.action === "trial-end" && a.trial === start.trial) || (a.action === "trial-start" && a !== start)));
    const until = end ? end.t : Infinity;
    const within = (test) => events.filter((e) => e.t >= start.t && e.t <= until && test(e));
    const name = `${start.trial} ${start.label ?? ""}`.trim();
    const readiness = (from) => after(from, (e) => READY.has(e.action), until);

    for (const sigint of within((e) => e.action === "vite-sigint")) {
      rows.push(row(name, start.label, "vite-sigint", sigint, "vite-stopped", after(sigint, (e) => e.action === "vite-stopped", until)));
    }
    // View item 3 opens the picker and requests no document; its picker-confirm is reported instead.
    const actionsWithDocument = (e) =>
      (e.action === "menu-activate" && e.viewItem !== "3") ||
      (e.action === "ui-clicktext" && /Use bundled frontend|Try again/.test(e.target)) ||
      e.action === "picker-confirm";
    for (const action of within(actionsWithDocument)) {
      const what = action.action === "menu-activate" ? `menu-activate View item ${action.viewItem}` : action.action === "picker-confirm" ? "picker-confirm" : `click ${action.target}`;
      // Every action is logged immediately before the key press or click it names.
      const req = after(action, (e) => e.event === "document-request", until);
      rows.push(row(name, start.label, what, action, "document-request", req));
      if (req) {
        const response = after(req, (e) => e.event === "response", until);
        rows.push(row(name, start.label, "document-request", req, `document response ${response?.status ?? "missing"}`, response));
        rows.push(row(name, start.label, "document-request", req, "load", after(req, (e) => e.event === "load", until)));
      }
      const ready = after(action, (e) => READY.has(e.action) || e.action === "page-title", until);
      rows.push(row(name, start.label, what, action, "app-ready, app-not-ready or page-title", ready));
    }
    for (const viteStart of within((e) => e.action === "vite-start-command")) {
      const req = after(viteStart, (e) => e.event === "document-request", until);
      rows.push(row(name, start.label, "vite-start-command", viteStart, "vite-port-open", after(viteStart, (e) => e.action === "vite-port-open", until)));
      const confirm = req && events.find((e) => e.action === "picker-confirm" && e.t >= viteStart.t && e.t <= req.t);
      rows.push(row(name, start.label, "vite-start-command", viteStart, confirm ? "document-request after picker-confirm" : "document-request without user action", req));
      rows.push(row(name, start.label, "vite-start-command", viteStart, "app-ready or app-not-ready", readiness(viteStart)));
    }
    for (const quit of within((e) => e.action === "quit-file-menu")) {
      rows.push(row(name, start.label, "quit-file-menu", quit, "desktop-exited", after(quit, (e) => e.action === "desktop-exited", until)));
    }
    for (const launch of within((e) => e.action === "desktop-launch")) {
      rows.push(row(name, start.label, "desktop-launch", launch, "app-ready or app-not-ready", readiness(launch)));
    }
  }
  return { trials: trials.length, rows };
}

export const formatRow = (r) =>
  `${r.trial.padEnd(26)} ${r.from} (${r.fromAt}) -> ${r.to} (${r.toAt ?? "-"}): ${r.ms === null ? "missing end event" : `${(r.ms / 1000).toFixed(3)} s`}`;

if (import.meta.main ?? process.argv[1]?.endsWith("timeline.mjs")) {
  const dir = process.argv[2] ?? "/evidence";
  const lines = (file) =>
    readFileSync(join(dir, "logs", file), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  const { trials, rows } = computeTimeline(lines("actions.jsonl"), lines("cdp-events.jsonl"));
  for (const r of rows) console.log(formatRow(r));
  console.error(JSON.stringify({ trials, rows: rows.length }));
}
