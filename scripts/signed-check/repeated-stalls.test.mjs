import assert from "node:assert/strict";
import { test } from "node:test";

import { assess } from "./decisions.mjs";
import { cycleFailures, nextDocument, probeContext, runFailures, STALLS, timingMisses, watchRequests } from "./repeated-stalls.mjs";
import { assessTiming } from "./timing-validity.mjs";
import { summarize } from "./summary.mjs";

const limits = { reloadMs: 1600, probeMs: 20, session2ProbeMs: 25, automaticMs: 1200 };
const intact = { passed: true, items: { route: "pass", draft: "pass", turn: "pass", approval: "pass", terminalCommand: "pass" } };
const route = "#/project/thread-1";
const landed = { hash: route, expected: route, matches: true };
// The check's document loads; each fixture document below gets its own row, as the part adds them.
let loads = [];
let rows = 0;
const row = (fields) => {
  rows += 1;
  const index = rows;
  loads.push({ index, part: "repeated-stalls", trigger: `document ${index}`, kind: "kiroshi", usable: true, timeOrigin: 1_000 + index, ...fields });
  return index;
};
// Each stall's moments, from a start 30 s after a five-minute mark, and quiet host load rows of one
// second each over the whole run: CPU outside the check at 10% of the host, the check's at 20%.
const T0 = 1_800_000_030_000;
const stallAt = (index) => T0 + 100_000 + index * 20_000;
const quietLoad = () => ({
  sampler: "host-load 1",
  cores: 16,
  rows: Array.from({ length: 400 }, (_, second) => ({ from: T0 + second * 1000, to: T0 + (second + 1) * 1000, capacityMs: 16_000, busyMs: 4800, irqMs: 0, stealMs: 0, pressureMs: 0, workspacePressureMs: 0, checkMs: 3200, check: { containers: 3200, harness: 0, docker: 0 } })),
});
// A signed probe's three samples, timed from `start`.
const timedProbe = (start, ms, fields = {}) => ({ status: 200, ms, samples: [0, 1, 2].map((index) => ({ status: 200, ms, startedAtMs: start + index * 50, endedAtMs: start + index * 50 + ms })), ...fields });
// A usable reload as the part records it: landing, both timings, its document and its load row.
const shownDocument = (fields) => {
  const domReadyMs = fields.afterWatchMs ?? fields.ms;
  const document = { outcome: "usable", domReadyMs, visibleMs: domReadyMs + 60, landing: landed, ...fields };
  if (!("load" in fields)) {
    document.load = row({ domReadyMs: document.domReadyMs, visibleMs: document.visibleMs });
    document.timeOrigin = 1_000 + document.load;
  }
  return document;
};
const startDocument = (domReadyMs) => {
  const load = row({ domReadyMs, visibleMs: domReadyMs + 100 });
  return { usable: true, domReadyMs, visibleMs: domReadyMs + 100, timeOrigin: 1_000 + load, load };
};
const healthy = (index, overrides = {}) => ({
  origin: "loopback",
  index,
  kind: index % 2 ? "heartbeat" : "network",
  session1: { reconnect: { watch: `watch-${index + 2}`, openedAt: new Date(stallAt(index)).toISOString(), afterStallMs: 45_100, waitedMs: 45_200 }, automatic: shownDocument({ afterWatchMs: 1300 }), probe: timedProbe(stallAt(index) + 4000, 18), reload: shownDocument({ ms: 1550, clickedAt: new Date(stallAt(index) + 6000).toISOString() }), work: intact, ...overrides.session1 },
  session2: { state: { timeOrigin: 1 }, sameDocument: true, documentLoads: 0, watch: "watch-2", watchOpen: true, heartbeatAgeMs: 4000, newWatches: null, probe: timedProbe(stallAt(index) + 12_000, 20), work: intact, ...overrides.session2 },
  service: { sameInstance: true, controlsOk: true, session1Watches: 1, ...overrides.service },
  trust: { unchanged: true, dialog: null, ...overrides.trust },
});
// A complete run: starts, restart, healthy rounds and twelve stalls, each document with its own
// load row and every timed measurement under quiet host load.
const completeRun = (origin = "loopback") => {
  loads = [];
  const round = (index) => ({ probe: timedProbe(T0 + index * 10_000, 9), reload: shownDocument({ ms: 850 + index * 20, clickedAt: new Date(T0 + index * 10_000 + 2000).toISOString() }) });
  return {
    origin,
    session1: { start: startDocument(2000), end: startDocument(2100) },
    session2: { start: startDocument(5600) },
    baseline: { session1: [round(1), round(2)], session2: [1, 2].map((index) => ({ probe: timedProbe(T0 + index * 10_000 + 6000, 10) })) },
    cycles: Array.from({ length: STALLS }, (_, index) => healthy(index + 1)),
    hostLoad: quietLoad(),
  };
};

