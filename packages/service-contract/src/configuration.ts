// Layered configuration contract: versioned team base layers, ordered personal layers, explicit
// enablement, whole-value replacement, field-level provenance, per-user combined validation,
// invalid revision rollback and visible conflict details. Pure and dependency-free.
import { PLUGIN_ID_PATTERN } from "./schema.generated.ts";
import type { AccessName, PluginId } from "./schema.generated.ts";

export const BASE_LAYER_ID = "base" as const;
export const LAYER_ID_PATTERN = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
export const SETTING_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/u;
export const MAX_LAYER_NAME_LENGTH = 80;
export const MAX_SUMMARY_LENGTH = 200;
export const MAX_PERSONAL_LAYERS = 32;

export type SettingType = "string" | "number" | "integer" | "boolean" | "array" | "object";
export type LayerKind = "base" | "personal";

export interface SettingItemSchema {
  readonly type: SettingType;
  readonly enum?: readonly unknown[];
}

export interface SettingSchema {
  readonly type: SettingType;
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly items?: SettingItemSchema;
}

export type SettingConstraint =
  | {
      readonly kind: "in_list";
      readonly setting: string;
      readonly listSetting: string;
      readonly message?: string;
    }
  | {
      readonly kind: "lte";
      readonly setting: string;
      readonly limitSetting: string;
      readonly message?: string;
    }
  | {
      readonly kind: "forbid_when";
      readonly setting: string;
      readonly forbiddenValue: unknown;
      readonly whenSetting: string;
      readonly equals: unknown;
      readonly message?: string;
    };

export interface PluginConfigurationSchema {
  readonly title?: string;
  readonly description?: string;
  readonly settings: Readonly<Record<string, SettingSchema>>;
  readonly constraints?: readonly SettingConstraint[];
}

export interface PluginLayerEntry {
  readonly enabled: boolean;
  readonly settings?: Readonly<Record<string, unknown>>;
}

export interface ConfigurationLayer {
  readonly id: string;
  readonly name: string;
  readonly plugins: Readonly<Record<string, PluginLayerEntry>>;
}

export interface LayerSource {
  readonly layerId: string;
  readonly layerName: string;
  readonly layerKind: LayerKind;
  readonly revision: number;
}

export interface ConfigurationPublisher {
  readonly userId: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly subject: string;
}

export interface BaseConfigurationRevision {
  readonly revision: number;
  readonly publishedAt: string | null;
  readonly publishedBy: ConfigurationPublisher | null;
  readonly summary: string;
  readonly layer: ConfigurationLayer;
  readonly schemas: Readonly<Record<string, PluginConfigurationSchema>>;
}

export interface PersonalConfigurationState {
  readonly revision: number;
  readonly updatedAt: string | null;
  readonly layers: readonly ConfigurationLayer[];
}

export interface PluginProvenance {
  readonly enabled: LayerSource;
  readonly settings: Readonly<Record<string, LayerSource>>;
}

export interface EffectivePluginConfiguration {
  readonly pluginId: PluginId;
  readonly enabled: boolean;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly provenance: PluginProvenance;
  /** Permission grants are managed separately from configuration; enabling a plugin never changes them. */
  readonly grants: readonly AccessName[];
  /** Target assignments are managed separately through policies and bindings; enabling a plugin never assigns it. */
  readonly assignedTargets: readonly string[];
}

export interface EffectiveConfiguration {
  readonly baseRevision: number;
  readonly personalRevision: number;
  readonly plugins: Readonly<Record<string, EffectivePluginConfiguration>>;
}

export type ConflictCode =
  | "missing_enabled"
  | "invalid_enabled"
  | "invalid_plugin_id"
  | "invalid_layer"
  | "duplicate_layer_id"
  | "reserved_layer_id"
  | "invalid_setting_key"
  | "invalid_setting_type"
  | "invalid_setting_value"
  | "invalid_schema"
  | "constraint_violation"
  | "revision_conflict";

export interface ConfigurationConflict {
  readonly code: ConflictCode;
  readonly layerId: string;
  readonly layerName: string;
  readonly layerKind: LayerKind;
  readonly pluginId?: string;
  readonly setting?: string;
  readonly relatedLayerId?: string;
  readonly relatedLayerName?: string;
  readonly relatedLayerKind?: LayerKind;
  readonly relatedSetting?: string;
  readonly message: string;
}

export interface PublishBaseRequest {
  readonly expectedRevision: number;
  readonly summary?: string;
  readonly layer: ConfigurationLayer;
  readonly schemas?: Readonly<Record<string, PluginConfigurationSchema>>;
}

export interface UpdatePersonalLayersRequest {
  readonly expectedRevision: number;
  readonly layers: readonly ConfigurationLayer[];
}

export type ResolveConfigurationResult =
  | { readonly outcome: "valid"; readonly effective: EffectiveConfiguration }
  | { readonly outcome: "invalid"; readonly conflicts: readonly ConfigurationConflict[] };

export type PublishBaseResult =
  | { readonly outcome: "published"; readonly base: BaseConfigurationRevision }
  | {
      readonly outcome: "revision_conflict";
      readonly expectedRevision: number;
      readonly currentRevision: number;
      readonly conflicts: readonly ConfigurationConflict[];
    }
  | {
      readonly outcome: "invalid";
      readonly keptRevision: number;
      readonly conflicts: readonly ConfigurationConflict[];
    };

export type UpdatePersonalResult =
  | {
      readonly outcome: "updated";
      readonly personal: PersonalConfigurationState;
      readonly effective: EffectiveConfiguration;
    }
  | {
      readonly outcome: "revision_conflict";
      readonly expectedRevision: number;
      readonly currentRevision: number;
      readonly conflicts: readonly ConfigurationConflict[];
    }
  | {
      readonly outcome: "invalid";
      readonly keptRevision: number;
      readonly conflicts: readonly ConfigurationConflict[];
    };

