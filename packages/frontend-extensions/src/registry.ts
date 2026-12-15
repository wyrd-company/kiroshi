// Validates plugin definitions and orders their contributions. A definition with any problem
// registers nothing; every other definition registers normally.
import {
  CONTRACT_VERSION,
  CONTRIBUTION_ID_MAX_LENGTH,
  CONTRIBUTION_ID_PATTERN,
  EXTENSION_POINTS,
  FIELD_CAPABILITIES,
  FIELD_CHOICES_MAX,
  FIELD_TEXT_MAX_LENGTH,
  FIELD_VALUE_TYPES,
  ORDER_MAX,
  ORDER_MIN,
  PLUGIN_ID_MAX_LENGTH,
  PLUGIN_ID_PATTERN,
  TITLE_MAX_LENGTH,
  VIEW_POINTS,
} from "./contract.ts";
import type {
  ContractVersion,
  ContributionOf,
  Diagnostic,
  DiagnosticCode,
  ExtensionPointId,
  FieldCapability,
  FieldChoice,
  FieldValueType,
} from "./contract.ts";

export interface DefinitionEntry {
  /** A label for the bundle, such as its package name and version, used in diagnostics. */
  readonly source: string;
  /** The bundle's default export. */
  readonly definition: unknown;
}

interface RegisteredBase<P extends ExtensionPointId> {
  readonly point: P;
  readonly pluginId: string;
  readonly id: string;
  /** `<pluginId>/<id>`. */
  readonly qualifiedId: string;
  readonly title: string;
  readonly order: number;
  readonly source: string;
  /** The plugin's own object, used to call its functions. Read metadata from this record. */
  readonly contribution: ContributionOf<P>;
}

export interface RegisteredField extends RegisteredBase<"thread-field"> {
  readonly valueType: FieldValueType;
  readonly capabilities: readonly FieldCapability[];
  /** Present when `valueType` is `choice`. */
  readonly choices: readonly FieldChoice[] | null;
}

export type RegisteredContribution<P extends ExtensionPointId> = P extends "thread-field"
  ? RegisteredField
  : RegisteredBase<P>;

export interface RegisteredPlugin {
  readonly pluginId: string;
  readonly source: string;
  readonly contractVersion: ContractVersion;
}

export interface Registry {
  readonly contractVersion: ContractVersion;
  readonly plugins: readonly RegisteredPlugin[];
  readonly diagnostics: readonly Diagnostic[];
  /** Accepted contributions at a point, in contract order. */
  contributions<P extends ExtensionPointId>(point: P): readonly RegisteredContribution<P>[];
  find<P extends ExtensionPointId>(point: P, pluginId: string, id: string): RegisteredContribution<P> | undefined;
  /** True when the point, or every point when none is given, has no contributions. */
  isEmpty(point?: ExtensionPointId): boolean;
}

export type VersionCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "invalid-contract-version" | "incompatible-contract-version";
      readonly message: string;
    };

const VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

function parseVersion(version: string): readonly [number, number] | null {
  const match = VERSION_PATTERN.exec(version);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

const [RUNTIME_MAJOR, RUNTIME_MINOR] = parseVersion(CONTRACT_VERSION) ?? [0, 0];

/** Every version the runtime accepts: the same major with a minor up to its own. */
export const SUPPORTED_CONTRACT_VERSIONS: readonly ContractVersion[] = Object.freeze(
  Array.from({ length: RUNTIME_MINOR + 1 }, (_, minor): ContractVersion => `${RUNTIME_MAJOR}.${minor}`),
);

export function checkContractVersion(declared: unknown): VersionCheck {
  const parsed = typeof declared === "string" ? parseVersion(declared) : null;
  if (parsed === null) {
    return {
      ok: false,
      code: "invalid-contract-version",
      message: `contract version ${JSON.stringify(declared)} is not MAJOR.MINOR`,
    };
  }
  const [major, minor] = parsed;
  if (major !== RUNTIME_MAJOR || minor > RUNTIME_MINOR) {
    return {
      ok: false,
      code: "incompatible-contract-version",
      message: `contract version ${String(declared)} is not supported by runtime ${CONTRACT_VERSION}`,
    };
  }
  return { ok: true };
}

export type IntegrationCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "unknown-extension-point" | "invalid-contract-version" | "incompatible-contract-version";
      readonly message: string;
    };

