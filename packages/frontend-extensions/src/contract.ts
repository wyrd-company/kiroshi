// The Kiroshi frontend extension contract, as one TypeScript module. docs/specifications/frontend-extensions.yml
// specifies it. Its data types and limits come from the JSON Schema beside that specification, through
// the generated module this file re-exports. This file adds the callable members the schema cannot
// define. It imports nothing outside src/, so a plugin bundle that imports it with `import type`
// depends on no upstream module and no credential.
import type {
  ActiveTarget,
  BooleanFieldDeclaration,
  CheckedMessage,
  ChoiceFieldDeclaration,
  ComposerBelowDeclaration,
  ComposerButtonDeclaration,
  ComposerButtonScope,
  ContractVersion,
  DataOf,
  ExtensionPointId,
  FieldChoice,
  FieldEntry,
  GroupMenuScope,
  Identifier,
  LinkMenuScope,
  T3CodeId,
  MenuDeclaration,
  MenuItemLabel,
  MenuPoint,
  MessageActionScope,
  MessageCheckDeclaration,
  MessageCheckScope,
  MessageVerdict,
  NumberFieldDeclaration,
  PageLocation,
  PluginDeclaration,
  ProjectRef,
  RightPanelTabDeclaration,
  RightPanelTabScope,
  SettingsSectionDeclaration,
  SettingsSectionScope,
  SettingsSnapshot,
  SidebarPageDeclaration,
  SidebarPageScope,
  SidebarWidgetScope,
  TextFieldDeclaration,
  ThreadDetailsWidgetScope,
  ThreadRef,
  ThreadScope,
  ViewContributionDeclaration,
  ViewPointId,
} from "./schema.generated.ts";

import { EXTENSION_POINTS_THROUGH_13, INLINE_POINTS, MENU_POINTS, VIEW_POINTS_THROUGH_13 } from "./schema.generated.ts";
export * from "./schema.generated.ts";

export const EXTENSION_POINTS = [...EXTENSION_POINTS_THROUGH_13, ...INLINE_POINTS, ...MENU_POINTS] as const;
export const VIEW_POINTS = [...VIEW_POINTS_THROUGH_13, ...INLINE_POINTS] as const;

/** The contract version the current extension runtime implements. */
export const CONTRACT_VERSION = "1.5" satisfies ContractVersion;

/** How long the pointer rests on a thread before `afterRest` lets a hover widget ask its backend. */
export const HOVER_REST_MS = 150;

/** How long an asynchronous mount or observe may take to settle. */
export const MOUNT_TIMEOUT_MS = 10_000;
/** How long the checks of a message may take together. Then the message is sent. */
export const MESSAGE_CHECK_TIMEOUT_MS = 2_000;
export const PAGE_ROUTE_PREFIX = "/kiroshi";

/** The access a contribution at a point needs. Without it the registry leaves the contribution out. */
export const POINT_ACCESS: Partial<Record<ExtensionPointId, string>> = { "message-check": "message.check" };

export interface ScopeByPoint {
  readonly "sidebar-widget": SidebarWidgetScope;
  readonly "sidebar-page": SidebarPageScope;
  readonly "thread-details-widget": ThreadDetailsWidgetScope;
  readonly "right-panel-tab": RightPanelTabScope;
  readonly "settings-section": SettingsSectionScope;
  readonly "composer-button": ComposerButtonScope;
  readonly "message-action": MessageActionScope;
  readonly "composer-below": ThreadScope;
  readonly "thread-header": ThreadScope;
  readonly "composer-above": ThreadScope;
  readonly "cite-button": ThreadScope;
  readonly "thread-hover-widget": ThreadScope;
  readonly "thread-menu": ThreadScope;
  readonly "group-menu": GroupMenuScope;
  readonly "link-menu": LinkMenuScope;
  readonly "message-check": MessageCheckScope;
}

// Host calls available to a contribution

/** Target for a live plugin operation call: the Controller or a paired T3 Code server. */
export type OperationTarget =
  | { readonly kind: "controller" }
  | { readonly kind: "server"; readonly environmentId: T3CodeId };

