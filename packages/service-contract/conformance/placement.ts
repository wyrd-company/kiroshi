// Placement from API 1.2: `everywhere` bindings, the policies the Controller manages, places an
// owner confirms later, pins that only go forward, and what a caller of an earlier version meets.
import type { AssignmentChange, ChangeRequest, ControllerModel, ExposureItem, InstalledPlugin, PolicyList, Store } from "../src/index.ts";
import type { ChangeCase, Table } from "./assignment.ts";
import { agent, bound, change, installed, runtime, settle, withAgent } from "./world.ts";

const probeOn = (agentId: string, environmentId: string, version = "1.0.0"): ExposureItem => ({ pluginId: "example.probe", version, target: { kind: "agent", agentId, environmentId }, runtime: "wasm", reach: { kind: "host-operations" } });
const notesOnController: ExposureItem = { pluginId: "example.notes", version: "1.0.0", target: { kind: "controller" }, runtime: "javascript", reach: { kind: "account", stores: ["controller"] } };
const refused = (reason: string, names: readonly string[], current: object = {}) => ({ error: { code: "refused", reason, names, ...current } });
const malformed = { error: { code: "invalid_input", reason: "malformed_request" } };
const place = (pluginId: string, places: Extract<AssignmentChange, { kind: "plugin.place" }>["places"]): AssignmentChange => ({ kind: "plugin.place", pluginId, places });
const everywhere: AssignmentChange = { kind: "binding.create", policy: "all", selector: { kind: "everywhere" } };
const asked = (state: ControllerModel, exposure: readonly ExposureItem[]) => ({ result: { outcome: "confirmation_required", revision: state.revision, exposure } });
const applied = (state: ControllerModel) => ({ result: { outcome: "applied", revision: state.revision + 1 } });
const of = (name: string, state: ControllerModel, next: AssignmentChange, expect: ChangeCase["expect"], more: Partial<ChangeCase> & { readonly confirm?: ChangeRequest["confirm"] } = {}): ChangeCase => {
  const { confirm, ...rest } = more;
  return { name, state, actor: "ana", request: { change: next, ...(confirm && { confirm }) }, expect, ...rest };
};

/** Both plugins in one policy, not bound yet, and then bound everywhere. */
const grouped = change(installed, { kind: "policy.put", policy: "all", plugins: ["example.notes", "example.probe"] });
export const boundEverywhere = change(grouped, everywhere);

/** `example.probe` at 2.0.0, which only macOS runs, bound everywhere: `agent-a` runs Linux and `agent-b` macOS. */
const macOnly = change({ ...grouped, plugins: grouped.plugins.map((plugin) => (plugin.pluginId === "example.probe" ? { ...plugin, version: "2.0.0" } : plugin)) }, everywhere);
const onMac = (state: ControllerModel): ControllerModel => settle(withAgent(state, "agent-a", { runtime: runtime("darwin", "x64") }));
/** An owner named `agent-a`, which came back on a runtime that meets the requirement, and has not confirmed it there. */
const met = onMac(change({ ...installed, plugins: macOnly.plugins }, { kind: "policy.put", policy: "mac", plugins: ["example.probe"] }, { kind: "binding.create", policy: "mac", selector: { kind: "agent", agentId: "agent-a" } }));
/** The same for an owner who runs the plugin everywhere it can. */
const fitted = onMac(change({ ...installed, plugins: macOnly.plugins }, place("example.probe", "everywhere")));
const confirmA: AssignmentChange = { kind: "placement.confirm", pluginId: "example.probe", version: "2.0.0", target: { kind: "agent", agentId: "agent-a", environmentId: "env-a" }, reach: { kind: "host-operations" } };

/** A server that asks to join. */
const joining = { ...agent("agent-c", "env-c", "linux"), state: "pending" as const };
const waiting: ControllerModel = { ...boundEverywhere, agents: [...boundEverywhere.agents, joining] };

