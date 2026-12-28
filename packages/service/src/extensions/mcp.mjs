// Controller-hosted MCP (Model Context Protocol) JSON-RPC 2.0 Streamable HTTP endpoint (`/mcp`).
//
// Exposes ONLY explicitly registered plugin tools (`operation.tool`) through the Controller's
// unified authenticated operation dispatcher, preserving identical authorization, placement,
// schema validation, interruption and error semantics as `POST /api/v1/calls`:
// - Context-free user sessions (`kiroshi_`) discover and invoke only usable context-free tools
//   (`thread: "none"`, `tool.target: "controller"`), never thread-bound tools.
// - Approved thread sessions (`kthread_`) discover and invoke only their usable approved tools
//   (Controller-filtered; never reading general availability or assignment data), with target
//   and thread context derived strictly from the verified session and never from model input.
import { randomUUID } from "node:crypto";

import {
  API_VERSION,
  hasHostOperationAccess,
  visibleMcpTools,
} from "@wyrd-company/kiroshi-service-contract";

import { DESKTOP_APP_ORIGIN } from "../origin.mjs";
import { allowedCaller } from "./api.mjs";

export const MCP_PATH = "/mcp";
export const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_BODY = 64 * 1024;
const TOOL_SEPARATOR = "__";

/** Deterministic, collision-free MCP tool name for a registered `(pluginId, toolName)` pair. */
export function formatMcpToolName(pluginId, toolName) {
  return `${pluginId}${TOOL_SEPARATOR}${toolName}`;
}

/** Parses an MCP tool name back to `{ pluginId, toolName }`, or null when invalid. */
export function parseMcpToolName(name) {
  if (typeof name !== "string") return null;
  const idx = name.indexOf(TOOL_SEPARATOR);
  if (idx <= 0 || idx === name.length - TOOL_SEPARATOR.length) return null;
  if (name.indexOf(TOOL_SEPARATOR, idx + TOOL_SEPARATOR.length) !== -1) return null;
  return {
    pluginId: name.slice(0, idx),
    toolName: name.slice(idx + TOOL_SEPARATOR.length),
  };
}

/** Converts a Kiroshi `OperationDescriptor` with an explicit `tool` into an MCP tool descriptor. */
export function toMcpToolDescriptor(operation) {
  if (!operation.input || typeof operation.input !== "object" || operation.input.type !== "object") {
    throw new Error(`MCP tool ${operation.name} must declare an object-root input schema (type: "object").`);
  }
  return {
    name: formatMcpToolName(operation.pluginId, operation.tool.name),
    description: `Kiroshi plugin tool ${operation.name} (target: ${operation.tool.target})`,
    inputSchema: operation.input,
    _meta: {
      kiroshi: {
        pluginId: operation.pluginId,
        tool: operation.tool.name,
        operation: operation.name,
        target: operation.tool.target,
        thread: operation.thread,
        version: operation.version,
      },
    },
  };
}

/**
 * Filters operations visible to a caller in the Controller by also enforcing startup validation,
 * active trust, and package-level `kiroshi.access.required` grants (matching dispatcher gates).
 */
export function filterUsableToolOperations({ plugins, model, callerModel, operations }) {
  if (!plugins.isStartupValidated()) return [];
  return operations.filter((operation) => {
    const installed = plugins.getInstalledPlugin(operation.pluginId);
    if (!installed || installed.version !== operation.version || installed.pinned.trust.revokedAt !== null) {
      return false;
    }
    const manifest = installed.pinned.manifest;
    if (!manifest.backend) return false;
    const required = [...new Set([...manifest.access.required, ...operation.access])];
    const granted = callerModel.grants[operation.pluginId] ?? [];
    return required.every((req) => hasHostOperationAccess(req, granted));
  });
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("The request body is too large."));
        request.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

const unauthenticatedError = (reason) => ({
  code: "unauthenticated",
  reason,
  message: {
    missing: "Sign in to Kiroshi first.",
    invalid: "This Kiroshi session is not valid. Sign in again.",
    expired: "This Kiroshi session expired. Sign in again.",
    revoked: "This Kiroshi session was signed out. Sign in again.",
    origin: "Requests from this page are not accepted.",
  }[reason],
});

