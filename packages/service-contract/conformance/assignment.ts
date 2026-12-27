// Placement: the walkthrough's effective assignment after each change, with the bindings that
// explain each plugin, and the owner changes the Controller applies, asks to confirm or refuses.
import { bindingId } from "../src/index.ts";
import type { AssignmentChange, AssignmentView, ChangeRequest, ControllerModel, ExposureItem, PairingModel } from "../src/index.ts";
import { agent, bound, change, installed, pairings, settle, withAgent } from "./world.ts";

/** One target's row of **Assignment**: each plugin's status, reason and explaining bindings. */
export type Row = Readonly<Record<string, string>>;
/** The rows of **Assignment**, keyed `controller` or by Agent ID. */
export type Table = Readonly<Record<string, Row>>;

/** Renders a view as rows: `active (b1; b2)` or `inactive reason (b1)` per plugin. */
export function table(view: AssignmentView): Table {
  return Object.fromEntries(
    view.targets.map(({ target, plugins }) => [
      target.kind === "controller" ? "controller" : target.agentId,
      Object.fromEntries(plugins.map((placement) => [placement.pluginId, `${placement.status === "active" ? "active" : `inactive ${placement.reason}`} (${placement.bindings.join("; ")})`])),
    ]),
  );
}

export interface WalkthroughStep {
  readonly name: string;
  readonly state: ControllerModel;
  readonly expect: Table;
}

const team = "team:controller";
const tagBuild = "server-tools:tag:build";
const directA = "server-tools:agent:agent-a";

const step2 = change(installed, { kind: "policy.put", policy: "team", plugins: ["example.notes"] }, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe"] }, { kind: "binding.create", policy: "team", selector: { kind: "controller" } });
const step3 = change(step2, { kind: "agent.tags", agentId: "agent-a", tags: ["build"] }, { kind: "agent.tags", agentId: "agent-b", tags: ["build"] }, { kind: "binding.create", policy: "server-tools", selector: { kind: "tag", tag: "build" } });
const step5 = change(bound, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe", "example.notes"] });
const step6 = change(step5, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe"] });
const step7 = withAgent(step6, "agent-b", { connected: false, reconciled: false });
const step8 = change(step7, { kind: "agent.tags", agentId: "agent-a", tags: [] }, { kind: "agent.tags", agentId: "agent-b", tags: [] });
const step9 = change(step8, { kind: "binding.remove", id: directA });

/** The plugin policies walkthrough table, row by row. */
export const walkthrough: readonly WalkthroughStep[] = [
  { name: "install both plugins", state: installed, expect: { controller: {}, "agent-a": {}, "agent-b": {} } },
  { name: "bind team to the Controller", state: step2, expect: { controller: { "example.notes": `active (${team})` }, "agent-a": {}, "agent-b": {} } },
  {
    name: "tag both build and bind server-tools to the tag",
    state: step3,
    expect: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `active (${tagBuild})` }, "agent-b": { "example.probe": `active (${tagBuild})` } },
  },
  {
    name: "bind server-tools to agent-a as well: one activation, two explanations",
    state: bound,
    expect: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `active (${tagBuild}; ${directA})` }, "agent-b": { "example.probe": `active (${tagBuild})` } },
  },
  {
    name: "add notes to server-tools",
    state: step5,
    expect: {
      controller: { "example.notes": `active (${team})` },
      "agent-a": { "example.probe": `active (${tagBuild}; ${directA})`, "example.notes": `active (${tagBuild}; ${directA})` },
      "agent-b": { "example.probe": `active (${tagBuild})`, "example.notes": `active (${tagBuild})` },
    },
  },
  {
    name: "remove notes from server-tools",
    state: step6,
    expect: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `active (${tagBuild}; ${directA})` }, "agent-b": { "example.probe": `active (${tagBuild})` } },
  },
  {
    name: "agent-b disconnects",
    state: step7,
    expect: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `active (${tagBuild}; ${directA})` }, "agent-b": { "example.probe": `inactive agent_disconnected (${tagBuild})` } },
  },
  { name: "remove build from both while agent-b is disconnected", state: step8, expect: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `active (${directA})` }, "agent-b": {} } },
  {
    name: "agent-b reconnects and still has nothing assigned",
    state: settle(withAgent(step8, "agent-b", { connected: true, reconciled: true })),
    expect: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `active (${directA})` }, "agent-b": {} },
  },
  { name: "remove server-tools from agent-a", state: step9, expect: { controller: { "example.notes": `active (${team})` }, "agent-a": {}, "agent-b": {} } },
];

