// Changes to placement: policies, bindings, Agent tags, pins, plugin removal, Agent approval
// and revocation, and confirmation of a target's reach. Only a service owner makes them. Each
// applied change is one new revision. A change that would place a backend where it does not
// run at the current revision commits only once the owner confirms the exposure the Controller
// lists for it, and a change that would leave a working target broken or an explanation
// dangling is refused with the names involved.
import { assignedPlugins, bindingId, computeAssignment, failedRequirement, targetKey, targetsOf } from "./assignment.ts";
import { comparePackageVersions } from "./ranges.ts";
import type { AgentModel, ControllerModel, InstalledPlugin } from "./model.ts";
import type { ApiError, AssignmentChange, CallerKind, ChangeRequest, ChangeResult, ExposureItem, Identifier, Placement, Reach, RefusalReason, RefusedError, ResolvedTarget, Store } from "./schema.generated.ts";

export type ChangeOutcome =
  | { readonly outcome: "result"; readonly result: ChangeResult; readonly state: ControllerModel }
  | { readonly outcome: "error"; readonly error: ApiError };

const refusal = (reason: RefusalReason, names: readonly string[], message: string): RefusedError => ({ code: "refused", message, reason, names });
const refuse = (...parts: Parameters<typeof refusal>): ChangeOutcome => ({ outcome: "error", error: refusal(...parts) });

/** What a plugin's backend can reach on a target, as the confirmation states it. */
export function reachOf(runtime: "javascript" | "wasm", reach: readonly Store[]): Reach {
  return runtime === "wasm" ? { kind: "host-operations" } : { kind: "account", stores: [...reach] };
}

function factsReach(state: ControllerModel, target: ResolvedTarget): readonly Store[] {
  if (target.kind === "controller") return state.controller.reach;
  return state.agents.find((agent) => agent.agentId === target.agentId)?.reach ?? ["agent"];
}

/** A placement whose backend can run on its target once the target is ready: every one except an incompatible one. */
const runnable = (placement: Placement): boolean => placement.status === "active" || placement.reason !== "incompatible";

/**
 * Every plugin and target a change newly places: runnable there after it and not before, or
 * runnable there with a new pinned version. A withdrawal places nothing and needs no confirmation.
 */
export function exposure(before: ControllerModel, after: ControllerModel): readonly ExposureItem[] {
  const items: ExposureItem[] = [];
  // A target is keyed with its server, so plugins an Agent runs for a newly approved server are listed again.
  const place = (target: ResolvedTarget): string => (target.kind === "controller" ? "controller" : `${target.agentId}@${target.environmentId}`);
  const old = new Map(computeAssignment(before).targets.map((entry) => [place(entry.target), entry.plugins.filter(runnable)]));
  for (const entry of computeAssignment(after).targets) {
    const previous = old.get(place(entry.target)) ?? [];
    for (const placement of entry.plugins.filter(runnable)) {
      if (previous.some((was) => was.pluginId === placement.pluginId && was.version === placement.version)) continue;
      const plugin = after.plugins.find((candidate) => candidate.pluginId === placement.pluginId)!;
      const runtime = plugin.releases.find((release) => release.version === plugin.version)!.runtime;
      items.push({ pluginId: placement.pluginId, version: placement.version, target: entry.target, runtime, reach: reachOf(runtime, factsReach(after, entry.target)) });
    }
  }
  return items;
}

const sameExposure = (a: readonly ExposureItem[], b: readonly ExposureItem[]): boolean => JSON.stringify(a) === JSON.stringify(b);

function agentOf(state: ControllerModel, agentId: string): AgentModel | undefined {
  return state.agents.find((agent) => agent.agentId === agentId);
}

function withAgent(state: ControllerModel, agentId: string, change: (agent: AgentModel) => AgentModel): ControllerModel {
  return { ...state, agents: state.agents.map((agent) => (agent.agentId === agentId ? change(agent) : agent)) };
}

