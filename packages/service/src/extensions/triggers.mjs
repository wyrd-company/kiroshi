// Controller-side server-side event trigger runner.
//
// Listens to verified `thread.created` events observed through people's pairings (forwarded by Kiroshi
// Agents or watched on Controller-held direct pairings when a controller-targeted trigger is placed on
// the Controller) and dispatches declared `kiroshi.backend.triggers` through the unified
// authenticated operation dispatcher (`dispatcher.invokeForThread`).
//
// Security and authority invariants:
// - A trigger is the thread's: it runs without a person, whoever's pairing observed the event, and
//   needs nothing that a person enabled, allowed or paired.
// - Every other check of the unified access decision applies: startup validation, declared access,
//   verified thread context, target placement, compatibility, exposure confirmation, and disposable
//   worker limits.
// - It runs once for a thread. Everyone who paired the server observes the same event, so a trigger that
//   started for `(pluginId, triggerName, environmentId, threadId)` is recorded before anything is sent, and
//   the record outlives a restart. Once it may have started it never starts again, also when it was
//   interrupted: missing one is better than running twice. One whose start cannot be recorded is not sent.
// - One that ran nowhere, because the Agent is away for a moment, waits in memory for a bounded time.
// - Never blocks the Agent or pairing event stream.
import { join } from "node:path";

import { assignedPlugins, idKey } from "@wyrd-company/kiroshi-service-contract";

import { readRecord, writeRecord } from "./store.mjs";

/** How long a new thread waits for its triggers: with an Agent that is away from the Controller, and here for an Agent that takes no work. */
export const TRIGGER_WAIT_MS = 10 * 60_000;
export const TRIGGERS_FILE = "triggers.json";
/** How long a trigger that started is remembered. An Agent reports a thread at most `TRIGGER_WAIT_MS` late. */
const STARTED_MS = 6 * TRIGGER_WAIT_MS;
const DIRECT_WATCH_RETRY_MS = 2_000;
/** Why a target takes no work for the moment. Every other refusal stands until an owner changes something. */
const PASSING = new Set(["agent_disconnected", "reconciling", "server_unavailable", "server_unconfirmed"]);

const ranNowhere = ({ outcome, error, progress }) => outcome === "error" && error?.code === "unavailable" && progress === "not_started";

