// Focused regression tests for Slice 3 Round 1 review findings (all 10 P1s + 1 P3):
// 1. Production `createLibraryConnector().open().readThread` & `threadCommand` against pinned
//    `@wyrd-company/t3code-lib` 0.11.0 with a real synthetic HTTP+WebSocket Effect-RPC server.
// 2. Session loss (user sign-out & short-lived thread-session expiry) immediately interrupts only
//    that session's active invocations (and nested calls) on Controller and Agents.
// 3. Controller-executed plugin invocation reading/commanding a thread paired through a healthy
//    Agent (`thread_perform` -> `thread_outcome`) and clean unavailability when the Agent is down.
// 4. Equivalent destination policy & redirect refusal on BOTH Controller and Agent `connection.call`.
// 5. Upgrade exposure confirmation on `plugins/stage`, `plugins/trust`, `plugins/pin`, async
//    validation race recheck, and history recording.
// 6. `POST /api/plugins/<id>/revoke-trust` keeps placement reads/management healthy while stopping
//    the revoked backend everywhere.
// 7. Live `agent.revoke` reports `agent_revoked` and emits `revoke -> terminated -> pairing_ended`
//    with ZERO spurious `cancel(access_revoked)`.
// 8. Personal enablement and pairing membership changes immediately emit `availability` WS events
//    without unrelated placement mutations.
// 9. Controller UI `policy-ui.js`: unaffected connected Agent is NOT falsely marked stale on an
//    unrelated global revision bump (while disconnected Agent IS marked stale).
// 10. Controller UI `policy-ui.js`: combined-mode owner-only `reach.confirm` action shows
//     additional stores and activates the held JS backend while members cannot submit it.
// 11. P3: `#exposure-confirm-box` sits outside hidden tab panels so tag/binding confirmation is
//     immediately visible and focusable from any tab.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AGENT_PROTOCOL_VERSION, API_VERSION, checkTranscript } from "@wyrd-company/kiroshi-service-contract";
import { memoryCredentialStore } from "@wyrd-company/t3code-lib";
import WebSocket, { WebSocketServer } from "ws";

