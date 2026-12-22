// Configuration schema registry, mechanical name derivation (YAML -> env var -> CLI flag),
// duration parsing, safe relative path resolution, and Vault server normalization.
// Reads its definitions directly from configuration.schema.v1.json (synced from
// docs/specifications/configuration.schema.v1.json and verified by `task check`).
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), "configuration.schema.v1.json");

export const REDACTED = "<redacted>";

export const RESERVED_META_FLAGS = new Set([
  "--config",
  "-c",
  "--help",
  "-h",
  "--version",
  "-v",
  "--json",
  "--no-color",
]);

export const RESERVED_META_ENV = new Set(["KIROSHI_CONFIG", "NO_COLOR"]);

const DURATION_UNITS_MS = {
  ms: 1,
  s: 1_000,
  m: 60 * 1_000,
  h: 60 * 60 * 1_000,
  d: 24 * 60 * 60 * 1_000,
};

const POSITIVE_DURATION_RE = /^([1-9][0-9]*)(ms|s|m|h|d)$/u;

let cachedSchema = null;
let cachedRegistry = null;

/** Loads the bundled runtime configuration JSON Schema 2020-12 document. */
export function loadConfigurationSchema(schemaPath = SCHEMA_PATH) {
  if (schemaPath === SCHEMA_PATH && cachedSchema) return cachedSchema;
  const parsed = JSON.parse(readFileSync(schemaPath, "utf8"));
  if (schemaPath === SCHEMA_PATH) cachedSchema = parsed;
  return parsed;
}

/** Parses a positive duration string (`250ms`, `10s`, `2m`, `12h`, `30d`) into milliseconds, or null. */
export function parseDurationMs(value) {
  if (typeof value !== "string") return null;
  const match = POSITIVE_DURATION_RE.exec(value);
  if (!match) return null;
  const amount = Number(match[1]);
  const unitMs = DURATION_UNITS_MS[match[2]];
  const total = amount * unitMs;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

/**
 * Expands a leading `~/` to `homeDir` (no other tilde or shell expansion) and resolves any
 * remaining relative path against `baseDir` (never following symlinks).
 */
export function expandAndResolvePath(rawPath, { baseDir, homeDir }) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error("Path value must be a non-empty string.");
  }
  if (rawPath.startsWith("~/")) {
    if (!homeDir) {
      throw new Error(`Cannot expand leading "~/" in ${JSON.stringify(rawPath)} because no home directory is available.`);
    }
    return resolve(homeDir, rawPath.slice(2));
  }
  if (isAbsolute(rawPath)) return resolve(rawPath);
  return resolve(baseDir, rawPath);
}

/**
 * Resolves `command[0]` safely: expands leading `~/` and resolves against `baseDir` only when
 * `command[0]` contains a path separator (`/` or `\`); bare executable names stay bare so they
 * resolve strictly via `PATH`, never against the current working directory.
 */
export function resolveCommandExecutable(executable, { baseDir, homeDir }) {
  if (typeof executable !== "string" || executable.length === 0) {
    throw new Error("Command executable must be a non-empty string.");
  }
  if (executable.startsWith("~/") || executable.includes("/") || executable.includes("\\")) {
    return expandAndResolvePath(executable, { baseDir, homeDir });
  }
  return executable;
}

/**
 * Normalizes an OpenBao/Vault server address (`http://`, `https://`, or `unix://`) into its
 * canonical server identity for both connection dialing and server-bound `auth` comparison.
 */
