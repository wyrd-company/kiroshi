// Controller-owned background job scheduler and durable occurrence/record ledger.
//
// Enforces the service roles & service contract scheduling invariants:
// - Scheduling lives strictly on the Controller (Kiroshi Agents never schedule jobs), guarded
//   by an exclusive Controller store lock (`controller.lock`) held from startup through shutdown.
// - Supports `shared` (one installation instance, owner-only) and `user` (one instance per user)
//   scopes independently of `controller`, `server` (one named environmentId, never redirected),
//   and `assigned-agents` (deduplicated union of direct & tag bindings for user-paired Agents) targets.
// - Retains timestamped assignment, pairing, and instance history (including acting principal)
//   back to the earliest uncommitted due time and uses the exact same `computeAsOfTargetSet`
//   computation for timely ticks, delayed ticks, and crash/restart recovery.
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
import { acquireStoreLock, readRecord, writeRecord } from "./store.mjs";

export const JOBS_FILE = "jobs.json";
export const DEFAULT_TICK_INTERVAL_MS = 1_000;
const MIN_SCHEDULE_MS = 0; // 1970-01-01T00:00:00.000Z
const MAX_SCHEDULE_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const RESERVED_SERVER_ENV_ID = "controller";

export class JobError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "JobError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Resolves the contract `NamedTarget` for a job record while keeping `targetKind` strictly
 * separate from `environmentId`, so a `server` or `assigned-agents` job can NEVER fall back
 * locally to `{ kind: "controller" }`.
 */
function targetForRecord(record, instance) {
  if (instance?.targetKind === "controller") {
    return { kind: "controller" };
  }
  if (instance?.targetKind === "server" || instance?.targetKind === "assigned-agents") {
    return { kind: "server", environmentId: record.targetKey };
  }
  return record.targetKey === "controller" ? { kind: "controller" } : { kind: "server", environmentId: record.targetKey };
}

function isValidScheduleTimestamp(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return false;
  if (ms < MIN_SCHEDULE_MS || ms > MAX_SCHEDULE_MS) return false;
  const iso = new Date(ms).toISOString();
  return typeof iso === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/u.test(iso);
}

function validateSchema(schema, value) {
  if (!schema || typeof schema !== "object") return true;
  try {
    return validateJsonSchema(schema, value);
  } catch {
    return false;
  }
}

/**
 * Enforces one instance per scope:
 * - `shared`: one installation instance per `(pluginId, jobName)`
 * - `user`: one instance per `(userId, pluginId, jobName)`
 * The named `environmentId` for `server` jobs is the instance's target setting, never a key multiplier.
 */
