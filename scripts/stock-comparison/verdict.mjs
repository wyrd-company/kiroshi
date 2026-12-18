// Decides the stock comparison from what each arm observed. Pure functions, so the regression
// tests can run them on saved observations. See README.md in this folder.
//
// Each step of the scenario records, in each arm, its own checks (did the surface do what a user
// asked of it) and its facts (what the surface showed and kept: content, controls, persisted state,
// results, focus and layout). Parity compares the facts of the two arms after removing what differs
// between any two runs (ids, clocks, host names, worktree names) and Kiroshi's identity, which the
// identity audit records instead. Any other difference is a mismatch, and a mismatch is a stock
// parity failure until it is traced to a fix.
import { KIROSHI_UNOFFICIAL_NOTICE } from "../../derivation/web/kiroshi/brand.ts";

export const NOTICE = KIROSHI_UNOFFICIAL_NOTICE;
export const ARMS = ["bundled", "kiroshi"];

/**
 * Removes what differs between any two runs of the same scenario: generated ids, clock times,
 * elapsed times, the container's host name, which names Desktop's own environment, and the random
 * part of a worktree's name.
 */
export function normalizeText(text, { hosts = [] } = {}) {
  let value = String(text);
  for (const host of hosts.filter(Boolean)) value = value.split(host).join("<local-host>");
  return value
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "<id>")
    .replace(/\bt3-[0-9a-f]{8}-[0-9a-f]{16}\b/gu, "t3-<worktree>")
    .replace(/\bt3\/[0-9a-f]{8}\b/gu, "t3/<worktree>")
    .replace(/(?<!\d)\d{1,2}:\d{2}(:\d{2})?\s?(AM|PM)\b/gu, "<time>")
    .replace(/\b(\d+h\s?)?(\d+m\s?)?\d+(\.\d+)?s\b/gu, "<elapsed>")
    .replace(/\b\d+h\s?\d+m\b|\b\d+m\b(?= ago)/gu, "<elapsed>")
    .replace(/\b(\d+|a|an) (second|minute|hour|day)s? ago\b/gu, "<ago>")
    .replace(/\bjust now\b/giu, "<ago>")
    // A relative time on its own, as the sidebar shows beside each thread.
    .replace(/^(now|\d+[smhdw])$/gmu, "<ago>")
    .replace(/[ \t]+/gu, " ")
    .replace(/\s*\n\s*/gu, "\n")
    .trim();
}

/**
 * A view whose numbers change from one moment to the next, such as Settings → Diagnostics' resource
 * monitor or the usage page: its lines without numbers and its controls are compared; the lines
 * with numbers are kept under `_values`, which is not compared, with their digits masked.
 */
export function volatileView(entry, host) {
  const named = (line) => (host ? line.split(host).join("<local-host>") : line);
  const masked = (line) => named(line).replace(/\d+(?:[.,]\d+)*/gu, "#");
  const lines = entry.lines.map(named);
  return { ...entry, lines: lines.filter((line) => !/\d/u.test(line)), controls: entry.controls.map(masked), _values: lines.filter((line) => /\d/u.test(line)).map(masked) };
}

// The sections of Settings → Diagnostics, in the order the stock page shows them.
export const DIAGNOSTICS_SECTIONS = ["Resource monitor", "Resource History", "Trace Diagnostics", "Latest Failures"];

// Per-process and per-failure-row controls whose count depends on live OS processes and server
// trace failures; every other control on Settings → Diagnostics (such as Close, scope pickers,
// range buttons, Refresh, details buttons, Open logs folder, and environment buttons) is stable
// and compared with its state.
const DIAGNOSTICS_DYNAMIC_CONTROL = /^button: (?:Collapse |Expand |Send SIGINT\b|Send SIGKILL\b|Show full (?:error|message)\b|Hide full (?:error|message)\b|Copy trace ID\b)/u;

