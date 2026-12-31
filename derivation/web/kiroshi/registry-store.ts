import {
  createRegistry,
  EXTENSION_POINTS,
  type DefinitionEntry,
  type ExtensionPointId,
  type RegisteredContribution,
  type Registry,
} from "../frontend-extensions/index.ts";

export const emptyRegistry = createRegistry([]);
let registry = emptyRegistry;
const listeners = new Set<() => void>();

export function getKiroshiRegistry(): Registry {
  return registry;
}

function sameRegistration(
  current: RegisteredContribution<ExtensionPointId>,
  previous: RegisteredContribution<ExtensionPointId>,
): boolean {
  if (current.signInSignal !== previous.signInSignal) return false;
  if (current.contribution !== previous.contribution || current.source !== previous.source ||
      current.title !== previous.title || current.order !== previous.order || current.icon !== previous.icon ||
      current.startsHidden !== previous.startsHidden) return false;
  if (current.point === "sidebar-page" && previous.point === "sidebar-page" &&
      current.observeDot !== previous.observeDot) return false;
  if (current.point === "right-panel-tab" && previous.point === "right-panel-tab" &&
      current.letter !== previous.letter) return false;
  if (current.point === "composer-below" && previous.point === "composer-below" && current.side !== previous.side) return false;
  if ("items" in current && "items" in previous) return current.items === previous.items;
  if (current.point === "thread-field" && previous.point === "thread-field") {
    return current.observe === previous.observe && current.valueType === previous.valueType &&
      current.singular === previous.singular && current.plural === previous.plural &&
      JSON.stringify(current.choices) === JSON.stringify(previous.choices) &&
      JSON.stringify(current.capabilities) === JSON.stringify(previous.capabilities);
  }
  if (current.point === "message-check" && previous.point === "message-check" &&
      (current.check !== previous.check || current.progress !== previous.progress || current.tone !== previous.tone)) return false;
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

export function subscribeKiroshiRegistry(notify: () => void): () => void {
  listeners.add(notify);
  return () => listeners.delete(notify);
}
