// `thread.command` acts only in the verified invocation thread. These tests check the audit of the
// pinned T3 Code command schema, then drive the production connector (`createLibraryConnector`) against
// a test-owned `orchestration.dispatchCommand` handler, directly and through the Controller's
// (`performThreadOp`) and the Agent's (`performThreadHostOp`) paths. A refused command never reaches the
// handler.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { memoryCredentialStore, schemas } from "@wyrd-company/t3code-lib";
import { WebSocketServer } from "ws";

import { createAgentServerSessions } from "../src/agent/server-sessions.mjs";
import { createPairingPolicy } from "../src/extensions/pairing-policy.mjs";
import { createLibraryConnector, createPairings, PairingError } from "../src/extensions/pairings.mjs";
import { scopeThreadCommand, THREAD_COMMAND_SCOPES } from "../src/extensions/thread-command-scope.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { waitFor } from "./support/policy-helpers.mjs";

const ENV = "env-a";
const THREAD = "thread-here";
const OTHER = "thread-elsewhere";
const SCOPE = { environmentId: ENV, threadId: THREAD };

const creation = { createdBy: "agent", creationSource: "server" };
const message = (extra = {}) => ({ ...creation, messageId: "message-1", text: "Hello", attachments: [], dispatchMode: { type: "start_immediately" }, ...extra });
const threadRecord = (threadId, environmentId = ENV) => ({ version: 1, contextId: "ctx-1", label: "Earlier work", kind: "thread", environmentId, threadId, title: "Earlier work" });

/** Commands that stay in the verified thread, with the field T3 Code chooses the thread by. */
const ALLOWED = [
  ["thread.pin", { orderKey: "a1" }, "threadId"],
  ["thread.pin", { threadId: THREAD, orderKey: "a1" }, "threadId"],
  ["message.dispatch", message(), "threadId"],
  ["message.dispatch", message({ senderThreadId: THREAD, context: { version: 1, records: [threadRecord(THREAD)] } }), "threadId"],
  ["delegated_task.wake-policy", { taskId: "task-1", completionWake: "always" }, "parentThreadId"],
];

/** Payloads that name another thread or server somewhere, and where. */
const SPOOFED = [
  ["thread.pin", { threadId: OTHER, orderKey: "a1" }, "threadId", "thread"],
  ["thread.pin", { orderKey: "a1", targetThreadId: OTHER }, "targetThreadId", "thread"],
  ["message.dispatch", message({ context: { version: 1, records: [threadRecord(OTHER)] } }), "context.records[0].threadId", "thread"],
  ["message.dispatch", message({ context: { version: 1, records: [threadRecord(THREAD, "env-other")] } }), "context.records[0].environmentId", "server"],
  ["message.dispatch", message({ sourcePlanRef: { threadId: OTHER, planId: "plan-1" } }), "sourcePlanRef.threadId", "thread"],
  ["message.dispatch", message({ senderThreadId: OTHER }), "senderThreadId", "thread"],
  ["message.dispatch", message({ linkedSender: { environmentId: "env-other", threadId: THREAD, title: "Elsewhere" } }), "linkedSender.environmentId", "server"],
  ["delegated_task.wake-policy", { parentThreadId: OTHER, taskId: "task-1", completionWake: "always" }, "parentThreadId", "thread"],
];

/** Commands whose purpose is another thread. */
const UNSCOPED = ["thread.create", "thread.fork", "thread.merge_back", "delegated_task.request", "thread.created.record"];

/** A synthetic T3 Code server whose `orchestration.dispatchCommand` handler records what reaches it. */
async function startDispatcher(t) {
  const dispatched = [];
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/auth/websocket-ticket") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket: "ws-ticket", expiresAt: "2030-01-01T00:00:00.000Z" }));
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg._tag !== "Request" || msg.tag !== "orchestration.dispatchCommand") return;
      dispatched.push(msg.payload);
      ws.send(JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value: { sequence: dispatched.length } } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const store = memoryCredentialStore();
  await store.save({ accessToken: "synthetic-token" });
  const policy = createPairingPolicy({ origin: new URL("http://127.0.0.1:9999"), allowedOrigins: [url] });
  const connection = createLibraryConnector(policy, { probeMs: 3_000 }).open({ serverUrl: url, store, label: "Kiroshi" });
  t.after(async () => {
    await connection.close();
    wss.close();
    await new Promise((done) => server.close(done));
  });
  return { dispatched, connection };
}

/**
 * Runs every case through `send(command, args)`, which resolves to the dispatch result or throws the
 * contract error as `{ code, reason, message }`.
 */
