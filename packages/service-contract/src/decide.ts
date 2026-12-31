// The access decision for a call, made at the Controller before anything is dispatched. It
// runs in one order and stops at the first failure:
//
//   1. the API version the caller declared                    unsupported_version (api)
//   2. the caller's credential                                 unauthenticated
//   3. the request against the declared version's schema       invalid_input (missing_target, malformed_request)
//   4. the operation's published name                          unknown_operation, unsupported_version (operation)
//   5. the target the call names, and a thread session's tool    invalid_input, unavailable (no_agent, agent_pending, agent_revoked)
//   6. the caller: enabled, tool, grants, pairing, thread      denied
//      (for a call without a person only the thread counts)
//   7. the target: assigned, compatible, reach, ready, active  unavailable
//   8. the input against the operation's input schema          invalid_input (input_schema)
//
// The version comes first, so a request of a version the Controller does not speak is refused for
// its version, never for members only that version defines. Steps 5 to 7 are the use conditions of
// the plugin policies design. A call that passes every
// step is dispatched to exactly the target it resolved, never anywhere else.
import { acceptsVersion, API_VERSION } from "./versions.ts";
import { parseOperationName } from "./names.ts";
import { isApiValue } from "./validate.ts";
import { agentReadiness, agentTarget, assignedPlugins, pinnedRelease, placementStatus } from "./assignment.ts";
import type { AgentModel, CallerModel, ControllerModel, InstalledPlugin, PairingModel } from "./model.ts";
import type {
  ApiError,
  CallRequest,
  NamedTarget,
  OperationDescriptor,
  PluginVersion,
  ResolvedTarget,
  SubscribeAvailability,
  SubscribeConfiguration,
  SubscribePlugins,
  SubscribeThread,
  Target,
  ThreadRef,
} from "./schema.generated.ts";

/** A call as the Controller receives it. A request with no target is still decided, and fails at step 4. */
export type CallInput = Omit<CallRequest, "target"> & { readonly target?: Target };

export interface CallDecisionOptions {
  /** The API version the caller declared. */
  readonly apiVersion: string;
  /**
   * Validates the request against the `CallRequest` schema of the declared version, which is a
   * version the Controller speaks by then. Defaults to the package's own checker of the published schema.
   */
  readonly validateRequest?: (request: unknown) => boolean;
  /** Validates input against the operation's input schema. Implementations use a JSON Schema 2020-12 validator. */
  readonly validateInput?: (operation: OperationDescriptor, input: unknown) => boolean;
}

export type CallDecision =
  | {
      readonly outcome: "dispatch";
      readonly target: ResolvedTarget;
      readonly plugin: PluginVersion;
      readonly operation: OperationDescriptor;
      /** The verified thread context the invocation carries, if any. */
      readonly thread?: ThreadRef;
    }
  | { readonly outcome: "error"; readonly error: ApiError };

const MESSAGES: Readonly<Record<string, string>> = {
  api: "This client's API version is not supported.",
  operation: "This major version of the operation is not installed.",
  unknown_operation: "No installed plugin publishes this operation.",
  missing_target: "The call names no target.",
  malformed_request: "The request does not match the declared API version's schema.",
  thread_context_missing: "The call addresses the thread's server without a verified thread context.",
  target_conflict: "The call's server differs from the server of its thread.",
  input_schema: "The input does not match the operation's input schema.",
  plugin_disabled: "The plugin is not enabled for you.",
  tool_not_approved: "This tool is not approved for the thread session.",
  grant_missing: "Your grants do not cover this operation.",
  no_pairing: "You have not paired this server through its Agent.",
  thread_context_required: "This operation needs a verified thread context.",
  outside_session_scope: "A thread session reaches only its approved tools and its own thread's events.",
};

const message = (key: string): string => MESSAGES[key] ?? `Unavailable: ${key.replaceAll("_", " ")}.`;
const fail = (error: ApiError): CallDecision => ({ outcome: "error", error });

/** The verified thread context of a call: the thread that a thread session, an agent or a trigger acts for, or the thread the frontend names when the caller holds a pairing with its server. */
export function verifiedThread(caller: CallerModel, named: ThreadRef | undefined): { readonly thread?: ThreadRef; readonly conflict: boolean } {
  if (caller.kind === "thread-session" || caller.userId === undefined) {
    if (caller.thread === undefined) return { conflict: false };
    const conflict = named !== undefined && (named.environmentId !== caller.thread.environmentId || named.threadId !== caller.thread.threadId);
    return { thread: caller.thread, conflict };
  }
  if (named === undefined) return { conflict: false };
  return caller.pairings.some((pairing) => pairing.environmentId === named.environmentId) ? { thread: named, conflict: false } : { conflict: false };
}

/** The Agent a server resolves to: its approved Agent, else a pending one, else a revoked one. */
export function agentFor(state: ControllerModel, environmentId: string): AgentModel | undefined {
  const agents = state.agents.filter((agent) => agent.server.environmentId === environmentId);
  return agents.find((agent) => agent.state === "approved") ?? agents.find((agent) => agent.state === "pending") ?? agents.find((agent) => agent.state === "revoked");
}

