// Access decisions for calls, on the walkthrough's bound state: qualified names and versions,
// authentication, every target form, every denial and every unavailability the Controller
// answers before dispatch, and the calls that reach exactly their intended target.
import type { CallDecision, CallerModel, CallInput, ControllerModel, PersonCallerModel, Target } from "../src/index.ts";
import { ana, ben, bound, change, withAgent } from "./world.ts";

export interface CallCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly caller: CallerModel;
  readonly request: CallInput;
  readonly apiVersion?: string;
  /** The request carries a member the declared version's `CallRequest` schema rejects. */
  readonly malformed?: true;
  /** Whether the input matches the operation's input schema; the reference rule takes this from a validator. */
  readonly inputValid?: boolean;
  /** The decision, with error messages left out: they are caller-safe prose, not contract. */
  readonly expect: CallDecisionShape;
}

export type CallDecisionShape =
  | { readonly outcome: "dispatch"; readonly target: Extract<CallDecision, { outcome: "dispatch" }>["target"]; readonly plugin: { readonly pluginId: string; readonly version: string } }
  | { readonly outcome: "error"; readonly error: Readonly<Record<string, unknown>> };

const probe = (target: Target, extra: Partial<CallInput> = {}): CallInput => ({ callId: "call-1", operation: "example.probe/v1/inspect", target, input: {}, thread: { environmentId: "env-a", threadId: "thread-1" }, ...extra });
const notes = (target: Target, extra: Partial<CallInput> = {}): CallInput => ({ callId: "call-2", operation: "example.notes/v1/summarize", target, input: { topic: "release" }, ...extra });
/** The request without the thread the frontend names. */
const bare = ({ thread: _thread, ...request }: CallInput): CallInput => request;
const agentA = { kind: "agent", agentId: "agent-a", environmentId: "env-a" } as const;
const agentB = { kind: "agent", agentId: "agent-b", environmentId: "env-b" } as const;
const probeOn = (target: typeof agentA | typeof agentB) => ({ outcome: "dispatch", target, plugin: { pluginId: "example.probe", version: "1.0.0" } }) as const;
const unavailable = (reason: string, environmentId?: string) => ({ outcome: "error", error: { code: "unavailable", reason, target: environmentId === undefined ? { kind: "controller" } : { kind: "server", environmentId } } }) as const;
const denied = (reason: string) => ({ outcome: "error", error: { code: "denied", reason } }) as const;
const invalid = (reason: string) => ({ outcome: "error", error: { code: "invalid_input", reason } }) as const;

export const threadSession: PersonCallerModel = { ...ana, kind: "thread-session", sessionId: "tsession-1", thread: { environmentId: "env-a", threadId: "thread-1" }, tools: [{ pluginId: "example.probe", tool: "inspect" }] };

/** A coding agent's call from thread-1 on env-a. Nobody enabled, allowed or paired anything for it. */
export const agentCall: CallerModel = { kind: "agent", thread: { environmentId: "env-a", threadId: "thread-1" }, authentication: "ok", enabled: [], grants: {}, pairings: [] };
/** A shared job, which the team owns. */
export const teamJob: CallerModel = { kind: "job", authentication: "ok", enabled: [], grants: {}, pairings: [] };

/** `bound` with `example.probe`'s inspect operation registered as the tool `inspect-tool`, or with no tool at all. */
const retooled = (tool: { readonly name: string; readonly target: "controller" | "thread-server" } | undefined): ControllerModel => ({
  ...bound,
  plugins: bound.plugins.map((plugin) =>
    plugin.pluginId !== "example.probe"
      ? plugin
      : {
          ...plugin,
          releases: plugin.releases.map((release) => ({
            ...release,
            operations: release.operations.map(({ tool: _tool, ...operation }) => (tool === undefined ? operation : { ...operation, tool })),
          })),
        },
  ),
});
const removedTag = change(bound, { kind: "agent.tags", agentId: "agent-b", tags: [] });

