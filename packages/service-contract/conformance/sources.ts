// Where plugins are listed from and what a plugin connects to, with the secrets an owner enters for
// both, what an outside service receives in a signed call, and what a caller of an earlier version is
// given of the published plugins and of a connection.
import type { PluginAddRequest, PluginCatalog, EarlierStagedPlugin, EarlierPublishedPlugin, PluginConnection, PluginStageRequest, PluginUpdateStageRequest, PublishedPlugin } from "../src/index.ts";
import { addCases, catalogs, stagedPlugin, stageRequest } from "./adding.ts";
import { updateStageRequest } from "./updates.ts";

/** A made-up token. */
const enteredSecret = "not-a-real-token-5f1c";
const inVault = { kept: "vault", mount: "kv", path: "kiroshi/github/acme-robotics", key: "token" } as const;
const named = { ...inVault, mount: "team", path: "github/packages" } as const;
const onController = { kept: "controller" } as const;
const issues = { name: "issues", title: "Issue tracker", actions: ["list", "read"], needsCredential: true } as const;
const keepsCredential = { kept: "vault", mount: "kv", path: "kiroshi/connections/example.links.issues" } as const;

/** A connection whose service checks who began a call. It has no credential. */
export const signedConnection: PluginConnection = { ...issues, needsCredential: false, url: "https://issues.example.invalid", credential: null, keepsCredential, signed: true, personOnly: true, controllerOnly: true };
const signedCall = {
  connection: "example.links.issues",
  sentAt: "2026-12-27T12:00:00.000Z",
  caller: { origin: "person", place: "controller", pluginId: "example.links", user: { issuer: "https://id.example.invalid", subject: "248289761001", name: "Ana" } },
  action: "list",
  payload: { state: "open" },
} as const;

/** Each request and answer, by the definition it is valid against. */
export const sourceExamples: readonly (readonly [name: string, definition: string, value: unknown])[] = [
  ["npm alone, on a Controller without OpenBao", "PluginSourceList", { sources: [{ source: "npm" }], keepsTokens: onController }],
  ["an organization beside npm, on one with OpenBao", "PluginSourceList", { sources: [{ source: "npm" }, { source: "github:acme-robotics", token: inVault }], keepsTokens: { kept: "vault", mount: "kv", path: "kiroshi/github" } }],
  ["an owner adds an organization and pastes a token", "PluginSourceAdd", { organization: "Acme-Robotics", token: { value: enteredSecret } }],
  ["an owner names where the token is", "PluginSourceAdd", { organization: "acme-robotics", token: { mount: "team", path: "github/packages", key: "token" } }],
  ["the source that was added", "PluginSourceRecord", { source: "github:acme-robotics", token: named }],
  ["an owner gives a source another token", "PluginSourceToken", { token: { value: enteredSecret } }],
  ["the source with a token that the Controller keeps itself", "PluginSourceRecord", { source: "github:acme-robotics", token: onController }],
  ["a connection that nobody has entered yet", "PluginConnectionList", { pluginId: "example.links", connections: [{ ...issues, url: null, credential: null, keepsCredential }] }],
  ["a plugin without connections", "PluginConnectionList", { pluginId: "example.theme", connections: [] }],
  ["an owner enters an address and a credential", "PluginConnectionSet", { url: "https://issues.example.invalid", credential: { value: enteredSecret } }],
  ["an owner changes the address alone", "PluginConnectionSet", { url: "https://tracker.example.invalid" }],
  ["an owner removes the credential", "PluginConnectionSet", { url: "https://tracker.example.invalid", credential: null }],
  ["the connection says how its credential is kept", "PluginConnection", { ...issues, url: "https://issues.example.invalid", credential: { ...inVault, path: keepsCredential.path, key: "credential" }, keepsCredential }],
  ["a connection that signs its calls and serves only people, from the Controller", "PluginConnection", signedConnection],
  ["a call that a person began", "SignedCall", signedCall],
  ["a call that an agent began for a person without a name, on a server", "SignedCall", { ...signedCall, caller: { ...signedCall.caller, origin: "agent", place: "server", user: { ...signedCall.caller.user, name: null } }, payload: null }],
  ["the key that the calls are checked with", "SigningKey", { algorithm: "ml-dsa-44", fingerprint: "0f1e 2d3c 4b5a 6978 8796 a5b4", publicKey: "bm90LWEta2V5" }],
];

/** Values the definitions refuse. */
export const malformedSources: readonly (readonly [name: string, definition: string, value: unknown])[] = [
  ["an answer that holds the token", "PluginSourceRecord", { source: "github:acme-robotics", token: { ...onController, value: enteredSecret } }],
  ["npm with a token", "PluginSourceRecord", { source: "npm", token: onController }],
  ["a name that GitHub gives no organization", "PluginSourceAdd", { organization: "acme/robotics", token: { value: enteredSecret } }],
  ["a secret and a path at once", "PluginSourceToken", { token: { value: enteredSecret, path: "github/packages", key: "token" } }],
  ["a source with a capital letter", "PluginStageRequest", { ...stageRequest, source: "github:Acme" }],
  ["an owner cannot allow a connection another action", "PluginConnectionSet", { url: "https://issues.example.invalid", actions: ["delete"] }],
  ["an owner cannot take a limit off a plugin's connection", "PluginConnectionSet", { url: "https://issues.example.invalid", personOnly: false }],
  ["a call that a plugin says it began", "SignedCall", { ...signedCall, caller: { ...signedCall.caller, origin: "plugin" } }],
  ["a call that does not say who began it", "SignedCall", { ...signedCall, caller: { place: "controller", pluginId: "example.links", user: signedCall.caller.user } }],
];

