// Validation of wire values against the published schemas, with no dependency. Every party that
// receives a contract value (the client at its HTTP and WebSocket boundaries, the Controller when
// it admits a request) checks it against the schema of the version the connection speaks, so a
// value with a member that version does not define is refused instead of read.
//
// The checker implements the JSON Schema 2020-12 keywords the published schemas use and refuses,
// when this module loads, a schema that uses any other keyword, so it can never pass a value by
// ignoring a rule. The package's tests compare its answers with Ajv's on every fixture value and on
// broken variants of them.
import { AGENT_SCHEMA, API_SCHEMA, LAYERED_CONFIGURATION_SCHEMA } from "./schemas.generated.ts";
import { acceptsVersion, AGENT_PROTOCOL_VERSION, API_VERSION } from "./versions.ts";

type Schema = { readonly [keyword: string]: unknown };

const SUPPORTED = new Set([
  "$schema",
  "$id",
  "$defs",
  "$ref",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
  "dependentSchemas",
  "enum",
  "const",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "items",
  "minProperties",
  "minItems",
  "uniqueItems",
  "oneOf",
  "anyOf",
]);

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether an object has a member of its own. Membership is never read through the prototype, so a
 * member named like `toString` or `constructor` is a member like any other, and a schema's
 * `properties` never seem to define a name only `Object.prototype` has.
 */
const own = (object: object, name: string): boolean => Object.hasOwn(object, name);

/** Throws when a schema uses a keyword this checker does not implement. */
function audit(schema: unknown, path: string): void {
  if (typeof schema === "boolean") return;
  if (!isObject(schema)) throw new Error(`${path} is not a schema`);
  for (const [keyword, value] of Object.entries(schema)) {
    if (!SUPPORTED.has(keyword)) throw new Error(`${path} uses the unsupported keyword ${keyword}`);
    if (keyword === "properties" || keyword === "$defs" || keyword === "dependentSchemas") for (const [name, child] of Object.entries(value as Record<string, unknown>)) audit(child, `${path}/${keyword}/${name}`);
    else if (keyword === "oneOf" || keyword === "anyOf") (value as unknown[]).forEach((child, index) => audit(child, `${path}/${keyword}/${index}`));
    else if (keyword === "items" || keyword === "propertyNames" || (keyword === "additionalProperties" && typeof value !== "boolean")) audit(value, `${path}/${keyword}`);
  }
}

const documents = new Map<string, Schema>();
for (const document of [LAYERED_CONFIGURATION_SCHEMA, API_SCHEMA, AGENT_SCHEMA]) {
  audit(document, "#");
  documents.set((document as Schema).$id as string, document as Schema);
}

const API_ID = (API_SCHEMA as Schema).$id as string;
const AGENT_ID = (AGENT_SCHEMA as Schema).$id as string;
const patterns = new Map<string, RegExp>();
/** Definitions of IDs that T3 Code gives, which are any text from 1.6. */
const T3_CODE_IDS = new Set(["ThreadId", "EnvironmentId", "AuthSessionId", "JobTargetKey"]);

/** Definitions that arrived with 1.7. An earlier version has no such value. */
const SINCE_17 = new Set(["SubscribeServers", "ServersEvent", "ServerRollout", "ServerRolloutCancel", "PluginUpdateSource", "PluginUpdateStatus", "PluginUpdateCheckResult", "AgentUpdate", "AgentUpdateCancel", "AgentUpdateStatus"]);

/** Refusal reasons that arrived with 1.7. They answer only requests that 1.7 adds, so no earlier version has one in their place. */
const REFUSALS_SINCE_17 = new Set<unknown>(["update_in_progress", "no_servers_to_update", "no_update_in_progress"]);

/** Members that a later version than 1.0 added to a definition, and that version. An earlier one refuses them. */
const MEMBER_VERSIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  ThreadPerform: { only: "1.6" },
  ServerObservation: { ownSession: "1.6" },
  AgentRecord: { ownSession: "1.6", updateSupport: "1.7", updateState: "1.7" },
  AgentList: { controllerVersion: "1.7", rollout: "1.7" },
  Report: { updateSupport: "1.7", lastUpdateOutcome: "1.7" },
};

