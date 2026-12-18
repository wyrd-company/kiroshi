import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createWorkerHost, isProcessRunning, readProcessStartTime } from "../src/runtime/index.mjs";
import { buildInfiniteLoopWasm } from "./support/wasm-builder.mjs";

const DRIVER = fileURLToPath(new URL("./support/crash-owner-driver.mjs", import.meta.url));
const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-crash-"));

function runOwnerUntilEvent(config, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DRIVER, JSON.stringify(config)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const events = [];
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out waiting for event in ${config.role} owner; events=${JSON.stringify(events)} stderr=${stderr}`));
    }, timeoutMs);

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        events.push(parsed);
        if (predicate(parsed)) {
          clearTimeout(timer);
          resolve({ child, event: parsed, events });
          return;
        }
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Owner exited early (${code}/${signal}) before expected event; events=${JSON.stringify(events)} stderr=${stderr}`));
    });
  });
}

async function waitForProcessExit(pid, startTime, timeoutMs = 1500) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (!isProcessRunning(pid, startTime)) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return !isProcessRunning(pid, startTime);
}

async function waitForFile(path, timeoutMs = 2000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return existsSync(path);
}

for (const role of ["controller", "agent"]) {
  test(`${role}: SIGKILL at every startup transition verifies inert bootstrap, not_loaded on starting, and unknown across a second crash on running-before-delivery`, async () => {
    const dir = scratch();
    const storeDir = join(dir, role);
    const markerFile = join(dir, "plugin-loaded.marker");
    const modulePath = join(dir, "plugin.mjs");
    writeFileSync(
      modulePath,
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(markerFile)}, "loaded");
       export function invoke() { return [0, { ran: true }]; }
       export function resume() { return [0, {}]; }`,
    );

    try {
      // 1. Kill owner before lifeline is armed (right after spawnBootstrap).
      {
        const { child, event } = await runOwnerUntilEvent(
          { role, storeDir, invocationId: `inv-${role}-pre-arm`, runtime: "javascript", modulePath, holdAtPhase: "after_spawn_bootstrap" },
          (e) => e.event === "holding" && e.phase === "after_spawn_bootstrap",
        );
        const workerPid = event.info.pid;
        const workerStart = readProcessStartTime(workerPid);
        process.kill(child.pid, "SIGKILL");
        await new Promise((r) => child.once("exit", r));
        if (workerStart) {
          assert.equal(await waitForProcessExit(workerPid, workerStart, 1000), true, "inert bootstrap exits after owner SIGKILL");
        }
        assert.equal(existsSync(markerFile), false, "no plugin code loaded before armed");
        const recoveredHost = createWorkerHost({ role, storeDir });
        const rec = await recoveredHost.recover({ applyController: false });
        assert.deepEqual(rec.reports, [], "no journal entry existed before starting commit");
        await recoveredHost.close();
      }

      // 2. Kill owner between `starting` commit and `running` commit -> recovery MUST report `not_loaded` / `not_started`.
      {
        const { child, event } = await runOwnerUntilEvent(
          { role, storeDir, invocationId: `inv-${role}-starting`, runtime: "javascript", modulePath, holdAtPhase: "after_commit_starting" },
          (e) => e.event === "holding" && e.phase === "after_commit_starting",
        );
        const { pid: workerPid, startTime: workerStart } = event.info.entry;
        process.kill(child.pid, "SIGKILL");
        await new Promise((r) => child.once("exit", r));
        assert.equal(await waitForProcessExit(workerPid, workerStart, 1000), true, "bootstrap killed by watchdog after owner SIGKILL at starting");
        assert.equal(existsSync(markerFile), false, "no plugin code loaded when killed between starting and running");

        const host1 = createWorkerHost({ role, storeDir });
        const rec1 = await host1.recover({ applyController: false });
        assert.equal(rec1.reports.length, 1);
        assert.equal(rec1.reports[0].invocationId, `inv-${role}-starting`);
        assert.equal(rec1.reports[0].outcome, "not_loaded");
        assert.equal(rec1.reports[0].progress, "not_started");
        assert.equal(isApiValue("JournalReport", rec1.reports[0]), true);

        // Simulate a second crash before acknowledgement -> report MUST survive identically!
        const host2 = createWorkerHost({ role, storeDir });
        const rec2 = await host2.recover({ applyController: false });
        assert.equal(rec2.reports.length, 1);
        assert.equal(rec2.reports[0].outcome, "not_loaded");
        assert.equal(rec2.reports[0].progress, "not_started");
        // Clear acknowledged entry before next test case.
        host2.acknowledgeJournalReports([rec2.reports[0].entryId]);
        assert.deepEqual(host2.pendingJournalReports(), []);
        await host1.close();
        await host2.close();
      }

      // 3. Kill owner after `running` commit and BEFORE module delivery -> progress MUST stay `unknown`,
      //    including after another crash before acknowledgement!
      {
        const { child, event } = await runOwnerUntilEvent(
          { role, storeDir, invocationId: `inv-${role}-running-pre-delivery`, runtime: "javascript", modulePath, holdAtPhase: "after_commit_running" },
          (e) => e.event === "holding" && e.phase === "after_commit_running",
        );
        const { pid: workerPid, startTime: workerStart } = event.info.entry;
        process.kill(child.pid, "SIGKILL");
        await new Promise((r) => child.once("exit", r));
        assert.equal(await waitForProcessExit(workerPid, workerStart, 1000), true, "bootstrap killed by watchdog after owner SIGKILL at running");
        assert.equal(existsSync(markerFile), false, "module was never delivered before owner died");

        // First restart without acknowledging (simulates crash before acknowledgement/application).
        const host1 = createWorkerHost({ role, storeDir });
        const rec1 = await host1.recover({ applyController: false });
        assert.equal(rec1.reports.length, 1);
        assert.equal(rec1.reports[0].invocationId, `inv-${role}-running-pre-delivery`);
        assert.ok(rec1.reports[0].outcome === "ended_before_restart" || rec1.reports[0].outcome === "terminated_at_restart");
        assert.equal(rec1.reports[0].progress, "unknown");
        assert.equal(isApiValue("JournalReport", rec1.reports[0]), true);

        // Second crash before acknowledgement -> progress MUST stay `unknown` and outcome `ended_before_restart`.
        const host2 = createWorkerHost({ role, storeDir });
        const rec2 = await host2.recover({ applyController: false });
        assert.equal(rec2.reports.length, 1);
        assert.equal(rec2.reports[0].outcome, "ended_before_restart");
        assert.equal(rec2.reports[0].progress, "unknown");

        if (role === "controller") {
          const applied = host2.applyControllerRecovery();
          assert.deepEqual(applied.closedEntryIds, [rec2.reports[0].entryId]);
          assert.deepEqual(host2.pendingJournalReports(), []);
          assert.equal(host2.recordedJournalReports().length, 1);
          assert.equal(host2.recordedJournalReports()[0].progress, "unknown");
        } else {
          const controllerStore = join(dir, "controller-for-ack");
          const controller = createWorkerHost({ role: "controller", storeDir: controllerStore });
          await controller.recover();
          // Simulate lost acknowledgement on first delivery, then redelivery after second crash.
          const firstDelivery = controller.recordDeliveredJournalReports(rec1.reports);
          const secondDelivery = controller.recordDeliveredJournalReports(rec2.reports);
          assert.deepEqual(firstDelivery.acknowledged, secondDelivery.acknowledged);
          assert.equal(secondDelivery.recorded.length, 1, "Controller deduplicates redelivered journal report by entryId");
          host2.acknowledgeJournalReports(secondDelivery.acknowledged);
          assert.deepEqual(host2.pendingJournalReports(), []);
          await controller.close();
        }
        await host1.close();
        await host2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${role}: SIGKILL during active JS busy-loop, Wasm busy-loop, and host-op wait kills worker within 1s and recovers progress as unknown`, async () => {
    const dir = scratch();
    const storeDir = join(dir, role);
    const jsMarker = join(dir, "js-tick.txt");
    const jsLoopMod = join(dir, "js-loop.mjs");
    writeFileSync(
      jsLoopMod,
      `import { appendFileSync } from "node:fs";
       export function invoke() {
         let i = 0;
         for (;;) {
           if (i % 50000 === 0) appendFileSync(${JSON.stringify(jsMarker)}, "tick\\n");
           i += 1;
         }
       }
       export function resume() { return [0, {}]; }`,
    );
    const wasmLoopMod = join(dir, "wasm-loop.wasm");
    writeFileSync(wasmLoopMod, buildInfiniteLoopWasm());

    const hostOpWaitMod = join(dir, "host-wait.mjs");
    writeFileSync(
      hostOpWaitMod,
      `export function invoke() { return [1, { operation: "state.read", input: { key: "k" } }]; }
       export function resume() { return [0, {}]; }`,
    );

    try {
      // A. Active JS busy-loop writing marker.
      {
        let workerIdentity = null;
        const { child } = await runOwnerUntilEvent(
          { role, storeDir, invocationId: `inv-${role}-js-loop`, runtime: "javascript", modulePath: jsLoopMod },
          (e) => {
            if (e.event === "phase" && e.phase === "after_commit_running") workerIdentity = e.info.entry;
            return e.event === "phase" && e.phase === "after_send_module";
          },
        );
        assert.equal(await waitForFile(jsMarker, 2000), true, "JS busy-loop started writing marker");
        const t0 = performance.now();
        process.kill(child.pid, "SIGKILL");
        await new Promise((r) => child.once("exit", r));
        assert.equal(await waitForProcessExit(workerIdentity.pid, workerIdentity.startTime, 1000), true, "JS busy-loop worker stopped within 1s of owner SIGKILL");
        const elapsed = performance.now() - t0;
        assert.ok(elapsed < 1000, `Worker must die within 1s, took ${elapsed}ms`);

        // Confirm marker writes stopped completely.
        const sizeAfterKill = readFileSync(jsMarker, "utf8").length;
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(readFileSync(jsMarker, "utf8").length, sizeAfterKill, "marker stopped growing after owner SIGKILL");

        const recovered = createWorkerHost({ role, storeDir });
        const rec = await recovered.recover({ applyController: false });
        assert.equal(rec.reports.length, 1);
        assert.equal(rec.reports[0].progress, "unknown");
        recovered.acknowledgeJournalReports([rec.reports[0].entryId]);
        await recovered.close();
      }

      // B. Active Wasm busy-loop.
      {
        let workerIdentity = null;
        const { child } = await runOwnerUntilEvent(
          { role, storeDir, invocationId: `inv-${role}-wasm-loop`, runtime: "wasm", modulePath: wasmLoopMod },
          (e) => {
            if (e.event === "phase" && e.phase === "after_commit_running") workerIdentity = e.info.entry;
            return e.event === "phase" && e.phase === "after_send_module";
          },
        );
        await new Promise((r) => setTimeout(r, 100));
        const t0 = performance.now();
        process.kill(child.pid, "SIGKILL");
        await new Promise((r) => child.once("exit", r));
        assert.equal(await waitForProcessExit(workerIdentity.pid, workerIdentity.startTime, 1000), true, "Wasm busy-loop worker stopped within 1s of owner SIGKILL");
        assert.ok(performance.now() - t0 < 1000);

        const recovered = createWorkerHost({ role, storeDir });
        const rec = await recovered.recover({ applyController: false });
        assert.equal(rec.reports.length, 1);
        assert.equal(rec.reports[0].progress, "unknown");
        recovered.acknowledgeJournalReports([rec.reports[0].entryId]);
        await recovered.close();
      }

      // C. Waiting on a host operation.
      {
        let workerIdentity = null;
        const { child } = await runOwnerUntilEvent(
          { role, storeDir, invocationId: `inv-${role}-host-wait`, runtime: "javascript", modulePath: hostOpWaitMod },
          (e) => {
            if (e.event === "phase" && e.phase === "after_commit_running") workerIdentity = e.info.entry;
            return e.event === "host_op_waiting";
          },
        );
        process.kill(child.pid, "SIGKILL");
        await new Promise((r) => child.once("exit", r));
        assert.equal(await waitForProcessExit(workerIdentity.pid, workerIdentity.startTime, 1000), true, "worker waiting on host op died promptly");

        const recovered = createWorkerHost({ role, storeDir });
        const rec = await recovered.recover({ applyController: false });
        assert.equal(rec.reports.length, 1);
        assert.equal(rec.reports[0].progress, "unknown");
        recovered.acknowledgeJournalReports([rec.reports[0].entryId]);
        await recovered.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("real OS recovery terminates a surviving worker matching (pid, startTime), leaves a reused PID alone, and reports ended_before_restart on a second crash", async () => {
  const dir = scratch();
  const storeDir = join(dir, "agent");
  // Spawn two real OS sleepers: one matching the recorded journal startTime, one simulating a reused PID (different startTime).
  const survivor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
  const innocent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });

  try {
    const survivorStart = readProcessStartTime(survivor.pid);
    const innocentStart = readProcessStartTime(innocent.pid);
    assert.ok(survivorStart && innocentStart);

    const seedHost = createWorkerHost({ role: "agent", storeDir });
    seedHost.journal.commit({ entryId: "e-survivor", invocationId: "inv-survivor", pid: survivor.pid, startTime: survivorStart, state: "running" });
    seedHost.journal.commit({ entryId: "e-reused", invocationId: "inv-reused", pid: innocent.pid, startTime: `${innocentStart}-old`, state: "running" });

    // First restart: kills survivor, leaves innocent process alive!
    const host1 = createWorkerHost({ role: "agent", storeDir });
    const rec1 = await host1.recover({ applyController: false });
    assert.equal(await waitForProcessExit(survivor.pid, survivorStart, 1000), true, "matching survivor was terminated");
    assert.equal(isProcessRunning(innocent.pid, innocentStart), true, "reused PID with different startTime was left untouched");

    const byId1 = Object.fromEntries(rec1.reports.map((r) => [r.entryId, r]));
    assert.equal(byId1["e-survivor"].outcome, "terminated_at_restart");
    assert.equal(byId1["e-survivor"].progress, "unknown");
    assert.equal(byId1["e-reused"].outcome, "ended_before_restart");
    assert.equal(byId1["e-reused"].progress, "unknown");

    // Second restart before acknowledgement: survivor is now reported ended_before_restart, progress still unknown.
    const host2 = createWorkerHost({ role: "agent", storeDir });
    const rec2 = await host2.recover({ applyController: false });
    const byId2 = Object.fromEntries(rec2.reports.map((r) => [r.entryId, r]));
    assert.equal(byId2["e-survivor"].outcome, "ended_before_restart");
    assert.equal(byId2["e-survivor"].progress, "unknown");
    assert.equal(byId2["e-reused"].outcome, "ended_before_restart");
    assert.equal(byId2["e-reused"].progress, "unknown");

    await host1.close();
    await host2.close();
    await seedHost.close();
  } finally {
    survivor.kill("SIGKILL");
    innocent.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
