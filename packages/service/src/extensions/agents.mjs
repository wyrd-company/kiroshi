// Controller-side Kiroshi Agent management and the `/ws/agent` protocol endpoint.
//
// Enforces the service roles design and service contract Agent protocol 1.0:
// - Single-use, expiring enrollment codes created only by service owners (stored as SHA-256 digests).
// - Mutual Ed25519 challenge-response authentication using the Controller identity key kept beside
//   the frontend signing key (`<state>/identity/controller-key.pem`).
// - Strict schema validation (`isAgentValue`) on every inbound and outbound Agent protocol frame,
//   ordered handshake -> report -> reconcile -> reconciled -> heartbeat loop, and 3-missed-heartbeat
//   connection loss detection.
// - Owner lifecycle changes (`agent.approve` with replacement, `agent.revoke`, `agent.identity`,
//   `agent.tags`, `reach.confirm`) executed through the contract's `applyChange`.
// - Agent-mediated pairing (`pair`), pairing removal (`end_pairing`), definitive stock rejection
//   (`session_rejected`), revocation (`revoke`), and thread event routing (`routeFromAgent`).
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

import {
  AGENT_PROTOCOL_VERSION,
  agentReadiness,
  applyChange,
  completeDeletion,
  connectAgent,
  disconnectAgent,
  emptyRouter,
  isAgentValue,
  negotiateVersion,
  recordReports,
  routeFromAgent,
  visibleAgents,
} from "@wyrd-company/kiroshi-service-contract";
import { WebSocketServer } from "ws";

import {
  agentKeyFingerprint,
  generateChallenge,
  importRawPublicKey,
  loadEd25519Identity,
  localRuntime,
  signChallenge,
  verifyChallenge,
} from "../agent/crypto.mjs";
import { readRecord, writeRecord } from "./store.mjs";

export const AGENT_WS_PATH = "/ws/agent";
export const AGENT_HEARTBEAT_MS = 15_000;
export const CONTROLLER_KEY_FILE = join("identity", "controller-key.pem");
const SUPPORTED_AGENT_VERSIONS = [AGENT_PROTOCOL_VERSION];
const DEFAULT_HANDSHAKE_MS = 10_000;
const DEFAULT_PAIR_TIMEOUT_MS = 15_000;
const DEFAULT_END_WAIT_MS = 5_000;
const DEFAULT_REVOKE_WAIT_MS = 2_000;
const DEFAULT_ENROLL_TTL_SECONDS = 600;
const MAX_ENROLL_TTL_SECONDS = 24 * 60 * 60;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MISSED_HEARTBEATS_LIMIT = 3;

const digest = (value) => createHash("sha256").update(value).digest("hex");