export interface OperationCallOptions {
  readonly target: OperationTarget;
  readonly input: unknown;
  /** The active thread when an operation needs thread context. */
  readonly thread?: ThreadRef;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

export interface OperationCallResult<Result = unknown> {
  readonly callId: Identifier;
  readonly result: Result;
}

export interface InsertComposerTextOptions {
  /** The thread the text is meant for. The host refuses when the composer now shows another one. */
  readonly thread?: ThreadRef;
}

export type InsertComposerTextRefusal =
  /** No composer is in reach, as on a sidebar page or while a panel, sheet or dialog covers it. */
  | "no-composer"
  /** The composer shows a thread other than `options.thread`. */
  | "other-thread"
  /** The composer takes no text now, as during dictation. */
  | "not-accepting"
  | "empty-text"
  /** The contribution was no longer mounted. */
  | "disposed";

export type InsertComposerTextResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: InsertComposerTextRefusal };

export interface ReadComposerTextOptions {
  /** The thread the text is expected from. The host refuses when the composer now shows another one. */
  readonly thread?: ThreadRef;
}

export type ReadComposerTextResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: Extract<InsertComposerTextRefusal, "no-composer" | "other-thread" | "disposed"> };

export interface OpenPanelTabOptions {
  /** The thread whose right panel gets the tab. */
  readonly thread: ThreadRef;
}

export interface OpenFileOptions {
  /** The thread whose workspace holds the file and whose right panel shows it. */
  readonly thread: ThreadRef;
  /** The line to show, from 1. */
  readonly line?: number;
}

/** Plain text. The host shortens a title over 200 characters and a description over 1,000. */
export interface HostNotification {
  /** `info` by default. */
  readonly type?: "info" | "success" | "warning" | "error";
  readonly title: string;
  readonly description?: string;
}

export interface StartThreadOptions {
  /** Text for the new message. The user sends it, edits it or leaves it. */
  readonly prompt?: string;
}

export type StartThreadResult =
  | {
      readonly ok: true;
      /** The draft's thread. It exists on the server once the user sends the message. */
      readonly thread: ThreadRef;
      /** False when there was no prompt, or when the draft holds the user's own text instead. */
      readonly promptUsed: boolean;
    }
  | {
      readonly ok: false;
      readonly reason:
        /** T3 Code has no open project with that reference. */
        | "unknown-project"
        | "failed"
        /** The contribution was no longer mounted. */
        | "disposed";
    };

/** Submenus contain actions only. An entry can never be both an action and a submenu. */
export interface MenuAction extends MenuItemLabel {
  readonly run: () => void | PromiseLike<void>;
  readonly items?: never;
}

export type MenuItem = MenuAction | (MenuItemLabel & { readonly items: readonly MenuAction[]; readonly run?: never });

/**
 * An action takes the place of the value. Supply details for a disclosure the part manages. `href` makes
 * the row a link to an http or https address. With any other address the row is plain text.
 */
export type RowOptions = {
  readonly icon?: string;
  readonly label?: string;
  /** The label's tooltip in place of its own text, and the row's description for assistive technology. */
  readonly title?: string;
  readonly tone?: "warning" | "error";
} & (
  | { readonly value?: string; readonly action?: never }
  | { readonly action: HTMLButtonElement; readonly value?: never }
) & (
  | { readonly details: HTMLElement; readonly expanded?: boolean; readonly activate?: never; readonly menu?: never; readonly href?: never }
  | { readonly details?: never; readonly activate?: () => void; readonly expanded?: never; readonly menu?: never; readonly href?: never }
  | { readonly details?: never; readonly activate: () => void; readonly expanded: boolean; readonly menu?: never; readonly href?: never }
  | { readonly details?: never; readonly activate: () => void; readonly menu: true; readonly expanded?: never; readonly href?: never }
  | { readonly href: string; readonly details?: never; readonly activate?: never; readonly expanded?: never; readonly menu?: never }
);