export function normalizeVaultServer(rawAddress, { baseDir, homeDir }) {
  if (typeof rawAddress !== "string" || rawAddress.length === 0) {
    throw new Error("Vault address must be a non-empty string.");
  }
  if (rawAddress.startsWith("unix://")) {
    const rawSocketPath = rawAddress.slice("unix://".length);
    if (!rawSocketPath) {
      throw new Error('Unix socket Vault address "unix://" must include a non-empty socket path.');
    }
    const socketPath = expandAndResolvePath(rawSocketPath, { baseDir, homeDir });
    const canonical = `unix://${socketPath}`;
    return { kind: "unix", socketPath, address: canonical, canonical };
  }
  const parsed = URL.parse(rawAddress);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new Error(`Vault address must use http://, https://, or unix://, not ${JSON.stringify(rawAddress)}.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Vault address must not embed credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Vault address must not include a query string or fragment.");
  }
  if (!parsed.hostname || parsed.port === "0") {
    throw new Error(`Invalid Vault server address ${JSON.stringify(rawAddress)}.`);
  }
  const scheme = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || (scheme === "https:" ? "443" : "80");
  let normPath = parsed.pathname.replace(/\/{2,}/gu, "/");
  if (normPath.length > 1 && normPath.endsWith("/")) {
    normPath = normPath.slice(0, -1);
  }
  if (normPath === "/") normPath = "";
  const canonical = `${scheme}//${host}:${port}${normPath}`;
  return { kind: "http", url: parsed, address: rawAddress, basePath: normPath, canonical };
}

function resolveRef(node, root) {
  if (!node || typeof node !== "object" || !node.$ref) return node;
  if (!node.$ref.startsWith("#/$defs/")) {
    throw new Error(`Unsupported schema $ref: ${node.$ref}`);
  }
  const defName = node.$ref.slice("#/$defs/".length);
  const target = root.$defs?.[defName];
  if (!target) throw new Error(`Unresolvable schema $ref: ${node.$ref}`);
  const { $ref: _ignored, ...rest } = node;
  return { ...target, ...rest };
}

function toEnvName(segments) {
  return `KIROSHI_${segments.map((s) => s.replace(/-/gu, "_").toUpperCase()).join("_")}`;
}

function toCliFlag(segments) {
  return `--${segments.join("-")}`;
}

function toNegatedCliFlag(segments) {
  return `--no-${segments.join("-")}`;
}

function classifyScalarSchema(resolved, rawNode) {
  if (rawNode?.$ref === "#/$defs/positiveDuration" || resolved?.pattern === "^[1-9][0-9]*(?:ms|s|m|h|d)$") {
    return "duration";
  }
  if (resolved.type === "array") return "string-array";
  if (resolved.type === "boolean") return "boolean";
  if (resolved.type === "integer") return "integer";
  if (resolved.enum) return "enum";
  return "string";
}

function mergeOneOfProperties(branches, root) {
  const byKey = new Map();
  for (const branch of branches) {
    const resolved = resolveRef(branch, root);
    const branchMode = resolved.properties?.mode?.const ?? null;
    for (const [key, propSchema] of Object.entries(resolved.properties ?? {})) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({ branchMode, propSchema });
    }
  }

  const merged = new Map();
  for (const [key, entries] of byKey) {
    if (entries.length === 1) {
      merged.set(key, { ...entries[0].propSchema });
      continue;
    }
    const base = { ...entries[0].propSchema };
    // Combine const values into enum when shared across branches (for example `mode`).
    const constVals = entries
      .map((e) => e.propSchema.const)
      .filter((v) => v !== undefined);
    if (constVals.length > 0) {
      base.enum = [...new Set(constVals)];
      delete base.const;
    }
    // Preserve method-specific defaults and descriptions rather than letting branch 0 shadow others.
    const distinctDefaults = [...new Set(entries.map((e) => e.propSchema.default).filter((v) => v !== undefined))];
    const modeDefaultNotes = [
      ...new Set(
        entries
          .filter((e) => e.branchMode && e.propSchema.default !== undefined)
          .map((e) => `\`${e.propSchema.default}\` for \`${e.branchMode}\``),
      ),
    ];
    if (distinctDefaults.length > 1 || (distinctDefaults.length === 1 && entries.some((e) => e.propSchema.default === undefined))) {
      delete base.default;
    }
    const modeDescParts = [];
    for (const entry of entries) {
      const desc = entry.propSchema.description?.trim();
      if (!desc) continue;
      if (key === "mode" && entry.branchMode) {
        modeDescParts.push(`\`${entry.branchMode}\`: ${desc.replace(/\.$/u, "")}`);
      } else if (entry.branchMode) {
        modeDescParts.push(`\`${entry.branchMode}\`: ${desc.replace(/\.$/u, "")}`);
      } else {
        modeDescParts.push(desc.replace(/\.$/u, ""));
      }
    }
    const uniqueModeDesc = [...new Set(modeDescParts)];
    if (uniqueModeDesc.length > 1) {
      const defaultsSuffix = modeDefaultNotes.length > 0 ? ` Defaults: ${modeDefaultNotes.join(", ")}.` : "";
      base.description = `${uniqueModeDesc.join("; ")}.${defaultsSuffix}`;
    } else if (modeDefaultNotes.length > 0 && base.default === undefined) {
      base.description = `${(base.description ?? "").replace(/\.$/u, "")} (defaults: ${modeDefaultNotes.join(", ")}).`;
    }
    if (entries.some((e) => e.propSchema["x-secret-value"])) base["x-secret-value"] = true;
    if (entries.some((e) => e.propSchema["x-path"])) base["x-path"] = true;
    merged.set(key, base);
  }
  return merged;
}

