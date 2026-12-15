// The Kiroshi frontend extension contract. docs/specifications/frontend-extensions.yml
// describes it and this module defines it. The module imports nothing, so a plugin bundle
// that imports it with `import type` depends on no upstream module and no credential.

/** `MAJOR.MINOR`. */
export type ContractVersion = `${number}.${number}`;

/** The contract version this definition and the extension runtime built from it implement. */
export const CONTRACT_VERSION = "1.0" satisfies ContractVersion;

export const EXTENSION_POINTS = [
  "sidebar-widget",
  "sidebar-page",
  "thread-details-widget",
  "right-panel-tab",
  "thread-field",
] as const;
export type ExtensionPointId = (typeof EXTENSION_POINTS)[number];

/** Extension points whose contributions mount a view into a host element. */
export const VIEW_POINTS = [
  "sidebar-widget",
  "sidebar-page",
  "thread-details-widget",
  "right-panel-tab",
] as const;
export type ViewPointId = (typeof VIEW_POINTS)[number];

/** Lowercase letters and digits in runs joined by single `.` or `-`, at most 64 characters. */
export const PLUGIN_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
export const PLUGIN_ID_MAX_LENGTH = 64;
/** A lowercase letter, then lowercase letters and digits in runs joined by single `-`, at most 48 characters. */
export const CONTRIBUTION_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const CONTRIBUTION_ID_MAX_LENGTH = 48;
export const TITLE_MAX_LENGTH = 60;
/** The most contributions one plugin definition can declare. */
export const CONTRIBUTIONS_MAX = 64;
export const ORDER_MIN = -1000;
export const ORDER_MAX = 1000;
export const MOUNT_TIMEOUT_MS = 10_000;
export const REPORTED_MESSAGE_MAX_LENGTH = 200;
export const FIELD_TEXT_MAX_LENGTH = 200;
export const FIELD_CHOICES_MAX = 50;
export const PAGE_ROUTE_PREFIX = "/kiroshi";

// Identity

/** A thread is identified by its environment and its ID together. */
export interface ThreadRef {
  readonly environmentId: string;
  readonly threadId: string;
}

export interface ProjectRef {
  readonly environmentId: string;
  readonly projectId: string;
}

// Scopes

export interface SidebarWidgetScope {
  readonly activeThread: ThreadRef | null;
  readonly activeProject: ProjectRef | null;
}

export interface PageLocation {
  /** Decoded path segments after the page's route, joined by `/`, with no leading or trailing `/`. */
  readonly path: string;
  readonly search: Readonly<Record<string, string>>;
}

export interface SidebarPageScope {
  readonly location: PageLocation;
}

export interface ThreadScope {
  readonly thread: ThreadRef;
  readonly project: ProjectRef | null;
  /** False for a draft that has no server thread yet. */
  readonly isServerThread: boolean;
}

export type ThreadDetailsWidgetScope = ThreadScope;

export interface RightPanelTabScope extends ThreadScope {
  /** False while the panel is collapsed or another tab is selected. */
  readonly visible: boolean;
}

export interface ScopeByPoint {
  readonly "sidebar-widget": SidebarWidgetScope;
  readonly "sidebar-page": SidebarPageScope;
  readonly "thread-details-widget": ThreadDetailsWidgetScope;
  readonly "right-panel-tab": RightPanelTabScope;
}

// Host calls available to a contribution

export interface ContributionHost {
  /** Fails the contribution with `reported` and shows `message` in its place. */
  reportError(message: string): void;
  openThread(thread: ThreadRef): void;
  /** Opens one of the same plugin's sidebar pages. */
  openPage(pageId: string, location?: Partial<PageLocation>): void;
}

export interface NavigateOptions {
  readonly replace?: boolean;
}

export interface SidebarPageHost extends ContributionHost {
  /** Moves within this page's own route. */
  navigate(location: Partial<PageLocation>, options?: NavigateOptions): void;
}

export interface RightPanelTabHost extends ContributionHost {
  close(): void;
}

export interface HostByPoint {
  readonly "sidebar-widget": ContributionHost;
  readonly "sidebar-page": SidebarPageHost;
  readonly "thread-details-widget": ContributionHost;
  readonly "right-panel-tab": RightPanelTabHost;
}

// View contributions

export interface MountContext<P extends ViewPointId> {
  /** An empty element the host creates for this mount and detaches when the instance ends. */
  readonly element: HTMLElement;
  readonly scope: ScopeByPoint[P];
  /** Aborted when the instance is disposed, fails or is suspended. */
  readonly signal: AbortSignal;
  readonly host: HostByPoint[P];
}

/**
 * A callback can be `async`: the host treats a rejection of the promise it returns as it treats a
 * throw, and only reports the error of a callback whose instance has already ended.
 */
export interface ViewInstance<P extends ViewPointId> {
  /** Without `update`, the host disposes the instance and mounts a new one with the new scope. */
  update?(scope: ScopeByPoint[P]): void;
  focus?(): void;
  dispose?(): void;
}

export type MountResult<P extends ViewPointId> =
  | ViewInstance<P>
  | void
  | PromiseLike<ViewInstance<P> | void>;

interface ContributionBase<P extends ExtensionPointId> {
  readonly point: P;
  readonly id: string;
  /** The visible label and accessible name. */
  readonly title: string;
  /** An integer from ORDER_MIN to ORDER_MAX. Defaults to 0. */
  readonly order?: number;
}

