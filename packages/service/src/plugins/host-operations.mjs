// Controller host-operation handlers for Kiroshi plugins:
// - `config.read`: the person's resolved settings for the calling plugin alone, or the team's when no
//   person began the call, always read on the Controller from the invocation's own user, plugin and
//   base revision.
// - `account.read`: the email of the person who began the call, from their sign-in, and nobody else's.
// - `state.read` / `state.write`: durable state of a plugin for a thread, the team or a person, kept on
//   the Controller. The plugin names the owner, and the Controller finds which thread or person that is.
// - `shared.list` / `shared.read` / `shared.write` / `shared.delete`: data every user of the calling
//   plugin shares, kept on the Controller. The caller's name is recorded here, never by the plugin.
// - `thread.read` / `thread.command`: verified thread-context enforcement and execution via the
//   pairing holder (never trusting caller- or plugin-supplied environmentId/threadId/userId).
// - `connection.call`: owner-configured external service connections with destination policy
//   enforcement, allowed-action checks, limits on who began the call, in-service credentials, signed
//   statements of who began it, and caller-safe error sanitization.
// - `plugin.invoke`: delegated nested calls preserving original caller, thread context,
//   shared remaining deadline, and nesting depth limits with zero privilege escalation.
import { acceptsVersion, configReadResult } from "@wyrd-company/kiroshi-service-contract";

import { scopeThreadCommand } from "../extensions/thread-command-scope.mjs";
import { createSafeFetch } from "../extensions/transport.mjs";
import { interruptedError } from "../runtime/errors.mjs";
import { signedRequest } from "../signed-calls.mjs";
import { connectionFailure } from "./connections.mjs";
import { createSharedStore } from "./shared-store.mjs";
import { createStateStore } from "./state-store.mjs";

const MAX_STATE_VALUE_BYTES = 64 * 1024;
const MAX_NESTING_DEPTH = 8;

/** Whether a backend of this contract version names the owner of its state, and knows its revisions. */
const isOwned = (backendContract = "1.0") => acceptsVersion(backendContract, "1.6");

