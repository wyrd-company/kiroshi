// Pairings the Controller holds. A user pairs a T3 Code server with Kiroshi by giving the stock
// pairing link the server issued and the environment ID they mean to pair. The Controller checks
// the server's public descriptor, exchanges the link's single-use token for a stock client session
// of Kiroshi's own, bound to a new proof key used by this pairing alone, opens an authenticated
// connection and reads the environment ID from the server configuration it returns. Only when that
// ID is the one the user named does it keep the session; otherwise it ends the session as every
// pairing ends and records it. Each pairing's token and proof key stay in a private file in the
// Controller store; the records hold no credential.
//
// This is the Controller's direct pairing, for a server it reaches over its own network. Pairing
// through a Kiroshi Agent, which the service roles design gives the servers that have one, is the
// Agent work's; see the service README.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { classifyServerFailure, endPairing, idKey, isApiValue, markSessionRevoked, recordSession, shownId } from "@wyrd-company/kiroshi-service-contract";
import { createDpopProof, fileCredentialStore, generateDpopKey, memoryCredentialStore, T3Client } from "@wyrd-company/t3code-lib";

import { deleteRecord, heldRecord, logFailure, privateDirectory, readRecord, writeRecord } from "./store.mjs";
import { createSafeFetch, createSafeWebSocket, DestinationError, readSafe401Classification } from "./transport.mjs";

const PROBE_MS = 5_000;
const REFUSAL_MAX_BYTES = 16 * 1024;
export const CLIENT_LABEL = "Kiroshi";

/** A pairing failure: its HTTP status, a stable code, a caller-safe message and any details. */
export class PairingError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Reads a stock pairing link, `<server>/pair#token=<token>`, into the server's base URL and the
 * token. The token travels in the fragment, so it never reached a server log on the way here.
 */
export function parsePairingLink(link) {
  const url = typeof link === "string" ? URL.parse(link) : null;
  const token = url ? new URLSearchParams(url.hash.slice(1)).get("token") : null;
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || !url.pathname.endsWith("/pair") || !token || url.username || url.password || url.port === "0") {
    throw new PairingError(400, "invalid_input", "Give the pairing link the T3 Code server issued, such as http://host:3773/pair#token=….", { reason: "malformed_request" });
  }
  const base = new URL(url.href);
  base.hash = "";
  base.search = "";
  base.pathname = url.pathname.slice(0, -"pair".length);
  return { serverUrl: base.href.replace(/\/$/u, ""), token };
}

/** Why a pairing ended when its person, or somebody at the server, wanted that. Any other cause lets T3 Code connect again. */
const ENDED_ON_PURPOSE = ["removed", "session_rejected:session_revoked"];

/** What a failed request or connection to a server means for the session that made it. */
export function classify(error) {
  if (error && typeof error.status === "number" && error.status > 0) return classifyServerFailure({ kind: "response", status: error.status, body: error.body });
  if (error?.name === "TimeoutError" || error?.name === "AbortError" || error?.code === "timeout") return classifyServerFailure({ kind: "timeout" });
  return classifyServerFailure({ kind: "network" });
}

/** What a plugin is told when the server itself answers a thread operation with an error, or null when it did not. The session stays. */
export function serverRefusal(error) {
  if (error?.code === "insufficient_scope") return "T3 Code refused the thread operation, because it needs a permission that Kiroshi does not have at this server.";
  return error?.name === "T3RpcError" ? "The T3 Code server rejected the thread operation." : null;
}

/**
 * Repeats an authenticated request outside the library ONLY after a 401, using the same restricted
 * transport, and extracts only the safe enumerated stock fields (`code` and
 * `credentialFailureReason`) with no raw body kept. @wyrd-company/t3code-lib 0.11.0 redacts every
 * error member whose name mentions a credential, hiding `session_revoked` and `session_expired`.
 * Any transient failure or non-401 response returns null so the caller preserves transient handling.
 */
async function server401Classification(serverUrl, store, signal, safeFetch) {
  const { accessToken, dpopKey } = await store.load();
  if (!accessToken) return null;
  const url = new URL("/api/auth/websocket-ticket", `${serverUrl}/`);
  const headers = dpopKey ? { Authorization: `DPoP ${accessToken}`, DPoP: createDpopProof({ key: dpopKey, method: "POST", url, accessToken }) } : { Authorization: `Bearer ${accessToken}` };
  let response;
  try {
    response = await safeFetch(url, { method: "POST", headers, signal });
  } catch {
    return null;
  }
  if (response.status !== 401) return null;
  const classified = await readSafe401Classification(response).catch(() => null);
  if (!classified) return null;
  return Object.assign(new Error("HTTP 401"), { status: 401, body: classified });
}

/**
 * Builds the connector to stock T3 Code servers through `@wyrd-company/t3code-lib`, enforcing the
 * destination policy consistently across descriptor reads, pairing exchanges, authenticated HTTP,
 * automatic renewals, WebSocket upgrades and 401 classification probes.
 */