/**
 * Settings → Diagnostics is a live view of the machine: its processes, the samples the server took
 * when the machine was busy, and the server's own trace failures, with a control per process or
 * failure row. The view is compared by what the page says before its first section, which sections
 * it shows in order, and all stable controls with their states; live process/failure rows and
 * their per-row controls are recorded under `_lines`, `_controls` and `_dynamicControls`.
 */
export function diagnosticsView(entry, host) {
  const start = entry.lines.indexOf(DIAGNOSTICS_SECTIONS[0]);
  const lead = start >= 0 ? entry.lines.slice(0, start) : entry.lines;
  const named = (text) => (host ? text.split(host).join("<local-host>") : text);
  const allControls = (entry.controls ?? []).map(named);
  const controls = allControls.filter((control) => !DIAGNOSTICS_DYNAMIC_CONTROL.test(control));
  const dynamicControls = allControls.filter((control) => DIAGNOSTICS_DYNAMIC_CONTROL.test(control));
  return {
    route: entry.route,
    lead,
    sections: entry.lines.filter((line) => DIAGNOSTICS_SECTIONS.includes(line)),
    controls,
    _lines: start >= 0 ? entry.lines.slice(start) : [],
    _controls: allControls,
    _dynamicControls: dynamicControls,
  };
}

// Kiroshi's identity, which parity sets aside and the identity audit records. In the bundled
// frontend the sidebar draws the T3 wordmark beside "Code"; Kiroshi draws its mark beside
// "Kiroshi unofficial". Everywhere else the app's name is "T3 Code" or "Kiroshi", with the same
// release channel. The inherited T3 Chat preset was renamed to Rose on 2026-12-17 while keeping
// id "t3-chat" and stock colors; only those five Appearance preset contexts are set aside for
// parity so factual account or service references to T3 Chat are never masked.
const BRAND = /Kiroshi unofficial|\bKiroshi\b|\bT3 Code\b/gu;
const ROSE_PRESET_CONTEXTS = [
  [/^(?:T3 Chat|Rose)$/gmu, "<rose-preset>"],
  [/\bUse (?:T3 Chat|Rose) (light mode|dark mode|theme)\b/gu, "Use <rose-preset> $1"],
  [/\bDuplicate (?:T3 Chat|Rose)\b/gu, "Duplicate <rose-preset>"],
];

/** Replaces the app's name and the five intentional Rose preset contexts, and drops the notice, for parity. */
export function neutralizeBrand(text) {
  let value = String(text).split(NOTICE).join("").replace(BRAND, "<app>");
  for (const [pattern, replacement] of ROSE_PRESET_CONTEXTS) value = value.replace(pattern, replacement);
  return value.replace(/[ \t]+/gu, " ").replace(/\n{2,}/gu, "\n").trim();
}

/**
 * Every mention of the app's name in a text, with the rest of its line as context, up to `context`
 * characters on each side. A line that holds only the name, such as the heading over an agent's
 * reply, also names the line before it, so the context says where it stands.
 */
export function brandOccurrences(text, { context = 48 } = {}) {
  const source = normalizeText(String(text).split(NOTICE).join("<unofficial-build notice>"));
  const lines = source.split("\n");
  const found = [];
  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(/Kiroshi unofficial|\bKiroshi\b|\bT3 Code\b|\bT3\b/gu)) {
      const before = line.slice(Math.max(0, match.index - context), match.index);
      const after = line.slice(match.index + match[0].length, match.index + match[0].length + context);
      const alone = line.trim() === match[0] && index > 0 ? `${lines[index - 1].trim().slice(-context)} ¦ ` : "";
      found.push({ name: match[0], context: `${alone}${before}[${match[0]}]${after}`.replace(/\s+/gu, " ").trim() });
    }
  }
  return found;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Drops Kiroshi's notice row from a list of lines: the notice itself and the "Kiroshi" title of the
 * row Settings → About → Legal starts with. derivation/README.md lists where the notice shows.
 */
