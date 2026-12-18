// The cross-release check's prescribed matrix, and the rules that settle a run from its own recorded
// sources rather than from the summaries it saved: each Desktop's watch requests read from its own
// network log, each Desktop's own record of the documents its window loaded, and the timed load rows.
// A run is held to the matrix whatever arrays it saved, so a deleted part, trial, record, row or
// source can never pass. Missing proof blocks; a contradiction fails. The live run and reassessment
// apply exactly these rules. See cross-release.mjs and README.md in this folder.
import { checkpointProblems, watchProblems, watchState } from "./transitions.mjs";

export const CROSS_RELEASE_KIND = "kiroshi-signed-cross-release-check";
export const SIDES = ["older", "newer"];
/** The parts a cross-release run must hold, each once. */
export const CROSS_PARTS = ["provenance", "setup", "version-mismatch", "cross-version-promotion", "cross-version-rollback"];
/** The promotion trials, each followed by its rollback: both probes in both intervals, then the rollback's variant start. */
export const TRIALS = [
  { key: "navigate-1", probe: "navigate", interval: 1, variant: false },
  { key: "navigate-2", probe: "navigate", interval: 2, variant: false },
  { key: "reload-1", probe: "reload", interval: 1, variant: false },
  { key: "reload-2", probe: "reload", interval: 2, variant: false },
  { key: "variant", probe: null, interval: null, variant: true },
];
export const trialKey = (trial) => (trial?.variant === true ? "variant" : `${trial?.probe}-${trial?.interval}`);
const PROMOTION = "cross-version-promotion";
const ROLLBACK = "cross-version-rollback";

/**
 * Every new document the case prescribes, in the order each Desktop loads it: { part, desktop,
 * step, kind }. A step names one document across the run; the live run tags each load row with it.
 */
export function prescribedDocuments() {
  const documents = [
    { part: "setup", desktop: "older", step: "start", kind: "bundled" },
    { part: "setup", desktop: "newer", step: "start", kind: "bundled" },
    { part: "version-mismatch", desktop: "newer", step: "selection", kind: "mismatch" },
    { part: "version-mismatch", desktop: "newer", step: "restore", kind: "bundled" },
    { part: PROMOTION, desktop: "older", step: "first selection", kind: "kiroshi" },
  ];
  for (const trial of TRIALS) {
    const add = (desktop, what, kind) => documents.push({ part: PROMOTION, desktop, step: `${trial.key}: ${what}`, kind });
    if (trial.probe === "reload") add("older", "reload probe", "unavailable");
    add("older", "promotion", "mismatch");
    if (!trial.variant) add("older", "older restores", "bundled");
    add("newer", "newer chooses", "kiroshi");
    add("newer", "rollback", "mismatch");
    if (trial.variant) add("older", "rollback", "kiroshi");
    add("newer", "newer restores", "bundled");
    if (!trial.variant) add("older", "older chooses", "kiroshi");
  }
  documents.push({ part: ROLLBACK, desktop: "older", step: "end restart", kind: "kiroshi" });
  return documents;
}

/**
 * Every watch transition the case prescribes, with the part that settles it, where its record is,
 * and what each Desktop must do: follow (accept its own watch before the document `documents`
 * names), stay idle (ask for and hold none), or hold the watch it accepted earlier. A checkpoint is
 * a Restore Bundled Frontend, after which each Desktop must follow with `expected` watches and the
 * restored Desktop ask for none until its user chooses the service again.
 */
