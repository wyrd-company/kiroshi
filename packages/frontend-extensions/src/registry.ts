// Validates plugin definitions and orders their contributions. A definition with any problem
// registers nothing; every other definition registers normally.
import {
  CHOICE_FIELD_MEMBERS,
  CHOICES_TONES,
  CONTRACT_VERSION,
  CONTRACT_VERSION_PATTERN,
  CONTRIBUTIONS_MAX,
  CONTRIBUTION_ID_MAX_LENGTH,
  CONTRIBUTION_ID_PATTERN,
  EXTENSION_POINTS,
  INLINE_POINTS,
  MENU_POINTS,
  MENU_MEMBERS,
  RIGHT_PANEL_TAB_MEMBERS,
  COMPOSER_BELOW_MEMBERS,
  FIELD_CAPABILITIES,
  FIELD_CHOICES_MAX,
  FIELD_TEXT_MAX_LENGTH,
  FIELD_CHOICE_MEMBERS,
  FIELD_VALUE_TYPES,
  MESSAGE_CHECK_MEMBERS,
  ORDER_MAX,
  ORDER_MIN,
  PLUGIN_ID_MAX_LENGTH,
  PLUGIN_DECLARATION_MEMBERS,
  PLUGIN_ID_PATTERN,
  POINT_ACCESS,
  SETTING_KEY_MAX_LENGTH,
  SETTING_KEY_PATTERN,
  COMPOSER_BUTTON_MEMBERS,
  ICON_MAX_BYTES,
  ICON_PATTERN,
  SETTINGS_MANAGES_MAX,
  SETTINGS_SECTION_MEMBERS,
  SIDEBAR_PAGE_MEMBERS,
  TITLE_MAX_LENGTH,
  VIEW_CONTRIBUTION_MEMBERS,
  VIEW_POINTS,
} from "./contract.ts";
import { codePointLength } from "./internal.ts";
import type {
  ChoicesTone,
  ContractVersion,
  ContributionOf,
  Diagnostic,
  DiagnosticCode,
  ExtensionPointId,
  FieldCapability,
  FieldChoice,
  FieldValueType,
  MenuContribution,
  MenuPoint,
  MessageCheckContribution,
  ThreadFieldContribution,
  ViewContribution,
  ViewPointId,
} from "./contract.ts";

export interface DefinitionEntry {
  /** The package image used when a panel surface supplies none of its own. */
  readonly packageIcon?: string;
  /** A label for the bundle, such as its package name and version, used in diagnostics. */
  readonly source: string;
  /** The bundle's default export. */
  readonly definition: unknown;
  /** The plugin's declared uses (the union of both access lists for a 0.6 package). Never read stored personal grants. */
  readonly granted?: readonly string[];
  /** The sign-in that supplied this definition. Absent for standalone fixtures. */
  readonly signInSignal?: AbortSignal;
}

interface RegisteredBase<P extends ExtensionPointId> {
  readonly signInSignal?: AbortSignal;
  readonly point: P;
  readonly pluginId: string;
  readonly id: string;
  /** `<pluginId>/<id>`. */
  readonly qualifiedId: string;
  readonly startsHidden?: boolean;
  readonly icon?: string;
  readonly title: string;
  readonly order: number;
  readonly source: string;
  /**
   * The plugin's own object: the receiver (`this`) of its validated callbacks. Read metadata and
   * callbacks from this record, not from the object, whose members can change after registration.
   */
  readonly contribution: ContributionOf<P>;
}

export interface RegisteredView<P extends ViewPointId> extends RegisteredBase<P> {
  /** The `mount` the registry validated. Call it with `contribution` as `this`. */
  readonly mount: ViewContribution<P>["mount"];
  /** For `settings-section`, setting keys the section renders itself (frozen, empty when omitted). */
  readonly manages?: readonly string[];
}

export interface RegisteredMenu<P extends MenuPoint> extends RegisteredBase<P> {
  readonly items: MenuContribution<P>["items"];
}

export interface RegisteredMessageCheck extends RegisteredView<"message-check"> {
  /** The `check` the registry validated. Call it with `contribution` as `this`. */
  readonly check: MessageCheckContribution["check"];
  readonly progress: string;
  readonly tone: ChoicesTone;
}