export const callCases: readonly CallCase[] = [
  // The intended target, and only it.
  { name: "a call addressed to env-a runs on agent-a", state: bound, caller: ana, request: probe({ kind: "server", environmentId: "env-a" }), expect: probeOn(agentA) },
  { name: "a call addressed to env-b runs on agent-b", state: bound, caller: ana, request: probe({ kind: "server", environmentId: "env-b" }, { thread: { environmentId: "env-b", threadId: "thread-9" } }), expect: probeOn(agentB) },
  { name: "thread-server resolves to the Agent of the thread's server", state: bound, caller: ana, request: probe({ kind: "thread-server" }), expect: probeOn(agentA) },
  { name: "a thread session's own thread decides thread-server", state: bound, caller: threadSession, request: bare(probe({ kind: "thread-server" })), expect: probeOn(agentA) },
  {
    name: "a Controller call runs on the Controller",
    state: bound,
    caller: ana,
    request: notes({ kind: "controller" }),
    expect: { outcome: "dispatch", target: { kind: "controller" }, plugin: { pluginId: "example.notes", version: "1.0.0" } },
  },

  // What a thread or the team does by itself. Placement decides, and no person has to have done anything.
  { name: "an agent's call runs beside its thread's server without a person", state: bound, caller: agentCall, request: bare(probe({ kind: "thread-server" })), expect: probeOn(agentA) },
  { name: "a trigger's call runs beside its thread's server without a person", state: bound, caller: { ...agentCall, kind: "trigger" }, request: bare(probe({ kind: "thread-server" })), expect: probeOn(agentA) },
  { name: "an agent cannot name another thread", state: bound, caller: agentCall, request: probe({ kind: "thread-server" }, { thread: { environmentId: "env-a", threadId: "thread-2" } }), expect: invalid("target_conflict") },
  { name: "an agent cannot address another server", state: bound, caller: agentCall, request: bare(probe({ kind: "server", environmentId: "env-b" })), expect: invalid("target_conflict") },
  { name: "an agent's call to a plugin that is not placed beside its server is unavailable", state: removedTag, caller: { ...agentCall, thread: { environmentId: "env-b", threadId: "thread-9" } }, request: bare(probe({ kind: "thread-server" })), expect: unavailable("not_assigned", "env-b") },
  { name: "a shared job runs without a person", state: bound, caller: teamJob, request: notes({ kind: "controller" }), expect: { outcome: "dispatch", target: { kind: "controller" }, plugin: { pluginId: "example.notes", version: "1.0.0" } } },
  { name: "a shared job has no thread, also when its plugin names one", state: bound, caller: teamJob, request: probe({ kind: "server", environmentId: "env-a" }), expect: denied("thread_context_required") },

  // Versions and names, before anything is resolved.
  { name: "an unsupported API version is refused first", state: bound, caller: ana, request: notes({ kind: "controller" }), apiVersion: "2.0", expect: { outcome: "error", error: { code: "unsupported_version", reason: "api", supported: ["1.5"] } } },
  { name: "a later minor API version is refused", state: bound, caller: ana, request: notes({ kind: "controller" }), apiVersion: "1.6", expect: { outcome: "error", error: { code: "unsupported_version", reason: "api", supported: ["1.5"] } } },
  {
    name: "a later minor request with a member the current version does not define is refused for its version, not its shape",
    state: bound,
    caller: ana,
    request: { ...notes({ kind: "controller" }), priority: "high" } as CallInput,
    apiVersion: "1.6",
    malformed: true,
    expect: { outcome: "error", error: { code: "unsupported_version", reason: "api", supported: ["1.5"] } },
  },
  {
    name: "the same request declared as 1.0 is malformed",
    state: bound,
    caller: ana,
    request: { ...notes({ kind: "controller" }), priority: "high" } as CallInput,
    malformed: true,
    expect: invalid("malformed_request"),
  },
  {
    name: "an operation's other major version is refused with the installed names",
    state: bound,
    caller: ana,
    request: notes({ kind: "controller" }, { operation: "example.notes/v2/summarize" }),
    expect: { outcome: "error", error: { code: "unsupported_version", reason: "operation", supported: ["example.notes/v1/summarize"] } },
  },
  { name: "an operation no plugin publishes is unknown", state: bound, caller: ana, request: notes({ kind: "controller" }, { operation: "example.notes/v1/delete" }), expect: { outcome: "error", error: { code: "unknown_operation" } } },
  { name: "a plugin that is not installed is unknown", state: bound, caller: ana, request: notes({ kind: "controller" }, { operation: "example.absent/v1/summarize" }), expect: { outcome: "error", error: { code: "unknown_operation" } } },

  // Authentication.
  { name: "an expired session is unauthenticated", state: bound, caller: { ...ana, authentication: "expired" }, request: notes({ kind: "controller" }), expect: { outcome: "error", error: { code: "unauthenticated", reason: "expired" } } },
  { name: "a revoked thread session is unauthenticated", state: bound, caller: { ...threadSession, authentication: "revoked" }, request: probe({ kind: "thread-server" }), expect: { outcome: "error", error: { code: "unauthenticated", reason: "revoked" } } },

  // Resolving the target.
  { name: "a call without a target is invalid", state: bound, caller: ana, request: { callId: "call-3", operation: "example.notes/v1/summarize", input: {} }, expect: invalid("missing_target") },
  { name: "thread-server without a thread context is invalid", state: bound, caller: ana, request: bare(probe({ kind: "thread-server" })), expect: invalid("thread_context_missing") },
  {
    name: "a frontend thread on a server the caller has not paired is not verified",
    state: bound,
    caller: ben,
    request: probe({ kind: "thread-server" }),
    expect: invalid("thread_context_missing"),
  },
  { name: "a named server that differs from the thread's server is invalid", state: bound, caller: ana, request: probe({ kind: "server", environmentId: "env-b" }), expect: invalid("target_conflict") },
  {
    name: "a thread session cannot name another thread",
    state: bound,
    caller: threadSession,
    request: probe({ kind: "thread-server" }, { thread: { environmentId: "env-b", threadId: "thread-9" } }),
    expect: invalid("target_conflict"),
  },
  { name: "a server with no Agent is unavailable", state: bound, caller: ana, request: bare(probe({ kind: "server", environmentId: "env-z" })), expect: unavailable("no_agent", "env-z") },
  {
    name: "a server whose Agent is pending approval is unavailable",
    state: { ...bound, agents: [...bound.agents, { ...bound.agents[0]!, agentId: "agent-p", state: "pending", server: { environmentId: "env-p", label: "P", platform: "linux" }, tags: [] }] },
    caller: ana,
    request: bare(probe({ kind: "server", environmentId: "env-p" })),
    expect: unavailable("agent_pending", "env-p"),
  },
  {
    name: "a revoked Agent's server is unavailable before the caller is checked",
    state: withAgent(bound, "agent-b", { state: "revoked" }),
    caller: { ...ben, enabled: [] },
    request: bare(probe({ kind: "server", environmentId: "env-b" })),
    expect: unavailable("agent_revoked", "env-b"),
  },

  // The caller. A binding never grants access.
  { name: "a plugin disabled in the caller's configuration is denied", state: bound, caller: { ...ana, enabled: ["example.notes"] }, request: probe({ kind: "server", environmentId: "env-a" }), expect: denied("plugin_disabled") },
  { name: "a thread session may call only its approved tools", state: bound, caller: { ...threadSession, tools: [] }, request: probe({ kind: "thread-server" }), expect: denied("tool_not_approved") },
  {
    name: "a thread session calls a tool by the name the operation registered for it",
    state: retooled({ name: "inspect-tool", target: "thread-server" }),
    caller: { ...threadSession, tools: [{ pluginId: "example.probe", tool: "inspect-tool" }] },
    request: bare(probe({ kind: "thread-server" })),
    expect: probeOn(agentA),
  },
  {
    name: "approving the operation's own name does not approve a tool registered under another name",
    state: retooled({ name: "inspect-tool", target: "thread-server" }),
    caller: threadSession,
    request: bare(probe({ kind: "thread-server" })),
    expect: denied("tool_not_approved"),
  },
  { name: "an operation that declares no tool cannot be called by a thread session", state: retooled(undefined), caller: threadSession, request: bare(probe({ kind: "thread-server" })), expect: denied("tool_not_approved") },
  {
    name: "a tool of the same name from another plugin is not approved",
    state: bound,
    caller: { ...threadSession, tools: [{ pluginId: "example.notes", tool: "inspect" }] },
    request: bare(probe({ kind: "thread-server" })),
    expect: denied("tool_not_approved"),
  },
  { name: "a thread session addresses only the target its tool declares", state: bound, caller: threadSession, request: bare(probe({ kind: "server", environmentId: "env-a" })), expect: invalid("target_conflict") },
  {
    name: "a tool that addresses the Controller cannot be pointed at a server",
    state: retooled({ name: "inspect", target: "controller" }),
    caller: threadSession,
    request: bare(probe({ kind: "thread-server" })),
    expect: invalid("target_conflict"),
  },
  { name: "a caller whose grant was revoked is denied", state: bound, caller: { ...ben, grants: { "example.notes": ["state.read"] } }, request: probe({ kind: "server", environmentId: "env-b" }, { thread: { environmentId: "env-b", threadId: "thread-9" } }), expect: denied("grant_missing") },
  { name: "Ben has no pairing with env-a, so his call there is denied", state: bound, caller: ben, request: bare(probe({ kind: "server", environmentId: "env-a" })), expect: denied("no_pairing") },
  {
    name: "a pairing the Controller holds does not serve an Agent target",
    state: bound,
    caller: { ...ana, pairings: [{ pairingId: "pair-direct", userId: "ana", environmentId: "env-a", sessionId: "session-direct", holder: "controller" }] },
    request: probe({ kind: "server", environmentId: "env-a" }),
    expect: denied("no_pairing"),
  },
  { name: "an operation that needs a thread is denied without one", state: bound, caller: ana, request: bare(probe({ kind: "server", environmentId: "env-a" })), expect: denied("thread_context_required") },
  {
    name: "a thread-required Controller tool is denied once the user removes their pairing for its environment",
    state: retooled({ name: "inspect", target: "controller" }),
    caller: { ...threadSession, pairings: [] },
    request: bare(probe({ kind: "controller" })),
    expect: denied("no_pairing"),
  },

  // The target. The call never moves elsewhere.
  { name: "an operation that needs a thread is denied on the Controller before assignment is checked", state: bound, caller: ana, request: bare(probe({ kind: "controller" })), expect: { outcome: "error", error: { code: "denied", reason: "thread_context_required" } } },
  {
    name: "probe addressed to the Controller with a thread is not assigned there",
    state: bound,
    caller: ana,
    request: probe({ kind: "controller" }),
    expect: unavailable("not_assigned"),
  },
  { name: "after the tag is removed, env-b has nothing assigned", state: removedTag, caller: ana, request: probe({ kind: "server", environmentId: "env-b" }, { thread: { environmentId: "env-b", threadId: "thread-9" } }), expect: unavailable("not_assigned", "env-b") },
  {
    name: "assignment is checked before readiness",
    state: withAgent(removedTag, "agent-b", { connected: false, reconciled: false }),
    caller: ana,
    request: probe({ kind: "server", environmentId: "env-b" }, { thread: { environmentId: "env-b", threadId: "thread-9" } }),
    expect: unavailable("not_assigned", "env-b"),
  },
  {
    name: "a disconnected Agent is unavailable while the other carries on",
    state: withAgent(bound, "agent-b", { connected: false, reconciled: false }),
    caller: ana,
    request: probe({ kind: "server", environmentId: "env-b" }, { thread: { environmentId: "env-b", threadId: "thread-9" } }),
    expect: unavailable("agent_disconnected", "env-b"),
  },
  { name: "the other Agent still runs while agent-b is disconnected", state: withAgent(bound, "agent-b", { connected: false, reconciled: false }), caller: ana, request: probe({ kind: "server", environmentId: "env-a" }), expect: probeOn(agentA) },
  {
    name: "a connected Agent that has not reconciled is reconciling",
    state: withAgent(bound, "agent-a", { reconciled: false }),
    caller: ana,
    request: probe({ kind: "server", environmentId: "env-a" }),
    expect: unavailable("reconciling", "env-a"),
  },
  { name: "a stopped server is unavailable", state: withAgent(bound, "agent-a", { serverState: "unavailable" }), caller: ana, request: probe({ kind: "server", environmentId: "env-a" }), expect: unavailable("server_unavailable", "env-a") },
  { name: "an unconfirmed server is unavailable", state: withAgent(bound, "agent-a", { serverState: "unconfirmed" }), caller: ana, request: probe({ kind: "server", environmentId: "env-a" }), expect: unavailable("server_unconfirmed", "env-a") },
  { name: "a server reporting another identity is unavailable", state: withAgent(bound, "agent-a", { serverState: "changed" }), caller: ana, request: probe({ kind: "server", environmentId: "env-a" }), expect: unavailable("server_changed", "env-a") },
  {
    name: "a plugin whose new pin the target has not reported active is reconciling",
    state: { ...bound, plugins: bound.plugins.map((plugin) => (plugin.pluginId === "example.probe" ? { ...plugin, version: "1.1.0" } : plugin)) },
    caller: ana,
    request: probe({ kind: "server", environmentId: "env-a" }),
    expect: unavailable("reconciling", "env-a"),
  },
  {
    name: "a plugin incompatible with the target is unavailable there",
    state: withAgent(bound, "agent-a", { runtime: { platform: "linux", arch: "x64", node: "26.14.0", kiroshi: "0.1.0", hostApi: "2.0.0", backendContracts: ["1.0"] } }),
    caller: ana,
    request: probe({ kind: "server", environmentId: "env-a" }),
    expect: unavailable("incompatible", "env-a"),
  },
  {
    name: "a JavaScript backend on a target whose reach grew is unconfirmed",
    state: { ...bound, controller: { ...bound.controller, reach: ["controller", "agent"] } },
    caller: ana,
    request: notes({ kind: "controller" }),
    expect: unavailable("exposure_unconfirmed"),
  },
  {
    name: "a WebAssembly backend keeps running when its target's reach grew",
    state: withAgent(bound, "agent-a", { reach: ["agent", "controller"] }),
    caller: ana,
    request: probe({ kind: "server", environmentId: "env-a" }),
    expect: probeOn(agentA),
  },
  {
    name: "a confirmed wider reach lets the JavaScript backend run again",
    state: { ...bound, controller: { ...bound.controller, reach: ["controller", "agent"] }, confirmedReach: { controller: ["agent"] } },
    caller: ana,
    request: notes({ kind: "controller" }),
    expect: { outcome: "dispatch", target: { kind: "controller" }, plugin: { pluginId: "example.notes", version: "1.0.0" } },
  },

  // Input, after access.
  { name: "input that fails the operation's schema is invalid", state: bound, caller: ana, request: notes({ kind: "controller" }, { input: { topic: 7 } }), inputValid: false, expect: invalid("input_schema") },
  { name: "an unauthorized caller learns nothing about the input", state: bound, caller: { ...ana, grants: {} }, request: notes({ kind: "controller" }, { input: { topic: 7 } }), inputValid: false, expect: denied("grant_missing") },
];
