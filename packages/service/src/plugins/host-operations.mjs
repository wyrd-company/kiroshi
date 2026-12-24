// Controller host-operation handlers for Kiroshi plugins:
// - `config.read`: the caller's resolved settings for the calling plugin alone, always read on the
//   Controller from the invocation's own user, plugin and base revision.
// - `state.read` / `state.write`: durable per-(userId, pluginId) state kept on the Controller.
// - `shared.list` / `shared.read` / `shared.write` / `shared.delete`: data every user of the calling
//   plugin shares, kept on the Controller. The caller's name is recorded here, never by the plugin.
// - `thread.read` / `thread.command`: verified thread-context enforcement and execution via the
//   pairing holder (never trusting caller- or plugin-supplied environmentId/threadId/userId).
// - `connection.call`: owner-configured external service connections with destination policy
//   enforcement, allowed-action checks, in-service credentials, and caller-safe error sanitization.
// - `plugin.invoke`: delegated nested calls preserving original caller, thread context, grants,
//   shared remaining deadline, and nesting depth limits with zero privilege escalation.
import { join } from "node:path";

import { readRecord, writeRecord } from "../extensions/store.mjs";
import { createSafeFetch, DestinationError } from "../extensions/transport.mjs";
import { createSharedStore } from "./shared-store.mjs";

export const PLUGIN_STATE_FILE = "plugin-state.json";
export const CONNECTIONS_FILE = "connections.json";
const MAX_STATE_VALUE_BYTES = 64 * 1024;
const MAX_NESTING_DEPTH = 8;
const CONNECTION_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export class HostOperationConfigError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "HostOperationConfigError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Creates the Controller's durable plugin state store, external connection registry, and unified
 * host-operation executor.
 */
