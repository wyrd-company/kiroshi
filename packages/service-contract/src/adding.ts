// Adding a published plugin in one request: where a plugin can run and what its code can
// reach there, and the one change that pins it and places it. The Controller also trusts the
// package, checks it as any upgrade (`checkPinCompatibility`), publishes a team base revision with
// the plugin's `enabled`, and approves its required permissions for the owner who added it.
import { assignedPlugins, failedRequirement, labeledAgentTarget, targetKey, targetsOf } from "./assignment.ts";
import { denyUnlessOwner, exposure, pin, place, refusal, sameExposure, withConfirmedPlaces } from "./changes.ts";
import type { ChangeActor } from "./changes.ts";
import type { AgentModel, ControllerModel, PluginRelease } from "./model.ts";
import type { ApiError, PlaceOption, Places, PluginAddRequest, PluginAddResult, PluginId, Revision } from "./schema.generated.ts";

/** The records with a release trusted beside the versions kept, and the plugin's pin as it was. */
function trusted(state: ControllerModel, pluginId: PluginId, release: PluginRelease): ControllerModel {
  const { version } = release;
  const installed = state.plugins.find((plugin) => plugin.pluginId === pluginId);
  if (installed === undefined) return { ...state, plugins: [...state.plugins, { pluginId, version, releases: [release] }] };
  const releases = [...installed.releases.filter((kept) => kept.version !== version), release];
  return { ...state, plugins: state.plugins.map((plugin) => (plugin === installed ? { ...plugin, releases } : plugin)) };
}

/**
 * Whether a release, staged or installed, can run on the Controller and each approved Agent, and
 * what running it there newly exposes. `exposure` compares the records before and after, as
 * `addPlugin` does, so what a caller reads here is what it confirms there. An Agent that waits for
 * approval is no choice, and is listed only when an owner's own policy places the plugin on it.
 */
export function placeOptions(state: ControllerModel, pluginId: PluginId, release: PluginRelease): readonly PlaceOption[] {
  const known = trusted(state, pluginId, release);
  const pinned: ControllerModel = { ...known, plugins: known.plugins.map((plugin) => (plugin.pluginId === pluginId ? { ...plugin, version: release.version } : plugin)) };
  const placed = (places: Places): ControllerModel => {
    const outcome = place(pinned, pluginId, places);
    return outcome === "unchanged" || "outcome" in outcome ? pinned : outcome;
  };
  const byOwner = placed([]);
  const keptByOwner = (agent: AgentModel | undefined): boolean => assignedPlugins(byOwner, agent).has(pluginId);
  const targets = targetsOf(state).filter(({ agent }) => agent === undefined || agent.state === "approved" || keptByOwner(agent));
  const exposed = exposure(state, placed(targets.map(({ agent }) => (agent === undefined ? { kind: "controller" } : { kind: "agent", agentId: agent.agentId }))));
  return targets.map(({ target, agent }): PlaceOption => {
    const labeled = agent === undefined ? ({ kind: "controller" } as const) : labeledAgentTarget(agent);
    const byPolicy = keptByOwner(agent);
    if (!byPolicy && !release.places.includes(agent === undefined ? "controller" : "server")) return { target: labeled, state: "not_meant" };
    const { runtime } = agent ?? state.controller;
    if (runtime === undefined) return { target: labeled, state: "incompatible" };
    const requirement = failedRequirement(release, runtime, agent !== undefined);
    if (requirement !== undefined) return { target: labeled, state: "incompatible", requirement };
    const item = exposed.find((candidate) => targetKey(candidate.target) === targetKey(target));
    return { target: labeled, state: "available", ...(byPolicy && { byPolicy }), ...(item !== undefined && { exposure: item }) };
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

  const known = trusted(state, pluginId, release);
  const pinned = pin(known, pluginId, version);
  if (pinned !== "unchanged" && "outcome" in pinned) return pinned as AddOutcome;
  const base = pinned === "unchanged" ? known : pinned;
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
