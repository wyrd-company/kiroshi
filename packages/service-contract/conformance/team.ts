// What an owner decides for a team, and what each side reads of it: a person, a backend,
// who has set up a required plugin, whether signing in comes first, and what is left to do on a
// target.
import type { BaseConfigurationRevision, ConfigReadResult, EventMessage, PluginChange, PluginConfigurationSchema, PluginsSubscription, SetupInput, SetupProgress } from "../src/index.ts";

/** What applied to an invocation when it was dispatched. */
export const configRead: Required<ConfigReadResult> = { baseRevision: 4, personalRevision: 2, settings: { format: "plain" }, owner: { project: "KIR" } };

export interface ConfigReadCase {
  readonly name: string;
  readonly backendContract: string;
  readonly expect: ConfigReadResult;
}

export const configReadCases: readonly ConfigReadCase[] = [
  { name: "a backend of contract 1.4 reads the plugin's owner settings beside the person's", backendContract: "1.4", expect: configRead },
  { name: "a backend of contract 1.1 is given what 1.1 defines", backendContract: "1.1", expect: { baseRevision: 4, personalRevision: 2, settings: { format: "plain" } } },
];

/** A team base revision with each thing an owner decides beside its layer. A person reads it without the values of owner settings. */
export const decidedBase: BaseConfigurationRevision & Required<Pick<BaseConfigurationRevision, "owner">> = {
  revision: 4,
  publishedAt: "2026-12-27T10:00:00Z",
  publishedBy: { userId: "ana", name: "Ana", email: null, subject: "ana" },
  summary: "Identity comes first",
  layer: { id: "base", name: "Team base", plugins: { "example.notes": { enabled: true, settings: { format: "plain" } } } },
  schemas: {},
  required: { "example.identity": { settings: ["name", "email"], first: true } },
  locked: { "example.notes": ["format"] },
  owner: { "example.links": { project: "KIR" } },
};

/** A plugin that asks each person who they are, and has one setting of the team. */
export const identitySchema: PluginConfigurationSchema = {
  title: "Identity",
  suggestedRequired: ["name", "email"],
  settings: {
    name: { type: "string", title: "Name", own: true, suggest: "account.name", minLength: 2 },
    email: { type: "string", title: "Email", own: true, suggest: "account.email", format: "email" },
    hosts: { type: "object", title: "Email for a host", own: true, entries: { key: { title: "Host" }, value: { title: "Email", format: "email" } } },
    region: { type: "string", title: "Region", own: true },
    regions: { type: "array", title: "Regions", items: { type: "string" } },
    signed: { type: "boolean", title: "Sign commits" },
  },
  constraints: [{ kind: "in_list", setting: "region", listSetting: "regions" }],
};

export interface SetupCase {
  readonly name: string;
  readonly input: SetupInput;
  readonly expect: SetupProgress;
}

/** The latest team base revision asks for both, with the choice of regions that the team allows. */
const team = (required: BaseConfigurationRevision["required"], plugins: BaseConfigurationRevision["layer"]["plugins"] = {}): BaseConfigurationRevision => ({
  revision: 4,
  publishedAt: null,
  publishedBy: null,
  summary: "",
  layer: { id: "base", name: "Team base", plugins },
  schemas: {},
  ...(required !== undefined && { required }),
});
const asks: SetupInput = {
  pluginId: "example.identity",
  base: team({ "example.identity": { settings: ["name", "email"], first: true } }),
  manifestSchemas: { "example.identity": identitySchema },
  personal: { revision: 0, updatedAt: null, layers: [] },
  access: ["config.read", "thread.read"],
  granted: ["config.read", "thread.read"],
};
const filled = (...layers: readonly Readonly<Record<string, unknown>>[]): Pick<SetupInput, "personal"> => ({
  personal: { revision: 1, updatedAt: null, layers: layers.map((settings, index) => ({ id: `layer-${index}`, name: "Mine", plugins: { "example.identity": { enabled: false, settings } } })) },
});
const complete = { name: "Ana", email: "ana@example.invalid" };
/** The team allows some regions, and each person chooses theirs. */
const regional: Pick<SetupInput, "base"> = { base: team({ "example.identity": { settings: ["name", "region"], first: true } }, { "example.identity": { enabled: true, settings: { regions: ["US"] } } }) };

