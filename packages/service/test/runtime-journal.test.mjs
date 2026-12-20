import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue, startWorker } from "@wyrd-company/kiroshi-service-contract";

import { createWorkerJournal } from "../src/runtime/journal.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-journal-"));

test("worker journal enforces private permissions, startWorker ordering, and clean ended removal", async () => {
  const dir = scratch();
  try {
    const journal = createWorkerJournal({ dir: join(dir, "controller"), role: "controller" });
    const steps = [];
    const entry = await startWorker(
      {
        createLifeline: async () => void steps.push("createLifeline"),
        spawnBootstrap: async () => void steps.push("spawnBootstrap"),
        awaitArmed: async () => {
          steps.push("awaitArmed");
          return { pid: 55001, startTime: "1001" };
        },
        commit: async (next) => {
          steps.push(`commit:${next.state}`);
          journal.commit(next);
        },
        sendModule: async () => void steps.push("sendModule"),
      },
      "entry-1",
      "inv-1",
      "rec-1",
    );

    assert.deepEqual(steps, ["createLifeline", "spawnBootstrap", "awaitArmed", "commit:starting", "commit:running", "sendModule"]);
    assert.equal(entry.state, "running");
    assert.equal(statSync(journal.dir).mode & 0o777, 0o700);
    assert.equal(statSync(journal.file).mode & 0o777, 0o600);
    assert.equal(journal.entries().length, 1);
    assert.equal(journal.entries()[0].state, "running");

    journal.commit({ ...entry, state: "ended" });
    assert.deepEqual(journal.entries(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("journal recovery distinguishes starting (not_loaded), running alive/dead, reused PID, and survives a second crash before acknowledgement", async () => {
  const dir = scratch();
  try {
    const agentDir = join(dir, "agent");
    const controllerDir = join(dir, "controller");
    const agentJournal = createWorkerJournal({ dir: agentDir, role: "agent" });

    agentJournal.commit({ entryId: "e-start", invocationId: "inv-start", pid: 4001, startTime: "t1", state: "starting" });
    agentJournal.commit({ entryId: "e-alive", invocationId: "inv-alive", pid: 4002, startTime: "t2", state: "running" });
    agentJournal.commit({ entryId: "e-reused", invocationId: "inv-reused", pid: 4003, startTime: "t3", state: "running" });

    const killed = [];
    const aliveSet = new Set(["4002@t2", "4003@t999"]); // 4003 has a different startTime (reused PID)
    const isRunning = (pid, startTime) => aliveSet.has(`${pid}@${startTime}`);
    const terminate = async (pid, startTime) => {
      killed.push(`${pid}@${startTime}`);
      aliveSet.delete(`${pid}@${startTime}`);
      return { terminated: true, alreadyGone: false };
    };

    // First restart: kills 4002@t2, leaves reused PID 4003@t999 alone, persists all 3 reports.
    const first = await createWorkerJournal({ dir: agentDir, role: "agent" }).recover({ isRunning, terminate });
    assert.deepEqual(killed, ["4002@t2"]);
    assert.deepEqual(
      first.reports.map(({ entryId, outcome, progress }) => ({ entryId, outcome, progress })),
      [
        { entryId: "e-start", outcome: "not_loaded", progress: "not_started" },
        { entryId: "e-alive", outcome: "terminated_at_restart", progress: "unknown" },
        { entryId: "e-reused", outcome: "ended_before_restart", progress: "unknown" },
      ],
    );
    for (const report of first.reports) assert.equal(isApiValue("JournalReport", report), true);

    // Controller records them, but suppose the acknowledgement is lost before reaching the Agent.
    const controllerJournal = createWorkerJournal({ dir: controllerDir, role: "controller" });
    const delivered1 = controllerJournal.recordDeliveredReports(first.reports);
    assert.deepEqual(delivered1.acknowledged, ["e-start", "e-alive", "e-reused"]);

    // Second crash of the Agent before acknowledgement: e-alive is now ended_before_restart, progress stays unknown!
    const second = await createWorkerJournal({ dir: agentDir, role: "agent" }).recover({ isRunning, terminate });
    assert.deepEqual(second.terminated, []);
    assert.deepEqual(
      second.reports.map(({ entryId, outcome, progress }) => ({ entryId, outcome, progress })),
      [
        { entryId: "e-start", outcome: "not_loaded", progress: "not_started" },
        { entryId: "e-alive", outcome: "ended_before_restart", progress: "unknown" },
        { entryId: "e-reused", outcome: "ended_before_restart", progress: "unknown" },
      ],
    );

    // Redelivery to Controller keeps the first recorded outcome (deduplicated by entryId) and acknowledges all again.
    const delivered2 = controllerJournal.recordDeliveredReports(second.reports);
    assert.deepEqual(delivered2.acknowledged, ["e-start", "e-alive", "e-reused"]);
    assert.equal(delivered2.recorded.find((r) => r.entryId === "e-alive")?.outcome, "terminated_at_restart");
    assert.equal(delivered2.recorded.length, 3);

    // Partial acknowledgement removes only acknowledged entries; unknown IDs delete nothing.
    const agentReloaded = createWorkerJournal({ dir: agentDir, role: "agent" });
    assert.equal(agentReloaded.acknowledge(["does-not-exist"]).length, 3);
    assert.deepEqual(agentReloaded.acknowledge(["e-start"]).map((e) => e.entryId), ["e-alive", "e-reused"]);
    assert.deepEqual(agentReloaded.acknowledge(["e-alive", "e-reused"]), []);
    assert.deepEqual(agentReloaded.pendingReports(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Controller applies its own recovery reports and closes entries in one atomic transaction", async () => {
  const dir = scratch();
  try {
    const controllerDir = join(dir, "controller");
    const journal = createWorkerJournal({ dir: controllerDir, role: "controller" });
    journal.commit({ entryId: "c1", invocationId: "inv-c1", pid: 7001, startTime: "s1", state: "starting" });
    journal.commit({ entryId: "c2", invocationId: "inv-c2", pid: 7002, startTime: "s2", state: "running" });

    const restarted = createWorkerJournal({ dir: controllerDir, role: "controller" });
    await restarted.recover({ isRunning: () => false });
    assert.equal(restarted.entries().length, 2, "open entries stay until applied");

    const applied = restarted.applyControllerRecovery();
    assert.deepEqual(applied.closedEntryIds, ["c1", "c2"]);
    assert.deepEqual(restarted.entries(), []);
    assert.deepEqual(
      restarted.recordedReports().map(({ entryId, outcome, progress }) => ({ entryId, outcome, progress })),
      [
        { entryId: "c1", outcome: "not_loaded", progress: "not_started" },
        { entryId: "c2", outcome: "ended_before_restart", progress: "unknown" },
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
