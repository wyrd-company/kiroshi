// Lightweight JSON Schema 2020-12 subset validator for plugin operation input and result schemas.
// Fails closed on any unsupported keyword so a schema rule is never silently ignored.

const SUPPORTED_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$defs",
  "$ref",
  "title",
  "description",
  "default",
  "examples",
  "type",
  "const",
  "enum",
  "properties",
  "required",
  "additionalProperties",
  "minProperties",
  "maxProperties",
  "items",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
]);

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (object, key) => Object.hasOwn(object, key);

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => own(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function typeMatches(type, value) {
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
      throw new Error(`Unsupported JSON Schema type: ${String(type)}`);
  }
}

function auditSchema(schema, path = "#") {
  if (typeof schema === "boolean") return;
  if (!isObject(schema)) throw new Error(`${path} is not a JSON Schema object.`);
  for (const [keyword, value] of Object.entries(schema)) {
    if (!SUPPORTED_KEYWORDS.has(keyword)) {
      throw new Error(`${path} uses unsupported JSON Schema keyword ${JSON.stringify(keyword)}.`);
    }
    if (keyword === "properties" || keyword === "$defs") {
      if (!isObject(value)) throw new Error(`${path}/${keyword} must be an object.`);
      for (const [name, child] of Object.entries(value)) auditSchema(child, `${path}/${keyword}/${name}`);
    } else if (keyword === "oneOf" || keyword === "anyOf" || keyword === "allOf") {
      if (!Array.isArray(value)) throw new Error(`${path}/${keyword} must be an array.`);
      value.forEach((child, index) => auditSchema(child, `${path}/${keyword}/${index}`));
    } else if (keyword === "items" || keyword === "not") {
      auditSchema(value, `${path}/${keyword}`);
    } else if (keyword === "additionalProperties" && typeof value !== "boolean") {
      auditSchema(value, `${path}/additionalProperties`);
    } else if (keyword === "pattern") {
      if (typeof value !== "string") throw new Error(`${path}/pattern must be a string.`);
      new RegExp(value, "u");
    }
  }
}

function resolveLocalRef(ref, root) {
  if (typeof ref !== "string" || !ref.startsWith("#/$defs/")) {
    throw new Error(`Unsupported $ref ${JSON.stringify(ref)}; only local #/$defs/<name> references are allowed.`);
  }
  const name = ref.slice("#/$defs/".length);
  const defs = root.$defs;
  if (!isObject(defs) || !own(defs, name)) {
    throw new Error(`Unresolvable $ref ${JSON.stringify(ref)}.`);
  }
  return defs[name];
}

function check(schema, value, root, patterns, depth) {
  if (depth > 64) return false;
  if (schema === true) return true;
  if (schema === false) return false;
  if (schema.$ref !== undefined) {
    if (!check(resolveLocalRef(schema.$ref, root), value, root, patterns, depth + 1)) return false;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(type, value))) return false;
  }
  if (own(schema, "const") && !deepEqual(schema.const, value)) return false;
  if (schema.enum !== undefined && !schema.enum.some((member) => deepEqual(member, value))) return false;
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && length > schema.maxLength) return false;
    if (typeof schema.pattern === "string") {
      let pattern = patterns.get(schema.pattern);
      if (!pattern) {
        pattern = new RegExp(schema.pattern, "u");
        patterns.set(schema.pattern, pattern);
      }
      if (!pattern.test(value)) return false;
    }
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return false;
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return false;
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return false;
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) return false;
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    if (schema.items !== undefined && !value.every((item) => check(schema.items, item, root, patterns, depth + 1))) return false;
    if (schema.uniqueItems === true && value.some((item, index) => value.slice(index + 1).some((other) => deepEqual(item, other)))) return false;
  }
  if (isObject(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) return false;
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) return false;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) if (!own(value, req)) return false;
    }
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const [key, member] of Object.entries(value)) {
      if (own(properties, key)) {
        if (!check(properties[key], member, root, patterns, depth + 1)) return false;
      } else if (schema.additionalProperties !== undefined) {
        if (!check(schema.additionalProperties, member, root, patterns, depth + 1)) return false;
      }
    }
  }
  if (schema.allOf !== undefined && !schema.allOf.every((branch) => check(branch, value, root, patterns, depth + 1))) return false;
  if (schema.anyOf !== undefined && !schema.anyOf.some((branch) => check(branch, value, root, patterns, depth + 1))) return false;
  if (schema.oneOf !== undefined && schema.oneOf.filter((branch) => check(branch, value, root, patterns, depth + 1)).length !== 1) return false;
  if (schema.not !== undefined && check(schema.not, value, root, patterns, depth + 1)) return false;
  return true;
}

/** Validates a value against a JSON Schema 2020-12 subset, throwing on unsupported schema keywords. */
export function validateJsonSchema(schema, value) {
  auditSchema(schema);
  return check(schema, value, isObject(schema) ? schema : {}, new Map(), 0);
}

/** Compiles a reusable validator for a JSON Schema object. */
export function compileJsonSchema(schema) {
  auditSchema(schema);
  const root = isObject(schema) ? schema : {};
  const patterns = new Map();
  return (value) => check(schema, value, root, patterns, 0);
}

/**
 * What is wrong with a value, one part for each place in it. It names the place and gives the rule there,
 * and never repeats the value. Empty when the value matches.
 */
export function explainJsonSchema(schema, value) {
  auditSchema(schema);
  const root = isObject(schema) ? schema : {};
  const patterns = new Map();
  const problems = [];
  const visit = (rule, part, path, depth) => {
    if (check(rule, part, root, patterns, 0)) return;
    const known = problems.length;
    const inside = (name) => (path ? `${path}.${name}` : name);
    if (isObject(rule) && depth < 64) {
      if (rule.$ref !== undefined) visit(resolveLocalRef(rule.$ref, root), part, path, depth + 1);
      if (isObject(part)) {
        for (const name of rule.required ?? []) if (!own(part, name)) problems.push(`\`${inside(name)}\` is missing`);
        for (const [name, member] of Object.entries(part)) {
          const child = own(rule.properties ?? {}, name) ? rule.properties[name] : rule.additionalProperties;
          if (child === false) problems.push(`\`${inside(name)}\` is unknown`);
          else if (child !== undefined) visit(child, member, inside(name), depth + 1);
        }
      }
      if (Array.isArray(part) && rule.items !== undefined) part.forEach((item, index) => visit(rule.items, item, `${path}[${index}]`, depth + 1));
    }
    if (problems.length === known) problems.push(`${path ? `\`${path}\`` : "the whole"} must match ${JSON.stringify(rule)}`);
  };
  visit(schema, value, "", 0);
  return problems;
}
