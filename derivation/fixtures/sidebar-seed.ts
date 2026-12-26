// Test-only Desktop setup. Seed real server threads through the authenticated stock RPC
// client without sending a message, starting a provider, or editing either database.
Object.defineProperty(window, "__KIROSHI_SIDEBAR_SEED__", {
  value: async (rows: readonly { readonly project: string; readonly threadId: string; readonly title: string }[]) => {
    const [
      { CommandId, ThreadId },
      { ProviderInstanceId },
      { runAtomCommand, squashAtomCommandFailure },
      { appAtomRegistry },
      { readProjects },
      { orchestrationEnvironment },
    ] = await Promise.all([
      import("@t3tools/contracts/baseSchemas"),
      import("@t3tools/contracts/providerInstance"),
      import("@t3tools/client-runtime/state/runtime"),
      import("../../rpc/atomRegistry"),
      import("../../state/entities"),
      import("../../state/orchestration"),
    ]);
    const projects = readProjects();
    return Promise.all(rows.map(async (row) => {
      const matching = projects.filter((project) => project.title === row.project);
      const project = matching[0];
      if (matching.length !== 1 || !project) throw new Error(`Expected one project titled "${row.project}"`);
      const threadId = ThreadId.make(row.threadId);
      const result = await runAtomCommand(appAtomRegistry, orchestrationEnvironment.v2.dispatchCommand, {
        environmentId: project.environmentId,
        input: {
          type: "thread.create",
          commandId: CommandId.make(crypto.randomUUID()),
          threadId,
          projectId: project.id,
          title: row.title,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        },
      }, { reportFailure: false });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return { environmentId: project.environmentId, projectId: project.id, threadId };
    }));
  },
});
