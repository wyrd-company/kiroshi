import { useSyncExternalStore } from "react";
import { createRegistry, type DefinitionEntry, type Registry } from "../frontend-extensions/index.ts";

const emptyRegistry = createRegistry([]);
let registry = emptyRegistry;
const listeners = new Set<() => void>();

export function getKiroshiRegistry(): Registry {
  return registry;
}

/** Replaces the host's current plugin definitions. The stock startup supplies none. */
export function setKiroshiDefinitions(definitions: readonly DefinitionEntry[]): void {
  registry = definitions.length > 0 ? createRegistry(definitions) : emptyRegistry;
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

export function useKiroshiRegistry(): Registry {
  return useSyncExternalStore(subscribe, getKiroshiRegistry, () => emptyRegistry);
}
