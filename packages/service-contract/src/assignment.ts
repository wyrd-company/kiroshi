// Effective assignment: which installed plugins each target runs, the bindings that explain
// each one and why an assigned plugin is inactive. The access decision reads the same
// placement, so what **Assignment** shows and what a call meets always agree.
import { acceptsVersion } from "./versions.ts";
import { satisfiesRange } from "./ranges.ts";
import type { AgentModel, ControllerModel, InstalledPlugin, PairingModel, PluginRelease, TargetFacts } from "./model.ts";
import type {
  AssignmentView,
  Availability,
  BindingId,
  Identifier,
  LabeledAgentTarget,
  LabeledTarget,
  Name,
  Placement,
  PlacementReason,
  ReadinessReason,
  Requirement,
  ResolvedTarget,
  Runtime,
  Selector,
  Store,
  TargetAssignment,
} from "./schema.generated.ts";

/** The ID of the binding of `policy` to `selector`. */
export function bindingId(policy: Name, selector: Selector): BindingId {
  switch (selector.kind) {
    case "everywhere":
      return `${policy}:everywhere`;
    case "controller":
      return `${policy}:controller`;
    case "agent":
      return `${policy}:agent:${selector.agentId}`;
    case "tag":
      return `${policy}:tag:${selector.tag}`;
  }
}

/** Whether a binding ID is `<policy>:everywhere`. A tag or an Agent can be named `everywhere` too. */
export function isEverywhereBinding(id: BindingId): boolean {
  return /^[^:]+:everywhere$/u.test(id);
}

/** `controller`, or the Agent's ID: the key the Controller files a target's records under. */
export function targetKey(target: ResolvedTarget | LabeledTarget): string {
  return target.kind === "controller" ? "controller" : target.agentId;
}

export function agentTarget(agent: AgentModel): ResolvedTarget {
  return { kind: "agent", agentId: agent.agentId, environmentId: agent.server.environmentId };
}

/** An Agent target annotated with its human-readable Agent or server label, for display and UI views. */
export function labeledAgentTarget(agent: AgentModel): LabeledAgentTarget {
  const label = agent.name?.trim() || agent.server.label?.trim();
  return {
    kind: "agent",
    agentId: agent.agentId,
    environmentId: agent.server.environmentId,
    ...(label ? { label } : {}),
  };
}

/** Every target bindings can assign to: the Controller, then each Agent that is not revoked. */
export function targetsOf(state: ControllerModel): readonly { readonly target: ResolvedTarget; readonly agent?: AgentModel }[] {
  return [{ target: { kind: "controller" } }, ...state.agents.filter((agent) => agent.state !== "revoked").map((agent) => ({ target: agentTarget(agent), agent }))];
}

function applies(selector: Selector, agent: AgentModel | undefined): boolean {
  switch (selector.kind) {
    case "everywhere":
      return agent === undefined || agent.state === "approved";
    case "controller":
      return agent === undefined;
    case "agent":
      return agent?.agentId === selector.agentId;
    case "tag":
      return agent?.tags.includes(selector.tag) ?? false;
  }
}

/** Whether an owner confirmed a plugin on a target. */
function placeConfirmed(state: ControllerModel, key: string, pluginId: string): boolean {
  return state.confirmedPlaces?.[key]?.includes(pluginId) ?? false;
}

/** Whether a target's last reported runtime meets every requirement of a release. */
export function meetsRequirements(release: PluginRelease, runtime: Runtime | undefined, isAgent: boolean): boolean {
  return runtime !== undefined && failedRequirement(release, runtime, isAgent) === undefined;
}

/**
 * Whether an `everywhere` binding assigns a plugin to a target: the target is of a kind the plugin
 * is meant to run on, and meets its requirements now or did when an owner confirmed it there.
 */
function runsAnywhere(state: ControllerModel, pluginId: string, agent: AgentModel | undefined): boolean {
  const plugin = state.plugins.find((candidate) => candidate.pluginId === pluginId);
  if (plugin === undefined) return false;
  const release = pinnedRelease(plugin);
  if (!release.places.includes(agent === undefined ? "controller" : "server")) return false;
  return meetsRequirements(release, facts(state, agent).runtime, agent !== undefined) || placeConfirmed(state, agent?.agentId ?? "controller", pluginId);
}

