// Layered configuration store and operations for the Kiroshi Controller.
// Keeps versioned team base revisions and strictly isolated per-user personal layer stacks in
// `<state>/controller/configuration.json` (mode 600). Published base revisions apply at a user's
// next sign-in; personal changes validate and apply immediately. Enabling a plugin never grants
// permissions and never assigns a plugin to any target.
import { join } from "node:path";

import {
  emptyBaseRevision,
  emptyPersonalState,
  evaluateSessionConfiguration,
  publishBaseRevision,
  resolveEffectiveConfiguration,
  SYNTHETIC_CONFIGURATION_EXAMPLES,
  updatePersonalConfiguration,
} from "@wyrd-company/kiroshi-service-contract";

import { readRecord, writeRecord } from "./store.mjs";

export const CONFIGURATION_FILE = "configuration.json";

export class ConfigurationRequestError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const publisherOf = (user) => ({
  userId: user.userId,
  name: user.name ?? null,
  email: user.email ?? null,
  subject: user.subject,
});

const historySummary = (entry) => ({
  revision: entry.revision,
  publishedAt: entry.publishedAt,
  publishedBy: entry.publishedBy,
  summary: entry.summary,
  pluginCount: Object.keys(entry.layer.plugins).length,
});

/**
 * Creates the Controller's layered configuration store.
 *
 * - `dir` is the Controller store folder (`<state>/controller`).
 * - `clock` returns milliseconds since epoch (injectable for deterministic tests).
 * - `log` records structured service events (never secrets or tokens).
 */
