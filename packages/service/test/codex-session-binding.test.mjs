// Focused integration tests for Task 21: Codex tool binding to approved thread sessions,
// local stdio MCP adapter, keychain storage, approval/denial/renewal/resume flows, concurrent
// simultaneous threads with overlapping IDs across environments & users, scope substitution
// (`target_conflict`), expiry/revocation, Controller-only discovery without availability/assignment
// reads, and nested `plugin.invoke` to authorized non-tool operations within shared deadline.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import {
  createCodexStdioAdapter,
  createFileKeychain,
  formatMcpToolName,
} from "../src/mcp/index.mjs";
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
  return mkdtempSync(join(tmpdir(), "kiroshi-codex-binding-"));
}

function sendStdioRpc(inStream, outStream, payload) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        outStream.off("data", onData);
        try {
          resolve(JSON.parse(buf.slice(0, nl)));
        } catch (err) {
          reject(err);
        }
      }
    };
    outStream.on("data", onData);
    inStream.write(`${JSON.stringify(payload)}\n`);
  });
}

function createCodexPlugins(scratch) {
  // Primary tool plugin: declares a thread-server tool that reads its verified thread and can
  // delegate to a non-tool operation (`example.helper/v1/internal-step`) via `plugin.invoke`.
  const codexDir = writePluginPackage(
    join(scratch, "pkg-codex-tool"),
    {
      name: "@example/codex-tool",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.codex",
        hostApi: "^1.0.0",
        access: {
          required: ["state.read"],
          optional: ["thread.read", "plugin.invoke:example.helper"],
        },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.codex/v1/inspect-thread",
              input: {
                type: "object",
                properties: {
                  mode: { type: "string", enum: ["read", "delegate"] },
                  delegateTarget: { type: "object" },
                  delegateDelayMs: { type: "integer" },
                },
                required: ["mode"],
                additionalProperties: false,
              },
              result: { type: "object" },
              access: ["state.read", "thread.read"],
              thread: "required",
              tool: { name: "inspect-thread", target: "thread-server" },
            },
            {
              name: "example.codex/v1/ctrl-ping",
              input: { type: "object", properties: {}, additionalProperties: false },
              result: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
              access: ["state.read"],
              thread: "none",
              tool: { name: "ctrl-ping", target: "controller" },
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `
let mode = "read";
export function invoke(msg) {
  if (msg.operation === "example.codex/v1/ctrl-ping") {
    return [0, { ok: true }];
  }
  const inp = msg.input || {};
  mode = inp.mode || "read";
  if (mode === "delegate") {
    return [1, {
      operation: "plugin.invoke",
      input: {
        operation: "example.helper/v1/internal-step",
        target: inp.delegateTarget || { kind: "thread-server" },
        input: { readThread: true, slow: Boolean(inp.delegateDelayMs) },
        ...(inp.delegateDelayMs ? { deadlineMs: inp.delegateDelayMs } : {}),
      },
    }];
  }
  return [1, { operation: "thread.read", input: {} }];
}
export function resume(outcome) {
  if (outcome && outcome.error) return [0, { hostError: outcome.error }];
  if (mode === "delegate") return [0, { delegated: outcome.result }];
  return [0, { threadId: outcome.result?.threadId || "", title: outcome.result?.title || "" }];
}
`,
    },
  );

  // Helper plugin: exposes ONLY a non-tool operation (never registered as an MCP tool) that reads
  // thread state or triggers a slow connection call to test shared deadline enforcement.
  const helperDir = writePluginPackage(
    join(scratch, "pkg-codex-helper"),
    {
      name: "@example/codex-helper",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.helper",
        hostApi: "^1.0.0",
        access: {
          required: ["state.read"],
          optional: ["thread.read", "connection.call:slow-api"],
        },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.helper/v1/internal-step",
              input: {
                type: "object",
                properties: {
                  readThread: { type: "boolean" },
                  slow: { type: "boolean" },
                },
                additionalProperties: false,
              },
              result: { type: "object" },
              access: ["state.read", "thread.read"],
              thread: "none",
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `
export function invoke(msg) {
  const inp = msg.input || {};
  if (inp.slow) {
    return [1, { operation: "connection.call", input: { connection: "slow-api", action: "wait", payload: {} } }];
  }
  return [1, { operation: "thread.read", input: {} }];
}
export function resume(outcome) {
  if (outcome && outcome.error) return [0, { helperError: outcome.error }];
  return [0, { fromHelper: true, threadId: outcome.result?.threadId || "", title: outcome.result?.title || "" }];
}
`,
    },
  );

  return { codexDir, helperDir };
}

