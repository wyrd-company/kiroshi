// Changes to placement: policies, bindings, Agent tags, pins, where a plugin runs, plugin removal,
// Agent approval and revocation, and confirmation of a place or a target's reach. Only a service
// owner makes them. Each applied change is one new revision. A change that would place a backend
// where it does not run at the current revision commits only once the owner confirms the exposure
// the Controller lists for it, and a change that would leave a working target broken or an
// explanation dangling is refused with the names involved.
import { assignedPlugins, awaitsPlacement, bindingId, computeAssignment, failedRequirement, isEverywhereBinding, labeledAgentTarget, meetsRequirements, pinnedRelease, reachConfirmed, targetKey, targetsOf } from "./assignment.ts";
import { comparePackageVersions } from "./ranges.ts";
import { acceptsVersion, API_VERSION } from "./versions.ts";
import type { AgentModel, ControllerModel, InstalledPlugin, PluginRelease } from "./model.ts";
import type { ApiError, AssignmentChange, BlockedTarget, CallerKind, ChangeRequest, ChangeResult, DeniedError, ExposureItem, Identifier, Places, Placement, PlacementConfirm, PluginId, Reach, RefusalReason, RefusedError, ResolvedTarget, Selector, Store } from "./schema.generated.ts";

export type ChangeOutcome =
  | { readonly outcome: "result"; readonly result: ChangeResult; readonly state: ControllerModel }
  | { readonly outcome: "error"; readonly error: ApiError };

export const refusal = (reason: RefusalReason, names: readonly string[], message: string, current: Pick<RefusedError, "exposure" | "revision" | "conflicts"> = {}): RefusedError => ({ code: "refused", message, reason, names, ...current });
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

/** What running a release on a target exposes, or undefined for a plugin without a backend. */
export function exposureItem(state: ControllerModel, pluginId: string, release: PluginRelease, target: ResolvedTarget): ExposureItem | undefined {
  if (release.runtime === null) return undefined;
  return { pluginId, version: release.version, target, runtime: release.runtime, reach: reachOf(release.runtime, factsReach(state, target)) };
}

/**
 * Every plugin and target a change newly places: runnable there after it and not before, or
 * runnable there with a new pinned version or another kind of backend. A withdrawal places nothing
 * and needs no confirmation.
 */
export function exposure(before: ControllerModel, after: ControllerModel): readonly ExposureItem[] {
  const items: ExposureItem[] = [];
  // A target is keyed with its server, so plugins an Agent runs for a newly approved server are listed again.
  const place = (target: ResolvedTarget): string => (target.kind === "controller" ? "controller" : `${target.agentId}@${target.environmentId}`);
  const pinned = (state: ControllerModel, pluginId: string): PluginRelease => pinnedRelease(state.plugins.find((candidate) => candidate.pluginId === pluginId)!);
  const old = new Map(computeAssignment(before).targets.map((entry) => [place(entry.target), entry.plugins.filter(runnable)]));
  for (const entry of computeAssignment(after).targets) {
    const previous = old.get(place(entry.target)) ?? [];
    for (const placement of entry.plugins.filter(runnable)) {
      const { pluginId, version } = placement;
      const release = pinned(after, pluginId);
      if (previous.some((was) => was.pluginId === pluginId && was.version === version && pinned(before, pluginId).runtime === release.runtime)) continue;
      const item = exposureItem(after, pluginId, release, entry.target);
      if (item !== undefined) items.push(item);
    }
  }
  return items;
}

