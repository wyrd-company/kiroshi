import assert from "node:assert/strict";
import { test } from "node:test";

import { assess } from "./decisions.mjs";
import { cycleFailures, runFailures, STALLS, watchRequests } from "./repeated-stalls.mjs";
import { summarize } from "./summary.mjs";

const limits = { reloadMs: 1600, probeMs: 20, session2ProbeMs: 25, automaticMs: 1200 };
const intact = { passed: true, items: { route: "pass", draft: "pass", turn: "pass", approval: "pass", terminalCommand: "pass" } };
const healthy = (index, overrides = {}) => ({
  origin: "loopback",
  index,
  kind: index % 2 ? "heartbeat" : "network",
  session1: { reconnect: { watch: `watch-${index + 2}`, afterStallMs: 45_100, waitedMs: 45_200 }, automatic: { outcome: "usable", afterWatchMs: 1300 }, probe: { status: 200, ms: 18 }, reload: { outcome: "usable", ms: 1550 }, work: intact, ...overrides.session1 },
  session2: { state: { timeOrigin: 1 }, sameDocument: true, documentLoads: 0, watch: "watch-2", watchOpen: true, heartbeatAgeMs: 4000, newWatches: null, probe: { status: 200, ms: 20 }, work: intact, ...overrides.session2 },
  service: { sameInstance: true, controlsOk: true, session1Watches: 1, ...overrides.service },
  trust: { unchanged: true, dialog: null, ...overrides.trust },
});

test("a stall passes only when both sessions recovered within the baseline's bounds", () => {
  assert.deepEqual(cycleFailures(healthy(1), limits), []);
  const failures = (overrides) => cycleFailures(healthy(5, overrides), limits);
  assert.match(failures({ session1: { automatic: { outcome: "unavailable", afterWatchMs: null } } }).join(), /automatic reload ended: unavailable/u);
  assert.match(failures({ session1: { reconnect: { watch: null, waitedMs: 85_000 } } }).join(), /no new watch within 85 s/u);
  assert.match(failures({ session1: { reload: { outcome: "unavailable", ms: 30_290 } } }).join(), /native Reload ended: unavailable after 30290 ms/u);
  assert.match(failures({ session1: { reload: { outcome: "usable", ms: 3201 } } }).join(), /over twice the slowest healthy 1600 ms/u);
  assert.match(failures({ session1: { probe: { status: 502, ms: 30_010 } } }).join(), /signed probe got 502/u);
  assert.match(failures({ session1: { probe: { status: 200, ms: 41 } } }).join(), /over twice the slowest healthy 20 ms/u);
  assert.match(failures({ session1: { automatic: { outcome: "usable", afterWatchMs: 2401 } } }).join(), /over twice the first stall's 1200 ms/u);
  assert.match(failures({ session1: { work: { passed: false, items: { draft: "fail" } } } }).join(), /session 1's work/u);
  assert.match(failures({ session2: { documentLoads: 1 } }).join(), /session 2 loaded 1 documents/u);
  assert.match(failures({ session2: { sameDocument: false } }).join(), /session 2 left its document/u);
  assert.match(failures({ session2: { watchOpen: false } }).join(), /session 2's watch watch-2 closed/u);
  assert.match(failures({ session2: { newWatches: 1 } }).join(), /session 2 opened 1 new watches/u);
  assert.match(failures({ session2: { heartbeatAgeMs: 31_000 } }).join(), /no heartbeat for 31000 ms/u);
  assert.match(failures({ session2: { probe: { status: 200, ms: 51 } } }).join(), /its slowest healthy 25 ms/u);
  assert.match(failures({ service: { controlsOk: false, controls: { after: { ok: false } } } }).join(), /direct control failed/u);
  assert.match(failures({ trust: { unchanged: false } }).join(), /saved source changed/u);
  assert.match(failures({ trust: { dialog: { name: "Trust this frontend server?" } } }).join(), /a dialog opened/u);
});

test("a run needs every stall, both kinds, and no more of the stalled session's watches at the end than after the first stall", () => {
  const cycles = Array.from({ length: STALLS }, (_, index) => healthy(index + 1));
  assert.deepEqual(runFailures({ origin: "https", cycles }), []);
  assert.match(runFailures({ origin: "https", cycles: cycles.slice(0, 5) }).join(), /5 stalls instead of 12/u);
  assert.match(runFailures({ origin: "https", cycles: cycles.filter((cycle) => cycle.kind === "heartbeat") }).join(), /no network stall/u);
  const growing = cycles.map((cycle, index) => ({ ...cycle, service: { ...cycle.service, session1Watches: index + 2 } }));
  assert.match(runFailures({ origin: "loopback", cycles: growing }).join(), /held 13 watches for session 1 after the last stall, 2 after the first/u);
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
  const cycles = Array.from({ length: STALLS }, (_, index) => healthy(index + 1));
  cycles[4] = healthy(5, { session1: { automatic: { outcome: "unavailable", afterWatchMs: null } } });
  const run = { origin: "loopback", cycles, limits, session2: { placement: "the same container as session 1" }, networkLog: { switch: "--log-net-log=/tmp/x.json", watches: [{ endMs: null, socket: 1, keptAfterNextMs: 300_000 }, { endMs: 5, socket: 2, keptAfterNextMs: null }], others: [{ ms: 12 }, { ms: null, stalledOnPool: true, streamMs: 30_000 }] } };
  const results = assess({ parts: [{ part: "repeated-stalls", result: "passed", runs: [run] }] });
  const part = results.parts[0];
  assert.equal(part.result, "pending-decision");
  assert.deepEqual(part.pending.map((item) => item.key), ["watch-reconnect-reload"]);
  assert.match(part.pending[0].message, /loopback: after 11 of 12 watch stalls/u);
  const { markdown } = summarize(results);
  assert.match(markdown, /## Repeated watch stalls: loopback/u);
  assert.match(markdown, /\| 5 \| heartbeat \| 45100 ms \| unavailable \|/u);
  assert.match(markdown, /2 watch requests, 2 of them with a connection; Desktop's network stack kept each watch it gave up open for a median 300000 ms, at most 300000 ms, after its next watch got a connection; 2 other requests to the service, 1 of them unfinished or longer than 25 s; 1 requests waited more than 5 s for a connection/u);
  assert.equal(assess({ parts: [{ part: "repeated-stalls", result: "failed", failures: ["x"], runs: [run] }] }).parts[0].result, "failed", "a failed stall fails the part whatever is pending");
});