test("Codex stdio adapter registration, keychain storage, approval/denial/renewal, concurrent overlapping threads, resume, substitution, and nested plugin.invoke", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:43001";
  const serverB = "http://127.0.0.1:43002";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });
  // Intentionally use the EXACT SAME overlapping threadId on both servers!
  fakeServers.addThread(serverA, "thread-overlap", { title: "Env-A Overlap Thread" });
  fakeServers.addThread(serverB, "thread-overlap", { title: "Env-B Overlap Thread" });
  fakeServers.addThread(serverA, "thread-other", { title: "Env-A Other Thread" });

  let releaseSlowCall = null;
  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    extraOptions: { "pairing-origins": JSON.stringify(["https://slow.example"]) },
    connectionExecutor: async ({ signal }) =>
      new Promise((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        signal?.addEventListener("abort", onAbort, { once: true });
        releaseSlowCall = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve({ done: true });
        };
      }),
  });

  let agentA = null;
  let agentB = null;
  try {
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;

    provider.setUser({ sub: "user-2", name: "Ben User", email: "ben@example.com" });
    const benSession = (await signIn(controller, provider)).done.body.session;

    agentA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    agentB = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverB, connector: fakeServers.connector, name: "agent-b" });

    // Ana pairs both Server A and Server B; Ben pairs Server B.
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: benSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } })).status, 201);

    // Configure slow external connection for shared-deadline test.
    assert.equal(
      (await controller.api("connections", { method: "POST", session: anaSession, body: { name: "slow-api", url: "https://slow.example/wait", allowedActions: ["wait"] } })).status,
      201,
    );

    // Install and bind `example.codex` and `example.helper` to Controller, Agent A, and Agent B.
    const { codexDir, helperDir } = createCodexPlugins(scratch);
    await installLocalPlugin(controller, anaSession, codexDir);
    await installLocalPlugin(controller, anaSession, helperDir);

    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "codex-all", plugins: ["example.codex", "example.helper"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "codex-all", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "codex-all", selector: { kind: "agent", agentId: agentA.agentId } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "codex-all", selector: { kind: "agent", agentId: agentB.agentId } });

    await waitFor(async () => {
      const assign = await controller.v1("assignment", { session: anaSession });
      const activeA = assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentA.agentId)?.plugins.filter((p) => p.status === "active").length;
      const activeB = assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentB.agentId)?.plugins.filter((p) => p.status === "active").length;
      return activeA === 2 && activeB === 2;
    }, { label: "codex + helper active on both agents" });

    for (const session of [anaSession, benSession]) {
      await setPersonalPluginEnabled(controller, session, { "example.codex": true, "example.helper": true });
      assert.equal((await controller.api("plugins/example.codex/grants", { method: "POST", session, body: { access: ["state.read", "thread.read", "plugin.invoke:example.helper"] } })).status, 200);
      assert.equal((await controller.api("plugins/example.helper/grants", { method: "POST", session, body: { access: ["state.read", "thread.read", "connection.call:slow-api"] } })).status, 200);
    }

    // 1. Register local stdio adapters bound to exact `(userId, environmentId)` and store credentials in mode-0600 keychain.
    const regAnaA = await controller.api("adapters", { method: "POST", session: anaSession, body: { name: "codex-env-a", environmentId: "env-a" } });
    assert.equal(regAnaA.status, 201);
    assert.ok(regAnaA.body.token.startsWith("kadapter_"));

    const regAnaB = await controller.api("adapters", { method: "POST", session: anaSession, body: { name: "codex-env-b", environmentId: "env-b" } });
    assert.equal(regAnaB.status, 201);

    const regBenB = await controller.api("adapters", { method: "POST", session: benSession, body: { name: "ben-codex-b", environmentId: "env-b" } });
    assert.equal(regBenB.status, 201);

    // Registration without a pairing is denied (`no_pairing`).
    const regBenA = await controller.api("adapters", { method: "POST", session: benSession, body: { name: "ben-no-pair", environmentId: "env-a" } });
    assert.equal(regBenA.status, 403);
    assert.equal(regBenA.body.error.reason, "no_pairing");

    // Registration token alone CANNOT call operations or renew a session!
    const regAsApi = await controller.v1("operations", { session: regAnaA.body.token });
    assert.equal(regAsApi.status, 401);
    const regAsRenew = await controller.api("thread-sessions/renew", { method: "POST", session: regAnaA.body.token, body: {} });
    assert.equal(regAsRenew.status, 401);

    // Keychain storage with strict 0600 permissions.
    const keychainPath = join(scratch, "keychain", "creds.json");
    const keychain = createFileKeychain(keychainPath);

    // Track every HTTP path requested by the stdio adapter to prove it NEVER reads /v1/availability or /v1/assignment.
    const adapterRequestedPaths = [];
    const spyingFetch = (url, init) => {
      adapterRequestedPaths.push(new URL(String(url)).pathname);
      return fetch(url, init);
    };

    const adapterAnaA = createCodexStdioAdapter({
      controllerOrigin: controller.origin,
      adapterId: regAnaA.body.adapterId,
      keychain,
      threadId: "thread-overlap",
      fetchImpl: spyingFetch,
    });
    await adapterAnaA.saveRegistrationToken(regAnaA.body.token);
    assert.equal(statSync(keychainPath).mode & 0o777, 0o600);

    // 2. Conflicting environmentId in adapter request is rejected (`target_conflict`).
    const badEnvReq = await adapterAnaA.requestApproval({
      environmentId: "env-b",
      tools: [{ pluginId: "example.codex", tool: "inspect-thread" }],
    });
    assert.equal(badEnvReq.status, 400);
    assert.equal(badEnvReq.body.error.code, "invalid_input");
    assert.equal(badEnvReq.body.error.reason, "target_conflict");

    // 3. Denial flow: adapter requests session, user sees exact details and denies -> no token minted.
    const denyReq = await adapterAnaA.requestApproval({
      tools: [{ pluginId: "example.codex", tool: "inspect-thread" }],
      ttlMs: 60_000,
    });
    assert.equal(denyReq.status, 201);
    const pendingList = await controller.api("thread-sessions/requests", { session: anaSession });
    const shown = pendingList.body.requests.find((r) => r.requestId === denyReq.body.requestId);
    assert.equal(shown.adapterName, "codex-env-a");
    assert.equal(shown.environmentId, "env-a");
    assert.equal(shown.threadId, "thread-overlap");
    assert.deepEqual(shown.requestedTools, [{ pluginId: "example.codex", tool: "inspect-thread" }]);
    assert.ok(typeof shown.proposedExpiresAt === "string");

    // Another user (Ben) CANNOT approve or deny Ana's pending request!
    const benApproveAttempt = await controller.api(`thread-sessions/requests/${denyReq.body.requestId}/approve`, { method: "POST", session: benSession, body: {} });
    assert.equal(benApproveAttempt.status, 403);
    assert.equal(benApproveAttempt.body.error.reason, "not_owner");

    assert.equal((await controller.api(`thread-sessions/requests/${denyReq.body.requestId}/deny`, { method: "POST", session: anaSession })).status, 200);
    const deniedClaim = await adapterAnaA.claimApproval(denyReq.body.requestId);
    assert.equal(deniedClaim.status, 200);
    assert.equal(deniedClaim.body.status, "denied");
    assert.equal(deniedClaim.body.token, undefined);
    assert.equal(adapterAnaA.getSession(), null);

    // 4. Approval + Claim + Live Stdio JSON-RPC 2.0 discovery & execution (zero availability/assignment reads!).
    const approveReqA = await adapterAnaA.requestApproval({
      tools: [{ pluginId: "example.codex", tool: "inspect-thread" }],
      ttlMs: 30_000,
    });
    assert.equal(approveReqA.status, 201);
    const approvedA = await controller.api(`thread-sessions/requests/${approveReqA.body.requestId}/approve`, {
      method: "POST",
      session: anaSession,
      body: { ttlMs: 30_000 },
    });
    assert.equal(approvedA.status, 200);
    const claimedA = await adapterAnaA.claimApproval(approveReqA.body.requestId);
    assert.equal(claimedA.status, 200);
    assert.equal(claimedA.body.status, "approved");
    assert.ok(claimedA.body.token.startsWith("kthread_"));

    // Claiming a second time is refused (single-use pickup).
    const replayClaim = await adapterAnaA.claimApproval(approveReqA.body.requestId);
    assert.equal(replayClaim.status, 409);

    // Prove directly that the real `kthread_` token CANNOT read availability or assignment (`outside_session_scope`).
    const realTokenA = claimedA.body.token;
    assert.equal((await controller.v1("availability", { session: realTokenA })).status, 403);
    assert.equal((await controller.v1("assignment", { session: realTokenA })).status, 403);

    // Pipe live newline-delimited MCP stdio JSON-RPC messages through the adapter.
    const inA = new PassThrough();
    const outA = new PassThrough();
    const stdioA = adapterAnaA.attachStdio(inA, outA);
    try {
      const initReply = await sendStdioRpc(inA, outA, { jsonrpc: "2.0", id: 1, method: "initialize" });
      assert.equal(initReply.result.serverInfo.name, "kiroshi-codex-stdio-adapter");

      adapterRequestedPaths.length = 0;
      const listReply = await sendStdioRpc(inA, outA, { jsonrpc: "2.0", id: 2, method: "tools/list" });
      assert.deepEqual(listReply.result.tools.map((t) => t.name), [formatMcpToolName("example.codex", "inspect-thread")]);
      // Verify adapter ONLY called `/api/v1/operations` — NEVER availability or assignment!
      assert.deepEqual(adapterRequestedPaths, ["/api/v1/operations"]);

      // Call the approved tool through stdio; model arguments carry NO credentials or target.
      const callReply = await sendStdioRpc(inA, outA, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: formatMcpToolName("example.codex", "inspect-thread"), arguments: { mode: "read" } },
      });
      assert.equal(callReply.result.isError, false);
      assert.equal(callReply.result.structuredContent.target.environmentId, "env-a");
      assert.deepEqual(callReply.result.structuredContent.result, { threadId: "thread-overlap", title: "Env-A Overlap Thread" });

      // Calling an unapproved tool (`ctrl-ping`) is rejected (`tool_not_approved`).
      const unapprovedReply = await sendStdioRpc(inA, outA, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: formatMcpToolName("example.codex", "ctrl-ping"), arguments: {} },
      });
      assert.equal(unapprovedReply.result.isError, true);
      assert.equal(unapprovedReply.result.structuredContent.error.code, "denied");
      assert.equal(unapprovedReply.result.structuredContent.error.reason, "tool_not_approved");

      // 5. Approved Codex tool delegates via nested `plugin.invoke` to an authorized NON-tool op
      //    (`example.helper/v1/internal-step`) within the same thread scope and shared deadline!
      const delegateOk = await sendStdioRpc(inA, outA, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: formatMcpToolName("example.codex", "inspect-thread"),
          arguments: { mode: "delegate", delegateTarget: { kind: "thread-server" } },
        },
      });
      assert.equal(delegateOk.result.isError, false);
      assert.deepEqual(delegateOk.result.structuredContent.result.delegated, {
        fromHelper: true,
        threadId: "thread-overlap",
        title: "Env-A Overlap Thread",
      });

      // Nested `plugin.invoke` trying to substitute another environment (`env-b`) is rejected with `target_conflict`!
      const delegateWrongEnv = await sendStdioRpc(inA, outA, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: formatMcpToolName("example.codex", "inspect-thread"),
          arguments: { mode: "delegate", delegateTarget: { kind: "server", environmentId: "env-b" } },
        },
      });
      assert.equal(delegateWrongEnv.result.isError, false);
      assert.equal(delegateWrongEnv.result.structuredContent.result.hostError.code, "invalid_input");
      assert.equal(delegateWrongEnv.result.structuredContent.result.hostError.reason, "target_conflict");

      // Nested `plugin.invoke` shares the remaining deadline (times out cleanly without hanging).
      const delegateTimeout = await sendStdioRpc(inA, outA, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: formatMcpToolName("example.codex", "inspect-thread"),
          arguments: { mode: "delegate", delegateTarget: { kind: "controller" }, delegateDelayMs: 120 },
        },
      });
      assert.equal(delegateTimeout.result.isError, false);
      assert.equal(delegateTimeout.result.structuredContent.result.hostError.code, "timeout");
      releaseSlowCall?.();
    } finally {
      stdioA.close();
    }

    // 6. Concurrent simultaneous threads with IDENTICAL overlapping thread IDs across env-a and env-b
    //    AND across Ana and Ben preserve completely distinct thread contexts!
    const adapterAnaB = createCodexStdioAdapter({ controllerOrigin: controller.origin, adapterId: regAnaB.body.adapterId, keychain, threadId: "thread-overlap" });
    await adapterAnaB.saveRegistrationToken(regAnaB.body.token);
    const reqAnaB = await adapterAnaB.requestApproval({ tools: [{ pluginId: "example.codex", tool: "inspect-thread" }], ttlMs: 30_000 });
    await controller.api(`thread-sessions/requests/${reqAnaB.body.requestId}/approve`, { method: "POST", session: anaSession, body: {} });
    await adapterAnaB.claimApproval(reqAnaB.body.requestId);

    const adapterBenB = createCodexStdioAdapter({ controllerOrigin: controller.origin, adapterId: regBenB.body.adapterId, keychain, threadId: "thread-overlap" });
    await adapterBenB.saveRegistrationToken(regBenB.body.token);
    const reqBenB = await adapterBenB.requestApproval({ tools: [{ pluginId: "example.codex", tool: "inspect-thread" }], ttlMs: 30_000 });
    await controller.api(`thread-sessions/requests/${reqBenB.body.requestId}/approve`, { method: "POST", session: benSession, body: {} });
    await adapterBenB.claimApproval(reqBenB.body.requestId);

    const [resAnaA, resAnaB, resBenB] = await Promise.all([
      adapterAnaA.handleMessage({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: formatMcpToolName("example.codex", "inspect-thread"), arguments: { mode: "read" } } }),
      adapterAnaB.handleMessage({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: formatMcpToolName("example.codex", "inspect-thread"), arguments: { mode: "read" } } }),
      adapterBenB.handleMessage({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: formatMcpToolName("example.codex", "inspect-thread"), arguments: { mode: "read" } } }),
    ]);
    assert.equal(resAnaA.result.structuredContent.target.environmentId, "env-a");
    assert.equal(resAnaA.result.structuredContent.result.title, "Env-A Overlap Thread");
    assert.equal(resAnaB.result.structuredContent.target.environmentId, "env-b");
    assert.equal(resAnaB.result.structuredContent.result.title, "Env-B Overlap Thread");
    assert.equal(resBenB.result.structuredContent.target.environmentId, "env-b");
    assert.equal(resBenB.result.structuredContent.result.title, "Env-B Overlap Thread");

    // 7. Resumed session reloads exact bound credential from keychain; switching visible thread refuses reuse!
    const resumedAnaA = createCodexStdioAdapter({ controllerOrigin: controller.origin, adapterId: regAnaA.body.adapterId, keychain, threadId: "thread-overlap" });
    assert.ok(await resumedAnaA.loadSession());
    const resumedCall = await resumedAnaA.handleMessage({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: formatMcpToolName("example.codex", "inspect-thread"), arguments: { mode: "read" } },
    });
    assert.equal(resumedCall.result.isError, false);
    assert.equal(resumedCall.result.structuredContent.result.title, "Env-A Overlap Thread");

    // Switch visible thread -> old credential cannot be used for `thread-other`, requires fresh approval!
    resumedAnaA.setThreadId("thread-other");
    const switchedCall = await resumedAnaA.handleMessage({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: formatMcpToolName("example.codex", "inspect-thread"), arguments: { mode: "read" } },
    });
    assert.equal(switchedCall.result.isError, true);
    assert.equal(switchedCall.result.structuredContent.error.code, "unauthenticated");

    // 8. Renewal rotates token, keeps scope identical, NEVER extends `approvedExpiresAt`, and rejects scope change!
    const beforeRenew = adapterAnaA.getSession();
    const badScopeRenew = await adapterAnaA.renewSession({
      thread: { environmentId: "env-b", threadId: "thread-overlap" },
    });
    assert.equal(badScopeRenew.status, 400);
    assert.equal(badScopeRenew.body.error.reason, "target_conflict");

    const badToolsRenew = await adapterAnaA.renewSession({
      tools: [
        { pluginId: "example.codex", tool: "inspect-thread" },
        { pluginId: "example.codex", tool: "ctrl-ping" },
      ],
    });
    assert.equal(badToolsRenew.status, 403);
    assert.equal(badToolsRenew.body.error.reason, "outside_session_scope");

    // Request a huge ttlMs on renewal — Controller MUST cap expiresAt at original `approvedExpiresAt`!
    const renewed = await adapterAnaA.renewSession({ ttlMs: 10 * 60 * 60 * 1000 });
    assert.equal(renewed.status, 200);
    assert.notEqual(renewed.body.token, beforeRenew.token);
    assert.equal(renewed.body.approvedExpiresAt, beforeRenew.approvedExpiresAt);
    assert.ok(Date.parse(renewed.body.expiresAt) <= Date.parse(beforeRenew.approvedExpiresAt));

    // Old rotated token is now revoked; new renewed token works.
    const oldTokenCheck = await controller.v1("operations", { session: beforeRenew.token });
    assert.equal(oldTokenCheck.status, 401);
    assert.equal(oldTokenCheck.body.error.reason, "revoked");

    // 9. Substituted thread/environment on HTTP API with thread session fails with `target_conflict`.
    const substThread = await controller.v1("calls", {
      method: "POST",
      session: renewed.body.token,
      body: {
        callId: "subst-thread",
        operation: "example.codex/v1/inspect-thread",
        target: { kind: "thread-server" },
        thread: { environmentId: "env-a", threadId: "thread-other" },
        input: { mode: "read" },
      },
    });
    assert.equal(substThread.status, 400);
    assert.equal(substThread.body.error.code, "invalid_input");
    assert.equal(substThread.body.error.reason, "target_conflict");

    // 10. Revoking the thread session stops calls and blocks renewal immediately.
    assert.equal((await controller.api(`thread-sessions/${renewed.body.sessionId}`, { method: "DELETE", session: anaSession })).status, 200);
    const afterRevokeCall = await adapterAnaA.handleMessage({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: formatMcpToolName("example.codex", "inspect-thread"), arguments: { mode: "read" } },
    });
    assert.equal(afterRevokeCall.result.isError, true);
    assert.equal(afterRevokeCall.result.structuredContent.error.code, "unauthenticated");
    assert.equal(afterRevokeCall.result.structuredContent.error.reason, "revoked");

    const afterRevokeRenew = await adapterAnaA.renewSession({ ttlMs: 10_000 });
    assert.equal(afterRevokeRenew.status, 401);
    assert.equal(afterRevokeRenew.body.error.reason, "revoked");

    // 11. Short-lived expired session fails with `unauthenticated` (`expired`) and cannot be renewed.
    const shortRes = await controller.api("thread-sessions", {
      method: "POST",
      session: anaSession,
      body: {
        environmentId: "env-a",
        threadId: "thread-other",
        tools: [{ pluginId: "example.codex", tool: "inspect-thread" }],
        ttlMs: 1_000,
      },
    });
    assert.equal(shortRes.status, 201);
    await new Promise((r) => setTimeout(r, 1_050));
    const expiredCall = await controller.v1("calls", {
      method: "POST",
      session: shortRes.body.token,
      body: { callId: "expired-1", operation: "example.codex/v1/inspect-thread", target: { kind: "thread-server" }, input: { mode: "read" } },
    });
    assert.equal(expiredCall.status, 401);
    assert.equal(expiredCall.body.error.reason, "expired");
    const expiredRenew = await controller.api("thread-sessions/renew", { method: "POST", session: shortRes.body.token, body: {} });
    assert.equal(expiredRenew.status, 401);
    assert.equal(expiredRenew.body.error.reason, "expired");
  } finally {
    releaseSlowCall?.();
    await agentA?.agent?.stop().catch(() => {});
    await agentB?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