export type TargetResolution =
  | { readonly outcome: "resolved"; readonly target: ResolvedTarget; readonly named: NamedTarget; readonly agent?: AgentModel }
  | { readonly outcome: "error"; readonly error: ApiError };

/** Step 4: resolves the target a call names, from the Controller's own records. */
export function resolveTarget(state: ControllerModel, target: Target | undefined, thread: ThreadRef | undefined, conflict: boolean): TargetResolution {
  if (target === undefined) return { outcome: "error", error: { code: "invalid_input", message: message("missing_target"), reason: "missing_target" } };
  if (conflict) return { outcome: "error", error: { code: "invalid_input", message: message("target_conflict"), reason: "target_conflict" } };
  if (target.kind === "controller") return { outcome: "resolved", target, named: target };
  let environmentId: string;
  if (target.kind === "thread-server") {
    if (thread === undefined) return { outcome: "error", error: { code: "invalid_input", message: message("thread_context_missing"), reason: "thread_context_missing" } };
    environmentId = thread.environmentId;
  } else {
    if (thread !== undefined && thread.environmentId !== target.environmentId) return { outcome: "error", error: { code: "invalid_input", message: message("target_conflict"), reason: "target_conflict" } };
    environmentId = target.environmentId;
  }
  const named: NamedTarget = { kind: "server", environmentId };
  const agent = agentFor(state, environmentId);
  const missing = agent === undefined ? "no_agent" : agent.state === "pending" ? "agent_pending" : agent.state === "revoked" ? "agent_revoked" : undefined;
  if (missing !== undefined) return { outcome: "error", error: { code: "unavailable", message: message(missing), reason: missing, target: named } };
  return { outcome: "resolved", target: agentTarget(agent!), named, agent: agent! };
}

/** The pairing a caller holds with an Agent's server through that Agent. */
export function pairingThrough(pairings: readonly PairingModel[], agent: AgentModel): PairingModel | undefined {
  return pairings.find((pairing) => pairing.environmentId === agent.server.environmentId && pairing.holder === agent.agentId);
}

function findOperation(state: ControllerModel, name: string): { readonly plugin: InstalledPlugin; readonly operation: OperationDescriptor } | ApiError {
  const parts = parseOperationName(name);
  const plugin = parts && state.plugins.find((candidate) => candidate.pluginId === parts.pluginId);
  if (parts === undefined || plugin === undefined) return { code: "unknown_operation", message: message("unknown_operation") };
  const operations = pinnedRelease(plugin).operations;
  const operation = operations.find((candidate) => candidate.name === name);
  if (operation !== undefined) return { plugin, operation };
  const others = operations.filter((candidate) => parseOperationName(candidate.name)?.operation === parts.operation).map((candidate) => candidate.name);
  if (others.length > 0) return { code: "unsupported_version", message: message("operation"), reason: "operation", supported: others };
  return { code: "unknown_operation", message: message("unknown_operation") };
}

/**
 * Steps 1 to 3 of the decision, on the request as it was decoded: anything JSON can carry,
 * including `null`. Nothing in the request is read before its version and credential are
 * checked, and no member is read before the whole request matches the declared version's schema.
 */
export function checkCallRequest(caller: CallerModel, request: unknown, options: Pick<CallDecisionOptions, "apiVersion" | "validateRequest">): { readonly outcome: "valid"; readonly request: CallRequest } | { readonly outcome: "error"; readonly error: ApiError } {
  if (!acceptsVersion(API_VERSION, options.apiVersion)) return { outcome: "error", error: { code: "unsupported_version", message: message("api"), reason: "api", supported: [API_VERSION] } };
  if (caller.authentication !== "ok") return { outcome: "error", error: { code: "unauthenticated", message: "Sign in to Kiroshi.", reason: caller.authentication } };
  const malformed: ApiError = { code: "invalid_input", message: message("malformed_request"), reason: "malformed_request" };
  if (typeof request !== "object" || request === null || Array.isArray(request)) return { outcome: "error", error: malformed };
  if (!Object.hasOwn(request, "target")) return { outcome: "error", error: { code: "invalid_input", message: message("missing_target"), reason: "missing_target" } };
  if (!(options.validateRequest ?? ((value) => isApiValue("CallRequest", value, options.apiVersion)))(request)) return { outcome: "error", error: malformed };
  return { outcome: "valid", request: request as CallRequest };
}