export const setupCases: readonly SetupCase[] = [
  { name: "a new person has everything to do", input: { ...asks, granted: [] }, expect: { finished: false, missing: { settings: ["name", "email"], access: ["config.read", "thread.read"] }, unset: ["name", "email", "hosts", "region"] } },
  { name: "a person has finished with a value for each required setting and each required permission", input: { ...asks, ...filled(complete) }, expect: { finished: true, missing: { settings: [], access: [] }, unset: ["hosts", "region"] } },
  { name: "a permission that was withdrawn is missing again", input: { ...asks, ...filled(complete), granted: ["config.read"] }, expect: { finished: false, missing: { settings: [], access: ["thread.read"] }, unset: ["hosts", "region"] } },
  { name: "a value that the schema refuses, or an empty one, is missing", input: { ...asks, ...filled({ ...complete, name: "A", hosts: {} }) }, expect: { finished: false, missing: { settings: ["name"], access: [] }, unset: ["name", "hosts", "region"] } },
  { name: "the last of the person's layers counts", input: { ...asks, ...filled(complete, { email: "" }) }, expect: { finished: false, missing: { settings: ["email"], access: [] }, unset: ["email", "hosts", "region"] } },
  { name: "a setting that the last layer empties is unset, also when its schema accepts an empty text", input: { ...asks, ...filled({ ...complete, region: "US" }, { region: "" }) }, expect: { finished: true, missing: { settings: [], access: [] }, unset: ["hosts", "region"] } },
  { name: "a value that a rule between two settings refuses is missing, as a save would refuse it", input: { ...asks, ...regional, ...filled({ ...complete, region: "UK" }) }, expect: { finished: false, missing: { settings: ["region"], access: [] }, unset: ["hosts", "region"] } },
  { name: "the same rule accepts a value the team allows", input: { ...asks, ...regional, ...filled({ ...complete, region: "US" }) }, expect: { finished: true, missing: { settings: [], access: [] }, unset: ["hosts"] } },
  { name: "a conflict in a setting that nobody requires leaves a person finished", input: { ...asks, ...filled({ ...complete, signed: "yes" }) }, expect: { finished: true, missing: { settings: [], access: [] }, unset: ["hosts", "region"] } },
  { name: "a plugin that nobody requires still says what each person has left out", input: { ...asks, base: team(undefined) }, expect: { finished: true, missing: { settings: [], access: [] }, unset: ["name", "email", "hosts", "region"] } },
  { name: "a required plugin without settings needs its permissions alone", input: { ...asks, base: team({ "example.identity": { settings: [], first: false } }), manifestSchemas: {}, granted: ["thread.read"] }, expect: { finished: false, missing: { settings: [], access: ["config.read"] }, unset: [] } },
];

export const signInCases = [
  { name: "a plugin that comes before everything else needs people to sign in first", required: { "example.identity": { settings: ["name"], first: true }, "example.theme": { settings: [], first: false } }, expect: true },
  { name: "a plugin whose setup people are reminded of does not", required: { "example.identity": { settings: ["name"], first: false } }, expect: false },
  { name: "a team that requires nothing does not", required: undefined, expect: false },
] as const;

const account = (userId: string, name: string, owner = false) => ({ userId, name, email: `${userId}@example.invalid`, issuer: "https://id.example.invalid", subject: userId, owner });
const service = { kind: "kiroshi-service-configuration", version: 1, origin: "https://kiroshi.example.invalid", apiUrl: "https://kiroshi.example.invalid/api/", eventsUrl: "wss://kiroshi.example.invalid/ws" } as const;
const onServer = { kind: "agent", agentId: "agent-a", environmentId: "env-a", label: "Server env-a" } as const;
const lastSeenAt = "2026-12-27T10:00:00Z";