export interface ButtonOptions {
  readonly label: string;
  /** Without it the button submits the form it stands in. */
  readonly activate?: () => void;
  /** `main` for the one action a form is about, `quiet` for one that should not draw the eye. `normal` by default. */
  readonly weight?: "main" | "normal" | "quiet";
}

export interface TextFieldOptions {
  readonly label: string;
  /** What to know before typing. It stands below the field. */
  readonly hint?: string;
  readonly value?: string;
}

export interface TextField {
  /** The label, the input and what stands below it. Mount this. */
  readonly element: HTMLElement;
  /** The input itself, for its value, its events, its focus and its attributes, such as `placeholder` or `inputMode`. */
  readonly input: HTMLInputElement;
  /** Says at the field what is wrong with it. An empty message takes the complaint away. */
  setError(message: string): void;
}

/** One line of text in the thread's hover popup. */
export interface HoverRowOptions {
  readonly icon?: string;
  readonly label: string;
  readonly value?: string;
  readonly tone?: "warning" | "error";
}

/** Optional DOM helpers since 1.4. The plugin decides what to mount. */
export interface ViewParts {
  row(options?: RowOptions): HTMLElement;
  iconButton(title: string, icon: string, activate: () => void): HTMLButtonElement;
  button(options: ButtonOptions): HTMLButtonElement;
  textField(options: TextFieldOptions): TextField;
  menu(anchor: HTMLElement, items: readonly MenuItem[]): () => void;
  popup(anchor: HTMLElement, content: HTMLElement): () => void;
  /** A line like T3 Code's own in the hover popup of a thread. It shows text and holds no control. Since 1.5. */
  hoverRow?(options: HoverRowOptions): HTMLElement;
}

export interface SignInContext {
  /** Since 1.4. Compare the signal by identity. It aborts when this sign-in ends, independently of any view. */
  readonly signInSignal?: AbortSignal;
}

export interface DataSignal {
  /**
   * Since 1.4. Calls `listener` when this plugin's data of a thread, the team or the person may have
   * changed: somebody wrote it, in any window, or an agent, a job or a trigger did, or the connection was
   * away. It says nothing of what changed, so read again. Your own writes are heard too. Returns a function
   * that stops it, and it stops by itself with this view or observation.
   */
  onDataChange?(of: DataOf, listener: () => void): () => void;
}

