import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { threadEvents } from "../src/extensions/pairings.mjs";
import { createAgentServerSessions } from "../src/agent/server-sessions.mjs";
import { waitFor } from "./support/policy-helpers.mjs";

test("only an authenticated session of the approved server can do thread work or change its tool entry", async (t) => {
  let environmentId = "elsewhere";
  let entry;
  const closed = [];
  const events = [];
  const connector = {
    async localSession(_connector, _url, purpose) {
      return {
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        environmentId: async () => environmentId,
        async *watchThreads(signal) {
          yield { ready: true };
          yield { kind: "thread.created", threadId: "one" };
          await once(signal, "abort");
        },
        readThread: async (id) => ({ id, purpose }),
        threadCommand: async ({ threadId: id }, command, args) => ({ id, command, args, purpose }),
        toolEntry: async () => entry,
        async setToolEntry(value) { assert.equal(purpose, "tools"); entry = value; },
        async close() { closed.push(purpose); },
      };
    },
  };
  const sessions = createAgentServerSessions({
    store: { readPairings: () => ({}), holdPairings: () => ({ save() {} }) }, connector, serverUrl: "http://localhost:1234", approvedEnvironmentId: "dev",
    onThreadEvent: (pairing, event) => events.push([pairing, event.threadId]),
  });
  t.after(() => sessions.close());
  const transport = { type: "stdio", command: "node", args: ["tools.mjs", "agent.sock"] };
  const read = () => sessions.performThreadHostOp({ operation: "thread.read", threadId: "one" });
  await sessions.startAll();
  await waitFor(() => sessions.observation().state === "changed");
  assert.equal((await read()).error.code, "unavailable");
  await assert.rejects(sessions.reconcileToolEntry(transport, true), /changed/);
  assert.deepEqual(closed, ["tools"]);
  assert.equal(entry, undefined);
  assert.deepEqual(events, []);
  await sessions.close();
  environmentId = "dev";
  await sessions.startAll();
  await waitFor(() => events.length === 1);
  assert.deepEqual(events, [[undefined, "one"]]);
  assert.deepEqual((await read()).result, { id: "one", purpose: "threads" });
  assert.equal((await sessions.performThreadHostOp({ operation: "thread.command", threadId: "one", command: "rename" })).result.purpose, "threads");
  await sessions.reconcileToolEntry(transport, true);
  assert.deepEqual(entry, { transport });
  entry.enabled = false;
  const moved = { ...transport, args: ["new/tools.mjs", "agent.sock"] };
  await sessions.reconcileToolEntry(moved, true);
  assert.deepEqual(entry, { transport: moved, enabled: false });
  await sessions.reconcileToolEntry(transport, false);
  assert.equal(entry, null);
  entry = { transport: { type: "stdio", command: "unrelated" } };
  await sessions.reconcileToolEntry(transport, false);
  assert.equal(entry.transport.command, "unrelated");
  assert.deepEqual(closed, ["tools", "threads", "tools", "tools", "tools", "tools"]);
});

