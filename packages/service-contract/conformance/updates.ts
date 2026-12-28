// Updating an installed plugin: what an owner reads of a staged newer version, the targets that
// cannot run it, and one request that pins it, answered once.
import type { BlockedTarget, ChangeActor, ControllerModel, ExposureItem, PlaceOption, PluginAddResult, PluginRelease, PluginUpdateRequest, StagedUpdate, UpdateContext, UpdateOffer } from "../src/index.ts";
import type { Table } from "./assignment.ts";
import { agent, bound, change } from "./world.ts";

const release: PluginRelease = { version: "1.2.0", runtime: "javascript", requirements: { hostApi: "^1.0.0", backendContract: "1.0" }, places: ["controller", "server"], operations: [] };
const newer: PluginRelease = { ...release, version: "1.3.0" };
/** A newer version that runs on macOS alone, where only `agent-b` is. */
const narrower: PluginRelease = { ...newer, requirements: { ...newer.requirements, os: ["darwin"] } };

const installed: ControllerModel = { ...bound, plugins: [...bound.plugins, { pluginId: "example.links", version: "1.2.0", releases: [release] }] };
/** `example.links` 1.2.0 runs everywhere it can, through the policy the Controller manages for it. */
const everywhere = change(installed, { kind: "plugin.place", pluginId: "example.links", places: "everywhere" });
/** An owner's own policy places it on `agent-a` too. */
const alsoOwned = change(everywhere, { kind: "policy.put", policy: "links", plugins: ["example.links"] }, { kind: "binding.create", policy: "links", selector: { kind: "agent", agentId: "agent-a" } });
const { runtime: _never, ...unreported } = agent("agent-c", "env-c", "linux");
/** An owner's own policy placed it on an Agent that never reported a runtime. */
const neverReported = change({ ...installed, agents: [...installed.agents, unreported] }, { kind: "policy.put", policy: "links", plugins: ["example.links"] }, { kind: "binding.create", policy: "links", selector: { kind: "agent", agentId: "agent-c" } });

/** A newer version that is meant for the Controller alone. */
const withdrawn: PluginRelease = { ...newer, places: ["controller"] };
/** The same, and it does not run on macOS, where only `agent-b` is. */
const withdrawnFromMac: PluginRelease = { ...withdrawn, requirements: { ...withdrawn.requirements, os: ["linux"] } };
/** A version for the Controller alone runs everywhere it can, and an owner's own policy also put it on a server. */
const elsewhere = change({ ...installed, plugins: [...bound.plugins, { pluginId: "example.links", version: "1.2.0", releases: [{ ...release, places: ["controller"] }] }] }, { kind: "plugin.place", pluginId: "example.links", places: "everywhere" }, { kind: "policy.put", policy: "links", plugins: ["example.links"] }, { kind: "binding.create", policy: "links", selector: { kind: "agent", agentId: "agent-a" } });
/** A plugin with only a browser bundle, for the Controller alone, that runs everywhere it can. */
const bare: PluginRelease = { ...release, runtime: null, places: ["controller"] };
const browserOnly = change({ ...installed, plugins: [...bound.plugins, { pluginId: "example.links", version: "1.2.0", releases: [bare] }] }, { kind: "plugin.place", pluginId: "example.links", places: "everywhere" });
/** The Controller's policy for it names each place where it runs. */
const chosen = change(installed, { kind: "plugin.place", pluginId: "example.links", places: [{ kind: "controller" }, { kind: "agent", agentId: "agent-a" }] });
/** An owner's own policy runs it everywhere, and the Controller's policy for it nowhere. */
const ownEverywhere = change(installed, { kind: "policy.put", policy: "links", plugins: ["example.links"] }, { kind: "binding.create", policy: "links", selector: { kind: "everywhere" } });

const controller = { target: { kind: "controller" }, reason: "incompatible", requirement: { kind: "os", required: "darwin", actual: "linux" } } as const;
const labeled = (agentId: string, environmentId: string) => ({ kind: "agent", agentId, environmentId, label: `Server ${environmentId}` }) as const;
const agentA = { ...controller, target: labeled("agent-a", "env-a") } as const;
const notMeant = (agentId: string, environmentId: string): BlockedTarget => ({ target: labeled(agentId, environmentId), reason: "not_meant", policies: [] });

