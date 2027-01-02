// The Agent's side of T3 Code server pairings and authenticated server-identity confirmation.
// Reuses the Controller's reviewed `@wyrd-company/t3code-lib` connector and 401 classification
// helper (`createLibraryConnector` and `classify`) without duplicating the compatibility probe.
//
// Each pairing has its own DPoP proof key and private credential file in the Agent store. The
// Agent keeps an authenticated RPC stream open for each held pairing, observes live thread events
// and server disconnects, distinguishes definitive stock session rejection (`session_expired` or
// `session_revoked`) from temporary server loss, and computes `ServerObservation` through the
// service contract's `observeServer`.
import { setTimeout as delay } from "node:timers/promises";
import { openLocalSession } from "./local-session.mjs";
import { endPairing, observeServer, shownId } from "@wyrd-company/kiroshi-service-contract";
import { fileCredentialStore, generateDpopKey, memoryCredentialStore } from "@wyrd-company/t3code-lib";

import { createPairingPolicy } from "../extensions/pairing-policy.mjs";
import { classify, CLIENT_LABEL, createLibraryConnector, PairingError, serverRefusal } from "../extensions/pairings.mjs";
import { deleteRecord, logFailure } from "../extensions/store.mjs";

const DEFAULT_PROBE_MS = 5_000;
// The first live snapshot also waits for archived threads, which can number in the thousands.
const FIRST_SNAPSHOT_MS = 30_000;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_RETRY_MAX_MS = 5_000;

/**
 * Builds the strict destination policy for an Agent's single configured local T3 Code server.
 * Only that exact server origin is allowed; unsafe IP addresses, redirects, and self-bindings are
 * refused through the same reviewed policy the Controller uses.
 */
export function createAgentServerPolicy(serverUrl, { listen = null, boundAddress = () => null, resolver = null } = {}) {
  const parsed = URL.parse(String(serverUrl ?? ""));
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.port === "0") {
    throw new Error(`--server must be an http or https URL for the T3 Code server this Agent runs alongside, not ${JSON.stringify(serverUrl)}.`);
  }
  return createPairingPolicy({
    // Non-loopback sentinel so ONLY the configured server origin is permitted (never wildcard loopback).
    origin: new URL("https://agent-policy.invalid"),
    listen,
    boundAddress,
    allowedOrigins: [parsed.origin],
    ...(resolver ? { resolver } : {}),
  });
}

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
 * Formats the stock public descriptor (`/.well-known/t3/environment`) as a contract `ServerIdentity`.
 */
export function descriptorToServerIdentity(descriptor) {
  const platform =
    typeof descriptor?.platform === "string"
      ? descriptor.platform
      : typeof descriptor?.platform?.os === "string"
        ? descriptor.platform.os
        : "unknown";
  return {
    environmentId: String(descriptor.environmentId),
    label: typeof descriptor.label === "string" && descriptor.label.length > 0 ? descriptor.label : shownId(String(descriptor.environmentId)),
    platform,
  };
}

const sameObservation = (a, b) => a?.state === b?.state && a?.environmentId === b?.environmentId && a?.ownSession === b?.ownSession;

/**
 * Manages the Agent's pairings and authenticated server connections for one T3 Code server.
 */
