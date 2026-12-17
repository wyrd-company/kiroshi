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
