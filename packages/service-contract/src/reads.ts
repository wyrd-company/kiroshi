// Who may read what. Every read is answered from the caller's own scope: a service owner sees
// everything; a user sees the Controller, the Agents whose servers they paired through them,
// the operations of plugins enabled for them and their own sessions and job records; a thread
// session reads only the operations of its approved tools. Published plugins and accounts are for
// service owners. Policies and bindings are owner configuration, and a user sees their effect on
// the targets they can use through **Assignment**.
import type { AgentModel, CallerModel, ControllerModel } from "./model.ts";
import { pinnedRelease } from "./assignment.ts";
import { decideCall } from "./decide.ts";
import type { ApiError, Identifier, OperationDescriptor, RecordedSession } from "./schema.generated.ts";
import { API_VERSION } from "./versions.ts";

/** A read endpoint of the API. */
export type ReadResource = "operations" | "availability" | "assignment" | "policies" | "agents" | "sessions" | "job-records" | "plugin-catalog" | "people" | "plugin-people" | "plugin-sources" | "plugin-connections";

export type ReadDecision = { readonly outcome: "allowed"; readonly scope: "all" | "caller" } | { readonly outcome: "error"; readonly error: ApiError };

const denied = (reason: "not_owner" | "outside_session_scope", message: string): ReadDecision => ({ outcome: "error", error: { code: "denied", message, reason } });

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
  if (caller.kind === "thread-session") {
    return resource === "operations" ? { outcome: "allowed", scope: "caller" } : denied("outside_session_scope", "A thread session reads only its approved tools.");
  }
  if (isOwner(state, caller)) return { outcome: "allowed", scope: "all" };
  const ownerOnly = OWNER_ONLY[resource];
  if (ownerOnly !== undefined) return denied("not_owner", ownerOnly);
  return { outcome: "allowed", scope: "caller" };
}

function isUsableTool(state: ControllerModel, caller: CallerModel, operation: OperationDescriptor): boolean {
  if (operation.tool === undefined) return false;
  const decision = decideCall(
    state,
    caller,
    { callId: "discover", operation: operation.name, target: { kind: operation.tool.target }, input: {} },
    { apiVersion: API_VERSION, validateRequest: () => true },
  );
  return decision.outcome === "dispatch";
}

/**
 * The operations a caller sees: all of them for a service owner, those of plugins enabled for a
 * user, and for a thread session ONLY its usable approved tools (enabled, granted, paired,
 * assigned, compatible and active on their declared target).
 */
export function visibleOperations(state: ControllerModel, caller: CallerModel): readonly OperationDescriptor[] {
  return state.plugins.flatMap((plugin) =>
    pinnedRelease(plugin).operations.filter((operation) => {
      if (caller.kind === "thread-session") return isUsableTool(state, caller, operation);
      return isOwner(state, caller) || caller.enabled.includes(plugin.pluginId);
    }),
  );
}

/**
 * The MCP tools discoverable by an authenticated caller:
 * - For a thread session: only its usable approved tools (identical to `visibleOperations`).
 * - For a context-free user session (lacking verified thread scope): only usable, explicitly
 *   registered context-free tools (`thread === "none"` and `tool.target === "controller"`).
 */
export function visibleMcpTools(state: ControllerModel, caller: CallerModel): readonly OperationDescriptor[] {
  if (caller.authentication !== "ok") return [];
  return state.plugins.flatMap((plugin) =>
    pinnedRelease(plugin).operations.filter((operation) => {
      if (operation.tool === undefined) return false;
      if (caller.kind !== "thread-session") {
        if (operation.thread !== "none" || operation.tool.target !== "controller") return false;
      }
      return isUsableTool(state, caller, operation);
    }),
  );
}

/** The Agents a caller sees: every Agent for a service owner, and for a user those whose servers they paired through them. */
export function visibleAgents(state: ControllerModel, caller: CallerModel): readonly AgentModel[] {
  if (isOwner(state, caller) && caller.kind !== "thread-session") return state.agents;
  return state.agents.filter((agent) => caller.pairings.some((pairing) => pairing.holder === agent.agentId && pairing.environmentId === agent.server.environmentId));
}

/** The recorded sessions of ended pairings a caller sees: every one for a service owner, their own for a user, and never one `marked_revoked`. */
export function visibleSessions(state: ControllerModel, caller: CallerModel, sessions: readonly RecordedSession[]): readonly RecordedSession[] {
  const all = isOwner(state, caller) && caller.kind !== "thread-session";
  return sessions.filter((session) => session.state !== "marked_revoked" && (all || session.userId === caller.userId));
}

/** Whether a caller may read a job instance's records: a service owner always, a user for an instance they enabled. */
export function mayReadJob(state: ControllerModel, caller: CallerModel, instanceUserId: Identifier): boolean {
  if (caller.authentication !== "ok" || caller.kind === "thread-session") return false;
  return isOwner(state, caller) || instanceUserId === caller.userId;
}
