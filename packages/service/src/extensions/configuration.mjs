// Layered configuration store and operations for the Kiroshi Controller.
// Keeps versioned team base revisions and strictly isolated per-user personal layer stacks in
// `<state>/controller/configuration.json` (mode 600). A published base revision applies to every
// signed-in user's next request, and personal changes validate and apply immediately. An
// invocation reads the base revision it started with until it ends. Enabling a plugin never
// assigns it to a target.
import { join } from "node:path";

import {
  acceptsVersion,
  emptyBaseRevision,
  emptyPersonalState,
  evaluateSessionConfiguration,
  mergeConfigurationSchemas,
  publishBaseRevision,
  resolveEffectiveConfiguration,
  setupDraft,
  withoutSetupChoices,
  SYNTHETIC_CONFIGURATION_EXAMPLES,
  teamBaseConflicts,
  updatePersonalConfiguration,
  visibleBaseRevision,
  visibleConfigurationSchema,
} from "@wyrd-company/kiroshi-service-contract";

import { matchPatterns } from "./patterns.mjs";
import { readRecord, savePart, writeRecord } from "./store.mjs";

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

/** Who uses an added plugin, as the summary of the revision says it. */
const USES = { on: "on for everyone", off: "off until a person turns it on", required: "required for everyone" };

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
 * - `manifestSchemas` returns the installed plugins' own `kiroshi.configuration` schemas by plugin ID.
 * - `installed` returns the ID of every installed plugin, also of those without settings.
 */