/** `example.probe` placed by the Controller's own policy. */
const managed = change(installed, place("example.probe", "everywhere"));
/** The same plugin in an owner's policy too. */
const shared = change(managed, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe"] });

/** A plugin with only a browser bundle, which runs no code on its target. */
export const theme: InstalledPlugin = { pluginId: "example.theme", version: "1.0.0", releases: [{ version: "1.0.0", runtime: null, requirements: { hostApi: "^1.0.0", backendContract: "1.0" }, places: ["controller"], operations: [] }] };
const themed: ControllerModel = { ...installed, plugins: [...installed.plugins, theme] };

/** The Controller and an Agent under one account (combined mode), so JavaScript on the Controller can read both stores. */
const combined = (state: ControllerModel): ControllerModel => settle({ ...state, controller: { ...state.controller, reach: ["controller", "agent"] } });
/** A second plugin with a JavaScript backend for the Controller. */
const digest: InstalledPlugin = { ...installed.plugins[0]!, pluginId: "example.digest", releases: [{ ...installed.plugins[0]!.releases[0]!, operations: [] }] };
const digestReading = (...stores: readonly Store[]): ExposureItem => ({ ...notesOnController, pluginId: "example.digest", reach: { kind: "account", stores } });
const notesReading = (...stores: readonly Store[]): ExposureItem => ({ ...notesOnController, reach: { kind: "account", stores } });
const both: ControllerModel = { ...installed, plugins: [...installed.plugins, digest], policies: [{ name: "two", plugins: ["example.notes", "example.digest"] }] };
/** The same plugin runs everywhere, and a version is kept beside it that is meant for the Controller alone. */
const [release] = digest.releases;
const withdrawing = change({ ...installed, plugins: [...installed.plugins, { ...digest, releases: [{ ...release!, places: ["controller", "server"] }, { ...release!, version: "1.1.0", places: ["controller"] }] }] }, place("example.digest", "everywhere"));
/** `example.notes` ran on the Controller before a change of roles let it read the Agent's store. */
const roleChanged = combined({ ...bound, plugins: [...bound.plugins, digest] });
/** `example.notes` waits on the combined Controller, which has begun to meet its requirements. */
const unfit = change(combined({ ...installed, controller: { ...installed.controller, runtime: runtime("linux", "x64", "22.0.0") } }), place("example.notes", [{ kind: "controller" }]));
const fits = settle({ ...unfit, controller: { ...unfit.controller, runtime: installed.controller.runtime } });

/** A tag can be named `everywhere`: its binding is one that every API version knows. */
const tagged = change(installed, { kind: "policy.put", policy: "team", plugins: ["example.probe"] }, { kind: "agent.tags", agentId: "agent-b", tags: ["everywhere"] }, { kind: "binding.create", policy: "team", selector: { kind: "tag", tag: "everywhere" } });

export const placementCases: readonly ChangeCase[] = [
  of("binding a policy everywhere lists each plugin on the kinds of target it is meant to run on", grouped, everywhere, asked(grouped, [notesOnController, probeOn("agent-a", "env-a"), probeOn("agent-b", "env-b")])),
  of("an everywhere binding leaves out a target that has never met a plugin's requirements", { ...grouped, plugins: macOnly.plugins }, everywhere, applied(grouped), {
    confirm: [notesOnController, probeOn("agent-b", "env-b", "2.0.0")],
    after: { controller: { "example.notes": "active (all:everywhere)" }, "agent-a": {}, "agent-b": { "example.probe": "active (all:everywhere)" } },
  }),
  of("approving a server lists what everywhere bindings bring to it", waiting, { kind: "agent.approve", agentId: "agent-c" }, asked(waiting, [probeOn("agent-c", "env-c")])),
  of("a place that began to meet the requirements by itself is confirmed as it was shown", met, confirmA, applied(met), {
    after: { controller: {}, "agent-a": { "example.probe": "active (mac:agent:agent-a)" }, "agent-b": {} },
  }),
  of("confirming a version that is no longer the pinned one is refused with the current list", met, { ...confirmA, version: "1.0.0" } as AssignmentChange, refused("exposure_unconfirmed", ["example.probe"], { exposure: [probeOn("agent-a", "env-a", "2.0.0")], revision: met.revision })),
  of("confirming a place the plugin no longer has is refused with an empty list", macOnly, confirmA, refused("exposure_unconfirmed", ["example.probe"], { exposure: [], revision: macOnly.revision })),
  of("confirming a place twice changes nothing", change(met, confirmA), confirmA, { result: { outcome: "unchanged", revision: met.revision + 1 } }),
  of("a place of an unknown plugin cannot be confirmed", met, { ...confirmA, pluginId: "example.absent" } as AssignmentChange, refused("unknown_plugin", ["example.absent"])),
  of("a place on an unknown Agent cannot be confirmed", met, { ...confirmA, target: { kind: "agent", agentId: "agent-z", environmentId: "env-z" } } as AssignmentChange, refused("unknown_agent", ["agent-z"])),

  of("running a plugin everywhere lists where its code will run", installed, place("example.probe", "everywhere"), asked(installed, [probeOn("agent-a", "env-a"), probeOn("agent-b", "env-b")])),
  of("choosing places replaces everywhere and withdraws the plugin from the others", managed, place("example.probe", [{ kind: "agent", agentId: "agent-b" }]), applied(managed), {
    after: { controller: {}, "agent-a": {}, "agent-b": { "example.probe": "active (managed-1:agent:agent-b)" } },
  }),
  of("a place that a plugin came to by running everywhere stays when an owner then chooses it", fitted, place("example.probe", [{ kind: "agent", agentId: "agent-a" }]), applied(fitted), {
    after: { controller: {}, "agent-a": { "example.probe": "active (managed-1:agent:agent-a)" }, "agent-b": {} },
  }),
  of("the places a plugin already has change nothing", managed, place("example.probe", "everywhere"), { result: { outcome: "unchanged", revision: managed.revision } }),
  of("an empty list of places withdraws the plugin", managed, place("example.probe", []), applied(managed), { after: { controller: {}, "agent-a": {}, "agent-b": {} } }),
  of("a plugin without a backend is placed with nothing to confirm, and needs no report from its target", themed, place("example.theme", "everywhere"), applied(themed), {
    after: { controller: { "example.theme": "active (managed-1:everywhere)" }, "agent-a": {}, "agent-b": {} },
  }),
  of("an unknown plugin cannot be placed", installed, place("example.absent", "everywhere"), refused("unknown_plugin", ["example.absent"])),
  of("a plugin cannot be placed on an unknown Agent", installed, place("example.probe", [{ kind: "agent", agentId: "agent-z" }]), refused("unknown_agent", ["agent-z"])),

  of("one confirmed list that names both stores runs a plugin in combined mode", combined(installed), place("example.notes", "everywhere"), applied(installed), {
    confirm: [notesReading("controller", "agent")],
    after: { controller: { "example.notes": "active (managed-1:everywhere)" }, "agent-a": {}, "agent-b": {} },
  }),
  of("a list that shows every JavaScript plugin of the target confirms its reach for all of them", combined(both), { kind: "binding.create", policy: "two", selector: { kind: "controller" } }, applied(both), {
    confirm: [notesReading("controller", "agent"), digestReading("controller", "agent")],
    after: { controller: { "example.notes": "active (two:controller)", "example.digest": "active (two:controller)" }, "agent-a": {}, "agent-b": {} },
  }),
  of("a list that leaves out a plugin which a change of roles holds releases neither", roleChanged, place("example.digest", "everywhere"), applied(roleChanged), {
    confirm: [digestReading("controller", "agent")],
    after: { controller: { "example.notes": "inactive exposure_unconfirmed (team:controller)", "example.digest": "inactive exposure_unconfirmed (managed-1:everywhere)" }, "agent-a": { "example.probe": "active (server-tools:tag:build; server-tools:agent:agent-a)" }, "agent-b": { "example.probe": "active (server-tools:tag:build)" } },
  }),
  of("confirming a place with both stores runs the plugin there", fits, { kind: "placement.confirm", pluginId: "example.notes", version: "1.0.0", target: { kind: "controller" }, reach: { kind: "account", stores: ["controller", "agent"] } }, applied(fits), {
    after: { controller: { "example.notes": "active (managed-1:controller)" }, "agent-a": {}, "agent-b": {} },
  }),

  of("a managed policy's plugins cannot be replaced", managed, { kind: "policy.put", policy: "managed-1", plugins: [] }, refused("managed_policy", ["managed-1"])),
  of("a managed policy cannot be deleted", managed, { kind: "policy.delete", policy: "managed-1" }, refused("managed_policy", ["managed-1"])),
  of("a managed policy cannot be bound", managed, { kind: "binding.create", policy: "managed-1", selector: { kind: "controller" } }, refused("managed_policy", ["managed-1"])),
  of("a managed policy's binding cannot be removed", managed, { kind: "binding.remove", id: "managed-1:everywhere" }, refused("managed_policy", ["managed-1"])),
  of("removing a plugin removes its managed policy and that policy's bindings", managed, { kind: "plugin.remove", pluginId: "example.probe" }, applied(managed), { after: { controller: {}, "agent-a": {}, "agent-b": {} } }),
  of("removing a plugin that an owner's policy includes names only that policy", shared, { kind: "plugin.remove", pluginId: "example.probe" }, refused("plugin_in_policy", ["server-tools"])),

  of("a version that is not meant for servers any more is refused with each one it would leave", withdrawing, { kind: "plugin.pin", pluginId: "example.digest", version: "1.1.0" }, refused("incompatible_upgrade", ["agent-a", "agent-b"])),
  of("it is refused with a server that an owner chose too", change(withdrawing, place("example.digest", [{ kind: "agent", agentId: "agent-b" }])), { kind: "plugin.pin", pluginId: "example.digest", version: "1.1.0" }, refused("incompatible_upgrade", ["agent-b"])),
  of("it is pinned once an owner runs the plugin on the Controller alone", change(withdrawing, place("example.digest", [{ kind: "controller" }])), { kind: "plugin.pin", pluginId: "example.digest", version: "1.1.0" }, { result: { outcome: "applied", revision: withdrawing.revision + 2 } }, {
    confirm: [{ ...digestReading("controller"), version: "1.1.0" }],
    after: { controller: { "example.digest": "active (managed-1:controller)" }, "agent-a": {}, "agent-b": {} },
  }),
  of("a version that a target of an everywhere binding cannot run is refused with that target", managed, { kind: "plugin.pin", pluginId: "example.probe", version: "2.0.0" }, refused("incompatible_upgrade", ["agent-a"])),

  of("a caller of API 1.1 cannot name an everywhere binding", grouped, everywhere, malformed, { apiVersion: "1.1" }),
  of("a caller of API 1.1 cannot remove an everywhere binding", boundEverywhere, { kind: "binding.remove", id: "all:everywhere" }, malformed, { apiVersion: "1.1" }),
  of("a caller of API 1.1 cannot place a plugin", installed, place("example.probe", "everywhere"), malformed, { apiVersion: "1.1" }),
  of("a caller of API 1.1 cannot confirm a place", met, confirmA, malformed, { apiVersion: "1.1" }),
  of("a caller of API 1.1 cannot change a policy with an everywhere binding", boundEverywhere, { kind: "policy.put", policy: "all", plugins: [] }, refused("policy_in_use", ["all"]), { apiVersion: "1.1" }),
  of("a caller of API 1.1 cannot delete a policy with an everywhere binding", boundEverywhere, { kind: "policy.delete", policy: "all" }, refused("policy_in_use", ["all"]), { apiVersion: "1.1" }),
  of("a caller of API 1.1 reads a managed policy's refusal as one it knows", managed, { kind: "policy.delete", policy: "managed-1" }, refused("policy_in_use", ["managed-1"]), { apiVersion: "1.1" }),
  of("a caller of API 1.1 removes the binding of a tag named everywhere", tagged, { kind: "binding.remove", id: "team:tag:everywhere" }, applied(tagged), { apiVersion: "1.1", after: { controller: {}, "agent-a": {}, "agent-b": {} } }),
  of("a caller of API 1.1 changes other policies as before", boundEverywhere, { kind: "policy.put", policy: "team", plugins: ["example.notes"] }, applied(boundEverywhere), { apiVersion: "1.1" }),
];

export interface PlacementStep {
  readonly name: string;
  readonly state: ControllerModel;
  readonly expect: Table;
}

/** What a target's own runtime does to an everywhere binding, with no change by an owner. */
export const everywhereSteps: readonly PlacementStep[] = [
  {
    name: "a target that begins to meet the requirements runs a plugin that runs everywhere",
    state: fitted,
    expect: { controller: {}, "agent-a": { "example.probe": "active (managed-1:everywhere)" }, "agent-b": { "example.probe": "active (managed-1:everywhere)" } },
  },
  {
    name: "a confirmed target that stops meeting them keeps the plugin, inactive with the reason",
    state: withAgent(macOnly, "agent-b", { runtime: runtime("linux", "x64") }),
    expect: { controller: { "example.notes": "active (all:everywhere)" }, "agent-a": {}, "agent-b": { "example.probe": "inactive incompatible (all:everywhere)" } },
  },
  {
    name: "an Agent an owner bound directly before it met the requirements waits for an owner",
    state: met,
    expect: { controller: {}, "agent-a": { "example.probe": "inactive exposure_unconfirmed (mac:agent:agent-a)" }, "agent-b": {} },
  },
  {
    name: "a plugin without a backend is not active while its trust is revoked",
    state: change({ ...themed, plugins: [...installed.plugins, { ...theme, releases: [{ ...theme.releases[0]!, revoked: true }] }] }, place("example.theme", "everywhere")),
    expect: { controller: { "example.theme": "inactive reconciling (managed-1:everywhere)" }, "agent-a": {}, "agent-b": {} },
  },
  {
    name: "a change of roles after a confirmed list asks again",
    state: combined(bound),
    expect: { controller: { "example.notes": "inactive exposure_unconfirmed (team:controller)" }, "agent-a": { "example.probe": "active (server-tools:tag:build; server-tools:agent:agent-a)" }, "agent-b": { "example.probe": "active (server-tools:tag:build)" } },
  },
  {
    name: "records from before places were confirmed one by one keep running their plugins",
    state: (({ confirmedPlaces: _none, ...records }) => records)(bound),
    expect: { controller: { "example.notes": "active (team:controller)" }, "agent-a": { "example.probe": "active (server-tools:tag:build; server-tools:agent:agent-a)" }, "agent-b": { "example.probe": "active (server-tools:tag:build)" } },
  },
];

/** `example.probe` everywhere, and in an owner's policy bound to `agent-b` alone. */
const mixed = change(shared, { kind: "binding.create", policy: "server-tools", selector: { kind: "agent", agentId: "agent-b" } });

export interface EarlierCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly apiVersion: string;
  readonly policies: PolicyList;
  readonly assignment: Table;
}

