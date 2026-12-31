// Focused integration tests for Task 22: Controller-owned shared, per-user, and Agent-specific
// (`server` and `assigned-agents`) background jobs across JS and Wasm runtimes, overlapping
// direct + tag bindings, Agent restarts/replacement/unavailability, immediate mid-job revocation
// and user isolation, and durable crash/restart recovery with as-of target-set history.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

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
import { buildHostOpWasm } from "./support/wasm-builder.mjs";

function makeScratch() {
  return mkdtempSync(join(tmpdir(), "kiroshi-jobs-"));
}

function createJobTestPlugins(scratch) {
  // JS plugin with shared, user, server, and assigned-agents jobs + slow connection mode for
  // mid-job revocation testing.
  const jsJobDir = writePluginPackage(
    join(scratch, "pkg-jobs-js"),
    {
      name: "@example/jobs-js",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.jobs",
        hostApi: "^1.0.0",
        uses: ["state.read", "state.write", "connection.call:job-hook"],
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.6",
          operations: [
            {
              name: "example.jobs/v1/tick-work",
              input: {
                type: "object",
                properties: {
                  key: { type: "string" },
                  owner: { enum: ["team", "person"] },
                  tag: { type: "string" },
                  slow: { type: "boolean" },
                },
                required: ["key"],
                additionalProperties: false,
              },
              result: {
                type: "object",
                properties: {
                  key: { type: "string" },
                  count: { type: "integer" },
                },
                required: ["key", "count"],
                additionalProperties: false,
              },
              access: ["state.read", "state.write"],
              thread: "none",
            },
          ],
          jobs: [
            {
              name: "shared-sweep",
              operation: "example.jobs/v1/tick-work",
              schedule: { intervalMs: 5_000 },
              scope: "shared",
              target: "controller",
              input: { key: "shared-counter", owner: "team", tag: "shared" },
            },
            {
              name: "user-sync",
              operation: "example.jobs/v1/tick-work",
              schedule: { intervalMs: 5_000 },
              scope: "user",
              target: "controller",
              input: { key: "user-counter", tag: "user" },
            },
            {
              name: "agent-specific",
              operation: "example.jobs/v1/tick-work",
              schedule: { intervalMs: 5_000 },
              scope: "shared",
              target: "server",
              input: { key: "agent-server-counter", owner: "team", tag: "server" },
            },
            {
              name: "fleet-assigned",
              operation: "example.jobs/v1/tick-work",
              schedule: { intervalMs: 5_000 },
              scope: "user",
              target: "assigned-agents",
              input: { key: "fleet-counter", tag: "fleet" },
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `
let stage = "init";
let input = {};
let nextCount = 1;
export function invoke(msg) {
  input = { owner: "person", ...msg.input };
  if (input.slow) {
    stage = "slow-hook";
    return [1, { operation: "connection.call", input: { connection: "job-hook", action: "hold", payload: { key: input.key } } }];
  }
  stage = "read";
  return [1, { operation: "state.read", input: { owner: input.owner, key: input.key } }];
}
export function resume(outcome) {
  if (outcome && outcome.error) {
    return [2, { code: "example.jobs/host_error", message: outcome.error.message || "host failed" }];
  }
  if (stage === "slow-hook") {
    stage = "write-after-slow";
    nextCount = 99;
    return [1, { operation: "state.write", input: { owner: input.owner, key: input.key, value: nextCount } }];
  }
  if (stage === "read") {
    const prev = typeof outcome.result?.value === "number" ? outcome.result.value : 0;
    nextCount = prev + 1;
    stage = "write";
    return [1, { operation: "state.write", input: { owner: input.owner, key: input.key, value: nextCount } }];
  }
  return [0, { key: input.key, count: nextCount }];
}
`,
    },
  );

  // Standalone Wasm plugin with a user-scoped background job that writes durable state.
  const wasmBytes = buildHostOpWasm({
    operation: "state.write",
    input: { key: "wasm-job-ran", value: "ok-wasm" },
  });
  const wasmJobDir = writePluginPackage(
    join(scratch, "pkg-jobs-wasm"),
    {
      name: "@example/jobs-wasm",
      version: "1.0.0",
      kiroshi: {
        pluginId: "example.wasmjobs",
        hostApi: "^1.0.0",
        access: { required: ["state.write"], optional: [] },
        backend: {
          runtime: "wasm",
          module: "backend.wasm",
          backendContract: "1.0",
          operations: [
            {
              name: "example.wasmjobs/v1/write-mark",
              input: { type: "object", additionalProperties: true },
              result: { type: "object", additionalProperties: true },
              access: ["state.write"],
              thread: "none",
            },
          ],
          jobs: [
            {
              name: "wasm-mark",
              operation: "example.wasmjobs/v1/write-mark",
              schedule: { intervalMs: 5_000 },
              scope: "user",
              target: "controller",
              input: {},
            },
          ],
        },
      },
    },
    { "backend.wasm": wasmBytes },
  );

  return { jsJobDir, wasmJobDir };
}

test("shared, per-user, and Agent-specific jobs run without duplication across overlapping bindings, Agent restarts/replacement, and isolate mid-job revocation", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:44001";
  const serverB = "http://127.0.0.1:44002";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });

  let nowMs = Date.now();
  const clock = () => nowMs;

  const heldSlowCalls = new Map(); // key -> { resolve, aborted }
  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    clock,
    jobOptions: { tickIntervalMs: 0 },
    extraOptions: { "pairing-origins": JSON.stringify(["https://jobhook.example"]) },
    connectionExecutor: async ({ payload, signal }) =>
      new Promise((resolve, reject) => {
        const entry = { resolve, aborted: false };
        heldSlowCalls.set(payload?.key, entry);
        const onAbort = () => {
          entry.aborted = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
  });

  let agentA = null;
  let agentB = null;
  let replacementAgentA = null;
  try {
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSignIn = await signIn(controller, provider);
    const anaSession = anaSignIn.done.body.session;
    const anaUserId = anaSignIn.done.body.user.userId;

    provider.setUser({ sub: "user-2", name: "Ben User", email: "ben@example.com" });
    const benSignIn = await signIn(controller, provider);
    const benSession = benSignIn.done.body.session;
    const benUserId = benSignIn.done.body.user.userId;

    agentA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    agentB = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverB, connector: fakeServers.connector, name: "agent-b" });

    // Pair Ana with both Server A and Server B; pair Ben with Server B.
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: benSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } })).status, 201);

    assert.equal(
      (await controller.api("connections", { method: "POST", session: anaSession, body: { name: "job-hook", url: "https://jobhook.example/hold", allowedActions: ["hold"] } })).status,
      201,
    );

    const { jsJobDir, wasmJobDir } = createJobTestPlugins(scratch);
    await installLocalPlugin(controller, anaSession, jsJobDir);
    await installLocalPlugin(controller, anaSession, wasmJobDir);

    // Bind plugins to Controller AND to both Agents via overlapping tag + direct bindings!
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "jobs-policy", plugins: ["example.jobs", "example.wasmjobs"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "jobs-policy", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: agentA.agentId, tags: ["workers"] });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: agentB.agentId, tags: ["workers"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "jobs-policy", selector: { kind: "tag", tag: "workers" } });
    // Direct binding overlapping tag binding on agentA -> MUST NOT duplicate assigned-agents runs!
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "jobs-policy", selector: { kind: "agent", agentId: agentA.agentId } });

    await waitFor(async () => {
      const assign = await controller.v1("assignment", { session: anaSession });
      const activeA = assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentA.agentId)?.plugins.some((p) => p.pluginId === "example.jobs" && p.status === "active");
      const activeB = assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentB.agentId)?.plugins.some((p) => p.pluginId === "example.jobs" && p.status === "active");
      return activeA && activeB;
    }, { label: "example.jobs active on agent-a and agent-b" });

    for (const session of [anaSession, benSession]) {
      await setPersonalPluginEnabled(controller, session, { "example.jobs": true, "example.wasmjobs": true });
      assert.equal((await controller.api("plugins/example.jobs/grants", { method: "POST", session, body: { access: ["state.read", "state.write", "connection.call:job-hook"] } })).status, 200);
      assert.equal((await controller.api("plugins/example.wasmjobs/grants", { method: "POST", session, body: { access: ["state.write"] } })).status, 200);
    }

    // 1. Non-owner Ben CANNOT enable a `shared` job (`403 denied not_owner`).
    const benSharedAttempt = await controller.api("jobs", {
      method: "POST",
      session: benSession,
      body: { pluginId: "example.jobs", job: "shared-sweep", startAt: nowMs + 5_000 },
    });
    assert.equal(benSharedAttempt.status, 403);
    assert.equal(benSharedAttempt.body.error.reason, "not_owner");

    // 2. Enable shared job (Controller), user job (JS + Wasm), Agent-specific `server` job (env-a),
    //    and `assigned-agents` job (Ana paired with env-a & env-b, overlapping direct + tag bindings!).
    const sharedJob = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.jobs", job: "shared-sweep", startAt: nowMs + 5_000 },
    });
    assert.equal(sharedJob.status, 201);

    const wasmJob = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.wasmjobs", job: "wasm-mark", startAt: nowMs + 5_000 },
    });
    assert.equal(wasmJob.status, 201);

    const serverAJob = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.jobs", job: "agent-specific", environmentId: "env-a", startAt: nowMs + 5_000 },
    });
    assert.equal(serverAJob.status, 201);

    const fleetJob = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.jobs", job: "fleet-assigned", startAt: nowMs + 5_000 },
    });
    assert.equal(fleetJob.status, 201);

    // Advance clock to first due time and tick!
    nowMs += 5_000;
    await controller.extensions.jobs.tick(nowMs);

    // Verify every job history validates against contract `JobHistory` schema and ran cleanly.
    const checkRecords = async (session, instanceId) => {
      const res = await controller.v1(`jobs/${encodeURIComponent(instanceId)}/records`, { session });
      assert.equal(res.status, 200);
      assert.equal(isApiValue("JobHistory", res.body), true);
      return res.body.records;
    };

    const sharedRecs = await checkRecords(anaSession, sharedJob.body.instanceId);
    assert.equal(sharedRecs.length, 1);
    assert.equal(sharedRecs[0].targetKey, "controller");
    assert.equal(sharedRecs[0].state, "completed");

    const wasmRecs = await checkRecords(anaSession, wasmJob.body.instanceId);
    assert.equal(wasmRecs.length, 1);
    assert.equal(wasmRecs[0].state, "completed");

    const serverARecs = await checkRecords(anaSession, serverAJob.body.instanceId);
    assert.equal(serverARecs.length, 1);
    assert.equal(serverARecs[0].targetKey, "env-a");
    assert.equal(serverARecs[0].state, "completed");

    // Overlapping direct + tag bindings on env-a + tag binding on env-b -> EXACTLY 2 records (env-a, env-b), zero duplicates!
    const fleetRecs = await checkRecords(anaSession, fleetJob.body.instanceId);
    assert.equal(fleetRecs.length, 2);
    assert.deepEqual(fleetRecs.map((r) => r.targetKey), ["env-a", "env-b"]);
    assert.ok(fleetRecs.every((r) => r.state === "completed"));

    // Access control on `GET /api/v1/jobs/:instanceId/records`: Ben cannot read Ana's records!
    const benReadAna = await controller.v1(`jobs/${encodeURIComponent(fleetJob.body.instanceId)}/records`, { session: benSession });
    assert.equal(benReadAna.status, 403);
    assert.equal(benReadAna.body.error.reason, "not_owner");

    // Verify durable state written by both JS and Wasm jobs on Controller store.
    const pluginState = JSON.parse(readFileSync(join(controller.state, "controller", "plugin-state.json"), "utf8"));
    // The team's jobs keep the team's data, whoever enabled them.
    assert.equal(pluginState.team["example.jobs"]["shared-counter"], 1);
    assert.equal(pluginState.team["example.jobs"]["agent-server-counter"], 1);
    assert.equal(pluginState.users[anaUserId]["example.jobs"]["shared-counter"], undefined);
    assert.ok(pluginState.users[anaUserId]["example.jobs"]["fleet-counter"] >= 1);
    assert.equal(pluginState.users[anaUserId]["example.wasmjobs"]["wasm-job-ran"], "ok-wasm");

    // 3. Agent-specific (`server`) job NEVER redirects when Agent A disconnects — records `unavailable`!
    await agentA.agent.stop();
    await waitFor(async () => {
      const list = await controller.v1("agents", { session: anaSession });
      return list.body.agents.find((a) => a.agentId === agentA.agentId)?.connected === false;
    }, { label: "agent-a disconnected" });

    nowMs += 5_000;
    await controller.extensions.jobs.tick(nowMs);
    const serverAAfterDown = await checkRecords(anaSession, serverAJob.body.instanceId);
    assert.equal(serverAAfterDown.length, 2);
    assert.equal(serverAAfterDown[1].targetKey, "env-a");
    assert.equal(serverAAfterDown[1].state, "unavailable");
    assert.equal(serverAAfterDown[1].error.reason, "agent_disconnected");

    // 4. Replace Agent A with a new Agent for the SAME server identity `env-a` -> keeps targetKey `env-a` and runs!
    replacementAgentA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a-replacement" });
    // Pair Ana through the replacement Agent (old Agent's pairings ended on replacement).
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);
    await waitFor(async () => {
      const assign = await controller.v1("assignment", { session: anaSession });
      return assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === replacementAgentA.agentId)?.plugins.some((p) => p.pluginId === "example.jobs" && p.status === "active");
    }, { label: "example.jobs active on replacement agent-a" });

    nowMs += 5_000;
    await controller.extensions.jobs.tick(nowMs);
    const serverAAfterReplace = await checkRecords(anaSession, serverAJob.body.instanceId);
    assert.equal(serverAAfterReplace.length, 3);
    assert.equal(serverAAfterReplace[2].targetKey, "env-a");
    assert.equal(serverAAfterReplace[2].state, "completed");

    // 5. Removing the last binding for replacement Agent A stops the plugin's `server` job with `not_assigned`!
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: replacementAgentA.agentId, tags: [] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.remove", id: `jobs-policy:agent:${replacementAgentA.agentId}` });
    nowMs += 5_000;
    await controller.extensions.jobs.tick(nowMs);
    const serverAAfterUnbind = await checkRecords(anaSession, serverAJob.body.instanceId);
    assert.equal(serverAAfterUnbind.length, 4);
    assert.equal(serverAAfterUnbind[3].state, "unavailable");
    assert.equal(serverAAfterUnbind[3].error.reason, "not_assigned");

    // 6. Mid-job revocation isolation: Ben's slow job & Ana's slow job run concurrently; revoking Ben's
    //    grant interrupts Ben immediately, discards late output, and lets Ana finish cleanly!
    const benSlow = await controller.api("jobs", {
      method: "POST",
      session: benSession,
      body: { pluginId: "example.jobs", job: "user-sync", input: { key: "ben-slow", slow: true }, startAt: nowMs + 5_000 },
    });
    const anaSlow = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.jobs", job: "user-sync", input: { key: "ana-slow", slow: true }, startAt: nowMs + 5_000 },
    });
    assert.equal(benSlow.status, 201);
    assert.equal(anaSlow.status, 201);

    nowMs += 5_000;
    const tickPromise = controller.extensions.jobs.tick(nowMs);
    await waitFor(() => heldSlowCalls.has("ben-slow") && heldSlowCalls.has("ana-slow"), { label: "both slow jobs in flight" });

    // Revoke Ben's `state.write` grant mid-job!
    assert.equal((await controller.api("plugins/example.jobs/grants", { method: "DELETE", session: benSession, body: { access: ["state.write"] } })).status, 200);
    await waitFor(() => heldSlowCalls.get("ben-slow")?.aborted === true, { label: "ben slow job aborted immediately" });

    // Late resolution for Ben's hook MUST be discarded; Ana's hook completes cleanly!
    heldSlowCalls.get("ben-slow").resolve({ late: true });
    heldSlowCalls.get("ana-slow").resolve({ ok: true });
    await tickPromise;

    const benRecs = await checkRecords(benSession, benSlow.body.instanceId);
    assert.equal(benRecs[0].state, "interrupted");
    assert.equal(benRecs[0].error.reason, "access_revoked");

    const anaSlowRecs = await checkRecords(anaSession, anaSlow.body.instanceId);
    assert.equal(anaSlowRecs[0].state, "completed");

    // Confirm Ben's late output was discarded while Ana's output was written!
    const afterState = JSON.parse(readFileSync(join(controller.state, "controller", "plugin-state.json"), "utf8"));
    assert.equal(afterState.users[benUserId]?.["example.jobs"]?.["ben-slow"], undefined);
    assert.equal(afterState.users[anaUserId]["example.jobs"]["ana-slow"], 99);

    // Next tick: Ben is denied (`grant_missing`), Ana keeps running!
    heldSlowCalls.clear();
    nowMs += 5_000;
    const nextTickPromise = controller.extensions.jobs.tick(nowMs);
    await waitFor(() => heldSlowCalls.has("ana-slow"), { label: "ana second run" });
    heldSlowCalls.get("ana-slow").resolve({ ok: true });
    await nextTickPromise;
    const benRecs2 = await checkRecords(benSession, benSlow.body.instanceId);
    assert.equal(benRecs2[1].state, "denied");
    assert.equal(benRecs2[1].error.reason, "grant_missing");
  } finally {
    await agentA?.agent?.stop().catch(() => {});
    await replacementAgentA?.agent?.stop().catch(() => {});
    await agentB?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("durable job recovery handles pairing removal after due time (denied dispatch vs missed recovery), crash before commit, and crash between targets without replay", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:44101";
  const serverB = "http://127.0.0.1:44102";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });

  let nowMs = Date.now(); // Deterministic advancing clock starting from current wall time.
  const clock = () => nowMs;

  let controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
    clock,
    jobOptions: { tickIntervalMs: 0 },
  });
  const savedState = controller.state;
  const savedPort = controller.port;
  const savedBuild = join(scratch, `build-${savedPort}`);

  let agentA = null;
  let agentB = null;
  try {
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;

    agentA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    agentB = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverB, connector: fakeServers.connector, name: "agent-b" });

    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } })).status, 201);

    const { jsJobDir } = createJobTestPlugins(scratch);
    await installLocalPlugin(controller, anaSession, jsJobDir);
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "rec-policy", plugins: ["example.jobs"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "rec-policy", selector: { kind: "agent", agentId: agentA.agentId } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "rec-policy", selector: { kind: "agent", agentId: agentB.agentId } });

    await waitFor(async () => {
      const assign = await controller.v1("assignment", { session: anaSession });
      return (
        assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentA.agentId)?.plugins.some((p) => p.status === "active") &&
        assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentB.agentId)?.plugins.some((p) => p.status === "active")
      );
    }, { label: "example.jobs active on both agents" });

    await setPersonalPluginEnabled(controller, anaSession, { "example.jobs": true });
    assert.equal((await controller.api("plugins/example.jobs/grants", { method: "POST", session: anaSession, body: { access: ["state.read", "state.write", "connection.call:job-hook"] } })).status, 200);

    // Schedule `assigned-agents` job with first due time T1 = nowMs + 5_000, T2 = nowMs + 10_000, T3 = nowMs + 15_000.
    const t1 = nowMs + 5_000;
    const t2 = nowMs + 10_000;
    const t3 = nowMs + 15_000;
    const fleetJob = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.jobs", job: "fleet-assigned", intervalMs: 5_000, startAt: t1 },
    });
    assert.equal(fleetJob.status, 201);
    const instanceId = fleetJob.body.instanceId;

    // CASE 1: Crash BETWEEN targets on T1!
    // Commit both [env-a, env-b] atomically, let env-a dispatch & complete, then throw before env-b dispatches!
    nowMs = t1;
    let seenCount = 0;
    await assert.rejects(
      () =>
        controller.extensions.jobs.tick(nowMs, {
          onBeforeRecordDispatch: (rec) => {
            seenCount += 1;
            if (seenCount === 2) throw new Error("SIMULATED_CRASH_BETWEEN_TARGETS");
          },
        }),
      /SIMULATED_CRASH_BETWEEN_TARGETS/,
    );
    // Let the already-dispatched env-a promise settle before restarting Controller.
    await waitFor(() => {
      const raw = JSON.parse(readFileSync(join(savedState, "controller", "jobs.json"), "utf8"));
      return raw.records.find((r) => r.targetKey === "env-a")?.state === "completed";
    }, { label: "env-a completed before restart" });

    // CASE 2: Crash BEFORE commit on T2, AND pairing with env-a is removed AFTER T2!
    // First remove env-a pairing at T2 + 100 while T2 has NOT committed yet -> on restart at T2 + 500,
    // recovery uses as-of history at T2 (when env-a WAS paired!) and marks BOTH env-a and env-b `missed`!
    nowMs = t2 + 100;
    assert.equal((await controller.api("pairings/env-a", { method: "DELETE", session: anaSession })).status, 200);

    // Stop Controller (simulating crash before T2 committed, with env-b from T1 still `pending`).
    await controller.stop();

    // Also inject a `dispatching` record into the stopped Controller's store to prove recovery marks it `interrupted`!
    const jobsFilePath = join(savedState, "controller", "jobs.json");
    const rawBeforeCrash = JSON.parse(readFileSync(jobsFilePath, "utf8"));
    rawBeforeCrash.records.push({
      recordId: "rec-crash-dispatching",
      instanceId,
      dueAt: new Date(t1 - 1_000).toISOString(),
      targetKey: "env-a",
      revision: rawBeforeCrash.records[0].revision,
      state: "dispatching",
    });
    writeFileSync(jobsFilePath, `${JSON.stringify(rawBeforeCrash, null, 2)}\n`);

    // Restart Controller at T2 + 500 using the EXACT same state dir!
    nowMs = t2 + 500;
    controller = await startController({
      scratch,
      provider,
      connector: fakeServers.connector,
      owners: ["owner-1"],
      clock,
      jobOptions: { tickIntervalMs: 0 },
      stateDir: savedState,
      buildDir: savedBuild,
      listenPort: savedPort,
    });

    const recoveredRes = await controller.v1(`jobs/${encodeURIComponent(instanceId)}/records`, { session: anaSession });
    assert.equal(recoveredRes.status, 200);
    assert.equal(isApiValue("JobHistory", recoveredRes.body), true);
    const recs = recoveredRes.body.records;

    // 1) Synthetic open `dispatching` record became `interrupted` (`controller_restart`).
    const crashDisp = recs.find((r) => r.recordId === "rec-crash-dispatching");
    assert.equal(crashDisp.state, "interrupted");
    assert.equal(crashDisp.error.reason, "controller_restart");

    // 2) T1 env-a stayed `completed` (NEVER replayed!), T1 env-b (`pending` at crash) became `missed`!
    const t1Iso = new Date(t1).toISOString();
    const t1EnvA = recs.find((r) => r.dueAt === t1Iso && r.targetKey === "env-a");
    const t1EnvB = recs.find((r) => r.dueAt === t1Iso && r.targetKey === "env-b");
    assert.equal(t1EnvA.state, "completed");
    assert.equal(t1EnvB.state, "missed");
    assert.equal(t1EnvB.missedReason, "controller_restart");

    // 3) T2 (uncommitted before crash, pairing removed AFTER T2!) recovered BOTH env-a and env-b as `missed`!
    const t2Iso = new Date(t2).toISOString();
    const t2Recs = recs.filter((r) => r.dueAt === t2Iso);
    assert.deepEqual(t2Recs.map((r) => r.targetKey).sort(), ["env-a", "env-b"]);
    assert.ok(t2Recs.every((r) => r.state === "missed" && r.missedReason === "controller_restart"));

    // CASE 3: Delayed tick with pairing removal AFTER due time T3 -> `denied` (`no_pairing`) on dispatch!
    // Wait for Agent B to reconnect to the restarted Controller.
    await waitFor(async () => {
      const list = await controller.v1("agents", { session: anaSession });
      return list.body.agents.find((a) => a.agentId === agentB.agentId)?.ready === true;
    }, { label: "agent-b reconnected after controller restart" });

    // Remove env-b pairing AFTER T3 has passed, then run a delayed tick at T3 + 200!
    // At T3, env-b WAS paired (and env-a was NOT paired), so T3's as-of target set is [env-b].
    // Just before dispatch at T3 + 200, env-b's pairing is gone -> ends `denied` (`no_pairing`) without running!
    nowMs = t3 + 100;
    assert.equal((await controller.api("pairings/env-b", { method: "DELETE", session: anaSession })).status, 200);
    nowMs = t3 + 200;
    await controller.extensions.jobs.tick(nowMs);

    const afterT3Res = await controller.v1(`jobs/${encodeURIComponent(instanceId)}/records`, { session: anaSession });
    const t3Iso = new Date(t3).toISOString();
    const t3Recs = afterT3Res.body.records.filter((r) => r.dueAt === t3Iso);
    assert.equal(t3Recs.length, 1);
    assert.equal(t3Recs[0].targetKey, "env-b");
    assert.equal(t3Recs[0].state, "denied");
    assert.equal(t3Recs[0].error.reason, "no_pairing");
  } finally {
    await agentA?.agent?.stop().catch(() => {});
    await agentB?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