/** The changed records, a refusal, or `unchanged`. Confirmation and numbering happen in `applyChange`. */
function edit(state: ControllerModel, change: AssignmentChange): ControllerModel | ChangeOutcome | "unchanged" {
  switch (change.kind) {
    case "policy.put": {
      const missing = change.plugins.filter((pluginId) => !state.plugins.some((plugin) => plugin.pluginId === pluginId));
      if (missing.length > 0) return refuse("unknown_plugin", missing, "A policy can include only installed plugins.");
      const existing = state.policies.find((policy) => policy.name === change.policy);
      if (existing && JSON.stringify([...existing.plugins].sort()) === JSON.stringify([...change.plugins].sort())) return "unchanged";
      const policy = { name: change.policy, plugins: [...change.plugins] };
      return { ...state, policies: existing ? state.policies.map((candidate) => (candidate.name === change.policy ? policy : candidate)) : [...state.policies, policy] };
    }
    case "policy.delete": {
      if (!state.policies.some((policy) => policy.name === change.policy)) return refuse("unknown_policy", [change.policy], "No such policy.");
      const bound = state.bindings.filter((binding) => binding.policy === change.policy).map((binding) => binding.id);
      if (bound.length > 0) return refuse("policy_in_use", bound, "Remove the policy's bindings first.");
      return { ...state, policies: state.policies.filter((policy) => policy.name !== change.policy) };
    }
    case "binding.create": {
      if (!state.policies.some((policy) => policy.name === change.policy)) return refuse("unknown_policy", [change.policy], "No such policy.");
      if (change.selector.kind === "agent") {
        const agent = agentOf(state, change.selector.agentId);
        if (agent === undefined || agent.state === "revoked") return refuse("unknown_agent", [change.selector.agentId], "No such Agent.");
      }
      const id = bindingId(change.policy, change.selector);
      if (state.bindings.some((binding) => binding.id === id)) return "unchanged";
      return { ...state, bindings: [...state.bindings, { id, policy: change.policy, selector: change.selector }] };
    }
    case "binding.remove": {
      if (!state.bindings.some((binding) => binding.id === change.id)) return refuse("unknown_binding", [change.id], "No such binding.");
      return { ...state, bindings: state.bindings.filter((binding) => binding.id !== change.id) };
    }
    case "agent.tags": {
      const agent = agentOf(state, change.agentId);
      if (agent === undefined || agent.state === "revoked") return refuse("unknown_agent", [change.agentId], "No such Agent.");
      if (JSON.stringify([...agent.tags].sort()) === JSON.stringify([...change.tags].sort())) return "unchanged";
      return withAgent(state, change.agentId, (current) => ({ ...current, tags: [...change.tags] }));
    }
    case "plugin.pin":
      return pin(state, change.pluginId, change.version);
    case "plugin.remove": {
      if (!state.plugins.some((plugin) => plugin.pluginId === change.pluginId)) return refuse("unknown_plugin", [change.pluginId], "No such plugin.");
      const policies = state.policies.filter((policy) => policy.plugins.includes(change.pluginId)).map((policy) => policy.name);
      if (policies.length > 0) return refuse("plugin_in_policy", policies, "Remove the plugin from these policies first.");
      return { ...state, plugins: state.plugins.filter((plugin) => plugin.pluginId !== change.pluginId) };
    }
    case "agent.approve":
      return approve(state, change.agentId);
    case "agent.revoke": {
      const agent = agentOf(state, change.agentId);
      if (agent === undefined) return refuse("unknown_agent", [change.agentId], "No such Agent.");
      if (agent.state === "revoked") return "unchanged";
      return endPairingsHeldBy(withAgent(state, change.agentId, (current) => ({ ...current, state: "revoked", connected: false, reconciled: false })), change.agentId);
    }
    case "agent.identity":
      return approveIdentity(state, change.agentId, change.environmentId);
    case "reach.confirm": {
      if (change.target.kind === "agent" && agentOf(state, change.target.agentId) === undefined) return refuse("unknown_agent", [change.target.agentId], "No such Agent.");
      const key = targetKey(change.target);
      return { ...state, confirmedReach: { ...state.confirmedReach, [key]: [...change.stores] } };
    }
  }
}

/** Refuses a version older than the pinned one, before anything else is checked or any of its code is loaded. Every request that moves a pin starts here. */
export function olderVersion(pluginId: string, pinned: string, candidate: string): RefusedError | undefined {
  if (comparePackageVersions(candidate, pinned) >= 0) return undefined;
  return refusal("incompatible_upgrade", [`${pluginId}@${pinned}`], `Version ${candidate} is older than the pinned version ${pinned}, which stays. Plugins only move to newer versions.`);
}

/** Pins a newer trusted version, after checking it against every target where the plugin is assigned, connected or not. */
function pin(state: ControllerModel, pluginId: string, version: string): ControllerModel | ChangeOutcome | "unchanged" {
  const plugin = state.plugins.find((candidate) => candidate.pluginId === pluginId);
  if (plugin === undefined) return refuse("unknown_plugin", [pluginId], "No such plugin.");
  const release = plugin.releases.find((candidate) => candidate.version === version);
  if (release === undefined) return refuse("unknown_version", [`${pluginId}@${version}`], "Install and trust this version first.");
  const older = olderVersion(pluginId, plugin.version, version);
  if (older !== undefined) return { outcome: "error", error: older };
  if (plugin.version === version) return "unchanged";
  const unknown: string[] = [];
  const failing: string[] = [];
  for (const { target, agent } of targetsOf(state)) {
    if (!assignedPlugins(state, agent).has(pluginId)) continue;
    const runtime = agent === undefined ? state.controller.runtime : agent.runtime;
    if (runtime === undefined) unknown.push(targetKey(target));
    else if (failedRequirement(release, runtime, agent !== undefined) !== undefined) failing.push(targetKey(target));
  }
  if (unknown.length > 0) return refuse("runtime_unknown", unknown, "These Agents have never reported a runtime, so the upgrade cannot be checked.");
  if (failing.length > 0) return refuse("incompatible_upgrade", failing, "The new version would be incompatible with these targets. The working pin is kept.");
  const pinned: InstalledPlugin = { ...plugin, version };
  return { ...state, plugins: state.plugins.map((candidate) => (candidate.pluginId === pluginId ? pinned : candidate)) };
}

