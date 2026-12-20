// Controller call coordinator: combines `@wyrd-company/kiroshi-service-contract`'s `CallLedger`
// (per-caller call ID retention, duplicate refusal, and early/running/finished cancellation) with
// Controller-authoritative deadlines across both local Controller workers and remote Agent workers.
import { randomUUID } from "node:crypto";

import { callerKey, cancelCall, emptyLedger, finishCall, submitCall } from "@wyrd-company/kiroshi-service-contract";

import { cancelledError, interruptedError, timeoutError } from "./errors.mjs";

/**
 * Coordinates call submission, cancellation, authoritative deadlines and late-reply rejection
 * across local (`controller`) and remote (`agent`) execution targets.
 */
export function createCallCoordinator({ controllerHost, dispatchToAgent = null, defaultDeadlineMs = 30_000, maxDeadlineMs = 3_600_000, clock = Date.now }) {
  let ledger = emptyLedger;
  const inflight = new Map(); // composite `${key}\0${callId}` -> { invocationId, stop(kind, reason?) }

  const compositeKey = (key, callId) => `${key}\u0000${callId}`;

  return {
    /**
     * Submits and runs one call under the caller's isolated `(callerKey, callId)` scope.
     * The Controller computes and owns `deadlineAt` whether the call runs locally or on an Agent:
     * if the deadline expires before the target replies, the Controller answers `timeout` at once,
     * requests termination on the target, and discards any late reply.
     */
    async call({
      caller,
      callId,
      pluginId,
      runtime,
      modulePath,
      packageDir,
      operation,
      input,
      targetResolved,
      deadlineMs,
      signal,
      hostOperation,
      recheckAccess,
      validateInput,
      validateResult,
    }) {
      const now = clock();
      const key = callerKey(caller);
      const admitted = submitCall(ledger, key, callId, now);
      ledger = admitted.ledger;
      if (admitted.outcome === "error") {
        return { outcome: "error", error: admitted.error, effects: [], progress: "not_started" };
      }

      const mapKey = compositeKey(key, callId);
      const invocationId = `inv-${randomUUID()}`;
      const effectiveMs = Math.min(Math.max(1, deadlineMs ?? defaultDeadlineMs), maxDeadlineMs);
      const deadlineAt = now + effectiveMs;
      const targetNamed = targetResolved.kind === "controller" ? { kind: "controller" } : { kind: "server", environmentId: targetResolved.environmentId };

      const abortController = new AbortController();
      let settled = false;
      let finishPromiseResolve;
      const settledRace = new Promise((resolve) => {
        finishPromiseResolve = resolve;
      });

      let agentCancelFn = null;
      const stop = (kind, reason) => {
        if (settled) return;
        settled = true;
        if (targetResolved.kind === "controller") {
          // Settle controllerHost with the exact stop kind before aborting any auxiliary signal so
          // timeout and interruption reasons are never overwritten by caller cancellation.
          if (kind === "cancelled") controllerHost.cancel(invocationId);
          else if (kind === "timeout") controllerHost.expire(invocationId);
          else controllerHost.interrupt(invocationId, reason);
          abortController.abort();
          return;
        }
        abortController.abort();
        const cancelMeta = agentCancelFn?.(kind, reason);
        const error =
          kind === "cancelled"
            ? cancelledError()
            : kind === "timeout"
              ? timeoutError()
              : interruptedError(reason ?? "connection_lost", targetNamed);
        finishPromiseResolve({
          outcome: "error",
          error,
          effects: cancelMeta?.effects ?? [],
          progress: cancelMeta?.progress ?? "in_worker",
        });
      };

      const onExternalAbort = () => {
        const res = cancelCall(ledger, key, callId, clock());
        ledger = res.ledger;
        stop("cancelled");
      };
      if (signal) {
        if (signal.aborted) {
          ledger = finishCall(ledger, key, callId, clock());
          return { outcome: "error", error: cancelledError(), effects: [], progress: "not_started" };
        }
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      const deadlineTimer = setTimeout(() => {
        stop("timeout");
      }, effectiveMs);
      deadlineTimer.unref?.();

      inflight.set(mapKey, { invocationId, caller, pluginId, targetResolved, stop });

      try {
        let executionPromise;
        if (targetResolved.kind === "controller") {
          executionPromise = controllerHost.invoke({
            invocationId,
            callId,
            userId: caller.userId,
            pluginId,
            runtime,
            modulePath,
            packageDir,
            operation,
            input,
            targetResolved,
            deadlineAt,
            hostOperation,
            recheckAccess,
            validateInput,
            validateResult,
          });
        } else {
          if (typeof dispatchToAgent !== "function") {
            return {
              outcome: "error",
              error: interruptedError("connection_lost", targetNamed),
              effects: [],
              progress: "not_started",
            };
          }
          const dispatched = dispatchToAgent({
            invocationId,
            callId,
            caller,
            pluginId,
            runtime,
            modulePath,
            packageDir,
            operation,
            input,
            targetResolved,
            deadlineAt,
            signal: abortController.signal,
            hostOperation,
            recheckAccess,
            validateInput,
            validateResult,
          });
          agentCancelFn = dispatched.cancel;
          executionPromise = dispatched.result;
        }

        const answer =
          targetResolved.kind === "controller"
            ? await executionPromise
            : await Promise.race([
                executionPromise.then((res) => {
                  if (settled) return null;
                  settled = true;
                  return res;
                }),
                settledRace,
              ]);
        return answer ?? (await settledRace);
      } finally {
        clearTimeout(deadlineTimer);
        if (signal) signal.removeEventListener("abort", onExternalAbort);
        inflight.delete(mapKey);
        ledger = finishCall(ledger, key, callId, clock());
      }
    },

    /** Cancels a caller's own call by ID, matching `POST v1/calls/{callId}/cancel`. */
    cancel(caller, callId) {
      const key = callerKey(caller);
      const result = cancelCall(ledger, key, callId, clock());
      ledger = result.ledger;
      if (result.outcome === "cancelled") {
        const entry = inflight.get(compositeKey(key, callId));
        entry?.stop("cancelled");
      }
      return { callId, outcome: result.outcome };
    },

    /** Interrupts every in-flight call matching `predicate` with `reason`. */
    interruptWhere(predicate, reason) {
      let count = 0;
      for (const entry of [...inflight.values()]) {
        if (predicate(entry)) {
          entry.stop("interrupted", reason);
          count += 1;
        }
      }
      return count;
    },

    inflightCount: () => inflight.size,
  };
}
