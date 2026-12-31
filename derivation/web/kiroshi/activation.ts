// Live Kiroshi frontend activation controller: discovers `/kiroshi-config.json`, signs the user in
// through the system browser, keeps their session for each Controller origin on its own and
// separately from stock Desktop credentials, loads trusted pinned frontend plugin bundles only when
// active for the user, subscribes to live availability and configuration changes over the Controller
// WebSocket, connects the window's T3 Code servers that the user's plugins wait for, sends
// authenticated requests for the plugin settings page, routes live operation calls
// through `POST /api/v1/calls`, and tracks host-owned suspended contribution metadata and
// per-account widget visibility.
import {
  createRegistry,
  createSettingsSnapshot,
  EXTENSION_POINTS,
  type ActiveTarget,
  type DataOf,
  type DefinitionEntry,
  type ExtensionPointId,
  type OperationCallOptions,
  type OperationCallResult,
  type SettingsSnapshot,
  type ThreadRef,
  type UnavailableReason,
} from "../frontend-extensions/index.ts";
import { setKiroshiDefinitions } from "./registry-store.ts";

export const KIROSHI_CONFIG_PATH = "/kiroshi-config.json";
export const KIROSHI_PLUGINS_PATH = "/settings/plugins";
const SHOWN_STORAGE_KEY = "kiroshi:shown-contributions:v1";
export const KIROSHI_HIDDEN_STORAGE_KEY = "kiroshi:hidden-contributions:v1";
export const KIROSHI_API_VERSION = "1.6";
export const KIROSHI_API_VERSION_HEADER = "Kiroshi-Api-Version";

/** What the names of the window's servers may take of one request, below what the Controller reads. */
const NAMED_SERVERS_BYTES = 48 * 1024;

/** The servers' IDs, without the longest when there is no room for all. A server that is left out waits, and holds up neither the others nor the plugins. */
function namesThatFit(servers: readonly WindowServer[]): readonly string[] {
  const sizeOf = (id: string): number => new TextEncoder().encode(JSON.stringify(id)).length + 1;
  const ids = servers.map(({ environmentId }) => environmentId);
  let room = NAMED_SERVERS_BYTES;
  const fitting = new Set([...ids].sort((a, b) => sizeOf(a) - sizeOf(b)).filter((id) => (room -= sizeOf(id)) >= 0));
  return ids.filter((id) => fitting.has(id));
}

/** Where the window keeps its session, its last account and its pending sign-in with one Controller. */
export const kiroshiMemoryKey = (origin: string): string => `kiroshi:controller:v1:${origin}`;

/** How long the Controller has for a whole answer. A person can be waiting for it, with nothing else on the screen. */
const ANSWER_MS = 10_000;

const UNREACHABLE = "The Kiroshi Controller cannot be reached. Everything else in T3 Code works. Try again in a few minutes.";
const SIGN_IN_FAILED: Readonly<Record<string, string>> = {
  cancelled: "You did not finish signing in. Nothing changed.",
  provider_refused: "Your identity provider did not sign you in. Nothing changed.",
  expired: "The sign-in took too long. Start again.",
};

/** The address of Settings → Plugins, or of one plugin's page there. */
export function pluginSettingsHref(pluginId?: string): string {
  return pluginId ? `${KIROSHI_PLUGINS_PATH}/${pluginId}` : KIROSHI_PLUGINS_PATH;
}

export interface ServiceConfiguration {
  readonly kind: "kiroshi-service-configuration";
  readonly version: 1;
  readonly origin: string;
  readonly apiUrl: string;
  readonly eventsUrl: string;
  /** In 0.6 a provider could allow sign-in without requiring it. Earlier assets omit this flag. */
  readonly signInRequired?: boolean;
}

export interface KiroshiUser {
  readonly userId: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly owner: boolean;
}

export interface ActivePluginDescriptor {
  readonly icon?: string;
  readonly pluginId: string;
  readonly version: string;
  readonly integrity: string;
  readonly bundlePath: string;
  readonly apiBundlePath: string;
  readonly runtime: "javascript" | "wasm" | null;
  readonly activeTargets: readonly ActiveTarget[];
  readonly grants: {
    readonly required: readonly string[];
    readonly optional: readonly string[];
    readonly granted: readonly string[];
    readonly missingRequired: readonly string[];
  };
}

export interface SuspendedPluginDescriptor {
  readonly pluginId: string;
  readonly reason: UnavailableReason;
  readonly detail: string;
  readonly missingRequired?: readonly string[];
  readonly dependency?: string;
}

export interface ContributionDisplayMetadata {
  readonly pluginId: string;
  readonly id: string;
  readonly qualifiedId: string;
  readonly point: ExtensionPointId;
  readonly title: string;
  readonly order: number;
  readonly startsHidden?: boolean;
  /** A composer button's icon. */
  readonly icon?: string;
}

export interface SuspendedContributionNotice extends ContributionDisplayMetadata {
  readonly reason: UnavailableReason;
  readonly detail: string;
  readonly dependency?: string;
}

/** A T3 Code server of this window that the person's plugins wait for, because Kiroshi is not connected to it for them. */
export interface WaitingServer {
  readonly environmentId: string;
  readonly plugins: readonly string[];
  /** What has to change first. Without it, the server can be connected now. */
  readonly reason?: "ended" | "agent_pending" | "agent_disconnected" | "reconciling" | "server_unavailable" | "server_changed";
}

export interface ActivationManifest {
  readonly revision: number;
  readonly user: KiroshiUser;
  readonly plugins: readonly ActivePluginDescriptor[];
  readonly suspended: readonly SuspendedPluginDescriptor[];
  readonly waitingServers?: readonly WaitingServer[];
}

/** A T3 Code server of this window, and whether the window is connected to it now. */
export interface WindowServer {
  readonly environmentId: string;
  readonly label: string;
  readonly connected: boolean;
}

/** How connecting a server that the person's plugins wait for stands. `message` says what went wrong in `failed`. */
export interface ServerConnection extends Pick<WindowServer, "environmentId" | "label"> {
  readonly plugins: readonly string[];
  readonly state: "connecting" | "server_offline" | "no_access" | "failed" | Exclude<NonNullable<WaitingServer["reason"]>, "reconciling">;
  readonly message?: string;
}

interface ConnectionAttempt {
  readonly situation: string;
  problem?: Pick<ServerConnection, "state" | "message">;
}

/** T3 Code made no pairing link. `noAccess` when the person's own access to the server does not allow it. */
export class LinkRefused extends Error {
  readonly noAccess: boolean;
  constructor(message: string, noAccess: boolean) {
    super(message);
    this.noAccess = noAccess;
  }
}

/** A sign-in that waits for the browser. */
export interface PendingSignIn {
  readonly attemptId: string;
  readonly authorizationUrl: string;
}

/** What the window keeps about one Controller. It outlives the window and the app. */
interface ControllerMemory {
  readonly session?: string | undefined;
  /** The account last used here. A sign-in with another one is asked about before anything uses it. */
  readonly account?: string | undefined;
  /** Only the holder of the secret can finish the sign-in, so it stays out of the state and every address. */
  readonly signIn?: (PendingSignIn & { readonly secret: string }) | undefined;
}

export interface PluginLoadDiagnostic {
  readonly pluginId: string;
  readonly version: string;
  readonly message: string;
}

export type ActivationStatus =
  | "idle"
  | "unavailable"
  | "checking-session"
  | "signed-out"
  | "signing-in"
  | "signed-in"
  | "reconnecting";

export interface LiveActivationState {
  /** Changes on replacement, even when the account stays the same. */
  readonly signInSignal?: AbortSignal | undefined;
  readonly status: ActivationStatus;
  readonly config: ServiceConfiguration | null;
  readonly user: KiroshiUser | null;
  readonly revision: number;
  readonly pendingSignIn: PendingSignIn | null;
  /** The account a sign-in ended with, while the person has not yet said that it is theirs. */
  readonly accountToConfirm: KiroshiUser | null;
  readonly activePlugins: readonly ActivePluginDescriptor[];
  readonly suspendedByPlugin: Readonly<Record<string, SuspendedPluginDescriptor>>;
  readonly suspendedContributions: readonly SuspendedContributionNotice[];
  readonly shownContributions: readonly string[];
  readonly hiddenContributions: readonly string[];
  readonly loadDiagnostics: readonly PluginLoadDiagnostic[];
  readonly serverConnections: readonly ServerConnection[];
  readonly eventsConnected: boolean;
  /** Whether the Controller left the last request of a window without a session unanswered. With a session, the status says it. */
  readonly unanswered: boolean;
  /** Whether the session ended after the signed configuration was read, so that an owner can have changed since what it says. */
  readonly outdated: boolean;
  readonly lastError: string | null;
}