export interface BlockedCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly release: PluginRelease;
  readonly expect: readonly BlockedTarget[];
}

export const blockedCases: readonly BlockedCase[] = [
  { name: "a version that runs wherever the installed one does blocks no target", state: everywhere, release: newer, expect: [] },
  { name: "each target that runs the plugin and cannot run the new version is named with what it lacks", state: everywhere, release: narrower, expect: [{ ...controller, policies: [] }, { ...agentA, policies: [] }] },
  { name: "a target where an owner's own policy places the plugin names that policy", state: alsoOwned, release: narrower, expect: [{ ...controller, policies: [] }, { ...agentA, policies: ["links"] }] },
  { name: "an Agent that never reported a runtime cannot be checked", state: neverReported, release: newer, expect: [{ target: labeled("agent-c", "env-c"), reason: "runtime_unknown", policies: ["links"] }] },
  { name: "a version that is not meant for servers any more leaves each one it runs on", state: everywhere, release: withdrawn, expect: [notMeant("agent-a", "env-a"), notMeant("agent-b", "env-b")] },
  { name: "it leaves a server too that an owner chose for it", state: chosen, release: withdrawn, expect: [notMeant("agent-a", "env-a")] },
  { name: "a server where an owner's own policy places it by name is named with that policy", state: alsoOwned, release: withdrawn, expect: [{ ...notMeant("agent-a", "env-a"), policies: ["links"] }, notMeant("agent-b", "env-b")] },
  { name: "whether it is meant for a server is asked before whether that server can run it", state: everywhere, release: withdrawnFromMac, expect: [notMeant("agent-a", "env-a"), notMeant("agent-b", "env-b")] },
  { name: "a server that neither version is meant for keeps the plugin that an owner's policy put there", state: elsewhere, release: withdrawn, expect: [] },
  { name: "it leaves them too when an owner's own policy runs it everywhere", state: ownEverywhere, release: withdrawn, expect: [notMeant("agent-a", "env-a"), notMeant("agent-b", "env-b")] },
  { name: "a target that does not run the plugin is none", state: installed, release: narrower, expect: [] },
];

const onController: ExposureItem = { pluginId: "example.links", version: "1.3.0", target: { kind: "controller" }, runtime: "javascript", reach: { kind: "account", stores: ["controller"] } };
const onAgent = (agentId: string, environmentId: string): ExposureItem => ({ ...onController, target: { kind: "agent", agentId, environmentId }, reach: { kind: "account", stores: ["agent"] } });
const [onA, onB, onC] = [onAgent("agent-a", "env-a"), onAgent("agent-b", "env-b"), onAgent("agent-c", "env-c")];
const places: readonly PlaceOption[] = [
  { target: { kind: "controller" }, state: "incompatible", requirement: controller.requirement },
  { target: agentA.target, state: "incompatible", requirement: controller.requirement },
  { target: labeled("agent-b", "env-b"), state: "available", exposure: onB },
];
const inTeamBase = { layerId: "base", layerName: "Team base", layerKind: "base", pluginId: "example.links" } as const;
const conflicts = [
  { code: "invalid_schema", ...inTeamBase, decision: "required", setting: "email", message: "Setting \"email\" on \"example.links\" is not each person's own, so nobody can be asked for it." },
  { code: "invalid_setting_value", ...inTeamBase, setting: "preview", message: "Setting \"preview\" (\"page\") on \"example.links\" from layer \"Team base\" must be one of [\"popup\",\"none\"]." },
] as const;

/** What an owner sends to update the plugin wherever it runs. */
function stagedRequest(): PluginUpdateRequest {
  return { requestId: "update-1", stagedId: "stage-2", confirm: [onController, onA, onB], expectedRevision: everywhere.revision, expectedBaseRevision: 3 };
}

