// Listing published plugins and adding one: the list with its sources, a staged package with the
// places it can run, and one request that pins and places it, answered once.
import type { AddContext, ChangeActor, ControllerModel, ExposureItem, PluginAddRequest, PluginAddResult, PluginCatalog, PluginRelease, PublishedPlugin, PlaceOption, StagedPlugin } from "../src/index.ts";
import type { Table } from "./assignment.ts";
import { theme } from "./placement.ts";
import { agent, bound, change, installed, probe } from "./world.ts";

const links: PublishedPlugin = {
  source: "npm",
  packageName: "@example/kiroshi-links",
  version: "1.2.0",
  publishedAt: "2026-12-20T09:30:00.000Z",
  pluginId: "example.links",
  title: "Links",
  description: "Turns issue numbers into links.",
  owner: { kind: "scope", name: "example" },
  repository: "https://github.com/example/kiroshi-links",
  weeklyDownloads: 2310,
};
const release: PluginRelease = { version: "1.2.0", runtime: "javascript", requirements: { hostApi: "^1.0.0", backendContract: "1.0" }, places: ["controller", "server"], operations: [] };

/** The list when npm answers and when npm is unavailable. */
export const catalogs: readonly (readonly [name: string, catalog: PluginCatalog])[] = [
  ["npm lists a package with proof of its source and one without", { sources: [{ source: "npm", state: "listed" }], plugins: [links, { source: "npm", packageName: "kiroshi-standup", version: "0.0.9", publishedAt: "2026-08-01T00:00:00Z", pluginId: "standup", owner: { kind: "maintainers", names: ["mira"] } }] }],
  ["npm is not available right now", { sources: [{ source: "npm", state: "unreachable" }], plugins: [] }],
];

const onController: ExposureItem = { pluginId: "example.links", version: "1.2.0", target: { kind: "controller" }, runtime: "javascript", reach: { kind: "account", stores: ["controller"] } };
const onAgent = (agentId: string, environmentId: string): ExposureItem => ({ ...onController, target: { kind: "agent", agentId, environmentId }, reach: { kind: "account", stores: ["agent"] } });
const [onA, onB, onC] = [onAgent("agent-a", "env-a"), onAgent("agent-b", "env-b"), onAgent("agent-c", "env-c")];
const labeled = (agentId: string, environmentId: string) => ({ kind: "agent", agentId, environmentId, label: `Server ${environmentId}` }) as const;

export interface PlaceOptionCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly pluginId: string;
  readonly release: PluginRelease;
  readonly expect: readonly PlaceOption[];
}

const available: readonly PlaceOption[] = [
  { target: { kind: "controller" }, state: "available", exposure: onController },
  { target: labeled("agent-a", "env-a"), state: "available", exposure: onA },
  { target: labeled("agent-b", "env-b"), state: "available", exposure: onB },
];
const pending = { ...agent("agent-c", "env-c", "linux"), state: "pending" as const };
const { runtime: _never, ...unreported } = agent("agent-c", "env-c", "linux");

/** Records in which the staged plugin is already installed and an owner's own policy places it. */
const owned = (version: string, places: PluginRelease["places"], agentId?: string, state: ControllerModel = bound): ControllerModel =>
  change(
    { ...state, plugins: [...state.plugins, { pluginId: "example.links", version, releases: [{ ...release, version, places }] }] },
    { kind: "policy.put", policy: "links", plugins: ["example.links"] },
    { kind: "binding.create", policy: "links", selector: agentId === undefined ? { kind: "controller" } : { kind: "agent", agentId } },
  );

const ownedOnWaiting = owned("1.1.0", release.places, "agent-c", { ...bound, agents: [...bound.agents, pending] });