/**
 * Creates the Controller's `/mcp` endpoint handler.
 */
export function createMcpEndpoint({ origin, accounts, pairings, agents, plugins, dispatcher, log = () => {} }) {
  // Per-caller in-flight MCP `tools/call` requests indexed by caller scope + JSON-RPC request ID,
  // so `notifications/cancelled` aborts ONLY that caller's own matching invocation.
  const activeCalls = new Map(); // callerScopeKey -> Map<string, { abortController, callId, caller }>

  const callerScopeKey = (verified) =>
    verified.kind === "thread-session" ? `thread-session:${verified.sessionId}` : `session:${verified.key}`;

  const sendJson = (response, status, body, cors, request) => {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...cors,
    });
    response.end(`${JSON.stringify(body)}\n`);
    if (request) log("mcp-request", { method: request.method, path: MCP_PATH, status });
  };

  const buildCallerModel = (verified) => {
    const userId = verified.user.userId;
    return {
      kind: verified.kind ?? "user",
      userId,
      ...(verified.sessionId ? { sessionId: verified.sessionId } : {}),
      authentication: "ok",
      enabled: dispatcher.getUserEnabled(userId, verified.baseRevision),
      grants: plugins.getUserGrantMap(userId),
      pairings: pairings.contractPairingsForUser(userId),
      ...(verified.thread ? { thread: verified.thread } : {}),
      ...(verified.tools ? { tools: verified.tools } : {}),
      baseRevision: verified.baseRevision,
    };
  };

  const findRegisteredTool = (toolMcpName) => {
    const parsed = parseMcpToolName(toolMcpName);
    if (!parsed) return null;
    const installed = plugins.getInstalledPlugin(parsed.pluginId);
    const ops = installed?.pinned?.manifest?.backend?.operations ?? [];
    const operation = ops.find((candidate) => candidate.tool?.name === parsed.toolName);
    if (!operation) return null;
    return { pluginId: parsed.pluginId, operation };
  };

  async function handleRpc(verified, rpc, request, signal) {
    if (typeof rpc !== "object" || rpc === null || Array.isArray(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
      return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." } } };
    }
    const isNotification = !Object.hasOwn(rpc, "id");
    const id = rpc.id ?? null;

    if (isNotification) {
      if (rpc.method === "notifications/cancelled" && rpc.params && Object.hasOwn(rpc.params, "requestId")) {
        const reqKey = String(rpc.params.requestId);
        const scope = callerScopeKey(verified);
        const entry = activeCalls.get(scope)?.get(reqKey);
        if (entry) {
          entry.abortController.abort();
          dispatcher.cancelCallerCall(entry.caller, entry.callId);
        }
      }
      return { status: 202, body: null };
    }

    if (rpc.method === "initialize") {
      const requested = typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : MCP_PROTOCOL_VERSION;
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requested || MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "kiroshi-mcp", version: "1.0.0" },
          },
        },
      };
    }

    if (rpc.method === "ping") {
      return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
    }

    if (rpc.method === "tools/list") {
      const model = agents.getControllerModel(verified.user.userId);
      const callerModel = buildCallerModel(verified);
      const candidateOps = visibleMcpTools(model, callerModel);
      const usableOps = filterUsableToolOperations({ plugins, model, callerModel, operations: candidateOps });
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            tools: usableOps.map(toMcpToolDescriptor),
          },
        },
      };
    }

    if (rpc.method === "tools/call") {
      const params = rpc.params;
      if (typeof params !== "object" || params === null || Array.isArray(params) || typeof params.name !== "string") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "tools/call requires params.name as a string." },
          },
        };
      }
      const args = params.arguments === undefined ? {} : params.arguments;
      const found = findRegisteredTool(params.name);
      if (!found) {
        const err = {
          code: "unknown_operation",
          message: "No explicitly registered MCP tool matches this name.",
        };
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ error: err }) }],
              structuredContent: { error: err },
              isError: true,
            },
          },
        };
      }

      const { operation } = found;
      // Target is ALWAYS derived from the operation's manifest `tool.target` declaration and the
      // verified session — never from model arguments.
      const caller = {
        kind: verified.kind ?? "user",
        // Coding agents connect here, so nothing that arrives is a person's own call, whatever session it has.
        origin: "agent",
        userId: verified.user.userId,
        sessionKey: verified.key,
        sessionExpiresAtMs: verified.expiresAtMs,
        ...(verified.sessionId ? { sessionId: verified.sessionId } : {}),
        ...(verified.thread ? { thread: verified.thread } : {}),
        ...(verified.tools ? { tools: verified.tools } : {}),
        baseRevision: verified.baseRevision,
      };

      const callId = `mcp-${randomUUID()}`;
      const callAbort = new AbortController();
      const scope = callerScopeKey(verified);
      const reqKey = String(id);
      let scopeMap = activeCalls.get(scope);
      if (!scopeMap) {
        scopeMap = new Map();
        activeCalls.set(scope, scopeMap);
      }
      scopeMap.set(reqKey, { abortController: callAbort, callId, caller });

      const combinedSignal = signal ? AbortSignal.any([signal, callAbort.signal]) : callAbort.signal;
      let outcome;
      try {
        outcome = await dispatcher.dispatchCall({
          caller,
          request: {
            callId,
            operation: operation.name,
            target: { kind: operation.tool.target },
            input: args,
          },
          apiVersion: API_VERSION,
          signal: combinedSignal,
        });
      } finally {
        scopeMap.delete(reqKey);
        if (scopeMap.size === 0) activeCalls.delete(scope);
      }

      if (outcome.outcome === "result") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(outcome.result.result) }],
              structuredContent: outcome.result,
              isError: false,
            },
          },
        };
      }

      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: outcome.error }) }],
            structuredContent: { error: outcome.error },
            isError: true,
          },
        },
      };
    }

    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unsupported MCP method: ${rpc.method}` },
      },
    };
  }

  return {
    handles: (pathname) => pathname === MCP_PATH,

    async handle(request, response) {
      const host = (request.headers.host ?? "").toLowerCase();
      if (host !== origin.host.toLowerCase()) {
        log("request-refused", { method: request.method, url: MCP_PATH, reason: `host ${request.headers.host ?? "(none)"}` });
        response.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(`host ${request.headers.host ?? "(none)"} is not ${origin.host}\n`);
        return;
      }
      if (!allowedCaller(request, origin)) {
        log("request-refused", { method: request.method, url: MCP_PATH, reason: `origin ${request.headers.origin}` });
        sendJson(response, 401, { error: unauthenticatedError("origin") }, {}, request);
        return;
      }
      const cors = { "Access-Control-Allow-Origin": request.headers.origin ?? DESKTOP_APP_ORIGIN, Vary: "Origin" };
      if (request.method === "OPTIONS") {
        const privateNetwork = request.headers["access-control-request-private-network"] === "true" ? { "Access-Control-Allow-Private-Network": "true" } : {};
        response
          .writeHead(204, {
            ...cors,
            ...privateNetwork,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
            "Access-Control-Max-Age": "600",
            "Cache-Control": "no-store",
          })
          .end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Allow: "POST, OPTIONS", ...cors }).end("Method not allowed\n");
        return;
      }

      const header = request.headers.authorization ?? "";
      const match = /^Bearer (\S+)$/u.exec(header);
      const verified = accounts.verify(match ? match[1] : "");
      if (!verified.ok) {
        sendJson(response, 401, { error: unauthenticatedError(verified.reason) }, cors, request);
        return;
      }

      let rawText;
      try {
        rawText = await readBody(request);
      } catch {
        sendJson(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Could not read request body." } }, cors, request);
        return;
      }

      let rpc;
      try {
        rpc = JSON.parse(rawText);
      } catch {
        sendJson(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON." } }, cors, request);
        return;
      }

      const ac = new AbortController();
      const onClose = () => {
        if (!response.writableEnded) ac.abort();
      };
      request.on("close", onClose);
      try {
        const result = await handleRpc(verified, rpc, request, ac.signal);
        if (response.writableEnded || response.destroyed) return;
        if (result.status === 202) {
          response.writeHead(202, { "Cache-Control": "no-store", ...cors }).end();
          log("mcp-request", { method: request.method, path: MCP_PATH, status: 202 });
          return;
        }
        sendJson(response, result.status, result.body, cors, request);
      } finally {
        request.off("close", onClose);
      }
    },
  };
}
