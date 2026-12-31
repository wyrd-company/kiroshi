// Focused regression tests for Slice 5 Round 1 review findings on MCP, Keychain, Codex auth,
// stdio cancellation, pairing-gated thread-required Controller tools, and CLI subprocess approval:
// - Finding 2 (P0): macOS `security -i` receives secrets on stdin, NEVER in argv or diagnostics
// - Finding 8 (P1): shipped `kiroshi-service mcp-adapter` CLI subprocess setup -> fresh approval -> stdio call -> renewal
// - Finding 9 (P1): Linux `secret-tool` detection succeeds even when `--version` exits 2
// - Finding 10 (P1): default approval honors displayed absolute `proposedExpiresAt` and rejects elapsed proposals
// - Finding 11 (P1): deleting pairing hides & denies thread-required tools on BOTH Controller and Agent targets
// - Finding 12 (P1): `notifications/cancelled` terminates in-flight HTTP MCP & stdio calls with caller isolation
// - Finding 14 (P1): MCP tool descriptors always have object-root `inputSchema` (scalar tools rejected at manifest)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  createCodexStdioAdapter,
  createMemoryKeychain,
  createOsKeychain,
  formatMcpToolName,
  MCP_PATH,
  toMcpToolDescriptor,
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
import { isolatedCliEnv } from "./support/cli-env.mjs";

const CLI_BIN = resolve(fileURLToPath(new URL("../bin/kiroshi-service.mjs", import.meta.url)));

function makeScratch() {
  return mkdtempSync(join(tmpdir(), "kiroshi-r1-mcp-"));
}

async function mcpPost(origin, token, body) {
  const res = await fetch(new URL(MCP_PATH, origin), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "t3code://app",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 202 ? null : await res.json().catch(() => null) };
}

test("Finding 2 (P0) & Finding 9 (P1): macOS security passes secrets via stdin (-i) never argv, and Linux secret-tool works when --version exits 2", async () => {
  const SECRET = "kadapter_TOP_SECRET_MARKER_12345";

  // 1. macOS `security -i` path: secret must NEVER appear in argv or error diagnostics, MUST appear on stdin!
  const macCalls = [];
  const macStore = new Map();
  const macKeychain = createOsKeychain({
    platform: "darwin",
    exec(cmd, args, opts) {
      macCalls.push({ cmd, args: [...args], input: opts?.input ?? "" });
      if (args[0] === "-h") return { status: 0, stdout: "usage", stderr: "" };
      if (args[0] === "-i") {
        const line = String(opts?.input ?? "");
        const m = /-a "([^"]+)" -w "([^"]+)"/u.exec(line);
        if (m) macStore.set(m[1], m[2]);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "find-generic-password") {
        const account = args[args.indexOf("-a") + 1];
        return macStore.has(account) ? { status: 0, stdout: `${macStore.get(account)}\n`, stderr: "" } : { status: 44, stdout: "", stderr: "" };
      }
      if (args[0] === "delete-generic-password") {
        const account = args[args.indexOf("-a") + 1];
        return macStore.delete(account) ? { status: 0, stdout: "", stderr: "" } : { status: 44, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    },
  });

  assert.equal(macKeychain.kind, "macos-keychain");
  await macKeychain.set("adapter:a1", SECRET);
  for (const call of macCalls) {
    assert.ok(!call.args.some((arg) => String(arg).includes(SECRET)), "Secret MUST NEVER appear in macOS security argv");
  }
  const setCall = macCalls.find((c) => c.args[0] === "-i");
  assert.ok(setCall, "macOS set must invoke security -i");
  assert.ok(setCall.input.includes(SECRET), "macOS set must pass secret via stdin");
  assert.equal(await macKeychain.get("adapter:a1"), SECRET);
  assert.equal(await macKeychain.delete("adapter:a1"), true);
  assert.equal(await macKeychain.get("adapter:a1"), null);

  // Failure diagnostics must never leak the secret.
  const failingMac = createOsKeychain({
    platform: "darwin",
    exec(_cmd, args) {
      return args[0] === "-h" ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: "denied" };
    },
  });
  await assert.rejects(
    () => failingMac.set("adapter:a2", SECRET),
    (err) => !String(err.message).includes(SECRET),
  );

  // 2. Linux `secret-tool` path: `--version` exits 2 (real GNOME secret-tool behavior!), `lookup` exits 1 when absent -> MUST succeed!
  const linuxCalls = [];
  const linuxStore = new Map();
  const linuxKeychain = createOsKeychain({
    platform: "linux",
    exec(cmd, args, opts) {
      linuxCalls.push({ cmd, args: [...args], input: opts?.input ?? "" });
      if (args[0] === "--version") return { status: 2, stdout: "", stderr: "unknown option" };
      if (args[0] === "lookup") {
        const acct = args[args.indexOf("account") + 1];
        return linuxStore.has(acct) ? { status: 0, stdout: linuxStore.get(acct), stderr: "" } : { status: 1, stdout: "", stderr: "" };
      }
      if (args[0] === "store") {
        const acct = args[args.indexOf("account") + 1];
        linuxStore.set(acct, String(opts?.input ?? ""));
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "clear") {
        const acct = args[args.indexOf("account") + 1];
        return linuxStore.delete(acct) ? { status: 0, stdout: "", stderr: "" } : { status: 1, stdout: "", stderr: "" };
      }
      return { status: 2, stdout: "", stderr: "" };
    },
  });

  assert.equal(linuxKeychain.kind, "linux-secret-service");
  assert.ok(!linuxCalls.some((c) => c.args.includes("--version")), "Linux detection must not rely on unsupported --version");
  await linuxKeychain.set("adapter:l1", SECRET);
  for (const call of linuxCalls) {
    assert.ok(!call.args.some((arg) => String(arg).includes(SECRET)), "Secret MUST NEVER appear in secret-tool argv");
  }
  assert.equal(await linuxKeychain.get("adapter:l1"), SECRET);
  assert.equal(await linuxKeychain.delete("adapter:l1"), true);

  // Missing binary (`ENOENT`) throws cleanly when no fallbackFile is provided.
  assert.throws(
    () =>
      createOsKeychain({
        platform: "linux",
        exec() {
          return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("not found"), { code: "ENOENT" }) };
        },
      }),
    /No OS keychain tool/,
  );
});