export function withoutNoticeRows(lines) {
  return lines.filter((line, index) => !(typeof line === "string" && (line === NOTICE || (line === "Kiroshi" && lines[index + 1] === NOTICE))));
}

/** Prepares an arm's facts for comparison: normalized text, the app's name set aside. */
export function comparable(value, options = {}) {
  if (typeof value === "string") return neutralizeBrand(normalizeText(value, options));
  if (Array.isArray(value)) return withoutNoticeRows(value).map((item) => comparable(item, options));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, comparable(item, options)]));
  return value;
}

/**
 * The differences between two arms' facts, each with its path. Arrays compare by position, so a
 * missing or extra item shows as the items that moved; layout boxes compare exactly.
 */
export function differences(bundled, kiroshi, path = "") {
  if (isObject(bundled) && isObject(kiroshi)) {
    // A key starting with "_" is recorded for the reader but not compared; its step says why.
    const keys = [...new Set([...Object.keys(bundled), ...Object.keys(kiroshi)])].filter((key) => !key.startsWith("_")).sort();
    return keys.flatMap((key) => differences(bundled[key], kiroshi[key], path ? `${path}.${key}` : key));
  }
  if (Array.isArray(bundled) && Array.isArray(kiroshi)) {
    const length = Math.max(bundled.length, kiroshi.length);
    const found = [];
    for (let index = 0; index < length; index += 1) found.push(...differences(bundled[index], kiroshi[index], `${path}[${index}]`));
    return found;
  }
  return JSON.stringify(bundled) === JSON.stringify(kiroshi) ? [] : [{ path, bundled: bundled ?? null, kiroshi: kiroshi ?? null }];
}

const hasCompleteNotice = (notice) => {
  if (!notice) return false;
  if (notice.includes("page text: full unofficial-build notice")) return true;
  const hasSidebarTitle = notice.includes("sidebar home link title:");
  const hasSidebarLabel = notice.includes("sidebar unofficial label:");
  if (hasSidebarTitle || hasSidebarLabel) return hasSidebarTitle && hasSidebarLabel;
  return true;
};

/**
 * The identity audit: every mention of the app's name each arm showed, by step and surface. A
 * mention Kiroshi shows exactly where the bundled frontend shows the same text is inherited; one
 * Kiroshi changed or added is Kiroshi's own. Every mention of T3 Code that Kiroshi shows must be
 * in `review`, the reviewed contexts with the reason from derivation/branding-review.json that
 * allows it; any other is unreviewed and keeps the audit open.
 */
