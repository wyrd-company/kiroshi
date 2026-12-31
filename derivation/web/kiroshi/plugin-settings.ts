// The state behind Settings → Plugins, without its interface: the user's configuration and
// installed plugins as the Controller answers them, one queue for every personal configuration
// write, unsaved drafts, permission grants, and the host calls and scope of each plugin's
// `settings-section`. Every write goes through `PUT /api/configuration/personal`.
import type { ActiveTarget, SettingsSnapshot, SettingsUpdateOptions, SettingsUpdateResult } from "../frontend-extensions/index.ts";
import type { ConnectionTitle } from "../plugin-uses.js";
import type { StringFormat } from "../setting-text.ts";
import { KiroshiOperationError, type KiroshiUser, type LiveActivationController } from "./activation.ts";
import { applyEdit, declaredEnabled, editedParts, isEmptyEdit, isPersonal, mergeEdits, NO_EDIT, RESET_PART, settleEdit, type ConfigurationLayer, type Enablement, type PluginEdit } from "./personal-layers.ts";

export interface SettingItemSchema {
  readonly type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  readonly enum?: readonly unknown[];
  readonly properties?: Readonly<Record<string, SettingSchema>>;
}

export interface SettingSchema extends SettingItemSchema {
  readonly title?: string;
  readonly description?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly items?: SettingItemSchema;
  readonly own?: boolean;
  readonly suggest?: "account.name" | "account.email";
  readonly format?: StringFormat;
  readonly pattern?: string;
  readonly patternHint?: string;
  readonly entries?: {
    readonly key: { readonly title: string };
    readonly value: { readonly title: string; readonly format?: StringFormat };
  };
}

export interface PluginSchema {
  readonly title?: string;
  readonly description?: string;
  readonly settings: Readonly<Record<string, SettingSchema>>;
}

export type LayerSource = NonNullable<SettingsSnapshot["provenance"]["enabled"]>;

export interface Conflict {
  readonly code: string;
  readonly layerName: string;
  readonly pluginId?: string;
  readonly setting?: string;
  /** The other setting of a rule that two settings share. */
  readonly relatedSetting?: string;
  readonly message: string;
}

/** The parts of `GET /api/configuration` this page reads. */
export interface ConfigurationView {
  readonly base: {
    readonly target: { readonly revision: number; readonly layer: ConfigurationLayer };
    readonly latest?: {
      readonly locked?: Readonly<Record<string, readonly string[]>>;
      /** The plugins that are on for everyone, with the settings each person has to fill in. */
      readonly required?: Readonly<Record<string, { readonly settings: readonly string[] }>>;
    };
  };
  readonly session: {
    readonly latestBaseRevision: number;
    readonly rolledBack: boolean;
  };
  readonly personal: { readonly revision: number; readonly layers: readonly ConfigurationLayer[] };
  readonly schemas: Readonly<Record<string, PluginSchema>>;
  readonly effective: {
    readonly baseRevision: number;
    readonly personalRevision: number;
    readonly plugins: Readonly<
      Record<
        string,
        {
          readonly enabled: boolean;
          readonly settings: Readonly<Record<string, unknown>>;
          readonly provenance: { readonly enabled: LayerSource; readonly settings: Readonly<Record<string, LayerSource>> };
        }
      >
    >;
  };
  readonly conflicts: readonly Conflict[];
}

/** Why a plugin does not run in one of its places, as the service contract names it. */
export type PlacementReason = "incompatible" | "exposure_unconfirmed" | "agent_pending" | "agent_disconnected" | "server_unavailable" | "server_unconfirmed" | "server_changed" | "reconciling";

/** The plugin checks the saved settings, or a proposed change. A timeout preserves the last decision. */
export interface SetupStatus {
  readonly ready: boolean;
  readonly unavailable?: boolean;
  readonly problem?: string | Readonly<Record<string, string>>;
}