export interface SessionConfigurationEvaluation {
  readonly activeBaseRevision: number;
  readonly targetBaseRevision: number;
  readonly latestBaseRevision: number;
  readonly updatePending: boolean;
  readonly rolledBack: boolean;
  readonly effective: EffectiveConfiguration;
  readonly conflicts: readonly ConfigurationConflict[];
  readonly pendingConflicts: readonly ConfigurationConflict[];
}

const SETTING_TYPES = new Set<SettingType>(["string", "number", "integer", "boolean", "array", "object"]);
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (object: object, key: string): boolean => Object.hasOwn(object, key);

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => own(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function cloneJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => cloneJson(item)) as unknown as T;
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "__proto__") continue;
    copy[key] = cloneJson(item);
  }
  return copy as T;
}

function matchesType(type: SettingType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    default:
      return false;
  }
}

export function emptyBaseRevision(): BaseConfigurationRevision {
  return {
    revision: 0,
    publishedAt: null,
    publishedBy: null,
    summary: "Initial empty base configuration",
    layer: {
      id: BASE_LAYER_ID,
      name: "Team base",
      plugins: {},
    },
    schemas: {},
  };
}

export function emptyPersonalState(): PersonalConfigurationState {
  return {
    revision: 0,
    updatedAt: null,
    layers: [],
  };
}

function validateSettingSchemaObject(
  schema: unknown,
  pluginId: string,
  settingKey: string,
  conflicts: ConfigurationConflict[],
): void {
  if (!isRecord(schema)) {
    conflicts.push({
      code: "invalid_schema",
      layerId: BASE_LAYER_ID,
      layerName: "Team base",
      layerKind: "base",
      pluginId,
      setting: settingKey,
      message: `Schema for setting "${settingKey}" on plugin "${pluginId}" must be an object.`,
    });
    return;
  }
  if (typeof schema.type !== "string" || !SETTING_TYPES.has(schema.type as SettingType)) {
    conflicts.push({
      code: "invalid_schema",
      layerId: BASE_LAYER_ID,
      layerName: "Team base",
      layerKind: "base",
      pluginId,
      setting: settingKey,
      message: `Schema for setting "${settingKey}" on plugin "${pluginId}" must declare a valid type.`,
    });
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    conflicts.push({
      code: "invalid_schema",
      layerId: BASE_LAYER_ID,
      layerName: "Team base",
      layerKind: "base",
      pluginId,
      setting: settingKey,
      message: `Schema enum for setting "${settingKey}" on plugin "${pluginId}" must be a non-empty array.`,
    });
  }
  if (schema.items !== undefined) {
    if (!isRecord(schema.items) || typeof schema.items.type !== "string" || !SETTING_TYPES.has(schema.items.type as SettingType)) {
      conflicts.push({
        code: "invalid_schema",
        layerId: BASE_LAYER_ID,
        layerName: "Team base",
        layerKind: "base",
        pluginId,
        setting: settingKey,
        message: `Schema items for setting "${settingKey}" on plugin "${pluginId}" must declare a valid item type.`,
      });
    }
  }
}

export function validatePluginSchemas(schemas: unknown): ConfigurationConflict[] {
  const conflicts: ConfigurationConflict[] = [];
  if (schemas === undefined) return conflicts;
  if (!isRecord(schemas)) {
    conflicts.push({
      code: "invalid_schema",
      layerId: BASE_LAYER_ID,
      layerName: "Team base",
      layerKind: "base",
      message: "Configuration schemas must be an object keyed by plugin ID.",
    });
    return conflicts;
  }
  for (const [pluginId, pluginSchema] of Object.entries(schemas)) {
    if (!PLUGIN_ID_PATTERN.test(pluginId) || pluginId.length > 64) {
      conflicts.push({
        code: "invalid_plugin_id",
        layerId: BASE_LAYER_ID,
        layerName: "Team base",
        layerKind: "base",
        pluginId,
        message: `Schema plugin ID "${pluginId}" is not a valid plugin ID.`,
      });
      continue;
    }
    if (!isRecord(pluginSchema) || !isRecord(pluginSchema.settings)) {
      conflicts.push({
        code: "invalid_schema",
        layerId: BASE_LAYER_ID,
        layerName: "Team base",
        layerKind: "base",
        pluginId,
        message: `Schema for plugin "${pluginId}" must be an object with a settings map.`,
      });
      continue;
    }
    for (const [settingKey, settingSchema] of Object.entries(pluginSchema.settings)) {
      if (!SETTING_KEY_PATTERN.test(settingKey)) {
        conflicts.push({
          code: "invalid_setting_key",
          layerId: BASE_LAYER_ID,
          layerName: "Team base",
          layerKind: "base",
          pluginId,
          setting: settingKey,
          message: `Setting key "${settingKey}" in schema for "${pluginId}" is invalid.`,
        });
        continue;
      }
      validateSettingSchemaObject(settingSchema, pluginId, settingKey, conflicts);
    }
    if (pluginSchema.constraints !== undefined) {
      if (!Array.isArray(pluginSchema.constraints)) {
        conflicts.push({
          code: "invalid_schema",
          layerId: BASE_LAYER_ID,
          layerName: "Team base",
          layerKind: "base",
          pluginId,
          message: `Constraints for plugin "${pluginId}" must be an array.`,
        });
      } else {
        for (const constraint of pluginSchema.constraints) {
          if (!isRecord(constraint) || typeof constraint.kind !== "string" || typeof constraint.setting !== "string") {
            conflicts.push({
              code: "invalid_schema",
              layerId: BASE_LAYER_ID,
              layerName: "Team base",
              layerKind: "base",
              pluginId,
              message: `Constraint on plugin "${pluginId}" is malformed.`,
            });
            continue;
          }
          if (constraint.kind === "in_list" && typeof constraint.listSetting !== "string") {
            conflicts.push({
              code: "invalid_schema",
              layerId: BASE_LAYER_ID,
              layerName: "Team base",
              layerKind: "base",
              pluginId,
              setting: constraint.setting,
              message: `in_list constraint for "${constraint.setting}" must name listSetting.`,
            });
          } else if (constraint.kind === "lte" && typeof constraint.limitSetting !== "string") {
            conflicts.push({
              code: "invalid_schema",
              layerId: BASE_LAYER_ID,
              layerName: "Team base",
              layerKind: "base",
              pluginId,
              setting: constraint.setting,
              message: `lte constraint for "${constraint.setting}" must name limitSetting.`,
            });
          } else if (
            constraint.kind === "forbid_when" &&
            (typeof constraint.whenSetting !== "string" || !own(constraint, "forbiddenValue") || !own(constraint, "equals"))
          ) {
            conflicts.push({
              code: "invalid_schema",
              layerId: BASE_LAYER_ID,
              layerName: "Team base",
              layerKind: "base",
              pluginId,
              setting: constraint.setting,
              message: `forbid_when constraint for "${constraint.setting}" must specify whenSetting, equals and forbiddenValue.`,
            });
          } else if (constraint.kind !== "in_list" && constraint.kind !== "lte" && constraint.kind !== "forbid_when") {
            conflicts.push({
              code: "invalid_schema",
              layerId: BASE_LAYER_ID,
              layerName: "Team base",
              layerKind: "base",
              pluginId,
              setting: constraint.setting,
              message: `Unknown constraint kind "${constraint.kind}" on plugin "${pluginId}".`,
            });
          }
        }
      }
    }
  }
  return conflicts;
}

