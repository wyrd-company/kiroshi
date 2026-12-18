// Disposable owner subprocess driver for deterministic OS `SIGKILL` crash-point tests on both the
// Controller and Agent roles. Runs a real `createWorkerHost`, emits JSON phase events on stdout,
// and optionally holds at a named phase so the parent test harness can SIGKILL this owner process
// at the exact transition being tested.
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

  await host.recover({ applyController: config.applyController ?? false });
  emit({ event: "recovered", ownerPid: process.pid });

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
