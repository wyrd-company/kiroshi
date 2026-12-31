// Reusable disposable worker host for both the Kiroshi Controller and every Kiroshi Agent.
//
// Enforces the backend contract (JavaScript and WebAssembly) across validation, loading and every
// invocation:
// - Bounds memory (V8 old space + Wasm linear memory max + Linux RSS ceiling), message byte size,
//   host operation count, execution time (with Controller-authoritative deadlines) and concurrency
//   per user, per plugin and overall.
// - Follows `service-contract`'s `startWorker` startup order strictly: lifeline -> inert bootstrap
//   -> armed watchdog with `(pid, startTime)` -> durable `starting` commit -> durable `running`
//   commit -> module delivery.
// - Requires startup journal recovery (`recover()`) before starting any worker or accepting work.
// - Terminates workers immediately on cancellation, deadline expiry or interruption, cancels
//   pending host operations where possible, discards late replies, preserves and accurately
//   reports completed external effects, and maps all failures to stable caller-safe `ApiError`s.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { acceptsVersion, BACKEND_CONTRACT_VERSION, releaseOutcome, startWorker } from "@wyrd-company/kiroshi-service-contract";

import {
  backendFailed,
  cancelledError,
  interruptedError,
  invalidInputError,
  invalidReply,
  timeoutError,
} from "./errors.mjs";
import { createFailureLog, createTail } from "./failure-log.mjs";
import { createFrameReader, encodeFrame, FrameError, writeFrame } from "./framing.mjs";
import { createWorkerJournal } from "./journal.mjs";
import { explainJsonSchema, validateJsonSchema } from "./json-schema.mjs";
import { createConcurrencyLimiter, resolveLimits, shareOf, SlotError } from "./limits.mjs";
import { isProcessRunning, readProcessRssBytes, terminateMatchingProcess } from "./process-identity.mjs";

const BOOTSTRAP_PATH = fileURLToPath(new URL("./worker-bootstrap.mjs", import.meta.url));
const CONTROL_OVERHEAD_BYTES = 4096;
// How long an exited worker's control channel may stay open before the call fails without its end.
const EXIT_CHANNEL_GRACE_MS = 1000;
// How long the rest of an exited worker's error output may take when another process holds it open.
const OUTPUT_GRACE_MS = 250;
const SUPPORTED_RUNTIMES = new Set(["javascript", "wasm"]);

/** Resolves a package-relative backend module path and blocks path traversal or symlink escapes. */
export function resolveContainedModulePath(packageDir, moduleRelPath) {
  if (typeof moduleRelPath !== "string" || moduleRelPath.length === 0 || moduleRelPath.includes("\0")) {
    return { ok: false, message: "Backend module path must be a non-empty package-relative path." };
  }
  if (isAbsolute(moduleRelPath)) {
    return { ok: false, message: "Backend module path must be relative to its package directory." };
  }
  let realRoot;
  try {
    realRoot = realpathSync(resolve(packageDir));
  } catch {
    return { ok: false, message: "Plugin package directory does not exist." };
  }
  const candidate = resolve(realRoot, moduleRelPath);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + sep)) {
    return { ok: false, message: "Backend module path escapes its package directory." };
  }
  let realTarget;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return { ok: false, message: "Backend module file does not exist." };
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    return { ok: false, message: "Backend module symbolic link escapes its package directory." };
  }
  let stat;
  try {
    stat = statSync(realTarget);
  } catch {
    return { ok: false, message: "Backend module file is unreadable." };
  }
  if (!stat.isFile()) {
    return { ok: false, message: "Backend module path must point to a regular file." };
  }
  return { ok: true, path: realTarget };
}

function defaultValidateSchema(schema, value) {
  if (!schema || typeof schema !== "object") return true;
  try {
    return validateJsonSchema(schema, value);
  } catch {
    return false;
  }
}

/** Applies the shared worker deadline ceiling to both `deadlineAt` and `deadlineMs` inputs. */
function resolveEffectiveDeadlineAt({ deadlineAt, deadlineMs, limits, now = Date.now() }) {
  const maxAt = now + limits.maxDeadlineMs;
  if (deadlineAt !== undefined) return Math.min(deadlineAt, maxAt);
  return now + Math.min(Math.max(1, deadlineMs ?? limits.defaultDeadlineMs), limits.maxDeadlineMs);
}

/**
 * Creates a reusable disposable worker host for either the `controller` or an `agent` role.
 */
