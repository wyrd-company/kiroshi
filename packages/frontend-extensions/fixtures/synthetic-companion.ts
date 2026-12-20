// A second synthetic plugin. It orders a sidebar widget before the pinned plugin's widget,
// mounts its details widget asynchronously, has no `update` so the host remounts it, and
// supplies a number field for display and filtering.
import type { FrontendPluginDefinition, ThreadRef } from "../src/index.ts";

export const COMPANION_PLUGIN_ID = "kiroshi.synthetic-companion";

/** A deterministic synthetic turn count. Both the environment and the thread ID take part. */
export function syntheticTurns(thread: ThreadRef): number {
  let hash = 2166136261;
  for (const character of `${thread.environmentId}\u0000${thread.threadId}`) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 16777619) >>> 0;
  }
  return hash % 20;
}

export default {
  pluginId: COMPANION_PLUGIN_ID,
  contractVersion: "1.0",
  contributions: [
    {
      point: "sidebar-widget",
      id: "pulse",
      title: "Synthetic pulse",
      order: -10,
      mount({ element, scope }) {
        const line = element.ownerDocument.createElement("p");
        line.setAttribute("data-synthetic-point", "sidebar-widget");
        line.textContent = `pulse for ${scope.activeProject === null ? "no project" : scope.activeProject.projectId}`;
        element.append(line);
      },
    },
    {
      point: "thread-details-widget",
      id: "turns",
      title: "Synthetic turns",
      order: 5,
      async mount({ element, scope, signal }) {
        await Promise.resolve();
        if (signal.aborted) return;
        const line = element.ownerDocument.createElement("p");
        line.setAttribute("data-synthetic-point", "thread-details-widget");
        line.textContent = `${syntheticTurns(scope.thread)} turns`;
        element.append(line);
      },
    },
    {
      point: "thread-field",
      id: "turn-count",
      title: "Synthetic turns",
      valueType: "number",
      capabilities: ["display", "filter"],
      observe({ threads, sink }) {
        sink.set(threads.map((thread) => ({ thread, value: syntheticTurns(thread) })));
      },
    },
  ],
} satisfies FrontendPluginDefinition;