export function createLibraryConnector(policy, { probeMs = PROBE_MS } = {}) {
  const safeFetch = createSafeFetch(policy, { defaultTimeoutMs: probeMs });
  const safeRefusalFetch = createSafeFetch(policy, { maxResponseBytes: REFUSAL_MAX_BYTES, defaultTimeoutMs: probeMs });
  const SafeWebSocket = createSafeWebSocket(policy);
  return {
    async descriptor(serverUrl, signal) {
      policy.authorizeUrl(serverUrl);
      const client = T3Client.create({ baseUrl: serverUrl, fetch: safeFetch, webSocket: SafeWebSocket });
      try {
        return await client.auth.descriptor(signal);
      } finally {
        await client.close();
      }
    },
    open({ serverUrl, store, label, accessToken }) {
      policy.authorizeUrl(serverUrl);
      // Bind the actual OAuth exchange HTTP transport to our deadline signal because
      // @wyrd-company/t3code-lib 0.11.0's exchangePairingToken does not accept a signal option.
      let exchangeSignal = null;
      const boundFetch = (input, init = {}) => {
        const extra = exchangeSignal;
        const signal = init.signal && extra ? AbortSignal.any([init.signal, extra]) : (init.signal ?? extra);
        return safeFetch(input, signal ? { ...init, signal } : init);
      };
      const client = T3Client.create({ baseUrl: serverUrl, ...(accessToken ? { accessToken } : { credentials: store, renewPairingSessions: true }), clientLabel: label, openTimeoutMs: probeMs, fetch: boundFetch, webSocket: SafeWebSocket });
      return {
        async exchange(token, dpopKey, signal) {
          exchangeSignal = signal ?? null;
          try {
            return await client.auth.exchangePairingToken(token, { dpopKey, clientLabel: label, clientDeviceType: "bot" });
          } finally {
            exchangeSignal = null;
          }
        },
        environmentId: async (signal) => (await client.server.getConfig(signal)).environment.environmentId,
        session: (signal) => client.auth.sessionState(signal),
        async toolEntry(signal) {
          return (await client.rpc.call("server.getSettings", {}, signal)).mcpServers?.kiroshi;
        },
        setToolEntry: (kiroshi, signal) => client.rpc.call("server.updateSettings", { patch: { mcpServers: { kiroshi } } }, signal),
        // An authenticated request, which also lets the library renew a token that is due.
        async authenticate(signal) {
          try {
            return await client.auth.websocketTicket(signal);
          } catch (error) {
            if (error?.status !== 401) throw error;
            throw (await server401Classification(serverUrl, store, signal, safeRefusalFetch)) ?? error;
          }
        },
        // Use the single-connection RPC stream directly so server disconnect ends the stream
        // immediately rather than silently reconnecting without environment reconfirmation.
        watchThreads: (signal) => {
          const loadArchivedSnapshot = () =>
            client.rpc.call("orchestration.getArchivedShellSnapshot", {}, signal).catch(() => null);
          return threadEvents(
            () => client.rpc.stream("orchestration.subscribeShell", { requestCompletionMarker: true }, { signal }),
            { loadArchivedSnapshot },
          );
        },
        readThread: (threadId, signal) => client.rpc.call("orchestration.getThreadProjection", { threadId }, signal),
        threadCommand: (threadId, command, args, signal) => {
          if (typeof command !== "string" || command.trim().length === 0) {
            throw new PairingError(400, "invalid_input", "Provide a non-empty thread command name.", { reason: "malformed_request" });
          }
          if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
            throw new PairingError(400, "invalid_input", "Thread command args must be a JSON object when provided.", { reason: "malformed_request" });
          }
          const extra = args ?? {};
          // Pin the verified threadId and command type last so caller args cannot redirect to another thread.
          const payload = {
            ...extra,
            type: command,
            commandId: typeof extra.commandId === "string" && extra.commandId.trim().length > 0 ? extra.commandId : randomUUID(),
            threadId,
          };
          return client.rpc.call("orchestration.dispatchCommand", payload, signal);
        },
        close: () => client.close(),
      };
    },
  };
}

