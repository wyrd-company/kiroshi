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
  /** The setting's label in settings interfaces. */
  readonly title?: string;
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

export interface ConfigurationSchemaProblem {
  /** Where the problem is, as a member path from the schema, such as `.settings.maxItems.minimum`. */
  readonly path: string;
  readonly setting?: string;
  readonly message: string;
}

const MAX_SCHEMA_TITLE_LENGTH = 100;
const MAX_SCHEMA_DESCRIPTION_LENGTH = 300;
const LOWER_BOUNDS = ["minimum", "minLength", "minItems"] as const;
const UPPER_BOUNDS = ["maximum", "maxLength", "maxItems"] as const;
const SCHEMA_MEMBERS = ["title", "description", "settings", "constraints"];
const SETTING_MEMBERS = ["type", "title", "description", "enum", ...LOWER_BOUNDS, ...UPPER_BOUNDS, "items"];
const CONSTRAINT_MEMBERS: Readonly<Record<SettingConstraint["kind"], { readonly required: readonly string[]; readonly settings: readonly string[] }>> = {
  in_list: { required: ["setting", "listSetting"], settings: ["setting", "listSetting"] },
  lte: { required: ["setting", "limitSetting"], settings: ["setting", "limitSetting"] },
  forbid_when: { required: ["setting", "forbiddenValue", "whenSetting", "equals"], settings: ["setting", "whenSetting"] },
};

/** The `enum` values a setting schema's own limits and `items` accept. */
function allowedChoices(schema: SettingSchema): readonly unknown[] {
  const source: LayerSource = { layerId: BASE_LAYER_ID, layerName: BASE_LAYER_ID, layerKind: "base", revision: 0 };
  return (schema.enum ?? []).filter((value) => {
    const refused: ConfigurationConflict[] = [];
    validateSettingValue("", "", value, schema, source, refused);
    return refused.length === 0;
  });
}

/** Why no value can satisfy a well-formed setting schema, or undefined when one can. */
function unsatisfiable(schema: SettingSchema): string | undefined {
  for (const [index, lower] of LOWER_BOUNDS.entries()) {
    const upper = UPPER_BOUNDS[index]!;
    const [min, max] = [schema[lower], schema[upper]];
    if (min === undefined || max === undefined) continue;
    if (min > max) return `"${lower}" ${min} exceeds "${upper}" ${max}.`;
    if (index === 0 && schema.type === "integer" && Math.ceil(min) > Math.floor(max)) return `there is no integer between "${lower}" ${min} and "${upper}" ${max}.`;
  }
  if (schema.enum !== undefined && allowedChoices(schema).length === 0) return `its other rules refuse every "enum" value.`;
  return undefined;
}

/**
 * Every way a value differs from the published `PluginConfigurationSchema`, plus rules that no
 * value can satisfy together and enum values of another type. Plugin manifests and new team base revisions
 * are held to it, so settings interfaces can render any schema the Controller returns.
 */