/**
 * Derives the complete field registry directly from `configuration.schema.v1.json`.
 * Returns `{ fields, byPath, byEnv, byCliFlag, byNegatedFlag, stdinFlags, secretRoots, vaultAuthRoots }`.
 */
export function deriveConfigRegistry(schema = loadConfigurationSchema()) {
  if (schema === cachedSchema && cachedRegistry) return cachedRegistry;

  const fields = [];
  const secretRoots = [];
  const vaultAuthRoots = [];
  const stdinFlags = [];

  function visitProperties(propertiesMap, prefixSegments, context) {
    for (const [key, rawNode] of propertiesMap) {
      const segments = [...prefixSegments, key];
      const path = segments.join(".");
      const resolved = resolveRef(rawNode, schema);

      if (resolved["x-secret-source"] || rawNode["x-secret-source"]) {
        secretRoots.push(path);
        const stdinFlag = `--${segments.join("-")}-stdin`;
        stdinFlags.push({
          secretPath: path,
          cliFlag: stdinFlag,
          description: `Read \`${path}\` once from standard input (per-invocation CLI flag; never persisted in config files).`,
        });
        const branchProps = mergeOneOfProperties(resolved.oneOf ?? [], schema);
        visitProperties(branchProps.entries(), segments, { ...context, secretRoot: path });
        continue;
      }

      if (resolved["x-vault-auth"] || rawNode["x-vault-auth"]) {
        const isTopLevelVaultAuth = Boolean(resolved["x-top-level-vault-auth"] || rawNode["x-top-level-vault-auth"]);
        vaultAuthRoots.push(path);
        const branchProps = mergeOneOfProperties(resolved.oneOf ?? [], schema);
        visitProperties(branchProps.entries(), segments, {
          ...context,
          vaultAuthRoot: path,
          isTopLevelVaultAuth,
        });
        continue;
      }

      if (resolved.type === "object" && resolved.properties) {
        visitProperties(Object.entries(resolved.properties), segments, context);
        continue;
      }

      const kind = classifyScalarSchema(resolved, rawNode);
      const isSecretValue = Boolean(resolved["x-secret-value"] || rawNode["x-secret-value"]);
      const envAliases = [...(rawNode["x-env-aliases"] ?? resolved["x-env-aliases"] ?? [])];
      if (context.isTopLevelVaultAuth && key === "token" && !envAliases.includes("BAO_TOKEN")) {
        envAliases.push("BAO_TOKEN", "VAULT_TOKEN");
      }

      const cliFlag = isSecretValue ? null : toCliFlag(segments);
      const negatedCliFlag = !isSecretValue && kind === "boolean" ? toNegatedCliFlag(segments) : null;

      fields.push({
        path,
        segments,
        kind,
        envVar: toEnvName(segments),
        envAliases,
        cliFlag,
        negatedCliFlag,
        defaultValue: resolved.default,
        enumValues: resolved.enum ?? null,
        minimum: resolved.minimum ?? null,
        description: resolved.description ?? "",
        isPath: Boolean(resolved["x-path"] || rawNode["x-path"]),
        isVaultAddress: Boolean(resolved["x-vault-address"] || rawNode["x-vault-address"]),
        isSecretValue,
        secretRoot: context.secretRoot ?? null,
        vaultAuthRoot: context.vaultAuthRoot ?? null,
      });
    }
  }

  visitProperties(Object.entries(schema.properties ?? {}), [], {});

  const byPath = new Map();
  const byEnv = new Map();
  const byCliFlag = new Map();
  const byNegatedFlag = new Map();
  const byStdinFlag = new Map();

  for (const field of fields) {
    byPath.set(field.path, field);
    byEnv.set(field.envVar, field);
    if (field.cliFlag) byCliFlag.set(field.cliFlag, field);
    if (field.negatedCliFlag) byNegatedFlag.set(field.negatedCliFlag, field);
  }
  for (const entry of stdinFlags) {
    byStdinFlag.set(entry.cliFlag, entry);
  }

  const registry = {
    schema,
    fields,
    byPath,
    byEnv,
    byCliFlag,
    byNegatedFlag,
    byStdinFlag,
    stdinFlags,
    secretRoots,
    vaultAuthRoots,
  };
  if (schema === cachedSchema) cachedRegistry = registry;
  return registry;
}

