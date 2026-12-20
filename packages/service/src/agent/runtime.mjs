// Kiroshi Agent runtime: manages enrollment, mutual Ed25519 authentication against the pinned
// Controller identity key, capped exponential backoff reconnection, reconciliation, heartbeats,
// authenticated T3 Code server confirmation, pairing custody, thread event forwarding, and
// revocation handling. Starts no inbound HTTP server, frontend, or scheduler.
import { readFileSync } from "node:fs";

import { AGENT_PROTOCOL_VERSION, isAgentValue, negotiateVersion } from "@wyrd-company/kiroshi-service-contract";
import WebSocket from "ws";

import { AGENT_HEARTBEAT_MS, AGENT_WS_PATH } from "../extensions/agents.mjs";
import { generateChallenge, localRuntime, signChallenge, verifyChallenge } from "./crypto.mjs";
import { createAgentServerSessions } from "./server-sessions.mjs";
import { openAgentStore } from "./store.mjs";

const SUPPORTED_VERSIONS = [AGENT_PROTOCOL_VERSION];
const DEFAULT_BACKOFF_BASE_MS = 250;
const DEFAULT_BACKOFF_MAX_MS = 10_000;
const DEFAULT_HANDSHAKE_MS = 10_000;
const MISSED_HEARTBEATS_LIMIT = 3;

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
    backoffMaxMs = DEFAULT_BACKOFF_MAX_MS,
    handshakeMs = DEFAULT_HANDSHAKE_MS,
    probeMs = 5_000,
    retryBaseMs = 250,
    retryMaxMs = 5_000,
    protocolVersion = AGENT_PROTOCOL_VERSION,
    autoConnect = true,
    retryInitialEnroll = false,
    recordTranscripts = false,
    log = () => {},
  } = {},
) {
  const store = openAgentStore(configuration.state);
  let enrollment = store.readEnrollment();
  const ca = configuration.caCertFile ? readFileSync(configuration.caCertFile) : tlsOptions.ca;

  let stopped = false;
  let revoked = false;
  let activeConn = null;
  let reconnectTimer = null;
  let enrollTimer = null;
  let backoffMs = backoffBaseMs;
  let enrollBackoffMs = backoffBaseMs;
  let lastAuthReason = null;
  let protocolMismatch = null;
  let suppressObservationSend = false;
  const pendingSessionRejections = new Map();
  const transcripts = [];

  const sendObservationHeartbeat = (observation) => {
    if (suppressObservationSend) return;
    if (!activeConn || activeConn.phase !== "reconciled") return;
    activeConn.sendHeartbeat(observation);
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
        activeConn.sendFrame({ type: "event", pairingId, event });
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
   * Performs single-use enrollment against the Controller, pinning the Controller's identity key
   * and recording the pending Agent's ID and fingerprint.
   */
  async function enroll(code) {
    if (!code || typeof code !== "string") {
      throw new Error("An enrollment code from a service owner is required to enroll a new Agent.");
    }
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
          phase = "enrolling";
          agentChallenge = generateChallenge();
          const signature = signChallenge(store.identity.key, "agent", message.challenge);
          sendFrame({
            type: "enroll",
            code,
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
    enrollment = {
      agentId: enrolled.agentId,
      fingerprint: enrolled.fingerprint,
      controllerOrigin: configuration.controller.origin,
      controllerKey: enrolled.controllerKey,
      approvedEnvironmentId: descriptor.environmentId,
      serverUrl: configuration.server,
    };
    store.writeEnrollment(enrollment);
    serverSessions.setApprovedEnvironmentId(enrollment.approvedEnvironmentId);
    log("agent-enrolled", {
      agentId: enrollment.agentId,
      fingerprint: enrollment.fingerprint,
      environmentId: enrollment.approvedEnvironmentId,
      controller: enrollment.controllerOrigin,
    });
    return enrollment;
  }

  const scheduleReconnect = () => {
    if (stopped || revoked || !enrollment || reconnectTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, backoffMaxMs);
    // Keep reconnectTimer ref'd so a standalone `kiroshi-service agent` process stays alive while
    // waiting for owner approval or Controller recovery; `stop()` explicitly clears it.
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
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
      agentChallenge: null,
      agentSeq: 0,
      controllerSeq: 0,
      missedHeartbeats: 0,
      heartbeatTimer: null,
      handshakeTimer: null,
      sendFrame(message) {
        if (!isAgentValue("AgentMessage", message)) {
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
      sendHeartbeat(observation) {
        if (conn.phase !== "reconciled" || ws.readyState !== WebSocket.OPEN) return;
        conn.agentSeq += 1;
        conn.sendFrame({ type: "heartbeat", seq: conn.agentSeq, server: observation });
      },
      stopTimers() {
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

    ws.on("message", async (raw, binary) => {
      if (conn.phase === "closed") return;
      let message;
      try {
        message = binary ? undefined : JSON.parse(raw.toString("utf8"));
      } catch {
        message = undefined;
      }
      if (!isAgentValue("ControllerMessage", message)) {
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
          if (message.reason === "revoked" || message.reason === "rejected") {
            revoked = true;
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
        const serverObs = await serverSessions.startAll({ settleMs: 1_000 });
        if (conn.phase !== "authenticated" || ws.readyState !== WebSocket.OPEN) return;
        conn.phase = "reconciling";
        conn.sendFrame({
          type: "report",
          runtime: localRuntime(),
          reach: [...reach],
          server: serverObs,
          installed: [],
          journal: store.readJournalReports(),
          terminated: store.readTerminatedReports(),
          deletions: store.readPendingDeletions(),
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
          enrollment = { ...enrollment, approvedEnvironmentId: message.environmentId };
          store.writeEnrollment(enrollment);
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

        if (conn.phase !== "reconciling" || ws.readyState !== WebSocket.OPEN) return;
        clearTimeout(conn.handshakeTimer);
        conn.handshakeTimer = null;
        conn.phase = "reconciled";
        backoffMs = backoffBaseMs;

        const serverObs = serverSessions.observation();
        conn.sendFrame({
          type: "reconciled",
          revision: message.revision,
          active: [],
          server: serverObs,
          deletions,
        });
        // Send initial heartbeat immediately after reconciled so Controller has live sequence 1.
        conn.sendHeartbeat(serverObs);
        startHeartbeatLoop();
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
        log("agent-reconciled", { agentId: enrollment.agentId, revision: message.revision, serverState: serverObs.state });
        return;
      }

      if (conn.phase !== "reconciled") return;

      switch (message.type) {
        case "pair": {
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
          suppressObservationSend = true;
          let ack;
          try {
            ack = await serverSessions.endHeldPairing(message.pairingId);
            pendingSessionRejections.delete(message.pairingId);
          } finally {
            suppressObservationSend = false;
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
        case "revoke": {
          revoked = true;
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
          log("agent-revoked", { agentId: enrollment.agentId });
          conn.phase = "closed";
          ws.close(1000, "revoked");
          return;
        }
        case "assignment": {
          // No live installed plugins in Task 35; acknowledge empty active set cleanly.
          conn.sendFrame({ type: "assignment_ack", revision: message.revision, active: [] });
          return;
        }
        case "dispatch": {
          // Enforce Agent-side dispatch refusal rules even before plugin execution exists.
          const obs = serverSessions.observation();
          const reason =
            message.agentId !== enrollment.agentId
              ? "wrong_agent"
              : message.environmentId !== enrollment.approvedEnvironmentId
                ? "wrong_server"
                : obs.state !== "confirmed" || obs.environmentId !== enrollment.approvedEnvironmentId
                  ? "server_not_confirmed"
                  : "not_assigned";
          conn.sendFrame({ type: "dispatch_refused", invocationId: message.invocationId, reason });
          return;
        }
        default:
          failProtocol(`Unexpected Controller message ${message.type}.`);
      }
    });

    ws.on("error", (error) => {
      log("agent-connection-error", { agentId: enrollment?.agentId, message: error.message });
    });

    ws.on("close", () => {
      conn.stopTimers();
      conn.phase = "closed";
      if (activeConn === conn) activeConn = null;
      if (!stopped && !revoked) scheduleReconnect();
    });
  }

  const scheduleEnrollRetry = (code) => {
    if (stopped || revoked || enrollment || enrollTimer) return;
    const delay = enrollBackoffMs;
    enrollBackoffMs = Math.min(enrollBackoffMs * 2, backoffMaxMs);
    enrollTimer = setTimeout(() => {
      enrollTimer = null;
      void tryInitialEnroll(code);
    }, delay);
    enrollTimer.unref?.();
  };

  async function tryInitialEnroll(code) {
    if (stopped || revoked || enrollment) return;
    try {
      await enroll(code);
      enrollBackoffMs = backoffBaseMs;
      if (!stopped && !configuration.enrollOnly && autoConnect) {
        connectOnce();
      }
    } catch (error) {
      if (stopped) return;
      if (error?.code === "enrollment_refused" || error?.code === "version_mismatch") {
        log("agent-enroll-stopped", { code: error.code, reason: error.reason ?? error.message });
        return;
      }
      log("agent-enroll-retry", { message: error.message, retryInMs: enrollBackoffMs });
      scheduleEnrollRetry(code);
    }
  }

  if (!enrollment && configuration.enrollCode) {
    if (retryInitialEnroll) {
      // Keep combined-mode Controller serving while waiting for the local T3 Code server to come up.
      void tryInitialEnroll(configuration.enrollCode);
    } else {
      await enroll(configuration.enrollCode);
    }
  }
  if (enrollment && !configuration.enrollOnly && autoConnect) {
    connectOnce();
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
      };
    },
    async enroll(code) {
      const record = await enroll(code);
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
      await serverSessions.close();
    },
  };
}
