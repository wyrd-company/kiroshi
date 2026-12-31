// Qualified operation names: `<plugin ID>/v<major>/<operation name>`. Every caller (a frontend
// contribution, an independent client, another plugin, a job and an MCP tool) calls an operation
// by this one published name.
import { QUALIFIED_OPERATION_NAME_PATTERN } from "./schema.generated.ts";
import type { OperationName, PluginId, QualifiedOperationName } from "./schema.generated.ts";

export interface OperationNameParts {
  readonly pluginId: PluginId;
  readonly major: number;
  readonly operation: OperationName;
}

/** Splits a qualified operation name, or returns undefined when it is not one. */
export function parseOperationName(name: string): OperationNameParts | undefined {
  if (!QUALIFIED_OPERATION_NAME_PATTERN.test(name)) return undefined;
  const [pluginId, version, operation] = name.split("/");
  if (pluginId === undefined || version === undefined || operation === undefined) return undefined;
  return { pluginId, major: Number(version.slice(1)), operation };
}

/** Joins the parts of a qualified operation name. Throws when they do not form one. */
export function formatOperationName(parts: OperationNameParts): QualifiedOperationName {
  const name = `${parts.pluginId}/v${parts.major}/${parts.operation}`;
  if (!QUALIFIED_OPERATION_NAME_PATTERN.test(name)) throw new Error(`not a qualified operation name: ${name}`);
  return name;
}

/** One key for several IDs. T3 Code's hold any character that is no control character, so nothing put between them is safe to read back or to compare. */
export function idKey(...ids: readonly string[]): string {
  return JSON.stringify(ids);
}

/** An ID in a text for people, cut to `length` characters. It is for reading alone: only the whole ID names something. */
export function shownId(id: string, length = 80): string {
  const characters = [...id];
  return characters.length <= length ? id : `${characters.slice(0, length - 1).join("")}…`;
}