function validateLayerStructure(
  layer: unknown,
  layerKind: LayerKind,
  fallbackId: string,
  conflicts: ConfigurationConflict[],
): ConfigurationLayer | null {
  if (!isRecord(layer)) {
    conflicts.push({
      code: "invalid_layer",
      layerId: fallbackId,
      layerName: fallbackId,
      layerKind,
      message: `Layer "${fallbackId}" must be a JSON object with id, name and plugins.`,
    });
    return null;
  }
  const layerId = typeof layer.id === "string" && layer.id.trim() !== "" ? layer.id : fallbackId;
  const layerName = typeof layer.name === "string" && layer.name.trim() !== "" ? layer.name.trim() : layerId;

  if (typeof layer.id !== "string" || !LAYER_ID_PATTERN.test(layer.id) || layer.id.length > 64) {
    conflicts.push({
      code: "invalid_layer",
      layerId: layerId.slice(0, 64) || fallbackId,
      layerName: layerName.slice(0, MAX_LAYER_NAME_LENGTH),
      layerKind,
      message: `Layer ID "${String(layer.id)}" must use lowercase letters, digits, '.', '_' or '-'.`,
    });
  } else if (layerKind === "base" && layer.id !== BASE_LAYER_ID) {
    conflicts.push({
      code: "reserved_layer_id",
      layerId: layer.id,
      layerName: layerName.slice(0, MAX_LAYER_NAME_LENGTH),
      layerKind,
      message: `The team base layer must use ID "${BASE_LAYER_ID}".`,
    });
  } else if (layerKind === "personal" && layer.id === BASE_LAYER_ID) {
    conflicts.push({
      code: "reserved_layer_id",
      layerId: layer.id,
      layerName: layerName.slice(0, MAX_LAYER_NAME_LENGTH),
      layerKind,
      message: `Personal layers cannot use the reserved ID "${BASE_LAYER_ID}".`,
    });
  }

  if (typeof layer.name !== "string" || layer.name.trim() === "" || layer.name.length > MAX_LAYER_NAME_LENGTH) {
    conflicts.push({
      code: "invalid_layer",
      layerId: layerId.slice(0, 64) || fallbackId,
      layerName: layerName.slice(0, MAX_LAYER_NAME_LENGTH),
      layerKind,
      message: `Layer "${layerId}" must have a name between 1 and ${MAX_LAYER_NAME_LENGTH} characters.`,
    });
  }

  for (const key of Object.keys(layer)) {
    if (key !== "id" && key !== "name" && key !== "plugins") {
      conflicts.push({
        code: "invalid_layer",
        layerId: layerId.slice(0, 64) || fallbackId,
        layerName: layerName.slice(0, MAX_LAYER_NAME_LENGTH),
        layerKind,
        message: `Layer "${layerId}" contains unsupported member "${key}".`,
      });
    }
  }

  if (!isRecord(layer.plugins)) {
    conflicts.push({
      code: "invalid_layer",
      layerId: layerId.slice(0, 64) || fallbackId,
      layerName: layerName.slice(0, MAX_LAYER_NAME_LENGTH),
      layerKind,
      message: `Layer "${layerName}" must provide a plugins object.`,
    });
    return null;
  }

  const normalizedPlugins: Record<string, PluginLayerEntry> = {};
  for (const [pluginId, entry] of Object.entries(layer.plugins)) {
    if (!PLUGIN_ID_PATTERN.test(pluginId) || pluginId.length > 64) {
      conflicts.push({
        code: "invalid_plugin_id",
        layerId,
        layerName,
        layerKind,
        pluginId: pluginId.slice(0, 64),
        message: `Plugin ID "${pluginId}" in layer "${layerName}" is not a valid plugin ID.`,
      });
      continue;
    }
    if (!isRecord(entry)) {
      conflicts.push({
        code: "invalid_layer",
        layerId,
        layerName,
        layerKind,
        pluginId,
        message: `Declaration for plugin "${pluginId}" in layer "${layerName}" must be an object.`,
      });
      continue;
    }
    for (const member of Object.keys(entry)) {
      if (member !== "enabled" && member !== "settings") {
        conflicts.push({
          code: "invalid_layer",
          layerId,
          layerName,
          layerKind,
          pluginId,
          message: `Declaration for plugin "${pluginId}" in layer "${layerName}" contains unsupported member "${member}".`,
        });
      }
    }
    if (!own(entry, "enabled")) {
      conflicts.push({
        code: "missing_enabled",
        layerId,
        layerName,
        layerKind,
        pluginId,
        setting: "enabled",
        message: `Plugin "${pluginId}" in layer "${layerName}" requires an explicit boolean "enabled" field.`,
      });
      continue;
    }
    if (typeof entry.enabled !== "boolean") {
      conflicts.push({
        code: "invalid_enabled",
        layerId,
        layerName,
        layerKind,
        pluginId,
        setting: "enabled",
        message: `Plugin "${pluginId}" in layer "${layerName}" must set "enabled" to true or false.`,
      });
      continue;
    }
    let normalizedSettings: Record<string, unknown> | undefined;
    if (entry.settings !== undefined) {
      if (!isRecord(entry.settings)) {
        conflicts.push({
          code: "invalid_setting_type",
          layerId,
          layerName,
          layerKind,
          pluginId,
          setting: "settings",
          message: `Settings for plugin "${pluginId}" in layer "${layerName}" must be a JSON object.`,
        });
        continue;
      }
      normalizedSettings = {};
      for (const [settingKey, settingValue] of Object.entries(entry.settings)) {
        if (!SETTING_KEY_PATTERN.test(settingKey)) {
          conflicts.push({
            code: "invalid_setting_key",
            layerId,
            layerName,
            layerKind,
            pluginId,
            setting: settingKey.slice(0, 64),
            message: `Setting key "${settingKey}" on plugin "${pluginId}" in layer "${layerName}" is invalid.`,
          });
          continue;
        }
        normalizedSettings[settingKey] = cloneJson(settingValue);
      }
    }
    normalizedPlugins[pluginId] = {
      enabled: entry.enabled,
      ...(normalizedSettings !== undefined ? { settings: normalizedSettings } : {}),
    };
  }

  return {
    id: layerId,
    name: layerName,
    plugins: normalizedPlugins,
  };
}