export interface ViewContribution<P extends ViewPointId> extends ContributionBase<P> {
  mount(context: MountContext<P>): MountResult<P>;
}

export type SidebarWidgetContribution = ViewContribution<"sidebar-widget">;
export type SidebarPageContribution = ViewContribution<"sidebar-page">;
export type ThreadDetailsWidgetContribution = ViewContribution<"thread-details-widget">;
export type RightPanelTabContribution = ViewContribution<"right-panel-tab">;

// Thread fields

export const FIELD_VALUE_TYPES = ["text", "number", "boolean", "choice"] as const;
export type FieldValueType = (typeof FIELD_VALUE_TYPES)[number];

export const FIELD_CAPABILITIES = ["display", "group", "filter"] as const;
export type FieldCapability = (typeof FIELD_CAPABILITIES)[number];

export interface FieldChoice {
  readonly value: string;
  readonly label: string;
}

/** `null` means the thread has no value. */
export type FieldValue = string | number | boolean | null;

export interface FieldEntry {
  readonly thread: ThreadRef;
  readonly value: FieldValue;
}

export interface FieldSink {
  /** Sets values for listed threads. Entries for threads that are not listed are ignored. */
  set(entries: readonly FieldEntry[]): void;
  /** Fails the field with `reported`. */
  fail(message: string): void;
}

export interface FieldContext {
  readonly threads: readonly ThreadRef[];
  readonly sink: FieldSink;
  /** Aborted when the observation is disposed, fails or is suspended. */
  readonly signal: AbortSignal;
}

/** A callback can be `async`, with the same handling as for `ViewInstance`. */
export interface FieldObserver {
  /** Without `update`, the host disposes the observer and observes the new list. */
  update?(threads: readonly ThreadRef[]): void;
  dispose?(): void;
}

interface FieldContributionBase<T extends FieldValueType> extends ContributionBase<"thread-field"> {
  readonly valueType: T;
  /** One or more distinct capabilities. */
  readonly capabilities: readonly FieldCapability[];
  observe(context: FieldContext): FieldObserver | void | PromiseLike<FieldObserver | void>;
}

export interface TextFieldContribution extends FieldContributionBase<"text"> {}
export interface NumberFieldContribution extends FieldContributionBase<"number"> {}
export interface BooleanFieldContribution extends FieldContributionBase<"boolean"> {}
export interface ChoiceFieldContribution extends FieldContributionBase<"choice"> {
  /** One to FIELD_CHOICES_MAX choices with distinct values, in group order. */
  readonly choices: readonly FieldChoice[];
}

export type ThreadFieldContribution =
  | TextFieldContribution
  | NumberFieldContribution
  | BooleanFieldContribution
  | ChoiceFieldContribution;

export type FieldFilter =
  | { readonly op: "has-value" }
  | { readonly op: "no-value" }
  | { readonly op: "equals"; readonly value: string }
  | { readonly op: "contains"; readonly value: string }
  | { readonly op: "eq" | "lt" | "lte" | "gt" | "gte"; readonly value: number }
  | { readonly op: "is"; readonly value: boolean }
  | { readonly op: "in"; readonly values: readonly string[] };

// Plugin definitions

export type Contribution =
  | SidebarWidgetContribution
  | SidebarPageContribution
  | ThreadDetailsWidgetContribution
  | RightPanelTabContribution
  | ThreadFieldContribution;

export type ContributionOf<P extends ExtensionPointId> = Extract<Contribution, { readonly point: P }>;

/** The default export of a plugin's browser bundle. */
export interface FrontendPluginDefinition {
  /** The plugin ID from the package's `kiroshi` manifest. */
  readonly pluginId: string;
  readonly contractVersion: ContractVersion;
  readonly contributions: readonly Contribution[];
}

// Diagnostics and states

export const DIAGNOSTIC_CODES = [
  "invalid-definition",
  "invalid-plugin-id",
  "invalid-contract-version",
  "incompatible-contract-version",
  "duplicate-plugin",
  "unknown-extension-point",
  "invalid-contribution-id",
  "duplicate-contribution",
  "invalid-contribution",
] as const;
export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export interface Diagnostic {
  readonly code: DiagnosticCode;
  /** The label the loader gave the bundle, such as its package name and version. */
  readonly source: string;
  readonly message: string;
  readonly pluginId?: string;
  readonly contributionId?: string;
  readonly point?: string;
}

export const FAILURE_CODES = [
  "mount-failed",
  "mount-timeout",
  "update-failed",
  "reported",
  "invalid-field-value",
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export const UNAVAILABLE_REASONS = [
  "not-installed",
  "plugin-disabled",
  "signed-out",
  "grant-revoked",
  "server-unreachable",
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

export type ContributionState =
  | { readonly status: "mounting" }
  | { readonly status: "mounted" }
  | { readonly status: "failed"; readonly code: FailureCode; readonly message?: string }
  | { readonly status: "unavailable"; readonly reason: UnavailableReason }
  | { readonly status: "disposed" };

/** What each integration edit declares to the release routine. */
export interface IntegrationDeclaration {
  readonly point: ExtensionPointId;
  readonly contractVersion: ContractVersion;
}
