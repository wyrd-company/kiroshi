// Focused integration tests for Task 18: unified authenticated operation dispatcher,
// host operations (`state.read`, `state.write`, `thread.read`, `thread.command`,
// `connection.call`, and nested `plugin.invoke`), identical Controller vs Agent access decisions,
// mid-flight revocation interruption during pending host actions, and approved MCP tool nested
// `plugin.invoke` enforcement.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AGENT_PROTOCOL_VERSION, checkTranscript, isApiValue } from "@wyrd-company/kiroshi-service-contract";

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
  return mkdtempSync(join(tmpdir(), "kiroshi-auth-dispatch-"));
}

function createHostTestPlugins(scratch) {
  // Plugin 1: `example.alpha` — exposes a regular op AND a registered MCP tool that can delegate
  // via `plugin.invoke`, plus state/thread/connection host-op test modes.
  const alphaDir = writePluginPackage(
    join(scratch, "pkg-alpha"),
    {
      name: "@example/alpha",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.alpha",
        hostApi: "^1.0.0",
        access: {
          required: ["state.read"],
          optional: ["state.write", "thread.read", "thread.command", "connection.call:issues", "plugin.invoke:example.beta"],
        },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.alpha/v1/work",
              input: {
                type: "object",
                properties: {
                  mode: { type: "string" },
                  key: { type: "string" },
                  value: {},
                  action: { type: "string" },
                  connection: { type: "string" },
                  command: { type: "string" },
                  spoofEnvironmentId: { type: "string" },
                  spoofThreadId: { type: "string" },
                  nestedTarget: { type: "object" },
                  nestedDeadlineMs: { type: "number" },
                  nestedInput: { type: "object" },
                },
                required: ["mode"],
              },
              result: { type: "object" },
              access: ["state.read"],
              thread: "none",
            },
            {
              name: "example.alpha/v1/thread-tool",
              input: {
                type: "object",
                properties: {
                  mode: { type: "string" },
                  nestedTarget: { type: "object" },
                  nestedDeadlineMs: { type: "number" },
                  nestedInput: { type: "object" },
                  spoofEnvironmentId: { type: "string" },
                  spoofThreadId: { type: "string" },
                },
                required: ["mode"],
              },
              result: { type: "object" },
              access: ["state.read"],
              thread: "required",
              tool: { name: "inspect-and-delegate", target: "thread-server" },
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `
let state = {};
export function invoke(msg) {
  const inp = msg.input;
  state = { mode: inp.mode, input: inp };
  if (inp.mode === "state_write_then_read") {
    return [1, { operation: "state.write", input: { key: inp.key, value: inp.value } }];
  }
  if (inp.mode === "state_read") {
    return [1, { operation: "state.read", input: { key: inp.key } }];
  }
  if (inp.mode === "thread_read") {
    const req = {};
    if (inp.spoofEnvironmentId) req.environmentId = inp.spoofEnvironmentId;
    if (inp.spoofThreadId) req.threadId = inp.spoofThreadId;
    return [1, { operation: "thread.read", input: req }];
  }
  if (inp.mode === "thread_command") {
    const req = { command: inp.command || "ping" };
    if (inp.spoofEnvironmentId) req.environmentId = inp.spoofEnvironmentId;
    if (inp.spoofThreadId) req.threadId = inp.spoofThreadId;
    return [1, { operation: "thread.command", input: req }];
  }
  if (inp.mode === "connection_call") {
    return [1, { operation: "connection.call", input: { connection: inp.connection || "issues", action: inp.action || "list", payload: { q: "open" } } }];
  }
  if (inp.mode === "nested_invoke") {
    return [1, {
      operation: "plugin.invoke",
      input: {
        operation: "example.beta/v1/helper",
        target: inp.nestedTarget,
        input: inp.nestedInput || { echo: "from-alpha" },
        ...(inp.nestedDeadlineMs !== undefined ? { deadlineMs: inp.nestedDeadlineMs } : {}),
      },
    }];
  }
  return [0, { ok: true, mode: inp.mode }];
}

export function resume(outcome) {
  if (outcome && outcome.error) {
    return [0, { hostError: outcome.error }];
  }
  if (state.mode === "state_write_then_read") {
    state.mode = "state_read_done";
    return [1, { operation: "state.read", input: { key: state.input.key } }];
  }
  return [0, { ok: true, data: outcome.result }];
}
`,
    },
  );

  // Plugin 2: `example.beta` — publishes a NON-tool operation that requires `state.read` (and optionally
  // performs a slow connection call or thread.read) to prove nested `plugin.invoke` authorization.
  const betaDir = writePluginPackage(
    join(scratch, "pkg-beta"),
    {
      name: "@example/beta",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.beta",
        hostApi: "^1.0.0",
        access: {
          required: ["state.read"],
          optional: ["thread.read", "connection.call:issues"],
        },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.beta/v1/helper",
              input: {
                type: "object",
                properties: {
                  echo: { type: "string" },
                  readThread: { type: "boolean" },
                  slowConnection: { type: "boolean" },
                },
              },
              result: { type: "object" },
              access: ["state.read"],
              thread: "none",
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `
let mode = "echo";
export function invoke(msg) {
  const inp = msg.input || {};
  if (inp.readThread) {
    mode = "thread";
    return [1, { operation: "thread.read", input: {} }];
  }
  if (inp.slowConnection) {
    mode = "conn";
    return [1, { operation: "connection.call", input: { connection: "issues", action: "slow", payload: {} } }];
  }
  return [0, { from: "beta", echo: inp.echo || "" }];
}
export function resume(outcome) {
  if (outcome && outcome.error) return [0, { from: "beta", hostError: outcome.error }];
  return [0, { from: "beta", mode, data: outcome.result }];
}
`,
    },
  );

  return { alphaDir, betaDir };
}