function validateSettingValue(
  pluginId: string,
  settingKey: string,
  value: unknown,
  schema: SettingSchema,
  source: LayerSource,
  conflicts: ConfigurationConflict[],
): void {
  if (!matchesType(schema.type, value)) {
    conflicts.push({
      code: "invalid_setting_type",
      layerId: source.layerId,
      layerName: source.layerName,
      layerKind: source.layerKind,
      pluginId,
      setting: settingKey,
      message: `Setting "${settingKey}" on "${pluginId}" from layer "${source.layerName}" must be of type ${schema.type}.`,
    });
    return;
  }
  if (schema.enum !== undefined && !schema.enum.some((allowed) => deepEqual(allowed, value))) {
    conflicts.push({
      code: "invalid_setting_value",
      layerId: source.layerId,
      layerName: source.layerName,
      layerKind: source.layerKind,
      pluginId,
      setting: settingKey,
      message: `Setting "${settingKey}" (${JSON.stringify(value)}) on "${pluginId}" from layer "${source.layerName}" must be one of ${JSON.stringify(schema.enum)}.`,
    });
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      conflicts.push({
        code: "invalid_setting_value",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: settingKey,
        message: `Setting "${settingKey}" (${value}) on "${pluginId}" from layer "${source.layerName}" must be at least ${schema.minimum}.`,
      });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      conflicts.push({
        code: "invalid_setting_value",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: settingKey,
        message: `Setting "${settingKey}" (${value}) on "${pluginId}" from layer "${source.layerName}" must be at most ${schema.maximum}.`,
      });
    }
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      conflicts.push({
        code: "invalid_setting_value",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: settingKey,
        message: `Setting "${settingKey}" on "${pluginId}" from layer "${source.layerName}" must be at least ${schema.minLength} characters.`,
      });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      conflicts.push({
        code: "invalid_setting_value",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: settingKey,
        message: `Setting "${settingKey}" on "${pluginId}" from layer "${source.layerName}" must be at most ${schema.maxLength} characters.`,
      });
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      conflicts.push({
        code: "invalid_setting_value",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: settingKey,
        message: `Setting "${settingKey}" on "${pluginId}" from layer "${source.layerName}" must contain at least ${schema.minItems} item(s).`,
      });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      conflicts.push({
        code: "invalid_setting_value",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: settingKey,
        message: `Setting "${settingKey}" on "${pluginId}" from layer "${source.layerName}" must contain at most ${schema.maxItems} item(s).`,
      });
    }
    if (schema.items !== undefined) {
      for (const [index, item] of value.entries()) {
        if (!matchesType(schema.items.type, item)) {
          conflicts.push({
            code: "invalid_setting_type",
            layerId: source.layerId,
            layerName: source.layerName,
            layerKind: source.layerKind,
            pluginId,
            setting: settingKey,
            message: `Item ${index} of setting "${settingKey}" on "${pluginId}" from layer "${source.layerName}" must be of type ${schema.items.type}.`,
          });
        } else if (schema.items.enum !== undefined && !schema.items.enum.some((allowed) => deepEqual(allowed, item))) {
          conflicts.push({
            code: "invalid_setting_value",
            layerId: source.layerId,
            layerName: source.layerName,
            layerKind: source.layerKind,
            pluginId,
            setting: settingKey,
            message: `Item ${index} (${JSON.stringify(item)}) of setting "${settingKey}" on "${pluginId}" from layer "${source.layerName}" must be one of ${JSON.stringify(schema.items.enum)}.`,
          });
        }
      }
    }
  }
}

