// Local Codex stdio MCP adapter.
//
// Runs beside a coding agent (such as Codex) on its T3 Code server's host and speaks MCP
// JSON-RPC 2.0 over newline-delimited stdin/stdout.
//
// Security invariants:
// - Reads `T3CODE_THREAD_ID` from its process environment (never from model arguments).
// - Keeps registration (`kadapter_`) and thread-session (`kthread_`) credentials inside the
//   keychain store, never in model inputs or logs.
// - Discovers ONLY usable approved tools via `GET /api/v1/operations` (Controller-filtered);
//   never reads `/api/v1/availability` or `/api/v1/assignment`.
// - Invokes approved tools via `POST /api/v1/calls` with `target` strictly from the manifest's
//   `tool.target` declaration (`controller` or `thread-server`) and never from model arguments,
//   preserving exact Controller error semantics (such as `grant_missing` or `not_assigned`) even
//   when an approved tool has just been filtered out of discovery.
// - Routes MCP `notifications/cancelled` to the matching in-flight call on both the local HTTP
//   request and `POST /api/v1/calls/{callId}/cancel` so the worker terminates immediately.
// - Refuses to reuse a cached session if `T3CODE_THREAD_ID` does not match the session's bound
//   thread (e.g., after switching the visible thread).
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

import { API_VERSION, API_VERSION_HEADER } from "@wyrd-company/kiroshi-service-contract";

import { formatMcpToolName, MCP_PROTOCOL_VERSION, toMcpToolDescriptor } from "../extensions/mcp.mjs";

const ADAPTER_TOKEN_KEY = (adapterId) => `adapter:${adapterId}`;
const SESSION_KEY = (adapterId, threadId) => `session:${adapterId}:${threadId}`;

/**
 * Creates a local stdio MCP adapter bound to one Controller origin, adapter registration,
 * keychain store, and thread ID (`env.T3CODE_THREAD_ID`).
 */