export function pluginConfigurationSchemaProblems(schema: unknown): readonly ConfigurationSchemaProblem[] {
  const problems: ConfigurationSchemaProblem[] = [];
  const add = (path: string, message: string, setting?: string): void => {
    problems.push({ path, message, ...(setting !== undefined ? { setting } : {}) });
  };
  const unknownMembers = (value: Readonly<Record<string, unknown>>, allowed: readonly string[], path: string, setting?: string): void => {
    for (const member of Object.keys(value)) {
      if (!allowed.includes(member)) add(`${path}.${member}`, `Unknown configuration schema member "${member}".`, setting);
    }
  };
  const text = (value: unknown, path: string, min: number, max: number, setting?: string): void => {
    if (value !== undefined && (typeof value !== "string" || value.length < min || value.length > max)) {
      add(path, `"${path.slice(path.lastIndexOf(".") + 1)}" must be a string of ${min} to ${max} characters.`, setting);
    }
  };
  const valueSchema = (value: Readonly<Record<string, unknown>>, path: string, setting: string): void => {
    const known = typeof value.type === "string" && SETTING_TYPES.has(value.type as SettingType);
    if (!known) add(`${path}.type`, `"type" must be one of ${[...SETTING_TYPES].join(", ")}.`, setting);
    if (value.enum === undefined) return;
    if (!Array.isArray(value.enum) || value.enum.length === 0) add(`${path}.enum`, `"enum" must be a non-empty array.`, setting);
    else if (known && !value.enum.every((item) => matchesType(value.type as SettingType, item))) {
      add(`${path}.enum`, `Every "enum" value must be of type ${String(value.type)}.`, setting);
    }
  };

  if (!isRecord(schema)) return [{ path: "", message: "A configuration schema must be an object with a settings map." }];
  unknownMembers(schema, SCHEMA_MEMBERS, "");
  text(schema.title, ".title", 1, MAX_SCHEMA_TITLE_LENGTH);
  text(schema.description, ".description", 0, MAX_SCHEMA_DESCRIPTION_LENGTH);

  if (!isRecord(schema.settings)) add(".settings", `"settings" must be an object keyed by setting name.`);
  else {
    for (const [key, value] of Object.entries(schema.settings)) {
      const path = `.settings.${key}`;
      if (!SETTING_KEY_PATTERN.test(key)) {
        add(path, `Setting key "${key}" is invalid.`);
        continue;
      }
      if (!isRecord(value)) {
        add(path, `The schema for setting "${key}" must be an object.`, key);
        continue;
      }
      const before = problems.length;
      unknownMembers(value, SETTING_MEMBERS, path, key);
      text(value.title, `${path}.title`, 1, MAX_SCHEMA_TITLE_LENGTH, key);
      text(value.description, `${path}.description`, 0, MAX_SCHEMA_DESCRIPTION_LENGTH, key);
      valueSchema(value, path, key);
      for (const [index, lower] of LOWER_BOUNDS.entries()) {
        const upper = UPPER_BOUNDS[index]!;
        for (const bound of [lower, upper]) {
          const limit = value[bound];
          if (limit === undefined) continue;
          const valid = typeof limit === "number" && Number.isFinite(limit) && (index === 0 || (Number.isInteger(limit) && limit >= 0));
          if (!valid) add(`${path}.${bound}`, `"${bound}" must be a ${index === 0 ? "number" : "non-negative integer"}.`, key);
        }
      }
      if (value.items !== undefined) {
        if (!isRecord(value.items)) add(`${path}.items`, `"items" must be an object with a type.`, key);
        else {
          unknownMembers(value.items, ["type", "enum"], `${path}.items`, key);
          valueSchema(value.items, `${path}.items`, key);
        }
      }
      const reason = problems.length === before ? unsatisfiable(value as unknown as SettingSchema) : undefined;
      if (reason !== undefined) add(path, `No value of setting "${key}" is possible: ${reason}`, key);
    }
  }

  if (schema.constraints !== undefined) {
    if (!Array.isArray(schema.constraints)) add(".constraints", `"constraints" must be an array.`);
    else {
      for (const [index, constraint] of schema.constraints.entries()) {
        const path = `.constraints[${index}]`;
        const kind = isRecord(constraint) && typeof constraint.kind === "string" && own(CONSTRAINT_MEMBERS, constraint.kind) ? (constraint.kind as SettingConstraint["kind"]) : null;
        if (kind === null || !isRecord(constraint)) {
          add(path, `A constraint must be an object whose "kind" is ${Object.keys(CONSTRAINT_MEMBERS).join(", ")}.`);
          continue;
        }
        const { required, settings } = CONSTRAINT_MEMBERS[kind];
        unknownMembers(constraint, ["kind", "message", ...required], path);
        for (const member of required) if (!own(constraint, member)) add(`${path}.${member}`, `A ${kind} constraint must have "${member}".`);
        for (const member of settings) {
          const name = constraint[member];
          if (own(constraint, member) && (typeof name !== "string" || !SETTING_KEY_PATTERN.test(name))) add(`${path}.${member}`, `"${member}" must be a setting key.`);
        }
        text(constraint.message, `${path}.message`, 1, MAX_SCHEMA_DESCRIPTION_LENGTH);
      }
    }
  }
  return problems;
}

