// Render the real section and controls so pictures and measurements follow the pinned release.
import { FolderIcon, GitBranchIcon } from "lucide-react";
import { render } from "../../../test/render";
import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "../../components/chat/threadDetailsPanelStyles";
import type { MountContext } from "../frontend-extensions/index.ts";
import { setKiroshiDefinitions } from "./registry-store.ts";
import { KiroshiDetailsWidgets } from "./ThreadContributions.tsx";

export type DrawWidget = (context: MountContext<"thread-details-widget">) => unknown;

export function details(...widgets: DrawWidget[]) {
  setKiroshiDefinitions(widgets.map((mount, index) => ({
    source: `example-${index}`,
    definition: {
      pluginId: `example-${index}`,
      contractVersion: "1.4",
      contributions: [{ point: "thread-details-widget", id: "details", title: "Example", mount }],
    },
  })));
  return render(
    <div className="dropdown-glass mx-auto w-(--thread-details-panel-width) max-w-full overflow-hidden rounded-2xl" data-thread-details-card>
      <ThreadDetailsSection title="Workspace" headingId="workspace" showHeading={false}>
        <div className="flex flex-col">
          <ThreadDetailsControl data-testid="workspace">
            <FolderIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            <span>Storefront</span>
          </ThreadDetailsControl>
          <ThreadDetailsControl part="select">
            <GitBranchIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
            <span>main</span>
          </ThreadDetailsControl>
        </div>
      </ThreadDetailsSection>
      <KiroshiDetailsWidgets thread={{ environmentId: "studio", threadId: "shipping" } as never} projectId={null} isServerThread />
    </div>,
  );
}

const chart = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2"><path d="M10 3a9 9 0 1 0 11 11H10ZM14 3v7h7a9 9 0 0 0-7-7Z"/></svg>';
const retry = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4v6h6M3 10a9 9 0 1 1 2 8"/></svg>';

export function budget(name: string, failed = false): DrawWidget {
  return ({ element, host }) => {
    const parts = host.parts!;
    if (failed) {
      const row = parts.row({ icon: chart, label: "Budget not saved" });
      row.style.color = "var(--destructive-foreground)";
      row.append(parts.iconButton("Try again", retry, () => {
        row.replaceWith(parts.row({ icon: chart, label: name }));
      }));
      element.append(row);
      return;
    }
    const note = element.ownerDocument.createElement("div");
    note.className = "text-xs text-muted-foreground";
    note.textContent = "Resets Friday at noon";
    note.hidden = true;
    const row = parts.row({
      label: name, icon: chart, value: "18 of 30%", expanded: false,
      activate() {
        note.hidden = !note.hidden;
        row.ariaExpanded = String(!note.hidden);
      },
    });
    element.append(row, note);
  };
}

export const choose: DrawWidget = ({ host, element }) => {
  const parts = host.parts!;
  const row = parts.row({
    label: "Storefront", icon: chart, menu: true,
    activate() {
      parts.menu(row, ["Billing", "Upkeep"].map((title) => ({
        title, run() { row.replaceWith(parts.row({ icon: chart, label: title })); },
      })));
    },
  });
  element.append(row);
};
