// Whether a timed measurement of the signed check counts. Every limit the repeated-stall part
// applies is twice a healthy time measured on the same shared host, so CPU taken by processes
// outside the check can lengthen a healthy baseline, which loosens its limit, or a later
// measurement, which fails it. This module declares, before any run that uses it, when a
// measurement was taken under such load, what such a measurement means for its comparison, and
// how the part waits before the actions it starts. See README.md in this folder.
//
// - A measurement is judged from the host load rows (host-load.mjs) from `leadMs` before it
//   started to its end: invalid when CPU outside the check averaged `meanOutsidePct` of the host
//   or more, or reached `peakOutsidePct` in any row. The check's own CPU, however high, never
//   makes a measurement invalid.
// - An invalid measurement neither passes nor fails; its value and what the comparison would have
//   said are reported, and its comparison blocks the run. Rows that do not cover the window, or
//   that fail the integrity checks below, are missing data, which blocks the same way.
// - A healthy baseline sets a limit only when valid. The part takes another round of healthy
//   measurements before the first stall, up to `baselineReplacements` rounds, until each kind has
//   `baselineRounds` valid values; invalid ones are kept and reported. A kind without enough
//   valid values has no limit, and every comparison against it blocks.
// - The automatic reload's reference is the first stall's own reload. When it is invalid there
//   is no substitute: every automatic comparison blocks.
// - A valid measurement over its valid limit fails, whatever else in the run is invalid. Missing
//   functional evidence and functional failures are judged elsewhere and never pass here.
//
// Calibrated on retained data only (the two runs at 27c3428): of the 78 reload windows of their
// repeated-stall parts, the thresholds flag exactly the four that ran under outside load (mean 49
// to 79%, peak 84 to 95%); the other 74 had at most 29% mean and 39% peak. See README.md.

export const TIMING_RULE = Object.freeze({
  version: 1,
  leadMs: 500,
  meanOutsidePct: 45,
  peakOutsidePct: 70,
  // Healthy rounds per kind, and how many more rounds may replace invalid ones before the first stall.
  baselineRounds: 2,
  baselineReplacements: 2,
  // The host's busiest moments in the retained runs began within 2.4 s after each five-minute mark
  // of the clock; timed actions the part starts keep clear of each mark from 2 s before to 12 s after.
  markEveryMs: 300_000,
  markBeforeMs: 2_000,
  markAfterMs: 12_000,
  // How long the part waits before one action for a mark and for outside load to clear; after
  // that it acts anyway, and the measurement is judged as it was taken.
  waitCapMs: 90_000,
  // The spans each wait keeps clear, from the moment of the action: the measurement with its lead,
  // and for a stall, when Desktop's reconnect and automatic reload are expected (stalls 31 to 41 s
  // after a paused heartbeat and 60 to 64 s after the start of a block in the retained runs).
  protect: Object.freeze({
    reload: Object.freeze([[-500, 5_000]]),
    probe: Object.freeze([[-500, 2_000]]),
    heartbeatStall: Object.freeze([[25_000, 50_000]]),
    networkStall: Object.freeze([[55_000, 75_000]]),
  }),
  // At most this many full runs of the check at one head; another may follow only a run blocked
  // by invalid conditions, never one that failed.
  attemptsPerHead: 3,
});

// How far a row may stray from the sampler's own arithmetic before it counts as missing data.
const CAPACITY_TOLERANCE = 0.25;

/**
 * The rows that pass the integrity checks, each with the CPU outside the check recomputed from its
 * busy time and the check's own CPU. A row is kept only if its fields are numbers, its busy time
 * fits its capacity, the check's parts add up to its total, its capacity matches its length on the
 * recorded cores, and it starts where the previous row ended.
 */
export function checkedRows(hostLoad) {
  const rows = hostLoad?.rows;
  if (!Array.isArray(rows)) return [];
  const cores = hostLoad.cores;
  const result = [];
  let previousTo = null;
  for (const row of rows) {
    const numbers = ["from", "to", "capacityMs", "busyMs", "checkMs"].every((key) => Number.isFinite(row?.[key]));
    const parts = row?.check && Object.values(row.check).every(Number.isFinite) ? Object.values(row.check).reduce((sum, value) => sum + value, 0) : null;
    const span = numbers ? row.to - row.from : 0;
    const ok =
      numbers &&
      span > 0 &&
      row.busyMs >= 0 &&
      row.busyMs <= row.capacityMs * 1.01 &&
      row.checkMs >= 0 &&
      parts !== null &&
      Math.abs(parts - row.checkMs) <= 1 &&
      Number.isFinite(cores) &&
      Math.abs(row.capacityMs - cores * span) <= CAPACITY_TOLERANCE * cores * span;
    result.push({ ...row, ok, contiguous: previousTo === null || (numbers && Math.abs(row.from - previousTo) <= 1), outsideMs: ok ? Math.max(0, row.busyMs - row.checkMs) : null });
    previousTo = numbers ? row.to : null;
  }
  return result;
}

