// Updates the Agents of Dev Containers to the release this Controller runs: one server first, and the
// others only once that one works. Each Agent stages the release, waits until no call runs on it, and
// goes back by itself when the release does not start. This module decides which Agent goes when, how
// long each step may take, and how an attempt ended. `agents.mjs` tells it what the Agents say.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { comparePackageVersions, protocolDefinesAgentUpdate } from "@wyrd-company/kiroshi-service-contract";

import { logFailure, readRecord, writeRecord } from "./store.mjs";

/** How long an Agent may take for each step. It waits two minutes for its calls to end, and the Controller a little longer. */
const STEP_MS = { staging: 5 * 60_000, waiting_idle: 135_000, restarting: 120_000 };
/** How many servers update at once after the first. */
const AT_ONCE = 4;
const GOES_ON = new Set(["queued", "staging", "waiting_idle", "restarting"]);
const BEFORE_RESTART = new Set(["staging", "waiting_idle"]);

const isActive = (rollout) => rollout?.phase === "running" || rollout?.phase === "cancelling";

/**
 * - `servers()` lists the approved Agents as `{ agentId, name, connected, reconciled, ready, protocol, version, updateSupport }`.
 * - `send(agentId, message)` answers whether the Agent was there to get it.
 * - `changed(event)` tells the windows of service owners, and `record(owner, rollout)` writes the rollout to Activity.
 */
