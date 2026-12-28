import type { FrontendPluginDefinition, SidebarWidgetScope } from "../frontend-extensions/index.ts";
import { createExample } from "../sidebar/example.fixture.ts";

// Names no thread of a real server, so a check assigns them through the window.
const example = createExample({
  releases: [{ value: "spring", label: "Spring" }, { value: "summer", label: "Summer" }, { value: "none", label: "Unplanned" }],
  release: {},
  work: {},
});

Object.defineProperty(window, "__KIROSHI_SIDEBAR_FIXTURE__", { value: Object.freeze(example) });

/** The example plugin with a widget, so that every sidebar extension point has something in it. */
export default {
  ...example.definition,
  contributions: [
    ...example.definition.contributions,
    {
      point: "sidebar-widget",
      id: "scope",
      title: "Example sidebar scope",
      mount({ element, scope, host }) {
        const output = document.createElement("output");
        output.dataset.fixtureSidebarScope = "";
        const open = document.createElement("button");
        open.type = "button";
        open.textContent = "Open the releases";
        open.onclick = () => host.openPage("plan", { path: "from widget", search: { from: "scope" } });
        element.append(output, open);
        const render = (next: SidebarWidgetScope) => {
          output.textContent = next.activeProject?.projectId ?? "No active project";
          output.dataset.scope = JSON.stringify(next);
        };
        render(scope);
        return { update: render };
      },
    },
  ],
} satisfies FrontendPluginDefinition;
