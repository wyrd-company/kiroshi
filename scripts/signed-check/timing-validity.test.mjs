import assert from "node:assert/strict";
import { test } from "node:test";

import { assess } from "./decisions.mjs";
import { assessTiming, checkedRows, markConflict, needMoreBaselines, TIMING_RULE, validity, waitClear, windowLoad } from "./timing-validity.mjs";

const CORES = 16;
const T0 = 1_800_000_000_000 + 30_000; // 30 s after a five-minute mark
// Host load rows of one second each from `from` to `to`; `load(t)` gives the CPU outside the check
// and the check's own, in percent of the host.
const rowsBetween = (from, to, load = () => ({ outside: 10, check: 20 })) => {
  const rows = [];
  for (let t = from; t < to; t += 1000) {
    const { outside, check } = load(t);
    const capacityMs = CORES * 1000;
    const checkMs = Math.round((check / 100) * capacityMs);
    rows.push({ from: t, to: t + 1000, capacityMs, busyMs: Math.round(((outside + check) / 100) * capacityMs), irqMs: 0, stealMs: 0, pressureMs: 0, workspacePressureMs: 0, checkMs, check: { containers: checkMs, harness: 0, docker: 0 } });
  }
  return rows;
};
const probe = (start, ms) => ({ status: 200, ms, samples: [1, 2, 3].map((index) => ({ status: 200, ms, startedAtMs: start + (index - 1) * 50, endedAtMs: start + (index - 1) * 50 + ms })) });
const reload = (start, ms) => ({ outcome: "usable", clickedAt: new Date(start).toISOString(), domReadyMs: ms, visibleMs: ms + 100, ms });
// A run with two healthy rounds and twelve stalls, laid out in time, with quiet host load throughout.
const timedRun = ({ load } = {}) => {
  const round = (index) => {
    const t = T0 + index * 10_000;
    return { s1: { probe: probe(t, 6), reload: reload(t + 2000, 1200) }, s2: { probe: probe(t + 6000, 6) } };
  };
  const rounds = [round(1), round(2)];
  const cycles = Array.from({ length: 12 }, (_, i) => {
    const t = T0 + 100_000 + i * 20_000;
    return {
      index: i + 1,
      kind: i % 2 ? "network" : "heartbeat",
      session1: { reconnect: { openedAt: new Date(t).toISOString() }, automatic: { outcome: "usable", afterWatchMs: 1000, domReadyMs: 1000, visibleMs: 1100 }, probe: probe(t + 4000, 6), reload: reload(t + 6000, 1100) },
      session2: { probe: probe(t + 12_000, 6) },
    };
  });
  return {
    origin: "loopback",
    baseline: { session1: rounds.map((r) => r.s1), session2: rounds.map((r) => r.s2) },
    cycles,
    hostLoad: { sampler: "host-load 1", cores: CORES, rows: rowsBetween(T0, T0 + 400_000, load) },
  };
};
// Outside load in the seconds that hold moment `t`.
const loadedAt = (moments, level = { outside: 70, check: 10 }) => (t) => (moments.some((moment) => t <= moment && moment < t + 1000) ? level : { outside: 10, check: 20 });

test("the rule is declared with the calibrated thresholds, the waits and the attempt budget", () => {
  assert.equal(TIMING_RULE.leadMs, 500);
  assert.equal(TIMING_RULE.meanOutsidePct, 45);
  assert.equal(TIMING_RULE.peakOutsidePct, 70);
  assert.equal(TIMING_RULE.baselineReplacements, 2);
  assert.equal(TIMING_RULE.waitCapMs, 90_000);
  assert.equal(TIMING_RULE.attemptsPerHead, 3);
  assert.throws(() => {
    TIMING_RULE.meanOutsidePct = 90;
  }, "the rule cannot be changed by a run");
});

test("a quiet run passes every comparison, and the limits name the baseline that set them", () => {
  const timing = assessTiming(timedRun());
  assert.deepEqual(timing.misses, []);
  assert.deepEqual(timing.blocked, []);
  assert.equal(timing.comparisons.length, 48);
  assert.ok(timing.comparisons.every((c) => c.verdict === "pass"));
  assert.equal(timing.limits.reload.ms, 1200);
  assert.equal(timing.limits.reload.setBy, "healthy native Reload 1");
  assert.equal(timing.limits.automatic.setBy, "loopback stall 1 (heartbeat): the automatic reload");
  assert.equal(timing.limits.reload.load.meanOutsidePct, 10);
});

