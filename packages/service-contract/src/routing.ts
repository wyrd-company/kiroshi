// Routing at the Controller. Each Agent has at most one live connection. A dispatch goes only
// on the target Agent's live connection, and the Controller accepts what an invocation sends
// back (host operation requests and outcomes, its result, its termination) only on the
// connection it dispatched that invocation on. A newer authenticated connection from the same
// Agent replaces the older one, and invocations dispatched on the older one end `interrupted`.
import type { AgentMessage, Identifier, Name } from "./schema.generated.ts";
import type { PairingModel } from "./model.ts";

export interface RoutedInvocation {
  readonly invocationId: Identifier;
  readonly agentId: Name;
  readonly connectionId: Identifier;
  /** The Controller cancelled or interrupted it and awaits only the Agent's `terminated`. */
  readonly stopping?: boolean;
}

export interface Router {
  /** The live connection of each connected Agent. */
  readonly live: Readonly<Record<Name, Identifier>>;
  /** Invocations still running on an Agent. */
  readonly running: readonly RoutedInvocation[];
}

export const emptyRouter: Router = { live: {}, running: [] };

export interface ConnectionChange {
  readonly router: Router;
  /** Invocations that end `interrupted` with the reason `connection_lost`. */
  readonly interrupted: readonly Identifier[];
}

/** Records an Agent's newly authenticated connection, replacing any older one. */
export function connectAgent(router: Router, agentId: Name, connectionId: Identifier): ConnectionChange {
  const interrupted = router.running.filter((invocation) => invocation.agentId === agentId && invocation.connectionId !== connectionId).map((invocation) => invocation.invocationId);
  return {
    router: { live: { ...router.live, [agentId]: connectionId }, running: router.running.filter((invocation) => !interrupted.includes(invocation.invocationId)) },
    interrupted,
  };
}

/** Records a closed or lost connection. */
export function disconnectAgent(router: Router, connectionId: Identifier): ConnectionChange {
  const interrupted = router.running.filter((invocation) => invocation.connectionId === connectionId).map((invocation) => invocation.invocationId);
  const live = Object.fromEntries(Object.entries(router.live).filter(([, live]) => live !== connectionId));
  return { router: { live, running: router.running.filter((invocation) => invocation.connectionId !== connectionId) }, interrupted };
}

/** Records a dispatch on the Agent's live connection, or refuses when it has none. A call never moves to another connection or target. */
export function dispatchTo(router: Router, agentId: Name, invocationId: Identifier): { readonly router: Router; readonly connectionId: Identifier } | { readonly refused: "agent_disconnected" } {
  const connectionId = router.live[agentId];
  if (connectionId === undefined) return { refused: "agent_disconnected" };
  return { router: { ...router, running: [...router.running, { invocationId, agentId, connectionId }] }, connectionId };
}

/** Records that the Controller sent `cancel` for an invocation: from now on only its `terminated` is accepted, and a late result is discarded. */
export function stopInvocation(router: Router, invocationId: Identifier): Router {
  return { ...router, running: router.running.map((invocation) => (invocation.invocationId === invocationId ? { ...invocation, stopping: true } : invocation)) };
}

/** Records that an invocation ended. */
export function endInvocation(router: Router, invocationId: Identifier): Router {
  return { ...router, running: router.running.filter((invocation) => invocation.invocationId !== invocationId) };
}

export type RouteDecision = { readonly accept: true } | { readonly accept: false; readonly reason: "not_live" | "unknown_invocation" | "other_connection" | "stopping" | "pairing_not_held" };

const INVOCATION_MESSAGES = new Set(["dispatch_accepted", "dispatch_refused", "host_request", "host_outcome", "result", "terminated", "check_result"]);

/**
 * Whether the Controller accepts a message an Agent sent on a connection. It discards anything
 * else and logs the reason. The session and server are checked by the Controller. Check any pairing named here. Once the
 * Controller has cancelled an invocation, it accepts only that invocation's `terminated`, so a
 * result that crossed the cancel is never released to the caller.
 */
export function routeFromAgent(router: Router, agentId: Name, connectionId: Identifier, message: AgentMessage, pairings: readonly PairingModel[]): RouteDecision {
  if (router.live[agentId] !== connectionId) return { accept: false, reason: "not_live" };
  if (INVOCATION_MESSAGES.has(message.type) && "invocationId" in message) {
    const invocation = router.running.find((candidate) => candidate.invocationId === message.invocationId);
    if (invocation === undefined) return { accept: false, reason: "unknown_invocation" };
    if (invocation.connectionId !== connectionId || invocation.agentId !== agentId) return { accept: false, reason: "other_connection" };
    if (invocation.stopping === true && message.type !== "terminated") return { accept: false, reason: "stopping" };
  }
  if (message.type === "event" && message.pairingId !== undefined && !pairings.some((pairing) => pairing.pairingId === message.pairingId && pairing.holder === agentId)) return { accept: false, reason: "pairing_not_held" };
  return { accept: true };
}