test("a stall passes only when both sessions recovered within the baseline's bounds", () => {
  loads = [];
  assert.deepEqual(cycleFailures(healthy(1), loads), []);
  const failures = (overrides) => cycleFailures(healthy(5, overrides), loads);
  assert.match(failures({ session1: { automatic: { outcome: "unavailable", afterWatchMs: null } } }).join(), /automatic reload ended: unavailable/u);
  assert.match(failures({ session1: { reconnect: { watch: null, waitedMs: 85_000 } } }).join(), /no new watch within 85 s/u);
  assert.match(failures({ session1: { reload: { outcome: "unavailable", ms: 30_290 } } }).join(), /native Reload ended: unavailable after 30290 ms/u);
  assert.match(failures({ session1: { probe: { status: 502, ms: 30_010 } } }).join(), /signed probe got 502/u);
  assert.match(failures({ session1: { work: { passed: false, items: { draft: "fail" } } } }).join(), /session 1's work/u);
  assert.match(failures({ session2: { documentLoads: 1 } }).join(), /session 2 loaded 1 documents/u);
  assert.match(failures({ session2: { sameDocument: false } }).join(), /session 2 left its document/u);
  assert.match(failures({ session2: { watchOpen: false } }).join(), /session 2's watch watch-2 closed/u);
  assert.match(failures({ session2: { newWatches: 1 } }).join(), /session 2 opened 1 new watches/u);
  assert.match(failures({ session2: { heartbeatAgeMs: 31_000 } }).join(), /no heartbeat for 31000 ms/u);
  assert.match(failures({ service: { controlsOk: false, controls: { after: { ok: false } } } }).join(), /direct control failed/u);
  assert.match(failures({ trust: { unchanged: false } }).join(), /saved source changed/u);
  assert.match(failures({ trust: { dialog: { name: "Trust this frontend server?" } } }).join(), /a dialog opened/u);
  // Each timing over twice its valid limit, measured under quiet load, fails the stall.
  const timed = (cycle, edit) => {
    const run = completeRun();
    edit(run.cycles[cycle - 1]);
    return timingMisses(assessTiming(run), cycle).join();
  };
  assert.deepEqual(timed(5, () => {}), "");
  assert.match(timed(5, (cycle) => (cycle.session1.reload = shownDocument({ ms: 1781, clickedAt: cycle.session1.reload.clickedAt }))), /loopback stall 5 \(heartbeat\): native Reload took 1781 ms, over twice the slowest healthy 890 ms/u);
  assert.match(timed(5, (cycle) => (cycle.session1.probe = timedProbe(cycle.session1.probe.samples[0].startedAtMs, 19))), /stall 5 \(heartbeat\): the signed probe took 19 ms, over twice the slowest healthy 9 ms/u);
  assert.match(timed(5, (cycle) => (cycle.session1.automatic = shownDocument({ afterWatchMs: 2601 }))), /stall 5 \(heartbeat\): the automatic reload took 2601 ms after the new watch, over twice the first stall's 1300 ms/u);
  assert.match(timed(5, (cycle) => (cycle.session2.probe = timedProbe(cycle.session2.probe.samples[0].startedAtMs, 21))), /stall 5 \(heartbeat\): session 2's signed probe took 21 ms, over twice its slowest healthy 10 ms/u);
});

test("a run needs every stall, both kinds, and no more of the stalled session's watches at the end than after the first stall", () => {
  const run = completeRun("https");
  assert.deepEqual(runFailures(run, loads), []);
  assert.match(runFailures({ ...run, cycles: run.cycles.slice(0, 5) }, loads).join(), /5 stalls instead of 12/u);
  assert.match(runFailures({ ...run, cycles: run.cycles.filter((cycle) => cycle.kind === "heartbeat") }, loads).join(), /no network stall/u);
  const growing = run.cycles.map((cycle, index) => ({ ...cycle, service: { ...cycle.service, session1Watches: index + 2 } }));
  assert.match(runFailures({ ...run, cycles: growing }, loads).join(), /held 13 watches for session 1 after the last stall, 2 after the first/u);
});

test("the network log shows which watch requests stayed open and how long the others took", () => {
  const types = { URL_REQUEST_START_JOB: 1, REQUEST_ALIVE: 2, HTTP_STREAM_JOB_CONTROLLER_BOUND: 3, HTTP_STREAM_REQUEST_STARTED_JOB: 4, SOCKET_POOL_BOUND_TO_SOCKET: 5, SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP: 6, SOCKET_IN_USE: 7, HTTP_STREAM_REQUEST: 8 };
  const constants = { logEventTypes: types, logEventPhase: { PHASE_BEGIN: 1, PHASE_END: 2, PHASE_NONE: 0 }, netError: { ERR_ABORTED: -3 }, timeTickOffset: "1000" };
  const events = [
    { type: 2, phase: 1, time: "0", source: { id: 1 } },
    { type: 1, time: "1", source: { id: 1 }, params: { url: "http://127.0.0.1:3780/@t3code/desktop-frontend" } },
    { type: 1, time: "2", source: { id: 2 }, params: { url: "http://127.0.0.1:3780/@t3code/desktop-frontend" } },
    { type: 2, phase: 2, time: "50", source: { id: 2 }, params: { net_error: -3 } },
    // The first watch's request, its job controller, job and connection, still in use.
    { type: 3, time: "1", source: { id: 1 }, params: { source_dependency: { id: 50 } } },
    { type: 4, time: "1", source: { id: 50 }, params: { source_dependency: { id: 60 } } },
    { type: 5, time: "1", source: { id: 60 }, params: { source_dependency: { id: 70 } } },
    { type: 7, phase: 1, time: "1", source: { id: 70 }, params: { source_dependency: { id: 60 } } },
    // A probe held back by the pool until Desktop's deadline.
    { type: 1, time: "60", source: { id: 3 }, params: { url: "http://127.0.0.1:3780/kiroshi-config.json?repeated-stall=x" } },
    { type: 8, phase: 1, time: "70", source: { id: 3 } },
    { type: 3, time: "70", source: { id: 3 }, params: { source_dependency: { id: 51 } } },
    { type: 4, time: "70", source: { id: 51 }, params: { source_dependency: { id: 61 } } },
    { type: 6, time: "70", source: { id: 61 } },
    { type: 2, phase: 2, time: "30060", source: { id: 3 } },
    { type: 1, time: "70", source: { id: 4 }, params: { url: "https://kiroshi.lan:8443/index.html" } },
  ];
  // An unfinished log, as Desktop leaves it while it runs.
  const text = JSON.stringify({ constants, events }).replace(/\]\}$/u, ",");
  const log = watchRequests(text, "http://127.0.0.1:3780");
  assert.deepEqual(log.watches.map(({ startMs, endMs, netError }) => ({ startMs, endMs, netError })), [{ startMs: 1001, endMs: null, netError: null }, { startMs: 1002, endMs: 1050, netError: "ERR_ABORTED" }]);
  assert.deepEqual(log.others.map(({ path, startMs, endMs, ms, stalledOnPool }) => ({ path, startMs, endMs, ms, stalledOnPool })), [{ path: "/kiroshi-config.json?repeated-stall=x", startMs: 1060, endMs: 31_060, ms: 30_000, stalledOnPool: true }]);
  assert.equal(log.others[0].streamMs, 29_990, "it waited for a connection until Desktop's deadline cancelled it");
  assert.equal(log.watches[0].socket, 70);
  assert.equal(log.watches[0].socketInUseAtEnd, true, "the first watch still holds its connection");
  assert.equal(log.watches[0].keptAfterNextMs, null, "no later watch got a connection");
  assert.equal(log.loggedUntilMs, 31_060);
});

test("the report lists each stall, and each recovered stall's reload awaits the watch reconnect judgment", () => {
  const run = completeRun();
  run.cycles[4] = healthy(5, { session1: { automatic: { outcome: "unavailable", afterWatchMs: null } } });
  Object.assign(run, { limits, session2: { ...run.session2, placement: "the same container as session 1" }, networkLog: { switch: "--log-net-log=/tmp/x.json", watches: [{ endMs: null, socket: 1, keptAfterNextMs: 300_000 }, { endMs: 5, socket: 2, keptAfterNextMs: null }], others: [{ ms: 12 }, { ms: null, stalledOnPool: true, streamMs: 30_000 }] } });
  const results = assess({ loads, parts: [{ part: "repeated-stalls", result: "passed", runs: [run] }] });
  const part = results.parts[0];
  assert.equal(part.result, "pending-decision");
  assert.deepEqual(part.pending.map((item) => item.key), ["watch-reconnect-reload"]);
  assert.match(part.pending[0].message, /loopback: after 11 of 12 watch stalls/u);
  const { markdown } = summarize(results);
  assert.match(markdown, /## Repeated watch stalls: loopback/u);
  assert.match(markdown, /\| 5 \| heartbeat \| 45100 ms \| unavailable \|/u);
  assert.match(markdown, /2 watch requests, 2 of them with a connection; Desktop's network stack kept each watch it gave up open for a median 300000 ms, at most 300000 ms, after its next watch got a connection; 2 other requests to the service, 1 of them unfinished or longer than 25 s; 1 requests waited more than 5 s for a connection/u);
  assert.equal(assess({ loads, parts: [{ part: "repeated-stalls", result: "failed", failures: ["x"], runs: [run] }] }).parts[0].result, "failed", "a failed stall fails the part whatever is pending");
});

test("negative controls, live: a reload that lands elsewhere fails even with the work intact, and every document needs its own load row with both times", () => {
  loads = [];
  const failures = (overrides) => cycleFailures(healthy(3, overrides), loads).join("\n");
  const elsewhere = { hash: "#/", expected: route, matches: false };
  // The work check navigates back to the route afterwards and passes; the landing still fails.
  assert.match(failures({ session1: { automatic: shownDocument({ afterWatchMs: 900, landing: elsewhere }), work: intact } }), /the automatic reload: landed on "#\/", not the route it showed before, "#\/project\/thread-1"/u);
  assert.match(failures({ session1: { reload: shownDocument({ ms: 900, landing: elsewhere }), work: intact } }), /native Reload: landed on "#\/"/u);
  assert.match(failures({ session1: { automatic: shownDocument({ afterWatchMs: 900, landing: null }) } }), /the automatic reload: no record of its landing before navigation/u);
  assert.match(failures({ session1: { automatic: shownDocument({ afterWatchMs: 900, visibleMs: null }) } }), /the automatic reload: no record of its visible frame/u);
  assert.match(failures({ session1: { reload: shownDocument({ ms: 900, visibleMs: null }) } }), /native Reload: no record of its visible frame/u);
  assert.match(failures({ session1: { reload: { outcome: "usable", ms: 900, domReadyMs: null, landing: landed, visibleMs: 950, load: row({ domReadyMs: 900, visibleMs: 950 }) } } }), /native Reload: no record of its DOM check time/u);
  assert.match(failures({ session1: { automatic: shownDocument({ afterWatchMs: 900, load: undefined }) } }), /the automatic reload: no record of its load row/u);
  // The record keeps its reference, but the row is gone, is another document's or lacks a time.
  const kept = shownDocument({ afterWatchMs: 900 });
  loads.splice(loads.findIndex((candidate) => candidate.index === kept.load), 1);
  assert.match(failures({ session1: { automatic: kept } }), new RegExp(`the automatic reload: no record of its load row ${kept.load}, which is not among the document loads`, "u"));
  const other = shownDocument({ afterWatchMs: 900 });
  assert.match(failures({ session1: { automatic: { ...other, timeOrigin: 42 } } }), new RegExp(`its own load row: row ${other.load} is another document's`, "u"));
  const blank = shownDocument({ afterWatchMs: 900 });
  loads.find((candidate) => candidate.index === blank.load).visibleMs = null;
  assert.match(failures({ session1: { automatic: blank } }), new RegExp(`the visible frame in load row ${blank.load}`, "u"));
  // A run fails on a start, the restart, the selection or a healthy Reload without its evidence.
  const fail = (edit) => {
    const run = completeRun("https");
    edit(run);
    return runFailures(run, loads).join("\n");
  };
  assert.match(fail((run) => { run.baseline.session1[1].reload.visibleMs = null; }), /https: healthy native Reload 2: no record of its visible frame/u);
  assert.match(fail((run) => { run.session2.start.visibleMs = null; loads.find((candidate) => candidate.index === run.session2.start.load).visibleMs = null; }), /https: session 2's start: no record of its visible frame, the visible frame in load row/u);
  assert.match(fail((run) => { run.session1.end.visibleMs = null; }), /https: session 1's restart at the end: no record of its visible frame/u);
  assert.match(fail((run) => { delete run.session1.start; }), /https: session 1's start: no record of the document itself/u);
  assert.match(fail((run) => { delete run.session1.end; }), /https: session 1's restart at the end: no record of the document itself/u);
  assert.match(fail((run) => { run.selection = { dialog: null }; }), /https: the selection of the service: no record of the document itself/u);
  // A selection recorded as at 040b83b, by its row alone, is checked against that row.
  assert.deepEqual(fail((run) => { run.selection = { dialog: null, load: row({ domReadyMs: 1900, visibleMs: 2000 }) }; }), "");
  assert.match(fail((run) => { run.selection = { dialog: null, load: row({ domReadyMs: 1900, visibleMs: null }) }; }), /https: the selection of the service: no record of the visible frame in load row/u);
  assert.match(fail((run) => { loads = loads.filter((candidate) => candidate.index !== run.baseline.session1[0].reload.load); }), /https: healthy native Reload 1: no record of its load row \d+, which is not among the document loads/u);
  const clean = completeRun("https");
  assert.deepEqual(runFailures(clean, loads), [], "a complete run has nothing missing");
});

test("negative controls, settled again: a saved run without its evidence or with dangling rows is blocked, and a landing elsewhere fails", () => {
  const settle = (edit) => {
    const run = completeRun("loopback");
    const results = { loads, parts: [{ part: "repeated-stalls", result: "passed", runs: [run] }] };
    edit(results, run);
    return assess(structuredClone(results)).parts[0];
  };
  const intact = settle(() => {});
  assert.equal(intact.result, "pending-decision");
  assert.deepEqual(intact.blocked, []);
  assert.deepEqual(intact.pending.map((item) => item.key), ["watch-reconnect-reload"]);
  // As runs saved before rows were recorded: DOM times only, no landing, no visible frame, no row.
  const old = settle((results, run) => {
    for (const cycle of run.cycles) {
      cycle.session1.automatic = { outcome: "usable", afterWatchMs: 900 };
      cycle.session1.reload = { outcome: "usable", ms: 880 };
    }
    run.baseline.session1 = [{ reload: { outcome: "usable", ms: 850 } }];
    delete run.session1;
    delete run.session2;
    results.loads = [];
  });
  assert.equal(old.result, "blocked", "missing evidence is never settled as pending or passed");
  assert.ok(old.blocked.some((item) => item.key === "repeated-stalls-evidence" && /loopback: stall 1 automatic reload has no record of its landing before navigation, its visible frame, its load row$/u.test(item.message)));
  assert.ok(old.blocked.some((item) => /loopback: session 1's start has no record of the document itself/u.test(item.message)));
  // The reviewer's controls: a row removed while its reference remains, a start without its times.
  const removed = settle((results, run) => { results.loads = results.loads.filter((candidate) => candidate.index !== run.cycles[0].session1.automatic.load); });
  assert.equal(removed.result, "blocked");
  assert.ok(removed.blocked.some((item) => /stall 1 automatic reload has no record of its load row \d+, which is not among the document loads/u.test(item.message)));
  const baseline = settle((results, run) => { results.loads = results.loads.filter((candidate) => candidate.index !== run.baseline.session1[0].reload.load); });
  assert.ok(baseline.blocked.some((item) => /healthy native Reload 1 has no record of its load row/u.test(item.message)));
  const start = settle((results, run) => { run.session2.start.visibleMs = null; results.loads.find((candidate) => candidate.index === run.session2.start.load).visibleMs = null; });
  assert.equal(start.result, "blocked");
  assert.ok(start.blocked.some((item) => /session 2's start has no record of its visible frame, the visible frame in load row/u.test(item.message)));
  const restart = settle((results, run) => { results.loads.find((candidate) => candidate.index === run.session1.end.load).visibleMs = null; });
  assert.ok(restart.blocked.some((item) => /session 1's restart at the end has no record of the visible frame in load row/u.test(item.message)));
  const wrongRow = settle((results, run) => { run.cycles[2].session1.reload.load = run.cycles[3].session1.reload.load; });
  assert.ok(wrongRow.blocked.some((item) => /stall 3 native Reload has no record of its own load row: row \d+ is another document's/u.test(item.message)));
  // A landing elsewhere is a violation however the part was saved.
  const wrong = settle((results, run) => { run.cycles[4].session1.automatic.landing = { hash: "#/", expected: route, matches: false }; });
  assert.equal(wrong.result, "failed");
  assert.ok(wrong.violations.some((item) => item.key === "repeated-stalls-landing" && /stall 5 automatic reload landed on "#\/"/u.test(item.message)));
});

test("the landing is read as soon as the window is usable, before anything else can change the route", async () => {
  // A fake window: the old document, then the new one on another route, which the measurement that
  // follows would move back to the original route, as a later navigation would.
  let hash = "#/";
  let timeOrigin = 1;
  let calls = 0;
  const desktop = {
    async state() {
      calls += 1;
      if (calls === 2) timeOrigin = 2;
      return { timeOrigin, hash, unavailable: false, kiroshi: "complete", customFrontend: true };
    },
    async appReady() {
      return timeOrigin === 2;
    },
    async waitUsable(since) {
      hash = route;
      return { usable: true, domReadyMs: Date.now() - since, visibleMs: Date.now() - since + 40 };
    },
  };
  const document = await nextDocument(desktop, { before: 1, since: Date.now(), timeout: 2000, expectedRoute: route });
  assert.equal(document.outcome, "usable");
  assert.deepEqual(document.landing, { hash: "#/", expected: route, matches: false }, "the repaired route afterwards does not count");
  assert.equal(typeof document.visibleMs, "number");
  // The unavailable page is a document of its own, never usable.
  const unavailable = await nextDocument({ async state() { return { timeOrigin: 3, unavailable: true }; }, async appReady() { return false; } }, { before: 2, since: Date.now(), timeout: 1000, expectedRoute: route });
  assert.equal(unavailable.outcome, "unavailable");
  assert.equal(unavailable.landing, null);
});

test("diagnostics place each probe sample among the service's answer, Desktop's network stack and the CPU used around it", () => {
  const samples = [{ tag: "loopback-stall-8-second-1", ms: 21, startedAtMs: 10_000, endedAtMs: 10_021, resource: null }];
  const [context] = probeContext(samples, {
    serviceTimes: new Map([["loopback-stall-8-second-1", new Date(10_015).toISOString()]]),
    networkRequests: [{ path: "/kiroshi-config.json?repeated-stall=loopback-stall-8-second-1", startMs: 10_012, ms: 4 }],
    cpu: { host: [{ from: 9_900, to: 10_100, hostBusyPct: 92, cpuPressureMs: 40, groupsCpuMs: { "host renderer": 150, "host node": 30 } }, { from: 20_000, to: 20_200, hostBusyPct: 5, cpuPressureMs: 0, groupsCpuMs: { idle: 1 } }] },
  });
  assert.deepEqual(context, { tag: "loopback-stall-8-second-1", ms: 21, at: new Date(10_000).toISOString(), serviceAnsweredAfterMs: 15, networkStackMs: 4, networkStackStartAfterMs: 12, resource: null, hostBusyPct: 92, cpuPressureMs: 40, cpu: { host: ["host renderer 150 ms", "host node 30 ms"] } });
});

test("the CPU sampler's command line never names Desktop's folder, which desktop.sh counts to see Desktop quit", async () => {
  const { SAMPLER } = await import("./repeated-stalls.mjs");
  assert.doesNotMatch(SAMPLER, /\/opt\/t3code-desktop\//u, "pgrep -f /opt/t3code-desktop/ would count the sampler as a Desktop process");
  assert.match(SAMPLER, /"\/opt\/t3code" \+ "-desktop\/"/u);
});