const parseTimestampMs = (value) => {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const RESTORE_UPDATED_GAP_MS = 1_000;

/**
 * The thread items of a stock shell stream, as `{ threadId, kind, data }` with plain JSON data,
 * after one `{ ready: true }` once the server's first snapshot shows the stream is live.
 *
 * `itemsOrOpen` may be an async iterable or a factory `() => AsyncIterable`. When
 * `loadArchivedSnapshot` is provided, it is queried BEFORE opening the live shell stream so any
 * thread archived before startup (including one restored during startup) is already in
 * `knownThreadIds`; if the opening active snapshot advanced past the pre-open archived snapshot's
 * sequence, a second archived snapshot records any thread archived in that narrow gap into
 * `knownThreadIds` without moving `baselineCreatedMs`.
 */
export async function* threadEvents(itemsOrOpen, { initialArchivedSnapshot = null, loadArchivedSnapshot = null } = {}) {
  let ready = false;
  let baselineCreatedMs = null;
  const knownThreadIds = new Set();

  const recordThread = (thread, { updateBaseline = true } = {}) => {
    const id = thread?.id ?? thread?.threadId;
    if (typeof id === "string") knownThreadIds.add(id);
    if (!updateBaseline) return;
    // Track only `createdAt` (never `updatedAt`) so archiving or editing an unrelated thread
    // can never advance the creation baseline past a genuinely newly created thread.
    const createdMs = parseTimestampMs(thread?.createdAt);
    if (createdMs !== null && (baselineCreatedMs === null || createdMs > baselineCreatedMs)) {
      baselineCreatedMs = createdMs;
    }
  };

  const recordSnapshot = (snapshot, options = {}) => {
    for (const list of [snapshot?.threads, snapshot?.archivedThreads]) {
      if (!Array.isArray(list)) continue;
      for (const thread of list) recordThread(thread, options);
    }
  };

  let archivedBefore = initialArchivedSnapshot;
  if (archivedBefore === null && typeof loadArchivedSnapshot === "function") {
    archivedBefore = await Promise.resolve(loadArchivedSnapshot()).catch(() => null);
  }
  recordSnapshot(archivedBefore, { updateBaseline: true });

  const items = typeof itemsOrOpen === "function" ? itemsOrOpen() : itemsOrOpen;

  for await (const entry of items) {
    if (entry?.kind === "decode-error") continue;
    const item = entry?.kind === "item" ? entry.value : entry;
    if (!item || typeof item !== "object") continue;
    if (item.kind === "snapshot") {
      recordSnapshot(item.snapshot, { updateBaseline: !ready });
      if (!ready) {
        const beforeSeq = typeof archivedBefore?.snapshotSequence === "number" ? archivedBefore.snapshotSequence : null;
        const activeSeq = typeof item.snapshot?.snapshotSequence === "number" ? item.snapshot.snapshotSequence : null;
        if (
          typeof loadArchivedSnapshot === "function" &&
          (beforeSeq === null || activeSeq === null || activeSeq > beforeSeq)
        ) {
          const archivedAfter = await Promise.resolve(loadArchivedSnapshot()).catch(() => null);
          recordSnapshot(archivedAfter, { updateBaseline: false });
        }
        ready = true;
        yield { ready: true };
      }
      continue;
    }
    if (item.kind === "thread.created") {
      const threadId = item.thread?.id ?? item.thread?.threadId ?? item.threadId;
      if (typeof threadId === "string") {
        knownThreadIds.add(threadId);
        yield { threadId, kind: "thread.created", data: JSON.parse(JSON.stringify(item)) };
      }
      continue;
    }
    if (item.kind === "thread.updated") {
      const threadId = item.thread?.id ?? item.thread?.threadId;
      if (typeof threadId === "string") {
        const cloned = JSON.parse(JSON.stringify(item));
        const isFirstSight = ready && !knownThreadIds.has(threadId);
        knownThreadIds.add(threadId);
        const createdMs = parseTimestampMs(item.thread?.createdAt);
        const updatedMs = parseTimestampMs(item.thread?.updatedAt);
        const isArchivedOrDeleted =
          item.location === "archive" ||
          item.thread?.archivedAt != null ||
          item.thread?.deletedAt != null;
        const predatesBaseline = createdMs !== null && baselineCreatedMs !== null && createdMs < baselineCreatedMs;
        // Stock `thread.create` sets `createdAt === updatedAt` (coalescing within ShellStream's
        // 50 ms window stays far below 1 s), whereas restoring a pre-existing archived thread
        // advances `updatedAt` to the restore time while keeping its earlier `createdAt`.
        const looksRestoredPreExisting =
          createdMs !== null && updatedMs !== null && updatedMs - createdMs >= RESTORE_UPDATED_GAP_MS;
        if (isFirstSight && !isArchivedOrDeleted && !predatesBaseline && !looksRestoredPreExisting) {
          yield { threadId, kind: "thread.created", data: cloned };
        }
        yield { threadId, kind: "thread.updated", data: cloned };
      }
      continue;
    }
    const threadId = item.kind === "thread.patched" || item.kind === "thread.removed" ? item.threadId : undefined;
    if (typeof threadId === "string") {
      // Retain removed/archived thread IDs in `knownThreadIds` so restoring an archived thread
      // later emits `thread.updated` without re-triggering `thread.created`.
      knownThreadIds.add(threadId);
      yield { threadId, kind: item.kind, data: JSON.parse(JSON.stringify(item)) };
    }
  }
}

/**
 * A pairing's credential store: in memory while the pairing is being checked, and in its private
 * file once the Controller keeps it. Renewals the library makes go to the same place.
 */
function holderStore(file, committed) {
  const disk = fileCredentialStore(file);
  const memory = memoryCredentialStore();
  let onDisk = committed;
  return {
    load: () => (onDisk ? disk.load() : memory.load()),
    save: (credentials) => (onDisk ? disk.save(credentials) : memory.save(credentials)),
    async clear() {
      await memory.clear();
      await disk.clear();
      deleteRecord(file);
    },
    async commit() {
      await disk.save(await memory.load());
      await memory.clear();
      onDisk = true;
    },
  };
}

/**
 * - `dir` is the Controller store folder.
 * - `policy` authorizes direct pairing destinations before any network activity.
 * - `connector` reaches T3 Code servers; the default uses `@wyrd-company/t3code-lib` with `policy`.
 */
export function createPairings({ dir, policy, probeMs = PROBE_MS, connector = createLibraryConnector(policy, { probeMs }), agents = null, events = null, log = () => {}, clock = Date.now }) {
  const recordsFile = join(dir, "pairings.json");
  const endedFile = join(dir, "ended-sessions.json");
  const credentials = privateDirectory(join(dir, "credentials"));
  const records = readRecord(recordsFile, {});
  const saveRecords = heldRecord(recordsFile, records).save;
  let ended = readRecord(endedFile, []);
  const saveEnded = (next) => {
    writeRecord(endedFile, next);
    ended = next;
  };
  const live = new Map();
  /** The pairing each user is making with a server, by both. */
  const making = new Map();
  const pairingCreatedListeners = new Set();
  const pairingEndedListeners = new Set();
  const now = () => new Date(clock()).toISOString();
  const credentialFile = (pairingId) => join(credentials, `${pairingId}.json`);
  let eventsRef = events;

  const notifyCreatedListeners = (record) => {
    for (const listener of [...pairingCreatedListeners]) {
      try {
        listener(record);
      } catch {}
    }
  };

  const notifyEndedListeners = (record) => {
    for (const listener of [...pairingEndedListeners]) {
      try {
        listener(record);
      } catch {}
    }
  };

  /** A person's windows ask again after their own pairings change, also when no plugin runs in more or fewer places. */
  const tellWindows = (userId) => eventsRef?.notifyAvailabilityChanged?.(userId, { force: true });

  const authorizeDestination = (serverUrl, user) => {
    if (!policy) return;
    try {
      policy.authorizeUrl(serverUrl);
    } catch (error) {
      if (error instanceof DestinationError) {
        log("pairing-destination-refused", { user: user?.userId, serverUrl, reason: error.reason });
        throw new PairingError(403, "denied", error.message, { reason: error.reason });
      }
      throw error;
    }
  };

  const find = (user, environmentId) => Object.values(records).find((record) => record.userId === user.userId && record.environmentId === environmentId);
  const holderOf = (record) => record.holder ?? "controller";
  const view = (record) => ({
    environmentId: record.environmentId,
    label: record.label,
    ...(record.serverUrl ? { serverUrl: record.serverUrl } : {}),
    holder: holderOf(record),
    sessionId: record.sessionId,
    tokenExpiry: record.tokenExpiry ?? null,
    pairedAt: record.pairedAt,
  });

  const appendEnded = ({ pairingId, userId, environmentId, sessionId, state, tokenExpiry, cause }) => {
    const recorded = {
      ...(pairingId ? { pairingId } : {}),
      userId,
      environmentId,
      sessionId,
      state,
      ...(tokenExpiry ? { tokenExpiry } : {}),
      endedAt: now(),
      cause,
    };
    saveEnded([...ended, recorded]);
    return recorded;
  };

  // The holder's side of one pairing: its connection, its store and the requests in flight.
  const holderFor = (record) => {
    let holder = live.get(record.pairingId);
    if (!holder) {
      const store = holderStore(credentialFile(record.pairingId), true);
      holder = { store, connection: connector.open({ serverUrl: record.serverUrl, store, label: CLIENT_LABEL }), inFlight: new Set(), ending: false };
      live.set(record.pairingId, holder);
    }
    return holder;
  };

  // Every request with a pairing's session goes through here, so ending the pairing can stop new
  // ones and wait for those in flight before it closes the connection.
  const use = (holder, work) => {
    if (holder.ending) return Promise.reject(new PairingError(409, "pairing_ending", "This pairing is ending."));
    const running = work(AbortSignal.timeout(probeMs));
    holder.inFlight.add(running);
    const settle = () => holder.inFlight.delete(running);
    running.then(settle, settle);
    return running;
  };

  // Drops a live holder after server loss so affected subscriptions end immediately and the next
  // check or resubscription opens a fresh connection and reconfirms the authenticated environment.
  const dropHolder = (pairingId, holder, reason) => {
    if (live.get(pairingId) === holder) live.delete(pairingId);
    for (const watcher of [...(holder.watchers ?? [])]) {
      watcher.reason ??= reason;
      watcher.abort.abort();
    }
    void holder.connection.close().catch(() => {});
  };

  // Ends a held session in the contract's order and records it once, however often a failed write has it ended.
  // Returns the recorded session.
  const end = async (holder, { pairingId, userId, environmentId, sessionId, tokenExpiry }, cause) => {
    const before = ended.find((entry) => entry.pairingId === pairingId);
    let state;
    try {
      const ack = await endPairing(
        {
          async stopRequests() {
            holder.ending = true;
            for (const watcher of [...(holder.watchers ?? [])]) {
              watcher.reason = "access_revoked";
              watcher.abort.abort();
            }
            await Promise.allSettled([...holder.inFlight]);
          },
          // The library renews a session only inside a request the holder makes, and the previous
          // step stopped every request, so nothing renews it from here on.
          async stopRenewal() {},
          closeTransports: () => holder.connection.close(),
          deleteCredentials: () => holder.store.clear(),
        },
        pairingId,
        sessionId,
      );
      state = recordSession(before?.state, { kind: "ack", ack });
    } catch (error) {
      log("pairing-end-failed", { pairing: pairingId, message: error.message });
      state = recordSession(before?.state, { kind: "no_ack", cause: "failed" });
    }
    live.delete(pairingId);
    const recorded = { userId, environmentId, sessionId, state, ...(tokenExpiry ? { tokenExpiry } : {}), endedAt: now(), cause };
    saveEnded([...ended.filter((entry) => entry.pairingId !== pairingId), { pairingId, ...recorded }]);
    log("pairing-ended", { pairing: pairingId, user: userId, environmentId, sessionId, state, cause });
    return recorded;
  };

  const forget = (record) => {
    delete records[record.pairingId];
    saveRecords();
    notifyEndedListeners(record);
    tellWindows(record.userId);
  };

  // Ends a pairing that the Controller holds. It is forgotten once its end is recorded, so that whoever
  // ends it can do so again after a failed write. Everybody who ends it meanwhile waits for the same end.
  const endRecord = (record, cause) => {
    const holder = live.get(record.pairingId) ?? { store: holderStore(credentialFile(record.pairingId), true), connection: { close: async () => {} }, inFlight: new Set(), ending: false };
    live.set(record.pairingId, holder);
    holder.ended ??= end(holder, record, cause).then((recorded) => {
      forget(record);
      return recorded;
    }).catch((error) => {
      holder.ended = undefined;
      throw error;
    });
    return holder.ended;
  };

  /** Records the end of pairings that Agents hold, and then forgets them. One whose end is recorded already, before a write that failed, is not recorded twice. */
  const endHeld = (held, state, cause) => {
    const isNew = ({ pairingId }) => !ended.some((entry) => entry.pairingId === pairingId);
    const added = held.filter(isNew).map(({ pairingId, userId, environmentId, sessionId, tokenExpiry }) => ({ pairingId, userId, environmentId, sessionId, state, ...(tokenExpiry ? { tokenExpiry } : {}), endedAt: now(), cause }));
    if (added.length > 0) saveEnded([...ended, ...added]);
    for (const { pairingId } of held) delete records[pairingId];
    saveRecords();
    for (const record of held) {
      notifyEndedListeners(record);
      eventsRef?.notifyPairingEnded(record.pairingId);
      tellWindows(record.userId);
    }
  };

  // Pairs the user with the server at `serverUrl` once it proves to be the environment they named.
  const pairWith = async (user, environmentId, serverUrl, token) => {
    let descriptor;
    try {
      descriptor = await connector.descriptor(serverUrl, AbortSignal.timeout(probeMs));
    } catch (error) {
      log("pairing-failed", { user: user.userId, serverUrl, reason: "server_unreachable", message: error.message });
      throw new PairingError(503, "server_unreachable", "The T3 Code server at that link cannot be reached from the Kiroshi service.", { serverUrl });
    }
    if (descriptor.environmentId !== environmentId) {
      log("pairing-failed", { user: user.userId, serverUrl, reason: "identity_mismatch", stage: "descriptor", expected: environmentId, reported: descriptor.environmentId });
      throw new PairingError(409, "identity_mismatch", `The server at that link is ${shownId(descriptor.environmentId)}, not ${shownId(environmentId)}. Nothing was paired.`, { expected: environmentId, reported: descriptor.environmentId });
    }

    const pairingId = `pairing-${randomUUID()}`;
    const store = holderStore(credentialFile(pairingId), false);
    const holder = { store, connection: connector.open({ serverUrl, store, label: CLIENT_LABEL }), inFlight: new Set(), ending: false };
    try {
      await use(holder, (signal) => holder.connection.exchange(token, generateDpopKey(), signal));
    } catch (error) {
      await holder.connection.close();
      await store.clear();
      const reason = typeof error.status === "number" ? "exchange_rejected" : "server_unreachable";
      log("pairing-failed", { user: user.userId, serverUrl, reason, status: error.status });
      throw new PairingError(reason === "exchange_rejected" ? 409 : 503, reason, reason === "exchange_rejected" ? "The server refused the pairing link. Pairing links work once and expire; create a new one." : "The T3 Code server stopped answering while pairing.", { serverUrl });
    }

    let reported;
    let session;
    try {
      session = await use(holder, (signal) => holder.connection.session(signal));
      reported = await use(holder, (signal) => holder.connection.environmentId(signal));
    } catch (error) {
      const recorded = await end(holder, { pairingId, userId: user.userId, environmentId, sessionId: session?.sessionId ?? "unknown", tokenExpiry: session?.expiresAt }, "unconfirmed");
      log("pairing-failed", { user: user.userId, serverUrl, reason: "unconfirmed", message: error.message });
      throw new PairingError(503, "server_unreachable", "The server issued a session but did not confirm its identity. Kiroshi deleted the session's credential.", { session: recorded });
    }
    if (reported !== environmentId) {
      const recorded = await end(holder, { pairingId, userId: user.userId, environmentId: reported, sessionId: session.sessionId, tokenExpiry: session.expiresAt }, "identity_mismatch");
      log("pairing-failed", { user: user.userId, serverUrl, reason: "identity_mismatch", stage: "authenticated", expected: environmentId, reported });
      throw new PairingError(409, "identity_mismatch", `The server's authenticated connection reported ${shownId(reported)}, not ${shownId(environmentId)}. Kiroshi deleted the new session's credential.`, { expected: environmentId, reported, session: recorded });
    }

    const record = { pairingId, userId: user.userId, environmentId, label: descriptor.label ?? environmentId, serverUrl, holder: "controller", sessionId: session.sessionId, tokenExpiry: session.expiresAt ?? null, pairedAt: now() };
    try {
      await store.commit();
      records[pairingId] = record;
      saveRecords();
    } catch (error) {
      await holder.connection.close();
      await store.clear();
      throw error;
    }
    live.set(pairingId, holder);
    log("paired", { pairing: pairingId, user: user.userId, environmentId, holder: "controller", sessionId: session.sessionId });
    notifyCreatedListeners(record);
    tellWindows(user.userId);
    return view(record);
  };

  // Pairs the user with a server through its approved Kiroshi Agent, replacing an earlier direct
  // Controller pairing if one existed for the same user and server.
  const pairThroughAgent = async (user, environmentId, token, agent, existingDirect) => {
    const pairingId = `pairing-${randomUUID()}`;
    const reply = await agents.requestPairing(agent.agentId, { pairingId, userId: user.userId, environmentId, pairingToken: token });
    if (!reply.ok) {
      const failure = reply.message;
      if (failure.reason === "identity_mismatch") {
        const ack = failure.deletion;
        const state = ack ? recordSession(undefined, { kind: "ack", ack }) : recordSession(undefined, { kind: "no_ack", cause: "failed" });
        const recorded = appendEnded({
          pairingId,
          userId: user.userId,
          environmentId: failure.observed ?? environmentId,
          sessionId: ack?.sessionId ?? "unknown",
          state,
          cause: "identity_mismatch",
        });
        log("pairing-failed", { user: user.userId, agent: agent.agentId, reason: "identity_mismatch", expected: environmentId, reported: failure.observed });
        throw new PairingError(409, "identity_mismatch", `The server's authenticated connection reported ${shownId(failure.observed)}, not ${shownId(environmentId)}. Kiroshi deleted the new session's credential.`, { expected: environmentId, reported: failure.observed, session: recorded });
      }
      log("pairing-failed", { user: user.userId, agent: agent.agentId, reason: failure.reason });
      throw new PairingError(409, "exchange_rejected", "The Kiroshi Agent could not use the pairing link at its T3 Code server. A link works once and expires.");
    }

    if (existingDirect) {
      await endRecord(existingDirect, "replaced_by_agent");
    }

    const record = {
      pairingId,
      userId: user.userId,
      environmentId: reply.message.environmentId,
      label: agent.server?.label ?? environmentId,
      holder: agent.agentId,
      sessionId: reply.message.sessionId,
      tokenExpiry: reply.message.tokenExpiry ?? null,
      pairedAt: now(),
    };
    records[pairingId] = record;
    saveRecords();
    log("paired", { pairing: pairingId, user: user.userId, environmentId, holder: agent.agentId, sessionId: record.sessionId });
    notifyCreatedListeners(record);
    tellWindows(user.userId);
    return view(record);
  };

  // Pairs the user with a server through its approved Agent when it has one, or directly otherwise.
  const pairNow = async (user, environmentId, serverUrl, token) => {
    const existing = find(user, environmentId);
    const agent = agents?.approvedForServer(environmentId) ?? null;
    if (!agent) authorizeDestination(serverUrl, user);
    if (existing && (!agent || holderOf(existing) === agent.agentId)) {
      throw new PairingError(409, "already_paired", "You have already paired this environment. Remove that pairing first.", { environmentId });
    }
    if (!agent) return pairWith(user, environmentId, serverUrl, token);
    return pairThroughAgent(user, environmentId, token, agent, existing && holderOf(existing) === "controller" ? existing : null);
  };

  return {
    /** Attaches the events component once constructed. */
    attachEvents(nextEvents) {
      eventsRef = nextEvents;
    },

    /** Registers a listener invoked whenever any pairing is created. Returns an unsubscribe fn. */
    onPairingCreated(listener) {
      pairingCreatedListeners.add(listener);
      return () => pairingCreatedListeners.delete(listener);
    },

    /** Registers a listener invoked whenever any pairing ends or is rejected. Returns an unsubscribe fn. */
    onPairingEnded(listener) {
      pairingEndedListeners.add(listener);
      return () => pairingEndedListeners.delete(listener);
    },

    /**
     * Executes `thread.read` or `thread.command` through the holder of the user's pairing (Controller or
     * Agent), or without a user through the Agent beside the server, with that Agent's own connection.
     */
    async performThreadOp(user, environmentId, { operation, threadId, only, command, args, signal } = {}) {
      if (user === null) {
        const agent = agents?.approvedForServer(environmentId);
        if (!agent) throw new PairingError(503, "unavailable", "Without a person, only the Kiroshi Agent beside a server reaches its threads, and this server has none.", { reason: "no_agent", target: { kind: "server", environmentId } });
        return agents.performThreadOp(agent.agentId, { environmentId, operation, threadId, only, command, args, signal });
      }
      const record = find(user, environmentId);
      if (!record) {
        throw new PairingError(403, "denied", "You have no pairing with that environment.", { reason: "no_pairing" });
      }
      if (holderOf(record) !== "controller") {
        if (!agents || typeof agents.performThreadOp !== "function") {
          throw new PairingError(503, "unavailable", "No Agent manager is available for this server's pairing.", { reason: "no_agent", target: { kind: "server", environmentId } });
        }
        return agents.performThreadOp(holderOf(record), {
          pairingId: record.pairingId,
          environmentId,
          operation,
          threadId,
          only,
          command,
          args,
          signal,
        });
      }
      authorizeDestination(record.serverUrl, user);
      const holder = holderFor(record);
      const exec = async (opSignal) => {
        const combinedSignal = signal ? AbortSignal.any([opSignal, signal]) : opSignal;
        const reported = await holder.connection.environmentId(combinedSignal);
        if (reported !== environmentId) {
          throw new PairingError(503, "unavailable", "The paired server reported a different identity.", { reason: "server_changed", target: { kind: "server", environmentId } });
        }
        if (operation === "thread.read") {
          if (typeof holder.connection.readThread !== "function") {
            throw new PairingError(502, "backend_failed", "The T3 Code server connector does not support thread reads.");
          }
          return holder.connection.readThread(threadId, combinedSignal);
        }
        if (operation === "thread.command") {
          if (typeof holder.connection.threadCommand !== "function") {
            throw new PairingError(502, "backend_failed", "The T3 Code server connector does not support thread commands.");
          }
          return holder.connection.threadCommand(threadId, command, args, combinedSignal);
        }
        throw new PairingError(400, "invalid_input", `Unsupported thread operation ${operation}.`, { reason: "malformed_request" });
      };
      try {
        return await use(holder, exec);
      } catch (error) {
        if (error instanceof PairingError) throw error;
        if (signal?.aborted) {
          throw new PairingError(409, "cancelled", "The thread operation was cancelled.");
        }
        if (error?.name === "T3PreconditionError") {
          throw new PairingError(400, "invalid_input", "The thread command or payload is not supported by the T3 Code server.", { reason: "malformed_request" });
        }
        const refusal = serverRefusal(error);
        if (refusal) throw new PairingError(502, "backend_failed", refusal);
        const effect = classify(error);
        if (effect.effect === "session_rejected") {
          await endRecord(record, `session_rejected:${effect.cause}`);
          throw new PairingError(403, "denied", "Your server pairing session was rejected.", { reason: "no_pairing" });
        }
        throw new PairingError(503, "unavailable", "The paired T3 Code server could not complete the thread operation.", { reason: "server_unavailable", target: { kind: "server", environmentId } });
      }
    },

    /** Internal lookups for the Agent manager and events component. */
    findForUser: (user, environmentId) => find(user, environmentId) ?? null,
    getById: (pairingId) => records[pairingId] ?? null,
    allContractPairings: () =>
      Object.values(records).map((record) => ({
        pairingId: record.pairingId,
        userId: record.userId,
        environmentId: record.environmentId,
        sessionId: record.sessionId,
        holder: holderOf(record),
      })),
    contractPairingsForUser: (userId) =>
      Object.values(records)
        .filter((record) => record.userId === userId)
        .map((record) => ({
          pairingId: record.pairingId,
          userId: record.userId,
          environmentId: record.environmentId,
          sessionId: record.sessionId,
          holder: holderOf(record),
        })),
    /** Whether the user's last pairing with a server was ended on purpose, and they turned no plugin on there since. T3 Code then leaves the server alone. */
    staysEnded(userId, environmentId) {
      const last = ended.findLast((entry) => entry.userId === userId && entry.environmentId === environmentId);
      return ENDED_ON_PURPOSE.includes(last?.cause) && last.turnedOn !== true;
    },
    /** The user turned on a plugin that runs beside the server, so T3 Code may connect it again. */
    allowAgain(userId, environmentId) {
      if (!this.staysEnded(userId, environmentId)) return;
      const last = ended.findLastIndex((entry) => entry.userId === userId && entry.environmentId === environmentId);
      saveEnded(ended.with(last, { ...ended[last], turnedOn: true }));
    },
    grantsForAgent: (agentId) =>
      Object.values(records)
        .filter((record) => holderOf(record) === agentId)
        .map((record) => ({ pairingId: record.pairingId, userId: record.userId })),
    allContractSessions: () =>
      ended.map(({ userId, environmentId, sessionId, state, tokenExpiry }) => ({
        userId,
        environmentId,
        sessionId,
        state,
        ...(tokenExpiry ? { tokenExpiry } : {}),
      })),

    /** Records an Agent's deletion acknowledgement, upgrading deletion_unconfirmed to deleted while preserving marked_revoked. */
    recordDeletionAck(ack) {
      let changed = false;
      const next = ended.map((entry) => {
        if ((entry.pairingId && entry.pairingId === ack.pairingId) || (!entry.pairingId && entry.sessionId === ack.sessionId)) {
          const nextState = recordSession(entry.state, { kind: "ack", ack });
          if (nextState !== entry.state) {
            changed = true;
            return { ...entry, state: nextState };
          }
        }
        return entry;
      });
      if (changed) saveEnded(next);
      return changed;
    },

    /** Ends every active pairing held by `agentId`, recording each session as `deletion_unconfirmed`. */
    endAllForAgent(agentId, cause) {
      const target = Object.values(records).filter((record) => holderOf(record) === agentId);
      if (target.length === 0) return [];
      endHeld(target, recordSession(undefined, { kind: "no_ack", cause: cause === "agent_revoked" ? "revoked" : "disconnected" }), cause);
      return target;
    },

    /** Handles a definitive `session_rejected` reported by an Agent for a pairing it holds. */
    handleAgentSessionRejected(agentId, { pairingId, sessionId, cause }) {
      const record = records[pairingId];
      if (!record || holderOf(record) !== agentId) return false;
      endHeld([{ ...record, sessionId: sessionId || record.sessionId }], recordSession(undefined, { kind: "no_ack", cause: "disconnected" }), `session_rejected:${cause}`);
      log("agent-pairing-session-rejected", { pairing: pairingId, agent: agentId, sessionId: record.sessionId, cause });
      return true;
    },

    /** The user's own pairings, without credentials. */
    list(user) {
      return Object.values(records)
        .filter((record) => record.userId === user.userId)
        .map(view);
    },

    /** Pairs the user with the server of a stock pairing link, through its approved Agent when one exists or directly otherwise. */
    async pair(user, { link, environmentId }) {
      const { serverUrl, token } = parsePairingLink(link);
      if (!isApiValue("T3CodeId", environmentId)) {
        throw new PairingError(400, "invalid_input", "Name the environment ID of the server you mean to pair.", { reason: "malformed_request" });
      }
      const key = idKey(user.userId, environmentId);
      // A request that arrives while another one pairs waits for it, and then finds its pairing or tries its own link.
      while (making.has(key)) await making.get(key).catch(() => {});
      const pairing = pairNow(user, environmentId, serverUrl, token);
      making.set(key, pairing);
      try {
        return await pairing;
      } finally {
        making.delete(key);
      }
    },

    /**
     * Checks the user's pairing with a server through its own session: an authenticated request,
     * then the environment ID the authenticated connection reports. A definitive stock rejection
     * ends the pairing; anything else leaves it held and reports the server unavailable.
     */
    async status(user, environmentId) {
      const record = find(user, environmentId);
      if (!record) throw new PairingError(403, "denied", "You have no pairing with that environment.", { reason: "no_pairing" });
      if (holderOf(record) !== "controller" && agents) {
        const agentStatus = agents.pairingStatus(record.holder);
        return { ...view(record), ...agentStatus };
      }
      authorizeDestination(record.serverUrl, user);
      const holder = holderFor(record);
      try {
        await use(holder, (signal) => holder.connection.authenticate(signal));
        const reported = await use(holder, (signal) => holder.connection.environmentId(signal));
        const session = await use(holder, (signal) => holder.connection.session(signal)).catch(() => null);
        if (session?.expiresAt && session.expiresAt !== record.tokenExpiry) {
          record.tokenExpiry = session.expiresAt;
          try {
            saveRecords();
          } catch (error) {
            // The session works all the same. The next check tries again.
            logFailure(log, "pairing-not-stored", error);
          }
        }
        if (reported !== environmentId) return { ...view(record), state: "changed", reason: "server_changed", reported };
        return { ...view(record), state: "confirmed" };
      } catch (error) {
        if (error instanceof PairingError) throw error;
        const effect = classify(error);
        if (effect.effect === "session_rejected") {
          const recorded = await endRecord(record, `session_rejected:${effect.cause}`);
          return { ...view(record), state: "ended", reason: "session_rejected", cause: effect.cause, session: recorded };
        }
        dropHolder(record.pairingId, holder, "server_lost");
        log("pairing-unavailable", { pairing: record.pairingId, environmentId, error: error.name, status: error.status });
        return { ...view(record), state: "unavailable", reason: "server_unavailable" };
      }
    },

    /**
     * The thread events the user's pairing with a server observes, until `signal` aborts, the
     * paired server disconnects (`server_lost`), or the pairing ends (`access_revoked`), after
     * `{ ready: true }` once the server's stream is live. Only the pairing's own user reaches them.
     */
    async *watch(user, environmentId, signal) {
      const record = find(user, environmentId);
      if (!record) throw new PairingError(403, "denied", "You have no pairing with that environment.", { reason: "no_pairing" });
      authorizeDestination(record.serverUrl, user);
      const holder = holderFor(record);
      if (holder.ending) throw new PairingError(409, "interrupted", "The pairing ended.", { reason: "access_revoked" });
      const watcher = { abort: new AbortController(), reason: null };
      holder.watchers ??= new Set();
      holder.watchers.add(watcher);
      let lost = false;
      try {
        yield* holder.connection.watchThreads(AbortSignal.any([signal, watcher.abort.signal]));
        if (!signal.aborted && !watcher.abort.signal.aborted && !holder.ending) lost = true;
      } catch {
        if (signal.aborted) return;
        if (watcher.reason === "access_revoked" || holder.ending) {
          throw new PairingError(409, "interrupted", "The pairing ended.", { reason: "access_revoked" });
        }
        lost = true;
      } finally {
        holder.watchers.delete(watcher);
      }
      if (signal.aborted) return;
      if (watcher.reason === "access_revoked" || holder.ending) {
        throw new PairingError(409, "interrupted", "The pairing ended.", { reason: "access_revoked" });
      }
      if (lost || watcher.reason === "server_lost") {
        dropHolder(record.pairingId, holder, "server_lost");
        throw new PairingError(503, "interrupted", "The paired server disconnected.", { reason: "server_lost" });
      }
    },

    /** Ends the user's pairing with a server and returns the recorded session. */
    async unpair(user, environmentId) {
      const record = find(user, environmentId);
      if (!record) throw new PairingError(403, "denied", "You have no pairing with that environment.", { reason: "no_pairing" });
      if (holderOf(record) !== "controller" && agents) {
        endHeld([record], recordSession(undefined, { kind: "no_ack", cause: "disconnected" }), "removed");
        const ack = await agents.endAgentPairing(record.holder, record.pairingId);
        if (ack) {
          saveEnded(ended.map((entry) =>
            entry.pairingId === record.pairingId ? { ...entry, state: recordSession(entry.state, { kind: "ack", ack }) } : entry,
          ));
        }
        return ended.findLast((entry) => entry.pairingId === record.pairingId);
      }
      return endRecord(record, "removed");
    },

    /** The recorded sessions of ended pairings that are not `marked_revoked`: every one for a service owner, the user's own otherwise. */
    sessions(user, owner) {
      return ended.filter((session) => session.state !== "marked_revoked" && (owner || session.userId === user.userId));
    },

    /** Records that the server's owner revoked a recorded session or found it gone. */
    markRevoked(user, owner, request) {
      const marking = markSessionRevoked(ended, owner ? [user.userId] : [], { userId: user.userId, kind: "user" }, request);
      if (marking.outcome === "recorded") {
        saveEnded(marking.sessions);
        log("session-marked-revoked", { user: user.userId, environmentId: request.environmentId, sessionId: request.sessionId });
      }
      return marking;
    },

    /** Closes every connection without ending any pairing; their credentials stay for the next start. */
    async close() {
      await Promise.allSettled([...live.values()].map((holder) => holder.connection.close()));
      live.clear();
    },
  };
}