export function createWorkerHost({
  role,
  storeDir,
  target = { kind: "controller" },
  limits: limitOverrides = {},
  log = () => {},
  onPhase = null,
}) {
  if (role !== "controller" && role !== "agent") {
    throw new Error(`Worker host role must be "controller" or "agent", got ${JSON.stringify(role)}.`);
  }
  const limits = resolveLimits(limitOverrides);
  const journal = createWorkerJournal({ dir: storeDir, role });
  const limiter = createConcurrencyLimiter(limits);
  /** Checks of what is left to do wait for each other alone, so that none takes the place of a call. */
  const checkLimiter = createConcurrencyLimiter(limits);
  const active = new Map();
  const logFailure = createFailureLog(log);
  let recovered = false;
  let closing = false;

  const ensureRecovered = () => {
    if (!recovered) {
      throw new Error(`Worker host (${role}) must run recover() before starting any worker or accepting work.`);
    }
    if (closing) {
      throw new Error(`Worker host (${role}) is closing.`);
    }
  };

  /**
   * Executes one disposable worker lifecycle (`validate` or `invoke`) under full journal, lifeline,
   * memory, message, deadline and concurrency limits.
   */
  async function runDisposableWorker({
    mode,
    invocationId,
    callId,
    recordId,
    userId,
    pluginId,
    runtime,
    modulePath,
    toolSettings,
    operationsRequired,
    operation,
    input,
    targetResolved,
    thread,
    deadlineAt,
    signal,
    hostOperation,
    recheckAccess,
    validateResult,
    isCheck = false,
    acceptsAnswer = (answer) => answer !== undefined,
  }) {
    const startedAt = performance.now();
    const entryId = `entry-${randomUUID()}`;
    const maxFrameBytes = limits.maxMessageBytes + CONTROL_OVERHEAD_BYTES;
    const heapLimitMiB = Math.max(16, Math.ceil(limits.maxMemoryBytes / (1024 * 1024)));

    const effects = [];
    let progress = "not_started";
    let child = null;
    let reader = null;
    let deadlineTimer = null;
    let startupTimer = null;
    let rssInterval = null;
    let exitTimer = null;
    let settled = false;
    let settleOutcome = null;
    let resolveDone = null;
    let currentHostAbort = null;
    let journalEntry = null;
    let exitPromise = null;
    let waiterHandle = null;
    let waitedForSlot = false;
    let wakeInbox = null;
    let isLoaded = false;
    let invalidReason;
    let endedEarly = false;
    /** The end of what the backend wrote to its error output, and when all of it was read. */
    const output = createTail();
    let outputRead = null;

    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const killWorkerNow = () => {
      if (currentHostAbort && !currentHostAbort.signal.aborted) {
        currentHostAbort.abort();
      }
      if (reader) {
        reader.stop();
        reader = null;
      }
      if (child) {
        try {
          child.stdio[3]?.destroy();
        } catch {}
        try {
          child.stdio[4]?.destroy();
        } catch {}
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    };

    const settle = (result) => {
      if (settled) return;
      settled = true;
      // Any host operation still waiting for an acknowledgement when the local wait ends has an
      // unconfirmed remote outcome (it may already have completed remotely); never label it cancelled.
      const settledAt = new Date().toISOString();
      for (const item of effects) {
        if (item.status === "in_flight") {
          item.status = "unconfirmed";
          item.finishedAt ??= settledAt;
        }
      }
      const finalized = result && Array.isArray(result.effects) ? { ...result, effects: result.effects.map((item) => ({ ...item })) } : result;
      settleOutcome = finalized;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (startupTimer !== null) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (rssInterval !== null) {
        clearInterval(rssInterval);
        rssInterval = null;
      }
      if (exitTimer !== null) clearTimeout(exitTimer);
      killWorkerNow();
      wakeInbox?.(new Error("settled"));
      resolveDone(finalized);
    };

    const recordHandle = {
      invocationId,
      userId,
      pluginId,
      get progress() {
        return progress;
      },
      cancel() {
        if (settled) return { invocationId, progress: "ended" };
        const observed = progress === "not_started" ? "in_worker" : progress;
        settle({ outcome: "error", error: cancelledError(), effects, progress: observed });
        waiterHandle?.cancel();
        return { invocationId, progress: observed };
      },
      expire() {
        if (settled) return { invocationId, progress: "ended" };
        const observed = progress === "not_started" ? "in_worker" : progress;
        settle({ outcome: "error", error: timeoutError(), effects, progress: observed });
        waiterHandle?.expire();
        return { invocationId, progress: observed };
      },
      interrupt(reason) {
        if (settled) return { invocationId, progress: "ended" };
        const observed = progress === "not_started" ? "in_worker" : progress;
        settle({ outcome: "error", error: interruptedError(reason, target), effects, progress: observed });
        waiterHandle?.interrupt(reason);
        return { invocationId, progress: observed };
      },
    };
    active.set(invocationId, recordHandle);

    let releaseSlot = null;
    const onExternalAbort = () => recordHandle.cancel();
    if (signal) {
      if (signal.aborted) {
        active.delete(invocationId);
        return { outcome: "error", error: cancelledError(), effects, progress: "not_started", durationMs: Math.round(performance.now() - startedAt) };
      }
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    try {
      // Acquire concurrency slot within deadline.
      try {
        const slot = await (isCheck ? checkLimiter : limiter).acquire({
          share: shareOf({ userId, thread }),
          pluginId,
          deadlineAt,
          signal,
          registerWaiter(waiter) {
            waiterHandle = waiter;
            waitedForSlot = true;
          },
        });
        waiterHandle = null;
        releaseSlot = slot.release;
      } catch (error) {
        waiterHandle = null;
        if (settled) return { ...settleOutcome, durationMs: Math.round(performance.now() - startedAt) };
        if (error instanceof SlotError) {
          // No setup worker ran. Let the Controller report its own load separately from a plugin fault.
          if (mode === "setup" && error.code === "timeout") throw error;
          if (error.code === "cancelled") {
            return { outcome: "error", error: cancelledError(error.message), effects, progress: "not_started", durationMs: Math.round(performance.now() - startedAt) };
          }
          if (error.code === "interrupted") {
            return { outcome: "error", error: interruptedError(error.reason ?? "access_revoked", target), effects, progress: "not_started", durationMs: Math.round(performance.now() - startedAt) };
          }
          return { outcome: "error", error: timeoutError(error.message), effects, progress: "not_started", durationMs: Math.round(performance.now() - startedAt) };
        }
        throw error;
      }

      if (settled) {
        return { ...settleOutcome, durationMs: Math.round(performance.now() - startedAt) };
      }

      const remainingBeforeStart = deadlineAt - Date.now();
      if (remainingBeforeStart <= 0) {
        if (mode === "setup") throw new SlotError("timeout", "The setup deadline passed before a worker could start.");
        settle({ outcome: "error", error: timeoutError(), effects, progress: "not_started" });
        return { ...settleOutcome, durationMs: Math.round(performance.now() - startedAt) };
      }

      // Arm the authoritative hard deadline timer.
      deadlineTimer = setTimeout(() => {
        settle({ outcome: "error", error: timeoutError(), effects, progress: progress === "not_started" ? "in_worker" : progress });
      }, Math.max(1, remainingBeforeStart));
      deadlineTimer.unref?.();

      // Incoming control messages from the worker.
      const inbox = [];
      let inboxWaiter = null;
      let controlFailed = null;

      const pushInbox = (msg) => {
        if (inboxWaiter) {
          const { resolve } = inboxWaiter;
          inboxWaiter = null;
          resolve(msg);
        } else {
          inbox.push(msg);
        }
      };

      const failInbox = (err) => {
        controlFailed = err;
        if (inboxWaiter) {
          const { reject } = inboxWaiter;
          inboxWaiter = null;
          reject(err);
        }
      };
      wakeInbox = failInbox;

      const nextWorkerMessage = () => {
        if (inbox.length > 0) return Promise.resolve(inbox.shift());
        if (controlFailed) return Promise.reject(controlFailed);
        return new Promise((resolve, reject) => {
          inboxWaiter = { resolve, reject };
        });
      };

      const owner = {
        async createLifeline() {
          await onPhase?.("create_lifeline", { role, invocationId, entryId });
        },

        async spawnBootstrap() {
          if (settled) throw new Error("settled");
          const nodeArgs = [`--max-old-space-size=${heapLimitMiB}`, BOOTSTRAP_PATH, String(limits.maxMessageBytes)];
          child = spawn(process.execPath, nodeArgs, {
            // A setup check gets what a person just typed, a password too, so its words go nowhere.
            stdio: ["ignore", "ignore", mode === "setup" ? "ignore" : "pipe", "pipe", "pipe"],
          });
          if (child.stderr) {
            child.stderr.on("error", () => {});
            child.stderr.on("data", output.push);
            outputRead = new Promise((resolve) => child.stderr.once("close", resolve));
          }
          exitPromise = new Promise((resolve) => {
            child.once("exit", (code, sig) => resolve({ code, signal: sig }));
            child.once("error", () => resolve({ code: 1, signal: null }));
          });
          child.stdio[3]?.on("error", () => {});
          child.stdio[4]?.on("error", () => {});

          reader = createFrameReader(child.stdio[4], {
            maxBytes: maxFrameBytes,
            onMessage(message) {
              if (settled) {
                // Late replies after cancellation, expiry or interruption are strictly discarded.
                log("worker-late-reply-discarded", { role, invocationId, type: message?.type ?? "unknown" });
                return;
              }
              pushInbox(message);
            },
            onError(error) {
              if (settled) return;
              failInbox(error);
            },
            onEnd() {
              if (settled) return;
              failInbox(new FrameError("worker_closed", "Worker closed control channel unexpectedly."));
            },
          });

          // `exit` can arrive before the worker's last message has been read, so it does not fail the call.
          // The channel's end does, after every message: see `onEnd`. This fallback is for a channel that
          // another process holds open. A blocked event loop can run an overdue timer before it reads, so
          // the fallback lets it poll once more.
          exitPromise.then(({ code, signal: sig }) => {
            if (settled) return;
            exitTimer = setTimeout(() => {
              setImmediate(() => {
                if (!settled) failInbox(new Error(`worker_exited:${code ?? "null"}:${sig ?? "none"}`));
              });
            }, EXIT_CHANNEL_GRACE_MS);
          });

          // Monitor worker RSS on Linux so off-heap Buffer/ArrayBuffer bombs are bounded too.
          if (process.platform === "linux" && child.pid) {
            const watchedPid = child.pid;
            rssInterval = setInterval(() => {
              if (settled) return;
              const rss = readProcessRssBytes(watchedPid);
              if (rss !== null && rss > limits.maxRssBytes) {
                log("worker-rss-exceeded", { role, invocationId, pid: watchedPid, rss, limit: limits.maxRssBytes });
                settle({
                  outcome: "error",
                  error: backendFailed("The plugin backend exceeded its memory limit."),
                  effects,
                  progress: progress === "not_started" ? "in_worker" : progress,
                });
              }
            }, limits.rssPollMs);
            rssInterval.unref?.();
          }

          await onPhase?.("after_spawn_bootstrap", { role, invocationId, entryId, pid: child.pid });
        },

        async awaitArmed() {
          if (settled) throw new Error("settled");
          const waitBudget = Math.min(limits.startupTimeoutMs, Math.max(1, deadlineAt - Date.now()));
          startupTimer = setTimeout(() => {
            settle({ outcome: "error", error: timeoutError("The worker bootstrap did not arm in time."), effects, progress: "not_started" });
          }, waitBudget);
          startupTimer.unref?.();

          const armed = await nextWorkerMessage();
          if (startupTimer !== null) {
            clearTimeout(startupTimer);
            startupTimer = null;
          }
          if (!armed || armed.type !== "armed" || armed.pid !== child.pid || typeof armed.startTime !== "string" || armed.startTime.length === 0) {
            throw new FrameError("invalid_armed", "Worker bootstrap did not report valid armed identity.");
          }
          await onPhase?.("after_armed", { role, invocationId, entryId, pid: armed.pid, startTime: armed.startTime });
          return { pid: armed.pid, startTime: armed.startTime };
        },

        async commit(entry) {
          if (settled) throw new Error("settled");
          journal.commit(entry);
          journalEntry = entry;
          await onPhase?.(`after_commit_${entry.state}`, { role, invocationId, entryId, entry });
        },

        async sendModule() {
          if (settled) throw new Error("settled");
          progress = "in_worker";
          isLoaded = true;
          const command =
            mode !== "invoke"
              ? {
                  type: mode,
                  ...(mode === "setup" && { input }),
                  operationsRequired,
                  toolSettings,
                  runtime,
                  modulePath,
                  maxMessageBytes: limits.maxMessageBytes,
                  maxMemoryBytes: limits.maxMemoryBytes,
                  maxModuleBytes: limits.maxModuleBytes,
                }
              : {
                  type: "invoke",
                  toolSettings,
                  runtime,
                  modulePath,
                  operation: operation.name,
                  input,
                  ...(targetResolved !== undefined ? { target: targetResolved } : {}),
                  ...(thread !== undefined ? { thread } : {}),
                  maxMessageBytes: limits.maxMessageBytes,
                  maxMemoryBytes: limits.maxMemoryBytes,
                  maxModuleBytes: limits.maxModuleBytes,
                };
          await writeFrame(child.stdio[4], command, maxFrameBytes);
          await onPhase?.("after_send_module", { role, invocationId, entryId, pid: child.pid });
        },
      };

      // Execute the exact contract-mandated startup sequence.
      try {
        await startWorker(owner, entryId, invocationId, recordId);
      } catch (error) {
        if (!settled) {
          if (error instanceof FrameError && (error.code === "message_too_large" || error.code === "invalid_json" || error.code === "invalid_armed")) {
            settle({ outcome: "error", error: invalidReply(), effects, progress });
          } else {
            settle({ outcome: "error", error: backendFailed(), effects, progress });
          }
        }
        return { ...settleOutcome, durationMs: Math.round(performance.now() - startedAt) };
      }

      // Main worker message loop.
      let hostOpCount = 0;
      const runLoop = (async () => {
        while (!settled) {
          let message;
          try {
            message = await nextWorkerMessage();
          } catch (error) {
            if (settled) return;
            if (error instanceof FrameError && (error.code === "message_too_large" || error.code === "invalid_json" || error.code === "empty_frame" || error.code === "truncated_frame")) {
              settle({ outcome: "error", error: invalidReply(), effects, progress });
            } else {
              endedEarly = true;
              settle({ outcome: "error", error: backendFailed(), effects, progress });
            }
            return;
          }

          if (settled) return;
          if (typeof message?.reason === "string" && /^[a-z_]{1,40}$/u.test(message.reason)) invalidReason = message.reason;

          if (mode === "setup") {
            settle({ answer: message?.type === "setup" ? message.answer : undefined, failed: message?.failed === true });
            return;
          }

          if (mode === "validate") {
            if (message?.type === "validated") {
              if (message.ok) {
                settle({ ok: true, runtime: message.runtime, details: message.details });
              } else {
                const isBackendFailure = message.reason === "load_failed" || message.reason === "backend_failed";
                settle({
                  ok: false,
                  reason: message.reason,
                  error: isBackendFailure ? backendFailed("The backend module failed to load.") : invalidReply(message.message),
                });
              }
              return;
            }
            settle({ ok: false, reason: "invalid_reply", error: invalidReply() });
            return;
          }

          if (message?.type === "step_host") {
            hostOpCount += 1;
            if (hostOpCount > limits.maxHostOperations) {
              settle({
                outcome: "error",
                error: backendFailed("The plugin backend exceeded the host operation limit for one invocation."),
                effects,
                progress,
              });
              return;
            }

            if (recheckAccess) {
              const check = await recheckAccess("host_operation", { operation: message.operation, input: message.input });
              if (settled) return;
              if (!check?.ok) {
                settle({ outcome: "error", error: interruptedError(check?.reason ?? "access_revoked", target), effects, progress });
                return;
              }
            }

            if (typeof hostOperation !== "function") {
              settle({ outcome: "error", error: backendFailed("No host operation handler is configured."), effects, progress });
              return;
            }

            const requestId = `req-${hostOpCount}`;
            progress = "waiting_host_operation";
            const effect = {
              requestId,
              operation: message.operation,
              status: "in_flight",
              startedAt: new Date().toISOString(),
            };
            effects.push(effect);

            const hostAbort = new AbortController();
            currentHostAbort = hostAbort;
            let hostOutcome;
            try {
              hostOutcome = await hostOperation({
                requestId,
                operation: message.operation,
                input: message.input,
                signal: hostAbort.signal,
                deadlineAt,
              });
              effect.finishedAt = new Date().toISOString();
              if (hostOutcome && typeof hostOutcome === "object" && Object.hasOwn(hostOutcome, "error")) {
                effect.status = "failed";
                effect.errorCode = hostOutcome.error?.code;
              } else if (hostOutcome && typeof hostOutcome === "object" && Object.hasOwn(hostOutcome, "result")) {
                effect.status = "completed";
              } else {
                effect.status = "failed";
                effect.errorCode = "backend_failed";
              }
            } catch (error) {
              effect.finishedAt = new Date().toISOString();
              if (hostAbort.signal.aborted || settled) {
                // Invocation stop ended our local wait; remote completion is unconfirmed.
                if (effect.status === "in_flight") effect.status = "unconfirmed";
              } else if (error?.name === "AbortError") {
                // Host operation aborted independently while the invocation is still active:
                // report uncertainty on the effect record and resume with a caller-safe error.
                effect.status = "unconfirmed";
                effect.errorCode = "backend_failed";
                hostOutcome = { error: backendFailed("The host operation was aborted before completing.") };
              } else {
                effect.status = "failed";
                effect.errorCode = "backend_failed";
                hostOutcome = { error: backendFailed("The host operation failed.") };
              }
            } finally {
              if (currentHostAbort === hostAbort) currentHostAbort = null;
            }

            // If cancelled, expired, or interrupted while the host op ran, NEVER resume the worker.
            if (settled) return;

            if (recheckAccess) {
              const check = await recheckAccess("resume", { requestId, operation: message.operation });
              if (settled) return;
              if (!check?.ok) {
                settle({ outcome: "error", error: interruptedError(check?.reason ?? "access_revoked", target), effects, progress });
                return;
              }
            }

            const normalizedOutcome =
              hostOutcome && typeof hostOutcome === "object" && (Object.hasOwn(hostOutcome, "result") || Object.hasOwn(hostOutcome, "error"))
                ? hostOutcome
                : { error: backendFailed("The host operation returned an invalid outcome.") };

            // Enforce the exact same UTF-8 JSON payload byte budget for both JavaScript and Wasm
            // before resuming, while keeping the already-recorded effect outcome intact.
            let serializedOutcome;
            try {
              serializedOutcome = JSON.stringify(normalizedOutcome);
            } catch {
              serializedOutcome = undefined;
            }
            if (typeof serializedOutcome !== "string" || Buffer.byteLength(serializedOutcome, "utf8") > limits.maxMessageBytes) {
              settle({ outcome: "error", error: invalidReply("The host operation response exceeded the message byte limit."), effects, progress });
              return;
            }
            try {
              encodeFrame({ type: "resume", outcome: normalizedOutcome }, maxFrameBytes);
            } catch {
              settle({ outcome: "error", error: invalidReply("The host operation response exceeded the message byte limit."), effects, progress });
              return;
            }

            progress = "in_worker";
            try {
              await writeFrame(child.stdio[4], { type: "resume", outcome: normalizedOutcome }, maxFrameBytes);
            } catch {
              if (!settled) settle({ outcome: "error", error: backendFailed(), effects, progress });
              return;
            }
            continue;
          }

          if (message?.type === "step_result" || message?.type === "step_error") {
            progress = "result_unreported";
            if (recheckAccess) {
              const check = await recheckAccess("result", {});
              if (settled) return;
              if (!check?.ok) {
                settle({ outcome: "error", error: interruptedError(check?.reason ?? "access_revoked", target), effects, progress });
                return;
              }
            }

            const backendOutcome = message.type === "step_result" ? { result: message.value } : { error: toolSettings === undefined ? message.error : { ...message.error, code: `${pluginId}/${message.error.code}` } };
            const validator = validateResult ?? ((op, value) => defaultValidateSchema(op.result, value));
            const released = releaseOutcome({ callId, operation, target: targetResolved }, backendOutcome, validator);
            if (released.outcome === "result") {
              settle({ outcome: "result", result: released.result, effects, progress: "ended" });
            } else {
              settle({ outcome: "error", error: released.error, effects, progress: "ended" });
            }
            return;
          }

          if (message?.type === "step_invalid") {
            settle({ outcome: "error", error: invalidReply(), effects, progress });
            return;
          }

          if (message?.type === "step_failed") {
            settle({ outcome: "error", error: backendFailed(), effects, progress });
            return;
          }

          settle({ outcome: "error", error: invalidReply(), effects, progress });
          return;
        }
      })();

      const finalResult = await Promise.race([donePromise, runLoop.then(() => settleOutcome)]);
      // A queued setup check shared its deadline with the wait. A timeout cannot tell
      // us whether the plugin would have answered with its full budget.
      if (mode === "setup" && waitedForSlot && finalResult.error?.code === "timeout") {
        throw new SlotError("timeout", "The setup deadline passed after waiting for a worker.");
      }
      return { ...finalResult, durationMs: Math.round(performance.now() - startedAt) };
    } finally {
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      if (deadlineTimer !== null) clearTimeout(deadlineTimer);
      if (startupTimer !== null) clearTimeout(startupTimer);
      if (rssInterval !== null) clearInterval(rssInterval);
      killWorkerNow();
      // Ensure the worker OS process is completely reaped before closing the journal entry and slot.
      let exit;
      if (exitPromise) {
        exit = await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 1000))]);
      }
      let { error } = settleOutcome ?? {};
      if (mode === "setup" && settleOutcome && !error) {
        if (settleOutcome.failed) error = backendFailed("The setup check failed.");
        else if (!acceptsAnswer(settleOutcome.answer)) error = invalidReply("The setup check gave an answer that Kiroshi does not understand.");
      }
      // The plugin's own answer is no failure, and one that never got its module did not fail. A call that its
      // caller or a change of access stopped says nothing about the plugin, and anybody can stop their own.
      if (isLoaded && error && !error.code.includes("/") && !["cancelled", "interrupted"].includes(error.code)) {
        if (outputRead) await Promise.race([outputRead, new Promise((resolve) => setTimeout(resolve, OUTPUT_GRACE_MS))]);
        logFailure({
          pluginId,
          ...(mode === "invoke" ? { operation: operation.name } : { step: mode === "setup" ? "setup" : "load" }),
          code: error.code,
          message: error.message,
          ...(invalidReason && { reason: invalidReason }),
          ...(endedEarly && exit && { exit: exit.code ?? exit.signal }),
          ...(outputRead && { output: output.text() }),
        });
      }
      child?.stderr?.destroy();
      if (journalEntry && isProcessRunning(journalEntry.pid, journalEntry.startTime)) {
        await terminateMatchingProcess(journalEntry.pid, journalEntry.startTime, { waitMs: 500 });
      }
      if (journalEntry) {
        try {
          journal.commit({ ...journalEntry, state: "ended" });
        } catch (error) {
          log("worker-journal-close-failed", { role, invocationId, entryId, message: error.message });
        }
      }
      if (releaseSlot) releaseSlot();
      active.delete(invocationId);
    }
  }

  return {
    role,
    limits,
    journal,

    /**
     * Runs startup journal recovery before any worker starts or any work is accepted.
     * For the Controller role, `applyController` defaults to true so the Controller atomically
     * applies its own reports and closes its entries in the same transaction; pass
     * `applyController: false` to keep reports pending until explicit acknowledgement.
     */
    async recover({ applyController = role === "controller", isRunning, terminate } = {}) {
      const recovery = await journal.recover({
        ...(isRunning ? { isRunning } : {}),
        ...(terminate ? { terminate } : {}),
      });
      let applied = null;
      if (applyController && role === "controller") {
        applied = journal.applyControllerRecovery();
      }
      recovered = true;
      log("worker-host-recovered", {
        role,
        terminated: recovery.terminated.length,
        reports: recovery.reports.length,
        applied: applied ? applied.closedEntryIds.length : 0,
      });
      return { ...recovery, applied };
    },

    pendingJournalReports: () => journal.pendingReports(),
    acknowledgeJournalReports: (entryIds) => journal.acknowledge(entryIds),
    applyControllerRecovery: () => journal.applyControllerRecovery(),
    recordDeliveredJournalReports: (reports) => journal.recordDeliveredReports(reports),
    recordedJournalReports: () => journal.recordedReports(),

    /**
     * Validates a backend declaration and loads/inspects the module inside a disposable worker
     * under the same memory, message, deadline and concurrency limits as invocations.
     */
    async validateBackend({ pluginId, backend, packageDir, toolSettings, deadlineMs, deadlineAt, signal, userId = "__validation__" }) {
      ensureRecovered();
      if (!backend || typeof backend !== "object") {
        return { ok: false, error: invalidInputError("malformed_request", "Backend declaration is missing.") };
      }
      if (!SUPPORTED_RUNTIMES.has(backend.runtime)) {
        return { ok: false, error: invalidInputError("malformed_request", "Backend runtime must be `javascript` or `wasm`.") };
      }
      if (typeof backend.backendContract !== "string" || !acceptsVersion(BACKEND_CONTRACT_VERSION, backend.backendContract)) {
        return { ok: false, error: invalidInputError("malformed_request", `Unsupported backend contract ${JSON.stringify(backend.backendContract)}; expected ${BACKEND_CONTRACT_VERSION} or an earlier minor version.`) };
      }
      const resolved = packageDir ? resolveContainedModulePath(packageDir, backend.module) : { ok: true, path: resolve(backend.module) };
      if (!resolved.ok) {
        return { ok: false, error: invalidInputError("malformed_request", resolved.message) };
      }
      const effectiveDeadlineAt = resolveEffectiveDeadlineAt({ deadlineAt, deadlineMs, limits });
      const raw = await runDisposableWorker({
        mode: "validate",
        invocationId: `validate-${randomUUID()}`,
        callId: `validate-${randomUUID()}`,
        userId,
        pluginId: pluginId ?? "validation",
        runtime: backend.runtime,
        modulePath: resolved.path,
        operationsRequired: backend.backendContract !== "1.6" || backend.operations?.length !== 0,
        toolSettings,
        deadlineAt: effectiveDeadlineAt,
        signal,
      });
      if (raw.ok) return raw;
      return { ok: false, reason: raw.reason ?? raw.error?.code ?? "backend_failed", error: raw.error, durationMs: raw.durationMs };
    },

    /** Runs the optional setup export with no host operations. Only the answer crosses back, and `acceptsAnswer` says whether it is one, for the log. */
    async checkSetup({ pluginId, userId, packageDir, module, input, acceptsAnswer, deadlineMs, signal }) {
      ensureRecovered();
      const resolved = resolveContainedModulePath(packageDir, module);
      if (!resolved.ok) return undefined;
      const invocationId = `setup-${randomUUID()}`;
      const result = await runDisposableWorker({
        mode: "setup",
        isCheck: true,
        ...(acceptsAnswer && { acceptsAnswer }),
        invocationId,
        callId: invocationId,
        userId,
        pluginId,
        runtime: "javascript",
        modulePath: resolved.path,
        input,
        deadlineAt: resolveEffectiveDeadlineAt({ deadlineMs, limits }),
        signal,
      });
      return result.answer;
    },

    /**
     * Runs one plugin invocation inside a disposable worker process.
     */
    async invoke({
      invocationId = `inv-${randomUUID()}`,
      callId = invocationId,
      recordId,
      userId,
      pluginId,
      runtime,
      modulePath,
      toolSettings,
      packageDir,
      operation,
      input,
      targetResolved = target.kind === "controller" ? { kind: "controller" } : { kind: "agent", agentId: "agent", environmentId: target.environmentId },
      thread,
      deadlineMs,
      deadlineAt,
      signal,
      hostOperation,
      recheckAccess,
      validateInput,
      validateResult,
      isCheck,
    }) {
      ensureRecovered();
      if (!SUPPORTED_RUNTIMES.has(runtime)) {
        return { outcome: "error", error: invalidInputError("malformed_request", "Unsupported backend runtime."), effects: [], progress: "not_started", durationMs: 0 };
      }
      const resolved = packageDir ? resolveContainedModulePath(packageDir, modulePath) : { ok: true, path: resolve(modulePath) };
      if (!resolved.ok) {
        return { outcome: "error", error: invalidInputError("malformed_request", resolved.message), effects: [], progress: "not_started", durationMs: 0 };
      }

      // Validate input schema before allocating any worker slot.
      const inputOk = validateInput ? validateInput(operation, input) : defaultValidateSchema(operation.input, input);
      if (!inputOk) {
        // A coding agent can correct its call when it hears what is wrong.
        const message = toolSettings === undefined ? undefined : `Wrong arguments: ${explainJsonSchema(operation.input, input).join("; ")}.`;
        return { outcome: "error", error: invalidInputError("input_schema", message), effects: [], progress: "not_started", durationMs: 0 };
      }

      // Enforce message byte limit on the initial invocation input before spawning any worker.
      try {
        encodeFrame(
          {
            operation: operation.name,
            input,
            ...(targetResolved !== undefined ? { target: targetResolved } : {}),
            ...(thread !== undefined ? { thread } : {}),
          },
          limits.maxMessageBytes,
        );
      } catch {
        return {
          outcome: "error",
          error: invalidInputError("malformed_request", "The invocation input exceeds the message byte limit."),
          effects: [],
          progress: "not_started",
          durationMs: 0,
        };
      }

      const effectiveDeadlineAt = resolveEffectiveDeadlineAt({ deadlineAt, deadlineMs, limits });

      return runDisposableWorker({
        mode: "invoke",
        invocationId,
        callId,
        recordId,
        userId,
        pluginId,
        runtime,
        modulePath: resolved.path,
        toolSettings,
        operation,
        input,
        targetResolved,
        ...(thread !== undefined ? { thread } : {}),
        deadlineAt: effectiveDeadlineAt,
        signal,
        hostOperation,
        recheckAccess,
        validateResult,
        isCheck,
      });
    },

    cancel(invocationId) {
      const handle = active.get(invocationId);
      if (!handle) return null;
      return handle.cancel();
    },

    expire(invocationId) {
      const handle = active.get(invocationId);
      if (!handle) return null;
      return handle.expire();
    },

    interrupt(invocationId, reason) {
      const handle = active.get(invocationId);
      if (!handle) return null;
      return handle.interrupt(reason);
    },

    interruptWhere(predicate, reason) {
      const reports = [];
      for (const handle of [...active.values()]) {
        if (predicate(handle)) reports.push(handle.interrupt(reason));
      }
      return reports;
    },

    interruptAll(reason) {
      const reports = [];
      for (const handle of [...active.values()]) {
        reports.push(handle.interrupt(reason));
      }
      return reports;
    },

    activeCount: () => active.size,
    stats: () => ({ activeInvocations: active.size, ...limiter.stats() }),

    async close(reason = role === "controller" ? "controller_restart" : "connection_lost") {
      closing = true;
      this.interruptAll(reason);
      // Wait briefly for in-flight cleanups to finish.
      const deadline = performance.now() + 2000;
      while (active.size > 0 && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
  };
}
