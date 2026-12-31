// Unified backend invocation bridge connecting approved installed packages, user permission grants,
// target placement/exposure holds (JS exposure hold leaves Wasm unaffected), declared host-operation
// enforcement, default revocation interruption, and the disposable worker host for both JavaScript
// and WebAssembly backends.
import { randomUUID } from "node:crypto";

import {
  API_VERSION,
  assignedPlugins,
  decideCall,
  hasHostOperationAccess,
  pairingThrough,
  reachConfirmed,
  validateHostOperationRequest,
} from "@wyrd-company/kiroshi-service-contract";

import { validateJsonSchema } from "../runtime/json-schema.mjs";

function validateSchema(schema, value) {
  if (!schema || typeof schema !== "object") return true;
  try {
    return validateJsonSchema(schema, value);
  } catch {
    return false;
  }
}

/**
 * Creates a unified plugin execution runner over `pluginManager` and `workerHost`.
 *
 * - Evaluates every new call through `service-contract`'s `decideCall` (version, auth, target,
 *   enabled, user grants, pairing, thread context, assignment, compatibility, JS exposure hold,
 *   readiness, input schema) and enforces package-level `kiroshi.access.required` grants.
 * - Rejects nonlocal targets unless a `dispatchRemote` executor is configured (never silently runs
 *   an Agent-targeted operation locally on the Controller).
 * - Automatically subscribes to `pluginManager` grant & trust revocation events so matching active
 *   invocations are interrupted immediately, even while an async host-operation handler is blocked.
 * - Rechecks live authority, withdrawal, and outstanding host-operation permissions against the
 *   invocation's own release so compatible re-pins let already-running invocations finish while
 *   new calls wait for reconciliation.
 */
