// Focused integration tests for Task 20: Controller MCP endpoint (`/mcp`), explicit tool
// exposure, identical dispatcher & error semantics with `POST /api/v1/calls`, context-free vs
// thread-bound tool enforcement, and Controller-filtered discovery for thread sessions without
// general availability or assignment access.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { formatMcpToolName, MCP_PATH } from "../src/extensions/mcp.mjs";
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

function makeScratch() {
  return mkdtempSync(join(tmpdir(), "kiroshi-mcp-"));
}

async function mcpPost(origin, token, body, { originHeader = "t3code://app", signal } = {}) {
  const response = await fetch(new URL(MCP_PATH, origin), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(originHeader ? { Origin: originHeader } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
  return {
    status: response.status,
    body: response.status === 202 ? null : await response.json().catch(() => null),
  };
}

function createMcpTestPlugins(scratch) {
  // Plugin 1: exposes a non-tool operation, a context-free controller tool, a thread-required
  // controller tool, and a thread-server tool.
  const mainDir = writePluginPackage(
    join(scratch, "pkg-mcp-main"),
    {
      name: "@example/mcp-main",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.mcp",
        hostApi: "^1.0.0",
        access: {
          required: ["state.read"],
          optional: ["state.write", "thread.read"],
        },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.mcp/v1/private-op",
              input: { type: "object", properties: { label: { type: "string" } }, additionalProperties: false },
              result: { type: "object", properties: { secret: { type: "string" } }, required: ["secret"], additionalProperties: false },
              access: ["state.read"],
              thread: "none",
            },
            {
              name: "example.mcp/v1/read-note",
              input: {
                type: "object",
                properties: {
                  key: { type: "string" },
                  failPlugin: { type: "boolean" },
                },
                required: ["key"],
                additionalProperties: false,
              },
              result: {
                type: "object",
                properties: {
                  key: { type: "string" },
                  value: {},
                },
                required: ["key", "value"],
                additionalProperties: false,
              },
              access: ["state.read"],
              thread: "none",
              tool: { name: "read-note", target: "controller" },
            },
            {
              name: "example.mcp/v1/write-note",
              input: {
                type: "object",
                properties: {
                  key: { type: "string" },
                  value: { type: "string" },
                },
                required: ["key", "value"],
                additionalProperties: false,
              },
              result: {
                type: "object",
                properties: { written: { type: "boolean" } },
                required: ["written"],
                additionalProperties: false,
              },
              access: ["state.read", "state.write"],
              thread: "none",
              tool: { name: "write-note", target: "controller" },
            },
            {
              name: "example.mcp/v1/controller-thread-summary",
              input: { type: "object", properties: {}, additionalProperties: false },
              result: {
                type: "object",
                properties: {
                  threadId: { type: "string" },
                  title: { type: "string" },
                },
                required: ["threadId", "title"],
                additionalProperties: false,
              },
              access: ["state.read", "thread.read"],
              thread: "required",
              tool: { name: "controller-thread-summary", target: "controller" },
            },
            {
              name: "example.mcp/v1/server-thread-inspect",
              input: { type: "object", properties: {}, additionalProperties: false },
              result: {
                type: "object",
                properties: {
                  threadId: { type: "string" },
                  title: { type: "string" },
                },
                required: ["threadId", "title"],
                additionalProperties: false,
              },
              access: ["state.read", "thread.read"],
              thread: "required",
              tool: { name: "server-thread-inspect", target: "thread-server" },
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `
let opName = "";
let inputData = {};
export function invoke(msg) {
  opName = msg.operation;
  inputData = msg.input || {};
  if (opName === "example.mcp/v1/private-op") {
    return [0, { secret: "not-for-mcp" }];
  }
  if (opName === "example.mcp/v1/read-note") {
    if (inputData.failPlugin) {
      return [2, { code: "example.mcp/not_found", message: "Note does not exist." }];
    }
    return [1, { operation: "state.read", input: { key: inputData.key } }];
  }
  if (opName === "example.mcp/v1/write-note") {
    return [1, { operation: "state.write", input: { key: inputData.key, value: inputData.value } }];
  }
  if (opName === "example.mcp/v1/controller-thread-summary" || opName === "example.mcp/v1/server-thread-inspect") {
    return [1, { operation: "thread.read", input: {} }];
  }
  return [2, { code: "example.mcp/unknown", message: "Unknown operation." }];
}
export function resume(outcome) {
  if (outcome && outcome.error) {
    return [2, { code: "example.mcp/host_failed", message: outcome.error.message || "Host failed" }];
  }
  if (opName === "example.mcp/v1/read-note") {
    return [0, { key: inputData.key, value: outcome.result?.value ?? null }];
  }
  if (opName === "example.mcp/v1/write-note") {
    return [0, { written: true }];
  }
  return [0, { threadId: outcome.result?.threadId || outcome.result?.id || "", title: outcome.result?.title || "" }];
}
`,
    },
  );

  // Plugin 2: unbound plugin with an explicit tool.
  const unboundDir = writePluginPackage(
    join(scratch, "pkg-mcp-unbound"),
    {
      name: "@example/mcp-unbound",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.unbound",
        hostApi: "^1.0.0",
        access: { required: ["state.read"], optional: [] },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.unbound/v1/ping",
              input: { type: "object", properties: {}, additionalProperties: false },
              result: { type: "object", properties: { pong: { type: "boolean" } }, required: ["pong"], additionalProperties: false },
              access: ["state.read"],
              thread: "none",
              tool: { name: "ping", target: "controller" },
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `export function invoke() { return [0, { pong: true }]; } export function resume() { return [0, { pong: true }]; }`,
    },
  );

  // Plugin 3: incompatible on Controller (requires `server-host`, which only Agents provide),
  // bound to Controller so placement is `incompatible`.
  const incompatibleDir = writePluginPackage(
    join(scratch, "pkg-mcp-incompat"),
    {
      name: "@example/mcp-incompat",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.incompat",
        hostApi: "^1.0.0",
        access: { required: ["state.read"], optional: [] },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          requires: ["server-host"],
          operations: [
            {
              name: "example.incompat/v1/host-only",
              input: { type: "object", properties: {}, additionalProperties: false },
              result: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
              access: ["state.read"],
              thread: "none",
              tool: { name: "host-only", target: "controller" },
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `export function invoke() { return [0, { ok: true }]; } export function resume() { return [0, { ok: true }]; }`,
    },
  );

  return { mainDir, unboundDir, incompatibleDir };
}

test("MCP endpoint exposes only explicit tools, matches HTTP dispatcher errors across grants/disabled/incompatible/unbound, and filters thread sessions in Controller", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:42001";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.addThread(serverA, "thread-a1", { title: "Alpha MCP Thread" });

  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
  });

  let agentA = null;
  try {
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;

    provider.setUser({ sub: "user-2", name: "Ben User", email: "ben@example.com" });
    const benSession = (await signIn(controller, provider)).done.body.session;

    // Enroll Agent A alongside serverA and pair Ana through it.
    agentA = await enrollAndApproveAgent({
      scratch,
      controller,
      ownerSession: anaSession,
      serverUrl: serverA,
      connector: fakeServers.connector,
      name: "agent-a",
    });
    const pairLinkA = fakeServers.link(serverA);
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: pairLinkA, environmentId: "env-a" } })).status, 201);

    // Install all three plugins.
    const { mainDir, unboundDir, incompatibleDir } = createMcpTestPlugins(scratch);
    await installLocalPlugin(controller, anaSession, mainDir);
    await installLocalPlugin(controller, anaSession, unboundDir);
    await installLocalPlugin(controller, anaSession, incompatibleDir);

    // Bind `example.mcp` to Controller AND Agent A; bind `example.incompat` to Controller (incompatible!);
    // leave `example.unbound` unbound everywhere!
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "mcp-ctrl", plugins: ["example.mcp", "example.incompat"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "mcp-ctrl", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "mcp-agent", plugins: ["example.mcp"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "mcp-agent", selector: { kind: "agent", agentId: agentA.agentId } });

    await waitFor(async () => {
      const assign = await controller.v1("assignment", { session: anaSession });
      const agentEntry = assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentA.agentId);
      return agentEntry?.plugins.some((p) => p.pluginId === "example.mcp" && p.status === "active");
    }, { label: "example.mcp active on agent-a" });

    // Enable plugins for both users, but give Ana full grants and Ben only `state.read` (no `state.write`).
    await setPersonalPluginEnabled(controller, anaSession, { "example.mcp": true, "example.unbound": true, "example.incompat": true });
    await setPersonalPluginEnabled(controller, benSession, { "example.mcp": true, "example.unbound": true, "example.incompat": true });

    assert.equal((await controller.api("plugins/example.mcp/grants", { method: "POST", session: anaSession, body: { access: ["state.read", "state.write", "thread.read"] } })).status, 200);
    assert.equal((await controller.api("plugins/example.unbound/grants", { method: "POST", session: anaSession, body: { access: ["state.read"] } })).status, 200);
    assert.equal((await controller.api("plugins/example.incompat/grants", { method: "POST", session: anaSession, body: { access: ["state.read"] } })).status, 200);
    assert.equal((await controller.api("plugins/example.mcp/grants", { method: "POST", session: benSession, body: { access: ["state.read"] } })).status, 200);

    // 1. Unauthenticated / bad-origin MCP calls rejected with 401 unauthenticated.
    const noAuth = await mcpPost(controller.origin, null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.body.error.code, "unauthenticated");
    assert.equal(noAuth.body.error.reason, "missing");

    const badOrigin = await mcpPost(controller.origin, anaSession, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { originHeader: "https://evil.example" });
    assert.equal(badOrigin.status, 401);
    assert.equal(badOrigin.body.error.reason, "origin");

    // 2. MCP initialize + notifications/initialized handshake.
    const initRes = await mcpPost(controller.origin, anaSession, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.body.result.serverInfo.name, "kiroshi-mcp");
    const notifRes = await mcpPost(controller.origin, anaSession, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notifRes.status, 202);

    // 3. Context-free MCP clients with different grants see ONLY usable, explicitly registered,
    // context-free controller tools (no private-op, no thread-bound tools, no unbound, no incompatible).
    const anaTools = await mcpPost(controller.origin, anaSession, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(
      anaTools.body.result.tools.map((t) => t.name).sort(),
      [formatMcpToolName("example.mcp", "read-note"), formatMcpToolName("example.mcp", "write-note")],
    );

    const benTools = await mcpPost(controller.origin, benSession, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(
      benTools.body.result.tools.map((t) => t.name),
      [formatMcpToolName("example.mcp", "read-note")],
    );

    // 4. Non-tool operation (`private-op`) works on HTTP API but is NEVER exposed or callable via MCP.
    const httpPrivate = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "http-priv", operation: "example.mcp/v1/private-op", target: { kind: "controller" }, input: {} },
    });
    assert.equal(httpPrivate.status, 200);
    assert.equal(httpPrivate.body.result.secret, "not-for-mcp");

    const mcpPrivate = await mcpPost(controller.origin, anaSession, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: formatMcpToolName("example.mcp", "private-op"), arguments: {} },
    });
    assert.equal(mcpPrivate.body.result.isError, true);
    assert.equal(mcpPrivate.body.result.structuredContent.error.code, "unknown_operation");

    // 5. Context-free tools succeed through MCP and match HTTP API state & errors identically.
    const writeMcp = await mcpPost(controller.origin, anaSession, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: formatMcpToolName("example.mcp", "write-note"), arguments: { key: "k1", value: "hello-mcp" } },
    });
    assert.equal(writeMcp.body.result.isError, false);
    assert.deepEqual(writeMcp.body.result.structuredContent.result, { written: true });
    assert.equal(isApiValue("CallResult", writeMcp.body.result.structuredContent), true);

    const readMcp = await mcpPost(controller.origin, anaSession, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: formatMcpToolName("example.mcp", "read-note"), arguments: { key: "k1" } },
    });
    const readHttp = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "http-read-k1", operation: "example.mcp/v1/read-note", target: { kind: "controller" }, input: { key: "k1" } },
    });
    assert.deepEqual(readMcp.body.result.structuredContent.result, readHttp.body.result);
    assert.deepEqual(readMcp.body.result.structuredContent.result, { key: "k1", value: "hello-mcp" });

    // 6. Compare identical dispatcher error codes/reasons between HTTP API and MCP across:
    //    - missing grant (`ben` calling `write-note`)
    //    - invalid input schema
    //    - plugin-qualified error
    //    - unbound plugin (`not_assigned`)
    //    - incompatible plugin (`incompatible`)
    //    - thread-bound tools from context-free client (`thread_context_missing` & `thread_context_required`)
    const compareError = async (label, session, operation, target, mcpToolName, input) => {
      const httpRes = await controller.v1("calls", {
        method: "POST",
        session,
        body: { callId: `cmp-${label}`, operation, target, input },
      });
      const mcpRes = await mcpPost(controller.origin, session, {
        jsonrpc: "2.0",
        id: label,
        method: "tools/call",
        params: { name: mcpToolName, arguments: input },
      });
      assert.equal(mcpRes.body.result.isError, true, `${label}: MCP should return isError: true`);
      assert.deepEqual(
        { code: mcpRes.body.result.structuredContent.error.code, reason: mcpRes.body.result.structuredContent.error.reason },
        { code: httpRes.body.error.code, reason: httpRes.body.error.reason },
        `${label}: MCP error must match HTTP dispatcher error`,
      );
      return mcpRes.body.result.structuredContent.error;
    };

    const grantErr = await compareError("grant-missing", benSession, "example.mcp/v1/write-note", { kind: "controller" }, formatMcpToolName("example.mcp", "write-note"), { key: "k1", value: "no" });
    assert.equal(grantErr.code, "denied");
    assert.equal(grantErr.reason, "grant_missing");

    const schemaErr = await compareError("bad-input", anaSession, "example.mcp/v1/read-note", { kind: "controller" }, formatMcpToolName("example.mcp", "read-note"), { key: 123 });
    assert.equal(schemaErr.code, "invalid_input");
    assert.equal(schemaErr.reason, "input_schema");

    const pluginErr = await compareError("plugin-err", anaSession, "example.mcp/v1/read-note", { kind: "controller" }, formatMcpToolName("example.mcp", "read-note"), { key: "missing", failPlugin: true });
    assert.equal(pluginErr.code, "example.mcp/not_found");

    const unboundErr = await compareError("unbound", anaSession, "example.unbound/v1/ping", { kind: "controller" }, formatMcpToolName("example.unbound", "ping"), {});
    assert.equal(unboundErr.code, "unavailable");
    assert.equal(unboundErr.reason, "not_assigned");

    const incompatErr = await compareError("incompatible", anaSession, "example.incompat/v1/host-only", { kind: "controller" }, formatMcpToolName("example.incompat", "host-only"), {});
    assert.equal(incompatErr.code, "unavailable");
    assert.equal(incompatErr.reason, "incompatible");

    // Context-free client calling thread-bound tools MUST fail identically to HTTP API!
    const threadServerErr = await compareError("no-thread-server", anaSession, "example.mcp/v1/server-thread-inspect", { kind: "thread-server" }, formatMcpToolName("example.mcp", "server-thread-inspect"), {});
    assert.equal(threadServerErr.code, "invalid_input");
    assert.equal(threadServerErr.reason, "thread_context_missing");

    const threadCtrlErr = await compareError("no-thread-ctrl", anaSession, "example.mcp/v1/controller-thread-summary", { kind: "controller" }, formatMcpToolName("example.mcp", "controller-thread-summary"), {});
    assert.equal(threadCtrlErr.code, "denied");
    assert.equal(threadCtrlErr.reason, "thread_context_required");

    // Disabled plugin check for Ben.
    await setPersonalPluginEnabled(controller, benSession, { "example.mcp": false, "example.unbound": true, "example.incompat": true });
    const benToolsAfterDisable = await mcpPost(controller.origin, benSession, { jsonrpc: "2.0", id: 20, method: "tools/list" });
    assert.deepEqual(benToolsAfterDisable.body.result.tools, []);
    const disabledErr = await compareError("disabled", benSession, "example.mcp/v1/read-note", { kind: "controller" }, formatMcpToolName("example.mcp", "read-note"), { key: "k1" });
    assert.equal(disabledErr.code, "denied");
    assert.equal(disabledErr.reason, "plugin_disabled");

    // 7. Thread session discovery filtered in Controller: sees ONLY usable approved tools
    // (excludes unbound & incompatible even if listed in approval!), cannot read availability or assignment.
    const tsRes = await controller.api("thread-sessions", {
      method: "POST",
      session: anaSession,
      body: {
        environmentId: "env-a",
        threadId: "thread-a1",
        tools: [
          { pluginId: "example.mcp", tool: "controller-thread-summary" },
          { pluginId: "example.mcp", tool: "server-thread-inspect" },
          { pluginId: "example.unbound", tool: "ping" },
          { pluginId: "example.incompat", tool: "host-only" },
        ],
      },
    });
    assert.equal(tsRes.status, 201);
    const threadToken = tsRes.body.token;

    // Thread session CANNOT read availability or assignment (`outside_session_scope`).
    const availRead = await controller.v1("availability", { session: threadToken });
    assert.equal(availRead.status, 403);
    assert.equal(availRead.body.error.code, "denied");
    assert.equal(availRead.body.error.reason, "outside_session_scope");

    const assignRead = await controller.v1("assignment", { session: threadToken });
    assert.equal(assignRead.status, 403);
    assert.equal(assignRead.body.error.code, "denied");
    assert.equal(assignRead.body.error.reason, "outside_session_scope");

    // Controller filters `GET /api/v1/operations` AND MCP `tools/list` to ONLY the two usable approved tools!
    const opsRead = await controller.v1("operations", { session: threadToken });
    assert.equal(opsRead.status, 200);
    assert.equal(isApiValue("OperationList", opsRead.body), true);
    assert.deepEqual(
      opsRead.body.operations.map((o) => o.name).sort(),
      ["example.mcp/v1/controller-thread-summary", "example.mcp/v1/server-thread-inspect"],
    );

    const tsMcpList = await mcpPost(controller.origin, threadToken, { jsonrpc: "2.0", id: 30, method: "tools/list" });
    assert.deepEqual(
      tsMcpList.body.result.tools.map((t) => t.name).sort(),
      [formatMcpToolName("example.mcp", "controller-thread-summary"), formatMcpToolName("example.mcp", "server-thread-inspect")],
    );

    // Invoke both Controller-target and thread-server-target tools via MCP using the verified thread session.
    const ctrlToolCall = await mcpPost(controller.origin, threadToken, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: formatMcpToolName("example.mcp", "controller-thread-summary"), arguments: {} },
    });
    assert.equal(ctrlToolCall.body.result.isError, false);
    assert.equal(ctrlToolCall.body.result.structuredContent.target.kind, "controller");
    assert.deepEqual(ctrlToolCall.body.result.structuredContent.result, { threadId: "thread-a1", title: "Alpha MCP Thread" });

    const serverToolCall = await mcpPost(controller.origin, threadToken, {
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: formatMcpToolName("example.mcp", "server-thread-inspect"), arguments: {} },
    });
    assert.equal(serverToolCall.body.result.isError, false);
    assert.equal(serverToolCall.body.result.structuredContent.target.kind, "agent");
    assert.equal(serverToolCall.body.result.structuredContent.target.environmentId, "env-a");
    assert.deepEqual(serverToolCall.body.result.structuredContent.result, { threadId: "thread-a1", title: "Alpha MCP Thread" });

    // Unapproved tool call from thread session fails with `denied` (`tool_not_approved`).
    const unapprovedCall = await mcpPost(controller.origin, threadToken, {
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: { name: formatMcpToolName("example.mcp", "read-note"), arguments: { key: "k1" } },
    });
    assert.equal(unapprovedCall.body.result.isError, true);
    assert.equal(unapprovedCall.body.result.structuredContent.error.code, "denied");
    assert.equal(unapprovedCall.body.result.structuredContent.error.reason, "tool_not_approved");

    // Passing target selection in model arguments is rejected by strict schema and never reroutes.
    const spoofedArgs = await mcpPost(controller.origin, threadToken, {
      jsonrpc: "2.0",
      id: 34,
      method: "tools/call",
      params: { name: formatMcpToolName("example.mcp", "server-thread-inspect"), arguments: { target: { kind: "controller" }, environmentId: "env-b" } },
    });
    assert.equal(spoofedArgs.body.result.isError, true);
    assert.equal(spoofedArgs.body.result.structuredContent.error.code, "invalid_input");
    assert.equal(spoofedArgs.body.result.structuredContent.error.reason, "input_schema");
  } finally {
    await agentA?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
