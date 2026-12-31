// Unified authenticated operation dispatcher for the Kiroshi Controller.
//
// Routes every caller kind through the exact same access-decision, placement, recheck,
// deadline, cancellation, and revocation pipeline:
// - Frontend widgets and independent clients (`POST /api/v1/calls`, `POST /api/v1/calls/:id/cancel`)
// - Approved MCP thread sessions (`kind: "thread-session"`)
// - Background jobs of the team or of a person (`invokeJob`, `kind: "job"`)
// - What a coding agent or a trigger does for a thread, without a person (`invokeForThread`)
// - Nested `plugin.invoke` delegations (`invokeNested`, sharing original caller & remaining deadline)
//
// Enforces identical access decisions whether a call resolves to the Controller or to a Kiroshi
// Agent, never sends a denied operation to an Agent, immediately interrupts in-flight local and
// remote work on revocation/withdrawal/disconnect/server-loss, and keeps credentials and raw
// errors strictly inside the service.
import { randomUUID } from "node:crypto";

import {
  admitCall,
  API_VERSION,
  assignedPlugins,
  callerKey,
  cancelCall,
  decideCall,
  emptyLedger,
  finishCall,
  hasHostOperationAccess,
  invocationCaller,
  pairingThrough,
  parseOperationName,
  reachConfirmed,
  validateHostOperationRequest,
} from "@wyrd-company/kiroshi-service-contract";

import { scheduleExpiry } from "../extensions/events.mjs";
import { validateJsonSchema } from "../runtime/json-schema.mjs";
import { cancelledError, interruptedError, timeoutError } from "../runtime/errors.mjs";

const DEFAULT_DEADLINE_MS = 30_000;
const MAX_DEADLINE_MS = 3_600_000;

/**
 * What began a call of each kind of caller, as the contract's `CallOrigin`. A `user` is not here: the
 * route says whether the person called with their own session, or an agent did through the MCP endpoint.
 */
const ORIGINS = { "thread-session": "agent", agent: "agent", job: "job", trigger: "trigger" };

function validateSchema(schema, value) {
  if (!schema || typeof schema !== "object") return true;
  try {
    return validateJsonSchema(schema, value);
  } catch {
    return false;
  }
}

/** Maps a contract `ApiError` to its HTTP status code from `docs/specifications/service-contract.yml`. */
export function apiErrorHttpStatus(error) {
  switch (error?.code) {
    case "invalid_input":
    case "unsupported_version":
      return 400;
    case "unauthenticated":
      return 401;
    case "denied":
      return 403;
    case "unknown_operation":
      return 404;
    case "refused":
    case "cancelled":
      return 409;
    case "interrupted":
    case "backend_failed":
    case "invalid_reply":
      return 502;
    case "unavailable":
      return 503;
    case "timeout":
      return 504;
    default:
      if (typeof error?.code === "string" && error.code.includes("/")) return 422;
      return 500;
  }
}

/**
 * Creates the Controller's unified authenticated operation dispatcher.
 */