export class KiroshiOperationError extends Error {
  readonly code: string;
  readonly reason: string | undefined;
  readonly status: number;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: string,
    message: string,
    status: number,
    reason?: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "KiroshiOperationError";
    this.code = code;
    this.reason = reason;
    this.status = status;
    this.details = details;
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
}

export interface LiveActivationOptions {
  readonly configUrl?: string;
  readonly fetch?: typeof fetch;
  readonly webSocket?: (url: string) => WebSocketLike;
  readonly storage?: StorageLike | null;
  readonly openExternal?: (url: string) => void;
  readonly loadModule?: (plugin: ActivePluginDescriptor, context: { readonly config: ServiceConfiguration; readonly session: string }) => Promise<unknown>;
  readonly onDefinitionsChange?: (entries: readonly DefinitionEntry[]) => void;
  readonly pollIntervalMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly answerMs?: number;
}

export interface LiveActivationController {
  getState(): LiveActivationState;
  subscribe(listener: () => void): () => void;
  start(): Promise<void>;
  /** Opens the identity provider in the system browser. `lastError` says why when it cannot. */
  beginSignIn(): Promise<void>;
  cancelSignIn(): void;
  /** Finishes the pending sign-in with a link's value. Resolves to false, having done nothing, when another attempt or none is pending. */
  finishSignIn(attemptId: string, returnValue: string): Promise<boolean>;
  /** Finishes the pending sign-in with the code the browser shows. */
  enterSignInCode(typedCode: string): Promise<void>;
  /** Answers whether `accountToConfirm` is the person's own. */
  confirmAccount(mine: boolean): Promise<void>;
  setSession(token: string): Promise<boolean>;
  signOut(): Promise<void>;
  /** Reads the signed configuration again, because an owner can have changed what it says, or nobody answered before. */
  readConfiguration(): Promise<void>;
  /**
   * Names the T3 Code servers of this window. The Controller says which of them the person's plugins wait
   * for, and the runtime connects those with a pairing link from `makeLink`, which uses the person's own access.
   */
  setServers(servers: readonly WindowServer[], makeLink: (environmentId: string) => Promise<string>): void;
  refresh(): Promise<void>;
  callOperation<Result = unknown>(pluginId: string, operation: string, options: OperationCallOptions): Promise<OperationCallResult<Result>>;
  /**
   * Sends one API request with the user's session. Rejects when the service cannot be reached or
   * the session ended, which also moves this runtime to the matching state.
   */
  request(path: string, options?: { readonly method?: string; readonly body?: unknown; readonly apiVersion?: string }): Promise<{ readonly status: number; readonly body: unknown }>;
  /** Called when the user's configuration, plugins or targets may have changed on the Controller. */
  onServiceChange(listener: () => void): () => void;
  activeTargets(pluginId: string): readonly ActiveTarget[];
  onActiveTargetsChange(pluginId: string, listener: (targets: readonly ActiveTarget[]) => void): () => void;
  /** Returns this plugin's latest effective settings snapshot, or null while configuration has not loaded. */
  pluginSettings(pluginId: string): SettingsSnapshot | null;
  /** Subscribes to live updates of one plugin's effective settings snapshot. */
  onPluginSettingsChange(pluginId: string, listener: (settings: SettingsSnapshot | null) => void): () => void;
  /** Calls `listener` when this plugin's data of a thread, the team or the person may have changed. */
  onDataChange(pluginId: string, of: DataOf, listener: () => void): () => void;
  /** Feeds a freshly loaded or saved `GET /api/configuration` payload into the cached per-plugin snapshots. */
  syncConfiguration(configuration: unknown): void;
  suspensionReason(pluginId: string): UnavailableReason | null;
  suspensionDetail(pluginId: string): SuspendedPluginDescriptor | null;
  isContributionHidden(qualifiedId: string): boolean;
  hideContribution(qualifiedId: string): void;
  showContribution(qualifiedId: string): void;
  resetContributionVisibility(qualifiedIds: readonly string[]): void;
  close(): void;
}

function isServiceConfiguration(value: unknown): value is ServiceConfiguration {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.kind === "kiroshi-service-configuration" &&
    candidate.version === 1 &&
    typeof candidate.origin === "string" &&
    typeof candidate.apiUrl === "string" &&
    typeof candidate.eventsUrl === "string"
  );
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function defaultOpenExternal(url: string): void {
  if (typeof window === "undefined") return;
  const bridge = (window as unknown as { desktopBridge?: { openExternal?: (target: string) => unknown } }).desktopBridge;
  if (typeof bridge?.openExternal === "function") {
    void Promise.resolve(bridge.openExternal(url)).catch(() => {});
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function defaultLoadModule(plugin: ActivePluginDescriptor): Promise<unknown> {
  const base = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1";
  const url = new URL(plugin.bundlePath, base);
  url.searchParams.set("h", plugin.integrity.slice(0, 24));
  // Native browser ESM import of the signed same-origin plugin asset.
  return import(/* @vite-ignore */ url.href);
}

function defaultWebSocket(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}

type StoredVisibilityMap = Record<string, Record<string, string[]>>;

function readVisibilityStore(storage: StorageLike | null, key: string): StoredVisibilityMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { readonly v?: unknown; readonly byAccount?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1 || typeof parsed.byAccount !== "object" || parsed.byAccount === null) {
      return {};
    }
    const result: StoredVisibilityMap = {};
    for (const [origin, users] of Object.entries(parsed.byAccount as Record<string, unknown>)) {
      if (typeof users !== "object" || users === null || Array.isArray(users)) continue;
      const cleanedUsers: Record<string, string[]> = {};
      for (const [userId, ids] of Object.entries(users as Record<string, unknown>)) {
        if (!Array.isArray(ids)) continue;
        const valid = ids.filter((item): item is string => typeof item === "string" && item.length > 0);
        if (valid.length > 0) cleanedUsers[userId] = valid;
      }
      if (Object.keys(cleanedUsers).length > 0) result[origin] = cleanedUsers;
    }
    return result;
  } catch {
    return {};
  }
}

