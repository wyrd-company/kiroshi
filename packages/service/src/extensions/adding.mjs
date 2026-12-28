// Adding a plugin and updating one, each in one request: the owner's trust in a staged release and its
// pin, where it runs, the team settings that change with it and the owner's own permissions, as one
// change. Removing one is one change as well: where it ran, what the team decided for it, and the plugin
// itself.
//
// Each touches several records, so it is written whole to `adding.json` before the first of them
// and applied without a pause. A Controller that stops before that file is complete has changed
// nothing, and one that stops after it completes the change when it starts. When a save fails
// without a stop, the next request to add or update completes the change, and so does any other
// change of these records before its own, which fails when that is not possible. Adding and updating
// write the placement last, so an assignment at the change's revision says that everything was applied.
// Its entry in the history keeps the result under the owner's request ID. Removing takes the plugin
// away last, and doing any of its steps again changes nothing.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { addPlugin, assessTrustChange, blockedTargets, hasHostOperationAccess, placeOptions, refusal, updateOffer, updatePlugin } from "@wyrd-company/kiroshi-service-contract";

import { releaseNotes } from "../plugins/changelog.mjs";
import { apiErrorHttpStatus, PluginLifecycleError } from "../plugins/index.mjs";
import { AgentApiError } from "./agents.mjs";
import { deleteRecord, readRecord, writeRecord } from "./store.mjs";

export const ADDING_FILE = "adding.json";

const refuse = (error) => {
  throw new AgentApiError(apiErrorHttpStatus(error), error);
};

