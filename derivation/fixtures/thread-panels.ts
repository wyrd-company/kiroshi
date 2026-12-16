import type {
  FrontendPluginDefinition,
  RightPanelTabScope,
  ThreadDetailsWidgetScope,
} from "../frontend-extensions/index.ts";

const evidence = {
  detailsMounted: 0,
  panelsMounted: 0,
  detailsDisposed: 0,
  panelsDisposed: 0,
  detailsUpdated: 0,
  panelsUpdated: 0,
};

function mark(element: HTMLElement, counter: keyof typeof evidence) {
  evidence[counter] += 1;
  element.ownerDocument.documentElement.setAttribute(
    `data-kiroshi-test-${counter}`,
    String(evidence[counter]),
  );
  return evidence[counter];
}

function showScope(element: HTMLElement, scope: ThreadDetailsWidgetScope) {
  element.dataset.environment = scope.thread.environmentId;
  element.dataset.thread = scope.thread.threadId;
  element.dataset.project = scope.project?.projectId ?? "";
  element.dataset.serverThread = String(scope.isServerThread);
  element.textContent = `Thread ${scope.thread.threadId} on ${scope.thread.environmentId}`;
}

function failureButton(element: HTMLElement, reportError: (message: string) => void) {
  const button = element.ownerDocument.createElement("button");
  button.type = "button";
  button.textContent = "Trigger async failure";
  button.className = "ml-2 underline";
  button.onclick = () =>
    setTimeout(() => reportError("Synthetic asynchronous failure."), 0);
  return button;
}

export default {
  pluginId: "kiroshi.thread-panels",
  contractVersion: "1.0",
  contributions: [
    {
      point: "thread-details-widget",
      id: "thread-scope",
      title: "Synthetic thread details",
      order: 0,
      mount({ element, scope, signal, host }) {
        const block = element.ownerDocument.createElement("section");
        const title = element.ownerDocument.createElement("strong");
        const value = element.ownerDocument.createElement("p");
        title.textContent = "Synthetic thread details";
        value.dataset.kiroshiTestDetailsScope = "";
        value.dataset.instance = String(mark(element, "detailsMounted"));
        block.append(title, value, failureButton(element, host.reportError));
        element.append(block);
        showScope(value, scope);
        return {
          update(next) {
            mark(element, "detailsUpdated");
            showScope(value, next);
          },
          dispose() {
            if (signal.aborted) mark(element, "detailsDisposed");
          },
        };
      },
    },
    {
      point: "right-panel-tab",
      id: "thread-scope-tab",
      title: "Synthetic thread panel",
      order: 0,
      mount({ element, scope, signal, host }) {
        const value = element.ownerDocument.createElement("p");
        value.dataset.kiroshiTestPanelScope = "";
        value.dataset.instance = String(mark(element, "panelsMounted"));
        const input = element.ownerDocument.createElement("input");
        input.setAttribute("aria-label", "Synthetic panel note");
        input.className = "rounded border px-2 py-1";
        const close = element.ownerDocument.createElement("button");
        close.type = "button";
        close.textContent = "Close synthetic panel";
        close.className = "ml-2 underline";
        close.onclick = host.close;
        element.append(value, input, close, failureButton(element, host.reportError));

        function render(next: RightPanelTabScope) {
          showScope(value, next);
          value.dataset.visible = String(next.visible);
          value.ownerDocument.documentElement.setAttribute(
            "data-kiroshi-test-panel-visibility",
            String(next.visible),
          );
        }
        render(scope);
        return {
          focus() {
            input.focus();
          },
          update(next) {
            mark(element, "panelsUpdated");
            render(next);
          },
          dispose() {
            if (signal.aborted) mark(element, "panelsDisposed");
            // Any work captured by the old instance must remain detached after navigation.
            queueMicrotask(() => {
              value.textContent = "Disposed synthetic panel";
            });
          },
        };
      },
    },
  ],
} satisfies FrontendPluginDefinition;
