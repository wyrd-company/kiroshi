import { useSyncExternalStore } from "react";
import {
  createRegistry,
  EXTENSION_POINTS,
  type DefinitionEntry,
  type ExtensionPointId,
  type RegisteredContribution,
  type Registry,
} from "../frontend-extensions/index.ts";

const emptyRegistry = createRegistry([]);
let registry = emptyRegistry;
const listeners = new Set<() => void>();

export function getKiroshiRegistry(): Registry {
  return registry;
}

function sameRegistration<P extends ExtensionPointId>(
  current: RegisteredContribution<P>,
  previous: RegisteredContribution<P>,
): boolean {
  if (current.contribution !== previous.contribution || current.source !== previous.source ||
      current.title !== previous.title || current.order !== previous.order) return false;
  if (current.point === "thread-field" && previous.point === "thread-field") {
    return current.observe === previous.observe && current.valueType === previous.valueType &&
      JSON.stringify(current.choices) === JSON.stringify(previous.choices) &&
      JSON.stringify(current.capabilities) === JSON.stringify(previous.capabilities);
  }
  return "mount" in current && "mount" in previous && current.mount === previous.mount;
}

function retainRegistrations(next: Registry, previous: Registry): Registry {
  const contributionsByPoint = new Map(EXTENSION_POINTS.map((point) => {
    const prior = previous.contributions(point);
    const contributions = next.contributions(point).map((record) => {
      const old = previous.find(point, record.pluginId, record.id);
      return old && sameRegistration(record, old) ? old : record;
    });
    const same = prior.length === contributions.length && prior.every((record, index) => record === contributions[index]);
    return [point, same ? prior : Object.freeze(contributions)];
  }));
  function contributions<P extends ExtensionPointId>(point: P): readonly RegisteredContribution<P>[] {
    // Each point maps only to records registered under that point.
    return (contributionsByPoint.get(point) ?? []) as readonly RegisteredContribution<P>[];
  }
  return Object.freeze({
    ...next,
    contributions,
    find<P extends ExtensionPointId>(point: P, pluginId: string, id: string) {
      return contributions(point).find((record) => record.pluginId === pluginId && record.id === id);
    },
  });
}

/** Replaces the host's current plugin definitions. The stock startup supplies none. */
export function setKiroshiDefinitions(definitions: readonly DefinitionEntry[]): void {
  const next = definitions.length > 0 ? retainRegistrations(createRegistry(definitions), registry) : emptyRegistry;
  if (next === registry) return;
  registry = next;
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useKiroshiRegistry(): Registry {
  return useSyncExternalStore(subscribe, getKiroshiRegistry, () => emptyRegistry);
}
