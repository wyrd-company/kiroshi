// Resource and concurrency limits for disposable worker processes on both Controller and Agent.
// Enforces per-user, per-plugin and total active ceilings without cross-user or cross-plugin
// head-of-line blocking, while bounding wait queues and respecting cancellation and deadlines.
// What a thread or the team does without a person counts as a user of its own.

import { idKey } from "@wyrd-company/kiroshi-service-contract";

export const MAX_CONTRACT_DEADLINE_MS = 3_600_000;

export const DEFAULT_LIMITS = Object.freeze({
  /** Per-invocation memory limit for V8 old space (JS) and linear memory maximum (Wasm). */
  maxMemoryBytes: 64 * 1024 * 1024,
  /** Total worker process RSS ceiling on Linux (covers off-heap Buffers / ArrayBuffers as well). */
  maxRssBytes: 256 * 1024 * 1024,
  /** Maximum UTF-8 JSON message byte length across owner<->worker and Wasm step boundaries. */
  maxMessageBytes: 256 * 1024,
  /** Maximum compiled Wasm binary size loaded from disk. */
  maxModuleBytes: 16 * 1024 * 1024,
  /** Maximum host operation round-trips allowed in a single invocation. */
  maxHostOperations: 64,
  /** Default per-invocation deadline when the caller or operation does not specify a shorter one. */
  defaultDeadlineMs: 30_000,
  /** Upper bound on any invocation deadline (matches service-contract `CallRequest.deadlineMs`). */
  maxDeadlineMs: MAX_CONTRACT_DEADLINE_MS,
  /** Maximum time a freshly spawned worker bootstrap has to arm its watchdog and report armed. */
  startupTimeoutMs: 5_000,
  /** Polling interval for Linux RSS watchdog while a worker process is running. */
  rssPollMs: 25,
  /** Concurrency caps for running workers. */
  maxConcurrentPerUser: 4,
  maxConcurrentPerPlugin: 4,
  maxConcurrentTotal: 16,
  /** Wait-queue ceilings to keep memory bounded under request floods. */
  maxQueuedPerUser: 32,
  maxQueuedPerPlugin: 32,
  maxQueuedTotal: 128,
});