export interface ChangeCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly actor: string;
  readonly request: ChangeRequest;
  /** The API version the caller declared, when it is not the latest. */
  readonly apiVersion?: string;
  /** The result, or the error with its message left out. */
  readonly expect: { readonly result: unknown } | { readonly error: Readonly<Record<string, unknown>> };
  /** The table after an applied change, settled, when the case checks it. */
  readonly after?: Table;
}

const wasmOn = (agentId: string, environmentId: string, version = "1.0.0"): ExposureItem => ({
  pluginId: "example.probe",
  version,
  target: { kind: "agent", agentId, environmentId },
  runtime: "wasm",
  reach: { kind: "host-operations" },
});
const notesOn = (agentId: string, environmentId: string): ExposureItem => ({
  pluginId: "example.notes",
  version: "1.0.0",
  target: { kind: "agent", agentId, environmentId },
  runtime: "javascript",
  reach: { kind: "account", stores: ["agent"] },
});
const refused = (reason: string, names: readonly string[]) => ({ error: { code: "refused", reason, names } });
const put = (policy: string, plugins: readonly string[]): AssignmentChange => ({ kind: "policy.put", policy, plugins });
const replacement = { ...agent("agent-a2", "env-a", "linux"), state: "pending" as const, connected: false, reconciled: false, serverState: "unconfirmed" as const };

