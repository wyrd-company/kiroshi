// The pinned synthetic plugin. It contributes once to every extension point and shows the
// scope it receives, so the release routine's `<point>/synthetic` checks can see mounting,
// scope, updates and disposal. It imports only types, so its stripped JavaScript has no imports.
import type {
  ContributionHost,
  FieldEntry,
  FrontendPluginDefinition,
  MessageCheckScope,
  PageLocation,
  ProjectRef,
  SettingsSectionScope,
  ThreadRef,
  SettingsUpdateResult,
  ThreadScope,
} from "../src/index.ts";

export const SYNTHETIC_PLUGIN_ID = "kiroshi.synthetic";

const STATUSES = ["open", "review", "done"] as const;

function describeThread(thread: ThreadRef | null): string {
  return thread === null ? "none" : `${thread.environmentId}/${thread.threadId}`;
}

function describeProject(project: ProjectRef | null): string {
  return project === null ? "none" : `${project.environmentId}/${project.projectId}`;
}

function describeThreadScope(scope: ThreadScope): string {
  return `thread ${describeThread(scope.thread)}; project ${describeProject(scope.project)}; ${scope.isServerThread ? "server" : "draft"}`;
}

function describeLocation(location: PageLocation): string {
  const search = Object.entries(location.search).map(([key, value]) => `${key}=${value}`).join("&");
  return `path /${location.path}${search === "" ? "" : `?${search}`}`;
}

function describeSettings({ settings, targets }: SettingsSectionScope): string {
  const active = targets.filter((entry) => entry.status === "active").length;
  return `settings ${JSON.stringify(settings.effective)}; ${settings.conflicts.length} conflicts; ${active}/${targets.length} targets active`;
}

/** A deterministic synthetic status. Both the environment and the thread ID take part. */
export function syntheticStatus(thread: ThreadRef): (typeof STATUSES)[number] {
  let hash = 2166136261;
  for (const character of `${thread.environmentId}\u0000${thread.threadId}`) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 16777619) >>> 0;
  }
  return STATUSES[hash % STATUSES.length] ?? "open";
}

/** Renders a status line and an update counter into the host's element. */
function view(element: HTMLElement, point: string, text: string) {
  const line = element.ownerDocument.createElement("p");
  line.setAttribute("data-synthetic-point", point);
  line.setAttribute("data-synthetic-updates", "0");
  line.textContent = text;
  element.append(line);
  let updates = 0;
  return {
    line,
    show(next: string): void {
      updates += 1;
      line.textContent = next;
      line.setAttribute("data-synthetic-updates", String(updates));
    },
  };
}

function actionButton(element: HTMLElement, label: string, onClick: () => void, signal: AbortSignal): HTMLButtonElement {
  const button = element.ownerDocument.createElement("button");
  button.setAttribute("type", "button");
  button.textContent = label;
  button.addEventListener("click", onClick, { signal });
  element.append(button);
  return button;
}

function openIfActive(host: ContributionHost, thread: ThreadRef | null): void {
  if (thread !== null) host.openThread(thread);
}