/**
 * Verifies that every derived environment variable, alias, and CLI flag in the schema is unique,
 * never collides with reserved meta-options, and never exposes a literal secret on the CLI.
 * Throws an Error listing every violation.
 */
export function assertSchemaRegistryValid(schema = loadConfigurationSchema()) {
  const registry = deriveConfigRegistry(schema);
  const errors = [];
  const seenEnv = new Map();
  const seenFlags = new Map();

  for (const field of registry.fields) {
    if (field.isSecretValue && (field.cliFlag !== null || field.negatedCliFlag !== null)) {
      errors.push(`Secret value field ${field.path} must not expose a CLI flag.`);
    }
    if (RESERVED_META_ENV.has(field.envVar)) {
      errors.push(`Field ${field.path} env var ${field.envVar} collides with reserved meta environment variable.`);
    }
    if (seenEnv.has(field.envVar)) {
      errors.push(`Duplicate env var ${field.envVar} for ${seenEnv.get(field.envVar)} and ${field.path}.`);
    } else {
      seenEnv.set(field.envVar, field.path);
    }
    for (const alias of field.envAliases) {
      if (RESERVED_META_ENV.has(alias)) {
        errors.push(`Field ${field.path} env alias ${alias} collides with reserved meta environment variable.`);
      }
      if (seenEnv.has(alias)) {
        errors.push(`Duplicate env alias ${alias} for ${seenEnv.get(alias)} and ${field.path}.`);
      } else {
        seenEnv.set(alias, field.path);
      }
    }
    for (const flag of [field.cliFlag, field.negatedCliFlag].filter(Boolean)) {
      if (RESERVED_META_FLAGS.has(flag)) {
        errors.push(`Field ${field.path} CLI flag ${flag} collides with reserved meta option.`);
      }
      if (seenFlags.has(flag)) {
        errors.push(`Duplicate CLI flag ${flag} for ${seenFlags.get(flag)} and ${field.path}.`);
      } else {
        seenFlags.set(flag, field.path);
      }
    }
  }

  for (const entry of registry.stdinFlags) {
    if (RESERVED_META_FLAGS.has(entry.cliFlag)) {
      errors.push(`Stdin flag ${entry.cliFlag} collides with reserved meta option.`);
    }
    if (seenFlags.has(entry.cliFlag)) {
      errors.push(`Duplicate CLI flag ${entry.cliFlag} for ${seenFlags.get(entry.cliFlag)} and ${entry.secretPath}.`);
    } else {
      seenFlags.set(entry.cliFlag, entry.secretPath);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Configuration schema registry validation failed:\n- ${errors.join("\n- ")}`);
  }
  return registry;
}

/**
 * Returns `parseArgs`-compatible option definitions for every schema-derived CLI flag (including
 * `--no-<flag>` booleans and `--<secret>-stdin` flags).
 */
export function buildConfigCliOptionDefs(schema = loadConfigurationSchema()) {
  const registry = deriveConfigRegistry(schema);
  const defs = {};
  for (const field of registry.fields) {
    if (field.cliFlag) {
      const name = field.cliFlag.slice(2);
      defs[name] = { type: field.kind === "boolean" ? "boolean" : "string" };
    }
    if (field.negatedCliFlag) {
      const name = field.negatedCliFlag.slice(2);
      defs[name] = { type: "boolean" };
    }
  }
  for (const entry of registry.stdinFlags) {
    defs[entry.cliFlag.slice(2)] = { type: "boolean" };
  }
  return defs;
}

const isPlainObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function draftTypeMatches(type, value) {
  switch (type) {
    case "object":
      return isPlainObj(value);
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
      return false;
  }
}

/**
 * Validates a plain JS value directly against a Draft 2020-12 JSON Schema (enforcing `additionalProperties`
 * strictly per Draft 2020-12 semantics, `oneOf`, `prefixItems`, `items`, `$ref`, `enum`, `const`, `pattern`, etc.).
 * Returns an array of error strings (empty when valid).
 */
export function validateDraft202012(schema, value, root = schema, instancePath = "$", depth = 0) {
  if (depth > 64) return [`${instancePath}: maximum schema recursion depth exceeded`];
  if (schema === true) return [];
  if (schema === false) return [`${instancePath}: value disallowed by false schema`];
  if (!isPlainObj(schema)) return [`${instancePath}: invalid schema node`];

  const errors = [];
  if (typeof schema.$ref === "string") {
    if (!schema.$ref.startsWith("#/$defs/")) {
      return [`${instancePath}: unsupported $ref ${JSON.stringify(schema.$ref)}`];
    }
    const target = root.$defs?.[schema.$ref.slice("#/$defs/".length)];
    if (!target) return [`${instancePath}: unresolved $ref ${JSON.stringify(schema.$ref)}`];
    errors.push(...validateDraft202012(target, value, root, instancePath, depth + 1));
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => draftTypeMatches(t, value))) {
      errors.push(`${instancePath}: expected type ${allowed.join(" | ")}`);
      return errors;
    }
  }
  if (Object.hasOwn(schema, "const") && value !== schema.const) {
    errors.push(`${instancePath}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${instancePath}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && [...value].length < schema.minLength) {
      errors.push(`${instancePath}: string length must be >= ${schema.minLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
      errors.push(`${instancePath}: string does not match pattern ${schema.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${instancePath}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${instancePath}: must be <= ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${instancePath}: array length must be >= ${schema.minItems}`);
    }
    const prefixLen = Array.isArray(schema.prefixItems) ? schema.prefixItems.length : 0;
    for (let i = 0; i < Math.min(prefixLen, value.length); i += 1) {
      errors.push(...validateDraft202012(schema.prefixItems[i], value[i], root, `${instancePath}[${i}]`, depth + 1));
    }
    if (schema.items !== undefined) {
      for (let i = prefixLen; i < value.length; i += 1) {
        errors.push(...validateDraft202012(schema.items, value[i], root, `${instancePath}[${i}]`, depth + 1));
      }
    }
  }
  if (isPlainObj(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req)) errors.push(`${instancePath}: missing required property ${JSON.stringify(req)}`);
      }
    }
    const props = isPlainObj(schema.properties) ? schema.properties : {};
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) {
        errors.push(...validateDraft202012(props[k], v, root, `${instancePath}.${k}`, depth + 1));
      } else if (schema.additionalProperties === false) {
        errors.push(`${instancePath}.${k}: additional property ${JSON.stringify(k)} is not allowed`);
      } else if (isPlainObj(schema.additionalProperties)) {
        errors.push(...validateDraft202012(schema.additionalProperties, v, root, `${instancePath}.${k}`, depth + 1));
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      errors.push(...validateDraft202012(branch, value, root, instancePath, depth + 1));
    }
  }
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((branch) => validateDraft202012(branch, value, root, instancePath, depth + 1).length === 0)) {
      errors.push(`${instancePath}: value matches none of the allowed anyOf schemas`);
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((branch) => validateDraft202012(branch, value, root, instancePath, depth + 1).length === 0).length;
    if (matches !== 1) {
      errors.push(`${instancePath}: value must match exactly one oneOf branch (matched ${matches})`);
    }
  }
  if (schema.not !== undefined && validateDraft202012(schema.not, value, root, instancePath, depth + 1).length === 0) {
    errors.push(`${instancePath}: value matched disallowed "not" schema`);
  }
  return errors;
}
