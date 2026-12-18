// The decisions the signed check applies to what it observed. A part's own failures stand
// whatever the decisions say. On top of them, `assess` derives from each part's recorded
// observations the items that need evidence the check could not get, or an operator's judgment,
// and settles each item by the decision that names it:
//
// - `defer` moves missing evidence to final acceptance. The part reports it as deferred, which is
//   not a pass. With `finalAcceptance`, no deferral applies and the item blocks.
// - `accept` settles a judgment, but only for an item the check raised after the decision's
//   conditions held; an item whose conditions failed is a failure of its part and is never raised.
// - An item no decision names stays blocked (missing evidence) or pending (judgment), so a new
//   gap is never allowed silently.
//
// Part results, worst first: failed, blocked, pending-decision, deferred, passed.

import { CROSS_PARTS, CROSS_RELEASE_KIND, crossReleaseFindings } from "./cross-release-rules.mjs";
import { stallEvidenceProblems } from "./stall-evidence.mjs";
import { assessTiming } from "./timing-validity.mjs";

export const DECISIONS = [
  {
    id: "operator-2026-12-15-fresh-document",
    by: "operator",
    date: "2026-12-15",
    effect: "accept",
    keys: ["outage-fresh-document", "handover-reload-no-listener"],
    summary: "Desktop's unavailable page is acceptable for a genuine fresh document request while no signing process listens, when Desktop returns the window to the build by itself once the service answers, and the route, drafts, running work and pending decisions continue.",
  },
  {
    id: "epic-2026-12-17-crash-landing",
    by: "epic scope ruling applying stock behavior, not an operator decision",
    date: "2026-12-17",
    effect: "accept",
    keys: ["crash-landing"],
    summary: "After a renderer crash, which stock Desktop recovers by loading the app's root, the window comes back by itself to the same landing as the bundled frontend after the same crash, with the original draft, turn, approval and terminal intact and reachable.",
  },
  {
    id: "operator-2026-12-17-handover",
    by: "operator",
    date: "2026-12-17",
    effect: "accept",
    keys: ["handover-single-reload", "handover-reload-before-acceptance"],
    summary: "For service restart, promotion and rollback, a single automatic window reload, and the brief native unavailable page if someone presses Reload after the replacement answers but before Desktop accepts it, are accepted, both only with automatic recovery and intact work and with the expected sequence, route, draft, running turn, approval and terminal checks. This does not cover unrelated watch reconnects, repeated stalls, changed signing keys, lost work or failures during ordinary navigation.",
  },
  {
    id: "operator-2026-12-17-final-acceptance",
    by: "operator",
    date: "2026-12-17",
    effect: "defer",
    keys: ["sign-in-completion", "mcp-signed-in-images", "ios-device-frames"],
    until: "final acceptance on the exact integrated candidate",
    summary: "Three checks move to final acceptance on the exact integrated candidate and stay visible as deferred evidence until exercised there: successful stock T3 Connect sign-in without Kiroshi authentication, the signed-in MCP dialog's images, and device preview frames in a supported iOS Simulator. The signed-out comparison and the Linux runs do not establish them.",
  },
];

const decisionFor = (key) => DECISIONS.find((decision) => decision.keys.includes(key.split(":")[0])) ?? null;

// The at-use groups whose missing evidence has a named item, and what is missing. A group not
// named here keeps the reason its step recorded and blocks.
const GROUP_KEYS = {
  "Use in another app (MCP) dialog": { key: "mcp-signed-in-images", missing: "the dialog's app images appear only after a completed T3 Connect sign-in; signed out, the dialog shows its sign-in step" },
  "device previews (phone and tablet frames)": { key: "ios-device-frames", missing: "the phone and tablet frames draw only around a running iOS Simulator of a matching device, the only platform stock v0.1.16 resolves a frame model for, which this Linux check cannot run" },
  "notification and capture sounds": { key: "capture-sounds-x11", missing: "capture and its two sounds need a Wayland session; this check's desktop is X11" },
};

/**
 * Whether a handover happened in the prescribed order: the replacement released, then Desktop's
 * watch accepted, then the replacement's document loaded. A record made since the order was gated
 * says so itself; an older one is checked from its release time, its watch acceptance relative to
 * the release and its document's start, with 1 ms for the log's whole milliseconds. Null when the
 * record holds too little to tell.
 */
