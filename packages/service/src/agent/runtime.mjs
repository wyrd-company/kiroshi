// Kiroshi Agent runtime: manages enrollment, mutual Ed25519 authentication against the pinned
// Controller identity key, capped exponential backoff reconnection, reconciliation, heartbeats,
// authenticated T3 Code server confirmation, pairing custody, thread event forwarding, and
// revocation handling. Starts no inbound HTTP server, frontend, or scheduler.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AGENT_PROTOCOL_VERSION, isAgentValue, negotiateVersion, protocolDefinesAgentUpdate, protocolDefinesOwnSession, protocolDefinesEnrollmentRequest, protocolDefinesHostOperation } from "@wyrd-company/kiroshi-service-contract";
import WebSocket from "ws";

import { AGENT_HEARTBEAT_MS, AGENT_WS_PATH } from "../extensions/agents.mjs";
import { createPairingPolicy, createSafeFetch } from "../extensions/transport.mjs";
import { TRIGGER_WAIT_MS } from "../extensions/triggers.mjs";
import { connectionFailure } from "../plugins/connections.mjs";
import { createAgentPackageStore } from "../plugins/manager.mjs";
import { runCheck } from "../runtime/check.mjs";
import { createWorkerHost } from "../runtime/worker-host.mjs";
import { generateChallenge, localRuntime, signChallenge, verifyChallenge } from "./crypto.mjs";
import { createAgentServerSessions } from "./server-sessions.mjs";
import { createToolServer } from "./tool-server.mjs";
import { createAgentUpdates } from "./updates.mjs";
import { backendFailed, interruptedError, invalidInputError } from "../runtime/errors.mjs";
import { logFailure } from "../extensions/store.mjs";
import { openAgentStore } from "./store.mjs";
import { serviceVersion } from "../version.mjs";

const SUPPORTED_VERSIONS = [AGENT_PROTOCOL_VERSION];
const DEFAULT_BACKOFF_BASE_MS = 250;
const DEFAULT_BACKOFF_MAX_MS = 10_000;
const DEFAULT_HANDSHAKE_MS = 10_000;
const PACKAGE_FETCH_TIMEOUT_MS = 15_000;
const MISSED_HEARTBEATS_LIMIT = 3;

const pluginVersionKey = (entry) => `${entry.pluginId}@${entry.version}`;