export function createPluginRunner({
  pluginManager,
  workerHost,
  getControllerModel,
  getUserEnabled = () => [],
  hostHandlers = {},
  localEnvironmentId = null,
  dispatchRemote = null,
}) {
  const activeCalls = new Map(); // invocationId -> { invocationId, userId, pluginId, version, requiredAccess, inFlightHostAccess }

  const unsubAccess = pluginManager.onAccessRevoked?.((userId, pluginId) => {
    const currentGrants = pluginManager.getUserGrants(userId, pluginId).granted;
    for (const call of [...activeCalls.values()]) {
      if (call.userId !== userId || call.pluginId !== pluginId) continue;
      const missingRequired = !call.requiredAccess.every((req) => hasHostOperationAccess(req, currentGrants));
      const missingInFlight = call.inFlightHostAccess !== null && !hasHostOperationAccess(call.inFlightHostAccess, currentGrants);
      if (missingRequired || missingInFlight) {
        workerHost.interrupt(call.invocationId, "access_revoked");
      }
    }
  });

  const unsubTrust = pluginManager.onTrustRevoked?.((pluginId, version) => {
    for (const call of [...activeCalls.values()]) {
      if (call.pluginId !== pluginId) continue;
      if (version === undefined || call.version === version) {
        workerHost.interrupt(call.invocationId, "access_revoked");
      }
    }
  });

  const isLocalTarget = (target) => {
    if (target.kind === "controller") return workerHost.role === "controller";
    return (
      workerHost.role === "agent" &&
      typeof localEnvironmentId === "string" &&
      localEnvironmentId.length > 0 &&
      target.environmentId === localEnvironmentId
    );
  };

  return {
    close() {
      unsubAccess?.();
      unsubTrust?.();
    },

    async invoke({
      caller,
      request,
      apiVersion = API_VERSION,
      signal,
      deadlineMs,
      deadlineAt,
      resolveBackend = null,
    }) {
      if (!pluginManager.isStartupValidated()) {
        return {
          outcome: "error",
          error: {
            code: "unavailable",
            reason: "reconciling",
            target: { kind: "controller" },
            message: "Installed plugins have not passed startup validation yet.",
          },
          effects: [],
          progress: "not_started",
        };
      }

      const state = getControllerModel();
      const grants = pluginManager.getUserGrantMap(caller.userId);
      const enabled = getUserEnabled(caller.userId);
      const callerModel = {
        kind: caller.kind ?? "user",
        userId: caller.userId,
        ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
        authentication: caller.authentication ?? "ok",
        enabled,
        grants,
        pairings: caller.pairings ?? [],
        ...(caller.thread ? { thread: caller.thread } : {}),
        ...(caller.tools ? { tools: caller.tools } : {}),
      };

      const decision = decideCall(state, callerModel, request, {
        apiVersion,
        validateInput: (op, value) => validateSchema(op.input, value),
      });
      if (decision.outcome === "error") {
        return { outcome: "error", error: decision.error, effects: [], progress: "not_started" };
      }

      const { target, plugin, operation } = decision;
      const installed = pluginManager.getInstalledPlugin(plugin.pluginId);
      if (!installed || installed.version !== plugin.version || installed.pinned.trust.revokedAt !== null) {
        return {
          outcome: "error",
          error: {
            code: "unavailable",
            reason: "not_assigned",
            target: target.kind === "controller" ? target : { kind: "server", environmentId: target.environmentId },
            message: "Plugin package is not currently trusted and pinned.",
          },
          effects: [],
          progress: "not_started",
        };
      }

      const manifest = installed.pinned.manifest;
      if (!manifest.backend) {
        return {
          outcome: "error",
          error: {
            code: "unknown_operation",
            message: "Plugin declares no backend runtime.",
          },
          effects: [],
          progress: "not_started",
        };
      }

      // Enforce package-level `kiroshi.access.required` in addition to operation-specific `access`,
      // leaving `kiroshi.access.optional` checked on demand.
      const requiredAccess = [...new Set([...manifest.access.required, ...operation.access])];
      const initialGrants = pluginManager.getUserGrants(caller.userId, plugin.pluginId).granted;
      if (!requiredAccess.every((req) => hasHostOperationAccess(req, initialGrants))) {
        return {
          outcome: "error",
          error: {
            code: "denied",
            reason: "grant_missing",
            message: "Your grants do not cover this plugin's required access.",
          },
          effects: [],
          progress: "not_started",
        };
      }

      // Never run a nonlocal target locally on the Controller (or vice versa).
      if (!isLocalTarget(target)) {
        if (typeof dispatchRemote === "function") {
          return dispatchRemote({ target, plugin, operation, caller: callerModel, request, decision, signal, deadlineMs, deadlineAt });
        }
        return {
          outcome: "error",
          error: {
            code: "unavailable",
            reason: target.kind === "agent" ? "agent_disconnected" : "not_assigned",
            target: target.kind === "controller" ? target : { kind: "server", environmentId: target.environmentId },
            message:
              target.kind === "agent"
                ? workerHost.role === "controller"
                  ? "Remote Agent dispatch is not configured on this Controller."
                  : "This Agent worker host is not bound to the requested server environment and no remote executor is configured."
                : "This worker host cannot execute Controller-targeted operations.",
          },
          effects: [],
          progress: "not_started",
        };
      }

      const declaredAccess = [...manifest.access.required, ...manifest.access.optional];
      const backendLoc = resolveBackend
        ? resolveBackend(plugin.pluginId, plugin.version, target)
        : { packageDir: installed.releaseDir, modulePath: manifest.backend.module, runtime: manifest.backend.runtime };
      if (!backendLoc) {
        return {
          outcome: "error",
          error: {
            code: "unavailable",
            reason: "reconciling",
            target: target.kind === "controller" ? target : { kind: "server", environmentId: target.environmentId },
            message: "Backend package is not installed on target.",
          },
          effects: [],
          progress: "not_started",
        };
      }

      const invocationId = `inv-${randomUUID()}`;
      const invocationVersion = plugin.version;
      const callState = {
        invocationId,
        userId: caller.userId,
        pluginId: plugin.pluginId,
        version: invocationVersion,
        requiredAccess,
        inFlightHostAccess: null,
      };
      activeCalls.set(invocationId, callState);

      // Checks live authority and withdrawal against THIS running invocation's own release
      // (so a compatible re-pin lets already-running work finish on its original release).
      const recheckInvocationAuthority = () => {
        const ownRelease = pluginManager.getRelease(plugin.pluginId, invocationVersion);
        if (!ownRelease || ownRelease.release.trust.revokedAt !== null) {
          return { ok: false, reason: "access_revoked" };
        }
        const currentEnabled = getUserEnabled(caller.userId);
        if (!currentEnabled.includes(plugin.pluginId)) {
          return { ok: false, reason: "access_revoked" };
        }
        const currentGrants = pluginManager.getUserGrants(caller.userId, plugin.pluginId).granted;
        if (!requiredAccess.every((req) => hasHostOperationAccess(req, currentGrants))) {
          return { ok: false, reason: "access_revoked" };
        }
        const latestModel = getControllerModel();
        let targetAgent;
        if (target.kind === "agent") {
          targetAgent = latestModel.agents.find((candidate) => candidate.agentId === target.agentId);
          if (!targetAgent || targetAgent.state === "revoked") return { ok: false, reason: "agent_revoked" };
          if (!targetAgent.connected) return { ok: false, reason: "connection_lost" };
          if (targetAgent.serverState !== "confirmed" || targetAgent.server.environmentId !== target.environmentId) {
            return { ok: false, reason: "server_lost" };
          }
          if (!pairingThrough(callerModel.pairings, targetAgent)) {
            return { ok: false, reason: "access_revoked" };
          }
        }
        if (!assignedPlugins(latestModel, targetAgent).has(plugin.pluginId)) {
          return { ok: false, reason: "withdrawn" };
        }
        const targetReach = target.kind === "agent" ? targetAgent.reach : latestModel.controller.reach;
        if (backendLoc.runtime === "javascript" && !reachConfirmed(latestModel, target, targetReach)) {
          return { ok: false, reason: "access_revoked" };
        }
        return { ok: true, currentGrants };
      };

      try {
        return await workerHost.invoke({
          invocationId,
          callId: request.callId,
          userId: caller.userId,
          pluginId: plugin.pluginId,
          runtime: backendLoc.runtime,
          packageDir: backendLoc.packageDir,
          modulePath: backendLoc.modulePath,
          operation,
          input: request.input,
          targetResolved: target,
          ...(signal ? { signal } : {}),
          ...(deadlineMs !== undefined ? { deadlineMs } : {}),
          ...(deadlineAt !== undefined ? { deadlineAt } : {}),
          validateInput: (op, value) => validateSchema(op.input, value),
          validateResult: (op, value) => validateSchema(op.result, value),
          async recheckAccess(stage, details) {
            const baseCheck = recheckInvocationAuthority();
            if (!baseCheck.ok) return baseCheck;
            const { currentGrants } = baseCheck;
            if (stage === "host_operation") {
              const reqCheck = validateHostOperationRequest(details.operation, details.input, manifest.backend.backendContract);
              if (!reqCheck.ok) {
                callState.inFlightHostAccess = null;
                return { ok: true };
              }
              if (!hasHostOperationAccess(reqCheck.requiredAccess, declaredAccess)) {
                return { ok: false, reason: "access_revoked" };
              }
              if (!hasHostOperationAccess(reqCheck.requiredAccess, currentGrants)) {
                return { ok: false, reason: "access_revoked" };
              }
              callState.inFlightHostAccess = reqCheck.requiredAccess;
            } else if (stage === "resume") {
              const outstanding = callState.inFlightHostAccess;
              callState.inFlightHostAccess = null;
              if (outstanding !== null) {
                if (!hasHostOperationAccess(outstanding, declaredAccess) || !hasHostOperationAccess(outstanding, currentGrants)) {
                  return { ok: false, reason: "access_revoked" };
                }
              }
            }
            return { ok: true };
          },
          async hostOperation({ requestId, operation: hostOpName, input: hostInput, signal: opSignal, deadlineAt: opDeadline }) {
            const reqCheck = validateHostOperationRequest(hostOpName, hostInput, manifest.backend.backendContract);
            if (!reqCheck.ok) {
              return { error: { code: "invalid_input", reason: "malformed_request", message: reqCheck.message } };
            }
            const handler = hostHandlers[hostOpName];
            if (typeof handler !== "function") {
              return { error: { code: "denied", reason: "grant_missing", message: `Host operation \`${hostOpName}\` is not available on this target.` } };
            }
            return handler({
              requestId,
              userId: caller.userId,
              pluginId: plugin.pluginId,
              target,
              thread: decision.thread,
              input: hostInput,
              signal: opSignal,
              deadlineAt: opDeadline,
            });
          },
        });
      } finally {
        callState.inFlightHostAccess = null;
        activeCalls.delete(invocationId);
      }
    },
  };
}