function validateConstraints(
  pluginId: string,
  settings: Readonly<Record<string, unknown>>,
  provenance: Readonly<Record<string, LayerSource>>,
  constraints: readonly SettingConstraint[],
  conflicts: ConfigurationConflict[],
): void {
  for (const constraint of constraints) {
    if (!own(settings, constraint.setting)) continue;
    const settingValue = settings[constraint.setting];
    const source = provenance[constraint.setting];
    if (!source) continue;

    if (constraint.kind === "in_list") {
      if (!own(settings, constraint.listSetting)) continue;
      const listValue = settings[constraint.listSetting];
      const relatedSource = provenance[constraint.listSetting];
      if (!Array.isArray(listValue) || listValue.some((item) => deepEqual(item, settingValue))) continue;
      conflicts.push({
        code: "constraint_violation",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: constraint.setting,
        ...(relatedSource
          ? {
              relatedLayerId: relatedSource.layerId,
              relatedLayerName: relatedSource.layerName,
              relatedLayerKind: relatedSource.layerKind,
              relatedSetting: constraint.listSetting,
            }
          : {}),
        message:
          constraint.message ??
          `Setting "${constraint.setting}" (${JSON.stringify(settingValue)}) from layer "${source.layerName}" is not allowed by "${constraint.listSetting}" (${JSON.stringify(listValue)}) from layer "${relatedSource?.layerName ?? BASE_LAYER_ID}".`,
      });
    } else if (constraint.kind === "lte") {
      if (!own(settings, constraint.limitSetting)) continue;
      const limitValue = settings[constraint.limitSetting];
      const relatedSource = provenance[constraint.limitSetting];
      if (typeof settingValue !== "number" || typeof limitValue !== "number" || settingValue <= limitValue) continue;
      conflicts.push({
        code: "constraint_violation",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: constraint.setting,
        ...(relatedSource
          ? {
              relatedLayerId: relatedSource.layerId,
              relatedLayerName: relatedSource.layerName,
              relatedLayerKind: relatedSource.layerKind,
              relatedSetting: constraint.limitSetting,
            }
          : {}),
        message:
          constraint.message ??
          `Setting "${constraint.setting}" (${settingValue}) from layer "${source.layerName}" exceeds "${constraint.limitSetting}" (${limitValue}) from layer "${relatedSource?.layerName ?? BASE_LAYER_ID}".`,
      });
    } else if (constraint.kind === "forbid_when") {
      if (!own(settings, constraint.whenSetting)) continue;
      const whenValue = settings[constraint.whenSetting];
      const relatedSource = provenance[constraint.whenSetting];
      if (!deepEqual(whenValue, constraint.equals) || !deepEqual(settingValue, constraint.forbiddenValue)) continue;
      conflicts.push({
        code: "constraint_violation",
        layerId: source.layerId,
        layerName: source.layerName,
        layerKind: source.layerKind,
        pluginId,
        setting: constraint.setting,
        ...(relatedSource
          ? {
              relatedLayerId: relatedSource.layerId,
              relatedLayerName: relatedSource.layerName,
              relatedLayerKind: relatedSource.layerKind,
              relatedSetting: constraint.whenSetting,
            }
          : {}),
        message:
          constraint.message ??
          `Setting "${constraint.setting}" (${JSON.stringify(settingValue)}) from layer "${source.layerName}" conflicts with "${constraint.whenSetting}" (${JSON.stringify(whenValue)}) from layer "${relatedSource?.layerName ?? BASE_LAYER_ID}".`,
      });
    }
  }
}

export interface ResolveEffectiveInput {
  readonly base: BaseConfigurationRevision;
  readonly personal: PersonalConfigurationState;
  /** Caller's current permission grants (read-only; configuration never modifies them). */
  readonly grantsByPlugin?: Readonly<Record<string, readonly AccessName[]>>;
  /** Caller's current assigned targets per plugin (read-only; configuration never assigns plugins). */
  readonly assignedTargetsByPlugin?: Readonly<Record<string, readonly string[]>>;
}

/**
 * Applies `base` first, then `personal.layers` in listed order. Validates explicit enablement,
 * whole-value setting replacement, setting schemas, and cross-setting constraints across the
 * combined result, recording provenance for every value.
 */
