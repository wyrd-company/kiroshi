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
  const read = () => readSavedTabs(readRawItem(pluginStorage, KIROSHI_PANEL_STORAGE_KEY));
  const save = (tabs: Record<string, SavedPluginTabs>) =>
    writeRawItem(pluginStorage, KIROSHI_PANEL_STORAGE_KEY, Object.keys(tabs).length ? JSON.stringify(tabs) : null);
  // Keep this window's own snapshot separate from the other windows' writes.
  let baseline: Record<string, SavedPluginTabs> = {};

  const mergeIntoStock = (
    stock: StorageValue<PanelRecordFields> | null,
  ): StorageValue<PanelRecordFields> | null => {
    baseline = read();
    const pluginTabs = Object.entries(baseline);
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
      const changed = new Set([...Object.keys(baseline), ...Object.keys(plugins)]);
      for (const key of changed) {
        if (JSON.stringify(plugins[key]) === JSON.stringify(baseline[key])) changed.delete(key);
      }
      if (changed.size) {
        const current = read();
        for (const key of changed) {
          const tabs = plugins[key];
          if (tabs) current[key] = tabs;
          else delete current[key];
        }
        save(current);
        baseline = plugins;
      }
      return storage.setItem(
        name,
        Object.keys(plugins).length
          ? { ...value, state: { ...value.state, byThreadKey: threads } }
          : value,
      );
    },
    removeItem(name) {
      baseline = {};
      save({});
      return storage.removeItem(name);
    },
    forget(key) {
      const current = read();
      if (Object.hasOwn(current, key)) {
        delete current[key];
        save(current);
      }
      delete baseline[key];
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
