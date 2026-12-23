// How a change in Settings → Plugins lands in a user's ordered personal configuration layers.
// The plugin settings design (docs/technical-designs/plugin-settings.yml) gives the rules. Pure.

export interface PluginLayerEntry {
  readonly enabled: boolean;
  readonly settings?: Readonly<Record<string, unknown>>;
}

export interface ConfigurationLayer {
  readonly id: string;
  readonly name: string;
  readonly plugins: Readonly<Record<string, PluginLayerEntry>>;
}

/** Changes to one plugin that save together, in one revision. */
export interface PluginEdit {
  readonly enabled?: boolean;
  readonly settings: Readonly<Record<string, unknown>>;
  /** Setting keys to remove from every personal layer. */
  readonly resets: readonly string[];
  /** Removes the plugin from every personal layer before the other changes apply. */
  readonly resetPlugin: boolean;
}

export const NO_EDIT: PluginEdit = Object.freeze({ settings: Object.freeze({}), resets: Object.freeze([]), resetPlugin: false });

/** The layer Settings adds when no personal layer declares the plugin. */
const PERSONAL_LAYER = { id: "personal", name: "Personal" } as const;

const has = (record: object, key: string): boolean => Object.hasOwn(record, key);

function without<Value>(record: Readonly<Record<string, Value>>, keys: readonly string[]): Record<string, Value> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

/** Combines two edits of one plugin, the later one winning. */
export function mergeEdits(earlier: PluginEdit, later: Partial<PluginEdit>): PluginEdit {
  if (later.resetPlugin) return { ...NO_EDIT, ...later, resetPlugin: true };
  const settings = later.settings ?? {};
  const resets = later.resets ?? [];
  const enabled = later.enabled ?? earlier.enabled;
  return {
    ...(enabled === undefined ? {} : { enabled }),
    settings: { ...without(earlier.settings, resets), ...settings },
    resets: [...new Set([...earlier.resets, ...resets])].filter((key) => !has(settings, key)),
    resetPlugin: earlier.resetPlugin,
  };
}

/** Names an edit's parts that are not settings. A setting key starts with a letter, so neither can be one. */
export const ENABLED_PART = "#enabled";
export const RESET_PART = "#reset";

/** The parts an edit changes: its setting keys, its switch and its reset of the whole plugin. */
export function editedParts(edit: PluginEdit): readonly string[] {
  return [...Object.keys(edit.settings), ...edit.resets, ...(edit.enabled === undefined ? [] : [ENABLED_PART]), ...(edit.resetPlugin ? [RESET_PART] : [])];
}

/**
 * An unsaved edit once a write of the same plugin has succeeded: the written parts leave it, except
 * those `isNewer` says the user changed after that write began.
 */
export function settleEdit(edit: PluginEdit, written: PluginEdit, isNewer: (part: string) => boolean): PluginEdit {
  const parts = editedParts(written).filter((part) => !isNewer(part));
  const { enabled, ...rest } = edit;
  const settings = without(edit.settings, parts);
  const resetPlugin = edit.resetPlugin && !parts.includes(RESET_PART);
  // Saving the plugin's reset would drop the written values, so they wait with it.
  if (resetPlugin) for (const key of parts) if (has(written.settings, key)) settings[key] = written.settings[key];
  return { ...rest, ...(enabled === undefined || parts.includes(ENABLED_PART) ? {} : { enabled }), settings, resets: edit.resets.filter((key) => !parts.includes(key)), resetPlugin };
}

export function isEmptyEdit(edit: PluginEdit): boolean {
  return edit.enabled === undefined && !edit.resetPlugin && edit.resets.length === 0 && Object.keys(edit.settings).length === 0;
}

/** The `enabled` the layers give a plugin: the last personal declaration, or the team base's. */
export function declaredEnabled(layers: readonly ConfigurationLayer[], pluginId: string, inherited: boolean): boolean {
  const last = layers.findLast((layer) => has(layer.plugins, pluginId));
  return last === undefined ? inherited : last.plugins[pluginId]!.enabled;
}

/** Whether any personal layer declares the plugin, or the setting when `key` is given. */
export function isPersonal(layers: readonly ConfigurationLayer[], pluginId: string, key?: string): boolean {
  return layers.some((layer) => has(layer.plugins, pluginId) && (key === undefined || has(layer.plugins[pluginId]!.settings ?? {}, key)));
}

/** Drops the named settings from every layer, and an entry they leave empty when nothing else depends on it. */
function resetSettings(layers: readonly ConfigurationLayer[], pluginId: string, keys: readonly string[], inherited: boolean): readonly ConfigurationLayer[] {
  let next = layers;
  for (const [index, layer] of layers.entries()) {
    const entry = has(layer.plugins, pluginId) ? layer.plugins[pluginId]! : undefined;
    if (entry?.settings === undefined || !keys.some((key) => has(entry.settings!, key))) continue;
    const settings = without(entry.settings, keys);
    next = next.with(index, { ...layer, plugins: { ...layer.plugins, [pluginId]: { enabled: entry.enabled, settings } } });
    if (Object.keys(settings).length > 0 || entry.enabled !== inherited) continue;
    const pruned = next.with(index, { ...layer, plugins: without(layer.plugins, [pluginId]) });
    // An earlier layer may still declare the plugin the other way; removing this entry must not flip it.
    if (declaredEnabled(pruned, pluginId, inherited) === declaredEnabled(next, pluginId, inherited)) next = pruned;
  }
  return next;
}

/** A plugin's `enabled` before an edit. */
export interface Enablement {
  /** What the team base gives, which applies when no personal layer declares the plugin. */
  readonly inherited: boolean;
  /** What is in effect. While layers need repair it can differ from what they declare. */
  readonly effective: boolean;
}

/**
 * The user's personal layers with an edit applied. A value goes to the last layer that already
 * declares the plugin, so no later layer hides it; otherwise to the layer `personal`, which is
 * appended when it does not exist. Changing or resetting a setting keeps the `enabled` in effect,
 * so repairing a refused value never turns on a plugin that the refusal had turned off.
 */
export function applyEdit(layers: readonly ConfigurationLayer[], pluginId: string, edit: PluginEdit, { inherited, effective }: Enablement): readonly ConfigurationLayer[] {
  const enabled = edit.enabled ?? (edit.resetPlugin ? inherited : effective);
  let next = layers;
  if (edit.resetPlugin) next = next.map((layer) => (has(layer.plugins, pluginId) ? { ...layer, plugins: without(layer.plugins, [pluginId]) } : layer));
  if (edit.resets.length > 0) next = resetSettings(next, pluginId, edit.resets, inherited);
  if (edit.enabled === undefined && Object.keys(edit.settings).length === 0 && declaredEnabled(next, pluginId, inherited) === enabled) return next;

  const declaring = next.findLastIndex((layer) => has(layer.plugins, pluginId));
  let index = declaring === -1 ? next.findIndex((layer) => layer.id === PERSONAL_LAYER.id) : declaring;
  if (index === -1) {
    index = next.length;
    next = [...next, { ...PERSONAL_LAYER, plugins: {} }];
  }
  const layer = next[index]!;
  const current = has(layer.plugins, pluginId) ? layer.plugins[pluginId]! : undefined;
  const entry: PluginLayerEntry = { enabled, settings: { ...current?.settings, ...edit.settings } };
  return next.with(index, { ...layer, plugins: { ...layer.plugins, [pluginId]: entry } });
}