export function resolveEffectiveConfiguration({
  base,
  personal,
  grantsByPlugin = {},
  assignedTargetsByPlugin = {},
}: ResolveEffectiveInput): ResolveConfigurationResult {
  const conflicts: ConfigurationConflict[] = [];
  conflicts.push(...validatePluginSchemas(base.schemas));

  const normalizedBase = validateLayerStructure(base.layer, "base", BASE_LAYER_ID, conflicts);
  const normalizedPersonal: ConfigurationLayer[] = [];

  if (!Array.isArray(personal.layers)) {
    conflicts.push({
      code: "invalid_layer",
      layerId: "personal",
      layerName: "Personal layers",
      layerKind: "personal",
      message: "Personal layers must be an ordered array of layers.",
    });
  } else {
    if (personal.layers.length > MAX_PERSONAL_LAYERS) {
      conflicts.push({
        code: "invalid_layer",
        layerId: "personal",
        layerName: "Personal layers",
        layerKind: "personal",
        message: `At most ${MAX_PERSONAL_LAYERS} personal layers are supported.`,
      });
    }
    const seenIds = new Set<string>();
    for (const [index, layer] of personal.layers.entries()) {
      const normalized = validateLayerStructure(layer, "personal", `personal-${index + 1}`, conflicts);
      if (normalized) {
        if (seenIds.has(normalized.id)) {
          conflicts.push({
            code: "duplicate_layer_id",
            layerId: normalized.id,
            layerName: normalized.name,
            layerKind: "personal",
            message: `Personal layer ID "${normalized.id}" appears more than once.`,
          });
        } else {
          seenIds.add(normalized.id);
          normalizedPersonal.push(normalized);
        }
      }
    }
  }

  if (conflicts.length > 0 || normalizedBase === null) {
    return { outcome: "invalid", conflicts };
  }

  const ordered: readonly { readonly layer: ConfigurationLayer; readonly kind: LayerKind; readonly revision: number }[] = [
    { layer: normalizedBase, kind: "base", revision: base.revision },
    ...normalizedPersonal.map((layer) => ({ layer, kind: "personal" as const, revision: personal.revision })),
  ];

  const merged = new Map<
    string,
    {
      enabled: boolean;
      enabledSource: LayerSource;
      settings: Record<string, unknown>;
      settingSources: Record<string, LayerSource>;
    }
  >();

  for (const { layer, kind, revision } of ordered) {
    const source: LayerSource = {
      layerId: layer.id,
      layerName: layer.name,
      layerKind: kind,
      revision,
    };
    for (const [pluginId, entry] of Object.entries(layer.plugins)) {
      const existing = merged.get(pluginId);
      if (!existing) {
        const settings: Record<string, unknown> = {};
        const settingSources: Record<string, LayerSource> = {};
        for (const [settingKey, settingValue] of Object.entries(entry.settings ?? {})) {
          settings[settingKey] = cloneJson(settingValue);
          settingSources[settingKey] = source;
        }
        merged.set(pluginId, {
          enabled: entry.enabled,
          enabledSource: source,
          settings,
          settingSources,
        });
      } else {
        // Last declaration wins for explicit `enabled`.
        existing.enabled = entry.enabled;
        existing.enabledSource = source;
        // Omission inherits previous settings; declaring a setting replaces the value as a whole (including lists).
        for (const [settingKey, settingValue] of Object.entries(entry.settings ?? {})) {
          existing.settings[settingKey] = cloneJson(settingValue);
          existing.settingSources[settingKey] = source;
        }
      }
    }
  }

  const plugins: Record<string, EffectivePluginConfiguration> = {};
  for (const pluginId of [...merged.keys()].sort()) {
    const state = merged.get(pluginId)!;
    const schema = own(base.schemas, pluginId) ? base.schemas[pluginId] : undefined;
    if (schema) {
      for (const [settingKey, settingValue] of Object.entries(state.settings)) {
        const settingSchema = own(schema.settings, settingKey) ? schema.settings[settingKey] : undefined;
        const source = state.settingSources[settingKey];
        if (settingSchema && source) {
          validateSettingValue(pluginId, settingKey, settingValue, settingSchema, source, conflicts);
        }
      }
      if (schema.constraints) {
        validateConstraints(pluginId, state.settings, state.settingSources, schema.constraints, conflicts);
      }
    }
    plugins[pluginId] = {
      pluginId,
      enabled: state.enabled,
      settings: state.settings,
      provenance: {
        enabled: state.enabledSource,
        settings: state.settingSources,
      },
      grants: [...(own(grantsByPlugin, pluginId) ? grantsByPlugin[pluginId]! : [])],
      assignedTargets: [...(own(assignedTargetsByPlugin, pluginId) ? assignedTargetsByPlugin[pluginId]! : [])],
    };
  }

  if (conflicts.length > 0) {
    return { outcome: "invalid", conflicts };
  }

  return {
    outcome: "valid",
    effective: {
      baseRevision: base.revision,
      personalRevision: personal.revision,
      plugins,
    },
  };
}

export function enabledPluginIds(effective: EffectiveConfiguration): readonly PluginId[] {
  return Object.values(effective.plugins)
    .filter((plugin) => plugin.enabled)
    .map((plugin) => plugin.pluginId);
}

/** Validates and publishes a new team base revision, keeping `current` untouched on conflict or invalidity. */
export function publishBaseRevision(input: {
  readonly current: BaseConfigurationRevision;
  readonly request: unknown;
  readonly publisher: ConfigurationPublisher;
  readonly now: string;
}): PublishBaseResult {
  const { current, request, publisher, now } = input;
  if (!isRecord(request)) {
    return {
      outcome: "invalid",
      keptRevision: current.revision,
      conflicts: [
        {
          code: "invalid_layer",
          layerId: BASE_LAYER_ID,
          layerName: "Team base",
          layerKind: "base",
          message: "Publish request must be a JSON object with expectedRevision and layer.",
        },
      ],
    };
  }
  const expectedRevision = request.expectedRevision;
  if (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return {
      outcome: "invalid",
      keptRevision: current.revision,
      conflicts: [
        {
          code: "invalid_layer",
          layerId: BASE_LAYER_ID,
          layerName: "Team base",
          layerKind: "base",
          message: "expectedRevision must be a non-negative integer.",
        },
      ],
    };
  }
  if (expectedRevision !== current.revision) {
    return {
      outcome: "revision_conflict",
      expectedRevision,
      currentRevision: current.revision,
      conflicts: [
        {
          code: "revision_conflict",
          layerId: BASE_LAYER_ID,
          layerName: current.layer.name,
          layerKind: "base",
          message: `Base configuration changed to revision ${current.revision} while you were editing revision ${expectedRevision}. Reload the latest revision before publishing.`,
        },
      ],
    };
  }
  const summary =
    typeof request.summary === "string"
      ? request.summary.trim().slice(0, MAX_SUMMARY_LENGTH)
      : `Published base revision ${current.revision + 1}`;
  const schemas = request.schemas !== undefined ? cloneJson(request.schemas as Record<string, PluginConfigurationSchema>) : cloneJson(current.schemas);
  const candidate: BaseConfigurationRevision = {
    revision: current.revision + 1,
    publishedAt: now,
    publishedBy: { ...publisher },
    summary: summary || `Published base revision ${current.revision + 1}`,
    layer: cloneJson(request.layer as ConfigurationLayer),
    schemas,
  };
  const resolved = resolveEffectiveConfiguration({
    base: candidate,
    personal: emptyPersonalState(),
  });
  if (resolved.outcome === "invalid") {
    return {
      outcome: "invalid",
      keptRevision: current.revision,
      conflicts: resolved.conflicts,
    };
  }
  return { outcome: "published", base: candidate };
}