interface SchemaMerge {
  /** The manifest schema tightened by the team base schema: whatever satisfies it satisfies both. */
  readonly schema: PluginConfigurationSchema;
  /** Where the two schemas cannot both be satisfied. The manifest's rule stands in `schema`. */
  readonly contradictions: readonly { readonly setting: string; readonly message: string }[];
  /** Where the team base schema is looser than the manifest. The merge ignores the looser rule. */
  readonly widenings: readonly { readonly setting: string; readonly message: string }[];
}

function mergeEnum(manifest: readonly unknown[] | undefined, base: readonly unknown[] | undefined): { readonly values: readonly unknown[] | undefined; readonly widened: boolean } {
  if (manifest === undefined || base === undefined) return { values: base ?? manifest, widened: false };
  const has = (list: readonly unknown[], value: unknown): boolean => list.some((item) => deepEqual(item, value));
  return { values: manifest.filter((value) => has(base, value)), widened: !base.every((value) => has(manifest, value)) };
}

/** Tightens a plugin manifest's schema with the team base schema for the same plugin. */
function mergePluginSchema(manifest: PluginConfigurationSchema, base: PluginConfigurationSchema): SchemaMerge {
  const contradictions: { setting: string; message: string }[] = [];
  const widenings: { setting: string; message: string }[] = [];
  const settings: Record<string, SettingSchema> = { ...manifest.settings };

  for (const [key, tightening] of Object.entries(base.settings)) {
    const declared = own(manifest.settings, key) ? manifest.settings[key]! : undefined;
    if (declared === undefined) {
      settings[key] = tightening;
      continue;
    }
    const contradict = (message: string): void => void contradictions.push({ setting: key, message });
    if (declared.type !== tightening.type) {
      contradict(`The team base schema gives setting "${key}" type ${tightening.type}, but the plugin declares ${declared.type}.`);
      continue;
    }
    if (declared.items !== undefined && tightening.items !== undefined && declared.items.type !== tightening.items.type) {
      contradict(`The team base schema gives items of setting "${key}" type ${tightening.items.type}, but the plugin declares ${declared.items.type}.`);
      continue;
    }
    const before = contradictions.length;
    const merged: Record<string, unknown> = { ...declared, ...tightening };
    for (const bound of LOWER_BOUNDS) {
      const [declaredLimit, other] = [declared[bound], tightening[bound]];
      if (declaredLimit === undefined || other === undefined) continue;
      merged[bound] = Math.max(declaredLimit, other);
      if (other < declaredLimit) widenings.push({ setting: key, message: `The team base schema lowers "${bound}" of setting "${key}" to ${other}, below the plugin's ${declaredLimit}.` });
    }
    for (const bound of UPPER_BOUNDS) {
      const [declaredLimit, other] = [declared[bound], tightening[bound]];
      if (declaredLimit === undefined || other === undefined) continue;
      merged[bound] = Math.min(declaredLimit, other);
      if (other > declaredLimit) widenings.push({ setting: key, message: `The team base schema raises "${bound}" of setting "${key}" to ${other}, above the plugin's ${declaredLimit}.` });
    }
    const values = mergeEnum(declared.enum, tightening.enum);
    if (values.values !== undefined) merged.enum = values.values;
    if (values.values?.length === 0) contradict(`The team base schema allows no "enum" value of setting "${key}" that the plugin accepts.`);
    else if (values.widened) widenings.push({ setting: key, message: `The team base schema adds "enum" values to setting "${key}" that the plugin does not accept.` });
    if (declared.items !== undefined && tightening.items !== undefined) {
      const items = mergeEnum(declared.items.enum, tightening.items.enum);
      merged.items = { type: declared.items.type, ...(items.values !== undefined ? { enum: items.values } : {}) };
      if (items.values?.length === 0) contradict(`The team base schema allows no item of setting "${key}" that the plugin accepts.`);
      else if (items.widened) widenings.push({ setting: key, message: `The team base schema adds item values to setting "${key}" that the plugin does not accept.` });
    }
    if (contradictions.length > before) continue;
    const combined = merged as unknown as SettingSchema;
    const reason = unsatisfiable(combined);
    if (reason !== undefined) contradict(`No value of setting "${key}" satisfies both the plugin and the team base schema: ${reason}`);
    else settings[key] = combined;
  }

  const constraints = [...(manifest.constraints ?? [])];
  for (const constraint of base.constraints ?? []) if (!constraints.some((existing) => deepEqual(existing, constraint))) constraints.push(constraint);
  const title = base.title ?? manifest.title;
  const description = base.description ?? manifest.description;
  return {
    schema: {
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      settings,
      ...(constraints.length > 0 ? { constraints } : {}),
    },
    contradictions,
    widenings,
  };
}

