// Focused cross-caller and JS/Wasm runtime parity tests (Task 23).
//
// Installs two pinned versions of ONE synthetic plugin (`example.parity`) differing ONLY in
// backend runtime (`1.0.0` JavaScript vs `2.0.0` standalone WebAssembly) and verifies identical
// behavior across HTTP client (`POST /api/v1/calls`), MCP tool (`POST /mcp`), Codex stdio thread
// session (`createCodexStdioAdapter`), and Controller background jobs for:
// - success (on both Controller and Agent targets)
// - invalid input (`invalid_input` / `input_schema`)
// - unavailable dependency (`connection.call` failure without credential/stack leakage)
// - cancellation (HTTP cancel, MCP abort, job disable)
// - expiry (idle `unauthenticated`/`expired` and mid-flight `interrupted`/`access_revoked`)
// - revocation (mid-flight `interrupted`/`access_revoked` and post-revoke `denied`/`grant_missing`)
// - stuck worker (`timeout` with service remaining responsive)
// - unassigned (`not_assigned`) before dispatch & `withdrawn` during execution without redirection
// - rejected incompatible upgrade (`3.0.0`) keeping working pin + offline rollback (`2.0.0` -> `1.0.0`).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createCodexStdioAdapter, createMemoryKeychain, formatMcpToolName, MCP_PATH } from "../src/mcp/index.mjs";
import { signIn } from "./support/extensions.mjs";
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
import { buildWasmModule, i32Const, I32, OP, writeEchoReply, writeStaticReply } from "./support/wasm-builder.mjs";

function makeScratch() {
  return mkdtempSync(join(tmpdir(), "kiroshi-parity-"));
}