test("Findings 10, 11, 12, 14: absolute approval expiry, pairing-gated thread-required Controller tools, notifications/cancelled isolation, and MCP object schema", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:46001";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.addThread(serverA, "thread-1", { title: "Thread One" });

  let nowMs = Date.now();
  const clock = () => nowMs;

  const heldCalls = [];
  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    clock,
    jobOptions: { tickIntervalMs: 0 },
    extraOptions: { "pairing-origins": JSON.stringify(["https://cancel.example"]) },
    connectionExecutor: async ({ payload, signal }) =>
      new Promise((resolve, reject) => {
        const entry = { tag: payload?.tag, resolve, aborted: false };
        heldCalls.push(entry);
        signal?.addEventListener(
          "abort",
          () => {
            entry.aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
      }),
  });

  let agentA = null;
  try {
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;
    provider.setUser({ sub: "user-2", name: "Ben User", email: "ben@example.com" });
    const benSession = (await signIn(controller, provider)).done.body.session;

    agentA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);
    assert.equal(
      (await controller.api("connections", { method: "POST", session: anaSession, body: { name: "cancel-dep", url: "https://cancel.example/hold", allowedActions: ["hold"] } })).status,
      201,
    );

    // Finding 14: `toMcpToolDescriptor` rejects scalar input schemas, and staging a scalar MCP tool fails manifest validation.
    assert.throws(() => toMcpToolDescriptor({ name: "x/v1/bad", pluginId: "x", version: "1.0.0", input: { type: "string" }, result: { type: "object" }, access: [], thread: "none", tool: { name: "bad", target: "controller" } }), /type: "object"/);

    const scalarPkg = writePluginPackage(
      join(scratch, "pkg-scalar"),
      {
        name: "@example/scalar-tool",
        version: "1.0.0",
        type: "module",
        kiroshi: {
          pluginId: "example.scalar",
          hostApi: "^1.0.0",
          access: { required: [], optional: [] },
          backend: {
            runtime: "javascript",
            module: "backend.mjs",
            backendContract: "1.0",
            operations: [
              { name: "example.scalar/v1/bad", input: { type: "string" }, result: { type: "object" }, access: [], thread: "none", tool: { name: "bad", target: "controller" } },
            ],
          },
        },
      },
      { "backend.mjs": "export function invoke() { return [0, {}]; } export function resume() { return [0, {}]; }" },
    );
    const stageScalar = await controller.api("plugins/stage", { method: "POST", session: anaSession, body: { kind: "local", directory: scalarPkg } });
    assert.equal(stageScalar.status, 422);

    // Install valid plugin with holdable controller tool + thread-required controller tool + thread-server tool.
    const pkgDir = writePluginPackage(
      join(scratch, "pkg-r1"),
      {
        name: "@example/r1",
        version: "1.0.0",
        type: "module",
        kiroshi: {
          pluginId: "example.r1",
          hostApi: "^1.0.0",
          access: { required: ["state.read"], optional: ["state.write", "thread.read", "connection.call:cancel-dep"] },
          backend: {
            runtime: "javascript",
            module: "backend.mjs",
            backendContract: "1.0",
            operations: [
              {
                name: "example.r1/v1/hold-op",
                input: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"], additionalProperties: false },
                result: { type: "object", properties: { written: { type: "boolean" } }, required: ["written"], additionalProperties: false },
                access: ["state.read", "state.write", "connection.call:cancel-dep"],
                thread: "none",
                tool: { name: "hold-op", target: "controller" },
              },
              {
                name: "example.r1/v1/ctrl-thread",
                input: { type: "object", properties: {}, additionalProperties: false },
                result: { type: "object", additionalProperties: true },
                access: ["state.read", "thread.read"],
                thread: "required",
                tool: { name: "ctrl-thread", target: "controller" },
              },
              {
                name: "example.r1/v1/agent-thread",
                input: { type: "object", properties: {}, additionalProperties: false },
                result: { type: "object", additionalProperties: true },
                access: ["state.read", "thread.read"],
                thread: "required",
                tool: { name: "agent-thread", target: "thread-server" },
              },
            ],
          },
        },
      },
      {
        "backend.mjs": `
let stage = "";
let tag = "";
export function invoke(msg) {
  if (msg.operation === "example.r1/v1/hold-op") {
    stage = "hold";
    tag = msg.input.tag;
    return [1, { operation: "connection.call", input: { connection: "cancel-dep", action: "hold", payload: { tag } } }];
  }
  stage = "thread";
  return [1, { operation: "thread.read", input: {} }];
}
export function resume(outcome) {
  if (outcome && outcome.error) return [2, { code: "example.r1/host_err", message: outcome.error.message || "err" }];
  if (stage === "hold") {
    stage = "write";
    return [1, { operation: "state.write", input: { key: "late-" + tag, value: true } }];
  }
  if (stage === "write") return [0, { written: true }];
  return [0, outcome.result || {}];
}
`,
      },
    );
    await installLocalPlugin(controller, anaSession, pkgDir);
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "r1", plugins: ["example.r1"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "r1", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "r1", selector: { kind: "agent", agentId: agentA.agentId } });
    await waitFor(async () => {
      const assign = await controller.v1("assignment", { session: anaSession });
      return assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentA.agentId)?.plugins.some((p) => p.pluginId === "example.r1" && p.status === "active");
    }, { label: "example.r1 active on agent-a" });

    for (const session of [anaSession, benSession]) {
      await setPersonalPluginEnabled(controller, session, { "example.r1": true });
      assert.equal((await controller.api("plugins/example.r1/grants", { method: "POST", session, body: { access: ["state.read", "state.write", "thread.read", "connection.call:cancel-dep"] } })).status, 200);
    }

    // Finding 10: delayed approval honors displayed absolute `proposedExpiresAt` and rejects elapsed proposals!
    const regA = await controller.api("adapters", { method: "POST", session: anaSession, body: { name: "clock-adapter", environmentId: "env-a" } });
    const kc = createMemoryKeychain();
    const adapter = createCodexStdioAdapter({ controllerOrigin: controller.origin, adapterId: regA.body.adapterId, keychain: kc, threadId: "thread-1" });
    await adapter.saveRegistrationToken(regA.body.token);

    // Proposal A: 10s TTL at nowMs -> approve with `{}` after 4s delay -> approvedExpiresAt MUST stay at original `nowMs + 10_000`!
    const reqDelayed = await adapter.requestApproval({
      tools: [
        { pluginId: "example.r1", tool: "hold-op" },
        { pluginId: "example.r1", tool: "ctrl-thread" },
        { pluginId: "example.r1", tool: "agent-thread" },
      ],
      ttlMs: 10_000,
    });
    const expectedAbsExpiry = reqDelayed.body.proposedExpiresAt;
    nowMs += 4_000;
    const approvedDelayed = await controller.api(`thread-sessions/requests/${reqDelayed.body.requestId}/approve`, { method: "POST", session: anaSession, body: {} });
    assert.equal(approvedDelayed.status, 200);
    assert.equal(approvedDelayed.body.expiresAt, expectedAbsExpiry);
    assert.equal(approvedDelayed.body.approvedExpiresAt, expectedAbsExpiry);
    await adapter.claimApproval(reqDelayed.body.requestId);
    // Renewal also cannot extend past that original displayed absolute end time!
    const renewedDelayed = await adapter.renewSession({ ttlMs: 60_000 });
    assert.equal(renewedDelayed.status, 200);
    assert.equal(renewedDelayed.body.expiresAt, expectedAbsExpiry);
    assert.equal(renewedDelayed.body.approvedExpiresAt, expectedAbsExpiry);

    // Proposal B: 1s TTL -> advance clock by 1.2s -> approving with `{}` MUST be rejected as elapsed!
    const reqElapsed = await adapter.requestApproval({ tools: [{ pluginId: "example.r1", tool: "hold-op" }], ttlMs: 1_000 });
    nowMs += 1_200;
    const approveElapsed = await controller.api(`thread-sessions/requests/${reqElapsed.body.requestId}/approve`, { method: "POST", session: anaSession, body: {} });
    assert.equal(approveElapsed.status, 409);

    // Finding 12: `notifications/cancelled` on HTTP MCP AND Codex stdio cancels ONLY the caller's own matching requestId and discards late output!
    // Start two concurrent HTTP MCP calls with the EXACT SAME request id `77` (Ana and Ben).
    heldCalls.length = 0;
    const anaHttpCall = mcpPost(controller.origin, anaSession, {
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: formatMcpToolName("example.r1", "hold-op"), arguments: { tag: "ana-http" } },
    });
    const benHttpCall = mcpPost(controller.origin, benSession, {
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: formatMcpToolName("example.r1", "hold-op"), arguments: { tag: "ben-http" } },
    });
    await waitFor(() => heldCalls.length === 2, { label: "both HTTP MCP calls in flight" });

    // Ben cancels requestId 77 -> ONLY Ben's call aborts; Ana's call with the SAME id 77 keeps running!
    const cancelNotif = await mcpPost(controller.origin, benSession, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 77, reason: "user cancelled" },
    });
    assert.equal(cancelNotif.status, 202);
    const benEntry = heldCalls.find((e) => e.tag === "ben-http");
    const anaEntry = heldCalls.find((e) => e.tag === "ana-http");
    await waitFor(() => benEntry.aborted === true, { label: "Ben HTTP MCP call aborted" });
    assert.equal(anaEntry.aborted, false, "Ben cancelling id 77 must NOT cancel Ana's id 77");

    // Resolve both (Ben's late resolution MUST be discarded; Ana completes cleanly!).
    benEntry.resolve({ late: true });
    anaEntry.resolve({ ok: true });
    const [anaHttpRes, benHttpRes] = await Promise.all([anaHttpCall, benHttpCall]);
    assert.equal(anaHttpRes.body.result.isError, false);
    assert.equal(benHttpRes.body.result.isError, true);
    assert.equal(benHttpRes.body.result.structuredContent.error.code, "cancelled");

    // Round 2 Finding 3b (P1): two independent HTTP sessions of the SAME user (`owner-1`) MUST NOT
    // cancel each other's calls when using the same JSON-RPC `requestId`!
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession2 = (await signIn(controller, provider)).done.body.session;
    assert.notEqual(anaSession2, anaSession);
    heldCalls.length = 0;
    const anaSess1Call = mcpPost(controller.origin, anaSession, {
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: formatMcpToolName("example.r1", "hold-op"), arguments: { tag: "ana-sess-1" } },
    });
    await waitFor(() => heldCalls.length === 1, { label: "Ana session 1 HTTP MCP call in flight" });
    const crossSessCancel = await mcpPost(controller.origin, anaSession2, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 77, reason: "other browser session" },
    });
    assert.equal(crossSessCancel.status, 202);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(heldCalls[0].aborted, false, "A second HTTP session of the same account MUST NOT cancel session 1's call");
    heldCalls[0].resolve({ ok: true });
    const anaSess1Res = await anaSess1Call;
    assert.equal(anaSess1Res.body.result.isError, false);
    assert.equal(anaSess1Res.body.result.structuredContent.result.written, true);

    // Now test `notifications/cancelled` over live Codex stdio stream (both mid-flight AND immediate back-to-back)!
    heldCalls.length = 0;
    const inS = new PassThrough();
    const outS = new PassThrough();
    const stdio = adapter.attachStdio(inS, outS);
    const stdioLines = [];
    outS.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        stdioLines.push(JSON.parse(line));
      }
    });
    try {
      // Mid-flight cancellation:
      inS.write(`${JSON.stringify({ jsonrpc: "2.0", id: 88, method: "tools/call", params: { name: formatMcpToolName("example.r1", "hold-op"), arguments: { tag: "stdio-cancel" } } })}\n`);
      await waitFor(() => heldCalls.length === 1, { label: "stdio call in flight" });
      inS.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 88 } })}\n`);
      await waitFor(() => heldCalls[0].aborted === true, { label: "stdio call aborted on notifications/cancelled" });
      heldCalls[0].resolve({ late: true });
      await waitFor(() => stdioLines.some((m) => m.id === 88), { label: "stdio reply received" });
      const stdioReply = stdioLines.find((m) => m.id === 88);
      assert.equal(stdioReply.result.isError, true);
      assert.equal(stdioReply.result.structuredContent.error.code, "cancelled");

      // Round 2 Finding 3a (P1): immediate `notifications/cancelled` sent right after `tools/call`
      // (before discovery completes) MUST prevent dispatch and return `cancelled` with zero worker calls!
      heldCalls.length = 0;
      inS.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: formatMcpToolName("example.r1", "hold-op"), arguments: { tag: "stdio-immediate-cancel" } } })}\n` +
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } })}\n`,
      );
      await waitFor(() => stdioLines.some((m) => m.id === 99), { label: "immediate stdio cancel reply received" });
      const immediateReply = stdioLines.find((m) => m.id === 99);
      assert.equal(immediateReply.result.isError, true);
      assert.equal(immediateReply.result.structuredContent.error.code, "cancelled");
      assert.equal(heldCalls.length, 0, "immediate notifications/cancelled before discovery must prevent tool dispatch");
    } finally {
      stdio.close();
    }

    // Verify Ben's and stdio's cancelled late outputs were NEVER written to plugin-state.json!
    const stateAfterCancel = JSON.parse(readFileSync(join(controller.state, "controller", "plugin-state.json"), "utf8"));
    for (const userBucket of Object.values(stateAfterCancel.users ?? {})) {
      assert.equal(userBucket?.["example.r1"]?.["late-ben-http"], undefined);
      assert.equal(userBucket?.["example.r1"]?.["late-stdio-cancel"], undefined);
      assert.equal(userBucket?.["example.r1"]?.["late-stdio-immediate-cancel"], undefined);
    }

    // Finding 11: deleting `pairings/env-a` hides & denies thread-required tools on BOTH Controller AND Agent targets!
    const threadToken = adapter.getSession().token;
    const opsBefore = await controller.v1("operations", { session: threadToken });
    assert.ok(opsBefore.body.operations.some((o) => o.name === "example.r1/v1/ctrl-thread"));
    assert.ok(opsBefore.body.operations.some((o) => o.name === "example.r1/v1/agent-thread"));

    assert.equal((await controller.api("pairings/env-a", { method: "DELETE", session: anaSession })).status, 200);

    const opsAfter = await controller.v1("operations", { session: threadToken });
    assert.ok(!opsAfter.body.operations.some((o) => o.name === "example.r1/v1/ctrl-thread"), "ctrl-thread must be filtered out after unpairing env-a");
    assert.ok(!opsAfter.body.operations.some((o) => o.name === "example.r1/v1/agent-thread"), "agent-thread must be filtered out after unpairing env-a");
    assert.ok(opsAfter.body.operations.some((o) => o.name === "example.r1/v1/hold-op"), "context-free hold-op remains usable");

    const mcpListAfter = await mcpPost(controller.origin, threadToken, { jsonrpc: "2.0", id: 91, method: "tools/list" });
    assert.deepEqual(mcpListAfter.body.result.tools.map((t) => t.name), [formatMcpToolName("example.r1", "hold-op")]);
    // Verify every listed MCP tool conforms to MCP 2025-03-26 object-root inputSchema!
    for (const tool of mcpListAfter.body.result.tools) {
      assert.equal(tool.inputSchema.type, "object");
    }

    const callCtrlAfter = await controller.v1("calls", {
      method: "POST",
      session: threadToken,
      body: { callId: "ctrl-no-pair", operation: "example.r1/v1/ctrl-thread", target: { kind: "controller" }, input: {} },
    });
    assert.equal(callCtrlAfter.status, 403);
    assert.equal(callCtrlAfter.body.error.code, "denied");
    assert.equal(callCtrlAfter.body.error.reason, "no_pairing");

    const callAgentAfter = await controller.v1("calls", {
      method: "POST",
      session: threadToken,
      body: { callId: "agent-no-pair", operation: "example.r1/v1/agent-thread", target: { kind: "thread-server" }, input: {} },
    });
    assert.equal(callAgentAfter.status, 403);
    assert.equal(callAgentAfter.body.error.code, "denied");
    assert.equal(callAgentAfter.body.error.reason, "no_pairing");
  } finally {
    await agentA?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("Finding 8 (P1): shipped kiroshi-service mcp-adapter CLI subprocess performs fresh keychain setup, approval, stdio tool call, and renewal", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:46101";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.addThread(serverA, "thread-cli", { title: "CLI Subprocess Thread" });

  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    jobOptions: { tickIntervalMs: 0 },
  });

  let agentA = null;
  let child = null;
  try {
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;
    agentA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);

    const pkgDir = writePluginPackage(
      join(scratch, "pkg-cli-tool"),
      {
        name: "@example/cli-tool",
        version: "1.0.0",
        type: "module",
        kiroshi: {
          pluginId: "example.clitool",
          hostApi: "^1.0.0",
          access: { required: ["thread.read"], optional: [] },
          backend: {
            runtime: "javascript",
            module: "backend.mjs",
            backendContract: "1.0",
            operations: [
              {
                name: "example.clitool/v1/read",
                input: { type: "object", properties: {}, additionalProperties: false },
                result: { type: "object", additionalProperties: true },
                access: ["thread.read"],
                thread: "required",
                tool: { name: "read", target: "thread-server" },
              },
            ],
          },
        },
      },
      {
        "backend.mjs": `export function invoke() { return [1, { operation: "thread.read", input: {} }]; } export function resume(o) { return [0, o.result || {}]; }`,
      },
    );
    await installLocalPlugin(controller, anaSession, pkgDir);
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "cli-p", plugins: ["example.clitool"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "cli-p", selector: { kind: "agent", agentId: agentA.agentId } });
    await waitFor(async () => {
      const assign = await controller.v1("assignment", { session: anaSession });
      return assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentA.agentId)?.plugins.some((p) => p.pluginId === "example.clitool" && p.status === "active");
    }, { label: "example.clitool active" });
    await setPersonalPluginEnabled(controller, anaSession, { "example.clitool": true });
    assert.equal((await controller.api("plugins/example.clitool/grants", { method: "POST", session: anaSession, body: { access: ["thread.read"] } })).status, 200);

    // 1. Register adapter on Controller and store its `kadapter_` credential into a fresh 0600 keychain via CLI stdin (never argv!).
    const reg = await controller.api("adapters", { method: "POST", session: anaSession, body: { name: "cli-codex", environmentId: "env-a" } });
    assert.equal(reg.status, 201);
    const keychainFile = join(scratch, "cli-keychain.json");

    const cliEnv = { ...isolatedCliEnv(scratch), T3CODE_THREAD_ID: "thread-cli" };
    await new Promise((resolveDone, rejectDone) => {
      const setup = spawn(process.execPath, [CLI_BIN, "mcp-adapter", "store-registration", "--mcp-adapter-adapter-id", reg.body.adapterId, "--mcp-adapter-keychain", keychainFile], {
        env: cliEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      setup.on("exit", (code) => (code === 0 ? resolveDone() : rejectDone(new Error(`store-registration exited ${code}`))));
      setup.stdin.end(`${reg.body.token}\n`);
    });

    // 2. Launch shipped `kiroshi-service mcp-adapter` subprocess from fresh keychain with `--request-tools` -> initiates approval!
    child = spawn(
      process.execPath,
      [
        CLI_BIN,
        "mcp-adapter",
        "--mcp-adapter-controller",
        controller.origin,
        "--mcp-adapter-adapter-id",
        reg.body.adapterId,
        "--mcp-adapter-keychain",
        keychainFile,
        "--request-tools",
        JSON.stringify([{ pluginId: "example.clitool", tool: "read" }]),
        "--mcp-adapter-ttl",
        "60s",
        "--mcp-adapter-wait-approval",
        "10s",
      ],
      {
        env: cliEnv,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stderrEvents = [];
    const stdoutMessages = [];
    child.stderr.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        try {
          stderrEvents.push(JSON.parse(line));
        } catch {}
      }
    });
    child.stdout.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        stdoutMessages.push(JSON.parse(line));
      }
    });

    // Wait for pending request to appear on Controller, then approve as Ana!
    const pendingReq = await waitFor(async () => {
      const list = await controller.api("thread-sessions/requests", { session: anaSession });
      return list.body.requests.find((r) => r.adapterId === reg.body.adapterId && r.status === "pending");
    }, { label: "CLI subprocess approval request visible on Controller" });
    assert.equal(pendingReq.threadId, "thread-cli");
    assert.equal(pendingReq.environmentId, "env-a");

    assert.equal((await controller.api(`thread-sessions/requests/${pendingReq.requestId}/approve`, { method: "POST", session: anaSession, body: {} })).status, 200);
    await waitFor(() => stderrEvents.some((e) => e.event === "session-approved"), { label: "CLI subprocess claimed approved session" });

    // Send live MCP `tools/list` and `tools/call` over child stdin/stdout!
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    await waitFor(() => stdoutMessages.some((m) => m.id === 1), { label: "CLI tools/list reply" });
    assert.deepEqual(stdoutMessages.find((m) => m.id === 1).result.tools.map((t) => t.name), [formatMcpToolName("example.clitool", "read")]);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: formatMcpToolName("example.clitool", "read"), arguments: {} } })}\n`);
    await waitFor(() => stdoutMessages.some((m) => m.id === 2), { label: "CLI tools/call reply" });
    const callOut = stdoutMessages.find((m) => m.id === 2);
    assert.equal(callOut.result.isError, false);
    assert.equal(callOut.result.structuredContent.result.title, "CLI Subprocess Thread");

    child.stdin.end();
    await new Promise((done) => child.once("exit", done));
    child = null;

    // 3. Renew the stored session via shipped CLI `--renew --renew-only` and verify token rotated in keychain!
    const beforeKeychain = JSON.parse(readFileSync(keychainFile, "utf8"));
    const oldToken = JSON.parse(beforeKeychain[`session:${reg.body.adapterId}:thread-cli`]).token;

    const renewExit = await new Promise((resolveDone) => {
      const renewProc = spawn(
        process.execPath,
        [CLI_BIN, "mcp-adapter", "--mcp-adapter-controller", controller.origin, "--mcp-adapter-adapter-id", reg.body.adapterId, "--mcp-adapter-keychain", keychainFile, "--renew", "--renew-only"],
        { env: cliEnv, stdio: ["pipe", "pipe", "pipe"] },
      );
      renewProc.on("exit", (code) => resolveDone(code));
    });
    assert.equal(renewExit, 0);

    const afterKeychain = JSON.parse(readFileSync(keychainFile, "utf8"));
    const newToken = JSON.parse(afterKeychain[`session:${reg.body.adapterId}:thread-cli`]).token;
    assert.notEqual(newToken, oldToken);
    assert.equal((await controller.v1("operations", { session: newToken })).status, 200);
    assert.equal((await controller.v1("operations", { session: oldToken })).status, 401);
  } finally {
    child?.kill();
    await agentA?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
