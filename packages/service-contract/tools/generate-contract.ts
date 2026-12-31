#!/usr/bin/env node
// Generates src/schema.generated.ts from the service contract's JSON Schemas, the normative
// definition of every value that crosses the Kiroshi service API and the Agent protocol. The
// rest of src/ imports these types and constants, so the schemas stay the one source of the
// contract's data shapes, codes and reasons.
//
//   node tools/generate-contract.ts           write src/schema.generated.ts
//   node tools/generate-contract.ts --check   fail when src/schema.generated.ts differs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const API_SCHEMA_FILE = fileURLToPath(new URL("../../../docs/specifications/service-contract.api.schema.v1.json", import.meta.url));
export const AGENT_SCHEMA_FILE = fileURLToPath(new URL("../../../docs/specifications/service-contract.agent.schema.v1.json", import.meta.url));
/** The layered configuration contract, which both refer to. Its types are written by hand in src/configuration.ts. */
export const LAYERED_SCHEMA_FILE = fileURLToPath(new URL("../../../docs/specifications/layered-configuration.schema.v1.json", import.meta.url));
export const GENERATED_FILE = fileURLToPath(new URL("../src/schema.generated.ts", import.meta.url));
/** The published schemas themselves, embedded so the package validates values with no dependency. */
export const SCHEMAS_FILE = fileURLToPath(new URL("../src/schemas.generated.ts", import.meta.url));