export interface ContributionHost extends SignInContext, DataSignal {
  readonly parts?: ViewParts;
  /**
   * Opens an http or https address where T3 Code opens a link that the person clicks. Call it only for
   * a user's action. Any other address is refused. Since 1.4.
   */
  openLink?(url: string): void;
  /** Fails the contribution with `reported` and shows `message` in its place. */
  reportError(message: string): void;
  openThread(thread: ThreadRef): void;
  /** Opens one of the same plugin's sidebar pages. */
  openPage(pageId: string, location?: Partial<PageLocation>): void;
  /** Opens this plugin's page in `Settings → Plugins`. */
  openSettings?(): void;
  /** Calls a published Kiroshi plugin operation through the host runtime. */
  callOperation?<Result = unknown>(operation: string, options: OperationCallOptions): Promise<OperationCallResult<Result>>;
  /** Returns the targets where this contribution's plugin is currently active. */
  activeTargets?(): readonly ActiveTarget[];
  /** Subscribes to live changes in the targets where this plugin is active. */
  onActiveTargetsChange?(listener: (targets: readonly ActiveTarget[]) => void): () => void;
  /** Returns this plugin's current effective settings snapshot, or null while configuration has not loaded. */
  getSettings?(): SettingsSnapshot | null;
  /** Subscribes to live changes in this plugin's effective settings. */
  onSettingsChange?(listener: (settings: SettingsSnapshot | null) => void): () => void;
  /**
   * Inserts text at the cursor of the composer beside this contribution and focuses the composer.
   * Never sends it, and never removes text. Call it only for a user's action. Since 1.2.
   */
  insertComposerText?(text: string, options?: InsertComposerTextOptions): InsertComposerTextResult;
  /**
   * Reads the unsent text of the composer beside this contribution, once. References the user added,
   * such as files, are part of the text in T3 Code's own notation. Call it only for a user's action.
   * Since 1.2.
   */
  readComposerText?(options?: ReadComposerTextOptions): ReadComposerTextResult;
  /** Opens one of the same plugin's right panel tabs, or shows it when it is open. Since 1.2. */
  openPanelTab?(tabId: string, options: OpenPanelTabOptions): void;
  /** Opens a file in the right panel. `path` is relative to the thread's workspace. Since 1.2. */
  openFile?(path: string, options: OpenFileOptions): void;
  /** Shows a notification as T3 Code shows its own. Since 1.2. */
  notify?(notification: HostNotification): void;
  /** Opens a new thread's draft in a project and never sends it. Never rejects. Since 1.2. */
  startThread?(project: ProjectRef, options?: StartThreadOptions): Promise<StartThreadResult>;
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

export interface ThreadHoverWidgetHost extends ContributionHost {
  /**
   * Resolves once the pointer has stayed on the row for 150 ms, counted from `mount`, or at once when that
   * time has passed. Await it before a call to your backend, so that passing over rows asks for nothing.
   * Rejects with an `AbortError` when the popup closes or moves to another thread first.
   */
  afterRest(): Promise<void>;
}

export interface ComposerButtonHost extends ContributionHost {
  /** Closes the popup, which ends this instance. Inserting text leaves it open. */
  close(): void;
}

export interface ShowChoicesOptions {
  /**
   * Takes away T3 Code's own notice of a reached usage limit for as long as your view shows something. Set it
   * when your service refused the thread's last turn, and leave it out when the provider itself did.
   */
  readonly replacesLimitNotice?: boolean;
}

/** A model of any provider instance on the thread's T3 Code server. */
export interface ModelChoice {
  readonly providerInstanceId: T3CodeId;
  readonly model: Identifier;
}

export interface SendMessageOptions {
  /** The message the user chose for. The host refuses when the composer no longer keeps that one. */
  readonly messageId: T3CodeId;
  /** The model to send it with instead. The choice the user presses names it, as `modelName` gives it. */
  readonly model?: ModelChoice;
}

export type SendMessageResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        /** The composer no longer keeps this message: it was sent, edited, closed or sent again. */
        | "no-message"
        /** The user has activated nothing in the choices for this send, so nobody chose it. */
        | "no-choice"
        /** Another check keeps the message now and asks the user. The draft is still kept. */
        | "kept"
        /** T3 Code cannot send the message with that model. The draft is still kept. */
        | "model-unavailable"
        /** T3 Code did not take the message, or cannot tell, and says why. The draft is still in the composer. */
        | "not-sent"
        /** The contribution was no longer mounted. */
        | "disposed";
    };

/** It has no call that reads or changes the message: the host gives a check where a message goes, not what it says. */
export interface MessageCheckHost extends Omit<ContributionHost, "readComposerText" | "insertComposerText"> {
  /** Shows the choices without a message, as for a thread whose last turn your service refused. */
  show(options?: ShowChoicesOptions): void;
  /** Takes the choices away. A kept message stays in the composer, unsent. */
  close(): void;
  /** The name T3 Code shows for a model of the thread's server, or null when that server does not have it. */
  modelName(model: ModelChoice): string | null;
  /**
   * Sends the kept message, with the ID the check got. Call it for what the user activated in your view: a
   * click, or Enter or Space, on a button, a link or an element with such a role. Each allows one send. It
   * answers once T3 Code has taken or refused the message, or another check keeps it. Never rejects.
   */
  send(options: SendMessageOptions): Promise<SendMessageResult>;
}

export interface SettingsUpdateOptions {
  /** Setting keys to remove from the user's personal layers in the same revision as the patch. */
  readonly reset?: readonly string[];
}

export type SettingsUpdateErrorCode =
  /** The Controller refused the combined settings; `conflicts` says why. */
  | "validation_failed"
  /** Another window saved first. The latest settings arrive as a scope update; apply the change again. */
  | "revision_conflict"
  | "unauthenticated"
  | "service_unreachable"
  | "request_failed"
  /** The contribution was no longer mounted, so nothing was sent. */
  | "disposed";

