// Unified backend invocation bridge connecting approved installed packages, user permission grants,
// target placement/exposure holds (JS exposure hold leaves Wasm unaffected), declared host-operation
// enforcement, and the disposable worker host for both JavaScript and WebAssembly backends.
import {
  API_VERSION,
  decideCall,
  hasHostOperationAccess,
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
 * - Evaluates every call through `service-contract`'s `decideCall` (version, auth, target,
 *   enabled, user grants, pairing, thread context, assignment, compatibility, JS exposure hold,
 *   readiness, input schema).
 * - Checks owner trust and startup validation before loading any backend code.
 * - Enforces declared host operations and current user grants on every host-op yield, before
 *   resuming, and before releasing the final result.
 */
export function createPluginRunner({
  pluginManager,
  workerHost,
  getControllerModel,
  getUserEnabled = () => [],
  hostHandlers = {},
}) {
  return {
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

      const recheckCurrentAccess = () => {
        const latestRecord = pluginManager.getInstalledPlugin(plugin.pluginId);
        if (!latestRecord || latestRecord.pinned.trust.revokedAt !== null) {
          return { ok: false, reason: "access_revoked" };
        }
        const currentEnabled = getUserEnabled(caller.userId);
        if (!currentEnabled.includes(plugin.pluginId)) {
          return { ok: false, reason: "access_revoked" };
        }
        const currentGrants = pluginManager.getUserGrants(caller.userId, plugin.pluginId).granted;
        if (!operation.access.every((req) => currentGrants.includes(req))) {
          return { ok: false, reason: "access_revoked" };
        }
        const latestModel = getControllerModel();
        const latestCheck = decideCall(
          latestModel,
          { ...callerModel, enabled: currentEnabled, grants: pluginManager.getUserGrantMap(caller.userId) },
          request,
          { apiVersion },
        );
        if (latestCheck.outcome === "error") {
          return { ok: false, reason: latestCheck.error.code === "unavailable" && latestCheck.error.reason === "not_assigned" ? "withdrawn" : "access_revoked" };
        }
        return { ok: true };
      };

      return workerHost.invoke({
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
          const baseCheck = recheckCurrentAccess();
          if (!baseCheck.ok) return baseCheck;
          if (stage === "host_operation") {
            const reqCheck = validateHostOperationRequest(details.operation, details.input);
            if (!reqCheck.ok) {
              return { ok: true }; // Handled inside hostOperation with a caller-safe denied/invalid error returned to guest or rejected.
            }
            if (!hasHostOperationAccess(reqCheck.requiredAccess, declaredAccess)) {
              return { ok: false, reason: "access_revoked" };
            }
            const currentGrants = pluginManager.getUserGrants(caller.userId, plugin.pluginId).granted;
            if (!hasHostOperationAccess(reqCheck.requiredAccess, currentGrants)) {
              return { ok: false, reason: "access_revoked" };
            }
          }
          return { ok: true };
        },
        async hostOperation({ requestId, operation: hostOpName, input: hostInput, signal: opSignal, deadlineAt: opDeadline }) {
          const reqCheck = validateHostOperationRequest(hostOpName, hostInput);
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
    },
  };
}