export type Schema = {
  readonly $id?: string;
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, Schema>>;
  readonly description?: string;
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly oneOf?: readonly Schema[];
  readonly anyOf?: readonly Schema[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | Schema;
  readonly items?: Schema;
  readonly [keyword: string]: unknown;
};

/** Enumerations the rules also need as arrays, named for their constants. */
const ENUM_CONSTANTS: Readonly<Record<string, string>> = {
  ErrorCode: "ERROR_CODES",
  InvalidInputReason: "INVALID_INPUT_REASONS",
  AuthenticationReason: "AUTHENTICATION_REASONS",
  VersionReason: "VERSION_REASONS",
  DenialReason: "DENIAL_REASONS",
  UnavailableReason: "UNAVAILABLE_REASONS",
  InterruptionReason: "INTERRUPTION_REASONS",
  RefusalReason: "REFUSAL_REASONS",
  BackendRuntime: "BACKEND_RUNTIMES",
  Store: "STORES",
  Capability: "CAPABILITIES",
  PlaceKind: "PLACE_KINDS",
  AgentState: "AGENT_STATES",
  ReadinessReason: "READINESS_REASONS",
  PlacementReason: "PLACEMENT_REASONS",
  SessionState: "SESSION_STATES",
  JobScope: "JOB_SCOPES",
  JobTargetKind: "JOB_TARGET_KINDS",
  JobRecordState: "JOB_RECORD_STATES",
  JournalOutcome: "JOURNAL_OUTCOMES",
  HostOperationName: "HOST_OPERATIONS",
  CallerKind: "CALLER_KINDS",
  ServerState: "SERVER_STATES",
  DeletionStep: "DELETION_STEPS",
};

/** Patterns and limits the rules enforce, by schema file and JSON pointer. */
const LIMIT_CONSTANTS: readonly (readonly [name: string, file: "api" | "agent", pointer: string, description: string])[] = [
  ["API_VERSION_PATTERN", "api", "/$defs/ApiVersion/pattern", "`MAJOR.MINOR`."],
  ["PLUGIN_ID_PATTERN", "api", "/$defs/PluginId/pattern", "The plugin ID form."],
  ["OPERATION_NAME_PATTERN", "api", "/$defs/OperationName/pattern", "A plugin's own operation name."],
  ["QUALIFIED_OPERATION_NAME_PATTERN", "api", "/$defs/QualifiedOperationName/pattern", "`<plugin ID>/v<major>/<operation name>`."],
  ["NAME_PATTERN", "api", "/$defs/Name/pattern", "A policy name, Agent tag or Agent ID."],
  ["BINDING_ID_PATTERN", "api", "/$defs/BindingId/pattern", "A binding ID."],
  ["PLUGIN_ERROR_CODE_PATTERN", "api", "/$defs/PluginErrorCode/pattern", "A plugin's own error code, `<plugin ID>/<code>`."],
  ["PACKAGE_VERSION_PATTERN", "api", "/$defs/PackageVersion/pattern", "A semantic version."],
];

function pointer(schema: unknown, path: string): unknown {
  let current = schema;
  for (const part of path.split("/").slice(1)) {
    if (typeof current !== "object" || current === null || !(part in current)) throw new Error(`schema has no ${path}`);
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** A reference within one schema, or into another by its `$id`, names a definition; definition names are unique across both. */
function refName(ref: string, ids: ReadonlySet<string>): string {
  const match = /^([^#]*)#\/\$defs\/([A-Za-z][A-Za-z0-9]*)$/.exec(ref);
  if (!match?.[2] || (match[1] !== "" && !ids.has(match[1] ?? ""))) throw new Error(`unsupported $ref ${ref}`);
  return match[2];
}

const literal = (value: unknown): string => JSON.stringify(value);
const comment = (description: string | undefined, indent: string): string => (description === undefined ? "" : `${indent}/** ${description} */\n`);
const PRIMITIVES: Readonly<Record<string, string>> = { string: "string", number: "number", integer: "number", boolean: "boolean", null: "null" };
const union = (members: readonly string[]): string => [...new Set(members)].join(" | ");

function typeOf(schema: Schema, indent: string, ids: ReadonlySet<string>): string {
  if (schema.$ref !== undefined) return refName(schema.$ref, ids);
  if ("const" in schema) return literal(schema.const);
  if (schema.enum !== undefined) return union(schema.enum.map(literal));
  const alternatives = schema.oneOf ?? schema.anyOf;
  if (alternatives !== undefined) return union(alternatives.map((member) => typeOf(member, indent, ids)));
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length === 0) return "unknown";
  if (types.length > 1) {
    if (types.every((type) => type in PRIMITIVES)) return union(types.map((type) => PRIMITIVES[type] ?? "unknown"));
    throw new Error(`unsupported schema ${JSON.stringify(schema)}`);
  }
  const [type] = types;
  if (type === "array") {
    if (schema.items === undefined) throw new Error("an array needs items");
    const item = typeOf(schema.items, indent, ids);
    return item.includes(" | ") ? `readonly (${item})[]` : `readonly ${item}[]`;
  }
  if (type === "object") {
    if (schema.properties === undefined) {
      if (schema.additionalProperties === false) return "Readonly<Record<string, never>>";
      const values = typeof schema.additionalProperties === "object" ? typeOf(schema.additionalProperties, indent, ids) : "unknown";
      return `Readonly<Record<string, ${values}>>`;
    }
    return `{\n${members(schema, `${indent}  `, ids)}${indent}}`;
  }
  const primitive = type === undefined ? undefined : PRIMITIVES[type];
  if (primitive === undefined) throw new Error(`unsupported type ${String(type)}`);
  return primitive;
}

function members(schema: Schema, indent: string, ids: ReadonlySet<string>): string {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {})
    .map(([name, property]) => `${comment(property.description, indent)}${indent}readonly ${name}${required.has(name) ? "" : "?"}: ${typeOf(property, indent, ids)};\n`)
    .join("");
}

export function generate(api: Schema, agent: Schema, layered: Schema): string {
  const ids = new Set([api.$id, agent.$id, layered.$id].filter((id): id is string => id !== undefined));
  const imported = [...new Set([...JSON.stringify([api, agent]).matchAll(new RegExp(`"\\$ref":"${layered.$id}#/\\$defs/([A-Za-z]+)"`, "gu"))].map((match) => match[1]!))].sort();
  const out: string[] = [
    "// Generated by tools/generate-contract.ts from docs/specifications/service-contract.api.schema.v1.json",
    "// and docs/specifications/service-contract.agent.schema.v1.json. Do not edit. Change a schema and run `pnpm generate`.",
    `import type { ${imported.join(", ")} } from "./configuration.ts";`,
    "",
  ];
  const seen = new Set<string>();
  for (const schema of [api, agent]) {
    for (const [name, definition] of Object.entries(schema.$defs ?? {})) {
      if (seen.has(name)) throw new Error(`${name} is defined in both schemas`);
      seen.add(name);
      const constant = ENUM_CONSTANTS[name];
      if (constant !== undefined) {
        if (definition.enum === undefined) throw new Error(`${name} must be an enum`);
        out.push(`${comment(definition.description, "")}export const ${constant} = [${definition.enum.map(literal).join(", ")}] as const;`);
        out.push(`export type ${name} = (typeof ${constant})[number];`, "");
        continue;
      }
      const isInterface = definition.type === "object" && definition.properties !== undefined;
      out.push(
        isInterface
          ? `${comment(definition.description, "")}export interface ${name} {\n${members(definition, "  ", ids)}}`
          : `${comment(definition.description, "")}export type ${name} = ${typeOf(definition, "", ids)};`,
        "",
      );
    }
  }
  for (const name of Object.keys(ENUM_CONSTANTS)) if (!seen.has(name)) throw new Error(`no schema defines ${name}`);
  for (const [name, file, path, description] of LIMIT_CONSTANTS) {
    const value = pointer(file === "api" ? api : agent, path);
    if (typeof value !== "string") throw new Error(`${path} must be a string`);
    out.push(`/** ${description} */`, `export const ${name} = new RegExp(${literal(value)}, "u");`);
  }
  return `${out.join("\n")}\n`;
}

/** The module that embeds the published schemas. */
export function embed(api: Schema, agent: Schema, layered: Schema): string {
  return [
    "// Generated by tools/generate-contract.ts from docs/specifications/service-contract.api.schema.v1.json",
    "// and docs/specifications/service-contract.agent.schema.v1.json. Do not edit. Change a schema and run `pnpm generate`.",
    "",
    "/** The published API schema, version 1. */",
    `export const API_SCHEMA: unknown = ${JSON.stringify(api, null, 2)};`,
    "",
    "/** The published Agent protocol schema, version 1. */",
    `export const AGENT_SCHEMA: unknown = ${JSON.stringify(agent, null, 2)};`,
    "",
    "/** The published layered configuration schema, version 1, which the API schema refers to. */",
    `export const LAYERED_CONFIGURATION_SCHEMA: unknown = ${JSON.stringify(layered, null, 2)};`,
    "",
  ].join("\n");
}

export function readSchemas(): { readonly api: Schema; readonly agent: Schema; readonly layered: Schema } {
  return {
    api: JSON.parse(readFileSync(API_SCHEMA_FILE, "utf8")) as Schema,
    agent: JSON.parse(readFileSync(AGENT_SCHEMA_FILE, "utf8")) as Schema,
    layered: JSON.parse(readFileSync(LAYERED_SCHEMA_FILE, "utf8")) as Schema,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { api, agent, layered } = readSchemas();
  const outputs: readonly (readonly [string, string])[] = [
    [GENERATED_FILE, generate(api, agent, layered)],
    [SCHEMAS_FILE, embed(api, agent, layered)],
  ];
  for (const [file, content] of outputs) {
    const name = `src/${file.split("/").pop()}`;
    if (process.argv.includes("--check")) {
      if (readFileSync(file, "utf8") !== content) {
        console.log(`FAIL ${name} differs from the schemas. Run \`pnpm generate\`.`);
        process.exitCode = 1;
      } else console.log(`PASS ${name} matches the schemas`);
    } else {
      writeFileSync(file, content);
      console.log(`wrote ${name}`);
    }
  }
}
