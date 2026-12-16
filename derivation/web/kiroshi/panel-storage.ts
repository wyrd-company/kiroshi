import type { StateStorage } from "../../lib/storage";
import type { ThreadRightPanelState } from "../../rightPanelStore";
import {
  isValidContributionId,
  isValidPluginId,
} from "../frontend-extensions/index.ts";

export const KIROSHI_PANEL_STORAGE_KEY = "kiroshi:right-panel-tabs:v1";

export interface KiroshiPanelSurface {
  readonly id: `kiroshi:${string}`;
  readonly kind: "kiroshi";
  readonly pluginId: string;
  readonly contributionId: string;
  readonly title: string;
}

export function kiroshiPanelSurface(
  pluginId: string,
  contributionId: string,
  title: string,
): KiroshiPanelSurface {
  return {
    id: `kiroshi:${pluginId}/${contributionId}`,
    kind: "kiroshi",
    pluginId,
    contributionId,
    title,
  };
}

type SavedPluginTabs = Pick<
  ThreadRightPanelState,
  "activeSurfaceId" | "isOpen"
> & {
  surfaces: KiroshiPanelSurface[];
};
type SavedStock = {
  version: number;
  state: { byThreadKey: Record<string, ThreadRightPanelState> };
};

function readSavedTabs(raw: string | null): Record<string, SavedPluginTabs> {
  if (raw === null) return {};
  try {
    const data = JSON.parse(raw) as Record<string, SavedPluginTabs> | null;
    return Object.fromEntries(
      Object.entries(data ?? {}).flatMap(([key, tabSet]) => {
        if (!Array.isArray(tabSet?.surfaces)) return [];
        const surfaces = tabSet.surfaces.flatMap((tab) =>
          isValidPluginId(tab?.pluginId) &&
          isValidContributionId(tab?.contributionId) &&
          typeof tab?.title === "string" &&
          tab.title.length > 0
            ? [kiroshiPanelSurface(tab.pluginId, tab.contributionId, tab.title)]
            : [],
        );
        return surfaces.length === 0
          ? []
          : [
              [
                key,
                {
                  surfaces,
                  activeSurfaceId: surfaces.some(
                    (tab) => tab.id === tabSet.activeSurfaceId,
                  )
                    ? tabSet.activeSurfaceId
                    : null,
                  isOpen: tabSet.isOpen === true,
                },
              ],
            ];
      }),
    );
  } catch {
    return {};
  }
}

/** Zustand keeps one live tab strip. Bundled Desktop can read and write its original storage entry. */
export function withKiroshiPanelStorage(
  storage: StateStorage,
  version: number,
): StateStorage {
  const initial = storage.getItem(KIROSHI_PANEL_STORAGE_KEY);
  let lastSaved = typeof initial === "string" ? initial : null;
  return {
    getItem(name) {
      const raw = storage.getItem(name);
      const pluginTabs = Object.entries(readSavedTabs(lastSaved));
      if (pluginTabs.length === 0 || (raw !== null && typeof raw !== "string"))
        return raw;
      const stock =
        raw === null
          ? { version, state: { byThreadKey: {} } }
          : (JSON.parse(raw) as SavedStock);
      const threads = { ...stock.state.byThreadKey };
      for (const [key, saved] of pluginTabs) {
        const kept = threads[key];
        threads[key] = {
          ...kept,
          surfaces: [...(kept?.surfaces ?? []), ...saved.surfaces],
          activeSurfaceId:
            saved.activeSurfaceId ?? kept?.activeSurfaceId ?? null,
          isOpen:
            saved.activeSurfaceId === null
              ? (kept?.isOpen ?? false)
              : saved.isOpen,
        };
      }
      return JSON.stringify({
        ...stock,
        state: { ...stock.state, byThreadKey: threads },
      });
    },
    setItem(name, value) {
      const saved = JSON.parse(value) as SavedStock;
      const plugins: Record<string, SavedPluginTabs> = {};
      const threads = { ...saved.state.byThreadKey };
      for (const [key, thread] of Object.entries(threads)) {
        const tabs = thread.surfaces.filter(
          (surface) => surface.kind === "kiroshi",
        );
        if (tabs.length === 0) continue;
        const activePlugin = tabs.find(
          (tab) => tab.id === thread.activeSurfaceId,
        );
        const stock = thread.surfaces.filter(
          (surface) => surface.kind !== "kiroshi",
        );
        plugins[key] = {
          surfaces: tabs,
          activeSurfaceId: activePlugin?.id ?? null,
          isOpen: thread.isOpen,
        };
        threads[key] = {
          ...thread,
          surfaces: stock,
          activeSurfaceId: activePlugin
            ? (stock[0]?.id ?? null)
            : thread.activeSurfaceId,
          isOpen: thread.isOpen && stock.length > 0,
        };
      }
      const next =
        Object.keys(plugins).length > 0 ? JSON.stringify(plugins) : null;
      if (next !== lastSaved) {
        if (next === null) storage.removeItem(KIROSHI_PANEL_STORAGE_KEY);
        else storage.setItem(KIROSHI_PANEL_STORAGE_KEY, next);
        lastSaved = next;
      }
      return storage.setItem(
        name,
        next === null
          ? value
          : JSON.stringify({
              ...saved,
              state: { ...saved.state, byThreadKey: threads },
            }),
      );
    },
    removeItem(name) {
      if (lastSaved !== null) storage.removeItem(KIROSHI_PANEL_STORAGE_KEY);
      lastSaved = null;
      return storage.removeItem(name);
    },
  };
}

/** Keep contributions after stock tabs, including when stock adds a tab to an existing panel. */
export function stockPanelTabsFirst(
  state: ThreadRightPanelState,
): ThreadRightPanelState {
  const firstPlugin = state.surfaces.findIndex(
    (surface) => surface.kind === "kiroshi",
  );
  if (
    firstPlugin === -1 ||
    state.surfaces
      .slice(firstPlugin)
      .every((surface) => surface.kind === "kiroshi")
  ) {
    return state;
  }
  return {
    ...state,
    surfaces: [
      ...state.surfaces.filter((surface) => surface.kind !== "kiroshi"),
      ...state.surfaces.filter((surface) => surface.kind === "kiroshi"),
    ],
  };
}
