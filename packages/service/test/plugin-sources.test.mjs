// The sources of plugins on a running Controller: an owner adds a GitHub organization, gives it another
// token and removes it, its plugins stand beside npm's, and an installed one updates from its own source.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createPluginUpdates } from "../src/extensions/updates.mjs";
import { PackageSourceError } from "../src/plugins/sources.mjs";
import { add, OPERATION, PLUGIN, records, requestFor, stage, update, updateFor, world, writePlugin } from "./support/adding.mjs";
import { API, FILES, GITHUB_TOKEN, REGISTRY, startGithub } from "./support/github.mjs";
import { startNpm } from "./support/npm.mjs";
import { OPENBAO_TOKEN, startOpenBao } from "./support/openbao.mjs";
import { CONTRACT_HEADERS, waitFor } from "./support/policy-helpers.mjs";

const HOUR = 60 * 60 * 1000;
const NAME = "@acme-robotics/kiroshi-links";
const GITHUB = "github:acme-robotics";
const PLACE = "kv/kiroshi/github/acme-robotics";
const token = { value: GITHUB_TOKEN };

/** A Controller with npm and GitHub on local ports. `vault` connects it to a made-up OpenBao. */
async function start(t, { vault = false } = {}) {
  const here = await world(t);
  const npm = await startNpm(t);
  const github = await startGithub(t);
  const bao = vault ? await startOpenBao() : null;
  let extraOptions = {};
  if (bao) {
    t.after(() => bao.close());
    const folder = mkdtempSync(join(tmpdir(), "kiroshi-bao-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, "token"), OPENBAO_TOKEN, { mode: 0o600 });
    extraOptions = { "vault-address": bao.address, "vault-mount": "kv", "vault-auth-mode": "token", "vault-auth-token-file": join(folder, "token") };
  }
  let ahead = 0;
  const clock = () => Date.now() + ahead;
  let controller = await here.start({ clock, extraOptions });
  const owner = await here.session(controller, "owner-1", "Ana");
  /** Every answer, to search for a token. */
  const answers = [];
  const send = async (path, options = {}) => {
    const answer = await controller.api(path, { session: owner, headers: CONTRACT_HEADERS, ...options });
    answers.push(answer.body);
    return answer;
  };
  const files = (folder) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return {
    here,
    npm,
    github,
    bao,
    owner,
    send,
    controller: () => controller,
    later: (ms) => (ahead += ms),
    publish: (version = "1.0.0", options = {}) => github.publish(writePlugin(here.scratch, version, { name: NAME, keywords: ["kiroshi-plugin"], ...options })),
    publishOnNpm: (version, options = {}) => npm.publish(writePlugin(here.scratch, version, { name: NAME, keywords: ["kiroshi-plugin"], ...options })),
    addSource: (body = { organization: "acme-robotics", token }) => send("plugin-sources", { method: "POST", body }),
    list: async (query = "", more = "") => (await send(`plugin-catalog?query=${encodeURIComponent(query)}${more}`)).body,
    /** The Controller again, after `change` did something to its files. */
    async restart(change = () => {}) {
      await here.stop(controller);
      change();
      controller = await here.start({ stateDir: controller.state, listenPort: controller.port, clock, extraOptions });
      await waitFor(async () => (await controller.api("auth/session").catch(() => null)) !== null, { label: "the Controller answers" });
    },
    /** Where the text is: in an answer, the log, or a file of the Controller's state. */
    holding: (text) => [...answers.filter((body) => JSON.stringify(body)?.includes(text)).map(() => "an answer"), ...(JSON.stringify(controller.events).includes(text) ? ["the log"] : []), ...files(controller.state).filter((file) => readFileSync(file, "latin1").includes(text)).map((file) => file.slice(controller.state.length + 1))],
  };
}
const refusalOf = ({ status, body }) => [status, body.error?.code, body.error?.reason, body.error?.names];
const seen = ({ sources, plugins }) => [Object.fromEntries(sources.map(({ source, state }) => [source, state])), plugins.map(({ source, packageName }) => `${source} ${packageName}`)];

test("an owner adds an organization and its plugins stand in the same list, and the token shows nowhere", async (t) => {
  const { here, github, controller, publish, publishOnNpm, addSource, list, send, owner, holding } = await start(t);
  const member = await here.session(controller(), "member-1", "Ben");
  publish();
  publishOnNpm("9.0.0", { pluginId: "example.links-on-npm" });
  assert.deepEqual((await send("plugin-sources")).body, { sources: [{ source: "npm" }], keepsTokens: { kept: "controller" } });

  for (const [path, method, body] of [["plugin-sources", "GET"], ["plugin-sources", "POST", { organization: "acme-robotics", token }], ["plugin-sources/acme-robotics", "PUT", { token }], ["plugin-sources/acme-robotics", "DELETE"]]) {
    assert.deepEqual(refusalOf(await send(path, { method, body, session: member })).slice(0, 3), [403, "denied", "not_owner"], method);
    assert.equal((await send(path, { method, body, headers: { "Kiroshi-Api-Version": "1.2" } })).body.error.code, "unsupported_version", method);
  }
  for (const body of [{}, { organization: "acme/robotics", token }, { organization: "acme-robotics" }, { organization: "acme-robotics", token: {} }]) assert.equal((await addSource(body)).body.error.reason, "malformed_request");
  assert.deepEqual(refusalOf(await send("plugin-sources/acme-robotics", { method: "PUT", body: { token } })), [409, "refused", "unknown_source", [GITHUB]]);
  assert.deepEqual(github.requests, []);

  // Nothing is added with a wrong token, for an organization that is not there, or while GitHub does not answer.
  assert.deepEqual(refusalOf(await addSource({ organization: "acme-robotics", token: { value: "wrong-token-3d1f" } })), [409, "refused", "source_refused", [GITHUB]]);
  assert.deepEqual(refusalOf(await addSource({ organization: "acme-labs", token })), [409, "refused", "source_refused", ["github:acme-labs"]]);
  assert.deepEqual(refusalOf(await addSource({ organization: "acme-robotics", token: { path: "team/github", key: "token" } })), [409, "refused", "secret_unreadable", [GITHUB]]);
  github.isDown = true;
  assert.deepEqual(refusalOf(await addSource()), [503, "unavailable", "source_unreachable", undefined]);
  github.isDown = false;
  assert.deepEqual([(await send("plugin-sources")).body.sources, holding(GITHUB_TOKEN), holding("wrong-token-3d1f")], [[{ source: "npm" }], [], []]);

  const added = await addSource({ organization: "Acme-Robotics", token });
  assert.deepEqual([added.status, added.body], [201, { source: GITHUB, token: { kept: "controller" } }]);
  assert.ok(isApiValue("PluginSourceRecord", added.body));
  assert.deepEqual(refusalOf(await addSource()), [409, "refused", "source_exists", [GITHUB]]);
  const { body: sources } = await send("plugin-sources");
  assert.ok(isApiValue("PluginSourceList", sources));
  assert.deepEqual(sources.sources, [{ source: "npm" }, added.body]);

  const before = github.requests.length;
  const all = await list();
  assert.ok(isApiValue("PluginCatalog", all), JSON.stringify(all));
  assert.deepEqual(seen(all), [{ npm: "listed", [GITHUB]: "listed" }, [`${GITHUB} ${NAME}`, `npm ${NAME}`]]);
  assert.equal(github.requests.length, before, "what adding it read is not read again");
  assert.deepEqual(seen(await list("robotics/kiroshi")), [{ npm: "listed", [GITHUB]: "listed" }, [`${GITHUB} ${NAME}`, `npm ${NAME}`]]);
  assert.deepEqual(seen(await list(NAME, "&source=npm")), [{ npm: "listed" }, [`npm ${NAME}`]]);
  assert.deepEqual(seen(await list(NAME, `&source=${encodeURIComponent(GITHUB)}`)), [{ [GITHUB]: "listed" }, [`${GITHUB} ${NAME}`]]);
  const { body: earlier } = await send("plugin-catalog", { headers: { "Kiroshi-Api-Version": "1.2" } });
  assert.deepEqual(seen(earlier), [{ npm: "listed" }, [`npm ${NAME}`]]);
  assert.equal((await send("plugins/stage", { method: "POST", headers: { "Kiroshi-Api-Version": "1.2" }, body: { source: GITHUB, packageName: NAME, version: "1.0.0" } })).body.error.reason, "malformed_request");

  assert.deepEqual(holding(GITHUB_TOKEN), [join("controller", "plugin-sources.json")]);
  assert.equal(statSync(join(controller().state, "controller", "plugin-sources.json")).mode & 0o777, 0o600);
  assert.deepEqual(new Set(github.requests.filter(({ token: sent }) => sent !== null).map(({ address }) => new URL(address).origin)), new Set([API, REGISTRY]));
  assert.ok(github.requests.some(({ address, token: sent }) => address.startsWith(FILES) && sent === null));
  assert.equal((await controller().api("plugin-sources", { session: owner })).status, 400, "it needs a version");
});

test("another token is used once it works, and the old one stays in use until then", async (t) => {
  const { github, bao, send, publish, addSource, list, holding, restart, later } = await start(t, { vault: true });
  publish();
  assert.deepEqual((await send("plugin-sources")).body.keepsTokens, { kept: "vault", mount: "kv", path: "kiroshi/github" });
  const replace = (entry) => send("plugin-sources/Acme-Robotics", { method: "PUT", body: { token: entry } });
  assert.deepEqual((await addSource()).body, { source: GITHUB, token: { kept: "vault", mount: "kv", path: "kiroshi/github/acme-robotics", key: "token" } });
  assert.deepEqual([bao.versions(PLACE), holding(GITHUB_TOKEN)], [[{ token: GITHUB_TOKEN }], []]);

  const stillLists = async () => (later(HOUR), seen(await list())[0][GITHUB]);
  assert.deepEqual(refusalOf(await replace({ value: "wrong-token-3d1f" })), [409, "refused", "source_refused", [GITHUB]]);
  assert.deepEqual([bao.versions(PLACE), await stillLists()], [[{ token: GITHUB_TOKEN }], "listed"]);
  // A token that an owner names is tried as well before it counts.
  bao.write("kv/team/github", { token: "wrong-token-3d1f" });
  assert.deepEqual(refusalOf(await replace({ path: "team/github", key: "token" })), [409, "refused", "source_refused", [GITHUB]]);
  assert.deepEqual(refusalOf(await replace({ path: "team/nothing", key: "token" })), [409, "refused", "secret_unreadable", [GITHUB]]);
  assert.equal(await stillLists(), "listed");

  github.tokens.add("second-token");
  assert.equal((await replace({ value: "second-token" })).status, 200);
  github.tokens.delete(GITHUB_TOKEN);
  assert.deepEqual([bao.latest(PLACE), await stillLists()], [{ token: "second-token" }, "listed"]);
  github.tokens.add("third-token");
  bao.write("kv/team/github", { token: "third-token" });
  assert.equal((await replace({ path: "team/github", key: "token" })).body.token.path, "team/github");
  assert.equal(bao.latest(PLACE), null, "the one that Kiroshi wrote goes once nothing uses it");

  // A token replaced in OpenBao counts from the next use, also after a restart, and one deleted there is missed.
  github.tokens.delete("third-token");
  bao.write("kv/team/github", { token: "second-token" });
  assert.equal(await stillLists(), "listed");
  await restart();
  assert.equal(await stillLists(), "listed");
  bao.deleteLatest("kv/team/github");
  assert.equal(await stillLists(), "refused");
  bao.write("kv/team/github", { token: "second-token" });
  assert.equal(await stillLists(), "listed");
  await bao.close();
  assert.equal(await stillLists(), "unreachable");
  assert.deepEqual([holding("second-token"), holding("third-token"), holding("wrong-token-3d1f")], [[], [], []]);
});

test("a write that OpenBao refuses adds nothing, and a removed organization leaves nothing of its token", async (t) => {
  const { github, bao, controller, send, publish, addSource, list, restart } = await start(t, { vault: true });
  publish();
  bao.allows = (method) => method === "GET";
  assert.deepEqual(refusalOf(await addSource()), [409, "refused", "secret_refused", [GITHUB]]);
  assert.deepEqual((await send("plugin-sources")).body.sources, [{ source: "npm" }]);
  bao.allows = () => true;

  // Kiroshi stops between OpenBao's write and its own. The organization is no source, and adding it again works.
  bao.loseWrites = "after";
  assert.equal((await addSource()).body.error.reason, "secrets_unreachable");
  bao.loseWrites = null;
  await restart();
  assert.deepEqual([(await send("plugin-sources")).body.sources, seen(await list())], [[{ source: "npm" }], [{ npm: "listed" }, []]]);
  assert.equal((await addSource()).status, 201);
  assert.equal(seen(await list())[0][GITHUB], "listed");

  bao.allows = (method) => method === "GET";
  assert.deepEqual(refusalOf(await send("plugin-sources/acme-robotics", { method: "DELETE" })), [409, "refused", "secret_refused", [GITHUB]]);
  assert.equal(seen(await list())[0][GITHUB], "listed", "it stays whole");
  bao.allows = () => true;
  const removed = await send("plugin-sources/acme-robotics", { method: "DELETE" });
  assert.ok(isApiValue("PluginSourceList", removed.body));
  assert.deepEqual([removed.body.sources, bao.latest(PLACE)], [[{ source: "npm" }], null]);
  assert.equal(readFileSync(join(controller().state, "controller", "plugin-sources.json"), "utf8").includes("acme"), false);
  const before = github.requests.length;
  assert.deepEqual(seen(await list()), [{ npm: "listed" }, []]);
  assert.deepEqual(refusalOf(await send("plugins/stage", { method: "POST", body: { source: GITHUB, packageName: NAME, version: "1.0.0" } })), [409, "refused", "unknown_source", [GITHUB]]);
  assert.equal(github.requests.length, before);
  assert.deepEqual(refusalOf(await send("plugin-sources/acme-robotics", { method: "DELETE" })), [409, "refused", "unknown_source", [GITHUB]]);
});

test("a source that fails is named and leaves the others listed", async (t) => {
  const { npm, github, later, publish, publishOnNpm, addSource, list, send } = await start(t);
  publish();
  publishOnNpm("1.0.0", { pluginId: "example.links-on-npm" });
  await addSource();
  github.organization("acme-labs");
  await addSource({ organization: "acme-labs", token });
  const [onNpm, onGithub] = [`npm ${NAME}`, `${GITHUB} ${NAME}`];
  const listed = async () => (later(HOUR), seen(await list()));
  assert.deepEqual(await listed(), [{ npm: "listed", [GITHUB]: "listed", "github:acme-labs": "listed" }, [onGithub, onNpm]]);
  npm.setDown(true);
  assert.deepEqual(await listed(), [{ npm: "unreachable", [GITHUB]: "listed", "github:acme-labs": "listed" }, [onGithub]]);
  npm.setDown(false);
  github.isDown = true;
  assert.deepEqual(await listed(), [{ npm: "listed", [GITHUB]: "unreachable", "github:acme-labs": "unreachable" }, [onNpm]]);
  assert.equal((await send("plugins/stage", { method: "POST", body: { source: GITHUB, packageName: NAME, version: "1.0.0" } })).body.error.reason, "source_unreachable");
  github.isDown = false;
  github.tokens.clear();
  assert.deepEqual(await listed(), [{ npm: "listed", [GITHUB]: "refused", "github:acme-labs": "refused" }, [onNpm]]);
  assert.deepEqual(refusalOf(await send("plugins/stage", { method: "POST", body: { source: GITHUB, packageName: NAME, version: "1.0.0" } })), [409, "refused", "source_refused", [GITHUB]]);
});

test("a plugin of an organization runs on the Controller and a server, and updates from there alone", async (t) => {
  const { here, github, controller, owner, publish, publishOnNpm, addSource, send, later, restart, holding } = await start(t);
  const { agent } = await here.agent(controller(), owner, "a");
  publish();
  await addSource();
  const staged = await stage(controller(), owner, { source: GITHUB, packageName: NAME, version: "1.0.0" });
  assert.deepEqual([staged.plugin.source, staged.plugin.repository], [GITHUB, undefined]);
  assert.equal((await add(controller(), owner, requestFor(staged, "add-1"))).status, 201);
  let calls = 0;
  const runs = async () => (await controller().v1("calls", { method: "POST", session: owner, body: { callId: `call-${(calls += 1)}`, operation: OPERATION, target: { kind: "controller" }, input: {} } })).body.result.version;
  assert.equal(await runs(), "1.0.0");
  await waitFor(() => agent.status().activePlugins[0]?.version === "1.0.0", { label: "the plugin on the server" });
  const plugin = async () => (await send("plugins")).body.plugins[0];
  assert.deepEqual((await plugin()).source, { kind: "github-organization", organization: "acme-robotics", packageName: NAME, version: "1.0.0", owner: { kind: "scope", name: "acme-robotics" } });

  // The same name on npm, in a higher version, is another package.
  publishOnNpm("5.0.0");
  const looksAgain = async () => {
    const before = github.requests.length;
    later(HOUR);
    await plugin();
    await waitFor(() => github.requests.length > before, { label: "the Controller asks GitHub" });
  };
  await looksAgain();
  assert.equal((await plugin()).update, null);
  publish("1.1.0");
  await looksAgain();
  await waitFor(async () => (await plugin()).update?.version === "1.1.0", { label: "the newer version of the organization" });
  assert.deepEqual(refusalOf(await send("plugins/stage", { method: "POST", body: { pluginId: PLUGIN, version: "5.0.0" } })), [409, "refused", "unknown_version", [`${NAME}@5.0.0`]]);
  const next = await stage(controller(), owner, { pluginId: PLUGIN, version: "1.1.0" });
  assert.equal(next.plugin.source, GITHUB);
  assert.equal((await update(controller(), owner, updateFor(next, "update-1"))).status, 200);
  assert.equal(await runs(), "1.1.0");
  await waitFor(() => agent.status().activePlugins[0]?.version === "1.1.0", { label: "the newer version on the server" });

  // Without the source it runs on, also after a restart, and nothing newer is looked for.
  publish("1.2.0");
  await looksAgain();
  await waitFor(async () => (await plugin()).update?.version === "1.2.0", { label: "one more version" });
  assert.equal((await send("plugin-sources/acme-robotics", { method: "DELETE" })).status, 200);
  const asked = github.requests.length;
  assert.equal((await plugin()).update, null);
  later(HOUR);
  await restart();
  await waitFor(async () => (await runs().catch(() => null)) === "1.1.0", { label: "it runs after a restart" });
  assert.equal((await plugin()).update, null);
  assert.deepEqual(refusalOf(await send("plugins/stage", { method: "POST", body: { pluginId: PLUGIN, version: "1.2.0" } })), [409, "refused", "unknown_source", [GITHUB]]);
  assert.equal(github.requests.length, asked);
  assert.deepEqual(holding(GITHUB_TOKEN), []);
});

test("npm hears the full name of an organization's package only when GitHub says that it has none", async (t) => {
  const { npm, github, later, publish, publishOnNpm, addSource, list } = await start(t);
  publish("1.0.0", { keywords: [] });
  publishOnNpm("7.0.0", { pluginId: "example.links-on-npm" });
  publishOnNpm("7.0.0", { name: "@acme-robotics/only-on-npm", pluginId: "example.only-on-npm" });
  await addSource();
  const { mock } = globalThis.fetch;
  /** The sources and plugins that a search answers, and whether npm heard the words. */
  const search = async (words) => {
    later(HOUR);
    mock.resetCalls();
    const answer = seen(await list(words));
    const heard = mock.calls.map(({ arguments: [url] }) => decodeURIComponent(String(url)).toLowerCase()).some((url) => url.includes("npmjs.org") && url.includes(words.toLowerCase()));
    return [...answer, heard];
  };
  const onGithub = [{ [GITHUB]: "listed" }, [`${GITHUB} ${NAME}`], false];
  assert.deepEqual(await search(NAME), onGithub);
  assert.deepEqual(await search(NAME.toUpperCase()), onGithub);
  // An organization can publish in both places under its name.
  assert.deepEqual(await search("@acme-robotics/only-on-npm"), [{ npm: "listed", [GITHUB]: "listed" }, ["npm @acme-robotics/only-on-npm"], true]);
  // What is there and is no plugin, or has no newest version, is there all the same.
  publish("1.0.0", { name: "@acme-robotics/library", manifest: { pluginId: undefined } });
  const { packument } = publish("1.0.0", { name: "@acme-robotics/untagged" });
  packument["dist-tags"] = {};
  for (const name of ["@acme-robotics/library", "@acme-robotics/untagged"]) assert.deepEqual(await search(name), [{ [GITHUB]: "listed" }, [], false], name);

  npm.setDown(true);
  assert.deepEqual(await search(NAME), onGithub, "npm that is away hides nothing that GitHub has");
  npm.setDown(false);
  // Nobody says whether the name is private while GitHub does not answer.
  github.isDown = true;
  assert.deepEqual(await search(NAME), [{ [GITHUB]: "unreachable" }, [], false]);
  assert.deepEqual(await search("@acme-robotics/only-on-npm"), [{ [GITHUB]: "unreachable" }, [], false]);
  github.isDown = false;
  github.tokens.clear();
  assert.deepEqual(await search(NAME), [{ [GITHUB]: "refused" }, [], false]);
  // The names of everybody else go to npm as before.
  assert.equal((await search("@example/links"))[2], true);
});

test("a caller of API 1.2 reads npm alone and waits for no other source", async (t) => {
  const { github, publish, publishOnNpm, addSource, send, later } = await start(t);
  publish();
  publishOnNpm("7.0.0", { pluginId: "example.links-on-npm" });
  await addSource();
  later(HOUR);
  github.requests.splice(0);
  const { promise, resolve } = Promise.withResolvers();
  github.until = promise;
  try {
    for (const more of ["", `?query=${encodeURIComponent(NAME)}`, `?source=${encodeURIComponent(GITHUB)}`]) assert.deepEqual(seen((await send(`plugin-catalog${more}`, { headers: { "Kiroshi-Api-Version": "1.2" } })).body), [{ npm: "listed" }, [`npm ${NAME}`]], more);
  } finally {
    resolve();
  }
  assert.deepEqual(github.requests, []);
});

test("an installed plugin takes no version from another source, whichever request brings it, until it is removed", async (t) => {
  const { here, controller, owner, publish, publishOnNpm, addSource, send, restart } = await start(t);
  publish();
  await addSource();
  assert.equal((await add(controller(), owner, requestFor(await stage(controller(), owner, { source: GITHUB, packageName: NAME, version: "1.0.0" }), "add-1"))).status, 201);
  const before = await records(controller(), owner);
  const pinned = async () => (({ version, source }) => [version, source.kind])((await send("plugins")).body.plugins[0]);

  publishOnNpm("2.0.0");
  const folder = writePlugin(here.scratch, "2.0.0", { name: NAME });
  publish("2.0.0", { name: "@acme-robotics/kiroshi-links-too" });
  const refused = /^`example\.links` is `@acme-robotics\/kiroshi-links` from the GitHub organization `acme-robotics`, and takes no version of (.+)\. To change where it comes from, remove the plugin and add it again\.$/u;
  const brought = {
    "`@acme-robotics/kiroshi-links` from npm": { source: "npm", packageName: NAME, version: "2.0.0" },
    "`@acme-robotics/kiroshi-links` from a folder": { kind: "local", directory: folder },
    // The ID of a plugin is no name that somebody owns, so another package of the same source can carry it.
    "`@acme-robotics/kiroshi-links-too` from the GitHub organization `acme-robotics`": { source: GITHUB, packageName: "@acme-robotics/kiroshi-links-too", version: "2.0.0" },
  };
  for (const [what, body] of Object.entries(brought)) {
    const requests = {
      update: (staged) => update(controller(), owner, updateFor(staged, `update-${what.length}`)),
      add: (staged) => add(controller(), owner, requestFor(staged, `add-${what.length}`)),
      // What adding from a registry sends.
      trust: ({ stagedId, places }) => send("plugins/trust", { method: "POST", body: { stagedId, confirm: places.map(({ exposure }) => exposure) } }),
    };
    for (const [way, send] of Object.entries(requests)) {
      const answer = await send(await stage(controller(), owner, body));
      assert.deepEqual(refusalOf(answer), [409, "refused", "incompatible_upgrade", [PLUGIN]], `${what}, ${way}`);
      assert.equal(refused.exec(answer.body.error.message)?.[1], what, answer.body.error.message);
    }
  }
  assert.deepEqual([await records(controller(), owner), await pinned()], [before, ["1.0.0", "github-organization"]]);

  // Its own source brings the next version, and another one does once the plugin was removed.
  publish("1.1.0");
  assert.equal((await update(controller(), owner, updateFor(await stage(controller(), owner, { source: GITHUB, packageName: NAME, version: "1.1.0" }), "update-own"))).status, 200);
  // An earlier Kiroshi let an owner go back, and could keep a newer version from elsewhere.
  const file = join(controller().state, "controller", "plugins", "plugins.json");
  await restart(() => {
    const kept = JSON.parse(readFileSync(file, "utf8"));
    const { releases } = kept.plugins[PLUGIN];
    kept.plugins[PLUGIN].version = "1.0.0";
    releases["1.1.0"].source = { kind: "public-registry", registryUrl: "https://registry.npmjs.org", packageName: NAME, version: "1.1.0" };
    writeFileSync(file, JSON.stringify(kept));
  });
  assert.deepEqual(refusalOf(await send("plugins/pin", { method: "POST", body: { pluginId: PLUGIN, version: "1.1.0" } })), [409, "refused", "incompatible_upgrade", [PLUGIN]]);
  assert.equal((await send(`plugins/${PLUGIN}`, { method: "DELETE" })).status, 200);
  assert.equal((await add(controller(), owner, requestFor(await stage(controller(), owner, brought["`@acme-robotics/kiroshi-links` from npm"]), "add-npm"))).status, 201);
  assert.deepEqual(await pinned(), ["2.0.0", "public-registry"]);

  // An owner names npm by its address, and it is the same place.
  publishOnNpm("2.1.0");
  const { stagedId, places } = await stage(controller(), owner, { kind: "public-registry", registryUrl: "https://registry.npmjs.org/", packageName: NAME, version: "2.1.0" });
  assert.equal((await send("plugins/trust", { method: "POST", body: { stagedId, confirm: places.map(({ exposure }) => exposure) } })).status, 201);
  assert.deepEqual(await pinned(), ["2.1.0", "public-registry"]);
});

test("a source that wants no more requests for now does not stop the look at another", async (t) => {
  let now = 0;
  const from = (pluginId, source) => ({ pluginId, version: "1.0.0", pinned: { source: { packageName: "@acme-robotics/links", ...source } } });
  const npm = { kind: "public-registry", registryUrl: "https://registry.npmjs.org" };
  const github = { kind: "github-organization", organization: "acme-robotics" };
  const all = [from("a", github), from("b", npm), from("c", { ...github, packageName: "@acme-robotics/more" }), from("d", { ...npm, packageName: "more" })];
  const asked = [];
  /** The sources that refuse, with how long they want to wait. */
  const pauses = { "github:acme-robotics": HOUR };
  const catalogOf = (source) => ({
    async latest(name) {
      asked.push(`${source} ${name}`);
      if (source in pauses) throw new PackageSourceError("source_unreachable", "not now", 400, { retryAfterMs: pauses[source] });
      return { version: source === "npm" ? "3.0.0" : "2.0.0", publishedAt: "2026-12-27T08:00:00.000Z" };
    },
  });
  const updates = createPluginUpdates({ plugins: { listInstalledPlugins: () => all, getInstalledPlugin: (id) => all.find(({ pluginId }) => pluginId === id) }, catalogOf, changed() {}, clock: () => now });
  const look = async (minutes) => {
    now += minutes * 60 * 1000;
    updates.ownerReads();
    await new Promise(setImmediate);
    return asked.splice(0);
  };
  assert.deepEqual(await look(0), ["github:acme-robotics @acme-robotics/links", "npm @acme-robotics/links", "npm more"]);
  assert.deepEqual(all.map((plugin) => updates.updateOf(plugin)?.version), [undefined, "3.0.0", undefined, "3.0.0"], "the same name on npm says nothing of the organization's");
  delete pauses["github:acme-robotics"];
  pauses.npm = null;
  assert.deepEqual(await look(59), ["npm @acme-robotics/links"]);
  assert.deepEqual(await look(1), ["github:acme-robotics @acme-robotics/links", "github:acme-robotics @acme-robotics/more"]);
  assert.deepEqual(all.map((plugin) => updates.updateOf(plugin)?.version), ["2.0.0", "3.0.0", "2.0.0", "3.0.0"]);
});

test("Controller-level GitHub organization update checks classify newer-Kiroshi versions before and after restart", async (t) => {
  const { controller, owner, publish, addSource, send, later, restart } = await start(t);
  publish("1.0.0");
  await addSource();
  const staged = await stage(controller(), owner, { source: GITHUB, packageName: NAME, version: "1.0.0" });
  assert.equal((await add(controller(), owner, requestFor(staged, "add-gh-1"))).status, 201);
  const plugin = async () => (await send("plugins")).body.plugins[0];

  // Newly added organization catalog receives controllerRuntime and classifies 2.0.0 as incompatibleUpdate.
  publish("2.0.0", { backend: { backendContract: "1.7" } });
  later(HOUR);
  await waitFor(async () => (await plugin()).incompatibleUpdate?.version === "2.0.0", { label: "GitHub org classifies 2.0.0 as incompatibleUpdate" });
  assert.equal((await plugin()).update, null);

  // After a Controller restart, persisted organization catalogs also receive controllerRuntime.
  publish("2.1.0", { manifest: { hostApi: "^1.1.0" } });
  await restart();
  await waitFor(async () => (await plugin()).incompatibleUpdate?.version === "2.1.0", { label: "restarted GitHub org classifies 2.1.0 as incompatibleUpdate" });
  assert.equal((await plugin()).update, null);
});