export interface OfferCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly release: PluginRelease;
  readonly expect: UpdateOffer;
}

const named = [{ kind: "controller" }, { kind: "agent", agentId: "agent-a" }] as const;
export const offerCases: readonly OfferCase[] = [
  { name: "a version that runs wherever the installed one does changes no place", state: everywhere, release: newer, expect: { adds: [], confirm: [onController, onA, onB] } },
  { name: "a server that cannot run it is left, and the places that remain are named", state: everywhere, release: { ...newer, requirements: { ...newer.requirements, os: ["linux"] } }, expect: { places: named, adds: [], confirm: [onController, onA] } },
  { name: "a version that is only meant for the Controller goes on running everywhere it can", state: everywhere, release: withdrawn, expect: { places: "everywhere", adds: [], confirm: [onController] } },
  { name: "it does so too when it could not run on a server that it is not meant for", state: everywhere, release: withdrawnFromMac, expect: { places: "everywhere", adds: [], confirm: [onController] } },
  { name: "a server that an owner chose is left out of the places that remain", state: chosen, release: withdrawn, expect: { places: [named[0]], adds: [], confirm: [onController] } },
  { name: "a version that is also meant for servers starts on each, although a browser bundle exposes nothing there", state: browserOnly, release: { ...bare, version: "1.3.0", places: ["controller", "server"] }, expect: { adds: [labeled("agent-a", "env-a"), labeled("agent-b", "env-b")], confirm: [] } },
  { name: "it starts on no server while an owner chose the places", state: change(browserOnly, { kind: "plugin.place", pluginId: "example.links", places: [named[0]] }), release: { ...bare, version: "1.3.0", places: ["controller", "server"] }, expect: { adds: [], confirm: [] } },
];
/** What is offered is what the update does, whatever the records and the version are. */
export const offerStates: readonly (readonly [name: string, state: ControllerModel])[] = [["everywhere", everywhere], ["everywhere, and in an owner's policy", alsoOwned], ["in chosen places", chosen], ["everywhere by an owner's policy", ownEverywhere], ["where neither version is meant to", elsewhere], ["with only a browser bundle", browserOnly], ["nowhere", installed], ["on a server of which nothing is known", neverReported]];
export const offerReleases: readonly PluginRelease[] = [newer, narrower, withdrawn, withdrawnFromMac, { ...newer, places: ["server"] }, { ...bare, version: "1.3.0", places: ["controller", "server"] }];

export const updateStageRequest = { pluginId: "example.links", version: "1.3.0" } as const;
export const stagedUpdate: StagedUpdate = {
  stagedId: "stage-2",
  plugin: { source: "npm", packageName: "@example/kiroshi-links", version: "1.3.0", publishedAt: "2026-12-27T08:00:00Z", pluginId: "example.links", title: "Links", owner: { kind: "scope", name: "example" }, repository: "https://github.com/example/kiroshi-links" },
  installed: "1.2.0",
  notes: [{ version: "1.3.0", text: "- Links work in every conversation.\n" }, { version: "1.2.1", text: "- Closed issues are struck through.\n" }],
  access: { required: ["thread.command"], optional: [], removed: ["connection.call:issues"] },
  peopleToAsk: 3,
  settings: [{ key: "handle", title: "Your name at the tracker" }],
  configuration: { settings: { handle: { type: "string", title: "Your name at the tracker", own: true } } },
  conflicts,
  hasFrontend: true,
  controllerReach: { kind: "account", stores: ["controller"] },
  grows: ["browser-bundle"],
  blocked: blockedCases[1]!.expect,
  offer: { places: [{ kind: "agent", agentId: "agent-b" }], adds: [], confirm: [onB] },
  placeKinds: ["controller", "server"],
  places,
  revision: everywhere.revision,
  baseRevision: 3,
};
/** The least a staged update holds: the same as before, for a package without a changelog. */
export const quietUpdate: StagedUpdate = { stagedId: "stage-3", plugin: stagedUpdate.plugin, installed: "1.2.0", notes: [], access: { required: [], optional: [], removed: [] }, peopleToAsk: 0, settings: [], conflicts: [], hasFrontend: false, grows: [], blocked: [], offer: { adds: [], confirm: [] }, placeKinds: ["controller"], places: [], revision: 9, baseRevision: 3 };