/** Each plugin assigned to the target, with the IDs of every binding that assigns it, in binding order. */
export function assignedPlugins(state: ControllerModel, agent: AgentModel | undefined): ReadonlyMap<string, readonly BindingId[]> {
  const assigned = new Map<string, BindingId[]>();
  for (const binding of state.bindings) {
    if (!applies(binding.selector, agent)) continue;
    const policy = state.policies.find((candidate) => candidate.name === binding.policy);
    for (const pluginId of policy?.plugins ?? []) {
      if (binding.selector.kind === "everywhere" && !runsAnywhere(state, pluginId, agent)) continue;
      const ids = assigned.get(pluginId) ?? [];
      if (!ids.includes(binding.id)) ids.push(binding.id);
      assigned.set(pluginId, ids);
    }
  }
  return assigned;
}

export function pinnedRelease(plugin: InstalledPlugin): PluginRelease {
  const release = plugin.releases.find((candidate) => candidate.version === plugin.version);
  if (release === undefined) throw new Error(`${plugin.pluginId} has no release for its pin ${plugin.version}`);
  return release;
}

function platformList(allowed: readonly string[] | undefined, actual: string): boolean {
  if (allowed === undefined || allowed.length === 0) return true;
  const excluded = allowed.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1));
  const included = allowed.filter((entry) => !entry.startsWith("!"));
  return !excluded.includes(actual) && (included.length === 0 || included.includes(actual));
}

/**
 * The first runtime requirement of a release the target fails, in the order host API, backend
 * contract, Node.js, `os`, `cpu`, capabilities; or undefined when it meets them all. A release
 * without a backend runs no code on the target, so only its host API range counts.
 */
export function failedRequirement(release: PluginRelease, runtime: Runtime, isAgent: boolean): Requirement | undefined {
  const { requirements } = release;
  if (!satisfiesRange(runtime.hostApi, requirements.hostApi)) return { kind: "host-api", required: requirements.hostApi, actual: runtime.hostApi };
  if (release.runtime === null) return undefined;
  if (!runtime.backendContracts.some((version) => acceptsVersion(version, requirements.backendContract))) {
    return { kind: "backend-contract", required: requirements.backendContract, actual: runtime.backendContracts.join(", ") };
  }
  if (requirements.node !== undefined && !satisfiesRange(runtime.node, requirements.node)) return { kind: "node", required: requirements.node, actual: runtime.node };
  if (!platformList(requirements.os, runtime.platform)) return { kind: "os", required: (requirements.os ?? []).join(", "), actual: runtime.platform };
  if (!platformList(requirements.cpu, runtime.arch)) return { kind: "cpu", required: (requirements.cpu ?? []).join(", "), actual: runtime.arch };
  for (const capability of requirements.requires ?? []) {
    if (capability === "server-host" && !isAgent) return { kind: "capability", required: capability, actual: "controller" };
  }
  return undefined;
}

/** Whether a target's current reach is within what an owner confirmed for it. A target's own role's store needs no confirmation. */
export function reachConfirmed(state: ControllerModel, target: ResolvedTarget, reach: readonly Store[]): boolean {
  const own: Store = target.kind === "controller" ? "controller" : "agent";
  const confirmed = state.confirmedReach[targetKey(target)] ?? [];
  return reach.every((store) => store === own || confirmed.includes(store));
}

/** Whether an owner runs a plugin everywhere it can, which brings it to a target. */
export function runsEverywhere(state: ControllerModel, agent: AgentModel | undefined, pluginId: string): boolean {
  return assignedPlugins(state, agent).get(pluginId)?.some(isEverywhereBinding) ?? false;
}

/**
 * Whether a plugin that a target can run waits for an owner's `placement.confirm`, because an owner
 * named the target before it met the plugin's requirements. Whoever runs a plugin everywhere it can
 * has agreed to each target that meets them later. A plugin without a backend runs no code to confirm.
 */
export function awaitsPlacement(state: ControllerModel, release: PluginRelease, target: ResolvedTarget, pluginId: string): boolean {
  if (release.runtime === null || state.confirmedPlaces === undefined || placeConfirmed(state, targetKey(target), pluginId)) return false;
  return !runsEverywhere(state, target.kind === "controller" ? undefined : state.agents.find(({ agentId }) => agentId === target.agentId), pluginId);
}

/** Why an Agent is not ready, or undefined when it is. */
export function agentReadiness(agent: AgentModel): ReadinessReason | undefined {
  if (agent.state === "pending") return "agent_pending";
  if (agent.state === "revoked") return "agent_revoked";
  if (!agent.connected) return "agent_disconnected";
  if (!agent.reconciled) return "reconciling";
  switch (agent.serverState) {
    case "confirmed":
      return undefined;
    case "unavailable":
      return "server_unavailable";
    case "unconfirmed":
      return "server_unconfirmed";
    case "changed":
      return "server_changed";
  }
}

function facts(state: ControllerModel, agent: AgentModel | undefined): TargetFacts {
  return agent ?? state.controller;
}