export function createCodexStdioAdapter({
  controllerOrigin,
  adapterId,
  keychain,
  threadId = process.env.T3CODE_THREAD_ID ?? "",
  fetchImpl = globalThis.fetch,
  log = () => {},
}) {
  if (typeof controllerOrigin !== "string" || !URL.parse(controllerOrigin)) {
    throw new Error("createCodexStdioAdapter requires a valid controllerOrigin URL.");
  }
  if (!keychain) {
    throw new Error("createCodexStdioAdapter requires a keychain store.");
  }

  const apiBase = new URL("/api/", controllerOrigin);
  let activeSession = null; // { sessionId, token, thread, tools, toolMappings?, expiresAt, approvedExpiresAt }
  let cachedOperations = [];
  // Remembers manifest `{ operation, target }` mappings for approved tools discovered or claimed
  // in this session so `tools/call` still dispatches to the Controller when a grant is revoked or
  // target becomes unavailable, preserving exact Controller error semantics.
  const knownApprovedOps = new Map(); // mcpToolName -> { operation, target }
  // Active in-flight `tools/call` invocations keyed by String(rpc.id) for `notifications/cancelled`.
  const activeCalls = new Map(); // reqKey -> { abortController, callId, token }

  const indexSessionMappings = (sessionRecord) => {
    for (const mapping of sessionRecord?.toolMappings ?? []) {
      if (mapping?.pluginId && mapping?.tool && mapping?.operation && mapping?.target) {
        knownApprovedOps.set(formatMcpToolName(mapping.pluginId, mapping.tool), {
          operation: mapping.operation,
          target: mapping.target,
        });
      }
    }
  };

  const apiRequest = async (path, { method = "GET", token, body, contract = false, signal } = {}) => {
    const response = await fetchImpl(new URL(path, apiBase), {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(contract ? { [API_VERSION_HEADER]: API_VERSION } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(signal ? { signal } : {}),
    });
    return {
      status: response.status,
      body: await response.json().catch(() => null),
    };
  };

  /** Stores the registration credential (`kadapter_`) in the keychain. */
  async function saveRegistrationToken(token) {
    await keychain.set(ADAPTER_TOKEN_KEY(adapterId), token);
  }

  /** Stores an approved thread session record in the keychain scoped strictly to `(adapterId, threadId)`. */
  async function saveSession(sessionRecord) {
    if (threadId && sessionRecord?.thread?.threadId !== threadId) {
      throw new Error(`Refusing to bind session for thread ${sessionRecord?.thread?.threadId} to adapter thread ${threadId}.`);
    }
    activeSession = sessionRecord;
    indexSessionMappings(sessionRecord);
    await keychain.set(SESSION_KEY(adapterId, sessionRecord.thread.threadId), JSON.stringify(sessionRecord));
  }

  /** Loads an existing approved thread session for this exact `threadId` from the keychain (for resume). */
  async function loadSession(expectedThreadId = threadId) {
    if (!expectedThreadId) return null;
    const raw = await keychain.get(SESSION_KEY(adapterId, expectedThreadId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.thread?.threadId !== expectedThreadId) {
      return null;
    }
    activeSession = parsed;
    indexSessionMappings(parsed);
    return parsed;
  }

  /** Clears the cached session for the current thread from memory and keychain. */
  async function clearSession(targetThreadId = threadId) {
    activeSession = null;
    cachedOperations = [];
    knownApprovedOps.clear();
    if (targetThreadId) {
      await keychain.delete(SESSION_KEY(adapterId, targetThreadId));
    }
  }

  /** Returns the active session only if it matches the adapter's current `threadId`. */
  async function requireBoundSession() {
    if (!threadId) {
      return {
        ok: false,
        error: {
          code: "denied",
          reason: "thread_context_required",
          message: "No T3CODE_THREAD_ID is present for this adapter.",
        },
      };
    }
    if (!activeSession || activeSession.thread?.threadId !== threadId) {
      await loadSession(threadId);
    }
    if (!activeSession || activeSession.thread?.threadId !== threadId) {
      return {
        ok: false,
        error: {
          code: "unauthenticated",
          reason: "missing",
          message: "No approved thread session exists for this thread; request fresh user approval.",
        },
      };
    }
    return { ok: true, session: activeSession };
  }

  /** Requests user approval for a thread session using the keychain's registration credential (`kadapter_`). */
  async function requestApproval({ tools = [], ttlMs, environmentId } = {}) {
    if (!threadId) {
      throw new Error("T3CODE_THREAD_ID is required to request a thread session.");
    }
    const regToken = await keychain.get(ADAPTER_TOKEN_KEY(adapterId));
    if (!regToken) {
      throw new Error("No adapter registration credential found in keychain.");
    }
    return apiRequest("thread-sessions/requests", {
      method: "POST",
      token: regToken,
      body: {
        threadId,
        tools,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        ...(environmentId !== undefined ? { environmentId } : {}),
      },
    });
  }

  /** Claims an approved thread session once using the registration credential and stores it in keychain. */
  async function claimApproval(requestId) {
    const regToken = await keychain.get(ADAPTER_TOKEN_KEY(adapterId));
    if (!regToken) {
      throw new Error("No adapter registration credential found in keychain.");
    }
    const res = await apiRequest(`thread-sessions/requests/${encodeURIComponent(requestId)}/claim`, {
      method: "POST",
      token: regToken,
    });
    if (res.status === 200 && res.body?.status === "approved" && res.body?.token) {
      await saveSession({
        sessionId: res.body.sessionId,
        token: res.body.token,
        userId: res.body.userId,
        thread: res.body.thread,
        tools: res.body.tools,
        ...(Array.isArray(res.body.toolMappings) ? { toolMappings: res.body.toolMappings } : {}),
        expiresAt: res.body.expiresAt,
        approvedExpiresAt: res.body.approvedExpiresAt,
      });
    }
    return res;
  }

  /**
   * Fresh-keychain approval helper used by the CLI (`kiroshi-service mcp-adapter`): loads any
   * existing session for `T3CODE_THREAD_ID`, or initiates an approval request using the stored
   * `kadapter_` registration credential and polls until approved, denied, expired or timed out.
   */
  async function ensureApprovedSession({
    tools = [],
    ttlMs,
    pollIntervalMs = 200,
    timeoutMs = 120_000,
    onPending = null,
  } = {}) {
    const existing = await loadSession();
    if (existing) {
      return { status: "resumed", session: existing };
    }
    const reqRes = await requestApproval({ tools, ttlMs });
    if (reqRes.status !== 201 || !reqRes.body?.requestId) {
      return { status: "error", response: reqRes };
    }
    const request = reqRes.body;
    onPending?.(request);

    const deadline = Date.now() + Math.max(100, timeoutMs);
    while (Date.now() <= deadline) {
      const claimRes = await claimApproval(request.requestId);
      if (claimRes.status === 200 && claimRes.body?.status === "approved") {
        return { status: "approved", request, session: activeSession };
      }
      if (claimRes.status === 200 && (claimRes.body?.status === "denied" || claimRes.body?.status === "expired")) {
        return { status: claimRes.body.status, request };
      }
      if (claimRes.status !== 200) {
        return { status: "error", request, response: claimRes };
      }
      await new Promise((done) => setTimeout(done, Math.max(20, pollIntervalMs)));
    }
    return { status: "timeout", request };
  }

  /** Renews the current still-valid `kthread_` session without extending `approvedExpiresAt`. */
  async function renewSession({ ttlMs, thread, tools } = {}) {
    const bound = await requireBoundSession();
    if (!bound.ok) return { status: 401, body: { error: bound.error } };
    const res = await apiRequest("thread-sessions/renew", {
      method: "POST",
      token: bound.session.token,
      body: {
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        ...(thread !== undefined ? { thread } : {}),
        ...(tools !== undefined ? { tools } : {}),
      },
    });
    if (res.status === 200 && res.body?.token) {
      const existingMappings = bound.session.toolMappings;
      await saveSession({
        sessionId: res.body.sessionId,
        token: res.body.token,
        userId: res.body.userId,
        thread: res.body.thread,
        tools: res.body.tools,
        ...(Array.isArray(res.body.toolMappings)
          ? { toolMappings: res.body.toolMappings }
          : Array.isArray(existingMappings)
            ? { toolMappings: existingMappings }
            : {}),
        expiresAt: res.body.expiresAt,
        approvedExpiresAt: res.body.approvedExpiresAt,
      });
    }
    return res;
  }

  /**
   * Discovers usable approved tools strictly via `GET /api/v1/operations`.
   * Never reads `/api/v1/availability` or `/api/v1/assignment`.
   */
  async function discoverTools({ signal } = {}) {
    const bound = await requireBoundSession();
    if (!bound.ok) return { ok: false, error: bound.error };
    const res = await apiRequest("v1/operations", {
      method: "GET",
      token: bound.session.token,
      contract: true,
      ...(signal ? { signal } : {}),
    });
    if (res.status !== 200) {
      return { ok: false, error: res.body?.error ?? { code: "unauthenticated", reason: "invalid", message: "Could not list tools." } };
    }
    cachedOperations = (res.body?.operations ?? []).filter((op) => op.tool !== undefined);
    for (const op of cachedOperations) {
      knownApprovedOps.set(formatMcpToolName(op.pluginId, op.tool.name), {
        operation: op.name,
        target: op.tool.target,
      });
    }
    return { ok: true, operations: cachedOperations };
  }

  /** Cancels an active in-flight stdio `tools/call` matching `requestId` on both client and Controller. */
  async function cancelRequest(requestId) {
    const reqKey = String(requestId);
    const active = activeCalls.get(reqKey);
    if (!active) return false;
    active.abortController.abort();
    if (active.callId && active.token) {
      try {
        await apiRequest(`v1/calls/${encodeURIComponent(active.callId)}/cancel`, {
          method: "POST",
          token: active.token,
          contract: true,
          body: {},
        });
      } catch {}
    }
    return true;
  }

  /** Handles one MCP JSON-RPC 2.0 request object and returns the JSON-RPC response (or null for notifications). */
  async function handleMessage(rpc) {
    if (typeof rpc !== "object" || rpc === null || Array.isArray(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." } };
    }
    if (!Object.hasOwn(rpc, "id")) {
      if (rpc.method === "notifications/cancelled" && rpc.params && Object.hasOwn(rpc.params, "requestId")) {
        await cancelRequest(rpc.params.requestId);
      }
      return null;
    }
    const id = rpc.id;

    if (rpc.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "kiroshi-codex-stdio-adapter", version: "1.0.0" },
        },
      };
    }

    if (rpc.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (rpc.method === "tools/list") {
      const discovered = await discoverTools();
      if (!discovered.ok) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32001, message: discovered.error.message, data: { error: discovered.error } },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: discovered.operations.map(toMcpToolDescriptor) },
      };
    }

    if (rpc.method === "tools/call") {
      const params = rpc.params;
      if (typeof params !== "object" || params === null || Array.isArray(params) || typeof params.name !== "string") {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "tools/call requires params.name as a string." } };
      }

      // Register the request ID synchronously BEFORE the first `await` so an immediate
      // `notifications/cancelled` arriving before discovery completes prevents dispatch.
      const callAbort = new AbortController();
      const reqKey = String(id);
      const activeEntry = { abortController: callAbort, callId: null, token: null };
      activeCalls.set(reqKey, activeEntry);

      const cancelledReply = () => {
        const err = { code: "cancelled", message: "The tool call was cancelled." };
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: err }) }],
            structuredContent: { error: err },
            isError: true,
          },
        };
      };

      try {
        const bound = await requireBoundSession();
        if (callAbort.signal.aborted) return cancelledReply();
        if (!bound.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ error: bound.error }) }],
              structuredContent: { error: bound.error },
              isError: true,
            },
          };
        }

        // Refresh usable approved tools via `GET /api/v1/operations`. If an approved tool was
        // filtered out because a grant was revoked, the plugin was disabled, or its target became
        // unavailable, fall back to its remembered `(operation, target)` mapping and forward to
        // `POST /api/v1/calls` so the Controller's unified dispatcher supplies the exact error
        // (`grant_missing`, `plugin_disabled`, `not_assigned`, etc.) matching HTTP/MCP/jobs.
        let discovered;
        try {
          discovered = await discoverTools({ signal: callAbort.signal });
        } catch {
          if (callAbort.signal.aborted) return cancelledReply();
          const err = { code: "backend_failed", message: "Controller could not be reached for tool discovery." };
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ error: err }) }],
              structuredContent: { error: err },
              isError: true,
            },
          };
        }
        if (callAbort.signal.aborted) return cancelledReply();
        if (!discovered.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ error: discovered.error }) }],
              structuredContent: { error: discovered.error },
              isError: true,
            },
          };
        }

        const freshOp = discovered.operations.find((candidate) => formatMcpToolName(candidate.pluginId, candidate.tool.name) === params.name);
        const dispatchSpec = freshOp
          ? { operation: freshOp.name, target: freshOp.tool.target }
          : knownApprovedOps.get(params.name) ?? null;

        if (!dispatchSpec) {
          const err = {
            code: "denied",
            reason: "tool_not_approved",
            message: "This tool is not approved for this thread session.",
          };
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ error: err }) }],
              structuredContent: { error: err },
              isError: true,
            },
          };
        }

        const args = params.arguments === undefined ? {} : params.arguments;
        const callId = `codex-${randomUUID()}`;
        activeEntry.callId = callId;
        activeEntry.token = bound.session.token;
        if (callAbort.signal.aborted) return cancelledReply();

        let callRes;
        try {
          // Target comes strictly from `dispatchSpec.target` (`controller` or `thread-server`), never
          // from model arguments; thread context comes strictly from the `kthread_` bearer credential.
          callRes = await apiRequest("v1/calls", {
            method: "POST",
            token: bound.session.token,
            contract: true,
            signal: callAbort.signal,
            body: {
              callId,
              operation: dispatchSpec.operation,
              target: { kind: dispatchSpec.target },
              input: args,
            },
          });
        } catch {
          if (callAbort.signal.aborted) return cancelledReply();
          const err = { code: "backend_failed", message: "Controller could not be reached for this tool call." };
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ error: err }) }],
              structuredContent: { error: err },
              isError: true,
            },
          };
        }

        if (callAbort.signal.aborted) return cancelledReply();
        if (callRes.status === 200) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(callRes.body.result) }],
              structuredContent: callRes.body,
              isError: false,
            },
          };
        }
        const err = callRes.body?.error ?? { code: "backend_failed", message: "Controller rejected the tool call." };
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: err }) }],
            structuredContent: { error: err },
            isError: true,
          },
        };
      } finally {
        activeCalls.delete(reqKey);
      }
    }

    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported MCP method: ${rpc.method}` } };
  }

  /** Attaches newline-delimited JSON-RPC 2.0 MCP stdio transport to `input` and `output` streams. */
  function attachStdio(input = process.stdin, output = process.stdout) {
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
        return;
      }
      void handleMessage(parsed)
        .then((reply) => {
          if (reply !== null) output.write(`${JSON.stringify(reply)}\n`);
        })
        .catch((error) => {
          log("adapter-error", { message: error.message });
          output.write(`${JSON.stringify({ jsonrpc: "2.0", id: parsed?.id ?? null, error: { code: -32603, message: "Internal adapter error." } })}\n`);
        });
    });
    return {
      close: () => rl.close(),
    };
  }

  return {
    adapterId,
    getThreadId: () => threadId,
    /** Updates the current visible thread ID (e.g., if a coding agent switches threads). */
    setThreadId(nextThreadId) {
      threadId = nextThreadId;
      if (activeSession && activeSession.thread?.threadId !== nextThreadId) {
        activeSession = null;
        cachedOperations = [];
        knownApprovedOps.clear();
      }
    },
    getSession: () => activeSession,
    saveRegistrationToken,
    saveSession,
    loadSession,
    clearSession,
    requestApproval,
    claimApproval,
    ensureApprovedSession,
    renewSession,
    discoverTools,
    cancelRequest,
    handleMessage,
    attachStdio,
  };
}