export const placeOptionCases: readonly PlaceOptionCase[] = [
  { name: "a plugin for both kinds of target can run on each, and a server that waits for approval is left out", state: { ...installed, agents: [...installed.agents, pending] }, pluginId: "example.links", release, expect: available },
  {
    name: "a target of another kind and one that fails a requirement say why",
    state: installed,
    pluginId: "example.probe",
    release: probe.releases[2]!,
    expect: [
      { target: { kind: "controller" }, state: "not_meant" },
      { target: labeled("agent-a", "env-a"), state: "incompatible", requirement: { kind: "os", required: "darwin", actual: "linux" } },
      { target: labeled("agent-b", "env-b"), state: "available", exposure: { pluginId: "example.probe", version: "2.0.0", target: { kind: "agent", agentId: "agent-b", environmentId: "env-b" }, runtime: "wasm", reach: { kind: "host-operations" } } },
    ],
  },
  {
    name: "a server that waits for approval is listed when an owner's policy places the plugin there",
    state: ownedOnWaiting,
    pluginId: "example.links",
    release,
    expect: [...available, { target: labeled("agent-c", "env-c"), state: "available", byPolicy: true, exposure: onC }],
  },
  { name: "an Agent that never reported a runtime cannot be checked", state: { ...installed, agents: [unreported] }, pluginId: "example.links", release, expect: [available[0]!, { target: labeled("agent-c", "env-c"), state: "incompatible" }] },
  {
    name: "a plugin without a backend exposes nothing",
    state: installed,
    pluginId: "example.theme",
    release: theme.releases[0]!,
    expect: [{ target: { kind: "controller" }, state: "available" }, { target: labeled("agent-a", "env-a"), state: "not_meant" }, { target: labeled("agent-b", "env-b"), state: "not_meant" }],
  },
  {
    name: "a plugin without a backend can be placed on an Agent that could not run its code",
    state: installed,
    pluginId: "example.theme",
    release: { ...theme.releases[0]!, places: ["server"], requirements: { hostApi: "^1.0.0", backendContract: "1.9", node: ">=99", os: ["darwin"], cpu: ["arm64"] } },
    expect: [{ target: { kind: "controller" }, state: "not_meant" }, { target: labeled("agent-a", "env-a"), state: "available" }, { target: labeled("agent-b", "env-b"), state: "available" }],
  },
];

export const stageRequest = { source: "npm", packageName: links.packageName, version: links.version } as const;
export const stagedPlugin: StagedPlugin = {
  stagedId: "stage-1",
  plugin: links,
  access: { required: ["config.read"], optional: ["connection.call:issues"] },
  hasFrontend: true,
  controllerReach: { kind: "account", stores: ["controller"] },
  placeKinds: ["controller", "server"],
  places: available,
  revision: bound.revision,
  baseRevision: 3,
};

/** The same package when it suggests what each person fills in, which an owner reads since API 1.3. */
export const stagedRequirable: StagedPlugin = { ...stagedPlugin, suggestedRequired: [{ key: "name", title: "Name" }, { key: "email" }] };

/**
 * What a staged plugin lists is what adding it compares: for every choice of its places, the
 * exposure of each place that is chosen or `byPolicy` adds the plugin when nothing changed since.
 */
export const confirmationStates: readonly { readonly name: string; readonly state: ControllerModel; readonly pluginId: string; readonly release: PluginRelease }[] = [
  { name: "a plugin that is not installed", state: bound, pluginId: "example.links", release },
  { name: "a plugin without a backend", state: bound, pluginId: "example.theme", release: theme.releases[0]! },
  { name: "a version that an owner's policy already runs on the Controller", state: owned("1.2.0", release.places), pluginId: "example.links", release },
  { name: "a newer version of a plugin that an owner's policy runs on one server", state: owned("1.1.0", release.places, "agent-b"), pluginId: "example.links", release },
  { name: "a newer version of a plugin that an owner's policy runs where it is not meant to", state: owned("1.1.0", ["controller"], "agent-a"), pluginId: "example.links", release: { ...release, places: ["controller"] } },
  { name: "a newer version of a plugin that an owner's policy places on a server that waits for approval", state: ownedOnWaiting, pluginId: "example.links", release },
  { name: "a version that the Controller's own policy already runs everywhere", state: change({ ...bound, plugins: [...bound.plugins, { pluginId: "example.links", version: "1.2.0", releases: [release] }] }, { kind: "plugin.place", pluginId: "example.links", places: "everywhere" }), pluginId: "example.links", release },
];

