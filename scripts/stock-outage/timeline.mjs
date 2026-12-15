#!/usr/bin/env node
// Computes trial timings from retained events only: timeline.mjs <evidence directory>
// Reads logs/actions.jsonl (harness actions, each timed when it happened) and
// logs/cdp-events.jsonl (Desktop's page events seen through DevTools) and prints, per trial, the
// interval between a named start event and a named end event. Nothing is estimated: an interval
// whose end event is missing is reported as missing.
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
const actions = lines("actions.jsonl").map((a) => ({ ...a, t: Date.parse(a.at), source: "action" }));
const page = lines("cdp-events.jsonl")
  .filter((e) => ["document-request", "response", "load"].includes(e.event) && (e.event !== "response" || e.type === "Document"))
  .map((e) => ({ ...e, t: Date.parse(e.at), source: "page" }));
const events = [...actions, ...page].sort((a, b) => a.t - b.t);

const after = (start, test, until = Infinity) => events.find((e) => e.t >= start.t && e.t <= until && test(e));
const ms = (a, b) => (a && b ? b.t - a.t : null);
const row = (trial, label, from, fromEvent, to, toEvent) => ({
  to,
  trial,
  label,
  from,
  fromAt: fromEvent?.at ?? null,
  expected: to,
  toAt: toEvent?.at ?? null,
  ms: ms(fromEvent, toEvent),
});

const rows = [];
const trials = actions.filter((a) => a.action === "trial-start");
for (const start of trials) {
  // A trial ends at its trial-end, or at the next trial-start when it stopped early.
  const end = actions.find((a) => a.t >= start.t && ((a.action === "trial-end" && a.trial === start.trial) || (a.action === "trial-start" && a !== start)));
  const until = end ? end.t : Infinity;
  const within = (test) => events.filter((e) => e.t >= start.t && e.t <= until && test(e));
  const name = `${start.trial} ${start.label ?? ""}`.trim();

  for (const sigint of within((e) => e.action === "vite-sigint")) {
    rows.push(row(name, start.label, "vite-sigint", sigint, "vite-stopped", after(sigint, (e) => e.action === "vite-stopped", until)));
  }
  for (const menu of within((e) => e.action === "menu-activate" || (e.action === "ui-clicktext" && /Use bundled frontend|Try again/.test(e.target)) || e.action === "picker-confirm")) {
    const what = menu.action === "menu-activate" ? `menu-activate View item ${menu.viewItem}` : menu.action === "picker-confirm" ? "picker-confirm" : `click ${menu.target}`;
    // Every action is logged immediately before the key press or click it names.
    const req = after(menu, (e) => e.event === "document-request", until);
    const response = req && after(req, (e) => e.event === "response", until);
    const load = req && after(req, (e) => e.event === "load", until);
    rows.push(row(name, start.label, what, menu, "document-request", req));
    if (req) rows.push(row(name, start.label, "document-request", req, `document response ${response?.status ?? "missing"}`, response));
    if (req) rows.push(row(name, start.label, "document-request", req, "load", load));
    const ready = after(menu, (e) => e.action === "app-ready" || e.action === "app-not-ready" || e.action === "page-title", until);
    if (ready) rows.push(row(name, start.label, what, menu, ready.action === "page-title" ? `page-title ${ready.title}` : ready.action, ready));
  }
  for (const viteStart of within((e) => e.action === "vite-start-command")) {
    const req = after(viteStart, (e) => e.event === "document-request", until);
    rows.push(row(name, start.label, "vite-start-command", viteStart, "vite-port-open", after(viteStart, (e) => e.action === "vite-port-open", until)));
    const confirm = req && events.find((e) => e.action === "picker-confirm" && e.t >= viteStart.t && e.t <= req.t);
    rows.push(row(name, start.label, "vite-start-command", viteStart, confirm ? "document-request after picker-confirm" : "document-request without user action", req));
    rows.push(row(name, start.label, "vite-start-command", viteStart, "app-ready", after(viteStart, (e) => e.action === "app-ready" || e.action === "app-not-ready", until)));
  }
  for (const quit of within((e) => e.action === "quit-file-menu")) {
    rows.push(row(name, start.label, "quit-file-menu", quit, "desktop-exited", after(quit, (e) => e.action === "desktop-exited", until)));
  }
  for (const launch of within((e) => e.action === "desktop-launch")) {
    rows.push(row(name, start.label, "desktop-launch", launch, "app-ready", after(launch, (e) => e.action === "app-ready" || e.action === "app-not-ready", until)));
  }
}

for (const r of rows) {
  const value = r.ms === null ? "missing end event" : `${(r.ms / 1000).toFixed(3)} s`;
  console.log(`${r.trial.padEnd(26)} ${r.from} (${r.fromAt}) -> ${r.to} (${r.toAt ?? "-"}): ${value}`);
}
console.error(JSON.stringify({ trials: trials.length, rows: rows.length }));