/** What each request about a source or a connection is refused with. */
export const sourceRefusals = [
  ["a user who is not a service owner", { code: "denied", reason: "not_owner" }],
  ["the organization is a source already", { code: "refused", reason: "source_exists", names: ["github:acme-robotics"] }],
  ["the organization is no source", { code: "refused", reason: "unknown_source", names: ["github:acme-robotics"] }],
  ["GitHub has no such organization, or the token cannot read it, and the old token stays", { code: "refused", reason: "source_refused", names: ["github:acme-robotics"] }],
  ["GitHub does not answer", { code: "unavailable", reason: "source_unreachable", target: { kind: "controller" } }],
  ["the plugin is not installed", { code: "refused", reason: "unknown_plugin", names: ["example.links"] }],
  ["the plugin declares no such connection", { code: "refused", reason: "unknown_connection", names: ["example.links.builds"] }],
  ["a connection that every plugin can call has the name", { code: "refused", reason: "connection_exists", names: ["example.links.issues"] }],
  ["OpenBao does not let Kiroshi write the secret", { code: "refused", reason: "secret_refused", names: ["github:acme-robotics"] }],
  ["someone replaced the secret in OpenBao since", { code: "refused", reason: "secret_changed", names: ["example.links.issues"] }],
  ["there is no secret where the owner said", { code: "refused", reason: "secret_unreadable", names: ["github:acme-robotics"] }],
  ["OpenBao does not answer", { code: "unavailable", reason: "secrets_unreachable", target: { kind: "controller" } }],
] as const;

const [, { plugins: published }] = catalogs[0]!;
const teamPlugin: PublishedPlugin = { uses: [], source: "github:acme-robotics", packageName: "@acme-robotics/kiroshi-links", version: "2.0.0", publishedAt: "2026-12-26T00:00:00Z", pluginId: "acme.links", owner: { kind: "scope", name: "acme-robotics" } };
/** The list with an organization beside npm, and with one whose token GitHub no longer accepts. */
export const teamCatalog: PluginCatalog = { sources: [{ source: "npm", state: "listed" }, { source: "github:acme-robotics", state: "listed" }, { source: "github:acme-labs", state: "refused" }], plugins: [teamPlugin, ...published] };

export interface EarlierPluginsCase {
  readonly name: string;
  readonly apiVersion: string;
  readonly catalog: Pick<PluginCatalog, "sources"> & { plugins: readonly EarlierPublishedPlugin[] };
  readonly staged: EarlierStagedPlugin;
}

/** What each API version reads of the same list and the same staged package. */
const oldList = teamCatalog.plugins.map(({ uses: _uses, ...plugin }) => plugin);
const oldStage = { ...stagedPlugin, plugin: oldList[1]!, access: { required: ["config.read", "connection.call:issues"], optional: [] } };
export const earlierPluginsCases: readonly EarlierPluginsCase[] = [
  { name: "API 1.3 reads every source and an empty settings hint", apiVersion: "1.3", catalog: { sources: teamCatalog.sources, plugins: oldList }, staged: { ...oldStage, suggestedRequired: [] } },
  { name: "API 1.2 reads the plugins of npm alone", apiVersion: "1.2", catalog: { sources: [{ source: "npm", state: "listed" }], plugins: oldList.slice(1) }, staged: oldStage },
];

/** What each API version reads of a connection that signs and limits its calls. */
export const earlierConnectionCases: readonly (readonly [apiVersion: string, connection: PluginConnection])[] = [
  ["1.4", signedConnection],
  ["1.3", { ...issues, needsCredential: false, url: "https://issues.example.invalid", credential: null, keepsCredential }],
];

/** Each reason of API 1.3 that can answer a request from before it, with what an earlier caller reads in its place. */
export const earlierReasons: readonly (readonly [reason: string, earlier: string])[] = [
  ["connection_exists", "policy_in_use"],
  ["secret_refused", "policy_in_use"],
  ["secret_changed", "policy_in_use"],
  ["secret_unreadable", "policy_in_use"],
  ["secrets_unreachable", "server_unavailable"],
];

const add = addCases[0]!.request;
/** Requests to stage and to add, and whether API 1.2 defines them. API 1.3 defines each. */
export const earlierRequests: readonly (readonly [name: string, request: PluginStageRequest | PluginUpdateStageRequest | PluginAddRequest, defined: boolean])[] = [
  ["staging a package of npm", stageRequest, true],
  ["staging a package of an organization", { source: teamPlugin.source, packageName: teamPlugin.packageName, version: teamPlugin.version }, false],
  ["staging a newer version of an installed plugin", updateStageRequest, false],
  ["adding a plugin that is on for everyone", add, true],
  ["adding a plugin as required", { ...add, use: "required" }, false],
];
