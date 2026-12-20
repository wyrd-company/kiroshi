// Live Kiroshi frontend activation controller: discovers `/kiroshi-config.json`, manages the
// Kiroshi user session separately from stock Desktop credentials, loads trusted pinned frontend
// plugin bundles only when active for the user, subscribes to live availability updates over the
// Controller WebSocket, routes live operation calls through `POST /api/v1/calls`, and tracks
// per-plugin suspension reasons and per-contribution widget visibility.
import type {
  ActiveTarget,
  DefinitionEntry,
  OperationCallOptions,
  OperationCallResult,
  UnavailableReason,
} from "../frontend-extensions/index.ts";
import { setKiroshiDefinitions } from "./registry-store.ts";

export const KIROSHI_CONFIG_PATH = "/kiroshi-config.json";
export const KIROSHI_SESSION_STORAGE_KEY = "kiroshi:extension-session:v1";
export const KIROSHI_HIDDEN_STORAGE_KEY = "kiroshi:hidden-contributions:v1";
export const KIROSHI_API_VERSION = "1.0";
export const KIROSHI_API_VERSION_HEADER = "Kiroshi-Api-Version";

export interface ServiceConfiguration {
  readonly kind: "kiroshi-service-configuration";
  readonly version: 1;
  readonly origin: string;
  readonly apiUrl: string;
  readonly eventsUrl: string;
}

export interface KiroshiUser {
  readonly userId: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly owner: boolean;
}

export interface ActivePluginDescriptor {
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
}

export interface ActivationManifest {
  readonly revision: number;
  readonly user: KiroshiUser;
  readonly plugins: readonly ActivePluginDescriptor[];
  readonly suspended: readonly SuspendedPluginDescriptor[];
}

export interface PendingSignIn {
  readonly attemptId: string;
  readonly authorizationUrl: string;
  readonly confirmationCode: string;
  readonly expiresAt: string;
}

export interface PluginLoadDiagnostic {
  readonly pluginId: string;
  readonly version: string;
  readonly message: string;
}

export type ActivationStatus =
  | "idle"
  | "unavailable"
  | "signed-out"
  | "signing-in"
  | "signed-in"
  | "reconnecting";

export interface LiveActivationState {
  readonly status: ActivationStatus;
  readonly config: ServiceConfiguration | null;
  readonly user: KiroshiUser | null;
  readonly revision: number;
  readonly pendingSignIn: PendingSignIn | null;
  readonly activePlugins: readonly ActivePluginDescriptor[];
  readonly suspendedByPlugin: Readonly<Record<string, SuspendedPluginDescriptor>>;
  readonly hiddenContributions: readonly string[];
  readonly loadDiagnostics: readonly PluginLoadDiagnostic[];
  readonly eventsConnected: boolean;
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
}

export interface LiveActivationController {
  getState(): LiveActivationState;
  subscribe(listener: () => void): () => void;
  start(): Promise<void>;
  beginSignIn(): Promise<PendingSignIn>;
  cancelSignIn(): void;
  setSession(token: string): Promise<boolean>;
  restoreSession(): Promise<boolean>;
  signOut(): Promise<void>;
  refresh(): Promise<void>;
  callOperation<Result = unknown>(pluginId: string, operation: string, options: OperationCallOptions): Promise<OperationCallResult<Result>>;
  activeTargets(pluginId: string): readonly ActiveTarget[];
  onActiveTargetsChange(pluginId: string, listener: (targets: readonly ActiveTarget[]) => void): () => void;
  suspensionReason(pluginId: string): UnavailableReason | null;
  suspensionDetail(pluginId: string): SuspendedPluginDescriptor | null;
  isContributionHidden(qualifiedId: string): boolean;
  hideContribution(qualifiedId: string): void;
  showContribution(qualifiedId: string): void;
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
    return typeof window !== "undefined" && window.sessionStorage ? window.sessionStorage : null;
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

function readHiddenList(storage: StorageLike | null): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(KIROSHI_HIDDEN_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
  } catch {
    return [];
  }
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

  let closed = false;
  let sessionToken: string | null = null;
  let pendingSecret: string | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let ws: WebSocketLike | null = null;
  let wsSubscriptionId: string | null = null;
  let refreshSequence = 0;