function makeInstanceId({ scope, userId, pluginId, jobName }) {
  const safe = (text) => String(text).replace(/[^A-Za-z0-9._-]/gu, "_");
  const ownerPart = scope === "shared" ? "shared" : safe(userId);
  return `job-${ownerPart}-${safe(pluginId)}-${safe(jobName)}`.slice(0, 128);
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
  tickIntervalMs = DEFAULT_TICK_INTERVAL_MS,
  storeLockHeld = false,
  log = () => {},
}) {
  const ownLock = storeLockHeld ? null : acquireStoreLock(dir);
  let stored;
  const file = join(dir, JOBS_FILE);
  try {
    stored = readRecord(file, {
      instances: {},
      records: [],
      invocationToRecord: {},
      recordPrincipal: {},
      assignmentHistory: [],
      pairingHistory: [],
    });
  } catch (error) {
    ownLock?.release();
    throw error;
  }
  if (!stored.instances || typeof stored.instances !== "object") stored.instances = {};
  if (!Array.isArray(stored.records)) stored.records = [];
  if (!stored.invocationToRecord || typeof stored.invocationToRecord !== "object") stored.invocationToRecord = {};
  if (!stored.recordPrincipal || typeof stored.recordPrincipal !== "object") stored.recordPrincipal = {};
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
    const dueTimes = Object.values(stored.instances)
      .filter((inst) => typeof inst.nextDueAt === "number" && (inst.enabled || inst.history?.some((h) => h.enabled && h.at <= inst.nextDueAt)))
      .map((inst) => inst.nextDueAt);
    if (dueTimes.length === 0) return;
    const baseline = Math.min(...dueTimes);

    let latestBefore = -1;
    for (let i = 0; i < stored.assignmentHistory.length; i += 1) {
      if (stored.assignmentHistory[i].at <= baseline) latestBefore = i;
    }
    if (latestBefore > 0) {
      stored.assignmentHistory = stored.assignmentHistory.slice(latestBefore);
    }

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
   * Computes the exact as-of target set, assignment revision, principal userId, and input for
   * `instance` at `dueAt` from retained instance, assignment, and pairing history. Identical on
   * timely ticks, delayed ticks, and startup recovery.
   */
  function computeAsOfTargetSet(instance, dueAt) {
    let instState = null;
    for (const entry of instance.history ?? []) {
      if (entry.at <= dueAt) instState = entry;
    }
    if (!instState || !instState.enabled) {
      return { enabled: false, revision: 0, targetKeys: [], userId: instState?.userId ?? instance.userId, input: instState?.input ?? instance.input, intervalMs: instState?.intervalMs ?? instance.intervalMs };
    }

    const effectiveUserId = instState.userId ?? instance.userId;
    let assign = stored.assignmentHistory[0] ?? snapshotAssignment(agents.getControllerModel(null), dueAt);
    for (const entry of stored.assignmentHistory) {
      if (entry.at <= dueAt) assign = entry;
    }

    const targetKind = instState.targetKind;
    if (targetKind === "controller") {
      return { enabled: true, revision: assign.revision, targetKeys: ["controller"], userId: effectiveUserId, input: instState.input, intervalMs: instState.intervalMs };
    }
    if (targetKind === "server") {
      return { enabled: true, revision: assign.revision, targetKeys: [instState.environmentId], userId: effectiveUserId, input: instState.input, intervalMs: instState.intervalMs };
    }

    // `assigned-agents`: deduplicated sorted list of server environment IDs where at `dueAt`
    // the server's approved Agent had `instance.pluginId` assigned AND the job's user held
    // an active pairing through that Agent.
    const activePairingsAsOf = new Map();
    for (const ev of stored.pairingHistory) {
      if (ev.at <= dueAt && ev.userId === effectiveUserId) {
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
    return { enabled: true, revision: assign.revision, targetKeys, userId: effectiveUserId, input: instState.input, intervalMs: instState.intervalMs };
  }

  /**
   * Accounts for any uncommitted due times `<= upToMs` under the instance's retained history before
   * disablement or schedule/target replacement, so due occurrences are never silently erased.
   */
  function settleUncommittedDueTimes(instance, upToMs, { disabledStop }) {
    if (typeof instance.nextDueAt !== "number" || !isValidScheduleTimestamp(instance.nextDueAt)) return false;
    let changed = false;
    const existingKeys = new Set(stored.records.map((r) => `${r.instanceId}\0${r.dueAt}\0${r.targetKey}`));
    while (instance.nextDueAt <= upToMs) {
      const dueAt = instance.nextDueAt;
      if (!isValidScheduleTimestamp(dueAt)) break;
      const dueAtIso = new Date(dueAt).toISOString();
      const asOf = computeAsOfTargetSet(instance, dueAt);
      if (asOf.enabled) {
        for (const targetKey of asOf.targetKeys) {
          const key = `${instance.instanceId}\0${dueAtIso}\0${targetKey}`;
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          const recordId = `rec-${randomUUID()}`;
          stored.recordPrincipal[recordId] = { userId: asOf.userId, input: asOf.input };
          if (disabledStop) {
            stored.records.push({
              recordId,
              instanceId: instance.instanceId,
              dueAt: dueAtIso,
              targetKey,
              revision: asOf.revision,
              state: "denied",
              error: {
                code: "denied",
                reason: "plugin_disabled",
                message: "The job was disabled before this occurrence ran.",
              },
            });
          } else {
            stored.records.push({
              recordId,
              instanceId: instance.instanceId,
              dueAt: dueAtIso,
              targetKey,
              revision: asOf.revision,
              state: "pending",
            });
          }
        }
      }
      const step = asOf.intervalMs || instance.intervalMs;
      instance.nextDueAt = dueAt + step;
      changed = true;
      if (!asOf.enabled) break;
    }
    return changed;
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
      const instance = stored.instances[rec.instanceId];
      stored.records[i] = recoverRecord(rec, targetForRecord(rec, instance));
      changed = true;
    }

    for (const report of journalReports) {
      if (attachReport(report)) changed = true;
    }

    const existingKeys = new Set(stored.records.map((r) => `${r.instanceId}\0${r.dueAt}\0${r.targetKey}`));
    for (const instance of Object.values(stored.instances)) {
      if (typeof instance.nextDueAt !== "number" || !isValidScheduleTimestamp(instance.nextDueAt)) continue;
      while (instance.nextDueAt <= now) {
        const dueAt = instance.nextDueAt;
        if (!isValidScheduleTimestamp(dueAt)) break;
        const dueAtIso = new Date(dueAt).toISOString();
        const asOf = computeAsOfTargetSet(instance, dueAt);
        if (asOf.enabled) {
          for (const targetKey of asOf.targetKeys) {
            const key = `${instance.instanceId}\0${dueAtIso}\0${targetKey}`;
            if (existingKeys.has(key)) continue;
            existingKeys.add(key);
            stored.records.push({
              recordId: `rec-${randomUUID()}`,
              instanceId: instance.instanceId,
              dueAt: dueAtIso,
              targetKey,
              revision: asOf.revision,
              state: "missed",
              missedReason: "controller_restart",
            });
          }
        }
        const step = asOf.intervalMs || instance.intervalMs;
        instance.nextDueAt = dueAt + step;
        changed = true;
        if (!asOf.enabled && !instance.enabled) break;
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
   * Returns `{ ok: true, userId, input }` or `{ ok: false, event }` (`denied` or `unavailable`).
   */
  function checkPreDispatch(instance, record) {
    const target = targetForRecord(record, instance);
    const principal = stored.recordPrincipal[record.recordId];
    const effectiveUserId = principal?.userId ?? instance.userId;
    const effectiveInput = principal !== undefined ? principal.input : instance.input;

    const user = accounts.user(effectiveUserId);
    if (!user) {
      return { ok: false, event: { kind: "denied", reason: "plugin_disabled" } };
    }
    if (!plugins.isStartupValidated()) {
      return { ok: false, event: { kind: "unavailable", reason: "reconciling", target } };
    }
    const model = agents.getControllerModel(effectiveUserId);
    const callerModel = {
      kind: "job",
      userId: effectiveUserId,
      authentication: "ok",
      enabled: dispatcher.getUserEnabled(effectiveUserId),
      grants: plugins.getUserGrantMap(effectiveUserId),
      pairings: pairings.contractPairingsForUser(effectiveUserId),
    };
    const decision = decideCall(
      model,
      callerModel,
      {
        callId: record.recordId,
        operation: instance.operation,
        target,
        input: effectiveInput,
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
    const granted = plugins.getUserGrants(effectiveUserId, decision.plugin.pluginId).granted;
    if (!required.every((req) => hasHostOperationAccess(req, granted))) {
      return { ok: false, event: { kind: "denied", reason: "grant_missing" } };
    }
    return { ok: true, userId: effectiveUserId, input: effectiveInput };
  }

  /** Dispatches a single `pending` record at most once, persisting `dispatching` BEFORE sending. */
  async function dispatchPendingRecord(recordIndex) {
    let rec = stored.records[recordIndex];
    if (!rec || rec.state !== "pending") return null;
    const instance = stored.instances[rec.instanceId];
    if (!instance) return null;
    if (!instance.enabled) {
      stored.records[recordIndex] = transitionRecord(rec, { kind: "denied", reason: "plugin_disabled" });
      save();
      return stored.records[recordIndex];
    }

    const pre = checkPreDispatch(instance, rec);
    if (!pre.ok) {
      if (pre.event) {
        stored.records[recordIndex] = transitionRecord(rec, pre.event);
        save();
        return stored.records[recordIndex];
      }
      rec = transitionRecord(rec, { kind: "dispatch" });
      rec = transitionRecord(rec, { kind: "accepted" });
      rec = transitionRecord(rec, { kind: "failed", error: pre.directError });
      stored.records[recordIndex] = rec;
      save();
      return rec;
    }

    // Mark `dispatching` and persist atomically BEFORE sending!
    const dispatched = transitionRecord(rec, { kind: "dispatch" });
    stored.records[recordIndex] = dispatched;
    save();

    const ac = new AbortController();
    let set = activeAborts.get(instance.instanceId);
    if (!set) {
      set = new Set();
      activeAborts.set(instance.instanceId, set);
    }
    set.add(ac);

    const target = targetForRecord(rec, instance);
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
        userId: pre.userId,
        operation: instance.operation,
        target,
        input: pre.input,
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
      if (typeof instance.nextDueAt !== "number" || !isValidScheduleTimestamp(instance.nextDueAt)) continue;
      if (!instance.enabled) {
        // Delayed tick after disablement: settle any due times that fell while enabled as `denied`.
        if (settleUncommittedDueTimes(instance, now, { disabledStop: true })) {
          pruneHistory();
          save();
        }
        continue;
      }
      while (instance.nextDueAt <= now) {
        const dueAt = instance.nextDueAt;
        if (!isValidScheduleTimestamp(dueAt)) break;
        const dueAtIso = new Date(dueAt).toISOString();
        const asOf = computeAsOfTargetSet(instance, dueAt);
        const batch = [];
        if (asOf.enabled) {
          for (const targetKey of asOf.targetKeys) {
            const key = `${instance.instanceId}\0${dueAtIso}\0${targetKey}`;
            if (existingKeys.has(key)) continue;
            existingKeys.add(key);
            const recordId = `rec-${randomUUID()}`;
            stored.recordPrincipal[recordId] = { userId: asOf.userId, input: asOf.input };
            batch.push({
              recordId,
              instanceId: instance.instanceId,
              dueAt: dueAtIso,
              targetKey,
              revision: asOf.revision,
              state: "pending",
            });
          }
        }
        onBeforeOccurrenceCommit?.({ instanceId: instance.instanceId, dueAt, records: batch });
        for (const rec of batch) stored.records.push(rec);
        const step = asOf.intervalMs || instance.intervalMs;
        instance.nextDueAt = dueAt + step;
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

    /** Enables or updates a job instance (`shared` owner-only, `user` per-user; one instance per scope). */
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

      let envId = null;
      if (decl.target === "server") {
        if (typeof environmentId !== "string" || environmentId.trim().length === 0) {
          throw new JobError(400, "invalid_input", "A `server` job requires an `environmentId`.", { reason: "missing_target" });
        }
        envId = environmentId.trim();
        if (envId === RESERVED_SERVER_ENV_ID) {
          throw new JobError(400, "invalid_input", "A `server` job cannot target reserved environmentId `controller`.", { reason: "malformed_request" });
        }
      }

      const effectiveInterval = intervalMs !== undefined ? Number(intervalMs) : decl.schedule.intervalMs;
      if (!Number.isInteger(effectiveInterval) || effectiveInterval < 100 || effectiveInterval > 86_400_000) {
        throw new JobError(400, "invalid_input", "intervalMs must be an integer between 100 and 86400000.", { reason: "malformed_request" });
      }

      const now = clock();
      if (startAt !== undefined && (typeof startAt !== "number" || !Number.isFinite(startAt) || !isValidScheduleTimestamp(startAt))) {
        throw new JobError(400, "invalid_input", "startAt must be a valid UTC epoch millisecond timestamp within the ISO 8601 Date range.", {
          reason: "malformed_request",
        });
      }
      const firstDueAt = startAt !== undefined ? startAt : now + effectiveInterval;
      if (!isValidScheduleTimestamp(firstDueAt) || !isValidScheduleTimestamp(firstDueAt + effectiveInterval)) {
        throw new JobError(400, "invalid_input", "Job schedule timestamps must fall within the valid ISO 8601 Date range.", {
          reason: "malformed_request",
        });
      }

      const effectiveInput = input !== undefined ? input : decl.input;
      const instanceId = makeInstanceId({
        scope: decl.scope,
        userId: actor.userId,
        pluginId,
        jobName: decl.name,
      });

      const existing = stored.instances[instanceId];
      // Finding 1 (P0): never let a second owner overwrite input/schedule while running under the
      // first owner's identity. Reject conflicting active enablements under another principal;
      // once disabled, re-enabling switches the instance cleanly to the acting owner's identity.
      if (existing && existing.enabled && existing.userId !== actor.userId) {
        throw new JobError(409, "refused", "This shared job is already enabled under another service owner; disable it first before re-enabling under your account.", {
          reason: "policy_in_use",
          names: [instanceId],
        });
      }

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

      if (existing) {
        // Account for any due occurrences under the prior schedule/target before updating position!
        settleUncommittedDueTimes(existing, now, { disabledStop: !existing.enabled });
        const changeAt = Math.max(now, ...existing.history.map((h) => h.at));
        const effectiveHistoryAt = Math.min(changeAt, firstDueAt);
        existing.userId = actor.userId;
        existing.enabled = true;
        existing.operation = decl.operation;
        existing.intervalMs = effectiveInterval;
        existing.input = effectiveInput;
        if (envId) existing.environmentId = envId;
        else delete existing.environmentId;
        existing.nextDueAt = firstDueAt;
        existing.history.push({
          at: effectiveHistoryAt,
          userId: actor.userId,
          enabled: true,
          intervalMs: effectiveInterval,
          targetKind: decl.target,
          environmentId: envId,
          input: effectiveInput,
        });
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
          history: [
            {
              at: historyAt,
              userId: actor.userId,
              enabled: true,
              intervalMs: effectiveInterval,
              targetKind: decl.target,
              environmentId: envId,
              input: effectiveInput,
            },
          ],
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

    /** Disables a job instance, settling pending and due occurrences as `denied` and aborting in-flight runs. */
    disableJob(actor, instanceId) {
      const inst = stored.instances[instanceId];
      if (!inst) {
        throw new JobError(404, "unknown_operation", `Unknown job instance \`${instanceId}\`.`);
      }
      if (!actor || (!actor.owner && actor.userId !== inst.userId)) {
        throw new JobError(403, "denied", "Only a service owner or the job's owner can disable this job.", { reason: "not_owner" });
      }
      const now = clock();
      // Settle any already-committed `pending` records for this instance as `denied` (`plugin_disabled`)
      // before saving so neither a subsequent tick nor re-enablement can dispatch them.
      for (let i = 0; i < stored.records.length; i += 1) {
        const rec = stored.records[i];
        if (rec.instanceId === instanceId && rec.state === "pending") {
          stored.records[i] = transitionRecord(rec, { kind: "denied", reason: "plugin_disabled" });
        }
      }
      // Account for any uncommitted due times that passed before disablement with a non-running outcome (`denied`).
      settleUncommittedDueTimes(inst, now, { disabledStop: true });
      inst.enabled = false;
      inst.history.push({
        at: now,
        userId: inst.userId,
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

    /** Stops the background timer, unsubscribes hooks, and releases any self-acquired store lock. */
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
      ownLock?.release();
    },
  };
}