export function createTriggerRunner({
  dir,
  accounts,
  pairings,
  agents,
  events,
  plugins,
  dispatcher,
  directWatchRetryMs = DIRECT_WATCH_RETRY_MS,
  waitMs = TRIGGER_WAIT_MS,
  clock = Date.now,
  log = () => {},
}) {
  let closed = false;
  const file = join(dir, TRIGGERS_FILE);
  let started = readRecord(file, {}); // key -> when it started
  const underway = new Set(); // keys that run or wait
  const waiting = new Map(); // key -> { entry, timer }
  const inFlight = new Set();
  const activeAborts = new Set();
  const directWatchers = new Map(); // pairingId -> { abort, timer }
  const idleWaiters = new Set();

  const notifyIdle = () => {
    if (inFlight.size !== 0) return;
    for (const resolve of [...idleWaiters]) resolve();
    idleWaiters.clear();
  };

  const recordStarted = (key) => {
    const recent = Object.entries(started).filter(([, at]) => clock() - at < STARTED_MS);
    const next = Object.fromEntries([...recent, [key, clock()]]);
    writeRecord(file, next);
    started = next;
  };
  const forgetStarted = (key) => {
    const { [key]: _at, ...others } = started;
    started = others;
    writeRecord(file, started);
  };

  const matchingTriggers = (eventKind) => {
    if (!plugins.isStartupValidated()) return [];
    const matched = [];
    for (const installed of plugins.listInstalledPlugins()) {
      if (installed.pinned.trust.revokedAt !== null) continue;
      const triggers = installed.pinned.manifest.backend?.triggers;
      if (!Array.isArray(triggers) || triggers.length === 0) continue;
      for (const trigger of triggers) {
        if (trigger.event === eventKind) {
          matched.push({ pluginId: installed.pluginId, trigger });
        }
      }
    }
    return matched;
  };

  /** Starts a trigger, or has it wait when its target takes no work for the moment. */
  const run = (entry) => {
    const { key, about, call } = entry;
    const ac = new AbortController();
    activeAborts.add(ac);
    const work = dispatcher
      .invokeForThread({ origin: "trigger", ...call, signal: ac.signal, onInvocationStarted: () => recordStarted(key) })
      .then((outcome) => {
        const isRefused = ranNowhere(outcome);
        if (isRefused && Object.hasOwn(started, key)) forgetStarted(key);
        if (isRefused && !closed && PASSING.has(outcome.error.reason)) return wait(entry, outcome.error.reason);
        underway.delete(key);
        log("trigger-dispatched", { ...about, event: "thread.created", outcome: outcome.outcome, ...(outcome.outcome === "error" ? { code: outcome.error?.code, reason: outcome.error?.reason } : {}) });
      })
      .catch((error) => {
        underway.delete(key);
        log("trigger-failed", { ...about, message: error?.message ?? "Trigger invocation failed." });
      })
      .finally(() => {
        activeAborts.delete(ac);
        inFlight.delete(work);
        notifyIdle();
      });
    inFlight.add(work);
  };

  const wait = (entry, reason) => {
    const drop = () => {
      waiting.delete(entry.key);
      underway.delete(entry.key);
      log("trigger-dropped", { ...entry.about, reason });
    };
    const timer = setTimeout(drop, Math.max(0, entry.waitsUntil - clock()));
    timer.unref?.();
    waiting.set(entry.key, { entry, timer });
  };

  /** Tries what waits again, once a target may take work. */
  const retryWaiting = () => {
    const entries = [...waiting.values()];
    waiting.clear();
    for (const { entry, timer } of entries) {
      clearTimeout(timer);
      run(entry);
    }
  };

  const handleThreadEvent = ({ environmentId, event }) => {
    if (closed || !event || event.kind !== "thread.created") return;
    if (typeof event.threadId !== "string" || event.threadId.length === 0) return;
    const triggers = matchingTriggers("thread.created");
    if (triggers.length === 0) return;

    const thread = { environmentId, threadId: event.threadId };
    // Never forward raw thread shell content through invocation input: a plugin gets a thread's content
    // through the `thread.read` host operation, which it has to declare.
    const input = {
      event: "thread.created",
      thread,
    };

    for (const { pluginId, trigger } of triggers) {
      const key = idKey(pluginId, trigger.name, environmentId, event.threadId);
      if (underway.has(key) || Object.hasOwn(started, key)) continue;
      underway.add(key);
      const about = { pluginId, trigger: trigger.name, environmentId, threadId: event.threadId };
      run({ key, about, call: { operation: trigger.operation, target: trigger.target === "controller" ? { kind: "controller" } : { kind: "thread-server" }, thread, input }, waitsUntil: clock() + waitMs });
    }
  };

  const stopDirectWatcher = (pairingId) => {
    const entry = directWatchers.get(pairingId);
    if (!entry) return;
    directWatchers.delete(pairingId);
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.abort.abort();
  };

  const startDirectWatcher = (pairing) => {
    if (closed || directWatchers.has(pairing.pairingId)) return;
    const user = accounts.user(pairing.userId);
    if (!user) return;
    const entry = { abort: new AbortController(), timer: null };
    directWatchers.set(pairing.pairingId, entry);

    const run = async () => {
      try {
        for await (const item of pairings.watch(user, pairing.environmentId, entry.abort.signal)) {
          if (closed || entry.abort.signal.aborted) return;
          if (item.ready) continue;
          handleThreadEvent({
            environmentId: pairing.environmentId,
            event: { topic: "thread", environmentId: pairing.environmentId, threadId: item.threadId, kind: item.kind, data: item.data },
          });
        }
      } catch {
        // Pairing ended or server disconnected; retry while pairing remains active and needed.
      }
      if (closed || entry.abort.signal.aborted || directWatchers.get(pairing.pairingId) !== entry) return;
      if (!pairings.getById?.(pairing.pairingId)) {
        stopDirectWatcher(pairing.pairingId);
        return;
      }
      entry.timer = setTimeout(() => {
        entry.timer = null;
        if (closed || entry.abort.signal.aborted || directWatchers.get(pairing.pairingId) !== entry) return;
        void run();
      }, directWatchRetryMs);
      entry.timer.unref?.();
    };
    void run();
  };

  /**
   * Reconciles background watchers on Controller-held direct pairings: opens a watcher only when
   * a plugin placed on the Controller has a Controller-targeted `thread.created` trigger, and closes
   * any watcher no longer needed. Agent-held pairings already forward thread
   * events over the Agent WebSocket and need no extra connection.
   */
  const reconcile = () => {
    if (closed) return;
    const placed = assignedPlugins(agents.getControllerModel(null), undefined);
    const isWatching = matchingTriggers("thread.created").some(({ pluginId, trigger }) => trigger.target === "controller" && placed.has(pluginId));
    const desired = new Map();
    if (isWatching) {
      for (const pairing of pairings.allContractPairings()) {
        if (pairing.holder === "controller") desired.set(pairing.pairingId, pairing);
      }
    }
    for (const pairingId of [...directWatchers.keys()]) {
      if (!desired.has(pairingId)) stopDirectWatcher(pairingId);
    }
    for (const pairing of desired.values()) {
      startDirectWatcher(pairing);
    }
  };

  const unsubEvents = events.onThreadEvent?.((payload) => handleThreadEvent(payload));
  const unsubPairingCreated = pairings.onPairingCreated?.(() => reconcile());
  const unsubPairingEnded = pairings.onPairingEnded?.((record) => {
    stopDirectWatcher(record.pairingId);
  });
  const unsubAssignment = agents.onAssignmentChanged?.(() => reconcile());
  const unsubActive = agents.onActiveChanged(retryWaiting);

  return {
    reconcile,
    pendingCount: () => inFlight.size,
    whenIdle() {
      if (inFlight.size === 0) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.add(resolve));
    },
    close() {
      closed = true;
      unsubEvents?.();
      unsubPairingCreated?.();
      unsubPairingEnded?.();
      unsubAssignment?.();
      unsubActive();
      for (const { timer } of waiting.values()) clearTimeout(timer);
      waiting.clear();
      for (const pairingId of [...directWatchers.keys()]) stopDirectWatcher(pairingId);
      for (const ac of [...activeAborts]) ac.abort();
      activeAborts.clear();
    },
  };
}