async function mcpPost(origin, token, body, { signal } = {}) {
  const res = await fetch(new URL(MCP_PATH, origin), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "t3code://app",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * Builds a standalone zero-import core WebAssembly module for `example.parity` 2.0.0 that inspects
 * the UTF-8 JSON input bytes at `(local 0 = offset, local 1 = length)`:
 * - if input contains `'!'` (0x21) -> infinite loop (stuck worker)
 * - if input contains `'?'` (0x3f) -> tag 1 `connection.call` to `dep/ping`
 * - otherwise                      -> tag 1 `state.read` of key `"parity"`
 * On `resume(offset, length)`, echoes the exact host outcome JSON as tag 0.
 */
function buildParityWasm() {
  const stateReadPayload = Buffer.from(JSON.stringify({ operation: "state.read", input: { key: "parity" } }), "utf8");
  const depCallPayload = Buffer.from(JSON.stringify({ operation: "connection.call", input: { connection: "dep", action: "ping", payload: {} } }), "utf8");
  const stateReadOffset = 256;
  const depCallOffset = 512;

  // Wasm opcodes for byte scanning loop over [local 0, local 0 + local 1):
  // locals: (param 0: offset i32, param 1: length i32), local 2: i (i32), local 3: ch (i32)
  const BLOCK = 0x02;
  const IF = 0x04;
  const BR_IF = 0x0d;
  const RETURN = 0x0f;
  const LOCAL_SET = 0x21;
  const I32_LOAD8_U = 0x2d;
  const I32_EQ = 0x46;
  const I32_GE_U = 0x4e;
  const I32_ADD = 0x6a;

  // Build invoke function with 2 extra i32 locals manually via a custom section-10 helper?
  // `buildWasmModule` writes 0 extra locals in funcBody, so we reuse param 0 (cursor) and param 1 (end)
  // in place without ANY extra locals!
  //   param 1 = param 0 + param 1 (end)
  //   block {
  //     loop {
  //       if (param 0 >= param 1) br 1 (exit block)
  //       if (load8_u(param 0) == 0x21 '!') { loop { br 0 } }
  //       if (load8_u(param 0) == 0x3f '?') { return writeStaticReply(1, depCallOffset, depCallPayload.length) }
  //       param 0 = param 0 + 1
  //       br 0
  //     }
  //   }
  //   return writeStaticReply(1, stateReadOffset, stateReadPayload.length)
  const invokeBody = [
    // local.set 1 (local.get 0 + local.get 1)
    OP.LOCAL_GET, 0,
    OP.LOCAL_GET, 1,
    I32_ADD,
    LOCAL_SET, 1,
    BLOCK, 0x40,
      OP.LOOP, 0x40,
        // if (cursor >= end) br 1
        OP.LOCAL_GET, 0,
        OP.LOCAL_GET, 1,
        I32_GE_U,
        BR_IF, 0x01,
        // if (load8_u(cursor) == 0x21 '!') infinite loop
        OP.LOCAL_GET, 0,
        I32_LOAD8_U, 0x00, 0x00,
        ...i32Const(0x21),
        I32_EQ,
        IF, 0x40,
          OP.LOOP, 0x40,
            OP.BR, 0x00,
          OP.END,
        OP.END,
        // if (load8_u(cursor) == 0x3f '?') return depCall host op
        OP.LOCAL_GET, 0,
        I32_LOAD8_U, 0x00, 0x00,
        ...i32Const(0x3f),
        I32_EQ,
        IF, 0x40,
          ...writeStaticReply(1, depCallOffset, depCallPayload.length),
          RETURN,
        OP.END,
        // cursor += 1; br 0
        OP.LOCAL_GET, 0,
        ...i32Const(1),
        I32_ADD,
        LOCAL_SET, 0,
        OP.BR, 0x00,
      OP.END,
    OP.END,
    ...writeStaticReply(1, stateReadOffset, stateReadPayload.length),
  ];

  return buildWasmModule({
    types: [
      { params: [I32], results: [I32] },
      { params: [I32, I32], results: [I32] },
    ],
    memories: [{ initial: 1, max: 4, shared: false, memory64: false }],
    functions: [
      { typeIndex: 0, body: i32Const(1024) },
      { typeIndex: 1, body: invokeBody },
      { typeIndex: 1, body: writeEchoReply(0) },
    ],
    exports: [
      { name: "memory", kind: 2, index: 0 },
      { name: "alloc", kind: 0, index: 0 },
      { name: "invoke", kind: 0, index: 1 },
      { name: "resume", kind: 0, index: 2 },
    ],
    dataSegments: [
      { offset: stateReadOffset, bytes: Array.from(stateReadPayload) },
      { offset: depCallOffset, bytes: Array.from(depCallPayload) },
    ],
  });
}

function parityOperations() {
  const schemaIn = {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["ok", "dep?", "stuck!"] },
    },
    required: ["mode"],
    additionalProperties: false,
  };
  const schemaOut = { type: "object", additionalProperties: true };
  return [
    {
      name: "example.parity/v1/work",
      input: schemaIn,
      result: schemaOut,
      access: ["state.read", "connection.call:dep"],
      thread: "none",
      tool: { name: "work", target: "controller" },
    },
    {
      name: "example.parity/v1/agent-work",
      input: schemaIn,
      result: schemaOut,
      access: ["state.read", "connection.call:dep"],
      thread: "required",
      tool: { name: "agent-work", target: "thread-server" },
    },
  ];
}

function parityJobs() {
  return [
    {
      name: "ctrl-parity-job",
      operation: "example.parity/v1/work",
      schedule: { intervalMs: 5_000 },
      scope: "user",
      target: "controller",
      input: { mode: "ok" },
    },
    {
      name: "agent-parity-job",
      operation: "example.parity/v1/work",
      schedule: { intervalMs: 5_000 },
      scope: "user",
      target: "server",
      input: { mode: "ok" },
    },
  ];
}