test("renewal keeps the old stream through a failed attempt and drains its host calls after the switch", async (t) => {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const created = Promise.withResolvers();
  const closed = [];
  const observations = [];
  const events = [];
  let opens = 0;
  const sessions = createAgentServerSessions({
    store: { readPairings: () => ({}), holdPairings: () => ({ save() {} }) }, serverUrl: "http://localhost:1234", approvedEnvironmentId: "dev",
    retryBaseMs: 10,
    onThreadEvent: (_, event) => events.push(event.threadId),
    onObservation: (observation) => observations.push(observation.state),
    connector: {
      async localSession() {
        const number = ++opens;
        if (number === 2) throw new Error("Transient failure");
        return {
          expiresAt: new Date(Date.now() + (number === 1 ? 60_200 : 600_000)).toISOString(),
          environmentId: async () => "dev",
          async *watchThreads(signal) {
            if (number !== 1) await ready.promise;
            yield { ready: true };
            if (number === 1) await created.promise;
            yield { kind: "thread.created", threadId: "new" };
            if (!signal.aborted) await once(signal, "abort");
          },
          async readThread() {
            if (number === 1) {
              started.resolve();
              await release.promise;
            }
            return number;
          },
          async close() { closed.push(number); },
        };
      },
    },
  });
  t.after(async () => {
    ready.resolve();
    created.resolve();
    release.resolve();
    await sessions.close();
  });
  const read = () => sessions.performThreadHostOp({ operation: "thread.read", threadId: "one" });
  await sessions.startAll();
  await waitFor(() => sessions.observation().ownSession);
  const running = read();
  await started.promise;
  await waitFor(() => opens === 3);
  created.resolve();
  await waitFor(() => events.length);
  ready.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await read()).result, 3);
  assert.deepEqual(closed, []);
  release.resolve();
  assert.equal((await running).result, 1);
  await waitFor(() => closed.length);
  assert.deepEqual(closed, [1]);
  assert.deepEqual(events, ["new"]);
  assert.deepEqual(observations.slice(observations.indexOf("confirmed")), ["confirmed"]);
});

test("when the server is down, retries back off without issuing thread or settings sessions", async (t) => {
  let issues = 0;
  let offline = true;
  const retries = [];
  const sessions = createAgentServerSessions({
    store: { readPairings: () => ({}), holdPairings: () => ({ save() {} }) }, serverUrl: "http://localhost:1234", approvedEnvironmentId: "dev",
    retryBaseMs: 10, retryMaxMs: 40,
    connector: {
      async descriptor() { if (offline) throw new Error("offline"); },
      async localSession() { issues += 1; throw new Error("session unavailable"); },
    },
    log(event, detail) { if (event === "agent-server-session-unavailable") retries.push(detail.retryInMs); },
  });
  t.after(() => sessions.close());
  await sessions.startAll();
  await assert.rejects(sessions.reconcileToolEntry({}, false), /offline/);
  await waitFor(() => retries.length >= 4);
  assert.deepEqual(retries.slice(0, 4), [10, 20, 40, 40]);
  assert.equal(issues, 0);
  // Once the server answers, failed session creation merits a longer wait than a cheap descriptor read.
  offline = false;
  await waitFor(() => issues >= 2);
  assert.ok(retries.at(-1) > 40);
});

test("the first archived and active snapshots can take longer than an identity probe", async (t) => {
  let issued = 0;
  const events = [];
  const threads = (prefix) => Array.from({ length: 10_000 }, (_, i) => ({ id: prefix + i, createdAt: "2026-01-01T00:00:00Z" }));
  const sessions = createAgentServerSessions({
    store: { readPairings: () => ({}), holdPairings: () => ({ save() {} }) }, serverUrl: "http://localhost:1234", approvedEnvironmentId: "dev",
    probeMs: 50,
    onThreadEvent: (_, event) => events.push(event.threadId),
    connector: {
      async localSession() {
        issued += 1;
        return {
          environmentId: async () => "dev",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          watchThreads(signal) {
            return threadEvents(async function* () {
              yield { kind: "snapshot", snapshot: { snapshotSequence: 1, threads: threads("active-") } };
              yield { kind: "thread.created", threadId: "new" };
              if (!signal.aborted) await once(signal, "abort");
            }, {
              async loadArchivedSnapshot() {
                await delay(100, undefined, { signal });
                return { snapshotSequence: 1, threads: threads("archived-") };
              },
            });
          },
          async close() {},
        };
      },
    },
  });
  t.after(() => sessions.close());
  await sessions.startAll();
  await waitFor(() => events.length || issued > 1);
  assert.equal(issued, 1);
  assert.equal(sessions.observation().ownSession, true);
  assert.deepEqual(events, ["new"]);
});