function writeVisibilityStore(storage: StorageLike | null, key: string, map: StoredVisibilityMap): void {
  if (!storage) return;
  try {
    if (Object.keys(map).length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify({ v: 1, byAccount: map }));
  } catch {
    // Ignore storage failures.
  }
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareContributionMeta(a: ContributionDisplayMetadata, b: ContributionDisplayMetadata): number {
  return a.order - b.order || compareCodePoints(a.pluginId, b.pluginId) || compareCodePoints(a.id, b.id);
}

export function createLiveActivation(options: LiveActivationOptions = {}): LiveActivationController {
  const doFetch = options.fetch ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
  const openSocket = options.webSocket ?? defaultWebSocket;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const openExternal = options.openExternal ?? defaultOpenExternal;
  const loadModule = options.loadModule ?? ((plugin) => defaultLoadModule(plugin));
  const onDefinitionsChange = options.onDefinitionsChange ?? setKiroshiDefinitions;
  const configUrl = options.configUrl ?? KIROSHI_CONFIG_PATH;
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const reconnectBaseMs = options.reconnectBaseMs ?? 500;
  const reconnectMaxMs = options.reconnectMaxMs ?? 5_000;
  const answerMs = options.answerMs ?? ANSWER_MS;

  let closed = false;
  let sessionToken: string | null = null;
  let memory: ControllerMemory = {};
  /** The session of `accountToConfirm`, which is nowhere else until the person agrees. */
  let unconfirmedToken: string | null = null;
  /** The sign-in whose value is on its way to the Controller. */
  let finishing: ControllerMemory["signIn"];
  let signInQuestions = 0;
  /** Counts the requests that say whether the Controller answers. An answer counts only when no later one was heard. */
  let questions = 0;
  let heard = 0;
  let configurationRead = 0;
  let starting: Promise<void> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let ws: WebSocketLike | null = null;
  let wsSubscriptionId: string | null = null;
  let refreshSequence = 0;
  let authGeneration = 0;
  let activeAccountKey: string | null = null;
  let pluginSignIn: AbortController | undefined;
  let windowServers: readonly WindowServer[] = [];
  let waitingServers: readonly WaitingServer[] = [];
  let makeLink: ((environmentId: string) => Promise<string>) | null = null;
  /** The last situation each server was tried in, and what came of it. */
  const attempts = new Map<string, ConnectionAttempt>();
  const connecting = new Set<string>();

  const loadedModules = new Map<string, DefinitionEntry>();
  const activeTargetMap = new Map<string, readonly ActiveTarget[]>();
  const targetListeners = new Map<string, Set<(targets: readonly ActiveTarget[]) => void>>();
  const pluginSettingsMap = new Map<string, SettingsSnapshot>();
  const pluginSettingsKeys = new Map<string, string>();
  const pluginSettingsListeners = new Map<string, Set<(settings: SettingsSnapshot | null) => void>>();
  const dataListeners = new Set<{ readonly pluginId: string; readonly of: DataOf; readonly listener: () => void }>();
  let configurationLoaded = false;
  let lastConfigurationRevisions = { baseRevision: 0, personalRevision: 0 };
  let lastAppliedPersonalRevision = 0;
  let lastAppliedLatestBaseRevision: number | null = null;
  let configurationSequence = 0;
  const previouslySeenPlugins = new Set<string>();
  const knownContributionsByPlugin = new Map<string, readonly ContributionDisplayMetadata[]>();
  const stateListeners = new Set<() => void>();
  const serviceListeners = new Set<() => void>();
  const inFlightCalls = new Set<AbortController>();

  let state: LiveActivationState = Object.freeze({
    status: "idle",
    config: null,
    user: null,
    revision: 0,
    pendingSignIn: null,
    accountToConfirm: null,
    activePlugins: Object.freeze([]),
    suspendedByPlugin: Object.freeze({}),
    suspendedContributions: Object.freeze([]),
    hiddenContributions: Object.freeze([]),
    shownContributions: Object.freeze([]),
    loadDiagnostics: Object.freeze([]),
    serverConnections: Object.freeze([]),
    eventsConnected: false,
    unanswered: false,
    outdated: false,
    lastError: null,
  });

  /**
   * Sends one request to the Controller. Rejects when the whole answer does not come, not in time, or not from the
   * Controller: while that is away, a gateway before it can answer with an error or a page of its own. The Controller
   * answers with a JSON object, and gives a code with each failure of its own.
   */
  async function send(
    url: URL | string,
    init: RequestInit,
    { limited = true, allowMissingSession = false }: { limited?: boolean | undefined; allowMissingSession?: boolean } = {},
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly type: string; readonly body: unknown }> {
    const response = await doFetch!(url, limited ? { ...init, signal: AbortSignal.timeout(answerMs) } : init);
    const body: unknown = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    const { ok, status } = response;
    const type = response.headers?.get?.("content-type") ?? "";
    const failure = (body as { readonly error?: { readonly code?: unknown } } | null)?.error;
    // The signed configuration is a file, and a folder without Kiroshi answers for it with a page.
    const own = status >= 500 ? typeof failure?.code === "string" : (typeof body === "object" && body !== null) || (url === configUrl && !type.includes("json"));
    // A Controller serving only the frontend has no session endpoint.
    if (!own && !(allowMissingSession && status === 404 && type.startsWith("text/plain"))) throw new TypeError(`The Kiroshi Controller did not answer (HTTP ${status}).`);
    return { ok, status, type, body };
  }

  function emitState(patch: Partial<LiveActivationState>): void {
    state = Object.freeze({ ...state, ...patch });
    for (const listener of [...stateListeners]) {
      try {
        listener();
      } catch {
        // State listeners must not break the activation runtime.
      }
    }
  }

  function notifyServiceChange(): void {
    for (const listener of [...serviceListeners]) listener();
  }

  function buildSuspendedContributions(
    suspendedByPlugin: Readonly<Record<string, SuspendedPluginDescriptor>>,
    activeIds: ReadonlySet<string>,
  ): readonly SuspendedContributionNotice[] {
    const notices: SuspendedContributionNotice[] = [];
    for (const [pluginId, suspended] of Object.entries(suspendedByPlugin)) {
      if (activeIds.has(pluginId)) continue;
      const contributions = knownContributionsByPlugin.get(pluginId);
      if (!contributions) continue;
      for (const item of contributions) {
        notices.push(
          Object.freeze({
            ...item,
            reason: suspended.reason,
            detail: suspended.detail,
            ...(suspended.dependency !== undefined ? { dependency: suspended.dependency } : {}),
          }),
        );
      }
    }
    notices.sort(compareContributionMeta);
    return Object.freeze(notices);
  }

  /** Answers why the registry refuses a bundle, by plugin ID. It takes a definition whole or not at all. */
  function recordActiveContributionMetadata(entries: readonly DefinitionEntry[]): ReadonlyMap<string, string> {
    if (entries.length === 0) return new Map();
    const validated = createRegistry(entries);
    const byPlugin = new Map<string, ContributionDisplayMetadata[]>();
    for (const point of EXTENSION_POINTS) {
      for (const record of validated.contributions(point)) {
        const list = byPlugin.get(record.pluginId) ?? [];
        list.push(
          Object.freeze({
            pluginId: record.pluginId,
            id: record.id,
            qualifiedId: record.qualifiedId,
            point: record.point,
            title: record.title,
            order: record.order,
            ...(record.startsHidden ? { startsHidden: true } : {}),
            ...("icon" in record && record.icon !== undefined ? { icon: record.icon } : {}),
          }),
        );
        byPlugin.set(record.pluginId, list);
      }
    }
    for (const [pluginId, list] of byPlugin) {
      list.sort(compareContributionMeta);
      knownContributionsByPlugin.set(pluginId, Object.freeze(list));
    }
    return new Map(validated.diagnostics.flatMap(({ pluginId, message }) => (pluginId === undefined ? [] : [[pluginId, message] as const])));
  }

  function notifyTargets(pluginId: string, nextTargets: readonly ActiveTarget[]): void {
    const prev = activeTargetMap.get(pluginId);
    const prevKey = prev ? JSON.stringify(prev) : null;
    const nextKey = JSON.stringify(nextTargets);
    if (nextTargets.length === 0) activeTargetMap.delete(pluginId);
    else activeTargetMap.set(pluginId, Object.freeze(nextTargets.map((target) => Object.freeze({ ...target }))));
    if (prevKey === nextKey) return;
    const listeners = targetListeners.get(pluginId);
    if (!listeners) return;
    const frozen = activeTargetMap.get(pluginId) ?? Object.freeze([]);
    for (const listener of [...listeners]) {
      try {
        listener(frozen);
      } catch {
        // Contribution target listeners are isolated from the runtime.
      }
    }
  }

  function notifyPluginSettings(pluginId: string, next: SettingsSnapshot | null): void {
    const prevKey = pluginSettingsKeys.get(pluginId) ?? null;
    const nextKey = next === null ? null : JSON.stringify(next);
    if (next === null) {
      pluginSettingsMap.delete(pluginId);
      pluginSettingsKeys.delete(pluginId);
    } else {
      pluginSettingsMap.set(pluginId, next);
      pluginSettingsKeys.set(pluginId, nextKey!);
    }
    if (prevKey === nextKey) return;
    const listeners = pluginSettingsListeners.get(pluginId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // Contribution settings listeners are isolated from the runtime.
      }
    }
  }

  function clearPluginSettings(): void {
    configurationLoaded = false;
    lastConfigurationRevisions = { baseRevision: 0, personalRevision: 0 };
    lastAppliedPersonalRevision = 0;
    lastAppliedLatestBaseRevision = null;
    configurationSequence += 1;
    const ids = new Set([...pluginSettingsMap.keys(), ...pluginSettingsListeners.keys()]);
    for (const pluginId of ids) notifyPluginSettings(pluginId, null);
  }

  function applyConfigurationPayload(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const candidate = raw as {
      readonly personal?: { readonly revision?: unknown };
      readonly session?: { readonly latestBaseRevision?: unknown };
      readonly base?: { readonly latest?: { readonly revision?: unknown } };
      readonly effective?: {
        readonly baseRevision?: unknown;
        readonly personalRevision?: unknown;
        readonly plugins?: Readonly<Record<string, { readonly settings?: unknown; readonly provenance?: unknown }>>;
      };
      readonly conflicts?: readonly Readonly<Record<string, unknown>>[];
    };
    const effective = candidate.effective;
    if (!effective || typeof effective !== "object" || typeof effective.baseRevision !== "number" || typeof effective.personalRevision !== "number") return;
    // Order snapshots by the session's monotonic personal revision (and latest published base
    // revision when personal revision ties) rather than `effective.baseRevision`, because a
    // legitimate configuration rollback can lower `effective.baseRevision` while advancing
    // `personal.revision`.
    const currentPersonalRevision =
      typeof candidate.personal?.revision === "number" ? candidate.personal.revision : effective.personalRevision;
    const currentLatestBaseRevision =
      typeof candidate.session?.latestBaseRevision === "number"
        ? candidate.session.latestBaseRevision
        : typeof candidate.base?.latest?.revision === "number"
          ? candidate.base.latest.revision
          : null;
    if (configurationLoaded) {
      if (currentPersonalRevision < lastAppliedPersonalRevision) return;
      if (
        currentPersonalRevision === lastAppliedPersonalRevision &&
        currentLatestBaseRevision !== null &&
        lastAppliedLatestBaseRevision !== null &&
        currentLatestBaseRevision < lastAppliedLatestBaseRevision
      ) {
        return;
      }
    }
    const plugins = effective.plugins && typeof effective.plugins === "object" ? effective.plugins : {};
    const conflicts = Array.isArray(candidate.conflicts) ? candidate.conflicts : [];
    configurationLoaded = true;
    lastAppliedPersonalRevision = currentPersonalRevision;
    if (currentLatestBaseRevision !== null) {
      lastAppliedLatestBaseRevision = Math.max(lastAppliedLatestBaseRevision ?? 0, currentLatestBaseRevision);
    }
    lastConfigurationRevisions = { baseRevision: effective.baseRevision, personalRevision: effective.personalRevision };
    const pluginIds = new Set([
      ...Object.keys(plugins),
      ...pluginSettingsMap.keys(),
      ...pluginSettingsListeners.keys(),
      ...previouslySeenPlugins,
    ]);
    for (const pluginId of pluginIds) {
      const entry = Object.hasOwn(plugins, pluginId) ? plugins[pluginId] : undefined;
      try {
        const snapshot = createSettingsSnapshot({
          effective: entry?.settings ?? {},
          provenance: entry?.provenance ?? { enabled: null, settings: {} },
          conflicts: conflicts.filter((item) => item && typeof item === "object" && item.pluginId === pluginId),
          revisions: { baseRevision: effective.baseRevision, personalRevision: effective.personalRevision },
        });
        notifyPluginSettings(pluginId, snapshot);
      } catch {
        // Ignore malformed per-plugin snapshot payloads.
      }
    }
  }

  async function refreshConfiguration(expectedGen = authGeneration): Promise<void> {
    if (closed || !state.config || !sessionToken || !doFetch) return;
    const seq = ++configurationSequence;
    const token = sessionToken;
    const config = state.config;
    try {
      const response = await send(new URL("configuration", config.apiUrl), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (closed || seq !== configurationSequence || expectedGen !== authGeneration || token !== sessionToken) return;
      if (response.status === 401) {
        transitionSignedOut("Your Kiroshi session expired. Sign in again.");
        return;
      }
      if (!response.ok) return;
      applyConfigurationPayload(response.body);
    } catch {
      // Configuration refresh failures are non-fatal for activation; callers keep last snapshot.
    }
  }

  function clearPolling(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function clearReconnect(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function closeSocket(): void {
    clearReconnect();
    const current = ws;
    ws = null;
    wsSubscriptionId = null;
    if (current) {
      try {
        current.close(1000, "closed");
      } catch {
        // Ignore close errors.
      }
    }
  }

  function abortInFlightCalls(): void {
    for (const controller of [...inFlightCalls]) {
      controller.abort();
    }
    inFlightCalls.clear();
  }

  /** Takes over the configuration, and with it what this window keeps for its Controller and no other. */
  function adoptConfig(config: ServiceConfiguration): void {
    memory = {};
    try {
      const kept: unknown = JSON.parse(storage?.getItem(kiroshiMemoryKey(config.origin)) ?? "null");
      if (typeof kept === "object" && kept !== null) memory = kept;
    } catch {
      // Unreadable storage counts as empty.
    }
    // Publish the next step before clearing an outage. The session check may take seconds.
    emitState({ config, outdated: false, status: memory.session ? "checking-session" : "signed-out" });
    // A stored session may still be valid when sign-in is optional or the Controller predates the flag.
    if (config.signInRequired === undefined && memory.signIn) remember({ signIn: undefined });
  }

  function remember(change: ControllerMemory): void {
    memory = { ...memory, ...change };
    if (!storage || !state.config) return;
    try {
      storage.setItem(kiroshiMemoryKey(state.config.origin), JSON.stringify(memory));
    } catch {
      // The window goes on with what it holds.
    }
  }

  function readChoices(origin: string, userId: string) {
    const choices = (key: string) => Object.freeze(readVisibilityStore(storage, key)[origin]?.[userId] ?? []);
    return {
      hiddenContributions: choices(KIROSHI_HIDDEN_STORAGE_KEY),
      shownContributions: choices(SHOWN_STORAGE_KEY),
    };
  }

  function onStorage(event: StorageEvent) {
    if (!state.config || !state.user || !storage || (event.storageArea && event.storageArea !== storage)) return;
    if (event.key !== null && event.key !== KIROSHI_HIDDEN_STORAGE_KEY && event.key !== SHOWN_STORAGE_KEY) return;
    const next = readChoices(state.config.origin, state.user.userId);
    if (JSON.stringify(next.hiddenContributions) !== JSON.stringify(state.hiddenContributions) ||
        JSON.stringify(next.shownContributions) !== JSON.stringify(state.shownContributions)) {
      emitState(next);
    }
  }

  // Like panel storage, merge only the changed IDs into the latest saved choices.
  // Another window may have written before its storage event reached this one.
  function setVisibility(ids: readonly string[], visible?: boolean): void {
    if (ids.length === 0) return;
    const changed = new Set(ids);
    function update(key: string, current: readonly string[], include: boolean) {
      const store = readVisibilityStore(storage, key);
      const origin = state.config?.origin;
      const userId = state.user?.userId;
      const saved = storage && origin && userId ? store[origin]?.[userId] ?? [] : current;
      const next = saved.filter((item) => !changed.has(item));
      if (include) next.push(...changed);
      if (storage && origin && userId) {
        if (next.length) {
          store[origin] = { ...store[origin], [userId]: next };
        } else if (store[origin]) {
          delete store[origin][userId];
          if (!Object.keys(store[origin]).length) delete store[origin];
        }
        writeVisibilityStore(storage, key, store);
      }
      return Object.freeze(next);
    }
    emitState({
      hiddenContributions: update(KIROSHI_HIDDEN_STORAGE_KEY, state.hiddenContributions, visible === false),
      shownContributions: update(SHOWN_STORAGE_KEY, state.shownContributions, visible === true),
    });
  }

  function endPluginSignIn(): void {
    pluginSignIn?.abort();
    pluginSignIn = undefined;
    abortInFlightCalls();
  }

  // After an outage during restore, the activation manifest can be the first answer naming the person.
  function selectPluginSignIn(origin: string, user: KiroshiUser, token: string): AbortSignal {
    const nextAccountKey = `${origin}\u0000${user.userId}`;
    const changedAccount = activeAccountKey !== null && activeAccountKey !== nextAccountKey;
    if (pluginSignIn && (token !== sessionToken || changedAccount)) {
      // A replacement need not pass through signed-out. Retire the old contributions before fetching new settings.
      endPluginSignIn();
      onDefinitionsChange([]);
      clearPluginSettings();
      activeTargetMap.clear();
    }
    if (changedAccount) {
      previouslySeenPlugins.clear();
      knownContributionsByPlugin.clear();
    }
    activeAccountKey = nextAccountKey;
    pluginSignIn ??= new AbortController();
    return pluginSignIn.signal;
  }

  /** `unanswered` is what the window knows of the Controller at that moment. */
  function transitionSignedOut(reasonMessage: string | null = null, unanswered = false): void {
    const outdated = state.outdated || sessionToken !== null;
    if (sessionToken !== null) {
      // The owner can have changed it meanwhile, so only what is asked from now on says what comes first.
      configurationRead = questions + 1;
      void readConfiguration();
    }
    authGeneration += 1;
    refreshSequence += 1;
    clearPolling();
    closeSocket();
    sessionToken = null;
    endPluginSignIn();
    remember({ session: undefined });
    waitingServers = [];
    loadedModules.clear();

    const suspended: Record<string, SuspendedPluginDescriptor> = {};
    for (const pluginId of previouslySeenPlugins) {
      suspended[pluginId] = Object.freeze({
        pluginId,
        reason: "signed-out",
        detail: "signed_out",
      });
      notifyTargets(pluginId, []);
    }
    for (const pluginId of [...activeTargetMap.keys()]) {
      notifyTargets(pluginId, []);
    }
    clearPluginSettings();

    const suspendedContributions = buildSuspendedContributions(suspended, new Set());
    onDefinitionsChange([]);
    emitState({
      status: state.config ? "signed-out" : "unavailable",
      user: null,
      signInSignal: undefined,
      pendingSignIn: null,
      activePlugins: Object.freeze([]),
      suspendedByPlugin: Object.freeze(suspended),
      suspendedContributions,
      hiddenContributions: Object.freeze([]),
      shownContributions: Object.freeze([]),
      loadDiagnostics: Object.freeze([]),
      eventsConnected: false,
      unanswered,
      outdated,
      lastError: reasonMessage,
    });
    updateServers();
  }

  /** Pauses the plugins and asks again until the Controller answers. */
  function transitionUnreachable(reasonMessage: string): void {
    const suspended: Record<string, SuspendedPluginDescriptor> = { ...state.suspendedByPlugin };
    for (const plugin of state.activePlugins) {
      suspended[plugin.pluginId] = Object.freeze({
        pluginId: plugin.pluginId,
        reason: "server-unreachable",
        detail: "controller_unreachable",
      });
      notifyTargets(plugin.pluginId, []);
    }
    const suspendedContributions = buildSuspendedContributions(suspended, new Set());
    onDefinitionsChange([]);
    emitState({
      status: sessionToken ? "reconnecting" : state.status,
      activePlugins: Object.freeze([]),
      suspendedByPlugin: Object.freeze(suspended),
      suspendedContributions,
      lastError: reasonMessage,
    });
    updateServers();
    scheduleReconnect(authGeneration);
  }

  /**
   * Says how each server that the person's plugins wait for stands, and connects those that can be. A server
   * is tried once in each situation, so an attempt that failed is repeated only when something about it changes.
   * An attempt is dropped once its server waits no longer, leaves the window or belongs to another session.
   */
  function updateServers(): void {
    const waiting = (state.status === "signed-in" ? waitingServers : []).flatMap((entry) => {
      const server = windowServers.find((candidate) => candidate.environmentId === entry.environmentId);
      return server ? [{ entry, server }] : [];
    });
    for (const environmentId of attempts.keys()) if (!waiting.some(({ entry }) => entry.environmentId === environmentId)) attempts.delete(environmentId);
    const serverConnections = waiting.map(({ entry, server: { label, connected } }): ServerConnection => {
      const { environmentId, plugins, reason } = entry;
      const situation = JSON.stringify([entry, connected]);
      let attempt = attempts.get(environmentId);
      if (attempt?.situation !== situation && !connecting.has(environmentId)) {
        attempt = { situation };
        attempts.set(environmentId, attempt);
        if (reason === undefined && connected) void connectServer(environmentId, attempt);
      }
      const stands = reason === undefined && !connected ? "server_offline" : reason === undefined || reason === "reconciling" ? "connecting" : reason;
      return Object.freeze({ environmentId, label, plugins, state: stands, ...attempt?.problem });
    });
    if (serverConnections.length + state.serverConnections.length > 0) emitState({ serverConnections: Object.freeze(serverConnections) });
  }

  /** Lets Kiroshi reach a server for the person: T3 Code makes a link that works once, and the Controller gives it to the Agent beside the server. */
  async function connectServer(environmentId: string, attempt: ConnectionAttempt): Promise<void> {
    connecting.add(environmentId);
    try {
      const link = await makeLink!(environmentId);
      // The attempt can have been dropped meanwhile. The link then goes nowhere and expires.
      if (attempts.get(environmentId) === attempt) {
        // The Agent has longer than a person would wait, and nobody does.
        const { status, body } = await request("pairings", { method: "POST", body: { environmentId, link }, redirect: "error", limited: false });
        const error = (body as { readonly error?: { readonly code?: string; readonly message?: string } } | null)?.error;
        if (status !== 201 && error?.code !== "already_paired") attempt.problem = { state: "failed", message: error?.message ?? `The Kiroshi Controller answered HTTP ${status}.` };
      }
    } catch (error) {
      attempt.problem = error instanceof LinkRefused && error.noAccess ? { state: "no_access" } : { state: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    // The answer says that the server waits no longer, or what stops it now.
    await refresh();
    connecting.delete(environmentId);
    updateServers();
  }

  /** Tells the plugin's listeners whose data was written. One for a thread hears that thread, or every thread when it names none. */
  function notifyData({ pluginId, owner, thread }: { readonly pluginId?: unknown; readonly owner?: unknown; readonly thread?: unknown }): void {
    const written = thread as ThreadRef | undefined;
    for (const entry of [...dataListeners]) {
      if (entry.pluginId !== pluginId || entry.of.owner !== owner) continue;
      const wanted = entry.of.owner === "thread" ? entry.of.thread : undefined;
      if (!wanted || (wanted.environmentId === written?.environmentId && wanted.threadId === written?.threadId)) entry.listener();
    }
  }

  function scheduleReconnect(expectedGen: number): void {
    if (closed || expectedGen !== authGeneration || !sessionToken || !state.config || reconnectTimer !== null) return;
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * Math.max(1, 2 ** reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed || expectedGen !== authGeneration || !sessionToken || !state.config) return;
      connectEvents(expectedGen);
      void refresh();
    }, delay);
  }

  function connectEvents(expectedGen: number): void {
    if (closed || expectedGen !== authGeneration || !sessionToken || !state.config || ws !== null) return;
    const token = sessionToken;
    let socket: WebSocketLike;
    try {
      socket = openSocket(state.config.eventsUrl);
    } catch {
      scheduleReconnect(expectedGen);
      return;
    }
    ws = socket;
    const subId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `avail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    wsSubscriptionId = subId;
    const configurationSubId = `${subId}-configuration`;
    const pluginsSubId = `${subId}-plugins`;
    const dataSubId = `${subId}-data`;

    socket.addEventListener("open", () => {
      if (ws !== socket || expectedGen !== authGeneration) return;
      socket.send(JSON.stringify({ type: "hello", apiVersion: KIROSHI_API_VERSION, session: token }));
    });

    socket.addEventListener("message", ({ data }) => {
      if (ws !== socket || expectedGen !== authGeneration) return;
      let msg: Record<string, unknown> | null = null;
      try {
        msg = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === "welcome") {
        reconnectAttempt = 0;
        socket.send(JSON.stringify({ type: "subscribe", subscriptionId: subId, topic: "availability" }));
        socket.send(JSON.stringify({ type: "subscribe", subscriptionId: configurationSubId, topic: "configuration" }));
        socket.send(JSON.stringify({ type: "subscribe", subscriptionId: pluginsSubId, topic: "plugins" }));
        socket.send(JSON.stringify({ type: "subscribe", subscriptionId: dataSubId, topic: "data" }));
        return;
      }
      if (msg.type === "subscribed" && msg.subscriptionId === configurationSubId) {
        // Covers a change made between the page's last load and this subscription.
        if (state.activePlugins.length > 0 || pluginSettingsListeners.size > 0 || configurationLoaded) {
          void refreshConfiguration(expectedGen);
        }
        notifyServiceChange();
        return;
      }
      if (msg.type === "subscribed" && msg.subscriptionId === pluginsSubId) {
        // Read what changed before this subscription, including while the socket was disconnected.
        notifyServiceChange();
        return;
      }
      if (msg.type === "subscribed" && msg.subscriptionId === dataSubId) {
        // Anything can have been written before this subscription, also while the connection was away.
        for (const { listener } of [...dataListeners]) listener();
        return;
      }
      if (msg.type === "subscribed" && msg.subscriptionId === subId) {
        emitState({ eventsConnected: true });
        // Reconcile any activation changes that occurred between the initial HTTP fetch and subscription ack.
        void refresh();
        return;
      }
      if (msg.type === "event") {
        const event = msg.event as Record<string, unknown> | undefined;
        if (event?.topic === "data") {
          notifyData(event);
          return;
        }
        if (event?.topic === "availability") void refresh();
        if (event?.topic === "configuration" && (state.activePlugins.length > 0 || pluginSettingsListeners.size > 0 || configurationLoaded)) {
          void refreshConfiguration(expectedGen);
        }
        const pluginsChanged = msg.subscriptionId === pluginsSubId && event?.topic === "plugins"
          && (event.change === "update_changed" || event.change === "updated" || event.change === "installed" || event.change === "removed");
        if (event?.topic === "availability" || event?.topic === "configuration" || pluginsChanged) notifyServiceChange();
        return;
      }
      if (msg.type === "error") {
        const error = msg.error as { readonly code?: string; readonly message?: string } | undefined;
        if (error?.code === "unauthenticated") {
          transitionSignedOut(error.message ?? "Your Kiroshi session ended.");
        }
      }
    });

    socket.addEventListener("close", () => {
      if (ws !== socket) return;
      ws = null;
      wsSubscriptionId = null;
      emitState({ eventsConnected: false });
      if (!closed && expectedGen === authGeneration && sessionToken) {
        scheduleReconnect(expectedGen);
      }
    });

    socket.addEventListener("error", () => {
      // Close event handles reconnect scheduling.
    });
  }

  /** `answered` is false when nobody said whether a Kiroshi service serves this window. */
  async function discoverConfig(): Promise<{ readonly answered: boolean; readonly config: ServiceConfiguration | null }> {
    if (!doFetch) return { answered: true, config: null };
    try {
      const { ok, type, body } = await send(configUrl, { cache: "no-store" });
      return { answered: true, config: ok && (!type || type.includes("json")) && isServiceConfiguration(body) ? body : null };
    } catch {
      return { answered: false, config: null };
    }
  }

  async function readConfiguration(): Promise<void> {
    const question = (questions += 1);
    const { answered, config } = await discoverConfig();
    if (closed || question < configurationRead) return;
    configurationRead = question;
    if (state.config && (!config || config.origin === state.config.origin || state.status !== "signed-out")) {
      if (config?.origin === state.config.origin) emitState({ config, outdated: false });
      return noteAnswer(question, config !== null);
    }
    if (config) adoptConfig(config);
    noteAnswer(question, answered);
    if (!config) return emitState({ status: "unavailable", user: null });
    const { session, signIn } = memory;
    if (session) await validateAndActivate(session, ++authGeneration, { allowNetworkRetry: true });
    else if (signIn) waitForBrowser(signIn);
  }

  function noteAnswer(question: number, answered: boolean): void {
    if (question < heard) return;
    heard = question;
    // What the last failure said ends with the outage.
    if (state.unanswered === answered) emitState({ unanswered: !answered, ...(answered && state.lastError === UNREACHABLE ? { lastError: null } : {}) });
  }

  async function refresh(): Promise<void> {
    if (closed || !state.config || !sessionToken || !doFetch) return;
    const seq = ++refreshSequence;
    const token = sessionToken;
    const gen = authGeneration;
    const config = state.config;
    const isStale = () => closed || seq !== refreshSequence || gen !== authGeneration || token !== sessionToken;

    let response: Awaited<ReturnType<typeof send>>;
    try {
      response = await send(new URL("frontend/activation", config.apiUrl), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ servers: namesThatFit(windowServers) }),
      });
    } catch {
      if (isStale()) return;
      transitionUnreachable("The Kiroshi service is temporarily unreachable.");
      return;
    }
    if (isStale()) return;

    if (response.status === 401) {
      transitionSignedOut("Your Kiroshi session expired. Sign in again.");
      return;
    }
    if (!response.ok) {
      transitionUnreachable(`Failed to refresh Kiroshi plugins (HTTP ${response.status}).`);
      return;
    }

    const manifest = response.body as ActivationManifest | null;
    if (typeof manifest?.user?.userId !== "string" || !Array.isArray(manifest.plugins) || !Array.isArray(manifest.suspended)) {
      transitionUnreachable("The Kiroshi service returned an unexpected activation payload.");
      return;
    }

    const signInSignal = selectPluginSignIn(config.origin, manifest.user, token);
    const desiredKeys = new Set<string>();
    const activeEntries: DefinitionEntry[] = [];
    const diagnostics: PluginLoadDiagnostic[] = [];
    const activeIds = new Set<string>();

    for (const plugin of manifest.plugins) {
      if (isStale()) return;
      previouslySeenPlugins.add(plugin.pluginId);
      activeIds.add(plugin.pluginId);
      const cacheKey = `${plugin.pluginId}@${plugin.version}@${plugin.integrity}`;
      desiredKeys.add(cacheKey);
      let entry = loadedModules.get(cacheKey);
      if (!entry) {
        try {
          const mod = (await loadModule(plugin, { config, session: token })) as { readonly default?: unknown } | null;
          if (isStale()) return;
          const definition = mod && typeof mod === "object" && "default" in mod ? mod.default : mod;
          const declaredId =
            typeof definition === "object" && definition !== null
              ? (definition as Record<string, unknown>).pluginId
              : undefined;
          if (declaredId !== plugin.pluginId) {
            diagnostics.push({
              pluginId: plugin.pluginId,
              version: plugin.version,
              message: `Frontend bundle declared pluginId ${JSON.stringify(declaredId)}, expected ${JSON.stringify(plugin.pluginId)}.`,
            });
            continue;
          }
          entry = {
            source: `${plugin.pluginId}@${plugin.version}`,
            definition,
          };
          loadedModules.set(cacheKey, entry);
        } catch (error) {
          if (isStale()) return;
          diagnostics.push({
            pluginId: plugin.pluginId,
            version: plugin.version,
            message: error instanceof Error ? error.message : "Failed to load frontend plugin module.",
          });
          continue;
        }
      }
      activeEntries.push({ ...entry, signInSignal, ...(plugin.icon && { packageIcon: plugin.icon }), granted: plugin.grants?.granted ?? [] });
    }

    if (isStale()) return;

    // Evict modules that are no longer active or whose pinned version/integrity changed.
    for (const key of [...loadedModules.keys()]) {
      if (!desiredKeys.has(key)) loadedModules.delete(key);
    }

    const refused = recordActiveContributionMetadata(activeEntries);
    for (const { pluginId, version } of manifest.plugins) {
      const message = refused.get(pluginId);
      if (message !== undefined) diagnostics.push({ pluginId, version, message });
    }

    const suspendedMap: Record<string, SuspendedPluginDescriptor> = {};
    for (const item of manifest.suspended) {
      previouslySeenPlugins.add(item.pluginId);
      suspendedMap[item.pluginId] = Object.freeze({ ...item });
    }

    for (const plugin of manifest.plugins) {
      notifyTargets(plugin.pluginId, plugin.activeTargets);
    }
    for (const pluginId of [...activeTargetMap.keys()]) {
      if (!activeIds.has(pluginId)) notifyTargets(pluginId, []);
    }

    if (activeEntries.length > 0 || pluginSettingsListeners.size > 0) {
      await refreshConfiguration(gen);
      if (isStale()) return;
    }

    const suspendedContributions = buildSuspendedContributions(suspendedMap, activeIds);
    onDefinitionsChange(activeEntries);
    emitState({
      status: "signed-in",
      signInSignal,
      user: manifest.user,
      // After an outage at the start this is the first answer that names the person.
      ...(state.user?.userId !== manifest.user.userId && readChoices(config.origin, manifest.user.userId)),
      revision: manifest.revision,
      pendingSignIn: null,
      activePlugins: Object.freeze(manifest.plugins.map((plugin) => Object.freeze({ ...plugin }))),
      suspendedByPlugin: Object.freeze(suspendedMap),
      suspendedContributions,
      loadDiagnostics: Object.freeze(diagnostics),
      lastError: null,
    });
    if (state.eventsConnected) reconnectAttempt = 0;
    waitingServers = manifest.waitingServers ?? [];
    updateServers();
  }

  async function validateAndActivate(token: string, expectedGen: number, { allowNetworkRetry = false } = {}): Promise<boolean> {
    if (closed || expectedGen !== authGeneration || !state.config || !doFetch) return false;
    const config = state.config;
    let response: Awaited<ReturnType<typeof send>> | null;
    try {
      response = await send(new URL("auth/session", config.apiUrl), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }, { allowMissingSession: allowNetworkRetry && config.signInRequired === undefined });
    } catch {
      response = null;
    }
    if (closed || expectedGen !== authGeneration) return false;
    if (allowNetworkRetry && state.config.signInRequired === undefined) {
      // Without a provider the browser can also reject the cross-origin request before we see the 404.
      // In that case leave the window usable but keep the session for the next startup.
      if (response === null) {
        emitState({ status: "signed-out" });
        return false;
      }
      if (response.status === 404 && response.type.startsWith("text/plain")) {
        transitionSignedOut();
        return false;
      }
    }
    // Only the Controller's own refusal ends a session. A proxy's error while it restarts does not.
    if (response === null || (!response.ok && response.status !== 401)) {
      if (!allowNetworkRetry) {
        emitState({
          status: "signed-out",
          pendingSignIn: null,
          lastError: "Could not reach the Kiroshi service to verify the session.",
        });
        return false;
      }
      // Restore path during a service outage: retain already-persisted session token for reconnect retry.
      sessionToken = token;
      transitionUnreachable("Could not reach the Kiroshi service to verify the session.");
      return false;
    }
    const payload = response.body as { readonly user?: KiroshiUser } | null;
    if (!response.ok || !payload?.user) {
      transitionSignedOut("Your Kiroshi session ended. Sign in again.");
      return false;
    }
    return activate(token, payload.user, expectedGen);
  }

  async function activate(token: string, user: KiroshiUser, expectedGen: number): Promise<boolean> {
    if (!state.config) return false;
    const { origin } = state.config;
    const signInSignal = selectPluginSignIn(origin, user, token);

    sessionToken = token;
    waitingServers = [];
    remember({ session: token, account: user.userId, signIn: undefined });
    emitState({
      status: "signed-in",
      signInSignal,
      user,
      pendingSignIn: null,
      ...readChoices(origin, user.userId),
      lastError: null,
    });
    updateServers();
    await refresh();
    if (closed || expectedGen !== authGeneration || token !== sessionToken) return false;
    connectEvents(expectedGen);
    return true;
  }

  /** Sends one request of a sign-in. Resolves to null when the Controller cannot be reached. */
  async function postSignIn(path: string, body: unknown): Promise<{ readonly ok: boolean; readonly status: number; readonly body: Record<string, unknown> | null } | null> {
    if (!state.config || !doFetch) return null;
    const question = (questions += 1);
    try {
      const { ok, status, body: answer } = await send(new URL(path, state.config.apiUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", [KIROSHI_API_VERSION_HEADER]: KIROSHI_API_VERSION },
        body: JSON.stringify(body),
      });
      noteAnswer(question, true);
      return { ok, status, body: answer as Record<string, unknown> | null };
    } catch {
      noteAnswer(question, false);
      return null;
    }
  }

  function errorMessage(body: Record<string, unknown> | null): string | undefined {
    const error = body?.error as { readonly message?: string; readonly reason?: string } | undefined;
    // The Controller says that T3 Code works without signing in, which is not so here.
    if (state.config?.signInRequired && error?.reason === "identity_provider_unreachable") return "Your identity provider cannot be reached. Try again in a few minutes.";
    return error?.message;
  }

  function waitForBrowser({ attemptId, authorizationUrl }: PendingSignIn): void {
    emitState({ status: "signing-in", pendingSignIn: Object.freeze({ attemptId, authorizationUrl }), lastError: null });
    schedulePoll();
  }

  function schedulePoll(): void {
    clearPolling();
    pollTimer = setTimeout(() => void askSignIn(null), pollIntervalMs);
  }

  function endSignIn(message: string | null, accountToConfirm: KiroshiUser | null = null): void {
    clearPolling();
    remember({ signIn: undefined });
    emitState({ status: "signed-out", pendingSignIn: null, accountToConfirm, lastError: message });
  }

  /** Asks how the pending sign-in stands, or finishes it with the value the browser brought back. */
  async function askSignIn(value: { readonly returnValue: string } | { readonly typedCode: string } | null): Promise<void> {
    const attempt = memory.signIn;
    // One value at a time for each sign-in: the answer to the first can carry the session.
    if (!attempt || finishing === attempt) return;
    clearPolling();
    if (value !== null) finishing = attempt;
    const question = (signInQuestions += 1);
    const answer = await postSignIn(`auth/sign-in/${encodeURIComponent(attempt.attemptId)}`, { secret: attempt.secret, ...value });
    if (value !== null && finishing === attempt) finishing = undefined;
    // A question about how it stands may be answered after a value was sent, or after the sign-in ended.
    if (closed || question !== signInQuestions || memory.signIn !== attempt) return;
    const result = answer?.ok ? answer.body : null;
    if (result?.status === "signed_in" && typeof result.session === "string") {
      const user = result.user as KiroshiUser;
      if (!memory.account || user.userId === memory.account) {
        await activate(result.session, user, authGeneration);
        return;
      }
      unconfirmedToken = result.session;
      return endSignIn(null, user);
    }
    if (result?.status === "failed") return endSignIn(SIGN_IN_FAILED[String(result.reason)] ?? "The sign-in failed. Start again.");
    if (result?.status === "wrong_value" && result.triesLeft === 0) return endSignIn("The code was wrong too many times. Start again.");
    if (answer?.status === 401) return endSignIn("This sign-in has ended. Start again.");
    if (value !== null) {
      emitState({
        lastError:
          result?.status === "wrong_value"
            ? `That is not the code on the page. Check it and try again. Tries left: ${String(result.triesLeft)}.`
            : answer === null
              ? UNREACHABLE
              : (errorMessage(answer.body) ?? "The sign-in could not be finished. Try again."),
      });
    }
    schedulePoll();
  }

  /** Ends a session at the Controller. The window has already let go of it. */
  async function revoke(token: string): Promise<void> {
    if (!state.config || !doFetch) return;
    try {
      await doFetch(new URL("auth/sign-out", state.config.apiUrl), { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    } catch {
      // The session ends at its fixed time.
    }
  }

  async function request(path: string, { method = "GET", body, redirect, limited, apiVersion }: { readonly apiVersion?: string; readonly method?: string; readonly body?: unknown; readonly redirect?: "error"; readonly limited?: boolean } = {}): Promise<{ readonly status: number; readonly body: unknown }> {
    const token = sessionToken;
    if (!state.config || !doFetch) throw new KiroshiOperationError("unavailable", "No Kiroshi service is configured.", 503);
    if (!token) throw new KiroshiOperationError("unauthenticated", "Sign in to Kiroshi first.", 401, "missing");
    let response: Awaited<ReturnType<typeof send>>;
    try {
      response = await send(new URL(path, state.config.apiUrl), {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(apiVersion && { [KIROSHI_API_VERSION_HEADER]: apiVersion }), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(redirect === undefined ? {} : { redirect }),
      }, { limited });
    } catch (error) {
      if (token === sessionToken) {
        // A person has waited long enough by now. Otherwise the activation request fails the same way, and
        // suspends the plugins until the service answers.
        if ((error as { readonly name?: string } | null)?.name === "TimeoutError") transitionUnreachable("The Kiroshi service is temporarily unreachable.");
        else void refresh();
      }
      throw new KiroshiOperationError("unavailable", "The Kiroshi service could not be reached.", 503);
    }
    if (response.status === 401) {
      if (token === sessionToken) transitionSignedOut("Your Kiroshi session expired. Sign in again.");
      throw new KiroshiOperationError("unauthenticated", "Your Kiroshi session expired. Sign in again.", 401);
    }
    return { status: response.status, body: response.body };
  }

  const storageWindow = typeof window === "undefined" ? null : window;
  function start(): Promise<void> {
    if (!starting) storageWindow?.addEventListener("storage", onStorage);
    starting ??= readConfiguration();
    return starting;
  }

  return {
    getState: () => state,

    subscribe(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },

    start,

    async beginSignIn() {
      if (!state.config || !doFetch) {
        throw new KiroshiOperationError("unavailable", "No Kiroshi service configuration is active.", 503);
      }
      const attemptGen = ++authGeneration;
      clearPolling();
      const answer = await postSignIn("auth/sign-in", { client: "desktop" });
      if (closed || attemptGen !== authGeneration) return;
      const started = answer?.ok ? answer.body : null;
      if (typeof started?.attemptId !== "string" || typeof started.authorizationUrl !== "string" || typeof started.secret !== "string") {
        endSignIn(answer === null ? UNREACHABLE : (errorMessage(answer.body) ?? "Could not start Kiroshi sign-in."));
        return;
      }
      const { attemptId, authorizationUrl, secret } = started;
      remember({ signIn: { attemptId, authorizationUrl, secret } });
      waitForBrowser({ attemptId, authorizationUrl });
      openExternal(authorizationUrl);
    },

    cancelSignIn() {
      authGeneration += 1;
      clearPolling();
      remember({ signIn: undefined });
      emitState({
        status: sessionToken ? "signed-in" : state.config ? "signed-out" : "unavailable",
        pendingSignIn: null,
        lastError: null,
      });
    },

    async finishSignIn(attemptId, returnValue) {
      // The link can arrive while a window that just opened still reads what it kept.
      await start();
      if (memory.signIn?.attemptId !== attemptId) return false;
      await askSignIn({ returnValue });
      return true;
    },

    enterSignInCode: (typedCode) => askSignIn({ typedCode }),

    async confirmAccount(mine) {
      const token = unconfirmedToken;
      const user = state.accountToConfirm;
      if (!token || !user) return;
      unconfirmedToken = null;
      emitState({ accountToConfirm: null });
      if (mine) await activate(token, user, ++authGeneration);
      else await revoke(token);
    },

    async setSession(token) {
      if (!state.config) {
        const { config } = await discoverConfig();
        if (!config) return false;
        adoptConfig(config);
      }
      const gen = ++authGeneration;
      clearPolling();
      closeSocket();
      return validateAndActivate(token, gen, { allowNetworkRetry: false });
    },

    async signOut() {
      const token = sessionToken;
      transitionSignedOut(null, state.status === "reconnecting");
      if (token) await revoke(token);
    },

    readConfiguration,

    setServers(servers, linkMaker) {
      const ids = (list: readonly WindowServer[]) => JSON.stringify(list.map(({ environmentId }) => environmentId));
      const named = ids(windowServers);
      windowServers = servers;
      makeLink = linkMaker;
      updateServers();
      if (ids(servers) !== named) void refresh();
    },

    refresh,

    async callOperation<Result = unknown>(_pluginId: string, operation: string, callOptions: OperationCallOptions): Promise<OperationCallResult<Result>> {
      if (!state.config || !doFetch) {
        throw new KiroshiOperationError("unavailable", "No Kiroshi service is configured.", 503);
      }
      if (!sessionToken) {
        throw new KiroshiOperationError("unauthenticated", "Sign in to Kiroshi to run plugin operations.", 401, "missing");
      }
      if (callOptions.signal?.aborted) {
        throw new KiroshiOperationError("cancelled", "The operation call was cancelled before it was sent.", 0);
      }

      const token = sessionToken;
      const callId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `call-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const controller = new AbortController();
      inFlightCalls.add(controller);

      const sendCancel = () => {
        if (!state.config || !doFetch) return;
        void doFetch(new URL(`v1/calls/${encodeURIComponent(callId)}/cancel`, state.config.apiUrl), {
          method: "POST",
          headers: {
            [KIROSHI_API_VERSION_HEADER]: KIROSHI_API_VERSION,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        }).catch(() => {});
      };

      const onAbort = () => {
        sendCancel();
        controller.abort();
      };
      callOptions.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const response = await doFetch(new URL("v1/calls", state.config.apiUrl), {
          method: "POST",
          headers: {
            [KIROSHI_API_VERSION_HEADER]: KIROSHI_API_VERSION,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            callId,
            operation,
            target: callOptions.target,
            input: callOptions.input,
            ...(callOptions.thread !== undefined ? { thread: callOptions.thread } : {}),
            ...(callOptions.deadlineMs !== undefined ? { deadlineMs: callOptions.deadlineMs } : {}),
          }),
          signal: controller.signal,
        });
        const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
        if (response.status === 401 && token === sessionToken) {
          transitionSignedOut("Your Kiroshi session expired. Sign in again.");
        }
        if (response.ok && payload && typeof payload.callId === "string" && "result" in payload) {
          return { callId: payload.callId, result: payload.result as Result };
        }
        const err = payload?.error as { readonly code?: string; readonly message?: string; readonly reason?: string } | undefined;
        throw new KiroshiOperationError(
          err?.code ?? "invalid_reply",
          err?.message ?? `Operation call failed (HTTP ${response.status}).`,
          response.status,
          err?.reason,
          err ?? undefined,
        );
      } catch (error) {
        if (error instanceof KiroshiOperationError) throw error;
        if (callOptions.signal?.aborted || controller.signal.aborted) {
          throw new KiroshiOperationError("cancelled", "The operation call was cancelled.", 0);
        }
        throw new KiroshiOperationError("unavailable", "The Kiroshi service could not be reached.", 503);
      } finally {
        callOptions.signal?.removeEventListener("abort", onAbort);
        inFlightCalls.delete(controller);
      }
    },

    request,

    onServiceChange(listener) {
      serviceListeners.add(listener);
      return () => serviceListeners.delete(listener);
    },

    activeTargets(pluginId) {
      return activeTargetMap.get(pluginId) ?? Object.freeze([]);
    },

    onActiveTargetsChange(pluginId, listener) {
      let bucket = targetListeners.get(pluginId);
      if (!bucket) {
        bucket = new Set();
        targetListeners.set(pluginId, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket?.delete(listener);
        if (bucket && bucket.size === 0) targetListeners.delete(pluginId);
      };
    },

    pluginSettings(pluginId) {
      const existing = pluginSettingsMap.get(pluginId);
      if (existing) return existing;
      if (!configurationLoaded) return null;
      return createSettingsSnapshot({
        effective: {},
        provenance: { enabled: null, settings: {} },
        conflicts: [],
        revisions: lastConfigurationRevisions,
      });
    },

    onPluginSettingsChange(pluginId, listener) {
      let bucket = pluginSettingsListeners.get(pluginId);
      if (!bucket) {
        bucket = new Set();
        pluginSettingsListeners.set(pluginId, bucket);
      }
      bucket.add(listener);
      if (!configurationLoaded && sessionToken && state.config) {
        void refreshConfiguration(authGeneration);
      }
      return () => {
        bucket?.delete(listener);
        if (bucket && bucket.size === 0) pluginSettingsListeners.delete(pluginId);
      };
    },

    onDataChange(pluginId, of, listener) {
      const entry = { pluginId, of: { ...of }, listener };
      dataListeners.add(entry);
      return () => dataListeners.delete(entry);
    },

    syncConfiguration(configuration) {
      // Keep configurationSequence untouched so an in-flight GET carrying a newer revision
      // (for example, triggered by a concurrent save in another window) is not discarded;
      // applyConfigurationPayload drops any older GET using monotonic revision comparisons.
      applyConfigurationPayload(configuration);
    },

    suspensionReason(pluginId) {
      const entry = state.suspendedByPlugin[pluginId];
      return entry ? entry.reason : null;
    },

    suspensionDetail(pluginId) {
      return state.suspendedByPlugin[pluginId] ?? null;
    },

    isContributionHidden(qualifiedId) {
      return state.hiddenContributions.includes(qualifiedId);
    },

    hideContribution(qualifiedId) {
      setVisibility([qualifiedId], false);
    },

    showContribution(qualifiedId) {
      setVisibility([qualifiedId], true);
    },

    resetContributionVisibility(qualifiedIds) {
      setVisibility(qualifiedIds);
    },

    close() {
      storageWindow?.removeEventListener("storage", onStorage);
      closed = true;
      authGeneration += 1;
      refreshSequence += 1;
      clearPolling();
      closeSocket();
      endPluginSignIn();
    },
  };
}

let defaultActivation: LiveActivationController | null = null;

export function getKiroshiActivation(): LiveActivationController {
  defaultActivation ??= createLiveActivation();
  return defaultActivation;
}

export function startKiroshiActivation(): Promise<void> {
  return getKiroshiActivation().start();
}
