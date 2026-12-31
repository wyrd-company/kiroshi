import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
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
        threadCommand: async (id, command, args) => ({ id, command, args, purpose }),
        toolEntry: async () => entry,
        async setToolEntry(value) { assert.equal(purpose, "tools"); entry = value; },
        async close() { closed.push(purpose); },
      };
    },
  };
  const sessions = createAgentServerSessions({
    store: { readPairings: () => ({}) }, connector, serverUrl: "http://localhost:1234", approvedEnvironmentId: "dev",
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
  await sessions.reconcileToolEntry(transport, false);
  assert.equal(entry, null);
  entry = { transport: { type: "stdio", command: "unrelated" } };
  await sessions.reconcileToolEntry(transport, false);
  assert.equal(entry.transport.command, "unrelated");
  assert.deepEqual(closed, ["tools", "threads", "tools", "tools", "tools"]);
});
