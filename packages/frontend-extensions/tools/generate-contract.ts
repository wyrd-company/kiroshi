#!/usr/bin/env node
// Generates src/schema.generated.ts from the contract's JSON Schema, the normative definition of
// every value that crosses the frontend extension contract. src/contract.ts re-exports the
// generated types and constants and adds the callable members, so the schema stays the one
// source of the contract's data shapes and limits.
//
//   node tools/generate-contract.ts           write src/schema.generated.ts
//   node tools/generate-contract.ts --check   fail when src/schema.generated.ts differs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SCHEMA_FILE = fileURLToPath(new URL("../../../docs/specifications/frontend-extensions.schema.v1.json", import.meta.url));
export const GENERATED_FILE = fileURLToPath(new URL("../src/schema.generated.ts", import.meta.url));

type Schema = {
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, Schema>>;
  readonly description?: string;
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly oneOf?: readonly Schema[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | Schema;
  readonly items?: Schema;
  readonly [keyword: string]: unknown;
};

/** Enumerations that the runtime also needs as arrays, named for their constants. */
const ENUM_CONSTANTS: Readonly<Record<string, string>> = {
  // Enumerate only the points the registry and scope builders implement.
  ExtensionPointThrough13: "EXTENSION_POINTS_THROUGH_13",
  InlinePoint: "INLINE_POINTS",
  MenuPoint: "MENU_POINTS",
  ViewPointThrough13: "VIEW_POINTS_THROUGH_13",
  FieldValueType: "FIELD_VALUE_TYPES",
  FieldCapability: "FIELD_CAPABILITIES",
  DiagnosticCode: "DIAGNOSTIC_CODES",
  FailureCode: "FAILURE_CODES",
  UnavailableReason: "UNAVAILABLE_REASONS",
  ChoicesTone: "CHOICES_TONES",
};

/** Declarations whose member names the registry checks, so a member the schema does not define is rejected. */
const MEMBER_CONSTANTS: Readonly<Record<string, string>> = {
  PluginDeclaration: "PLUGIN_DECLARATION_MEMBERS",
  ViewContributionDeclaration: "VIEW_CONTRIBUTION_MEMBERS",
  RightPanelTabDeclaration: "RIGHT_PANEL_TAB_MEMBERS",
  ComposerBelowDeclaration: "COMPOSER_BELOW_MEMBERS",
  MenuDeclaration: "MENU_MEMBERS",
  SidebarPageDeclaration: "SIDEBAR_PAGE_MEMBERS",
  SettingsSectionDeclaration: "SETTINGS_SECTION_MEMBERS",
  ComposerButtonDeclaration: "COMPOSER_BUTTON_MEMBERS",
  MessageCheckDeclaration: "MESSAGE_CHECK_MEMBERS",
  ChoiceFieldDeclaration: "CHOICE_FIELD_MEMBERS",
  FieldChoice: "FIELD_CHOICE_MEMBERS",
};

/** Limits and patterns the runtime enforces, by JSON pointer into the schema. */
const LIMIT_CONSTANTS: readonly (readonly [name: string, pointer: string, description: string])[] = [
  ["T3_CODE_ID_PATTERN", "/$defs/T3CodeId/pattern", "Characters allowed in an opaque T3 Code ID."],
  ["T3_CODE_ID_MAX_LENGTH", "/$defs/T3CodeId/maxLength", "The longest T3 Code ID, in Unicode code points."],
  ["CONTRACT_VERSION_PATTERN", "/$defs/ContractVersion/pattern", "`MAJOR.MINOR`."],
  ["PLUGIN_ID_PATTERN", "/$defs/PluginId/pattern", "The plugin ID form."],
  ["PLUGIN_ID_MAX_LENGTH", "/$defs/PluginId/maxLength", "The longest plugin ID."],
  ["CONTRIBUTION_ID_PATTERN", "/$defs/ContributionId/pattern", "The contribution ID form."],
  ["CONTRIBUTION_ID_MAX_LENGTH", "/$defs/ContributionId/maxLength", "The longest contribution ID."],
  ["TITLE_MAX_LENGTH", "/$defs/Title/maxLength", "The longest title."],
  ["ORDER_MIN", "/$defs/Order/minimum", "The lowest order."],
  ["ORDER_MAX", "/$defs/Order/maximum", "The highest order."],
  ["CONTRIBUTIONS_MAX", "/$defs/PluginDeclaration/properties/contributions/maxItems", "The most contributions one plugin definition can declare."],
  ["SETTING_KEY_PATTERN", "/$defs/SettingKey/pattern", "A setting key form."],
  ["SETTING_KEY_MAX_LENGTH", "/$defs/SettingKey/maxLength", "The longest setting key."],
  ["SETTINGS_MANAGES_MAX", "/$defs/SettingsSectionDeclaration/properties/manages/maxItems", "The most setting keys one settings section can claim."],
  ["ICON_PATTERN", "/$defs/SvgIcon/pattern", "The namespace every standalone SVG image declares."],
  ["ICON_MAX_BYTES", "/$defs/SvgIcon/maxLength", "The largest icon, in UTF-8 bytes."],
  ["FIELD_TEXT_MAX_LENGTH", "/$defs/FieldText/maxLength", "The longest text field value."],
  ["FIELD_CHOICES_MAX", "/$defs/ChoiceFieldDeclaration/properties/choices/maxItems", "The most choices a choice field can declare."],
  ["REPORTED_MESSAGE_MAX_LENGTH", "/$defs/ReportedMessage/maxLength", "The longest message a plugin can report."],
];

function pointer(schema: unknown, path: string): unknown {
  let current = schema;
  for (const part of path.split("/").slice(1)) {
    if (typeof current !== "object" || current === null || !(part in current)) throw new Error(`schema has no ${path}`);
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function refName(ref: string): string {
  const match = /^#\/\$defs\/([A-Za-z][A-Za-z0-9]*)$/.exec(ref);
  if (!match?.[1]) throw new Error(`unsupported $ref ${ref}`);
  return match[1];
}

function literal(value: unknown): string {
  return JSON.stringify(value);
}

function comment(description: string | undefined, indent: string): string {
  return description === undefined ? "" : `${indent}/** ${description} */\n`;
}

const PRIMITIVES: Readonly<Record<string, string>> = { string: "string", number: "number", integer: "number", boolean: "boolean", null: "null" };

function union(members: readonly string[]): string {
  return [...new Set(members)].join(" | ");
}

/** The TypeScript type for a schema, written inline. */
function typeOf(schema: Schema, indent: string): string {
  if (schema.$ref !== undefined) return refName(schema.$ref);
  if ("const" in schema) return literal(schema.const);
  if (schema.enum !== undefined) return union(schema.enum.map(literal));
  if (schema.oneOf !== undefined) return union(schema.oneOf.map((member) => typeOf(member, indent)));
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length !== 1) {
    if (types.length > 1 && types.every((type) => type in PRIMITIVES)) return union(types.map((type) => PRIMITIVES[type] ?? "unknown"));
    throw new Error(`unsupported schema ${JSON.stringify(schema)}`);
  }
  const [type] = types;
  if (type === "array") {
    if (schema.items === undefined) throw new Error("an array needs items");
    const item = typeOf(schema.items, indent);
    return item.includes(" | ") ? `readonly (${item})[]` : `readonly ${item}[]`;
  }
  if (type === "object") {
    if (schema.properties === undefined) {
      const values = typeof schema.additionalProperties === "object" ? typeOf(schema.additionalProperties, indent) : "unknown";
      return `Readonly<Record<string, ${values}>>`;
    }
    return `{\n${members(schema, `${indent}  `)}${indent}}`;
  }
  const primitive = type === undefined ? undefined : PRIMITIVES[type];
  if (primitive === undefined) throw new Error(`unsupported type ${String(type)}`);
  return primitive;
}

function members(schema: Schema, indent: string): string {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {})
    .map(([name, property]) => `${comment(property.description, indent)}${indent}readonly ${name}${required.has(name) ? "" : "?"}: ${typeOf(property, indent)};\n`)
    .join("");
}

export function generate(schema: Schema): string {
  const definitions = schema.$defs ?? {};
  const out: string[] = [
    "// Generated by tools/generate-contract.ts from docs/specifications/frontend-extensions.schema.v1.json.",
    "// Do not edit. Change the schema and run `pnpm generate`.",
    "",
  ];
  for (const [name, definition] of Object.entries(definitions)) {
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
        ? `${comment(definition.description, "")}export interface ${name} {\n${members(definition, "  ")}}`
        : `${comment(definition.description, "")}export type ${name} = ${typeOf(definition, "")};`,
      "",
    );
  }
  for (const [name, path, description] of LIMIT_CONSTANTS) {
    const value = pointer(schema, path);
    const isPattern = path.endsWith("/pattern");
    if (isPattern ? typeof value !== "string" : typeof value !== "number") throw new Error(`${path} must be a ${isPattern ? "string" : "number"}`);
    out.push(`/** ${description} */`, `export const ${name} = ${isPattern ? `new RegExp(${literal(value)}, "u")` : String(value)};`);
  }
  for (const [definition, name] of Object.entries(MEMBER_CONSTANTS)) {
    const target = definitions[definition];
    if (target?.properties === undefined || target.additionalProperties !== false) throw new Error(`${definition} must be a closed object`);
    out.push(`/** The members a ${definition} has. The schema allows no others. */`, `export const ${name} = [${Object.keys(target.properties).map(literal).join(", ")}] as const;`);
  }
  return `${out.join("\n")}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const generated = generate(JSON.parse(readFileSync(SCHEMA_FILE, "utf8")) as Schema);
  if (process.argv.includes("--check")) {
    const current = readFileSync(GENERATED_FILE, "utf8");
    if (current !== generated) {
      console.log("FAIL src/schema.generated.ts differs from the schema. Run `pnpm generate`.");
      process.exit(1);
    }
    console.log("PASS src/schema.generated.ts matches the schema");
  } else {
    writeFileSync(GENERATED_FILE, generated);
    console.log("wrote src/schema.generated.ts");
  }
}