export type ConfigurationSchemas = Readonly<Record<string, PluginConfigurationSchema>>;

export interface MergedConfigurationSchemas {
  /** The schema each plugin's settings are validated against and rendered from, by plugin ID. */
  readonly schemas: ConfigurationSchemas;
  /** `invalid_schema` conflicts where a team base schema contradicts a plugin's own. */
  readonly contradictions: readonly ConfigurationConflict[];
  /** `invalid_schema` conflicts where a team base schema is looser than a plugin's own. */
  readonly widenings: readonly ConfigurationConflict[];
}

/** The schema without the choices its other rules refuse, which an interface would offer and never save. */
function offeredChoices(schema: PluginConfigurationSchema): PluginConfigurationSchema {
  const settings = Object.entries(schema.settings).map(([key, setting]) => {
    const choices = setting.enum === undefined ? [] : allowedChoices(setting);
    // A base revision published before schemas were checked can leave no choice. Its rule stands as written.
    return [key, choices.length === 0 ? setting : { ...setting, enum: choices }] as const;
  });
  return { ...schema, settings: Object.fromEntries(settings) };
}

/** Tightens the installed plugins' manifest schemas with a team base revision's schemas. */
export function mergeConfigurationSchemas(manifestSchemas: ConfigurationSchemas, baseSchemas: ConfigurationSchemas): MergedConfigurationSchemas {
  const schemas: Record<string, PluginConfigurationSchema> = { ...baseSchemas };
  const contradictions: ConfigurationConflict[] = [];
  const widenings: ConfigurationConflict[] = [];
  for (const [pluginId, manifest] of Object.entries(manifestSchemas)) {
    if (!own(baseSchemas, pluginId)) {
      schemas[pluginId] = manifest;
      continue;
    }
    const merged = mergePluginSchema(manifest, baseSchemas[pluginId]!);
    schemas[pluginId] = merged.schema;
    const conflict = ({ setting, message }: { readonly setting: string; readonly message: string }): ConfigurationConflict => ({
      code: "invalid_schema",
      layerId: BASE_LAYER_ID,
      layerName: "Team base",
      layerKind: "base",
      pluginId,
      setting,
      message,
    });
    contradictions.push(...merged.contradictions.map(conflict));
    widenings.push(...merged.widenings.map(conflict));
  }
  for (const [pluginId, schema] of Object.entries(schemas)) schemas[pluginId] = offeredChoices(schema);
  return { schemas, contradictions, widenings };
}

