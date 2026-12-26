// Test-only setup. Use the stock authenticated connection to assign real server threads to a group.
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

Object.defineProperty(window, "__KIROSHI_SIDEBAR_GROUP__", {
  value: async (threads: readonly { environmentId: string; threadId: string }[], group: ThreadGroup) => {
    const [
      { CommandId, EnvironmentId, ThreadId },
      { runAtomCommand, squashAtomCommandFailure },
      { appAtomRegistry },
      { orchestrationEnvironment },
    ] = await Promise.all([
      import("@t3tools/contracts/baseSchemas"),
      import("@t3tools/client-runtime/state/runtime"),
      import("../../rpc/atomRegistry"),
      import("../../state/orchestration"),
    ]);
    for (const thread of threads) {
      const result = await runAtomCommand(appAtomRegistry, orchestrationEnvironment.v2.dispatchCommand, {
        environmentId: EnvironmentId.make(thread.environmentId),
        input: {
          type: "thread.group.set",
          commandId: CommandId.make(crypto.randomUUID()),
          threadId: ThreadId.make(thread.threadId),
          group,
        },
      }, { reportFailure: false });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    }
  },
});