export function createServerUpdates({ dir, version, servers, send, changed, record, stepMs = STEP_MS, clock = Date.now, log = () => {} }) {
  const file = join(dir, "server-updates.json");
  /** `rollout` is the one that runs or the last one, and `states` the last attempt of each Agent, which can still hear of its end later. */
  const stored = { rollout: null, states: {}, ...readRecord(file, {}) };
  const timers = new Map();
  let closed = false;

  const save = () => {
    try {
      writeRecord(file, stored);
    } catch (error) {
      // The update goes on. After a restart the last state that was written shows.
      logFailure(log, "server-updates-not-stored", error);
    }
  };
  const at = () => new Date(clock()).toISOString();
  const serverOf = (agentId) => servers().find((server) => server.agentId === agentId);
  const entryOf = (agentId) => stored.rollout?.agents.find((entry) => entry.agentId === agentId);
  /** The Agent's entry in the rollout that runs, while its attempt goes on. */
  const running = (agentId, attemptId) => {
    const entry = isActive(stored.rollout) ? entryOf(agentId) : undefined;
    return entry && GOES_ON.has(entry.state.phase) && (attemptId === undefined || entry.state.attemptId === attemptId) ? entry : undefined;
  };
  const isBehind = (server) =>
    server.connected && server.reconciled && server.updateSupport === "devcontainer-feature" && protocolDefinesAgentUpdate(server.protocol) && comparePackageVersions(server.version, version) < 0;

  function toRollout(rollout) {
    const count = (...phases) => rollout.agents.filter(({ state }) => phases.includes(state.phase)).length;
    return {
      rolloutId: rollout.rolloutId,
      phase: rollout.phase,
      ...(rollout.reason && { reason: rollout.reason }),
      targetVersion: rollout.targetVersion,
      canaryAgentId: rollout.agents[0].agentId,
      counts: {
        total: rollout.agents.length,
        queued: count("queued"),
        updating: count("staging", "waiting_idle", "restarting"),
        succeeded: count("succeeded"),
        failed: count("rolled_back", "failed", "deferred", "timed_out", "disconnected"),
        cancelled: count("cancelled"),
      },
      agents: rollout.agents.map(({ agentId, state }) => ({ agentId, updateState: state })),
    };
  }

  /** `started` is false for a server that the rollout never touched, whose last attempt stays the one before. */
  function move(entry, phase, reason, { started = true } = {}) {
    const { reason: _before, ...state } = entry.state;
    entry.state = { ...state, phase, ...(reason && { reason }), updatedAt: at() };
    if (started) stored.states[entry.agentId] = entry.state;
    clearTimeout(timers.get(entry.agentId));
    timers.delete(entry.agentId);
    if (stepMs[phase]) {
      timers.set(entry.agentId, setTimeout(() => {
        if (BEFORE_RESTART.has(phase)) send(entry.agentId, { type: "agent_update_cancel", attemptId: state.attemptId });
        settle(entry, "timed_out", `${phase}_timeout`);
      }, stepMs[phase]).unref());
    }
    log("server-update", { agentId: entry.agentId, attemptId: state.attemptId, phase, reason });
    save();
    changed({ change: "agent_updated", agentId: entry.agentId, rolloutId: stored.rollout.rolloutId });
  }

  function endRollout(phase, reason) {
    const { rollout } = stored;
    rollout.phase = phase;
    if (reason) rollout.reason = reason;
    log("server-rollout-ended", { rolloutId: rollout.rolloutId, phase, reason });
    save();
    try {
      record(rollout.owner, {
        targetVersion: rollout.targetVersion,
        phase,
        agents: rollout.agents.map(({ agentId, name, state }) => ({ agentId, name, phase: state.phase, ...(state.reason && { reason: state.reason }) })),
      });
    } catch (error) {
      logFailure(log, "server-rollout-not-recorded", error);
    }
    changed({ change: "rollout_updated", rolloutId: rollout.rolloutId });
  }

  function start(entry) {
    const server = serverOf(entry.agentId);
    if (server?.version === version) return move(entry, "cancelled", "already_updated", { started: false });
    entry.wasConfirmed = server?.ready === true;
    const deadlineAt = new Date(clock() + stepMs.staging + stepMs.waiting_idle).toISOString();
    const sent = server && isBehind(server) && send(entry.agentId, { type: "agent_update", attemptId: entry.state.attemptId, targetVersion: version, deadlineAt });
    move(entry, sent ? "staging" : "disconnected");
  }

  /** Starts what may start now, and ends the rollout when nothing is left. */
  function advance() {
    const { rollout } = stored;
    if (!isActive(rollout)) return;
    const [first] = rollout.agents;
    const inProgress = () => toRollout(rollout).counts.updating;
    if (rollout.phase === "running") {
      if (GOES_ON.has(first.state.phase)) return;
      if (first.state.phase !== "succeeded") {
        for (const entry of rollout.agents) if (entry.state.phase === "queued") move(entry, "cancelled", "first_server_failed", { started: false });
        return endRollout("halted");
      }
      for (const entry of rollout.agents) {
        if (inProgress() >= AT_ONCE) break;
        if (entry.state.phase === "queued") start(entry);
      }
    }
    if (rollout.agents.some(({ state }) => GOES_ON.has(state.phase))) return;
    if (rollout.phase === "cancelling") return endRollout("cancelled");
    endRollout(toRollout(rollout).counts.failed > 0 ? "completed_with_failures" : "completed");
  }

  function settle(entry, phase, reason) {
    move(entry, phase, reason);
    advance();
  }

  /** An attempt succeeds once its release was kept and its Agent is back on it, as ready as it was before. */
  function check(agentId) {
    const entry = running(agentId);
    if (!entry?.kept) return;
    const server = serverOf(agentId);
    if (server?.connected && server.reconciled && server.version === version && (server.ready || !entry.wasConfirmed)) settle(entry, "succeeded");
  }

  /** What an Agent says of an attempt that is over here, such as one that took too long. It changes what the server shows, and no rollout. */
  function hearLate(agentId, attemptId, phase, reason) {
    const state = stored.states[agentId];
    if (state?.attemptId !== attemptId || running(agentId, attemptId) || state.phase === phase) return;
    const { reason: _before, ...rest } = state;
    stored.states[agentId] = { ...rest, phase, ...(reason && { reason }), updatedAt: at() };
    save();
    changed({ change: "agent_updated", agentId });
  }

  function begin(user, chosen) {
    if (isActive(stored.rollout)) return { refused: "update_in_progress" };
    if (chosen.length === 0) return { refused: "no_servers_to_update" };
    stored.rollout = {
      rolloutId: `rollout-${randomUUID()}`,
      phase: "running",
      targetVersion: version,
      owner: user,
      agents: chosen.map(({ agentId, name }) => ({ agentId, name, state: { phase: "queued", targetVersion: version, attemptId: randomUUID(), updatedAt: at() } })),
    };
    log("server-rollout-started", { rolloutId: stored.rollout.rolloutId, targetVersion: version, servers: chosen.length });
    start(stored.rollout.agents[0]);
    changed({ change: "rollout_updated", rolloutId: stored.rollout.rolloutId });
    advance();
    return { rollout: toRollout(stored.rollout) };
  }

  return {
    /** Ends a rollout that the last stop of this Controller interrupted. Its Agents gave up, unless they were restarting. */
    recover() {
      const { rollout } = stored;
      if (!isActive(rollout)) return;
      for (const entry of rollout.agents) {
        const { phase } = entry.state;
        if (phase === "queued") move(entry, "cancelled", "controller_restart", { started: false });
        else if (GOES_ON.has(phase)) move(entry, BEFORE_RESTART.has(phase) ? "disconnected" : "timed_out", "controller_restart");
      }
      endRollout("interrupted", "controller_restart");
    },

    /** Updates every server that can be: a ready one first, by name, and then the others. */
    startAll(user) {
      const behind = servers().filter(isBehind).sort((a, b) => a.name.localeCompare(b.name) || a.agentId.localeCompare(b.agentId));
      const first = behind.find(({ ready }) => ready) ?? behind[0];
      return begin(user, first ? [first, ...behind.filter((server) => server !== first)] : []);
    },
    startOne: (user, agentId) => begin(user, servers().filter((server) => server.agentId === agentId && isBehind(server))),

    cancel({ force = false } = {}) {
      const { rollout } = stored;
      if (!isActive(rollout)) return { refused: "no_update_in_progress" };
      const giveUp = force || rollout.phase === "cancelling";
      rollout.phase = "cancelling";
      for (const entry of rollout.agents) {
        const { phase, attemptId } = entry.state;
        if (phase === "queued") move(entry, "cancelled", undefined, { started: false });
        else if (GOES_ON.has(phase)) {
          if (BEFORE_RESTART.has(phase)) send(entry.agentId, { type: "agent_update_cancel", attemptId });
          if (giveUp) move(entry, "cancelled");
        }
      }
      save();
      changed({ change: "rollout_updated", rolloutId: rollout.rolloutId });
      advance();
      return { rollout: toRollout(rollout) };
    },

    /** The Agent says where its attempt is. */
    onStatus(agentId, { attemptId, phase, reason }) {
      if (closed) return;
      const entry = running(agentId, attemptId);
      if (phase === "succeeded") {
        if (!entry) return hearLate(agentId, attemptId, "succeeded");
        entry.kept = true;
        return check(agentId);
      }
      if (!entry) return;
      const order = ["queued", "staging", "waiting_idle", "restarting"];
      if (order.includes(phase)) {
        // A repeated status does not start the time of its step again.
        if (order.indexOf(phase) > order.indexOf(entry.state.phase)) move(entry, phase);
        return;
      }
      // The Agent gives up by itself only when its time is over.
      if (phase === "cancelled" && stored.rollout.phase !== "cancelling") return settle(entry, "timed_out", reason);
      settle(entry, phase, reason);
    },

    /** The Agent connected and says how its last attempt ended. */
    onReport(agentId, outcome) {
      if (!outcome) return;
      const { attemptId, result, reason } = outcome;
      const entry = running(agentId, attemptId);
      if (!entry) return hearLate(agentId, attemptId, result, reason);
      if (result === "succeeded") entry.kept = true;
      else settle(entry, result, reason);
    },

    /** The Agent reconciled, or its server became ready. */
    onReady: check,

    onDisconnected(agentId) {
      // When this Controller stops, every Agent disconnects. Its next start says so for the whole rollout.
      if (closed) return;
      const entry = running(agentId);
      if (entry && BEFORE_RESTART.has(entry.state.phase)) settle(entry, "disconnected");
    },

    rollout: () => (stored.rollout ? toRollout(stored.rollout) : undefined),
    stateOf: (agentId) => running(agentId)?.state ?? stored.states[agentId],

    /**
     * Calls off each update that waits. It comes before this Controller ends its calls: an Agent whose last
     * call ends that way would be idle while still connected, and restart. The next start ends the rollout.
     */
    close() {
      if (closed) return;
      closed = true;
      for (const { agentId, state } of isActive(stored.rollout) ? stored.rollout.agents : []) {
        if (BEFORE_RESTART.has(state.phase)) send(agentId, { type: "agent_update_cancel", attemptId: state.attemptId });
      }
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}