  const loadedModules = new Map<string, DefinitionEntry>();
  const activeTargetMap = new Map<string, readonly ActiveTarget[]>();
  const targetListeners = new Map<string, Set<(targets: readonly ActiveTarget[]) => void>>();
  const previouslySeenPlugins = new Set<string>();
  const stateListeners = new Set<() => void>();
  const inFlightCalls = new Set<AbortController>();
  let hiddenSet = new Set<string>(readHiddenList(storage));

  let state: LiveActivationState = Object.freeze({
    status: "idle",
    config: null,
    user: null,
    revision: 0,
    pendingSignIn: null,
    activePlugins: Object.freeze([]),
    suspendedByPlugin: Object.freeze({}),
    hiddenContributions: Object.freeze([...hiddenSet]),
    loadDiagnostics: Object.freeze([]),
    eventsConnected: false,
    lastError: null,
  });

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

  function clearPolling(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    pendingSecret = null;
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

  function persistSession(token: string | null): void {
    if (!storage) return;
    try {
      if (token === null) storage.removeItem(KIROSHI_SESSION_STORAGE_KEY);
      else storage.setItem(KIROSHI_SESSION_STORAGE_KEY, token);
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }

  function readStoredSession(): string | null {
    if (!storage) return null;
    try {
      const value = storage.getItem(KIROSHI_SESSION_STORAGE_KEY);
      return typeof value === "string" && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  function persistHidden(): void {
    if (!storage) return;
    try {
      if (hiddenSet.size === 0) storage.removeItem(KIROSHI_HIDDEN_STORAGE_KEY);
      else storage.setItem(KIROSHI_HIDDEN_STORAGE_KEY, JSON.stringify([...hiddenSet].sort()));
    } catch {
      // Ignore storage failures.
    }
  }

  function transitionSignedOut(reasonMessage: string | null = null): void {
    clearPolling();
    closeSocket();
    abortInFlightCalls();
    sessionToken = null;
    persistSession(null);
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

    onDefinitionsChange([]);
    emitState({
      status: state.config ? "signed-out" : "unavailable",
      user: null,
      pendingSignIn: null,
      activePlugins: Object.freeze([]),
      suspendedByPlugin: Object.freeze(suspended),
      loadDiagnostics: Object.freeze([]),
      eventsConnected: false,
      lastError: reasonMessage,
    });
  }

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
    emitState({
      status: sessionToken ? "reconnecting" : state.status,
      suspendedByPlugin: Object.freeze(suspended),
      lastError: reasonMessage,
    });
  }

  function scheduleReconnect(): void {
    if (closed || !sessionToken || !state.config || reconnectTimer !== null) return;
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * Math.max(1, 2 ** reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed || !sessionToken || !state.config) return;
      connectEvents();
      void refresh();
    }, delay);
  }

  function connectEvents(): void {
    if (closed || !sessionToken || !state.config || ws !== null) return;
    const token = sessionToken;
    let socket: WebSocketLike;
    try {
      socket = openSocket(state.config.eventsUrl);
    } catch {
      scheduleReconnect();
      return;
    }
    ws = socket;
    const subId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `avail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    wsSubscriptionId = subId;

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      socket.send(JSON.stringify({ type: "hello", apiVersion: KIROSHI_API_VERSION, session: token }));
    });

    socket.addEventListener("message", ({ data }) => {
      if (ws !== socket) return;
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
        return;
      }
      if (msg.type === "subscribed" && msg.subscriptionId === subId) {
        emitState({ eventsConnected: true });
        return;
      }
      if (msg.type === "event") {
        const event = msg.event as Record<string, unknown> | undefined;
        if (event?.topic === "availability") {
          void refresh();
        }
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
      if (!closed && sessionToken) {
        scheduleReconnect();
      }
    });

    socket.addEventListener("error", () => {
      // Close event handles reconnect scheduling.
    });
  }

  async function discoverConfig(): Promise<ServiceConfiguration | null> {
    if (!doFetch) return null;
    try {
      const response = await doFetch(configUrl, { cache: "no-store" });
      if (!response.ok) return null;
      const contentType = response.headers?.get?.("content-type") ?? "";
      if (contentType && !contentType.includes("json")) return null;
      const body = await response.json().catch(() => null);
      return isServiceConfiguration(body) ? body : null;
    } catch {
      return null;
    }
  }

  async function refresh(): Promise<void> {
    if (closed || !state.config || !sessionToken || !doFetch) return;
    const seq = ++refreshSequence;
    const token = sessionToken;
    let response: Response;
    try {
      response = await doFetch(new URL("frontend/activation", state.config.apiUrl), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      if (seq !== refreshSequence || token !== sessionToken) return;
      transitionUnreachable("The Kiroshi service is temporarily unreachable.");
      return;
    }
    if (seq !== refreshSequence || token !== sessionToken) return;

    if (response.status === 401) {
      transitionSignedOut("Your Kiroshi session expired. Sign in again.");
      return;
    }
    if (!response.ok) {
      transitionUnreachable(`Failed to refresh Kiroshi plugins (HTTP ${response.status}).`);
      return;
    }

    const manifest = (await response.json().catch(() => null)) as ActivationManifest | null;
    if (!manifest || !Array.isArray(manifest.plugins) || !Array.isArray(manifest.suspended)) {
      transitionUnreachable("The Kiroshi service returned an unexpected activation payload.");
      return;
    }

    const desiredKeys = new Set<string>();
    const activeEntries: DefinitionEntry[] = [];
    const diagnostics: PluginLoadDiagnostic[] = [];
    const activeIds = new Set<string>();

    for (const plugin of manifest.plugins) {
      previouslySeenPlugins.add(plugin.pluginId);
      activeIds.add(plugin.pluginId);
      const cacheKey = `${plugin.pluginId}@${plugin.version}@${plugin.integrity}`;
      desiredKeys.add(cacheKey);
      let entry = loadedModules.get(cacheKey);
      if (!entry) {
        try {
          const mod = (await loadModule(plugin, { config: state.config, session: token })) as { readonly default?: unknown } | null;
          if (seq !== refreshSequence || token !== sessionToken) return;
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
          if (seq !== refreshSequence || token !== sessionToken) return;
          diagnostics.push({
            pluginId: plugin.pluginId,
            version: plugin.version,
            message: error instanceof Error ? error.message : "Failed to load frontend plugin module.",
          });
          continue;
        }
      }
      activeEntries.push(entry);
    }

    // Evict modules that are no longer active or whose pinned version/integrity changed.
    for (const key of [...loadedModules.keys()]) {
      if (!desiredKeys.has(key)) loadedModules.delete(key);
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

    onDefinitionsChange(activeEntries);
    emitState({
      status: "signed-in",
      user: manifest.user,
      revision: manifest.revision,
      pendingSignIn: null,
      activePlugins: Object.freeze(manifest.plugins.map((plugin) => Object.freeze({ ...plugin }))),
      suspendedByPlugin: Object.freeze(suspendedMap),
      loadDiagnostics: Object.freeze(diagnostics),
      lastError: null,
    });
  }

  async function validateAndActivate(token: string): Promise<boolean> {
    if (!state.config || !doFetch) return false;
    let response: Response;
    try {
      response = await doFetch(new URL("auth/session", state.config.apiUrl), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // Service temporarily unreachable: retain session token for retry without clearing stock UX.
      sessionToken = token;
      transitionUnreachable("Could not reach the Kiroshi service to verify the session.");
      scheduleReconnect();
      return false;
    }
    if (!response.ok) {
      transitionSignedOut(null);
      return false;
    }
    const payload = (await response.json().catch(() => null)) as { readonly user?: KiroshiUser } | null;
    if (!payload?.user) {
      transitionSignedOut(null);
      return false;
    }
    sessionToken = token;
    persistSession(token);
    emitState({ status: "signed-in", user: payload.user, pendingSignIn: null, lastError: null });
    await refresh();
    connectEvents();
    return true;
  }

  async function pollSignIn(): Promise<void> {
    if (closed || !state.config || !state.pendingSignIn || !pendingSecret || !doFetch) return;
    const { attemptId } = state.pendingSignIn;
    const secret = pendingSecret;
    let response: Response;
    try {
      response = await doFetch(new URL(`auth/sign-in/${encodeURIComponent(attemptId)}`, state.config.apiUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret }),
      });
    } catch {
      if (state.pendingSignIn?.attemptId === attemptId && !closed) {
        pollTimer = setTimeout(() => void pollSignIn(), pollIntervalMs);
      }
      return;
    }
    if (state.pendingSignIn?.attemptId !== attemptId || closed) return;

    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.ok && payload?.status === "pending") {
      pollTimer = setTimeout(() => void pollSignIn(), pollIntervalMs);
      return;
    }
    clearPolling();
    if (response.ok && payload?.status === "signed_in" && typeof payload.session === "string") {
      await validateAndActivate(payload.session);
      return;
    }
    const errObj = payload?.error as { readonly message?: string } | undefined;
    emitState({
      status: "signed-out",
      pendingSignIn: null,
      lastError: errObj?.message ?? "Sign-in did not complete. Start signing in again.",
    });
  }

  return {
    getState: () => state,

    subscribe(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },

    async start() {
      if (closed) return;
      const config = await discoverConfig();
      if (closed) return;
      if (!config) {
        emitState({ status: "unavailable", config: null, user: null });
        return;
      }
      emitState({ status: "signed-out", config });
      const stored = readStoredSession();
      if (stored) {
        await validateAndActivate(stored);
      }
    },

    async beginSignIn() {
      if (!state.config || !doFetch) {
        throw new KiroshiOperationError("unavailable", "No Kiroshi service configuration is active.", 503);
      }
      clearPolling();
      const response = await doFetch(new URL("auth/sign-in", state.config.apiUrl), { method: "POST" });
      const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!response.ok || !payload || typeof payload.attemptId !== "string" || typeof payload.authorizationUrl !== "string" || typeof payload.secret !== "string") {
        const err = payload?.error as { readonly code?: string; readonly message?: string; readonly reason?: string } | undefined;
        const message = err?.message ?? "Could not start Kiroshi sign-in.";
        emitState({ status: "signed-out", pendingSignIn: null, lastError: message });
        throw new KiroshiOperationError(err?.code ?? "sign_in_failed", message, response.status, err?.reason);
      }
      const confirmation = payload.confirmation as { readonly code?: string } | undefined;
      const pending: PendingSignIn = Object.freeze({
        attemptId: payload.attemptId,
        authorizationUrl: payload.authorizationUrl,
        confirmationCode: confirmation?.code ?? "",
        expiresAt: typeof payload.expiresAt === "string" ? payload.expiresAt : "",
      });
      pendingSecret = payload.secret;
      emitState({ status: "signing-in", pendingSignIn: pending, lastError: null });
      openExternal(pending.authorizationUrl);
      pollTimer = setTimeout(() => void pollSignIn(), pollIntervalMs);
      return pending;
    },

    cancelSignIn() {
      clearPolling();
      emitState({ status: sessionToken ? "signed-in" : state.config ? "signed-out" : "unavailable", pendingSignIn: null });
    },

    async setSession(token) {
      if (!state.config) {
        const config = await discoverConfig();
        if (!config) return false;
        emitState({ config });
      }
      return validateAndActivate(token);
    },

    async restoreSession() {
      if (!state.config) {
        const config = await discoverConfig();
        if (!config) return false;
        emitState({ config });
      }
      const stored = readStoredSession();
      if (!stored) return false;
      return validateAndActivate(stored);
    },

    async signOut() {
      const token = sessionToken;
      const config = state.config;
      transitionSignedOut(null);
      if (token && config && doFetch) {
        try {
          await doFetch(new URL("auth/sign-out", config.apiUrl), {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          });
        } catch {
          // Local sign-out already completed cleanly.
        }
      }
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

    suspensionReason(pluginId) {
      const entry = state.suspendedByPlugin[pluginId];
      return entry ? entry.reason : null;
    },

    suspensionDetail(pluginId) {
      return state.suspendedByPlugin[pluginId] ?? null;
    },

    isContributionHidden(qualifiedId) {
      return hiddenSet.has(qualifiedId);
    },

    hideContribution(qualifiedId) {
      if (hiddenSet.has(qualifiedId)) return;
      hiddenSet = new Set(hiddenSet);
      hiddenSet.add(qualifiedId);
      persistHidden();
      emitState({ hiddenContributions: Object.freeze([...hiddenSet].sort()) });
    },

    showContribution(qualifiedId) {
      if (!hiddenSet.has(qualifiedId)) return;
      hiddenSet = new Set(hiddenSet);
      hiddenSet.delete(qualifiedId);
      persistHidden();
      emitState({ hiddenContributions: Object.freeze([...hiddenSet].sort()) });
    },

    close() {
      closed = true;
      clearPolling();
      closeSocket();
      abortInFlightCalls();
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