export function createPluginAdding({ dir, plugins, agents, configuration, clock = Date.now, log = () => {} }) {
  const file = join(dir, ADDING_FILE);
  let last = Promise.resolve();

  function applyInstalled(change) {
    const { kind, owner, result } = change.placement.entry;
    if (agents.getControllerModel().revision < result.revision) {
      plugins.installRecord(change.plugin);
      // An Add that Kiroshi 0.4.0 recorded names no permissions, and approves each required one.
      const { grants = change.plugin.releases[change.plugin.version].manifest.access.required } = change;
      if (grants.length > 0) plugins.grantUserAccess(owner, { userId: owner.userId, pluginId: result.pluginId, access: grants });
      if (change.base) configuration.publish(change.base);
      agents.commitPlacement(change.placement);
      agents.syncAfterPluginMutation(owner, kind, result.pluginId);
      log(kind === "plugin.add" ? "plugin-added" : "plugin-updated", { owner: owner.userId, pluginId: result.pluginId, version: result.version, revision: result.revision, baseRevision: result.baseRevision });
    }
  }

  function applyRemoved({ base, placement }) {
    const { owner, kind, revision, change: { pluginId } } = placement.entry;
    if (agents.getControllerModel().revision < revision) agents.commitPlacement(placement);
    if (base !== null) configuration.publish(base);
    plugins.uninstallRecord(pluginId);
    agents.syncAfterPluginMutation(owner, kind, pluginId);
    log("plugin-removed", { owner: owner.userId, pluginId });
  }

  function apply(change) {
    if (change.placement.entry.kind === "plugin.remove") applyRemoved(change);
    else applyInstalled(change);
    deleteRecord(file);
  }

  /** Completes a change that was recorded and not finished. */
  function recover() {
    const change = readRecord(file, null);
    if (change !== null) apply(change);
  }

  /** The records and the staged release that a request is decided on, as they are now. */
  function read(user, request) {
    const staged = plugins.staged(request.stagedId);
    const model = agents.getControllerModel(user.userId);
    return {
      staged,
      model,
      before: staged ? plugins.beforeTrust(model, staged.manifest) : model,
      facts: {
        staged: staged && { pluginId: staged.manifest.pluginId, release: staged.manifest.release },
        baseRevision: configuration.latestBaseRevision(),
        earlier: agents.resultOf(user.userId, request.requestId),
      },
    };
  }

  /** Checks what the contract's rules do not know, with the plugin manager's refusal as the answer. */
  function check(...checks) {
    try {
      for (const run of checks) run();
    } catch (error) {
      if (!(error instanceof PluginLifecycleError)) throw error;
      refuse(refusal(error.details.reason, error.details.names, error.message));
    }
  }

  /** What adding a plugin does to the records, as the caller's API version means it, or a refusal. */
  function decideAdd(user, callerKind, request, apiVersion) {
    const { staged, model, before, facts } = read(user, request);
    const outcome = addPlugin(before, { userId: user.userId, kind: callerKind }, request, facts);
    if (outcome.outcome === "error") refuse(outcome.error);
    if (facts.earlier !== undefined) return { earlier: facts.earlier };
    const { manifest } = staged;
    check(() => plugins.assertCompatible(manifest, model), () => plugins.assertConfigurationCompatible(manifest));
    return {
      ...outcome,
      staged,
      kind: "plugin.add",
      grants: manifest.access.required,
      base: () => configuration.withPlugin(user, manifest, request.use, apiVersion),
      chosen: { places: request.places, use: request.use },
    };
  }

  /** What updating a plugin does to them, or a refusal. The team settings are held to the new version's patterns too, because an owner's request is the trust in them. */
  function decideUpdate(user, callerKind, request) {
    const { staged, before, facts } = read(user, request);
    const team = staged && user.owner ? configuration.withUpdate(user, staged.manifest, request.base) : undefined;
    const outcome = updatePlugin(before, { userId: user.userId, kind: callerKind }, request, { ...facts, conflicts: team?.conflicts });
    if (outcome.outcome === "error") refuse(outcome.error);
    if (facts.earlier !== undefined) return { earlier: facts.earlier };
    const { manifest } = staged;
    // Against the places where it runs from now on, which the owner may have chosen anew.
    check(() => plugins.assertCompatible(manifest, outcome.state));
    const installed = plugins.getInstalledPlugin(manifest.pluginId);
    return {
      ...outcome,
      staged,
      kind: "plugin.update",
      grants: assessTrustChange(installed.pinned.manifest, manifest).addedRequiredAccess,
      base: () => team.base,
      chosen: { from: installed.version, ...(request.places && { places: request.places }) },
    };
  }

  /** Runs one request. `decide` says what it does to the records as they are when it is called. */
  async function run(user, request, decide) {
    recover();
    const first = decide();
    if (first.earlier !== undefined) return first.earlier;
    // The owner's request is the trust that lets the release's code run, for the first time here.
    try {
      await plugins.loadStagedBackend(first.staged);
    } catch (error) {
      if (!(error instanceof PluginLifecycleError)) throw error;
      refuse(refusal("invalid_package", [first.result.pluginId], error.message));
    }
    // Other changes went on in between, and a removal can have stopped half way. From here on nothing waits.
    recover();
    const { staged, result, state, kind, grants, base, chosen } = decide();
    const { userId, name = null, email = null, subject } = user;
    const change = {
      plugin: plugins.trustedRecord(staged, user),
      grants,
      base: base(),
      placement: {
        policies: state.policies,
        bindings: state.bindings,
        confirmedPlaces: state.confirmedPlaces,
        confirmedReach: state.confirmedReach,
        entry: {
          revision: result.revision,
          kind,
          pluginId: result.pluginId,
          version: result.version,
          ...chosen,
          owner: { userId, name, email, subject },
          at: new Date(clock()).toISOString(),
          exposure: request.confirm,
          result,
        },
      },
    };
    writeRecord(file, change);
    apply(change);
    plugins.discardStaged(request.stagedId);
    return result;
  }

  /** Requests wait for each other, so a repeated one finds the first one's result. */
  function next(...request) {
    const answer = last.then(() => run(...request));
    last = answer.catch(() => {});
    return answer;
  }

  /** Where a staged plugin can run and what it exposes there, with the revisions that a request names. */
  function review(user, stagedId) {
    const { manifest } = plugins.staged(stagedId);
    const { pluginId, release } = manifest;
    const model = agents.getControllerModel(user.userId);
    return {
      placeKinds: release.places,
      places: placeOptions(plugins.beforeTrust(model, manifest), pluginId, release),
      revision: model.revision,
      baseRevision: configuration.latestBaseRevision(),
    };
  }

  return {
    recover,
    review,

    /** Removes the plugin that `placement` is without, with what the team decided for it, as one change. */
    remove(user, placement) {
      const change = { base: configuration.withoutPlugin(user, placement.entry.change.pluginId), placement };
      writeRecord(file, change);
      apply(change);
    },

    /** What a staged newer version changes, for an owner to read before the update. `using` are the people who use the plugin now, with what each approved. */
    reviewUpdate(user, stagedId, using) {
      const { manifest, stageDir } = plugins.staged(stagedId);
      const { pluginId, version, access } = manifest;
      const { version: installed, pinned } = plugins.getInstalledPlugin(pluginId);
      const { nextRuntime, runtimeChanged, addedRequiredAccess: required, addedOptionalAccess: optional } = assessTrustChange(pinned.manifest, manifest);
      const changelog = join(stageDir, "CHANGELOG.md");
      const before = pinned.manifest.configuration?.settings ?? {};
      const own = Object.entries(manifest.configuration?.settings ?? {}).filter(([key, { own: isOwn }]) => isOwn && !before[key]?.own);
      const schema = configuration.schemaWith(manifest);
      const model = plugins.beforeTrust(agents.getControllerModel(user.userId), manifest);
      return {
        installed,
        notes: existsSync(changelog) ? releaseNotes(readFileSync(changelog, "utf8"), installed, version) : [],
        access: { required, optional, removed: [...pinned.manifest.access.required, ...pinned.manifest.access.optional].filter((name) => !access.required.includes(name) && !access.optional.includes(name)) },
        peopleToAsk: using.filter(({ userId, grants }) => userId !== user.userId && required.some((name) => !hasHostOperationAccess(name, grants[pluginId] ?? []))).length,
        settings: own.map(([key, { title }]) => ({ key, ...(title && { title }) })),
        ...(schema && { configuration: schema }),
        conflicts: configuration.untrustedConflicts(manifest),
        grows: [...(manifest.frontend && !pinned.manifest.frontend ? ["browser-bundle"] : []), ...(runtimeChanged && nextRuntime === "javascript" ? ["javascript"] : [])],
        blocked: blockedTargets(model, pluginId, manifest.release),
        offer: updateOffer(model, pluginId, manifest.release),
        ...review(user, stagedId),
      };
    },

    /** Contract `POST /plugins/add`: adds a staged plugin as one change, or answers a repeated request with its first result. */
    add: (user, request, callerKind, apiVersion) => next(user, request, () => decideAdd(user, callerKind, request, apiVersion)),

    /** Contract `POST /plugins/update`: replaces an installed plugin's version with a staged newer one as one change, or answers a repeated request with its first result. */
    update: (user, request, callerKind) => next(user, request, () => decideUpdate(user, callerKind, request)),
  };
}