const refuseUpgrade = (socket, status, reason) => {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

/** An error raised by Agent management routes. */
export class AgentApiError extends Error {
  constructor(status, error) {
    super(error.message);
    this.status = status;
    this.error = error;
  }
}

/**
 * Creates the Controller's Agent manager and `/ws/agent` WebSocket handler.
 */
export function createAgents({
  state,
  dir,
  origin,
  accounts,
  combined = false,
  heartbeatMs = AGENT_HEARTBEAT_MS,
  handshakeMs = DEFAULT_HANDSHAKE_MS,
  pairTimeoutMs = DEFAULT_PAIR_TIMEOUT_MS,
  endWaitMs = DEFAULT_END_WAIT_MS,
  revokeWaitMs = DEFAULT_REVOKE_WAIT_MS,
  clock = Date.now,
  log = () => {},
  recordTranscripts = false,
}) {
  const controllerIdentity = loadEd25519Identity(join(state, CONTROLLER_KEY_FILE));
  const agentsFile = join(dir, "agents.json");
  const codesFile = join(dir, "enrollment-codes.json");

  const stored = readRecord(agentsFile, {
    revision: 0,
    nextId: 1,
    agents: [],
    policies: [],
    bindings: [],
    confirmedReach: {},
    journalReports: [],
    terminationReports: [],
  });
  let codes = readRecord(codesFile, []);

  // Runtime-only connection state (never persisted as connected across restarts).
  let router = emptyRouter;
  let connectionSeq = 0;
  const connections = new Map(); // agentId -> live connection object
  const allSockets = new Set();
  const transcripts = [];
  const runtimeState = new Map(); // agentId -> { connected, reconciled, serverState, observedServer }

  let pairingsBridge = null;
  let eventsBridge = null;

  const getRuntime = (agentId) => {
    let entry = runtimeState.get(agentId);
    if (!entry) {
      entry = { connected: false, reconciled: false, serverState: "unconfirmed", observedServer: undefined };
      runtimeState.set(agentId, entry);
    }
    return entry;
  };

  for (const agent of stored.agents) getRuntime(agent.agentId);

  const saveAgents = () => writeRecord(agentsFile, stored);
  const saveCodes = () => {
    const now = clock();
    // Retain used/expired codes for 24h so replay/expiry errors remain accurate, then prune.
    const cutoff = now - 24 * 60 * 60 * 1000;
    codes = codes.filter((entry) => entry.expiresAt > cutoff);
    writeRecord(codesFile, codes);
  };

  const findStored = (agentId) => stored.agents.find((candidate) => candidate.agentId === agentId);
  const approvedForServer = (environmentId) =>
    stored.agents.find((candidate) => candidate.state === "approved" && candidate.server.environmentId === environmentId) ?? null;

  const toAgentModel = (agent) => {
    const rt = getRuntime(agent.agentId);
    return {
      agentId: agent.agentId,
      state: agent.state,
      server: agent.server,
      tags: agent.tags ?? [],
      ...(agent.runtime ? { runtime: agent.runtime } : {}),
      reach: agent.reach ?? ["agent"],
      active: agent.acknowledged?.active ?? [],
      connected: rt.connected,
      reconciled: rt.reconciled,
      serverState: rt.serverState,
      ...(rt.observedServer ? { observedServer: rt.observedServer } : {}),
      ...(agent.acknowledged ? { acknowledgedRevision: agent.acknowledged.revision } : {}),
    };
  };

  const toAgentRecord = (agent) => {
    const model = toAgentModel(agent);
    const reason = agentReadiness(model);
    return {
      agentId: agent.agentId,
      name: agent.name,
      state: agent.state,
      server: agent.server,
      fingerprint: agent.fingerprint,
      tags: [...(agent.tags ?? [])],
      ...(agent.runtime ? { runtime: agent.runtime } : {}),
      connected: model.connected,
      ready: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
      ...(agent.acknowledged ? { acknowledged: { revision: agent.acknowledged.revision, active: [...agent.acknowledged.active] } } : {}),
      ...(agent.protocolMismatch ? { protocolMismatch: agent.protocolMismatch } : {}),
    };
  };

  const controllerModel = (owners) => {
    const activePairings = pairingsBridge ? pairingsBridge.allContractPairings() : [];
    const activeSessions = pairingsBridge ? pairingsBridge.allContractSessions() : [];
    return {
      revision: stored.revision,
      owners,
      controller: {
        runtime: localRuntime(),
        reach: combined ? ["controller", "agent"] : ["controller"],
        active: [],
      },
      confirmedReach: stored.confirmedReach ?? {},
      plugins: [],
      policies: stored.policies ?? [],
      bindings: stored.bindings ?? [],
      agents: stored.agents.map(toAgentModel),
      pairings: activePairings,
      sessions: activeSessions,
    };
  };

  const wsServer = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });

  const waitForConfirm = (conn, timeoutMs = 1_500) =>
    new Promise((resolve) => {
      if (conn.agentId && getRuntime(conn.agentId).serverState === "confirmed") {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        conn.confirmWaiters.delete(onConfirm);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      const onConfirm = () => {
        clearTimeout(timer);
        conn.confirmWaiters.delete(onConfirm);
        resolve(true);
      };
      conn.confirmWaiters.add(onConfirm);
    });

  const handleSocket = (socket) => {
    allSockets.add(socket);
    connectionSeq += 1;
    const connectionId = `agent-conn-${connectionSeq}`;
    const trace = recordTranscripts ? { connectionId, agentId: null, frames: [] } : null;
    if (trace) transcripts.push(trace);

    const conn = {
      connectionId,
      socket,
      phase: "start", // start | welcomed | authenticated | reconciling | reconciled | closed
      protocol: null,
      challenge: null,
      agentId: null,
      environmentId: null,
      reconcileRevision: null,
      expectedEndPairings: new Set(),
      heldPairings: new Set(),
      pendingPairs: new Map(), // pairingId -> { resolve, reject, timer }
      pendingEnds: new Map(), // pairingId -> { resolve, timer }
      revokeWaiter: null,
      controllerSeq: 0,
      agentSeq: 0,
      missedHeartbeats: 0,
      heartbeatTimer: null,
      handshakeTimer: null,
      confirmWaiters: new Set(),
      revoking: false,
      closing: false,
    };

    const sendFrame = (message) => {
      if (!isAgentValue("ControllerMessage", message)) {
        log("agent-protocol-internal-invalid", { connectionId, type: message?.type });
        return false;
      }
      if (trace) trace.frames.push({ from: "controller", message });
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify(message));
        return true;
      }
      return false;
    };

    const failProtocol = (message) => {
      if (conn.phase !== "closed") {
        sendFrame({ type: "protocol_error", message });
        conn.phase = "closed";
      }
      socket.close(1002, "protocol_error");
    };

    const closeNormally = (code = 1000, reason = "done") => {
      conn.phase = "closed";
      conn.closing = true;
      if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
        socket.close(code, reason);
      }
    };

    const stopTimers = () => {
      if (conn.handshakeTimer) {
        clearTimeout(conn.handshakeTimer);
        conn.handshakeTimer = null;
      }
      if (conn.heartbeatTimer) {
        clearInterval(conn.heartbeatTimer);
        conn.heartbeatTimer = null;
      }
    };

    const startHeartbeatLoop = () => {
      if (conn.heartbeatTimer) return;
      conn.heartbeatTimer = setInterval(() => {
        if (conn.phase !== "reconciled" || socket.readyState !== socket.OPEN) return;
        conn.missedHeartbeats += 1;
        if (conn.missedHeartbeats > MISSED_HEARTBEATS_LIMIT) {
          log("agent-heartbeat-timeout", { agentId: conn.agentId, connectionId });
          socket.terminate();
          return;
        }
        conn.controllerSeq += 1;
        sendFrame({ type: "heartbeat", seq: conn.controllerSeq });
      }, heartbeatMs);
      conn.heartbeatTimer.unref?.();
    };

    conn.handshakeTimer = setTimeout(() => {
      if (conn.phase === "start" || conn.phase === "welcomed" || conn.phase === "authenticated") {
        failProtocol("Agent handshake timed out.");
      }
    }, handshakeMs);
    conn.handshakeTimer.unref?.();

    const applyServerObservation = (agent, observation) => {
      const rt = getRuntime(agent.agentId);
      const wasConfirmed = rt.serverState === "confirmed";
      rt.serverState = observation.state;
      if (observation.state === "changed" && observation.environmentId) {
        rt.observedServer = {
          environmentId: observation.environmentId,
          label: observation.environmentId,
          platform: agent.server.platform,
        };
      } else {
        rt.observedServer = undefined;
      }
      if (wasConfirmed && observation.state !== "confirmed") {
        eventsBridge?.notifyHolderLost(agent.server.environmentId, "server_lost");
      }
      if (observation.state === "confirmed" && observation.environmentId === agent.server.environmentId) {
        for (const waiter of [...conn.confirmWaiters]) waiter();
      }
    };

    const checkRevokeDone = () => {
      if (conn.revoking && conn.heldPairings.size === 0 && conn.revokeWaiter) {
        const finish = conn.revokeWaiter;
        conn.revokeWaiter = null;
        finish();
      }
    };

    const handleMessage = (raw, binary) => {
      if (conn.phase === "closed") return;
      let message;
      try {
        message = binary ? undefined : JSON.parse(raw.toString("utf8"));
      } catch {
        message = undefined;
      }
      if (!isAgentValue("AgentMessage", message)) {
        failProtocol("Received an invalid Agent protocol message.");
        return;
      }
      if (trace) trace.frames.push({ from: "agent", message });

      if (message.type === "protocol_error") {
        conn.phase = "closed";
        socket.close(1002, "peer_protocol_error");
        return;
      }

      if (conn.phase === "start") {
        if (message.type !== "hello") {
          failProtocol("The first Agent message must be hello.");
          return;
        }
        const agreed = negotiateVersion(SUPPORTED_AGENT_VERSIONS, message.protocol);
        if (!agreed) {
          sendFrame({ type: "version_mismatch", received: message.protocol, supported: [...SUPPORTED_AGENT_VERSIONS] });
          log("agent-version-mismatch", { connectionId, received: message.protocol, supported: SUPPORTED_AGENT_VERSIONS });
          closeNormally(1008, "version_mismatch");
          return;
        }
        conn.protocol = agreed;
        conn.challenge = generateChallenge();
        conn.phase = "welcomed";
        sendFrame({ type: "welcome", protocol: agreed, challenge: conn.challenge });
        return;
      }

      if (conn.phase === "welcomed") {
        if (message.type === "enroll") {
          const codeDigest = digest(message.code);
          const codeEntry = codes.find((candidate) => candidate.digest === codeDigest);
          if (!codeEntry) {
            sendFrame({ type: "enrollment_refused", reason: "code_invalid" });
            log("agent-enrollment-refused", { connectionId, reason: "code_invalid" });
            closeNormally(1008, "code_invalid");
            return;
          }
          if (codeEntry.used) {
            sendFrame({ type: "enrollment_refused", reason: "code_used" });
            log("agent-enrollment-refused", { connectionId, reason: "code_used" });
            closeNormally(1008, "code_used");
            return;
          }
          if (codeEntry.expiresAt <= clock()) {
            sendFrame({ type: "enrollment_refused", reason: "code_expired" });
            log("agent-enrollment-refused", { connectionId, reason: "code_expired" });
            closeNormally(1008, "code_expired");
            return;
          }
          if (!importRawPublicKey(message.publicKey) || !verifyChallenge(message.publicKey, "agent", conn.challenge, message.signature)) {
            failProtocol("Enrollment signature or public key is invalid.");
            return;
          }
          codeEntry.used = true;
          saveCodes();

          const agentId = `agent-${stored.nextId}`;
          stored.nextId += 1;
          const fingerprint = agentKeyFingerprint(message.publicKey);
          const agent = {
            agentId,
            name: codeEntry.name ?? message.server.label ?? agentId,
            state: "pending",
            publicKey: message.publicKey,
            fingerprint,
            server: message.server,
            tags: [],
            runtime: message.runtime,
            reach: ["agent"],
            acknowledged: null,
            pendingEndPairings: [],
          };
          stored.agents.push(agent);
          saveAgents();
          getRuntime(agentId);
          if (trace) trace.agentId = agentId;

          const signature = signChallenge(controllerIdentity.key, "controller", message.challenge);
          sendFrame({
            type: "enrolled",
            agentId,
            fingerprint,
            controllerKey: controllerIdentity.publicKey,
            signature,
          });
          log("agent-enrolled", { agentId, fingerprint, environmentId: message.server.environmentId });
          closeNormally(1000, "enrolled");
          return;
        }

        if (message.type === "authenticate") {
          const agent = findStored(message.agentId);
          if (!agent) {
            sendFrame({ type: "authentication_failed", reason: "unknown_key" });
            log("agent-auth-failed", { connectionId, agentId: message.agentId, reason: "unknown_key" });
            closeNormally(1008, "unknown_key");
            return;
          }
          if (trace) trace.agentId = agent.agentId;
          if (agent.state === "revoked") {
            sendFrame({ type: "authentication_failed", reason: "revoked" });
            log("agent-auth-failed", { connectionId, agentId: agent.agentId, reason: "revoked" });
            closeNormally(1008, "revoked");
            return;
          }
          if (agent.state === "pending") {
            sendFrame({ type: "authentication_failed", reason: "pending" });
            log("agent-auth-failed", { connectionId, agentId: agent.agentId, reason: "pending" });
            closeNormally(1008, "pending");
            return;
          }
          if (!agent.publicKey || !verifyChallenge(agent.publicKey, "agent", conn.challenge, message.signature)) {
            sendFrame({ type: "authentication_failed", reason: "bad_signature" });
            log("agent-auth-failed", { connectionId, agentId: agent.agentId, reason: "bad_signature" });
            closeNormally(1008, "bad_signature");
            return;
          }

          // Replace any older live connection for this Agent cleanly.
          const previous = connections.get(agent.agentId);
          const connected = connectAgent(router, agent.agentId, connectionId);
          router = connected.router;
          connections.set(agent.agentId, conn);

          const rt = getRuntime(agent.agentId);
          rt.connected = true;
          rt.reconciled = false;
          conn.agentId = agent.agentId;
          conn.environmentId = agent.server.environmentId;
          conn.phase = "authenticated";

          if (previous && previous !== conn) {
            eventsBridge?.notifyHolderLost(agent.server.environmentId, "connection_lost");
            previous.closeNormally(1000, "replaced");
          }

          const signature = signChallenge(controllerIdentity.key, "controller", message.challenge);
          sendFrame({ type: "authenticated", signature });
          log("agent-authenticated", { agentId: agent.agentId, connectionId });
          return;
        }

        failProtocol("Expected enroll or authenticate after welcome.");
        return;
      }

      const agent = conn.agentId ? findStored(conn.agentId) : null;
      if (!agent || connections.get(conn.agentId) !== conn) {
        closeNormally(1000, "not_live");
        return;
      }

      if (message.type === "heartbeat") {
        if (message.seq !== conn.agentSeq + 1) {
          failProtocol(`Out-of-order Agent heartbeat ${message.seq} after ${conn.agentSeq}.`);
          return;
        }
        conn.agentSeq = message.seq;
        conn.missedHeartbeats = 0;
        applyServerObservation(agent, message.server);
        return;
      }

      if (conn.phase === "authenticated") {
        if (message.type !== "report") {
          failProtocol("Expected report immediately after authentication.");
          return;
        }
        clearTimeout(conn.handshakeTimer);
        conn.handshakeTimer = null;

        agent.runtime = message.runtime;
        agent.reach = [...message.reach];
        applyServerObservation(agent, message.server);

        // Record journal reports idempotently through the contract's recordReports.
        const journalResult = recordReports(stored.journalReports ?? [], message.journal);
        stored.journalReports = [...journalResult.recorded];

        // Record termination reports idempotently, acknowledging only those listed in this report.
        const knownTermIds = new Set((stored.terminationReports ?? []).map((item) => item.invocationId));
        const ackedTerminated = [];
        for (const item of message.terminated) {
          if (!knownTermIds.has(item.invocationId)) {
            stored.terminationReports.push(item);
            knownTermIds.add(item.invocationId);
          }
          ackedTerminated.push(item.invocationId);
        }

        // Record owed deletion acknowledgements reported by the Agent.
        const ackedDeletions = [];
        const pendingEnds = new Set(agent.pendingEndPairings ?? []);
        for (const ack of message.deletions) {
          pairingsBridge?.recordDeletionAck(ack);
          if (completeDeletion(ack)) pendingEnds.delete(ack.pairingId);
          ackedDeletions.push(ack.pairingId);
        }
        agent.pendingEndPairings = [...pendingEnds];
        saveAgents();

        const activeGrants = pairingsBridge ? pairingsBridge.grantsForAgent(agent.agentId) : [];
        const endPairings = [...pendingEnds];
        conn.reconcileRevision = stored.revision;
        conn.expectedEndPairings = new Set(endPairings);
        conn.heldPairings = new Set([...activeGrants.map((grant) => grant.pairingId), ...endPairings]);
        conn.phase = "reconciling";

        sendFrame({
          type: "reconcile",
          revision: stored.revision,
          agentId: agent.agentId,
          environmentId: agent.server.environmentId,
          assignment: [],
          pairings: activeGrants,
          endPairings,
          acknowledged: {
            journal: [...journalResult.acknowledged],
            terminated: ackedTerminated,
            deletions: ackedDeletions,
          },
        });
        return;
      }

      if (conn.phase === "reconciling") {
        if (message.type !== "reconciled") {
          failProtocol("Expected reconciled after reconcile.");
          return;
        }
        if (message.revision !== conn.reconcileRevision) {
          failProtocol(`Reconciled revision ${message.revision} does not match ${conn.reconcileRevision}.`);
          return;
        }
        const remainingPending = new Set(conn.expectedEndPairings);
        for (const ack of message.deletions) {
          if (!completeDeletion(ack)) {
            failProtocol(`Incomplete or out-of-order deletion acknowledgement for ${ack.pairingId}.`);
            return;
          }
          pairingsBridge?.recordDeletionAck(ack);
          remainingPending.delete(ack.pairingId);
          conn.heldPairings.delete(ack.pairingId);
        }
        if (remainingPending.size > 0) {
          failProtocol(`Reconciled without ending required pairings: ${[...remainingPending].join(", ")}.`);
          return;
        }
        agent.pendingEndPairings = (agent.pendingEndPairings ?? []).filter((id) => !conn.expectedEndPairings.has(id));
        agent.acknowledged = { revision: message.revision, active: [...message.active] };
        saveAgents();

        const rt = getRuntime(agent.agentId);
        rt.reconciled = true;
        conn.phase = "reconciled";
        applyServerObservation(agent, message.server);
        conn.controllerSeq += 1;
        sendFrame({ type: "heartbeat", seq: conn.controllerSeq });
        startHeartbeatLoop();
        log("agent-reconciled", { agentId: agent.agentId, revision: message.revision, serverState: rt.serverState });
        return;
      }

      // Steady state (`phase === "reconciled"`): check routing rules from service-contract.
      const contractPairings = pairingsBridge ? pairingsBridge.allContractPairings() : [];
      const routeCheck = routeFromAgent(router, agent.agentId, connectionId, message, contractPairings);
      if (!routeCheck.accept) {
        log("agent-message-discarded", { agentId: agent.agentId, connectionId, type: message.type, reason: routeCheck.reason });
        return;
      }

      switch (message.type) {
        case "paired": {
          const pending = conn.pendingPairs.get(message.pairingId);
          if (!pending) {
            failProtocol(`Received paired for unknown pairing ${message.pairingId}.`);
            return;
          }
          if (message.environmentId !== agent.server.environmentId) {
            failProtocol(`Agent reported paired for ${message.environmentId}, expected ${agent.server.environmentId}.`);
            return;
          }
          clearTimeout(pending.timer);
          conn.pendingPairs.delete(message.pairingId);
          conn.heldPairings.add(message.pairingId);
          pending.resolve({ ok: true, message, conn });
          return;
        }
        case "pairing_failed": {
          const pending = conn.pendingPairs.get(message.pairingId);
          if (!pending) {
            failProtocol(`Received pairing_failed for unknown pairing ${message.pairingId}.`);
            return;
          }
          clearTimeout(pending.timer);
          conn.pendingPairs.delete(message.pairingId);
          pending.resolve({ ok: false, message, conn });
          return;
        }
        case "pairing_ended": {
          const { deletion } = message;
          const valid = completeDeletion(deletion);
          pairingsBridge?.recordDeletionAck(deletion);
          if (valid) {
            conn.heldPairings.delete(deletion.pairingId);
            agent.pendingEndPairings = (agent.pendingEndPairings ?? []).filter((id) => id !== deletion.pairingId);
            saveAgents();
          }
          const waiter = conn.pendingEnds.get(deletion.pairingId);
          if (waiter) {
            clearTimeout(waiter.timer);
            conn.pendingEnds.delete(deletion.pairingId);
            waiter.resolve(deletion);
          }
          checkRevokeDone();
          return;
        }
        case "session_rejected": {
          if (!conn.heldPairings.has(message.pairingId)) {
            log("agent-message-discarded", { agentId: agent.agentId, type: "session_rejected", reason: "pairing_not_held" });
            return;
          }
          const handled = pairingsBridge?.handleAgentSessionRejected(agent.agentId, message);
          if (handled) {
            if (!agent.pendingEndPairings.includes(message.pairingId)) {
              agent.pendingEndPairings.push(message.pairingId);
              saveAgents();
            }
            sendFrame({ type: "end_pairing", pairingId: message.pairingId });
          }
          return;
        }
        case "event": {
          if (message.event.environmentId !== agent.server.environmentId) {
            log("agent-message-discarded", { agentId: agent.agentId, type: "event", reason: "wrong_environment" });
            return;
          }
          eventsBridge?.deliverAgentThreadEvent(message.pairingId, message.event);
          return;
        }
        default:
          failProtocol(`Unexpected Agent message type ${message.type}.`);
      }
    };

    conn.sendFrame = sendFrame;
    conn.closeNormally = closeNormally;

    socket.on("message", handleMessage);
    socket.on("close", () => {
      allSockets.delete(socket);
      stopTimers();
      conn.phase = "closed";
      for (const [pairingId, pending] of conn.pendingPairs) {
        clearTimeout(pending.timer);
        pending.reject(new AgentApiError(503, { code: "unavailable", message: "The Kiroshi Agent disconnected while pairing.", reason: "agent_disconnected", target: { kind: "server", environmentId: conn.environmentId ?? "unknown" } }));
        conn.pendingPairs.delete(pairingId);
      }
      for (const [pairingId, waiter] of conn.pendingEnds) {
        clearTimeout(waiter.timer);
        waiter.resolve(null);
        conn.pendingEnds.delete(pairingId);
      }
      if (conn.revokeWaiter) {
        const finish = conn.revokeWaiter;
        conn.revokeWaiter = null;
        finish();
      }
      if (conn.agentId && connections.get(conn.agentId) === conn) {
        connections.delete(conn.agentId);
        router = disconnectAgent(router, connectionId).router;
        const rt = getRuntime(conn.agentId);
        rt.connected = false;
        rt.reconciled = false;
        const agent = findStored(conn.agentId);
        if (agent && !conn.revoking) {
          eventsBridge?.notifyHolderLost(agent.server.environmentId, "connection_lost");
        }
        log("agent-disconnected", { agentId: conn.agentId, connectionId });
      }
    });
  };

  /** Sends `revoke` to a connected Agent and waits a bounded time for deletion acknowledgements. */
  async function revokeLiveConnection(agent) {
    const conn = connections.get(agent.agentId);
    if (!conn) return;
    conn.revoking = true;
    eventsBridge?.notifyHolderLost(agent.server.environmentId, "agent_revoked");
    if (conn.phase === "reconciled" && conn.socket.readyState === conn.socket.OPEN) {
      const wait =
        conn.heldPairings.size > 0
          ? new Promise((resolve) => {
              const timer = setTimeout(() => {
                conn.revokeWaiter = null;
                resolve();
              }, revokeWaitMs);
              timer.unref?.();
              conn.revokeWaiter = () => {
                clearTimeout(timer);
                resolve();
              };
            })
          : Promise.resolve();
      conn.sendFrame({ type: "revoke" });
      await wait;
    }
    conn.closeNormally(1000, "revoked");
  }

  return {
    controllerIdentity,

    /** Connects the pairings and events components once constructed. */
    attach({ pairings, events }) {
      pairingsBridge = pairings;
      eventsBridge = events;
    },

    handles: (pathname) => pathname === AGENT_WS_PATH,

    upgrade(request, socket, head) {
      const host = (request.headers.host ?? "").toLowerCase();
      if (host !== origin.host.toLowerCase()) return refuseUpgrade(socket, 421, "Misdirected Request");
      // Agents are non-browser clients and never send a browser Origin header.
      if (request.headers.origin !== undefined) {
        log("agent-upgrade-refused", { reason: "origin_header_present" });
        return refuseUpgrade(socket, 403, "Forbidden");
      }
      wsServer.handleUpgrade(request, socket, head, handleSocket);
    },

    /** Creates a single-use enrollment code for a service owner. */
    createEnrollmentCode(user, { ttlSeconds = DEFAULT_ENROLL_TTL_SECONDS, name } = {}) {
      if (!user.owner) {
        throw new AgentApiError(403, { code: "denied", message: "Only a service owner can create Agent enrollment codes.", reason: "not_owner" });
      }
      if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_ENROLL_TTL_SECONDS) {
        throw new AgentApiError(400, { code: "invalid_input", message: `ttlSeconds must be an integer from 1 to ${MAX_ENROLL_TTL_SECONDS}.`, reason: "malformed_request" });
      }
      if (name !== undefined && (typeof name !== "string" || name.length < 1 || name.length > 100)) {
        throw new AgentApiError(400, { code: "invalid_input", message: "name must be 1 to 100 characters.", reason: "malformed_request" });
      }
      const code = `enroll_${randomBytes(24).toString("base64url")}`;
      const expiresAtMs = clock() + ttlSeconds * 1000;
      codes.push({
        digest: digest(code),
        expiresAt: expiresAtMs,
        used: false,
        ...(name !== undefined ? { name } : {}),
        createdAt: new Date(clock()).toISOString(),
        createdBy: user.userId,
      });
      saveCodes();
      log("agent-enrollment-code-created", { user: user.userId, expiresAt: new Date(expiresAtMs).toISOString() });
      return { code, expiresAt: new Date(expiresAtMs).toISOString() };
    },

    /** Lets a service owner rename an Agent. */
    renameAgent(user, agentId, name) {
      if (!user.owner) {
        throw new AgentApiError(403, { code: "denied", message: "Only a service owner can rename an Agent.", reason: "not_owner" });
      }
      if (typeof name !== "string" || name.length < 1 || name.length > 100) {
        throw new AgentApiError(400, { code: "invalid_input", message: "name must be 1 to 100 characters.", reason: "malformed_request" });
      }
      const agent = findStored(agentId);
      if (!agent) {
        throw new AgentApiError(409, { code: "refused", message: "No such Agent.", reason: "unknown_agent", names: [agentId] });
      }
      agent.name = name;
      saveAgents();
      return toAgentRecord(agent);
    },

    /** Contract `GET /v1/agents`: all Agents for an owner, paired Agents for other users. */
    listForUser(user) {
      const owners = user.owner ? [user.userId] : [];
      const model = controllerModel(owners);
      const callerPairings = pairingsBridge ? pairingsBridge.contractPairingsForUser(user.userId) : [];
      const visible = visibleAgents(model, {
        kind: "user",
        userId: user.userId,
        authentication: "ok",
        enabled: [],
        grants: {},
        pairings: callerPairings,
      });
      const visibleIds = new Set(visible.map((agent) => agent.agentId));
      return {
        revision: stored.revision,
        agents: stored.agents.filter((agent) => visibleIds.has(agent.agentId)).map(toAgentRecord),
      };
    },

    /** Contract `POST /v1/changes`: applies owner placement/Agent lifecycle changes through `applyChange`. */
    async applyOwnerChange(user, request) {
      const owners = user.owner ? [user.userId] : [];
      const before = controllerModel(owners);
      const outcome = applyChange(before, { userId: user.userId, kind: "user" }, request);
      if (outcome.outcome === "error") {
        const status = outcome.error.code === "denied" ? 403 : outcome.error.code === "refused" ? 409 : 400;
        throw new AgentApiError(status, outcome.error);
      }
      if (outcome.result.outcome !== "applied") return outcome.result;

      const after = outcome.state;
      const revokedAgents = [];
      const reidentifiedAgents = [];

      for (const nextAgent of after.agents) {
        const current = findStored(nextAgent.agentId);
        if (!current) continue;
        const wasApproved = current.state === "approved";
        const wasState = current.state;
        const oldEnvId = current.server.environmentId;

        current.state = nextAgent.state;
        current.tags = [...nextAgent.tags];
        current.server = nextAgent.server;

        if (wasState !== "revoked" && nextAgent.state === "revoked") {
          // Remove public key from accepted set on revocation.
          current.publicKey = null;
          revokedAgents.push({ agent: current, oldEnvId });
        } else if (wasApproved && oldEnvId !== nextAgent.server.environmentId) {
          reidentifiedAgents.push({ agent: current, oldEnvId });
        }
      }

      stored.revision = after.revision;
      stored.policies = [...after.policies];
      stored.bindings = [...after.bindings];
      stored.confirmedReach = { ...after.confirmedReach };
      saveAgents();

      // Side effects for revoked/replaced Agents: notify active subscribers with `agent_revoked`
      // first, then record ended pairings as deletion_unconfirmed and ask any connected Agent to
      // end them within a bounded wait before closing.
      for (const { agent } of revokedAgents) {
        eventsBridge?.notifyHolderLost(agent.server.environmentId, "agent_revoked");
        const ended = pairingsBridge ? pairingsBridge.endAllForAgent(agent.agentId, "agent_revoked") : [];
        if (ended.length > 0) {
          agent.pendingEndPairings = [...new Set([...(agent.pendingEndPairings ?? []), ...ended.map((item) => item.pairingId)])];
          saveAgents();
        }
        await revokeLiveConnection(agent);
        const rt = getRuntime(agent.agentId);
        rt.connected = false;
        rt.reconciled = false;
      }

      // Side effects for re-identified Agents (`agent.identity`): notify active subscribers with
      // `server_lost`, end old server pairings, reset confirmation to unconfirmed, and disconnect
      // the old connection immediately so the Agent cannot appear connected for the new identity
      // until it reconnects and reconciles with its new approved `environmentId` and `endPairings`.
      for (const { agent, oldEnvId } of reidentifiedAgents) {
        eventsBridge?.notifyHolderLost(oldEnvId, "server_lost");
        const ended = pairingsBridge ? pairingsBridge.endAllForAgent(agent.agentId, "agent_identity_changed") : [];
        if (ended.length > 0) {
          agent.pendingEndPairings = [...new Set([...(agent.pendingEndPairings ?? []), ...ended.map((item) => item.pairingId)])];
          saveAgents();
        }
        const rt = getRuntime(agent.agentId);
        rt.serverState = "unconfirmed";
        rt.observedServer = undefined;
        rt.connected = false;
        rt.reconciled = false;
        const conn = connections.get(agent.agentId);
        if (conn) {
          connections.delete(agent.agentId);
          router = disconnectAgent(router, conn.connectionId).router;
          conn.closeNormally(1000, "identity_changed");
        }
      }

      log("change-applied", { kind: request.change.kind, revision: stored.revision, user: user.userId });
      return outcome.result;
    },

    /** Returns the approved Agent record for `environmentId`, or null. */
    approvedForServer(environmentId) {
      const agent = approvedForServer(environmentId);
      return agent ? toAgentRecord(agent) : null;
    },

    /** Returns the readiness reason for `agentId`, or null when ready. */
    readiness(agentId) {
      const agent = findStored(agentId);
      if (!agent) return "no_agent";
      return agentReadiness(toAgentModel(agent)) ?? null;
    },

    /** Returns live status details for an Agent-held pairing. */
    pairingStatus(agentId) {
      const agent = findStored(agentId);
      if (!agent) return { state: "unavailable", reason: "no_agent" };
      const rt = getRuntime(agent.agentId);
      const reason = agentReadiness(toAgentModel(agent));
      if (reason === undefined) return { state: "confirmed" };
      if (reason === "server_changed") return { state: "changed", reason: "server_changed", reported: rt.observedServer?.environmentId };
      return { state: "unavailable", reason };
    },

    /** Requests an approved, connected, reconciled Agent (before or after readiness) to pair. */
    async requestPairing(agentId, { pairingId, userId, environmentId, pairingToken }) {
      const agent = findStored(agentId);
      if (!agent || agent.state !== "approved") {
        throw new AgentApiError(503, { code: "unavailable", message: "No approved Agent is registered for this server.", reason: agent?.state === "revoked" ? "agent_revoked" : "no_agent", target: { kind: "server", environmentId } });
      }
      const conn = connections.get(agentId);
      if (!conn || conn.socket.readyState !== conn.socket.OPEN) {
        throw new AgentApiError(503, { code: "unavailable", message: "The server's Kiroshi Agent is disconnected.", reason: "agent_disconnected", target: { kind: "server", environmentId } });
      }
      if (conn.phase !== "reconciled") {
        throw new AgentApiError(503, { code: "unavailable", message: "The server's Kiroshi Agent is still reconciling.", reason: "reconciling", target: { kind: "server", environmentId } });
      }

      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          conn.pendingPairs.delete(pairingId);
          reject(new AgentApiError(504, { code: "timeout", message: "The Kiroshi Agent did not finish pairing in time." }));
        }, pairTimeoutMs);
        timer.unref?.();
        conn.pendingPairs.set(pairingId, { resolve, reject, timer });
        conn.sendFrame({ type: "pair", pairingId, userId, pairingToken });
      });

      if (reply.ok) {
        // Wait briefly for the Agent's confirming heartbeat so readiness is already updated when
        // POST /api/pairings answers.
        await waitForConfirm(conn, 1_000);
      }
      return reply;
    },

    /** Asks the Agent to end a pairing in order, or queues it for its next reconciliation. */
    async endAgentPairing(agentId, pairingId) {
      const agent = findStored(agentId);
      if (!agent) return null;
      if (!agent.pendingEndPairings.includes(pairingId)) {
        agent.pendingEndPairings.push(pairingId);
        saveAgents();
      }
      const conn = connections.get(agentId);
      if (!conn || conn.phase !== "reconciled" || conn.socket.readyState !== conn.socket.OPEN || !conn.heldPairings.has(pairingId)) {
        return null;
      }
      const deletion = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          conn.pendingEnds.delete(pairingId);
          resolve(null);
        }, endWaitMs);
        timer.unref?.();
        conn.pendingEnds.set(pairingId, { resolve, timer });
        conn.sendFrame({ type: "end_pairing", pairingId });
      });
      return deletion;
    },

    /** For tests: recorded transcripts for every Agent connection handled by this Controller. */
    transcripts: () => transcripts,

    /** Closes all live Agent connections cleanly without revoking any Agent. */
    close() {
      for (const socket of allSockets) socket.terminate();
      for (const client of wsServer.clients) client.terminate();
      return new Promise((done) => wsServer.close(() => done()));
    },
  };
}