export default {
  pluginId: SYNTHETIC_PLUGIN_ID,
  contractVersion: "1.3",
  contributions: [
    {
      point: "sidebar-widget",
      id: "summary",
      title: "Synthetic summary",
      mount({ element, scope, signal, host }) {
        const rendered = view(element, "sidebar-widget", `active thread ${describeThread(scope.activeThread)}`);
        let active = scope.activeThread;
        actionButton(element, "Open notes", () => host.openPage("notes", { path: "recent" }), signal);
        actionButton(element, "Open active thread", () => openIfActive(host, active), signal);
        return {
          update(next) {
            active = next.activeThread;
            rendered.show(`active thread ${describeThread(next.activeThread)}`);
          },
        };
      },
    },
    {
      point: "sidebar-page",
      id: "notes",
      title: "Synthetic notes",
      icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 5h16v3H4zm0 5h16v3H4zm0 5h10v3H4z"/></svg>',
      mount({ element, scope, signal, host }) {
        const heading = element.ownerDocument.createElement("h2");
        heading.setAttribute("tabindex", "-1");
        heading.textContent = "Synthetic notes";
        element.append(heading);
        const rendered = view(element, "sidebar-page", describeLocation(scope.location));
        let page = 0;
        actionButton(element, "Next page", () => host.navigate({ path: "recent", search: { page: String((page += 1)) } }), signal);
        return {
          update(next) {
            rendered.show(describeLocation(next.location));
          },
          focus() {
            heading.focus();
          },
        };
      },
    },
    {
      point: "thread-details-widget",
      id: "thread-card",
      title: "Synthetic thread card",
      mount({ element, scope }) {
        const rendered = view(element, "thread-details-widget", describeThreadScope(scope));
        return {
          update(next) {
            rendered.show(describeThreadScope(next));
          },
        };
      },
    },
    {
      point: "right-panel-tab",
      id: "inspector",
      title: "Synthetic inspector",
      mount({ element, scope, signal, host }) {
        const rendered = view(element, "right-panel-tab", `${describeThreadScope(scope)}; ${scope.visible ? "visible" : "hidden"}`);
        const close = actionButton(element, "Close inspector", () => host.close(), signal);
        return {
          update(next) {
            rendered.show(`${describeThreadScope(next)}; ${next.visible ? "visible" : "hidden"}`);
          },
          focus() {
            close.focus();
          },
        };
      },
    },
    {
      point: "settings-section",
      id: "preferences",
      title: "Synthetic preferences",
      mount({ element, scope, signal, host }) {
        const rendered = view(element, "settings-section", describeSettings(scope));
        const outcome = element.ownerDocument.createElement("p");
        element.append(outcome);
        const save = async (write: Promise<SettingsUpdateResult>) => {
          const result = await write;
          if (!signal.aborted) outcome.textContent = result.ok ? "Saved" : `${result.code}: ${result.message}`;
        };
        actionButton(element, "Save greeting", () => void save(host.updateSettings({ greeting: "hello" })), signal);
        actionButton(element, "Reset greeting", () => void save(host.resetSetting("greeting")), signal);
        return {
          update(next) {
            rendered.show(describeSettings(next));
          },
        };
      },
    },
    {
      point: "composer-button",
      id: "insert",
      title: "Synthetic insert",
      icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M13 2L4 14h7l-1 8 9-12h-7z"/></svg>',
      mount({ element, scope, signal, host }) {
        const rendered = view(element, "composer-button", describeThreadScope(scope));
        const insert = actionButton(element, "Insert text", () => host.insertComposerText?.("synthetic text"), signal);
        actionButton(element, "Insert and close", () => {
          host.insertComposerText?.("synthetic text");
          host.close();
        }, signal);
        return {
          update(next) {
            rendered.show(describeThreadScope(next));
          },
          focus() {
            insert.focus();
          },
        };
      },
    },
    {
      point: "message-check",
      id: "gate",
      title: "Synthetic check",
      progress: "Checking",
      tone: "warning",
      check: ({ messageId }) => ({ action: messageId.endsWith("ask") ? "ask" : "send" }),
      mount({ element, scope, signal, host }) {
        const describe = ({ message, limitReached, ...thread }: MessageCheckScope) =>
          `${describeThreadScope(thread)}; ${message === null ? "no message" : `${message.delivery} ${message.messageId}`}${limitReached ? "; limit" : ""}`;
        const rendered = view(element, "message-check", describe(scope));
        let { message } = scope;
        actionButton(element, "Send", () => void (message && host.send({ messageId: message.messageId })), signal);
        actionButton(element, "Close", () => host.close(), signal);
        return {
          update(next) {
            message = next.message;
            rendered.show(describe(next));
          },
        };
      },
    },
    {
      point: "thread-field",
      id: "status",
      title: "Synthetic status",
      icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 2v14a7 7 0 0 1 0-14z"/></svg>',
      singular: "status",
      plural: "statuses",
      valueType: "choice",
      choices: [
        { value: "open", label: "Open" },
        { value: "review", label: "In review" },
        { value: "done", label: "Done" },
      ],
      capabilities: ["display", "group", "filter"],
      observe({ threads, sink }) {
        const values = (list: readonly ThreadRef[]): FieldEntry[] => list.map((thread) => ({ thread, value: syntheticStatus(thread) }));
        sink.set(values(threads));
        return {
          update(next) {
            sink.set(values(next));
          },
        };
      },
    },
  ],
} satisfies FrontendPluginDefinition;