test("a loaded window invalidates both a passing and a failing value, which block instead", () => {
  const run = timedRun({ load: loadedAt([T0 + 100_000 + 6_500, T0 + 120_000 + 6_500]) });
  run.cycles[1].session1.reload = reload(T0 + 120_000 + 6000, 3000); // over twice 1200 ms
  const timing = assessTiming(run);
  const stall = (index) => timing.comparisons.find((c) => c.key === "reload" && c.cycle === index);
  assert.equal(stall(1).verdict, "invalid", "a passing value under load is not a pass");
  assert.equal(stall(1).over, false);
  assert.equal(stall(2).verdict, "invalid", "a failing value under load is not a failure");
  assert.equal(stall(2).over, true);
  assert.deepEqual(timing.misses, []);
  assert.equal(timing.blocked.length, 2);
  assert.match(timing.blocked[1], /loopback stall 2 \(network\): native Reload took 3000 ms against twice the slowest healthy 1200 ms, which it exceeds, but CPU outside the check averaged \d+(\.\d)?% of the host, peaking at 70%/u);
});

test("heavy CPU from the check itself, with little outside it, does not invalidate", () => {
  const run = timedRun({ load: loadedAt([T0 + 100_000 + 6_500], { outside: 5, check: 90 }) });
  run.cycles[0].session1.reload = reload(T0 + 100_000 + 6000, 2500);
  const timing = assessTiming(run);
  const comparison = timing.comparisons.find((c) => c.key === "reload" && c.cycle === 1);
  assert.equal(comparison.validity, "valid");
  assert.equal(comparison.verdict, "fail", "the check's own CPU never excuses its own delay");
  assert.deepEqual(timing.misses, ["loopback stall 1 (heartbeat): native Reload took 2500 ms, over twice the slowest healthy 1200 ms"]);
});

test("an invalid healthy baseline is kept, sets no limit, and is replaced before the first stall up to the cap", () => {
  // The first healthy native Reload ran under load and took 3600 ms, which would loosen the limit.
  const run = timedRun({ load: loadedAt([T0 + 12_500]) });
  run.baseline.session1[0].reload = reload(T0 + 12_000, 3600);
  let timing = assessTiming({ ...run, cycles: [] });
  const judged = timing.measurements;
  assert.equal(judged.find((m) => m.label === "healthy native Reload 1").validity, "invalid");
  assert.equal(needMoreBaselines(judged), true, "one more round is needed");
  assert.equal(timing.limits.reload.valid, false);
  // A third round replaces it; the invalid round stays in the record and in the report.
  const t = T0 + 30_000;
  run.baseline.session1.push({ probe: probe(t, 6), reload: reload(t + 2000, 1250) });
  run.baseline.session2.push({ probe: probe(t + 6000, 6) });
  timing = assessTiming(run);
  assert.equal(needMoreBaselines(timing.measurements.filter((m) => m.round !== null)), false);
  assert.equal(timing.limits.reload.ms, 1250, "the loaded 3600 ms sets no limit");
  assert.equal(timing.limits.reload.setBy, "healthy native Reload 3");
  assert.equal(timing.measurements.filter((m) => m.key === "reload" && m.round !== null).length, 3);
  assert.deepEqual(timing.blocked, []);
  // With the cap used up and still not enough valid values, the limit has no basis and blocks.
  const capped = timedRun({ load: loadedAt([T0 + 12_500, T0 + 22_500, T0 + 32_500, T0 + 42_500]) });
  for (const index of [3, 4]) {
    const start = T0 + index * 10_000;
    capped.baseline.session1.push({ probe: probe(start, 6), reload: reload(start + 2000, 1200) });
    capped.baseline.session2.push({ probe: probe(start + 6000, 6) });
  }
  const cappedTiming = assessTiming(capped);
  assert.equal(needMoreBaselines(cappedTiming.measurements.filter((m) => m.round !== null)), false, "no more than two replacement rounds");
  assert.equal(cappedTiming.limits.reload.valid, false);
  assert.ok(cappedTiming.blocked.some((message) => /native Reload has no valid limit: only 0 of 4 healthy native Reloads were valid, and 2 are needed\. 12 comparisons against it cannot be judged: stall 1 1100 ms \(within twice 1200 ms\)/u.test(message)));
});