export interface RegisteredField extends RegisteredBase<"thread-field"> {
  /** The `observe` the registry validated. Call it with `contribution` as `this`. */
  readonly observe: ThreadFieldContribution["observe"];
  /** How the filter menu shows the field. A field written before 1.3 has none of the three. */
  readonly icon?: string;
  readonly singular?: string;
  readonly plural?: string;
  readonly valueType: FieldValueType;
  readonly capabilities: readonly FieldCapability[];
  /** The declared choices, present when `valueType` is `choice`. `hostThreadField` keeps the current ones. */
  readonly choices: readonly FieldChoice[] | null;
}

type RegisteredPlacement<P> = P extends "composer-below"
  ? Pick<ContributionOf<"composer-below">, "side">
  : P extends "right-panel-tab"
    ? Pick<ContributionOf<"right-panel-tab">, "letter">
    : P extends "sidebar-page"
      ? Pick<ContributionOf<"sidebar-page">, "observeDot">
      : unknown;

export type RegisteredContribution<P extends ExtensionPointId> = P extends "thread-field"
  ? RegisteredField
  : P extends "message-check"
    ? RegisteredMessageCheck
    : P extends MenuPoint
      ? RegisteredMenu<P>
      : P extends ViewPointId
        ? RegisteredView<P> & RegisteredPlacement<P>
        : never;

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

/** Extension points a later minor version than 1.0 added, and that version. */
const POINT_VERSIONS: Partial<Record<ExtensionPointId, ContractVersion>> = {
  "settings-section": "1.1", "composer-button": "1.2", "message-check": "1.3",
  ...Object.fromEntries([...INLINE_POINTS, ...MENU_POINTS].map((point) => [point, "1.4"])),
  "thread-hover-widget": "1.5", "link-menu": "1.5",
};

/** The members that say how a page or a field is shown, and the version that added and requires them. */
const APPEARANCE_VERSION: ContractVersion = "1.3";
const APPEARANCE_MEMBERS: Partial<Record<ExtensionPointId, readonly ("icon" | "singular" | "plural")[]>> = {
  "sidebar-page": ["icon"],
  "thread-field": ["icon", "singular", "plural"],
};

/** True when `declared`, a version the runtime accepts, is older than `since`. */
function predates(declared: unknown, since: ContractVersion): boolean {
  const minor = (version: unknown): number => parseVersion(String(version))?.[1] ?? 0;
  return minor(declared) < minor(since);
}

/** The version `point` needs when `declared`, a version the runtime accepts, predates it. */
function laterVersionOf(point: ExtensionPointId, declared: unknown): ContractVersion | undefined {
  const since = POINT_VERSIONS[point];
  return since !== undefined && predates(declared, since) ? since : undefined;
}