/** What each API version reads of the same placement. */
export const earlierCases: readonly EarlierCase[] = [
  {
    name: "API 1.2 reads the everywhere binding and which policy is managed",
    state: mixed,
    apiVersion: "1.2",
    policies: { revision: mixed.revision, policies: mixed.policies, bindings: mixed.bindings },
    assignment: { controller: {}, "agent-a": { "example.probe": "active (managed-1:everywhere)" }, "agent-b": { "example.probe": "active (managed-1:everywhere; server-tools:agent:agent-b)" } },
  },
  {
    name: "API 1.1 reads the same placement without either",
    state: mixed,
    apiVersion: "1.1",
    policies: {
      revision: mixed.revision,
      policies: [{ name: "managed-1", plugins: ["example.probe"] }, { name: "server-tools", plugins: ["example.probe"] }],
      bindings: [{ id: "server-tools:agent:agent-b", policy: "server-tools", selector: { kind: "agent", agentId: "agent-b" } }],
    },
    assignment: { controller: {}, "agent-a": { "example.probe": "active (managed-1:agent:agent-a)" }, "agent-b": { "example.probe": "active (server-tools:agent:agent-b)" } },
  },
  {
    name: "API 1.1 reads the binding of a tag named everywhere as it is",
    state: tagged,
    apiVersion: "1.1",
    policies: { revision: tagged.revision, policies: tagged.policies, bindings: tagged.bindings },
    assignment: { controller: {}, "agent-a": {}, "agent-b": { "example.probe": "active (team:tag:everywhere)" } },
  },
];