export function prescribedTransitions() {
  const transitions = [
    { type: "evidence", part: "version-mismatch", field: "selection", label: "the newer Desktop's first selection", roles: { older: "idle", newer: "follows" }, documents: { newer: "selection" }, choice: "newer" },
    { type: "checkpoint", part: "version-mismatch", field: "restore", label: "the newer Desktop's Restore Bundled Frontend", side: "newer", expected: { older: 0, newer: 0 }, document: "restore" },
    { type: "evidence", part: "version-mismatch", field: "handover", label: "the restart no Desktop follows", roles: { older: "idle", newer: "idle" }, documents: {} },
  ];
  for (const trial of TRIALS) {
    const key = trial.key;
    const at = { trial: key, source: PROMOTION };
    if (key === TRIALS[0].key) transitions.push({ type: "evidence", part: PROMOTION, ...at, field: "olderSelection", label: `${key}: the older Desktop's first selection`, roles: { older: "follows", newer: "idle" }, documents: { older: "first selection" }, choice: "older" });
    transitions.push({ type: "evidence", part: PROMOTION, ...at, field: "promotion", label: `cross-version promotion, ${key}`, roles: { older: "follows", newer: "idle" }, documents: { older: `${key}: promotion` }, handover: true });
    if (!trial.variant) transitions.push({ type: "checkpoint", part: PROMOTION, ...at, field: "olderRestore", label: `${key}: the older Desktop's Restore Bundled Frontend`, side: "older", expected: { older: 0, newer: 0 }, document: `${key}: older restores` });
    transitions.push({ type: "evidence", part: PROMOTION, ...at, field: "newerReturn", label: `${key}: the newer Desktop chooses the service`, roles: { older: trial.variant ? "holds" : "idle", newer: "follows" }, documents: { newer: `${key}: newer chooses` }, choice: "newer" });
    transitions.push({ type: "evidence", part: ROLLBACK, ...at, field: "rollback", label: `cross-version rollback after ${key}`, roles: { older: trial.variant ? "follows" : "idle", newer: "follows" }, documents: trial.variant ? { newer: `${key}: rollback`, older: `${key}: rollback` } : { newer: `${key}: rollback` }, handover: true });
    transitions.push({ type: "checkpoint", part: ROLLBACK, ...at, field: "newerRestore", label: `${key}: the newer Desktop's Restore Bundled Frontend`, side: "newer", expected: { older: trial.variant ? 1 : 0, newer: 0 }, document: `${key}: newer restores` });
    if (!trial.variant) transitions.push({ type: "evidence", part: ROLLBACK, ...at, field: "olderReturn", label: `${key}: the older Desktop chooses the service`, roles: { older: "follows", newer: "idle" }, documents: { older: `${key}: older chooses` }, choice: "older" });
  }
  transitions.push({ type: "evidence", part: ROLLBACK, field: "handover", label: "the end-state restart", roles: { older: "follows", newer: "idle" }, documents: { older: "end restart" }, handover: true });
  return transitions;
}

/** Every `load` object with an index anywhere in a value, the documents its records refer to. */
function referencedLoads(value, found = []) {
  if (Array.isArray(value)) for (const item of value) referencedLoads(item, found);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "load" && item && typeof item === "object" && typeof item.index === "number") found.push(item);
      else if (key !== "events") referencedLoads(item, found);
    }
  }
  return found;
}

/**
 * Settles a cross-release run against the matrix from its own recorded sources. Returns, for each
 * prescribed part, `{ violations, missing, settle }`: contradictions that fail it, proof that is
 * not recorded and blocks it, and the handover records whose own Desktops' watches showed the
 * case, to which a recorded decision may then apply.
 */