export function createConfiguration({ dir, clock = Date.now, log = () => {} }) {
  const file = join(dir, CONFIGURATION_FILE);
  const initial = readRecord(file, null);
  const store = {
    baseHistory: Array.isArray(initial?.baseHistory) && initial.baseHistory.length > 0 ? initial.baseHistory : [emptyBaseRevision()],
    personal: initial?.personal && typeof initial.personal === "object" && !Array.isArray(initial.personal) ? initial.personal : {},
  };

  const save = () => writeRecord(file, store);
  const latestBase = () => store.baseHistory[store.baseHistory.length - 1];
  const baseAt = (revision) => {
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) return store.baseHistory[0];
    return store.baseHistory.find((entry) => entry.revision === revision) ?? latestBase();
  };

  const personalEntry = (userId) => {
    const existing = Object.hasOwn(store.personal, userId) ? store.personal[userId] : null;
    if (existing) return existing;
    return { state: emptyPersonalState(), lastValidBaseRevision: 0 };
  };

  function getForSession(user, sessionBaseRevision) {
    const latest = latestBase();
    const targetBase = baseAt(sessionBaseRevision);
    const entry = personalEntry(user.userId);
    const lastValidBase = baseAt(entry.lastValidBaseRevision);
    const evaluated = evaluateSessionConfiguration({
      targetBase,
      latestBase: latest,
      personal: entry.state,
      lastValidBase,
      // Configuration never grants permissions or assigns targets.
      grantsByPlugin: {},
      assignedTargetsByPlugin: {},
    });

    // When targetBase evaluates cleanly for this user, record it as their latest valid base revision
    // so a future conflicting base update can roll back cleanly to this known-good revision.
    if (!evaluated.rolledBack && entry.lastValidBaseRevision !== targetBase.revision) {
      store.personal[user.userId] = {
        state: entry.state,
        lastValidBaseRevision: targetBase.revision,
      };
      save();
    }

    const activeBase = baseAt(evaluated.activeBaseRevision);
    return {
      user,
      base: {
        latest,
        active: activeBase,
        history: store.baseHistory.map(historySummary).reverse(),
      },
      session: {
        pinnedBaseRevision: targetBase.revision,
        activeBaseRevision: evaluated.activeBaseRevision,
        targetBaseRevision: evaluated.targetBaseRevision,
        latestBaseRevision: evaluated.latestBaseRevision,
        updatePending: evaluated.updatePending,
        rolledBack: evaluated.rolledBack,
      },
      personal: entry.state,
      effective: evaluated.effective,
      conflicts: evaluated.conflicts,
      pendingConflicts: evaluated.pendingConflicts,
      examples: SYNTHETIC_CONFIGURATION_EXAMPLES,
    };
  }

  return {
    /** Latest published team base revision number (pinned onto new sessions at sign-in). */
    latestBaseRevision() {
      return latestBase().revision;
    },

    /** Returns the caller's configuration view, effective values, provenance, timing and conflicts. */
    get(user, sessionBaseRevision) {
      return getForSession(user, sessionBaseRevision);
    },

    /** Publishes a new versioned team base layer. Owner-only; rejects invalid or stale revisions. */
    publishBase(user, sessionBaseRevision, request) {
      if (!user.owner) {
        throw new ConfigurationRequestError(403, "denied", "Only a service owner can publish the team base configuration.", { reason: "not_owner" });
      }
      const current = latestBase();
      const now = new Date(clock()).toISOString();
      const result = publishBaseRevision({
        current,
        request,
        publisher: publisherOf(user),
        now,
      });
      if (result.outcome === "revision_conflict") {
        log("configuration-base-conflict", { user: user.userId, expected: result.expectedRevision, current: result.currentRevision });
        throw new ConfigurationRequestError(409, "revision_conflict", result.conflicts[0]?.message ?? "Base configuration revision conflict.", {
          expectedRevision: result.expectedRevision,
          currentRevision: result.currentRevision,
          conflicts: result.conflicts,
        });
      }
      if (result.outcome === "invalid") {
        log("configuration-base-rejected", { user: user.userId, keptRevision: result.keptRevision, conflicts: result.conflicts.length });
        throw new ConfigurationRequestError(422, "invalid_configuration", result.conflicts[0]?.message ?? "The proposed base configuration is invalid; the last valid revision was kept.", {
          keptRevision: result.keptRevision,
          conflicts: result.conflicts,
        });
      }
      store.baseHistory.push(result.base);
      save();
      log("configuration-base-published", { user: user.userId, revision: result.base.revision, plugins: Object.keys(result.base.layer.plugins).length });
      return {
        published: result.base,
        configuration: getForSession(user, sessionBaseRevision),
      };
    },

    /** Validates and saves the caller's ordered personal layers immediately without affecting other users. */
    updatePersonal(user, sessionBaseRevision, request) {
      const targetBase = baseAt(sessionBaseRevision);
      const entry = personalEntry(user.userId);
      const now = new Date(clock()).toISOString();
      const result = updatePersonalConfiguration({
        targetBase,
        currentPersonal: entry.state,
        request,
        now,
        grantsByPlugin: {},
        assignedTargetsByPlugin: {},
      });
      if (result.outcome === "revision_conflict") {
        log("configuration-personal-conflict", { user: user.userId, expected: result.expectedRevision, current: result.currentRevision });
        throw new ConfigurationRequestError(409, "revision_conflict", result.conflicts[0]?.message ?? "Personal configuration revision conflict.", {
          expectedRevision: result.expectedRevision,
          currentRevision: result.currentRevision,
          conflicts: result.conflicts,
        });
      }
      if (result.outcome === "invalid") {
        log("configuration-personal-rejected", { user: user.userId, keptRevision: result.keptRevision, conflicts: result.conflicts.length });
        throw new ConfigurationRequestError(422, "invalid_configuration", result.conflicts[0]?.message ?? "The proposed personal layers are invalid; your last valid revision was kept.", {
          keptRevision: result.keptRevision,
          conflicts: result.conflicts,
        });
      }
      store.personal[user.userId] = {
        state: result.personal,
        lastValidBaseRevision: targetBase.revision,
      };
      save();
      log("configuration-personal-updated", { user: user.userId, revision: result.personal.revision, layers: result.personal.layers.length });
      return {
        updated: result.personal,
        configuration: getForSession(user, sessionBaseRevision),
      };
    },

    /** Dry-run validates a candidate base or personal layer payload without persisting changes. */
    preview(user, sessionBaseRevision, request) {
      if (typeof request !== "object" || request === null || Array.isArray(request)) {
        throw new ConfigurationRequestError(400, "invalid_input", "Send { kind: 'personal', layers } or { kind: 'base', layer, schemas }.", { reason: "malformed_request" });
      }
      if (request.kind === "base") {
        if (!user.owner) {
          throw new ConfigurationRequestError(403, "denied", "Only a service owner can preview base publication.", { reason: "not_owner" });
        }
        const current = latestBase();
        const candidate = {
          ...current,
          revision: current.revision + 1,
          layer: request.layer,
          schemas: request.schemas !== undefined ? request.schemas : current.schemas,
        };
        const resolved = resolveEffectiveConfiguration({ base: candidate, personal: emptyPersonalState() });
        return resolved.outcome === "valid"
          ? { valid: true, effective: resolved.effective, conflicts: [] }
          : { valid: false, conflicts: resolved.conflicts };
      }
      if (request.kind === "personal") {
        const targetBase = baseAt(sessionBaseRevision);
        const entry = personalEntry(user.userId);
        const resolved = resolveEffectiveConfiguration({
          base: targetBase,
          personal: { revision: entry.state.revision + 1, updatedAt: null, layers: request.layers },
          grantsByPlugin: {},
          assignedTargetsByPlugin: {},
        });
        return resolved.outcome === "valid"
          ? { valid: true, effective: resolved.effective, conflicts: [] }
          : { valid: false, conflicts: resolved.conflicts };
      }
      throw new ConfigurationRequestError(400, "invalid_input", "preview kind must be 'base' or 'personal'.", { reason: "malformed_request" });
    },
  };
}