/**
 * The load from `leadMs` before `start` to `end`: the rows that overlap it, whether they cover it
 * whole, and the CPU outside the check, as a mean over those rows and as their peak, in percent of
 * the host. Host-wide busy time, CPU pressure, the workspace's own CPU pressure and steal time are
 * reported beside it.
 */
export function windowLoad(rows, start, end, rule = TIMING_RULE) {
  const from = start - rule.leadMs;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return { from, to: end, rows: 0, covered: false, reason: "the measurement has no recorded start and end" };
  const over = rows.filter((row) => row.to > from && row.from < end);
  const covered = over.length > 0 && over[0].from <= from && over.at(-1).to >= end && over.every((row, index) => row.ok && (index === 0 || row.contiguous));
  const capacity = over.reduce((sum, row) => sum + (row.capacityMs ?? 0), 0);
  const sum = (key) => over.reduce((total, row) => total + (row[key] ?? 0), 0);
  const pct = (value) => (capacity ? Math.round((1000 * value) / capacity) / 10 : null);
  return {
    from,
    to: end,
    rows: over.length,
    covered,
    reason: covered ? null : over.length === 0 ? "no host load rows cover it" : over.some((row) => !row.ok) ? "a host load row in it fails the integrity checks" : over.some((row, index) => index > 0 && !row.contiguous) ? "the host load rows in it have a gap" : "the host load rows do not reach both ends of it",
    meanOutsidePct: covered ? pct(sum("outsideMs")) : null,
    peakOutsidePct: covered ? Math.max(...over.map((row) => Math.round((1000 * row.outsideMs) / row.capacityMs) / 10)) : null,
    checkPct: covered ? pct(sum("checkMs")) : null,
    hostBusyPct: covered ? pct(sum("busyMs")) : null,
    pressureMs: covered ? Math.round(sum("pressureMs")) : null,
    workspacePressureMs: covered ? Math.round(sum("workspacePressureMs")) : null,
    stealMs: covered ? Math.round(sum("stealMs")) : null,
  };
}

/** "valid", "invalid" or "no-data" for a window's load. */
export function validity(load, rule = TIMING_RULE) {
  if (!load?.covered) return "no-data";
  return load.meanOutsidePct >= rule.meanOutsidePct || load.peakOutsidePct >= rule.peakOutsidePct ? "invalid" : "valid";
}

const at = (value) => (typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN);

/** A document's measured span: from its start to the later of its DOM check and visible frame. */
const documentEnd = (start, document, value) => start + Math.max(value ?? 0, document?.domReadyMs ?? 0, document?.visibleMs ?? 0);

/**
 * Every timed measurement of a run of the part, in order: the healthy rounds, then each stall's
 * automatic reload, signed probe, native Reload and session 2's probe. A measurement whose action
 * did not complete has no value; its failure is functional and judged elsewhere.
 */
export function measurements(run) {
  const list = [];
  const probe = (key, label, round, cycle, probeRecord) => {
    const samples = probeRecord?.samples ?? [];
    const value = probeRecord?.status === 200 ? probeRecord.ms : null;
    list.push({ key, label, round, cycle, value, start: at(samples[0]?.startedAtMs), end: at(samples.at(-1)?.endedAtMs) });
  };
  const reload = (key, label, round, cycle, document) => {
    const value = document?.outcome === "usable" ? (document.domReadyMs ?? document.ms ?? null) : null;
    const start = at(document?.clickedAt);
    list.push({ key, label, round, cycle, value, start, end: documentEnd(start, document, value) });
  };
  const rounds = run.baseline?.session1 ?? [];
  rounds.forEach((sample, index) => {
    probe("probe", `healthy signed probe ${index + 1}`, index + 1, null, sample.probe);
    reload("reload", `healthy native Reload ${index + 1}`, index + 1, null, sample.reload);
    probe("session2Probe", `healthy session 2 probe ${index + 1}`, index + 1, null, run.baseline?.session2?.[index]?.probe);
  });
  for (const cycle of run.cycles ?? []) {
    const label = `${run.origin} stall ${cycle.index} (${cycle.kind})`;
    const s1 = cycle.session1 ?? {};
    const automatic = s1.automatic;
    const value = automatic?.outcome === "usable" ? (automatic.afterWatchMs ?? null) : null;
    const start = at(s1.reconnect?.openedAt);
    list.push({ key: "automatic", label: `${label}: the automatic reload`, round: null, cycle: cycle.index, value, start, end: documentEnd(start, automatic, value) });
    probe("probe", `${label}: the signed probe`, null, cycle.index, s1.probe);
    reload("reload", `${label}: native Reload`, null, cycle.index, s1.reload);
    probe("session2Probe", `${label}: session 2's signed probe`, null, cycle.index, cycle.session2?.probe);
  }
  return list;
}