/** Approves a pending Agent. A server identity has at most one approved Agent, so approving another for it replaces that one, moving its tags and direct bindings in the same revision. */
function approve(state: ControllerModel, agentId: string): ControllerModel | ChangeOutcome | "unchanged" {
  const agent = agentOf(state, agentId);
  if (agent === undefined) return refuse("unknown_agent", [agentId], "No such Agent.");
  if (agent.state !== "pending") return refuse("agent_not_pending", [agentId], "Only a pending Agent can be approved.");
  const previous = state.agents.find((candidate) => candidate.state === "approved" && candidate.server.environmentId === agent.server.environmentId);
  let next: ControllerModel = withAgent(state, agentId, (current) => ({ ...current, state: "approved", tags: previous ? [...new Set([...current.tags, ...previous.tags])] : current.tags }));
  if (previous !== undefined) {
    next = endPairingsHeldBy(withAgent(next, previous.agentId, (current) => ({ ...current, state: "revoked", tags: [], connected: false, reconciled: false })), previous.agentId);
    next = {
      ...next,
      bindings: next.bindings.map((binding) =>
        binding.selector.kind === "agent" && binding.selector.agentId === previous.agentId
          ? { id: bindingId(binding.policy, { kind: "agent", agentId }), policy: binding.policy, selector: { kind: "agent", agentId } }
          : binding,
      ),
    };
  }
  return next;
}

/**
 * Ends every pairing an Agent holds and records each one's stock session as
 * `deletion_unconfirmed` until the holder acknowledges deleting it, which a revoked, replaced or
 * re-identified Agent does only at its next reconciliation, if ever.
 */
function endPairingsHeldBy(state: ControllerModel, agentId: string): ControllerModel {
  const ended = state.pairings.filter((pairing) => pairing.holder === agentId);
  if (ended.length === 0) return state;
  return {
    ...state,
    pairings: state.pairings.filter((pairing) => pairing.holder !== agentId),
    sessions: [...state.sessions, ...ended.map((pairing) => ({ userId: pairing.userId, environmentId: pairing.environmentId, sessionId: pairing.sessionId, state: "deletion_unconfirmed" as const }))],
  };
}

/**
 * Approves the identity an approved Agent reports after its server changed. The Agent then runs
 * its plugins for the new server, so the change lists them for confirmation; its pairings with
 * the old server end, and it is unconfirmed until a pairing through it confirms the new one.
 */
function approveIdentity(state: ControllerModel, agentId: string, environmentId: string): ControllerModel | ChangeOutcome {
  const agent = agentOf(state, agentId);
  if (agent === undefined || agent.state !== "approved") return refuse("unknown_agent", [agentId], "No such approved Agent.");
  if (agent.serverState !== "changed" || agent.observedServer?.environmentId !== environmentId) return refuse("identity_unreported", [agentId], "The Agent has not reported that server identity.");
  const holder = state.agents.find((candidate) => candidate.state === "approved" && candidate.agentId !== agentId && candidate.server.environmentId === environmentId);
  if (holder !== undefined) return refuse("identity_in_use", [holder.agentId], "Another Agent is approved for that server.");
  const observed = agent.observedServer;
  const { observedServer: _observed, ...rest } = agent;
  return endPairingsHeldBy({ ...state, agents: state.agents.map((candidate) => (candidate.agentId === agentId ? { ...rest, server: observed, serverState: "unconfirmed" } : candidate)) }, agentId);
}

export interface ChangeActor {
  readonly userId: Identifier;
  /** How the actor authenticated. A thread session changes nothing, whoever its user is. */
  readonly kind?: CallerKind;
}

/** Applies a change for an actor, or answers why it does not apply yet. */
export function applyChange(state: ControllerModel, actor: ChangeActor, request: ChangeRequest): ChangeOutcome {
  if (actor.kind === "thread-session") return { outcome: "error", error: { code: "denied", message: "A thread session reaches only its approved tools and its own thread's events.", reason: "outside_session_scope" } };
  if (!state.owners.includes(actor.userId)) return { outcome: "error", error: { code: "denied", message: "Only a service owner can change placement.", reason: "not_owner" } };
  const edited = edit(state, request.change);
  if (edited === "unchanged") return { outcome: "result", result: { outcome: "unchanged", revision: state.revision }, state };
  if ("outcome" in edited) return edited;
  const placed = exposure(state, edited);
  if (placed.length > 0 && request.confirm === undefined) return { outcome: "result", result: { outcome: "confirmation_required", revision: state.revision, exposure: placed }, state };
  if (request.confirm !== undefined && !sameExposure(request.confirm, placed)) {
    return refuse("stale_confirmation", [], "What this change exposes differs from what was confirmed. Review it again.");
  }
  const revision = state.revision + 1;
  return { outcome: "result", result: { outcome: "applied", revision }, state: { ...edited, revision } };
}
