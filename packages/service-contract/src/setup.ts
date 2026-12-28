// Who has set up a required plugin. The Controller decides it from a person's own layers, the latest
// merged schema and their grants, whatever state the plugin's targets are in and also while the
// person's configuration is rolled back.
import { acceptsSettingValue } from "./configuration.ts";
import type { BaseConfigurationRevision, PersonalConfigurationState, PluginConfigurationSchema, RequiredPlugin } from "./configuration.ts";
import type { AccessName, PluginId, PluginPeople } from "./schema.generated.ts";

/** How far a person is with a plugin, as `GET /plugins/{pluginId}/people` shows it. */
export type SetupProgress = Pick<PluginPeople["people"][number], "finished" | "missing" | "unset">;

export interface SetupInput {
  readonly pluginId: PluginId;
  /** What the latest team base revision requires of the plugin, or undefined when it is not required. */
  readonly required?: RequiredPlugin | undefined;
  /** The plugin's schema as the latest team base revision tightens it, or undefined when it declares none. */
  readonly schema?: PluginConfigurationSchema | undefined;
  readonly personal: PersonalConfigurationState;
  /** The permissions the plugin requires, and those the person approved for it. */
  readonly access: readonly AccessName[];
  readonly granted: readonly AccessName[];
}

/** A form counts these as not filled in. */
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === "" || (typeof value === "object" && Object.keys(value).length === 0);

/** What is missing before a person has set up a plugin. A value counts when it is in their own layers and the schema accepts it. */
export function setupProgress({ pluginId, required, schema, personal, access, granted }: SetupInput): SetupProgress {
  const own = Object.entries(schema?.settings ?? {}).filter(([, setting]) => setting.own === true);
  const unset = own.flatMap(([key, setting]) => {
    const values = personal.layers.flatMap(({ plugins }) => (Object.hasOwn(plugins, pluginId) && Object.hasOwn(plugins[pluginId]!.settings ?? {}, key) ? [plugins[pluginId]!.settings![key]] : []));
    const value = values.at(-1);
    return isEmpty(value) || !acceptsSettingValue(setting, value) ? [key] : [];
  });
  const missing = { settings: unset.filter((key) => required?.settings.includes(key)), access: access.filter((name) => !granted.includes(name)) };
  return { finished: missing.settings.length === 0 && missing.access.length === 0, missing, unset };
}

/** Whether a window tells a person who is signed out to sign in before everything else, as the signed configuration asset says. */
export function signInRequired({ required = {} }: Pick<BaseConfigurationRevision, "required">): boolean {
  return Object.values(required).some(({ first }) => first);
}