/** What staging a listed package and listing them are refused with. */
export const stageRefusals = [
  ["the source does not answer", { code: "unavailable", reason: "source_unreachable", target: { kind: "controller" } }],
  ["the source has no such version", { code: "refused", reason: "unknown_version", names: ["@example/kiroshi-links@9.9.9"] }],
  ["the package holds no valid plugin", { code: "refused", reason: "invalid_package", names: ["@example/not-a-plugin"] }],
  ["the plugin needs another Kiroshi", { code: "refused", reason: "incompatible_upgrade", names: ["example.links"] }],
  ["a user who is not a service owner stages nothing", { code: "denied", reason: "not_owner" }],
] as const;

export interface AddCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly actor?: ChangeActor;
  readonly request: PluginAddRequest;
  readonly context?: Partial<AddContext>;
  /** The result, or the error with its message left out. */
  readonly expect: { readonly result: PluginAddResult } | { readonly error: Readonly<Record<string, unknown>> };
  /** The table after the plugin is added, settled. */
  readonly after?: Table;
}

const request: PluginAddRequest = { requestId: "add-1", stagedId: "stage-1", places: "everywhere", use: "on", confirm: [onController, onA, onB], expectedRevision: bound.revision, expectedBaseRevision: 3 };
const result: PluginAddResult = { requestId: "add-1", pluginId: "example.links", version: "1.2.0", revision: bound.revision + 1, baseRevision: 4 };
const refused = (reason: string, names: readonly string[], current: object = {}) => ({ error: { code: "refused", reason, names, ...current } });
const probeAt = (version: string): Partial<AddContext> => ({ staged: { pluginId: "example.probe", release: { ...probe.releases[0]!, version } } });
/** The Controller and an Agent under one account, with nothing placed yet, and after a change of roles under `example.notes`. */
const combined: ControllerModel = { ...installed, revision: bound.revision, controller: { ...installed.controller, reach: ["controller", "agent"] } };
const held: ControllerModel = { ...bound, controller: { ...bound.controller, reach: ["controller", "agent"], active: [] } };
const readsBoth: ExposureItem = { ...onController, reach: { kind: "account", stores: ["controller", "agent"] } };
/** Version 1.2.0 with a WebAssembly backend runs on the Controller through an owner's policy, and the staged 1.2.0 has a JavaScript one. */
const sandboxed: ControllerModel = change(
  { ...bound, plugins: [...bound.plugins, { pluginId: "example.links", version: "1.2.0", releases: [{ ...release, runtime: "wasm" }] }] },
  { kind: "policy.put", policy: "links", plugins: ["example.links"] },
  { kind: "binding.create", policy: "links", selector: { kind: "controller" } },
);
const joined: ControllerModel = { ...bound, revision: bound.revision + 1, agents: [...bound.agents, agent("agent-c", "env-c", "linux")] };
const others = { controller: { "example.notes": "active (team:controller)" }, a: "active (server-tools:tag:build; server-tools:agent:agent-a)", b: "active (server-tools:tag:build)" } as const;