/** Whether another healthy round is needed before the first stall, and allowed. */
export function needMoreBaselines(judged, rule = TIMING_RULE) {
  const rounds = Math.max(0, ...judged.filter((m) => m.round !== null).map((m) => m.round));
  if (rounds < rule.baselineRounds) return true;
  if (rounds >= rule.baselineRounds + rule.baselineReplacements) return false;
  return ["probe", "reload", "session2Probe"].some((key) => judged.filter((m) => m.round !== null && m.key === key && m.validity === "valid" && m.value !== null).length < rule.baselineRounds);
}

const LIMIT_WORDS = {
  reload: { what: "native Reload", basis: "the slowest healthy" },
  probe: { what: "the signed probe", basis: "the slowest healthy" },
  session2Probe: { what: "session 2's signed probe", basis: "its slowest healthy" },
  automatic: { what: "the automatic reload", basis: "the first stall's" },
};

const describeLoad = (load) => (load?.covered ? `CPU outside the check averaged ${load.meanOutsidePct}% of the host, peaking at ${load.peakOutsidePct}%, from ${TIMING_RULE.leadMs} ms before it` : `its host load is missing: ${load?.reason ?? "no record"}`);

/**
 * Judges a run's timing from its raw records alone: the host load rows and each measurement's
 * value, start and end. Nothing a run recorded about its own validity is read. Returns each
 * measurement with its load and validity, the limits and what set them, each comparison with its
 * verdict, and the misses (valid measurements over valid limits, which fail) and blocked
 * comparisons (invalid or missing load, or no valid limit), each as a message.
 */
export function assessTiming(run, rule = TIMING_RULE) {
  const rows = checkedRows(run.hostLoad);
  const judged = measurements(run).map((measurement) => {
    const load = windowLoad(rows, measurement.start, measurement.end, rule);
    return { ...measurement, load, validity: validity(load, rule) };
  });
  const limits = {};
  for (const key of ["reload", "probe", "session2Probe"]) {
    const healthy = judged.filter((m) => m.round !== null && m.key === key && m.value !== null);
    const valid = healthy.filter((m) => m.validity === "valid").slice(0, rule.baselineRounds);
    const basis = valid.length === rule.baselineRounds ? valid : healthy;
    const setBy = basis.length ? basis.reduce((max, m) => (m.value > max.value ? m : max)) : null;
    limits[key] = {
      ms: setBy?.value ?? null,
      setBy: setBy?.label ?? null,
      load: setBy?.load ?? null,
      valid: valid.length === rule.baselineRounds,
      reason: valid.length === rule.baselineRounds ? null : `only ${valid.length} of ${healthy.length} healthy ${LIMIT_WORDS[key].what === "native Reload" ? "native Reloads" : "probes"}${key === "session2Probe" ? " in session 2" : ""} were valid, and ${rule.baselineRounds} are needed`,
    };
  }
  const reference = judged.find((m) => m.key === "automatic" && m.cycle === 1 && m.value !== null) ?? null;
  limits.automatic = {
    ms: reference?.value ?? null,
    setBy: reference?.label ?? null,
    load: reference?.load ?? null,
    valid: reference?.validity === "valid",
    reason: reference === null ? "the first stall has no usable automatic reload" : reference.validity === "valid" ? null : `the first stall's automatic reload, its reference, ${reference.validity === "invalid" ? "is invalid" : "cannot be judged"}: ${describeLoad(reference.load)}`,
  };
  const comparisons = judged
    .filter((m) => m.cycle !== null && m.value !== null)
    .map((m) => {
      const limit = limits[m.key];
      const words = LIMIT_WORDS[m.key];
      const over = limit.ms !== null && m.value > 2 * limit.ms;
      const verdict = !limit.valid ? "no-limit" : m.validity === "no-data" ? "no-data" : m.validity === "invalid" ? "invalid" : over ? "fail" : "pass";
      const observed = `${words.what} took ${m.value} ms${m.key === "automatic" ? " after the new watch" : ""}`;
      const against = limit.ms === null ? "no limit" : `twice ${words.basis} ${limit.ms} ms`;
      const message =
        verdict === "fail"
          ? `${m.label.replace(/: .*$/u, "")}: ${observed}, over ${against}`
          : verdict === "pass"
            ? null
            : `${m.label} took ${m.value} ms against ${against}, which it ${over ? "exceeds" : "is within"}, but ${verdict === "no-limit" ? `that limit has no valid basis: ${limit.reason}` : describeLoad(m.load)}`;
      return { key: m.key, cycle: m.cycle, label: m.label, value: m.value, limitMs: limit.ms, over, validity: m.validity, load: m.load, verdict, message };
    });
  const blocked = comparisons.filter((c) => c.verdict === "invalid" || c.verdict === "no-data").map((c) => c.message);
  // A limit without a valid basis blocks once, with the values it would have judged.
  for (const [key, limit] of Object.entries(limits)) {
    if (limit.valid) continue;
    const judgedAgainst = comparisons.filter((c) => c.key === key);
    blocked.push(`${run.origin}: ${LIMIT_WORDS[key].what} has no valid limit: ${limit.reason}. ${judgedAgainst.length} comparisons against it cannot be judged${judgedAgainst.length ? `: ${judgedAgainst.map((c) => `stall ${c.cycle} ${c.value} ms${limit.ms === null ? "" : c.over ? " (over twice " + limit.ms + " ms)" : " (within twice " + limit.ms + " ms)"}`).join(", ")}` : ""}`);
  }
  // Without any host load record nothing can be judged; one item says so instead of one per value.
  const noRecord = !rows.length;
  return {
    rule: { ...rule },
    hostLoad: noRecord ? "missing" : "present",
    measurements: judged,
    limits,
    comparisons,
    misses: comparisons.filter((c) => c.verdict === "fail").map((c) => c.message),
    blocked: noRecord ? [`${run.origin}: no host load record, so none of the run's ${comparisons.length} timing comparisons or its healthy baselines can be judged`] : blocked,
  };
}

