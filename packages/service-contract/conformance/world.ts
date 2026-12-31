// The synthetic world of the plugin policies walkthrough: two T3 Code servers `env-a` and
// `env-b` with the Agents `agent-a` and `agent-b`, the service owner Ana, the user Ben, and the
// plugins `example.notes` (JavaScript, a Controller job) and `example.probe` (WebAssembly,
// requires `server-host`, a thread tool). Fixtures build their states from these pieces.
import { applyChange, assignedPlugins, BACKEND_CONTRACT_VERSION, failedRequirement, pinnedRelease, reachConfirmed } from "../src/index.ts";
import type {
  AgentModel,
  AssignmentChange,
  PersonCallerModel,
  ControllerModel,
  InstalledPlugin,
  OperationDescriptor,
  PairingModel,
  PluginRelease,
  PluginVersion,
  ResolvedTarget,
  Runtime,
} from "../src/index.ts";

export const runtime = (platform: string, arch: string, node = "26.14.0"): Runtime => ({
  platform,
  arch,
  node,
  kiroshi: "0.1.0",
  hostApi: "1.0.0",
  backendContracts: [BACKEND_CONTRACT_VERSION],
});

export const controllerRuntime = runtime("linux", "x64");

const summarize: OperationDescriptor = {
  name: "example.notes/v1/summarize",
  pluginId: "example.notes",
  version: "1.0.0",
  input: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"], additionalProperties: false },
  result: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false },
  access: ["state.read"],
  thread: "none",
};

const inspect = (version: string): OperationDescriptor => ({
  name: "example.probe/v1/inspect",
  pluginId: "example.probe",
  version,
  input: { type: "object", properties: {}, additionalProperties: false },
  result: { type: "object", properties: { files: { type: "integer" } }, required: ["files"], additionalProperties: false },
  access: ["thread.read"],
  thread: "required",
  tool: { name: "inspect", target: "thread-server" },
});

const probeRelease = (version: string, os?: readonly string[]): PluginRelease => ({
  version,
  runtime: "wasm",
  requirements: { hostApi: "^1.0.0", backendContract: "1.0", requires: ["server-host"], ...(os && { os }) },
  places: ["server"],
  operations: [inspect(version)],
});

/** `example.notes` 1.0.0: a JavaScript backend with no requirements beyond the host API. */
export const notes: InstalledPlugin = {
  pluginId: "example.notes",
  version: "1.0.0",
  releases: [{ version: "1.0.0", runtime: "javascript", requirements: { hostApi: "^1.0.0", backendContract: "1.0", node: ">=26" }, places: ["controller"], operations: [summarize] }],
};

/** `example.probe` 1.0.0, with 1.1.0 trusted for an upgrade and 2.0.0, whose `os` field admits only macOS. */
export const probe: InstalledPlugin = {
  pluginId: "example.probe",
  version: "1.0.0",
  releases: [probeRelease("1.0.0"), probeRelease("1.1.0"), probeRelease("2.0.0", ["darwin"])],
};

export const agent = (agentId: string, environmentId: string, platform: string, overrides: Partial<AgentModel> = {}): AgentModel => ({
  agentId,
  state: "approved",
  server: { environmentId, label: `Server ${environmentId}`, platform },
  tags: [],
  connected: true,
  reconciled: true,
  serverState: "confirmed",
  runtime: runtime(platform, "x64"),
  reach: ["agent"],
  active: [],
  ...overrides,
});

export const pairings: readonly PairingModel[] = [
  { pairingId: "pair-ana-a", userId: "ana", environmentId: "env-a", sessionId: "session-ana-a", holder: "agent-a" },
  { pairingId: "pair-ana-b", userId: "ana", environmentId: "env-b", sessionId: "session-ana-b", holder: "agent-b" },
  { pairingId: "pair-ben-b", userId: "ben", environmentId: "env-b", sessionId: "session-ben-b", holder: "agent-b" },
];