/** The parts of a `GET /api/plugins` entry this page reads. */
export interface InstalledPlugin {
  readonly pluginId: string;
  readonly version: string;
  /** The newest version from its source, sent only to service owners. */
  readonly update?: { readonly version: string } | null;
  readonly packageName: string;
  readonly hasFrontend: boolean;
  readonly use?: "required" | "on" | "off";
  readonly icon?: string;
  readonly uses?: readonly string[];
  readonly connections?: readonly ConnectionTitle[];
  readonly access: { readonly required: readonly string[]; readonly optional: readonly string[] };
  readonly userGrants: readonly string[];
  readonly use?: "required" | "on" | "off";
  readonly icon?: string;
  readonly setup?: SetupStatus;
  readonly trust: { readonly revokedAt: string | null };
  /** Where the package came from. Only service owners get it. */
  readonly source?: { readonly owner?: { readonly kind: "scope"; readonly name: string } | { readonly kind: "maintainers"; readonly names: readonly string[] } };
  readonly assignedTargets: readonly {
    readonly target: ActiveTarget;
    readonly status: "active" | "inactive";
    readonly reason?: PlacementReason;
    /** False for an Agent a service owner sees without having paired its server. */
    readonly paired: boolean;
  }[];
}

/** Changes a save refused, or that wait for the user to finish repairing conflicts. */
export interface PluginDraft {
  /** The refusal of this draft, separate from the status of the saved values. */
  readonly setup?: SetupStatus;
  readonly edit: PluginEdit;
  readonly conflicts: readonly Conflict[];
  /** Why the last save failed, or null before the first one. */
  readonly message: string | null;
}

export interface PluginSettingsState {
  readonly loading: boolean;
  readonly error: string | null;
  readonly configuration: ConfigurationView | null;
  readonly plugins: readonly InstalledPlugin[];
  readonly drafts: Readonly<Record<string, PluginDraft>>;
  /** Edits sent and not yet answered, oldest first. */
  readonly saving: readonly { readonly pluginId: string; readonly edit: PluginEdit }[];
  /** Why the last grant change failed, by plugin ID. */
  readonly grantErrors: Readonly<Record<string, string>>;
}

export interface PluginSettingsHostCalls {
  updateSettings(patch: Readonly<Record<string, unknown>>, options?: SettingsUpdateOptions): Promise<SettingsUpdateResult>;
  resetSetting(key: string): Promise<SettingsUpdateResult>;
}

export interface PluginSettingsController {
  getState(): PluginSettingsState;
  subscribe(listener: () => void): () => void;
  /** Loads now and follows changes made elsewhere until the returned function is called. */
  follow(): () => void;
  /** Loads what the Controller says now. Resolves to whether that is shown, also when a later load took over. */
  reload(): Promise<boolean>;
  /** Saves at once, or adds to the plugin's draft while it has one or conflicts need repair. */
  edit(pluginId: string, change: Partial<PluginEdit>, options?: { readonly stage?: boolean }): Promise<void>;
  /** Saves drafts and any still-unset values the user was shown, such as suggestions. Resolves to whether the save succeeded. */
  save(pluginId: string, shown?: Readonly<Record<string, unknown>>): Promise<boolean>;
  /** Undo an edit to an unset setting, so its account suggestion can return. */
  undoDraftSetting(pluginId: string, key: string): void;
  discard(pluginId: string): void;
  /** Approves permissions for the user, or takes the approval back, all in one request. Resolves to whether it did. */
  setGrants(pluginId: string, access: readonly string[], granted: boolean): Promise<boolean>;
  /** Answers how to tell whether the session of now is still the one, for a task that takes several requests. */
  session(): () => boolean;
  hostCalls(pluginId: string): PluginSettingsHostCalls;
}

const EMPTY: PluginSettingsState = Object.freeze({ loading: false, error: null, configuration: null, plugins: [], drafts: {}, saving: [], grantErrors: {} });

/** Whether refused layers, rather than a clean configuration, are what the user is looking at. */
export function needsRepair(configuration: ConfigurationView | null): boolean {
  return configuration !== null && (configuration.session.rolledBack || configuration.conflicts.length > 0);
}

/** The team base's `enabled` for a plugin, which applies when no personal layer declares it. */
export function inheritedEnabled(configuration: ConfigurationView, pluginId: string): boolean {
  const { plugins } = configuration.base.target.layer;
  return Object.hasOwn(plugins, pluginId) && plugins[pluginId]!.enabled;
}