export function createHostOperations({
  dir,
  pairings,
  pairingPolicy = null,
  connectionExecutor = null,
  readSettings = null,
  userName = () => null,
  clock = Date.now,
  maxNestingDepth = MAX_NESTING_DEPTH,
  log = () => {},
}) {
  const stateFile = join(dir, PLUGIN_STATE_FILE);
  const connectionsFile = join(dir, CONNECTIONS_FILE);

  const sharedStore = createSharedStore({ dir, clock });
  const stateStore = readRecord(stateFile, { users: {} });
  if (!stateStore.users || typeof stateStore.users !== "object" || Array.isArray(stateStore.users)) {
    stateStore.users = {};
  }
  const connectionStore = readRecord(connectionsFile, { connections: {} });
  if (!connectionStore.connections || typeof connectionStore.connections !== "object" || Array.isArray(connectionStore.connections)) {
    connectionStore.connections = {};
  }

  const saveState = () => writeRecord(stateFile, stateStore);
  const saveConnections = () => writeRecord(connectionsFile, connectionStore);
  const safeFetch = pairingPolicy ? createSafeFetch(pairingPolicy, { defaultTimeoutMs: 10_000 }) : null;

  const sanitizeError = (code, message, extra = {}) => ({
    error: {
      code,
      message,
      ...extra,
    },
  });

  /** A shared entry as a plugin sees it: who changed it by name only, never by account or email. */
  const sharedEntry = (entry) => {
    if (entry === null) return null;
    const { userId, ...rest } = entry;
    return { ...rest, updatedBy: { name: userName(userId) } };
  };

  /**
   * Validates destination URL against `pairingPolicy` when present.
   */
  const checkDestination = (url) => {
    const parsed = URL.parse(String(url ?? ""));
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      throw new HostOperationConfigError(400, "invalid_input", "Connection destination must be a valid http or https URL without embedded credentials.", { reason: "malformed_request" });
    }
    if (pairingPolicy) {
      try {
        pairingPolicy.authorizeUrl(parsed.href);
      } catch (error) {
        if (error instanceof DestinationError) {
          throw new HostOperationConfigError(403, "denied", error.message, { reason: error.reason });
        }
        throw error;
      }
    }
    return parsed.href;
  };

  /**
   * Authorizes a `connection.call` request and returns its one-shot execution authorization
   * (containing destination URL, action, payload, and credentials) or a caller-safe error.
   */
  const authorizeConnectionCall = (input) => {
    const conn = connectionStore.connections[input.connection];
    if (!conn) {
      return { ok: false, outcome: sanitizeError("denied", `External connection \`${input.connection}\` is not configured.`, { reason: "grant_missing" }) };
    }
    if (!Array.isArray(conn.allowedActions) || !conn.allowedActions.includes(input.action)) {
      return { ok: false, outcome: sanitizeError("denied", `Action \`${input.action}\` is not allowed on connection \`${input.connection}\`.`, { reason: "grant_missing" }) };
    }
    try {
      checkDestination(conn.url);
    } catch {
      return { ok: false, outcome: sanitizeError("denied", `Destination for connection \`${input.connection}\` is not permitted by service policy.`, { reason: "grant_missing" }) };
    }
    return {
      ok: true,
      authorization: {
        kind: "connection.call",
        connection: conn.name,
        url: conn.url,
        action: input.action,
        payload: input.payload ?? null,
        headers: { ...(conn.headers ?? {}) },
        ...(conn.bearerToken ? { bearerToken: conn.bearerToken } : {}),
      },
    };
  };

  /**
   * Executes one authorized `connection.call` without ever exposing credentials or raw errors.
   */
  async function executeConnectionCall(authorization, { signal, deadlineAt }) {
    if (signal?.aborted) return sanitizeError("cancelled", "The connection call was cancelled.");
    const remainingMs = deadlineAt !== undefined ? deadlineAt - Date.now() : 10_000;
    if (remainingMs <= 0) return sanitizeError("timeout", "The invocation deadline has passed.");

    const timeoutSignal = AbortSignal.timeout(Math.max(1, remainingMs));
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const reqHeaders = { "content-type": "application/json", ...(authorization.headers ?? {}) };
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
        body: JSON.stringify({ action: authorization.action, payload: authorization.payload }),
        redirect: "error",
        signal: combinedSignal,
      });
      if (!response.ok) {
        return sanitizeError("backend_failed", `External connection \`${authorization.connection}\` answered with status ${response.status}.`);
      }
      const data = await response.json().catch(() => null);
      return { result: data };
    } catch {
      if (signal?.aborted) return sanitizeError("cancelled", "The connection call was cancelled.");
      if (timeoutSignal.aborted) return sanitizeError("timeout", "The invocation deadline has passed.");
      // Never leak raw exception messages, stack traces, or credentials from upstream failures.
      return sanitizeError("backend_failed", `External connection \`${authorization.connection}\` failed to answer.`);
    }
  }

  /**
   * Validates thread-context constraints for `thread.read` and `thread.command` so a plugin can
   * never substitute another server or thread ID.
   */
  function validateThreadHostContext(thread, input) {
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
    return { ok: true, thread };
  }

  return {
    /** Registers or replaces a named external connection (owner-only). Credentials stay private on disk. */
    registerConnection(actor, { name, url, allowedActions, bearerToken, headers = {} } = {}) {
      if (!actor || actor.owner !== true) {
        throw new HostOperationConfigError(403, "denied", "Only a service owner can configure external connections.", { reason: "not_owner" });
      }
      if (typeof name !== "string" || !CONNECTION_NAME_PATTERN.test(name)) {
        throw new HostOperationConfigError(400, "invalid_input", "Connection `name` must be lowercase alphanumeric with . _ - (1..64 chars).", { reason: "malformed_request" });
      }
      const normalizedUrl = checkDestination(url);
      if (!Array.isArray(allowedActions) || allowedActions.length === 0 || allowedActions.some((a) => typeof a !== "string" || a.length === 0 || a.length > 128)) {
        throw new HostOperationConfigError(400, "invalid_input", "Provide a non-empty list of allowed action names.", { reason: "malformed_request" });
      }
      if (bearerToken !== undefined && typeof bearerToken !== "string") {
        throw new HostOperationConfigError(400, "invalid_input", "bearerToken must be a string when provided.", { reason: "malformed_request" });
      }
      const safeHeaders = {};
      if (headers && typeof headers === "object" && !Array.isArray(headers)) {
        for (const [k, v] of Object.entries(headers)) {
          if (typeof v === "string") safeHeaders[k] = v;
        }
      }
      connectionStore.connections[name] = {
        name,
        url: normalizedUrl,
        allowedActions: [...new Set(allowedActions)],
        ...(bearerToken !== undefined ? { bearerToken } : {}),
        headers: safeHeaders,
      };
      saveConnections();
      log("connection-configured", { owner: actor.userId, name, url: normalizedUrl, actions: connectionStore.connections[name].allowedActions.length });
      return {
        name,
        url: normalizedUrl,
        allowedActions: [...connectionStore.connections[name].allowedActions],
        hasCredentials: Boolean(bearerToken || Object.keys(safeHeaders).length > 0),
      };
    },

    /** Lists configured connections WITHOUT credentials or secret headers. */
    listConnections() {
      return Object.values(connectionStore.connections)
        .map((conn) => ({
          name: conn.name,
          url: conn.url,
          allowedActions: [...conn.allowedActions],
          hasCredentials: Boolean(conn.bearerToken || Object.keys(conn.headers ?? {}).length > 0),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    /** Removes a configured connection (owner-only). */
    removeConnection(actor, name) {
      if (!actor || actor.owner !== true) {
        throw new HostOperationConfigError(403, "denied", "Only a service owner can remove external connections.", { reason: "not_owner" });
      }
      if (!Object.hasOwn(connectionStore.connections, name)) {
        throw new HostOperationConfigError(404, "refused", `External connection \`${name}\` does not exist.`, { reason: "unknown_plugin", names: [name] });
      }
      delete connectionStore.connections[name];
      saveConnections();
      return { removed: name };
    },

    /**
     * Authorizes a host operation that an Agent will perform locally (`thread.read`, `thread.command`,
     * or `connection.call`). Returns `{ perform: true, authorization }` when the Agent should execute
     * it via `host_perform`, `{ perform: false, outcome }` when it failed authorization/validation or
     * should be answered directly by the Controller.
     */
    authorizeForAgent({ operation, input, userId, target, thread }) {
      if (operation === "thread.read" || operation === "thread.command") {
        const ctx = validateThreadHostContext(thread, input);
        if (!ctx.ok) return { perform: false, outcome: ctx.outcome };
        if (target.kind !== "agent" || target.environmentId !== ctx.thread.environmentId) {
          return {
            perform: false,
            outcome: sanitizeError("invalid_input", "The thread context does not match the target Agent's server.", { reason: "target_conflict" }),
          };
        }
        const pairing = pairings.findForUser?.({ userId }, ctx.thread.environmentId);
        if (!pairing || (pairing.holder ?? "controller") !== target.agentId) {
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
            pairingId: pairing.pairingId,
            environmentId: ctx.thread.environmentId,
            threadId: ctx.thread.threadId,
            ...(operation === "thread.command" ? { command: input.command, ...(input.args !== undefined ? { args: input.args } : {}) } : {}),
          },
        };
      }
      if (operation === "connection.call") {
        const check = authorizeConnectionCall(input);
        if (!check.ok) return { perform: false, outcome: check.outcome };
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
        // `userId`, `pluginId` and the base revision come from the authorized invocation, never the worker.
        async "config.read"({ userId, pluginId }) {
          if (typeof readSettings !== "function") return sanitizeError("backend_failed", "Plugin configuration is not available.");
          return { result: readSettings({ userId, pluginId, baseRevision: callerContext?.baseRevision }) };
        },

        async "state.read"({ userId, pluginId, input }) {
          const userBucket = stateStore.users[userId];
          const pluginBucket = userBucket?.[pluginId];
          const exists = Boolean(pluginBucket && Object.hasOwn(pluginBucket, input.key));
          return { result: { key: input.key, exists, value: exists ? pluginBucket[input.key] : null } };
        },

        async "state.write"({ userId, pluginId, input }) {
          let serialized;
          try {
            serialized = JSON.stringify(input.value);
          } catch {
            return sanitizeError("invalid_input", "State value must be JSON-serializable.", { reason: "malformed_request" });
          }
          if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > MAX_STATE_VALUE_BYTES) {
            return sanitizeError("invalid_input", "State value exceeds the maximum allowed size.", { reason: "malformed_request" });
          }
          const userBucket = stateStore.users[userId] ?? {};
          const pluginBucket = userBucket[pluginId] ?? {};
          pluginBucket[input.key] = JSON.parse(serialized);
          userBucket[pluginId] = pluginBucket;
          stateStore.users[userId] = userBucket;
          saveState();
          return { result: { key: input.key, written: true } };
        },

        async "shared.list"({ pluginId, input }) {
          const { entries, next } = sharedStore.list(pluginId, input);
          return { result: { entries: entries.map(sharedEntry), next } };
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
          return { result: outcome === "written" ? { written: true, entry: sharedEntry(entry) } : { written: false, current: sharedEntry(current) } };
        },

        async "shared.delete"({ pluginId, input }) {
          const { outcome, current } = sharedStore.delete(pluginId, input);
          return { result: outcome === "deleted" ? { deleted: true } : { deleted: false, current: sharedEntry(current) } };
        },

        async "thread.read"({ userId, thread, input, signal }) {
          const ctx = validateThreadHostContext(thread, input);
          if (!ctx.ok) return ctx.outcome;
          try {
            const data = await pairings.performThreadOp({ userId }, ctx.thread.environmentId, {
              operation: "thread.read",
              threadId: ctx.thread.threadId,
              signal,
            });
            return { result: data };
          } catch (error) {
            if (error?.code && error?.message) {
              return sanitizeError(error.code, error.message, error.details ?? {});
            }
            return sanitizeError("backend_failed", "Failed to read thread state from the paired server.");
          }
        },

        async "thread.command"({ userId, thread, input, signal }) {
          const ctx = validateThreadHostContext(thread, input);
          if (!ctx.ok) return ctx.outcome;
          try {
            const data = await pairings.performThreadOp({ userId }, ctx.thread.environmentId, {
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

        async "connection.call"({ input, signal, deadlineAt }) {
          const check = authorizeConnectionCall(input);
          if (!check.ok) return check.outcome;
          return executeConnectionCall(check.authorization, { signal, deadlineAt });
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