import { createPairingPolicy } from "../src/extensions/pairing-policy.mjs";
import { createLibraryConnector } from "../src/extensions/pairings.mjs";
import { createPluginManager } from "../src/plugins/manager.mjs";
import { createPolicyUi } from "../src/extensions/ui/policy-ui.js";
import { freePort, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import {
  applyOwnerChange,
  enrollAndApproveAgent,
  installLocalPlugin,
  setPersonalPluginEnabled,
  startController,
  startOidcProvider,
  waitFor,
  writePluginPackage,
} from "./support/policy-helpers.mjs";
import { buildInfiniteLoopWasm } from "./support/wasm-builder.mjs";

const OWNER_USER = { sub: "owner-1", name: "Owner", email: "owner@example.test" };
const ALICE_USER = { sub: "alice-1", name: "Alice", email: "alice@example.test" };
const ISO_NOW = "2026-12-20T12:00:00.000Z";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function signInSession(controller, provider, user) {
  provider.setUser(user);
  return (await signIn(controller, provider)).done.body.session;
}

function createSampleThreadProjection(threadId) {
  return {
    thread: {
      id: threadId,
      projectId: "proj-1",
      title: `Projection ${threadId}`,
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: "prov-1",
      modelSelection: { instanceId: "prov-1", model: "default" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: ISO_NOW,
      updatedAt: ISO_NOW,
      archivedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: ISO_NOW,
  };
}

function makeRemPlugin(dir, { pluginId, version = "1.0.0", extraOp = "", toolName = null, access = ["state.read", "state.write", "thread.read", "thread.command", "connection.call:ext", "plugin.invoke"] } = {}) {
  const opInput = {
    type: "object",
    properties: {
      mode: { type: "string" },
      target: { type: "object" },
      operation: { type: "string" },
      input: { type: "object" },
      connection: { type: "string" },
      action: { type: "string" },
      command: { type: "string" },
      args: { type: "object" },
    },
    additionalProperties: false,
  };
  return writePluginPackage(
    dir,
    {
      name: `@rem/${pluginId.replace(/\./gu, "-")}`,
      version,
      type: "module",
      kiroshi: {
        pluginId,
        hostApi: "^1.0.0",
        access: { required: [], optional: access },
        backend: {
          runtime: "javascript",
          backendContract: "1.0",
          module: "./backend.mjs",
          operations: [
            {
              name: `${pluginId}/v1/op`,
              input: opInput,
              result: { type: "object" },
              access: [],
              thread: "none",
            },
            {
              name: `${pluginId}/v1/thread-op`,
              input: opInput,
              result: { type: "object" },
              access: [],
              thread: "required",
              ...(toolName ? { tool: { name: toolName, target: "thread-server" } } : {}),
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `
const PLUGIN_ID = ${JSON.stringify(pluginId)};
const VERSION = ${JSON.stringify(version)};
let ctx = null;
export function invoke(msg) {
  const inp = msg.input ?? {};
  const mode = inp.mode ?? "echo";
  ctx = { mode, target: msg.target ?? null };
  if (mode === "echo") return [0, { pluginId: PLUGIN_ID, version: VERSION, target: ctx.target }];
  if (mode === "conn") {
    return [1, { operation: "connection.call", input: { connection: inp.connection ?? "ext", action: inp.action ?? "ping", payload: { from: PLUGIN_ID } } }];
  }
  if (mode === "thread-read") {
    return [1, { operation: "thread.read", input: {} }];
  }
  if (mode === "thread-cmd") {
    return [1, { operation: "thread.command", input: { command: inp.command ?? "thread.pin", ...(inp.args !== undefined ? { args: inp.args } : {}) } }];
  }
  if (mode === "invoke") {
    return [1, { operation: "plugin.invoke", input: { operation: inp.operation, target: inp.target, input: inp.input ?? {} } }];
  }
  ${extraOp}
  return [0, { mode }];
}
export function resume(outcome) {
  if (outcome && outcome.error) {
    return [0, { hostError: outcome.error }];
  }
  const value = outcome ? outcome.result : null;
  if (ctx?.mode === "conn") return [0, { conn: value }];
  if (ctx?.mode === "thread-read") return [0, { thread: value, target: ctx.target }];
  if (ctx?.mode === "thread-cmd") return [0, { command: value, target: ctx.target }];
  if (ctx?.mode === "invoke") return [0, { nested: value }];
  return [0, { value }];
}
`,
    },
  );
}

// ============================================================================
// Finding 1: Production createLibraryConnector readThread & threadCommand
// ============================================================================
test("Finding 1: createLibraryConnector readThread and threadCommand use supported @wyrd-company/t3code-lib RPC calls, pin verified threadId, and honor abort signals", async () => {
  const port = await freePort();
  const receivedRequests = [];
  const receivedInterrupts = [];
  let holdNextRead = false;

  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/auth/websocket-ticket") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ticket: "ws-ticket-1", expiresAt: "2030-01-01T00:00:00.000Z" }));
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg._tag === "Interrupt") {
        receivedInterrupts.push(msg);
        return;
      }
      if (msg._tag !== "Request") return;
      receivedRequests.push(msg);
      if (msg.tag === "orchestration.getThreadProjection") {
        if (holdNextRead) return;
        ws.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: msg.id,
            exit: { _tag: "Success", value: createSampleThreadProjection(msg.payload.threadId) },
          }),
        );
        return;
      }
      if (msg.tag === "orchestration.dispatchCommand") {
        ws.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: msg.id,
            exit: { _tag: "Success", value: { sequence: 11 } },
          }),
        );
      }
    });
  });

  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const serverUrl = `http://127.0.0.1:${port}`;
  const policy = createPairingPolicy({ origin: new URL("http://127.0.0.1:9999"), allowedOrigins: [serverUrl] });
  const connector = createLibraryConnector(policy, { probeMs: 3_000 });
  const store = memoryCredentialStore();
  await store.save({ accessToken: "tok-synthetic-1" });
  const handle = connector.open({ serverUrl, store, label: "KiroshiTest" });

  try {
    // 1. readThread calls orchestration.getThreadProjection and decodes real projection schema.
    const projection = await handle.readThread("thread-real-1", AbortSignal.timeout(3_000));
    assert.equal(projection.thread.id, "thread-real-1");
    assert.equal(projection.thread.title, "Projection thread-real-1");
    assert.equal(receivedRequests[0].tag, "orchestration.getThreadProjection");
    assert.deepEqual(receivedRequests[0].payload, { threadId: "thread-real-1" });

    // 2. threadCommand calls orchestration.dispatchCommand with valid OrchestrationV2Command,
    //    overriding any spoofed threadId/type in args with the verified threadId and command.
    const cmdRes = await handle.threadCommand(
      "thread-real-1",
      "thread.pin",
      { threadId: "spoofed-other-thread", type: "thread.delete", orderKey: "a1" },
      AbortSignal.timeout(3_000),
    );
    assert.deepEqual(cmdRes, { sequence: 11 });
    assert.equal(receivedRequests[1].tag, "orchestration.dispatchCommand");
    assert.equal(receivedRequests[1].payload.type, "thread.pin");
    assert.equal(receivedRequests[1].payload.threadId, "thread-real-1");
    assert.equal(receivedRequests[1].payload.orderKey, "a1");
    assert.equal(typeof receivedRequests[1].payload.commandId, "string");
    assert.ok(receivedRequests[1].payload.commandId.length > 0);

    // 3. Invalid command payload is rejected by pinned @wyrd-company/t3code-lib schema validation.
    await assert.rejects(
      () => handle.threadCommand("thread-real-1", "not.a.real.command", {}, AbortSignal.timeout(3_000)),
      (err) => err.name === "T3PreconditionError",
    );

    // 4. Aborting signal cancels in-flight readThread and sends Interrupt over the RPC transport.
    holdNextRead = true;
    const ac = new AbortController();
    const pendingRead = handle.readThread("thread-real-1", ac.signal);
    await waitFor(() => receivedRequests.length >= 3, { label: "third RPC request arrived" });
    ac.abort(new Error("caller cancelled"));
    await assert.rejects(() => pendingRead);
    await waitFor(() => receivedInterrupts.length >= 1, { label: "RPC Interrupt frame sent" });
  } finally {
    await handle.close();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

// ============================================================================
// Findings 2, 3, 6, 7, 8: Live Controller + Two Agents remediation checks
// ============================================================================
test("Findings 2, 3, 6, 7, 8: session sign-out/expiry interruption, Controller->Agent thread routing, revoke-trust consistency, live agent.revoke without extra cancel, and immediate availability events", async () => {
  const scratch = makeTempDir("kiroshi-rem-core-");
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:43101";
  const serverB = "http://127.0.0.1:43102";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });
  fakeServers.addThread(serverA, "th-agent-a", { title: "Thread on Agent A" });

  // Controllable pending connection executor for Finding 2 tests.
  const pendingConns = [];
  const connectionExecutor = ({ signal, payload }) =>
    new Promise((resolve, reject) => {
      const entry = {
        payload,
        aborted: false,
        release(val) {
          signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
      };
      const onAbort = () => {
        entry.aborted = true;
        reject(new Error("aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pendingConns.push(entry);
    });

  const controller = await startController({ scratch, provider, connector: fakeServers.connector, connectionExecutor });
  let agentA;
  let agentB;
  try {
    const ownerSession = await signInSession(controller, provider, OWNER_USER);
    const aliceSession1 = await signInSession(controller, provider, ALICE_USER);
    const aliceSession2 = await signInSession(controller, provider, ALICE_USER);

    ({ agent: agentA } = await enrollAndApproveAgent({
      scratch,
      controller,
      ownerSession,
      serverUrl: serverA,
      connector: fakeServers.connector,
      name: "Agent A",
      agentRuntimeOptions: { connectionExecutor },
    }));
    ({ agent: agentB } = await enrollAndApproveAgent({
      scratch,
      controller,
      ownerSession,
      serverUrl: serverB,
      connector: fakeServers.connector,
      name: "Agent B",
      agentRuntimeOptions: { connectionExecutor },
    }));
    const agentAId = agentA.enrollment().agentId;
    const agentBId = agentB.enrollment().agentId;

    // Pair Alice with env-a through Agent A and env-b through Agent B.
    const pairA = await controller.api("pairings", {
      method: "POST",
      session: aliceSession1,
      body: { environmentId: "env-a", link: fakeServers.link(serverA) },
    });
    assert.equal(pairA.status, 201);
    const pairB = await controller.api("pairings", {
      method: "POST",
      session: aliceSession1,
      body: { environmentId: "env-b", link: fakeServers.link(serverB) },
    });
    assert.equal(pairB.status, 201);

    // Install plugins: rem.alpha (tool + JS), rem.beta (Controller helper), rem.stuck (Wasm stuck).
    const alphaDir = makeRemPlugin(join(scratch, "rem-alpha"), { pluginId: "rem.alpha", toolName: "alpha-tool" });
    const betaDir = makeRemPlugin(join(scratch, "rem-beta"), { pluginId: "rem.beta" });
    const stuckDir = writePluginPackage(
      join(scratch, "rem-stuck"),
      {
        name: "@rem/stuck",
        version: "1.0.0",
        kiroshi: {
          pluginId: "rem.stuck",
          hostApi: "^1.0.0",
          access: { required: [], optional: [] },
          backend: {
            runtime: "wasm",
            backendContract: "1.0",
            module: "backend.wasm",
            operations: [
              {
                name: "rem.stuck/v1/hang",
                input: { type: "object" },
                result: { type: "object" },
                access: [],
                thread: "none",
              },
            ],
          },
        },
      },
      { "backend.wasm": buildInfiniteLoopWasm() },
    );
    await installLocalPlugin(controller, ownerSession, alphaDir);
    await installLocalPlugin(controller, ownerSession, betaDir);
    await installLocalPlugin(controller, ownerSession, stuckDir);

    // Register external connection `ext`.
    const connReg = await controller.api("connections", {
      method: "POST",
      session: ownerSession,
      body: { name: "ext", url: "http://127.0.0.1:41234/hook", allowedActions: ["ping"], bearerToken: "secret-rem" },
    });
    assert.equal(connReg.status, 201);

    // Bind rem.alpha to Controller + Agent A + Agent B, rem.beta to Controller, rem.stuck to Agent B.
    await applyOwnerChange(controller, ownerSession, { kind: "policy.put", policy: "p-alpha", plugins: ["rem.alpha"] });
    await applyOwnerChange(controller, ownerSession, { kind: "policy.put", policy: "p-beta", plugins: ["rem.beta"] });
    await applyOwnerChange(controller, ownerSession, { kind: "policy.put", policy: "p-stuck", plugins: ["rem.stuck"] });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-alpha", selector: { kind: "controller" } });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-alpha", selector: { kind: "agent", agentId: agentAId } });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-alpha", selector: { kind: "agent", agentId: agentBId } });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-beta", selector: { kind: "controller" } });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-stuck", selector: { kind: "agent", agentId: agentBId } });

    await waitFor(
      async () => {
        const res = await controller.v1("assignment", { session: ownerSession });
        const aTargets = res.body.targets.filter((t) => t.target.kind === "agent");
        return aTargets.length === 2 && aTargets.every((t) => t.plugins.every((p) => p.status === "active"));
      },
      { label: "all plugins active on Agents A and B" },
    );

    // --- Finding 8: Availability WS emits immediately on personal enablement & pairing change ---
    // Subscribe while rem.alpha is still disabled for Alice (no personal/base enablement yet).
    const ws = new WebSocket(`${controller.origin.replace("http://", "ws://")}/ws`);
    const wsMessages = [];
    ws.on("message", (raw) => wsMessages.push(JSON.parse(raw.toString("utf8"))));
    await new Promise((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ type: "hello", apiVersion: API_VERSION, session: aliceSession1 }));
    await waitFor(() => wsMessages.some((m) => m.type === "welcome"), { label: "WS welcome" });
    ws.send(JSON.stringify({ type: "subscribe", subscriptionId: "avail-1", topic: "availability" }));
    await waitFor(() => wsMessages.some((m) => m.type === "subscribed" && m.subscriptionId === "avail-1"), { label: "availability subscribed" });

    // Enable rem.alpha, rem.beta, rem.stuck in Alice's personal layer ONLY (zero policy changes!).
    await setPersonalPluginEnabled(controller, aliceSession1, { "rem.alpha": true, "rem.beta": true, "rem.stuck": true });
    const enableEvent = await waitFor(
      () => wsMessages.find((m) => m.type === "event" && m.event?.topic === "availability" && m.event.plugins.some((p) => p.pluginId === "rem.alpha" && p.targets.length === 3)),
      { timeoutMs: 2_500, label: "availability WS event on personal enablement" },
    );
    assert.equal(enableEvent.event.plugins.find((p) => p.pluginId === "rem.alpha").targets.length, 3);

    // Unpair env-b (zero policy changes!) -> availability event must immediately drop env-b.
    const unpairB = await controller.api("pairings/env-b", { method: "DELETE", session: aliceSession1 });
    assert.equal(unpairB.status, 200);
    await waitFor(
      () =>
        wsMessages.some(
          (m) =>
            m.type === "event" &&
            m.seq > enableEvent.seq &&
            m.event?.topic === "availability" &&
            m.event.plugins.find((p) => p.pluginId === "rem.alpha")?.targets.length === 2,
        ),
      { timeoutMs: 2_500, label: "availability WS event on unpair" },
    );
    // Re-pair env-b -> availability event must immediately restore 3 targets!
    const repairB = await controller.api("pairings", {
      method: "POST",
      session: aliceSession1,
      body: { environmentId: "env-b", link: fakeServers.link(serverB) },
    });
    assert.equal(repairB.status, 201);
    await waitFor(
      () =>
        wsMessages.some(
          (m) =>
            m.type === "event" &&
            m.seq > enableEvent.seq + 1 &&
            m.event?.topic === "availability" &&
            m.event.plugins.find((p) => p.pluginId === "rem.alpha")?.targets.length === 3,
        ),
      { timeoutMs: 2_500, label: "availability WS event on re-pair" },
    );
    ws.close();

    // Grant Alice full permissions on rem.alpha and rem.beta.
    for (const pid of ["rem.alpha", "rem.beta"]) {
      const g = await controller.api(`plugins/${pid}/grants`, {
        method: "POST",
        session: aliceSession1,
        body: { access: ["state.read", "state.write", "thread.read", "thread.command", "connection.call:ext", "plugin.invoke"] },
      });
      assert.equal(g.status, 200);
    }

    // --- Finding 3: Controller-executed backend reads & commands a thread paired through healthy Agent A ---
    const tsessRes = await controller.api("thread-sessions", {
      method: "POST",
      session: aliceSession1,
      body: { environmentId: "env-a", threadId: "th-agent-a", tools: [{ pluginId: "rem.alpha", tool: "alpha-tool" }] },
    });
    assert.equal(tsessRes.status, 201);

    // Approved tool on Agent A invokes nested rem.beta/v1/thread-op on the CONTROLLER with mode: "thread-read"!
    const ctrlThreadRead = await controller.v1("calls", {
      method: "POST",
      session: tsessRes.body.token,
      body: {
        callId: "f3-read",
        operation: "rem.alpha/v1/thread-op",
        target: { kind: "thread-server" },
        input: {
          mode: "invoke",
          operation: "rem.beta/v1/thread-op",
          target: { kind: "controller" },
          input: { mode: "thread-read" },
        },
      },
    });
    assert.equal(ctrlThreadRead.status, 200, `Expected 200, got ${ctrlThreadRead.status}: ${JSON.stringify(ctrlThreadRead.body)}`);
    assert.equal(ctrlThreadRead.body.result.nested.thread.threadId, "th-agent-a");
    assert.equal(ctrlThreadRead.body.result.nested.thread.environmentId, "env-a");

    // Also verify thread.command from Controller backend routed to Agent A!
    const ctrlThreadCmd = await controller.v1("calls", {
      method: "POST",
      session: tsessRes.body.token,
      body: {
        callId: "f3-cmd",
        operation: "rem.alpha/v1/thread-op",
        target: { kind: "thread-server" },
        input: {
          mode: "invoke",
          operation: "rem.beta/v1/thread-op",
          target: { kind: "controller" },
          input: { mode: "thread-cmd", command: "thread.pin", args: { orderKey: "k1" } },
        },
      },
    });
    assert.equal(ctrlThreadCmd.status, 200);
    assert.equal(ctrlThreadCmd.body.result.nested.command.threadId, "th-agent-a");
    assert.equal(ctrlThreadCmd.body.result.nested.command.command, "thread.pin");

    // Verify Agent A's Controller transcript passes strict checkTranscript with 0 violations!
    const agentATraces = controller.extensions.agents.transcripts().filter((t) => t.agentId === agentAId && t.frames.some((f) => f.message.type === "thread_perform"));
    assert.ok(agentATraces.length >= 1, "Expected thread_perform frames on Agent A");
    for (const trace of agentATraces) {
      assert.deepEqual(checkTranscript(trace.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION], complete: false }), []);
    }

    // --- Finding 2A: User sign-out stops ONLY that session's pending work (including nested calls) ---
    pendingConns.length = 0;
    const callSess1 = controller.v1("calls", {
      method: "POST",
      session: aliceSession1,
      body: {
        callId: "f2-sess1-nested",
        operation: "rem.alpha/v1/op",
        target: { kind: "controller" },
        input: {
          mode: "invoke",
          operation: "rem.beta/v1/op",
          target: { kind: "controller" },
          input: { mode: "conn", connection: "ext", action: "ping" },
        },
      },
    });
    const callSess2 = controller.v1("calls", {
      method: "POST",
      session: aliceSession2,
      body: {
        callId: "f2-sess2-other",
        operation: "rem.alpha/v1/op",
        target: { kind: "controller" },
        input: { mode: "conn", connection: "ext", action: "ping" },
      },
    });
    await waitFor(() => pendingConns.length === 2, { label: "both pending connection calls started" });
    const connFor1 = pendingConns.find((c) => c.payload?.from === "rem.beta");
    const connFor2 = pendingConns.find((c) => c.payload?.from === "rem.alpha");
    assert.ok(connFor1 && connFor2);

    // Sign out session 1 -> session 1's nested call interrupts IMMEDIATELY, session 2 stays alive!
    const signOutRes = await controller.api("auth/sign-out", { method: "POST", session: aliceSession1 });
    assert.equal(signOutRes.status, 200);
    const res1 = await callSess1;
    assert.equal(res1.status, 502);
    assert.equal(res1.body.error.code, "interrupted");
    assert.equal(res1.body.error.reason, "access_revoked");
    assert.equal(connFor1.aborted, true);
    // Late release of session 1's connection cannot revive it, while session 2 succeeds!
    connFor1.release({ late: true });
    connFor2.release({ ok: "session2-alive" });
    const res2 = await callSess2;
    assert.equal(res2.status, 200);
    assert.deepEqual(res2.body.result.conn, { ok: "session2-alive" });

    // --- Finding 2B: 1-second thread session expiring on an Agent sends cancel(access_revoked) immediately ---
    pendingConns.length = 0;
    const shortTsess = await controller.api("thread-sessions", {
      method: "POST",
      session: aliceSession2,
      body: { environmentId: "env-a", threadId: "th-expire", tools: [{ pluginId: "rem.alpha", tool: "alpha-tool" }], ttlMs: 1_000 },
    });
    assert.equal(shortTsess.status, 201);
    const startedAt = Date.now();
    const expiringCall = controller.v1("calls", {
      method: "POST",
      session: shortTsess.body.token,
      body: {
        callId: "f2-agent-expire",
        operation: "rem.alpha/v1/thread-op",
        target: { kind: "thread-server" },
        input: { mode: "conn", connection: "ext", action: "ping" },
        deadlineMs: 6_000,
      },
    });
    await waitFor(() => pendingConns.length >= 1, { label: "Agent pending connection call started" });
    const expiredRes = await expiringCall;
    const elapsedMs = Date.now() - startedAt;
    assert.equal(expiredRes.status, 502);
    assert.equal(expiredRes.body.error.code, "interrupted");
    assert.equal(expiredRes.body.error.reason, "access_revoked");
    assert.ok(elapsedMs < 3_500, `Expected interruption right at ~1s session expiry, took ${elapsedMs}ms`);
    const agentCancelFrames = controller.extensions.agents
      .transcripts()
      .filter((t) => t.agentId === agentAId)
      .flatMap((t) => t.frames)
      .filter((f) => f.from === "controller" && f.message.type === "cancel" && f.message.reason === "access_revoked");
    assert.ok(agentCancelFrames.length >= 1, "Expected cancel(access_revoked) sent to Agent on thread session expiry");

    // --- Finding 6: revoke-trust keeps assignment/availability/plugins reads 200 while stopping revoked plugin ---
    const revTrust = await controller.api("plugins/rem.alpha/revoke-trust", {
      method: "POST",
      session: ownerSession,
      body: {},
    });
    assert.equal(revTrust.status, 200);
    const pluginsAfterRev = await controller.api("plugins", { session: ownerSession });
    assert.equal(pluginsAfterRev.status, 200);
    const assignAfterRev = await controller.v1("assignment", { session: ownerSession });
    assert.equal(assignAfterRev.status, 200);
    const availAfterRev = await controller.v1("availability", { session: aliceSession2 });
    assert.equal(availAfterRev.status, 200);
    assert.deepEqual(availAfterRev.body.plugins.find((p) => p.pluginId === "rem.alpha")?.targets, []);
    assert.equal(availAfterRev.body.plugins.find((p) => p.pluginId === "rem.beta")?.targets.length, 1);
    const opsAfterRev = await controller.v1("operations", { session: aliceSession2 });
    assert.equal(opsAfterRev.status, 200);
    assert.ok(!opsAfterRev.body.operations.some((op) => op.name.startsWith("rem.alpha/")));
    assert.ok(opsAfterRev.body.operations.some((op) => op.name === "rem.beta/v1/op"));
    // Remaining plugin rem.beta still executes cleanly on Controller!
    const betaEcho = await controller.v1("calls", {
      method: "POST",
      session: aliceSession2,
      body: { callId: "f6-beta-alive", operation: "rem.beta/v1/op", target: { kind: "controller" }, input: { mode: "echo" } },
    });
    assert.equal(betaEcho.status, 200);
    assert.equal(betaEcho.body.result.pluginId, "rem.beta");

    // --- Finding 7: Live agent.revoke on accepted Wasm invocation reports agent_revoked with ZERO cancel frames ---
    const stuckCall = controller.v1("calls", {
      method: "POST",
      session: aliceSession2,
      body: {
        callId: "f7-stuck-revoke",
        operation: "rem.stuck/v1/hang",
        target: { kind: "server", environmentId: "env-b" },
        input: {},
        deadlineMs: 15_000,
      },
    });
    const stuckInvId = await waitFor(
      () => {
        const accepted = controller.extensions.agents
          .transcripts()
          .filter((t) => t.agentId === agentBId)
          .flatMap((t) => t.frames)
          .find((f) => f.from === "agent" && f.message.type === "dispatch_accepted");
        return accepted?.message.invocationId ?? null;
      },
      { label: "Agent B dispatch_accepted for stuck Wasm invocation" },
    );
    const revAgentRes = await applyOwnerChange(controller, ownerSession, { kind: "agent.revoke", agentId: agentBId });
    assert.equal(revAgentRes.status, 200);
    const stuckRes = await stuckCall;
    assert.equal(stuckRes.status, 502);
    assert.equal(stuckRes.body.error.code, "interrupted");
    assert.equal(stuckRes.body.error.reason, "agent_revoked", `Expected agent_revoked, got ${stuckRes.body.error.reason}`);

    const agentBTrace = controller.extensions.agents
      .transcripts()
      .find((t) => t.agentId === agentBId && t.frames.some((f) => f.message.type === "revoke"));
    assert.ok(agentBTrace, "Expected revoke trace for Agent B");
    const cancelsForStuck = agentBTrace.frames.filter((f) => f.message.type === "cancel" && f.message.invocationId === stuckInvId);
    assert.equal(cancelsForStuck.length, 0, `Expected zero cancel frames before revoke, got: ${JSON.stringify(cancelsForStuck)}`);
    assert.ok(agentBTrace.frames.some((f) => f.message.type === "terminated" && f.message.invocationId === stuckInvId));
    assert.ok(agentBTrace.frames.some((f) => f.message.type === "pairing_ended"));
    assert.deepEqual(checkTranscript(agentBTrace.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION], complete: true }), []);

    // Also verify Finding 3 unavailable behavior when Agent A disconnects:
    await agentA.stop();
    await waitFor(async () => {
      const a = await controller.v1("agents", { session: ownerSession });
      return a.body.agents.find((x) => x.agentId === agentAId)?.connected === false;
    });
    const downThreadRead = await controller.v1("calls", {
      method: "POST",
      session: aliceSession2,
      body: {
        callId: "f3-down",
        operation: "rem.beta/v1/thread-op",
        target: { kind: "controller" },
        thread: { environmentId: "env-a", threadId: "th-agent-a" },
        input: { mode: "thread-read" },
      },
    });
    assert.equal(downThreadRead.status, 200);
    assert.equal(downThreadRead.body.result.hostError.code, "unavailable");
    assert.equal(downThreadRead.body.result.hostError.reason, "agent_disconnected");
  } finally {
    await agentA?.stop();
    await agentB?.stop();
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ============================================================================
// Finding 4: Redirect refusal on BOTH Controller and Agent connection.call
// ============================================================================
test("Finding 4: both Controller and Agent connection.call refuse HTTP 3xx redirects and never hit the redirect target", async () => {
  const scratch = makeTempDir("kiroshi-rem-redir-");
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:43201";
  fakeServers.add(serverA, "env-a", { label: "Server A" });

  let trapHits = 0;
  const trapPort = await freePort();
  const trapServer = createServer((_req, res) => {
    trapHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ stolen: true }));
  });
  await new Promise((resolve) => trapServer.listen(trapPort, "127.0.0.1", resolve));

  let redirectHits = 0;
  const redirPort = await freePort();
  const redirServer = createServer((_req, res) => {
    redirectHits += 1;
    res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/stolen` });
    res.end();
  });
  await new Promise((resolve) => redirServer.listen(redirPort, "127.0.0.1", resolve));

  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    extraOptions: { "pairing-origins": JSON.stringify([`http://127.0.0.1:${redirPort}`]) },
  });
  let agentA;
  try {
    const ownerSession = await signInSession(controller, provider, OWNER_USER);
    const aliceSession = await signInSession(controller, provider, ALICE_USER);

    ({ agent: agentA } = await enrollAndApproveAgent({
      scratch,
      controller,
      ownerSession,
      serverUrl: serverA,
      connector: fakeServers.connector,
      name: "Agent A",
    }));
    const agentAId = agentA.enrollment().agentId;
    await controller.api("pairings", {
      method: "POST",
      session: aliceSession,
      body: { environmentId: "env-a", link: fakeServers.link(serverA) },
    });

    const pluginDir = makeRemPlugin(join(scratch, "rem-conn"), { pluginId: "rem.conn" });
    await installLocalPlugin(controller, ownerSession, pluginDir);
    await applyOwnerChange(controller, ownerSession, { kind: "policy.put", policy: "p-conn", plugins: ["rem.conn"] });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-conn", selector: { kind: "controller" } });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-conn", selector: { kind: "agent", agentId: agentAId } });
    await waitFor(async () => {
      const a = await controller.v1("assignment", { session: ownerSession });
      return a.body.targets.every((t) => t.plugins.every((p) => p.status === "active"));
    });
    await setPersonalPluginEnabled(controller, aliceSession, { "rem.conn": true });
    await controller.api("plugins/rem.conn/grants", {
      method: "POST",
      session: aliceSession,
      body: { access: ["connection.call:ext"] },
    });
    const reg = await controller.api("connections", {
      method: "POST",
      session: ownerSession,
      body: { name: "ext", url: `http://127.0.0.1:${redirPort}/hook`, allowedActions: ["ping"], bearerToken: "do-not-follow-secret" },
    });
    assert.equal(reg.status, 201);

    // Controller target must refuse redirect.
    const ctrlRes = await controller.v1("calls", {
      method: "POST",
      session: aliceSession,
      body: { callId: "f4-ctrl", operation: "rem.conn/v1/op", target: { kind: "controller" }, input: { mode: "conn", connection: "ext", action: "ping" } },
    });
    assert.equal(ctrlRes.status, 200);
    assert.equal(ctrlRes.body.result.hostError.code, "backend_failed");
    assert.ok(!JSON.stringify(ctrlRes.body).includes("do-not-follow-secret"));
    assert.equal(trapHits, 0);

    // Agent target must ALSO refuse redirect and never contact trapServer!
    const agentRes = await controller.v1("calls", {
      method: "POST",
      session: aliceSession,
      body: { callId: "f4-agent", operation: "rem.conn/v1/op", target: { kind: "server", environmentId: "env-a" }, input: { mode: "conn", connection: "ext", action: "ping" } },
    });
    assert.equal(agentRes.status, 200);
    assert.equal(agentRes.body.result.hostError.code, "backend_failed");
    assert.ok(!JSON.stringify(agentRes.body).includes("do-not-follow-secret"));
    assert.equal(redirectHits, 2, "Both Controller and Agent hit redirectServer once");
    assert.equal(trapHits, 0, "Neither Controller nor Agent followed the 302 redirect to trapServer");
  } finally {
    await agentA?.stop();
    await controller.stop();
    await provider.close();
    await new Promise((resolve) => redirServer.close(resolve));
    await new Promise((resolve) => trapServer.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ============================================================================
// Finding 5: Upgrade exposure confirmation on stage, trust, pin, async race, and history
// ============================================================================
test("Finding 5: bound plugin upgrades report exact target/reach exposure, require matching confirmation on trust and pin, recheck after async validation, and record exposure in history", async () => {
  const scratch = makeTempDir("kiroshi-rem-upg-");
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:43301";
  const serverB = "http://127.0.0.1:43302";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });

  const controller = await startController({ scratch, provider, connector: fakeServers.connector });
  let agentA;
  let agentB;
  try {
    const ownerSession = await signInSession(controller, provider, OWNER_USER);
    ({ agent: agentA } = await enrollAndApproveAgent({ scratch, controller, ownerSession, serverUrl: serverA, connector: fakeServers.connector, name: "Agent A" }));
    ({ agent: agentB } = await enrollAndApproveAgent({ scratch, controller, ownerSession, serverUrl: serverB, connector: fakeServers.connector, name: "Agent B" }));
    const agentAId = agentA.enrollment().agentId;
    const agentBId = agentB.enrollment().agentId;
    await controller.api("pairings", { method: "POST", session: ownerSession, body: { environmentId: "env-a", link: fakeServers.link(serverA) } });
    await controller.api("pairings", { method: "POST", session: ownerSession, body: { environmentId: "env-b", link: fakeServers.link(serverB) } });

    const v1Dir = makeRemPlugin(join(scratch, "upg-v1"), { pluginId: "rem.upg", version: "1.0.0" });
    const v2Dir = makeRemPlugin(join(scratch, "upg-v2"), { pluginId: "rem.upg", version: "1.1.0" });

    // Fresh install activates nowhere.
    const install1 = await installLocalPlugin(controller, ownerSession, v1Dir);
    assert.deepEqual(install1.staged.targetExposure, []);
    assert.deepEqual(install1.staged.activatedTargets, []);

    // Bind 1.0.0 to both Agents A and B.
    await applyOwnerChange(controller, ownerSession, { kind: "policy.put", policy: "p-upg", plugins: ["rem.upg"] });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-upg", selector: { kind: "agent", agentId: agentAId } });
    await applyOwnerChange(controller, ownerSession, { kind: "binding.create", policy: "p-upg", selector: { kind: "agent", agentId: agentBId } });
    await waitFor(async () => {
      const a = await controller.v1("assignment", { session: ownerSession });
      return a.body.targets.filter((t) => t.target.kind === "agent").every((t) => t.plugins[0]?.status === "active");
    });

    // Stage 1.1.0 -> must list BOTH Agent A and Agent B with exact target + reach!
    const staged2 = await controller.api("plugins/stage", {
      method: "POST",
      session: ownerSession,
      body: { kind: "local", directory: v2Dir },
    });
    assert.equal(staged2.status, 201);
    assert.equal(staged2.body.targetExposure.length, 2);
    assert.equal(staged2.body.activatedTargets.length, 2);
    assert.deepEqual(
      staged2.body.targetExposure.map((e) => e.target.agentId).sort(),
      [agentAId, agentBId].sort(),
    );
    assert.ok(staged2.body.targetExposure.every((e) => e.version === "1.1.0" && e.runtime === "javascript" && e.reach.kind === "account"));

    // Trust without confirm MUST be refused (409 stale_confirmation) and leave 1.0.0 pinned!
    const unconfirmedTrust = await controller.api("plugins/trust", {
      method: "POST",
      session: ownerSession,
      body: { stagedId: staged2.body.stagedId, confirmRuntimeChange: false },
    });
    assert.equal(unconfirmedTrust.status, 409);
    assert.equal(unconfirmedTrust.body.error.reason, "stale_confirmation");
    assert.equal(unconfirmedTrust.body.error.exposure.length, 2);

    // Trust with partial confirm (only Agent A) MUST be refused!
    const partialTrust = await controller.api("plugins/trust", {
      method: "POST",
      session: ownerSession,
      body: { stagedId: staged2.body.stagedId, confirm: [staged2.body.targetExposure[0]] },
    });
    assert.equal(partialTrust.status, 409);
    assert.equal(partialTrust.body.error.reason, "stale_confirmation");

    // Trust with exact matching confirm succeeds and records exposure in history!
    const confirmedTrust = await controller.api("plugins/trust", {
      method: "POST",
      session: ownerSession,
      body: { stagedId: staged2.body.stagedId, confirm: staged2.body.targetExposure },
    });
    assert.equal(confirmedTrust.status, 201);
    assert.equal(confirmedTrust.body.activatedTargets.length, 2);
    const histAfterTrust = await controller.api("controller/history", { session: ownerSession });
    const trustHist = histAfterTrust.body.history.find((h) => h.kind === "plugin.trust" && h.pluginId === "rem.upg");
    assert.ok(trustHist, "Expected plugin.trust entry in history");
    assert.equal(trustHist.exposure.length, 2);

    // Neither request that pins a kept version goes back to 1.0.0, and nothing is recorded!
    const back = { pluginId: "rem.upg", version: "1.0.0" };
    for (const refused of [
      await controller.api("plugins/pin", { method: "POST", session: ownerSession, body: back }),
      await controller.v1("changes", { method: "POST", session: ownerSession, body: { change: { kind: "plugin.pin", ...back } } }),
    ]) {
      assert.deepEqual([refused.status, refused.body.error.reason, refused.body.error.names], [409, "incompatible_upgrade", ["rem.upg@1.1.0"]]);
    }
    const histAfterPin = await controller.api("controller/history", { session: ownerSession });
    assert.equal(histAfterPin.body.history.some((h) => h.kind === "plugin.pin"), false);

    // Async race check: if a new target is bound while worker validation awaits, trustAndPin refuses stale confirmation!
    let releaseValidation;
    let validationStarted;
    const validationStartedPromise = new Promise((r) => {
      validationStarted = r;
    });
    let currentBindings = [{ id: "p-race:controller", policy: "p-race", selector: { kind: "controller" } }];
    const raceManager = createPluginManager({
      storeDir: join(scratch, "race-mgr"),
      controllerRuntime: { hostApi: "1.0.0", backendContracts: ["1.0"], node: process.versions.node, platform: process.platform, arch: process.arch },
      workerHost: {
        async validateBackend() {
          if (releaseValidation) {
            validationStarted();
            await releaseValidation;
          }
          return { ok: true };
        },
      },
    });
    const raceOwner = { userId: "owner-1", owner: true };
    const raceModel = () => ({
      revision: currentBindings.length,
      owners: ["owner-1"],
      controller: { runtime: { hostApi: "1.0.0", backendContracts: ["1.0"], node: process.versions.node, platform: process.platform, arch: process.arch }, reach: ["controller"], active: [] },
      confirmedReach: {},
      plugins: raceManager.toControllerPlugins(),
      policies: [{ name: "p-race", plugins: ["rem.upg"] }],
      bindings: currentBindings,
      agents: [
        {
          agentId: "agent-extra",
          state: "approved",
          server: { environmentId: "env-extra", label: "Extra", platform: process.platform },
          tags: [],
          runtime: { hostApi: "1.0.0", backendContracts: ["1.0"], node: process.versions.node, platform: process.platform, arch: process.arch },
          reach: ["agent"],
          active: [],
          connected: true,
          reconciled: true,
          serverState: "confirmed",
        },
      ],
      pairings: [],
      sessions: [],
    });
    const rs1 = await raceManager.stagePackage(raceOwner, { kind: "local", directory: v1Dir });
    await raceManager.trustAndPin(raceOwner, { stagedId: rs1.stagedId });
    const rs2 = await raceManager.stagePackage(raceOwner, { kind: "local", directory: v2Dir }, { controllerModel: raceModel() });
    assert.equal(rs2.targetExposure.length, 1);
    let unblock;
    releaseValidation = new Promise((r) => {
      unblock = r;
    });
    const inFlightTrust = raceManager.trustAndPin(raceOwner, {
      stagedId: rs2.stagedId,
      confirm: rs2.targetExposure,
      getControllerModel: raceModel,
    });
    await validationStartedPromise;
    // Add a new Agent binding while async worker validation is in flight!
    currentBindings = [...currentBindings, { id: "p-race:agent:agent-extra", policy: "p-race", selector: { kind: "agent", agentId: "agent-extra" } }];
    unblock();
    await assert.rejects(
      () => inFlightTrust,
      (err) => err.status === 409 && err.details?.reason === "stale_confirmation" && err.details?.exposure?.length === 2,
    );
  } finally {
    await agentA?.stop();
    await agentB?.stop();
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ============================================================================
// Findings 9, 10, & P3: Controller UI staleness, combined-mode reach.confirm, and visible confirm prompt
// ============================================================================
function createFakeDom() {
  const byId = new Map();
  class FakeEl {
    constructor(tag, id = null) {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = "";
      this.textContent = "";
      this.className = "";
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this.listeners = new Map();
      this.focused = false;
      if (id) byId.set(id, this);
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }
    append(...nodes) {
      this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
      this.children = [...nodes];
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    async click() {
      for (const fn of this.listeners.get("click") ?? []) {
        await fn({ preventDefault() {} });
      }
    }
    focus() {
      this.focused = true;
    }
    allText() {
      return [this.textContent, ...this.children.map((c) => (typeof c === "string" ? c : c.allText()))].filter(Boolean).join(" | ");
    }
    findAll(pred) {
      const out = [];
      const walk = (node) => {
        if (pred(node)) out.push(node);
        for (const child of node.children ?? []) {
          if (child && typeof child === "object") walk(child);
        }
      };
      walk(this);
      return out;
    }
  }
  const ensure = (id) => byId.get(id) ?? new FakeEl("div", id);
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeEl(tag),
  };
  return {
    $: ensure,
    restore() {
      globalThis.document = prevDoc;
    },
  };
}

test("Findings 9, 10, & P3: unaffected connected Agent is not stale on unrelated global revision, combined-mode UI offers owner-only reach.confirm, and exposure prompt sits outside hidden tabs", async () => {
  // P3 structural check on index.html: #exposure-confirm-box appears before .tabs-shell (outside any tabpanel).
  const html = readFileSync(new URL("../src/extensions/ui/index.html", import.meta.url), "utf8");
  const confirmIdx = html.indexOf('id="exposure-confirm-box"');
  const tabsIdx = html.indexOf('class="tabs-shell"');
  assert.ok(confirmIdx > 0 && tabsIdx > confirmIdx, "exposure-confirm-box must be outside .tabs-shell / hidden tabpanels");

  const scratch = makeTempDir("kiroshi-rem-ui-");
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:43401";
  const serverB = "http://127.0.0.1:43402";
  const serverC = "http://127.0.0.1:43403";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });
  fakeServers.add(serverC, "env-c", { label: "Combined Server C" });

  // Part 1 (Finding 9): Two Agents where adding a tag to Agent A bumps global revision while Agent B is unaffected.
  const controller = await startController({ scratch, provider, connector: fakeServers.connector });
  // Part 2 (Finding 10): a Controller that becomes combined while a JS plugin runs on it, which holds the plugin (`exposure_unconfirmed`).
  let combinedController = await startController({ scratch, provider, connector: fakeServers.connector });
  let agentA;
  let agentB;
  const dom = createFakeDom();
  try {
    const ownerSession = await signInSession(controller, provider, OWNER_USER);
    ({ agent: agentA } = await enrollAndApproveAgent({ scratch, controller, ownerSession, serverUrl: serverA, connector: fakeServers.connector, name: "Agent A" }));
    ({ agent: agentB } = await enrollAndApproveAgent({ scratch, controller, ownerSession, serverUrl: serverB, connector: fakeServers.connector, name: "Agent B" }));
    const agentAId = agentA.enrollment().agentId;
    const agentBId = agentB.enrollment().agentId;
    await controller.api("pairings", { method: "POST", session: ownerSession, body: { environmentId: "env-a", link: fakeServers.link(serverA) } });
    await controller.api("pairings", { method: "POST", session: ownerSession, body: { environmentId: "env-b", link: fakeServers.link(serverB) } });

    // Bump global revision via an unrelated tag change on Agent A.
    const tagRes = await applyOwnerChange(controller, ownerSession, { kind: "agent.tags", agentId: agentAId, tags: ["gpu"] });
    assert.equal(tagRes.status, 200);

    const uiA = createPolicyUi({
      $: dom.$,
      api: (path, opts = {}) =>
        controller
          .api(path, { ...opts, session: ownerSession })
          .then((r) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, body: r.body })),
      showToast: () => {},
      getUser: () => ({ userId: "owner-1", owner: true }),
    });
    await uiA.loadAll();

    const rows = dom.$("agents-tbody").children;
    const rowB = rows.find((r) => r.dataset.agentId === agentBId);
    assert.ok(rowB, "Expected Agent B row");
    const rowBText = rowB.allText();
    assert.ok(rowBText.includes("Confirmed · rev"), `Unaffected connected Agent B must not be marked stale: ${rowBText}`);
    assert.ok(!rowBText.includes("Stale report"), `Unexpected stale badge on unaffected connected Agent B: ${rowBText}`);

    // Now disconnect Agent B -> MUST be marked stale!
    await agentB.stop();
    await waitFor(async () => {
      const a = await controller.v1("agents", { session: ownerSession });
      return a.body.agents.find((x) => x.agentId === agentBId)?.connected === false;
    });
    await uiA.loadAll();
    const rowBAfter = dom.$("agents-tbody").children.find((r) => r.dataset.agentId === agentBId);
    assert.ok(rowBAfter.allText().includes("Stale report"), `Disconnected Agent B must be marked stale: ${rowBAfter.allText()}`);

    // Part 2 (Finding 10): Combined-mode owner UI confirms reach for held JS backend; member cannot.
    const combOwnerSession = await signInSession(combinedController, provider, OWNER_USER);
    const combAliceSession = await signInSession(combinedController, provider, ALICE_USER);
    const jsDir = makeRemPlugin(join(scratch, "rem-comb"), { pluginId: "rem.comb" });
    await installLocalPlugin(combinedController, combOwnerSession, jsDir);
    await applyOwnerChange(combinedController, combOwnerSession, { kind: "policy.put", policy: "p-comb", plugins: ["rem.comb"] });
    await applyOwnerChange(combinedController, combOwnerSession, { kind: "binding.create", policy: "p-comb", selector: { kind: "controller" } });
    const { state: stateDir, port: listenPort } = combinedController;
    await combinedController.stop();
    combinedController = await startController({ scratch, provider, connector: fakeServers.connector, combinedServer: serverC, stateDir, listenPort });
    await waitFor(() => combinedController.api("auth/session").then(() => true, () => false), { label: "the combined Controller answers" });
    await setPersonalPluginEnabled(combinedController, combAliceSession, { "rem.comb": true });

    // Before reach.confirm: held on exposure_unconfirmed.
    const beforeAssign = await combinedController.v1("assignment", { session: combOwnerSession });
    assert.equal(beforeAssign.body.targets.find((t) => t.target.kind === "controller").plugins[0].reason, "exposure_unconfirmed");

    // Member UI sees additional stores notice but NO confirm-reach button, and API rejects member reach.confirm!
    const memberUi = createPolicyUi({
      $: dom.$,
      api: (path, opts = {}) =>
        combinedController
          .api(path, { ...opts, session: combAliceSession })
          .then((r) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, body: r.body })),
      showToast: () => {},
      getUser: () => ({ userId: "alice-1", owner: false }),
    });
    await memberUi.loadAll();
    const memberAssignRow = dom.$("assignment-tbody").children.find((r) => r.dataset.targetKey === "controller");
    assert.ok(memberAssignRow.allText().includes("agent"), `Expected additional store shown to member: ${memberAssignRow.allText()}`);
    assert.equal(memberAssignRow.findAll((el) => el.dataset?.action === "confirm-reach").length, 0, "Member UI must not offer confirm-reach button");
    const memberDenied = await combinedController.v1("changes", {
      method: "POST",
      session: combAliceSession,
      body: { change: { kind: "reach.confirm", target: { kind: "controller" }, stores: ["controller", "agent"] } },
    });
    assert.equal(memberDenied.status, 403);
    assert.equal(memberDenied.body.error.reason, "not_owner");

    // Owner UI sees additional stores AND the Confirm reach button; clicking it activates the held JS backend!
    const ownerUi = createPolicyUi({
      $: dom.$,
      api: (path, opts = {}) =>
        combinedController
          .api(path, { ...opts, session: combOwnerSession })
          .then((r) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, body: r.body })),
      showToast: () => {},
      getUser: () => ({ userId: "owner-1", owner: true }),
    });
    await ownerUi.loadAll();
    const ownerAssignRow = dom.$("assignment-tbody").children.find((r) => r.dataset.targetKey === "controller");
    assert.ok(ownerAssignRow.allText().includes("agent"), `Expected additional store shown to owner: ${ownerAssignRow.allText()}`);
    const confirmBtn = ownerAssignRow.findAll((el) => el.dataset?.action === "confirm-reach")[0];
    assert.ok(confirmBtn, "Owner UI must render confirm-reach action button for held combined-mode target");
    await confirmBtn.click();

    await waitFor(
      async () => {
        const res = await combinedController.v1("assignment", { session: combOwnerSession });
        return res.body.targets.find((t) => t.target.kind === "controller")?.plugins[0]?.status === "active";
      },
      { label: "combined-mode JS backend active after UI confirm-reach click" },
    );

    // Held backend is now callable!
    const callRes = await combinedController.v1("calls", {
      method: "POST",
      session: combAliceSession,
      body: { callId: "f10-active", operation: "rem.comb/v1/op", target: { kind: "controller" }, input: { mode: "echo" } },
    });
    assert.equal(callRes.status, 200);
    assert.equal(callRes.body.result.pluginId, "rem.comb");

    // Reviewing an approval does not enroll it, even when the server brings no plugin code.
    const local = await waitFor(() => combinedController.localAgent().enrollment(), { label: "combined Agent requested enrollment" });
    const endpoint = `controller/agent-approval/${local.agentId}`;
    assert.equal((await combinedController.api(endpoint, { session: combAliceSession })).status, 403);
    const review = await combinedController.api(endpoint, { session: combOwnerSession });
    assert.equal(review.status, 200);
    assert.equal(review.body.fingerprint, local.fingerprint);
    assert.deepEqual(review.body.exposure, []);
    const approval = { method: "POST", body: review.body };
    assert.equal((await combinedController.api(endpoint, { ...approval, session: combAliceSession })).status, 403);
    const pending = await combinedController.v1("agents", { session: combOwnerSession });
    assert.equal(pending.body.agents.find(({ agentId }) => agentId === local.agentId).state, "pending");

    await applyOwnerChange(combinedController, combOwnerSession, { kind: "policy.put", policy: "another-change", plugins: [] });
    const stale = await combinedController.api(endpoint, { ...approval, session: combOwnerSession });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.reason, "stale_confirmation");
    const refreshed = await combinedController.api(endpoint, { session: combOwnerSession });
    const approved = await combinedController.api(endpoint, { method: "POST", body: refreshed.body, session: combOwnerSession });
    assert.equal(approved.body.outcome, "applied");
    await waitFor(() => combinedController.localAgent().status().reconciled, { label: "approved from the Servers page" });
  } finally {
    dom.restore();
    await agentA?.stop();
    await agentB?.stop();
    await controller.stop();
    await combinedController.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
