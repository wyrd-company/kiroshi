// Adding a published plugin in one request: where a plugin can run and what its code can
// reach there, and the one change that pins it and places it. The Controller also trusts the
// package, checks it as any upgrade (`checkPinCompatibility`), publishes a team base revision with
// the plugin's `enabled`, and approves its required permissions for the owner who added it.
import { failedRequirement, labeledAgentTarget, targetsOf } from "./assignment.ts";
import { denyUnlessOwner, exposure, exposureItem, pin, place, refusal, sameExposure, withConfirmedPlaces } from "./changes.ts";
import type { ChangeActor } from "./changes.ts";
import type { ControllerModel, PluginRelease } from "./model.ts";
import type { ApiError, PluginAddRequest, PluginAddResult, PluginId, Revision, PlaceOption } from "./schema.generated.ts";

/** Whether a release, staged or installed, can run on the Controller and each approved Agent, and what its code can reach there. */
export function placeOptions(state: ControllerModel, pluginId: PluginId, release: PluginRelease): readonly PlaceOption[] {
  return targetsOf(state)
    .filter(({ agent }) => agent === undefined || agent.state === "approved")
    .map(({ target, agent }): PlaceOption => {
      const labeled = agent === undefined ? ({ kind: "controller" } as const) : labeledAgentTarget(agent);
      if (!release.places.includes(agent === undefined ? "controller" : "server")) return { target: labeled, state: "not_meant" };
      const { runtime } = agent ?? state.controller;
      if (runtime === undefined) return { target: labeled, state: "incompatible" };
      const requirement = failedRequirement(release, runtime, agent !== undefined);
      if (requirement !== undefined) return { target: labeled, state: "incompatible", requirement };
      const item = exposureItem(state, pluginId, release, target);
      return { target: labeled, state: "available", ...(item !== undefined && { exposure: item }) };
    });
}

export interface AddContext {
  /** The staged package the request names, or undefined when there is none. */
  readonly staged: { readonly pluginId: PluginId; readonly release: PluginRelease } | undefined;
  /** The latest team base revision. */
  readonly baseRevision: Revision;
  /** The result of an earlier request of this owner with the same ID. */
  readonly earlier?: PluginAddResult;
}

export type AddOutcome =
  | { readonly outcome: "result"; readonly result: PluginAddResult; readonly state: ControllerModel }
  | { readonly outcome: "error"; readonly error: ApiError };

/**
 * Pins and places a staged plugin as one revision, or answers why not. What the change exposes is
 * compared before the assignment revision, so an owner whose list is out of date receives the
 * current one.
 */
export function addPlugin(state: ControllerModel, actor: ChangeActor, request: PluginAddRequest, context: AddContext): AddOutcome {
  const fail = (error: ApiError): AddOutcome => ({ outcome: "error", error });
  const denied = denyUnlessOwner(state.owners, actor);
  if (denied !== undefined) return fail(denied);
  if (context.earlier !== undefined) return { outcome: "result", result: context.earlier, state };
  if (context.staged === undefined) return fail(refusal("unknown_version", [request.stagedId], "No such staged package. Open the plugin again."));
  const { pluginId, release } = context.staged;
  const { version } = release;

  const installed = state.plugins.find((plugin) => plugin.pluginId === pluginId);
  const plugins = installed
    ? state.plugins.map((plugin) => (plugin === installed ? { ...plugin, releases: [...plugin.releases.filter((kept) => kept.version !== version), release] } : plugin))
    : [...state.plugins, { pluginId, version, releases: [release] }];
  const trusted: ControllerModel = { ...state, plugins };
  const pinned = pin(trusted, pluginId, version);
  if (pinned !== "unchanged" && "outcome" in pinned) return pinned as AddOutcome;
  const base = pinned === "unchanged" ? trusted : pinned;
  const placed = place(base, pluginId, request.places);
  if (placed !== "unchanged" && "outcome" in placed) return placed as AddOutcome;
  const after = placed === "unchanged" ? base : placed;

  if (request.expectedBaseRevision !== context.baseRevision) return fail(refusal("revision_conflict", ["team-base"], "The team settings changed since you opened this plugin. Review it again."));
  const current = exposure(state, after);
  if (!sameExposure(request.confirm, current)) return fail(refusal("exposure_unconfirmed", [pluginId], "What this plugin's code can reach changed since you opened it. Review it again.", { exposure: current, revision: state.revision }));
  if (request.expectedRevision !== state.revision) return fail(refusal("revision_conflict", ["assignment"], "Where plugins run changed since you opened this plugin. Review it again."));
  const revision = state.revision + 1;
  return { outcome: "result", result: { requestId: request.requestId, pluginId, version, revision, baseRevision: context.baseRevision + 1 }, state: withConfirmedPlaces(state, { ...after, revision }, current) };
}