/** Checks an integration edit's declared extension point and contract version. */
export function checkIntegration(declaration: unknown): IntegrationCheck {
  const source = typeof declaration === "object" && declaration !== null ? (declaration as Record<string, unknown>) : {};
  if (!isPoint(source.point)) {
    return {
      ok: false,
      code: "unknown-extension-point",
      message: `extension point ${JSON.stringify(source.point)} is not one of ${EXTENSION_POINTS.join(", ")}`,
    };
  }
  const version = checkContractVersion(source.contractVersion);
  return version.ok ? version : { ok: false, code: version.code, message: `${source.point}: ${version.message}` };
}

function isPoint(value: unknown): value is ExtensionPointId {
  return typeof value === "string" && (EXTENSION_POINTS as readonly string[]).includes(value);
}

function isViewPoint(value: ExtensionPointId): boolean {
  return (VIEW_POINTS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function titleProblem(value: unknown): string | null {
  if (typeof value !== "string") return "must be a string";
  if (value.trim().length === 0) return "must not be blank";
  if (value.length > TITLE_MAX_LENGTH) return `must be at most ${TITLE_MAX_LENGTH} characters`;
  if (CONTROL_CHARACTER.test(value)) return "must not contain control characters";
  return null;
}

export function isValidPluginId(value: unknown): value is string {
  return typeof value === "string" && value.length <= PLUGIN_ID_MAX_LENGTH && PLUGIN_ID_PATTERN.test(value);
}

export function isValidContributionId(value: unknown): value is string {
  return typeof value === "string" && value.length <= CONTRIBUTION_ID_MAX_LENGTH && CONTRIBUTION_ID_PATTERN.test(value);
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Ascending `order`, then plugin ID, then contribution ID, by code point. */
export function compareContributions(
  a: { readonly order: number; readonly pluginId: string; readonly id: string },
  b: { readonly order: number; readonly pluginId: string; readonly id: string },
): number {
  return a.order - b.order || compareCodePoints(a.pluginId, b.pluginId) || compareCodePoints(a.id, b.id);
}

type Problem = { readonly code: DiagnosticCode; readonly message: string; readonly contributionId?: string; readonly point?: string };

function fieldProblems(value: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const valueType = value.valueType;
  if (!(FIELD_VALUE_TYPES as readonly unknown[]).includes(valueType)) {
    problems.push(`valueType must be one of ${FIELD_VALUE_TYPES.join(", ")}`);
  }
  const capabilities = value.capabilities;
  if (
    !Array.isArray(capabilities) ||
    capabilities.length === 0 ||
    new Set(capabilities).size !== capabilities.length ||
    capabilities.some((capability) => !(FIELD_CAPABILITIES as readonly unknown[]).includes(capability))
  ) {
    problems.push(`capabilities must list one or more distinct values of ${FIELD_CAPABILITIES.join(", ")}`);
  }
  if (valueType === "choice") {
    const choices = value.choices;
    if (!Array.isArray(choices) || choices.length === 0 || choices.length > FIELD_CHOICES_MAX) {
      problems.push(`choices must list 1 to ${FIELD_CHOICES_MAX} choices`);
    } else {
      const seen = new Set<string>();
      for (const choice of choices) {
        if (!isRecord(choice) || typeof choice.value !== "string" || choice.value.length === 0 || choice.value.length > FIELD_TEXT_MAX_LENGTH) {
          problems.push(`each choice value must be a string of 1 to ${FIELD_TEXT_MAX_LENGTH} characters`);
          break;
        }
        const label = titleProblem(choice.label);
        if (label !== null) {
          problems.push(`choice ${JSON.stringify(choice.value)} label ${label}`);
          break;
        }
        if (seen.has(choice.value)) {
          problems.push(`choice value ${JSON.stringify(choice.value)} repeats`);
          break;
        }
        seen.add(choice.value);
      }
    }
  } else if (value.choices !== undefined) {
    problems.push("choices is only allowed when valueType is choice");
  }
  if (typeof value.observe !== "function") problems.push("observe must be a function");
  return problems;
}

function contributionProblems(value: unknown, index: number): Problem[] {
  if (!isRecord(value)) {
    return [{ code: "invalid-contribution", message: `contribution ${index} must be an object` }];
  }
  const id = typeof value.id === "string" ? value.id : undefined;
  const where = { ...(id === undefined ? {} : { contributionId: id }), ...(typeof value.point === "string" ? { point: value.point } : {}) };
  const label = id === undefined ? `contribution ${index}` : `contribution ${JSON.stringify(id)}`;
  if (!isPoint(value.point)) {
    return [{ code: "unknown-extension-point", message: `${label} names unknown extension point ${JSON.stringify(value.point)}`, ...where }];
  }
  const problems: Problem[] = [];
  if (!isValidContributionId(value.id)) {
    problems.push({ code: "invalid-contribution-id", message: `${label} id must match ${CONTRIBUTION_ID_PATTERN.source} with at most ${CONTRIBUTION_ID_MAX_LENGTH} characters`, ...where });
  }
  const invalid = (message: string): void => {
    problems.push({ code: "invalid-contribution", message: `${label} ${message}`, ...where });
  };
  const title = titleProblem(value.title);
  if (title !== null) invalid(`title ${title}`);
  if (value.order !== undefined && (!Number.isInteger(value.order) || (value.order as number) < ORDER_MIN || (value.order as number) > ORDER_MAX)) {
    invalid(`order must be an integer from ${ORDER_MIN} to ${ORDER_MAX}`);
  }
  if (isViewPoint(value.point)) {
    if (typeof value.mount !== "function") invalid("mount must be a function");
  } else {
    for (const problem of fieldProblems(value)) invalid(problem);
  }
  return problems;
}

function register(entry: DefinitionEntry, definition: Record<string, unknown>): RegisteredContribution<ExtensionPointId>[] {
  const pluginId = definition.pluginId as string;
  const source = entry.source;
  return (definition.contributions as readonly Record<string, unknown>[]).map((value) => {
    const point = value.point as ExtensionPointId;
    const id = value.id as string;
    const base = {
      point,
      pluginId,
      id,
      qualifiedId: `${pluginId}/${id}`,
      title: value.title as string,
      order: (value.order as number | undefined) ?? 0,
      source,
      contribution: value,
    };
    if (point !== "thread-field") return Object.freeze(base) as unknown as RegisteredContribution<ExtensionPointId>;
    const choices = Array.isArray(value.choices)
      ? Object.freeze((value.choices as readonly FieldChoice[]).map((choice) => Object.freeze({ value: choice.value, label: choice.label })))
      : null;
    return Object.freeze({
      ...base,
      valueType: value.valueType as FieldValueType,
      capabilities: Object.freeze([...(value.capabilities as readonly FieldCapability[])]),
      choices,
    }) as unknown as RegisteredContribution<ExtensionPointId>;
  });
}

export function createRegistry(entries: readonly DefinitionEntry[]): Registry {
  const diagnostics: Diagnostic[] = [];
  const plugins: RegisteredPlugin[] = [];
  const byPoint = new Map<ExtensionPointId, RegisteredContribution<ExtensionPointId>[]>(EXTENSION_POINTS.map((point) => [point, []]));

  const report = (entry: DefinitionEntry, pluginId: string | undefined, problem: Problem): void => {
    diagnostics.push(
      Object.freeze({
        code: problem.code,
        source: entry.source,
        message: problem.message,
        ...(pluginId === undefined ? {} : { pluginId }),
        ...(problem.contributionId === undefined ? {} : { contributionId: problem.contributionId }),
        ...(problem.point === undefined ? {} : { point: problem.point }),
      }),
    );
  };

  const sourcesById = new Map<string, string[]>();
  for (const entry of entries) {
    if (isRecord(entry.definition) && isValidPluginId(entry.definition.pluginId)) {
      const sources = sourcesById.get(entry.definition.pluginId) ?? [];
      sources.push(entry.source);
      sourcesById.set(entry.definition.pluginId, sources);
    }
  }

  for (const entry of entries) {
    const definition = entry.definition;
    if (!isRecord(definition)) {
      report(entry, undefined, { code: "invalid-definition", message: "the bundle's default export must be a plugin definition object" });
      continue;
    }
    if (!isValidPluginId(definition.pluginId)) {
      report(entry, undefined, {
        code: "invalid-plugin-id",
        message: `pluginId ${JSON.stringify(definition.pluginId)} must match ${PLUGIN_ID_PATTERN.source} with at most ${PLUGIN_ID_MAX_LENGTH} characters`,
      });
      continue;
    }
    const pluginId = definition.pluginId;
    const sources = sourcesById.get(pluginId) ?? [];
    if (sources.length > 1) {
      report(entry, pluginId, { code: "duplicate-plugin", message: `plugin ${pluginId} is defined by ${sources.length} bundles: ${sources.join(", ")}` });
      continue;
    }
    const version = checkContractVersion(definition.contractVersion);
    if (!version.ok) {
      report(entry, pluginId, { code: version.code, message: version.message });
      continue;
    }
    if (!Array.isArray(definition.contributions)) {
      report(entry, pluginId, { code: "invalid-definition", message: "contributions must be an array" });
      continue;
    }
    const problems = definition.contributions.flatMap((value: unknown, index: number) => contributionProblems(value, index));
    const points = new Map<string, string[]>();
    for (const value of definition.contributions as unknown[]) {
      if (isRecord(value) && isValidContributionId(value.id)) {
        points.set(value.id, [...(points.get(value.id) ?? []), String(value.point)]);
      }
    }
    for (const [id, declared] of points) {
      if (declared.length > 1) {
        problems.push({ code: "duplicate-contribution", message: `contribution id ${JSON.stringify(id)} is declared ${declared.length} times, at ${declared.join(", ")}`, contributionId: id });
      }
    }
    if (problems.length > 0) {
      for (const problem of problems) report(entry, pluginId, problem);
      continue;
    }
    plugins.push(Object.freeze({ pluginId, source: entry.source, contractVersion: definition.contractVersion as ContractVersion }));
    for (const registered of register(entry, definition)) byPoint.get(registered.point)?.push(registered);
  }

  for (const list of byPoint.values()) {
    list.sort(compareContributions);
    Object.freeze(list);
  }

  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    plugins: Object.freeze(plugins),
    diagnostics: Object.freeze(diagnostics),
    contributions<P extends ExtensionPointId>(point: P): readonly RegisteredContribution<P>[] {
      return (byPoint.get(point) ?? []) as unknown as readonly RegisteredContribution<P>[];
    },
    find<P extends ExtensionPointId>(point: P, pluginId: string, id: string): RegisteredContribution<P> | undefined {
      return (byPoint.get(point) ?? []).find((item) => item.pluginId === pluginId && item.id === id) as unknown as RegisteredContribution<P> | undefined;
    },
    isEmpty(point?: ExtensionPointId): boolean {
      return point === undefined ? [...byPoint.values()].every((list) => list.length === 0) : (byPoint.get(point)?.length ?? 0) === 0;
    },
  });
}