export function identityAudit(steps, review) {
  const reviewed = new Map(review.contexts.map((entry) => [entry.context, entry]));
  const rows = [];
  for (const step of steps) {
    // Only what Kiroshi showed: the Kiroshi arm starts and ends on the bundled frontend.
    if (step.kiroshi?.frontend !== "kiroshi") continue;
    for (const surface of step.kiroshi?.identity ?? []) {
      const bundledSurface = step.bundled?.identity?.find((candidate) => candidate.surface === surface.surface);
      const stockContexts = new Set((bundledSurface?.occurrences ?? []).map((occurrence) => occurrence.context));
      for (const occurrence of surface.occurrences) {
        const kind = occurrence.name.startsWith("Kiroshi") ? "kiroshi" : stockContexts.has(occurrence.context) ? "inherited" : "changed";
        const entry = reviewed.get(occurrence.context) ?? null;
        rows.push({ step: step.id, surface: surface.surface, name: occurrence.name, context: occurrence.context, kind, reason: entry?.reason ?? null, question: entry?.question ?? null });
      }
      rows.push(...[{ step: step.id, surface: surface.surface, notice: surface.notice }].filter((row) => hasCompleteNotice(row.notice)).map((row) => ({ ...row, kind: "notice" })));
    }
  }
  const mentions = rows.filter((row) => row.kind !== "notice");
  const distinct = new Map();
  for (const row of mentions) {
    const key = `${row.name}\u0000${row.context}`;
    if (!distinct.has(key)) distinct.set(key, { ...row, steps: [] });
    distinct.get(key).steps.push(`${row.step} (${row.surface})`);
  }
  const own = (row) => row.name === "Kiroshi" || row.name === "Kiroshi unofficial";
  // A reviewed context without a reason carries the question it raises for the operator.
  const awaiting = [...distinct.values()].filter((row) => !own(row) && !row.reason && row.question);
  const unreviewed = [...distinct.values()].filter((row) => !own(row) && !row.reason && !row.question);
  const unknownReasons = review.contexts.filter((entry) => (entry.reason || !entry.question) && !review.reasons.includes(entry.reason));
  const approvedNoticeExceptions = new Set((review.noticeExceptions ?? []).map((entry) => entry.surface));
  const kiroshiSurfaces = steps
    .filter((step) => step.kiroshi?.frontend === "kiroshi")
    .flatMap((step) => (step.kiroshi.identity ?? []).map((surface) => ({ label: `${step.id} (${surface.surface})`, ...surface })));
  const offscreenSidebar = kiroshiSurfaces
    .filter((surface) => !hasCompleteNotice(surface.notice) && surface.sidebarOffscreen && hasCompleteNotice(surface.offscreenNotice))
    .map((surface) => surface.label);
  const withoutNotice = kiroshiSurfaces
    .filter((surface) => !hasCompleteNotice(surface.notice) && !(surface.sidebarOffscreen && hasCompleteNotice(surface.offscreenNotice)))
    .map((surface) => surface.label);
  const unexpectedWithoutNotice = withoutNotice.filter((surface) => !approvedNoticeExceptions.has(surface));
  return {
    surfaces: kiroshiSurfaces.length,
    offscreenSidebar,
    withoutNotice,
    approvedNoticeExceptions: withoutNotice.filter((surface) => approvedNoticeExceptions.has(surface)),
    unexpectedWithoutNotice,
    mentions: [...distinct.values()],
    notices: rows.filter((row) => row.kind === "notice"),
    unreviewed,
    awaiting,
    unknownReasons,
    passed: unreviewed.length === 0 && awaiting.length === 0 && unknownReasons.length === 0 && unexpectedWithoutNotice.length === 0,
  };
}

const RANK = { passed: 0, deferred: 1, "pending-decision": 2, blocked: 3, failed: 4 };
export const worst = (results) => results.reduce((current, next) => (RANK[next] > RANK[current] ? next : current), "passed");

/**
 * Settles the comparison. A step fails when either arm failed one of its own checks, either arm
 * could not run it, or the arms' facts differ. Kiroshi's identity is audited apart. The result is
 * the worst of the steps and the audit; `gaps` lists what the comparison did not cover, which the
 * report names and which never counts as a pass.
 */
export function settle({ steps, review, gaps = [], hosts = {}, expectedSteps = null, stepsFilter = null, notes = [] }) {
  const settled = steps.map((step) => {
    const failures = [];
    for (const arm of ARMS) {
      const observed = step[arm];
      if (!observed) {
        failures.push(`${arm}: the step did not run`);
        continue;
      }
      if (observed.error) failures.push(`${arm}: ${observed.error}`);
      for (const item of observed.checks ?? []) if (!item.ok) failures.push(`${arm}: ${item.name}: ${item.observed}`);
    }
    const mismatches = step.bundled && step.kiroshi ? differences(comparable(step.bundled.facts ?? {}, { hosts: [hosts.bundled] }), comparable(step.kiroshi.facts ?? {}, { hosts: [hosts.kiroshi] })) : [];
    const result = failures.length || mismatches.length ? "failed" : "passed";
    return { id: step.id, title: step.title, surfaces: step.surfaces ?? [], result, failures, mismatches };
  });
  const identity = identityAudit(steps, review);
  const incompleteReasons = [];
  if (stepsFilter) incompleteReasons.push(`filtered by --steps ${stepsFilter}`);
  if (steps.length === 0) incompleteReasons.push("no steps ran");
  else if (expectedSteps !== null && steps.length !== expectedSteps) incompleteReasons.push(`only ${steps.length} of ${expectedSteps} steps ran`);
  if (notes.some((note) => note.startsWith("Stopped"))) incompleteReasons.push("stopped before completion");
  const results = [...settled.map((step) => step.result), identity.passed ? "passed" : "pending-decision", ...(incompleteReasons.length ? ["failed"] : [])];
  return { result: worst(results), incompleteReasons, steps: settled, identity, gaps, passed: settled.filter((step) => step.result === "passed").length, total: settled.length };
}

