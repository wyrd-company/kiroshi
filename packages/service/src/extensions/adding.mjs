// Adding a plugin in one request: the owner's trust in a staged release and its pin, where it runs,
// who uses it and the owner's own permissions, as one change.
//
// The change touches four records, so it is written whole to `adding.json` before the first of them
// and applied without a pause. A Controller that stops before that file is complete has changed
// nothing, and one that stops after it completes the change when it starts. When a save fails
// without a stop, the next request to add completes the change, and so does any other change of
// these records before its own, which fails when that is not possible. The placement is written
// last, so an assignment at the change's revision says that everything was applied. Its entry in
// the history keeps the result under the owner's request ID.
import { join } from "node:path";

import { addPlugin, placeOptions, refusal } from "@wyrd-company/kiroshi-service-contract";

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

  function apply(change) {
    const { owner, result } = change.placement.entry;
    if (agents.getControllerModel().revision < result.revision) {
      plugins.installRecord(change.plugin);
      const { required } = change.plugin.releases[change.plugin.version].manifest.access;
      if (required.length > 0) plugins.grantUserAccess(owner, { userId: owner.userId, pluginId: result.pluginId, access: required });
      configuration.publish(change.base);
      agents.commitAdded(change.placement);
      log("plugin-added", { owner: owner.userId, pluginId: result.pluginId, version: result.version, revision: result.revision, baseRevision: result.baseRevision });
    }
    deleteRecord(file);
  }

  /** Completes a change that was recorded and not finished. */
  function recover() {
    const change = readRecord(file, null);
    if (change !== null) apply(change);
  }

  /** What the request does to the records as they are now, or a refusal. */
  function decide(user, callerKind, request) {
    const staged = plugins.staged(request.stagedId);
    const model = agents.getControllerModel(user.userId);
    const earlier = agents.addResult(user.userId, request.requestId);
    const outcome = addPlugin(
      staged ? plugins.beforeTrust(model, staged.manifest) : model,
      { userId: user.userId, kind: callerKind },
      request,
      {
        staged: staged && { pluginId: staged.manifest.pluginId, release: staged.manifest.release },
        baseRevision: configuration.latestBaseRevision(),
        earlier,
      },
    );
    if (outcome.outcome === "error") refuse(outcome.error);
    if (earlier !== undefined) return { earlier };
    try {
      plugins.assertPinnable(staged.manifest, model);
    } catch (error) {
      if (!(error instanceof PluginLifecycleError)) throw error;
      refuse(refusal(error.details.reason, error.details.names, error.message));
    }
    return { staged, result: outcome.result, state: outcome.state };
  }

  async function addNow(user, callerKind, request) {
    recover();
    const first = decide(user, callerKind, request);
    if (first.earlier !== undefined) return first.earlier;
    // The owner's request is the trust that lets the release's code run, for the first time here.
    try {
      await plugins.loadStagedBackend(first.staged);
    } catch (error) {
      if (!(error instanceof PluginLifecycleError)) throw error;
      refuse(refusal("invalid_package", [first.result.pluginId], error.message));
    }
    // Other changes went on in between. From here on nothing waits.
    const { staged, result, state } = decide(user, callerKind, request);
    const { userId, name = null, email = null, subject } = user;
    const change = {
      plugin: plugins.trustedRecord(staged, user),
      base: configuration.withPlugin(user, staged.manifest, request.use !== "off"),
      placement: {
        policies: state.policies,
        bindings: state.bindings,
        confirmedPlaces: state.confirmedPlaces,
        confirmedReach: state.confirmedReach,
        entry: {
          revision: result.revision,
          kind: "plugin.add",
          pluginId: result.pluginId,
          version: result.version,
          places: request.places,
          use: request.use,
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

  return {
    recover,

    /** Where a staged plugin can run and what it exposes there, with the revisions that a request to add it names. */
    review(user, stagedId) {
      const { manifest } = plugins.staged(stagedId);
      const { pluginId, release } = manifest;
      const model = agents.getControllerModel(user.userId);
      return {
        placeKinds: release.places,
        places: placeOptions(plugins.beforeTrust(model, manifest), pluginId, release),
        revision: model.revision,
        baseRevision: configuration.latestBaseRevision(),
      };
    },

    /**
     * Contract `POST /plugins/add`: adds a staged plugin as one change, or answers a repeated request
     * with its first result. Requests wait for each other, so a repeated one finds that result.
     */
    add(user, request, callerKind = "user") {
      const next = last.then(() => addNow(user, callerKind, request));
      last = next.catch(() => {});
      return next;
    },
  };
}