/** Creates the Controller's durable plugin state store and unified host-operation executor. */
export function createHostOperations({
  dir,
  pairings,
  connections,
  pairingPolicy = null,
  connectionExecutor = null,
  readSettings = null,
  setupChanged,
  dataChanged = () => {},
  sharedUserName = () => null,
  identity,
  accountOf,
  verifiedEmail = () => null,
  clock = Date.now,
  maxNestingDepth = MAX_NESTING_DEPTH,
  log = () => {},
}) {
  const sharedStore = createSharedStore({ dir, clock });
  const stateStore = createStateStore({ dir });
  const safeFetch = pairingPolicy ? createSafeFetch(pairingPolicy.forConnections, { defaultTimeoutMs: 10_000 }) : null;

  const sanitizeError = (code, message, extra = {}) => ({
    error: {
      code,
      message,
      ...extra,
    },
  });

  /**
   * Whose state a request is about, as the state store's `scope`, or why it cannot be answered. Before
   * backend contract 1.6 a request is about the person, whatever else it says.
   */
  function stateScope(input, { userId, thread, backendContract }) {
    const owner = isOwned(backendContract) ? input.owner : "person";
    if (owner === "team") return { scope: { team: true } };
    if (owner === "thread") {
      return thread ? { scope: { thread } } : { outcome: sanitizeError("denied", "This call belongs to no thread, so it has no data of one.", { reason: "thread_context_required" }) };
    }
    return userId === undefined ? { outcome: sanitizeError("denied", "No person began this call, so it has no data of one.", { reason: "grant_missing" }) } : { scope: { userId } };
  }

  /** A shared entry as a plugin sees it: who changed it by name only, never by account or email. Nobody did when a thread or the team changed it. */
  const sharedEntry = (entry) => {
    if (entry === null) return null;
    const { userId, ...rest } = entry;
    return { ...rest, updatedBy: { name: userId === undefined ? null : sharedUserName(userId) } };
  };

  /**
   * Executes one authorized `connection.call` without ever exposing credentials or raw errors.
   * `signed` is the body and the headers of a call that the Controller signed.
   */
  async function executeConnectionCall(authorization, { signal, deadlineAt, signed }) {
    if (signal?.aborted) return sanitizeError("cancelled", "The connection call was cancelled.");
    const remainingMs = deadlineAt !== undefined ? deadlineAt - Date.now() : 10_000;
    if (remainingMs <= 0) return sanitizeError("timeout", "The invocation deadline has passed.");

    const timeoutSignal = AbortSignal.timeout(Math.max(1, remainingMs));
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const reqHeaders = { "content-type": "application/json", ...(authorization.headers ?? {}), ...signed?.headers };
    if (authorization.bearerToken) {
      reqHeaders.authorization = `Bearer ${authorization.bearerToken}`;
    }

    try {
      if (typeof connectionExecutor === "function") {
        const res = await connectionExecutor({
          connection: authorization.connection,
          url: authorization.url,
          action: authorization.action,
          payload: authorization.payload,
          headers: reqHeaders,
          signal: combinedSignal,
          deadlineAt,
        });
        if (combinedSignal.aborted) {
          return signal?.aborted
            ? sanitizeError("cancelled", "The connection call was cancelled.")
            : sanitizeError("timeout", "The invocation deadline has passed.");
        }
        return { result: res === undefined ? null : res };
      }

      const doFetch = safeFetch ?? globalThis.fetch;
      const response = await doFetch(authorization.url, {
        method: "POST",
        headers: reqHeaders,
        body: signed?.body ?? JSON.stringify({ action: authorization.action, payload: authorization.payload }),
        redirect: "error",
        signal: combinedSignal,
      });
      if (!response.ok) {
        return sanitizeError("backend_failed", `External connection \`${authorization.connection}\` answered with status ${response.status}.`);
      }
      const data = await response.json().catch(() => null);
      return { result: data };
    } catch (error) {
      if (signal?.aborted) return sanitizeError("cancelled", "The connection call was cancelled.");
      if (timeoutSignal.aborted) return sanitizeError("timeout", "The invocation deadline has passed.");
      // Never leak raw exception messages, stack traces, or credentials from upstream failures.
      return sanitizeError("backend_failed", connectionFailure(authorization.connection, error));
    }
  }

  /** An authorized call as the Controller signs it now, with who began it. Nothing here comes from the plugin but the payload. */
  const signedFor = ({ connection, action, payload }, { userId, pluginId, begun }) => {
    const { issuer, subject } = accountOf(userId);
    const caller = { origin: begun.origin(), place: begun.place, pluginId, user: { issuer, subject, name: sharedUserName(userId) } };
    return signedRequest(identity, { connection, sentAt: new Date(clock()).toISOString(), caller, action, payload });
  };

  /**
   * Validates thread-context constraints for `thread.read` and `thread.command` so a plugin can
   * never substitute another server or thread ID, and a command acts only in the verified thread.
   */
  function validateThreadHostContext(thread, input, operation) {
    if (!thread) {
      return { ok: false, outcome: sanitizeError("denied", "This host operation requires a verified thread context.", { reason: "thread_context_required" }) };
    }
    if (input.environmentId !== undefined && input.environmentId !== thread.environmentId) {
      return { ok: false, outcome: sanitizeError("invalid_input", "The requested server differs from the verified thread context.", { reason: "target_conflict" }) };
    }
    if (input.threadId !== undefined && input.threadId !== thread.threadId) {
      return { ok: false, outcome: sanitizeError("invalid_input", "The requested thread differs from the verified thread context.", { reason: "target_conflict" }) };
    }
    if (input.args && typeof input.args === "object" && !Array.isArray(input.args)) {
      if (input.args.environmentId !== undefined && input.args.environmentId !== thread.environmentId) {
        return { ok: false, outcome: sanitizeError("invalid_input", "The requested server differs from the verified thread context.", { reason: "target_conflict" }) };
      }
      if (input.args.threadId !== undefined && input.args.threadId !== thread.threadId) {
        return { ok: false, outcome: sanitizeError("invalid_input", "The requested thread differs from the verified thread context.", { reason: "target_conflict" }) };
      }
    }
    if (operation === "thread.command") {
      // Refuse a command that cannot be confined to the thread here, before it reaches any holder of the pairing.
      const scoped = scopeThreadCommand(thread, input.command, input.args);
      if (!scoped.ok) return { ok: false, outcome: sanitizeError("invalid_input", scoped.message, { reason: scoped.reason }) };
    }
    return { ok: true, thread };
  }

  return {
    /**
     * Authorizes a host operation that an Agent will perform locally (`thread.read`, `thread.command`,
     * or `connection.call`). Resolves to `{ perform: true, authorization }` when the Agent should execute
     * it via `host_perform`, `{ perform: false, outcome }` when it failed authorization/validation or
     * should be answered directly by the Controller. `begun` is who began the call and where it runs.
     */
    async authorizeForAgent({ operation, input, userId, pluginId, target, thread, begun, backendContract }) {
      if (operation === "thread.read" || operation === "thread.command") {
        const ctx = validateThreadHostContext(thread, input, operation);
        if (!ctx.ok) return { perform: false, outcome: ctx.outcome };
        if (target.kind !== "agent" || target.environmentId !== ctx.thread.environmentId) {
          return {
            perform: false,
            outcome: sanitizeError("invalid_input", "The thread context does not match the target Agent's server.", { reason: "target_conflict" }),
          };
        }
        // Without a person the Agent uses its own connection to its server, and never a person's pairing.
        const pairing = userId === undefined ? undefined : pairings.findForUser?.({ userId }, ctx.thread.environmentId);
        if (userId !== undefined && (!pairing || (pairing.holder ?? "controller") !== target.agentId)) {
          return {
            perform: false,
            outcome: sanitizeError("denied", "You do not hold an active pairing with this server through its Agent.", { reason: "no_pairing" }),
          };
        }
        return {
          perform: true,
          authorization: {
            kind: "thread",
            operation,
            ...(pairing && { pairingId: pairing.pairingId }),
            environmentId: ctx.thread.environmentId,
            threadId: ctx.thread.threadId,
            ...(operation === "thread.read" && isOwned(backendContract) && input.only !== undefined && { only: input.only }),
            ...(operation === "thread.command" ? { command: input.command, ...(input.args !== undefined ? { args: input.args } : {}) } : {}),
          },
        };
      }
      if (operation === "connection.call") {
        const check = await connections.authorize(pluginId, input, begun);
        if (!check.ok) return { perform: false, outcome: check.outcome };
        // The Controller sends a signed call itself: coding agents run on the Agent's machine too, and a
        // signed statement about a person is good for whoever holds it. The authorization says whether it is
        // signed, because an owner can change that while the credential is read.
        if (check.authorization.signed) return null;
        return { perform: true, authorization: check.authorization };
      }
      return null;
    },

    /**
     * Builds the host-operation handler map executed on the Controller for local invocations and
     * Controller-side host ops (`config.read`, `state.*`, `shared.*`, `plugin.invoke`, plus local
     * `thread.read`, `thread.command`, `connection.call`).
     */
    createHandlers({ invokeNested, depth = 0, callerContext = null } = {}) {
      return {
        // `userId`, absent without a person, `pluginId` and the base revision come from the authorized invocation, never the worker.
        async "setup.changed"({ pluginId, userId }) {
          setupChanged(pluginId, userId);
          return { result: {} };
        },

        async "account.read"({ userId }) {
          if (userId === undefined) return sanitizeError("denied", "No person began this call, so there is no sign-in to read.", { reason: "grant_missing" });
          return { result: { email: verifiedEmail(userId) } };
        },

        async "config.read"({ userId, pluginId }) {
          if (typeof readSettings !== "function") return sanitizeError("backend_failed", "Plugin configuration is not available.");
          return { result: configReadResult(readSettings({ userId, pluginId, baseRevision: callerContext?.baseRevision }), callerContext?.backendContract) };
        },

        async "state.read"({ userId, pluginId, thread, input }) {
          const { scope, outcome } = stateScope(input, { userId, thread, backendContract: callerContext?.backendContract });
          if (outcome) return outcome;
          const { revision, ...known } = stateStore.read(scope, pluginId, input.key);
          return { result: isOwned(callerContext?.backendContract) ? { ...known, revision } : known };
        },

        async "state.write"({ userId, pluginId, thread, input }) {
          const { scope, outcome } = stateScope(input, { userId, thread, backendContract: callerContext?.backendContract });
          if (outcome) return outcome;
          let serialized;
          try {
            serialized = JSON.stringify(input.value);
          } catch {
            return sanitizeError("invalid_input", "State value must be JSON-serializable.", { reason: "malformed_request" });
          }
          if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > MAX_STATE_VALUE_BYTES) {
            return sanitizeError("invalid_input", "State value exceeds the maximum allowed size.", { reason: "malformed_request" });
          }
          const saves = (expectedRevision) => stateStore.write(scope, pluginId, input.key, JSON.parse(serialized), expectedRevision);
          const saved = saves(isOwned(callerContext?.backendContract) ? input.expectedRevision : undefined);
          if (saved.written) dataChanged(pluginId, scope);
          if (isOwned(callerContext?.backendContract)) return { result: saved };
          return { result: { key: input.key, written: true } };
        },

        async "shared.list"({ pluginId, input }) {
          return { result: sharedStore.list(pluginId, input, sharedEntry) };
        },

        async "shared.read"({ pluginId, input }) {
          return { result: { entry: sharedEntry(sharedStore.read(pluginId, input.key)) } };
        },

        async "shared.write"({ userId, pluginId, input }) {
          const { key, value, expectedRevision } = input;
          if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_STATE_VALUE_BYTES) {
            return sanitizeError("invalid_input", "Shared value exceeds the maximum allowed size.", { reason: "malformed_request" });
          }
          const { outcome, entry, current } = sharedStore.write(pluginId, { key, value, expectedRevision, userId });
          if (outcome === "full") return sanitizeError("invalid_input", "This plugin's shared data is full. Delete something first.", { reason: "malformed_request" });
          if (outcome === "written") dataChanged(pluginId, { team: true });
          return { result: outcome === "written" ? { written: true, entry: sharedEntry(entry) } : { written: false, current: sharedEntry(current) } };
        },

        async "shared.delete"({ pluginId, input }) {
          const { outcome, current } = sharedStore.delete(pluginId, input);
          if (outcome === "deleted") dataChanged(pluginId, { team: true });
          return { result: outcome === "deleted" ? { deleted: true } : { deleted: false, current: sharedEntry(current) } };
        },

        async "thread.read"({ userId, thread, input, signal }) {
          const ctx = validateThreadHostContext(thread, input);
          if (!ctx.ok) return ctx.outcome;
          const only = isOwned(callerContext?.backendContract) ? input.only : undefined;
          try {
            const data = await pairings.performThreadOp(userId === undefined ? null : { userId }, ctx.thread.environmentId, {
              operation: "thread.read",
              threadId: ctx.thread.threadId,
              only,
              signal,
            });
            return { result: only === "thread" ? { thread: data.thread } : data };
          } catch (error) {
            if (error?.code && error?.message) {
              return sanitizeError(error.code, error.message, error.details ?? {});
            }
            return sanitizeError("backend_failed", "Failed to read thread state from the paired server.");
          }
        },

        async "thread.command"({ userId, thread, input, signal }) {
          const ctx = validateThreadHostContext(thread, input, "thread.command");
          if (!ctx.ok) return ctx.outcome;
          try {
            const data = await pairings.performThreadOp(userId === undefined ? null : { userId }, ctx.thread.environmentId, {
              operation: "thread.command",
              threadId: ctx.thread.threadId,
              command: input.command,
              args: input.args,
              signal,
            });
            return { result: data };
          } catch (error) {
            if (error?.code && error?.message) {
              return sanitizeError(error.code, error.message, error.details ?? {});
            }
            return sanitizeError("backend_failed", "Failed to execute thread command on the paired server.");
          }
        },

        async "connection.call"({ userId, pluginId, target, input, signal, deadlineAt }) {
          const begun = callerContext?.begun;
          const check = await connections.authorize(pluginId, input, begun);
          if (!check.ok) return check.outcome;
          const { authorization } = check;
          // For an Agent's invocation the Controller sends signed calls alone. This one was signed a moment ago.
          if (target.kind === "agent" && !authorization.signed) {
            return { error: interruptedError("access_revoked", { kind: "server", environmentId: target.environmentId }, `External connection \`${authorization.connection}\` was changed during the call.`) };
          }
          return executeConnectionCall(authorization, { signal, deadlineAt, ...(authorization.signed && { signed: signedFor(authorization, { userId, pluginId, begun }) }) });
        },

        async "plugin.invoke"({ userId, pluginId, thread, input, signal, deadlineAt }) {
          if (typeof invokeNested !== "function") {
            return sanitizeError("backend_failed", "Nested plugin invocation is not configured.");
          }
          if (depth >= maxNestingDepth) {
            return sanitizeError("backend_failed", "Maximum nested plugin.invoke depth exceeded.");
          }
          if (!input.target || typeof input.target !== "object") {
            return sanitizeError("invalid_input", "Nested plugin.invoke requires a target.", { reason: "missing_target" });
          }
          const now = Date.now();
          let nestedDeadlineAt = deadlineAt;
          if (input.deadlineMs !== undefined) {
            if (typeof input.deadlineMs !== "number" || !Number.isFinite(input.deadlineMs) || input.deadlineMs <= 0) {
              return sanitizeError("invalid_input", "Nested deadlineMs must be a positive number.", { reason: "malformed_request" });
            }
            // Never allow a nested call to extend the parent invocation's remaining deadline.
            nestedDeadlineAt = Math.min(deadlineAt, now + input.deadlineMs);
          }
          if (nestedDeadlineAt <= now) {
            return sanitizeError("timeout", "The invocation deadline has passed.");
          }
          if (signal?.aborted) {
            return sanitizeError("cancelled", "The parent invocation was cancelled.");
          }

          // Enforce strict thread-context confinement when a parent thread context is active.
          if (thread) {
            if (input.thread !== undefined) {
              if (
                typeof input.thread !== "object" ||
                input.thread === null ||
                input.thread.environmentId !== thread.environmentId ||
                input.thread.threadId !== thread.threadId
              ) {
                return sanitizeError("invalid_input", "Nested call thread differs from the verified thread context.", { reason: "target_conflict" });
              }
            }
            if (input.target.kind === "server" && input.target.environmentId !== thread.environmentId) {
              return sanitizeError("invalid_input", "Nested call target server differs from the verified thread's server.", { reason: "target_conflict" });
            }
          }

          const nestedOutcome = await invokeNested({
            parentPluginId: pluginId,
            parentUserId: userId,
            callerContext,
            parentThread: thread,
            operation: input.operation,
            target: input.target,
            input: Object.hasOwn(input, "input") ? input.input : {},
            ...(input.thread !== undefined ? { requestedThread: input.thread } : {}),
            deadlineAt: nestedDeadlineAt,
            signal,
            depth: depth + 1,
          });
          if (nestedOutcome.outcome === "result") {
            return { result: nestedOutcome.result.result };
          }
          return { error: nestedOutcome.error };
        },
      };
    },

    executeConnectionCall,
  };
}
