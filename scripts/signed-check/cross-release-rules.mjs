// The cross-release check's prescribed matrix, and the rules that settle a run from what it observed
// rather than from the verdicts and summaries it saved. A run is held to the matrix whatever arrays
// it saved, so a deleted part, trial, record, row, observation or source can never pass, and each
// transition's own observations are required again and judged against what its case prescribes:
//
// - the release under test, each Desktop's release and update state, and the staging service;
// - each Desktop's own record of the documents its window loaded, each matched to exactly one timed
//   row of the same Desktop and path, and each Desktop's own watch requests from its network log;
// - for each choice of the service: the trust dialog, the saved server and fingerprint, the build
//   the window shows, the mismatch page or retention, and the user's work;
// - for each Restore Bundled Frontend: the mismatch page it started from, the bundled frontend, the
//   cleared source, the user's work and the watches after it;
// - for each handover: the build and key the replacement served, the moments of its intervals, the
//   probe the trial prescribes with its action, its times inside its interval and its outcome, what
//   each Desktop loaded before and after the release, the build and page each following Desktop
//   shows, the untouched document of each Desktop without a watcher, the work on both Desktops and
//   the service's own status at the end;
// - the start and end states the case prescribes.
//
// Missing proof blocks; a contradiction or an observed failure fails. The live run's gates and
// summaries are only checked against these, and a decision applies only to a handover in a part with
// neither. The live run and reassessment apply exactly these rules. See cross-release.mjs and
// README.md in this folder.
import { checkpointProblems, MISMATCH_WORK, mismatchProblems, WORK, watchProblems, watchState, workItems } from "./transitions.mjs";

export const CROSS_RELEASE_KIND = "kiroshi-signed-cross-release-check";
export const SIDES = ["older", "newer"];
/** The release each Desktop runs: the older Desktop the known-good build's, the newer the candidate's. */
export const ROLE_OF = { older: "known-good", newer: "candidate" };
const ROLES = Object.values(ROLE_OF);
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
const MISMATCH = "version-mismatch";
const PROMOTION = "cross-version-promotion";
const ROLLBACK = "cross-version-rollback";
/**
 * The moments of a handover the live run records in `timelineMs`, in order: the old process told to
 * stop, the old process gone, the replacement told to listen with its watch path held, the
 * replacement answering, and its watches released. The first interval, with no listener, runs from
 * `ended` to `listening`; the second, the replacement answering but its watch path held, from
 * `answering` to `released`.
 */
export const TIMELINE = { stopped: "old process stopped", ended: "old process ended", listening: "replacement listening", answering: "replacement answering", released: "watch released" };
/** What the live run records as the landing of a Desktop without a watcher. */
const NO_WATCHER = "none: no watcher";
/** Desktop's own unavailable page, by its title. */
const UNAVAILABLE_TITLE = "Custom frontend unavailable";

/**
 * Every new document the case prescribes, in the order each Desktop loads it: { part, desktop,
 * step, kind }. A step names one document across the run; the live run tags each load row with it.
 */
