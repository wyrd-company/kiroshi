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
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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

    // Round 2 Finding 2 (P1): advance past due time -> reschedule (commits `pending` record) ->
    // disable (`DELETE`) -> `tick()` MUST NOT dispatch the pending record and MUST produce zero side effects!
    // `shared-work` was enabled under Ben earlier; disable it first so Ana can enable a clean schedule.
    assert.equal((await controller.api(`jobs/${encodeURIComponent(anaShared.body.instanceId)}`, { method: "DELETE", session: anaSession })).status, 200);
    const r2DueAt = nowMs + 5_000;
    const r2Enabled = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: {
        pluginId: "example.r1jobs",
        job: "shared-work",
        intervalMs: 5_000,
        startAt: r2DueAt,
        input: { key: "r2-never-run", value: "should-not-write" },
      },
    });
    assert.equal(r2Enabled.status, 201);
    const r2Id = r2Enabled.body.instanceId;

    // 1. Advance clock past `r2DueAt` without ticking.
    nowMs = r2DueAt + 100;
    // 2. Reschedule -> commits a `pending` record for `r2DueAt`.
    const r2Rescheduled = await controller.api("jobs", {
      method: "POST",
      session: anaSession,
      body: {
        pluginId: "example.r1jobs",
        job: "shared-work",
        intervalMs: 5_000,
        startAt: nowMs + 5_000,
        input: { key: "r2-never-run", value: "should-not-write" },
      },
    });
    assert.equal(r2Rescheduled.status, 201);
    const beforeDisable = (await controller.v1(`jobs/${encodeURIComponent(r2Id)}/records`, { session: anaSession })).body.records;
    const pendingRec = beforeDisable.find((r) => r.dueAt === new Date(r2DueAt).toISOString());
    assert.ok(pendingRec, "rescheduling after due time commits a pending record");
    assert.equal(pendingRec.state, "pending");

    // 3. Disable (`DELETE`) -> MUST immediately settle the pending record as `denied` (`plugin_disabled`).
    assert.equal((await controller.api(`jobs/${encodeURIComponent(r2Id)}`, { method: "DELETE", session: anaSession })).status, 200);
    const afterDisable = (await controller.v1(`jobs/${encodeURIComponent(r2Id)}/records`, { session: anaSession })).body.records;
    const deniedRec = afterDisable.find((r) => r.recordId === pendingRec.recordId);
    assert.equal(deniedRec.state, "denied");
    assert.equal(deniedRec.error.reason, "plugin_disabled");

    // 4. Subsequent `tick()` (and even re-enablement + tick before next due time) MUST NOT dispatch it!
    await controller.extensions.jobs.tick(nowMs);
    const afterTick = (await controller.v1(`jobs/${encodeURIComponent(r2Id)}/records`, { session: anaSession })).body.records;
    assert.equal(afterTick.find((r) => r.recordId === pendingRec.recordId).state, "denied");
    const stateAfterR2Disable = JSON.parse(readFileSync(join(savedState, "controller", "plugin-state.json"), "utf8"));
    assert.equal(stateAfterR2Disable.users?.[anaUserId]?.["example.r1jobs"]?.["r2-never-run"], undefined, "disabled pending record must produce zero worker side effects");
  } finally {
    await agentA?.agent?.stop().catch(() => {});
    await agentB?.agent?.stop().catch(() => {});
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("Round 2 Finding 1 (P1): two simultaneous OS processes racing acquireStoreLock never both succeed and winner keeps live lock", async () => {
  const scratch = makeScratch();
  const storeModuleUrl = pathToFileURL(resolve(fileURLToPath(new URL("../src/extensions/store.mjs", import.meta.url)))).href;

  const workerCode = `
import { createInterface } from "node:readline";
import { acquireStoreLock } from ${JSON.stringify(storeModuleUrl)};

const held = new Map();
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.op === "acquire") {
    const target = BigInt(cmd.startAtNs);
    while (process.hrtime.bigint() < target) {
      // tight barrier so both OS processes hit linkSync at the same instant
    }
    try {
      const lock = acquireStoreLock(cmd.dir);
      held.set(cmd.round, lock);
      process.stdout.write(JSON.stringify({ round: cmd.round, outcome: "acquired", pid: process.pid }) + "\\n");
    } catch (err) {
      process.stdout.write(JSON.stringify({ round: cmd.round, outcome: "error", pid: process.pid, message: err.message }) + "\\n");
    }
  } else if (cmd.op === "release") {
    const lock = held.get(cmd.round);
    if (lock) {
      lock.release();
      held.delete(cmd.round);
    }
    process.stdout.write(JSON.stringify({ round: cmd.round, outcome: "released", pid: process.pid }) + "\\n");
  }
});
`;

  function spawnLockWorker() {
    const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = createInterface({ input: child.stdout });
    const pending = [];
    const queued = [];
    rl.on("line", (line) => {
      const parsed = JSON.parse(line);
      if (pending.length > 0) pending.shift()(parsed);
      else queued.push(parsed);
    });
    const nextMessage = () =>
      queued.length > 0
        ? Promise.resolve(queued.shift())
        : new Promise((resolveMsg, rejectMsg) => {
            const onExit = (code) => rejectMsg(new Error(`lock worker exited early with code ${code}`));
            child.once("exit", onExit);
            pending.push((msg) => {
              child.off("exit", onExit);
              resolveMsg(msg);
            });
          });
    const send = (obj) => {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    };
    const stop = () => {
      rl.close();
      child.stdin.end();
      child.kill("SIGTERM");
    };
    return { child, send, nextMessage, stop };
  }

  const workerA = spawnLockWorker();
  const workerB = spawnLockWorker();
  try {
    // Run 30 simultaneous rounds across all three initial states:
    // - rounds 0..9: empty store dir (strictly 1 winner)
    // - rounds 10..19: stale dead-PID `controller.lock` (strictly 1 winner)
    // - rounds 20..29: BOTH stale dead-PID `controller.lock` AND stale dead-PID `controller.lock.reclaim`
    //   (fail closed: 0 winners, zero double acquisitions even under a 1 ms barrier)
    for (let round = 0; round < 30; round += 1) {
      const dir = join(scratch, `race-${round}`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const hasStaleLock = round >= 10;
      const hasStaleGate = round >= 20;
      if (hasStaleLock) {
        writeFileSync(
          join(dir, "controller.lock"),
          `${JSON.stringify({ pid: 999_999_991, lockId: `stale-${round}`, acquiredAt: new Date(0).toISOString() })}\n`,
          { mode: 0o600 },
        );
      }
      if (hasStaleGate) {
        writeFileSync(
          join(dir, "controller.lock.reclaim"),
          `${JSON.stringify({ pid: 999_999_992, lockId: "gate", acquiredAt: new Date(0).toISOString() })}\n`,
          { mode: 0o600 },
        );
      }

      const barrierNs = round >= 25 ? 1_000_000n : 15_000_000n;
      const startAtNs = (process.hrtime.bigint() + barrierNs).toString();
      workerA.send({ op: "acquire", round, dir, startAtNs });
      workerB.send({ op: "acquire", round, dir, startAtNs });

      const [resA, resB] = await Promise.all([workerA.nextMessage(), workerB.nextMessage()]);
      const results = [resA, resB];
      const winners = results.filter((r) => r.outcome === "acquired");
      const losers = results.filter((r) => r.outcome === "error");

      if (hasStaleGate) {
        assert.equal(winners.length, 0, `round ${round} (stale gate): expected fail-closed 0 winners, got ${JSON.stringify(results)}`);
        assert.equal(losers.length, 2, `round ${round} (stale gate): expected both processes to fail closed`);
        for (const loser of losers) {
          assert.match(loser.message, /already locked/);
          assert.match(loser.message, /abandoned recovery gate/);
        }
        continue;
      }

      assert.equal(winners.length, 1, `round ${round}: expected strictly 1 winner, got ${JSON.stringify(results)}`);
      assert.equal(losers.length, 1, `round ${round}: expected strictly 1 loser, got ${JSON.stringify(results)}`);
      assert.match(losers[0].message, /already locked/);

      // While the winner STILL holds the lock (after the loser has already finished), the lock file
      // on disk MUST still exist and contain the exact winner's PID.
      const onDisk = JSON.parse(readFileSync(join(dir, "controller.lock"), "utf8"));
      assert.equal(onDisk.pid, winners[0].pid, `round ${round}: winner lock must remain intact while held`);

      // Release from the winner only after verifying the loser failed and the lock stayed intact.
      const winnerWorker = winners[0].pid === workerA.child.pid ? workerA : workerB;
      winnerWorker.send({ op: "release", round });
      const released = await winnerWorker.nextMessage();
      assert.equal(released.outcome, "released");
    }
  } finally {
    workerA.stop();
    workerB.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
});
