// Controller-side server-side event trigger runner.
//
// Listens to verified `thread.created` events observed through each user's pairings (forwarded
// by Kiroshi Agents or watched on Controller-held direct pairings when a user has an enabled
// controller-targeted trigger) and dispatches declared `kiroshi.backend.triggers` through the
// unified authenticated operation dispatcher (`dispatcher.invokeTrigger`).
//
// Security and authority invariants:
// - Every trigger runs under the authority of the pairing's own user (`caller.kind === "trigger"`).
// - Every check of the unified access decision applies: startup validation, plugin enablement,
//   required grants, verified thread context, target placement, compatibility, exposure
//   confirmation, and disposable worker limits.
// - Never blocks the Agent or pairing event stream; deduplicates repeated deliveries of the same
//   `(userId, pluginId, triggerName, environmentId, threadId)` in a bounded in-memory set.

const MAX_SEEN_KEYS = 10_000;
const DIRECT_WATCH_RETRY_MS = 2_000;

export function createTriggerRunner({
  accounts,
  pairings,
  agents,
  events,
  plugins,
  configuration,
  dispatcher,
  directWatchRetryMs = DIRECT_WATCH_RETRY_MS,
  log = () => {},
}) {
  let closed = false;
  const seen = new Set();
  const inFlight = new Set();
  const activeAborts = new Set();
  const directWatchers = new Map(); // pairingId -> { abort, timer }
  const idleWaiters = new Set();

  const notifyIdle = () => {
    if (inFlight.size !== 0) return;
    for (const resolve of [...idleWaiters]) resolve();
    idleWaiters.clear();
  };

  const rememberSeen = (key) => {
    if (seen.has(key)) return false;
    if (seen.size >= MAX_SEEN_KEYS) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.add(key);
    return true;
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

  const handleThreadEvent = ({ userId, environmentId, event }) => {
    if (closed || !event || event.kind !== "thread.created") return;
    if (typeof event.threadId !== "string" || event.threadId.length === 0) return;
    const triggers = matchingTriggers("thread.created");
    if (triggers.length === 0) return;

    const thread = { environmentId, threadId: event.threadId };
    // Never forward raw thread shell content through invocation input: thread content is guarded
    // by the user's `thread.read` grant and must be fetched through the authorized `thread.read`
    // host operation when a plugin declares and receives that grant.
    const input = {
      event: "thread.created",
      thread,
    };

    for (const { pluginId, trigger } of triggers) {
      const dedupKey = `${userId}\0${pluginId}\0${trigger.name}\0${environmentId}\0${event.threadId}`;
      if (!rememberSeen(dedupKey)) continue;

      const target = trigger.target === "controller" ? { kind: "controller" } : { kind: "thread-server" };
      const ac = new AbortController();
      activeAborts.add(ac);

      const work = Promise.resolve()
        .then(() =>
          dispatcher.invokeTrigger({
            userId,
            operation: trigger.operation,
            target,
            thread,
            input,
            signal: ac.signal,
          }),
        )
        .then((outcome) => {
          log("trigger-dispatched", {
            userId,
            pluginId,
            trigger: trigger.name,
            event: trigger.event,
            environmentId,
            threadId: event.threadId,
            outcome: outcome.outcome,
            ...(outcome.outcome === "error" ? { code: outcome.error?.code, reason: outcome.error?.reason } : {}),
          });
        })
        .catch((error) => {
          log("trigger-failed", {
            userId,
            pluginId,
            trigger: trigger.name,
            environmentId,
            threadId: event.threadId,
            message: error?.message ?? "Trigger invocation failed.",
          });
        })
        .finally(() => {
          activeAborts.delete(ac);
          inFlight.delete(work);
          notifyIdle();
        });
      inFlight.add(work);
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
            userId: pairing.userId,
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
   * the pairing's user has an enabled installed plugin with a Controller-targeted `thread.created`
   * trigger, and closes any watcher no longer needed. Agent-held pairings already forward thread
   * events over the Agent WebSocket and need no extra connection.
   */
  const reconcile = () => {
    if (closed) return;
    const controllerTriggers = matchingTriggers("thread.created").filter(({ trigger }) => trigger.target === "controller");
    const desired = new Map();
    if (controllerTriggers.length > 0) {
      const triggerPluginIds = new Set(controllerTriggers.map(({ pluginId }) => pluginId));
      for (const pairing of pairings.allContractPairings()) {
        if (pairing.holder !== "controller") continue;
        const enabled = dispatcher.getUserEnabled(pairing.userId);
        if (enabled.some((pluginId) => triggerPluginIds.has(pluginId))) {
          desired.set(pairing.pairingId, pairing);
        }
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
  const unsubConfig = configuration.onPersonalChange?.(() => reconcile());
  const unsubBase = configuration.onBasePublish?.(() => reconcile());
  const unsubAssignment = agents.onAssignmentChanged?.(() => reconcile());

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
      unsubConfig?.();
      unsubBase?.();
      unsubAssignment?.();
      for (const pairingId of [...directWatchers.keys()]) stopDirectWatcher(pairingId);
      for (const ac of [...activeAborts]) ac.abort();
      activeAborts.clear();
    },
  };
}