/** Both plugins installed and trusted, both Agents approved and confirmed, nothing bound. */
export const installed: ControllerModel = {
  revision: 1,
  owners: ["ana"],
  controller: { runtime: controllerRuntime, reach: ["controller"], active: [] },
  confirmedReach: {},
  plugins: [notes, probe],
  policies: [],
  bindings: [],
  agents: [agent("agent-a", "env-a", "linux"), agent("agent-b", "env-b", "darwin")],
  pairings,
  sessions: [],
};


const allGrants = { "example.notes": ["state.read"], "example.probe": ["thread.read"] };

export const ana: PersonCallerModel = {
  kind: "user",
  userId: "ana",
  authentication: "ok",
  enabled: ["example.notes", "example.probe"],
  grants: allGrants,
  pairings: pairings.filter((pairing) => pairing.userId === "ana"),
};

export const ben: PersonCallerModel = { ...ana, userId: "ben", pairings: pairings.filter((pairing) => pairing.userId === "ben") };

/**
 * The state once every connected, ready target has installed and reported its assignment: each
 * reports the pinned version of every assigned plugin it can run and has acknowledged the
 * current revision. A disconnected Agent keeps what it last reported.
 */
export function settle(state: ControllerModel): ControllerModel {
  const report = (agent: AgentModel | undefined): readonly PluginVersion[] => {
    const target: ResolvedTarget = agent === undefined ? { kind: "controller" } : { kind: "agent", agentId: agent.agentId, environmentId: agent.server.environmentId };
    const facts = agent ?? state.controller;
    return [...assignedPlugins(state, agent).keys()].flatMap((pluginId) => {
      const plugin = state.plugins.find((candidate) => candidate.pluginId === pluginId)!;
      const release = pinnedRelease(plugin);
      const runs = (facts.runtime === undefined || failedRequirement(release, facts.runtime, agent !== undefined) === undefined) && (release.runtime === "wasm" || reachConfirmed(state, target, facts.reach));
      return runs ? [{ pluginId, version: plugin.version }] : [];
    });
  };
  const settled = (agent: AgentModel): boolean => agent.state === "approved" && agent.connected && agent.reconciled && agent.serverState === "confirmed";
  return {
    ...state,
    controller: { ...state.controller, active: report(undefined) },
    agents: state.agents.map((agent) => (settled(agent) ? { ...agent, active: report(agent), acknowledgedRevision: state.revision } : agent)),
  };
}

/** Applies owner changes in order, confirming each listed exposure, and settles after each. Throws on a refusal. */
export function change(state: ControllerModel, ...changes: readonly AssignmentChange[]): ControllerModel {
  let current = state;
  for (const next of changes) {
    let outcome = applyChange(current, { userId: "ana" }, { change: next });
    if (outcome.outcome === "result" && outcome.result.outcome === "confirmation_required") {
      outcome = applyChange(current, { userId: "ana" }, { change: next, confirm: outcome.result.exposure });
    }
    if (outcome.outcome === "error") throw new Error(`${next.kind} refused: ${JSON.stringify(outcome.error)}`);
    current = settle(outcome.state);
  }
  return current;
}

export const withAgent = (state: ControllerModel, agentId: string, overrides: Partial<AgentModel>): ControllerModel => ({
  ...state,
  agents: state.agents.map((candidate) => (candidate.agentId === agentId ? { ...candidate, ...overrides } : candidate)),
});

/** Policies `team` (notes) and `server-tools` (probe); `team` bound to the Controller; both Agents tagged `build`; `server-tools` bound to the tag and directly to `agent-a`. */
export const bound: ControllerModel = change(
  installed,
  { kind: "policy.put", policy: "team", plugins: ["example.notes"] },
  { kind: "policy.put", policy: "server-tools", plugins: ["example.probe"] },
  { kind: "binding.create", policy: "team", selector: { kind: "controller" } },
  { kind: "agent.tags", agentId: "agent-a", tags: ["build"] },
  { kind: "agent.tags", agentId: "agent-b", tags: ["build"] },
  { kind: "binding.create", policy: "server-tools", selector: { kind: "tag", tag: "build" } },
  { kind: "binding.create", policy: "server-tools", selector: { kind: "agent", agentId: "agent-a" } },
);
