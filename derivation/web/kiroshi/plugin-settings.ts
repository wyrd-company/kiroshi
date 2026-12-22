// The state behind Settings → Plugins, without its interface: the user's configuration and
// installed plugins as the Controller answers them, one queue for every personal configuration
// write, unsaved drafts, permission grants, and the host calls and scope of each plugin's
// `settings-section`. Every write goes through `PUT /api/configuration/personal`.
import type { ActiveTarget, SettingsSnapshot, SettingsUpdateOptions, SettingsUpdateResult } from "../frontend-extensions/index.ts";
import { KiroshiOperationError, type LiveActivationController } from "./activation.ts";
import { applyEdit, mergeEdits, NO_EDIT, type ConfigurationLayer, type PluginEdit } from "./personal-layers.ts";

export interface SettingItemSchema {
  readonly type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  readonly enum?: readonly unknown[];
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
  readonly message: string;
}

/** The parts of `GET /api/configuration` this page reads. */
export interface ConfigurationView {
  readonly base: { readonly target: { readonly revision: number; readonly layer: ConfigurationLayer } };
  readonly session: {
    readonly activeBaseRevision: number;
    readonly targetBaseRevision: number;
    readonly latestBaseRevision: number;
    readonly updatePending: boolean;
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
  readonly pendingConflicts: readonly Conflict[];
}

/** The parts of a `GET /api/plugins` entry this page reads. */
export interface InstalledPlugin {
  readonly pluginId: string;
  readonly version: string;
  readonly packageName: string;
  readonly hasFrontend: boolean;
  readonly access: { readonly required: readonly string[]; readonly optional: readonly string[] };
  readonly userGrants: readonly string[];
  readonly assignedTargets: readonly {
    readonly target: ActiveTarget;
    readonly status: "active" | "inactive";
    readonly reason?: string;
    /** False for an Agent a service owner sees without having paired its server. */
    readonly paired: boolean;
  }[];
}

/** Changes a save refused, or that wait for the user to finish repairing conflicts. */
export interface PluginDraft {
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
  reload(): Promise<void>;
  /** Saves at once, or adds to the plugin's draft while it has one or conflicts need repair. */
  edit(pluginId: string, change: Partial<PluginEdit>): Promise<void>;
  save(pluginId: string): Promise<void>;
  discard(pluginId: string): void;
  setGrant(pluginId: string, access: string, granted: boolean): Promise<void>;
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

/** Required access the user has not approved. A grant of `connection.call` covers `connection.call:issues`. */
export function missingAccess({ access, userGrants }: Pick<InstalledPlugin, "access" | "userGrants">): readonly string[] {
  return access.required.filter((name) => !userGrants.includes(name) && !userGrants.includes(name.split(":")[0]!));
}

/** What the page shows for a plugin: its effective values with unanswered and unsaved edits on top. */
export function shownValues(state: PluginSettingsState, pluginId: string): { readonly enabled: boolean; readonly settings: Readonly<Record<string, unknown>>; readonly unsaved: PluginEdit } {
  const { configuration } = state;
  if (configuration === null) return { enabled: false, settings: {}, unsaved: NO_EDIT };
  const unsaved = state.drafts[pluginId]?.edit ?? NO_EDIT;
  const edit = mergeEdits(state.saving.filter((entry) => entry.pluginId === pluginId).reduce((merged, entry) => mergeEdits(merged, entry.edit), NO_EDIT), unsaved);
  const inherited = inheritedEnabled(configuration, pluginId);
  const effective = Object.hasOwn(configuration.effective.plugins, pluginId) ? configuration.effective.plugins[pluginId]! : { enabled: false, settings: {} };
  const base = Object.hasOwn(configuration.base.target.layer.plugins, pluginId) ? configuration.base.target.layer.plugins[pluginId]!.settings ?? {} : {};
  const settings: Record<string, unknown> = { ...(edit.resetPlugin ? base : effective.settings) };
  for (const key of edit.resets) {
    if (Object.hasOwn(base, key)) settings[key] = base[key];
    else delete settings[key];
  }
  return { enabled: edit.enabled ?? (edit.resetPlugin ? inherited : effective.enabled), settings: { ...settings, ...edit.settings }, unsaved };
}

/** The conflicts to show on a plugin's card: its draft's, or those of the saved layers. */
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

type WriteResult = { readonly ok: true } | Extract<SettingsUpdateResult, { ok: false }>;

export function createPluginSettings(activation: LiveActivationController): PluginSettingsController {
  let state = EMPTY;
  const listeners = new Set<() => void>();
  let account: string | null = null;
  let loadSequence = 0;
  let previewSequence = 0;
  let writes: Promise<unknown> = Promise.resolve();

  const emit = (patch: Partial<PluginSettingsState>): void => {
    state = Object.freeze({ ...state, ...patch });
    for (const listener of [...listeners]) listener();
  };

  const setDraft = (pluginId: string, draft: PluginDraft | null): void => {
    const { [pluginId]: _previous, ...others } = state.drafts;
    emit({ drafts: draft === null ? others : { ...others, [pluginId]: draft } });
  };

  const messageOf = (body: unknown, fallback: string): string => (body as { error?: { message?: string } } | null)?.error?.message ?? fallback;

  async function reload(): Promise<void> {
    const sequence = ++loadSequence;
    emit({ loading: true });
    try {
      const [configuration, plugins] = await Promise.all([activation.request("configuration"), activation.request("plugins")]);
      if (sequence !== loadSequence) return;
      const failed = [configuration, plugins].find((response) => response.status !== 200);
      if (failed) {
        emit({ loading: false, error: messageOf(failed.body, `The Kiroshi service could not load plugin settings (HTTP ${failed.status}).`) });
        return;
      }
      emit({
        loading: false,
        error: null,
        configuration: configuration.body as ConfigurationView,
        plugins: (plugins.body as { plugins: readonly InstalledPlugin[] }).plugins,
      });
    } catch (error) {
      if (sequence === loadSequence) emit({ loading: false, error: error instanceof Error ? error.message : "Plugin settings could not be loaded." });
    }
  }

  const layersWith = (configuration: ConfigurationView, edits: readonly (readonly [pluginId: string, edit: PluginEdit])[]): readonly ConfigurationLayer[] =>
    edits.reduce((layers, [pluginId, edit]) => applyEdit(layers, pluginId, edit, inheritedEnabled(configuration, pluginId)), configuration.personal.layers);

  /** Saves edits in one revision, after every write asked for before it, against the latest revision then loaded. */
  function write(edits: () => readonly (readonly [pluginId: string, edit: PluginEdit])[]): Promise<WriteResult> {
    const writing = account;
    const run = async (): Promise<WriteResult> => {
      if (account !== writing || state.configuration === null) return { ok: false, code: "unauthenticated", message: "Sign in to Kiroshi to change plugin settings." };
      const { configuration } = state;
      const loadsBefore = loadSequence;
      let response: { readonly status: number; readonly body: unknown };
      try {
        response = await activation.request("configuration/personal", {
          method: "PUT",
          body: { expectedRevision: configuration.personal.revision, layers: layersWith(configuration, edits()) },
        });
      } catch (error) {
        const signedOut = error instanceof KiroshiOperationError && error.status === 401;
        return { ok: false, code: signedOut ? "unauthenticated" : "service_unreachable", message: error instanceof Error ? error.message : "The Kiroshi service could not be reached." };
      }
      const { status, body } = response;
      if (status === 200) {
        // A reload that ran beside this save may hold the revision before it, or a later change that
        // this answer lacks. Load again rather than guess which is newer.
        const overlapped = state.loading || loadSequence !== loadsBefore;
        loadSequence += 1;
        emit({ configuration: (body as { configuration: ConfigurationView }).configuration, loading: false, error: null });
        if (overlapped) void reload();
        return { ok: true };
      }
      if (status === 409) {
        await reload();
        return { ok: false, code: "revision_conflict", message: "Your personal settings changed in another window. The latest values are loaded; apply this change again." };
      }
      if (status === 422) {
        const conflicts = (body as { error?: { conflicts?: readonly Readonly<Record<string, unknown>>[] } }).error?.conflicts ?? [];
        return { ok: false, code: "validation_failed", message: messageOf(body, "The settings are not valid."), conflicts };
      }
      if (status >= 500) return { ok: false, code: "service_unreachable", message: messageOf(body, `The Kiroshi service failed to save (HTTP ${status}).`) };
      return { ok: false, code: "request_failed", message: messageOf(body, `The Kiroshi service refused the change (HTTP ${status}).`) };
    };
    const result = writes.then(run);
    writes = result.catch(() => {});
    return result;
  }

  const ownConflicts = (pluginId: string, conflicts: readonly unknown[] | undefined): readonly Conflict[] =>
    ((conflicts ?? []) as readonly Conflict[]).filter((conflict) => conflict.pluginId === pluginId);

  /** While layers need repair one save carries every draft, because the Controller validates the plugins together. */
  const savedTogether = (pluginId: string): readonly string[] => (needsRepair(state.configuration) ? Object.keys(state.drafts) : [pluginId]);

  /** Shows what would still refuse the drafts, without saving them. */
  async function preview(pluginId: string): Promise<void> {
    const { configuration } = state;
    if (configuration === null) return;
    const sequence = ++previewSequence;
    const pluginIds = savedTogether(pluginId);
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
    setDraft(pluginId, { conflicts: [], message: null, ...draft, ...extra, edit: mergeEdits(draft?.edit ?? NO_EDIT, edit) });
  }

  let followers = 0;
  let lastStatus: string | null = null;
  activation.subscribe(sync);
  sync();

  /** Drops one account's settings before another's page renders, and loads again once the service answers. */
  function sync(): void {
    const { status, user, config } = activation.getState();
    const next = config && user ? `${config.origin}\u0000${user.userId}` : null;
    if (next !== account) {
      account = next;
      loadSequence += 1;
      previewSequence += 1;
      emit(EMPTY);
    }
    const returned = status === "signed-in" && lastStatus !== "signed-in";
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
      const stop = activation.onServiceChange(() => void reload());
      if (lastStatus === "signed-in") void reload();
      return () => {
        followers -= 1;
        stop();
      };
    },

    reload,

    async edit(pluginId, change) {
      const edit = mergeEdits(NO_EDIT, change);
      if (state.drafts[pluginId] || needsRepair(state.configuration)) {
        const conflicts = shownConflicts(state, pluginId);
        addToDraft(pluginId, change, { conflicts, message: null });
        await preview(pluginId);
        return;
      }
      const entry = { pluginId, edit };
      emit({ saving: [...state.saving, entry] });
      const editing = account;
      const result = await write(() => [[pluginId, edit]]);
      if (account !== editing) return;
      emit({ saving: state.saving.filter((candidate) => candidate !== entry) });
      if (!result.ok) addToDraft(pluginId, edit, { message: result.message, conflicts: ownConflicts(pluginId, result.conflicts) });
    },

    async save(pluginId) {
      const saved = new Map(savedTogether(pluginId).map((id) => [id, state.drafts[id]!.edit]));
      const saving = account;
      const result = await write(() => [...saved]);
      if (account !== saving) return;
      const drafts = { ...state.drafts };
      for (const [id, edit] of saved) {
        // A draft that changed while this save ran keeps its later changes.
        if (result.ok && drafts[id]?.edit === edit) delete drafts[id];
        else if (!result.ok && drafts[id]) drafts[id] = { ...drafts[id], message: result.message, ...(result.conflicts ? { conflicts: ownConflicts(id, result.conflicts) } : {}) };
      }
      emit({ drafts });
    },

    discard(pluginId) {
      previewSequence += 1;
      setDraft(pluginId, null);
    },

    async setGrant(pluginId, access, granted) {
      const { [pluginId]: _previous, ...grantErrors } = state.grantErrors;
      emit({ grantErrors });
      const changing = account;
      const fail = (message: string): void => {
        if (account === changing) emit({ grantErrors: { ...state.grantErrors, [pluginId]: message } });
      };
      try {
        const response = await activation.request(`plugins/${pluginId}/grants`, { method: granted ? "POST" : "DELETE", body: { access: [access] } });
        if (response.status !== 200) return fail(messageOf(response.body, "The permission could not be changed."));
        const { granted: userGrants } = response.body as { readonly granted: readonly string[] };
        if (account === changing) emit({ plugins: state.plugins.map((plugin) => (plugin.pluginId === pluginId ? { ...plugin, userGrants } : plugin)) });
      } catch (error) {
        fail(error instanceof Error ? error.message : "The permission could not be changed.");
      }
    },

    hostCalls(pluginId) {
      const update = async (change: Partial<PluginEdit>): Promise<SettingsUpdateResult> => {
        const edit = mergeEdits(NO_EDIT, change);
        const result = await write(() => [[pluginId, edit]]);
        return result.ok ? { ok: true, settings: settingsSnapshot(state.configuration!, pluginId) } : result;
      };
      return {
        updateSettings: (patch, options) => update({ settings: { ...patch }, resets: [...(options?.reset ?? [])] }),
        resetSetting: (key) => update({ resets: [key] }),
      };
    },
  };
}