/** The mark window around five-minute mark `m`. */
const markWindow = (m, rule) => [m - rule.markBeforeMs, m + rule.markAfterMs];

/**
 * Whether acting at `t` would put any of the `protect` spans, offsets from `t`, inside a mark
 * window. Returns null when clear, or when acting would be clear of that mark.
 */
export function markConflict(t, protect, rule = TIMING_RULE) {
  let clearAt = null;
  for (const [from, to] of protect) {
    const start = t + from;
    const end = t + to;
    for (let m = Math.floor((start - rule.markAfterMs) / rule.markEveryMs) * rule.markEveryMs; m <= end + rule.markBeforeMs; m += rule.markEveryMs) {
      const [windowStart, windowEnd] = markWindow(m, rule);
      if (start < windowEnd && end > windowStart) clearAt = Math.max(clearAt ?? 0, windowEnd - from);
    }
  }
  return clearAt === null ? null : { clearAt };
}

/**
 * Waits before an action the part starts, up to `waitCapMs`: until acting would keep the
 * `protect` spans clear of every five-minute mark window and, when `load` is set, until CPU
 * outside the check over the last second is under both thresholds. `hostLoad` gives the current
 * record (its `cores` and checked rows) and waits until its rows reach a moment. Returns what it
 * waited for.
 */
export async function waitClear({ label, protect, load = true, hostLoad, clock = Date.now, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), rule = TIMING_RULE }) {
  const started = clock();
  const reasons = new Set();
  for (;;) {
    const t = clock();
    if (t - started >= rule.waitCapMs) return { label, at: new Date(t).toISOString(), waitedMs: t - started, reasons: [...reasons], capped: true };
    const conflict = markConflict(t, protect, rule);
    if (conflict) {
      reasons.add("five-minute mark");
      await pause(Math.max(50, Math.min(conflict.clearAt - t, rule.waitCapMs - (t - started))));
      continue;
    }
    if (load) {
      await hostLoad.coverUntil(t);
      const recent = windowLoad(checkedRows(hostLoad.record()), t - 1000 + rule.leadMs, t, rule);
      if (!recent.covered) {
        reasons.add("no host load record");
        await pause(200);
        continue;
      }
      if (recent.meanOutsidePct >= rule.meanOutsidePct || recent.peakOutsidePct >= rule.peakOutsidePct) {
        reasons.add("load outside the check");
        await pause(200);
        continue;
      }
    }
    return { label, at: new Date(t).toISOString(), waitedMs: t - started, reasons: [...reasons], capped: false };
  }
}
