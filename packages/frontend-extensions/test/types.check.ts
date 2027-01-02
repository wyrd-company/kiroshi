// Compile-time checks of the contract's types. `pnpm typecheck` compiles this file, and each
// `@ts-expect-error` fails the compile if the line it marks stops being an error.
import type {
  CheckedMessage,
  FrontendPluginDefinition,
  HoverRowOptions,
  LinkMenuScope,
  MenuItem,
  MountContext,
  RightPanelTabScope,
  RowOptions,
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

export function checksLearnNothingOfWhatAMessageSays(check: MountContext<"message-check">, message: CheckedMessage): unknown[] {
  return [
    // @ts-expect-error a message check cannot read the message
    check.host.readComposerText,
    // @ts-expect-error nor change it
    check.host.insertComposerText,
    // @ts-expect-error a checked message carries no text
    message.text,
  ];
}

export function scopesAreReadOnly(scope: ThreadScope): void {
  // @ts-expect-error scopes are read-only
  scope.isServerThread = false;
}

// @ts-expect-error an entry is either an action or a submenu
export const ambiguousItem: MenuItem = { title: "Set budget", run() {}, items: [] };

// @ts-expect-error a submenu contains actions only
export const nestedSubmenu: MenuItem = { title: "Set budget", items: [{ title: "More", items: [] }] };

export function rowOptions(action: HTMLButtonElement, details: HTMLElement): RowOptions[] {
  return [
    {},
    { label: "Alex", action, details, expanded: true },
    { label: "Checkout", tone: "warning", value: "Held", menu: true, activate() {} },
    { label: "Not saved", tone: "error", action },
    { expanded: false, activate() {} },
    // @ts-expect-error a row has one trailing value or action
    { action, value: "Held" },
    // @ts-expect-error a menu cannot expand in place
    { menu: true, expanded: true, activate() {} },
    // @ts-expect-error a disclosure needs content or a toggle
    { expanded: false },
    // @ts-expect-error tones name a state
    { tone: "red" },
  ];
}

export function hoverWidgetsRest(hover: MountContext<"thread-hover-widget">, details: MountContext<"thread-details-widget">): Promise<void> {
  // @ts-expect-error only a hover widget waits for the pointer to rest
  details.host.afterRest();
  return hover.host.afterRest();
}

// @ts-expect-error a hover row holds no control
export const pressableHoverRow: HoverRowOptions = { label: "Bookmarks", activate() {} };

export function linksSayWhichKindTheyAre({ link, thread }: LinkMenuScope): unknown[] {
  return [
    link.kind === "web" ? link.url : link.path,
    // @ts-expect-error a file link has no address
    link.kind === "file" && link.url,
    // @ts-expect-error a link outside a conversation has no thread
    thread.threadId,
  ];
}