/** What staging a newer version is refused with, beside what staging a listed package is. */
export const updateStageRefusals = [
  ["the plugin is not installed", { code: "refused", reason: "unknown_plugin", names: ["example.links"] }],
  ["the version is not newer", { code: "refused", reason: "incompatible_upgrade", names: ["example.links@1.3.0"] }],
] as const;

/** Requests and answers with a part that the layered configuration contract refuses. */
export const malformedUpdates: readonly (readonly [name: string, definition: string, value: unknown])[] = [
  ["a staged update whose settings are no schema", "StagedUpdate", { ...stagedUpdate, configuration: { settings: 42 } }],
  ["a staged update with a setting that no form can draw", "StagedUpdate", { ...stagedUpdate, configuration: { settings: { handle: { type: "integer", format: "email" } } } }],
  ["a staged update with a setting of no name", "StagedUpdate", { ...stagedUpdate, configuration: { settings: { "": { type: "string" } } } }],
  ["a correction without the base layer", "PluginUpdateRequest", { ...stagedRequest(), base: { required: null } }],
  ["a correction that names a revision of its own", "PluginUpdateRequest", { ...stagedRequest(), base: { expectedRevision: 3, layer: { id: "base", name: "Team base", plugins: {} } } }],
  ["a correction with a lock that is no list", "PluginUpdateRequest", { ...stagedRequest(), base: { layer: { id: "base", name: "Team base", plugins: {} }, locked: { "example.links": "preview" } } }],
];

export interface UpdateCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly actor?: ChangeActor;
  readonly request: PluginUpdateRequest;
  readonly context?: Partial<UpdateContext>;
  /** The result, or the error with its message left out. */
  readonly expect: { readonly result: PluginAddResult } | { readonly error: Readonly<Record<string, unknown>> };
  /** The table after the update, settled. */
  readonly after?: Table;
}

const request: PluginUpdateRequest = stagedRequest();
const result: PluginAddResult = { requestId: "update-1", pluginId: "example.links", version: "1.3.0", revision: everywhere.revision + 1, baseRevision: 3 };
const refused = (reason: string, names: readonly string[], current: object = {}) => ({ error: { code: "refused", reason, names, ...current } });
const staged = (version: PluginRelease): Partial<UpdateContext> => ({ staged: { pluginId: "example.links", release: version } });
const others = { notes: "active (team:controller)", a: "active (server-tools:tag:build; server-tools:agent:agent-a)", b: "active (server-tools:tag:build)" } as const;
const joined: ControllerModel = { ...everywhere, revision: everywhere.revision + 1, agents: [...everywhere.agents, agent("agent-c", "env-c", "linux")] };
const onlyB: PluginUpdateRequest = { ...request, places: [{ kind: "agent", agentId: "agent-b" }], confirm: [onB] };
const corrected: PluginUpdateRequest = { ...request, base: { layer: { id: "base", name: "Team base", plugins: {} }, required: null } };