export const sameExposure = (a: readonly ExposureItem[], b: readonly ExposureItem[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The records after an applied change, with what an owner has confirmed. Places are those
 * confirmed before that still hold their plugin, and those the owner was shown with this change.
 * What was shown also confirms a target's reach, when it names every JavaScript plugin confirmed
 * there: a plugin that a change of roles holds stays held, and keeps the shown ones with it.
 */
export function withConfirmed(before: ControllerModel, after: ControllerModel, shown: readonly Pick<ExposureItem, "pluginId" | "target" | "reach">[]): ControllerModel {
  const kept = after.confirmedPlaces ?? Object.fromEntries(computeAssignment(before).targets.map(({ target, plugins }) => [targetKey(target), plugins.filter(runnable).map(({ pluginId }) => pluginId)]));
  const confirmedPlaces: Record<string, readonly string[]> = {};
  const confirmedReach: Record<string, readonly Store[]> = { ...after.confirmedReach };
  const runsJavaScript = (pluginId: string): boolean => after.plugins.some((plugin) => plugin.pluginId === pluginId && pinnedRelease(plugin).runtime === "javascript");
  for (const { target, agent } of targetsOf(after)) {
    const key = targetKey(target);
    const here = new Map(shown.filter((item) => targetKey(item.target) === key).map(({ pluginId, reach }) => [pluginId, reach]));
    const confirmed = [...assignedPlugins(after, agent).keys()].filter((pluginId) => (kept[key] ?? []).includes(pluginId) || here.has(pluginId));
    confirmedPlaces[key] = confirmed;
    for (const reach of here.values()) {
      if (reach.kind === "account" && !reachConfirmed(after, target, reach.stores) && confirmed.every((pluginId) => here.has(pluginId) || !runsJavaScript(pluginId))) confirmedReach[key] = reach.stores;
    }
  }
  return { ...after, confirmedPlaces, confirmedReach };
}

function agentOf(state: ControllerModel, agentId: string): AgentModel | undefined {
  return state.agents.find((agent) => agent.agentId === agentId);
}

function withAgent(state: ControllerModel, agentId: string, change: (agent: AgentModel) => AgentModel): ControllerModel {
  return { ...state, agents: state.agents.map((agent) => (agent.agentId === agentId ? change(agent) : agent)) };
}

/** Refuses a change to a policy the Controller manages. `managed_policy` came with API 1.2, so an earlier caller gets its fallback. */
function managedPolicy(state: ControllerModel, name: string, apiVersion: string): ChangeOutcome | undefined {
  if (state.policies.find((policy) => policy.name === name)?.managedFor === undefined) return undefined;
  return refuse(acceptsVersion(apiVersion, "1.2") ? "managed_policy" : "policy_in_use", [name], "The Controller manages this policy. Change where its plugin runs instead.");
}

/** Refuses a change to a policy with an `everywhere` binding from a caller of an API version that never shows it one. */
function unseenBinding(state: ControllerModel, name: string, apiVersion: string): ChangeOutcome | undefined {
  if (acceptsVersion(apiVersion, "1.2") || !state.bindings.some((binding) => binding.policy === name && binding.selector.kind === "everywhere")) return undefined;
  return refuse("policy_in_use", [name], "This policy applies everywhere, which this client cannot show. Change it on the Controller's page.");
}

/** Whether an API version defines a change with everything it names. */
export function definesChange(apiVersion: string, change: AssignmentChange): boolean {
  if (acceptsVersion(apiVersion, "1.2")) return true;
  if (change.kind === "binding.create") return change.selector.kind !== "everywhere";
  if (change.kind === "binding.remove") return !isEverywhereBinding(change.id);
  return change.kind !== "plugin.place" && change.kind !== "placement.confirm";
}

/** The changed records, a refusal, or `unchanged`. Confirmation and numbering happen in `applyChange`. */
function edit(state: ControllerModel, change: AssignmentChange, apiVersion: string): ControllerModel | ChangeOutcome | "unchanged" {
  switch (change.kind) {
    case "policy.put": {
      const locked = managedPolicy(state, change.policy, apiVersion) ?? unseenBinding(state, change.policy, apiVersion);
      if (locked !== undefined) return locked;
      const missing = change.plugins.filter((pluginId) => !state.plugins.some((plugin) => plugin.pluginId === pluginId));
      if (missing.length > 0) return refuse("unknown_plugin", missing, "A policy can include only installed plugins.");
      const existing = state.policies.find((policy) => policy.name === change.policy);
      if (existing && JSON.stringify([...existing.plugins].sort()) === JSON.stringify([...change.plugins].sort())) return "unchanged";
      const policy = { name: change.policy, plugins: [...change.plugins] };
      return { ...state, policies: existing ? state.policies.map((candidate) => (candidate.name === change.policy ? policy : candidate)) : [...state.policies, policy] };
    }
    case "policy.delete": {
      if (!state.policies.some((policy) => policy.name === change.policy)) return refuse("unknown_policy", [change.policy], "No such policy.");
      const locked = managedPolicy(state, change.policy, apiVersion) ?? unseenBinding(state, change.policy, apiVersion);
      if (locked !== undefined) return locked;
      const bound = state.bindings.filter((binding) => binding.policy === change.policy).map((binding) => binding.id);
      if (bound.length > 0) return refuse("policy_in_use", bound, "Remove the policy's bindings first.");
      return { ...state, policies: state.policies.filter((policy) => policy.name !== change.policy) };
    }
    case "binding.create": {
      if (!state.policies.some((policy) => policy.name === change.policy)) return refuse("unknown_policy", [change.policy], "No such policy.");
      const locked = managedPolicy(state, change.policy, apiVersion);
      if (locked !== undefined) return locked;
      if (change.selector.kind === "agent") {
        const agent = agentOf(state, change.selector.agentId);
        if (agent === undefined || agent.state === "revoked") return refuse("unknown_agent", [change.selector.agentId], "No such Agent.");
      }
      const id = bindingId(change.policy, change.selector);
      if (state.bindings.some((binding) => binding.id === id)) return "unchanged";
      return { ...state, bindings: [...state.bindings, { id, policy: change.policy, selector: change.selector }] };
    }
    case "binding.remove": {
      const bound = state.bindings.find((binding) => binding.id === change.id);
      if (bound === undefined) return refuse("unknown_binding", [change.id], "No such binding.");
      const locked = managedPolicy(state, bound.policy, apiVersion);
      if (locked !== undefined) return locked;
      return { ...state, bindings: state.bindings.filter((binding) => binding.id !== change.id) };
    }
    case "agent.tags": {
      const agent = agentOf(state, change.agentId);
      if (agent === undefined || agent.state === "revoked") return refuse("unknown_agent", [change.agentId], "No such Agent.");
      if (JSON.stringify([...agent.tags].sort()) === JSON.stringify([...change.tags].sort())) return "unchanged";
      return withAgent(state, change.agentId, (current) => ({ ...current, tags: [...change.tags] }));
    }
    case "plugin.pin": {
      const pinned = pin(state, change.pluginId, change.version);
      if (pinned === "unchanged" || "outcome" in pinned) return pinned;
      const left = blockedTargets(state, change.pluginId, pinnedRelease(pinned.plugins.find(({ pluginId }) => pluginId === change.pluginId)!));
      return left.length === 0 ? pinned : { outcome: "error", error: leavesTargets(left) };
    }
    case "plugin.place":
      if (!state.plugins.some((plugin) => plugin.pluginId === change.pluginId)) return refuse("unknown_plugin", [change.pluginId], "No such plugin.");
      return place(state, change.pluginId, change.places);
    case "placement.confirm":
      return confirmPlacement(state, change);
    case "plugin.remove": {
      if (!state.plugins.some((plugin) => plugin.pluginId === change.pluginId)) return refuse("unknown_plugin", [change.pluginId], "No such plugin.");
      const policies = state.policies.filter((policy) => policy.plugins.includes(change.pluginId) && policy.managedFor !== change.pluginId).map((policy) => policy.name);
      if (policies.length > 0) return refuse("plugin_in_policy", policies, "Remove the plugin from these policies first.");
      const withdrawn = place(state, change.pluginId, []);
      return { ...(withdrawn === "unchanged" || "outcome" in withdrawn ? state : withdrawn), plugins: state.plugins.filter((plugin) => plugin.pluginId !== change.pluginId) };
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

/** Refuses a version that is not meant to run any more where the plugin runs, while nobody said where it runs from now on. Every request that moves a pin asks this. */
export const leavesTargets = (left: readonly BlockedTarget[]): RefusedError => refusal("incompatible_upgrade", left.map(({ target }) => targetKey(target)), "The new version is not meant to run on these targets, so the plugin would leave them. Change where it runs first. The installed version stays.");

/**
 * Runs a plugin in exactly the places an owner chose, through the policy the Controller manages
 * for it, which it makes when there is none and removes when no place is left.
 */
export function place(state: ControllerModel, pluginId: string, places: Places): ControllerModel | ChangeOutcome | "unchanged" {
  const selectors: readonly Selector[] = places === "everywhere" ? [{ kind: "everywhere" }] : places;
  const absent = selectors.flatMap((selector) => (selector.kind === "agent" && (agentOf(state, selector.agentId)?.state ?? "revoked") === "revoked" ? [selector.agentId] : []));
  if (absent.length > 0) return refuse("unknown_agent", absent, "No such Agent.");
  const current = state.policies.find((policy) => policy.managedFor === pluginId);
  let number = 1;
  while (state.policies.some((policy) => policy.name === `managed-${number}`)) number += 1;
  const name = current?.name ?? `managed-${number}`;
  const wanted = selectors.map((selector) => ({ id: bindingId(name, selector), policy: name, selector }));
  const kept = state.bindings.filter((binding) => binding.policy !== name || wanted.some(({ id }) => id === binding.id));
  const added = wanted.filter(({ id }) => !state.bindings.some((binding) => binding.id === id));
  if (added.length === 0 && kept.length === state.bindings.length) return "unchanged";
  let policies = state.policies;
  if (wanted.length === 0) policies = policies.filter((policy) => policy.name !== name);
  else if (current === undefined) policies = [...policies, { name, plugins: [pluginId], managedFor: pluginId }];
  return { ...state, policies, bindings: [...kept, ...added] };
}

/** The records with a release trusted beside the versions kept, and the plugin's pin as it was. */
export function trusted(state: ControllerModel, pluginId: PluginId, release: PluginRelease): ControllerModel {
  const { version } = release;
  const installed = state.plugins.find((plugin) => plugin.pluginId === pluginId);
  if (installed === undefined) return { ...state, plugins: [...state.plugins, { pluginId, version, releases: [release] }] };
  const releases = [...installed.releases.filter((kept) => kept.version !== version), release];
  return { ...state, plugins: state.plugins.map((plugin) => (plugin === installed ? { ...plugin, releases } : plugin)) };
}

/** The same with the release pinned, and nothing checked. */
export function repinned(state: ControllerModel, pluginId: PluginId, release: PluginRelease): ControllerModel {
  const known = trusted(state, pluginId, release);
  return { ...known, plugins: known.plugins.map((plugin) => (plugin.pluginId === pluginId ? { ...plugin, version: release.version } : plugin)) };
}

/**
 * Each target where an installed plugin runs and a newer release would not, with the owner's own
 * policies that keep it there. Whether the release is still meant for the kind of target is asked
 * first, because one that is not leaves an `everywhere` binding by itself, whatever the target can
 * run. A policy that names the target, or a tag of it, would keep it there. Every request that moves
 * a pin has to give up each of these targets, or it is refused.
 */
export function blockedTargets(state: ControllerModel, pluginId: PluginId, release: PluginRelease): readonly BlockedTarget[] {
  return targetsOf(state).flatMap(({ agent }): readonly BlockedTarget[] => {
    const assigning = assignedPlugins(state, agent).get(pluginId);
    if (assigning === undefined) return [];
    const kind = agent === undefined ? "controller" : "server";
    const { places } = pinnedRelease(state.plugins.find((plugin) => plugin.pluginId === pluginId)!);
    const leaves = places.includes(kind) && !release.places.includes(kind);
    const { runtime } = agent ?? state.controller;
    const requirement = runtime === undefined ? undefined : failedRequirement(release, runtime, agent !== undefined);
    if (!leaves && runtime !== undefined && requirement === undefined) return [];
    const keeping = new Set(state.bindings.filter(({ id, selector }) => assigning.includes(id) && !(leaves && selector.kind === "everywhere")).map(({ policy }) => policy));
    const policies = state.policies.filter(({ name, managedFor }) => keeping.has(name) && managedFor !== pluginId).map(({ name }) => name);
    const target: BlockedTarget["target"] = agent === undefined ? { kind: "controller" } : labeledAgentTarget(agent);
    if (leaves) return [{ target, reason: "not_meant", policies }];
    return [{ target, ...(requirement === undefined ? { reason: "runtime_unknown" } : { reason: "incompatible", requirement }), policies }];
  });
}

/** Checks that a plugin still waits on a target that began to meet its requirements by itself, as the owner saw it. `applyChange` records the confirmation. */
function confirmPlacement(state: ControllerModel, change: PlacementConfirm): ControllerModel | ChangeOutcome | "unchanged" {
  const plugin = state.plugins.find((candidate) => candidate.pluginId === change.pluginId);
  if (plugin === undefined) return refuse("unknown_plugin", [change.pluginId], "No such plugin.");
  if (change.target.kind === "agent" && (agentOf(state, change.target.agentId)?.state ?? "revoked") === "revoked") return refuse("unknown_agent", [change.target.agentId], "No such Agent.");
  const release = pinnedRelease(plugin);
  const placed = targetsOf(state).flatMap(({ target, agent }) => {
    if (!assignedPlugins(state, agent).has(plugin.pluginId) || !meetsRequirements(release, (agent ?? state.controller).runtime, agent !== undefined)) return [];
    const item = exposureItem(state, plugin.pluginId, release, target);
    return item === undefined ? [] : [{ item, waiting: awaitsPlacement(state, release, target, plugin.pluginId) }];
  });
  const seen = placed.find(({ item }) => item.version === change.version && sameTarget(item.target, change.target) && JSON.stringify(item.reach) === JSON.stringify(change.reach));
  if (seen === undefined) {
    const exposure = placed.filter(({ waiting }) => waiting).map(({ item }) => item);
    return refuse("exposure_unconfirmed", [change.pluginId], "This place is no longer what you saw. Review it again.", { exposure, revision: state.revision });
  }
  return seen.waiting ? state : "unchanged";
}

const sameTarget = (a: ResolvedTarget, b: ResolvedTarget): boolean => targetKey(a) === targetKey(b) && (a.kind === "controller" || (b.kind === "agent" && a.environmentId === b.environmentId));

/** Pins a newer trusted version, after checking it against every target where the plugin is assigned, connected or not. */
export function pin(state: ControllerModel, pluginId: string, version: string): ControllerModel | ChangeOutcome | "unchanged" {
  const plugin = state.plugins.find((candidate) => candidate.pluginId === pluginId);
  if (plugin === undefined) return refuse("unknown_plugin", [pluginId], "No such plugin.");
  const older = olderVersion(pluginId, plugin.version, version);
  if (older !== undefined) return { outcome: "error", error: older };
  const release = plugin.releases.find((candidate) => candidate.version === version);
  if (release === undefined) return refuse("unknown_version", [`${pluginId}@${version}`], "Install and trust this version first.");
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

/** Why an actor may not do what only a service owner does, or undefined when they may. */
export function denyUnlessOwner(owners: readonly Identifier[], actor: ChangeActor): DeniedError | undefined {
  if (actor.kind === "thread-session") return { code: "denied", message: "A thread session reaches only its approved tools and its own thread's events.", reason: "outside_session_scope" };
  if (!owners.includes(actor.userId)) return { code: "denied", message: "Only a service owner can do this.", reason: "not_owner" };
  return undefined;
}

/** Applies a change for an actor that declared an API version, or answers why it does not apply yet. */
export function applyChange(state: ControllerModel, actor: ChangeActor, request: ChangeRequest, options: { readonly apiVersion: string } = { apiVersion: API_VERSION }): ChangeOutcome {
  if (!definesChange(options.apiVersion, request.change)) return { outcome: "error", error: { code: "invalid_input", message: "This change needs API 1.2.", reason: "malformed_request" } };
  const denied = denyUnlessOwner(state.owners, actor);
  if (denied !== undefined) return { outcome: "error", error: denied };
  const edited = edit(state, request.change, options.apiVersion);
  if (edited === "unchanged") return { outcome: "result", result: { outcome: "unchanged", revision: state.revision }, state };
  if ("outcome" in edited) return edited;
  const placed = exposure(state, edited);
  if (placed.length > 0 && request.confirm === undefined) return { outcome: "result", result: { outcome: "confirmation_required", revision: state.revision, exposure: placed }, state };
  if (request.confirm !== undefined && !sameExposure(request.confirm, placed)) {
    return refuse("stale_confirmation", [], "What this change exposes differs from what was confirmed. Review it again.");
  }
  const revision = state.revision + 1;
  // A `placement.confirm` names itself what the owner was shown.
  const shown = request.change.kind === "placement.confirm" ? [request.change] : placed;
  return { outcome: "result", result: { outcome: "applied", revision }, state: withConfirmed(state, { ...edited, revision }, shown) };
}