export const addContext: AddContext = { staged: { pluginId: "example.links", release }, baseRevision: 3 };
export const addCases: readonly AddCase[] = [
  {
    name: "a plugin is added everywhere it can run, as one revision",
    state: bound,
    request,
    expect: { result },
    after: { controller: { ...others.controller, "example.links": "active (managed-1:everywhere)" }, "agent-a": { "example.probe": others.a, "example.links": "active (managed-1:everywhere)" }, "agent-b": { "example.probe": others.b, "example.links": "active (managed-1:everywhere)" } },
  },
  {
    name: "a plugin is added only where the owner chose, off until a person turns it on",
    state: bound,
    request: { ...request, places: [{ kind: "agent", agentId: "agent-b" }], use: "off", confirm: [onB] },
    expect: { result },
    after: { controller: others.controller, "agent-a": { "example.probe": others.a }, "agent-b": { "example.probe": others.b, "example.links": "active (managed-1:agent:agent-b)" } },
  },
  { name: "a plugin is added as required", state: bound, request: { ...request, use: "required" }, expect: { result } },
  {
    name: "in combined mode the one list, which names both stores, turns the plugin on",
    state: combined,
    request: { ...request, confirm: [readsBoth, onA, onB] },
    expect: { result },
    after: { controller: { "example.links": "active (managed-1:everywhere)" }, "agent-a": { "example.links": "active (managed-1:everywhere)" }, "agent-b": { "example.links": "active (managed-1:everywhere)" } },
  },
  {
    name: "a plugin that a change of roles holds there keeps the added one waiting beside it",
    state: held,
    request: { ...request, confirm: [readsBoth, onA, onB] },
    expect: { result },
    after: {
      controller: { "example.notes": "inactive exposure_unconfirmed (team:controller)", "example.links": "inactive exposure_unconfirmed (managed-1:everywhere)" },
      "agent-a": { "example.probe": others.a, "example.links": "active (managed-1:everywhere)" },
      "agent-b": { "example.probe": others.b, "example.links": "active (managed-1:everywhere)" },
    },
  },
  {
    name: "the same version staged again with another kind of backend lists the place it already has",
    state: sandboxed,
    request: { ...request, places: [], confirm: [] },
    expect: refused("exposure_unconfirmed", ["example.links"], { exposure: [onController], revision: sandboxed.revision }),
  },
  { name: "a plugin with only a browser bundle has nothing to confirm", state: bound, request: { ...request, confirm: [] }, context: { staged: { pluginId: "example.theme", release: theme.releases[0]! } }, expect: { result: { ...result, pluginId: "example.theme", version: "1.0.0" } } },
  { name: "repeating a request returns the first result, whatever changed since", state: joined, request, context: { staged: undefined, baseRevision: 4, earlier: result }, expect: { result } },
  { name: "a server that joined since the screen loaded is refused with the new list", state: joined, request, expect: refused("exposure_unconfirmed", ["example.links"], { exposure: [onController, onA, onB, onC], revision: joined.revision }) },
  { name: "the new list and its revision add the plugin", state: joined, request: { ...request, confirm: [onController, onA, onB, onC], expectedRevision: joined.revision }, expect: { result: { ...result, revision: joined.revision + 1 } } },
  { name: "an assignment that changed without changing the list is refused", state: { ...bound, revision: bound.revision + 1 }, request, expect: refused("revision_conflict", ["assignment"]) },
  { name: "a team base that changed is refused", state: bound, request, context: { baseRevision: 4 }, expect: refused("revision_conflict", ["team-base"]) },
  { name: "a staged package that is gone is refused", state: bound, request, context: { staged: undefined }, expect: refused("unknown_version", ["stage-1"]) },
  { name: "an unknown Agent is refused", state: bound, request: { ...request, places: [{ kind: "agent", agentId: "agent-z" }] }, expect: refused("unknown_agent", ["agent-z"]) },
  { name: "adding an installed plugin in an older version is refused, and the pinned one stays", state: bound, request, context: probeAt("0.9.0"), expect: refused("incompatible_upgrade", ["example.probe@1.0.0"]) },
  { name: "a prerelease of the pinned version is older", state: bound, request, context: probeAt("1.0.0-rc.1"), expect: refused("incompatible_upgrade", ["example.probe@1.0.0"]) },
  { name: "adding an installed plugin in a version a target it runs on cannot run is refused with that target", state: bound, request, context: { staged: { pluginId: "example.probe", release: probe.releases[2]! } }, expect: refused("incompatible_upgrade", ["agent-a"]) },
  { name: "a user who is not a service owner adds nothing", state: bound, actor: { userId: "ben" }, request, expect: { error: { code: "denied", reason: "not_owner" } } },
  { name: "an owner's thread session adds nothing", state: bound, actor: { userId: "ana", kind: "thread-session" }, request, expect: { error: { code: "denied", reason: "outside_session_scope" } } },
];
