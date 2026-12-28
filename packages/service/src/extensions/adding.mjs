// Adding a plugin and updating one, each in one request: the owner's trust in a staged release and its
// pin, where it runs, the team settings that change with it and the owner's own permissions, as one
// change. Removing one is one change as well: where it ran, what the team decided for it, and the plugin
// itself.
//
// Each replaces up to four files. What each file held is written to `adding.json` before the first of
// them, and nothing holds in memory before the last of them is written. So a save that fails changes
// nothing: the files are put back, and the version that ran runs on. A Controller that stops in between
// puts them back when it starts. The placement is written last. Its entry in the history says
// that the change was finished, and keeps the result under the owner's request ID.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { addPlugin, assessTrustChange, blockedTargets, hasHostOperationAccess, placeOptions, refusal, updateOffer, updatePlugin } from "@wyrd-company/kiroshi-service-contract";

import { releaseNotes } from "../plugins/changelog.mjs";
import { apiErrorHttpStatus, PluginLifecycleError } from "../plugins/index.mjs";
import { AgentApiError } from "./agents.mjs";
import { deleteRecord, readRecord, recordText, writePrivateFile, writeRecord } from "./store.mjs";

export const ADDING_FILE = "adding.json";

const refuse = (error) => {
  throw new AgentApiError(apiErrorHttpStatus(error), error);
};
const textOf = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const digestOf = (text) => createHash("sha256").update(text).digest("base64");
/** Whether the stored history holds a change, which its last file says. */
const isStored = (dir) => ({ revision, at }) => readRecord(join(dir, "agents.json"), null)?.changeHistory?.some((entry) => entry.revision === revision && entry.at === at) ?? false;

/**
 * Puts back what an unfinished change replaced, from the last file to the first. The last one says that
 * the change was finished, so once it is back, a start goes on where this stopped. A file that no longer
 * holds what the change wrote was saved since from the records in memory, which never held the change,
 * and stays.
 */
export function takeBackUnfinished(dir, isFinished = isStored(dir)) {
  const journal = join(dir, ADDING_FILE);
  const change = readRecord(journal, null);
  // Kiroshi 0.4.0 recorded the change itself, which `recover` finishes.
  if (!change?.files) return;
  for (const { file, before, written } of isFinished(change.entry) ? [] : change.files.toReversed()) {
    const path = join(dir, file);
    const text = textOf(path);
    if (text === null || digestOf(text) !== written) continue;
    if (before === null) deleteRecord(path);
    else writePrivateFile(path, before);
  }
  deleteRecord(journal);
}

export function createPluginAdding({ dir, plugins, agents, configuration, clock = Date.now, log = () => {} }) {
  const file = join(dir, ADDING_FILE);
  let last = Promise.resolve();

  /** Writes every part of a change and at last its placement, and then lets them hold together, or changes nothing. */
  function commit(placement, ...others) {
    const { revision, at } = placement.entry;
    const parts = [...others, agents.placementPart(placement)].flatMap((part) => (part ? [{ ...part, text: recordText(part.content) }] : []));
    // What an earlier change left on the disk goes back first, so that the note says what holds now.
    takeBackUnfinished(dir, agents.isRecorded);
    writeRecord(file, { entry: { revision, at }, files: parts.map((part) => ({ file: relative(dir, part.file), before: textOf(part.file), written: digestOf(part.text) })) });
    try {
      for (const part of parts) writePrivateFile(part.file, part.text);
    } catch (error) {
      try {
        takeBackUnfinished(dir, () => false);
      } catch ({ message }) {
        // The disk takes nothing at all. What was written goes back with the next change or start.
        log("plugin-change-left", { revision, message });
      }
      throw error;
    }
    for (const { done } of parts) done();
    try {
      deleteRecord(file);
    } catch ({ message }) {
      log("plugin-change-left", { revision, message });
    }
  }

  function install({ plugin, grants, base, placement }) {
    const { kind, owner, result } = placement.entry;
    commit(placement, plugins.recordPart(plugin), grants.length > 0 && plugins.grantsPart(owner.userId, result.pluginId, grants), base && configuration.basePart(base, plugin.releases[plugin.version].manifest));
    log(kind === "plugin.add" ? "plugin-added" : "plugin-updated", { owner: owner.userId, pluginId: result.pluginId, version: result.version, revision: result.revision, baseRevision: result.baseRevision });
  }

  /** Finishes an Add that Kiroshi 0.4.0 recorded and did not finish. It names no permissions, and approves each required one. */
  function recover() {
    const earlier = readRecord(file, null);
    if (earlier === null) return;
    if (agents.getControllerModel().revision >= earlier.placement.entry.revision) return deleteRecord(file);
    install({ ...earlier, grants: earlier.plugin.releases[earlier.plugin.version].manifest.access.required });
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
    check(() => plugins.assertSameOrigin(staged), () => plugins.assertCompatible(manifest, model), () => plugins.assertConfigurationCompatible(manifest));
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
    check(() => plugins.assertSameOrigin(staged), () => plugins.assertCompatible(manifest, outcome.state));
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
    const first = decide();
    if (first.earlier !== undefined) return first.earlier;
    // The owner's request is the trust that lets the release's code run, for the first time here.
    try {
      await plugins.loadStagedBackend(first.staged);
    } catch (error) {
      if (!(error instanceof PluginLifecycleError)) throw error;
      refuse(refusal("invalid_package", [first.result.pluginId], error.message));
    }
    // Other changes went on in between. From here on nothing waits.
    const { staged, result, state, kind, grants, base, chosen } = decide();
    const { userId, name = null, email = null, subject } = user;
    install({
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
    });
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
      const { pluginId } = placement.entry.change;
      const base = configuration.withoutPlugin(user, pluginId);
      commit(placement, plugins.removalPart(pluginId), base && configuration.basePart(base));
      log("plugin-removed", { owner: user.userId, pluginId });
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