export type PlacementStatus =
  | { readonly status: "active" }
  | { readonly status: "inactive"; readonly reason: PlacementReason; readonly requirement?: Requirement };

/**
 * The status of an assigned plugin on a target, checked in the order the access decision
 * checks a target: compatibility, confirmed place and reach, the Agent's readiness, then whether
 * the target reports the pinned version active. A target reports nothing for a plugin without a
 * backend, which is active unless its trust is revoked.
 */
export function placementStatus(state: ControllerModel, plugin: InstalledPlugin, target: ResolvedTarget, agent: AgentModel | undefined): PlacementStatus {
  const release = pinnedRelease(plugin);
  const { runtime, reach, active } = facts(state, agent);
  if (runtime !== undefined) {
    const requirement = failedRequirement(release, runtime, agent !== undefined);
    if (requirement !== undefined) return { status: "inactive", reason: "incompatible", requirement };
  }
  if (awaitsPlacement(state, release, target, plugin.pluginId)) return { status: "inactive", reason: "exposure_unconfirmed" };
  if (release.runtime === "javascript" && !reachConfirmed(state, target, reach)) return { status: "inactive", reason: "exposure_unconfirmed" };
  if (agent !== undefined) {
    const readiness = agentReadiness(agent);
    if (readiness === "agent_revoked") throw new Error(`a revoked Agent is not a target: ${agent.agentId}`);
    if (readiness !== undefined) return { status: "inactive", reason: readiness };
  }
  if (release.revoked || (release.runtime !== null && !active.some((entry) => entry.pluginId === plugin.pluginId && entry.version === plugin.version))) return { status: "inactive", reason: "reconciling" };
  return { status: "active" };
}

/** The effective assignment of every target at the current revision. */
export function computeAssignment(state: ControllerModel): AssignmentView {
  const targets: TargetAssignment[] = targetsOf(state).map(({ target, agent }) => {
    const plugins: Placement[] = [];
    for (const [pluginId, bindings] of assignedPlugins(state, agent)) {
      const plugin = state.plugins.find((candidate) => candidate.pluginId === pluginId);
      if (plugin === undefined) throw new Error(`policy names a plugin that is not installed: ${pluginId}`);
      const status = placementStatus(state, plugin, target, agent);
      plugins.push(
        status.status === "active"
          ? { pluginId, version: plugin.version, status: "active", bindings }
          : { pluginId, version: plugin.version, status: "inactive", reason: status.reason, ...(status.requirement && { requirement: status.requirement }), bindings },
      );
    }
    return { target, plugins };
  });
  return { revision: state.revision, targets };
}

/** The Agents whose servers a user has paired through them. */
function pairedAgents(state: ControllerModel, pairings: readonly PairingModel[]): readonly Name[] {
  return state.agents.filter((agent) => pairings.some((pairing) => pairing.holder === agent.agentId && pairing.environmentId === agent.server.environmentId)).map((agent) => agent.agentId);
}

/** Attaches each Agent's display label to targets returned by user-facing assignment and availability views. */
function withTargetLabels(state: ControllerModel, view: AssignmentView): AssignmentView {
  const byId = new Map(state.agents.map((agent) => [agent.agentId, agent]));
  return {
    revision: view.revision,
    targets: view.targets.map((entry) => {
      if (entry.target.kind === "controller") return entry;
      const agent = byId.get(entry.target.agentId);
      return agent ? { target: labeledAgentTarget(agent), plugins: entry.plugins } : entry;
    }),
  };
}

/** What a user may see of the assignment: every target for a service owner; otherwise the Controller and the Agents whose servers they have paired. */
export function visibleAssignment(state: ControllerModel, userId: Identifier, pairings: readonly PairingModel[]): AssignmentView {
  const view = withTargetLabels(state, computeAssignment(state));
  if (state.owners.includes(userId)) return view;
  const agents = pairedAgents(state, pairings);
  return { revision: view.revision, targets: view.targets.filter(({ target }) => target.kind === "controller" || agents.includes(target.agentId)) };
}

/** Where each plugin enabled for a user is active and usable by them: the Controller, and Agents whose servers they have paired through those Agents. */
export function availability(state: ControllerModel, enabled: readonly string[], pairings: readonly PairingModel[]): Availability {
  const agents = pairedAgents(state, pairings);
  const view = withTargetLabels(state, computeAssignment(state));
  return {
    revision: state.revision,
    plugins: enabled.map((pluginId) => ({
      pluginId,
      targets: view.targets
        .filter(({ target, plugins }) => (target.kind === "controller" || agents.includes(target.agentId)) && plugins.some((placement) => placement.pluginId === pluginId && placement.status === "active"))
        .map(({ target }) => target),
    })),
  };
}