export const updateContext: UpdateContext = { staged: { pluginId: "example.links", release: newer }, baseRevision: 3 };
export const updateCases: readonly UpdateCase[] = [
  {
    name: "a newer version runs wherever the installed one did, as one revision",
    state: everywhere,
    request,
    expect: { result },
    after: {
      controller: { "example.notes": others.notes, "example.links": "active (managed-1:everywhere)" },
      "agent-a": { "example.probe": others.a, "example.links": "active (managed-1:everywhere)" },
      "agent-b": { "example.probe": others.b, "example.links": "active (managed-1:everywhere)" },
    },
  },
  { name: "a version that a target cannot run is refused with every such target", state: everywhere, request, context: staged(narrower), expect: refused("incompatible_upgrade", ["controller", "agent-a"]) },
  {
    name: "the same version is installed once the plugin stops running on those targets, in the same change",
    state: everywhere,
    request: onlyB,
    context: staged(narrower),
    expect: { result },
    after: { controller: { "example.notes": others.notes }, "agent-a": { "example.probe": others.a }, "agent-b": { "example.probe": others.b, "example.links": "active (managed-1:agent:agent-b)" } },
  },
  { name: "a version that would leave servers is refused with their names while the owner chooses no places", state: everywhere, request: { ...request, confirm: [onController] }, context: staged(withdrawn), expect: refused("incompatible_upgrade", ["agent-a", "agent-b"]) },
  {
    name: "it is installed once the owner chooses, also everywhere it can run, which is the Controller now",
    state: everywhere,
    request: { ...request, places: "everywhere", confirm: [onController] },
    context: staged(withdrawn),
    expect: { result },
    after: { controller: { "example.notes": others.notes, "example.links": "active (managed-1:everywhere)" }, "agent-a": { "example.probe": others.a }, "agent-b": { "example.probe": others.b } },
  },
  { name: "an owner's own policy still places it on one, and is changed first", state: alsoOwned, request: { ...onlyB, expectedRevision: alsoOwned.revision }, context: staged(narrower), expect: refused("incompatible_upgrade", ["agent-a"]) },
  { name: "the same holds for a server that the version is not meant for, whatever places the owner chooses", state: alsoOwned, request: { ...request, places: [{ kind: "controller" }], confirm: [onController], expectedRevision: alsoOwned.revision }, context: staged(withdrawn), expect: refused("incompatible_upgrade", ["agent-a"]) },
  { name: "an Agent that never reported a runtime is refused with its name", state: neverReported, request: { ...request, expectedRevision: neverReported.revision }, expect: refused("runtime_unknown", ["agent-c"]) },
  { name: "a version that does not accept the team settings is refused with what it does not accept", state: everywhere, request, context: { conflicts }, expect: refused("incompatible_upgrade", ["example.links"], { conflicts }) },
  { name: "team settings corrected with the update are published with it", state: everywhere, request: corrected, context: { conflicts: [] }, expect: { result: { ...result, baseRevision: 4 } } },
  { name: "the installed version is no update", state: everywhere, request, context: staged(release), expect: refused("incompatible_upgrade", ["example.links@1.2.0"]) },
  { name: "an older version is refused, and the installed one stays", state: everywhere, request, context: staged({ ...release, version: "1.1.0" }), expect: refused("incompatible_upgrade", ["example.links@1.2.0"]) },
  { name: "a plugin that was removed meanwhile is refused", state: bound, request, expect: refused("unknown_plugin", ["example.links"]) },
  { name: "a staged version that is gone is refused", state: everywhere, request, context: { staged: undefined }, expect: refused("unknown_version", ["stage-2"]) },
  { name: "repeating a request returns the first result, whatever changed since", state: joined, request, context: { staged: undefined, earlier: result }, expect: { result } },
  { name: "a server that joined since the page loaded is refused with the new list", state: joined, request, expect: refused("exposure_unconfirmed", ["example.links"], { exposure: [onController, onA, onB, onC], revision: joined.revision }) },
  { name: "an assignment that changed without changing the list is refused", state: { ...everywhere, revision: everywhere.revision + 1 }, request, expect: refused("revision_conflict", ["assignment"]) },
  { name: "a team base that changed is refused", state: everywhere, request, context: { baseRevision: 4 }, expect: refused("revision_conflict", ["team-base"]) },
  { name: "an unknown Agent is refused", state: everywhere, request: { ...request, places: [{ kind: "agent", agentId: "agent-z" }] }, expect: refused("unknown_agent", ["agent-z"]) },
  { name: "a user who is not a service owner updates nothing", state: everywhere, actor: { userId: "ben" }, request, expect: { error: { code: "denied", reason: "not_owner" } } },
  { name: "an owner's thread session updates nothing", state: everywhere, actor: { userId: "ana", kind: "thread-session" }, request, expect: { error: { code: "denied", reason: "outside_session_scope" } } },
];
