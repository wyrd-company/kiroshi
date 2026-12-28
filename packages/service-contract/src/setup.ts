// Who has set up a required plugin. The Controller decides it from the latest team base revision, a
// person's own layers and their grants, with the rules that a save of those layers has to pass. The
// state of the plugin's targets plays no part, and neither does a rollback of the configuration.
import { mergeConfigurationSchemas, resolveEffectiveConfiguration } from "./configuration.ts";
import type { BaseConfigurationRevision, ResolveEffectiveInput } from "./configuration.ts";
import type { AccessName, PluginId, PluginPeople } from "./schema.generated.ts";

/** How far a person is with a plugin, as `GET /plugins/{pluginId}/people` shows it. */
export type SetupProgress = Pick<PluginPeople["people"][number], "finished" | "missing" | "unset">;

/** `base` is the latest team base revision, and `personal` holds the person's own layers. */
export interface SetupInput extends Pick<ResolveEffectiveInput, "base" | "personal" | "manifestSchemas" | "matchPatterns"> {
  readonly pluginId: PluginId;
  /** The permissions the plugin requires, and those the person approved for it. */
  readonly access: readonly AccessName[];
  readonly granted: readonly AccessName[];
}

/** A form counts these as not filled in. */
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === "" || (typeof value === "object" && Object.keys(value).length === 0);

/**
 * What is missing before a person has set up a plugin. A setting counts when it has a value in their
 * own layers and a save of those layers with the latest team base would not refuse it, whether by
 * its own schema or by a rule it shares with another setting.
 */
export function setupProgress({ pluginId, access, granted, ...layers }: SetupInput): SetupProgress {
  const { base, personal, manifestSchemas = {} } = layers;
  const settings = mergeConfigurationSchemas(manifestSchemas, base.schemas).schemas[pluginId]?.settings ?? {};
  const resolved = resolveEffectiveConfiguration(layers);
  const conflicts = resolved.outcome === "valid" ? [] : resolved.conflicts.filter((conflict) => conflict.pluginId === undefined || conflict.pluginId === pluginId);
  const refused = (key: string): boolean => conflicts.some(({ pluginId: at, setting, relatedSetting }) => at === undefined || setting === key || relatedSetting === key);
  const own = (key: string): unknown => personal.layers.findLast(({ plugins }) => Object.hasOwn(plugins[pluginId]?.settings ?? {}, key))?.plugins[pluginId]?.settings?.[key];
  const unset = Object.keys(settings).filter((key) => settings[key]!.own === true && (isEmpty(own(key)) || refused(key)));
  const required = base.required?.[pluginId]?.settings ?? [];
  const missing = { settings: unset.filter((key) => required.includes(key)), access: access.filter((name) => !granted.includes(name)) };
  return { finished: missing.settings.length === 0 && missing.access.length === 0, missing, unset };
}

/** Whether a window tells a person who is signed out to sign in before everything else, as the signed configuration asset says. */
export function signInRequired({ required = {} }: Pick<BaseConfigurationRevision, "required">): boolean {
  return Object.values(required).some(({ first }) => first);
}
