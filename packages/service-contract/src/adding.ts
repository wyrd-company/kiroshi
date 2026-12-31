// Adding a published plugin, and updating one, in one request: where a plugin can run and what its
// code can reach there, and the one change that pins it and places it. The Controller also trusts the
// package, checks it as any upgrade (`checkPinCompatibility`), publishes a team base revision with
// who uses an added plugin or with what an update corrects. Adding or updating accepts its uses.
import { assignedPlugins, failedRequirement, labeledAgentTarget, targetKey, targetsOf } from "./assignment.ts";
import { blockedTargets, denyUnlessOwner, exposure, leavesTargets, pin, place, refusal, repinned, sameExposure, trusted, withConfirmed } from "./changes.ts";
import type { ChangeActor, ChangeOutcome } from "./changes.ts";
import { comparePackageVersions } from "./ranges.ts";
import type { AgentModel, ControllerModel, PluginRelease } from "./model.ts";
import type { ApiError, BlockedTarget, PlaceOption, Places, PluginAddRequest, PluginAddResult, PluginId, PluginUpdateRequest, Revision, UpdateOffer } from "./schema.generated.ts";
import type { ConfigurationConflict } from "./configuration.ts";

/**
 * Whether a release, staged or installed, can run on the Controller and each approved Agent, and
 * what running it there newly exposes. `exposure` compares the records before and after, as
 * `addPlugin` does, so what a caller reads here is what it confirms there. An Agent that waits for
 * approval is no choice, and is listed only when an owner's own policy places the plugin on it.
 */
export function placeOptions(state: ControllerModel, pluginId: PluginId, release: PluginRelease): readonly PlaceOption[] {
  const pinned = repinned(state, pluginId, release);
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
 * The records with a changed pin and placement as one revision, once nothing changed since the owner
 * read them. What the change exposes is compared before the assignment revision, so an owner whose
 * list is out of date receives the current one.
 */
function commit(state: ControllerModel, after: ControllerModel, request: PluginAddRequest | PluginUpdateRequest, context: Pick<AddContext, "baseRevision">, change: Pick<PluginAddResult, "pluginId" | "version" | "baseRevision">): AddOutcome {
  const fail = (error: ApiError): AddOutcome => ({ outcome: "error", error });
  if (request.expectedBaseRevision !== context.baseRevision) return fail(refusal("revision_conflict", ["team-base"], "The team settings changed since you opened this plugin. Review it again."));
  const current = exposure(state, after);
  if (!sameExposure(request.confirm, current)) return fail(refusal("exposure_unconfirmed", [change.pluginId], "What this plugin's code can reach changed since you opened it. Review it again.", { exposure: current, revision: state.revision }));
  if (request.expectedRevision !== state.revision) return fail(refusal("revision_conflict", ["assignment"], "Where plugins run changed since you opened this plugin. Review it again."));
  const revision = state.revision + 1;
  return { outcome: "result", result: { requestId: request.requestId, ...change, revision }, state: withConfirmed(state, { ...after, revision }, current) };
}

/** Pins and places a staged plugin as one revision, or answers why not. */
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
  return commit(state, placed === "unchanged" ? base : placed, request, context, { pluginId, version, baseRevision: context.baseRevision + 1 });
}

/** The records with a staged release trusted and the plugin placed as an update asks, before the pin moves. */
function placedAt(state: ControllerModel, pluginId: PluginId, release: PluginRelease, places: Places | undefined): ControllerModel | ChangeOutcome {
  const known = trusted(state, pluginId, release);
  const placed = places === undefined ? "unchanged" : place(known, pluginId, places);
  return placed === "unchanged" ? known : placed;
}

/**
 * What an update does to where a plugin runs unless its owner chooses otherwise, from the records
 * that the update itself would leave: the `places` to send when it has to leave a target, each target
 * it starts on, and what to confirm. A plugin that runs everywhere goes on doing so while the release
 * is only meant for fewer kinds of target. Once a target cannot run it, the places that remain are named.
 */