export function createAgentServerSessions({
  store,
  serverUrl,
  approvedEnvironmentId = null,
  probeMs = DEFAULT_PROBE_MS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_RETRY_MAX_MS,
  connector = null,
  localSession = connector ? connector.localSession : openLocalSession,
  listen = null,
  boundAddress = () => null,
  resolver = null,
  onObservation = () => {},
  onThreadEvent = () => {},
  onSessionRejected = () => {},
  log = () => {},
}) {
  const normalizedServerUrl = String(serverUrl).replace(/\/$/u, "");
  const policy = connector ? null : createAgentServerPolicy(normalizedServerUrl, { listen, boundAddress, resolver });
  const effectiveConnector = connector ?? createLibraryConnector(policy, { probeMs });

  let approved = approvedEnvironmentId;
  const records = store.readPairings();
  const live = new Map();
  let lastObservation = { state: "unconfirmed" };
  let closed = false;

  const saveRecords = store.holdPairings(records).save;

  let own = null;
  let monitor = null;
  let stopMonitor = null;
  let attempted = false;
  let supportsOwnSession = false;
  const computeObservation = () => {
    if (approved && own?.open) {
      const environmentId = own.reportedEnvironmentId;
      return { state: environmentId === approved ? "confirmed" : "changed", environmentId, ownSession: environmentId === approved };
    }
    const held = Object.values(records).map((record) => {
      const entry = live.get(record.pairingId);
      if (entry && !entry.ending && entry.open && typeof entry.reportedEnvironmentId === "string") {
        return { sessionId: record.sessionId, connection: { open: true, environmentId: entry.reportedEnvironmentId } };
      }
      return { sessionId: record.sessionId, connection: { open: false } };
    });
    if (!approved) return held.length === 0 ? { state: "unconfirmed" } : { state: "unavailable" };
    const observation = held.length === 0 && own ? { state: "unavailable" } : observeServer(approved, held);
    return supportsOwnSession && attempted ? { ...observation, ownSession: false } : observation;
  };

  const emitObservation = (force = false) => {
    const next = computeObservation();
    if (force || !sameObservation(next, lastObservation)) {
      lastObservation = next;
      onObservation(next);
    }
    return next;
  };

  // Issuing a session writes to the local database even when T3 Code is stopped.
  // Check reachability first. Only the authenticated connection can confirm identity.
  async function checkReachable(signal) {
    await effectiveConnector.descriptor?.(normalizedServerUrl, AbortSignal.timeout(probeMs));
    signal?.throwIfAborted();
  }

  let opening = false;
  const recentCreations = new Map();
  function reportThread(pairingId, item) {
    // During handover a creation may arrive first on a pairing or the retiring stream.
    // A paired event reaches only that person's subscriptions, so keep one per pairing.
    if (item.kind === "thread.created" && own?.open) {
      const source = recentCreations.get(item.threadId);
      if (source === "agent" || (source === "pairing" && pairingId === undefined)) return;
      recentCreations.set(item.threadId, pairingId === undefined ? "agent" : "pairing");
      if (recentCreations.size > 1024) recentCreations.delete(recentCreations.keys().next().value);
    }
    onThreadEvent(pairingId, { topic: "thread", environmentId: approved, threadId: item.threadId, kind: item.kind, data: item.data });
  }

  async function monitorServer(signal) {
    const streams = new Set();
    let retry = retryBaseMs;

    // A renewal wakes the loop but leaves this stream and its calls alive until the successor is ready.
    async function watch(next) {
      const stop = new AbortController();
      const watching = AbortSignal.any([signal, stop.signal]);
      let connection;
      let entry;
      let timer;
      let reachable = false;
      try {
        opening = true;
        await checkReachable(signal);
        reachable = true;
        connection = await localSession(effectiveConnector, normalizedServerUrl, "threads", log);
        const environmentId = await connection.environmentId(AbortSignal.any([watching, AbortSignal.timeout(probeMs)]));
        watching.throwIfAborted();
        timer = setTimeout(() => stop.abort(), FIRST_SNAPSHOT_MS).unref();
        for await (const item of connection.watchThreads(watching)) {
          if (watching.aborted) break;
          if (item.ready && !entry) {
            clearTimeout(timer);
            const previous = own;
            entry = { connection, reportedEnvironmentId: environmentId, open: true, inFlight: new Set(), stop };
            own = entry;
            opening = false;
            previous?.stop.abort();
            emitObservation();
            retry = retryBaseMs;
            const renewIn = Math.max(1, Date.parse(connection.expiresAt) - Date.now() - 60_000);
            timer = setTimeout(() => next.resolve("renew"), renewIn).unref();
          } else if (entry && entry === own && entry.open && !item.ready && environmentId === approved) {
            reportThread(undefined, item);
          }
        }
      } catch {
        // A failed replacement leaves the current session in service. Retry below.
      } finally {
        clearTimeout(timer);
        if (!entry) opening = false;
        attempted = true;
        if (entry) entry.open = false;
        if (!signal.aborted) emitObservation();
        next.resolve(reachable ? "retry" : "offline");
        if (entry) await Promise.allSettled(entry.inFlight);
        await connection?.close().catch(() => {});
      }
    }

    while (!signal.aborted) {
      const next = Promise.withResolvers();
      const stream = watch(next);
      streams.add(stream);
      void stream.then(() => streams.delete(stream));
      const reason = await next.promise;
      if (reason === "renew") continue;
      if (signal.aborted) break;
      // Detect a restart promptly with cheap descriptor reads. Back off longer if issuing a session fails.
      if (reason === "offline") retry = Math.min(retry, retryMaxMs);
      log("agent-server-session-unavailable", { serverUrl: normalizedServerUrl, retryInMs: retry });
      await delay(retry, undefined, { signal, ref: false }).catch(() => {});
      retry = Math.min(retry * 2, 60_000);
    }
    await Promise.allSettled(streams);
  }

  const use = (entry, work) => {
    if (entry.ending) return Promise.reject(new Error("pairing ending"));
    const running = work(AbortSignal.timeout(probeMs));
    entry.inFlight.add(running);
    const settle = () => entry.inFlight.delete(running);
    running.then(settle, settle);
    return running;
  };

  const stopLoop = (entry) => {
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    entry.watchAbort?.abort();
    entry.watchAbort = null;
  };

  const scheduleReconnect = (entry) => {
    if (closed || entry.ending || !records[entry.record.pairingId]) return;
    if (entry.retryTimer) return;
    const delay = entry.retryDelay;
    entry.retryDelay = Math.min(entry.retryDelay * 2, retryMaxMs);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      void monitorPairing(entry);
    }, delay);
    entry.retryTimer.unref?.();
  };

  async function monitorPairing(entry, { skipInitialCheck = false, onReady = null } = {}) {
    if (closed || entry.ending || !records[entry.record.pairingId]) {
      onReady?.();
      return;
    }
    if (entry.monitoring) {
      onReady?.();
      return;
    }
    entry.monitoring = true;
    const { record } = entry;
    let signalledReady = false;
    const signalReady = () => {
      if (signalledReady) return;
      signalledReady = true;
      onReady?.();
    };
    try {
      if (!skipInitialCheck) {
        // Reuse the reviewed Controller connector's authenticate() + 401 classification helper to
        // distinguish definitive session_revoked/session_expired from transient server loss.
        try {
          await use(entry, (signal) => entry.connection.authenticate(signal));
          const reported = await use(entry, (signal) => entry.connection.environmentId(signal));
          const session = await use(entry, (signal) => entry.connection.session(signal)).catch(() => null);
          if (session?.expiresAt && session.expiresAt !== record.tokenExpiry) {
            record.tokenExpiry = session.expiresAt;
            try {
              saveRecords();
            } catch (error) {
              // The session works all the same. The next check tries again.
              logFailure(log, "agent-pairing-not-stored", error);
            }
          }
          if (entry.ending || closed) return;
          entry.reportedEnvironmentId = reported;
          entry.open = true;
          entry.retryDelay = retryBaseMs;
          emitObservation();
        } catch (error) {
          if (entry.ending || closed) return;
          entry.open = false;
          entry.reportedEnvironmentId = null;
          emitObservation();
          const effect = classify(error);
          if (effect.effect === "session_rejected") {
            entry.rejected = true;
            log("agent-session-rejected", { pairing: record.pairingId, sessionId: record.sessionId, cause: effect.cause });
            onSessionRejected({ pairingId: record.pairingId, sessionId: record.sessionId, cause: effect.cause });
            return;
          }
          // Reset connection so the next retry opens a fresh transport.
          await entry.connection.close().catch(() => {});
          if (!entry.ending && !closed) {
            entry.connection = effectiveConnector.open({ serverUrl: normalizedServerUrl, store: entry.store, label: CLIENT_LABEL });
            scheduleReconnect(entry);
          }
          return;
        }
      }

      // Keep one authenticated RPC stream open so server disconnects and thread events are observed
      // immediately. Never silently reconnect without reconfirming authenticated environmentId.
      const abort = new AbortController();
      entry.watchAbort = abort;
      try {
        for await (const item of entry.connection.watchThreads(abort.signal)) {
          if (entry.ending || closed || abort.signal.aborted) break;
          if (item.ready) {
            signalReady();
            continue;
          }
          if (approved && entry.reportedEnvironmentId === approved && (!own?.open || (opening && item.kind === "thread.created"))) {
            reportThread(record.pairingId, item);
          }
        }
      } catch {
        // Stream ended or failed; handle below.
      } finally {
        signalReady();
        if (entry.watchAbort === abort) entry.watchAbort = null;
      }

      if (entry.ending || closed) return;
      // The RPC connection closed: per service-contract, never treat a closed RPC socket alone as
      // a rejection. Report server unavailable (unless another pairing confirms it), then check
      // through an authenticated HTTP request on reconnect.
      entry.open = false;
      entry.reportedEnvironmentId = null;
      emitObservation();
      await entry.connection.close().catch(() => {});
      if (!entry.ending && !closed) {
        entry.connection = effectiveConnector.open({ serverUrl: normalizedServerUrl, store: entry.store, label: CLIENT_LABEL });
        scheduleReconnect(entry);
      }
    } finally {
      signalReady();
      entry.monitoring = false;
    }
  }

  function startEntry(record, existing = null, options = {}) {
    let entry = existing;
    if (!entry) {
      const credStore = holderStore(store.credentialFile(record.pairingId), true);
      entry = {
        record,
        store: credStore,
        connection: effectiveConnector.open({ serverUrl: normalizedServerUrl, store: credStore, label: CLIENT_LABEL }),
        inFlight: new Set(),
        ending: false,
        open: false,
        reportedEnvironmentId: null,
        retryDelay: retryBaseMs,
        retryTimer: null,
        watchAbort: null,
        monitoring: false,
        rejected: false,
      };
    } else {
      entry.record = record;
    }
    live.set(record.pairingId, entry);
    void monitorPairing(entry, options);
    return entry;
  }

  return {
    serverUrl: normalizedServerUrl,

    /** Reads the server's public descriptor for enrollment display only. */
    async readDescriptor() {
      const descriptor = await effectiveConnector.descriptor(normalizedServerUrl, AbortSignal.timeout(probeMs));
      return descriptorToServerIdentity(descriptor);
    },

    /** Updates the approved environment ID (e.g. after reconcile or owner identity change) and re-evaluates observation. */
    setApprovedEnvironmentId(environmentId) {
      const changed = approved !== environmentId;
      approved = environmentId;
      if (changed) {
        recentCreations.clear();
        emitObservation(true);
      }
    },

    /** Patch just the Agent’s entry. Leave a namesake that does not belong to this installation alone. */
    async reconcileToolEntry(transport, enabled) {
      if (!localSession || !approved) return;
      await checkReachable();
      const session = await localSession(effectiveConnector, normalizedServerUrl, "tools", log);
      try {
        const signal = AbortSignal.timeout(probeMs);
        if (await session.environmentId(signal) !== approved) throw new Error("T3 Code server changed.");
        const current = await session.toolEntry(signal);
        if (current && (current.transport.type !== "stdio" || current.transport.args?.at(-1) !== transport.args.at(-1))) {
          log("agent-tool-name-in-use", {});
          return;
        }
        if (enabled) {
          if (current?.transport.command === transport.command && current.transport.args[0] === transport.args[0]) return;
          await session.setToolEntry({ ...current, transport }, signal);
        } else if (current) {
          await session.setToolEntry(null, signal);
        }
      } finally {
        await session.close();
      }
    },

    /** Starts authenticated monitoring connections for every persisted pairing and waits briefly for initial confirmation. */
    async startAll({ settleMs = 1_500, ownSession = true } = {}) {
      closed = false;
      supportsOwnSession = ownSession;
      if (ownSession && localSession && approved && !monitor) {
        stopMonitor = new AbortController();
        monitor = monitorServer(stopMonitor.signal);
      }
      const list = Object.values(records);
      if (list.length === 0) return emitObservation(true);
      for (const record of list) {
        if (!live.has(record.pairingId)) startEntry(record);
      }
      const deadline = Date.now() + settleMs;
      while (Date.now() < deadline && !closed) {
        const obs = computeObservation();
        if (obs.state === "confirmed" || obs.state === "changed") break;
        const allTried = list.every((record) => {
          const entry = live.get(record.pairingId);
          return !entry || entry.open || entry.retryTimer !== null || entry.rejected;
        });
        if (allTried) break;
        await new Promise((done) => setTimeout(done, 25));
      }
      return emitObservation(true);
    },

    /** Current server observation (`confirmed`, `unavailable`, `unconfirmed`, or `changed`). */
    observation() {
      return computeObservation();
    },

    /** IDs of currently held pairings. */
    heldPairingIds() {
      return Object.keys(records);
    },

    /**
     * Exchanges a pairing token at this Agent's configured T3 Code server with a fresh DPoP key,
     * confirms the authenticated `environmentId`, and keeps the session only when it matches
     * `expectedEnvironmentId`. On mismatch, ends the new session in exact 4-step order and returns
     * its `DeletionAck`.
     */
    async pair({ pairingId, userId, pairingToken, expectedEnvironmentId }) {
      const credStore = holderStore(store.credentialFile(pairingId), false);
      const entry = {
        record: { pairingId, userId, environmentId: expectedEnvironmentId, sessionId: "unknown", tokenExpiry: null },
        store: credStore,
        connection: effectiveConnector.open({ serverUrl: normalizedServerUrl, store: credStore, label: CLIENT_LABEL }),
        inFlight: new Set(),
        ending: false,
        open: false,
        reportedEnvironmentId: null,
        retryDelay: retryBaseMs,
        retryTimer: null,
        watchAbort: null,
        monitoring: false,
        rejected: false,
      };
      try {
        await use(entry, (signal) => entry.connection.exchange(pairingToken, generateDpopKey(), signal));
      } catch (error) {
        await entry.connection.close().catch(() => {});
        await credStore.clear().catch(() => {});
        log("agent-pairing-failed", { pairing: pairingId, reason: "exchange_failed", status: error?.status });
        return { ok: false, reason: "exchange_failed" };
      }

      let session;
      let reported;
      try {
        session = await use(entry, (signal) => entry.connection.session(signal));
        reported = await use(entry, (signal) => entry.connection.environmentId(signal));
      } catch {
        const deletion = await endPairing(
          {
            async stopRequests() {
              entry.ending = true;
              await Promise.allSettled([...entry.inFlight]);
            },
            async stopRenewal() {},
            closeTransports: () => entry.connection.close(),
            deleteCredentials: () => credStore.clear(),
          },
          pairingId,
          session?.sessionId ?? "unknown",
        ).catch(() => null);
        log("agent-pairing-failed", { pairing: pairingId, reason: "exchange_failed" });
        return { ok: false, reason: "exchange_failed", ...(deletion ? { deletion } : {}) };
      }

      if (reported !== expectedEnvironmentId) {
        const deletion = await endPairing(
          {
            async stopRequests() {
              entry.ending = true;
              await Promise.allSettled([...entry.inFlight]);
            },
            async stopRenewal() {},
            closeTransports: () => entry.connection.close(),
            deleteCredentials: () => credStore.clear(),
          },
          pairingId,
          session.sessionId,
        );
        log("agent-pairing-failed", { pairing: pairingId, reason: "identity_mismatch", expected: expectedEnvironmentId, observed: reported });
        return { ok: false, reason: "identity_mismatch", expected: expectedEnvironmentId, observed: reported, deletion };
      }

      const record = {
        pairingId,
        userId,
        environmentId: reported,
        sessionId: session.sessionId,
        ...(session.expiresAt ? { tokenExpiry: session.expiresAt } : {}),
      };
      try {
        await credStore.commit();
        records[pairingId] = record;
        saveRecords();
      } catch (error) {
        await entry.connection.close().catch(() => {});
        await credStore.clear().catch(() => {});
        throw error;
      }
      entry.record = record;
      entry.open = true;
      entry.reportedEnvironmentId = reported;
      await new Promise((ready) => {
        const timer = setTimeout(ready, probeMs);
        timer.unref?.();
        startEntry(record, entry, {
          skipInitialCheck: true,
          onReady: () => {
            clearTimeout(timer);
            ready();
          },
        });
      });
      emitObservation();
      log("agent-paired", { pairing: pairingId, environmentId: reported, sessionId: session.sessionId });
      return {
        ok: true,
        environmentId: reported,
        sessionId: session.sessionId,
        ...(session.expiresAt ? { tokenExpiry: session.expiresAt } : {}),
      };
    },

    /**
     * Ends one held pairing in the contract's strict 4-step order, returning its `DeletionAck`.
     * If another held pairing still has an open authenticated connection, the server stays
     * confirmed; otherwise the Agent transitions to `server_unconfirmed` (or `unavailable`).
     */
    async endHeldPairing(pairingId) {
      const record = records[pairingId];
      const existing = live.get(pairingId);
      const sessionId = record?.sessionId ?? "unknown";
      const credStore = existing?.store ?? holderStore(store.credentialFile(pairingId), true);
      const entry = existing ?? {
        record: record ?? { pairingId, sessionId },
        store: credStore,
        connection: { close: async () => {} },
        inFlight: new Set(),
        ending: false,
        open: false,
        reportedEnvironmentId: null,
        retryTimer: null,
        watchAbort: null,
      };
      const ack = await endPairing(
        {
          async stopRequests() {
            entry.ending = true;
            stopLoop(entry);
            await Promise.allSettled([...entry.inFlight]);
          },
          async stopRenewal() {},
          closeTransports: () => entry.connection.close(),
          deleteCredentials: () => entry.store.clear(),
        },
        pairingId,
        sessionId,
      );
      live.delete(pairingId);
      if (records[pairingId]) {
        delete records[pairingId];
        saveRecords();
      }
      // If another held pairing exists whose connection is not yet open, trigger an immediate check
      // so the Agent reconfirms through it promptly.
      for (const other of live.values()) {
        if (!other.open && !other.ending && !other.monitoring) {
          stopLoop(other);
          other.retryDelay = retryBaseMs;
          void monitorPairing(other);
        }
      }
      emitObservation();
      return ack;
    },

    /**
     * Triggers an immediate authenticated probe on all held pairings (used when checking for
     * revocation/expiry or server recovery).
     */
    async probeNow() {
      for (const record of Object.values(records)) {
        const entry = live.get(record.pairingId);
        if (!entry || entry.ending || entry.rejected) continue;
        try {
          await use(entry, (signal) => entry.connection.authenticate(signal));
          const reported = await use(entry, (signal) => entry.connection.environmentId(signal));
          if (!entry.ending && !closed) {
            entry.open = true;
            entry.reportedEnvironmentId = reported;
            if (!entry.monitoring) void monitorPairing(entry);
          }
        } catch (error) {
          if (entry.ending || closed) continue;
          entry.open = false;
          entry.reportedEnvironmentId = null;
          const effect = classify(error);
          if (effect.effect === "session_rejected") {
            entry.rejected = true;
            log("agent-session-rejected", { pairing: record.pairingId, sessionId: record.sessionId, cause: effect.cause });
            onSessionRejected({ pairingId: record.pairingId, sessionId: record.sessionId, cause: effect.cause });
          } else {
            stopLoop(entry);
            await entry.connection.close().catch(() => {});
            if (!entry.ending && !closed) {
              entry.connection = effectiveConnector.open({ serverUrl: normalizedServerUrl, store: entry.store, label: CLIENT_LABEL });
              scheduleReconnect(entry);
            }
          }
        }
      }
      return emitObservation();
    },

    /**
     * Performs a Controller-authorized `thread.read` or `thread.command` host operation against
     * this Agent's local T3 Code server through the specified held pairing. Credentials never
     * leave this Agent, and raw errors are sanitized to caller-safe contract errors. Without a pairing the
     * operation is a thread's or the team's own, and no person's session serves it.
     */
    async performThreadHostOp({ pairingId, operation, threadId, only, command, args, signal }) {
      const record = records[pairingId];
      const entry = pairingId === undefined ? own : live.get(pairingId);
      if (!entry || entry.ending || !entry.open || !approved || entry.reportedEnvironmentId !== approved) {
        return {
          error: {
            code: "unavailable",
            reason: pairingId === undefined && !own ? "server_unconfirmed" : "server_unavailable",
            target: { kind: "server", environmentId: approved ?? "unknown" },
            message: "This Agent cannot confirm its T3 Code server for this request.",
          },
        };
      }
      try {
        const result = await use(entry, async (opSignal) => {
          const combined = signal ? AbortSignal.any([opSignal, signal]) : opSignal;
          const reported = await entry.connection.environmentId(combined);
          if (reported !== approved) {
            throw Object.assign(new Error("server_changed"), { kiroshiReason: "server_changed" });
          }
          if (operation === "thread.read") {
            if (typeof entry.connection.readThread !== "function") {
              throw Object.assign(new Error("unsupported"), { kiroshiCode: "backend_failed" });
            }
            const read = await entry.connection.readThread(threadId, combined);
            return only === "thread" ? { thread: read.thread } : read;
          }
          if (operation === "thread.command") {
            if (typeof entry.connection.threadCommand !== "function") {
              throw Object.assign(new Error("unsupported"), { kiroshiCode: "backend_failed" });
            }
            return entry.connection.threadCommand({ environmentId: approved, threadId }, command, args, combined);
          }
          throw Object.assign(new Error("unsupported"), { kiroshiCode: "invalid_input" });
        });
        return { result };
      } catch (error) {
        if (signal?.aborted) {
          return { error: { code: "cancelled", message: "The thread host operation was cancelled." } };
        }
        // A command Kiroshi refused before sending it, such as one outside the verified thread.
        if (error instanceof PairingError && error.code === "invalid_input") {
          return { error: { code: "invalid_input", reason: error.details.reason, message: error.message } };
        }
        if (error?.name === "T3PreconditionError") {
          return {
            error: {
              code: "invalid_input",
              reason: "malformed_request",
              message: "The thread command or payload is not supported by the T3 Code server.",
            },
          };
        }
        const refusal = serverRefusal(error);
        if (refusal) return { error: { code: "backend_failed", message: refusal } };
        if (error?.kiroshiReason === "server_changed") {
          entry.open = false;
          entry.reportedEnvironmentId = null;
          emitObservation();
          return {
            error: {
              code: "unavailable",
              reason: "server_changed",
              target: { kind: "server", environmentId: approved },
              message: "The server alongside this Agent reported a different identity.",
            },
          };
        }
        const effect = classify(error);
        if (effect.effect === "session_rejected") {
          entry.open = false;
          entry.reportedEnvironmentId = null;
          entry.rejected = true;
          emitObservation();
          if (!record) {
            return { error: { code: "unavailable", reason: "server_unconfirmed", target: { kind: "server", environmentId: approved }, message: "The Agent’s server session ended." } };
          }
          onSessionRejected({ pairingId: record.pairingId, sessionId: record.sessionId, cause: effect.cause });
          return {
            error: {
              code: "denied",
              reason: "no_pairing",
              message: "Your server pairing session was rejected.",
            },
          };
        }
        return {
          error: {
            code: error?.kiroshiCode === "invalid_input" ? "invalid_input" : "backend_failed",
            ...(error?.kiroshiCode === "invalid_input" ? { reason: "malformed_request" } : {}),
            message: "The Agent could not complete the thread host operation.",
          },
        };
      }
    },

    /** Closes all open server connections without ending any held pairing (used on shutdown). */
    async close() {
      closed = true;
      stopMonitor?.abort();
      await monitor;
      monitor = null;
      own = null;
      recentCreations.clear();
      attempted = false;
      for (const entry of live.values()) {
        stopLoop(entry);
        await entry.connection.close().catch(() => {});
      }
      live.clear();
    },
  };
}