test("an invalid first automatic reload leaves no automatic reference, and every automatic comparison blocks", () => {
  const run = timedRun({ load: loadedAt([T0 + 100_000 + 500]) });
  const timing = assessTiming(run);
  assert.equal(timing.limits.automatic.valid, false);
  assert.ok(timing.comparisons.filter((c) => c.key === "automatic").every((c) => c.verdict === "no-limit"));
  assert.ok(timing.blocked.some((message) => /the automatic reload has no valid limit: the first stall's automatic reload, its reference, is invalid: CPU outside the check averaged/u.test(message)));
});

test("a valid miss still fails when other measurements in the run are invalid", () => {
  const run = timedRun({ load: loadedAt([T0 + 100_000 + 4_020, T0 + 140_000 + 6_500]) });
  run.cycles[5].session1.reload = reload(T0 + 200_000 + 6000, 2600);
  const timing = assessTiming(run);
  assert.equal(timing.comparisons.find((c) => c.key === "probe" && c.cycle === 1).verdict, "invalid");
  assert.equal(timing.comparisons.find((c) => c.key === "reload" && c.cycle === 3).verdict, "invalid");
  assert.deepEqual(timing.misses, ["loopback stall 6 (network): native Reload took 2600 ms, over twice the slowest healthy 1200 ms"]);
  const part = assess({ loads: [], parts: [{ part: "repeated-stalls", result: "passed", runs: [run] }] }).parts[0];
  assert.equal(part.result, "failed", "a valid miss fails the part even beside blocked comparisons");
  assert.ok(part.violations.some((item) => item.key === "repeated-stalls-timing" && /stall 6 \(network\): native Reload took 2600 ms/u.test(item.message)));
  assert.ok(part.blocked.some((item) => item.key === "repeated-stalls-timing-conditions"));
});

test("any invalid limited measurement blocks the run, and its value and comparison are reported", () => {
  const run = timedRun({ load: loadedAt([T0 + 220_000 + 12_020]) });
  const part = assess({ loads: [], parts: [{ part: "repeated-stalls", result: "passed", runs: [run] }] }).parts[0];
  const timing = part.blocked.filter((item) => item.key === "repeated-stalls-timing-conditions");
  assert.equal(timing.length, 1);
  assert.match(timing[0].message, /loopback stall 7 \(heartbeat\): session 2's signed probe took 6 ms against twice its slowest healthy 6 ms, which it is within, but CPU outside the check averaged/u);
  assert.notEqual(part.result, "passed");
});

test("a saved run without host load records blocks on timing however its values compare", () => {
  const run = timedRun();
  delete run.hostLoad;
  const timing = assessTiming(run);
  assert.equal(timing.hostLoad, "missing");
  assert.deepEqual(timing.blocked, ["loopback: no host load record, so none of the run's 48 timing comparisons or its healthy baselines can be judged"]);
  assert.deepEqual(timing.misses, []);
  const part = assess({ loads: [], parts: [{ part: "repeated-stalls", result: "passed", runs: [run] }] }).parts[0];
  assert.ok(part.blocked.some((item) => item.key === "repeated-stalls-timing-conditions" && /no host load record/u.test(item.message)));
});

test("rows that do not cover a measurement, or fail their integrity checks, are missing data; a run's own verdicts are never read", () => {
  // A gap of three seconds around stall 4's native Reload.
  const gap = timedRun();
  const at = T0 + 160_000 + 6_000;
  gap.hostLoad.rows = gap.hostLoad.rows.filter((row) => row.to <= at - 1000 || row.from >= at + 2000);
  assert.equal(assessTiming(gap).comparisons.find((c) => c.key === "reload" && c.cycle === 4).verdict, "no-data");
  // A row whose check parts do not add up, or whose capacity does not match its length.
  for (const edit of [(row) => (row.checkMs += 5000), (row) => (row.capacityMs = 1000), (row) => (row.busyMs = row.capacityMs * 2)]) {
    const bad = timedRun();
    edit(bad.hostLoad.rows.find((row) => row.from <= at && at < row.to));
    const comparison = assessTiming(bad).comparisons.find((c) => c.key === "reload" && c.cycle === 4);
    assert.equal(comparison.verdict, "no-data");
    assert.match(comparison.message, /a host load row in it fails the integrity checks/u);
  }
  // A probe without its sample times cannot be judged.
  const untimed = timedRun();
  untimed.cycles[0].session1.probe = { status: 200, ms: 6, samples: [{ status: 200, ms: 6 }] };
  assert.equal(assessTiming(untimed).comparisons.find((c) => c.key === "probe" && c.cycle === 1).verdict, "no-data");
  // Verdicts saved in the run, or outside load written into its rows, change nothing.
  const forged = timedRun({ load: loadedAt([T0 + 100_000 + 6_500]) });
  forged.cycles[0].timing = [{ key: "reload", verdict: "pass", validity: "valid" }];
  for (const row of forged.hostLoad.rows) row.outsideMs = 0;
  assert.equal(assessTiming(forged).comparisons.find((c) => c.key === "reload" && c.cycle === 1).verdict, "invalid");
});

test("a window's load runs from 500 ms before the measurement to its end", () => {
  const rows = checkedRows({ cores: CORES, rows: rowsBetween(T0, T0 + 10_000, loadedAt([T0 + 4_700])) });
  // Loaded second [4000, 5000); a measurement from 5200 to 5300 starts its window at 4700.
  const load = windowLoad(rows, T0 + 5_200, T0 + 5_300);
  assert.equal(load.covered, true);
  assert.equal(load.peakOutsidePct, 70);
  assert.equal(validity(load), "invalid");
  assert.equal(validity(windowLoad(rows, T0 + 6_600, T0 + 6_700)), "valid");
  assert.equal(validity(windowLoad(rows, T0 + 9_900, T0 + 10_500)), "no-data", "rows must reach its end");
});

test("timed actions wait clear of each five-minute mark and of load outside the check, up to the cap", async () => {
  const mark = 1_800_000_000_000;
  // A native Reload 1 s before a mark would run into it; acting is clear 12 s after the mark.
  assert.deepEqual(markConflict(mark - 1000, TIMING_RULE.protect.reload), { clearAt: mark + 12_500 });
  assert.equal(markConflict(mark + 20_000, TIMING_RULE.protect.reload), null);
  // A heartbeat stall begun 40 s before a mark would put its expected reload on the mark.
  assert.ok(markConflict(mark - 40_000, TIMING_RULE.protect.heartbeatStall));
  assert.equal(markConflict(mark + 20_000, TIMING_RULE.protect.heartbeatStall), null);
  assert.ok(markConflict(mark - 60_000, TIMING_RULE.protect.networkStall), "a block's end and reconnect keep clear of the mark too");
  let now = mark - 1000;
  const pause = async (ms) => {
    now += ms;
  };
  const rows = rowsBetween(mark - 10_000, mark + 200_000, (t) => (t >= mark + 12_000 && t < mark + 15_000 ? { outside: 75, check: 10 } : { outside: 10, check: 10 }));
  const hostLoad = { record: () => ({ cores: CORES, rows }), coverUntil: async () => {} };
  const waited = await waitClear({ label: "native Reload", protect: TIMING_RULE.protect.reload, hostLoad, clock: () => now, pause });
  assert.deepEqual(waited.reasons, ["five-minute mark", "load outside the check"]);
  assert.equal(waited.capped, false);
  assert.ok(now >= mark + 15_000 && now < mark + 17_000, `acted once the mark and the load had passed, at ${now - mark} ms`);
  // A wait that never clears gives up at the cap and says so.
  now = mark + 30_000;
  const busy = { record: () => ({ cores: CORES, rows: rowsBetween(mark, mark + 400_000, () => ({ outside: 80, check: 10 })) }), coverUntil: async () => {} };
  const capped = await waitClear({ label: "probe", protect: TIMING_RULE.protect.probe, hostLoad: busy, clock: () => now, pause });
  assert.equal(capped.capped, true);
  assert.equal(capped.waitedMs, TIMING_RULE.waitCapMs);
});