function positiveInt(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Runtime limit ${name} must be a positive integer, got ${JSON.stringify(value)}.`);
  }
  return value;
}

export function resolveLimits(overrides = {}) {
  const maxDeadlineMs = Math.min(positiveInt(overrides.maxDeadlineMs, DEFAULT_LIMITS.maxDeadlineMs, "maxDeadlineMs"), MAX_CONTRACT_DEADLINE_MS);
  const defaultDeadlineMs = Math.min(positiveInt(overrides.defaultDeadlineMs, DEFAULT_LIMITS.defaultDeadlineMs, "defaultDeadlineMs"), maxDeadlineMs);
  return Object.freeze({
    maxMemoryBytes: positiveInt(overrides.maxMemoryBytes, DEFAULT_LIMITS.maxMemoryBytes, "maxMemoryBytes"),
    maxRssBytes: positiveInt(overrides.maxRssBytes, DEFAULT_LIMITS.maxRssBytes, "maxRssBytes"),
    maxMessageBytes: positiveInt(overrides.maxMessageBytes, DEFAULT_LIMITS.maxMessageBytes, "maxMessageBytes"),
    maxModuleBytes: positiveInt(overrides.maxModuleBytes, DEFAULT_LIMITS.maxModuleBytes, "maxModuleBytes"),
    maxHostOperations: positiveInt(overrides.maxHostOperations, DEFAULT_LIMITS.maxHostOperations, "maxHostOperations"),
    defaultDeadlineMs,
    maxDeadlineMs,
    startupTimeoutMs: positiveInt(overrides.startupTimeoutMs, DEFAULT_LIMITS.startupTimeoutMs, "startupTimeoutMs"),
    rssPollMs: positiveInt(overrides.rssPollMs, DEFAULT_LIMITS.rssPollMs, "rssPollMs"),
    maxConcurrentPerUser: positiveInt(overrides.maxConcurrentPerUser, DEFAULT_LIMITS.maxConcurrentPerUser, "maxConcurrentPerUser"),
    maxConcurrentPerPlugin: positiveInt(overrides.maxConcurrentPerPlugin, DEFAULT_LIMITS.maxConcurrentPerPlugin, "maxConcurrentPerPlugin"),
    maxConcurrentTotal: positiveInt(overrides.maxConcurrentTotal, DEFAULT_LIMITS.maxConcurrentTotal, "maxConcurrentTotal"),
    maxQueuedPerUser: positiveInt(overrides.maxQueuedPerUser, DEFAULT_LIMITS.maxQueuedPerUser, "maxQueuedPerUser"),
    maxQueuedPerPlugin: positiveInt(overrides.maxQueuedPerPlugin, DEFAULT_LIMITS.maxQueuedPerPlugin, "maxQueuedPerPlugin"),
    maxQueuedTotal: positiveInt(overrides.maxQueuedTotal, DEFAULT_LIMITS.maxQueuedTotal, "maxQueuedTotal"),
  });
}

export class SlotError extends Error {
  constructor(code, message, reason) {
    super(message);
    this.name = "SlotError";
    this.code = code;
    this.reason = reason;
  }
}

/** Whose share of the workers a call takes: that of the person who began it, or else its thread's, or else the team's. */
export const shareOf = ({ userId, thread }) => userId ?? (thread ? idKey(thread.environmentId, thread.threadId) : "team");

/**
 * Fair concurrency limiter enforcing total, per-share and per-plugin ceilings.
 * Scans queued waiters so a saturated share or plugin never head-of-line blocks unrelated callers.
 */
export function createConcurrencyLimiter(limits) {
  let activeTotal = 0;
  const activeByShare = new Map();
  const activeByPlugin = new Map();
  const queuedByShare = new Map();
  const queuedByPlugin = new Map();
  const queue = [];

  const inc = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  const dec = (map, key) => {
    const next = (map.get(key) ?? 0) - 1;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  };

  const canAcquire = (share, pluginId) =>
    activeTotal < limits.maxConcurrentTotal &&
    (activeByShare.get(share) ?? 0) < limits.maxConcurrentPerUser &&
    (activeByPlugin.get(pluginId) ?? 0) < limits.maxConcurrentPerPlugin;

  function grant(share, pluginId) {
    activeTotal += 1;
    inc(activeByShare, share);
    inc(activeByPlugin, pluginId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeTotal -= 1;
      dec(activeByShare, share);
      dec(activeByPlugin, pluginId);
      drain();
    };
  }

  function removeWaiter(waiter) {
    const index = queue.indexOf(waiter);
    if (index === -1) return false;
    queue.splice(index, 1);
    dec(queuedByShare, waiter.share);
    dec(queuedByPlugin, waiter.pluginId);
    waiter.cleanup();
    return true;
  }

  function drain() {
    for (let i = 0; i < queue.length; ) {
      const waiter = queue[i];
      if (!canAcquire(waiter.share, waiter.pluginId)) {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      dec(queuedByShare, waiter.share);
      dec(queuedByPlugin, waiter.pluginId);
      waiter.cleanup();
      waiter.resolve(grant(waiter.share, waiter.pluginId));
    }
  }

  return {
    /**
     * Acquires a concurrency slot for `(share, pluginId)` or waits until one opens before
     * `deadlineAt` or `signal` aborts. Returns `{ release }` or rejects with `SlotError`.
     */
    acquire({ share, pluginId, deadlineAt, signal, registerWaiter }) {
      if (signal?.aborted) {
        return Promise.reject(new SlotError("cancelled", "The invocation was cancelled before starting."));
      }
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        return Promise.reject(new SlotError("timeout", "The invocation deadline passed while waiting for a worker slot."));
      }
      if (canAcquire(share, pluginId)) {
        return Promise.resolve({ release: grant(share, pluginId) });
      }
      if (
        queue.length >= limits.maxQueuedTotal ||
        (queuedByShare.get(share) ?? 0) >= limits.maxQueuedPerUser ||
        (queuedByPlugin.get(pluginId) ?? 0) >= limits.maxQueuedPerPlugin
      ) {
        return Promise.reject(new SlotError("timeout", "Too many concurrent invocations are waiting for this plugin or user."));
      }

      return new Promise((resolve, reject) => {
        const waiter = {
          share,
          pluginId,
          resolve: (release) => resolve({ release }),
          reject,
          timer: null,
          onAbort: null,
          cleanup() {
            if (this.timer !== null) {
              clearTimeout(this.timer);
              this.timer = null;
            }
            if (this.onAbort && signal) {
              signal.removeEventListener("abort", this.onAbort);
              this.onAbort = null;
            }
          },
          interrupt(reason) {
            if (!removeWaiter(waiter)) return;
            reject(new SlotError("interrupted", "The invocation stopped before starting.", reason));
          },
          expire() {
            if (!removeWaiter(waiter)) return;
            reject(new SlotError("timeout", "The invocation deadline passed while waiting for a worker slot."));
          },
          cancel() {
            if (!removeWaiter(waiter)) return;
            reject(new SlotError("cancelled", "The invocation was cancelled while waiting for a worker slot."));
          },
        };

        waiter.timer = setTimeout(() => {
          if (!removeWaiter(waiter)) return;
          reject(new SlotError("timeout", "The invocation deadline passed while waiting for a worker slot."));
        }, Math.max(1, remainingMs));
        waiter.timer.unref?.();

        if (signal) {
          waiter.onAbort = () => waiter.cancel();
          signal.addEventListener("abort", waiter.onAbort, { once: true });
        }

        queue.push(waiter);
        inc(queuedByShare, share);
        inc(queuedByPlugin, pluginId);
        registerWaiter?.(waiter);
      });
    },

    stats() {
      return {
        activeTotal,
        queuedTotal: queue.length,
        activeByShare: Object.fromEntries(activeByShare),
        activeByPlugin: Object.fromEntries(activeByPlugin),
      };
    },
  };
}