function defaultAgentWsUrl(controllerOrigin) {
  const url = new URL(AGENT_WS_PATH, controllerOrigin);
  url.protocol = controllerOrigin.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

/**
 * Starts a Kiroshi Agent runtime.
 *
 * - In standalone mode, connects to `<controller>/ws/agent` with `reach: ["agent"]`.
 * - In combined mode, connects to the Controller's loopback address (`connectUrl`) with
 *   `Host: <controller.host>` and `reach: ["controller", "agent"]`, passing through the exact
 *   same enrollment, approval, authentication, reconciliation, and server-confirmation checks.
 * - `installation` is the Dev Container Feature's installation that this process runs from, which lets a
 *   Controller update it. `trialAttemptId` is set when this is the trial start of an update, and
 *   `onRestart` stops the process so that the Feature starts the staged release.
 */
export async function startAgent(
  configuration,
  {
    reach = ["agent"],
    connectUrl = null,
    hostHeader = null,
    tlsOptions = {},
    connector = null,
    listen = null,
    boundAddress = () => null,
    resolver = null,
    heartbeatMs = AGENT_HEARTBEAT_MS,
    backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
    installationRetryMs = 30_000,
    rejectedRetryMs = 60_000,
    backoffMaxMs = DEFAULT_BACKOFF_MAX_MS,
    handshakeMs = DEFAULT_HANDSHAKE_MS,
    probeMs = 5_000,
    retryBaseMs = 250,
    retryMaxMs = 5_000,
    protocolVersion = AGENT_PROTOCOL_VERSION,
    autoConnect = true,
    retryInitialEnroll = false,
    recordTranscripts = false,
    workerLimits = {},
    connectionExecutor = null,
    installation = null,
    trialAttemptId = null,
    onRestart = () => {},
    updateOptions = {},
    version = serviceVersion(),
    log = () => {},
  } = {},
) {
  const store = openAgentStore(configuration.state);
  let enrollment = store.readEnrollment();
  // Two Agents sharing the default folder would share one identity and keep replacing each other.
  if (configuration.defaultState && enrollment?.serverUrl && enrollment.serverUrl !== configuration.server) {
    throw new Error(`The default state folder ${configuration.state} belongs to the Agent for ${enrollment.serverUrl}. For another Agent, set its own folder with --state. If that server moved to ${configuration.server}, move the folder elsewhere and pass its new path with --state to keep the enrollment.`);
  }
  const ca = configuration.caCertFile ? readFileSync(configuration.caCertFile) : tlsOptions.ca;

  // Recover the Agent's disposable worker journal BEFORE connecting or accepting any work.
  const workerHost = createWorkerHost({
    role: "agent",
    storeDir: join(configuration.state, "worker-host"),
    target: { kind: "server", environmentId: enrollment?.approvedEnvironmentId ?? "unconfirmed" },
    limits: workerLimits,
    log,
  });
  await workerHost.recover({ applyController: false });
  const packageStore = createAgentPackageStore({
    storeDir: configuration.state,
    workerHost,
    log,
  });

  let stopped = false;
  let revoked = false;
  let activeConn = null;
  // Every connection writes to the same package cache.
  let assignmentQueue = Promise.resolve();
  let reconnectTimer = null;
  let enrollTimer = null;
  let backoffMs = backoffBaseMs;
  let enrollBackoffMs = backoffBaseMs;
  let lastAuthReason = null;
  let protocolMismatch = null;
  let suppressObservationSend = false;
  let lastServerState = "unconfirmed";
  const pendingSessionRejections = new Map();
  let heldCreations = []; // new threads seen while no Controller could hear of them: { pairingId, event, at }
  const transcripts = [];

  // What a restart would interrupt, each with a sentence about it. Nothing new starts once `accepting` is false.
  let accepting = true;
  const work = new Set();
  const begin = (sentence) => {
    const entry = { sentence };
    work.add(entry);
    return () => work.delete(entry);
  };
  const updates = createAgentUpdates({
    installation,
    version,
    trialAttemptId,
    busy: () => [...work][0]?.sentence ?? (activeConn?.phase === "reconciling" ? "The Agent is taking over its plugins from the Controller." : null),
    closeAdmission: () => (accepting = false),
    restart: onRestart,
    send: (message) => {
      if (activeConn?.phase === "reconciled" && protocolDefinesAgentUpdate(activeConn.protocol)) activeConn.sendFrame(message);
    },
    log,
    ...updateOptions,
  });
  let localSocket = null;

  const sendObservationHeartbeat = (observation) => {
    const wasConfirmed = lastServerState === "confirmed";
    lastServerState = observation.state;
    tools.setAvailable(observation.ownSession === true);
    if (suppressObservationSend) return;
    if (!activeConn || activeConn.phase !== "reconciled") return;
    activeConn.sendHeartbeat(observation);
    if (wasConfirmed && observation.state !== "confirmed") {
      activeConn.interruptAllForServerLoss();
    }
  };

  const serverSessions = createAgentServerSessions({
    store,
    serverUrl: configuration.server,
    approvedEnvironmentId: enrollment?.approvedEnvironmentId ?? null,
    probeMs,
    retryBaseMs,
    retryMaxMs,
    connector,
    listen,
    boundAddress,
    resolver,
    onObservation: (observation) => sendObservationHeartbeat(observation),
    onThreadEvent: (pairingId, event) => {
      if (activeConn && activeConn.phase === "reconciled") {
        activeConn.sendEvent(pairingId, event);
      } else if (event.kind === "thread.created") {
        // A trigger runs for it. Whoever watches threads reads them anew once the Agent is back.
        heldCreations = heldCreations.filter(({ at }) => Date.now() - at < TRIGGER_WAIT_MS);
        heldCreations.push({ pairingId, event, at: Date.now() });
      }
    },
    onSessionRejected: ({ pairingId, sessionId, cause }) => {
      pendingSessionRejections.set(pairingId, { pairingId, sessionId, cause });
      if (activeConn && activeConn.phase === "reconciled") {
        activeConn.sendFrame({ type: "session_rejected", pairingId, sessionId, cause });
      }
    },
    log,
  });

  const tools = createToolServer({
    environmentId: () => enrollment.approvedEnvironmentId,
    state: store.dir, serverSessions, log,
    async call({ plugin, tool }, threadId, input, signal) {
      const conn = activeConn;
      const target = { kind: "controller" };
      if (!accepting || !conn || conn.phase !== "reconciled" || conn.ws.readyState !== WebSocket.OPEN || revoked) {
        return { error: { code: "unavailable", reason: "server_unavailable", target, message: "The Kiroshi Controller is offline." } };
      }
      const server = serverSessions.observation();
      if (server.state !== "confirmed" || !server.ownSession) {
        return { error: { code: "unavailable", reason: "server_unconfirmed", target: { kind: "server", environmentId: enrollment.approvedEnvironmentId }, message: "The Agent cannot confirm this server." } };
      }
      const requestId = randomUUID();
      const thread = { environmentId: server.environmentId, threadId };
      const message = { type: "tool_call", requestId, thread, plugin, tool, input };
      if (!isAgentValue("ToolCall", message, conn.protocol) || Buffer.byteLength(JSON.stringify(input)) > workerHost.limits.maxMessageBytes) return { error: invalidInputError("malformed_request") };
      const pending = Promise.withResolvers();
      conn.toolCalls.set(requestId, pending.resolve);
      const done = begin("A coding agent uses a plugin's tool.");
      const cancel = () => conn.sendFrame({ type: "tool_cancel", requestId });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        if (!conn.sendFrame(message)) return { error: interruptedError("connection_lost", target) };
        return await pending.promise;
      } finally {
        signal.removeEventListener("abort", cancel);
        conn.toolCalls.delete(requestId);
        done();
      }
    },
  });

  const openSocket = () => {
    const targetUrl = typeof connectUrl === "function" ? connectUrl() : (connectUrl ?? defaultAgentWsUrl(configuration.controller));
    const headers = { Host: hostHeader ?? configuration.controller.host };
    const wsOpts = {
      headers,
      followRedirects: false,
      ...(ca ? { ca } : {}),
      ...(tlsOptions.servername ? { servername: tlsOptions.servername } : {}),
      ...(tlsOptions.rejectUnauthorized !== undefined ? { rejectUnauthorized: tlsOptions.rejectUnauthorized } : {}),
    };
    return new WebSocket(targetUrl, wsOpts);
  };

  /**
   * Requests enrollment from the Controller, pinning the Controller's identity key and recording
   * the pending Agent's ID and fingerprint.
   */
  async function enroll() {
    let descriptor;
    try {
      descriptor = await serverSessions.readDescriptor();
    } catch (error) {
      throw new Error(`Cannot enroll Agent: T3 Code server at ${configuration.server} is unreachable (${error.message}).`);
    }

    const trace = recordTranscripts ? { kind: "enroll", frames: [] } : null;
    if (trace) transcripts.push(trace);

    const enrolled = await new Promise((resolve, reject) => {
      const ws = openSocket();
      let settled = false;
      let phase = "start";
      let agentChallenge = null;
      const timer = setTimeout(() => {
        ws.terminate();
        finish(reject, new Error("Enrollment timed out waiting for the Controller."));
      }, handshakeMs);
      timer.unref?.();

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };

      const sendFrame = (message) => {
        if (trace) trace.frames.push({ from: "agent", message });
        ws.send(JSON.stringify(message));
      };

      ws.on("open", () => {
        sendFrame({ type: "hello", protocol: protocolVersion });
      });

      ws.on("message", (raw, binary) => {
        let message;
        try {
          message = binary ? undefined : JSON.parse(raw.toString("utf8"));
        } catch {
          message = undefined;
        }
        if (!isAgentValue("ControllerMessage", message)) {
          sendFrame({ type: "protocol_error", message: "Invalid Controller message during enrollment." });
          ws.close(1002, "protocol_error");
          finish(reject, new Error("Controller sent an invalid Agent protocol message during enrollment."));
          return;
        }
        if (trace) trace.frames.push({ from: "controller", message });

        if (phase === "start") {
          if (message.type === "version_mismatch") {
            protocolMismatch = { received: message.received, supported: message.supported };
            finish(reject, Object.assign(new Error(`Controller refused Agent protocol version ${message.received}.`), { code: "version_mismatch", details: message }));
            return;
          }
          if (message.type !== "welcome" || !negotiateVersion(SUPPORTED_VERSIONS, message.protocol)) {
            sendFrame({ type: "protocol_error", message: "Expected welcome with a supported protocol version." });
            ws.close(1002, "protocol_error");
            finish(reject, new Error("Controller did not welcome a supported protocol version."));
            return;
          }
          if (!protocolDefinesEnrollmentRequest(message.protocol)) {
            ws.close(1000, "enrollment_request_unsupported");
            finish(reject, Object.assign(new Error(`The Controller speaks Agent protocol ${message.protocol}, which does not support enrollment requests. Upgrade the Controller.`), { code: "version_mismatch" }));
            return;
          }
          phase = "enrolling";
          agentChallenge = generateChallenge();
          const signature = signChallenge(store.identity.key, "agent", message.challenge);
          sendFrame({
            type: "enroll",
            publicKey: store.identity.publicKey,
            signature,
            challenge: agentChallenge,
            server: descriptor,
            runtime: localRuntime(),
          });
          return;
        }

        if (phase === "enrolling") {
          if (message.type === "enrollment_refused") {
            finish(reject, Object.assign(new Error(`Controller refused enrollment: ${message.reason}.`), { code: "enrollment_refused", reason: message.reason }));
            return;
          }
          if (message.type !== "enrolled") {
            finish(reject, new Error(`Unexpected Controller message ${message.type} during enrollment.`));
            return;
          }
          if (!verifyChallenge(message.controllerKey, "controller", agentChallenge, message.signature)) {
            sendFrame({ type: "protocol_error", message: "Controller identity signature verification failed." });
            ws.close(1002, "bad_controller_signature");
            finish(reject, new Error("Controller failed to prove its identity key during enrollment."));
            return;
          }
          if (enrollment && (message.controllerKey !== enrollment.controllerKey || message.agentId !== enrollment.agentId)) {
            finish(reject, new Error("The Controller or Agent identity changed since enrollment."));
            return;
          }
          if (message.fingerprint !== store.identity.fingerprint) {
            finish(reject, new Error("Controller returned a mismatched Agent key fingerprint."));
            return;
          }
          finish(resolve, message);
        }
      });

      ws.on("error", (error) => finish(reject, error));
      ws.on("close", () => finish(reject, new Error("Controller closed the connection before enrollment finished.")));
    });

    if (stopped) {
      throw new Error("Agent stopped before enrollment completed.");
    }
    const record = {
      agentId: enrolled.agentId,
      fingerprint: enrolled.fingerprint,
      controllerOrigin: configuration.controller.origin,
      controllerKey: enrolled.controllerKey,
      approvedEnvironmentId: descriptor.environmentId,
      ...(descriptor.label ? { serverLabel: descriptor.label } : {}),
      serverUrl: configuration.server,
    };
    store.writeEnrollment(record);
    enrollment = record;
    serverSessions.setApprovedEnvironmentId(enrollment.approvedEnvironmentId);
    log("agent-enrolled", {
      agentId: enrollment.agentId,
      fingerprint: enrollment.fingerprint,
      environmentId: enrollment.approvedEnvironmentId,
      controller: enrollment.controllerOrigin,
      approveAt: `${enrollment.controllerOrigin}/controller/servers`,
    });
    return enrollment;
  }

  const scheduleReconnect = () => {
    if (stopped || revoked || !enrollment || reconnectTimer) return;
    const rejected = lastAuthReason === "rejected";
    const delay = rejected ? rejectedRetryMs : backoffMs;
    backoffMs = Math.min(backoffMs * 2, backoffMaxMs);
    // Keep reconnectTimer ref'd so a standalone `kiroshi-service agent` process stays alive while
    // waiting for owner approval or Controller recovery; `stop()` explicitly clears it.
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (rejected) {
        // A fresh signed enrollment restores the discarded public key only after an owner allows it.
        try {
          await enroll();
          lastAuthReason = null;
          backoffMs = backoffBaseMs;
        } catch {
          scheduleReconnect();
          return;
        }
      }
      connectOnce();
    }, delay);
  };

  function connectOnce() {
    if (stopped || revoked || !enrollment || activeConn) return;
    const ws = openSocket();
    const trace = recordTranscripts ? { kind: "connect", agentId: enrollment.agentId, frames: [] } : null;
    if (trace) transcripts.push(trace);

    const conn = {
      ws,
      phase: "start", // start | authenticating | authenticated | reconciling | reconciled | closed
      protocol: null,
      agentChallenge: null,
      agentSeq: 0,
      controllerSeq: 0,
      missedHeartbeats: 0,
      heartbeatTimer: null,
      handshakeTimer: null,
      installationTimer: null,
      activePlugins: new Set(),
      latestAssignmentRevision: -1,
      packageRequests: new Map(), // integrity -> { chunks: Map<offset, Buffer>, resolve, reject, timer }
      invocations: new Map(), // invocationId -> running invocation entry
      toolCalls: new Map(),
      pendingThreadOps: new Map(), // requestId -> AbortController
      completedInvocations: new Set(), // invocationIds that sent `result` (awaiting possible crossing `cancel`)
      terminatedInvocations: new Set(), // invocationIds that already sent `terminated`
      sendFrame(message) {
        if (!isAgentValue("AgentMessage", message, conn.protocol ?? undefined)) {
          log("agent-client-invalid-frame", { type: message?.type });
          return false;
        }
        if (trace) trace.frames.push({ from: "agent", message });
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(message));
          return true;
        }
        return false;
      },
      sendEvent(pairingId, event) {
        const message = { type: "event", ...(pairingId !== undefined && { pairingId }), event };
        if (isAgentValue("ThreadEventMessage", message, conn.protocol ?? undefined)) conn.sendFrame(message);
      },
      sendHeartbeat(observation) {
        if (conn.phase !== "reconciled" || ws.readyState !== WebSocket.OPEN) return;
        conn.agentSeq += 1;
        conn.sendFrame({ type: "heartbeat", seq: conn.agentSeq, server: observation });
      },
      interruptAllForServerLoss() {
        for (const inv of [...conn.invocations.values()]) {
          inv.triggerStop("server_lost");
        }
        for (const ac of [...conn.pendingThreadOps.values()]) {
          if (!ac.signal.aborted) ac.abort();
        }
        conn.pendingThreadOps.clear();
      },
      stopTimers() {
        clearTimeout(conn.installationTimer);
        if (conn.handshakeTimer) {
          clearTimeout(conn.handshakeTimer);
          conn.handshakeTimer = null;
        }
        if (conn.heartbeatTimer) {
          clearInterval(conn.heartbeatTimer);
          conn.heartbeatTimer = null;
        }
      },
    };
    activeConn = conn;

    const fetchTarballOverWs = (integrity) =>
      new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) {
          reject(new Error("Agent WebSocket is not open."));
          return;
        }
        const existing = conn.packageRequests.get(integrity);
        if (existing) {
          existing.waiters.push({ resolve, reject });
          return;
        }
        const entry = {
          chunks: new Map(),
          waiters: [{ resolve, reject }],
          timer: setTimeout(() => {
            conn.packageRequests.delete(integrity);
            const err = new Error(`Timed out fetching package ${integrity}.`);
            for (const w of entry.waiters) w.reject(err);
          }, PACKAGE_FETCH_TIMEOUT_MS),
        };
        entry.timer.unref?.();
        conn.packageRequests.set(integrity, entry);
        conn.sendFrame({ type: "package_request", integrity });
      });

    const syncAssignment = (assignment) => {
      const done = begin("Plugins are being installed or removed.");
      const syncing = assignmentQueue.then(() => {
        if (conn.phase === "closed" || ws.readyState !== WebSocket.OPEN) return null;
        return packageStore.syncAssignment(assignment, fetchTarballOverWs);
      });
      assignmentQueue = syncing.catch(() => {}).finally(done);
      return syncing;
    };

    const handlePackageChunk = (message) => {
      const entry = conn.packageRequests.get(message.integrity);
      if (!entry) return;
      const chunkBytes = Buffer.from(message.data, "base64");
      entry.chunks.set(message.offset, chunkBytes);
      if (message.last) {
        clearTimeout(entry.timer);
        conn.packageRequests.delete(message.integrity);
        const ordered = [...entry.chunks.entries()].sort((a, b) => a[0] - b[0]).map(([, buf]) => buf);
        const full = Buffer.concat(ordered);
        for (const w of entry.waiters) w.resolve(full);
      }
    };

    /** Executes a one-shot Controller-authorized `connection.call` on this Agent without persisting credentials. */
    const performAgentConnectionCall = async (authorization, signal, deadlineAt) => {
      if (signal?.aborted) return { error: { code: "cancelled", message: "The connection call was cancelled." } };
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) return { error: { code: "timeout", message: "The invocation deadline has passed." } };
      const timeoutSignal = AbortSignal.timeout(Math.max(1, remainingMs));
      const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const headers = { "content-type": "application/json", ...(authorization.headers ?? {}) };
      if (authorization.bearerToken) headers.authorization = `Bearer ${authorization.bearerToken}`;
      try {
        if (typeof connectionExecutor === "function") {
          const res = await connectionExecutor({
            connection: authorization.connection,
            url: authorization.url,
            action: authorization.action,
            payload: authorization.payload,
            headers,
            signal: combined,
            deadlineAt,
          });
          if (combined.aborted) {
            return signal?.aborted
              ? { error: { code: "cancelled", message: "The connection call was cancelled." } }
              : { error: { code: "timeout", message: "The invocation deadline has passed." } };
          }
          return { result: res === undefined ? null : res };
        }
        const parsed = URL.parse(String(authorization.url ?? ""));
        if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.port === "0") {
          return { error: { code: "denied", reason: "grant_missing", message: "External connection destination is not valid." } };
        }
        let safeFetch;
        try {
          const connPolicy = createPairingPolicy({
            origin: new URL("https://agent-connection.invalid"),
            listen,
            boundAddress,
            allowedOrigins: [parsed.origin],
            ...(resolver ? { resolver } : {}),
          });
          safeFetch = createSafeFetch(connPolicy, { defaultTimeoutMs: Math.max(1, remainingMs) });
        } catch {
          return { error: { code: "denied", reason: "grant_missing", message: "External connection destination is not permitted by Agent destination policy." } };
        }
        const response = await safeFetch(authorization.url, {
          method: "POST",
          headers,
          body: JSON.stringify({ action: authorization.action, payload: authorization.payload }),
          signal: combined,
        });
        if (!response.ok) {
          return { error: { code: "backend_failed", message: `External connection answered with status ${response.status}.` } };
        }
        return { result: await response.json().catch(() => null) };
      } catch (error) {
        if (signal?.aborted) return { error: { code: "cancelled", message: "The connection call was cancelled." } };
        if (timeoutSignal.aborted) return { error: { code: "timeout", message: "The invocation deadline has passed." } };
        return { error: { code: "backend_failed", message: connectionFailure(authorization.connection, error) } };
      }
    };

    const runDispatchedInvocation = (message) => {
      const resolved = packageStore.acquireBackend(message.plugin.pluginId, message.plugin.version);
      if (!resolved) {
        conn.sendFrame({ type: "dispatch_refused", invocationId: message.invocationId, reason: "not_assigned" });
        return;
      }
      const exported = message.tool && tools.find(message);
      const operation = message.tool
        ? exported && message.thread.environmentId === message.environmentId && message.revision === conn.latestAssignmentRevision &&
          { pluginId: message.plugin.pluginId, name: message.tool, input: exported.descriptor.inputSchema, result: {} }
        : resolved.manifest.backend.operations.find((op) => op.name === message.operation);
      if (!operation) {
        resolved.release();
        conn.sendFrame({ type: "dispatch_refused", invocationId: message.invocationId, reason: "not_assigned" });
        return;
      }

      conn.sendFrame({ type: "dispatch_accepted", invocationId: message.invocationId });
      const deadlineAt = Date.parse(message.deadlineAt);
      let stopReason = null;
      let progress = "in_worker";
      const pendingHostRequests = new Map(); // requestId -> { resolveResume, onPerform, abort }
      let resolveFinished;
      const finishedPromise = new Promise((done) => {
        resolveFinished = done;
      });

      const sendTerminatedOnce = (finalProgress) => {
        if (conn.terminatedInvocations.has(message.invocationId)) return;
        conn.terminatedInvocations.add(message.invocationId);
        if (conn.phase === "reconciled" && ws.readyState === WebSocket.OPEN) {
          conn.sendFrame({ type: "terminated", invocationId: message.invocationId, progress: finalProgress });
        } else {
          const existing = store.readTerminatedReports();
          if (!existing.some((item) => item.invocationId === message.invocationId)) {
            const reportProgress = finalProgress === "ended" ? "result_unreported" : finalProgress;
            try {
              store.writeTerminatedReports([...existing, { invocationId: message.invocationId, progress: reportProgress }]);
            } catch (error) {
              logFailure(log, "agent-report-not-stored", error, { invocationId: message.invocationId });
            }
          }
        }
      };

      const invEntry = {
        invocationId: message.invocationId,
        finishedPromise,
        triggerStop(reason) {
          if (stopReason !== null) return;
          stopReason = reason;
          for (const pending of [...pendingHostRequests.values()]) {
            pending.abort(reason);
          }
          pendingHostRequests.clear();
          if (reason === "cancelled") workerHost.cancel(message.invocationId);
          else if (reason === "timeout") workerHost.expire(message.invocationId);
          else workerHost.interrupt(message.invocationId, reason);
        },
        onHostPerform(requestId, authorization) {
          const pending = pendingHostRequests.get(requestId);
          pending?.onPerform(authorization);
        },
        onResume(requestId, outcome) {
          const pending = pendingHostRequests.get(requestId);
          if (!pending) return;
          pendingHostRequests.delete(requestId);
          pending.resolveResume(outcome);
        },
      };
      conn.invocations.set(message.invocationId, invEntry);
      const done = begin("A plugin works on a call.");

      void (async () => {
        try {
          const res = await workerHost.invoke({
            invocationId: message.invocationId,
            ...(message.recordId !== undefined ? { recordId: message.recordId } : {}),
            callId: message.invocationId,
            userId: message.caller.userId,
            pluginId: message.plugin.pluginId,
            runtime: resolved.runtime,
            packageDir: resolved.packageDir,
            modulePath: resolved.modulePath,
            toolSettings: exported?.settings,
            operation,
            input: message.input,
            targetResolved: {
              kind: "agent",
              agentId: enrollment.agentId,
              environmentId: enrollment.approvedEnvironmentId,
              ...(enrollment.serverLabel ? { label: enrollment.serverLabel } : {}),
            },
            ...(message.thread ? { thread: message.thread } : {}),
            deadlineAt: Number.isFinite(deadlineAt) ? deadlineAt : Date.now() + 30_000,
            hostOperation({ requestId, operation: hostOpName, input: hostInput, signal: opSignal, deadlineAt: opDeadline }) {
              if (stopReason !== null || conn.phase !== "reconciled" || ws.readyState !== WebSocket.OPEN) {
                return Promise.resolve({ error: { code: "interrupted", reason: "connection_lost", target: { kind: "server", environmentId: enrollment.approvedEnvironmentId }, message: "Connection closed." } });
              }
              if (!protocolDefinesHostOperation(conn.protocol, hostOpName)) {
                return Promise.resolve({ error: { code: "backend_failed", message: `The Controller speaks Agent protocol ${conn.protocol}, which does not define ${hostOpName}.` } });
              }
              progress = "waiting_host_operation";
              return new Promise((resolve) => {
                let done = false;
                const localAbort = new AbortController();
                const finish = (outcome) => {
                  if (done) return;
                  done = true;
                  pendingHostRequests.delete(requestId);
                  progress = "in_worker";
                  resolve(outcome);
                };
                const onAbort = () => {
                  if (!localAbort.signal.aborted) localAbort.abort();
                  finish({ error: { code: "cancelled", message: "The host operation was cancelled." } });
                };
                opSignal?.addEventListener("abort", onAbort, { once: true });

                pendingHostRequests.set(requestId, {
                  resolveResume(outcome) {
                    opSignal?.removeEventListener("abort", onAbort);
                    finish(outcome);
                  },
                  abort() {
                    opSignal?.removeEventListener("abort", onAbort);
                    if (!localAbort.signal.aborted) localAbort.abort();
                    finish({ error: { code: "interrupted", reason: stopReason ?? "connection_lost", target: { kind: "server", environmentId: enrollment.approvedEnvironmentId }, message: "Invocation stopped." } });
                  },
                  onPerform(authorization) {
                    void (async () => {
                      let outcome;
                      if (authorization?.kind === "thread") {
                        outcome = await serverSessions.performThreadHostOp({
                          pairingId: authorization.pairingId,
                          operation: authorization.operation,
                          threadId: authorization.threadId,
                          only: authorization.only,
                          command: authorization.command,
                          args: authorization.args,
                          signal: localAbort.signal,
                        });
                      } else if (authorization?.kind === "connection.call") {
                        outcome = await performAgentConnectionCall(authorization, localAbort.signal, opDeadline);
                      } else {
                        outcome = { error: { code: "backend_failed", message: "Unsupported Agent host_perform authorization." } };
                      }
                      if (conn.phase === "reconciled" && ws.readyState === WebSocket.OPEN) {
                        conn.sendFrame({ type: "host_outcome", invocationId: message.invocationId, requestId, outcome });
                      }
                    })();
                  },
                });

                conn.sendFrame({
                  type: "host_request",
                  invocationId: message.invocationId,
                  requestId,
                  operation: hostOpName,
                  input: hostInput,
                });
              });
            },
          });

          if (stopReason !== null) {
            sendTerminatedOnce(res?.progress === "not_started" ? "in_worker" : res?.progress ?? progress);
            return;
          }

          if (conn.phase === "reconciled" && ws.readyState === WebSocket.OPEN) {
            const wireOutcome = res.outcome === "result" ? { result: res.result.result } : { error: res.error };
            conn.completedInvocations.add(message.invocationId);
            conn.sendFrame({ type: "result", invocationId: message.invocationId, outcome: wireOutcome });
          } else {
            sendTerminatedOnce("result_unreported");
          }
        } catch {
          if (stopReason !== null) sendTerminatedOnce(progress);
          else if (conn.phase === "reconciled" && ws.readyState === WebSocket.OPEN) {
            conn.completedInvocations.add(message.invocationId);
            conn.sendFrame({ type: "result", invocationId: message.invocationId, outcome: { error: backendFailed() } });
          }
        } finally {
          conn.invocations.delete(message.invocationId);
          done();
          resolved.release();
          resolveFinished();
        }
      })();
    };

    /** Why this Agent runs nothing for a dispatch or a check, or null when it does. */
    const whyRefused = (message) => {
      if (message.agentId !== enrollment.agentId) return "wrong_agent";
      if (message.environmentId !== enrollment.approvedEnvironmentId) return "wrong_server";
      if (!conn.activePlugins.has(pluginVersionKey(message.plugin))) return "not_assigned";
      const { state, environmentId, ownSession } = serverSessions.observation();
      if (message.tool && !ownSession) return "server_not_confirmed";
      return state !== "confirmed" || environmentId !== enrollment.approvedEnvironmentId ? "server_not_confirmed" : null;
    };

    /** Answers what is left to do on this host for a plugin. Only the operation that its manifest names as its check runs. */
    const answerCheck = async (message) => {
      const { invocationId, plugin, operation } = message;
      const backend = packageStore.acquireBackend(plugin.pluginId, plugin.version);
      let releasedByRunner = false;
      try {
        const refused = whyRefused(message) ?? (backend?.manifest.backend.check === operation ? null : "not_assigned");
        const answer = (outcome) => {
          if (conn.phase === "reconciled" && ws.readyState === WebSocket.OPEN) conn.sendFrame({ type: "check_result", invocationId, outcome });
        };
        if (refused !== null) {
          const reason = refused === "server_not_confirmed" ? "server_unconfirmed" : "not_assigned";
          return answer({ error: { code: "unavailable", reason, target: { kind: "server", environmentId: message.environmentId }, message: `The Agent refused the check (${refused}).` } });
        }
        const target = { kind: "agent", agentId: enrollment.agentId, environmentId: enrollment.approvedEnvironmentId };
        const done = begin("A plugin checks what is left to do on this server.");
        const running = runCheck(workerHost, { invocationId, pluginId: plugin.pluginId, backend, target })
          .catch(() => ({ error: backendFailed() }))
          .finally(() => {
            conn.invocations.delete(invocationId);
            done();
            backend.release();
          });
        releasedByRunner = true;
        // It stops with every other worker when the Agent is revoked, or loses its server or the connection.
        conn.invocations.set(invocationId, { finishedPromise: running, triggerStop: (reason) => workerHost.interrupt(invocationId, reason) });
        const outcome = await running;
        answer(outcome);
      } finally {
        if (!releasedByRunner) backend?.release();
      }
    };

    conn.handshakeTimer = setTimeout(() => {
      if (conn.phase !== "reconciled" && conn.phase !== "closed") {
        ws.terminate();
      }
    }, handshakeMs);
    conn.handshakeTimer.unref?.();

    const failProtocol = (message) => {
      if (conn.phase !== "closed") {
        conn.sendFrame({ type: "protocol_error", message });
        conn.phase = "closed";
      }
      ws.close(1002, "protocol_error");
    };

    const startHeartbeatLoop = () => {
      if (conn.heartbeatTimer) return;
      conn.heartbeatTimer = setInterval(() => {
        if (conn.phase !== "reconciled" || ws.readyState !== WebSocket.OPEN) return;
        conn.missedHeartbeats += 1;
        if (conn.missedHeartbeats > MISSED_HEARTBEATS_LIMIT) {
          log("agent-controller-heartbeat-timeout", { agentId: enrollment.agentId });
          ws.terminate();
          return;
        }
        conn.sendHeartbeat(serverSessions.observation());
      }, heartbeatMs);
      conn.heartbeatTimer.unref?.();
    };

    ws.on("open", () => {
      conn.sendFrame({ type: "hello", protocol: protocolVersion });
    });

    // Retry only a disk-space failure, and only while this connection still owns the assignment.
    function retryIfFull(message, result) {
      clearTimeout(conn.installationTimer);
      if (!result.rejected.some(({ reason }) => reason === "disk_full")) return;
      conn.installationTimer = setTimeout(() => {
        if (!revoked && conn.phase === "reconciled" && conn.latestAssignmentRevision === message.revision) void install(message);
      }, installationRetryMs);
      conn.installationTimer.unref?.();
    }

    async function install(message) {
      tools.cancelDiscovery();
      try {
        const syncResult = await syncAssignment(message.assignment);
        if (!syncResult || conn.phase !== "reconciled" || ws.readyState !== WebSocket.OPEN) return;
        if (revoked || message.revision !== conn.latestAssignmentRevision) return;
        conn.activePlugins = new Set(syncResult.active.map(pluginVersionKey));
        conn.sendFrame({ type: "assignment_ack", revision: message.revision, active: syncResult.active });
        retryIfFull(message, syncResult);
        tools.discover(message.assignment, syncResult.active, packageStore, workerHost);
      } catch (error) {
        log("agent-assignment-sync-failed", { agentId: enrollment.agentId, message: error?.message });
      }
    }

    const handleMessage = async (raw, binary) => {
      if (conn.phase === "closed") return;
      let message;
      try {
        message = binary ? undefined : JSON.parse(raw.toString("utf8"));
      } catch {
        message = undefined;
      }
      if (!isAgentValue("ControllerMessage", message, conn.protocol ?? undefined)) {
        failProtocol("Received an invalid Controller message.");
        return;
      }
      if (trace) trace.frames.push({ from: "controller", message });

      if (message.type === "protocol_error") {
        conn.phase = "closed";
        ws.close(1002, "peer_protocol_error");
        return;
      }

      if (conn.phase === "start") {
        if (message.type === "version_mismatch") {
          protocolMismatch = { received: message.received, supported: message.supported };
          log("agent-version-mismatch", { agentId: enrollment.agentId, received: message.received, supported: message.supported });
          conn.phase = "closed";
          ws.close(1008, "version_mismatch");
          return;
        }
        if (message.type !== "welcome" || !negotiateVersion(SUPPORTED_VERSIONS, message.protocol)) {
          failProtocol("Expected welcome with a supported protocol version.");
          return;
        }
        conn.protocol = message.protocol;
        conn.phase = "authenticating";
        conn.agentChallenge = generateChallenge();
        const signature = signChallenge(store.identity.key, "agent", message.challenge);
        conn.sendFrame({
          type: "authenticate",
          agentId: enrollment.agentId,
          signature,
          challenge: conn.agentChallenge,
        });
        return;
      }

      if (conn.phase === "authenticating") {
        if (message.type === "authentication_failed") {
          lastAuthReason = message.reason;
          log("agent-auth-failed", { agentId: enrollment.agentId, reason: message.reason });
          if (message.reason === "revoked") {
            revoked = true;
            await tools.remove();
            await serverSessions.close();
          }
          conn.phase = "closed";
          ws.close(1008, message.reason);
          return;
        }
        if (message.type !== "authenticated") {
          failProtocol("Expected authenticated or authentication_failed.");
          return;
        }
        if (!verifyChallenge(enrollment.controllerKey, "controller", conn.agentChallenge, message.signature)) {
          log("agent-controller-identity-mismatch", { agentId: enrollment.agentId });
          failProtocol("Controller failed to prove its pinned identity key.");
          return;
        }
        lastAuthReason = null;
        conn.phase = "authenticated";
        serverSessions.setApprovedEnvironmentId(enrollment.approvedEnvironmentId);
        const serverObs = await serverSessions.startAll({ settleMs: 1_000, ownSession: protocolDefinesOwnSession(conn.protocol) });
        lastServerState = serverObs.state;
        if (conn.phase !== "authenticated" || ws.readyState !== WebSocket.OPEN) return;
        conn.phase = "reconciling";
        const lastUpdateOutcome = updates.lastOutcome();
        const journalReports = [...store.readJournalReports(), ...workerHost.pendingJournalReports()];
        conn.sendFrame({
          type: "report",
          runtime: { ...localRuntime(), kiroshi: version },
          reach: [...reach],
          server: serverObs,
          installed: packageStore.activePlugins(),
          journal: journalReports,
          terminated: store.readTerminatedReports(),
          deletions: store.readPendingDeletions(),
          ...(protocolDefinesAgentUpdate(conn.protocol) && { updateSupport: updates.support, ...(lastUpdateOutcome && { lastUpdateOutcome }) }),
        });
        return;
      }

      if (message.type === "heartbeat") {
        if (message.seq !== conn.controllerSeq + 1) {
          failProtocol(`Out-of-order Controller heartbeat ${message.seq} after ${conn.controllerSeq}.`);
          return;
        }
        conn.controllerSeq = message.seq;
        conn.missedHeartbeats = 0;
        return;
      }

      if (message.type === "package_chunk") {
        handlePackageChunk(message);
        return;
      }

      if (conn.phase === "reconciling") {
        if (message.type !== "reconcile") {
          failProtocol("Expected reconcile after report.");
          return;
        }
        if (message.agentId !== enrollment.agentId) {
          failProtocol(`Reconcile named ${message.agentId}, not ${enrollment.agentId}.`);
          return;
        }

        // Delete only reports and deletion acks that the Controller explicitly acknowledged.
        const ackJournal = new Set(message.acknowledged.journal);
        if (ackJournal.size > 0) {
          store.writeJournalReports(store.readJournalReports().filter((item) => !ackJournal.has(item.entryId)));
          workerHost.acknowledgeJournalReports([...ackJournal]);
        }
        const ackTerminated = new Set(message.acknowledged.terminated);
        if (ackTerminated.size > 0) {
          store.writeTerminatedReports(store.readTerminatedReports().filter((item) => !ackTerminated.has(item.invocationId)));
        }
        const ackDeletions = new Set(message.acknowledged.deletions);
        if (ackDeletions.size > 0) {
          store.writePendingDeletions(store.readPendingDeletions().filter((item) => !ackDeletions.has(item.pairingId)));
        }

        // Update approved server identity if an owner approved a server change (`agent.identity`).
        if (message.environmentId !== enrollment.approvedEnvironmentId) {
          const moved = { ...enrollment, approvedEnvironmentId: message.environmentId };
          store.writeEnrollment(moved);
          enrollment = moved;
        }
        serverSessions.setApprovedEnvironmentId(message.environmentId);

        // End every pairing the Controller instructed AND any locally held pairing absent from the
        // Controller's granted list in strict 4-step order before reporting reconciled and readiness.
        const grantedIds = new Set(message.pairings.map((grant) => grant.pairingId));
        const explicitEndIds = new Set(message.endPairings);
        const ungrantedIds = serverSessions.heldPairingIds().filter((id) => !grantedIds.has(id) && !explicitEndIds.has(id));
        suppressObservationSend = true;
        const deletions = [];
        try {
          for (const pairingId of message.endPairings) {
            const ack = await serverSessions.endHeldPairing(pairingId);
            pendingSessionRejections.delete(pairingId);
            deletions.push(ack);
          }
          for (const pairingId of ungrantedIds) {
            const ack = await serverSessions.endHeldPairing(pairingId);
            pendingSessionRejections.delete(pairingId);
            deletions.push(ack);
            log("agent-ungranted-pairing-ended", { agentId: enrollment.agentId, pairingId, sessionId: ack.sessionId });
          }
        } finally {
          suppressObservationSend = false;
        }

        // Sync assigned backend packages from Controller-supplied hashed tarballs BEFORE reporting
        // `reconciled`, removing any plugins withdrawn while this Agent was disconnected.
        let syncResult;
        try {
          syncResult = await syncAssignment(message.assignment);
        } catch (error) {
          log("agent-assignment-sync-failed", { agentId: enrollment.agentId, message: error?.message });
          ws.close(1011, "assignment_sync_failed");
          return;
        }
        if (!syncResult || conn.phase !== "reconciling" || ws.readyState !== WebSocket.OPEN) return;
        clearTimeout(conn.handshakeTimer);
        conn.handshakeTimer = null;
        conn.phase = "reconciled";
        conn.latestAssignmentRevision = message.revision;
        conn.activePlugins = new Set(syncResult.active.map(pluginVersionKey));
        backoffMs = backoffBaseMs;

        const serverObs = serverSessions.observation();
        lastServerState = serverObs.state;
        conn.sendFrame({
          type: "reconciled",
          revision: message.revision,
          active: syncResult.active,
          server: serverObs,
          deletions,
        });
        // Send initial heartbeat immediately after reconciled so Controller has live sequence 1.
        conn.sendHeartbeat(serverObs);
        updates.reconciled();
        startHeartbeatLoop();
        retryIfFull(message, syncResult);
        tools.discover(message.assignment, syncResult.active, packageStore, workerHost);
        // Flush any definitive stock-session rejections learned while reconnecting or offline for
        // pairings that the Controller still grants.
        const heldAfterReconcile = new Set(serverSessions.heldPairingIds());
        for (const [pairingId, rejection] of [...pendingSessionRejections.entries()]) {
          if (!grantedIds.has(pairingId) || !heldAfterReconcile.has(pairingId)) {
            pendingSessionRejections.delete(pairingId);
            continue;
          }
          conn.sendFrame({
            type: "session_rejected",
            pairingId: rejection.pairingId,
            sessionId: rejection.sessionId,
            cause: rejection.cause,
          });
        }
        for (const { pairingId, event, at } of heldCreations.splice(0)) {
          const held = pairingId === undefined ? serverObs.ownSession : grantedIds.has(pairingId) && heldAfterReconcile.has(pairingId);
          if (held && Date.now() - at < TRIGGER_WAIT_MS && event.environmentId === message.environmentId) conn.sendEvent(pairingId, event);
        }
        log("agent-reconciled", { agentId: enrollment.agentId, revision: message.revision, serverState: serverObs.state, active: syncResult.active.length });
        return;
      }

      if (conn.phase !== "reconciled") return;
      // This Agent restarts for an update. The Controller heard so before it can miss an answer, and the connection closes next.
      if (!accepting && ["dispatch", "check", "pair", "end_pairing", "assignment", "thread_perform"].includes(message.type)) return;

      switch (message.type) {
        case "agent_update":
          return updates.request(message);
        case "agent_update_cancel":
          return updates.cancel(message.attemptId);
        case "pair": {
          const done = begin("A person is being connected to this server.");
          suppressObservationSend = true;
          let outcome;
          try {
            outcome = await serverSessions.pair({
              pairingId: message.pairingId,
              userId: message.userId,
              pairingToken: message.pairingToken,
              expectedEnvironmentId: enrollment.approvedEnvironmentId,
            });
          } finally {
            suppressObservationSend = false;
            done();
          }
          if (conn.phase !== "reconciled" || ws.readyState !== WebSocket.OPEN) {
            if (outcome.ok) {
              await serverSessions.endHeldPairing(message.pairingId);
            }
            return;
          }
          if (outcome.ok) {
            conn.sendFrame({
              type: "paired",
              pairingId: message.pairingId,
              environmentId: outcome.environmentId,
              sessionId: outcome.sessionId,
              ...(outcome.tokenExpiry ? { tokenExpiry: outcome.tokenExpiry } : {}),
            });
            conn.sendHeartbeat(serverSessions.observation());
          } else {
            conn.sendFrame({
              type: "pairing_failed",
              pairingId: message.pairingId,
              reason: outcome.reason,
              ...(outcome.expected ? { expected: outcome.expected } : {}),
              ...(outcome.observed ? { observed: outcome.observed } : {}),
              ...(outcome.deletion ? { deletion: outcome.deletion } : {}),
            });
          }
          return;
        }
        case "end_pairing": {
          const done = begin("A person's connection to this server is being ended.");
          suppressObservationSend = true;
          let ack;
          try {
            ack = await serverSessions.endHeldPairing(message.pairingId);
            pendingSessionRejections.delete(message.pairingId);
          } finally {
            suppressObservationSend = false;
            done();
          }
          if (conn.phase === "reconciled" && ws.readyState === WebSocket.OPEN) {
            conn.sendFrame({ type: "pairing_ended", deletion: ack });
            conn.sendHeartbeat(serverSessions.observation());
          } else {
            const pending = store.readPendingDeletions();
            store.writePendingDeletions([...pending, ack]);
          }
          return;
        }
        case "tool_result":
          conn.toolCalls.get(message.requestId)?.(message.outcome);
          return;
        case "revoke": {
          revoked = true;
          // Abort any Controller-originated thread ops and terminate every running worker before ending pairings.
          for (const ac of [...conn.pendingThreadOps.values()]) {
            if (!ac.signal.aborted) ac.abort();
          }
          conn.pendingThreadOps.clear();
          const running = [...conn.invocations.values()];
          for (const inv of running) inv.triggerStop("agent_revoked");
          await Promise.allSettled(running.map((inv) => inv.finishedPromise));
          suppressObservationSend = true;
          try {
            for (const pairingId of serverSessions.heldPairingIds()) {
              const ack = await serverSessions.endHeldPairing(pairingId);
              pendingSessionRejections.delete(pairingId);
              if (ws.readyState === WebSocket.OPEN) {
                conn.sendFrame({ type: "pairing_ended", deletion: ack });
              }
            }
          } finally {
            suppressObservationSend = false;
          }
          await tools.remove();
          await serverSessions.close();
          log("agent-revoked", { agentId: enrollment.agentId });
          conn.phase = "closed";
          ws.close(1000, "revoked");
          return;
        }
        case "assignment": {
          clearTimeout(conn.installationTimer);
          conn.latestAssignmentRevision = message.revision;
          await install(message);
          return;
        }
        case "dispatch": {
          const reason = whyRefused(message);
          if (reason !== null) {
            conn.sendFrame({ type: "dispatch_refused", invocationId: message.invocationId, reason });
            return;
          }
          runDispatchedInvocation(message);
          return;
        }
        case "check":
          return answerCheck(message);
        case "host_perform": {
          const inv = conn.invocations.get(message.invocationId);
          inv?.onHostPerform(message.requestId, message.authorization);
          return;
        }
        case "thread_perform": {
          const ac = new AbortController();
          conn.pendingThreadOps.set(message.requestId, ac);
          const done = begin("A plugin reads or changes a thread.");
          void (async () => {
            try {
              const outcome = await serverSessions.performThreadHostOp({
                pairingId: message.pairingId,
                operation: message.operation,
                threadId: message.threadId,
                only: message.only,
                command: message.command,
                args: message.args,
                signal: ac.signal,
              });
              if (conn.phase === "reconciled" && ws.readyState === WebSocket.OPEN) {
                conn.sendFrame({ type: "thread_outcome", requestId: message.requestId, outcome });
              }
            } finally {
              conn.pendingThreadOps.delete(message.requestId);
              done();
            }
          })();
          return;
        }
        case "resume": {
          const inv = conn.invocations.get(message.invocationId);
          inv?.onResume(message.requestId, message.outcome);
          return;
        }
        case "cancel": {
          const inv = conn.invocations.get(message.invocationId);
          if (inv) {
            inv.triggerStop(message.reason === "cancelled" ? "cancelled" : message.reason === "timeout" ? "timeout" : message.reason);
            return;
          }
          // If a result crossed this cancel in flight, answer `terminated` with progress `ended` once.
          if (conn.completedInvocations.has(message.invocationId) && !conn.terminatedInvocations.has(message.invocationId)) {
            conn.terminatedInvocations.add(message.invocationId);
            conn.sendFrame({ type: "terminated", invocationId: message.invocationId, progress: "ended" });
          }
          return;
        }
        default:
          failProtocol(`Unexpected Controller message ${message.type}.`);
      }
    };

    ws.on("message", (raw, binary) =>
      handleMessage(raw, binary).catch((error) => {
        // A write failed, as on a full disk. The next connection reconciles from the start.
        logFailure(log, "agent-message-failed", error, { agentId: enrollment.agentId });
        ws.close(1011, "not_stored");
      }));

    ws.on("error", (error) => {
      log("agent-connection-error", { agentId: enrollment?.agentId, message: error.message });
    });

    ws.on("close", () => {
      conn.stopTimers();
      conn.phase = "closed";
      for (const resolve of conn.toolCalls.values()) resolve({ error: interruptedError("connection_lost", { kind: "controller" }) });
      conn.toolCalls.clear();
      for (const [integrity, entry] of [...conn.packageRequests.entries()]) {
        clearTimeout(entry.timer);
        conn.packageRequests.delete(integrity);
        const err = new Error("Agent connection closed while fetching package.");
        for (const w of entry.waiters) w.reject(err);
      }
      for (const inv of [...conn.invocations.values()]) {
        inv.triggerStop("connection_lost");
      }
      for (const ac of [...conn.pendingThreadOps.values()]) {
        if (!ac.signal.aborted) ac.abort();
      }
      conn.pendingThreadOps.clear();
      if (activeConn === conn) activeConn = null;
      updates.disconnected();
      if (!stopped && !revoked) scheduleReconnect();
    });
  }

  const scheduleEnrollRetry = () => {
    if (stopped || revoked || enrollment || enrollTimer) return;
    const delay = enrollBackoffMs;
    enrollBackoffMs = Math.min(enrollBackoffMs * 2, backoffMaxMs);
    enrollTimer = setTimeout(() => {
      enrollTimer = null;
      void tryInitialEnroll();
    }, delay);
  };

  async function tryInitialEnroll() {
    if (stopped || revoked || enrollment) return;
    try {
      await enroll();
      enrollBackoffMs = backoffBaseMs;
      if (!stopped && !configuration.enrollOnly && autoConnect) {
        connectOnce();
      }
    } catch (error) {
      if (stopped) return;
      const refused = error?.code === "enrollment_refused" && error.reason !== "too_many_pending";
      if (refused || error?.code === "version_mismatch") {
        log("agent-enroll-stopped", { code: error.code, reason: error.reason ?? error.message });
        return;
      }
      logFailure(log, "agent-enroll-retry", error, { retryInMs: enrollBackoffMs });
      scheduleEnrollRetry();
    }
  }

  if (installation) {
    const lastVersion = store.readLastVersion();
    const previousVersion = lastVersion === version ? undefined : lastVersion;
    const recordVersion = () => {
      if (lastVersion === version) return;
      if (previousVersion) log("agent-version-changed", { from: previousVersion, to: version, reason: updates.lastOutcome()?.runningVersion === version ? "update" : "the container starts another version" });
      try {
        store.writeLastVersion(version);
      } catch (error) {
        logFailure(log, "agent-version-not-stored", error);
      }
    };
    const status = () => ({
      ...(previousVersion && { previousVersion }),
      agent: { enrolled: Boolean(enrollment), revoked, lastAuthReason, protocolMismatch, reconciled: activeConn?.phase === "reconciled", server: serverSessions.observation().state },
    });
    try {
      localSocket = await updates.listen({ status, onKept: recordVersion });
    } catch (error) {
      // The launcher judges a trial by this socket. Any other start goes on, such as on a full disk.
      if (trialAttemptId) throw error;
      logFailure(log, "agent-local-socket-failed", error);
    }
    if (!trialAttemptId) recordVersion();
  }

  let enrollAttemptActive = false;
  if (!enrollment && autoConnect) {
    if (retryInitialEnroll) {
      // Keep combined-mode Controller serving or supervised Agent retrying while waiting for the server/Controller.
      enrollAttemptActive = true;
      void tryInitialEnroll();
    } else {
      await enroll();
    }
  }
  if (enrollment && !configuration.enrollOnly && autoConnect) {
    connectOnce();
  }
  if (enrollment || enrollAttemptActive) {
    log("agent-ready", {
      version,
      enrolled: Boolean(enrollment),
      enrolling: !enrollment && enrollAttemptActive,
      agentId: enrollment?.agentId ?? null,
      fingerprint: store.identity.fingerprint,
      controller: configuration.controller.origin,
      server: configuration.server,
    });
  }

  return {
    identity: store.identity,
    store,
    enrollment: () => enrollment,
    status() {
      return {
        enrolled: Boolean(enrollment),
        agentId: enrollment?.agentId ?? null,
        fingerprint: store.identity.fingerprint,
        revoked,
        lastAuthReason,
        protocolMismatch,
        connected: Boolean(activeConn && activeConn.ws.readyState === WebSocket.OPEN && activeConn.phase !== "start" && activeConn.phase !== "authenticating"),
        reconciled: Boolean(activeConn && activeConn.phase === "reconciled"),
        server: serverSessions.observation(),
        heldPairings: serverSessions.heldPairingIds(),
        activePlugins: packageStore.activePlugins(),
      };
    },
    packageStore,
    workerHost,
    async enroll() {
      const record = await enroll();
      if (!stopped && !configuration.enrollOnly && autoConnect) connectOnce();
      return record;
    },
    connect() {
      if (!stopped && !revoked && enrollment) connectOnce();
    },
    probeServer: () => serverSessions.probeNow(),
    transcripts: () => transcripts,
    async stop() {
      stopped = true;
      updates.close();
      localSocket?.close();
      if (enrollTimer) {
        clearTimeout(enrollTimer);
        enrollTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (activeConn) {
        const closing = activeConn;
        activeConn = null;
        closing.stopTimers();
        closing.phase = "closed";
        if (closing.ws.readyState === WebSocket.OPEN || closing.ws.readyState === WebSocket.CONNECTING) {
          await new Promise((done) => {
            closing.ws.once("close", done);
            closing.ws.close(1000, "stopping");
            setTimeout(() => {
              closing.ws.terminate();
              done();
            }, 500).unref?.();
          });
        }
      }
      await tools.close();
      await serverSessions.close();
    },
  };
}
