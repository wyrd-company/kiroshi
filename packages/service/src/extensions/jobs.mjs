// Controller-owned background job scheduler and durable occurrence/record ledger.
//
// Enforces the service roles & service contract scheduling invariants:
// - Scheduling lives strictly on the Controller (Kiroshi Agents never schedule jobs).
// - Supports `shared` (owner-enabled, one installation instance) and `user` (per-user instance)
//   scopes independently of `controller`, `server` (one named environmentId, never redirected),
//   and `assigned-agents` (deduplicated union of direct & tag bindings for user-paired Agents) targets.
// - Retains timestamped assignment, pairing, and instance history back to the earliest uncommitted
//   due time and uses the exact same `computeAsOfTargetSet` computation for timely ticks, delayed
//   ticks, and crash/restart recovery.
// - Persists each occurrence's entire target set (`pending`) and advanced scheduling position
//   atomically BEFORE dispatching any target, marks each record `dispatching` atomically BEFORE
//   sending, checks live use conditions immediately before dispatch, and sends each record at most
//   once (never replaying possible effects).
// - Startup recovery settles all open records (`pending` -> `missed`, `dispatching`/`running` ->
//   `interrupted` with `controller_restart`), writes `missed` records for due times passed while
//   stopped using the retained as-of history, and attaches Controller & Agent journal/termination
//   reports without changing settled outcomes.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  API_VERSION,
  assignedPlugins,
  decideCall,
  hasHostOperationAccess,
  isOpen,
  mayReadJob,
  recoverRecord,
  transitionRecord,
} from "@wyrd-company/kiroshi-service-contract";

import { validateJsonSchema } from "../runtime/json-schema.mjs";
import { readRecord, writeRecord } from "./store.mjs";

export const JOBS_FILE = "jobs.json";

export class JobError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "JobError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const targetFromKey = (targetKey) =>
  targetKey === "controller" ? { kind: "controller" } : { kind: "server", environmentId: targetKey };

function validateSchema(schema, value) {
  if (!schema || typeof schema !== "object") return true;
  try {
    return validateJsonSchema(schema, value);
  } catch {
    return false;
  }
}

function makeInstanceId({ scope, userId, pluginId, jobName, targetKind, environmentId }) {
  const safe = (text) => String(text).replace(/[^A-Za-z0-9._-]/gu, "_");
  const ownerPart = scope === "shared" ? "shared" : safe(userId);
  const envPart = targetKind === "server" && environmentId ? `-${safe(environmentId)}` : "";
  return `job-${ownerPart}-${safe(pluginId)}-${safe(jobName)}${envPart}`.slice(0, 128);
}

/**
 * Builds a compact assignment snapshot from a `ControllerModel` for as-of target set evaluation.
 */
function snapshotAssignment(model, at) {
  const controllerPlugins = [...assignedPlugins(model, undefined).keys()].sort();
  const byEnvironment = {};
  for (const agent of model.agents ?? []) {
    if (agent.state !== "approved") continue;
    const pluginIds = [...assignedPlugins(model, agent).keys()].sort();
    byEnvironment[agent.server.environmentId] = {
      agentId: agent.agentId,
      pluginIds,
    };
  }
  return { at, revision: model.revision, controllerPlugins, byEnvironment };
}

/**
 * Creates the Controller's durable background job scheduler.
 */