async function checkCases(dispatched, send) {
  for (const [command, args, field] of ALLOWED) {
    const before = dispatched.length;
    await send(command, args);
    assert.equal(dispatched.length, before + 1, `${command} was dispatched`);
    const payload = dispatched.at(-1);
    assert.equal(payload.type, command);
    assert.equal(payload[field], THREAD, `${command} acts in the verified thread`);
    if (field !== "threadId") assert.equal(payload.threadId, undefined, `${command} carries no other thread field`);
  }
  for (const [command, args, at, kind] of SPOOFED) {
    await assert.rejects(send(command, args), { code: "invalid_input", reason: "target_conflict", message: `\`${command}\` names another ${kind} at \`${at}\`, and a plugin can only command the thread it runs in.` }, `${command} ${at}`);
  }
  for (const command of UNSCOPED) {
    await assert.rejects(send(command, { ...creation, title: "New" }), (error) => error.code === "invalid_input" && error.reason === "target_conflict" && error.message.startsWith(`\`${command}\` `) && error.message.endsWith("a plugin can only command the thread it runs in."), command);
  }
  await assert.rejects(send("not.a.command", {}), { code: "invalid_input", reason: "malformed_request" });
  assert.equal(dispatched.length, ALLOWED.length, "no refused command reached the server");
}

const contractError = (error) => {
  if (!(error instanceof PairingError)) throw error;
  return Object.assign(new Error(error.message), { code: error.code, reason: error.details.reason });
};

test("the audit names every command of the pinned T3 Code schema and the field it acts on", () => {
  const members = schemas.orchestrationCommands.OrchestrationV2Command.options;
  assert.deepEqual(Object.keys(THREAD_COMMAND_SCOPES).sort(), members.map((member) => member.shape.type.value).sort());
  for (const member of members) {
    const type = member.shape.type.value;
    const rule = THREAD_COMMAND_SCOPES[type];
    if (typeof rule === "string") assert.ok(Object.hasOwn(member.shape, rule), `${type} has ${rule}`);
    else assert.ok(["threadId", "parentThreadId", "targetThreadId"].some((field) => Object.hasOwn(member.shape, field)), type);
  }
  assert.deepEqual(Object.keys(THREAD_COMMAND_SCOPES).filter((type) => typeof THREAD_COMMAND_SCOPES[type] !== "string").sort(), [...UNSCOPED].sort());
  assert.equal(scopeThreadCommand(SCOPE, "thread.pin", { orderKey: "a1", commandId: "c-1" }).payload.commandId, "c-1");
  assert.equal(scopeThreadCommand(SCOPE, "thread.pin", { orderKey: "a1", type: "thread.delete" }).payload.type, "thread.pin");
});

test("the connector sends only commands confined to the verified thread", async (t) => {
  const { dispatched, connection } = await startDispatcher(t);
  await checkCases(dispatched, (command, args) => connection.threadCommand(SCOPE, command, args, AbortSignal.timeout(3_000)).catch((error) => {
    throw contractError(error);
  }));
});

test("the Controller holding a person's pairing confines the command the same way", async (t) => {
  const { dispatched, connection } = await startDispatcher(t);
  const fake = createFakeServers();
  const serverUrl = "http://127.0.0.1:43111";
  fake.add(serverUrl, ENV);
  const connector = { ...fake.connector, open: (options) => ({ ...fake.connector.open(options), threadCommand: connection.threadCommand }) };
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-thread-command-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policy = createPairingPolicy({ origin: new URL("http://127.0.0.1:9999"), allowedOrigins: [serverUrl] });
  const pairings = createPairings({ dir, policy, connector, probeMs: 3_000 });
  t.after(() => pairings.close());
  const user = { userId: "user-1" };
  await pairings.pair(user, { link: fake.link(serverUrl), environmentId: ENV });
  await checkCases(dispatched, (command, args) => pairings.performThreadOp(user, ENV, { operation: "thread.command", threadId: THREAD, command, args }).catch((error) => {
    throw contractError(error);
  }));
});

test("an Agent confines the command the same way on its own connection to its server", async (t) => {
  const { dispatched, connection } = await startDispatcher(t);
  const sessions = createAgentServerSessions({
    store: { readPairings: () => ({}), holdPairings: () => ({ save() {} }) },
    serverUrl: "http://localhost:1234",
    approvedEnvironmentId: ENV,
    connector: {
      async localSession() {
        return {
          ...connection,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          environmentId: async () => ENV,
          async *watchThreads(signal) {
            yield { ready: true };
            if (!signal.aborted) await once(signal, "abort");
          },
          async close() {},
        };
      },
    },
  });
  t.after(() => sessions.close());
  await sessions.startAll();
  await waitFor(() => sessions.observation().ownSession === true, { label: "the Agent's own session is live" });
  await checkCases(dispatched, async (command, args) => {
    const outcome = await sessions.performThreadHostOp({ operation: "thread.command", threadId: THREAD, command, args });
    if (outcome.error) throw Object.assign(new Error(outcome.error.message), outcome.error);
    return outcome.result;
  });
});