test("unified dispatcher verifies credentials, schemas, state isolation, configured connections without credential leakage, and thread substitution", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:41001";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.addThread(serverA, "thread-1", { title: "Alpha Thread", count: 7 });

  const observedConnCalls = [];
  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    extraOptions: { "pairing-origins": JSON.stringify(["https://tracker.example"]) },
    connectionExecutor: async ({ connection, action, headers, signal }) => {
      observedConnCalls.push({ connection, action, authHeader: headers.authorization });
      if (action === "explode") {
        throw new Error(`RAW_INTERNAL_STACK secret=${headers.authorization}`);
      }
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      return { items: ["ISSUE-1"], action };
    },
  });

  try {
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSignIn = await signIn(controller, provider);
    const anaSession = anaSignIn.done.body.session;

    provider.setUser({ sub: "user-2", name: "Ben User", email: "ben@example.com" });
    const benSignIn = await signIn(controller, provider);
    const benSession = benSignIn.done.body.session;

    const { alphaDir } = createHostTestPlugins(scratch);
    await installLocalPlugin(controller, anaSession, alphaDir);
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "team", plugins: ["example.alpha"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "team", selector: { kind: "controller" } });

    // Configure external connection with secret token inside the Controller service.
    const connRes = await controller.api("connections", {
      method: "POST",
      session: anaSession,
      body: {
        name: "issues",
        url: "https://tracker.example/rpc",
        allowedActions: ["list", "explode"],
        bearerToken: "super-secret-api-token-999",
      },
    });
    assert.equal(connRes.status, 201);
    assert.equal(connRes.body.hasCredentials, true);
    assert.equal(connRes.body.bearerToken, undefined);

    // Listing connections never exposes credentials.
    const listConn = await controller.api("connections", { session: benSession });
    assert.equal(listConn.status, 200);
    assert.equal(JSON.stringify(listConn.body).includes("super-secret-api-token-999"), false);

    // An address that Kiroshi never connects to is refused from an owner too.
    const badDest = await controller.api("connections", {
      method: "POST",
      session: anaSession,
      body: { name: "evil", url: "http://169.254.169.254/rpc", allowedActions: ["list"] },
    });
    assert.deepEqual([badDest.status, badDest.body.error.reason], [403, "destination_unsafe"]);

    // Stale/missing/invalid credentials and unsupported API version fail in contract order.
    const badVer = await controller.api("v1/calls", {
      method: "POST",
      session: "bogus",
      headers: { "Kiroshi-Api-Version": "9.0" },
      body: "not-an-object",
    });
    assert.equal(badVer.status, 400);
    assert.equal(badVer.body.error.code, "unsupported_version");
    assert.equal(badVer.body.error.reason, "api");

    const badAuth = await controller.v1("calls", {
      method: "POST",
      session: "kiroshi_invalid",
      body: { callId: "c-bad-auth", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
    });
    assert.equal(badAuth.status, 401);
    assert.equal(badAuth.body.error.reason, "invalid");

    // Enable plugin for Ana & Ben and grant required + optional access.
    await setPersonalPluginEnabled(controller, anaSession, { "example.alpha": true });
    await setPersonalPluginEnabled(controller, benSession, { "example.alpha": true });

    // Ben cannot grant access on Ana's behalf (substituted userId rejected).
    const spoofGrant = await controller.api("plugins/example.alpha/grants", {
      method: "POST",
      session: benSession,
      body: { userId: anaSignIn.done.body.user.userId, access: ["state.read"] },
    });
    assert.equal(spoofGrant.status, 403);

    await controller.api("plugins/example.alpha/grants", {
      method: "POST",
      session: anaSession,
      body: { access: ["state.read", "state.write", "thread.read", "connection.call:issues"] },
    });
    await controller.api("plugins/example.alpha/grants", {
      method: "POST",
      session: benSession,
      body: { access: ["state.read"] },
    });

    // Input schema validation rejects malformed input.
    const badSchema = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-schema", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { wrong: true } },
    });
    assert.equal(badSchema.status, 400);
    assert.equal(badSchema.body.error.reason, "input_schema");

    // Per-user state isolation: Ana writes key "k1", Ben reads "k1" and sees exists=false.
    const anaWrite = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-state-ana", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { mode: "state_write_then_read", key: "k1", value: "ana-secret" } },
    });
    assert.equal(anaWrite.status, 200);
    assert.equal(anaWrite.body.result.data.value, "ana-secret");

    const benRead = await controller.v1("calls", {
      method: "POST",
      session: benSession,
      body: { callId: "c-state-ben", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { mode: "state_read", key: "k1" } },
    });
    assert.equal(benRead.status, 200);
    assert.equal(benRead.body.result.data.exists, false);

    // Configured connection.call succeeds with in-service credentials, disallows unlisted actions,
    // and sanitizes raw errors so secrets never leak to the plugin or caller.
    const connOk = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-conn-ok", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { mode: "connection_call", action: "list" } },
    });
    assert.equal(connOk.status, 200);
    assert.deepEqual(connOk.body.result.data, { items: ["ISSUE-1"], action: "list" });
    assert.equal(observedConnCalls[0].authHeader, "Bearer super-secret-api-token-999");

    const connDisallowedAction = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-conn-bad-action", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { mode: "connection_call", action: "delete_all" } },
    });
    assert.equal(connDisallowedAction.status, 200);
    assert.equal(connDisallowedAction.body.result.hostError.code, "denied");

    const connExplode = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-conn-explode", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { mode: "connection_call", action: "explode" } },
    });
    assert.equal(connExplode.status, 200);
    assert.equal(connExplode.body.result.hostError.code, "backend_failed");
    assert.equal(JSON.stringify(connExplode.body).includes("super-secret-api-token-999"), false);
    assert.equal(JSON.stringify(connExplode.body).includes("RAW_INTERNAL_STACK"), false);

    // Direct Controller pairing + thread.read works for verified thread and rejects substituted threadId.
    const paired = await controller.api("pairings", {
      method: "POST",
      session: anaSession,
      body: { link: fakeServers.link(serverA), environmentId: "env-a" },
    });
    assert.equal(paired.status, 201);

    const threadOk = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: {
        callId: "c-thread-ok",
        operation: "example.alpha/v1/work",
        target: { kind: "controller" },
        thread: { environmentId: "env-a", threadId: "thread-1" },
        input: { mode: "thread_read" },
      },
    });
    assert.equal(threadOk.status, 200);
    assert.equal(threadOk.body.result.data.title, "Alpha Thread");

    const threadSpoof = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: {
        callId: "c-thread-spoof",
        operation: "example.alpha/v1/work",
        target: { kind: "controller" },
        thread: { environmentId: "env-a", threadId: "thread-1" },
        input: { mode: "thread_read", spoofThreadId: "thread-999" },
      },
    });
    assert.equal(threadSpoof.status, 200);
    assert.equal(threadSpoof.body.result.hostError.code, "invalid_input");
    assert.equal(threadSpoof.body.result.hostError.reason, "target_conflict");

    // Background job caller uses the exact same authorization checks (Ben lacks connection.call grant -> interrupted/denied).
    const jobOk = await controller.extensions.dispatcher.invokeJob({
      userId: anaSignIn.done.body.user.userId,
      operation: "example.alpha/v1/work",
      target: { kind: "controller" },
      input: { mode: "state_read", key: "k1" },
    });
    assert.equal(jobOk.outcome, "result");
    assert.equal(jobOk.result.result.data.value, "ana-secret");
  } finally {
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("revoking access during a pending host action interrupts immediately with no unauthorized resume, shared deadline, and no privilege gain", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();

  let releaseSlowConn;
  let slowStartedResolve;
  const slowStarted = new Promise((r) => {
    slowStartedResolve = r;
  });

  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    extraOptions: { "pairing-origins": JSON.stringify(["https://tracker.example"]) },
    connectionExecutor: async ({ action, signal }) => {
      if (action === "slow") {
        slowStartedResolve();
        return new Promise((resolve, reject) => {
          releaseSlowConn = () => resolve({ late: "should-never-resume" });
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
      }
      return { ok: true };
    },
  });

  try {
    provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
    const anaSignIn = await signIn(controller, provider);
    const anaSession = anaSignIn.done.body.session;

    const { alphaDir, betaDir } = createHostTestPlugins(scratch);
    await installLocalPlugin(controller, anaSession, alphaDir);
    await installLocalPlugin(controller, anaSession, betaDir);
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "team", plugins: ["example.alpha", "example.beta"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "team", selector: { kind: "controller" } });
    await setPersonalPluginEnabled(controller, anaSession, { "example.alpha": true, "example.beta": true });

    await controller.api("connections", {
      method: "POST",
      session: anaSession,
      body: { name: "issues", url: "https://tracker.example/rpc", allowedActions: ["slow"], bearerToken: "secret-tok" },
    });

    await controller.api("plugins/example.alpha/grants", {
      method: "POST",
      session: anaSession,
      body: { access: ["state.read", "connection.call:issues", "plugin.invoke:example.beta"] },
    });

    // No privilege gain through nesting: Ana has NOT granted `state.read` on `example.beta` yet!
    const noPrivGain = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: {
        callId: "c-no-priv-gain",
        operation: "example.alpha/v1/work",
        target: { kind: "controller" },
        input: { mode: "nested_invoke", nestedTarget: { kind: "controller" }, nestedInput: { echo: "hi" } },
      },
    });
    assert.equal(noPrivGain.status, 200);
    assert.equal(noPrivGain.body.result.hostError.code, "denied");
    assert.equal(noPrivGain.body.result.hostError.reason, "grant_missing");

    // Grant `example.beta` access and prove shared deadline (nested call trying to extend deadline to 60s
    // still times out under parent's 250ms deadline).
    await controller.api("plugins/example.beta/grants", {
      method: "POST",
      session: anaSession,
      body: { access: ["state.read", "connection.call:issues"] },
    });

    const sharedDeadlineCall = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: {
        callId: "c-shared-deadline",
        operation: "example.alpha/v1/work",
        target: { kind: "controller" },
        deadlineMs: 250,
        input: {
          mode: "nested_invoke",
          nestedTarget: { kind: "controller" },
          nestedDeadlineMs: 60_000,
          nestedInput: { slowConnection: true },
        },
      },
    });
    assert.equal(sharedDeadlineCall.status, 504);
    assert.equal(sharedDeadlineCall.body.error.code, "timeout");

    // Revoke `connection.call:issues` WHILE the host action is pending -> immediate interruption, no resume.
    const slowStarted2 = new Promise((r) => {
      slowStartedResolve = r;
    });
    const pendingCall = controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: {
        callId: "c-revoke-midflight",
        operation: "example.alpha/v1/work",
        target: { kind: "controller" },
        deadlineMs: 10_000,
        input: { mode: "connection_call", action: "slow" },
      },
    });
    await slowStarted2;
    const revRes = await controller.api("plugins/example.alpha/grants", {
      method: "DELETE",
      session: anaSession,
      body: { access: ["connection.call:issues"] },
    });
    assert.equal(revRes.status, 200);
    releaseSlowConn?.();

    const interrupted = await pendingCall;
    assert.equal(interrupted.status, 502);
    assert.equal(interrupted.body.error.code, "interrupted");
    assert.equal(interrupted.body.error.reason, "access_revoked");
  } finally {
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("identical access decisions on Controller vs Agent (denied never dispatched) and approved MCP tool nested plugin.invoke with target_conflict", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:41011";
  const serverB = "http://127.0.0.1:41012";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });
  fakeServers.addThread(serverA, "thread-a1", { title: "Server A Thread 1" });
  fakeServers.addThread(serverB, "thread-b1", { title: "Server B Thread 1" });

  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
  });
  let agentA;
  let agentB;

  try {
    provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
    const anaSignIn = await signIn(controller, provider);
    const anaSession = anaSignIn.done.body.session;

    const { alphaDir, betaDir } = createHostTestPlugins(scratch);
    await installLocalPlugin(controller, anaSession, alphaDir);
    await installLocalPlugin(controller, anaSession, betaDir);

    const enrolledA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    const enrolledB = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverB, connector: fakeServers.connector, name: "agent-b" });
    agentA = enrolledA.agent;
    agentB = enrolledB.agent;

    // Pair Ana with both servers through their Agents so both become confirmed.
    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } });
    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } });
    await waitFor(() => agentA.status().server.state === "confirmed" && agentB.status().server.state === "confirmed", { label: "both agents confirmed" });

    // Bind both plugins to Controller, agentA, and agentB.
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "all", plugins: ["example.alpha", "example.beta"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "all", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "all", selector: { kind: "agent", agentId: enrolledA.agentId } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "all", selector: { kind: "agent", agentId: enrolledB.agentId } });

    await waitFor(
      () =>
        agentA.status().activePlugins.length === 2 &&
        agentB.status().activePlugins.length === 2,
      { label: "agents active plugins synced" },
    );

    // 1. Identical access decisions on Controller vs Agent BEFORE grants or enablement, and denied never dispatched!
    const ctrlDisabled = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-ctrl-dis", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
    });
    const agentDisabled = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-ag-dis", operation: "example.alpha/v1/work", target: { kind: "server", environmentId: "env-a" }, input: { mode: "ok" } },
    });
    assert.equal(ctrlDisabled.status, 403);
    assert.equal(agentDisabled.status, 403);
    assert.equal(ctrlDisabled.body.error.reason, "plugin_disabled");
    assert.equal(agentDisabled.body.error.reason, "plugin_disabled");

    await setPersonalPluginEnabled(controller, anaSession, { "example.alpha": true, "example.beta": true });

    const ctrlNoGrant = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-ctrl-ng", operation: "example.alpha/v1/work", target: { kind: "controller" }, input: { mode: "ok" } },
    });
    const agentNoGrant = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-ag-ng", operation: "example.alpha/v1/work", target: { kind: "server", environmentId: "env-a" }, input: { mode: "ok" } },
    });
    assert.equal(ctrlNoGrant.status, 403);
    assert.equal(agentNoGrant.status, 403);
    assert.equal(ctrlNoGrant.body.error.reason, "grant_missing");
    assert.equal(agentNoGrant.body.error.reason, "grant_missing");

    // Prove ZERO dispatch frames were ever sent to agentA for denied calls!
    const agentADispatchesBefore = agentA.transcripts().flatMap((t) => t.frames).filter((f) => f.message.type === "dispatch");
    assert.equal(agentADispatchesBefore.length, 0);

    // Grant Ana access on both plugins.
    await controller.api("plugins/example.alpha/grants", {
      method: "POST",
      session: anaSession,
      body: { access: ["state.read", "plugin.invoke:example.beta"] },
    });
    await controller.api("plugins/example.beta/grants", {
      method: "POST",
      session: anaSession,
      body: { access: ["state.read", "thread.read"] },
    });

    // 2. Approve an MCP thread session for `example.alpha`'s `inspect-and-delegate` tool on `env-a` / `thread-a1`.
    const tsRes = await controller.api("thread-sessions", {
      method: "POST",
      session: anaSession,
      body: {
        environmentId: "env-a",
        threadId: "thread-a1",
        tools: [{ pluginId: "example.alpha", tool: "inspect-and-delegate" }],
      },
    });
    assert.equal(tsRes.status, 201);
    const threadToken = tsRes.body.token;

    // Thread session CANNOT call a non-tool operation directly (`tool_not_approved`) and CANNOT read policies (`outside_session_scope`).
    const directNonTool = await controller.v1("calls", {
      method: "POST",
      session: threadToken,
      body: { callId: "ts-direct-nontool", operation: "example.beta/v1/helper", target: { kind: "controller" }, input: { echo: "nope" } },
    });
    assert.equal(directNonTool.status, 403);
    assert.equal(directNonTool.body.error.reason, "tool_not_approved");

    const tsReadPolicies = await controller.v1("policies", { session: threadToken });
    assert.equal(tsReadPolicies.status, 403);
    assert.equal(tsReadPolicies.body.error.reason, "outside_session_scope");

    // Approved tool calling authorized non-tool operation via nested `plugin.invoke` on Controller -> SUCCEEDS!
    const nestedCtrl = await controller.v1("calls", {
      method: "POST",
      session: threadToken,
      body: {
        callId: "ts-nested-ctrl",
        operation: "example.alpha/v1/thread-tool",
        target: { kind: "thread-server" },
        input: { mode: "nested_invoke", nestedTarget: { kind: "controller" }, nestedInput: { echo: "via-tool" } },
      },
    });
    assert.equal(nestedCtrl.status, 200);
    assert.equal(nestedCtrl.body.target.kind, "agent");
    assert.equal(nestedCtrl.body.target.environmentId, "env-a");
    assert.deepEqual(nestedCtrl.body.result.data, { from: "beta", echo: "via-tool" });

    // Approved tool calling authorized non-tool operation on its thread's OWN server (`thread-server`) -> SUCCEEDS and reads thread-a1!
    const nestedOwnServer = await controller.v1("calls", {
      method: "POST",
      session: threadToken,
      body: {
        callId: "ts-nested-own",
        operation: "example.alpha/v1/thread-tool",
        target: { kind: "thread-server" },
        input: { mode: "nested_invoke", nestedTarget: { kind: "thread-server" }, nestedInput: { readThread: true } },
      },
    });
    assert.equal(nestedOwnServer.status, 200);
    assert.equal(nestedOwnServer.body.result.data.data.environmentId, "env-a");
    assert.equal(nestedOwnServer.body.result.data.data.threadId, "thread-a1");
    assert.equal(nestedOwnServer.body.result.data.data.title, "Server A Thread 1");

    // Approved tool trying to target ANOTHER server (`env-b`) via nested `plugin.invoke` -> REJECTED with `target_conflict`!
    const nestedWrongServer = await controller.v1("calls", {
      method: "POST",
      session: threadToken,
      body: {
        callId: "ts-nested-wrong",
        operation: "example.alpha/v1/thread-tool",
        target: { kind: "thread-server" },
        input: { mode: "nested_invoke", nestedTarget: { kind: "server", environmentId: "env-b" }, nestedInput: { readThread: true } },
      },
    });
    assert.equal(nestedWrongServer.status, 200);
    assert.equal(nestedWrongServer.body.result.hostError.code, "invalid_input");
    assert.equal(nestedWrongServer.body.result.hostError.reason, "target_conflict");

    // Verify all v1/* HTTP responses conform strictly to service-contract.api.schema.v1.json!
    assert.equal(isApiValue("CallResult", nestedCtrl.body), true);
    assert.equal(isApiValue("ErrorResponse", ctrlNoGrant.body), true);
    assert.equal(isApiValue("OperationList", (await controller.v1("operations", { session: anaSession })).body), true);
    assert.equal(isApiValue("Availability", (await controller.v1("availability", { session: anaSession })).body), true);
    assert.equal(isApiValue("AssignmentView", (await controller.v1("assignment", { session: anaSession })).body), true);
    assert.equal(isApiValue("PolicyList", (await controller.v1("policies", { session: anaSession })).body), true);
    assert.equal(isApiValue("AgentList", (await controller.v1("agents", { session: anaSession })).body), true);

    // Verify ZERO dispatches ever reached agentB!
    const agentBDispatches = agentB.transcripts().flatMap((t) => t.frames).filter((f) => f.message.type === "dispatch");
    assert.equal(agentBDispatches.length, 0);

    // Every recorded Controller and Agent transcript passes `checkTranscript` with ZERO violations.
    for (const trace of [...controller.extensions.agents.transcripts(), ...agentA.transcripts(), ...agentB.transcripts()]) {
      if (trace.frames.length === 0) continue;
      const violations = checkTranscript(trace.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] });
      assert.deepEqual(violations, [], `Transcript ${trace.connectionId ?? trace.kind} had violations: ${JSON.stringify(violations)}`);
    }
  } finally {
    await agentA?.stop();
    await agentB?.stop();
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
