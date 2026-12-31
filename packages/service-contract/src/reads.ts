// Who may read what. Every read is answered from the caller's own scope: a service owner sees
// everything; a user sees the Controller, the Agents whose servers they paired through them,
// and the operations of plugins enabled for them.
import type { AgentModel, CallerModel, ControllerModel } from "./model.ts";
import { pinnedRelease } from "./assignment.ts";
import type { ApiError, Identifier, OperationDescriptor, RecordedSession } from "./schema.generated.ts";

/** A read endpoint of the API. */
export type ReadResource = "operations" | "availability" | "assignment" | "policies" | "agents" | "sessions" | "job-records" | "plugin-catalog" | "people" | "plugin-people" | "plugin-sources" | "plugin-connections";

export type ReadDecision = { readonly outcome: "allowed"; readonly scope: "all" | "caller" } | { readonly outcome: "error"; readonly error: ApiError };

const denied = (reason: "not_owner", message: string): ReadDecision => ({ outcome: "error", error: { code: "denied", message, reason } });

/** What only a service owner reads. */
const OWNER_ONLY: Readonly<Partial<Record<ReadResource, string>>> = {
  policies: "Only a service owner reads policies and bindings.",
  "plugin-catalog": "Only a service owner reads the published plugins.",
  people: "Only a service owner reads who has an account.",
  "plugin-people": "Only a service owner reads who has set up a plugin.",
  "plugin-sources": "Only a service owner reads where plugins are listed from.",
  "plugin-connections": "Only a service owner reads a plugin's connections.",
};

const isOwner = (state: ControllerModel, { userId }: CallerModel): boolean => userId !== undefined && state.owners.includes(userId);

/** Whether a caller may read a resource, and whether it sees all of it or only its own part. */
export function authorizeRead(state: ControllerModel, caller: CallerModel, resource: ReadResource): ReadDecision {
  if (caller.authentication !== "ok") return { outcome: "error", error: { code: "unauthenticated", message: "Sign in to Kiroshi.", reason: caller.authentication } };
  if (isOwner(state, caller)) return { outcome: "allowed", scope: "all" };
  const ownerOnly = OWNER_ONLY[resource];
  if (ownerOnly !== undefined) return denied("not_owner", ownerOnly);
  return { outcome: "allowed", scope: "caller" };
}

export function visibleOperations(state: ControllerModel, caller: CallerModel): readonly OperationDescriptor[] {
  return state.plugins.flatMap((plugin) =>
    isOwner(state, caller) || caller.enabled.includes(plugin.pluginId) ? pinnedRelease(plugin).operations : [],
  );
}

/** The Agents a caller sees: every Agent for a service owner, and for a user those whose servers they paired through them. */
export function visibleAgents(state: ControllerModel, caller: CallerModel): readonly AgentModel[] {
  if (isOwner(state, caller)) return state.agents;
  return state.agents.filter((agent) => caller.pairings.some((pairing) => pairing.holder === agent.agentId && pairing.environmentId === agent.server.environmentId));
}

/** The recorded sessions of ended pairings a caller sees: every one for a service owner, their own for a user, and never one `marked_revoked`. */
export function visibleSessions(state: ControllerModel, caller: CallerModel, sessions: readonly RecordedSession[]): readonly RecordedSession[] {
  const all = isOwner(state, caller);
  return sessions.filter((session) => session.state !== "marked_revoked" && (all || session.userId === caller.userId));
}

/** Whether a caller may read a job instance's records: a service owner always, a user for an instance they enabled. */
export function mayReadJob(state: ControllerModel, caller: CallerModel, instanceUserId: Identifier): boolean {
  if (caller.authentication !== "ok") return false;
  return isOwner(state, caller) || instanceUserId === caller.userId;
}