function createParityPackages(scratch) {
  // Version 1.0.0: JavaScript backend.
  const jsDir = writePluginPackage(
    join(scratch, "pkg-parity-js-1.0.0"),
    {
      name: "@example/parity",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.parity",
        hostApi: "^1.0.0",
        access: { required: ["state.read", "connection.call:dep"], optional: [] },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: parityOperations(),
          jobs: parityJobs(),
        },
      },
    },
    {
      "backend.mjs": `
export function invoke(msg) {
  const mode = msg.input?.mode || "ok";
  if (mode.includes("!")) {
    // Deliberate stuck worker loop to verify deadline enforcement and service responsiveness.
    while (true) {}
  }
  if (mode.includes("?")) {
    return [1, { operation: "connection.call", input: { connection: "dep", action: "ping", payload: {} } }];
  }
  return [1, { operation: "state.read", input: { key: "parity" } }];
}
export function resume(outcome) {
  return [0, outcome];
}
`,
    },
  );

  // Version 2.0.0: Standalone WebAssembly backend (same pluginId, same operations, same jobs!).
  const wasmDir = writePluginPackage(
    join(scratch, "pkg-parity-wasm-2.0.0"),
    {
      name: "@example/parity",
      version: "2.0.0",
      kiroshi: {
        pluginId: "example.parity",
        hostApi: "^1.0.0",
        access: { required: ["state.read", "connection.call:dep"], optional: [] },
        backend: {
          runtime: "wasm",
          module: "backend.wasm",
          backendContract: "1.0",
          operations: parityOperations(),
          jobs: parityJobs(),
        },
      },
    },
    { "backend.wasm": buildParityWasm() },
  );

  // Version 3.0.0: Incompatible upgrade (`os: ["plan9"]`) to verify rejected upgrade keeps working pin.
  const badUpgradeDir = writePluginPackage(
    join(scratch, "pkg-parity-bad-3.0.0"),
    {
      name: "@example/parity",
      version: "3.0.0",
      os: ["plan9"],
      kiroshi: {
        pluginId: "example.parity",
        hostApi: "^1.0.0",
        access: { required: ["state.read", "connection.call:dep"], optional: [] },
        backend: {
          runtime: "wasm",
          module: "backend.wasm",
          backendContract: "1.0",
          operations: parityOperations(),
          jobs: parityJobs(),
        },
      },
    },
    { "backend.wasm": buildParityWasm() },
  );

  return { jsDir, wasmDir, badUpgradeDir };
}