export type SettingsUpdateResult =
  | { readonly ok: true; readonly settings: SettingsSnapshot }
  | {
      readonly ok: false;
      readonly code: SettingsUpdateErrorCode;
      readonly message: string;
      readonly conflicts?: readonly Readonly<Record<string, unknown>>[];
    };

export interface SettingsSectionHost extends ContributionHost {
  /**
   * Saves values, and optional resets, to the user's personal layers in one revision. Calls run one
   * at a time in the order they were made. A failure changes nothing and never rejects.
   */
  updateSettings(patch: Readonly<Record<string, unknown>>, options?: SettingsUpdateOptions): Promise<SettingsUpdateResult>;
  /** Removes one setting from the user's personal layers, so the team default applies. */
  resetSetting(key: string): Promise<SettingsUpdateResult>;
}

export interface HostByPoint {
  readonly "sidebar-widget": ContributionHost;
  readonly "sidebar-page": SidebarPageHost;
  readonly "thread-details-widget": ContributionHost;
  readonly "right-panel-tab": RightPanelTabHost;
  readonly "settings-section": SettingsSectionHost;
  readonly "composer-button": ComposerButtonHost;
  readonly "message-action": ContributionHost;
  readonly "composer-below": ContributionHost;
  readonly "thread-header": ContributionHost;
  readonly "composer-above": ContributionHost;
  /** Composer text calls here address the citation comment. */
  readonly "cite-button": ComposerButtonHost;
  /** What a widget shows is for reading. Put anything to press in a `thread-details-widget` or a tab. */
  readonly "thread-hover-widget": ThreadHoverWidgetHost;
  readonly "message-check": MessageCheckHost;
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

export interface ViewContribution<P extends ViewPointId> extends Omit<ViewContributionDeclaration, "point" | "startsHidden"> {
  readonly startsHidden?: P extends "message-check" | "settings-section" | "sidebar-widget" ? never : boolean;
  readonly point: P;
  mount(context: MountContext<P>): MountResult<P>;
}

export type SidebarWidgetContribution = ViewContribution<"sidebar-widget">;
/** The sidebar's icon row opens it. */
export interface PageDotContext extends Omit<FieldContext, "threads" | "sink"> {
  /** Omit the text to keep the page title alone. */
  setDot(visible: boolean, text?: string): void;
}

export interface SidebarPageContribution extends ViewContribution<"sidebar-page">, Pick<SidebarPageDeclaration, "icon"> {
  /** Since 1.4. Runs independently of mount. Stop listening when signal aborts. */
  observeDot?(context: PageDotContext): void | PromiseLike<void>;
}
export type ThreadDetailsWidgetContribution = ViewContribution<"thread-details-widget">;
export interface RightPanelTabContribution extends ViewContribution<"right-panel-tab">, Pick<RightPanelTabDeclaration, "icon" | "letter"> {}
export interface ComposerBelowContribution extends ViewContribution<"composer-below">, Pick<ComposerBelowDeclaration, "side"> {}
export interface CiteButtonContribution extends ViewContribution<"cite-button">, Pick<ComposerButtonDeclaration, "icon"> {}
export interface MenuContribution<P extends MenuPoint> extends Omit<MenuDeclaration, "point"> {
  readonly point: P;
  items(context: { readonly scope: ScopeByPoint[P]; readonly host: ContributionHost; readonly signal: AbortSignal }): readonly MenuItem[];
}
export interface SettingsSectionContribution extends ViewContribution<"settings-section">, Pick<SettingsSectionDeclaration, "manages"> {}
/** Its `mount` fills the popup, and runs each time the user opens it. */
export interface ComposerButtonContribution extends ViewContribution<"composer-button">, Pick<ComposerButtonDeclaration, "icon"> {}

// Thread fields

export interface FieldSink {
  /** Sets values for listed threads. Entries for threads that are not listed are ignored. */
  set(entries: readonly FieldEntry[]): void;
  /**
   * Replaces the choices of a `choice` field, under the rules of its declaration. Give the whole list:
   * a choice that is missing is gone, with the values and the user's filter on it. Declare a new choice
   * here before setting it. Since 1.3.
   */
  setChoices?(choices: readonly FieldChoice[]): void;
  /** Fails the field with `reported`. */
  fail(message: string): void;
}

export interface FieldContext extends SignInContext, DataSignal {
  readonly threads: readonly ThreadRef[];
  readonly sink: FieldSink;
  /** Aborted when the observation is disposed, fails or is suspended. */
  readonly signal: AbortSignal;
  /** Calls a published Kiroshi plugin operation through the host runtime. */
  readonly callOperation?: <Result = unknown>(operation: string, options: OperationCallOptions) => Promise<OperationCallResult<Result>>;
  /** Returns the targets where this field's plugin is currently active. */
  readonly activeTargets?: () => readonly ActiveTarget[];
  /** Subscribes to live changes in the targets where this plugin is active. */
  readonly onActiveTargetsChange?: (listener: (targets: readonly ActiveTarget[]) => void) => () => void;
  /** Returns this plugin's current effective settings snapshot, or null while configuration has not loaded. */
  readonly getSettings?: () => SettingsSnapshot | null;
  /** Subscribes to live changes in this plugin's effective settings. */
  readonly onSettingsChange?: (listener: (settings: SettingsSnapshot | null) => void) => () => void;
}

/** A callback can be `async`, with the same handling as for `ViewInstance`. */
export interface FieldObserver {
  /** Without `update`, the host disposes the observer and observes the new list. */
  update?(threads: readonly ThreadRef[]): void;
  dispose?(): void;
}

interface FieldFunctions {
  observe(context: FieldContext): FieldObserver | void | PromiseLike<FieldObserver | void>;
}

export interface TextFieldContribution extends TextFieldDeclaration, FieldFunctions {}
export interface NumberFieldContribution extends NumberFieldDeclaration, FieldFunctions {}
export interface BooleanFieldContribution extends BooleanFieldDeclaration, FieldFunctions {}
export interface ChoiceFieldContribution extends ChoiceFieldDeclaration, FieldFunctions {}

export type ThreadFieldContribution =
  | TextFieldContribution
  | NumberFieldContribution
  | BooleanFieldContribution
  | ChoiceFieldContribution;

// Message checks

export interface MessageCheckContext extends SignInContext, Pick<FieldContext, "callOperation" | "activeTargets" | "getSettings"> {
  /** Aborted once the answer no longer counts: when it was given, or came too late, or the user took the message back. */
  readonly signal: AbortSignal;
}

/**
 * Its `check` runs for each message a person sends, before the message leaves the composer. Its `mount`
 * draws the choices, and runs once for each thread the composer shows, whether or not they are visible.
 */
export interface MessageCheckContribution extends ViewContribution<"message-check">, Pick<MessageCheckDeclaration, "progress" | "tone"> {
  /** The message is sent when this throws, rejects, or has not answered within MESSAGE_CHECK_TIMEOUT_MS. */
  check(message: CheckedMessage, context: MessageCheckContext): MessageVerdict | PromiseLike<MessageVerdict>;
}

// Plugin definitions

export type Contribution =
  | SidebarWidgetContribution
  | SidebarPageContribution
  | ThreadDetailsWidgetContribution
  | RightPanelTabContribution
  | SettingsSectionContribution
  | ComposerButtonContribution
  | ViewContribution<"message-action">
  | ViewContribution<"composer-above">
  | ViewContribution<"thread-header">
  | ViewContribution<"thread-hover-widget">
  | ComposerBelowContribution
  | CiteButtonContribution
  | MenuContribution<"thread-menu">
  | MenuContribution<"group-menu">
  | MenuContribution<"link-menu">
  | MessageCheckContribution
  | ThreadFieldContribution;

export type ContributionOf<P extends Contribution["point"]> = Extract<Contribution, { readonly point: P }>;

/** The default export of a plugin's browser bundle: a plugin declaration with its functions. */
export interface FrontendPluginDefinition extends Omit<PluginDeclaration, "contributions"> {
  readonly contributions: readonly Contribution[];
}