function resolve(ref: string, base: string, version: string): { readonly schema: Schema; readonly base: string } {
  const [id, pointer] = ref.split("#");
  const document = id === "" || id === undefined ? base : id;
  const root = documents.get(document);
  let name = /^\/\$defs\/([A-Za-z][A-Za-z0-9]*)$/.exec(pointer ?? "")?.[1];
  // The published roots give T3 Code's IDs the form of 1.5. The same rules hold for every nested
  // reference, also from the Agent protocol into the API schema.
  if (document === API_ID && T3_CODE_IDS.has(name ?? "") && acceptsVersion(version, "1.6")) name = "T3CodeId";
  else if (document === API_ID && name === "ThreadId" && !acceptsVersion(version, "1.5")) name = "Identifier";
  if (document === API_ID && (name === "PublishedPlugin" || name === "StagedPlugin" || name === "StagedUpdate") && !acceptsVersion(version, "1.6")) name = `Earlier${name}`;
  if (document === AGENT_ID && name === "DispatchCaller") name = acceptsVersion(version, "1.6") ? "InvocationCaller" : "Caller";
  if (document === AGENT_ID && !acceptsVersion(version, "1.6")) {
    if (name === "AssignedPlugin") name = "EarlierAssignedPlugin";
    if (name === "ToolCancel" || name === "ToolCall" || name === "ToolDispatch" || name === "ToolResult" || name === "ToolSettings") return { schema: { enum: [] }, base: document };
  }
  if (SINCE_17.has(name ?? "") && !acceptsVersion(version, "1.7")) return { schema: { enum: [] }, base: document };
  const definitions = root?.$defs as Record<string, Schema> | undefined;
  const schema = name === undefined || definitions === undefined || !own(definitions, name) ? undefined : definitions[name];
  if (schema === undefined) throw new Error(`unresolvable $ref ${ref}`);
  if (name === "ThreadEventMessage" && !acceptsVersion(version, "1.6")) {
    return { schema: { ...schema, required: ["type", "pairingId", "event"] }, base: document };
  }
  const later = Object.entries(MEMBER_VERSIONS[name as string] ?? {}).filter(([, since]) => !acceptsVersion(version, since));
  if (later.length === 0) return { schema, base: document };
  return { schema: { ...schema, properties: { ...(schema.properties as object), ...Object.fromEntries(later.map(([member]) => [member, false])) } }, base: document };
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => equal(item, b[index]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => own(b, key) && equal(a[key], b[key]));
  }
  return false;
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      throw new Error(`unsupported type ${type}`);
  }
}

/** Whether a value is valid against a schema, read from the document `base`. */
function valid(schema: unknown, value: unknown, base: string, version: string): boolean {
  if (schema === true) return true;
  if (schema === false) return false;
  const rules = schema as Schema;
  if (rules.$ref !== undefined) {
    const target = resolve(rules.$ref as string, base, version);
    if (target.base === AGENT_ID && rules.$ref === "#/$defs/HostOperationName" && (value === "setup.changed" || value === "account.read") && !acceptsVersion(version, "1.6")) return false;
    if (target.base === API_ID && rules.$ref === "#/$defs/RefusalReason" && REFUSALS_SINCE_17.has(value) && !acceptsVersion(version, "1.7")) return false;
    if (!valid(target.schema, value, target.base, version)) return false;
  }
  if (rules.type !== undefined) {
    const types = Array.isArray(rules.type) ? (rules.type as string[]) : [rules.type as string];
    if (!types.some((type) => typeMatches(type, value))) return false;
  }
  if (own(rules, "const") && !equal(rules.const, value)) return false;
  if (rules.enum !== undefined && !(rules.enum as unknown[]).some((member) => equal(member, value))) return false;
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof rules.minLength === "number" && length < rules.minLength) return false;
    if (typeof rules.maxLength === "number" && length > rules.maxLength) return false;
    if (typeof rules.pattern === "string") {
      let pattern = patterns.get(rules.pattern);
      if (pattern === undefined) patterns.set(rules.pattern, (pattern = new RegExp(rules.pattern, "u")));
      if (!pattern.test(value)) return false;
    }
  }
  if (typeof value === "number") {
    if (typeof rules.minimum === "number" && value < rules.minimum) return false;
    if (typeof rules.maximum === "number" && value > rules.maximum) return false;
  }
  if (Array.isArray(value)) {
    if (typeof rules.minItems === "number" && value.length < rules.minItems) return false;
    if (rules.items !== undefined && !value.every((item) => valid(rules.items, item, base, version))) return false;
    if (rules.uniqueItems === true && value.some((item, index) => value.slice(index + 1).some((other) => equal(item, other)))) return false;
  }
  if (isObject(value)) {
    if (typeof rules.minProperties === "number" && Object.keys(value).length < rules.minProperties) return false;
    const properties = (rules.properties ?? {}) as Record<string, unknown>;
    for (const name of (rules.required ?? []) as string[]) if (!own(value, name)) return false;
    for (const [name, dependent] of Object.entries((rules.dependentSchemas ?? {}) as Record<string, unknown>)) if (own(value, name) && !valid(dependent, value, base, version)) return false;
    if (rules.propertyNames !== undefined && !Object.keys(value).every((name) => valid(rules.propertyNames, name, base, version))) return false;
    for (const [name, member] of Object.entries(value)) {
      if (own(properties, name)) {
        if (!valid(properties[name], member, base, version)) return false;
      } else if (rules.additionalProperties !== undefined && !valid(rules.additionalProperties, member, base, version)) return false;
    }
  }
  if (rules.oneOf !== undefined && (rules.oneOf as unknown[]).filter((option) => valid(option, value, base, version)).length !== 1) return false;
  if (rules.anyOf !== undefined && !(rules.anyOf as unknown[]).some((option) => valid(option, value, base, version))) return false;
  return true;
}

/** Whether a value is valid against a definition of the published API schema, version 1. */
export function isApiValue(definition: string, value: unknown, version = API_VERSION): boolean {
  return valid({ $ref: `#/$defs/${definition}` }, value, API_ID, version);
}

/** Whether a value is valid against a definition of the published Agent protocol schema, version 1. */
export function isAgentValue(definition: string, value: unknown, version = AGENT_PROTOCOL_VERSION): boolean {
  return valid({ $ref: `#/$defs/${definition}` }, value, AGENT_ID, version);
}