export function updateOffer(state: ControllerModel, pluginId: PluginId, release: PluginRelease): UpdateOffer {
  const blocked = blockedTargets(state, pluginId, release);
  const left = new Set(blocked.map(({ target }) => targetKey(target)));
  const policy = state.policies.find(({ managedFor }) => managedFor === pluginId)?.name;
  const managed = state.bindings.filter((binding) => binding.policy === policy);
  const everywhere = managed.some(({ selector }) => selector.kind === "everywhere");
  const remaining = (): Places => {
    // A group still follows changes in membership unless one of its servers has to leave.
    // Keep explicit places even when they are also in a group.
    const groups = managed.flatMap(({ selector }) => selector.kind === "tag" && release.places.includes("server") &&
      !state.agents.some((agent) => left.has(agent.agentId) && agent.tags.includes(selector.tag)) ? [selector] : []);
    const individual = targetsOf(state).filter(({ target, agent }) => {
      if (left.has(targetKey(target))) return false;
      const assigned = assignedPlugins(state, agent).get(pluginId);
      const covered = agent && groups.some(({ tag }) => agent.tags.includes(tag));
      return managed.some(({ id, selector }) => assigned?.includes(id) && (selector.kind !== "tag" || !covered));
    });
    return [...groups, ...individual.map(({ agent }) => agent === undefined ? { kind: "controller" } as const : { kind: "agent", agentId: agent.agentId } as const)];
  };
  const places = blocked.length === 0 ? undefined : everywhere && blocked.every(({ reason }) => reason === "not_meant") ? "everywhere" : remaining();
  const base = placedAt(state, pluginId, release, places);
  if ("outcome" in base) throw new Error(`the places that remain for ${pluginId} name an unknown Agent`);
  const after = repinned(base, pluginId, release);
  const adds = targetsOf(state).filter(({ agent }) => assignedPlugins(after, agent).has(pluginId) && !assignedPlugins(state, agent).has(pluginId)).map(({ agent }) => (agent === undefined ? ({ kind: "controller" } as const) : labeledAgentTarget(agent)));
  return { ...(places !== undefined && { places }), adds, confirm: exposure(state, after) };
}

export interface UpdateContext extends AddContext {
  /** What the new version does not accept of the team settings as the request leaves them. */
  readonly conflicts?: readonly ConfigurationConflict[];
}

/**
 * Pins a staged newer version of an installed plugin, and runs it from now on where the request
 * says, as one revision, or answers why not and leaves the installed version running.
 */
export function updatePlugin(state: ControllerModel, actor: ChangeActor, request: PluginUpdateRequest, context: UpdateContext): AddOutcome {
  const fail = (error: ApiError): AddOutcome => ({ outcome: "error", error });
  const denied = denyUnlessOwner(state.owners, actor);
  if (denied !== undefined) return fail(denied);
  if (context.earlier !== undefined) return { outcome: "result", result: context.earlier, state };
  if (context.staged === undefined) return fail(refusal("unknown_version", [request.stagedId], "No such staged package. Open the update again."));
  const { pluginId, release } = context.staged;
  const { version } = release;
  const installed = state.plugins.find((plugin) => plugin.pluginId === pluginId);
  if (installed === undefined) return fail(refusal("unknown_plugin", [pluginId], "This plugin is not installed any more."));
  if (comparePackageVersions(version, installed.version) <= 0) return fail(refusal("incompatible_upgrade", [`${pluginId}@${installed.version}`], `Version ${version} is not newer than the installed version ${installed.version}, which stays.`));

  // The plugin first leaves the targets the owner gives up, and the version is checked against the rest.
  const base = placedAt(state, pluginId, release, request.places);
  if ("outcome" in base) return base as AddOutcome;
  const blocked = blockedTargets(base, pluginId, release);
  const names = (reason: BlockedTarget["reason"]): readonly string[] => blocked.filter((entry) => entry.reason === reason).map(({ target }) => targetKey(target));
  if (names("runtime_unknown").length > 0) return fail(refusal("runtime_unknown", names("runtime_unknown"), "These Agents have never reported a runtime, so the update cannot be checked."));
  if (names("incompatible").length > 0) return fail(refusal("incompatible_upgrade", names("incompatible"), "The new version cannot run on these targets. The installed version stays."));
  // Without a choice of places the plugin runs where it did, and this version would leave some of them. No choice takes it off a target where an owner's own policy keeps it.
  const left = blocked.filter(({ policies }) => request.places === undefined || policies.length > 0);
  if (left.length > 0) return fail(leavesTargets(left));
  if (context.conflicts !== undefined && context.conflicts.length > 0) {
    return fail(refusal("incompatible_upgrade", [pluginId], "The new version does not accept some of the team settings. Correct them with the update.", { conflicts: context.conflicts }));
  }
  return commit(state, repinned(base, pluginId, release), request, context, { pluginId, version, baseRevision: context.baseRevision + (request.base === undefined ? 0 : 1) });
}