/** Holds a proposed team base revision's schemas to the published schema and to the installed plugins' own. */
export function validateProposedSchemas(schemas: unknown, manifestSchemas: ConfigurationSchemas = {}): readonly ConfigurationConflict[] {
  const conflicts = validatePluginSchemas(schemas);
  if (conflicts.length > 0 || !isRecord(schemas)) return conflicts;
  for (const [pluginId, schema] of Object.entries(schemas)) {
    for (const problem of pluginConfigurationSchemaProblems(schema)) {
      conflicts.push({
        code: "invalid_schema",
        layerId: BASE_LAYER_ID,
        layerName: "Team base",
        layerKind: "base",
        pluginId,
        ...(problem.setting !== undefined ? { setting: problem.setting } : {}),
        message: `Schema for plugin "${pluginId}" at "${problem.path}": ${problem.message}`,
      });
    }
  }
  if (conflicts.length > 0) return conflicts;
  const { contradictions, widenings } = mergeConfigurationSchemas(manifestSchemas, schemas as unknown as ConfigurationSchemas);
  return [...contradictions, ...widenings];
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

/** Validates one plugin's resolved settings against a schema. */
function validateSettings(
  pluginId: string,
  settings: Readonly<Record<string, unknown>>,
  sources: Readonly<Record<string, LayerSource>>,
  schema: PluginConfigurationSchema,
  conflicts: ConfigurationConflict[],
): void {
  for (const [settingKey, settingValue] of Object.entries(settings)) {
    const settingSchema = own(schema.settings, settingKey) ? schema.settings[settingKey] : undefined;
    const source = sources[settingKey];
    if (settingSchema && source) validateSettingValue(pluginId, settingKey, settingValue, settingSchema, source, conflicts);
  }
  if (schema.constraints) validateConstraints(pluginId, settings, sources, schema.constraints, conflicts);
}

export interface ResolveEffectiveInput {
  /** The installed plugins' own `kiroshi.configuration` schemas, which the base's schemas tighten. */
  readonly manifestSchemas?: ConfigurationSchemas;
  readonly base: BaseConfigurationRevision;
  readonly personal: PersonalConfigurationState;
  /** Caller's current permission grants (read-only; configuration never modifies them). */
  readonly grantsByPlugin?: Readonly<Record<string, readonly AccessName[]>>;
  /** Caller's current assigned targets per plugin (read-only; configuration never assigns plugins). */
  readonly assignedTargetsByPlugin?: Readonly<Record<string, readonly string[]>>;
}

interface LayerEvaluation {
  /** Every plugin the layers declare, including those with conflicts. */
  readonly plugins: Readonly<Record<string, EffectivePluginConfiguration>>;
  readonly conflictsByPlugin: ReadonlyMap<string, readonly ConfigurationConflict[]>;
}

/** Combines the layers and validates each plugin on its own, or returns the conflicts in the layers' structure. */
function evaluateLayers({
  base,
  personal,
  manifestSchemas = {},
  grantsByPlugin = {},
  assignedTargetsByPlugin = {},
}: ResolveEffectiveInput): LayerEvaluation | readonly ConfigurationConflict[] {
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

  if (conflicts.length > 0 || normalizedBase === null) return conflicts;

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

  const { schemas, contradictions } = mergeConfigurationSchemas(manifestSchemas, base.schemas);
  const plugins: Record<string, EffectivePluginConfiguration> = {};
  const conflictsByPlugin = new Map<string, readonly ConfigurationConflict[]>();
  for (const pluginId of [...merged.keys()].sort()) {
    const state = merged.get(pluginId)!;
    const pluginConflicts = contradictions.filter((conflict) => conflict.pluginId === pluginId);
    if (own(schemas, pluginId)) validateSettings(pluginId, state.settings, state.settingSources, schemas[pluginId]!, pluginConflicts);
    if (pluginConflicts.length > 0) conflictsByPlugin.set(pluginId, pluginConflicts);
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

  return { plugins, conflictsByPlugin };
}

/**
 * Applies `base` first, then `personal.layers` in listed order. Validates explicit enablement,
 * whole-value setting replacement, setting schemas, and cross-setting constraints across the
 * combined result, recording provenance for every value.
 */
export function resolveEffectiveConfiguration(input: ResolveEffectiveInput): ResolveConfigurationResult {
  const evaluated = evaluateLayers(input);
  if (!("plugins" in evaluated)) return { outcome: "invalid", conflicts: evaluated };
  if (evaluated.conflictsByPlugin.size > 0) return { outcome: "invalid", conflicts: [...evaluated.conflictsByPlugin.values()].flat() };
  return {
    outcome: "valid",
    effective: { baseRevision: input.base.revision, personalRevision: input.personal.revision, plugins: evaluated.plugins },
  };
}

/** A user's saved effective configuration, and the team base revision it was saved on. */
export interface RollbackSnapshot {
  readonly effective: EffectiveConfiguration;
  readonly base: BaseConfigurationRevision;
}

/** Whether a saved configuration still satisfies the installed plugins' schemas as its own base revision tightens them. */
function stillValid({ effective, base }: RollbackSnapshot, manifestSchemas: ConfigurationSchemas): boolean {
  const { schemas, contradictions } = mergeConfigurationSchemas(manifestSchemas, base.schemas);
  const conflicts = contradictions.filter(({ pluginId }) => pluginId !== undefined && own(effective.plugins, pluginId));
  for (const [pluginId, plugin] of Object.entries(effective.plugins)) {
    if (own(schemas, pluginId)) validateSettings(pluginId, plugin.settings, plugin.provenance.settings, schemas[pluginId]!, conflicts);
  }
  return conflicts.length === 0;
}

/**
 * The effective configuration with each conflicting plugin alone replaced by its team base entry,
 * or disabled with no settings when that entry is absent or invalid too. Returns undefined when
 * the layers' structure is what is invalid.
 */
function isolateConflictingPlugins(input: ResolveEffectiveInput): EffectiveConfiguration | undefined {
  const combined = evaluateLayers(input);
  const baseOnly = evaluateLayers({ ...input, personal: emptyPersonalState() });
  if (!("plugins" in combined) || !("plugins" in baseOnly)) return undefined;
  const plugins: Record<string, EffectivePluginConfiguration> = { ...combined.plugins };
  for (const pluginId of combined.conflictsByPlugin.keys()) {
    const fallback = own(baseOnly.plugins, pluginId) && !baseOnly.conflictsByPlugin.has(pluginId) ? baseOnly.plugins[pluginId]! : undefined;
    plugins[pluginId] = fallback ?? {
      ...combined.plugins[pluginId]!,
      enabled: false,
      settings: {},
      provenance: {
        enabled: { layerId: BASE_LAYER_ID, layerName: input.base.layer.name, layerKind: "base", revision: input.base.revision },
        settings: {},
      },
    };
  }
  return { baseRevision: input.base.revision, personalRevision: input.personal.revision, plugins };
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
  readonly manifestSchemas?: ConfigurationSchemas;
}): PublishBaseResult {
  const { current, request, publisher, now, manifestSchemas = {} } = input;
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
  const schemaConflicts = validateProposedSchemas(schemas, manifestSchemas);
  if (schemaConflicts.length > 0) return { outcome: "invalid", keptRevision: current.revision, conflicts: schemaConflicts };
  const resolved = resolveEffectiveConfiguration({
    base: candidate,
    personal: emptyPersonalState(),
    manifestSchemas,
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
  readonly manifestSchemas?: ConfigurationSchemas;
  readonly grantsByPlugin?: Readonly<Record<string, readonly AccessName[]>>;
  readonly assignedTargetsByPlugin?: Readonly<Record<string, readonly string[]>>;
}): UpdatePersonalResult {
  const { targetBase, currentPersonal, request, now, manifestSchemas = {}, grantsByPlugin, assignedTargetsByPlugin } = input;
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
    manifestSchemas,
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
 * - Checks every rollback candidate against the installed plugins' schemas merged with those of the
 *   candidate's own base revision, because a plugin upgrade can tighten or contradict either after
 *   the values were saved. When none passes, only the conflicting
 *   plugins fall back to their team base entry, or are disabled, and every other plugin keeps its
 *   configuration.
 * - Reports `updatePending` and `pendingConflicts` when `latestBase` is newer than `targetBase`.
 */
export function evaluateSessionConfiguration(input: {
  readonly targetBase: BaseConfigurationRevision;
  readonly latestBase: BaseConfigurationRevision;
  readonly personal: PersonalConfigurationState;
  readonly lastValidBase?: BaseConfigurationRevision;
  /** The user's saved effective configurations, newest base revision first. */
  readonly rollbackSnapshots?: readonly RollbackSnapshot[];
  readonly manifestSchemas?: ConfigurationSchemas;
  readonly grantsByPlugin?: Readonly<Record<string, readonly AccessName[]>>;
  readonly assignedTargetsByPlugin?: Readonly<Record<string, readonly string[]>>;
}): SessionConfigurationEvaluation {
  const { targetBase, latestBase, personal, lastValidBase, rollbackSnapshots = [], manifestSchemas = {}, grantsByPlugin, assignedTargetsByPlugin } = input;
  const updatePending = latestBase.revision > targetBase.revision;
  let pendingConflicts: readonly ConfigurationConflict[] = [];
  if (updatePending) {
    const preview = resolveEffectiveConfiguration({
      base: latestBase,
      personal,
      manifestSchemas,
      ...(grantsByPlugin !== undefined ? { grantsByPlugin } : {}),
      ...(assignedTargetsByPlugin !== undefined ? { assignedTargetsByPlugin } : {}),
    });
    if (preview.outcome === "invalid") pendingConflicts = preview.conflicts;
  }

  const attempt = resolveEffectiveConfiguration({
    base: targetBase,
    personal,
    manifestSchemas,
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
      manifestSchemas,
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

  // The conflicting plugins that declare their own schema. A snapshot saved before one of them was
  // configured holds nothing to roll it back to, and would take every other plugin back with it.
  const refusedByManifest = [...new Set(attempt.conflicts.flatMap(({ pluginId }) => (pluginId !== undefined && own(manifestSchemas, pluginId) ? [pluginId] : [])))];
  const snapshot = rollbackSnapshots.find(
    (candidate) =>
      candidate.effective.baseRevision <= targetBase.revision &&
      refusedByManifest.every((pluginId) => own(candidate.effective.plugins, pluginId)) &&
      stillValid(candidate, manifestSchemas),
  )?.effective;
  if (snapshot !== undefined) {
    return {
      activeBaseRevision: snapshot.baseRevision,
      targetBaseRevision: targetBase.revision,
      latestBaseRevision: latestBase.revision,
      updatePending,
      rolledBack: true,
      effective: cloneJson(snapshot),
      conflicts: attempt.conflicts,
      pendingConflicts,
    };
  }

  // Only a plugin's own schema can invalidate every saved configuration. Without one, a user with
  // nothing saved starts from the empty revision.
  const isolated = refusedByManifest.length === 0 ? undefined : isolateConflictingPlugins({
    base: targetBase,
    personal,
    manifestSchemas,
    ...(grantsByPlugin !== undefined ? { grantsByPlugin } : {}),
    ...(assignedTargetsByPlugin !== undefined ? { assignedTargetsByPlugin } : {}),
  });
  if (isolated !== undefined) {
    return {
      activeBaseRevision: targetBase.revision,
      targetBaseRevision: targetBase.revision,
      latestBaseRevision: latestBase.revision,
      updatePending,
      rolledBack: true,
      effective: isolated,
      conflicts: attempt.conflicts,
      pendingConflicts,
    };
  }

  const emptyBase = emptyBaseRevision();
  const emptyAttempt = resolveEffectiveConfiguration({
    base: emptyBase,
    personal,
    manifestSchemas,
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