export const changeCases: readonly ChangeCase[] = [
  { name: "a user who is not a service owner cannot change placement", state: bound, actor: "ben", request: { change: put("team", []) }, expect: { error: { code: "denied", reason: "not_owner" } } },
  { name: "creating an existing binding changes nothing", state: bound, actor: "ana", request: { change: { kind: "binding.create", policy: "team", selector: { kind: "controller" } } }, expect: { result: { outcome: "unchanged", revision: bound.revision } } },
  { name: "a binding to the Controller of a JavaScript plugin states what it can read", state: change(installed, put("team", ["example.notes"])), actor: "ana", request: { change: { kind: "binding.create", policy: "team", selector: { kind: "controller" } } }, expect: { result: { outcome: "confirmation_required", revision: 2, exposure: [{ pluginId: "example.notes", version: "1.0.0", target: { kind: "controller" }, runtime: "javascript", reach: { kind: "account", stores: ["controller"] } }] } } },
  {
    name: "binding a policy to a tag lists every Agent carrying it",
    state: change(installed, put("server-tools", ["example.probe"]), { kind: "agent.tags", agentId: "agent-a", tags: ["build"] }, { kind: "agent.tags", agentId: "agent-b", tags: ["build"] }),
    actor: "ana",
    request: { change: { kind: "binding.create", policy: "server-tools", selector: { kind: "tag", tag: "build" } } },
    expect: { result: { outcome: "confirmation_required", revision: 4, exposure: [wasmOn("agent-a", "env-a"), wasmOn("agent-b", "env-b")] } },
  },
  {
    name: "adding a plugin to a bound policy lists every target the policy reaches, and nothing already placed",
    state: bound,
    actor: "ana",
    request: { change: put("server-tools", ["example.probe", "example.notes"]) },
    expect: { result: { outcome: "confirmation_required", revision: bound.revision, exposure: [notesOn("agent-a", "env-a"), notesOn("agent-b", "env-b")] } },
  },
  {
    name: "giving an Agent a tag lists what the tag's bindings bring",
    state: change(bound, { kind: "agent.tags", agentId: "agent-b", tags: [] }),
    actor: "ana",
    request: { change: { kind: "agent.tags", agentId: "agent-b", tags: ["build"] } },
    expect: { result: { outcome: "confirmation_required", revision: bound.revision + 1, exposure: [wasmOn("agent-b", "env-b")] } },
  },
  {
    name: "a confirmation that differs from the listed exposure is refused",
    state: bound,
    actor: "ana",
    request: { change: put("server-tools", ["example.probe", "example.notes"]), confirm: [notesOn("agent-a", "env-a")] },
    expect: refused("stale_confirmation", []),
  },
  {
    name: "a confirmed change is applied as one new revision",
    state: bound,
    actor: "ana",
    request: { change: put("server-tools", ["example.probe", "example.notes"]), confirm: [notesOn("agent-a", "env-a"), notesOn("agent-b", "env-b")] },
    expect: { result: { outcome: "applied", revision: bound.revision + 1 } },
  },
  { name: "removing a binding withdraws without confirmation", state: bound, actor: "ana", request: { change: { kind: "binding.remove", id: directA } }, expect: { result: { outcome: "applied", revision: bound.revision + 1 } }, after: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `active (${tagBuild})` }, "agent-b": { "example.probe": `active (${tagBuild})` } } },
  { name: "deleting a policy that still has bindings is refused with them", state: bound, actor: "ana", request: { change: { kind: "policy.delete", policy: "server-tools" } }, expect: refused("policy_in_use", [tagBuild, directA]) },
  { name: "removing a plugin a policy includes is refused with the policies", state: bound, actor: "ana", request: { change: { kind: "plugin.remove", pluginId: "example.probe" } }, expect: refused("plugin_in_policy", ["server-tools"]) },
  { name: "a policy can include only installed plugins", state: bound, actor: "ana", request: { change: put("team", ["example.absent"]) }, expect: refused("unknown_plugin", ["example.absent"]) },
  { name: "a binding to an unknown Agent is refused", state: bound, actor: "ana", request: { change: { kind: "binding.create", policy: "team", selector: { kind: "agent", agentId: "agent-z" } } }, expect: refused("unknown_agent", ["agent-z"]) },
  { name: "removing an unknown binding is refused", state: bound, actor: "ana", request: { change: { kind: "binding.remove", id: bindingId("team", { kind: "tag", tag: "build" }) } }, expect: refused("unknown_binding", ["team:tag:build"]) },
  {
    name: "an upgrade incompatible with an assigned Agent is refused and keeps the pin",
    state: bound,
    actor: "ana",
    request: { change: { kind: "plugin.pin", pluginId: "example.probe", version: "2.0.0" } },
    expect: refused("incompatible_upgrade", ["agent-a"]),
  },
  {
    name: "the same upgrade is refused while agent-a is disconnected, from its last reported runtime",
    state: withAgent(bound, "agent-a", { connected: false, reconciled: false }),
    actor: "ana",
    request: { change: { kind: "plugin.pin", pluginId: "example.probe", version: "2.0.0" } },
    expect: refused("incompatible_upgrade", ["agent-a"]),
  },
  {
    name: "an upgrade that cannot be checked against an assigned Agent is refused",
    state: withAgent(bound, "agent-b", { runtime: undefined } as unknown as Partial<typeof bound.agents[number]>),
    actor: "ana",
    request: { change: { kind: "plugin.pin", pluginId: "example.probe", version: "1.1.0" } },
    expect: refused("runtime_unknown", ["agent-b"]),
  },
  { name: "an older version cannot be pinned, and the pinned one stays", state: change(bound, { kind: "plugin.pin", pluginId: "example.probe", version: "1.1.0" }), actor: "ana", request: { change: { kind: "plugin.pin", pluginId: "example.probe", version: "1.0.0" } }, expect: refused("incompatible_upgrade", ["example.probe@1.1.0"]) },
  { name: "an older version that was never kept is refused as older, not as unknown", state: bound, actor: "ana", request: { change: { kind: "plugin.pin", pluginId: "example.probe", version: "0.8.0" } }, expect: refused("incompatible_upgrade", ["example.probe@1.0.0"]) },
  { name: "a version that is not installed cannot be pinned", state: bound, actor: "ana", request: { change: { kind: "plugin.pin", pluginId: "example.probe", version: "9.0.0" } }, expect: refused("unknown_version", ["example.probe@9.0.0"]) },
  {
    name: "a compatible upgrade lists every target where the new version will run",
    state: bound,
    actor: "ana",
    request: { change: { kind: "plugin.pin", pluginId: "example.probe", version: "1.1.0" } },
    expect: { result: { outcome: "confirmation_required", revision: bound.revision, exposure: [wasmOn("agent-a", "env-a", "1.1.0"), wasmOn("agent-b", "env-b", "1.1.0")] } },
  },
  {
    name: "approving a second Agent for a server replaces the first and moves its tags and direct bindings",
    state: { ...bound, agents: [...bound.agents, replacement] },
    actor: "ana",
    request: { change: { kind: "agent.approve", agentId: "agent-a2" }, confirm: [wasmOn("agent-a2", "env-a")] },
    expect: { result: { outcome: "applied", revision: bound.revision + 1 } },
    after: { controller: { "example.notes": `active (${team})` }, "agent-b": { "example.probe": `active (${tagBuild})` }, "agent-a2": { "example.probe": `inactive agent_disconnected (${tagBuild}; server-tools:agent:agent-a2)` } },
  },
  { name: "only a pending Agent can be approved", state: bound, actor: "ana", request: { change: { kind: "agent.approve", agentId: "agent-a" } }, expect: refused("agent_not_pending", ["agent-a"]) },
  {
    name: "confirming a target's wider reach is an applied revision",
    state: { ...bound, controller: { ...bound.controller, reach: ["controller", "agent"] } },
    actor: "ana",
    request: { change: { kind: "reach.confirm", target: { kind: "controller" }, stores: ["agent"] } },
    expect: { result: { outcome: "applied", revision: bound.revision + 1 } },
    after: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `active (${tagBuild}; ${directA})` }, "agent-b": { "example.probe": `active (${tagBuild})` } },
  },
];

