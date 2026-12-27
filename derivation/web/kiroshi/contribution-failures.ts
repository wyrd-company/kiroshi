// The widgets and thread fields that failed. They leave nothing in the sidebar or in the thread details,
// so the plugin's page in Settings → Plugins says what happened and tries again.
import { useEffect, useSyncExternalStore } from "react";

export interface ContributionFailure {
  readonly pluginId: string;
  readonly qualifiedId: string;
  readonly title: string;
  readonly message: string;
  readonly retry: () => void;
}

let failures: readonly ContributionFailure[] = [];
const listeners = new Set<() => void>();

function set(next: readonly ContributionFailure[]): void {
  failures = next;
  for (const listener of [...listeners]) listener();
}

/** Tells Settings about a failure until the returned function is called. */
export function reportFailure({ pluginId, qualifiedId, title }: Pick<ContributionFailure, "pluginId" | "qualifiedId" | "title">, message: string, retry: () => void): () => void {
  const failure = { pluginId, qualifiedId, title, message, retry };
  set([...failures, failure]);
  return () => set(failures.filter((entry) => entry !== failure));
}

/** Reports a contribution while `message` says why it failed. `retry` reads what it needs when it is called. */
export function useFailureReport(contribution: Parameters<typeof reportFailure>[0], message: string | null, retry: () => void): void {
  useEffect(() => (message === null ? undefined : reportFailure(contribution, message, retry)), [contribution, message]);
}

/** For a region of widgets: hides it while everything in it is hidden, so that failed ones leave no empty box. */
export const HIDDEN_WHEN_EMPTY = "[&:not(:has(>:not([hidden])))]:hidden";

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const current = (): readonly ContributionFailure[] => failures;

export function useContributionFailures(): readonly ContributionFailure[] {
  return useSyncExternalStore(subscribe, current, current);
}