/** Decides a call. Pure: the Controller's records, the caller and the decoded request decide it. */
export function decideCall(state: ControllerModel, caller: CallerModel, decoded: unknown, options: CallDecisionOptions): CallDecision {
  const checked = checkCallRequest(caller, decoded, options);
  if (checked.outcome === "error") return fail(checked.error);
  const request = checked.request;

  const found = findOperation(state, request.operation);
  if ("code" in found) return fail(found);
  const { plugin, operation } = found;

  const { thread, conflict } = verifiedThread(caller, request.thread);
  // A thread session calls a registered tool, whose declaration fixes the target it addresses.
  const toolConflict = caller.kind === "thread-session" && operation.tool !== undefined && request.target !== undefined && request.target.kind !== operation.tool.target;
  const resolution = resolveTarget(state, request.target, thread, conflict || toolConflict);
  if (resolution.outcome === "error") return fail(resolution.error);
  const { target, named, agent } = resolution;

  // What a person switched on, allowed or paired decides only that person's calls. A thread and the
  // team use a plugin wherever an owner placed it, which the next step checks.
  const isPersons = caller.userId !== undefined;
  if (isPersons && !caller.enabled.includes(plugin.pluginId)) return fail({ code: "denied", message: message("plugin_disabled"), reason: "plugin_disabled" });
  if (caller.kind === "thread-session") {
    const tool = operation.tool;
    if (tool === undefined || !(caller.tools ?? []).some((grant) => grant.pluginId === plugin.pluginId && grant.tool === tool.name)) {
      return fail({ code: "denied", message: message("tool_not_approved"), reason: "tool_not_approved" });
    }
  }
  const granted = caller.grants[plugin.pluginId] ?? [];
  if (isPersons && !operation.access.every((access) => granted.includes(access))) return fail({ code: "denied", message: message("grant_missing"), reason: "grant_missing" });
  if (isPersons && agent !== undefined && pairingThrough(caller.pairings, agent) === undefined) return fail({ code: "denied", message: message("no_pairing"), reason: "no_pairing" });
  if (operation.thread === "required") {
    if (thread === undefined) return fail({ code: "denied", message: message("thread_context_required"), reason: "thread_context_required" });
    if (isPersons && !caller.pairings.some((pairing) => pairing.environmentId === thread.environmentId)) {
      return fail({ code: "denied", message: message("no_pairing"), reason: "no_pairing" });
    }
  }

  if (!assignedPlugins(state, agent).has(plugin.pluginId)) return fail({ code: "unavailable", message: message("not_assigned"), reason: "not_assigned", target: named });
  const status = placementStatus(state, plugin, target, agent);
  if (status.status === "inactive") return fail({ code: "unavailable", message: message(status.reason), reason: status.reason, target: named });

  if (options.validateInput !== undefined && !options.validateInput(operation, request.input)) {
    return fail({ code: "invalid_input", message: message("input_schema"), reason: "input_schema" });
  }
  return { outcome: "dispatch", target, plugin: { pluginId: plugin.pluginId, version: plugin.version }, operation, ...(thread && { thread }) };
}

export type SubscriptionDecision = { readonly outcome: "subscribed" } | { readonly outcome: "error"; readonly error: ApiError };

/**
 * Decides a subscription. Thread events come only through the caller's own pairing with the
 * server, from whichever of the Controller or the server's Agent holds it, and only while that
 * holder is ready. The `configuration` topic arrived with API 1.1 and `plugins` with 1.3, so a
 * connection that declared an earlier version cannot name them.
 */
export function decideSubscription(
  state: ControllerModel,
  caller: CallerModel,
  request: SubscribeThread | SubscribeAvailability | SubscribeConfiguration | SubscribePlugins,
  options: { readonly apiVersion: string } = { apiVersion: API_VERSION },
): SubscriptionDecision {
  if (caller.authentication !== "ok") return { outcome: "error", error: { code: "unauthenticated", message: "Sign in to Kiroshi.", reason: caller.authentication } };
  if (caller.kind === "thread-session") {
    const own = caller.thread;
    const inside = request.topic === "thread" && own !== undefined && request.environmentId === own.environmentId && request.threadId === own.threadId;
    if (!inside) return { outcome: "error", error: { code: "denied", message: message("outside_session_scope"), reason: "outside_session_scope" } };
  }
  const since = request.topic === "configuration" ? "1.1" : request.topic === "plugins" ? "1.3" : "1.0";
  if (!acceptsVersion(options.apiVersion, since)) {
    return { outcome: "error", error: { code: "invalid_input", message: `The \`${request.topic}\` topic needs API ${since}.`, reason: "malformed_request" } };
  }
  if (request.topic !== "thread") return { outcome: "subscribed" };
  const pairing = caller.pairings.find((candidate) => candidate.environmentId === request.environmentId);
  if (pairing === undefined) return { outcome: "error", error: { code: "denied", message: message("no_pairing"), reason: "no_pairing" } };
  if (pairing.holder === "controller") return { outcome: "subscribed" };
  const agent = state.agents.find((candidate) => candidate.agentId === pairing.holder);
  const target: NamedTarget = { kind: "server", environmentId: request.environmentId };
  if (agent === undefined || agent.state === "revoked") return { outcome: "error", error: { code: "unavailable", message: message("agent_revoked"), reason: "agent_revoked", target } };
  const status = agentReadiness(agent);
  return status === undefined ? { outcome: "subscribed" } : { outcome: "error", error: { code: "unavailable", message: message(status), reason: status, target } };
}
