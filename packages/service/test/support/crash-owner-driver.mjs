// Disposable owner subprocess driver for deterministic OS `SIGKILL` crash-point tests on both the
// Controller and Agent roles. Runs a real `createWorkerHost`, emits JSON phase events on stdout,
// and optionally holds at a named startup transition OR after startup recovery before
// acknowledgement so the parent test harness can SIGKILL the owner process at each exact boundary.
import { createWorkerHost } from "../../src/runtime/index.mjs";

const config = JSON.parse(process.argv[2]);

const emit = (event) => {
  process.stdout.write(`${JSON.stringify(event)}\n`);
};

const holdForever = () => new Promise(() => {});

async function main() {
  const host = createWorkerHost({
    role: config.role,
    storeDir: config.storeDir,
    target: config.role === "controller" ? { kind: "controller" } : { kind: "server", environmentId: "env-crash" },
    limits: { defaultDeadlineMs: 10_000 },
    async onPhase(phase, info) {
      emit({ event: "phase", phase, info });
      if (config.holdAtPhase === phase) {
        emit({ event: "holding", phase, ownerPid: process.pid, info });
        await holdForever();
      }
    },
  });

  const recovery = await host.recover({ applyController: config.applyController ?? false });
  emit({
    event: "recovered",
    ownerPid: process.pid,
    reports: recovery.reports,
    terminated: recovery.terminated,
  });

  if (config.mode === "recover_only") {
    if (config.holdBeforeAck) {
      emit({ event: "holding_before_ack", ownerPid: process.pid, reports: recovery.reports, terminated: recovery.terminated });
      await holdForever();
    }
    if (config.acknowledgeAll) {
      if (config.role === "controller") {
        const applied = host.applyControllerRecovery();
        emit({ event: "acknowledged", ownerPid: process.pid, applied, pending: host.pendingJournalReports() });
      } else {
        const ids = recovery.reports.map((r) => r.entryId);
        host.acknowledgeJournalReports(ids);
        emit({ event: "acknowledged", ownerPid: process.pid, acknowledged: ids, pending: host.pendingJournalReports() });
      }
    }
    await host.close();
    emit({ event: "done", ownerPid: process.pid });
    return;
  }

  await host.invoke({
    invocationId: config.invocationId,
    callId: config.invocationId,
    recordId: config.recordId,
    userId: "ana",
    pluginId: "example.crash",
    runtime: config.runtime,
    modulePath: config.modulePath,
    operation: {
      name: "example.crash/v1/work",
      pluginId: "example.crash",
      version: "1.0.0",
      input: { type: "object" },
      result: {},
      access: ["state.read"],
      thread: "none",
    },
    input: config.input ?? {},
    hostOperation: async () => {
      emit({ event: "host_op_waiting", ownerPid: process.pid });
      await holdForever();
    },
  });

  emit({ event: "completed" });
  await host.close();
}

main().catch((error) => {
  emit({ event: "error", message: error.message });
  process.exit(1);
});
