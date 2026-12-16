import type { FrontendPluginDefinition } from "../src/index.ts";

export default {
  pluginId: "acme.tasks",
  contractVersion: "1.0",
  contributions: [
    {
      point: "thread-details-widget",
      id: "linked-task",
      title: "Linked task",
      mount({ element, scope }) {
        element.textContent = `Task for ${scope.thread.threadId}`;
        return {
          update(next) {
            element.textContent = `Task for ${next.thread.threadId}`;
          },
        };
      },
    },
  ],
} satisfies FrontendPluginDefinition;