const cell = (value) => String(value ?? "").replace(/\|/gu, "\\|").replace(/\n/gu, " ");

/** The report a reviewer reads: inputs, each step, mismatches, the identity audit and gaps. */
export function reportMarkdown(results, settled) {
  const verdict = results.result ?? settled.result;
  const lines = [`# Stock comparison: ${verdict}`, ""];
  const provenance = results.provenance ?? {};
  lines.push(`Kiroshi revision \`${provenance.kiroshiRevision ?? "unknown"}\`, release input \`${provenance.releaseInput?.tag ?? "?"}\` at \`${provenance.releaseInput?.commit ?? "?"}\`. Started ${results.startedAt}, finished ${results.finishedAt ?? "?"}.`, "");
  if (settled.incompleteReasons?.length) lines.push(`Incomplete run (${settled.incompleteReasons.join("; ")}).`, "");
  if (provenance.builds) lines.push(`Build: \`${provenance.builds.kiroshi?.listingSha256}\` (${provenance.builds.kiroshi?.files} files, built at \`${provenance.builds.kiroshi?.revision}\`${provenance.builds.kiroshi?.sameRevision ? "" : ", same build inputs"}). Image \`${provenance.image?.name}\` with Desktop and server \`${provenance.releaseInput?.version}\`.`, "");
  for (const arm of ARMS) {
    const setup = results.arms?.[arm];
    if (setup) lines.push(`- **${arm}**: ${setup.description}`);
  }
  lines.push("", `${settled.passed} of ${settled.total} steps passed in both arms with the same facts.`, "", "| Step | Surfaces | Result | Failures and mismatches |", "| --- | --- | --- | --- |");
  for (const step of settled.steps) {
    const notes = [...step.failures, ...step.mismatches.map((mismatch) => `${mismatch.path}: bundled ${JSON.stringify(mismatch.bundled)}, Kiroshi ${JSON.stringify(mismatch.kiroshi)}`)];
    lines.push(`| \`${step.id}\` ${cell(step.title)} | ${cell(step.surfaces.join(", "))} | ${step.result} | ${cell(notes.join("; ").slice(0, 1500))} |`);
  }
  lines.push("", "## Identity", "");
  lines.push(`Every mention of the app's name Kiroshi shows, by kind: \`kiroshi\` is Kiroshi's own name, \`inherited\` the same text the bundled frontend shows there, \`changed\` text Kiroshi shows differently. Each mention of T3 Code needs a reason from \`derivation/branding-review.json\` in \`identity-review.json\`, or a question for the operator. ${settled.identity.unreviewed.length} unreviewed, ${settled.identity.awaiting.length} for the operator.`, "", "| Name | Context | Kind | Reason | Where |", "| --- | --- | --- | --- | --- |");
  for (const row of settled.identity.mentions) lines.push(`| ${cell(row.name)} | ${cell(row.context)} | ${row.kind} | ${row.reason ?? (row.name.startsWith("Kiroshi") ? "Kiroshi's name" : row.question ? `**for the operator**: ${cell(row.question)}` : "**unreviewed**")} | ${cell(row.steps.slice(0, 4).join(", "))}${row.steps.length > 4 ? ` and ${row.steps.length - 4} more` : ""} |`);
  lines.push("", "Where the unofficial-build notice appears, on every surface Kiroshi showed:", "", "| Notice | Surfaces |", "| --- | --- |");
  const byNotice = new Map();
  for (const row of settled.identity.notices) byNotice.set(row.notice, [...(byNotice.get(row.notice) ?? []), `${row.step} (${row.surface})`]);
  for (const [notice, where] of byNotice) lines.push(`| ${cell(notice)} | ${where.length} surfaces: ${cell(where.join(", "))} |`);
  const surfacesRead = settled.identity.surfaces;
  if (surfacesRead) {
    const offscreen = settled.identity.offscreenSidebar ?? [];
    const approved = settled.identity.approvedNoticeExceptions ?? [];
    const unexpected = settled.identity.unexpectedWithoutNotice ?? [];
    const parts = [`Kiroshi surfaces read: ${surfacesRead}; with a visible notice: ${settled.identity.notices.length}.`];
    if (offscreen.length) parts.push(`Sidebar collapsed offscreen (notice present on collapsed sidebar, not on screen): ${offscreen.length} (${offscreen.join(", ")}).`);
    if (approved.length) parts.push(`Approved exception: ${approved.join(", ")}.`);
    if (unexpected.length) parts.push(`**Unexpected surfaces without a notice**: ${unexpected.join(", ")}.`);
    else if (settled.identity.withoutNotice.length === 0) parts.push("Without one: none.");
    lines.push("", parts.join(" "));
  }
  lines.push("", "## Document loads", "", "Each new document the scenario loaded, from the trigger until the window passed the usable check and until it visibly showed the sidebar's text.", "", "| Arm | Step | DOM ready | Visible |", "| --- | --- | --- | --- |");
  for (const load of results.loads ?? []) lines.push(`| ${load.arm} | \`${load.step}\` | ${load.domReadyMs ?? "not usable"} ms | ${load.visibleMs ?? "?"} ms |`);
  // Surfaces that took noticeably longer to settle in one arm: not a parity failure, but visible.
  const slow = [];
  for (const step of results.steps ?? []) {
    const bundledTimes = new Map((step.bundled?.timing ?? []).map((item) => [item.surface, item]));
    for (const item of step.kiroshi?.timing ?? []) {
      const other = bundledTimes.get(item.surface);
      if (other && (Math.abs(item.settledMs - other.settledMs) >= 2000 || item.settled !== other.settled)) slow.push(`| \`${step.id}\` | ${cell(item.surface)} | ${other.settledMs} ms${other.settled ? "" : ", unsettled"} | ${item.settledMs} ms${item.settled ? "" : ", unsettled"} |`);
    }
  }
  lines.push("", "## Time to settle", "", "Each read waits until two reads 700 ms apart agree, up to 8 seconds. Surfaces whose time differed by 2 seconds or more between the arms, or that settled in only one:", "", ...(slow.length ? ["| Step | Surface | Bundled | Kiroshi |", "| --- | --- | --- | --- |", ...slow] : ["None."]));
  lines.push("", "## Side by side", "", "Each arm's screen at the end of each step, for reading the two frontends together. A screenshot shows what was on screen; the facts above are what was compared.", "", "| Step | Bundled | Kiroshi |", "| --- | --- | --- |");
  for (const step of results.steps ?? []) lines.push(`| \`${step.id}\` | ${step.bundled?.screenshot ? `[bundled](bundled/${step.bundled.screenshot})` : "none"} | ${step.kiroshi?.screenshot ? `[Kiroshi](kiroshi/${step.kiroshi.screenshot})` : "none"} |`);
  lines.push("", "## Not covered here", "");
  for (const gap of settled.gaps) lines.push(`- ${gap}`);
  if (results.notes?.length) lines.push("", "## Notes", "", ...results.notes.map((note) => `- ${note}`));
  return `${lines.join("\n")}\n`;
}