export function chronologyOf(record) {
  const summary = record?.summary ?? record;
  const recorded = record?.chronology ?? summary?.chronology;
  if (recorded) return recorded.inOrder === true;
  const released = Date.parse(record?.timeline?.["watch released"] ?? "");
  const watch = record?.watchAcceptedAfterReleaseMs ?? summary?.watchAcceptedAfterReleaseMs;
  const document = record?.load?.state?.timeOrigin;
  if (!Number.isFinite(released) || typeof watch !== "number" || typeof document !== "number") return null;
  return watch >= 0 && document >= released + watch - 1;
}

/**
 * The items of a part of cross-release.mjs, from crossReleaseFindings: the run is held to the
 * prescribed parts, trials, documents and transitions, and each transition's case is derived again
 * from its own recorded observations, whatever verdicts and summaries the run saved. A contradiction
 * or observed failure fails the part, missing proof blocks it, and a decision applies only to a
 * handover the rules settled, in a part with neither, for the probe its trial prescribes.
 * version-mismatch ends on the bundled frontend, which is stock, so it needs no decision.
 */
const findingsCache = new WeakMap();
function crossReleaseItems(part, results, raise) {
  if (!findingsCache.has(results)) findingsCache.set(results, crossReleaseFindings(results));
  const found = findingsCache.get(results)[part.part];
  if (!found) return;
  for (const violation of found.violations) raise("cross-release-violation", "violation", violation);
  if (found.missing.length) raise("cross-release-evidence", "evidence", `not recorded, so no decision applies to what depends on it: ${found.missing.join("; ")}`);
  for (const { label, probe } of found.settle) {
    raise("handover-single-reload", "judgment", `${label}: Desktop reloaded the window once by itself after the replacement's watch was accepted, with the work intact`);
    if (probe?.probe === "reload" && probe.interval === 2) raise("handover-reload-before-acceptance", "judgment", `${label}: Reload while the replacement answered but before Desktop accepted it showed Desktop's unavailable page, and the window recovered by itself with the work intact`);
    if (probe?.probe === "reload" && probe.interval === 1) raise("handover-reload-no-listener", "judgment", `${label}: Reload while no process listened showed Desktop's unavailable page, and the window recovered by itself with the work intact`);
  }
}

const allTrue = (gates) => Boolean(gates) && Object.values(gates).every(Boolean);
const workKept = (items, except = []) => Boolean(items) && Object.entries(items).every(([item, value]) => except.includes(item) || value === "pass");
const pssOf = (median) => median?.rendererPssMiB ?? median?.rendererPssMb ?? null;

/**
 * The capture-sounds trial's evidence for this run's build, or the reason it does not count. It
 * counts when the trial served the same Kiroshi build listing, the bundled frontend played both
 * sounds and both played again after the service returned.
 */
export function waylandCoverage(results, wayland) {
  if (!wayland) return { covered: false, reason: "no capture-sounds trial was given" };
  const listing = results.provenance?.builds?.kiroshi?.listingSha256 ?? null;
  const trialListing = wayland.provenance?.build?.listingSha256 ?? null;
  if (!listing || listing !== trialListing) return { covered: false, reason: `the capture-sounds trial served build listing ${trialListing}, not this run's ${listing}` };
  const part = (name) => wayland.parts?.find((candidate) => candidate.part === name);
  const played = (name) => (part(name)?.observed?.sounds ?? []).length === 2 && part(name).observed.sounds.every((sound) => sound.answered && sound.playEvent);
  const firstUse = part("signed-first-use");
  if (part("bundled-reachability")?.result !== "passed" || !played("bundled-reachability")) return { covered: false, reason: "the capture-sounds trial did not show both sounds playing in the bundled frontend" };
  if (part("signed-recovery")?.result !== "passed" || !played("signed-recovery")) return { covered: false, reason: "the capture-sounds trial did not show both sounds playing after the service returned" };
  if (!firstUse || firstUse.result === "failed" || firstUse.result === "skipped" || !firstUse.observed?.sameDocument) return { covered: false, reason: "the capture-sounds trial's first use during the outage did not complete in one document" };
  const exceptions = (firstUse.observed.sounds ?? []).filter((sound) => !sound.playEvent).map((sound) => `${sound.sound}: during the outage ${sound.requests.join(", ") || "no request"}, no sound played; it played after the service returned`);
  return { covered: true, revision: wayland.provenance?.kiroshiRevision ?? null, exceptions };
}