function parseVersion(version: string): readonly [number, number] | null {
  const match = CONTRACT_VERSION_PATTERN.exec(version);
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
      message: `contract version ${describeValue(declared)} is not MAJOR.MINOR`,
    };
  }
  const [major, minor] = parsed;
  if (major !== RUNTIME_MAJOR || minor > RUNTIME_MINOR) {
    return {
      ok: false,
      code: "incompatible-contract-version",
      message: `contract version ${declared as string} is not supported by runtime ${CONTRACT_VERSION}`,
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
  let point: unknown;
  let contractVersion: unknown;
  try {
    const source = typeof declaration === "object" && declaration !== null ? (declaration as Record<string, unknown>) : {};
    point = source.point;
    contractVersion = source.contractVersion;
  } catch (error) {
    return { ok: false, code: "unknown-extension-point", message: `reading the declaration threw ${describeError(error)}` };
  }
  if (!isPoint(point)) {
    return {
      ok: false,
      code: "unknown-extension-point",
      message: `extension point ${describeValue(point)} is not one of ${EXTENSION_POINTS.join(", ")}`,
    };
  }
  const version = checkContractVersion(contractVersion);
  if (version.ok === false) return { ok: false, code: version.code, message: `${point}: ${version.message}` };
  if (point === "sidebar-widget" && !predates(contractVersion, "1.4")) {
    return { ok: false, code: "unknown-extension-point", message: "sidebar-widget retired in 1.4" };
  }
  const since = laterVersionOf(point, contractVersion);
  return since === undefined ? version : { ok: false, code: "unknown-extension-point", message: `extension point ${point} needs contract version ${since}` };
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
  if (codePointLength(value) > TITLE_MAX_LENGTH) return `must be at most ${TITLE_MAX_LENGTH} characters`;
  if (CONTROL_CHARACTER.test(value)) return "must not contain control characters";
  return null;
}

const ICON_PROBLEM = `icon must be a standalone, well-formed <svg> image with its xmlns, at most ${ICON_MAX_BYTES} bytes in UTF-8`;

function isSvgIcon(value: unknown): value is string {
  if (typeof value !== "string" || /\p{Surrogate}/u.test(value) || new TextEncoder().encode(value).length > ICON_MAX_BYTES || !ICON_PATTERN.test(value)) return false;
  // A browser draws nothing for an image it cannot parse. Outside a browser there is no parser to ask, and nothing is drawn.
  if (typeof DOMParser === "undefined") return true;
  const parsed = new DOMParser().parseFromString(value, "image/svg+xml");
  const { localName, namespaceURI } = parsed.documentElement;
  return localName === "svg" && namespaceURI === "http://www.w3.org/2000/svg" && parsed.querySelector("parsererror") === null;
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

/** A safe description of any value for a diagnostic message. It never throws. */
export function describeValue(value: unknown): string {
  switch (typeof value) {
    case "bigint":
      return `${value}n`;
    case "symbol":
      return "a symbol";
    case "function":
      return "a function";
    case "undefined":
      return "undefined";
    default:
      try {
        return JSON.stringify(value) ?? "an unserializable value";
      } catch {
        return "an unserializable value";
      }
  }
}

function describeError(error: unknown): string {
  try {
    if (error instanceof Error) return `${error.name}: ${error.message}`;
  } catch {
    // A hostile error object falls through to the generic description.
  }
  return describeValue(error);
}

/** A plain copy of what a definition declared. Each property is read once, inside the registry's error handling. */
interface ContributionSnapshot {
  readonly isObject: boolean;
  readonly object: object | undefined;
  readonly point: unknown;
  readonly id: unknown;
  readonly title: unknown;
  readonly order: unknown;
  readonly valueType: unknown;
  readonly capabilities: unknown;
  readonly choices: unknown;
  readonly manages: unknown;
  readonly icon: unknown;
  readonly side: unknown;
  readonly letter: unknown;
  readonly startsHidden: unknown;
  readonly items: unknown;
  readonly singular: unknown;
  readonly plural: unknown;
  readonly progress: unknown;
  readonly tone: unknown;
  readonly check: unknown;
  readonly mount: unknown;
  readonly observeDot?: unknown;
  readonly observe: unknown;
  /** Own enumerable members whose values are not functions: the members of its declaration. */
  readonly dataMembers: readonly string[];
}

/** A definition's identity and version, read before anything else in it. */
interface IdentitySnapshot {
  readonly definition: Record<string, unknown>;
  readonly pluginId: unknown;
  readonly contractVersion: unknown;
}

interface ContributionsSnapshot {
  /** Own enumerable members of the definition that are neither functions nor declaration members. */
  readonly unknownMembers: readonly string[];
  /** Null when `contributions` is not an array, or lists more than CONTRIBUTIONS_MAX. */
  readonly contributions: readonly ContributionSnapshot[] | null;
  readonly contributionCount: number;
}

/** Copies an array element by element with a bounded length. Holes become undefined. */
function copyArray(value: unknown, max: number): unknown[] | "not-array" | "too-long" {
  if (!Array.isArray(value)) return "not-array";
  const length = value.length;
  if (length > max) return "too-long";
  const copy: unknown[] = [];
  for (let index = 0; index < length; index += 1) copy.push(value[index]);
  return copy;
}

type ChoiceSnapshot = { readonly isObject: boolean; readonly value?: unknown; readonly label?: unknown; readonly members?: readonly string[] };

/** A copy of a list of choices, or what says that it is not one. Each member is read once. */
function snapshotChoices(value: unknown): readonly ChoiceSnapshot[] | "not-array" | "too-long" {
  const copy = copyArray(value, FIELD_CHOICES_MAX);
  return typeof copy === "string"
    ? copy
    : copy.map((choice) =>
        isRecord(choice)
          ? { isObject: true, value: choice.value, label: choice.label, members: Object.keys(choice) }
          : { isObject: false },
      );
}

function choicesProblem(choices: unknown): string | null {
  if (!Array.isArray(choices) || choices.length === 0) return `choices must list 1 to ${FIELD_CHOICES_MAX} choices`;
  const seen = new Set<string>();
  for (const choice of choices as readonly ChoiceSnapshot[]) {
    if (!choice.isObject || typeof choice.value !== "string" || choice.value.length === 0 || codePointLength(choice.value) > FIELD_TEXT_MAX_LENGTH) {
      return `each choice value must be a string of 1 to ${FIELD_TEXT_MAX_LENGTH} characters`;
    }
    const label = titleProblem(choice.label);
    if (label !== null) return `choice ${describeValue(choice.value)} label ${label}`;
    if (seen.has(choice.value)) return `choice value ${describeValue(choice.value)} repeats`;
    const unknown = (choice.members ?? []).find((member) => !(FIELD_CHOICE_MEMBERS as readonly string[]).includes(member));
    if (unknown !== undefined) return `choice ${describeValue(choice.value)} has unknown member ${describeValue(unknown)}`;
    seen.add(choice.value);
  }
  return null;
}

function freezeChoices(choices: readonly ChoiceSnapshot[]): readonly FieldChoice[] {
  return Object.freeze(choices.map((choice) => Object.freeze({ value: choice.value as string, label: choice.label as string })));
}

/** A frozen copy of choices that follow the rules of a declaration, or null for any others. */
export function readFieldChoices(value: unknown): readonly FieldChoice[] | null {
  const choices = snapshotChoices(value);
  return typeof choices === "string" || choicesProblem(choices) !== null ? null : freezeChoices(choices);
}

function snapshotContribution(value: unknown, dots: boolean): ContributionSnapshot {
  if (!isRecord(value)) {
    return { isObject: false, object: undefined, point: undefined, id: undefined, title: undefined, order: undefined, valueType: undefined, capabilities: undefined, choices: undefined, manages: undefined, icon: undefined, side: undefined, letter: undefined, startsHidden: undefined, items: undefined, singular: undefined, plural: undefined, progress: undefined, tone: undefined, check: undefined, mount: undefined, observe: undefined, dataMembers: [] };
  }
  // Each member is read once. Validation and registration use only these values.
  const read: Record<string, unknown> = {
    point: value.point,
    id: value.id,
    title: value.title,
    order: value.order,
    valueType: value.valueType,
    capabilities: value.capabilities,
    choices: value.choices,
    manages: value.manages,
    icon: value.icon,
    side: value.side,
    letter: value.letter,
    startsHidden: value.startsHidden,
    items: value.items,
    singular: value.singular,
    plural: value.plural,
    progress: value.progress,
    tone: value.tone,
    check: value.check,
    mount: value.mount,
    observe: value.observe,
  };
  if (dots && read.point === "sidebar-page") read.observeDot = value.observeDot;
  const dataMembers: string[] = [];
  for (const key of Object.keys(value)) {
    const member = Object.hasOwn(read, key) ? read[key] : value[key];
    if (typeof member !== "function") dataMembers.push(key);
  }
  const capabilities = copyArray(read.capabilities, FIELD_CAPABILITIES.length);
  const managesRaw = read.manages;
  const managesCopy = managesRaw === undefined ? undefined : copyArray(managesRaw, SETTINGS_MANAGES_MAX);
  return {
    isObject: true,
    object: value,
    point: read.point,
    id: read.id,
    title: read.title,
    order: read.order,
    valueType: read.valueType,
    capabilities: capabilities === "not-array" ? read.capabilities : capabilities,
    choices: read.choices === undefined ? undefined : snapshotChoices(read.choices),
    manages: managesCopy === undefined ? undefined : managesCopy === "not-array" ? managesRaw : managesCopy,
    icon: read.icon,
    side: read.side,
    letter: read.letter,
    startsHidden: read.startsHidden,
    items: read.items,
    singular: read.singular,
    plural: read.plural,
    progress: read.progress,
    tone: read.tone,
    check: read.check,
    mount: read.mount,
    observe: read.observe,
    observeDot: read.observeDot,
    dataMembers,
  };
}

function snapshotIdentity(definition: Record<string, unknown>): IdentitySnapshot {
  return { definition, pluginId: definition.pluginId, contractVersion: definition.contractVersion };
}

/** Read only for a definition whose identity and version were accepted. */
function snapshotContributions(definition: Record<string, unknown>, dots: boolean): ContributionsSnapshot {
  const contributions = copyArray(definition.contributions, CONTRIBUTIONS_MAX);
  const unknownMembers = Object.keys(definition).filter(
    (key) => !(PLUGIN_DECLARATION_MEMBERS as readonly string[]).includes(key) && typeof definition[key] !== "function",
  );
  return {
    unknownMembers,
    contributions: typeof contributions === "string" ? null : contributions.map((value) => snapshotContribution(value, dots)),
    contributionCount: contributions === "too-long" ? Number.POSITIVE_INFINITY : typeof contributions === "string" ? -1 : contributions.length,
  };
}

function fieldProblems(value: ContributionSnapshot): string[] {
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
    const problem = choicesProblem(value.choices);
    if (problem !== null) problems.push(problem);
  } else if (value.choices !== undefined) {
    problems.push("choices is only allowed when valueType is choice");
  }
  if (typeof value.observe !== "function") problems.push("observe must be a function");
  return problems;
}

function declarationMembers(point: ExtensionPointId): readonly string[] {
  switch (point) {
    case "thread-field": return [...CHOICE_FIELD_MEMBERS, "observe"];
    case "settings-section": return [...SETTINGS_SECTION_MEMBERS, "mount"];
    case "composer-button":
    case "cite-button": return [...COMPOSER_BUTTON_MEMBERS, "mount"];
    case "sidebar-page": return [...SIDEBAR_PAGE_MEMBERS, "mount"];
    case "message-check": return [...MESSAGE_CHECK_MEMBERS, "mount", "check"];
    case "composer-below": return [...COMPOSER_BELOW_MEMBERS, "mount"];
    case "right-panel-tab": return [...RIGHT_PANEL_TAB_MEMBERS, "mount"];
    case "thread-menu":
    case "group-menu":
    case "link-menu": return [...MENU_MEMBERS, "items"];
    default: return [...VIEW_CONTRIBUTION_MEMBERS, "mount"];
  }
}

function contributionProblems(value: ContributionSnapshot, index: number, contractVersion: unknown): Problem[] {
  if (!value.isObject) {
    return [{ code: "invalid-contribution", message: `contribution ${index} must be an object` }];
  }
  const id = typeof value.id === "string" ? value.id : undefined;
  const where = { ...(id === undefined ? {} : { contributionId: id }), ...(typeof value.point === "string" ? { point: value.point } : {}) };
  const label = id === undefined ? `contribution ${index}` : `contribution ${describeValue(id)}`;
  if (!isPoint(value.point)) {
    return [{ code: "unknown-extension-point", message: `${label} names unknown extension point ${describeValue(value.point)}`, ...where }];
  }
  const since = laterVersionOf(value.point, contractVersion);
  if (since !== undefined) {
    return [{ code: "unknown-extension-point", message: `${label} names extension point ${value.point}, which needs contractVersion ${since}`, ...where }];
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
  if (value.startsHidden !== undefined) {
    if (predates(contractVersion, "1.4")) invalid("startsHidden needs contractVersion 1.4");
    if (typeof value.startsHidden !== "boolean") invalid("startsHidden must be a boolean");
  }
  if (value.observeDot !== undefined && typeof value.observeDot !== "function") invalid("observeDot must be a function");
  if (value.point === "sidebar-widget" && !predates(contractVersion, "1.4")) invalid("sidebar-widget retired in 1.4");
  if (isViewPoint(value.point)) {
    if (typeof value.mount !== "function") invalid("mount must be a function");
    if (value.point === "settings-section" && value.manages !== undefined) {
      const manages = value.manages;
      if (
        !Array.isArray(manages) ||
        manages.length > SETTINGS_MANAGES_MAX ||
        new Set(manages).size !== manages.length ||
        manages.some((key) => typeof key !== "string" || key.length > SETTING_KEY_MAX_LENGTH || !SETTING_KEY_PATTERN.test(key))
      ) {
        invalid(`manages must list at most ${SETTINGS_MANAGES_MAX} distinct valid setting keys`);
      }
    }
    if ((value.point === "composer-button" || value.point === "cite-button") && !isSvgIcon(value.icon)) invalid(ICON_PROBLEM);
    if (value.point === "composer-below" && value.side !== "left" && value.side !== "right") invalid("side must be left or right");
    if (value.point === "right-panel-tab") {
      if ((value.icon !== undefined || value.letter !== undefined) && predates(contractVersion, "1.4")) invalid("icon and letter need contractVersion 1.4");
      if (value.icon !== undefined && !isSvgIcon(value.icon)) invalid(ICON_PROBLEM);
      if (value.letter !== undefined && (typeof value.letter !== "string" || !/^[A-Za-z]$/u.test(value.letter))) invalid("letter must be a single ASCII letter");
    }
    if (value.point === "message-check") {
      if (typeof value.check !== "function") invalid("check must be a function");
      const progress = titleProblem(value.progress);
      if (progress !== null) invalid(`progress ${progress}`);
      if (value.tone !== undefined && !(CHOICES_TONES as readonly unknown[]).includes(value.tone)) invalid(`tone must be one of ${CHOICES_TONES.join(", ")}`);
    }
  } else if (value.point === "thread-field") {
    for (const problem of fieldProblems(value)) invalid(problem);
  } else {
    if (typeof value.items !== "function") invalid("items must be a function");
  }
  for (const member of APPEARANCE_MEMBERS[value.point] ?? []) {
    if (predates(contractVersion, APPEARANCE_VERSION)) {
      if (value[member] !== undefined) invalid(`${member} needs contractVersion ${APPEARANCE_VERSION}`);
    } else if (member === "icon") {
      if (!isSvgIcon(value.icon)) invalid(ICON_PROBLEM);
    } else {
      const problem = titleProblem(value[member]);
      if (problem !== null) invalid(`${member} ${problem}`);
    }
  }
  // A definition is its declaration plus functions: any other data member is one the schema does
  // not define. A non-function `mount` or `observe` and a misplaced `choices` have their own diagnostics.
  const members = declarationMembers(value.point);
  for (const member of value.dataMembers) {
    if (members.includes(member) || (member === "observeDot" && value.point === "sidebar-page" && !predates(contractVersion, "1.4"))) continue;
    invalid(`has unknown member ${describeValue(member)}`);
  }
  return problems;
}

function register({ source, packageIcon, signInSignal }: DefinitionEntry, pluginId: string, contributions: readonly ContributionSnapshot[]): RegisteredContribution<ExtensionPointId>[] {
  return contributions.map((value) => {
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
      ...(signInSignal && { signInSignal }),
      contribution: value.object,
      ...(value.startsHidden === undefined ? {} : { startsHidden: value.startsHidden }),
    };
    if (point === "message-check") {
      return Object.freeze({ ...base, mount: value.mount, check: value.check, progress: value.progress, tone: value.tone ?? "neutral" }) as unknown as RegisteredContribution<ExtensionPointId>;
    }
    if ((MENU_POINTS as readonly string[]).includes(point)) {
      return Object.freeze({ ...base, items: value.items }) as unknown as RegisteredContribution<ExtensionPointId>;
    }
    if (point !== "thread-field") {
      const icon = value.icon ?? (point === "right-panel-tab" && isSvgIcon(packageIcon) ? packageIcon : undefined);
      const manages = point === "settings-section" ? Object.freeze(Array.isArray(value.manages) ? [...(value.manages as readonly string[])] : []) : undefined;
      return Object.freeze({
        ...base, mount: value.mount,
        ...(typeof value.observeDot === "function" ? { observeDot: value.observeDot } : {}),
        ...(manages === undefined ? {} : { manages }),
        ...(icon === undefined ? {} : { icon }),
        ...(point === "composer-below" ? { side: value.side } : {}),
        ...(point === "right-panel-tab" && value.letter !== undefined ? { letter: value.letter } : {}),
      }) as unknown as RegisteredContribution<ExtensionPointId>;
    }
    const choices = Array.isArray(value.choices) ? freezeChoices(value.choices as readonly ChoiceSnapshot[]) : null;
    return Object.freeze({
      ...base,
      ...(value.icon === undefined ? {} : { icon: value.icon, singular: value.singular, plural: value.plural }),
      observe: value.observe,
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

  const readFailure = (error: unknown): Problem => ({ code: "invalid-definition", message: `reading the definition threw ${describeError(error)}` });

  // Read every definition's identity and version once, inside error handling, before validating
  // any of them. Contributions are read later, and only for an accepted identity and version.
  const snapshots = entries.map((entry): IdentitySnapshot | Problem => {
    try {
      const definition = entry.definition;
      if (!isRecord(definition)) {
        return { code: "invalid-definition", message: "the bundle's default export must be a plugin definition object" };
      }
      return snapshotIdentity(definition);
    } catch (error) {
      return readFailure(error);
    }
  });

  const sourcesById = new Map<string, string[]>();
  entries.forEach((entry, index) => {
    const snapshot = snapshots[index];
    if (snapshot !== undefined && "pluginId" in snapshot && isValidPluginId(snapshot.pluginId)) {
      sourcesById.set(snapshot.pluginId, [...(sourcesById.get(snapshot.pluginId) ?? []), entry.source]);
    }
  });

  entries.forEach((entry, index) => {
    const snapshot = snapshots[index];
    if (snapshot === undefined) return;
    if (!("pluginId" in snapshot)) {
      report(entry, undefined, snapshot);
      return;
    }
    if (!isValidPluginId(snapshot.pluginId)) {
      report(entry, undefined, {
        code: "invalid-plugin-id",
        message: `pluginId ${describeValue(snapshot.pluginId)} must match ${PLUGIN_ID_PATTERN.source} with at most ${PLUGIN_ID_MAX_LENGTH} characters`,
      });
      return;
    }
    const pluginId = snapshot.pluginId;
    const sources = sourcesById.get(pluginId) ?? [];
    if (sources.length > 1) {
      report(entry, pluginId, { code: "duplicate-plugin", message: `plugin ${pluginId} is defined by ${sources.length} bundles: ${sources.join(", ")}` });
      return;
    }
    const version = checkContractVersion(snapshot.contractVersion);
    if (version.ok === false) {
      report(entry, pluginId, { code: version.code, message: version.message });
      return;
    }
    let read: ContributionsSnapshot;
    try {
      read = snapshotContributions(snapshot.definition, !predates(snapshot.contractVersion, "1.4"));
    } catch (error) {
      report(entry, pluginId, readFailure(error));
      return;
    }
    const contributions = read.contributions;
    if (contributions === null) {
      report(entry, pluginId, {
        code: "invalid-definition",
        message: read.contributionCount === -1 ? "contributions must be an array" : `contributions must list at most ${CONTRIBUTIONS_MAX} contributions`,
      });
      return;
    }
    const problems = contributions.flatMap((value, position) => contributionProblems(value, position, snapshot.contractVersion));
    for (const member of read.unknownMembers) {
      problems.unshift({ code: "invalid-definition", message: `the definition has unknown member ${describeValue(member)}` });
    }
    const points = new Map<string, string[]>();
    for (const value of contributions) {
      if (value.isObject && isValidContributionId(value.id)) {
        // Only a validated point is formatted as is; any other value is described safely.
        points.set(value.id, [...(points.get(value.id) ?? []), isPoint(value.point) ? value.point : describeValue(value.point)]);
      }
    }
    for (const [id, declared] of points) {
      if (declared.length > 1) {
        problems.push({ code: "duplicate-contribution", message: `contribution id ${describeValue(id)} is declared ${declared.length} times, at ${declared.join(", ")}`, contributionId: id });
      }
    }
    if (problems.length > 0) {
      for (const problem of problems) report(entry, pluginId, problem);
      return;
    }
    plugins.push(Object.freeze({ pluginId, source: entry.source, contractVersion: snapshot.contractVersion as ContractVersion }));
    for (const registered of register(entry, pluginId, contributions)) {
      const access = POINT_ACCESS[registered.point];
      if (access === undefined || entry.granted?.includes(access)) byPoint.get(registered.point)?.push(registered);
    }
  });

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