export function createJobScheduler({
  dir,
  accounts,
  pairings,
  agents,
  plugins,
  dispatcher,
  clock = Date.now,
  tickIntervalMs = 0,
  log = () => {},
}) {
  const file = join(dir, JOBS_FILE);
  const stored = readRecord(file, {
    instances: {},
    records: [],
    invocationToRecord: {},
    assignmentHistory: [],
    pairingHistory: [],
  });
  if (!stored.instances || typeof stored.instances !== "object") stored.instances = {};
  if (!Array.isArray(stored.records)) stored.records = [];
  if (!stored.invocationToRecord || typeof stored.invocationToRecord !== "object") stored.invocationToRecord = {};
  if (!Array.isArray(stored.assignmentHistory)) stored.assignmentHistory = [];
  if (!Array.isArray(stored.pairingHistory)) stored.pairingHistory = [];

  let recovered = false;
  let closed = false;
  let timer = null;
  let tickInFlight = null;
  const activeAborts = new Map(); // instanceId -> Set<AbortController>

  const save = () => writeRecord(file, stored);

  /** Prunes history entries strictly superseded before the earliest uncommitted due time. */
  const pruneHistory = () => {
    const enabledDueTimes = Object.values(stored.instances)
      .filter((inst) => inst.enabled && typeof inst.nextDueAt === "number")
      .map((inst) => inst.nextDueAt);
    if (enabledDueTimes.length === 0) return;
    const baseline = Math.min(...enabledDueTimes);

    // Keep the latest assignment snapshot at or before baseline, plus everything after baseline.
    let latestBefore = -1;
    for (let i = 0; i < stored.assignmentHistory.length; i += 1) {
      if (stored.assignmentHistory[i].at <= baseline) latestBefore = i;
    }
    if (latestBefore > 0) {
      stored.assignmentHistory = stored.assignmentHistory.slice(latestBefore);
    }

    // For pairing history, keep the latest event per `(userId, environmentId)` at or before baseline.
    const latestPairingIdx = new Map();
    for (let i = 0; i < stored.pairingHistory.length; i += 1) {
      const ev = stored.pairingHistory[i];
      if (ev.at <= baseline) latestPairingIdx.set(`${ev.userId}\0${ev.environmentId}`, i);
    }
    const keepIdx = new Set(latestPairingIdx.values());
    stored.pairingHistory = stored.pairingHistory.filter((ev, i) => ev.at > baseline || keepIdx.has(i));
  };

  const recordAssignmentSnapshot = (model = agents.getControllerModel(null), at = clock()) => {
    const snap = snapshotAssignment(model, at);
    const prev = stored.assignmentHistory.at(-1);
    if (
      prev &&
      prev.revision === snap.revision &&
      JSON.stringify(prev.byEnvironment) === JSON.stringify(snap.byEnvironment) &&
      JSON.stringify(prev.controllerPlugins) === JSON.stringify(snap.controllerPlugins)
    ) {
      return;
    }
    stored.assignmentHistory.push(snap);
    save();
  };

  const recordPairingEvent = ({ userId, environmentId, holder, active }, at = clock()) => {
    stored.pairingHistory.push({ at, userId, environmentId, holder: holder ?? "controller", active });
    save();
  };

  // Seed initial snapshots if the store is fresh so history always has a baseline <= any due time.
  const seedInitialHistory = () => {
    const now = clock();
    if (stored.assignmentHistory.length === 0) {
      stored.assignmentHistory.push(snapshotAssignment(agents.getControllerModel(null), now));
    }
    if (stored.pairingHistory.length === 0) {
      for (const p of pairings.allContractPairings()) {
        stored.pairingHistory.push({
          at: now,
          userId: p.userId,
          environmentId: p.environmentId,
          holder: p.holder ?? "controller",
          active: true,
        });
      }
    }
    save();
  };

  const unsubAssignment = agents.onAssignmentChanged?.((model) => {
    recordAssignmentSnapshot(model, clock());
  });
  const unsubPairingCreated = pairings.onPairingCreated?.((record) => {
    recordPairingEvent({ userId: record.userId, environmentId: record.environmentId, holder: record.holder, active: true }, clock());
  });
  const unsubPairingEnded = pairings.onPairingEnded?.((record) => {
    recordPairingEvent({ userId: record.userId, environmentId: record.environmentId, holder: record.holder, active: false }, clock());
  });
  const unsubReports = agents.onReportRecorded?.((report) => {
    attachReport(report);
  });

  /**
   * Computes the exact as-of target set and assignment revision for `instance` at `dueAt`
   * from retained instance, assignment, and pairing history. Identical on timely ticks,
   * delayed ticks, and startup recovery.
   */
  function computeAsOfTargetSet(instance, dueAt) {
    // 1. Instance state as of `dueAt`.
    let instState = null;
    for (const entry of instance.history ?? []) {
      if (entry.at <= dueAt) instState = entry;
    }
    if (!instState || !instState.enabled) {
      return { enabled: false, revision: 0, targetKeys: [] };
    }

    // 2. Assignment snapshot as of `dueAt`.
    let assign = stored.assignmentHistory[0] ?? snapshotAssignment(agents.getControllerModel(null), dueAt);
    for (const entry of stored.assignmentHistory) {
      if (entry.at <= dueAt) assign = entry;
    }

    const targetKind = instState.targetKind;
    if (targetKind === "controller") {
      return { enabled: true, revision: assign.revision, targetKeys: ["controller"] };
    }
    if (targetKind === "server") {
      return { enabled: true, revision: assign.revision, targetKeys: [instState.environmentId] };
    }

    // `assigned-agents`: deduplicated sorted list of server environment IDs where at `dueAt`
    // the server's approved Agent had `instance.pluginId` assigned AND the job's user held
    // an active pairing through that Agent.
    const activePairingsAsOf = new Map(); // environmentId -> { holder, active }
    for (const ev of stored.pairingHistory) {
      if (ev.at <= dueAt && ev.userId === instance.userId) {
        activePairingsAsOf.set(ev.environmentId, { holder: ev.holder, active: ev.active });
      }
    }
    const targetKeys = [];
    for (const [environmentId, info] of Object.entries(assign.byEnvironment)) {
      if (!info.pluginIds.includes(instance.pluginId)) continue;
      const pairing = activePairingsAsOf.get(environmentId);
      if (pairing && pairing.active && pairing.holder === info.agentId) {
        targetKeys.push(environmentId);
      }
    }
    targetKeys.sort();
    return { enabled: true, revision: assign.revision, targetKeys };
  }

  /** Attaches a journal or termination report to its settled `JobRecord` idempotently. */
  function attachReport(report) {
    if (!report || typeof report !== "object") return false;
    const recordId = report.recordId ?? (report.invocationId ? stored.invocationToRecord[report.invocationId] : undefined);
    if (!recordId) return false;
    const idx = stored.records.findIndex((candidate) => candidate.recordId === recordId);
    if (idx === -1) return false;
    const current = stored.records[idx];
    if (isOpen(current)) return false;

    // Deduplicate identical reports (e.g. re-delivered journal reports after crash before ack).
    const existing = current.reports ?? [];
    const duplicate = existing.some((item) =>
      report.entryId !== undefined
        ? item.entryId === report.entryId
        : item.invocationId === report.invocationId && item.progress === report.progress && !Object.hasOwn(item, "entryId"),
    );
    if (duplicate) return false;

    stored.records[idx] = transitionRecord(current, { kind: "report", report });
    save();
    return true;
  }

  /**
   * Startup recovery (runs BEFORE any tick or new dispatch):
   * 1. Settles every open record (`pending` -> `missed`, `dispatching`/`running` -> `interrupted`
   *    with `controller_restart`) and attaches any Controller worker journal reports.
   * 2. Writes `missed` records for every due time from each instance's `nextDueAt` up to `now`
   *    using the retained as-of history, advancing `nextDueAt` atomically.
   */
  function recover(now = clock(), journalReports = []) {
    seedInitialHistory();
    let changed = false;

    for (let i = 0; i < stored.records.length; i += 1) {
      const rec = stored.records[i];
      if (!isOpen(rec)) continue;
      stored.records[i] = recoverRecord(rec, targetFromKey(rec.targetKey));
      changed = true;
    }

    for (const report of journalReports) {
      if (attachReport(report)) changed = true;
    }

    const existingKeys = new Set(stored.records.map((r) => `${r.instanceId}\0${r.dueAt}\0${r.targetKey}`));
    for (const instance of Object.values(stored.instances)) {
      if (typeof instance.nextDueAt !== "number") continue;
      while (instance.nextDueAt <= now) {
        const dueAt = instance.nextDueAt;
        const dueAtIso = new Date(dueAt).toISOString();
        const { enabled, revision, targetKeys } = computeAsOfTargetSet(instance, dueAt);
        if (enabled) {
          for (const targetKey of targetKeys) {
            const key = `${instance.instanceId}\0${dueAtIso}\0${targetKey}`;
            if (existingKeys.has(key)) continue;
            existingKeys.add(key);
            stored.records.push({
              recordId: `rec-${randomUUID()}`,
              instanceId: instance.instanceId,
              dueAt: dueAtIso,
              targetKey,
              revision,
              state: "missed",
              missedReason: "controller_restart",
            });
          }
        }
        instance.nextDueAt = dueAt + instance.intervalMs;
        changed = true;
        // If disabled at this due time and no future enablement exists in history, stop advancing.
        if (!enabled && !instance.enabled) break;
      }
    }

    if (changed) {
      pruneHistory();
      save();
    }
    recovered = true;
    log("jobs-recovered", { instances: Object.keys(stored.instances).length, records: stored.records.length });
  }

  /**
   * Evaluates current use conditions immediately before dispatching a `pending` record.
   * Returns `{ ok: true }` or `{ ok: false, event }` (`denied` or `unavailable`).
   */
  function checkPreDispatch(instance, record) {
    const target = targetFromKey(record.targetKey);
    const user = accounts.user(instance.userId);
    if (!user) {
      return { ok: false, event: { kind: "denied", reason: "plugin_disabled" } };
    }
    if (!plugins.isStartupValidated()) {
      return { ok: false, event: { kind: "unavailable", reason: "reconciling", target } };
    }
    const model = agents.getControllerModel(instance.userId);
    const callerModel = {
      kind: "job",
      userId: instance.userId,
      authentication: "ok",
      enabled: dispatcher.getUserEnabled(instance.userId),
      grants: plugins.getUserGrantMap(instance.userId),
      pairings: pairings.contractPairingsForUser(instance.userId),
    };
    const decision = decideCall(
      model,
      callerModel,
      {
        callId: record.recordId,
        operation: instance.operation,
        target,
        input: instance.input,
      },
      {
        apiVersion: API_VERSION,
        validateInput: (op, value) => validateSchema(op.input, value),
      },
    );
    if (decision.outcome === "error") {
      if (decision.error.code === "denied") {
        return { ok: false, event: { kind: "denied", reason: decision.error.reason } };
      }
      if (decision.error.code === "unavailable") {
        return { ok: false, event: { kind: "unavailable", reason: decision.error.reason, target: decision.error.target } };
      }
      return { ok: false, directError: decision.error };
    }

    const installed = plugins.getInstalledPlugin(decision.plugin.pluginId);
    if (!installed || installed.version !== decision.plugin.version || installed.pinned.trust.revokedAt !== null) {
      return { ok: false, event: { kind: "unavailable", reason: "not_assigned", target } };
    }
    const manifest = installed.pinned.manifest;
    const required = [...new Set([...manifest.access.required, ...decision.operation.access])];
    const granted = plugins.getUserGrants(instance.userId, decision.plugin.pluginId).granted;
    if (!required.every((req) => hasHostOperationAccess(req, granted))) {
      return { ok: false, event: { kind: "denied", reason: "grant_missing" } };
    }
    return { ok: true };
  }

  /** Dispatches a single `pending` record at most once, persisting `dispatching` BEFORE sending. */
  async function dispatchPendingRecord(recordIndex) {
    let rec = stored.records[recordIndex];
    if (!rec || rec.state !== "pending") return null;
    const instance = stored.instances[rec.instanceId];
    if (!instance) return null;

    const pre = checkPreDispatch(instance, rec);
    if (!pre.ok) {
      if (pre.event) {
        stored.records[recordIndex] = transitionRecord(rec, pre.event);
        save();
        return stored.records[recordIndex];
      }
      // Schema/operation error before worker start -> record as failed cleanly.
      rec = transitionRecord(rec, { kind: "dispatch" });
      rec = transitionRecord(rec, { kind: "accepted" });
      rec = transitionRecord(rec, { kind: "failed", error: pre.directError });
      stored.records[recordIndex] = rec;
      save();
      return rec;
    }

    // Mark `dispatching` and persist atomically BEFORE sending!
    rec = transitionRecord(rec, { kind: "dispatch" });
    stored.records[recordIndex] = rec;
    save();

    const ac = new AbortController();
    let set = activeAborts.get(instance.instanceId);
    if (!set) {
      set = new Set();
      activeAborts.set(instance.instanceId, set);
    }
    set.add(ac);

    const target = targetFromKey(rec.targetKey);
    const updateIfOpen = (updater) => {
      const latest = stored.records[recordIndex];
      if (!latest || !isOpen(latest)) return null;
      const next = updater(latest);
      stored.records[recordIndex] = next;
      save();
      return next;
    };

    try {
      const outcome = await dispatcher.invokeJob({
        userId: instance.userId,
        operation: instance.operation,
        target,
        input: instance.input,
        callId: rec.recordId,
        recordId: rec.recordId,
        signal: ac.signal,
        onInvocationStarted: (invocationId) => {
          stored.invocationToRecord[invocationId] = rec.recordId;
          save();
        },
        onAccepted: () => {
          updateIfOpen((current) => (current.state === "dispatching" ? transitionRecord(current, { kind: "accepted" }) : current));
        },
      });

      if (outcome.outcome === "result") {
        updateIfOpen((current) => {
          const running = current.state === "dispatching" ? transitionRecord(current, { kind: "accepted" }) : current;
          return transitionRecord(running, { kind: "completed" });
        });
      } else {
        const err = outcome.error;
        updateIfOpen((current) => {
          if (err.code === "unavailable" && current.state === "dispatching") {
            return transitionRecord(current, { kind: "unavailable", reason: err.reason, target: err.target ?? target });
          }
          if (err.code === "interrupted") {
            return transitionRecord(current, { kind: "interrupted", reason: err.reason, target: err.target ?? target });
          }
          const running = current.state === "dispatching" ? transitionRecord(current, { kind: "accepted" }) : current;
          return transitionRecord(running, { kind: "failed", error: err });
        });
      }
      return stored.records[recordIndex];
    } finally {
      set.delete(ac);
      if (set.size === 0) activeAborts.delete(instance.instanceId);
    }
  }

  /**
   * Advances due occurrences up to `now` (committing each occurrence's full target set and
   * position atomically before any dispatch) and dispatches all pending records.
   */
  async function tick(now = clock(), { waitForCompletion = true, onBeforeOccurrenceCommit = null, onBeforeRecordDispatch = null } = {}) {
    if (closed) return [];
    if (!recovered) recover(now);

    const existingKeys = new Set(stored.records.map((r) => `${r.instanceId}\0${r.dueAt}\0${r.targetKey}`));

    // Phase A: commit every due occurrence atomically BEFORE any dispatch.
    for (const instance of Object.values(stored.instances)) {
      if (!instance.enabled || typeof instance.nextDueAt !== "number") continue;
      while (instance.nextDueAt <= now) {
        const dueAt = instance.nextDueAt;
        const dueAtIso = new Date(dueAt).toISOString();
        const { enabled, revision, targetKeys } = computeAsOfTargetSet(instance, dueAt);
        const batch = [];
        if (enabled) {
          for (const targetKey of targetKeys) {
            const key = `${instance.instanceId}\0${dueAtIso}\0${targetKey}`;
            if (existingKeys.has(key)) continue;
            existingKeys.add(key);
            batch.push({
              recordId: `rec-${randomUUID()}`,
              instanceId: instance.instanceId,
              dueAt: dueAtIso,
              targetKey,
              revision,
              state: "pending",
            });
          }
        }
        onBeforeOccurrenceCommit?.({ instanceId: instance.instanceId, dueAt, records: batch });
        for (const rec of batch) stored.records.push(rec);
        instance.nextDueAt = dueAt + instance.intervalMs;
        pruneHistory();
        save();
      }
    }

    // Phase B: dispatch pending records one by one (each marked `dispatching` & saved before send).
    const dispatches = [];
    for (let i = 0; i < stored.records.length; i += 1) {
      if (stored.records[i].state !== "pending") continue;
      onBeforeRecordDispatch?.(stored.records[i]);
      const p = dispatchPendingRecord(i);
      dispatches.push(p);
    }

    if (waitForCompletion) {
      return Promise.all(dispatches);
    }
    return dispatches;
  }

  const startTimer = () => {
    if (tickIntervalMs <= 0 || timer !== null || closed) return;
    timer = setInterval(() => {
      if (tickInFlight || closed) return;
      tickInFlight = tick(clock(), { waitForCompletion: true })
        .catch((error) => log("jobs-tick-error", { message: error.message }))
        .finally(() => {
          tickInFlight = null;
        });
    }, tickIntervalMs);
    timer.unref?.();
  };

  return {
    /** Recovers open records and missed occurrences on Controller startup before accepting work. */
    recover(now = clock(), journalReports = []) {
      recover(now, journalReports);
      startTimer();
    },

    /** Records an assignment snapshot manually if needed (also wired automatically to `agents`). */
    recordAssignmentSnapshot,

    /** Attaches a journal or termination report to a settled job record without changing outcome. */
    attachReport,

    /** Evaluates the as-of target set for an instance at a given timestamp (exported for tests). */
    computeAsOfTargetSet(instanceId, dueAt) {
      const instance = stored.instances[instanceId];
      if (!instance) return null;
      return computeAsOfTargetSet(instance, dueAt);
    },

    /** Enables or creates a job instance (`shared` owner-only, `user` per-user). */
    enableJob(actor, { pluginId, job, environmentId, input, intervalMs, startAt } = {}) {
      if (!actor) {
        throw new JobError(401, "unauthenticated", "Sign in to Kiroshi first.", { reason: "missing" });
      }
      if (typeof pluginId !== "string" || typeof job !== "string") {
        throw new JobError(400, "invalid_input", "Send { pluginId, job, environmentId?, input?, intervalMs?, startAt? }.", { reason: "malformed_request" });
      }
      const installed = plugins.getInstalledPlugin(pluginId);
      if (!installed || installed.pinned.trust.revokedAt !== null) {
        throw new JobError(404, "unknown_operation", `Plugin \`${pluginId}\` is not installed and trusted.`);
      }
      const declaredJobs = installed.pinned.manifest.backend?.jobs ?? [];
      const decl = declaredJobs.find((candidate) => candidate.name === job);
      if (!decl) {
        throw new JobError(404, "unknown_operation", `Plugin \`${pluginId}\` declares no job named \`${job}\`.`);
      }
      if (decl.scope === "shared" && actor.owner !== true) {
        throw new JobError(403, "denied", "Only a service owner can enable a shared job.", { reason: "not_owner" });
      }
      if (decl.target === "server" && (typeof environmentId !== "string" || environmentId.trim().length === 0)) {
        throw new JobError(400, "invalid_input", "A `server` job requires an `environmentId`.", { reason: "missing_target" });
      }

      const effectiveInterval = intervalMs !== undefined ? Number(intervalMs) : decl.schedule.intervalMs;
      if (!Number.isInteger(effectiveInterval) || effectiveInterval < 100 || effectiveInterval > 86_400_000) {
        throw new JobError(400, "invalid_input", "intervalMs must be an integer between 100 and 86400000.", { reason: "malformed_request" });
      }
      const now = clock();
      const firstDueAt = typeof startAt === "number" && Number.isFinite(startAt) ? startAt : now + effectiveInterval;
      const effectiveInput = input !== undefined ? input : decl.input;
      const envId = decl.target === "server" ? environmentId.trim() : null;
      const instanceId = makeInstanceId({
        scope: decl.scope,
        userId: actor.userId,
        pluginId,
        jobName: decl.name,
        targetKind: decl.target,
        environmentId: envId,
      });

      // Ensure assignment & pairing history have a baseline <= Math.min(now, firstDueAt).
      const historyAt = Math.min(now, firstDueAt);
      if (stored.assignmentHistory.length === 0 || stored.assignmentHistory[0].at > historyAt) {
        stored.assignmentHistory.unshift(snapshotAssignment(agents.getControllerModel(null), historyAt));
      } else {
        recordAssignmentSnapshot(agents.getControllerModel(null), now);
      }
      if (stored.pairingHistory.length === 0) {
        for (const p of pairings.allContractPairings()) {
          stored.pairingHistory.push({ at: historyAt, userId: p.userId, environmentId: p.environmentId, holder: p.holder ?? "controller", active: true });
        }
      }

      const existing = stored.instances[instanceId];
      const historyEntry = {
        at: historyAt,
        enabled: true,
        intervalMs: effectiveInterval,
        targetKind: decl.target,
        environmentId: envId,
        input: effectiveInput,
      };
      if (existing) {
        existing.enabled = true;
        existing.operation = decl.operation;
        existing.intervalMs = effectiveInterval;
        existing.input = effectiveInput;
        existing.environmentId = envId;
        existing.nextDueAt = firstDueAt;
        existing.history.push(historyEntry);
      } else {
        stored.instances[instanceId] = {
          instanceId,
          pluginId,
          jobName: decl.name,
          operation: decl.operation,
          scope: decl.scope,
          targetKind: decl.target,
          ...(envId ? { environmentId: envId } : {}),
          userId: actor.userId,
          intervalMs: effectiveInterval,
          input: effectiveInput,
          enabled: true,
          nextDueAt: firstDueAt,
          createdAt: new Date(now).toISOString(),
          history: [historyEntry],
        };
      }
      save();
      const inst = stored.instances[instanceId];
      return {
        instanceId: inst.instanceId,
        pluginId: inst.pluginId,
        job: inst.jobName,
        operation: inst.operation,
        scope: inst.scope,
        targetKind: inst.targetKind,
        ...(inst.environmentId ? { environmentId: inst.environmentId } : {}),
        userId: inst.userId,
        intervalMs: inst.intervalMs,
        enabled: inst.enabled,
        nextDueAt: new Date(inst.nextDueAt).toISOString(),
      };
    },

    /** Disables a job instance and aborts any currently running invocations of it. */
    disableJob(actor, instanceId) {
      const inst = stored.instances[instanceId];
      if (!inst) {
        throw new JobError(404, "unknown_operation", `Unknown job instance \`${instanceId}\`.`);
      }
      if (!actor || (!actor.owner && actor.userId !== inst.userId)) {
        throw new JobError(403, "denied", "Only a service owner or the job's owner can disable this job.", { reason: "not_owner" });
      }
      inst.enabled = false;
      inst.history.push({
        at: clock(),
        enabled: false,
        intervalMs: inst.intervalMs,
        targetKind: inst.targetKind,
        environmentId: inst.environmentId ?? null,
        input: inst.input,
      });
      save();
      for (const ac of [...(activeAborts.get(instanceId) ?? [])]) {
        ac.abort();
      }
      return { instanceId, enabled: false };
    },

    /** Lists job instances visible to `actor` (all for owner, caller's own otherwise). */
    listJobs(actor) {
      return Object.values(stored.instances)
        .filter((inst) => actor.owner || inst.userId === actor.userId)
        .map((inst) => ({
          instanceId: inst.instanceId,
          pluginId: inst.pluginId,
          job: inst.jobName,
          operation: inst.operation,
          scope: inst.scope,
          targetKind: inst.targetKind,
          ...(inst.environmentId ? { environmentId: inst.environmentId } : {}),
          userId: inst.userId,
          intervalMs: inst.intervalMs,
          enabled: inst.enabled,
          nextDueAt: new Date(inst.nextDueAt).toISOString(),
        }));
    },

    /** Contract `GET /v1/jobs/{instanceId}/records`: enforces `mayReadJob` and returns `JobHistory`. */
    getRecords(callerModel, instanceId) {
      const inst = stored.instances[instanceId];
      const model = agents.getControllerModel(callerModel.userId);
      if (!inst) {
        if (!model.owners.includes(callerModel.userId)) {
          throw new JobError(403, "denied", "You cannot read this job instance's records.", { reason: "not_owner" });
        }
        return { records: [] };
      }
      if (!mayReadJob(model, callerModel, inst.userId)) {
        throw new JobError(403, "denied", "Only a service owner or the job's owner reads these records.", {
          reason: callerModel.kind === "thread-session" ? "outside_session_scope" : "not_owner",
        });
      }
      return {
        records: stored.records.filter((r) => r.instanceId === instanceId),
      };
    },

    /** Runs due occurrences and dispatches pending records. */
    tick,

    /** Stops the background timer and unsubscribes hooks (without marking records failed, simulating clean/abrupt stop). */
    close() {
      closed = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      unsubAssignment?.();
      unsubPairingCreated?.();
      unsubPairingEnded?.();
      unsubReports?.();
    },
  };
}
