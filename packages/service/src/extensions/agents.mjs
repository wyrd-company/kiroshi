// Controller-side Kiroshi Agent management and the `/ws/agent` protocol endpoint.
//
// Enforces the service roles design and service contract Agent protocol 1.2:
// - Enrollment requests from Agents, which stay pending until a service owner approves them.
// - Mutual Ed25519 challenge-response authentication using the Controller identity key kept beside
//   the frontend signing key (`<state>/identity/controller-key.pem`).
// - Strict schema validation (`isAgentValue`) on every inbound and outbound Agent protocol frame,
//   ordered handshake -> report -> reconcile -> reconciled -> heartbeat loop, and 3-missed-heartbeat
//   connection loss detection.
// - Owner lifecycle changes (`agent.approve` with replacement, `agent.revoke`, `agent.identity`,
//   `agent.tags`, `reach.confirm`) executed through the contract's `applyChange`.
// - Agent-mediated pairing (`pair`), pairing removal (`end_pairing`), definitive stock rejection
//   (`session_rejected`), revocation (`revoke`), and thread event routing (`routeFromAgent`).
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  acceptsVersion,
  AGENT_PROTOCOL_VERSION,
  agentReadiness,
  API_VERSION,
  applyChange,
  assignedPlugins,
  awaitsPlacement,
  completeDeletion,
  connectAgent,
  disconnectAgent,
  dispatchCaller,
  dispatchTo,
  emptyRouter,
  endInvocation,
  failedRequirement,
  isAgentValue,
  isApiValue,
  meetsRequirements,
  negotiateVersion,
  pinnedRelease,
  protocolDefinesEnrollmentRequest,
  protocolDefinesHostOperation,
  protocolDefinesOwnSession,
  reachConfirmed,
  recordReports,
  releaseOutcome,
  repinned,
  routeFromAgent,
  shownId,
  stopInvocation,
  targetKey,
  targetsOf,
  visibleAgents,
  withConfirmed,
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
import { backendFailed, cancelledError, INVALID_INPUT_MESSAGES, interruptedError, invalidInputError, invalidReply, timeoutError } from "../runtime/errors.mjs";
import { serviceVersion } from "../version.mjs";
import { PairingError } from "./pairings.mjs";
import { createServerUpdates } from "./server-updates.mjs";
import { heldRecord, logFailure, readRecord } from "./store.mjs";

export const AGENT_WS_PATH = "/ws/agent";
export const AGENT_HEARTBEAT_MS = 15_000;
export const CONTROLLER_KEY_FILE = join("identity", "controller-key.pem");
const SUPPORTED_AGENT_VERSIONS = [AGENT_PROTOCOL_VERSION];
const DEFAULT_HANDSHAKE_MS = 10_000;
const DEFAULT_PAIR_TIMEOUT_MS = 15_000;
const DEFAULT_END_WAIT_MS = 5_000;
const DEFAULT_REVOKE_WAIT_MS = 2_000;
/** Anyone who can reach the Controller can request enrollment, so requests stop at this many pending Agents. */
export const MAX_PENDING_AGENTS = 50;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const PACKAGE_CHUNK_BYTES = 64 * 1024;
const MISSED_HEARTBEATS_LIMIT = 3;

const pluginVersionKey = (entry) => `${entry.pluginId}@${entry.version}`;
const assignmentSignature = (assignment) =>
  JSON.stringify(
    [...assignment]
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId))
      .map((entry) => ({
        pluginId: entry.pluginId,
        version: entry.version,
        runtime: entry.runtime,
        reachConfirmed: entry.reachConfirmed,
        packages: entry.packages,
        toolSettings: entry.toolSettings,
      })),
  );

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
 * How an Agent's worker host ends an invocation by itself, in the Controller's words. A plugin's code can
 * change what its Agent sends, so none of the Agent's text goes on. When a call is stopped, the Controller
 * has answered it already.
 */
const WORKER_ENDS = {
  backend_failed: () => backendFailed(),
  invalid_input: ({ reason }) => invalidInputError(Object.hasOwn(INVALID_INPUT_MESSAGES, reason) ? reason : "malformed_request"),
  invalid_reply: () => invalidReply(),
  timeout: () => timeoutError(),
};

/**
 * Creates the Controller's Agent manager and `/ws/agent` WebSocket handler.
 */
