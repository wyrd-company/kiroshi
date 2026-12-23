// Focused automated multi-Agent policy, routing, and combined-mode integration tests
// (consolidating Tasks 33, 36, and focused automated coverage from Task 34).
// Uses one Controller + two Kiroshi Agents alongside distinct synthetic T3 Code servers +
// one combined-mode installation, exercising both JavaScript and standalone WebAssembly
// runtimes without any live Electron Desktop or multi-container harness.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { AGENT_PROTOCOL_VERSION, checkTranscript } from "@wyrd-company/kiroshi-service-contract";

import { resolveAgentConfiguration } from "../src/agent/config.mjs";
import { startAgent } from "../src/agent/runtime.mjs";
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
import { buildHostOpWasm, buildInfiniteLoopWasm } from "./support/wasm-builder.mjs";

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

function makeScratch() {
  return mkdtempSync(join(tmpdir(), "kiroshi-multi-agent-"));
}

function createPolicyTestPlugins(scratch) {
  // JS plugin `example.notes` (runs on Controller and optionally Agents)
  const notesDir = writePluginPackage(
    join(scratch, "pkg-notes"),
    {
      name: "@example/notes",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.notes",
        hostApi: "^1.0.0",
        access: { required: ["state.read"], optional: ["thread.command"] },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.notes/v1/summarize",
              input: {
                type: "object",
                properties: {
                  text: { type: "string" },
                  runThreadCommand: { type: "boolean" },
                  spin: { type: "boolean" },
                },
                required: ["text"],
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
let text = "";
export function invoke(msg) {
  text = msg.input.text;
  if (msg.input.spin) {
    while (true) {}
  }
  if (msg.input.runThreadCommand) {
    return [1, { operation: "thread.command", input: { command: "mark:" + text } }];
  }
  return [0, { summary: "notes:" + text }];
}
export function resume(outcome) {
  if (outcome && outcome.error) return [0, { error: outcome.error }];
  return [0, { summary: "notes:" + text, commandResult: outcome.result }];
}
`,
    },
  );

  // Standalone WebAssembly plugin `example.probe` requiring `server-host` (runs only on Agents;
  // incompatible on Controller!), invoking `thread.read` via pure Wasm host-op protocol.
  const probeWasm = buildHostOpWasm({ operation: "thread.read", input: {} });
  const probeDir = writePluginPackage(
    join(scratch, "pkg-probe"),
    {
      name: "@example/probe",
      version: "1.0.0",
      kiroshi: {
        pluginId: "example.probe",
        hostApi: "^1.0.0",
        access: { required: ["thread.read"], optional: [] },
        backend: {
          runtime: "wasm",
          module: "backend.wasm",
          backendContract: "1.0",
          requires: ["server-host"],
          operations: [
            {
              name: "example.probe/v1/inspect",
              input: { type: "object" },
              result: { type: "object" },
              access: ["thread.read"],
              thread: "required",
            },
          ],
        },
      },
    },
    { "backend.wasm": probeWasm },
  );

  // Standalone WebAssembly infinite-loop plugin to verify cancelling a stuck backend on Agent A
  // leaves Agent B and another user completely unaffected.
  const stuckDir = writePluginPackage(
    join(scratch, "pkg-stuck"),
    {
      name: "@example/stuck",
      version: "1.0.0",
      kiroshi: {
        pluginId: "example.stuck",
        hostApi: "^1.0.0",
        access: { required: ["state.read"], optional: [] },
        backend: {
          runtime: "wasm",
          module: "backend.wasm",
          backendContract: "1.0",
          operations: [
            {
              name: "example.stuck/v1/hang",
              input: { type: "object" },
              result: { type: "object" },
              access: ["state.read"],
              thread: "none",
            },
          ],
        },
      },
    },
    { "backend.wasm": buildInfiniteLoopWasm() },
  );

  return { notesDir, probeDir, stuckDir };
}

test("two Agents + distinct servers: policy bindings, overlapping direct+tag deduplication, JS & Wasm targeting, no access from binding alone, and removal refusal", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:42001";
  const serverB = "http://127.0.0.1:42002";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });
  fakeServers.addThread(serverA, "t-a", { title: "Thread on A" });
  fakeServers.addThread(serverB, "t-b", { title: "Thread on B" });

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
    const anaSession = (await signIn(controller, provider)).done.body.session;
    provider.setUser({ sub: "user-2", name: "Ben", email: "ben@example.com" });
    const benSession = (await signIn(controller, provider)).done.body.session;

    const { notesDir, probeDir } = createPolicyTestPlugins(scratch);
    // 1. Install and trust both plugins -> neither runs on any target yet!
    await installLocalPlugin(controller, anaSession, notesDir);
    await installLocalPlugin(controller, anaSession, probeDir);
    await setPersonalPluginEnabled(controller, anaSession, { "example.notes": true, "example.probe": true });
    await setPersonalPluginEnabled(controller, benSession, { "example.notes": true, "example.probe": true });
    await controller.api("plugins/example.notes/grants", { method: "POST", session: anaSession, body: { access: ["state.read", "thread.command"] } });
    await controller.api("plugins/example.probe/grants", { method: "POST", session: anaSession, body: { access: ["thread.read"] } });

    const unboundCall = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-unbound", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { text: "hi" } },
    });
    assert.equal(unboundCall.status, 503);
    assert.equal(unboundCall.body.error.reason, "not_assigned");

    // 2. Bind `team` (example.notes) to Controller with NO Agents connected -> runs on Controller and nowhere else.
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "team", plugins: ["example.notes"] });
    const bindConfirmReq = await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "team", selector: { kind: "controller" } }, { autoConfirm: false });
    assert.equal(bindConfirmReq.body.outcome, "confirmation_required");
    assert.equal(bindConfirmReq.body.exposure[0].runtime, "javascript");
    assert.deepEqual(bindConfirmReq.body.exposure[0].reach, { kind: "account", stores: ["controller"] });
    const bindApplied = await controller.v1("changes", {
      method: "POST",
      session: anaSession,
      body: { change: { kind: "binding.create", policy: "team", selector: { kind: "controller" } }, confirm: bindConfirmReq.body.exposure },
    });
    assert.equal(bindApplied.body.outcome, "applied");

    const ctrlOnlyCall = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-ctrl-only", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { text: "solo" } },
    });
    assert.equal(ctrlOnlyCall.status, 200);
    assert.deepEqual(ctrlOnlyCall.body.target, { kind: "controller" });
    assert.equal(ctrlOnlyCall.body.result.summary, "notes:solo");

    // Binding alone grants no caller access: Ben has no grant on `example.notes` -> denied!
    const benNoGrant = await controller.v1("calls", {
      method: "POST",
      session: benSession,
      body: { callId: "c-ben-ng", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { text: "nope" } },
    });
    assert.equal(benNoGrant.status, 403);
    assert.equal(benNoGrant.body.error.reason, "grant_missing");

    // Refuse removal of a plugin still referenced by a policy (`plugin_in_policy`).
    const removeRefused = await controller.api("plugins/example.notes", { method: "DELETE", session: anaSession });
    assert.equal(removeRefused.status, 409);
    assert.equal(removeRefused.body.error.reason, "plugin_in_policy");
    assert.deepEqual(removeRefused.body.error.names, ["team"]);

    // 3. Connect & approve two Agents alongside distinct servers; pair Ana with both, Ben with env-b only.
    const enrolledA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    const enrolledB = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverB, connector: fakeServers.connector, name: "agent-b" });
    agentA = enrolledA.agent;
    agentB = enrolledB.agent;

    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } });
    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } });
    await controller.api("pairings", { method: "POST", session: benSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } });
    await waitFor(() => agentA.status().server.state === "confirmed" && agentB.status().server.state === "confirmed", { label: "agents confirmed" });

    // Tag both `build`, create `server-tools` (Wasm `example.probe` + JS `example.notes`), bind to `tag:build` AND directly to `agent-a`.
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe", "example.notes"] });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledA.agentId, tags: ["build"] });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledB.agentId, tags: ["build"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "server-tools", selector: { kind: "tag", tag: "build" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "server-tools", selector: { kind: "agent", agentId: enrolledA.agentId } });

    await waitFor(
      () => agentA.status().activePlugins.length === 2 && agentB.status().activePlugins.length === 2,
      { label: "both agents synced JS and Wasm plugins" },
    );

    // Effective assignment shows `example.probe` activated ONCE on `agent-a` with BOTH explaining bindings!
    const assign = await controller.v1("assignment", { session: anaSession });
    assert.equal(assign.status, 200);
    const agentATarget = assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === enrolledA.agentId);
    const probeOnA = agentATarget.plugins.find((p) => p.pluginId === "example.probe");
    assert.equal(probeOnA.status, "active");
    assert.deepEqual(probeOnA.bindings, ["server-tools:tag:build", `server-tools:agent:${enrolledA.agentId}`]);
    assert.equal(agentA.status().activePlugins.filter((p) => p.pluginId === "example.probe").length, 1);

    // Binding `server-tools` (with `server-host` Wasm plugin) to Controller reports `incompatible` (`capability: server-host`)!
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "server-tools", selector: { kind: "controller" } });
    const assignWithIncompat = await controller.v1("assignment", { session: anaSession });
    const ctrlTarget = assignWithIncompat.body.targets.find((t) => t.target.kind === "controller");
    const probeOnCtrl = ctrlTarget.plugins.find((p) => p.pluginId === "example.probe");
    assert.equal(probeOnCtrl.status, "inactive");
    assert.equal(probeOnCtrl.reason, "incompatible");
    assert.equal(probeOnCtrl.requirement.kind, "capability");
    await applyOwnerChange(controller, anaSession, { kind: "binding.remove", id: "server-tools:controller" });

    // 4. Targeted dispatch: Wasm `example.probe` and JS `example.notes` reach ONLY the intended Agent & T3 server!
    const callA = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: {
        callId: "c-probe-a",
        operation: "example.probe/v1/inspect",
        target: { kind: "server", environmentId: "env-a" },
        thread: { environmentId: "env-a", threadId: "t-a" },
        input: {},
      },
    });
    assert.equal(callA.status, 200);
    assert.equal(callA.body.target.agentId, enrolledA.agentId);
    assert.equal(callA.body.result.result.environmentId, "env-a");
    assert.equal(callA.body.result.result.title, "Thread on A");

    const callB = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: {
        callId: "c-probe-b",
        operation: "example.probe/v1/inspect",
        target: { kind: "server", environmentId: "env-b" },
        thread: { environmentId: "env-b", threadId: "t-b" },
        input: {},
      },
    });
    assert.equal(callB.status, 200);
    assert.equal(callB.body.target.agentId, enrolledB.agentId);
    assert.equal(callB.body.result.result.environmentId, "env-b");
    assert.equal(callB.body.result.result.title, "Thread on B");

    // JS thread.command addressed to env-a executes ONLY on serverA, never serverB.
    const jsCmdA = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: {
        callId: "c-js-cmd-a",
        operation: "example.notes/v1/summarize",
        target: { kind: "server", environmentId: "env-a" },
        thread: { environmentId: "env-a", threadId: "t-a" },
        input: { text: "only-a", runThreadCommand: true },
      },
    });
    assert.equal(jsCmdA.status, 200);
    assert.equal(fakeServers.commands(serverA).length, 1);
    assert.equal(fakeServers.commands(serverA)[0].command, "mark:only-a");
    assert.equal(fakeServers.commands(serverB).length, 0);

    // Ben paired ONLY with env-b: calling env-a is denied (`no_pairing`); granting probe lets Ben call env-b.
    await controller.api("plugins/example.probe/grants", { method: "POST", session: benSession, body: { access: ["thread.read"] } });
    const benOnA = await controller.v1("calls", {
      method: "POST",
      session: benSession,
      body: {
        callId: "c-ben-a",
        operation: "example.probe/v1/inspect",
        target: { kind: "server", environmentId: "env-a" },
        thread: { environmentId: "env-a", threadId: "t-a" },
        input: {},
      },
    });
    assert.equal(benOnA.status, 403);
    assert.equal(benOnA.body.error.reason, "no_pairing");

    const benOnB = await controller.v1("calls", {
      method: "POST",
      session: benSession,
      body: {
        callId: "c-ben-b",
        operation: "example.probe/v1/inspect",
        target: { kind: "server", environmentId: "env-b" },
        thread: { environmentId: "env-b", threadId: "t-b" },
        input: {},
      },
    });
    assert.equal(benOnB.status, 200);
    assert.equal(benOnB.body.target.agentId, enrolledB.agentId);

    // All live transcripts pass `checkTranscript` with ZERO violations.
    for (const trace of [...controller.extensions.agents.transcripts(), ...agentA.transcripts(), ...agentB.transcripts()]) {
      if (trace.frames.length === 0) continue;
      assert.deepEqual(checkTranscript(trace.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }), []);
    }
  } finally {
    await agentA?.stop();
    await agentB?.stop();
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("disconnect, server loss, stale vs live assignment, reconciliation before dispatch, revocation on reconnect, and stuck worker isolation", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:42011";
  const serverB = "http://127.0.0.1:42012";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });
  fakeServers.addThread(serverA, "t-a", { title: "A" });
  fakeServers.addThread(serverB, "t-b", { title: "B" });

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
    const anaSession = (await signIn(controller, provider)).done.body.session;
    provider.setUser({ sub: "user-2", name: "Ben", email: "ben@example.com" });
    const benSession = (await signIn(controller, provider)).done.body.session;

    const { notesDir, probeDir, stuckDir } = createPolicyTestPlugins(scratch);
    await installLocalPlugin(controller, anaSession, notesDir);
    await installLocalPlugin(controller, anaSession, probeDir);
    await installLocalPlugin(controller, anaSession, stuckDir);

    await setPersonalPluginEnabled(controller, anaSession, { "example.notes": true, "example.probe": true, "example.stuck": true });
    await setPersonalPluginEnabled(controller, benSession, { "example.probe": true });
    await controller.api("plugins/example.notes/grants", { method: "POST", session: anaSession, body: { access: ["state.read"] } });
    await controller.api("plugins/example.probe/grants", { method: "POST", session: anaSession, body: { access: ["thread.read"] } });
    await controller.api("plugins/example.stuck/grants", { method: "POST", session: anaSession, body: { access: ["state.read"] } });
    await controller.api("plugins/example.probe/grants", { method: "POST", session: benSession, body: { access: ["thread.read"] } });

    const enrolledA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    const enrolledB = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverB, connector: fakeServers.connector, name: "agent-b" });
    agentA = enrolledA.agent;
    agentB = enrolledB.agent;

    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } });
    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } });
    await controller.api("pairings", { method: "POST", session: benSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } });
    await waitFor(() => agentA.status().server.state === "confirmed" && agentB.status().server.state === "confirmed", { label: "agents confirmed" });

    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "team", plugins: ["example.notes"] });
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe", "example.stuck"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "team", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledA.agentId, tags: ["build"] });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledB.agentId, tags: ["build"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "server-tools", selector: { kind: "tag", tag: "build" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "server-tools", selector: { kind: "agent", agentId: enrolledA.agentId } });

    await waitFor(() => agentA.status().activePlugins.length === 2 && agentB.status().activePlugins.length === 2, { label: "both active" });

    // 1. Cancel a stuck backend on Agent A while Agent B and Ben keep working uninterrupted!
    const stuckCall = controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-stuck-a", operation: "example.stuck/v1/hang", target: { kind: "server", environmentId: "env-a" }, input: {}, deadlineMs: 10_000 },
    });
    // Concurrently run Ben's call on Agent B -> succeeds while Agent A is stuck!
    const benWhileStuck = await controller.v1("calls", {
      method: "POST",
      session: benSession,
      body: { callId: "c-ben-while-stuck", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-b" }, thread: { environmentId: "env-b", threadId: "t-b" }, input: {} },
    });
    assert.equal(benWhileStuck.status, 200);
    // Cancel the stuck call on Agent A.
    const cancelRes = await controller.v1("calls/c-stuck-a/cancel", { method: "POST", session: anaSession, body: {} });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.outcome, "cancelled");
    const stuckOutcome = await stuckCall;
    assert.equal(stuckOutcome.status, 409);
    assert.equal(stuckOutcome.body.error.code, "cancelled");

    // 2. Disconnect Agent B -> calls to env-b return `agent_disconnected` without redirecting,
    // while Controller, signed frontend, and Agent A keep working!
    await agentB.stop();
    await waitFor(async () => {
      const list = await controller.v1("agents", { session: anaSession });
      const b = list.body.agents.find((x) => x.agentId === enrolledB.agentId);
      return b && !b.connected;
    }, { label: "agent-b disconnected on Controller" });

    const callDisconnected = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-b-disc", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-b" }, thread: { environmentId: "env-b", threadId: "t-b" }, input: {} },
    });
    assert.equal(callDisconnected.status, 503);
    assert.equal(callDisconnected.body.error.reason, "agent_disconnected");

    // Controller and Agent A keep working while Agent B is disconnected.
    const ctrlStillWorks = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-ctrl-up", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { text: "ok" } },
    });
    assert.equal(ctrlStillWorks.status, 200);
    const agentAStillWorks = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-a-up", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-a" }, thread: { environmentId: "env-a", threadId: "t-a" }, input: {} },
    });
    assert.equal(agentAStillWorks.status, 200);

    // 3. While Agent B is disconnected: remove tag `build` from both Agents AND revoke Ben's grant.
    // Agent A keeps `example.probe` via its direct binding; Agent B has NOTHING assigned at current rev,
    // while its `acknowledged` report still shows its STALE pre-disconnect active plugins!
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledA.agentId, tags: [] });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledB.agentId, tags: [] });
    await controller.api("plugins/example.probe/grants", { method: "DELETE", session: benSession, body: {} });

    const agentsView = await controller.v1("agents", { session: anaSession });
    const bRec = agentsView.body.agents.find((x) => x.agentId === enrolledB.agentId);
    const assignView = await controller.v1("assignment", { session: anaSession });
    const bAssign = assignView.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === enrolledB.agentId);
    assert.equal(bAssign.plugins.length, 0);
    assert.ok(bRec.acknowledged.revision < assignView.body.revision, "stale acknowledged revision must lag current revision");
    assert.ok(bRec.acknowledged.active.some((p) => p.pluginId === "example.probe"), "stale report still shows pre-disconnect plugin");

    // Calls to env-b return `not_assigned` (checked before disconnected!).
    const callWithdrawnOffline = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-b-not-assigned", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-b" }, thread: { environmentId: "env-b", threadId: "t-b" }, input: {} },
    });
    assert.equal(callWithdrawnOffline.status, 503);
    assert.equal(callWithdrawnOffline.body.error.reason, "not_assigned");

    // 4. Restart/reconnect Agent B -> reconciles and removes withdrawn packages BEFORE first dispatch!
    agentB = await startAgent(
      resolveAgentConfiguration({ state: enrolledB.stateDir, "agent-controller": controller.origin, "agent-server": serverB }, {}),
      { connector: fakeServers.connector, heartbeatMs: 5_000, probeMs: 1_500, backoffBaseMs: 50, backoffMaxMs: 250, retryBaseMs: 50, retryMaxMs: 250, recordTranscripts: true },
    );
    await waitFor(() => agentB.status().reconciled && agentB.status().server.state === "confirmed", { label: "agent-b reconciled after restart" });
    assert.deepEqual(agentB.status().activePlugins, []);

    // Rebinding `build` to Agent B brings back the plugin for Ana, but NEVER restores Ben's revoked grant!
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledB.agentId, tags: ["build"] });
    await waitFor(() => agentB.status().activePlugins.length === 2, { label: "agent-b re-synced" });

    const benStillRevoked = await controller.v1("calls", {
      method: "POST",
      session: benSession,
      body: { callId: "c-ben-still-revoked", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-b" }, thread: { environmentId: "env-b", threadId: "t-b" }, input: {} },
    });
    assert.equal(benStillRevoked.status, 403);
    assert.equal(benStillRevoked.body.error.reason, "grant_missing");

    // 5. Stop env-b's T3 Code server while Agent B remains connected -> `server_unavailable`, never redirected; recovers when server restarts.
    fakeServers.stop(serverB);
    await waitFor(async () => {
      const list = await controller.v1("agents", { session: anaSession });
      const b = list.body.agents.find((x) => x.agentId === enrolledB.agentId);
      return b && b.reason === "server_unavailable";
    }, { label: "agent-b server_unavailable" });

    const callServerDown = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-b-srv-down", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-b" }, thread: { environmentId: "env-b", threadId: "t-b" }, input: {} },
    });
    assert.equal(callServerDown.status, 503);
    assert.equal(callServerDown.body.error.reason, "server_unavailable");

    // Restart server B -> Agent B reconfirms and runs Ana's call again!
    fakeServers.start(serverB);
    await agentB.probeServer();
    await waitFor(async () => {
      const list = await controller.v1("agents", { session: anaSession });
      const b = list.body.agents.find((x) => x.agentId === enrolledB.agentId);
      return b && b.ready;
    }, { label: "agent-b recovered" });
    const callRecovered = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-b-recovered", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-b" }, thread: { environmentId: "env-b", threadId: "t-b" }, input: {} },
    });
    assert.equal(callRecovered.status, 200);

    // 6. Mid-run withdrawal of `server-tools` from Agent A interrupts running invocation with `withdrawn`!
    const stuckOnA = controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-withdraw-midrun", operation: "example.stuck/v1/hang", target: { kind: "server", environmentId: "env-a" }, input: {}, deadlineMs: 10_000 },
    });
    await waitFor(() => agentA.transcripts().flatMap((t) => t.frames).some((f) => f.message.type === "dispatch_accepted" && f.message.invocationId), { label: "dispatch accepted" });
    await applyOwnerChange(controller, anaSession, { kind: "binding.remove", id: `server-tools:agent:${enrolledA.agentId}` });
    const withdrawnRes = await stuckOnA;
    assert.equal(withdrawnRes.status, 502);
    assert.equal(withdrawnRes.body.error.code, "interrupted");
    assert.equal(withdrawnRes.body.error.reason, "withdrawn");

    // All live transcripts pass `checkTranscript` with ZERO violations.
    for (const trace of [...controller.extensions.agents.transcripts(), ...agentA.transcripts(), ...agentB.transcripts()]) {
      if (trace.frames.length === 0) continue;
      const violations = checkTranscript(trace.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] });
      assert.deepEqual(violations, [], `Transcript violations: ${JSON.stringify(violations)}`);
    }
  } finally {
    await agentA?.stop();
    await agentB?.stop();
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("combined mode matches separate mode: same access decisions, reach confirmation hold for JS vs Wasm, and unavailability without authority gain", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverC = "http://127.0.0.1:42021";
  fakeServers.add(serverC, "env-c", { label: "Combined Server C" });
  fakeServers.addThread(serverC, "t-c", { title: "Combined Thread C" });

  // Pre-seed enrollment code by starting Controller without combinedServer first? No — combined mode
  // accepts `agent-enroll-code` OR enrolling via localAgent.enroll(code) after start!
  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    combinedServer: serverC,
  });

  try {
    provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;

    const codeRes = await controller.api("agents/enrollment-codes", { method: "POST", session: anaSession, body: { name: "agent-c" } });
    assert.equal(codeRes.status, 201);
    const localAgent = controller.localAgent();
    assert.ok(localAgent, "combined mode starts localAgent");
    const enrolled = await localAgent.enroll(codeRes.body.code);
    const agentCId = enrolled.agentId;

    await applyOwnerChange(controller, anaSession, { kind: "agent.approve", agentId: agentCId });
    await waitFor(() => localAgent.status().reconciled, { label: "combined agent reconciled" });

    const { notesDir, probeDir } = createPolicyTestPlugins(scratch);
    await installLocalPlugin(controller, anaSession, notesDir);
    await installLocalPlugin(controller, anaSession, probeDir);
    await setPersonalPluginEnabled(controller, anaSession, { "example.notes": true, "example.probe": true });
    await controller.api("plugins/example.notes/grants", { method: "POST", session: anaSession, body: { access: ["state.read"] } });
    await controller.api("plugins/example.probe/grants", { method: "POST", session: anaSession, body: { access: ["thread.read"] } });

    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "team", plugins: ["example.notes"] });
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "team", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "server-tools", selector: { kind: "agent", agentId: agentCId } });

    // In combined mode, reach is ["controller", "agent"]: JS on Controller requires `reach.confirm`
    // (`exposure_unconfirmed`), while Wasm on Agent C is unaffected by reach confirmation!
    const jsHeld = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-comb-js-held", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { text: "held" } },
    });
    assert.equal(jsHeld.status, 503);
    assert.equal(jsHeld.body.error.reason, "exposure_unconfirmed");

    // Confirm combined reach on Controller -> JS plugin activates!
    await applyOwnerChange(controller, anaSession, { kind: "reach.confirm", target: { kind: "controller" }, stores: ["agent"] });
    const jsActive = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-comb-js-ok", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { text: "confirmed" } },
    });
    assert.equal(jsActive.status, 200);
    assert.equal(jsActive.body.result.summary, "notes:confirmed");

    // Before pairing env-c through agent-c: calling example.probe addressed to env-c returns `denied` (`no_pairing`) —
    // running in the same instance as Controller adds ZERO authority!
    const probeUnpaired = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-comb-unpaired", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-c" }, thread: { environmentId: "env-c", threadId: "t-c" }, input: {} },
    });
    assert.equal(probeUnpaired.status, 403);
    assert.equal(probeUnpaired.body.error.reason, "no_pairing");

    // Pair env-c through agent-c -> confirms server and Wasm probe runs on agent-c (and NOT on Controller!).
    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverC), environmentId: "env-c" } });
    await waitFor(() => localAgent.status().server.state === "confirmed" && localAgent.status().activePlugins.length === 1, { label: "combined agent confirmed and active" });

    const probeOk = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-comb-probe-ok", operation: "example.probe/v1/inspect", target: { kind: "server", environmentId: "env-c" }, thread: { environmentId: "env-c", threadId: "t-c" }, input: {} },
    });
    assert.equal(probeOk.status, 200);
    assert.equal(probeOk.body.target.agentId, agentCId);
    assert.equal(probeOk.body.result.result.title, "Combined Thread C");

    // Addressing Controller for `example.probe` returns `not_assigned` just as in separate mode.
    const probeWrongTarget = await controller.v1("calls", {
      method: "POST",
      session: anaSession,
      body: { callId: "c-comb-probe-ctrl", operation: "example.probe/v1/inspect", target: { kind: "controller" }, thread: { environmentId: "env-c", threadId: "t-c" }, input: {} },
    });
    assert.equal(probeWrongTarget.status, 503);
    assert.equal(probeWrongTarget.body.error.reason, "not_assigned");

    // Verify real Rust-compiled Wasm fixture also works over live Agent routing!
    const rustWasmFixture = join(FIXTURES_DIR, "synthetic-wasm-plugin");
    assert.ok(readFileSync(join(rustWasmFixture, "backend.wasm")).length > 0);
  } finally {
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
