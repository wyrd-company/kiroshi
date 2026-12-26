import type { PersistStorage, StorageValue } from "zustand/middleware";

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

type PanelRecordFields = Record<string, Record<string, unknown>>;

export type MergedPanelStorage = PersistStorage<PanelRecordFields> & {
  forget: (key: string) => void;
};

function createFallbackStorage(): StateStorage {
  const entries = new Map<string, string>();
  return {
    getItem: (name) => entries.get(name) ?? null,
    setItem: (name, value) => {
      entries.set(name, value);
    },
    removeItem: (name) => {
      entries.delete(name);
    },
  };
}

function readRawItem(storage: StateStorage, name: string): string | null {
  try {
    const raw = storage.getItem(name);
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

function writeRawItem(
  storage: StateStorage,
  name: string,
  value: string | null,
): void {
  try {
    if (value === null) storage.removeItem(name);
    else storage.setItem(name, value);
  } catch {}
}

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

function resolvePluginStorage(rawStorage?: StateStorage | null): StateStorage {
  if (rawStorage) return rawStorage;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {}
  return createFallbackStorage();
}

/** Zustand keeps one live tab strip. Bundled Desktop can read and write its original storage entry. */
export function withKiroshiPanelStorage(
  storage: MergedPanelStorage,
  version: number,
  rawStorage?: StateStorage | null,
): MergedPanelStorage {
  const pluginStorage = resolvePluginStorage(rawStorage);
  let lastSaved = readRawItem(pluginStorage, KIROSHI_PANEL_STORAGE_KEY);

  const mergeIntoStock = (
    stock: StorageValue<PanelRecordFields> | null,
  ): StorageValue<PanelRecordFields> | null => {
    const pluginTabs = Object.entries(readSavedTabs(lastSaved));
    if (pluginTabs.length === 0) return stock;
    const base = stock ?? { version, state: { byThreadKey: {} } };
    const existingThreads = (base.state.byThreadKey ?? {}) as Record<
      string,
      ThreadRightPanelState
    >;
    const threads: Record<string, ThreadRightPanelState> = {
      ...existingThreads,
    };
    for (const [key, saved] of pluginTabs) {
      const kept = threads[key];
      threads[key] = {
        ...kept,
        surfaces: [...(kept?.surfaces ?? []), ...saved.surfaces],
        activeSurfaceId: saved.activeSurfaceId ?? kept?.activeSurfaceId ?? null,
        isOpen:
          saved.activeSurfaceId === null
            ? (kept?.isOpen ?? false)
            : saved.isOpen,
      };
    }
    return {
      ...base,
      state: { ...base.state, byThreadKey: threads },
    };
  };

  return {
    getItem(name) {
      const stock = storage.getItem(name);
      if (stock && typeof (stock as PromiseLike<unknown>).then === "function") {
        return (
          stock as Promise<StorageValue<PanelRecordFields> | null>
        ).then(mergeIntoStock);
      }
      return mergeIntoStock(stock as StorageValue<PanelRecordFields> | null);
    },
    setItem(name, value) {
      const plugins: Record<string, SavedPluginTabs> = {};
      const existingThreads = (value.state.byThreadKey ?? {}) as Record<
        string,
        ThreadRightPanelState
      >;
      const threads: Record<string, ThreadRightPanelState> = {
        ...existingThreads,
      };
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
        writeRawItem(pluginStorage, KIROSHI_PANEL_STORAGE_KEY, next);
        lastSaved = next;
      }
      return storage.setItem(
        name,
        next === null
          ? value
          : { ...value, state: { ...value.state, byThreadKey: threads } },
      );
    },
    removeItem(name) {
      if (lastSaved !== null) {
        writeRawItem(pluginStorage, KIROSHI_PANEL_STORAGE_KEY, null);
        lastSaved = null;
      }
      return storage.removeItem(name);
    },
    forget(key) {
      if (lastSaved !== null) {
        const current = readSavedTabs(lastSaved);
        if (Object.hasOwn(current, key)) {
          delete current[key];
          const next =
            Object.keys(current).length > 0 ? JSON.stringify(current) : null;
          writeRawItem(pluginStorage, KIROSHI_PANEL_STORAGE_KEY, next);
          lastSaved = next;
        }
      }
      storage.forget(key);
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
