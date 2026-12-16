import type {
  FieldSink,
  FrontendPluginDefinition,
  SidebarPageScope,
  SidebarWidgetScope,
  FieldEntry,
  ThreadRef,
} from "../frontend-extensions/index.ts";

let entries: readonly FieldEntry[] = [];
let listed: readonly ThreadRef[] = [];
let sink: FieldSink | null = null;

const count = () => ({ mounts: 0, updates: 0, disposals: 0 });
const lifecycle = { widget: count(), page: count(), field: count() };

Object.defineProperty(window, "__KIROSHI_SIDEBAR_FIXTURE__", {
  value: Object.freeze({
    listed: () => listed,
    lifecycle: () => structuredClone(lifecycle),
    set(next: readonly FieldEntry[]) {
      entries = next;
      sink?.set(entries);
    },
    fail() {
      sink?.fail("Synthetic field failure");
    },
  }),
});

export default {
  pluginId: "kiroshi.synthetic-sidebar",
  contractVersion: "1.0",
  contributions: [
    {
      point: "sidebar-widget",
      id: "scope",
      title: "Synthetic sidebar scope",
      mount({ element, scope, host }) {
        lifecycle.widget.mounts += 1;
        const output = document.createElement("output");
        output.dataset.fixtureSidebarScope = "";
        const open = document.createElement("button");
        open.type = "button";
        open.textContent = "Open synthetic page";
        open.onclick = () => host.openPage("page", { path: "from widget", search: { from: "scope" } });
        element.append(output, open);
        const render = (next: SidebarWidgetScope) => {
          output.textContent = next.activeProject?.projectId ?? "No active project";
          output.dataset.scope = JSON.stringify(next);
        };
        render(scope);
        return {
          update(next) {
            lifecycle.widget.updates += 1;
            render(next);
          },
          dispose() {
            lifecycle.widget.disposals += 1;
          },
        };
      },
    },
    {
      point: "sidebar-page",
      id: "page",
      title: "Synthetic sidebar page",
      mount({ element, scope, host }) {
        lifecycle.page.mounts += 1;
        const output = document.createElement("output");
        output.dataset.fixtureSidebarPage = "";
        const next = document.createElement("button");
        next.type = "button";
        next.textContent = "Open synthetic subpage";
        next.onclick = () => host.navigate({ path: "weekly notes/café", search: { view: "a+b", tab: "1" } });
        const replace = document.createElement("button");
        replace.type = "button";
        replace.textContent = "Replace synthetic location";
        replace.onclick = () => host.navigate({ path: "replacement", search: {} }, { replace: true });
        const openThread = document.createElement("button");
        openThread.type = "button";
        openThread.textContent = "Open first listed thread";
        openThread.onclick = () => {
          if (entries[0]) host.openThread(entries[0].thread);
        };
        element.append(output, next, replace, openThread);
        const render = (current: SidebarPageScope) => {
          output.textContent = current.location.path || "Page home";
          output.dataset.location = JSON.stringify(current.location);
        };
        render(scope);
        return {
          update(current) {
            lifecycle.page.updates += 1;
            render(current);
          },
          focus: () => next.focus(),
          dispose() {
            lifecycle.page.disposals += 1;
          },
        };
      },
    },
    {
      point: "thread-field",
      id: "stage",
      title: "Synthetic stage",
      valueType: "choice",
      choices: [
        { value: "draft", label: "Draft review" },
        { value: "ready", label: "Ready to ship" },
      ],
      capabilities: ["display", "group", "filter"],
      observe(context) {
        lifecycle.field.mounts += 1;
        sink = context.sink;
        const publish = (threads: readonly ThreadRef[]) => {
          listed = threads;
          context.sink.set(entries);
        };
        publish(context.threads);
        return {
          update(threads) {
            lifecycle.field.updates += 1;
            publish(threads);
          },
          dispose() {
            lifecycle.field.disposals += 1;
            if (sink === context.sink) {
              listed = [];
              sink = null;
            }
          },
        };
      },
    },
  ],
} satisfies FrontendPluginDefinition;