export function createAgents({
  state,
  dir,
  origin,
  accounts,
  configuration,
  combined = false,
  localAgentKeyFile = null,
  removePlugin = () => {},
  saveVersion,
  heartbeatMs = AGENT_HEARTBEAT_MS,
  handshakeMs = DEFAULT_HANDSHAKE_MS,
  pairTimeoutMs = DEFAULT_PAIR_TIMEOUT_MS,
  endWaitMs = DEFAULT_END_WAIT_MS,
  revokeWaitMs = DEFAULT_REVOKE_WAIT_MS,
  clock = Date.now,
  log = () => {},
  recordTranscripts = false,
  version = serviceVersion(),
  updateStepMs,
}) {
  const controllerIdentity = loadEd25519Identity(join(state, CONTROLLER_KEY_FILE));
  const agentsFile = join(dir, "agents.json");

  const stored = readRecord(agentsFile, {
    revision: 0,
    nextId: 1,
    agents: [],
    policies: [],
    bindings: [],
    confirmedReach: {},
    journalReports: [],
    terminationReports: [],
    changeHistory: [],
  });
  if (!Array.isArray(stored.changeHistory)) stored.changeHistory = [];

  // Runtime-only connection state (never persisted as connected across restarts).
  let router = emptyRouter;
  let connectionSeq = 0;
  const connections = new Map(); // agentId -> live connection object
  const allSockets = new Set();
  const transcripts = [];
  const runtimeState = new Map(); // agentId -> { connected, reconciled, serverState, observedServer }
  let controllerActive = []; // PluginVersion[] currently active on the Controller
  let changeLock = Promise.resolve();

  let pairingsBridge = null;
  let eventsBridge = null;
  let pluginsBridge = null;
  let dispatcherBridge = null;
  const assignmentListeners = new Set();
  const activeListeners = new Set();
  const reportListeners = new Set();

  // The Agent of this installation shares its account with the Controller, so its code can read both stores.
  const isLocalAgent = (publicKey) => localAgentKeyFile !== null && existsSync(localAgentKeyFile) && loadEd25519Identity(localAgentKeyFile).publicKey === publicKey;

  const getRuntime = (agentId) => {
    let entry = runtimeState.get(agentId);
    if (!entry) {
      entry = { connected: false, reconciled: false, serverState: "unconfirmed", observedServer: undefined };
      runtimeState.set(agentId, entry);
    }
    return entry;
  };

  for (const agent of stored.agents) getRuntime(agent.agentId);

  const held = heldRecord(agentsFile, stored);
  const saveAgents = held.save;

  const findStored = (agentId) => stored.agents.find((candidate) => candidate.agentId === agentId);
  const approvedForServer = (environmentId) =>
    stored.agents.find((candidate) => candidate.state === "approved" && candidate.server.environmentId === environmentId) ?? null;

  const activityOwner = (user) => ({ userId: user.userId, name: user.name ?? null, email: user.email ?? null, subject: user.subject });

  function checkedChange(model, actor, request, apiVersion = API_VERSION) {
    const outcome = applyChange(model, actor, request, { apiVersion });
    if (outcome.outcome === "error") {
      const status = outcome.error.code === "denied" ? 403 : outcome.error.code === "refused" ? 409 : 400;
      throw new AgentApiError(status, outcome.error);
    }
    return outcome;
  }

  // Older Controllers discarded the key on rejection as well as on removal. Only a recorded
  // rejection can be reopened. An approval (including one later replaced) ends that right.
  const rejection = (agent) => {
    if (agent?.state !== "revoked") return;
    const decision = stored.changeHistory.findLast(({ kind, change }) => change?.agentId === agent.agentId && ["agent.reject", "agent.retry", "agent.approve", "agent.revoke"].includes(kind));
    if (decision?.kind === "agent.reject" || decision?.kind === "agent.retry") return decision.kind;
  };

  const toAgentModel = (agent) => {
    const rt = getRuntime(agent.agentId);
    return {
      agentId: agent.agentId,
      ...(agent.name ? { name: agent.name } : {}),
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

  /** As a caller of `apiVersion` reads it. The state of an update is for a service owner. */
  const toAgentRecord = (agent, { apiVersion = "1.0", owner = false } = {}) => {
    const definesUpdates = acceptsVersion(apiVersion, "1.7");
    const updateState = definesUpdates && owner ? updates.stateOf(agent.agentId) : undefined;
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
      ...(acceptsVersion(apiVersion, "1.6") && model.connected && typeof getRuntime(agent.agentId).ownSession === "boolean" && { ownSession: getRuntime(agent.agentId).ownSession }),
      ready: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
      ...(definesUpdates && agent.updateSupport ? { updateSupport: agent.updateSupport } : {}),
      ...(updateState ? { updateState } : {}),
      ...(agent.acknowledged ? { acknowledged: { revision: agent.acknowledged.revision, active: [...agent.acknowledged.active] } } : {}),
      ...(agent.protocolMismatch ? { protocolMismatch: agent.protocolMismatch } : {}),
    };
  };

  const updates = createServerUpdates({
    dir,
    version,
    servers: () => stored.agents.filter(({ state }) => state === "approved").map((agent) => {
      const model = toAgentModel(agent);
      return {
        agentId: agent.agentId,
        name: agent.name,
        connected: model.connected,
        reconciled: model.reconciled,
        ready: agentReadiness(model) === undefined,
        protocol: connections.get(agent.agentId)?.protocol ?? "",
        version: agent.runtime?.kiroshi,
        updateSupport: agent.updateSupport,
      };
    }),
    send: (agentId, message) => connections.get(agentId)?.sendFrame(message) === true,
    changed: (event) => eventsBridge?.notifyServersChanged?.(event),
    record(owner, rollout) {
      stored.changeHistory.push({ kind: "agent.update", owner, at: new Date(clock()).toISOString(), exposure: [], rollout });
      saveAgents();
    },
    ...(updateStepMs ? { stepMs: updateStepMs } : {}),
    clock,
    log,
  });
  updates.recover();

  const controllerModel = (owners) => {
    const activePairings = pairingsBridge ? pairingsBridge.allContractPairings() : [];
    const activeSessions = pairingsBridge ? pairingsBridge.allContractSessions() : [];
    const installedPlugins = pluginsBridge ? pluginsBridge.toControllerPlugins() : [];
    return {
      revision: stored.revision,
      owners,
      controller: {
        runtime: localRuntime(),
        reach: combined ? ["controller", "agent"] : ["controller"],
        active: [...controllerActive],
      },
      confirmedReach: stored.confirmedReach ?? {},
      ...(stored.confirmedPlaces ? { confirmedPlaces: stored.confirmedPlaces } : {}),
      plugins: installedPlugins,
      policies: stored.policies ?? [],
      bindings: stored.bindings ?? [],
      agents: stored.agents.map(toAgentModel),
      pairings: activePairings,
      sessions: activeSessions,
    };
  };

  /**
   * Fills in which places are confirmed in records from an earlier Kiroshi, which did not keep it.
   * On an Agent it is what the runtime it last reported could run, because that ran there. The
   * Controller's earlier runtime is not known, so there it is what the history shows an owner
   * confirmed. It runs before an Agent can report another runtime, and the next write of the
   * records keeps both together.
   */
  const confirmEarlierPlaces = () => {
    if (stored.confirmedPlaces) return;
    const model = controllerModel([]);
    const onController = new Set(stored.changeHistory.flatMap(({ exposure }) => (exposure ?? []).filter((item) => item.target.kind === "controller").map((item) => item.pluginId)));
    const ran = (pluginId, agent) => {
      const plugin = model.plugins.find((candidate) => candidate.pluginId === pluginId);
      return plugin !== undefined && meetsRequirements(pinnedRelease(plugin), agent.runtime, true);
    };
    stored.confirmedPlaces = Object.fromEntries(
      targetsOf(model).map(({ target, agent }) => [targetKey(target), [...assignedPlugins(model, agent).keys()].filter((pluginId) => (agent === undefined ? onController.has(pluginId) : ran(pluginId, agent)))]),
    );
    // A write that fails must not take this back: without it, a plugin waits nowhere.
    held.keep();
  };

  /** Recomputes which installed plugins are active on the Controller itself and interrupts withdrawn Controller calls. */
  const recomputeControllerActive = () => {
    const previousIds = new Set(controllerActive.map((entry) => entry.pluginId));
    if (!pluginsBridge || !pluginsBridge.isStartupValidated()) {
      controllerActive = [];
      return;
    }
    const model = controllerModel([]);
    const assigned = assignedPlugins(model, undefined);
    const next = [];
    for (const pluginId of assigned.keys()) {
      const installed = pluginsBridge.getInstalledPlugin(pluginId);
      const release = installed?.pinned.manifest.release;
      if (!installed || installed.pinned.trust.revokedAt !== null || release.runtime === null) continue;
      if (failedRequirement(release, model.controller.runtime, false) !== undefined) continue;
      if (release.runtime === "javascript" && !reachConfirmed(model, { kind: "controller" }, model.controller.reach)) continue;
      next.push({ pluginId, version: installed.version });
    }
    const nextIds = new Set(next.map((entry) => entry.pluginId));
    controllerActive = next;
    for (const prevId of previousIds) {
      if (!nextIds.has(prevId)) {
        const installed = pluginsBridge.getInstalledPlugin(prevId);
        const reason = !installed || installed.pinned.trust.revokedAt !== null ? "access_revoked" : "withdrawn";
        dispatcherBridge?.interruptControllerInvocations((entry) => entry.pluginId === prevId, reason);
      }
    }
  };

  /** Computes the `AssignedPlugin[]` payload for one Agent at the current revision. */
  const buildAssignmentForAgent = (agent) => {
    if (!pluginsBridge || !pluginsBridge.isStartupValidated() || agent.state !== "approved") return [];
    const model = controllerModel([]);
    const agentModel = toAgentModel(agent);
    const assigned = assignedPlugins(model, agentModel);
    const target = { kind: "agent", agentId: agent.agentId, environmentId: agent.server.environmentId };
    const isReachConfirmed = reachConfirmed(model, target, agentModel.reach);
    const entries = [];
    for (const pluginId of assigned.keys()) {
      const installed = pluginsBridge.getInstalledPlugin(pluginId);
      if (!installed || installed.pinned.trust.revokedAt !== null) continue;
      if (agentModel.runtime && failedRequirement(installed.pinned.manifest.release, agentModel.runtime, true) !== undefined) continue;
      if (awaitsPlacement(model, installed.pinned.manifest.release, target, pluginId)) continue;
      const entry = pluginsBridge.buildAgentAssignmentEntry(pluginId, { reachConfirmed: isReachConfirmed });
      if (!entry) continue;
      if (protocolDefinesOwnSession(connections.get(agent.agentId)?.protocol ?? "")) {
        const toolSettings = installed.pinned.manifest.uses.includes("agent.tools")
          ? configuration.effectiveSettings(null, undefined, pluginId).settings : {};
        entries.push({ ...entry, toolSettings });
      } else entries.push(entry);
    }
    return entries;
  };

  /** Tells who listens that a plugin may have become active on a target, or have stopped being active while an Agent stays connected. */
  const activeChanged = () => {
    for (const listener of activeListeners) listener();
  };

  /** The live connection that takes work for a plugin's version on a target, with its Agent, or the reason none does. */
  const connectionFor = (target, plugin) => {
    const refuse = (reason, message) => ({ error: { code: "unavailable", reason, target: { kind: "server", environmentId: target.environmentId }, message } });
    const agent = findStored(target.agentId);
    if (!agent || agent.state !== "approved" || agent.server.environmentId !== target.environmentId) {
      return refuse(agent?.state === "revoked" ? "agent_revoked" : "no_agent", "No approved Agent is registered for this server.");
    }
    const conn = connections.get(agent.agentId);
    const rt = getRuntime(agent.agentId);
    if (!conn || conn.socket.readyState !== conn.socket.OPEN) {
      return refuse("agent_disconnected", "The server's Kiroshi Agent is disconnected.");
    }
    if (conn.restarting) return refuse("agent_disconnected", "The server's Kiroshi Agent restarts for an update.");
    if (conn.phase !== "reconciled") {
      return refuse("reconciling", "The server's Kiroshi Agent is still reconciling.");
    }
    if (conn.revoking) {
      return refuse("agent_revoked", "The server's Kiroshi Agent was revoked.");
    }
    if (rt.serverState !== "confirmed") {
      const reason = rt.serverState === "changed" ? "server_changed" : rt.serverState === "unavailable" ? "server_unavailable" : "server_unconfirmed";
      return refuse(reason, "The server alongside this Kiroshi Agent is not confirmed.");
    }
    const pvKey = pluginVersionKey(plugin);
    const currentEntry = conn.sentAssignment.find((entry) => pluginVersionKey(entry) === pvKey);
    const ackedEntry = conn.acknowledgedAssignment.some((entry) => pluginVersionKey(entry) === pvKey);
    if (!currentEntry || !ackedEntry || !conn.activePlugins.has(pvKey)) {
      return refuse(currentEntry ? "reconciling" : "not_assigned", "This plugin version is not active on the target Agent.");
    }
    if (!currentEntry.reachConfirmed) {
      return refuse("exposure_unconfirmed", "This plugin's reach on the target Agent awaits owner confirmation.");
    }
    return { agent, conn, rt };
  };

  /** Pushes updated assignments to connected, reconciled Agents whose effective assignment changed. */
  const syncConnectedAgents = () => {
    recomputeControllerActive();
    for (const agent of stored.agents) {
      if (agent.state !== "approved") continue;
      const conn = connections.get(agent.agentId);
      if (!conn || conn.phase !== "reconciled" || conn.socket.readyState !== conn.socket.OPEN || conn.revoking) continue;
      const nextAssignment = buildAssignmentForAgent(agent);
      if (assignmentSignature(conn.sentAssignment) === assignmentSignature(nextAssignment)) continue;
      conn.sentRevision = stored.revision;
      conn.sentAssignment = nextAssignment;
      conn.sendFrame({ type: "assignment", revision: stored.revision, assignment: nextAssignment });
      const nextPluginIds = new Set(nextAssignment.map((entry) => entry.pluginId));
      // Withdraw any running or pending-answer invocation whose plugin ID was removed from this Agent.
      for (const inv of [...conn.invocations.values()]) {
        if (!nextPluginIds.has(inv.plugin.pluginId)) {
          inv.markWithdrawn();
        }
      }
    }
    eventsBridge?.notifyAvailabilityChanged?.();
    const snapshot = controllerModel([]);
    for (const listener of [...assignmentListeners]) {
      try {
        listener(snapshot);
      } catch {}
    }
    activeChanged();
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
      sentAssignment: [],
      sentRevision: -1,
      toolRequests: new Map(),
      acknowledgedRevision: -1,
      acknowledgedAssignment: [],
      activePlugins: new Set(),
      invocations: new Map(), // invocationId -> remote invocation state
      checks: new Map(), // invocationId -> what takes the answer
      expectedEndPairings: new Set(),
      heldPairings: new Set(),
      pendingPairs: new Map(), // pairingId -> { resolve, reject, timer }
      pendingEnds: new Map(), // pairingId -> { resolve, timer }
      pendingThreadOps: new Map(), // requestId -> { resolve, reject, timer, cleanup }
      revokeWaiter: null,
      controllerSeq: 0,
      agentSeq: 0,
      missedHeartbeats: 0,
      heartbeatTimer: null,
      handshakeTimer: null,
      confirmWaiters: new Set(),
      revoking: false,
      restarting: false, // for an update: the Agent starts nothing more and is about to close this connection
      closing: false,
    };

    const sendFrame = (message) => {
      if (!isAgentValue("ControllerMessage", message, conn.protocol ?? undefined)) {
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
      rt.ownSession = observation.ownSession;
      if (observation.state === "changed" && observation.environmentId) {
        rt.observedServer = {
          environmentId: observation.environmentId,
          label: shownId(observation.environmentId),
          platform: agent.server.platform,
        };
      } else {
        rt.observedServer = undefined;
      }
      if (wasConfirmed && observation.state !== "confirmed") {
        eventsBridge?.notifyHolderLost(agent.server.environmentId, "server_lost");
        for (const inv of [...conn.invocations.values()]) {
          inv.markServerLost();
        }
        for (const [requestId, pending] of [...conn.pendingThreadOps.entries()]) {
          conn.pendingThreadOps.delete(requestId);
          pending.cleanup();
          pending.reject(new PairingError(503, "unavailable", "The server alongside this Agent became unavailable.", { reason: "server_unavailable", target: { kind: "server", environmentId: agent.server.environmentId } }));
        }
        eventsBridge?.notifyAvailabilityChanged?.();
        activeChanged();
      }
      if (observation.state === "confirmed" && observation.environmentId === agent.server.environmentId) {
        for (const waiter of [...conn.confirmWaiters]) waiter();
        // Forced for the people whose windows wait to connect this server.
        if (!wasConfirmed) {
          eventsBridge?.notifyAvailabilityChanged?.(null, { force: true });
          activeChanged();
          updates.onReady(agent.agentId);
        }
      }
    };

    const checkRevokeDone = () => {
      if (conn.revoking && conn.heldPairings.size === 0 && conn.invocations.size === 0 && conn.revokeWaiter) {
        const finish = conn.revokeWaiter;
        conn.revokeWaiter = null;
        finish();
      }
    };

    const handlePackageRequest = (integrity) => {
      const allowed = conn.sentAssignment.some((entry) =>
        (entry.packages ?? []).some((ref) => ref.integrity === integrity),
      );
      if (!allowed) {
        failProtocol(`Agent requested tarball ${integrity} outside its effective assignment.`);
        return;
      }
      const bytes = pluginsBridge?.getTarballBytes?.(integrity);
      if (!bytes) {
        failProtocol(`Requested tarball ${integrity} is missing from the Controller store.`);
        return;
      }
      if (bytes.length === 0) {
        sendFrame({ type: "package_chunk", integrity, offset: 0, data: "", last: true });
        return;
      }
      for (let offset = 0; offset < bytes.length; offset += PACKAGE_CHUNK_BYTES) {
        const end = Math.min(offset + PACKAGE_CHUNK_BYTES, bytes.length);
        sendFrame({
          type: "package_chunk",
          integrity,
          offset,
          data: bytes.subarray(offset, end).toString("base64"),
          last: end >= bytes.length,
        });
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
      if (!isAgentValue("AgentMessage", message, conn.protocol ?? undefined)) {
        failProtocol("Received an invalid Agent protocol message.");
        return;
      }
      if (trace) trace.frames.push({ from: "agent", message });
      if (message.type === "host_request" && conn.protocol !== null && !protocolDefinesHostOperation(conn.protocol, message.operation)) {
        failProtocol(`Agent protocol ${conn.protocol} does not define ${message.operation}.`);
        return;
      }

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
          const refuse = (reason) => {
            sendFrame({ type: "enrollment_refused", reason });
            log("agent-enrollment-refused", { connectionId, reason });
            closeNormally(1008, reason);
          };
          if (!protocolDefinesEnrollmentRequest(conn.protocol)) {
            failProtocol(`Agent protocol ${conn.protocol} does not define enrollment requests.`);
            return;
          }
          if (!importRawPublicKey(message.publicKey) || !verifyChallenge(message.publicKey, "agent", conn.challenge, message.signature)) {
            failProtocol("Enrollment signature or public key is invalid.");
            return;
          }
          const fingerprint = agentKeyFingerprint(message.publicKey);
          const accept = (agentId) => {
            if (trace) trace.agentId = agentId;
            const signature = signChallenge(controllerIdentity.key, "controller", message.challenge);
            sendFrame({ type: "enrolled", agentId, fingerprint, controllerKey: controllerIdentity.publicKey, signature });
            log("agent-enrolled", { agentId, fingerprint, environmentId: message.server.environmentId });
            closeNormally(1000, "enrolled");
          };
          // The Agent proved it holds this key, so a repeated request (its first answer was lost) gets its own record back.
          const known = stored.agents.find((candidate) => candidate.fingerprint === fingerprint);
          if (known && known.state !== "revoked") return accept(known.agentId);
          if (known && rejection(known) !== "agent.retry") return refuse("key_revoked");
          if (stored.agents.filter((candidate) => candidate.state === "pending").length >= MAX_PENDING_AGENTS) return refuse("too_many_pending");

          const agentId = known?.agentId ?? `agent-${stored.nextId}`;
          const agent = {
            agentId,
            name: message.server.label || agentId,
            state: "pending",
            publicKey: message.publicKey,
            fingerprint,
            server: message.server,
            tags: [],
            runtime: message.runtime,
            // Any other Agent says what its account can read when it first connects.
            reach: isLocalAgent(message.publicKey) ? ["controller", "agent"] : ["agent"],
            acknowledged: null,
            pendingEndPairings: [],
          };
          const agents = known ? stored.agents.map((item) => item === known ? agent : item) : [...stored.agents, agent];
          const nextId = known ? stored.nextId : stored.nextId + 1;
          Object.assign(stored, { agents, nextId });
          saveAgents();
          getRuntime(agentId);
          accept(agentId);
          eventsBridge?.notifyAvailabilityChanged?.(null, { force: true });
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
            const reason = rejection(agent) ? "rejected" : "revoked";
            sendFrame({ type: "authentication_failed", reason });
            log("agent-auth-failed", { connectionId, agentId: agent.agentId, reason });
            closeNormally(1008, reason);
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
            updates.onDisconnected(agent.agentId);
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
        agent.updateSupport = message.updateSupport;
        applyServerObservation(agent, message.server);

        // Record journal reports idempotently through the contract's recordReports.
        const journalResult = recordReports(stored.journalReports ?? [], message.journal);
        stored.journalReports = [...journalResult.recorded];
        for (const item of message.journal) {
          for (const listener of [...reportListeners]) {
            try {
              listener(item);
            } catch {}
          }
        }

        // Record termination reports idempotently, acknowledging only those listed in this report.
        const knownTermIds = new Set((stored.terminationReports ?? []).map((item) => item.invocationId));
        const ackedTerminated = [];
        for (const item of message.terminated) {
          if (!knownTermIds.has(item.invocationId)) {
            stored.terminationReports.push(item);
            knownTermIds.add(item.invocationId);
          }
          for (const listener of [...reportListeners]) {
            try {
              listener(item);
            } catch {}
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
        const initialAssignment = buildAssignmentForAgent(agent);
        // A retry after reconciliation can acknowledge this assignment until a newer one is sent.
        conn.sentRevision = stored.revision;
        conn.sentAssignment = initialAssignment;
        conn.expectedEndPairings = new Set(endPairings);
        conn.heldPairings = new Set([...activeGrants.map((grant) => grant.pairingId), ...endPairings]);
        conn.phase = "reconciling";

        sendFrame({
          type: "reconcile",
          revision: stored.revision,
          agentId: agent.agentId,
          environmentId: agent.server.environmentId,
          assignment: initialAssignment,
          pairings: activeGrants,
          endPairings,
          acknowledged: {
            journal: [...journalResult.acknowledged],
            terminated: ackedTerminated,
            deletions: ackedDeletions,
          },
        });
        updates.onReport(agent.agentId, message.lastUpdateOutcome);
        return;
      }

      if (conn.phase === "reconciling") {
        if (message.type === "package_request") {
          handlePackageRequest(message.integrity);
          return;
        }
        if (message.type !== "reconciled") {
          failProtocol("Expected reconciled after reconcile.");
          return;
        }
        if (message.revision !== conn.sentRevision) {
          failProtocol(`Reconciled revision ${message.revision} does not match ${conn.sentRevision}.`);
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
        conn.acknowledgedRevision = message.revision;
        conn.acknowledgedAssignment = [...conn.sentAssignment];
        conn.activePlugins = new Set(message.active.map(pluginVersionKey));
        saveAgents();

        const rt = getRuntime(agent.agentId);
        rt.reconciled = true;
        conn.phase = "reconciled";
        applyServerObservation(agent, message.server);
        conn.controllerSeq += 1;
        sendFrame({ type: "heartbeat", seq: conn.controllerSeq });
        startHeartbeatLoop();
        // If an owner change bumped stored.revision while this Agent was reconciling, push the
        // newer assignment immediately after reconciliation finishes.
        const latestAssignment = buildAssignmentForAgent(agent);
        if (assignmentSignature(conn.sentAssignment) !== assignmentSignature(latestAssignment)) {
          conn.sentRevision = stored.revision;
          conn.sentAssignment = latestAssignment;
          sendFrame({ type: "assignment", revision: stored.revision, assignment: latestAssignment });
        }
        // Forced so an owner's open Agents page shows a newly approved Agent connecting even before it runs any plugin.
        eventsBridge?.notifyAvailabilityChanged?.(null, { force: true });
        activeChanged();
        updates.onReady(agent.agentId);
        log("agent-reconciled", { agentId: agent.agentId, revision: message.revision, serverState: rt.serverState, active: message.active.length });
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
        case "package_request": {
          handlePackageRequest(message.integrity);
          return;
        }
        case "assignment_ack": {
          if (message.revision !== conn.sentRevision) return;
          agent.acknowledged = { revision: message.revision, active: [...message.active] };
          conn.acknowledgedRevision = message.revision;
          conn.acknowledgedAssignment = [...conn.sentAssignment];
          conn.activePlugins = new Set(message.active.map(pluginVersionKey));
          saveAgents();
          eventsBridge?.notifyAvailabilityChanged?.();
          activeChanged();
          log("agent-assignment-ack", { agentId: agent.agentId, revision: message.revision, active: message.active.length });
          return;
        }
        case "agent_update_status":
          if (message.phase === "restarting") conn.restarting = true;
          updates.onStatus(agent.agentId, message);
          return;
        case "tool_cancel":
          conn.toolRequests.get(message.requestId)?.abort();
          return;
        case "tool_call": {
          const { requestId, plugin, thread, tool, input } = message;
          if (conn.toolRequests.has(requestId)) return failProtocol("Repeated tool request ID.");
          const abort = new AbortController();
          conn.toolRequests.set(requestId, abort);
          const answer = (outcome) => {
            conn.toolRequests.set(requestId, null);
            sendFrame({ type: "tool_result", requestId, outcome });
          };
          const target = { kind: "server", environmentId: agent.server.environmentId };
          if (thread.environmentId !== target.environmentId) {
            answer({ error: { code: "invalid_input", reason: "target_conflict", message: "The thread belongs to another server." } });
            return;
          }
          if (!getRuntime(agent.agentId).ownSession) {
            return answer({ error: { code: "unavailable", reason: "server_unconfirmed", target, message: "The Agent needs its own T3 Code session." } });
          }
          const ready = connectionFor({ ...target, agentId: agent.agentId }, plugin);
          if (ready.error) return answer({ error: ready.error });
          if (ready.conn !== conn) return;
          // The answer and the intervening dispatch, host requests and result all use this connection.
          void dispatcherBridge.invokeForThread({ origin: "agent", thread, tool: { plugin, name: tool, agentId: agent.agentId }, input, signal: abort.signal })
            .then((reply) => answer(reply.outcome === "result" ? { result: reply.result.result } : { error: reply.error }))
            .catch(() => answer({ error: { code: "backend_failed", message: "The tool call failed." } }));
          return;
        }
        case "dispatch_accepted": {
          const inv = conn.invocations.get(message.invocationId);
          inv?.onAccepted();
          return;
        }
        case "dispatch_refused": {
          const inv = conn.invocations.get(message.invocationId);
          conn.invocations.delete(message.invocationId);
          router = endInvocation(router, message.invocationId);
          inv?.onRefused(message.reason);
          checkRevokeDone();
          return;
        }
        case "host_request": {
          const inv = conn.invocations.get(message.invocationId);
          inv?.onHostRequest(message.requestId, message.operation, message.input);
          return;
        }
        case "host_outcome": {
          const inv = conn.invocations.get(message.invocationId);
          inv?.onHostOutcome(message.requestId, message.outcome);
          return;
        }
        case "thread_outcome": {
          const pending = conn.pendingThreadOps.get(message.requestId);
          if (!pending) return;
          conn.pendingThreadOps.delete(message.requestId);
          pending.cleanup();
          if (Object.hasOwn(message.outcome, "result")) {
            pending.resolve(message.outcome.result);
          } else {
            const err = message.outcome.error ?? { code: "backend_failed", message: "The Agent could not complete the thread operation." };
            const { code, message: errMessage, ...details } = err;
            pending.reject(new PairingError(502, code, errMessage, details));
          }
          return;
        }
        case "result": {
          const inv = conn.invocations.get(message.invocationId);
          inv?.onResult(message.outcome);
          return;
        }
        case "terminated": {
          const inv = conn.invocations.get(message.invocationId);
          conn.invocations.delete(message.invocationId);
          router = endInvocation(router, message.invocationId);
          inv?.onTerminated(message.progress);
          checkRevokeDone();
          return;
        }
        case "check_result": {
          conn.checks.get(message.invocationId)?.(message.outcome);
          return;
        }
        case "paired": {
          const pending = conn.pendingPairs.get(message.pairingId);
          if (!pending) {
            failProtocol(`Received paired for unknown pairing ${message.pairingId}.`);
            return;
          }
          if (message.environmentId !== agent.server.environmentId) {
            failProtocol(`Agent reported paired for ${shownId(message.environmentId)}, expected ${shownId(agent.server.environmentId)}.`);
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
          const rt = getRuntime(agent.agentId);
          if (message.pairingId === undefined && (!protocolDefinesOwnSession(conn.protocol) || !rt.ownSession || rt.serverState !== "confirmed" || conn.revoking)) {
            log("agent-message-discarded", { agentId: agent.agentId, type: "event", reason: "no_agent_session" });
            return;
          }
          eventsBridge?.deliverAgentThreadEvent(message.pairingId, message.event, agent.agentId);
          return;
        }
        default:
          failProtocol(`Unexpected Agent message type ${message.type}.`);
      }
    };

    conn.sendFrame = sendFrame;
    conn.closeNormally = closeNormally;

    socket.on("message", (raw, binary) => {
      try {
        handleMessage(raw, binary);
      } catch (error) {
        // A write failed, as on a full disk. The Agent says it again once it is back.
        logFailure(log, "agent-message-failed", error, { agentId: conn.agentId, connectionId });
        closeNormally(1011, "not_stored");
      }
    });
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
      for (const [invocationId, inv] of [...conn.invocations.entries()]) {
        conn.invocations.delete(invocationId);
        inv.onConnectionLost();
      }
      for (const answer of [...conn.checks.values()]) {
        answer({ error: { code: "unavailable", reason: "agent_disconnected", target: { kind: "server", environmentId: conn.environmentId }, message: "The server's Kiroshi Agent disconnected during the check." } });
      }
      for (const [requestId, pending] of [...conn.pendingThreadOps.entries()]) {
        conn.pendingThreadOps.delete(requestId);
        pending.cleanup();
        pending.reject(new PairingError(503, "unavailable", "The Kiroshi Agent disconnected during the thread operation.", { reason: "agent_disconnected", target: { kind: "server", environmentId: conn.environmentId ?? "unknown" } }));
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
        updates.onDisconnected(conn.agentId);
        eventsBridge?.notifyAvailabilityChanged?.();
        log("agent-disconnected", { agentId: conn.agentId, connectionId });
      }
    });
  };

  const assertUpdater = (user) => {
    if (!user.owner) throw new AgentApiError(403, { code: "denied", message: "Only a service owner can update servers.", reason: "not_owner" });
  };
  const UPDATE_REFUSALS = {
    update_in_progress: "Servers are being updated already.",
    no_servers_to_update: "No server that can be updated from here is behind this Controller.",
    no_update_in_progress: "No server is being updated.",
  };
  const rolloutOf = ({ refused, rollout }) => {
    if (refused) throw new AgentApiError(409, { code: "refused", message: UPDATE_REFUSALS[refused], reason: refused, names: [] });
    return rollout;
  };

  /** Ends every pairing that an Agent holds, and keeps for its next connection that it has to end them too. */
  function endPairingsOf(agent, cause) {
    const ended = pairingsBridge?.endAllForAgent(agent.agentId, cause) ?? [];
    if (ended.length > 0) agent.pendingEndPairings = [...new Set([...(agent.pendingEndPairings ?? []), ...ended.map((item) => item.pairingId)])];
  }

  /** Marks a live Agent connection as revoking and settles its active invocations/thread ops as revoked before pairing listeners run. */
  function markLiveConnectionRevoking(agent) {
    const conn = connections.get(agent.agentId);
    if (!conn) return null;
    conn.revoking = true;
    for (const inv of [...conn.invocations.values()]) {
      inv.markRevoked();
    }
    for (const [requestId, pending] of [...conn.pendingThreadOps.entries()]) {
      conn.pendingThreadOps.delete(requestId);
      pending.cleanup();
      pending.reject(new PairingError(503, "unavailable", "The server's Kiroshi Agent was revoked.", { reason: "agent_revoked", target: { kind: "server", environmentId: agent.server.environmentId } }));
    }
    return conn;
  }

  /** Sends `revoke` to a connected Agent and waits a bounded time for terminations and deletion acks. */
  async function revokeLiveConnection(agent) {
    const conn = markLiveConnectionRevoking(agent);
    if (!conn) return;
    eventsBridge?.notifyHolderLost(agent.server.environmentId, "agent_revoked");
    if (conn.phase === "reconciled" && conn.socket.readyState === conn.socket.OPEN) {
      const wait =
        conn.heldPairings.size > 0 || conn.invocations.size > 0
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

    /** Connects pairings, events, plugin manager, and operation dispatcher once constructed. */
    attach({ pairings, events, plugins, dispatcher }) {
      if (pairings) pairingsBridge = pairings;
      if (events) eventsBridge = events;
      if (plugins) pluginsBridge = plugins;
      if (dispatcher) dispatcherBridge = dispatcher;
      confirmEarlierPlaces();
      recomputeControllerActive();
    },

    /** Returns the full contract ControllerModel snapshot for a given caller userId. */
    getControllerModel(userId) {
      const user = userId ? accounts.user(userId) : null;
      const owners = user?.owner ? [user.userId] : [];
      return controllerModel(owners);
    },

    /** Returns owner activity, including placement changes and what each owner confirmed. */
    getChangeHistory(user) {
      if (!user?.owner) {
        throw new AgentApiError(403, { code: "denied", message: "Only a service owner can read placement change history.", reason: "not_owner" });
      }
      return { revision: stored.revision, history: [...stored.changeHistory].reverse() };
    },

    recordPersonSignOut(user, person) {
      const entry = { kind: "person.sign-out", owner: activityOwner(user), person: activityOwner(person), at: new Date(clock()).toISOString(), exposure: [] };
      stored.changeHistory.push(entry);
      saveAgents();
      eventsBridge?.notifyAvailabilityChanged?.(null, { force: true });
    },

    /** The result of an owner's earlier request to add or update a plugin, which its entry in the history keeps. */
    resultOf(userId, requestId) {
      return stored.changeHistory.find(({ owner, result }) => result?.requestId === requestId && owner.userId === userId)?.result;
    },

    /** Whether the history holds an entry, by its revision and time. */
    isRecorded: ({ revision, at }) => stored.changeHistory.some((entry) => entry.revision === revision && entry.at === at),

    /** Calculate the assignment against the proposed release without publishing it to running plugins. */
    versionPlacement(user, kind, { pluginId, version, release }, exposure) {
      const before = controllerModel([]);
      const { policies, bindings, confirmedPlaces, confirmedReach } = withConfirmed(before, repinned(before, pluginId, release), exposure);
      const assigned = policies.some((policy) => policy.plugins.includes(pluginId));
      return {
        policies, bindings, confirmedPlaces, confirmedReach,
        entry: { ...(assigned && { revision: stored.revision + 1 }), kind, pluginId, version, owner: activityOwner(user), at: new Date(clock()).toISOString(), exposure },
      };
    },

    /** Where plugins run once one was added, updated or removed, with the change's entry in the history, as a part of a change. Every target hears of it once it is done. */
    placementPart({ policies, bindings, confirmedPlaces, confirmedReach, entry }) {
      const next = { revision: entry.revision ?? stored.revision, policies, bindings, confirmedPlaces, confirmedReach, changeHistory: [...stored.changeHistory, entry] };
      return {
        file: agentsFile,
        content: { ...stored, ...next },
        done: () => {
          Object.assign(stored, next);
          held.keep();
          this.syncAfterPluginMutation(entry.owner, "committed", entry.pluginId ?? entry.change.pluginId);
        },
      };
    },

    syncToolSettings() {
      const changed = stored.agents.some((agent) => {
        const conn = connections.get(agent.agentId);
        return conn && ["reconciling", "reconciled"].includes(conn.phase) && assignmentSignature(conn.sentAssignment) !== assignmentSignature(buildAssignmentForAgent(agent));
      });
      if (!changed) return;
      stored.revision += 1;
      try {
        saveAgents();
      } catch (error) {
        // The settings are stored already, and the Agents run with them.
        logFailure(log, "agents-not-stored", error);
      }
      syncConnectedAgents();
    },

    /** Recomputes Controller active plugins and pushes any updated assignments after plugin install/pin/revoke/startup validation. */
    syncAfterPluginMutation(actor, kind, pluginId, confirmedExposure = []) {
      const beforeRevision = stored.revision;
      let failure = null;
      if (kind === "plugin.revoke_trust") {
        // Bump revision when an assigned plugin's pin or trust changes so connected Agents acknowledge the new revision.
        const isAssignedAnywhere = stored.policies.some((p) => p.plugins.includes(pluginId));
        if (isAssignedAnywhere) {
          // The owner confirmed every place the new version runs, one it could not run before included.
          const model = controllerModel([]);
          const { confirmedPlaces, confirmedReach } = withConfirmed(model, model, confirmedExposure ?? []);
          Object.assign(stored, { confirmedPlaces, confirmedReach });
          stored.revision += 1;
        }
        stored.changeHistory.push({
          ...(isAssignedAnywhere && { revision: stored.revision }),
          kind,
          pluginId,
          owner: actor ? activityOwner(actor) : null,
          at: new Date(clock()).toISOString(),
          exposure: Array.isArray(confirmedExposure) ? [...confirmedExposure] : [],
        });
        try {
          saveAgents();
        } catch (error) {
          // The trust is withdrawn and stored already, so every Agent hears of it before the owner hears of this.
          failure = error;
        }
      }
      syncConnectedAgents();
      if (kind !== "startup") {
        eventsBridge?.notifyAvailabilityChanged?.(null, { force: true });
        // The plugin's own settings schema changed with its pin.
        eventsBridge?.notifyConfigurationChanged?.();
      }
      if (stored.revision !== beforeRevision) {
        log("plugin-mutation-synced", { kind, pluginId, revision: stored.revision });
      }
      if (failure) throw failure;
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
      eventsBridge?.notifyAvailabilityChanged?.(null, { force: true });
      return toAgentRecord(agent);
    },

    /** Contract `GET /v1/agents`: all Agents for an owner, paired Agents for other users. */
    listForUser(user, callerKind = "user", apiVersion = API_VERSION) {
      const owners = user.owner ? [user.userId] : [];
      const model = controllerModel(owners);
      const callerPairings = pairingsBridge ? pairingsBridge.contractPairingsForUser(user.userId) : [];
      const visible = visibleAgents(model, {
        kind: callerKind,
        userId: user.userId,
        authentication: "ok",
        enabled: [],
        pairings: callerPairings,
      });
      const visibleIds = new Set(visible.map((agent) => agent.agentId));
      return {
        revision: stored.revision,
        ...(acceptsVersion(apiVersion, "1.7") && { controllerVersion: version, ...(user.owner && updates.rollout() && { rollout: updates.rollout() }) }),
        agents: stored.agents.filter((agent) => visibleIds.has(agent.agentId)).map((agent) => toAgentRecord(agent, { apiVersion, owner: user.owner })),
      };
    },

    /** Updates every server that can be updated, or the one named, to the release of this Controller. */
    updateServers(user, agentId) {
      assertUpdater(user);
      if (agentId !== undefined && !stored.agents.some((agent) => agent.agentId === agentId && agent.state !== "revoked")) {
        throw new AgentApiError(409, { code: "refused", message: "No such server.", reason: "unknown_agent", names: [agentId] });
      }
      return rolloutOf(agentId === undefined ? updates.startAll(activityOwner(user)) : updates.startOne(activityOwner(user), agentId));
    },

    cancelServerUpdates(user, options) {
      assertUpdater(user);
      return rolloutOf(updates.cancel(options));
    },

    rejectedRequests(user) {
      if (!user.owner) throw new AgentApiError(403, { code: "denied", reason: "not_owner", message: "Only an owner can see rejected requests." });
      return stored.agents.flatMap((agent) => {
        const kind = rejection(agent);
        return kind ? [{ ...toAgentRecord(agent), waiting: kind === "agent.retry" }] : [];
      });
    },

    allowRequest(user, agentId) {
      if (!user.owner) throw new AgentApiError(403, { code: "denied", reason: "not_owner", message: "Only an owner can allow another request." });
      if (rejection(findStored(agentId)) !== "agent.reject") {
        throw new AgentApiError(409, { code: "refused", reason: "unknown_agent", names: [agentId], message: "Only a rejected request can ask again." });
      }
      const entry = { kind: "agent.retry", change: { agentId }, owner: activityOwner(user), at: new Date(clock()).toISOString(), exposure: [] };
      stored.changeHistory.push(entry);
      saveAgents();
      eventsBridge?.notifyAvailabilityChanged?.(null, { force: true });
    },

    /** Uses the same change calculation as approval, with no writes or enrollment side effects. */
    reviewApproval(user, agentId) {
      const model = controllerModel(user.owner ? [user.userId] : []);
      const actor = { userId: user.userId };
      const change = { kind: "agent.approve", agentId };
      const proposed = checkedChange(model, actor, { change });
      const exposure = proposed.result.outcome === "confirmation_required" ? proposed.result.exposure : [];
      const { state: approved } = exposure.length ? checkedChange(model, actor, { change, confirm: exposure }) : proposed;
      const agent = findStored(agentId);
      const previous = approvedForServer(agent.server.environmentId);
      const target = approved.agents.find((candidate) => candidate.agentId === agentId);
      const placed = new Map(exposure.map((entry) => [entry.pluginId, entry.reach]));
      const plugins = [...assignedPlugins(approved, target).keys()].flatMap((pluginId) => {
        const installed = pluginsBridge?.getInstalledPlugin(pluginId);
        if (!installed || installed.pinned.trust.revokedAt !== null) return [];
        const { manifest } = installed.pinned;
        const reach = placed.get(pluginId);
        if (!reach && (manifest.backend || !manifest.frontend || (target.runtime && failedRequirement(manifest.release, target.runtime, true)))) return [];
        return [{ pluginId, version: installed.version, title: manifest.configuration?.title, hasFrontend: Boolean(manifest.frontend), reach }];
      });
      return {
        revision: model.revision,
        fingerprint: agent.fingerprint,
        ...(previous && { replaces: previous.name }),
        exposure,
        plugins,
      };
    },

    /** Contract `POST /v1/changes`: applies owner placement/Agent lifecycle changes through `applyChange`. */
    applyOwnerChange(user, request, callerKind = "user", apiVersion = API_VERSION, reviewedRevision) {
      const run = async () => {
        const owners = user.owner ? [user.userId] : [];
        const before = controllerModel(owners);
        const outcome = checkedChange(before, { userId: user.userId, kind: callerKind }, request, apiVersion);
        // Even a replacement that brings no plugins ends the previous Agent's pairings.
        if (reviewedRevision !== undefined && reviewedRevision !== before.revision) {
          throw new AgentApiError(409, { code: "refused", reason: "stale_confirmation", names: [], message: "The approval has changed. Review it again." });
        }
        if (outcome.result.outcome !== "applied") return outcome.result;

        // Both the release and its assignment must be durable before either is published.
        const after = outcome.state;
        if (request.change.kind === "plugin.pin" || request.change.kind === "plugin.remove") {
          const { revision, policies, bindings, confirmedPlaces, confirmedReach } = after;
          const { kind, pluginId, version } = request.change;
          const entry = { revision, kind, change: request.change, owner: activityOwner(user), at: new Date(clock()).toISOString(), exposure: request.confirm ?? [] };
          const placement = { policies, bindings, confirmedPlaces, confirmedReach, entry };
          if (kind === "plugin.pin") {
            pluginsBridge.pinVersion(user, {
              pluginId, version, confirmRuntimeChange: true, confirm: request.confirm, controllerModel: before,
              save: (part) => saveVersion(placement, part),
            });
          } else {
            pluginsBridge.assertRemovable({ pluginId, policies: stored.policies });
            removePlugin(user, placement);
          }
          log("change-applied", { kind, revision, user: user.userId });
          return outcome.result;
        }
        const revokedAgents = [];
        const reidentifiedAgents = [];

        // What an Agent held for its server ends first. When a later write fails, the owner makes the whole change
        // again, and the Agent, cut off below, ends what it is granted no more.
        for (const nextAgent of after.agents) {
          const current = findStored(nextAgent.agentId);
          if (!current) continue;
          const wasApproved = current.state === "approved";
          const oldEnvId = current.server.environmentId;
          const isRevoked = current.state !== "revoked" && nextAgent.state === "revoked";
          const isReidentified = !isRevoked && wasApproved && oldEnvId !== nextAgent.server.environmentId;
          if (isRevoked) revokedAgents.push({ agent: current, wasApproved });
          else if (isReidentified) reidentifiedAgents.push({ agent: current, oldEnvId });
        }
        try {
          for (const { agent, wasApproved } of revokedAgents) {
            // Mark the Agent's active invocations revoked BEFORE ending pairings so pairing-ended
            // listeners cannot emit a spurious `cancel(access_revoked)` ahead of `revoke`.
            markLiveConnectionRevoking(agent);
            // A rejected request never served its environment; another approved Agent may be serving it now.
            if (wasApproved) eventsBridge?.notifyHolderLost(agent.server.environmentId, "agent_revoked");
            endPairingsOf(agent, "agent_revoked");
          }
          for (const { agent, oldEnvId } of reidentifiedAgents) {
            eventsBridge?.notifyHolderLost(oldEnvId, "server_lost");
            endPairingsOf(agent, "agent_identity_changed");
          }
          for (const nextAgent of after.agents) {
            const current = findStored(nextAgent.agentId);
            if (!current) continue;
            current.state = nextAgent.state;
            current.tags = [...nextAgent.tags];
            current.server = nextAgent.server;
          }
          for (const { agent } of revokedAgents) agent.publicKey = null;

          stored.revision = after.revision;
          stored.policies = [...after.policies];
          stored.bindings = [...after.bindings];
          stored.confirmedReach = { ...after.confirmedReach };
          stored.confirmedPlaces = { ...after.confirmedPlaces };
          stored.changeHistory.push({
            revision: stored.revision,
            kind: request.change.kind === "agent.revoke" && revokedAgents.some(({ wasApproved }) => !wasApproved)
              ? "agent.reject" : request.change.kind,
            change: request.change,
            owner: activityOwner(user),
            at: new Date(clock()).toISOString(),
            exposure: request.change.kind === "placement.confirm" ? [request.change] : (request.confirm ?? []),
          });
          saveAgents();
        } catch (error) {
          held.undo();
          // The Agent is as it was. It connects again, and its work starts anew.
          for (const { agent } of [...revokedAgents, ...reidentifiedAgents]) connections.get(agent.agentId)?.closeNormally(1011, "not_stored");
          throw error;
        }

        for (const { agent } of revokedAgents) {
          await revokeLiveConnection(agent);
          const rt = getRuntime(agent.agentId);
          rt.connected = false;
          rt.reconciled = false;
        }

        for (const { agent } of reidentifiedAgents) {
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

        syncConnectedAgents();
        eventsBridge?.notifyAvailabilityChanged?.(null, { force: true });
        log("change-applied", { kind: request.change.kind, revision: stored.revision, user: user.userId });
        return outcome.result;
      };
      const next = changeLock.then(run, run);
      changeLock = next.catch(() => {});
      return next;
    },

    /**
     * Dispatches one authorized invocation over the target Agent's live WebSocket connection.
     * Never redirects to the Controller or any other Agent; enforces per-plugin readiness,
     * live reauthorization before host_perform, resume, and result, and immediate interruption
     * on cancellation, timeout, revocation, withdrawal, server loss, or disconnect.
     */
    dispatchRemoteInvocation({
      invocationId,
      recordId = undefined,
      callId,
      target,
      plugin,
      operation,
      tool,
      input,
      caller,
      thread,
      deadlineAt,
      recheckAccess,
      authorizeAgentHostOp,
      runControllerHostOp,
      validateResult,
      onAccepted = null,
    }) {
      const targetNamed = { kind: "server", environmentId: target.environmentId };
      const failNow = (reason, message) => ({
        stop: () => {},
        promise: Promise.resolve({
          outcome: "error",
          error: { code: "unavailable", reason, target: targetNamed, message },
          effects: [],
          progress: "not_started",
        }),
      });

      const ready = connectionFor(target, plugin);
      if (ready.error) return failNow(ready.error.reason, ready.error.message);
      const { agent, conn, rt } = ready;
      if (tool) {
        const settings = (list) => list.find((item) => pluginVersionKey(item) === pluginVersionKey(plugin)).toolSettings;
        if (JSON.stringify(settings(conn.sentAssignment)) !== JSON.stringify(settings(conn.acknowledgedAssignment))) {
          return failNow("reconciling", "The Agent has not acknowledged the new tool settings.");
        }
      }
      const wireCaller = dispatchCaller(caller, conn.protocol);
      if (wireCaller === undefined) {
        return failNow("incompatible", `The target Agent speaks protocol ${conn.protocol}, which runs nothing without a person. Update the Agent.`);
      }

      if (thread !== undefined && !isApiValue("ThreadId", thread.threadId, conn.protocol ?? undefined)) {
        return failNow("incompatible", `The target Agent speaks protocol ${conn.protocol}, which does not support this thread ID.`);
      }

      const routed = dispatchTo(router, agent.agentId, invocationId);
      if ("refused" in routed) {
        return failNow("agent_disconnected", "The server's Kiroshi Agent is disconnected.");
      }
      router = routed.router;

      let resolvePromise;
      const promise = new Promise((resolve) => {
        resolvePromise = resolve;
      });

      const effects = [];
      let settled = false;
      let answered = "none"; // none | accepted | refused
      let withdrawn = false;
      let serverLost = false;
      let revoked = false;
      let cancelSent = false;
      const hostAborts = new Set();

      const abortPendingHostOps = () => {
        for (const ac of [...hostAborts]) {
          if (!ac.signal.aborted) ac.abort();
        }
        hostAborts.clear();
      };

      const finishCaller = (result) => {
        if (settled) return;
        settled = true;
        abortPendingHostOps();
        resolvePromise(result);
      };

      const sendCancelOnce = (reason) => {
        if (cancelSent || revoked || conn.revoking || serverLost) return;
        const effectiveReason = withdrawn ? "withdrawn" : reason;
        cancelSent = true;
        router = stopInvocation(router, invocationId);
        if (conn.socket.readyState === conn.socket.OPEN) {
          conn.sendFrame({ type: "cancel", invocationId, reason: effectiveReason });
        }
      };

      const inv = {
        invocationId,
        plugin,
        stop(kind, reason) {
          if (settled) return;
          const err =
            kind === "cancelled"
              ? cancelledError()
              : kind === "timeout"
                ? timeoutError()
                : interruptedError(reason ?? "access_revoked", targetNamed);
          const cancelReason = kind === "cancelled" ? "cancelled" : kind === "timeout" ? "timeout" : reason ?? "access_revoked";
          sendCancelOnce(cancelReason);
          finishCaller({ outcome: "error", error: err, effects, progress: "in_worker" });
        },
        markWithdrawn() {
          withdrawn = true;
          abortPendingHostOps();
          if (answered === "accepted") {
            sendCancelOnce("withdrawn");
            finishCaller({ outcome: "error", error: interruptedError("withdrawn", targetNamed), effects, progress: "in_worker" });
          } else {
            finishCaller({ outcome: "error", error: interruptedError("withdrawn", targetNamed), effects, progress: "not_started" });
          }
        },
        markServerLost() {
          serverLost = true;
          router = stopInvocation(router, invocationId);
          finishCaller({ outcome: "error", error: interruptedError("server_lost", targetNamed), effects, progress: "in_worker" });
        },
        markRevoked() {
          revoked = true;
          router = stopInvocation(router, invocationId);
          finishCaller({ outcome: "error", error: interruptedError("agent_revoked", targetNamed), effects, progress: "in_worker" });
        },
        onConnectionLost() {
          // An Agent accepts a call before it says that it restarts, so one that it did not accept never ran.
          if (conn.restarting && answered === "none") {
            finishCaller({ outcome: "error", error: { code: "unavailable", reason: "agent_disconnected", target: targetNamed, message: "The server's Kiroshi Agent restarts for an update." }, effects, progress: "not_started" });
            return;
          }
          finishCaller({ outcome: "error", error: interruptedError("connection_lost", targetNamed), effects, progress: "in_worker" });
        },
        onAccepted() {
          answered = "accepted";
          try {
            onAccepted?.();
          } catch {}
          if (withdrawn && !serverLost && !revoked && !conn.revoking) {
            sendCancelOnce("withdrawn");
          }
        },
        onRefused(reason) {
          answered = "refused";
          const mapped =
            reason === "server_not_confirmed"
              ? rt.serverState === "changed"
                ? "server_changed"
                : rt.serverState === "unavailable"
                  ? "server_unavailable"
                  : "server_unconfirmed"
              : "not_assigned";
          finishCaller({
            outcome: "error",
            error: { code: "unavailable", reason: mapped, target: targetNamed, message: `The Agent refused dispatch (${reason}).` },
            effects,
            progress: "not_started",
          });
        },
        async onHostRequest(requestId, hostOpName, hostInput) {
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          const check = await recheckAccess("host_operation", { operation: hostOpName, input: hostInput });
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          if (!check?.ok) {
            inv.stop("interrupted", check?.reason ?? "access_revoked");
            return;
          }

          const effect = { requestId, operation: hostOpName, status: "in_flight", startedAt: new Date().toISOString() };
          effects.push(effect);

          const agentAuth = await authorizeAgentHostOp({ operation: hostOpName, input: hostInput });
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          if (agentAuth !== null) {
            if (agentAuth.perform) {
              conn.sendFrame({ type: "host_perform", invocationId, requestId, authorization: agentAuth.authorization });
              return;
            }
            effect.finishedAt = new Date().toISOString();
            effect.status = "failed";
            const resumeCheck = await recheckAccess("resume", { requestId, operation: hostOpName });
            if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
            if (!resumeCheck?.ok) {
              inv.stop("interrupted", resumeCheck?.reason ?? "access_revoked");
              return;
            }
            conn.sendFrame({ type: "resume", invocationId, requestId, outcome: agentAuth.outcome });
            return;
          }

          // Controller-side host operation (`config.read`, `state.*`, `shared.*`, `plugin.invoke`).
          const ac = new AbortController();
          hostAborts.add(ac);
          let hostOutcome;
          try {
            hostOutcome = await runControllerHostOp({ requestId, operation: hostOpName, input: hostInput, signal: ac.signal });
            effect.finishedAt = new Date().toISOString();
            effect.status = hostOutcome && Object.hasOwn(hostOutcome, "result") ? "completed" : "failed";
          } catch {
            effect.finishedAt = new Date().toISOString();
            effect.status = ac.signal.aborted || settled ? "unconfirmed" : "failed";
            hostOutcome = { error: { code: "backend_failed", message: "The host operation failed." } };
          } finally {
            hostAborts.delete(ac);
          }
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          const resumeCheck = await recheckAccess("resume", { requestId, operation: hostOpName });
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          if (!resumeCheck?.ok) {
            inv.stop("interrupted", resumeCheck?.reason ?? "access_revoked");
            return;
          }
          conn.sendFrame({ type: "resume", invocationId, requestId, outcome: hostOutcome });
        },
        async onHostOutcome(requestId, outcome) {
          const effect = effects.find((item) => item.requestId === requestId);
          if (effect) {
            effect.finishedAt = new Date().toISOString();
            effect.status = outcome && Object.hasOwn(outcome, "result") ? "completed" : "failed";
          }
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          const resumeCheck = await recheckAccess("resume", { requestId });
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          if (!resumeCheck?.ok) {
            inv.stop("interrupted", resumeCheck?.reason ?? "access_revoked");
            return;
          }
          conn.sendFrame({ type: "resume", invocationId, requestId, outcome });
        },
        async onResult(outcome) {
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          const check = await recheckAccess("result", {});
          if (settled || withdrawn || serverLost || revoked || conn.revoking || cancelSent) return;
          if (!check?.ok) {
            inv.stop("interrupted", check?.reason ?? "access_revoked");
            return;
          }
          conn.invocations.delete(invocationId);
          router = endInvocation(router, invocationId);
          const { error } = outcome;
          if (error && Object.hasOwn(WORKER_ENDS, error.code)) {
            const said =
              tool && error.code === "backend_failed" ? backendFailed("The plugin failed while running the tool.")
              // The Agent checked a tool's arguments, and says what the coding agent can correct.
              : tool && error.code === "invalid_input" ? error
              : WORKER_ENDS[error.code](error);
            finishCaller({ outcome: "error", error: said, effects, progress: "ended" });
            return;
          }
          const released = releaseOutcome({ callId, operation, target }, outcome, validateResult);
          if (released.outcome === "result") {
            finishCaller({ outcome: "result", result: released.result, effects, progress: "ended" });
          } else {
            finishCaller({ outcome: "error", error: released.error, effects, progress: "ended" });
          }
        },
        onTerminated(progress) {
          finishCaller({ outcome: "error", error: interruptedError("connection_lost", targetNamed), effects, progress });
        },
      };

      conn.invocations.set(invocationId, inv);
      conn.sendFrame({
        type: "dispatch",
        invocationId,
        agentId: agent.agentId,
        environmentId: target.environmentId,
        revision: conn.acknowledgedRevision,
        plugin: { pluginId: plugin.pluginId, version: plugin.version },
        ...(tool ? { tool: tool.name } : { operation: operation.name }),
        input,
        caller: wireCaller,
        ...(thread ? { thread } : {}),
        deadlineAt: new Date(deadlineAt).toISOString(),
        ...(recordId !== undefined ? { recordId } : {}),
      });

      return { stop: inv.stop, promise };
    },

    /**
     * Asks an Agent of a protocol with checks to run the operation that a plugin's manifest names as its
     * `check`. Answers what the operation returned or the error it ended with, at the latest at `deadlineAt`.
     */
    askCheck({ target, plugin, operation, deadlineAt }) {
      const { error, conn } = connectionFor(target, plugin);
      if (error) return Promise.resolve({ error });
      const invocationId = `check-${randomUUID()}`;
      ({ router } = dispatchTo(router, target.agentId, invocationId));
      return new Promise((resolve) => {
        const answer = (outcome) => {
          clearTimeout(timer);
          conn.checks.delete(invocationId);
          router = endInvocation(router, invocationId);
          resolve(outcome);
        };
        // An answer that comes later still is discarded, as one to an unknown invocation.
        const timer = setTimeout(() => answer({ error: timeoutError() }), deadlineAt - Date.now()).unref();
        conn.checks.set(invocationId, answer);
        conn.sendFrame({
          type: "check",
          invocationId,
          agentId: target.agentId,
          environmentId: target.environmentId,
          revision: conn.acknowledgedRevision,
          plugin,
          operation,
          deadlineAt: new Date(deadlineAt).toISOString(),
        });
      });
    },

    /** An Agent's live connection and the protocol version it speaks, or undefined when it has none. */
    connectionOf(agentId) {
      const conn = connections.get(agentId);
      return conn && { connectionId: conn.connectionId, protocol: conn.protocol };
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

    /** Whether a thread can be addressed over the protocol negotiated with this Agent. */
    supportsThreadId(agentId, threadId) {
      return isApiValue("ThreadId", threadId, connections.get(agentId)?.protocol ?? undefined);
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

    /** Routes a Controller-authorized `thread.read` or `thread.command` to the Agent holding the pairing, or without one to the server's Agent for its own connection. */
    performThreadOp(agentId, { pairingId, environmentId, operation, threadId, only, command, args, signal }) {
      const targetNamed = { kind: "server", environmentId };
      const agent = findStored(agentId);
      if (!agent || agent.state !== "approved" || agent.server.environmentId !== environmentId) {
        return Promise.reject(new PairingError(503, "unavailable", "No approved Agent is registered for this server.", { reason: agent?.state === "revoked" ? "agent_revoked" : "no_agent", target: targetNamed }));
      }
      const conn = connections.get(agentId);
      const rt = getRuntime(agentId);
      if (!conn || conn.socket.readyState !== conn.socket.OPEN) {
        return Promise.reject(new PairingError(503, "unavailable", "The server's Kiroshi Agent is disconnected.", { reason: "agent_disconnected", target: targetNamed }));
      }
      if (conn.phase !== "reconciled") {
        return Promise.reject(new PairingError(503, "unavailable", "The server's Kiroshi Agent is still reconciling.", { reason: "reconciling", target: targetNamed }));
      }
      if (conn.revoking) {
        return Promise.reject(new PairingError(503, "unavailable", "The server's Kiroshi Agent was revoked.", { reason: "agent_revoked", target: targetNamed }));
      }
      if (rt.serverState !== "confirmed") {
        const reason = rt.serverState === "changed" ? "server_changed" : rt.serverState === "unavailable" ? "server_unavailable" : "server_unconfirmed";
        return Promise.reject(new PairingError(503, "unavailable", "The server alongside this Kiroshi Agent is not confirmed.", { reason, target: targetNamed }));
      }
      if (pairingId === undefined && !protocolDefinesOwnSession(conn.protocol)) {
        return Promise.reject(new PairingError(503, "unavailable", `The server's Kiroshi Agent speaks protocol ${conn.protocol}, which reaches a thread only for a person. Update the Agent.`, { reason: "incompatible", target: targetNamed }));
      }
      if (pairingId !== undefined && !conn.heldPairings.has(pairingId)) {
        return Promise.reject(new PairingError(403, "denied", "You do not hold an active pairing on this Agent.", { reason: "no_pairing" }));
      }
      if (signal?.aborted) {
        return Promise.reject(new PairingError(409, "cancelled", "The thread operation was cancelled."));
      }

      if (!isApiValue("ThreadId", threadId, conn.protocol ?? undefined)) {
        return Promise.reject(new PairingError(503, "unavailable", `The target Agent speaks protocol ${conn.protocol}, which does not support this thread ID.`, { reason: "incompatible", target: targetNamed }));
      }

      const requestId = `thop-${randomUUID()}`;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          conn.pendingThreadOps.delete(requestId);
          cleanup();
          reject(new PairingError(409, "cancelled", "The thread operation was cancelled."));
        };
        const timer = setTimeout(() => {
          conn.pendingThreadOps.delete(requestId);
          cleanup();
          reject(new PairingError(504, "timeout", "The Agent did not complete the thread operation in time."));
        }, pairTimeoutMs);
        timer.unref?.();
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        conn.pendingThreadOps.set(requestId, { resolve, reject, timer, cleanup });
        const sent = conn.sendFrame({
          type: "thread_perform",
          requestId,
          ...(pairingId !== undefined ? { pairingId } : {}),
          operation,
          threadId,
          // An Agent of an earlier protocol sends all of it, and the Controller takes the rest away.
          ...(only !== undefined && acceptsVersion(conn.protocol, "1.6") ? { only } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(args !== undefined ? { args } : {}),
        });
        if (!sent) {
          conn.pendingThreadOps.delete(requestId);
          cleanup();
          reject(new PairingError(503, "unavailable", "The server's Kiroshi Agent is disconnected.", { reason: "agent_disconnected", target: targetNamed }));
        }
      });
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
        try {
          saveAgents();
        } catch (error) {
          // An Agent that is not told now ends it when it connects again, because it is granted no more.
          logFailure(log, "agents-not-stored", error);
        }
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

    /** Registers a listener invoked whenever the Controller's effective assignment changes. */
    onAssignmentChanged(listener) {
      assignmentListeners.add(listener);
      return () => assignmentListeners.delete(listener);
    },

    /** Registers a listener invoked whenever a plugin may have become active on a target, or have stopped being active while an Agent stays connected. */
    onActiveChanged(listener) {
      activeListeners.add(listener);
      return () => activeListeners.delete(listener);
    },

    /** Registers a listener invoked whenever an Agent delivers a journal or termination report. */
    onReportRecorded(listener) {
      reportListeners.add(listener);
      return () => reportListeners.delete(listener);
    },

    /** For tests: recorded transcripts for every Agent connection handled by this Controller. */
    transcripts: () => transcripts,

    /** Calls off the updates that wait for an Agent's calls to end. Comes before anything ends those calls. */
    closeUpdates: () => updates.close(),

    /** Closes all live Agent connections cleanly without revoking any Agent. */
    close() {
      updates.close();
      for (const socket of allSockets) socket.terminate();
      for (const client of wsServer.clients) client.terminate();
      return new Promise((done) => wsServer.close(() => done()));
    },
  };
}