/**
 * The items a part's recorded observations raise. Each is `{ key, need, message }`; `need` is
 * `evidence` (missing evidence), `judgment` (an outcome a decision may settle) or `violation` (a
 * recorded observation that breaks a decision's conditions, which fails the part whatever its own
 * failure list says).
 */
export function itemsFor(part, results, { wayland = null } = {}) {
  const items = [];
  const raise = (key, need, message) => items.push({ key, need, message });
  const handover = (label, record) => {
    if (!record) {
      raise("handover-chronology", "evidence", `${label}: no handover record was saved, so its order cannot be shown and no decision applies`);
      return;
    }
    const gates = record.gates ?? record.summary?.gates;
    if (!allTrue(gates)) {
      raise("handover-sequence", "violation", `${label}: the recorded sequence did not hold: ${JSON.stringify(gates ?? null)}`);
      return;
    }
    // No decision applies before the order is shown: release, watch acceptance, then the document.
    const order = chronologyOf(record);
    if (order === false) {
      raise("handover-chronology", "violation", `${label}: release, watch acceptance and the replacement's document were out of order: ${JSON.stringify(record.chronology ?? record.summary?.chronology ?? { watchAcceptedAfterReleaseMs: record.watchAcceptedAfterReleaseMs ?? record.summary?.watchAcceptedAfterReleaseMs, documentAt: record.load?.state?.timeOrigin ?? null })}`);
      return;
    }
    if (order === null) {
      raise("handover-chronology", "evidence", `${label}: the saved record lacks the release, watch acceptance and document times that show their order, so no decision applies`);
      return;
    }
    const summary = record.summary ?? record;
    raise("handover-single-reload", "judgment", `${label}: Desktop reloaded the window once by itself after the replacement's watch was accepted, with the work intact`);
    if (summary.probe?.unavailable === true || record.probe?.intermediate?.unavailable === true) {
      const interval = record.interval ?? record.probe?.interval;
      if (interval === 2) raise("handover-reload-before-acceptance", "judgment", `${label}: Reload while the replacement answered but before Desktop accepted it showed Desktop's unavailable page, and the window recovered by itself with the work intact`);
      if (interval === 1) raise("handover-reload-no-listener", "judgment", `${label}: Reload while no process listened showed Desktop's unavailable page, and the window recovered by itself with the work intact`);
    }
  };
  if (results.kind === CROSS_RELEASE_KIND) {
    crossReleaseItems(part, results, raise);
    return items;
  }
  switch (part.part) {
    case "sign-in":
      if (part.kiroshi?.modal) raise("sign-in-completion", "evidence", "Completing stock T3 Connect sign-in through Kiroshi, without Kiroshi authentication, was not exercised; the matching signed-out sign-in step does not establish it");
      break;
    case "watch-reconnect":
      for (const trial of part.trials ?? []) if (!workKept(trial.workCheck) || trial.documentsLoaded !== 1) raise("watch-reconnect-sequence", "violation", `watch ${trial.trial}: ${trial.documentsLoaded} document loads, work ${JSON.stringify(trial.workCheck ?? null)}`);
      else raise("watch-reconnect-reload", "judgment", `watch ${trial.trial}: Desktop reloaded the window once by itself after ${trial.reloadAfterMs === null || trial.reloadAfterMs === undefined ? "an unrecorded time" : `${(trial.reloadAfterMs / 1000).toFixed(1)} s`}, with the work intact`);
      break;
    case "private-https":
      if (part.longBlock?.reconnect?.usable && workKept(part.longBlock.workCheck)) raise("watch-reconnect-reload", "judgment", "a 60-second block of the network path ended the watch; Desktop reloaded the window once by itself when the path cleared, with the work intact");
      break;
    case "repeated-stalls":
      // Each stall ends with the same reconnect reload as watch-reconnect; the part's own criteria
      // decide whether it recovered, and the reload itself awaits the same judgment. A document the
      // part made without its own load row holding both times, starts and restart included, or a
      // reload without its landing read before anything navigated, is missing evidence, so a run
      // saved without them cannot pass; a landing elsewhere than the route shown before is a
      // violation. stall-evidence.mjs applies the same rules while the part runs.
      for (const run of part.runs ?? []) {
        for (const problem of stallEvidenceProblems(run, results.loads)) {
          for (const violation of problem.violations) raise("repeated-stalls-landing", "violation", `${problem.label} ${violation}`);
          if (problem.missing.length) raise("repeated-stalls-evidence", "evidence", `${problem.label} has no record of ${problem.missing.join(", ")}`);
        }
        // Timing is judged again from the run's raw host load rows and measurements under
        // timing-validity.mjs: a valid measurement over its valid limit is a violation; one taken
        // under load outside the check, without host load records, or against a limit with no
        // valid basis is missing evidence, never a pass. No decision settles either.
        const timing = assessTiming(run);
        for (const miss of timing.misses) raise("repeated-stalls-timing", "violation", miss);
        for (const gap of timing.blocked) raise("repeated-stalls-timing-conditions", "evidence", gap);
        const recovered = (run.cycles ?? []).filter((cycle) => cycle.session1?.automatic?.outcome === "usable" && cycle.session1?.work?.passed);
        if (recovered.length) raise("watch-reconnect-reload", "judgment", `${run.origin}: after ${recovered.length} of ${run.cycles.length} watch stalls Desktop reloaded the stalled session's window once by itself, with the work intact; the other session kept its document`);
      }
      break;
    case "identity-change":
      if (part.reload?.unavailable) raise("changed-key-recovery", "judgment", `another key at the saved address: Reload reached Desktop's unavailable page after ${(part.reload.ms / 1000).toFixed(1)} s${part.pickerSameSession?.pickerError ? ", and choosing the service again in the same session was refused" : ""}; Desktop then started on its bundled frontend`);
      break;
    case "fresh-loads":
      for (const trial of part.trials ?? []) {
        const crash = /renderer crash/u.test(trial.trial);
        if (!trial.unavailablePage || !trial.recovery?.automatic || !workKept(trial.workCheck, crash ? ["route"] : [])) {
          raise("fresh-load-recovery", "violation", `${trial.trial}: unavailable page ${trial.unavailablePage}, automatic recovery ${trial.recovery?.automatic}, work ${JSON.stringify(trial.workCheck ?? null)}`);
          continue;
        }
        if (crash) raise("crash-landing", "judgment", `${trial.trial}: the window came back by itself on ${trial.landing?.kind ?? "an unrecorded landing"}, with the work intact and reachable`);
        else raise("outage-fresh-document", "judgment", `${trial.trial}: Desktop's unavailable page while the service was stopped; the window returned by itself on its route with the work intact`);
      }
      break;
    case "same-version-restart":
      handover("restart", part.handover);
      break;
    case "same-version-promotion":
      for (const trial of part.trials ?? []) {
        handover(`promotion with ${trial.probe} in interval ${trial.interval}`, trial.promotion);
        handover(`rollback after ${trial.probe} in interval ${trial.interval}`, trial.rollback);
      }
      break;
    case "failed-promotion":
      for (const trial of part.trials ?? []) handover(`${trial.name} after the failed start`, trial);
      break;
    case "repeated-loads":
      for (const cycle of part.cycles ?? []) handover(`cycle ${cycle.cycle} ${cycle.kind}`, cycle.summary ?? null);
      break;
    case "at-use": {
      for (const group of part.coverage ?? []) {
        if (group.status === "failed") raise(`at-use-coverage:${group.group}`, "violation", `${group.group}: ${(group.problems ?? []).join("; ")}`);
        // First use is shown only by a request during the outage. A run saved before this rule
        // counted a fetch after the return; its steps' outage requests are checked again here.
        const unproven = (group.steps ?? []).filter((step) => !step.blocked && step.during && (step.during.requested ?? []).length === 0);
        if (group.status !== "failed" && unproven.length) raise(`at-use-outage-proof:${group.group}`, "evidence", `${group.group}: ${unproven.map((step) => `${step.step} ${step.during.worked ? "worked" : "failed"} during the outage, but no request for the group's files was seen then, by the window${step.during.seenBy ? " or in Desktop's network log" : ""}`).join("; ")}`);
        if (group.status !== "blocked") continue;
        const named = GROUP_KEYS[group.group];
        const key = named?.key ?? `at-use-missing:${group.group}`;
        const reason = named?.missing ?? group.steps.filter((step) => step.blocked).map((step) => step.blocked).join("; ");
        if (key === "capture-sounds-x11") {
          const capture = waylandCoverage(results, wayland);
          if (capture.covered) {
            for (const exception of capture.exceptions) raise("first-use-exception:capture sounds", "judgment", `capture sounds, in the Wayland trial at ${capture.revision}: ${exception}`);
            continue;
          }
          raise(key, "evidence", `${group.group}: ${reason}; ${capture.reason}`);
          continue;
        }
        raise(key, "evidence", `${group.group}: ${reason}`);
      }
      for (const exception of part.exceptions ?? []) if (!exception.worksAfterReturn) raise(`first-use-recovery:${exception.step}`, "violation", `${exception.step} did not work after the service returned: ${exception.afterReturn}`);
      else raise(`first-use-exception:${exception.step}`, "judgment", `${exception.step}: during the outage "${exception.duringOutage}"; it worked after the service returned`);
      const speech = results.provenance?.speech;
      if (speech?.switches?.length) raise("linux-speech-switch", "judgment", `read aloud used system voices, which Chromium lists on Linux only with ${speech.switches.join(" ")} (${speech.voicesWithoutSwitches} voices without, ${speech.voicesWithSwitches} with); every launch passed it, so the result does not describe a default install`);
      break;
    }
    case "measurements": {
      const cost = results.measurements?.retentionCost;
      if (cost) raise("retention-memory-cost", "judgment", `retention adds ${cost.heapMb?.toFixed(1)} MB of JavaScript heap, ${pssOf(cost)?.toFixed(0)} MiB of renderer memory and ${cost.requests} signed requests per cold start`);
      break;
    }
    default:
      break;
  }
  return items;
}

/**
 * Settles every part of a run's results against the decisions and returns the run's result. The
 * parts' own failures, errors and skips stand; the derived items replace any blocked, pending,
 * deferred or accepted lists already there.
 */
export function assess(results, { finalAcceptance = false, wayland = null } = {}) {
  // A cross-release run must hold every prescribed part: a missing one is settled as blocked.
  if (results.kind === CROSS_RELEASE_KIND) {
    findingsCache.delete(results);
    for (const name of CROSS_PARTS) if (!(results.parts ?? []).some((part) => part.part === name)) (results.parts ??= []).push({ part: name, case: "prescribed for a cross-release run, but not in its results", result: "blocked", missingPart: true });
  }
  for (const part of results.parts ?? []) {
    part.blocked = [];
    part.pending = [];
    part.deferred = [];
    part.accepted = [];
    part.violations = [];
    if (part.result === "skipped") continue;
    for (const item of itemsFor(part, results, { wayland })) {
      const decision = decisionFor(item.key);
      const settled = { key: item.key, message: item.message, decision: decision?.id ?? null };
      if (item.need === "violation") part.violations.push({ ...settled, decision: null });
      else if (item.need === "evidence") {
        if (decision?.effect === "defer" && !finalAcceptance) part.deferred.push({ ...settled, until: decision.until });
        else part.blocked.push(settled);
      } else if (decision?.effect === "accept") part.accepted.push(settled);
      else part.pending.push(settled);
    }
    const failed = part.failures?.length || part.error || part.result === "failed" || part.violations.length;
    part.result = failed ? "failed" : part.blocked.length ? "blocked" : part.pending.length ? "pending-decision" : part.deferred.length ? "deferred" : "passed";
  }
  results.assessment = { finalAcceptance, decisions: DECISIONS.map(({ id, by, date, effect }) => ({ id, by, date, effect })), wayland: wayland ? { revision: wayland.provenance?.kiroshiRevision ?? null, result: wayland.result ?? null } : null };
  return results;
}