export function createConfiguration({ dir, clock = Date.now, log = () => {}, manifestSchemas = () => ({}), installed = () => Object.keys(manifestSchemas()) }) {
  const file = join(dir, CONFIGURATION_FILE);
  const initial = readRecord(file, null);
  const store = {
    baseHistory: Array.isArray(initial?.baseHistory) && initial.baseHistory.length > 0 ? initial.baseHistory.map(withoutSetupChoices) : [emptyBaseRevision()],
    readiness: initial?.readiness ?? {},
    personal: initial?.personal && typeof initial.personal === "object" && !Array.isArray(initial.personal) ? initial.personal : {},
  };
  /** What every check of settings here is held to: the installed plugins' schemas, and a match of a pattern that ends in time. */
  const rules = () => ({ manifestSchemas: manifestSchemas(), matchPatterns });
  /** What a team base is held to beside them, with one more plugin or another version of one when it is named. */
  const baseRules = ({ pluginId, configuration } = {}) => {
    if (pluginId === undefined) return { ...rules(), installed: installed() };
    const { [pluginId]: _before, ...others } = manifestSchemas();
    return { ...rules(), manifestSchemas: { ...others, ...(configuration && { [pluginId]: configuration }) }, installed: [...new Set([...installed(), pluginId])] };
  };
  const personalChangeListeners = new Set();
  const basePublishListeners = new Set();
  const notify = (listeners, ...args) => {
    for (const listener of [...listeners]) {
      try {
        listener(...args);
      } catch {}
    }
  };

  const save = () => writeRecord(file, store);
  const latestBase = () => store.baseHistory[store.baseHistory.length - 1];
  const baseAt = (revision) => {
    if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 0) return store.baseHistory[0];
    return store.baseHistory.find((entry) => entry.revision === revision) ?? latestBase();
  };

  const personalEntry = (userId) => {
    const existing = Object.hasOwn(store.personal, userId) ? store.personal[userId] : null;
    if (existing) {
      return {
        state: existing.state ?? emptyPersonalState(),
        lastValidBaseRevision: typeof existing.lastValidBaseRevision === "number" ? existing.lastValidBaseRevision : 0,
        validSnapshots:
          existing.validSnapshots && typeof existing.validSnapshots === "object" && !Array.isArray(existing.validSnapshots)
            ? existing.validSnapshots
            : {},
      };
    }
    return { state: emptyPersonalState(), lastValidBaseRevision: 0, validSnapshots: {} };
  };

  /** The user's saved effective configurations up to `maxRevision`, newest base revision first. */
  const snapshotsAtOrBefore = (validSnapshots, maxRevision) =>
    Object.entries(validSnapshots)
      .filter(([revKey, snapshot]) => {
        const rev = Number(revKey);
        return Number.isInteger(rev) && rev >= 0 && rev <= maxRevision && typeof snapshot?.baseRevision === "number" && snapshot.baseRevision <= maxRevision;
      })
      .sort(([a], [b]) => Number(b) - Number(a))
      .map(([, effective]) => ({ effective, base: baseAt(effective.baseRevision) }));

  /** What a person's own layers make of a team base revision. It stores nothing. */
  function evaluate(userId, sessionBaseRevision) {
    const latest = latestBase();
    const targetBase = baseAt(sessionBaseRevision);
    const entry = personalEntry(userId);
    // Never supply a rollback base newer than the session's pinned base revision.
    const lastValidBase = entry.lastValidBaseRevision <= targetBase.revision ? baseAt(entry.lastValidBaseRevision) : undefined;
    const checked = rules();
    const evaluated = evaluateSessionConfiguration({
      targetBase,
      latestBase: latest,
      personal: entry.state,
      ...(lastValidBase !== undefined ? { lastValidBase } : {}),
      rollbackSnapshots: snapshotsAtOrBefore(entry.validSnapshots, targetBase.revision),
      ...checked,
      // Placement is independent of configuration.
      assignedTargetsByPlugin: {},
    });
    return { latest, targetBase, entry, manifests: checked.manifestSchemas, evaluated };
  }

  function getForSession(user, sessionBaseRevision) {
    const { latest, targetBase, entry, manifests, evaluated } = evaluate(user.userId, sessionBaseRevision);

    // When targetBase evaluates cleanly for this user, advance their known-good rollback base
    // monotonically (an older session read must never overwrite a newer adopted base revision)
    // and keep a valid effective snapshot for this base revision.
    if (!evaluated.rolledBack) {
      const nextLastValidBase = Math.max(entry.lastValidBaseRevision, targetBase.revision);
      const revKey = String(targetBase.revision);
      const prevSnapshot = entry.validSnapshots[revKey];
      const snapshotChanged = JSON.stringify(prevSnapshot ?? null) !== JSON.stringify(evaluated.effective);
      if (nextLastValidBase !== entry.lastValidBaseRevision || snapshotChanged || !Object.hasOwn(store.personal, user.userId)) {
        store.personal[user.userId] = {
          state: entry.state,
          lastValidBaseRevision: nextLastValidBase,
          validSnapshots: {
            ...entry.validSnapshots,
            [revKey]: evaluated.effective,
          },
        };
        save();
      }
    }

    const [seenLatest, active, target] = [latest, baseAt(evaluated.activeBaseRevision), targetBase].map((base) => visibleBaseRevision(base, user.owner === true));
    return {
      user,
      base: {
        latest: seenLatest,
        active,
        target,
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
      // What a personal update is validated against, so an interface renders the rules that apply on save.
      schemas: Object.fromEntries(Object.entries(mergeConfigurationSchemas(manifests, targetBase.schemas).schemas).map(([pluginId, schema]) => [pluginId, visibleConfigurationSchema(schema, user.owner === true)])),
      effective: evaluated.effective,
      conflicts: evaluated.conflicts,
      pendingConflicts: evaluated.pendingConflicts,
      examples: SYNTHETIC_CONFIGURATION_EXAMPLES,
    };
  }

  /**
   * A validated revision as the latest one, as a part of a change that also installs `manifest` when
   * there is one, or null when it is published already. Everyone whose own settings are valid with
   * the revision keeps it as the one to fall back to, whether or not they read it before the next.
   */
  function basePart(base, manifest) {
    if (latestBase().revision >= base.revision) return null;
    const personal = { ...store.personal };
    const checked = baseRules(manifest);
    for (const userId of Object.keys(personal)) {
      const entry = personalEntry(userId);
      const resolved = resolveEffectiveConfiguration({ base, personal: entry.state, ...checked, assignedTargetsByPlugin: {} });
      if (resolved.outcome === "valid") {
        personal[userId] = { state: entry.state, lastValidBaseRevision: base.revision, validSnapshots: { ...entry.validSnapshots, [String(base.revision)]: resolved.effective } };
      }
    }
    const previous = latestBase();
    const next = { ...store, baseHistory: [...store.baseHistory, base], personal };
    return {
      file,
      content: next,
      done() {
        Object.assign(store, next);
        log("configuration-base-published", { user: base.publishedBy.userId, revision: base.revision, plugins: Object.keys(base.layer.plugins).length });
        notify(basePublishListeners, base, previous);
      },
    };
  }

  /** The next team base revision as an owner's request makes it, held to a release that is not installed yet, or its conflicts. It is not published. */
  function propose(user, manifest, request) {
    const current = latestBase();
    return publishBaseRevision({
      current,
      request: { ...request, expectedRevision: current.revision },
      publisher: publisherOf(user),
      now: new Date(clock()).toISOString(),
      ...baseRules(manifest),
    });
  }

  /** What stops a plugin release from being pinned: everything of the latest team base about the plugin that a publish with it would refuse. */
  const pinConflicts = (manifest, more = {}) => teamBaseConflicts(latestBase(), { ...baseRules(manifest), ...more }).filter(({ pluginId }) => pluginId === manifest.pluginId);

  return {
    basePart,
    pinConflicts,

    /** The same for a release that nobody has trusted. None of its patterns runs, so a value that only a pattern refuses is not named. */
    untrustedConflicts: (manifest) => pinConflicts(manifest, { matchPatterns: (checks) => checks.map(() => true) }),

    /** A release's settings as the latest team base tightens them, or undefined when it declares none. */
    schemaWith: (manifest) => manifest.configuration && mergeConfigurationSchemas(baseRules(manifest).manifestSchemas, latestBase().schemas).schemas[manifest.pluginId],

    /** What an update to a release leaves of the team settings: the `base` revision that corrects them when the owner sent one, and the `conflicts` that are left. */
    withUpdate(user, manifest, correction) {
      if (correction === undefined) return { conflicts: pinConflicts(manifest) };
      const result = propose(user, manifest, { summary: `Updated ${manifest.pluginId} to ${manifest.version}`, ...correction });
      return result.outcome === "published" ? { base: result.base, conflicts: [] } : { conflicts: result.conflicts };
    },

    /** An earlier client that cannot choose required leaves an existing requirement in place. */
    withPlugin(user, manifest, use, apiVersion) {
      const { pluginId, version } = manifest;
      const { layer, required } = latestBase();
      const { [pluginId]: before, ...others } = required ?? {};
      const requirement = use === "required" ? (before ?? { settings: [], first: true }) : acceptsVersion(apiVersion, "1.3") ? undefined : before;
      const result = propose(user, manifest, {
        summary: `Added ${pluginId} ${version}, ${USES[use]}`,
        layer: { ...layer, plugins: { ...layer.plugins, [pluginId]: { ...layer.plugins[pluginId], enabled: use !== "off" } } },
        ...(requirement !== before && { required: requirement === undefined ? others : { ...others, [pluginId]: requirement } }),
      });
      if (result.outcome !== "published") throw new ConfigurationRequestError(422, "invalid_configuration", result.conflicts[0].message, { conflicts: result.conflicts });
      return result.base;
    },

    /**
     * The next team base revision without what an owner decided for a plugin that is being removed, or
     * null when nothing was. Only an installed plugin is required or locked or has owner settings, so
     * with it the next publish would be refused. It is not published yet.
     */
    withoutPlugin(user, pluginId) {
      const current = latestBase();
      const decided = ["required", "locked", "owner"].filter((decision) => Object.hasOwn(current[decision] ?? {}, pluginId));
      if (decided.length === 0) return null;
      const without = ({ [pluginId]: _removed, ...others }) => others;
      return {
        ...current,
        ...Object.fromEntries(decided.map((decision) => [decision, without(current[decision])])),
        revision: current.revision + 1,
        publishedAt: new Date(clock()).toISOString(),
        publishedBy: publisherOf(user),
        summary: `Removed ${pluginId}`,
      };
    },

    /** Latest published team base revision number. */
    latestBaseRevision() {
      return latestBase().revision;
    },

    /** Registers a listener invoked with a user's effective configuration, and the one before, whenever they save personal layers. */
    onPersonalChange(listener) {
      personalChangeListeners.add(listener);
      return () => personalChangeListeners.delete(listener);
    },

    /** Registers a listener invoked whenever a new team base revision is published. */
    onBasePublish(listener) {
      basePublishListeners.add(listener);
      return () => basePublishListeners.delete(listener);
    },

    /** One plugin's resolved settings for a user and the values of its owner settings, for `config.read`. */
    effectiveSettings(user, sessionBaseRevision, pluginId) {
      const revision = sessionBaseRevision ?? latestBase().revision;
      const { effective } = user ? getForSession(user, revision) : evaluate(null, revision).evaluated;
      const { owner = {} } = baseAt(revision);
      const of = (map) => (Object.hasOwn(map, pluginId) ? map[pluginId] : undefined);
      return { baseRevision: effective.baseRevision, personalRevision: effective.personalRevision, settings: structuredClone(of(effective.plugins)?.settings ?? {}), owner: structuredClone(of(owner) ?? {}) };
    },

    /** Returns the caller's configuration view, effective values, provenance, timing and conflicts. */
    /** An owner can compare an earlier publication with the one before it in Activity. */
    publication(user, revision) {
      if (!user.owner) throw new ConfigurationRequestError(403, "denied", "Only an owner can inspect earlier team settings.", { reason: "not_owner" });
      const index = store.baseHistory.findIndex((item) => item.revision === revision);
      if (index < 0) throw new ConfigurationRequestError(404, "not_found", "No such team settings.");
      return { before: store.baseHistory[index - 1] ?? emptyBaseRevision(), after: store.baseHistory[index] };
    },

    get(user, sessionBaseRevision) {
      return getForSession(user, sessionBaseRevision);
    },

    /** Whether a plugin is on for a person now, read without storing anything for them. */
    isEnabledFor(userId) {
      const { effective } = evaluate(userId, latestBase().revision).evaluated;
      return (pluginId) => effective.plugins[pluginId]?.enabled === true;
    },

    /** The same effective values as config.read, without recording a snapshot. */
    setupInput(userId, pluginId) {
      const { evaluated, latest } = evaluate(userId, latestBase().revision);
      return { settings: evaluated.effective.plugins[pluginId]?.settings ?? {}, owner: latest.owner?.[pluginId] ?? {} };
    },

    wasReady: (userId, pluginId) => store.readiness[userId]?.[pluginId] === true,

    rememberReady(userId, pluginId, ready) {
      if ((store.readiness[userId]?.[pluginId] === true) === ready) return;
      const readiness = { ...store.readiness, [userId]: { ...store.readiness[userId], [pluginId]: ready } };
      writeRecord(file, { ...store, readiness });
      store.readiness = readiness;
    },

    use(pluginId) {
      const { layer, required = {} } = latestBase();
      return Object.hasOwn(required, pluginId) ? "required" : layer.plugins[pluginId]?.enabled ? "on" : "off";
    },

    /** What the team requires of each person for a plugin, or undefined. */
    requirement(pluginId) {
      const { required = {} } = latestBase();
      return Object.hasOwn(required, pluginId) ? required[pluginId] : undefined;
    },

    /** Publishes a new versioned team base layer. Owner-only; rejects invalid or stale revisions. */
    publishBase(user, request) {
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
        ...baseRules(),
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
      savePart(basePart(result.base));
      return {
        published: result.base,
        configuration: getForSession(user, result.base.revision),
      };
    },

    /** Validates the caller's ordered personal layers with the latest base and saves them immediately without affecting other users. */
    async updatePersonal(user, request, setup, checkSession) {
      const targetBase = latestBase();
      const entry = personalEntry(user.userId);
      const now = new Date(clock()).toISOString();
      let draft;
      let checked = [];
      if (request?.expectedRevision === entry.state.revision && Array.isArray(request.layers)) {
        const after = setupDraft(targetBase, request.layers);
        if (after) {
          draft = await setup.checkDraft(user.userId, entry.state.layers, request.layers, after, targetBase.owner);
          checkSession();
          if (targetBase !== latestBase() || personalEntry(user.userId).state.revision !== entry.state.revision) {
            throw new ConfigurationRequestError(409, "revision_conflict", "The settings changed. Reload before saving.");
          }
          checked = draft.accept();
        }
      }
      const result = updatePersonalConfiguration({
        targetBase,
        currentPersonal: entry.state,
        request,
        now,
        ...rules(),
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
      const before = evaluate(user.userId, targetBase.revision).evaluated.effective;
      const personal = {
        state: result.personal,
        lastValidBaseRevision: targetBase.revision,
        validSnapshots: { ...entry.validSnapshots, [String(targetBase.revision)]: result.effective },
      };
      const ready = { ...store.readiness[user.userId] };
      for (const pluginId of checked) ready[pluginId] = true;
      savePart({
        file,
        content: { ...store, personal: { ...store.personal, [user.userId]: personal }, readiness: { ...store.readiness, [user.userId]: ready } },
        done() {
          store.personal[user.userId] = personal;
          store.readiness[user.userId] = ready;
          draft.committed();
        },
      });
      log("configuration-personal-updated", { user: user.userId, revision: result.personal.revision, layers: result.personal.layers.length });
      notify(personalChangeListeners, user.userId, result.effective, before, checked);
      return {
        updated: result.personal,
        configuration: getForSession(user, targetBase.revision),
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
        const result = publishBaseRevision({
          current,
          request: { ...request, expectedRevision: current.revision },
          publisher: publisherOf(user),
          now: new Date(clock()).toISOString(),
          ...baseRules(),
        });
        if (result.outcome !== "published") return { valid: false, conflicts: result.conflicts };
        const { effective } = resolveEffectiveConfiguration({ base: result.base, personal: emptyPersonalState(), ...rules() });
        return { valid: true, effective, conflicts: [] };
      }
      if (request.kind === "personal") {
        const targetBase = baseAt(sessionBaseRevision);
        const entry = personalEntry(user.userId);
        const resolved = resolveEffectiveConfiguration({
          base: targetBase,
          personal: { revision: entry.state.revision + 1, updatedAt: null, layers: request.layers },
          ...rules(),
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
