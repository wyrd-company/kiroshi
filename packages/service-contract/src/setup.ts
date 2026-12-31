import type { PluginPeople, SetupStatus } from "./schema.generated.ts";

/** The People view and earlier clients get readiness alone, never personal messages. */
export type SetupProgress = Pick<PluginPeople["people"][number], "finished" | "missing" | "unset">;

export function setupProgress({ ready }: SetupStatus): SetupProgress {
  return { finished: ready, missing: { settings: [], access: [] }, unset: [] };
}
