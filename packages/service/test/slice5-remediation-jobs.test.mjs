// Focused regression tests for Slice 5 Round 1 review findings on background jobs & remote recordId:
// - Finding 1 (P0): second owner cannot hijack first owner's shared job identity or private state
// - Finding 3 (P1): shipped default-startup Controller runs automatic scheduler timer without manual tick()
// - Finding 4 (P1): exclusive Controller store lock prevents a second Controller from recovering/dispatching
// - Finding 5 (P1): server job with `environmentId: "controller"` is rejected and never runs locally
// - Finding 6 (P1): disable after due time + re-enable before tick accounts for due occurrence (delayed & restart)
// - Finding 7 (P1): remote Agent job `dispatch` frame carries `recordId` and correlates recovery reports
// - Finding 15 (P1): invalid/out-of-range `startAt` is rejected before saving, leaving store restartable
// - Finding 16 (P1): one instance per shared job and one per user for user-scoped jobs (`server` as target setting)
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  return mkdtempSync(join(tmpdir(), "kiroshi-r1-jobs-"));
}

function createR1JobPlugin(scratch) {
  return writePluginPackage(
    join(scratch, "pkg-r1-jobs"),
    {
      name: "@example/r1-jobs",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.r1jobs",
        hostApi: "^1.0.0",
        access: { required: ["state.read", "state.write"], optional: [] },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.r1jobs/v1/write",
              input: {
                type: "object",
                properties: { key: { type: "string" }, value: { type: "string" } },
                required: ["key"],
                additionalProperties: false,
              },
              result: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
                additionalProperties: false,
              },
              access: ["state.read", "state.write"],
              thread: "none",
            },
          ],
          jobs: [
            {
              name: "shared-work",
              operation: "example.r1jobs/v1/write",
              schedule: { intervalMs: 1_000 },
              scope: "shared",
              target: "controller",
              input: { key: "default-shared", value: "v1" },
            },
            {
              name: "shared-server",
              operation: "example.r1jobs/v1/write",
              schedule: { intervalMs: 5_000 },
              scope: "shared",
              target: "server",
              input: { key: "shared-srv", value: "srv" },
            },
            {
              name: "user-server",
              operation: "example.r1jobs/v1/write",
              schedule: { intervalMs: 5_000 },
              scope: "user",
              target: "server",
              input: { key: "user-srv", value: "usrv" },
            },
          ],
        },
      },
    },
    {
      "backend.mjs": `
export function invoke(msg) {
  const inp = msg.input || {};
  return [1, { operation: "state.write", input: { key: inp.key || "k", value: inp.value || "ok" } }];
}
export function resume(outcome) {
  if (outcome && outcome.error) return [2, { code: "example.r1jobs/err", message: outcome.error.message || "err" }];
  return [0, { ok: true }];
}
`,
    },
  );
}

