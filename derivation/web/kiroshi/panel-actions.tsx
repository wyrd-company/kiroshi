import { Puzzle } from "lucide-react";
import { iconMask } from "./composer-buttons";
import { useKiroshiRegistry } from "./registry";
import type { KiroshiPanelSurface } from "./panel-storage";

export interface PanelTab {
  id: string;
  title: string;
  icon: string | undefined;
  letter: string | undefined;
  open: () => void;
}

// Keep a direct SVG child so stock menu sizing, margins and colour apply.
function PanelIcon({ icon, className }: { icon: string | undefined; className?: string | undefined }) {
  return icon ? (
    <svg aria-hidden className={className} style={{ backgroundColor: "currentColor", mask: iconMask(icon) + " center / contain no-repeat" }} />
  ) : <Puzzle aria-hidden className={className} />;
}

export function PanelTabIcon({ surface }: { surface: KiroshiPanelSurface }) {
  const tab = useKiroshiRegistry().find("right-panel-tab", surface.pluginId, surface.contributionId);
  return <PanelIcon icon={tab?.icon} className="size-3 shrink-0" />;
}

export function withPanelTabs<const Action extends { shortcut: string }>(
  stock: readonly Action[],
  tabs: readonly PanelTab[] | undefined,
) {
  const taken = new Set(stock.map((action) => action.shortcut));
  const extra = (tabs ?? []).map((tab) => {
    const letter = tab.letter?.toUpperCase() ?? "";
    const shortcut = taken.has(letter) ? "" : letter;
    taken.add(letter);
    return {
      label: `kiroshi:${tab.id}` as const,
      panelTitle: tab.title,
      icon: ({ className }: { className?: string }) => <PanelIcon icon={tab.icon} className={className} />,
      shortcut,
      available: true as const,
      disabledReason: "",
      onClick: tab.open,
    };
  });
  return [...stock, ...extra];
}