/**
 * The settings the target team base and the user's saved layers give a plugin, and which layer gives
 * each. They differ from the effective ones only while layers need repair.
 */
export function savedSettings(configuration: ConfigurationView, pluginId: string): { readonly settings: Readonly<Record<string, unknown>>; readonly sources: Readonly<Record<string, LayerSource>> } {
  const { base, personal } = configuration;
  const settings: Record<string, unknown> = {};
  const sources: Record<string, LayerSource> = {};
  const add = (layer: ConfigurationLayer, layerKind: LayerSource["layerKind"], revision: number): void => {
    if (!Object.hasOwn(layer.plugins, pluginId)) return;
    for (const [key, value] of Object.entries(layer.plugins[pluginId]!.settings ?? {})) {
      settings[key] = value;
      sources[key] = { layerId: layer.id, layerName: layer.name, layerKind, revision };
    }
  };
  add(base.target.layer, "base", base.target.revision);
  for (const layer of personal.layers) add(layer, "personal", personal.revision);
  return { settings, sources };
}

/** Current locks apply even while the rest of the configuration is rolled back. */
export function lockedSettingKeys(configuration: ConfigurationView, pluginId: string): readonly string[] {
  const locked = configuration.base.latest?.locked;
  return locked && Object.hasOwn(locked, pluginId) ? locked[pluginId]! : [];
}

/** The settings that the team asks each person for, in the order it named them. */
export function requiredSettingKeys(configuration: ConfigurationView, pluginId: string): readonly string[] {
  const required = configuration.base.latest?.required;
  return required && Object.hasOwn(required, pluginId) ? required[pluginId]!.settings : [];
}

/** Whether the person still has to set up a plugin that their team requires. */
export const needsSetup = (plugin: Pick<InstalledPlugin, "use" | "setup"> | undefined): boolean => plugin?.use === "required" && plugin.setup?.ready === false;

/** The account's suggestion for an unset field, never part of the saved settings by itself. */
export function suggestedSettingValue(schema: SettingSchema, user: Pick<KiroshiUser, "name" | "email"> | null): string | undefined {
  if (!schema.own || !schema.suggest || !user) return undefined;
  return (schema.suggest === "account.name" ? user.name : user.email)?.trim() || undefined;
}

/** The account's suggestions for those of the named settings that have no value and that the person did not clear. */
export function accountSuggestions(state: PluginSettingsState, pluginId: string, keys: readonly string[], user: Pick<KiroshiUser, "name" | "email"> | null): Readonly<Record<string, string>> {
  const configuration = state.configuration!;
  const { settings, unsaved } = shownValues(state, pluginId);
  const locked = lockedSettingKeys(configuration, pluginId);
  return Object.fromEntries(keys.flatMap((key) => {
    if (locked.includes(key) || Object.hasOwn(settings, key) || unsaved.resetPlugin || unsaved.resets.includes(key)) return [];
    const suggestion = suggestedSettingValue(configuration.schemas[pluginId]!.settings[key]!, user);
    return suggestion === undefined ? [] : [[key, suggestion] as const];
  }));
}

/** Every plugin the configuration names, whether its settings are in use or were refused. */
export function configuredPlugins({ base, personal, effective }: ConfigurationView): readonly string[] {
  return [...new Set([base.target.layer, ...personal.layers, effective].flatMap(({ plugins }) => Object.keys(plugins)))];
}

function enablementOf(configuration: ConfigurationView, pluginId: string): Enablement {
  const { plugins } = configuration.effective;
  const { layers } = configuration.personal;
  const inherited = inheritedEnabled(configuration, pluginId);
  const required = Object.hasOwn(configuration.base.latest?.required ?? {}, pluginId);
  // A required plugin is on whatever the person chose. Their choice counts again once it is not required, so a save keeps it.
  if (required && isPersonal(layers, pluginId)) return { inherited, effective: declaredEnabled(layers, pluginId, inherited) };
  return { inherited, effective: Object.hasOwn(plugins, pluginId) && plugins[pluginId]!.enabled };
}

/** Required access the user has not approved. A grant of `connection.call` covers `connection.call:issues`. */
export function missingAccess({ access, userGrants }: Pick<InstalledPlugin, "access" | "userGrants">): readonly string[] {
  return access.required.filter((name) => !userGrants.includes(name) && !userGrants.includes(name.split(":")[0]!));
}