/** Each request and answer about a required plugin and what is left to do, by the definition it is valid against. */
export const teamExamples: readonly (readonly [name: string, definition: string, value: unknown])[] = [
  ["the owner's table names what is missing and no value", "PluginPeople", {
    pluginId: "example.identity",
    people: [
      { user: account("ana", "Ana", true), lastSeenAt, enabled: true, finished: true, missing: { settings: [], access: [] }, unset: ["hosts"] },
      { user: account("ben", "Ben"), enabled: true, finished: false, missing: { settings: ["name", "email"], access: ["config.read"] }, unset: ["name", "email", "hosts"] },
    ],
  }],
  ["the owner's table distinguishes a person who turned the plugin off", "PluginPeople", {
    pluginId: "example.identity",
    people: [{ user: account("ben", "Ben"), enabled: false, finished: true, missing: { settings: [], access: [] }, unset: [] }],
  }],
  ["a person reads how far they are themselves", "RequiredSetup", { first: true, finished: false, missing: { settings: ["name"], access: [] } }],
  ["the signed configuration of a team with a plugin that comes first", "ServiceConfiguration", { ...service, signInRequired: true }],
  ["the signed configuration of an earlier Controller", "ServiceConfiguration", service],
  ["an owner has one server checked again", "PluginCheckRequest", { target: { kind: "agent", agentId: "agent-a", environmentId: "env-a" } }],
  ["nothing is left to do on the Controller", "PluginCheck", { target: { kind: "controller" }, result: { state: "ready" } }],
  ["one step is left on a server", "PluginCheck", { target: onServer, result: { state: "action-needed", title: "One step left", text: "The helper that signs commits is not installed on this server.", command: "sudo example-identity install" } }],
  ["a server whose check has not answered yet", "PluginCheck", { target: onServer, result: { state: "unknown", reason: "not_checked" } }],
  ["an Agent of an earlier protocol is not asked", "PluginCheck", { target: onServer, result: { state: "unknown", reason: "agent_protocol" } }],
  ["a check that hung", "PluginCheck", { target: onServer, result: { state: "unknown", reason: "timeout" } }],
];

/** Values the definitions above refuse. */
export const malformedTeam: readonly (readonly [name: string, definition: string, value: unknown])[] = [
  ["the owner's table with a person's value", "PluginPeople", { pluginId: "example.identity", people: [{ user: account("ana", "Ana"), enabled: true, finished: true, missing: { settings: [], access: [] }, unset: [], values: { name: "Ana" } }] }],
  ["a request that names the operation of a check", "PluginCheckRequest", { target: { kind: "controller" }, operation: "example.identity/v1/helper" }],
  ["a step without its command", "CheckAnswer", { state: "action-needed", title: "One step left", text: "Install the helper." }],
  ["an answer with more than the contract shows", "CheckAnswer", { state: "ready", html: "<b>Ready</b>" }],
];

/** What reading the table and asking for a check are refused with. */
export const teamRefusals = [
  ["a user who is not a service owner reads and checks nothing", { code: "denied", reason: "not_owner" }],
  ["the plugin is not installed", { code: "refused", reason: "unknown_plugin", names: ["example.identity"] }],
  ["the plugin declares no check", { code: "unknown_operation" }],
  ["the plugin is not active on the target", { code: "unavailable", reason: "reconciling", target: { kind: "server", environmentId: "env-a" } }],
] as const;

export const pluginsSubscriptions: readonly PluginsSubscription[] = [
  { subscriptionId: "ana-plugins", owner: true, seq: 0 },
  { subscriptionId: "ben-plugins", owner: false, seq: 2 },
];
export const pluginsEventCases: readonly { readonly name: string; readonly change: PluginChange; readonly expect: readonly Pick<EventMessage, "subscriptionId" | "seq">[] }[] = [
  ...(["installed", "updated", "removed"] as const).map((change) => ({ name: `everyone is told that a plugin was ${change}`, change, expect: [{ subscriptionId: "ana-plugins", seq: 1 }, { subscriptionId: "ben-plugins", seq: 3 }] })),
  { name: "a newer version is news for service owners alone", change: "update_changed", expect: [{ subscriptionId: "ana-plugins", seq: 1 }] },
  { name: "what is left to do on a server is too", change: "check_changed", expect: [{ subscriptionId: "ana-plugins", seq: 1 }] },
];