export function crossReleaseFindings(results) {
  const findings = Object.fromEntries(CROSS_PARTS.map((name) => [name, { violations: [], missing: [], settle: [] }]));
  const parts = results.parts ?? [];
  // A part assess() added only because the run lacks it holds nothing.
  const named = (name) => parts.filter((part) => part.part === name && !part.missingPart);
  for (const name of CROSS_PARTS) {
    const count = named(name).length;
    if (count === 0) findings[name].missing.push(`the ${name} part`);
    if (count > 1) findings[name].violations.push(`the ${name} part appears ${count} times`);
  }

  // The trial matrix, held to the prescribed list, not to the arrays the run saved.
  const trialsOf = (name) => {
    const byKey = new Map();
    for (const trial of named(name)[0]?.trials ?? []) {
      const key = trialKey(trial);
      if (!TRIALS.some((item) => item.key === key)) findings[name].violations.push(`a trial the matrix does not prescribe: ${JSON.stringify({ probe: trial.probe ?? null, interval: trial.interval ?? null, variant: trial.variant ?? null })}`);
      else if (byKey.has(key)) findings[name].violations.push(`trial ${key} appears more than once`);
      else byKey.set(key, trial);
    }
    if (named(name).length) for (const trial of TRIALS) if (!byKey.has(trial.key)) findings[name].missing.push(`trial ${trial.key}`);
    return byKey;
  };
  const promotionTrials = trialsOf(PROMOTION);
  const rollbackTrials = trialsOf(ROLLBACK);
  for (const trial of TRIALS) {
    const [promoted, rolledBack] = [promotionTrials.get(trial.key), rollbackTrials.get(trial.key)];
    if (promoted && rolledBack) for (const field of ["rollback", "newerRestore", "olderReturn"]) if (JSON.stringify(promoted[field] ?? null) !== JSON.stringify(rolledBack[field] ?? null)) findings[ROLLBACK].violations.push(`trial ${trial.key}: its ${field} differs from the one cross-version-promotion recorded`);
  }

  // The timed rows: one per prescribed document, of the prescribed kind, timed, in order, with no
  // row the case does not prescribe, and as many as each Desktop's own record of its documents.
  const rows = results.loads ?? [];
  const documents = prescribedDocuments();
  const rowOf = new Map();
  for (const name of CROSS_PARTS.filter((item) => item !== "provenance")) {
    const part = named(name)[0];
    for (const side of SIDES) {
      const expected = documents.filter((document) => document.part === name && document.desktop === side);
      const actual = rows.filter((row) => row.part === name && row.desktop === side);
      const found = findings[name];
      for (const document of expected) {
        const matches = actual.filter((row) => row.step === document.step);
        if (matches.length === 0) {
          found.missing.push(`the timed row of the ${side} Desktop's ${document.step} document`);
          continue;
        }
        if (matches.length > 1) found.violations.push(`${matches.length} rows for the ${side} Desktop's ${document.step} document`);
        const row = matches[0];
        if (row.kind !== document.kind) found.violations.push(`the ${side} Desktop's ${document.step} document is ${row.kind}, not ${document.kind}`);
        if (row.usable !== true || typeof row.domReadyMs !== "number" || typeof row.visibleMs !== "number" || typeof row.timeOrigin !== "number") found.violations.push(`the ${side} Desktop's ${document.step} document lacks ${row.usable !== true ? "its landing" : typeof row.domReadyMs !== "number" ? "its DOM check time" : typeof row.visibleMs !== "number" ? "its visible frame time" : "its start"}`);
        if (matches.length === 1) rowOf.set(`${side}|${document.step}`, row);
      }
      // A row without a step comes from a run saved before rows named their document: unattributable,
      // so missing proof. A row naming a step the case does not prescribe here is a contradiction.
      const untagged = actual.filter((row) => typeof row.step !== "string");
      if (untagged.length) found.missing.push(`which prescribed document each of the ${side} Desktop's ${untagged.length} untagged rows is`);
      for (const row of actual) if (typeof row.step === "string" && !expected.some((document) => document.step === row.step)) found.violations.push(`a ${side} Desktop row the case does not prescribe here: ${row.trigger ?? row.step}`);
      const starts = expected.map((document) => rowOf.get(`${side}|${document.step}`)?.timeOrigin).filter((start) => typeof start === "number");
      if (starts.some((start, index) => index > 0 && start <= starts[index - 1])) found.violations.push(`the ${side} Desktop's documents are not in the prescribed order`);
      if (name === "setup" || !part) continue;
      const events = results.documentEvents?.[side];
      if (!Array.isArray(events)) found.missing.push(`the ${side} Desktop's own record of the documents it loaded`);
      else if (part.startedAt && part.finishedAt) {
        const [from, to] = [Date.parse(part.startedAt), Date.parse(part.finishedAt)];
        const loaded = new Set(events.filter((event) => event.ms >= from && event.ms <= to).map((event) => event.ms)).size;
        if (loaded !== expected.length) found.violations.push(`the ${side} Desktop loaded ${loaded} documents in ${name} and the case prescribes ${expected.length}`);
        // The count the run saved must be the one its sources give.
        const saved = part.documentCounts?.[side];
        if (!saved) found.missing.push(`the ${side} Desktop's saved count of documents in ${name}`);
        else if (saved.loaded !== loaded || saved.recorded !== actual.length) found.violations.push(`the ${side} Desktop's saved count of documents in ${name}, ${JSON.stringify(saved)}, is not the ${loaded} loaded and ${actual.length} recorded`);
      } else found.missing.push(`the ${name} part's start and end`);
    }
  }
  // Every row's number is unique, and every document a record refers to is that row.
  const byIndex = new Map();
  for (const row of rows) {
    if (byIndex.has(row.index)) findings[row.part]?.violations.push(`two rows are numbered ${row.index}`);
    byIndex.set(row.index, row);
  }
  for (const name of CROSS_PARTS) {
    for (const load of referencedLoads(named(name))) {
      const row = byIndex.get(load.index);
      if (!row || row.part !== load.part || row.desktop !== load.desktop || row.timeOrigin !== load.timeOrigin || row.kind !== load.kind) findings[name].violations.push(`a record refers to document row ${load.index}, which ${row ? "is another document" : "is not recorded"}`);
    }
  }

  // A record must refer to the row of the document it made, and say what the sources say.
  const refersTo = (found, label, load, side, step) => {
    const row = rowOf.get(`${side}|${step}`);
    if (!row) return;
    if (!load || load.index !== row.index || load.timeOrigin !== row.timeOrigin || load.desktop !== row.desktop) found.violations.push(`${label}: its record does not refer to the ${side} Desktop's ${step} row`);
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const savedDesk = (desk) => desk && { follows: desk.follows, expectedHeld: desk.expectedHeld, documentMs: desk.documentMs, accepted: (desk.accepted ?? []).map(({ startMs, headersMs }) => ({ startMs, headersMs })), requested: desk.requested, held: desk.held, lingering: desk.lingering };

  // Each Desktop's own watches, recounted from its own requests for every prescribed transition.
  const sources = results.watchRequests ?? {};
  const transitions = prescribedTransitions();
  const recordOf = (transition) => {
    if (!transition.trial) return named(transition.part)[0]?.[transition.field] ?? null;
    return promotionTrials.get(transition.trial)?.[transition.field] ?? null;
  };
  const restoresOf = (side) => transitions.filter((item) => item.type === "checkpoint" && item.side === side).map((item) => recordOf(item)?.checkpoint?.fromMs).filter((at) => typeof at === "number").sort((a, b) => a - b);
  const choicesOf = (side) => transitions.filter((item) => item.choice === side).map((item) => recordOf(item)?.watchEvidence?.fromMs).filter((at) => typeof at === "number").sort((a, b) => a - b);
  const lastRestore = (side, atMs) => restoresOf(side).filter((at) => at < atMs).at(-1) ?? null;
  const endMs = Date.parse(results.finishedAt ?? "") || Number.POSITIVE_INFINITY;
  for (const transition of transitions) {
    const found = findings[transition.part];
    const record = recordOf(transition);
    if (!record) {
      // A missing promotion trial is already missing in its own part; the rollback part needs it too.
      if (transition.part === ROLLBACK || !transition.trial || promotionTrials.has(transition.trial)) found.missing.push(`the record of ${transition.label}`);
      continue;
    }
    const unread = SIDES.filter((side) => !Array.isArray(sources[side]));
    if (unread.length) {
      found.missing.push(`${transition.label}: the ${unread.join(" and ")} Desktop's own watch requests`);
      continue;
    }
    if (transition.type === "checkpoint") {
      const checkpoint = record.checkpoint;
      if (![checkpoint?.fromMs, checkpoint?.atMs, checkpoint?.serviceOpen].every((value) => typeof value === "number")) {
        found.missing.push(`${transition.label}: the moment of the restore, the check after it and the service's open watches`);
        continue;
      }
      const states = Object.fromEntries(SIDES.map((side) => [side, watchState(sources[side], { fromMs: checkpoint.fromMs, toMs: checkpoint.atMs, restoredAtMs: side === transition.side ? checkpoint.fromMs : lastRestore(side, checkpoint.atMs) })]));
      const untilMs = Math.min(endMs, ...choicesOf(transition.side).filter((at) => at > checkpoint.fromMs));
      const problems = checkpointProblems({
        label: transition.label,
        side: transition.side,
        fromMs: checkpoint.fromMs,
        atMs: checkpoint.atMs,
        expected: transition.expected,
        held: Object.fromEntries(SIDES.map((side) => [side, states[side].held])),
        lingering: Object.fromEntries(SIDES.map((side) => [side, states[side].lingering])),
        requested: Object.fromEntries(SIDES.map((side) => [side, states[side].requested])),
        serviceOpen: checkpoint.serviceOpen,
        quiet: { untilMs, requested: sources[transition.side].filter((watch) => watch.startMs >= checkpoint.fromMs && watch.startMs < untilMs).length },
      });
      if (problems.length) found.violations.push(`${transition.label}: ${problems.join("; ")}`);
      refersTo(found, transition.label, record.load, transition.side, transition.document);
      const recounted = { expected: transition.expected, held: Object.fromEntries(SIDES.map((side) => [side, states[side].held])), lingering: Object.fromEntries(SIDES.map((side) => [side, states[side].lingering])), requested: Object.fromEntries(SIDES.map((side) => [side, states[side].requested])), quietRequested: sources[transition.side].filter((watch) => watch.startMs >= checkpoint.fromMs && watch.startMs < untilMs).length };
      const saved = { expected: checkpoint.expected, held: checkpoint.held, lingering: checkpoint.lingering, requested: checkpoint.requested, quietRequested: checkpoint.quiet?.requested };
      if (!same(saved, recounted)) found.violations.push(`${transition.label}: the saved checkpoint ${JSON.stringify(saved)} is not what the Desktops' own requests and the matrix give, ${JSON.stringify(recounted)}`);
      continue;
    }
    const evidence = record.watchEvidence;
    if (typeof evidence?.fromMs !== "number" || typeof evidence?.toMs !== "number") {
      found.missing.push(`${transition.label}: its window`);
      continue;
    }
    const absent = Object.entries(transition.documents).filter(([side, step]) => !rowOf.get(`${side}|${step}`));
    if (absent.length) {
      found.missing.push(`${transition.label}: the timed ${absent.map(([side]) => side).join(" and ")} document its watch must precede`);
      continue;
    }
    const desktops = Object.fromEntries(SIDES.map((side) => {
      const role = transition.roles[side];
      const documentMs = transition.documents[side] ? rowOf.get(`${side}|${transition.documents[side]}`).timeOrigin : null;
      return [side, { follows: role === "follows", documentMs, expectedHeld: role === "idle" ? 0 : 1, ...watchState(sources[side], { fromMs: evidence.fromMs, toMs: evidence.toMs, restoredAtMs: lastRestore(side, evidence.toMs) }) }];
    }));
    const problems = watchProblems({ fromMs: evidence.fromMs, toMs: evidence.toMs, service: evidence.service, desktops });
    for (const [side, desk] of Object.entries(desktops)) if (desk.follows && (desk.documentMs < evidence.fromMs || desk.documentMs > evidence.toMs)) problems.push(`${side}: its document began outside the transition's window`);
    // The record the run saved must hold both Desktops and say what their own requests say.
    for (const side of SIDES) {
      if (!evidence.desktops?.[side]) problems.push(`the saved record has no ${side} Desktop`);
      else if (!same(savedDesk(evidence.desktops[side]), savedDesk(desktops[side]))) problems.push(`the saved ${side} Desktop ${JSON.stringify(savedDesk(evidence.desktops[side]))} is not what its own requests give, ${JSON.stringify(savedDesk(desktops[side]))}`);
    }
    const extra = Object.keys(evidence.desktops ?? {}).filter((side) => !SIDES.includes(side));
    if (extra.length) problems.push(`the saved record names Desktops the case does not have: ${extra.join(", ")}`);
    for (const [side, step] of Object.entries(transition.documents)) refersTo(found, transition.label, record.desktops ? record.desktops[side]?.load : record.load, side, step);
    if (transition.field === "promotion" && transition.trial?.startsWith("reload")) {
      if (record.probe?.intermediate?.unavailable !== true) problems.push(`its Reload probe did not record Desktop's unavailable page`);
      refersTo(found, transition.label, record.probe?.intermediate?.load, "older", `${transition.trial}: reload probe`);
    }
    if (problems.length) found.violations.push(`${transition.label}: ${problems.join("; ")}`);
    else if (transition.handover) found.settle.push({ label: transition.label, record });
  }
  // No decision applies in a part the run does not hold exactly once.
  for (const name of CROSS_PARTS) if (named(name).length !== 1) findings[name].settle = [];
  return findings;
}