/** What to take back so that nothing the plugin requires stays approved. */
export function grantedRequired({ access, userGrants }: Pick<InstalledPlugin, "access" | "userGrants">): readonly string[] {
  return userGrants.filter((grant) => access.required.some((name) => name === grant || name.split(":")[0] === grant));
}

/** A plugin's edits sent and not yet answered, as one. They are always older than its draft. */
function unansweredEdit(state: PluginSettingsState, pluginId: string): PluginEdit {
  return state.saving.filter((entry) => entry.pluginId === pluginId).reduce((merged, entry) => mergeEdits(merged, entry.edit), NO_EDIT);
}

/** Why a target cannot be reached for now. Every other reason to be inactive needs something changed. */
const UNREACHABLE_REASONS: readonly (PlacementReason | undefined)[] = ["agent_disconnected", "server_unavailable"];

/** Whether a plugin can run on any target the user can call, and if not, whether reaching one is all it lacks. */
export function targetAvailability({ assignedTargets }: Pick<InstalledPlugin, "assignedTargets">): "active" | "offline" | "unavailable" | "unassigned" {
  const targets = assignedTargets.filter((entry) => entry.paired);
  if (targets.length === 0) return "unassigned";
  if (targets.some((entry) => entry.status === "active")) return "active";
  return targets.every((entry) => UNREACHABLE_REASONS.includes(entry.reason)) ? "offline" : "unavailable";
}

/** Whether `view` holds a personal or team base revision that `shown` does not. Both only ever rise. */
function isNewerView(view: ConfigurationView, shown: ConfigurationView): boolean {
  return view.personal.revision > shown.personal.revision || view.session.latestBaseRevision > shown.session.latestBaseRevision;
}

/**
 * What the page shows for a plugin, and what saving keeps: its switch as in effect and its saved
 * settings, with unanswered and unsaved edits on top. A refused setting shows here to be repaired;
 * starting from the value in use instead would lose what the user had saved.
 */
export function shownValues(state: PluginSettingsState, pluginId: string): { readonly enabled: boolean; readonly settings: Readonly<Record<string, unknown>>; readonly unsaved: PluginEdit } {
  const { configuration } = state;
  if (configuration === null) return { enabled: false, settings: {}, unsaved: NO_EDIT };
  const unsaved = state.drafts[pluginId]?.edit ?? NO_EDIT;
  const edit = mergeEdits(unansweredEdit(state, pluginId), unsaved);
  const inherited = inheritedEnabled(configuration, pluginId);
  const { effective } = enablementOf(configuration, pluginId);
  const base = Object.hasOwn(configuration.base.target.layer.plugins, pluginId) ? configuration.base.target.layer.plugins[pluginId]!.settings ?? {} : {};
  const settings: Record<string, unknown> = { ...(edit.resetPlugin ? base : savedSettings(configuration, pluginId).settings) };
  for (const key of edit.resets) {
    if (Object.hasOwn(base, key)) settings[key] = base[key];
    else delete settings[key];
  }
  return { enabled: edit.enabled ?? (edit.resetPlugin ? inherited : effective), settings: { ...settings, ...edit.settings }, unsaved };
}

/** The conflicts to show on a plugin's page: its draft's, or those of the saved layers. */
export function shownConflicts(state: PluginSettingsState, pluginId: string): readonly Conflict[] {
  return state.drafts[pluginId]?.conflicts ?? state.configuration?.conflicts.filter((conflict) => conflict.pluginId === pluginId) ?? [];
}

export function settingsSnapshot(configuration: ConfigurationView, pluginId: string): SettingsSnapshot {
  const plugin = Object.hasOwn(configuration.effective.plugins, pluginId) ? configuration.effective.plugins[pluginId]! : null;
  return {
    effective: plugin?.settings ?? {},
    provenance: plugin?.provenance ?? { enabled: null, settings: {} },
    conflicts: configuration.conflicts.filter((conflict) => conflict.pluginId === pluginId) as unknown as SettingsSnapshot["conflicts"],
    revisions: { baseRevision: configuration.effective.baseRevision, personalRevision: configuration.effective.personalRevision },
  };
}

