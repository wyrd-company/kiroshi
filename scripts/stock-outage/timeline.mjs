#!/usr/bin/env node
// Computes trial timings from retained events only: timeline.mjs <evidence directory>
// Reads logs/actions.jsonl (harness actions, each timed when it happened) and
// logs/cdp-events.jsonl (Desktop's page events seen through DevTools) and prints, per trial, the
// interval between an initiating action and the events that followed it. Every search stops at the
// next initiating action, so a later action's result is never credited to an earlier one. Nothing
// is estimated: an end event that did not occur before the next action is reported as absent, a
// readiness wait that timed out is reported as app-not-ready, and a DevTools readiness check is a
// DOM check, not a visual one.
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Actions a person or the harness took that start something new; each one bounds the search for
// the previous action's results.
export const INITIATING = new Set([
  "vite-sigint",
  "vite-start-command",
  "desktop-launch",
  "quit-file-menu",
  "quit-close-button",
  "menu-activate",
  "picker-confirm",
  "ui-click",
  "ui-clicktext",
  "settings-close-key",
  "send",
  "code-cache-set-aside",
  "code-cache-restored",
  "code-cache-removed",
]);
// Recorded outcomes of an action: DOM readiness, its timeout, the page title reached, or the title
// read after Try again.
const OUTCOMES = new Set(["app-ready", "app-not-ready", "page-title", "page-title-timeout", "after-try-again"]);

const outcomeLabel = (event) => {
  if (event.action === "page-title") return `page-title ${event.title}`;
  if (event.action === "after-try-again") return `after-try-again: ${event.title}`;
  if (event.action === "app-ready") return "app-ready (DOM check)";
  if (event.action === "app-not-ready") return "app-not-ready (DOM check timed out)";
  return event.action;
};

// The initiating actions that get rows of their own; any other initiating action only bounds.
const MEASURED = (a) =>
  ["vite-sigint", "vite-start-command", "desktop-launch", "quit-file-menu", "quit-close-button", "picker-confirm"].includes(a.action) ||
  (a.action === "menu-activate" && a.viewItem !== "3") ||
  ((a.action === "ui-click" || a.action === "ui-clicktext") && /Use bundled frontend|Try again|Settings/.test(a.target ?? ""));
const LOADS_DOCUMENT = (a) => ["vite-start-command", "menu-activate", "picker-confirm", "ui-click", "ui-clicktext"].includes(a.action);
const HAS_OUTCOME = (a) => LOADS_DOCUMENT(a) || a.action === "desktop-launch";

export function computeTimeline(actionRecords, pageRecords) {
  const actions = actionRecords.map((a) => ({ ...a, t: Date.parse(a.at), source: "action" }));
  const page = pageRecords
    .filter((e) => ["document-request", "response", "load"].includes(e.event) && (e.event !== "response" || e.type === "Document"))
    .map((e) => ({ ...e, t: Date.parse(e.at), source: "page" }));
  // Order by time; an action logged at the same millisecond as a page event comes first.
  const events = [...actions, ...page].sort((a, b) => a.t - b.t || (a.source === b.source ? 0 : a.source === "action" ? -1 : 1));
  events.forEach((e, i) => (e.seq = i));
  const rows = [];

  const trials = actions.filter((a) => a.action === "trial-start");
  for (const start of trials) {
    // A trial ends at its trial-end, or at the next trial-start when it stopped early.
    const trialEnd = events.find((e) => e.seq > start.seq && ((e.action === "trial-end" && e.trial === start.trial) || e.action === "trial-start"));
    const name = `${start.trial} ${start.label ?? ""}`.trim();
    const inTrial = events.filter((e) => e.seq > start.seq && (!trialEnd || e.seq < trialEnd.seq));

    for (const action of inTrial.filter((e) => INITIATING.has(e.action) && MEASURED(e))) {
      // Search only up to the next initiating action, so its results are never credited here.
      const next = inTrial.find((e) => e.seq > action.seq && INITIATING.has(e.action));
      const windowEvents = inTrial.filter((e) => e.seq > action.seq && (!next || e.seq < next.seq));
      const first = (test) => windowEvents.find(test);
      const what = action.action === "menu-activate" ? `menu-activate View item ${action.viewItem}` : action.target ? `${action.action} ${action.target}` : action.action;
      const absent = (expected) => `${expected} (none ${next ? `before ${next.action} at ${next.at}` : "before the trial ended"})`;
      const add = (expected, from, end, label) =>
        rows.push({
          trial: name,
          label: start.label,
          from: from === action ? what : from.event,
          fromAt: from.at,
          to: end ? (label ?? expected) : absent(expected),
          toAt: end?.at ?? null,
          ms: end ? end.t - from.t : null,
        });

      if (LOADS_DOCUMENT(action)) {
        // Each new document request cancels the one before, so a response or load belongs to a
        // request only when no later request came first.
        const requests = windowEvents.filter((e) => e.event === "document-request");
        add(action.action === "vite-start-command" ? "document-request without user action" : "document-request", action, requests[0]);
        if (requests.length > 1) add("document-request", action, requests.at(-1), `last of ${requests.length} document requests`);
        for (const req of [...new Set([requests[0], requests.at(-1)])].filter(Boolean)) {
          const nextRequest = requests.find((r) => r.seq > req.seq);
          const own = windowEvents.filter((e) => e.seq > req.seq && (!nextRequest || e.seq < nextRequest.seq));
          const response = own.find((e) => e.event === "response");
          const replaced = (expected) => `${expected} (none; the next document request at ${nextRequest.at} replaced it)`;
          const addForRequest = (expected, end, label) =>
            !end && nextRequest
              ? rows.push({ trial: name, label: start.label, from: "document-request", fromAt: req.at, to: replaced(expected), toAt: null, ms: null })
              : add(expected, req, end, label);
          addForRequest("document response", response, response && `document response ${response.status}`);
          addForRequest("load", own.find((e) => e.event === "load"));
        }
      }
      if (action.action === "vite-start-command") add("vite-port-open", action, first((e) => e.action === "vite-port-open"));
      if (action.action === "vite-sigint") add("vite-stopped", action, first((e) => e.action === "vite-stopped"));
      if (action.action.startsWith("quit-")) add("desktop-exited", action, first((e) => e.action === "desktop-exited"));
      if (HAS_OUTCOME(action)) {
        const outcome = first((e) => OUTCOMES.has(e.action));
        add("app-ready, app-not-ready, page-title or after-try-again", action, outcome, outcome && outcomeLabel(outcome));
      }
    }
  }
  return { trials: trials.length, rows };
}

export const formatRow = (r) =>
  `${r.trial.padEnd(26)} ${r.from} (${r.fromAt}) -> ${r.to} (${r.toAt ?? "-"}): ${r.ms === null ? "no end event" : `${(r.ms / 1000).toFixed(3)} s`}`;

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