export function prescribedDocuments() {
  const documents = [
    { part: "setup", desktop: "older", step: "start", kind: "bundled" },
    { part: "setup", desktop: "newer", step: "start", kind: "bundled" },
    { part: MISMATCH, desktop: "newer", step: "selection", kind: "mismatch" },
    { part: MISMATCH, desktop: "newer", step: "restore", kind: "bundled" },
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
const DOCUMENTS = prescribedDocuments();
const documentKind = (desktop, step) => DOCUMENTS.find((document) => document.desktop === desktop && document.step === step)?.kind ?? null;

/**
 * Every transition the case prescribes, in the order the run makes them, with the part that settles
 * it, where its record is and what its case requires. `record` is choice (the user chooses the
 * service), restore (Restore Bundled Frontend on the mismatch page) or handover (the service's
 * process replaced under the same key). `served` is the build the service serves afterwards. Each
 * Desktop follows (accepts its own watch before the document `documents` names), stays idle (asks
 * for and holds none, and its document stays) or holds the watch it accepted earlier. `work` names
 * the Desktops whose work the case checks, and `carried` the trial whose work a Desktop still holds
 * rather than new work. `probe` is the trial's probe in its interval, on the
 * Desktop that runs it. A restore's `expected` gives the watches each Desktop must follow with after
 * it; the restored Desktop must ask for none until its user chooses the service again.
 */
export function prescribedTransitions() {
  const transitions = [
    { record: "choice", part: MISMATCH, field: "selection", label: "the newer Desktop's first selection", served: "known-good", roles: { older: "idle", newer: "follows" }, documents: { newer: "selection" }, choice: "newer", work: true },
    { record: "restore", part: MISMATCH, field: "restore", label: "the newer Desktop's Restore Bundled Frontend", served: "known-good", side: "newer", expected: { older: 0, newer: 0 }, document: "restore", work: true },
    { record: "handover", part: MISMATCH, field: "handover", label: "the restart no Desktop follows", served: "known-good", roles: { older: "idle", newer: "idle" }, documents: {}, work: { older: false, newer: true }, probe: null },
  ];
  for (const trial of TRIALS) {
    const key = trial.key;
    const at = { trial: key, source: PROMOTION };
    if (key === TRIALS[0].key) transitions.push({ record: "choice", part: PROMOTION, ...at, field: "olderSelection", label: `${key}: the older Desktop's first selection`, served: "known-good", roles: { older: "follows", newer: "idle" }, documents: { older: "first selection" }, choice: "older", work: false });
    transitions.push({ record: "handover", part: PROMOTION, ...at, field: "promotion", label: `cross-version promotion, ${key}`, served: "candidate", roles: { older: "follows", newer: "idle" }, documents: { older: `${key}: promotion` }, handover: true, work: { older: true, newer: true }, probe: trial.probe ? { probe: trial.probe, interval: trial.interval, desktop: "older", step: `${key}: reload probe` } : null });
    if (!trial.variant) transitions.push({ record: "restore", part: PROMOTION, ...at, field: "olderRestore", label: `${key}: the older Desktop's Restore Bundled Frontend`, served: "candidate", side: "older", expected: { older: 0, newer: 0 }, document: `${key}: older restores`, work: true });
    transitions.push({ record: "choice", part: PROMOTION, ...at, field: "newerReturn", label: `${key}: the newer Desktop chooses the service`, served: "candidate", roles: { older: trial.variant ? "holds" : "idle", newer: "follows" }, documents: { newer: `${key}: newer chooses` }, choice: "newer", work: true });
    transitions.push({ record: "handover", part: ROLLBACK, ...at, field: "rollback", label: `cross-version rollback after ${key}`, served: "known-good", roles: { older: trial.variant ? "follows" : "idle", newer: "follows" }, documents: trial.variant ? { newer: `${key}: rollback`, older: `${key}: rollback` } : { newer: `${key}: rollback` }, handover: true, work: { older: true, newer: true }, probe: null });
    transitions.push({ record: "restore", part: ROLLBACK, ...at, field: "newerRestore", label: `${key}: the newer Desktop's Restore Bundled Frontend`, served: "known-good", side: "newer", expected: { older: trial.variant ? 1 : 0, newer: 0 }, document: `${key}: newer restores`, work: true });
    if (!trial.variant) transitions.push({ record: "choice", part: ROLLBACK, ...at, field: "olderReturn", label: `${key}: the older Desktop chooses the service`, served: "known-good", roles: { older: "follows", newer: "idle" }, documents: { older: `${key}: older chooses` }, choice: "older", work: true });
  }
  transitions.push({ record: "handover", part: ROLLBACK, field: "handover", label: "the end-state restart", served: "known-good", roles: { older: "follows", newer: "idle" }, documents: { older: "end restart" }, handover: true, work: { older: true, newer: true }, carried: { newer: "variant" }, probe: null });
  return transitions;
}

/** Stands for the staging service's origin in a prescribed state. */
export const ORIGIN = "the staging service's origin";
/**
 * The Desktops' states the case prescribes at the start and end of each sequence, as sideState()
 * records them: the frontend each shows, the build a custom frontend serves and the saved source.
 */
export function prescribedStates() {
  const kiroshi = (build) => ({ frontend: "kiroshi", build, saved: ORIGIN });
  const bundled = { frontend: "bundled", saved: null };
  const states = [
    { part: MISMATCH, field: "start", label: "the version-mismatch start", expect: { newer: bundled }, served: "known-good" },
    { part: MISMATCH, field: "endState", label: "the version-mismatch end", expect: { newer: bundled } },
  ];
  for (const trial of TRIALS) {
    const at = { part: PROMOTION, trial: trial.key };
    states.push({ ...at, field: "start", label: `${trial.key}: the start`, expect: { older: kiroshi("known-good"), newer: bundled }, served: "known-good" });
    states.push({ ...at, field: "endState", label: `${trial.key}: the end of the promotion`, expect: { older: trial.variant ? { frontend: "mismatch page", saved: ORIGIN } : bundled, newer: kiroshi("candidate") } });
    states.push({ ...at, field: "rollbackEndState", label: `${trial.key}: the end of the rollback`, expect: { older: kiroshi("known-good"), newer: bundled } });
  }
  states.push({ part: ROLLBACK, field: "endState", label: "the end state", expect: { older: kiroshi("known-good"), newer: bundled } });
  return states;
}

// ---- The observations each transition's record must hold ----

const pagePaths = (prefix) => ["builtFor", "installed", "action", "stockApp", "extensionRuntime"].map((key) => `${prefix}.${key}`);
const workPaths = (prefix, kind) => (kind === "mismatch" ? MISMATCH_WORK : WORK).map((item) => `${prefix}.${item}`);
const loadPaths = (prefix) => ["index", "timeOrigin", "desktop"].map((key) => `${prefix}.${key}`);

/**
 * The observations a transition's record must hold before any rule judges it, as dotted paths. A
 * path ending in `?` may hold null, as a cleared saved source does; any other must hold a value.
 */
export function observationsOf(transition) {
  if (transition.record === "choice") {
    const kind = documentKind(transition.choice, transition.documents[transition.choice]);
    return ["served", "kind", "picker.dialog.decision", "fingerprintPrompt", "savedFingerprint", "serviceFingerprint", "savedServer", "servedBuild", ...loadPaths("load"), ...(kind === "kiroshi" ? ["retention"] : pagePaths("page")), ...(transition.work ? ["workRoute", ...workPaths("work", kind)] : []), "watchEvidence.fromMs", "watchEvidence.toMs", "watchEvidence.service.accepted", "watchEvidence.service.open"];
  }
  if (transition.record === "restore") return [...pagePaths("pageBefore"), "saved?", "customFrontend", ...loadPaths("load"), ...(transition.work ? ["workRoute", ...workPaths("work")] : []), "checkpoint.fromMs", "checkpoint.atMs", "checkpoint.serviceOpen"];
  const paths = ["served", "replacementReady.build", "replacementReady.fingerprint", ...Object.keys(TIMELINE).map((key) => `timelineMs.${key}`), ...Object.values(TIMELINE).map((name) => `timeline.${name}`), "statusAfter.open", "statusAfter.held", "statusAfter.holding", "statusAfter.stalled", "watchEvidence.fromMs", "watchEvidence.toMs", "watchEvidence.service.accepted", "watchEvidence.service.open", "chronology.releasedAt"];
  for (const side of SIDES) {
    const desk = `desktops.${side}`;
    if (transition.roles[side] === "follows") {
      const kind = documentKind(side, transition.documents[side]);
      paths.push(`${desk}.landing`, `${desk}.servedBuild`, `${desk}.reloadProbe`, ...loadPaths(`${desk}.load`), ...(kind === "mismatch" ? pagePaths(`${desk}.page`) : []), ...(transition.work[side] ? [`${desk}.workRoute`, `${desk}.routeBefore`, ...workPaths(`${desk}.work`, kind)] : []));
    } else {
      paths.push(`${desk}.landing`, `${desk}.customFrontend`, `${desk}.saved?`, `${desk}.before.timeOrigin`, `${desk}.before.marker`, `${desk}.after.timeOrigin`, `${desk}.after.marker`, `${desk}.after.unavailable`, ...(transition.work[side] ? [`${desk}.workRoute`, `${desk}.routeBefore`, ...workPaths(`${desk}.work`)] : []));
    }
  }
  if (transition.probe) {
    paths.push("interval", "probe.probe", "probe.interval", "probe.desktop", "probe.action", "probe.startedMs", "probe.endedMs");
    if (transition.probe.probe === "navigate") paths.push("probe.target", "probe.view.ok", "probe.unavailable", "probe.before.timeOrigin", "probe.before.marker", "probe.after.timeOrigin", "probe.after.marker", "probe.after.unavailable");
    else paths.push("probe.intermediate.unavailable", "probe.intermediate.timeOrigin", ...loadPaths("probe.intermediate.load"));
  }
  return paths;
}

/** The value at a dotted path, or undefined when any step of it is missing. */
export const valueAt = (value, path) => path.split(".").reduce((item, key) => (item === undefined || item === null ? undefined : item[key]), value);
const absentFrom = (record, paths) => paths.filter((path) => {
  const nullable = path.endsWith("?");
  const value = valueAt(record, nullable ? path.slice(0, -1) : path);
  return value === undefined || (value === null && !nullable);
}).map((path) => path.replace(/\?$/u, ""));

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

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameItems = (a, b) => same(Object.entries(a ?? {}).sort(), Object.entries(b ?? {}).sort());
const iso = (ms) => new Date(ms).toISOString();
const versionCore = (version) => String(version).split("-")[0].split(".").map(Number);
const newerThan = (a, b) => {
  const [x, y] = [versionCore(a), versionCore(b)];
  for (let index = 0; index < 3; index += 1) if (x[index] !== y[index]) return x[index] > y[index];
  return false;
};
/** A Desktop's own record of its documents, once each: a document seen by two listeners counts once. */
const documentsOf = (events) => [...new Map((events ?? []).map((event) => [`${event.ms}|${event.path}`, event])).values()].sort((a, b) => a.ms - b.ms);

/**
 * Settles a cross-release run against the matrix from its own recorded observations. Returns, for
 * each prescribed part, `{ violations, missing, settle }`: contradictions and observed failures that
 * fail it, proof that is not recorded and blocks it, and the handovers to which a recorded decision
 * may then apply, each with the probe its trial prescribes.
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

  // ---- The releases, the Desktops and the staging service ----
  const version = {};
  const listing = {};
  const releases = results.provenance?.releases;
  for (const role of ROLES) {
    const release = releases?.[role];
    const side = SIDES.find((item) => ROLE_OF[item] === role);
    version[role] = release?.releaseInput?.version ?? null;
    listing[role] = release?.build?.listingSha256 ?? null;
    if (!release) {
      findings.provenance.missing.push(`the ${role} release's provenance`);
      continue;
    }
    if (release.desktop !== side) findings.provenance.violations.push(`the ${role} release is the ${release.desktop} Desktop's, not the ${side} Desktop's`);
    if (!version[role] || !listing[role]) findings.provenance.missing.push(`the ${role} release's version and build listing`);
    if (!release.upstreamCi?.status) findings.provenance.missing.push(`upstream CI for the ${role} release`);
    else if (!["passed", "accepted"].includes(release.upstreamCi.status)) findings.provenance.violations.push(`upstream CI for the ${role} release is ${release.upstreamCi.status}`);
    // The Desktop image installed this release's verified downloads.
    const labels = release.image?.labels;
    const verified = (kind) => (Array.isArray(release.downloads) ? release.downloads.find((asset) => asset.kind === kind)?.sha256 : undefined);
    if (!labels || !verified("desktop") || !verified("server")) findings.provenance.missing.push(`the ${role} release's image labels and verified downloads`);
    else {
      if (labels["dev.kiroshi.release.version"] !== version[role]) findings.provenance.violations.push(`the ${role} image is labelled for ${labels["dev.kiroshi.release.version"]}, not ${version[role]}`);
      for (const kind of ["desktop", "server"]) if (labels[`dev.kiroshi.${kind}.sha256`] !== verified(kind)) findings.provenance.violations.push(`the ${role} image did not install the verified ${kind} download`);
    }
  }
  if (version.candidate && version["known-good"] && !newerThan(version.candidate, version["known-good"])) findings.provenance.violations.push(`the candidate's release ${version.candidate} is not newer than the known-good build's ${version["known-good"]}`);
  const installed = Object.fromEntries(SIDES.map((side) => [side, version[ROLE_OF[side]]]));
  const setup = named("setup")[0];
  const staging = setup?.staging;
  if (setup) {
    if (!staging?.origin || !staging?.fingerprint || !staging?.build || !staging?.publishedPorts || !Array.isArray(staging?.networks)) findings.setup.missing.push("the staging service's origin, fingerprint, build, published ports and networks");
    else {
      if (listing["known-good"] && staging.build !== listing["known-good"]) findings.setup.violations.push(`the staging service started with build ${staging.build}, not the known-good build's ${listing["known-good"]}`);
      if (Object.keys(staging.publishedPorts).length) findings.setup.violations.push(`the staging service publishes ports: ${JSON.stringify(staging.publishedPorts)}`);
      if (staging.networks.length !== 1) findings.setup.violations.push(`the staging service is on ${staging.networks.length} networks, not only the run's own`);
    }
    for (const side of SIDES) {
      const desk = setup.desktops?.[side];
      if (!desk?.update || !desk?.release) {
        findings.setup.missing.push(`the ${side} Desktop's release and update state`);
        continue;
      }
      if (installed[side] && (desk.release !== installed[side] || desk.update.currentVersion !== installed[side])) findings.setup.violations.push(`the ${side} Desktop runs ${desk.update.currentVersion} (recorded as ${desk.release}), not ${installed[side]}`);
      if (desk.update.enabled !== false || desk.update.status !== "disabled") findings.setup.violations.push(`the ${side} Desktop's automatic updates are not off: ${JSON.stringify(desk.update)}`);
    }
  }
  const origin = staging?.origin ?? null;
  const fingerprint = staging?.fingerprint ?? null;
  // What each transition is judged against. Without it nothing can be judged, so the parts block.
  const unknown = [...ROLES.filter((role) => !version[role] || !listing[role]).map((role) => `the ${role} release's version and build listing`), ...(!origin || !fingerprint ? ["the staging service's origin and fingerprint"] : [])];
  if (unknown.length) for (const name of [MISMATCH, PROMOTION, ROLLBACK]) if (named(name).length) findings[name].missing.push(`what its transitions are judged against: ${unknown.join(" and ")}`);

  // ---- The trial matrix, held to the prescribed list, not to the arrays the run saved ----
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
    if (promoted && rolledBack) for (const [field, copy] of [["rollback", "rollback"], ["newerRestore", "newerRestore"], ["olderReturn", "olderReturn"], ["rollbackEndState", "endState"]]) if (!same(promoted[field] ?? null, rolledBack[copy] ?? null)) findings[ROLLBACK].violations.push(`trial ${trial.key}: its ${copy} differs from the one cross-version-promotion recorded`);
  }

  // ---- The timed rows: one per prescribed document, of the prescribed kind, timed and in order ----
  const rows = results.loads ?? [];
  const documents = prescribedDocuments();
  const rowOf = new Map();
  for (const name of CROSS_PARTS.filter((item) => item !== "provenance")) {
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
        if (document.kind === "unavailable" && row.unavailable !== true) found.violations.push(`the ${side} Desktop's ${document.step} document was not Desktop's unavailable page`);
        if (matches.length === 1) rowOf.set(`${side}|${document.step}`, row);
      }
      // A row without a step comes from a run saved before rows named their document: unattributable,
      // so missing proof. A row naming a step the case does not prescribe here is a contradiction.
      const untagged = actual.filter((row) => typeof row.step !== "string");
      if (untagged.length) found.missing.push(`which prescribed document each of the ${side} Desktop's ${untagged.length} untagged rows is`);
      for (const row of actual) if (typeof row.step === "string" && !expected.some((document) => document.step === row.step)) found.violations.push(`a ${side} Desktop row the case does not prescribe here: ${row.trigger ?? row.step}`);
      const starts = expected.map((document) => rowOf.get(`${side}|${document.step}`)?.timeOrigin).filter((start) => typeof start === "number");
      if (starts.some((start, index) => index > 0 && start <= starts[index - 1])) found.violations.push(`the ${side} Desktop's documents are not in the prescribed order`);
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

  // ---- Each Desktop's own documents, each matched to exactly one of its own timed rows ----
  // In each part, every document a Desktop's window loaded belongs to the latest of its rows that
  // began before it, must have that row's path, and each row must have exactly one. Two Desktops'
  // documents at the same moment stay apart, as each Desktop keeps its own record.
  const eventOf = new Map();
  const events = Object.fromEntries(SIDES.map((side) => [side, Array.isArray(results.documentEvents?.[side]) ? documentsOf(results.documentEvents[side]) : null]));
  const windows = [];
  for (const name of [MISMATCH, PROMOTION, ROLLBACK]) {
    const part = named(name)[0];
    if (!part) continue;
    const found = findings[name];
    const [from, to] = [Date.parse(part.startedAt ?? ""), Date.parse(part.finishedAt ?? "")];
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      found.missing.push(`the ${name} part's start and end`);
      continue;
    }
    windows.push({ name, from, to });
    for (const side of SIDES) {
      if (!events[side]) {
        found.missing.push(`the ${side} Desktop's own record of the documents it loaded`);
        continue;
      }
      const loaded = events[side].filter((event) => event.ms >= from && event.ms <= to);
      const expected = documents.filter((document) => document.part === name && document.desktop === side);
      if (loaded.length !== expected.length) found.violations.push(`the ${side} Desktop loaded ${loaded.length} documents in ${name} and the case prescribes ${expected.length}`);
      // The count the run saved must be the one its sources give.
      const actual = rows.filter((row) => row.part === name && row.desktop === side);
      const saved = part.documentCounts?.[side];
      if (!saved) found.missing.push(`the ${side} Desktop's saved count of documents in ${name}`);
      else if (saved.loaded !== loaded.length || saved.recorded !== actual.length) found.violations.push(`the ${side} Desktop's saved count of documents in ${name}, ${JSON.stringify(saved)}, is not the ${loaded.length} loaded and ${actual.length} recorded`);
      const timed = expected.map((document) => ({ document, row: rowOf.get(`${side}|${document.step}`) })).filter(({ row }) => typeof row?.timeOrigin === "number").sort((a, b) => a.row.timeOrigin - b.row.timeOrigin);
      const owned = new Map(timed.map(({ row }) => [row, []]));
      for (const event of loaded) {
        const owner = timed.filter(({ row }) => row.timeOrigin <= event.ms).at(-1);
        if (!owner) found.violations.push(`the ${side} Desktop loaded a document at ${event.at} that none of its rows in ${name} began`);
        else owned.get(owner.row).push(event);
      }
      for (const { document, row } of timed) {
        const own = owned.get(row);
        if (own.length !== 1) {
          found.violations.push(`the ${side} Desktop's own record shows ${own.length} documents for its ${document.step} row, not one`);
          continue;
        }
        if (typeof row.path !== "string") found.missing.push(`the path of the ${side} Desktop's ${document.step} document`);
        else if (own[0].path !== row.path) found.violations.push(`the ${side} Desktop's ${document.step} row shows ${row.path}, but the document its own record shows then is ${own[0].path}`);
        else eventOf.set(`${side}|${document.step}`, own[0]);
      }
    }
  }
  // A document between the parts belongs to none of them.
  const setupEnd = Date.parse(setup?.finishedAt ?? "");
  const lastEnd = Math.max(...windows.map((window) => window.to));
  for (const side of SIDES) {
    for (const event of events[side] ?? []) {
      if (!(event.ms > setupEnd && event.ms <= lastEnd) || windows.some((window) => event.ms >= window.from && event.ms <= window.to)) continue;
      const next = windows.find((window) => window.from > event.ms) ?? windows.at(-1);
      findings[next.name].violations.push(`the ${side} Desktop loaded a document at ${event.at}, outside every part`);
    }
  }
  const documentsIn = (side, fromMs, toMs, { endExclusive = false } = {}) => (events[side] ?? []).filter((event) => event.ms >= fromMs && (endExclusive ? event.ms < toMs : event.ms <= toMs));

  // ---- Each prescribed transition, from its own observations ----
  const sources = results.watchRequests ?? {};
  const transitions = prescribedTransitions();
  const recordOf = (transition) => {
    if (!transition.trial) return named(transition.part)[0]?.[transition.field] ?? null;
    return promotionTrials.get(transition.trial)?.[transition.field] ?? null;
  };
  const restoresOf = (side) => transitions.filter((item) => item.record === "restore" && item.side === side).map((item) => recordOf(item)?.checkpoint?.fromMs).filter((at) => typeof at === "number").sort((a, b) => a - b);
  const choicesOf = (side) => transitions.filter((item) => item.choice === side).map((item) => recordOf(item)?.watchEvidence?.fromMs).filter((at) => typeof at === "number").sort((a, b) => a - b);
  const lastRestore = (side, atMs) => restoresOf(side).filter((at) => at < atMs).at(-1) ?? null;
  // The Desktops whose work a transition checks, and the route of the work it must be: the work its
  // trial or part built, as the run recorded it, or the earlier trial's work the Desktop carries.
  const workSides = (transition) => (transition.record === "choice" ? (transition.work ? [transition.choice] : []) : transition.record === "restore" ? (transition.work ? [transition.side] : []) : SIDES.filter((side) => transition.work[side]));
  const workRouteOf = (transition, side) => {
    if (transition.carried?.[side]) return promotionTrials.get(transition.carried[side])?.work?.[side] ?? null;
    if (transition.trial) return promotionTrials.get(transition.trial)?.work?.[side] ?? null;
    const work = named(transition.part)[0]?.work;
    return (transition.part === MISMATCH ? work?.route : work?.[side]) ?? null;
  };
  // The work items a record observed as anything but a pass, among those the case checks there.
  const lostWork = (transition, record) => workSides(transition).flatMap((side) => {
    const step = transition.record === "restore" ? transition.document : transition.documents[side];
    const keys = documentKind(side, step) === "mismatch" ? MISMATCH_WORK : WORK;
    const items = transition.record === "handover" ? record.desktops?.[side]?.work : record.work;
    const lost = keys.filter((key) => typeof items?.[key] === "string" && items[key] !== "pass").map((key) => `${key} ${JSON.stringify(items[key])}`);
    return lost.length ? [`${side}: work observed lost: ${lost.join(", ")}`] : [];
  });
  const sameWork = (problems, who, checked, transition, side) => {
    const route = workRouteOf(transition, side);
    if (checked !== route) problems.push(`${who}: it checked the work at ${checked}, not the ${transition.carried?.[side] ? `${transition.carried[side]} trial's work it carries` : "work its trial or part built"}, at ${route}`);
  };
  const endMs = Date.parse(results.finishedAt ?? "") || Number.POSITIVE_INFINITY;
  // A record must refer to the row of the document it made.
  const refersTo = (problems, load, side, step) => {
    const row = rowOf.get(`${side}|${step}`);
    if (!row) return;
    if (!load || load.index !== row.index || load.timeOrigin !== row.timeOrigin || load.desktop !== row.desktop) problems.push(`its record does not refer to the ${side} Desktop's ${step} row`);
  };
  const savedDesk = (desk) => desk && { follows: desk.follows, expectedHeld: desk.expectedHeld, documentMs: desk.documentMs, accepted: (desk.accepted ?? []).map(({ startMs, headersMs }) => ({ startMs, headersMs })), requested: desk.requested, held: desk.held, lingering: desk.lingering };
  // The live run's own verdicts on a record only cross-check these rules: one it recorded as failed fails.
  const verdicts = (problems, record) => {
    const failed = Object.entries(record.gates ?? {}).filter(([, value]) => value !== true).map(([key]) => key);
    if (failed.length) problems.push(`the live run recorded failed checks: ${failed.join(", ")}`);
    if (record.passed !== undefined && record.passed !== true) problems.push("the live run recorded it as failed");
  };
  const workProblems = (problems, who, items, keys) => {
    const kept = workItems(items, keys);
    if (!kept.passed) problems.push(`${who}: work ${JSON.stringify(kept.items)}`);
    return kept;
  };
  const pageProblems = (problems, who, page, served, side) => {
    const found = mismatchProblems(page, { builtFor: version[served], installed: installed[side] });
    if (found.length) problems.push(`${who}: the mismatch page ${found.join("; ")}`);
    return found;
  };

  const choiceProblems = (transition, record) => {
    const problems = [];
    const side = transition.choice;
    const kind = documentKind(side, transition.documents[side]);
    if (record.served !== transition.served) problems.push(`the service served the ${record.served} build, not the ${transition.served} build`);
    if (record.kind !== kind) problems.push(`it recorded a ${record.kind} landing, not the ${kind} landing the case prescribes`);
    if (record.picker.dialog.decision !== "trust" || record.fingerprintPrompt !== true) problems.push(`Desktop's trust dialog was ${JSON.stringify({ decision: record.picker.dialog.decision, prompted: record.fingerprintPrompt })}, not shown and trusted`);
    if (record.savedFingerprint !== fingerprint || record.serviceFingerprint !== fingerprint) problems.push(`Desktop saved fingerprint ${record.savedFingerprint} and the service had ${record.serviceFingerprint}; the staging service's is ${fingerprint}`);
    if (record.savedServer !== origin) problems.push(`Desktop saved ${JSON.stringify(record.savedServer)}, not ${origin}`);
    if (record.servedBuild !== transition.served) problems.push(`the window shows the ${record.servedBuild} build, not the ${transition.served} build`);
    if (kind === "kiroshi" && record.retention !== "complete") problems.push(`retention is ${record.retention}, not complete`);
    if (kind === "mismatch") pageProblems(problems, side, record.page, transition.served, side);
    if (transition.work) {
      sameWork(problems, side, record.workRoute, transition, side);
      workProblems(problems, side, record.work, kind === "mismatch" ? MISMATCH_WORK : WORK);
    }
    verdicts(problems, record);
    return problems;
  };

  const restoreProblems = (transition, record) => {
    const problems = [];
    const side = transition.side;
    pageProblems(problems, `${side}, before its restore`, record.pageBefore, transition.served, side);
    if (record.customFrontend !== false) problems.push(`the window shows a custom frontend (${record.customFrontend}), not the bundled one`);
    if (record.saved !== null) problems.push(`the saved source was not cleared: ${JSON.stringify(record.saved)}`);
    if (transition.work) {
      sameWork(problems, side, record.workRoute, transition, side);
      workProblems(problems, side, record.work, WORK);
    }
    const row = rowOf.get(`${side}|${transition.document}`);
    if (row && (row.timeOrigin < record.checkpoint.fromMs || row.timeOrigin > record.checkpoint.atMs)) problems.push(`its bundled document began outside the restore`);
    verdicts(problems, record);
    return problems;
  };

  const handoverProblems = (transition, record) => {
    const problems = [];
    const time = record.timelineMs;
    const evidence = record.watchEvidence;
    if (record.served !== transition.served) problems.push(`the service served the ${record.served} build, not the ${transition.served} build`);
    if (record.replacementReady.build !== listing[transition.served]) problems.push(`the replacement served build listing ${record.replacementReady.build}, not the ${transition.served} build's ${listing[transition.served]}`);
    if (record.replacementReady.fingerprint !== fingerprint) problems.push(`the replacement's key has fingerprint ${record.replacementReady.fingerprint}, not the staging service's ${fingerprint}`);
    // The moments, in order, as the timeline and the watch window give them.
    const keys = Object.keys(TIMELINE);
    for (const [index, key] of keys.entries()) {
      if (Date.parse(record.timeline[TIMELINE[key]]) !== time[key]) problems.push(`its timeline gives ${TIMELINE[key]} at ${record.timeline[TIMELINE[key]]}, and its moments at ${iso(time[key])}`);
      if (index && !(time[key] >= time[keys[index - 1]])) problems.push(`${TIMELINE[key]} came before ${TIMELINE[keys[index - 1]]}`);
    }
    if (evidence.fromMs !== time.released) problems.push(`its watch window starts at ${iso(evidence.fromMs)}, not at the release, ${iso(time.released)}`);
    if (!(evidence.toMs >= time.released)) problems.push(`its watch window ends before the release`);
    if (record.chronology.releasedAt !== iso(time.released)) problems.push(`its chronology gives the release at ${record.chronology.releasedAt}, not ${iso(time.released)}`);
    for (const [field, value] of [["noListenerMs", time.listening - time.stopped], ["secondIntervalMs", time.released - time.listening]]) {
      if (record[field] !== undefined && record[field] !== value) problems.push(`it saved ${field} ${record[field]}, and its moments give ${value}`);
      if (record.summary?.[field] !== undefined && record.summary[field] !== value) problems.push(`its summary saved ${field} ${record.summary[field]}, and its moments give ${value}`);
    }
    // The service's own status once the handover settled.
    const status = record.statusAfter;
    if (status.open !== evidence.service.open) problems.push(`the service's status after the handover shows ${status.open} open watches, and its watch record ${evidence.service.open}`);
    if (status.held !== 0 || status.holding !== false || status.stalled !== false) problems.push(`the service still held, was holding or had stalled watches after the release: ${JSON.stringify(status)}`);
    // Each Desktop: what it loaded from the old process's stop to the end, and what it shows.
    const probe = transition.probe;
    const followers = SIDES.filter((side) => transition.roles[side] === "follows");
    const work = {};
    for (const side of SIDES) {
      const desk = record.desktops[side];
      const loaded = documentsIn(side, time.stopped, evidence.toMs).length;
      if (followers.includes(side)) {
        const kind = documentKind(side, transition.documents[side]);
        const reloadProbe = probe?.probe === "reload" && probe.desktop === side;
        const before = documentsIn(side, time.stopped, time.released, { endExclusive: true }).length;
        if (desk.landing !== kind) problems.push(`${side}: it recorded a ${desk.landing} landing, not the ${kind} landing the case prescribes`);
        if (desk.servedBuild !== transition.served) problems.push(`${side}: the window shows the ${desk.servedBuild} build, not the ${transition.served} build`);
        if (desk.reloadProbe !== reloadProbe) problems.push(`${side}: it recorded ${desk.reloadProbe ? "a" : "no"} Reload probe, and the trial prescribes ${reloadProbe ? "one" : "none"}`);
        refersTo(problems, desk.load, side, transition.documents[side]);
        if (kind === "mismatch") {
          const found = pageProblems(problems, side, desk.page, transition.served, side);
          if (desk.pageProblems !== undefined && !same(desk.pageProblems, found)) problems.push(`${side}: it saved the page's problems as ${JSON.stringify(desk.pageProblems)}, not ${JSON.stringify(found)}`);
        }
        if (loaded !== (reloadProbe ? 2 : 1)) problems.push(`${side}: its own record shows ${loaded} documents from the old process's stop to the end, not ${reloadProbe ? 2 : 1}`);
        if (before !== (reloadProbe ? 1 : 0)) problems.push(`${side}: its own record shows ${before} documents before the release, not ${reloadProbe ? 1 : 0}`);
        for (const [field, value] of [["documentsLoaded", loaded], ["documentsBeforeRelease", before]]) if (desk[field] !== undefined && desk[field] !== value) problems.push(`${side}: it saved ${field} ${desk[field]}, and its own record gives ${value}`);
        if (desk.inOrder !== undefined && desk.inOrder !== true) problems.push(`${side}: the live run found its release, watch and document out of order`);
        if (transition.work[side]) work[side] = workProblems(problems, side, desk.work, kind === "mismatch" ? MISMATCH_WORK : WORK);
      } else {
        const untouched = desk.before.timeOrigin === desk.after.timeOrigin && desk.before.marker === desk.after.marker && desk.after.unavailable === false;
        if (desk.landing !== NO_WATCHER) problems.push(`${side}: it recorded a ${desk.landing} landing, not ${NO_WATCHER}`);
        if (!untouched) problems.push(`${side}: its document changed though it has no watcher: ${JSON.stringify({ before: desk.before, after: desk.after })}`);
        if (loaded) problems.push(`${side}: its own record shows ${loaded} documents though it has no watcher`);
        if (desk.customFrontend !== false) problems.push(`${side}: it shows a custom frontend (${desk.customFrontend}) though it has no watcher`);
        if (desk.saved !== null) problems.push(`${side}: it has saved source ${JSON.stringify(desk.saved)} though it has no watcher`);
        for (const [field, value] of [["untouched", untouched], ["documentsLoaded", loaded]]) if (desk[field] !== undefined && desk[field] !== value) problems.push(`${side}: it saved ${field} ${desk[field]}, and its observations give ${value}`);
        if (transition.work[side]) work[side] = workProblems(problems, side, desk.work, WORK);
      }
      // The work this Desktop held, at the route it showed before anything navigated.
      if (transition.work[side]) {
        sameWork(problems, side, desk.workRoute, transition, side);
        if (desk.routeBefore !== desk.workRoute) problems.push(`${side}: it showed ${desk.routeBefore} as the handover began, not its work's route ${desk.workRoute}`);
      }
      if (work[side] && desk.workKept !== undefined && (desk.workKept?.passed !== work[side].passed || !sameItems(desk.workKept?.items, work[side].items))) problems.push(`${side}: it saved its work as ${JSON.stringify(desk.workKept)}, and its observations give ${JSON.stringify(work[side])}`);
    }
    if (record.chronology.inOrder !== undefined && record.chronology.inOrder !== (followers.length ? true : null)) problems.push(`the live run found its order to be ${record.chronology.inOrder}`);
    // The probe the trial prescribes: its action inside its interval, and its outcome.
    if (!probe) {
      if (record.probe !== null && record.probe !== undefined) problems.push(`it recorded a ${record.probe.probe} probe, which the case does not prescribe here`);
      if (record.interval !== null && record.interval !== undefined) problems.push(`it recorded interval ${record.interval}, though no probe is prescribed here`);
    } else {
      const observed = record.probe;
      if (observed.probe !== probe.probe || observed.interval !== probe.interval || record.interval !== probe.interval || observed.desktop !== probe.desktop) problems.push(`its probe is ${JSON.stringify({ probe: observed.probe, interval: observed.interval, recordInterval: record.interval, desktop: observed.desktop })}, not the trial's ${probe.probe} in interval ${probe.interval} on the ${probe.desktop} Desktop`);
      const [from, to] = probe.interval === 1 ? [time.ended, time.listening] : [time.answering, time.released];
      if (!(observed.startedMs >= from && observed.endedMs >= observed.startedMs && observed.endedMs <= to)) problems.push(`its ${probe.probe} probe ran from ${iso(observed.startedMs)} to ${iso(observed.endedMs)}, outside interval ${probe.interval}, ${iso(from)} to ${iso(to)}`);
      const during = documentsIn(probe.desktop, observed.startedMs, observed.endedMs);
      const action = probe.probe === "navigate" ? `in-app navigation to ${observed.target}` : "View → Reload";
      if (observed.action !== action) problems.push(`its probe's action was ${JSON.stringify(observed.action)}, not ${action}`);
      if (probe.probe === "navigate") {
        const sameDocument = observed.before.timeOrigin === observed.after.timeOrigin && observed.before.marker === observed.after.marker && observed.after.unavailable === false;
        if (!sameDocument) problems.push(`its navigation left the document it began in: ${JSON.stringify({ before: observed.before, after: observed.after })}`);
        if (during.length) problems.push(`the ${probe.desktop} Desktop's own record shows ${during.length} documents during its navigation`);
        if (observed.unavailable !== false) problems.push("its navigation showed Desktop's unavailable page");
        if (observed.view.ok !== true) problems.push(`its navigation did not show ${observed.target}`);
        if (observed.sameDocument !== undefined && observed.sameDocument !== sameDocument) problems.push(`it saved sameDocument ${observed.sameDocument}, and its observations give ${sameDocument}`);
        const previous = rows.filter((row) => row.desktop === probe.desktop && typeof row.timeOrigin === "number" && row.timeOrigin < observed.startedMs).sort((a, b) => a.timeOrigin - b.timeOrigin).at(-1);
        if (previous && observed.before.timeOrigin !== previous.timeOrigin) problems.push(`its navigation began in a document none of the ${probe.desktop} Desktop's rows shows`);
      } else {
        const row = rowOf.get(`${probe.desktop}|${probe.step}`);
        if (observed.intermediate.unavailable !== true) problems.push("its Reload probe did not record Desktop's unavailable page");
        refersTo(problems, observed.intermediate.load, probe.desktop, probe.step);
        if (row) {
          if (observed.intermediate.timeOrigin !== row.timeOrigin) problems.push("its Reload probe's document is not the one its row shows");
          if (!(row.timeOrigin >= observed.startedMs && row.timeOrigin <= observed.endedMs)) problems.push(`its Reload probe's document began at ${iso(row.timeOrigin)}, outside the probe`);
          if (row.title !== undefined && row.title !== UNAVAILABLE_TITLE) problems.push(`its Reload probe's document is titled ${JSON.stringify(row.title)}`);
          const event = eventOf.get(`${probe.desktop}|${probe.step}`);
          if (event && !during.includes(event)) problems.push(`its Reload probe's document loaded at ${event.at}, outside the probe`);
        }
      }
    }
    // What the run saved about the handover must be what its observations give.
    verdicts(problems, record);
    const summary = record.summary;
    if (summary) {
      const expectedProbe = record.probe ? { probe: record.probe.probe, interval: record.probe.interval, unavailable: record.probe.unavailable ?? record.probe.intermediate?.unavailable ?? null, sameDocument: record.probe.sameDocument ?? null, view: record.probe.view?.observed ?? null } : null;
      if (summary.probe !== undefined && !same(summary.probe, expectedProbe)) problems.push(`its summary's probe ${JSON.stringify(summary.probe)} is not its record's ${JSON.stringify(expectedProbe)}`);
      if (summary.gates !== undefined && !same(summary.gates, record.gates)) problems.push("its summary's checks are not its record's");
      if (summary.chronology !== undefined && !same(summary.chronology, record.chronology)) problems.push("its summary's chronology is not its record's");
      if (summary.work !== undefined && summary.work !== Object.values(work).every((kept) => kept.passed)) problems.push(`its summary gives the work as ${summary.work}`);
    }
    return problems;
  };

  // The windows of the transitions, in the order the case makes them.
  const spanOf = (transition, record) => {
    if (transition.record === "restore") return [record.checkpoint?.fromMs, record.checkpoint?.atMs];
    if (transition.record === "choice") return [record.watchEvidence?.fromMs, record.watchEvidence?.toMs];
    return [record.timelineMs?.stopped, record.watchEvidence?.toMs];
  };
  let previousSpan = null;
  for (const transition of transitions) {
    const found = findings[transition.part];
    const record = recordOf(transition);
    if (!record) {
      // A missing promotion trial is already missing in its own part; the rollback part needs it too.
      if (transition.part === ROLLBACK || !transition.trial || promotionTrials.has(transition.trial)) found.missing.push(`the record of ${transition.label}`);
      continue;
    }
    const span = spanOf(transition, record);
    if (span.every((value) => typeof value === "number")) {
      // Inside the part that recorded it, after the transition before it.
      const recordedIn = named(transition.source ?? transition.part)[0];
      const [from, to] = [Date.parse(recordedIn?.startedAt ?? ""), Date.parse(recordedIn?.finishedAt ?? "")];
      if (Number.isFinite(from) && Number.isFinite(to) && (span[0] < from || span[1] > to)) found.violations.push(`${transition.label}: it lies outside the ${recordedIn.part} part that recorded it`);
      if (span[1] < span[0]) found.violations.push(`${transition.label}: it ended before it began`);
      if (previousSpan && span[0] < previousSpan.span[1]) found.violations.push(`${transition.label}: it began before ${previousSpan.label} ended`);
      previousSpan = { span, label: transition.label };
    }
    const absent = absentFrom(record, observationsOf(transition));
    const unread = SIDES.filter((side) => !Array.isArray(sources[side]));
    // A handover is judged by what each Desktop loaded, from its own record of its documents.
    const unseen = transition.record === "handover" ? SIDES.filter((side) => !events[side]) : [];
    if (unread.length) found.missing.push(`${transition.label}: the ${unread.join(" and ")} Desktop's own watch requests`);
    if (unseen.length) found.missing.push(`${transition.label}: the ${unseen.join(" and ")} Desktop's own record of its documents`);
    for (const side of workSides(transition)) if (!workRouteOf(transition, side)) absent.push(`the route of the ${side} Desktop's work ${transition.carried?.[side] ? `from the ${transition.carried[side]} trial` : "its trial or part built"}`);
    if (absent.length) found.missing.push(`${transition.label}: ${absent.join(", ")}`);
    const problems = [];
    if (transition.record === "restore") refersTo(problems, record.load, transition.side, transition.document);
    if (transition.record === "choice") refersTo(problems, record.load, transition.choice, transition.documents[transition.choice]);
    if (!unread.length) {
      if (transition.record === "restore") {
        const checkpoint = record.checkpoint;
        if (typeof checkpoint?.fromMs === "number" && typeof checkpoint?.atMs === "number" && typeof checkpoint?.serviceOpen === "number") {
          const states = Object.fromEntries(SIDES.map((side) => [side, watchState(sources[side], { fromMs: checkpoint.fromMs, toMs: checkpoint.atMs, restoredAtMs: side === transition.side ? checkpoint.fromMs : lastRestore(side, checkpoint.atMs) })]));
          const untilMs = Math.min(endMs, ...choicesOf(transition.side).filter((at) => at > checkpoint.fromMs));
          const pick = (key) => Object.fromEntries(SIDES.map((side) => [side, states[side][key]]));
          const quietRequested = sources[transition.side].filter((watch) => watch.startMs >= checkpoint.fromMs && watch.startMs < untilMs).length;
          problems.push(...checkpointProblems({ label: transition.label, side: transition.side, fromMs: checkpoint.fromMs, atMs: checkpoint.atMs, expected: transition.expected, held: pick("held"), lingering: pick("lingering"), requested: pick("requested"), serviceOpen: checkpoint.serviceOpen, quiet: { untilMs, requested: quietRequested } }));
          const recounted = { expected: transition.expected, held: pick("held"), lingering: pick("lingering"), requested: pick("requested"), quietRequested };
          const saved = { expected: checkpoint.expected, held: checkpoint.held, lingering: checkpoint.lingering, requested: checkpoint.requested, quietRequested: checkpoint.quiet?.requested };
          if (!same(saved, recounted)) problems.push(`the saved checkpoint ${JSON.stringify(saved)} is not what the Desktops' own requests and the matrix give, ${JSON.stringify(recounted)}`);
        }
      } else if (typeof record.watchEvidence?.fromMs === "number" && typeof record.watchEvidence?.toMs === "number") {
        // Each Desktop's own watches, recounted from its own requests.
        const evidence = record.watchEvidence;
        const absentRows = Object.entries(transition.documents).filter(([side, step]) => !rowOf.get(`${side}|${step}`));
        if (absentRows.length) found.missing.push(`${transition.label}: the timed ${absentRows.map(([side]) => side).join(" and ")} document its watch must precede`);
        else {
          const desktops = Object.fromEntries(SIDES.map((side) => {
            const role = transition.roles[side];
            const documentMs = transition.documents[side] ? rowOf.get(`${side}|${transition.documents[side]}`).timeOrigin : null;
            return [side, { follows: role === "follows", documentMs, expectedHeld: role === "idle" ? 0 : 1, ...watchState(sources[side], { fromMs: evidence.fromMs, toMs: evidence.toMs, restoredAtMs: lastRestore(side, evidence.toMs) }) }];
          }));
          problems.push(...watchProblems({ fromMs: evidence.fromMs, toMs: evidence.toMs, service: evidence.service, desktops }));
          for (const [side, desk] of Object.entries(desktops)) if (desk.follows && (desk.documentMs < evidence.fromMs || desk.documentMs > evidence.toMs)) problems.push(`${side}: its document began outside the transition's window`);
          // The record the run saved must hold both Desktops and say what their own requests say.
          for (const side of SIDES) {
            if (!evidence.desktops?.[side]) problems.push(`the saved record has no ${side} Desktop`);
            else if (!same(savedDesk(evidence.desktops[side]), savedDesk(desktops[side]))) problems.push(`the saved ${side} Desktop ${JSON.stringify(savedDesk(evidence.desktops[side]))} is not what its own requests give, ${JSON.stringify(savedDesk(desktops[side]))}`);
          }
          const extra = Object.keys(evidence.desktops ?? {}).filter((side) => !SIDES.includes(side));
          if (extra.length) problems.push(`the saved record names Desktops the case does not have: ${extra.join(", ")}`);
        }
      }
    }
    // The case's own observations, once all of them are recorded. Work observed as lost fails even
    // when other proof is missing.
    if (!absent.length && !unseen.length && !unknown.length) problems.push(...(transition.record === "choice" ? choiceProblems : transition.record === "restore" ? restoreProblems : handoverProblems)(transition, record));
    else problems.push(...lostWork(transition, record));
    if (problems.length) found.violations.push(`${transition.label}: ${problems.join("; ")}`);
    else if (transition.handover && !absent.length && !unread.length && !unseen.length && !unknown.length) found.settle.push({ label: transition.label, record, probe: transition.probe ? { probe: transition.probe.probe, interval: transition.probe.interval } : null });
  }

  // ---- The start and end states ----
  for (const state of prescribedStates()) {
    const holder = state.trial ? promotionTrials.get(state.trial) : named(state.part)[0];
    if (!holder) continue;
    const found = findings[state.part];
    const value = holder[state.field];
    if (!value) {
      found.missing.push(`${state.label}`);
      continue;
    }
    for (const [side, expected] of Object.entries(state.expect)) {
      for (const [key, want] of Object.entries(expected)) {
        const got = value[side]?.[key];
        const wanted = want === ORIGIN ? origin : want;
        if (wanted === null && want === ORIGIN) continue;
        if (got === undefined) found.missing.push(`${state.label}: the ${side} Desktop's ${key}`);
        else if (got !== wanted) found.violations.push(`${state.label}: the ${side} Desktop's ${key} is ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
      }
    }
    if (state.served && value.served !== state.served) found.violations.push(`${state.label}: the service served ${JSON.stringify(value.served)}, not the ${state.served} build`);
  }

  // No decision applies in a part the run does not hold exactly once, or where anything is missing
  // or contradicts the case.
  for (const name of CROSS_PARTS) if (named(name).length !== 1 || findings[name].violations.length || findings[name].missing.length) findings[name].settle = [];
  return findings;
}
