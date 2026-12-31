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
      contractVersion: "1.3",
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