/** `agent-a`'s server now reports `env-a2`: an owner approves the new identity explicitly. */
export const changedServer: ControllerModel = withAgent(bound, "agent-a", { serverState: "changed", observedServer: { environmentId: "env-a2", label: "Server env-a2", platform: "linux" } });

export const identityCases: readonly ChangeCase[] = [
  {
    name: "approving a changed server identity lists what the Agent will run for the new server",
    state: changedServer,
    actor: "ana",
    request: { change: { kind: "agent.identity", agentId: "agent-a", environmentId: "env-a2" } },
    expect: { result: { outcome: "confirmation_required", revision: bound.revision, exposure: [wasmOn("agent-a", "env-a2")] } },
  },
  {
    name: "once confirmed the Agent serves the new server, unconfirmed until a pairing through it",
    state: changedServer,
    actor: "ana",
    request: { change: { kind: "agent.identity", agentId: "agent-a", environmentId: "env-a2" }, confirm: [wasmOn("agent-a", "env-a2")] },
    expect: { result: { outcome: "applied", revision: bound.revision + 1 } },
    after: { controller: { "example.notes": `active (${team})` }, "agent-a": { "example.probe": `inactive server_unconfirmed (${tagBuild}; ${directA})` }, "agent-b": { "example.probe": `active (${tagBuild})` } },
  },
  { name: "an identity the Agent has not reported cannot be approved", state: changedServer, actor: "ana", request: { change: { kind: "agent.identity", agentId: "agent-a", environmentId: "env-x" } }, expect: refused("identity_unreported", ["agent-a"]) },
  { name: "an Agent whose server did not change has no identity to approve", state: bound, actor: "ana", request: { change: { kind: "agent.identity", agentId: "agent-a", environmentId: "env-a" } }, expect: refused("identity_unreported", ["agent-a"]) },
  {
    name: "an identity another Agent is approved for is refused",
    state: withAgent(bound, "agent-a", { serverState: "changed", observedServer: { environmentId: "env-b", label: "Server env-b", platform: "darwin" } }),
    actor: "ana",
    request: { change: { kind: "agent.identity", agentId: "agent-a", environmentId: "env-b" } },
    expect: refused("identity_in_use", ["agent-b"]),
  },
  { name: "a user who is not a service owner cannot approve an identity", state: changedServer, actor: "ben", request: { change: { kind: "agent.identity", agentId: "agent-a", environmentId: "env-a2" } }, expect: { error: { code: "denied", reason: "not_owner" } } },
];