export function createOperationDispatcher({
  accounts,
  configuration,
  pairings,
  agents,
  pluginManager,
  controllerWorkerHost,
  hostOperations,
  defaultDeadlineMs = DEFAULT_DEADLINE_MS,
  maxDeadlineMs = MAX_DEADLINE_MS,
  clock = Date.now,
  log = () => {},
}) {
  let ledger = emptyLedger;
  // Track all active invocations (Controller and Agent, top-level and nested) so cancellation,
  // revocation, withdrawal, and session/pairing loss interrupt everything immediately.
  const activeByInvocation = new Map(); // invocationId -> entry
  const activeByCallKey = new Map(); // `${callerKey}\0${callId}` -> entry

  const compositeCallKey = (key, callId) => `${key}\u0000${callId}`;

  const getUserEnabled = (userId, baseRevision) => {
    const user = accounts.user(userId);
    if (!user) return [];
    const rev = typeof baseRevision === "number" ? baseRevision : configuration.latestBaseRevision();
    const view = configuration.get(user, rev);
    const enabled = [];
    for (const [pluginId, pluginCfg] of Object.entries(view.effective.plugins ?? {})) {
      if (pluginCfg?.enabled === true) enabled.push(pluginId);
    }
    return enabled;
  };

  const buildCallerModel = (caller) => {
    const userId = caller.userId;
    // A thread and the team act without a person, so nothing that a person enabled, allowed or paired counts.
    if (userId === undefined) {
      return { kind: caller.kind, authentication: "ok", enabled: [], grants: {}, pairings: [], ...(caller.thread ? { thread: caller.thread } : {}) };
    }
    const enabled = caller.enabled ?? getUserEnabled(userId, caller.baseRevision);
    const grants = pluginManager.getUserGrantMap(userId);
    const userPairings = pairings.contractPairingsForUser(userId);
    return {
      kind: caller.kind ?? "user",
      userId,
      ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
      authentication: caller.authentication ?? "ok",
      enabled,
      grants,
      pairings: userPairings,
      ...(caller.thread ? { thread: caller.thread } : {}),
      ...(caller.tools ? { tools: caller.tools } : {}),
    };
  };

  const interruptMatching = (predicate, reason) => {
    let count = 0;
    for (const entry of [...activeByInvocation.values()]) {
      if (predicate(entry)) {
        entry.stop("interrupted", reason);
        count += 1;
      }
    }
    return count;
  };

  // Subscribe to all revocation sources so active invocations on BOTH Controller and Agents stop
  // immediately — even while blocked inside an async host operation handler.
  const unsubAccess = pluginManager.onAccessRevoked?.((userId, pluginId) => {
    const currentGrants = pluginManager.getUserGrants(userId, pluginId).granted;
    for (const entry of activeByInvocation.values()) {
      if (entry.userId !== userId || entry.pluginId !== pluginId) continue;
      for (const step of entry.nestedSteps) step.isNamed &&= currentGrants.includes(step.access);
    }
    interruptMatching((entry) => {
      if (entry.userId !== userId || entry.pluginId !== pluginId) return false;
      const missingRequired = !entry.requiredAccess.every((req) => hasHostOperationAccess(req, currentGrants));
      const missingInFlight = entry.inFlightHostAccess !== null && !hasHostOperationAccess(entry.inFlightHostAccess, currentGrants);
      return missingRequired || missingInFlight;
    }, "access_revoked");
  });

  const unsubTrust = pluginManager.onTrustRevoked?.((pluginId, version) => {
    interruptMatching((entry) => entry.pluginId === pluginId && (version === undefined || entry.version === version), "access_revoked");
  });

  const unsubSession = accounts.onSessionEnd?.((key, _reason, meta) => {
    // A person signed out everywhere: background jobs run for them without a session.
    if (meta?.kind === "person") {
      interruptMatching((entry) => entry.userId === meta.userId, "access_revoked");
      return;
    }
    if (meta?.kind === "thread-session" && meta.sessionId) {
      interruptMatching(
        (entry) =>
          entry.threadSessionId === meta.sessionId ||
          entry.callerSessionId === meta.sessionId ||
          (key !== undefined && entry.callerSessionKey === key),
        "access_revoked",
      );
      return;
    }
    if (key) {
      interruptMatching((entry) => entry.callerSessionKey === key, "access_revoked");
    }
  });

  const unsubPairing = pairings.onPairingEnded?.((record) => {
    interruptMatching(
      (entry) =>
        entry.userId === record.userId &&
        ((entry.target.kind === "agent" && entry.target.environmentId === record.environmentId) ||
          (entry.thread && entry.thread.environmentId === record.environmentId)),
      "access_revoked",
    );
  });

  const unsubConfig = configuration.onPersonalChange?.((userId, effective) => {
    interruptMatching(
      (entry) => entry.userId === userId && effective?.plugins?.[entry.pluginId]?.enabled !== true,
      "access_revoked",
    );
  });

  /**
   * Core execution engine shared by top-level calls (`dispatchCall`), background jobs (`invokeJob`),
   * and nested `plugin.invoke` delegations (`invokeNested`).
   */
  async function executeAuthorized({
    caller,
    rawRequest,
    apiVersion = API_VERSION,
    admitInLedger = true,
    nestedFromApprovedTool = false,
    parentSessionKey = null,
    parentSessionExpiresAtMs = null,
    parentThreadSessionId = null,
    parentThreadSessionExpiresAtMs = null,
    parentThread = null,
    parentBegun = null,
    explicitDeadlineAt = null,
    signal = null,
    depth = 0,
    recordId = undefined,
    onAccepted = null,
    onInvocationStarted = null,
  }) {
    const callerModel = buildCallerModel(caller);
    const now = clock();

    const originThreadSessionId =
      callerModel.kind === "thread-session" ? callerModel.sessionId ?? null : parentThreadSessionId ?? null;
    const originUserSessionKey =
      originThreadSessionId === null ? caller.sessionKey ?? parentSessionKey ?? null : null;
    const originSessionKey = caller.sessionKey ?? parentSessionKey ?? null;
    const explicitUserExpiresAtMs =
      originThreadSessionId === null && typeof (caller.sessionExpiresAtMs ?? parentSessionExpiresAtMs) === "number"
        ? (caller.sessionExpiresAtMs ?? parentSessionExpiresAtMs)
        : null;
    const explicitThreadExpiresAtMs =
      originThreadSessionId !== null && typeof (caller.sessionExpiresAtMs ?? parentThreadSessionExpiresAtMs) === "number"
        ? (caller.sessionExpiresAtMs ?? parentThreadSessionExpiresAtMs)
        : null;

    const checkOriginatingSession = () => {
      if (originThreadSessionId) {
        if (typeof accounts.getSessionState === "function") {
          const st = accounts.getSessionState({ kind: "thread-session", sessionId: originThreadSessionId });
          if (!st.active) return st;
          const expiresAtMs =
            explicitThreadExpiresAtMs !== null && st.expiresAtMs !== null
              ? Math.min(explicitThreadExpiresAtMs, st.expiresAtMs)
              : (st.expiresAtMs ?? explicitThreadExpiresAtMs);
          if (expiresAtMs !== null && expiresAtMs <= clock()) return { active: false, reason: "expired", expiresAtMs };
          return { active: true, reason: null, expiresAtMs };
        }
        if (!accounts.isThreadSessionActive(originThreadSessionId)) {
          return { active: false, reason: "revoked", expiresAtMs: explicitThreadExpiresAtMs };
        }
        if (explicitThreadExpiresAtMs !== null && explicitThreadExpiresAtMs <= clock()) {
          return { active: false, reason: "expired", expiresAtMs: explicitThreadExpiresAtMs };
        }
        return { active: true, reason: null, expiresAtMs: explicitThreadExpiresAtMs };
      }
      if (originUserSessionKey) {
        if (typeof accounts.getSessionState === "function") {
          const st = accounts.getSessionState({ kind: "user", sessionKey: originUserSessionKey });
          if (!st.active) return st;
          const expiresAtMs =
            explicitUserExpiresAtMs !== null && st.expiresAtMs !== null
              ? Math.min(explicitUserExpiresAtMs, st.expiresAtMs)
              : (st.expiresAtMs ?? explicitUserExpiresAtMs);
          if (expiresAtMs !== null && expiresAtMs <= clock()) return { active: false, reason: "expired", expiresAtMs };
          return { active: true, reason: null, expiresAtMs };
        }
        if (typeof accounts.isUserSessionActive === "function" && !accounts.isUserSessionActive(originUserSessionKey)) {
          return { active: false, reason: "revoked", expiresAtMs: explicitUserExpiresAtMs };
        }
        if (explicitUserExpiresAtMs !== null && explicitUserExpiresAtMs <= clock()) {
          return { active: false, reason: "expired", expiresAtMs: explicitUserExpiresAtMs };
        }
        return { active: true, reason: null, expiresAtMs: explicitUserExpiresAtMs };
      }
      if (explicitUserExpiresAtMs !== null && explicitUserExpiresAtMs <= clock()) {
        return { active: false, reason: "expired", expiresAtMs: explicitUserExpiresAtMs };
      }
      return { active: true, reason: null, expiresAtMs: explicitUserExpiresAtMs };
    };

    // Steps 1-3 + CallLedger admission for top-level calls.
    let request;
    let callKey = null;
    if (admitInLedger) {
      const admitted = admitCall(ledger, callerModel, rawRequest, { apiVersion }, now);
      ledger = admitted.ledger;
      if (admitted.outcome === "error") {
        return { outcome: "error", error: admitted.error, effects: [], progress: "not_started" };
      }
      request = admitted.request;
      callKey = compositeCallKey(callerKey(callerModel), request.callId);
    } else {
      request = rawRequest;
    }

    const finalizeLedger = () => {
      if (admitInLedger && request?.callId) {
        ledger = finishCall(ledger, callerKey(callerModel), request.callId, clock());
      }
    };

    try {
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

      // Recheck originating user or thread session validity before deciding or dispatching.
      const preSession = checkOriginatingSession();
      if (!preSession.active) {
        return {
          outcome: "error",
          error: {
            code: "unauthenticated",
            reason: preSession.reason ?? "revoked",
            message: preSession.reason === "expired" ? "This Kiroshi session expired." : "This Kiroshi session is no longer active.",
          },
          effects: [],
          progress: "not_started",
        };
      }

      // If this is a nested call from an approved thread session, enforce target confinement before decideCall.
      if (nestedFromApprovedTool) {
        if (parentThread && request.target?.kind === "server" && request.target.environmentId !== parentThread.environmentId) {
          return {
            outcome: "error",
            error: {
              code: "invalid_input",
              reason: "target_conflict",
              message: "The nested call's server differs from the server of its thread.",
            },
            effects: [],
            progress: "not_started",
          };
        }
      }

      const state = agents.getControllerModel(callerModel.userId);
      // For a nested call originated by an already-approved tool session, tool approval gated the
      // original call; evaluate steps 4-8 with the original user's enablement, grants, pairings,
      // and verified parent thread context so authorized non-tool operations are permitted while
      // wrong servers still fail with `target_conflict`.
      const decisionCaller = nestedFromApprovedTool
        ? {
            ...callerModel,
            kind: "user",
            thread: undefined,
            tools: undefined,
          }
        : callerModel;
      const decisionRequest =
        nestedFromApprovedTool && parentThread && !request.thread
          ? { ...request, thread: parentThread }
          : request;

      const decision = decideCall(state, decisionCaller, decisionRequest, {
        apiVersion,
        validateInput: (op, value) => validateSchema(op.input, value),
      });
      if (decision.outcome === "error") {
        return { outcome: "error", error: decision.error, effects: [], progress: "not_started" };
      }

      const { target, plugin, operation } = decision;
      const verifiedThread = decision.thread ?? (nestedFromApprovedTool ? parentThread : undefined);
      const targetNamed = target.kind === "controller" ? { kind: "controller" } : { kind: "server", environmentId: target.environmentId };

      const installed = pluginManager.getInstalledPlugin(plugin.pluginId);
      if (!installed || installed.version !== plugin.version || installed.pinned.trust.revokedAt !== null) {
        return {
          outcome: "error",
          error: {
            code: "unavailable",
            reason: "not_assigned",
            target: targetNamed,
            message: "Plugin package is not currently trusted and pinned.",
          },
          effects: [],
          progress: "not_started",
        };
      }

      const manifest = installed.pinned.manifest;
      const isPersons = callerModel.userId !== undefined;
      const declaredAccess = [...manifest.access.required, ...manifest.access.optional];
      /** What the plugin may do in this call: what it declares, and of that what the person allowed when there is one. */
      const allowedAccess = () => (isPersons ? pluginManager.getUserGrants(callerModel.userId, plugin.pluginId).granted : declaredAccess);
      if (!manifest.backend) {
        return {
          outcome: "error",
          error: { code: "unknown_operation", message: "Plugin declares no backend runtime." },
          effects: [],
          progress: "not_started",
        };
      }

      // Enforce package-level `kiroshi.access.required` alongside operation-level `access`.
      const requiredAccess = [...new Set([...manifest.access.required, ...operation.access])];
      const initialAccess = allowedAccess();
      if (!requiredAccess.every((req) => hasHostOperationAccess(req, initialAccess))) {
        return {
          outcome: "error",
          error: { code: "denied", reason: "grant_missing", message: "Your grants do not cover this plugin's required access." },
          effects: [],
          progress: "not_started",
        };
      }

      // Who began this call and where it runs, for the outside services it calls. A nested call keeps both
      // from the call it is nested in. Its caller's kind says neither: an agent's nested call is a `user`'s.
      const begun = {
        origin: parentBegun?.origin ?? (() => ORIGINS[callerModel.kind] ?? caller.origin ?? null),
        place: target.kind === "agent" || parentBegun?.place === "server" ? "server" : "controller",
        hasPerson: isPersons,
      };
      /**
       * The same for a call that this plugin makes to another. A person began it only when this plugin asked
       * for that one by its name and they allow it as the call begins, until they take that back. What they
       * allow later counts for the calls that begin after it.
       */
      const begunBefore = (nestedOperation) => {
        const access = `plugin.invoke:${parseOperationName(nestedOperation)?.pluginId}`;
        const step = { access, isNamed: declaredAccess.includes(access) && allowedAccess().includes(access) };
        entry.nestedSteps.push(step);
        return { origin: () => (begun.origin() !== "person" || step.isNamed ? begun.origin() : null), place: begun.place };
      };
      const effectiveMs = Math.min(Math.max(1, request.deadlineMs ?? defaultDeadlineMs), maxDeadlineMs);
      const deadlineAt = explicitDeadlineAt !== null ? Math.min(explicitDeadlineAt, clock() + effectiveMs) : clock() + effectiveMs;
      if (deadlineAt <= clock()) {
        return { outcome: "error", error: timeoutError(), effects: [], progress: "not_started" };
      }

      const invocationId = `inv-${randomUUID()}`;
      // A caller that records the start here keeps the call from being sent when that fails.
      onInvocationStarted?.(invocationId, invocationCaller(callerModel, verifiedThread), verifiedThread);
      const invocationVersion = plugin.version;
      const abortController = new AbortController();
      let settled = false;
      let remoteStopFn = null;

      const entry = {
        invocationId,
        userId: callerModel.userId,
        pluginId: plugin.pluginId,
        version: invocationVersion,
        target,
        thread: verifiedThread ?? null,
        requiredAccess,
        inFlightHostAccess: null,
        nestedSteps: [], // the calls to other plugins, and whether the person allows each by the plugin's name
        callerSessionId: callerModel.sessionId ?? null,
        callerSessionKey: originSessionKey,
        threadSessionId: originThreadSessionId,
        stop(kind, reason) {
          if (settled) return;
          settled = true;
          if (target.kind === "controller") {
            if (kind === "cancelled") controllerWorkerHost.cancel(invocationId);
            else if (kind === "timeout") controllerWorkerHost.expire(invocationId);
            else controllerWorkerHost.interrupt(invocationId, reason ?? "access_revoked");
          } else {
            remoteStopFn?.(kind, reason);
          }
          if (!abortController.signal.aborted) abortController.abort();
        },
      };

      const onExternalAbort = () => entry.stop("cancelled");
      if (signal) {
        if (signal.aborted) {
          return { outcome: "error", error: cancelledError(), effects: [], progress: "not_started" };
        }
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }

      const deadlineTimer = setTimeout(() => {
        entry.stop("timeout");
      }, Math.max(1, deadlineAt - clock()));
      deadlineTimer.unref?.();

      const sessionExpiresAtMs = preSession.expiresAtMs;
      const sessionExpiryHandle =
        typeof sessionExpiresAtMs === "number" && Number.isFinite(sessionExpiresAtMs)
          ? scheduleExpiry(sessionExpiresAtMs, () => entry.stop("interrupted", "access_revoked"), { clock })
          : null;

      activeByInvocation.set(invocationId, entry);
      if (callKey) activeByCallKey.set(callKey, entry);

      // Live authority recheck used before EVERY host operation, EVERY resume, and EVERY result —
      // identical on both Controller and Agent invocations.
      const recheckInvocationAuthority = () => {
        if (!checkOriginatingSession().active) {
          return { ok: false, reason: "access_revoked" };
        }
        const ownRelease = pluginManager.getRelease(plugin.pluginId, invocationVersion);
        if (!ownRelease || ownRelease.release.trust.revokedAt !== null) {
          return { ok: false, reason: "access_revoked" };
        }
        if (isPersons && !getUserEnabled(callerModel.userId, caller.baseRevision).includes(plugin.pluginId)) {
          return { ok: false, reason: "access_revoked" };
        }
        const currentGrants = allowedAccess();
        if (!requiredAccess.every((req) => hasHostOperationAccess(req, currentGrants))) {
          return { ok: false, reason: "access_revoked" };
        }
        const latestModel = agents.getControllerModel(callerModel.userId);
        let targetAgent;
        if (target.kind === "agent") {
          targetAgent = latestModel.agents.find((candidate) => candidate.agentId === target.agentId);
          if (!targetAgent || targetAgent.state === "revoked") return { ok: false, reason: "agent_revoked" };
          if (!targetAgent.connected) return { ok: false, reason: "connection_lost" };
          if (targetAgent.serverState !== "confirmed" || targetAgent.server.environmentId !== target.environmentId) {
            return { ok: false, reason: "server_lost" };
          }
          if (isPersons && !pairingThrough(pairings.contractPairingsForUser(callerModel.userId), targetAgent)) {
            return { ok: false, reason: "access_revoked" };
          }
        }
        if (!assignedPlugins(latestModel, targetAgent).has(plugin.pluginId)) {
          return { ok: false, reason: "withdrawn" };
        }
        const targetReach = target.kind === "agent" ? targetAgent.reach : latestModel.controller.reach;
        if (manifest.backend.runtime === "javascript" && !reachConfirmed(latestModel, target, targetReach)) {
          return { ok: false, reason: "access_revoked" };
        }
        return { ok: true, currentGrants };
      };

      const recheckAccess = async (stage, details) => {
        const baseCheck = recheckInvocationAuthority();
        if (!baseCheck.ok) return baseCheck;
        const { currentGrants } = baseCheck;
        if (stage === "host_operation") {
          const reqCheck = validateHostOperationRequest(details.operation, details.input, manifest.backend.backendContract);
          if (!reqCheck.ok) {
            entry.inFlightHostAccess = null;
            return { ok: true };
          }
          if (!hasHostOperationAccess(reqCheck.requiredAccess, declaredAccess)) {
            return { ok: false, reason: "access_revoked" };
          }
          if (!hasHostOperationAccess(reqCheck.requiredAccess, currentGrants)) {
            return { ok: false, reason: "access_revoked" };
          }
          entry.inFlightHostAccess = reqCheck.requiredAccess;
        } else if (stage === "resume") {
          const outstanding = entry.inFlightHostAccess;
          entry.inFlightHostAccess = null;
          if (outstanding !== null) {
            if (!hasHostOperationAccess(outstanding, declaredAccess) || !hasHostOperationAccess(outstanding, currentGrants)) {
              return { ok: false, reason: "access_revoked" };
            }
          }
        }
        return { ok: true };
      };

      const controllerHostHandlers = hostOperations.createHandlers({
        depth,
        callerContext: {
          kind: callerModel.kind,
          userId: callerModel.userId,
          sessionId: callerModel.sessionId ?? null,
          sessionKey: originSessionKey,
          sessionExpiresAtMs: originThreadSessionId === null ? sessionExpiresAtMs : null,
          baseRevision: caller.baseRevision,
          backendContract: manifest.backend.backendContract,
          begun,
          threadSessionId: originThreadSessionId,
          threadSessionExpiresAtMs: originThreadSessionId !== null ? sessionExpiresAtMs : null,
          nestedFromApprovedTool: nestedFromApprovedTool || callerModel.kind === "thread-session",
        },
        invokeNested: ({ parentUserId, callerContext, parentThread: pThread, operation: nestedOp, target: nestedTarget, input: nestedInput, requestedThread, deadlineAt: nestedDeadline, signal: nestedSignal, depth: nextDepth }) =>
          executeAuthorized({
            caller: {
              kind: callerContext?.nestedFromApprovedTool ? "user" : callerContext?.kind ?? "user",
              userId: parentUserId,
              ...(parentUserId === undefined && pThread ? { thread: pThread } : {}),
              ...(callerContext?.sessionId ? { sessionId: callerContext.sessionId } : {}),
              baseRevision: callerContext?.baseRevision,
            },
            rawRequest: {
              callId: `nested-${randomUUID()}`,
              operation: nestedOp,
              target: nestedTarget,
              input: nestedInput,
              ...(requestedThread ? { thread: requestedThread } : pThread ? { thread: pThread } : {}),
            },
            apiVersion,
            admitInLedger: false,
            nestedFromApprovedTool: Boolean(callerContext?.nestedFromApprovedTool),
            parentSessionKey: callerContext?.sessionKey ?? null,
            parentSessionExpiresAtMs: callerContext?.sessionExpiresAtMs ?? null,
            parentThreadSessionId: callerContext?.threadSessionId ?? null,
            parentThreadSessionExpiresAtMs: callerContext?.threadSessionExpiresAtMs ?? null,
            parentThread: pThread ?? null,
            parentBegun: begunBefore(nestedOp),
            explicitDeadlineAt: nestedDeadline,
            signal: nestedSignal ? AbortSignal.any([abortController.signal, nestedSignal]) : abortController.signal,
            depth: nextDepth,
          }),
      });

      const handleHostOpOnController = async ({ requestId, operation: hostOpName, input: hostInput, signal: opSignal, deadlineAt: opDeadline }) => {
        const reqCheck = validateHostOperationRequest(hostOpName, hostInput, manifest.backend.backendContract);
        if (!reqCheck.ok) {
          return { error: { code: "invalid_input", reason: "malformed_request", message: reqCheck.message } };
        }
        const handler = controllerHostHandlers[hostOpName];
        if (typeof handler !== "function") {
          return { error: { code: "denied", reason: "grant_missing", message: `Host operation \`${hostOpName}\` is not available.` } };
        }
        const combinedSignal = opSignal ? AbortSignal.any([abortController.signal, opSignal]) : abortController.signal;
        return handler({
          requestId,
          userId: callerModel.userId,
          pluginId: plugin.pluginId,
          target,
          thread: verifiedThread,
          input: hostInput,
          signal: combinedSignal,
          deadlineAt: opDeadline,
        });
      };

      try {
        const dispatchSessionCheck = checkOriginatingSession();
        if (!dispatchSessionCheck.active) {
          return {
            outcome: "error",
            error: {
              code: "unauthenticated",
              reason: dispatchSessionCheck.reason ?? "revoked",
              message: dispatchSessionCheck.reason === "expired" ? "This Kiroshi session expired." : "This Kiroshi session is no longer active.",
            },
            effects: [],
            progress: "not_started",
          };
        }
        if (target.kind === "controller") {
          try {
            onAccepted?.();
          } catch {}
          return await controllerWorkerHost.invoke({
            invocationId,
            ...(recordId !== undefined ? { recordId } : {}),
            callId: request.callId,
            userId: callerModel.userId,
            pluginId: plugin.pluginId,
            runtime: manifest.backend.runtime,
            packageDir: installed.releaseDir,
            modulePath: manifest.backend.module,
            operation,
            input: request.input,
            targetResolved: target,
            ...(verifiedThread ? { thread: verifiedThread } : {}),
            deadlineAt,
            signal: abortController.signal,
            validateInput: (op, value) => validateSchema(op.input, value),
            validateResult: (op, value) => validateSchema(op.result, value),
            recheckAccess,
            hostOperation: handleHostOpOnController,
          });
        }

        // Remote Agent dispatch over live Controller <-> Agent WebSocket channel.
        const dispatched = agents.dispatchRemoteInvocation({
          invocationId,
          ...(recordId !== undefined ? { recordId } : {}),
          callId: request.callId,
          target,
          plugin,
          operation,
          input: request.input,
          caller: invocationCaller(callerModel, verifiedThread),
          thread: verifiedThread,
          deadlineAt,
          recheckAccess,
          authorizeAgentHostOp: ({ operation: hostOpName, input: hostInput }) =>
            hostOperations.authorizeForAgent({
              operation: hostOpName,
              input: hostInput,
              userId: callerModel.userId,
              pluginId: plugin.pluginId,
              target,
              thread: verifiedThread,
              begun,
            }),
          runControllerHostOp: ({ requestId, operation: hostOpName, input: hostInput, signal: opSignal }) =>
            handleHostOpOnController({
              requestId,
              operation: hostOpName,
              input: hostInput,
              signal: opSignal,
              deadlineAt,
            }),
          validateResult: (op, value) => validateSchema(op.result, value),
          onAccepted,
        });
        remoteStopFn = dispatched.stop;
        return await dispatched.promise;
      } finally {
        settled = true;
        clearTimeout(deadlineTimer);
        sessionExpiryHandle?.cancel();
        if (signal) signal.removeEventListener("abort", onExternalAbort);
        entry.inFlightHostAccess = null;
        activeByInvocation.delete(invocationId);
        if (callKey) activeByCallKey.delete(callKey);
      }
    } finally {
      finalizeLedger();
    }
  }

  return {
    /**
     * Dispatches a top-level API call (`POST /api/v1/calls`) for a user or thread session. A `user`
     * caller has an `origin`: `person` for their own call, and `agent` for one through the MCP endpoint.
     */
    async dispatchCall({ caller, request, apiVersion = API_VERSION, signal = null }) {
      // Whose call it is, once that is settled, and apart from it who began it.
      let about = { userId: caller.userId };
      const onInvocationStarted = (_invocationId, called, thread) => (about = { ...called, ...thread });
      const outcome = await executeAuthorized({ caller, rawRequest: request, apiVersion, admitInLedger: true, signal, onInvocationStarted });
      log("operation-dispatched", {
        callerKind: caller.kind ?? "user",
        ...about,
        outcome: outcome.outcome,
        ...(outcome.outcome === "error" ? { code: outcome.error?.code, reason: outcome.error?.reason } : {}),
      });
      return outcome;
    },

    /** Dispatches a background job through the exact same authorization path: a person's with their `userId`, and the team's without one. */
    async invokeJob({
      userId,
      operation,
      target,
      input,
      thread,
      deadlineMs,
      signal = null,
      callId = `job-${randomUUID()}`,
      recordId = undefined,
      onAccepted = null,
      onInvocationStarted = null,
    }) {
      if (userId !== undefined && !accounts.user(userId)) {
        return {
          outcome: "error",
          error: { code: "unauthenticated", reason: "invalid", message: "Job user account does not exist." },
          effects: [],
          progress: "not_started",
        };
      }
      return executeAuthorized({
        caller: { kind: "job", userId, baseRevision: configuration.latestBaseRevision() },
        rawRequest: {
          callId,
          operation,
          target,
          input,
          ...(thread ? { thread } : {}),
          ...(deadlineMs !== undefined ? { deadlineMs } : {}),
        },
        apiVersion: API_VERSION,
        admitInLedger: true,
        signal,
        recordId,
        onAccepted,
        onInvocationStarted,
      });
    },

    /**
     * Runs a plugin's operation for a thread, without a person. `origin` is `agent` for a tool call of the
     * coding agent that works in the thread, and `trigger` for an event of it. Whoever calls this vouches for
     * the thread: it comes from the server that runs it, never from what an agent or a plugin says.
     */
    async invokeForThread({ origin, thread, operation, target = { kind: "thread-server" }, input, deadlineMs, signal = null, callId = `${origin}-${randomUUID()}`, onInvocationStarted = null }) {
      const outcome = await executeAuthorized({
        caller: { kind: origin, thread, baseRevision: configuration.latestBaseRevision() },
        rawRequest: { callId, operation, target, input, ...(deadlineMs !== undefined ? { deadlineMs } : {}) },
        signal,
        onInvocationStarted,
      });
      log("operation-dispatched", {
        owner: "thread",
        origin,
        ...thread,
        operation,
        outcome: outcome.outcome,
        ...(outcome.outcome === "error" ? { code: outcome.error?.code, reason: outcome.error?.reason } : {}),
      });
      return outcome;
    },

    /** Cancels a caller's own call (`POST /api/v1/calls/:callId/cancel`). */
    cancelCallerCall(caller, callId) {
      const callerModel = buildCallerModel(caller);
      const key = callerKey(callerModel);
      const res = cancelCall(ledger, key, callId, clock());
      ledger = res.ledger;
      if (res.outcome === "cancelled") {
        const entry = activeByCallKey.get(compositeCallKey(key, callId));
        entry?.stop("cancelled");
      }
      return { callId, outcome: res.outcome };
    },

    /** Interrupts all running Controller invocations matching a predicate (e.g. on policy withdrawal). */
    interruptControllerInvocations(predicate, reason) {
      return interruptMatching((entry) => entry.target.kind === "controller" && predicate(entry), reason);
    },

    /** Computes the list of enabled plugin IDs for a caller at their pinned base revision. */
    getUserEnabled,

    /** What the contract's rules know of a caller now: of a person what they enabled, allowed and paired, and of a thread or the team nothing of the kind. */
    callerModel: buildCallerModel,

    /** Closes all subscriptions and interrupts any remaining active invocations. */
    close() {
      unsubAccess?.();
      unsubTrust?.();
      unsubSession?.();
      unsubPairing?.();
      unsubConfig?.();
      interruptMatching(() => true, "controller_restart");
    },
  };
}