type WriteResult = { readonly ok: true; readonly configuration: ConfigurationView } | (Extract<SettingsUpdateResult, { ok: false }> & { readonly refusal?: { pluginId: string; setup: SetupStatus } });

export function createPluginSettings(activation: LiveActivationController): PluginSettingsController {
  let state = EMPTY;
  const listeners = new Set<() => void>();
  let account: string | null = null;
  let signIn: AbortSignal | undefined;
  /** Counts sign-ins and sign-outs. An answer to a request from an earlier one is dropped, even for the same user. */
  let sessionSequence = 0;
  let loadSequence = 0;
  let previewSequence = 0;
  let writes: Promise<unknown> = Promise.resolve();
  /** Orders the user's edits against the writes that may include them: when each `pluginId/part` last changed. */
  const editedAt = new Map<string, number>();
  let clock = 0;

  const emit = (patch: Partial<PluginSettingsState>): void => {
    state = Object.freeze({ ...state, ...patch });
    for (const listener of [...listeners]) listener();
  };

  const setDraft = (pluginId: string, draft: PluginDraft | null): void => {
    const { [pluginId]: _previous, ...others } = state.drafts;
    emit({ drafts: draft === null ? others : { ...others, [pluginId]: draft } });
  };

  const messageOf = (body: unknown, fallback: string): string => (body as { error?: { message?: string } } | null)?.error?.message ?? fallback;

  /** The load asked for last. It never waits for an earlier one. */
  let newestLoad: Promise<boolean> = Promise.resolve(false);
  function reload(): Promise<boolean> {
    const own: Promise<boolean> = load().then((shown) => shown ?? (newestLoad === own ? false : newestLoad));
    newestLoad = own;
    return own;
  }

  /** Resolves to undefined when the answer is not shown because something newer took its place. */
  async function load(): Promise<boolean | undefined> {
    const sequence = ++loadSequence;
    emit({ loading: true });
    try {
      const [configuration, plugins] = await Promise.all([activation.request("configuration"), activation.request("plugins", { apiVersion: "1.6" })]);
      if (sequence !== loadSequence) return undefined;
      const failed = [configuration, plugins].find((response) => response.status !== 200);
      if (failed) {
        emit({ loading: false, error: messageOf(failed.body, `The Kiroshi service could not load plugin settings (HTTP ${failed.status}).`) });
        return false;
      }
      const loadedConfiguration = configuration.body as ConfigurationView;
      activation.syncConfiguration?.(loadedConfiguration);
      emit({
        loading: false,
        error: null,
        configuration: loadedConfiguration,
        // The existing Settings page still reads the old access lists. API 1.6 no longer sends them.
        plugins: (plugins.body as { plugins: readonly InstalledPlugin[] }).plugins.map((plugin) =>
          plugin.access ? plugin : { ...plugin, access: { required: [], optional: [] }, userGrants: [] },
        ),
      });
      return true;
    } catch (error) {
      if (sequence !== loadSequence) return undefined;
      emit({ loading: false, error: error instanceof Error ? error.message : "Plugin settings could not be loaded." });
      return false;
    }
  }

  const layersWith = (configuration: ConfigurationView, edits: readonly (readonly [pluginId: string, edit: PluginEdit])[]): readonly ConfigurationLayer[] =>
    edits.reduce((layers, [pluginId, edit]) => applyEdit(layers, pluginId, edit, enablementOf(configuration, pluginId)), configuration.personal.layers);

  const SESSION_ENDED: WriteResult = { ok: false, code: "unauthenticated", message: "Sign in to Kiroshi to change plugin settings." };

  /** Runs after every write asked for before it. */
  function enqueue<Result>(task: () => Promise<Result>): Promise<Result> {
    const result = writes.then(task);
    writes = result.catch(() => {});
    return result;
  }

  /**
   * Saves edits in one revision, against the latest one loaded. Only the next task in the queue may
   * call it. `session` is the one the user made the edits in; neither the write nor its answer may
   * reach another.
   */
  async function put(session: number, edits: readonly (readonly [pluginId: string, edit: PluginEdit])[]): Promise<WriteResult> {
    const { configuration } = state;
    if (session !== sessionSequence || configuration === null) return SESSION_ENDED;
    const loadsBefore = loadSequence;
    let response: { readonly status: number; readonly body: unknown };
    try {
      response = await activation.request("configuration/personal", {
        method: "PUT",
        body: { expectedRevision: configuration.personal.revision, layers: layersWith(configuration, edits) },
      });
    } catch (error) {
      const signedOut = session !== sessionSequence || (error instanceof KiroshiOperationError && error.status === 401);
      return { ok: false, code: signedOut ? "unauthenticated" : "service_unreachable", message: error instanceof Error ? error.message : "The Kiroshi service could not be reached." };
    }
    if (session !== sessionSequence) return SESSION_ENDED;
    const { status, body } = response;
    if (status === 200) {
      // A reload that ran beside this save may hold the revision before it, or a later change that
      // this answer lacks. Keep the newer of the two, and load again for anything neither holds.
      const overlapped = state.loading || loadSequence !== loadsBefore;
      const answered = (body as { configuration: ConfigurationView }).configuration;
      const saved = state.configuration === null || isNewerView(answered, state.configuration) ? answered : state.configuration;
      activation.syncConfiguration?.(saved);
      loadSequence += 1;
      // Keep required setup in place until the list is fresh, but never show the old refusal against the new values.
      const plugins = state.plugins.map((plugin) => plugin.setup && edits.some(([id]) => id === plugin.pluginId) ? { ...plugin, setup: { ready: plugin.setup.ready } } : plugin);
      emit({ configuration: saved, plugins, loading: false });
      if (overlapped) void reload();
      return { ok: true, configuration: saved };
    }
    if (status === 409) {
      await reload();
      return { ok: false, code: "revision_conflict", message: "Your personal settings changed in another window. The latest values are loaded; apply this change again." };
    }
    if (status === 422) {
      const { conflicts = [], pluginId, setup } = (body as { error?: { conflicts?: readonly Readonly<Record<string, unknown>>[]; pluginId?: string; setup?: SetupStatus } }).error ?? {};
      return { ok: false, code: "validation_failed", message: messageOf(body, "The settings are not valid."), conflicts, ...(pluginId && setup && { refusal: { pluginId, setup } }) };
    }
    if (status >= 500) return { ok: false, code: "service_unreachable", message: messageOf(body, `The Kiroshi service failed to save (HTTP ${status}).`) };
    return { ok: false, code: "request_failed", message: messageOf(body, `The Kiroshi service refused the change (HTTP ${status}).`) };
  }

  const ownConflicts = (pluginId: string, conflicts: readonly unknown[] | undefined): readonly Conflict[] =>
    ((conflicts ?? []) as readonly Conflict[]).filter((conflict) => conflict.pluginId === pluginId);

  /** While layers need repair one save carries every draft, because the Controller validates the plugins together. */
  const savedTogether = (pluginId: string): readonly string[] => (needsRepair(state.configuration) ? Object.keys(state.drafts) : [pluginId]);

  /** Shows what would still refuse the drafts, without saving them. Each plugin's draft gets its own conflicts. */
  async function preview(): Promise<void> {
    const { configuration } = state;
    const sequence = ++previewSequence;
    const pluginIds = Object.keys(state.drafts);
    if (configuration === null || pluginIds.length === 0) return;
    const layers = layersWith(configuration, pluginIds.map((id) => [id, state.drafts[id]!.edit]));
    const response = await activation.request("configuration/preview", { method: "POST", body: { kind: "personal", layers } }).catch(() => null);
    if (sequence !== previewSequence || response?.status !== 200) return;
    const { conflicts } = response.body as { readonly conflicts: readonly Conflict[] };
    const drafts = { ...state.drafts };
    for (const id of pluginIds) if (drafts[id]) drafts[id] = { ...drafts[id], conflicts: ownConflicts(id, conflicts) };
    emit({ drafts });
  }

  function addToDraft(pluginId: string, edit: Partial<PluginEdit>, extra: Partial<PluginDraft> = {}): void {
    const draft = state.drafts[pluginId];
    const problem = draft?.setup?.problem;
    const remaining = typeof problem === "object" ? Object.entries(problem).filter(([key]) => !Object.hasOwn(edit.settings ?? {}, key) && !edit.resets?.includes(key)) : [];
    setDraft(pluginId, { conflicts: [], message: null, ...extra, ...(remaining.length && { setup: { ready: false, problem: Object.fromEntries(remaining) } }), edit: mergeEdits(draft?.edit ?? NO_EDIT, edit) });
  }

  /** After writes begun at `began` succeed, drops the unsaved edits they replace and keeps the later ones. */
  function settleDrafts(writes: readonly (readonly [pluginId: string, written: PluginEdit])[], began: number): void {
    const drafts = { ...state.drafts };
    for (const [pluginId, written] of writes) {
      const draft = drafts[pluginId];
      if (draft === undefined) continue;
      const at = (part: string): number => editedAt.get(`${pluginId}/${part}`) ?? 0;
      const edit = settleEdit(draft.edit, written, (part) => Math.max(at(part), at(RESET_PART)) > began);
      if (isEmptyEdit(edit)) delete drafts[pluginId];
      else drafts[pluginId] = { ...draft, edit, message: null };
    }
    emit({ drafts });
    void preview();
  }

  let followers = 0;
  let stopFollowing: (() => void) | null = null;
  let lastStatus: string | null = null;
  activation.subscribe(sync);
  sync();

  /** Drops one account's settings before another's page renders, and loads again once the service answers. */
  function sync(): void {
    const { status, user, config, signInSignal } = activation.getState();
    const next = config && user ? `${config.origin}\u0000${user.userId}` : null;
    const replaced = next !== account || signInSignal !== signIn;
    if (replaced) {
      signIn = signInSignal;
      account = next;
      sessionSequence += 1;
      loadSequence += 1;
      previewSequence += 1;
      editedAt.clear();
      emit(EMPTY);
    }
    const returned = status === "signed-in" && (replaced || lastStatus !== "signed-in");
    lastStatus = status;
    if (returned && followers > 0) void reload();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    follow() {
      followers += 1;
      if (followers === 1) {
        stopFollowing = activation.onServiceChange(reload);
        if (lastStatus === "signed-in") void reload();
      }
      return () => {
        followers -= 1;
        if (followers === 0) {
          stopFollowing?.();
          stopFollowing = null;
        }
      };
    },

    reload,

    async edit(pluginId, change, { stage = false } = {}) {
      const edit = mergeEdits(NO_EDIT, change);
      clock += 1;
      for (const part of editedParts(edit)) editedAt.set(`${pluginId}/${part}`, clock);
      if (stage || state.drafts[pluginId] || needsRepair(state.configuration)) {
        const conflicts = shownConflicts(state, pluginId);
        addToDraft(pluginId, change, { conflicts, message: null });
        await preview();
        return;
      }
      const entry = { pluginId, edit };
      const session = sessionSequence;
      emit({ saving: [...state.saving, entry] });
      const joined = await enqueue(async () => {
        // A refused save before this one can have taken this edit into its draft.
        if (session !== sessionSequence || !state.saving.includes(entry)) return false;
        const result = await put(session, [[pluginId, edit]]);
        if (session !== sessionSequence) return false;
        if (result.ok) {
          emit({ saving: state.saving.filter((candidate) => candidate !== entry) });
          return false;
        }
        // The edits still waiting behind the refused one join its draft, so a correction the user
        // already made is neither hidden by the refused value nor saved without it.
        const draft = state.drafts[pluginId];
        const others = draft !== undefined || state.saving.filter((candidate) => candidate.pluginId === pluginId).length > 1;
        const refused = mergeEdits(unansweredEdit(state, pluginId), draft?.edit ?? NO_EDIT);
        const answered = others && result.code === "validation_failed" ? null : result.message;
        emit({
          saving: state.saving.filter((candidate) => candidate.pluginId !== pluginId),
          drafts: { ...state.drafts, [pluginId]: { edit: refused, message: answered, conflicts: ownConflicts(pluginId, result.conflicts) } },
        });
        return others;
      });
      if (joined) await preview();
    },

    async save(pluginId, shown = {}) {
      const session = sessionSequence;
      return enqueue(async () => {
        // A write before this one can have changed or settled the drafts.
        if (session !== sessionSequence || state.configuration === null) return false;
        const { settings, unsaved } = shownValues(state, pluginId);
        const locked = lockedSettingKeys(state.configuration, pluginId);
        const missing = Object.entries(shown).filter(([key]) => !Object.hasOwn(settings, key) && !locked.includes(key) && !unsaved.resets.includes(key));
        const additions = Object.fromEntries(missing);
        const originalDrafts = state.drafts;
        const ids = new Set([...savedTogether(pluginId), pluginId]);
        const saved = [...ids].flatMap((id) => {
          const draft = state.drafts[id]?.edit;
          const edit = id === pluginId && missing.length > 0
            ? mergeEdits(draft ?? NO_EDIT, { settings: additions })
            : draft;
          return edit === undefined || isEmptyEdit(edit) ? [] : [[id, edit] as const];
        });
        if (saved.length === 0) return true;
        const began = clock;
        previewSequence += 1;
        const result = await put(session, saved);
        if (session !== sessionSequence) return false;
        if (result.ok) {
          settleDrafts(saved, began);
          return true;
        }
        const drafts = { ...state.drafts };
        // An untouched suggestion belongs to the attempt, never to the person's draft.
        for (const [id] of saved) {
          const current = drafts[id];
          if (originalDrafts[id] && !current) continue;
          const edit = current?.edit ?? NO_EDIT;
          // A revision reload already refreshed the suggestions. An empty edit has nothing to retry.
          if (result.code === "revision_conflict" && isEmptyEdit(edit)) {
            delete drafts[id];
            continue;
          }
          drafts[id] = { edit, ...(result.refusal?.pluginId === id && { setup: result.refusal.setup }), message: result.message, conflicts: result.conflicts ? ownConflicts(id, result.conflicts) : (current?.conflicts ?? []) };
        }
        emit({ drafts });
        return false;
      });
    },

    undoDraftSetting(pluginId, key) {
      const draft = state.drafts[pluginId];
      if (!draft) return;
      const edit = settleEdit(draft.edit, { ...NO_EDIT, resets: [key] }, () => false);
      editedAt.set(`${pluginId}/${key}`, ++clock);
      setDraft(pluginId, isEmptyEdit(edit) ? null : { ...draft, edit, message: null });
      void preview();
    },

    discard(pluginId) {
      previewSequence += 1;
      setDraft(pluginId, null);
    },

    async setGrants(pluginId, access, granted) {
      const { [pluginId]: _previous, ...grantErrors } = state.grantErrors;
      emit({ grantErrors });
      const session = sessionSequence;
      const fail = (message: string): false => {
        if (session === sessionSequence) emit({ grantErrors: { ...state.grantErrors, [pluginId]: message } });
        return false;
      };
      try {
        const response = await activation.request(`plugins/${pluginId}/grants`, { method: granted ? "POST" : "DELETE", body: { access } });
        if (response.status !== 200) return fail(messageOf(response.body, "The permission could not be changed."));
        const { granted: userGrants } = response.body as { readonly granted: readonly string[] };
        if (session === sessionSequence) emit({ plugins: state.plugins.map((plugin) => (plugin.pluginId === pluginId ? { ...plugin, userGrants } : plugin)) });
        return true;
      } catch (error) {
        return fail(error instanceof Error ? error.message : "The permission could not be changed.");
      }
    },

    session() {
      const session = sessionSequence;
      return () => session === sessionSequence;
    },

    hostCalls(pluginId) {
      const update = async (change: Partial<PluginEdit>): Promise<SettingsUpdateResult> => {
        const edit = mergeEdits(NO_EDIT, change);
        const session = sessionSequence;
        const began = ++clock;
        const result = await enqueue(async () => {
          const written = await put(session, [[pluginId, edit]]);
          if (written.ok) settleDrafts([[pluginId, edit]], began);
          return written;
        });
        return result.ok ? { ok: true, settings: settingsSnapshot(result.configuration, pluginId) } : result;
      };
      return {
        updateSettings: (patch, options) => update({ settings: { ...patch }, resets: [...(options?.reset ?? [])] }),
        resetSetting: (key) => update({ resets: [key] }),
      };
    },
  };
}