/** Validates and updates a user's personal layers immediately against `targetBase`, keeping `currentPersonal` on failure. */
export function updatePersonalConfiguration(input: {
  readonly targetBase: BaseConfigurationRevision;
  readonly currentPersonal: PersonalConfigurationState;
  readonly request: unknown;
  readonly now: string;
  readonly grantsByPlugin?: Readonly<Record<string, readonly AccessName[]>>;
  readonly assignedTargetsByPlugin?: Readonly<Record<string, readonly string[]>>;
}): UpdatePersonalResult {
  const { targetBase, currentPersonal, request, now, grantsByPlugin, assignedTargetsByPlugin } = input;
  if (!isRecord(request)) {
    return {
      outcome: "invalid",
      keptRevision: currentPersonal.revision,
      conflicts: [
        {
          code: "invalid_layer",
          layerId: "personal",
          layerName: "Personal layers",
          layerKind: "personal",
          message: "Personal update request must be a JSON object with expectedRevision and layers.",
        },
      ],
    };
  }
  const expectedRevision = request.expectedRevision;
  if (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return {
      outcome: "invalid",
      keptRevision: currentPersonal.revision,
      conflicts: [
        {
          code: "invalid_layer",
          layerId: "personal",
          layerName: "Personal layers",
          layerKind: "personal",
          message: "expectedRevision must be a non-negative integer.",
        },
      ],
    };
  }
  if (expectedRevision !== currentPersonal.revision) {
    return {
      outcome: "revision_conflict",
      expectedRevision,
      currentRevision: currentPersonal.revision,
      conflicts: [
        {
          code: "revision_conflict",
          layerId: "personal",
          layerName: "Personal layers",
          layerKind: "personal",
          message: `Your personal layers changed to revision ${currentPersonal.revision} in another session while you were editing revision ${expectedRevision}. Reload before saving.`,
        },
      ],
    };
  }
  const candidate: PersonalConfigurationState = {
    revision: currentPersonal.revision + 1,
    updatedAt: now,
    layers: cloneJson(request.layers as readonly ConfigurationLayer[]),
  };
  const resolved = resolveEffectiveConfiguration({
    base: targetBase,
    personal: candidate,
    ...(grantsByPlugin !== undefined ? { grantsByPlugin } : {}),
    ...(assignedTargetsByPlugin !== undefined ? { assignedTargetsByPlugin } : {}),
  });
  if (resolved.outcome === "invalid") {
    return {
      outcome: "invalid",
      keptRevision: currentPersonal.revision,
      conflicts: resolved.conflicts,
    };
  }
  return {
    outcome: "updated",
    personal: candidate,
    effective: resolved.effective,
  };
}

/**
 * Evaluates a user's active session configuration:
 * - Uses `targetBase` (the base revision pinned when this session signed in).
 * - If `(targetBase + personal)` fails combined validation (for instance after a team base update
 *   tightened a constraint that conflicts with an existing personal layer, or after a newer session
 *   saved personal settings that only validate on a newer base), rolls back the active effective
 *   configuration without ever advancing past `targetBase.revision`, and returns the visible
 *   conflict details.
 * - Reports `updatePending` and `pendingConflicts` when `latestBase` is newer than `targetBase`.
 */
export function evaluateSessionConfiguration(input: {
  readonly targetBase: BaseConfigurationRevision;
  readonly latestBase: BaseConfigurationRevision;
  readonly personal: PersonalConfigurationState;
  readonly lastValidBase?: BaseConfigurationRevision;
  readonly lastValidEffective?: EffectiveConfiguration;
  readonly grantsByPlugin?: Readonly<Record<string, readonly AccessName[]>>;
  readonly assignedTargetsByPlugin?: Readonly<Record<string, readonly string[]>>;
}): SessionConfigurationEvaluation {
  const { targetBase, latestBase, personal, lastValidBase, lastValidEffective, grantsByPlugin, assignedTargetsByPlugin } = input;
  const updatePending = latestBase.revision > targetBase.revision;
  let pendingConflicts: readonly ConfigurationConflict[] = [];
  if (updatePending) {
    const preview = resolveEffectiveConfiguration({
      base: latestBase,
      personal,
      ...(grantsByPlugin !== undefined ? { grantsByPlugin } : {}),
      ...(assignedTargetsByPlugin !== undefined ? { assignedTargetsByPlugin } : {}),
    });
    if (preview.outcome === "invalid") pendingConflicts = preview.conflicts;
  }

  const attempt = resolveEffectiveConfiguration({
    base: targetBase,
    personal,
    ...(grantsByPlugin !== undefined ? { grantsByPlugin } : {}),
    ...(assignedTargetsByPlugin !== undefined ? { assignedTargetsByPlugin } : {}),
  });
  if (attempt.outcome === "valid") {
    return {
      activeBaseRevision: targetBase.revision,
      targetBaseRevision: targetBase.revision,
      latestBaseRevision: latestBase.revision,
      updatePending,
      rolledBack: false,
      effective: attempt.effective,
      conflicts: [],
      pendingConflicts,
    };
  }

  // Combined validation failed on targetBase. Keep the user's last valid configuration without
  // ever advancing an older session past its pinned base revision (`targetBase.revision`).
  if (lastValidBase !== undefined && lastValidBase.revision <= targetBase.revision) {
    const fallbackAttempt = resolveEffectiveConfiguration({
      base: lastValidBase,
      personal,
      ...(grantsByPlugin !== undefined ? { grantsByPlugin } : {}),
      ...(assignedTargetsByPlugin !== undefined ? { assignedTargetsByPlugin } : {}),
    });
    if (fallbackAttempt.outcome === "valid") {
      return {
        activeBaseRevision: lastValidBase.revision,
        targetBaseRevision: targetBase.revision,
        latestBaseRevision: latestBase.revision,
        updatePending,
        rolledBack: true,
        effective: fallbackAttempt.effective,
        conflicts: attempt.conflicts,
        pendingConflicts,
      };
    }
  }

  if (lastValidEffective !== undefined && lastValidEffective.baseRevision <= targetBase.revision) {
    return {
      activeBaseRevision: lastValidEffective.baseRevision,
      targetBaseRevision: targetBase.revision,
      latestBaseRevision: latestBase.revision,
      updatePending,
      rolledBack: true,
      effective: cloneJson(lastValidEffective),
      conflicts: attempt.conflicts,
      pendingConflicts,
    };
  }

  const emptyBase = emptyBaseRevision();
  const emptyAttempt = resolveEffectiveConfiguration({
    base: emptyBase,
    personal,
    ...(grantsByPlugin !== undefined ? { grantsByPlugin } : {}),
    ...(assignedTargetsByPlugin !== undefined ? { assignedTargetsByPlugin } : {}),
  });
  const effective: EffectiveConfiguration =
    emptyAttempt.outcome === "valid"
      ? emptyAttempt.effective
      : { baseRevision: emptyBase.revision, personalRevision: personal.revision, plugins: {} };

  return {
    activeBaseRevision: emptyBase.revision,
    targetBaseRevision: targetBase.revision,
    latestBaseRevision: latestBase.revision,
    updatePending,
    rolledBack: true,
    effective,
    conflicts: attempt.conflicts,
    pendingConflicts,
  };
}