/** What ends when an owner approves a changed identity or revokes an Agent: the pairings it held, each session recorded until the holder acknowledges deleting it. */
export const pairingEnds = [
  {
    name: "approving a changed identity ends the pairings held for the old server",
    state: changedServer,
    request: { change: { kind: "agent.identity", agentId: "agent-a", environmentId: "env-a2" }, confirm: [wasmOn("agent-a", "env-a2")] } as ChangeRequest,
    pairings: ["pair-ana-b", "pair-ben-b"],
    sessions: [{ userId: "ana", environmentId: "env-a", sessionId: "session-ana-a", state: "deletion_unconfirmed" }],
  },
  {
    name: "revoking an Agent ends every pairing it held",
    state: bound,
    request: { change: { kind: "agent.revoke", agentId: "agent-b" } } as ChangeRequest,
    pairings: ["pair-ana-a"],
    sessions: [
      { userId: "ana", environmentId: "env-b", sessionId: "session-ana-b", state: "deletion_unconfirmed" },
      { userId: "ben", environmentId: "env-b", sessionId: "session-ben-b", state: "deletion_unconfirmed" },
    ],
  },
] as const;

export interface VisibilityCase {
  readonly name: string;
  readonly userId: string;
  readonly pairings: readonly PairingModel[];
  /** The targets the user sees, keyed as in a table. */
  readonly expect: readonly string[];
}

/** Users who are not service owners see the Controller and the Agents whose servers they have paired. */
export const visibilityCases: readonly VisibilityCase[] = [
  { name: "a service owner sees every target", userId: "ana", pairings: [], expect: ["controller", "agent-a", "agent-b"] },
  { name: "Ben sees the Controller and agent-b, whose server he paired", userId: "ben", pairings: pairings.filter((pairing) => pairing.userId === "ben"), expect: ["controller", "agent-b"] },
  { name: "a user with no pairings sees the Controller", userId: "cam", pairings: [], expect: ["controller"] },
];

export interface AvailabilityCase {
  readonly name: string;
  readonly enabled: readonly string[];
  readonly pairings: readonly PairingModel[];
  readonly expect: Readonly<Record<string, readonly string[]>>;
}

/** Where each plugin is active for a user, which the extension runtime gives each contribution. */
export const availabilityCases: readonly AvailabilityCase[] = [
  { name: "Ana uses notes on the Controller and probe on both Agents", enabled: ["example.notes", "example.probe"], pairings: pairings.filter((pairing) => pairing.userId === "ana"), expect: { "example.notes": ["controller"], "example.probe": ["agent-a", "agent-b"] } },
  { name: "Ben uses probe only where he paired", enabled: ["example.notes", "example.probe"], pairings: pairings.filter((pairing) => pairing.userId === "ben"), expect: { "example.notes": ["controller"], "example.probe": ["agent-b"] } },
  { name: "a plugin disabled for the user is not offered", enabled: ["example.notes"], pairings: pairings.filter((pairing) => pairing.userId === "ben"), expect: { "example.notes": ["controller"] } },
];

export const placementState = bound;