test("Finding 3 (P1) & Finding 4 (P1): default-startup Controller runs jobs automatically without manual tick() and exclusive store lock rejects a second Controller", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();

  // Start Controller with DEFAULT jobOptions (no `tickIntervalMs` override, real clock!).
  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
  });

  try {
    // Finding 4: starting a second Controller on the SAME state directory MUST fail before recovery/dispatch!
    await assert.rejects(
      () =>
        startController({
          scratch,
          provider,
          connector: fakeServers.connector,
          owners: ["owner-1"],
          stateDir: controller.state,
        }),
      /already locked/,
    );

    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;
    const pkgDir = createR1JobPlugin(scratch);
    await installLocalPlugin(controller, anaSession, pkgDir);
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "auto", plugins: ["example.r1jobs"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "auto", selector: { kind: "controller" } });
    await setPersonalPluginEnabled(controller, anaSession, { "example.r1jobs": true });
    assert.equal((await controller.api("plugins/example.r1jobs/grants", { method: "POST", session: anaSession, body: { access: ["state.read", "state.write"] } })).status, 200);

    // Enable a 1-second job and DO NOT call tick() — default timer must run it automatically!
    const enabled = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "shared-work", intervalMs: 1_000, startAt: Date.now() + 200, input: { key: "auto-tick", value: "ran" } },
    });
    assert.equal(enabled.status, 201);

    await waitFor(
      async () => {
        const res = await controller.v1(`jobs/${encodeURIComponent(enabled.body.instanceId)}/records`, { session: anaSession });
        return res.body?.records?.some((r) => r.state === "completed");
      },
      { timeoutMs: 5_000, intervalMs: 50, label: "default timer ran job automatically without manual tick()" },
    );
  } finally {
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("Findings 1 (P0), 5, 6, 7, 15, 16: two-owner isolation, reserved server ID rejection, disable/re-enable accounting, remote recordId correlation, invalid startAt, and single instance per scope", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:47001";
  const serverB = "http://127.0.0.1:47002";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });

  let nowMs = Date.now();
  const clock = () => nowMs;

  let controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1", "owner-2"],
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
    const anaSignIn = await signIn(controller, provider);
    const anaSession = anaSignIn.done.body.session;
    const anaUserId = anaSignIn.done.body.user.userId;

    provider.setUser({ sub: "owner-2", name: "Ben CoOwner", email: "ben@example.com" });
    const benSignIn = await signIn(controller, provider);
    const benSession = benSignIn.done.body.session;
    const benUserId = benSignIn.done.body.user.userId;

    agentA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    agentB = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverB, connector: fakeServers.connector, name: "agent-b" });
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: benSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: benSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } })).status, 201);

    const pkgDir = createR1JobPlugin(scratch);
    await installLocalPlugin(controller, anaSession, pkgDir);
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "r1j", plugins: ["example.r1jobs"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "r1j", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "r1j", selector: { kind: "agent", agentId: agentA.agentId } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "r1j", selector: { kind: "agent", agentId: agentB.agentId } });
    await waitFor(async () => {
      const assign = await controller.v1("assignment", { session: anaSession });
      return (
        assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentA.agentId)?.plugins.some((p) => p.pluginId === "example.r1jobs" && p.status === "active") &&
        assign.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === agentB.agentId)?.plugins.some((p) => p.pluginId === "example.r1jobs" && p.status === "active")
      );
    }, { label: "example.r1jobs active on both agents" });

    for (const session of [anaSession, benSession]) {
      await setPersonalPluginEnabled(controller, session, { "example.r1jobs": true });
      assert.equal((await controller.api("plugins/example.r1jobs/grants", { method: "POST", session, body: { access: ["state.read", "state.write"] } })).status, 200);
    }

    // Finding 5: `environmentId: "controller"` on a `server` job is rejected (never runs locally!).
    const badServerId = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "shared-server", environmentId: "controller", startAt: nowMs + 1_000 },
    });
    assert.equal(badServerId.status, 400);

    // Finding 15: out-of-range `startAt` is rejected BEFORE saving, leaving the store clean and restartable!
    const badStartPast = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "shared-work", startAt: -1e16 },
    });
    assert.equal(badStartPast.status, 400);
    const badStartFuture = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "shared-work", startAt: 1e16 },
    });
    assert.equal(badStartFuture.status, 400);

    // Finding 1 (P0): Ana enables `shared-work`; second owner Ben CANNOT hijack Ana's running shared instance!
    const anaShared = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "shared-work", intervalMs: 5_000, startAt: nowMs + 5_000, input: { key: "ana-key", value: "from-ana" } },
    });
    assert.equal(anaShared.status, 201);
    assert.equal(anaShared.body.userId, anaUserId);

    const benHijack = await controller.api("jobs", {
      method: "POST",
      session: benSession,
      body: { pluginId: "example.r1jobs", job: "shared-work", intervalMs: 5_000, startAt: nowMs + 5_000, input: { key: "ben-injected", value: "bad" } },
    });
    assert.equal(benHijack.status, 409);

    nowMs += 5_000;
    await controller.extensions.jobs.tick(nowMs);
    let pState = JSON.parse(readFileSync(join(savedState, "controller", "plugin-state.json"), "utf8"));
    assert.equal(pState.users[anaUserId]["example.r1jobs"]["ana-key"], "from-ana");
    assert.equal(pState.users[anaUserId]["example.r1jobs"]["ben-injected"], undefined);

    // Disable first, then Ben re-enables -> switches ownership cleanly to Ben and writes ONLY to Ben's private state!
    assert.equal((await controller.api(`jobs/${encodeURIComponent(anaShared.body.instanceId)}`, { method: "DELETE", session: anaSession })).status, 200);
    const benReenable = await controller.api("jobs", {
      method: "POST",
      session: benSession,
      body: { pluginId: "example.r1jobs", job: "shared-work", intervalMs: 5_000, startAt: nowMs + 5_000, input: { key: "ben-key", value: "from-ben" } },
    });
    assert.equal(benReenable.status, 201);
    assert.equal(benReenable.body.instanceId, anaShared.body.instanceId);
    assert.equal(benReenable.body.userId, benUserId);

    nowMs += 5_000;
    await controller.extensions.jobs.tick(nowMs);
    pState = JSON.parse(readFileSync(join(savedState, "controller", "plugin-state.json"), "utf8"));
    assert.equal(pState.users[anaUserId]["example.r1jobs"]["ben-key"], undefined, "Ben's shared job must NEVER write to Ana's private state");
    assert.equal(pState.users[benUserId]["example.r1jobs"]["ben-key"], "from-ben");

    // Finding 16 & Finding 7: ONE instance per shared server job AND ONE per user for user server job;
    // changing server keeps one instance with history, and remote Agent `dispatch` carries `recordId`!
    const t1 = nowMs + 5_000;
    const sharedSrv1 = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "shared-server", environmentId: "env-a", intervalMs: 5_000, startAt: t1 },
    });
    assert.equal(sharedSrv1.status, 201);
    const sharedSrv2 = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "shared-server", environmentId: "env-b", intervalMs: 5_000, startAt: t1 },
    });
    assert.equal(sharedSrv2.status, 201);
    assert.equal(sharedSrv2.body.instanceId, sharedSrv1.body.instanceId, "shared job must have ONE installation instance across target server updates");
    assert.equal(sharedSrv2.body.environmentId, "env-b");

    // User-scoped server job: Ana gets one instance (switching env-a -> env-b keeps one instance), Ben gets his own!
    const anaUserSrvA = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "user-server", environmentId: "env-a", intervalMs: 5_000, startAt: t1 },
    });
    const anaUserSrvB = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: { pluginId: "example.r1jobs", job: "user-server", environmentId: "env-b", intervalMs: 5_000, startAt: t1 },
    });
    const benUserSrvA = await controller.api("jobs", {
      method: "POST",
      session: benSession,
      body: { pluginId: "example.r1jobs", job: "user-server", environmentId: "env-a", intervalMs: 5_000, startAt: t1 },
    });
    assert.equal(anaUserSrvA.body.instanceId, anaUserSrvB.body.instanceId);
    assert.notEqual(anaUserSrvA.body.instanceId, benUserSrvA.body.instanceId);

    const allJobsList = await controller.api("jobs", { session: anaSession });
    assert.equal(allJobsList.body.jobs.filter((j) => j.job === "shared-server").length, 1);
    assert.equal(allJobsList.body.jobs.filter((j) => j.job === "user-server" && j.userId === anaUserId).length, 1);

    // Tick at t1 -> verify remote Agent dispatch frame carries exact `recordId` and valid protocol transcript (#7)!
    nowMs = t1;
    await controller.extensions.jobs.tick(nowMs);
    const sharedSrvRecs = (await controller.v1(`jobs/${encodeURIComponent(sharedSrv2.body.instanceId)}/records`, { session: anaSession })).body.records;
    assert.equal(sharedSrvRecs.length, 1);
    assert.equal(sharedSrvRecs[0].targetKey, "env-b");
    assert.equal(sharedSrvRecs[0].state, "completed");

    const agentBTranscript = controller.extensions.agents.transcripts().findLast((t) => t.agentId === agentB.agentId);
    const jobDispatchFrame = agentBTranscript.frames.find((f) => f.message?.type === "dispatch" && f.message?.recordId === sharedSrvRecs[0].recordId);
    assert.ok(jobDispatchFrame, "Agent B dispatch frame MUST carry the committed JobRecord's exact recordId");
    assert.deepEqual(checkTranscript(agentBTranscript.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }), []);

    // Verify recovery journal report with `recordId` correlates and attaches cleanly to the settled JobRecord (#7)!
    const attached = controller.extensions.jobs.attachReport({
      entryId: "j-corr-1",
      invocationId: jobDispatchFrame.message.invocationId,
      recordId: sharedSrvRecs[0].recordId,
      outcome: "ended_before_restart",
      progress: "unknown",
    });
    assert.equal(attached, true);
    const afterReport = (await controller.v1(`jobs/${encodeURIComponent(sharedSrv2.body.instanceId)}/records`, { session: anaSession })).body;
    assert.equal(isApiValue("JobHistory", afterReport), true);
    assert.equal(afterReport.records[0].reports.length, 1);
    assert.equal(afterReport.records[0].reports[0].recordId, sharedSrvRecs[0].recordId);

    // Finding 6: T1 completed (`nextDueAt = T2 = t1 + 5000`); disable 100 ms AFTER T2, then re-enable for T3 BEFORE next tick ->
    // T2 MUST NOT be erased; it must be recorded with a non-running outcome (`denied` / `plugin_disabled`)!
    const t2 = t1 + 5_000;
    const t3 = t1 + 10_000;
    nowMs = t2 + 100;
    assert.equal((await controller.api(`jobs/${encodeURIComponent(sharedSrv2.body.instanceId)}`, { method: "DELETE", session: anaSession })).status, 200);
    assert.equal(
      (
        await controller.api("jobs", {
          method: "POST",
          session: anaSession,
          body: { pluginId: "example.r1jobs", job: "shared-server", environmentId: "env-b", intervalMs: 5_000, startAt: t3 },
        })
      ).status,
      201,
    );

    nowMs = t3;
    await controller.extensions.jobs.tick(nowMs);
    const histAfterReenable = (await controller.v1(`jobs/${encodeURIComponent(sharedSrv2.body.instanceId)}/records`, { session: anaSession })).body;
    assert.equal(isApiValue("JobHistory", histAfterReenable), true);
    const recT1 = histAfterReenable.records.find((r) => r.dueAt === new Date(t1).toISOString());
    const recT2 = histAfterReenable.records.find((r) => r.dueAt === new Date(t2).toISOString());
    const recT3 = histAfterReenable.records.find((r) => r.dueAt === new Date(t3).toISOString());
    assert.equal(recT1.state, "completed");
    assert.ok(recT2, "T2 due before disablement must NOT be erased by re-enablement");
    assert.equal(recT2.state, "denied");
    assert.equal(recT2.error.reason, "plugin_disabled");
    assert.equal(recT3.state, "completed");

    // Verify restartability cleanly after the rejected invalid `startAt` requests & re-enablement (#15, #6)!
    await controller.stop();
    nowMs = t3 + 5_000;
    controller = await startController({
      scratch,
      provider,
      connector: fakeServers.connector,
      owners: ["owner-1", "owner-2"],
      clock,
      jobOptions: { tickIntervalMs: 0 },
      stateDir: savedState,
      buildDir: savedBuild,
      listenPort: savedPort,
    });
    const afterRestart = (await controller.v1(`jobs/${encodeURIComponent(sharedSrv2.body.instanceId)}/records`, { session: anaSession })).body;
    assert.equal(isApiValue("JobHistory", afterRestart), true);
    assert.ok(afterRestart.records.some((r) => r.dueAt === new Date(t2).toISOString() && r.state === "denied"));
    assert.ok(afterRestart.records.some((r) => r.dueAt === new Date(t3 + 5_000).toISOString() && r.state === "missed"));
  } finally {
    await agentA?.agent?.stop().catch(() => {});
    await agentB?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