/** Synthetic plugin schemas and example layers aligned with the Kiroshi walkthrough (`example.notes`, `example.probe`). */
export const SYNTHETIC_CONFIGURATION_EXAMPLES = {
  schemas: {
    "example.notes": {
      title: "Team Notes",
      description: "Synthetic notes plugin configuration used for layered configuration checks.",
      settings: {
        defaultFormat: {
          type: "string",
          description: "Output format for generated notes.",
          enum: ["markdown", "plain", "summary"],
        },
        allowedFormats: {
          type: "array",
          description: "Team-allowed formats for generated notes.",
          minItems: 1,
          items: { type: "string", enum: ["markdown", "plain", "summary"] },
        },
        maxItems: {
          type: "integer",
          description: "Maximum notes rendered per digest.",
          minimum: 1,
          maximum: 200,
        },
        maxItemsLimit: {
          type: "integer",
          description: "Team ceiling for maxItems.",
          minimum: 1,
          maximum: 200,
        },
        tags: {
          type: "array",
          description: "Default note filter tags (replaced as a whole list).",
          items: { type: "string" },
        },
        strictMode: {
          type: "boolean",
          description: "When true, forbids automatic sharing.",
        },
        autoShare: {
          type: "boolean",
          description: "Automatically share generated note digests.",
        },
      },
      constraints: [
        {
          kind: "in_list",
          setting: "defaultFormat",
          listSetting: "allowedFormats",
        },
        {
          kind: "lte",
          setting: "maxItems",
          limitSetting: "maxItemsLimit",
        },
        {
          kind: "forbid_when",
          setting: "autoShare",
          forbiddenValue: true,
          whenSetting: "strictMode",
          equals: true,
        },
      ],
    },
    "example.probe": {
      title: "Thread Probe",
      description: "Synthetic diagnostic probe plugin configuration.",
      settings: {
        verbosity: {
          type: "string",
          description: "Diagnostic output verbosity.",
          enum: ["quiet", "normal", "verbose"],
        },
        timeoutMs: {
          type: "integer",
          description: "Probe timeout in milliseconds.",
          minimum: 500,
          maximum: 30000,
        },
        checks: {
          type: "array",
          description: "Ordered list of probe checks (replaced as a whole list).",
          items: { type: "string" },
        },
      },
    },
  } satisfies Readonly<Record<string, PluginConfigurationSchema>>,
  baseV1: {
    summary: "Shared team defaults for Team Notes and Thread Probe",
    layer: {
      id: BASE_LAYER_ID,
      name: "Team base",
      plugins: {
        "example.notes": {
          enabled: true,
          settings: {
            defaultFormat: "markdown",
            allowedFormats: ["markdown", "plain", "summary"],
            maxItems: 25,
            maxItemsLimit: 50,
            tags: ["team", "daily"],
            strictMode: false,
            autoShare: false,
          },
        },
        "example.probe": {
          enabled: false,
          settings: {
            verbosity: "normal",
            timeoutMs: 5000,
            checks: ["status", "latency"],
          },
        },
      },
    } satisfies ConfigurationLayer,
  },
  baseV2Tightened: {
    summary: "Tighten Team Notes to markdown-only, strict mode, and 15-item limit",
    layer: {
      id: BASE_LAYER_ID,
      name: "Team base",
      plugins: {
        "example.notes": {
          enabled: true,
          settings: {
            defaultFormat: "markdown",
            allowedFormats: ["markdown"],
            maxItems: 10,
            maxItemsLimit: 15,
            tags: ["team"],
            strictMode: true,
            autoShare: false,
          },
        },
        "example.probe": {
          enabled: false,
          settings: {
            verbosity: "normal",
            timeoutMs: 5000,
            checks: ["status", "latency"],
          },
        },
      },
    } satisfies ConfigurationLayer,
  },
  personalLayers: [
    {
      id: "workstation",
      name: "Workstation defaults",
      plugins: {
        "example.notes": {
          enabled: true,
          settings: {
            defaultFormat: "plain",
            maxItems: 40,
            tags: ["local", "review"],
          },
        },
        "example.probe": {
          enabled: true,
          settings: {
            verbosity: "verbose",
          },
        },
      },
    },
    {
      id: "focus",
      name: "Focus mode",
      plugins: {
        "example.notes": {
          enabled: true,
          settings: {
            tags: ["urgent"],
          },
        },
      },
    },
  ] satisfies readonly ConfigurationLayer[],
} as const;