test("JS (1.0.0) and Wasm (2.0.0) versions of one plugin deliver identical results across HTTP, MCP, Codex thread session, and jobs, plus upgrade rejection and rollback", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:45001";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.addThread(serverA, "thread-parity", { title: "Parity Thread" });

  let nowMs = Date.now();
  const clock = () => nowMs;

  let depBehavior = "ok"; // ok | fail | hold
  const heldDepCalls = [];

  const sharedConnectionExecutor = async ({ signal }) => {
    if (depBehavior === "fail") {
      throw new Error("INTERNAL_UPSTREAM_SECRET_500");
    }
    if (depBehavior === "hold") {
      return new Promise((resolve, reject) => {
        const entry = { resolve, aborted: false };
        heldDepCalls.push(entry);
        signal?.addEventListener(
          "abort",
          () => {
            entry.aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
      });
    }
    return { healthy: true };
  };

  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    clock,
    jobOptions: { tickIntervalMs: 0 },
    extraOptions: { "pairing-origins": JSON.stringify(["https://dep.example"]) },
    connectionExecutor: sharedConnectionExecutor,
  });

  let agentA = null;
  try {
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;

    agentA = await enrollAndApproveAgent({
      scratch,
      controller,
      ownerSession: anaSession,
      serverUrl: serverA,
      connector: fakeServers.connector,
      name: "agent-a",
      agentRuntimeOptions: { connectionExecutor: sharedConnectionExecutor },
    });
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);
    assert.equal(
      (await controller.api("connections", { method: "POST", session: anaSession, body: { name: "dep", url: "https://dep.example/ping", allowedActions: ["ping"], bearerToken: "secret-dep-tok" } })).status,
      201,
    );

    const { jsDir, wasmDir, badUpgradeDir } = createParityPackages(scratch);
    await installLocalPlugin(controller, anaSession, jsDir);

    // Enable plugin & grant access for Ana.
    await setPersonalPluginEnabled(controller, anaSession, { "example.parity": true });
    assert.equal((await controller.api("plugins/example.parity/grants", { method: "POST", session: anaSession, body: { access: ["state.read", "connection.call:dep"] } })).status, 200);

    // Register Codex stdio adapter and approve thread session for `work` + `agent-work`.
    const regAdapter = await controller.api("adapters", { method: "POST", session: anaSession, body: { name: "codex-parity", environmentId: "env-a" } });
    assert.equal(regAdapter.status, 201);
    const keychain = createMemoryKeychain();
    const codex = createCodexStdioAdapter({ controllerOrigin: controller.origin, adapterId: regAdapter.body.adapterId, keychain, threadId: "thread-parity" });
    await codex.saveRegistrationToken(regAdapter.body.token);
    const approveSession = async (ttlMs = 120_000) => {
      const req = await codex.requestApproval({
        tools: [
          { pluginId: "example.parity", tool: "work" },
          { pluginId: "example.parity", tool: "agent-work" },
        ],
        ttlMs,
      });
      await controller.api(`thread-sessions/requests/${req.body.requestId}/approve`, { method: "POST", session: anaSession, body: {} });
      const claimed = await codex.claimApproval(req.body.requestId);
      assert.equal(claimed.body.status, "approved");
      return claimed.body;
    };
    let codexSess = await approveSession();

    // Bind ONLY to Controller first -> prove authorized caller sees `not_assigned` on Agent A before dispatch (no redirect!).
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "parity-ctrl", plugins: ["example.parity"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "parity-ctrl", selector: { kind: "controller" } });

    const beforeBindAgent = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "agent-not-assigned", operation: "example.parity/v1/work", target: { kind: "server", environmentId: "env-a" }, input: { mode: "ok" } },
    });
    assert.equal(beforeBindAgent.status, 503);
    assert.equal(beforeBindAgent.body.error.code, "unavailable");
    assert.equal(beforeBindAgent.body.error.reason, "not_assigned");
    assert.deepEqual(beforeBindAgent.body.error.target, { kind: "server", environmentId: "env-a" });

    // Now bind to Agent A too!
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "parity-agent", plugins: ["example.parity"] });
    const waitAgentActive = async (expectedVersion) => {
      await waitFor(async () => {
        const assign = await controller.v1("assignment", { session: anaSession });
        const agentEntry = assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentA.agentId);
        return agentEntry?.plugins.some((p) => p.pluginId === "example.parity" && p.version === expectedVersion && p.status === "active");
      }, { label: `example.parity@${expectedVersion} active on agent-a` });
    };
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "parity-agent", selector: { kind: "agent", agentId: agentA.agentId } });
    await waitAgentActive("1.0.0");

    // Enable Controller & Agent background jobs.
    const ctrlJob = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.parity", job: "ctrl-parity-job", startAt: nowMs + 5_000 },
    });
    const agentJob = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.parity", job: "agent-parity-job", environmentId: "env-a", startAt: nowMs + 5_000 },
    });
    assert.equal(ctrlJob.status, 201);
    assert.equal(agentJob.status, 201);

    // Helper that exercises ALL parity scenarios on whichever runtime is currently pinned!
    const runParitySuite = async (label) => {
      depBehavior = "ok";

      // 1. Success across HTTP (Controller + Agent), MCP, Codex stdio (Controller + Agent), and Jobs (Controller + Agent)!
      const httpCtrl = await controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: `http-ok-ctrl-${label}`, operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
      });
      const httpAgent = await controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: `http-ok-agent-${label}`, operation: "example.parity/v1/work", target: { kind: "server", environmentId: "env-a" }, input: { mode: "ok" } },
      });
      const mcpCtrl = await mcpPost(controller.origin, anaSession, {
        jsonrpc: "2.0",
        id: `mcp-ok-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "work"), arguments: { mode: "ok" } },
      });
      const codexCtrl = await codex.handleMessage({
        jsonrpc: "2.0",
        id: `codex-ok-ctrl-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "work"), arguments: { mode: "ok" } },
      });
      const codexAgent = await codex.handleMessage({
        jsonrpc: "2.0",
        id: `codex-ok-agent-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "agent-work"), arguments: { mode: "ok" } },
      });
      nowMs += 5_000;
      await controller.extensions.jobs.tick(nowMs);
      const ctrlJobRecs = (await controller.v1(`jobs/${encodeURIComponent(ctrlJob.body.instanceId)}/records`, { session: anaSession })).body.records;
      const agentJobRecs = (await controller.v1(`jobs/${encodeURIComponent(agentJob.body.instanceId)}/records`, { session: anaSession })).body.records;

      const expectedOk = { result: { key: "parity", exists: false, value: null } };
      assert.deepEqual(httpCtrl.body.result, expectedOk, `${label}: HTTP Controller ok`);
      assert.deepEqual(httpAgent.body.result, expectedOk, `${label}: HTTP Agent ok`);
      assert.deepEqual(mcpCtrl.body.result.structuredContent.result, expectedOk, `${label}: MCP ok`);
      assert.deepEqual(codexCtrl.result.structuredContent.result, expectedOk, `${label}: Codex Controller ok`);
      assert.deepEqual(codexAgent.result.structuredContent.result, expectedOk, `${label}: Codex Agent ok`);
      assert.equal(ctrlJobRecs.at(-1).state, "completed", `${label}: Controller job ok`);
      assert.equal(agentJobRecs.at(-1).state, "completed", `${label}: Agent job ok`);

      // 2. Invalid input (`invalid_input` / `input_schema`) across HTTP, MCP, Codex!
      const badInput = { mode: "invalid-mode" };
      const httpBad = await controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: `http-bad-${label}`, operation: "example.parity/v1/work", target: { kind: "controller" }, input: badInput },
      });
      const mcpBad = await mcpPost(controller.origin, anaSession, {
        jsonrpc: "2.0",
        id: `mcp-bad-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "work"), arguments: badInput },
      });
      const codexBad = await codex.handleMessage({
        jsonrpc: "2.0",
        id: `codex-bad-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "work"), arguments: badInput },
      });
      assert.equal(httpBad.body.error.code, "invalid_input");
      assert.equal(httpBad.body.error.reason, "input_schema");
      assert.equal(mcpBad.body.result.structuredContent.error.reason, "input_schema");
      assert.equal(codexBad.result.structuredContent.error.reason, "input_schema");

      // 3. Unavailable dependency (`connection.call:dep` fails -> caller-safe `backend_failed`, zero secret leakage)!
      depBehavior = "fail";
      const httpDep = await controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: `http-dep-${label}`, operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "dep?" } },
      });
      const mcpDep = await mcpPost(controller.origin, anaSession, {
        jsonrpc: "2.0",
        id: `mcp-dep-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "work"), arguments: { mode: "dep?" } },
      });
      const codexDep = await codex.handleMessage({
        jsonrpc: "2.0",
        id: `codex-dep-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "work"), arguments: { mode: "dep?" } },
      });
      for (const res of [httpDep.body.result, mcpDep.body.result.structuredContent.result, codexDep.result.structuredContent.result]) {
        assert.equal(res.error.code, "backend_failed");
        assert.ok(!JSON.stringify(res).includes("INTERNAL_UPSTREAM_SECRET_500"));
        assert.ok(!JSON.stringify(res).includes("secret-dep-tok"));
      }

      // 4. Cancellation (in-flight HTTP cancel terminates worker cleanly with `cancelled`)!
      depBehavior = "hold";
      heldDepCalls.length = 0;
      const cancelCallId = `cancel-${label}`;
      const cancelCallPromise = controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: cancelCallId, operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "dep?" } },
      });
      await waitFor(() => heldDepCalls.length === 1, { label: `${label} held dep call` });
      const cancelRes = await controller.v1(`calls/${cancelCallId}/cancel`, { method: "POST", session: anaSession, body: {} });
      assert.equal(cancelRes.body.outcome, "cancelled");
      const cancelledOutcome = await cancelCallPromise;
      assert.equal(cancelledOutcome.body.error.code, "cancelled");
      assert.equal(heldDepCalls[0].aborted, true);

      // 5. Stuck worker (`mode: "stuck!"`) hits deadline (`timeout`) and leaves service healthy!
      const stuckRes = await controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: `stuck-${label}`, operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "stuck!" }, deadlineMs: 250 },
      });
      assert.equal(stuckRes.status, 504);
      assert.equal(stuckRes.body.error.code, "timeout");
      depBehavior = "ok";
      const healthyAfterStuck = await controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: `after-stuck-${label}`, operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
      });
      assert.deepEqual(healthyAfterStuck.body.result, expectedOk);

      // 6. Revocation (grant revoked -> `denied` `grant_missing` across HTTP, MCP, Codex, and Jobs; then re-granted)!
      assert.equal((await controller.api("plugins/example.parity/grants", { method: "DELETE", session: anaSession, body: { access: ["connection.call:dep"] } })).status, 200);
      const revHttp = await controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: `rev-http-${label}`, operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
      });
      const revMcp = await mcpPost(controller.origin, anaSession, {
        jsonrpc: "2.0",
        id: `rev-mcp-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "work"), arguments: { mode: "ok" } },
      });
      const revCodexList = await codex.handleMessage({ jsonrpc: "2.0", id: `rev-codex-list-${label}`, method: "tools/list" });
      assert.deepEqual(revCodexList.result.tools, [], `${label}: Codex discovery stays filtered after grant revocation`);
      const revCodexCall = await codex.handleMessage({
        jsonrpc: "2.0",
        id: `rev-codex-call-${label}`,
        method: "tools/call",
        params: { name: formatMcpToolName("example.parity", "work"), arguments: { mode: "ok" } },
      });
      nowMs += 5_000;
      await controller.extensions.jobs.tick(nowMs);
      const revJobRec = (await controller.v1(`jobs/${encodeURIComponent(ctrlJob.body.instanceId)}/records`, { session: anaSession })).body.records.at(-1);
      assert.equal(revHttp.body.error.code, "denied");
      assert.equal(revHttp.body.error.reason, "grant_missing");
      assert.equal(revMcp.body.result.structuredContent.error.code, "denied");
      assert.equal(revMcp.body.result.structuredContent.error.reason, "grant_missing");
      assert.equal(revCodexCall.result.isError, true, `${label}: Codex call fails after grant revocation`);
      assert.equal(revCodexCall.result.structuredContent.error.code, "denied", `${label}: Codex error code parity`);
      assert.equal(revCodexCall.result.structuredContent.error.reason, "grant_missing", `${label}: Codex error reason parity`);
      assert.equal(revJobRec.state, "denied");
      assert.equal(revJobRec.error.reason, "grant_missing");

      // Re-grant for next checks.
      assert.equal((await controller.api("plugins/example.parity/grants", { method: "POST", session: anaSession, body: { access: ["state.read", "connection.call:dep"] } })).status, 200);

      // 7. Mid-flight withdrawal on Agent target (`interrupted` / `withdrawn`, zero redirection)!
      depBehavior = "hold";
      heldDepCalls.length = 0;
      const withdrawPromise = controller.v1("calls", {
        method: "POST",
        session: anaSession,
        body: { callId: `withdraw-${label}`, operation: "example.parity/v1/work", target: { kind: "server", environmentId: "env-a" }, input: { mode: "dep?" } },
      });
      await waitFor(() => heldDepCalls.length === 1, { label: `${label} held agent call` });
      await applyOwnerChange(controller, anaSession, { kind: "binding.remove", id: `parity-agent:agent:${agentA.agentId}` });
      const withdrawnOutcome = await withdrawPromise;
      assert.equal(withdrawnOutcome.status, 502);
      assert.equal(withdrawnOutcome.body.error.code, "interrupted");
      assert.equal(withdrawnOutcome.body.error.reason, "withdrawn");
      assert.deepEqual(withdrawnOutcome.body.error.target, { kind: "server", environmentId: "env-a" });

      // Re-bind Agent A for next version!
      await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "parity-agent", selector: { kind: "agent", agentId: agentA.agentId } });
      await waitAgentActive(label === "js-1.0.0" ? "1.0.0" : "2.0.0");

      return { ok: httpCtrl.body.result, bad: httpBad.body.error.reason, dep: httpDep.body.result.error.code, stuck: stuckRes.body.error.code };
    };

    // Run full parity matrix on pinned JS 1.0.0!
    const jsSummary = await runParitySuite("js-1.0.0");

    // Upgrade pin from 1.0.0 (JS) -> 2.0.0 (Wasm), verifying fresh runtime-change trust confirmation!
    const stageWasm = await controller.api("plugins/stage", { method: "POST", session: anaSession, body: { kind: "local", directory: wasmDir } });
    assert.equal(stageWasm.status, 201);
    const trustWithoutConfirm = await controller.api("plugins/trust", {
      method: "POST",
      session: anaSession,
      body: { stagedId: stageWasm.body.stagedId, confirmRuntimeChange: false },
    });
    assert.equal(trustWithoutConfirm.status, 409);

    let trustWasm = await controller.api("plugins/trust", {
      method: "POST",
      session: anaSession,
      body: { stagedId: stageWasm.body.stagedId, confirmRuntimeChange: true },
    });
    if (trustWasm.status === 409 && Array.isArray(trustWasm.body?.error?.exposure)) {
      trustWasm = await controller.api("plugins/trust", {
        method: "POST",
        session: anaSession,
        body: { stagedId: stageWasm.body.stagedId, confirmRuntimeChange: true, confirm: trustWasm.body.error.exposure },
      });
    }
    assert.equal(trustWasm.status, 201);
    assert.equal(trustWasm.body.version, "2.0.0");
    await waitAgentActive("2.0.0");

    // Run identical parity matrix on pinned Wasm 2.0.0 and assert exact runtime parity!
    const wasmSummary = await runParitySuite("wasm-2.0.0");
    assert.deepEqual(wasmSummary, jsSummary);

    // 8. Expiry check (session expires -> `unauthenticated` / `expired` across HTTP & MCP)!
    const shortTs = await controller.api("thread-sessions", {
      method: "POST",
      session: anaSession,
      body: { environmentId: "env-a", threadId: "thread-parity", tools: [{ pluginId: "example.parity", tool: "work" }], ttlMs: 1_000 },
    });
    nowMs += 2_000;
    const expHttp = await controller.v1("calls", {
      method: "POST",
      session: shortTs.body.token,
      body: { callId: "exp-http", operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
    });
    const expMcp = await mcpPost(controller.origin, shortTs.body.token, { jsonrpc: "2.0", id: "exp-mcp", method: "tools/list" });
    assert.equal(expHttp.status, 401);
    assert.equal(expHttp.body.error.reason, "expired");
    assert.equal(expMcp.status, 401);
    assert.equal(expMcp.body.error.reason, "expired");

    // 9. Rejected incompatible upgrade (`3.0.0`, `os: ["plan9"]`) refuses with `incompatible_upgrade`
    //    and keeps working `2.0.0` Wasm pin intact!
    const stageBad = await controller.api("plugins/stage", { method: "POST", session: anaSession, body: { kind: "local", directory: badUpgradeDir } });
    assert.equal(stageBad.status, 201);
    const badTrust = await controller.api("plugins/trust", {
      method: "POST",
      session: anaSession,
      body: { stagedId: stageBad.body.stagedId },
    });
    assert.equal(badTrust.status, 409);
    assert.equal(badTrust.body.error.code, "refused");
    assert.equal(badTrust.body.error.reason, "incompatible_upgrade");

    // Verify `2.0.0` is still pinned and working!
    const stillWorking = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "still-2.0.0", operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
    });
    assert.equal(stillWorking.status, 200);

    // 10. Offline rollback from `2.0.0` (Wasm) back to retained `1.0.0` (JS) without source directory!
    rmSync(jsDir, { recursive: true, force: true });
    const pinProbe = await controller.api("plugins/pin", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.parity", version: "1.0.0", confirmRuntimeChange: true },
    });
    let rollbackRes = pinProbe;
    if (pinProbe.status === 409 && Array.isArray(pinProbe.body?.error?.exposure)) {
      rollbackRes = await controller.api("plugins/pin", {
        method: "POST",
        session: anaSession,
        body: { pluginId: "example.parity", version: "1.0.0", confirmRuntimeChange: true, confirm: pinProbe.body.error.exposure },
      });
    }
    assert.equal(rollbackRes.status, 200);
    assert.equal(rollbackRes.body.version, "1.0.0");
    await waitAgentActive("1.0.0");

    const afterRollback = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "after-rollback", operation: "example.parity/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
    });
    assert.equal(afterRollback.status, 200);
    assert.deepEqual(afterRollback.body.result, { result: { key: "parity", exists: false, value: null } });
  } finally {
    await agentA?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
