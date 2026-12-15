// Compile-time checks of the contract's types. `pnpm typecheck` compiles this file, and each
// `@ts-expect-error` fails the compile if the line it marks stops being an error.
import type {
  FrontendPluginDefinition,
  MountContext,
  RightPanelTabScope,
  SidebarWidgetScope,
  ThreadFieldContribution,
  ThreadScope,
} from "../src/index.ts";

export const valid = {
  pluginId: "types.probe",
  contractVersion: "1.0",
  contributions: [
    { point: "sidebar-page", id: "page", title: "Page", mount: ({ host }) => host.navigate({ path: "x" }, { replace: true }) },
    { point: "right-panel-tab", id: "tab", title: "Tab", mount: ({ host }) => host.close() },
    { point: "sidebar-widget", id: "async", title: "Async", async mount() {
      return { async update() {}, async dispose() {} };
    } },
    { point: "thread-field", id: "flag", title: "Flag", valueType: "boolean", capabilities: ["filter"], observe: ({ sink }) => sink.set([]) },
  ],
} satisfies FrontendPluginDefinition;

export const unknownPoint = {
  pluginId: "types.probe",
  contractVersion: "1.0",
  // @ts-expect-error toolbar is not an extension point
  contributions: [{ point: "toolbar", id: "x", title: "X", mount() {} }],
} satisfies FrontendPluginDefinition;

export const badVersion = {
  pluginId: "types.probe",
  // @ts-expect-error a contract version is MAJOR.MINOR
  contractVersion: "1",
  contributions: [],
} satisfies FrontendPluginDefinition;

// @ts-expect-error a choice field declares its choices
export const choiceWithoutChoices: ThreadFieldContribution = { point: "thread-field", id: "c", title: "C", valueType: "choice", capabilities: ["group"], observe() {} };

export function scopesCarryNoCredentials(scope: ThreadScope, tab: RightPanelTabScope, widget: SidebarWidgetScope): unknown[] {
  return [
    // @ts-expect-error scopes carry no credentials
    scope.bearerToken,
    // @ts-expect-error scopes carry no stock objects
    tab.desktopBridge,
    // @ts-expect-error a thread is identified by environment and thread ID, with nothing else
    widget.activeThread?.title,
  ];
}

export function hostsMatchTheirPoint(widget: MountContext<"sidebar-widget">, details: MountContext<"thread-details-widget">): void {
  // @ts-expect-error only a page navigates within its route
  widget.host.navigate({ path: "x" });
  // @ts-expect-error only a right panel tab closes itself
  details.host.close();
}

export function scopesAreReadOnly(scope: ThreadScope): void {
  // @ts-expect-error scopes are read-only
  scope.isServerThread = false;
}
