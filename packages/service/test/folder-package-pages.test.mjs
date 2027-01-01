// A package from a folder or another registry goes through the pages of a listed one: the page that adds
// a plugin, and the page that updates it. Only the question where the package is belongs to it alone.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";

import WebSocket from "ws";

import { whyUnread } from "../src/extensions/ui/words.js";
import { packDirectoryToTarball, sha512Integrity } from "../src/plugins/tarball.mjs";
import { OPERATION, PLUGIN, SERVERS, updateFor, world, writePlugin } from "./support/adding.mjs";
import { startNpm } from "./support/npm.mjs";
import { loadFrontendRuntime } from "./support/frontend-runtime.mjs";
import { openWindow } from "./support/pages.mjs";
import { waitFor } from "./support/policy-helpers.mjs";

const TITLES = { configuration: { title: "Link Titles", settings: { label: { type: "string" } } } };

async function setup(t) {
  const here = await world(t);
  await startNpm(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  await here.agent(controller, owner, "a");
  const window = await openWindow(t, controller, owner);
  const folder = (version, { manifest, ...options } = {}) => writePlugin(here.scratch, version, { description: "Shows what a link leads to.", ...options, manifest: { ...TITLES, ...manifest } });
  /** Says in the dialog where the package is, from the list or from a plugin's Versions. */
  const choose = async (directory) => {
    window.byId("package-folder").value = directory;
    window.press("Review package");
  };
  const fromList = async (directory) => {
    await window.go("/controller/plugins/add");
    window.press("Add from a folder or registry");
    await choose(directory);
  };
  const fromVersions = async (directory) => {
    await window.go(`/controller/plugins/${PLUGIN}/versions`);
    window.press("Install from a folder or registry");
    await choose(directory);
  };
  const paths = () => window.sent.filter(({ method }) => method === "POST").map(({ path }) => path);
  return { here, controller, owner, window, folder, fromList, fromVersions, paths };
}

async function addFrom(s, directory) {
  await s.fromList(directory);
  await s.window.says("Where it runs");
  s.window.press("Add Link Titles");
  await s.window.says("Link Titles is added");
}

test("a plugin from a folder is added on the page of the list, and works when it is done", async (t) => {
  const s = await setup(t);
  const { window, controller } = s;
  await controller.api("pairings", { method: "POST", session: s.owner, body: { link: s.here.servers.link(SERVERS.a), environmentId: "env-a" } });
  await s.fromList(s.folder("1.0.0"));
  await window.says("Link Titles", "Shows what a link leads to.", "What it uses", "Who uses it", "Where it runs", "Kiroshi Controller and server-a, and servers you add later", "A folder on the server", "Its code runs with Kiroshi's own rights. Add it only if you trust example.");
  assert.equal(location.pathname, "/controller/plugins/add/package");
  assert.doesNotMatch(window.text(), /Nothing proves|npm|undefined/u);
  window.byId("use-on").choose();
  window.press("Add Link Titles");
  await window.says("Change where it runs");
  await waitFor(async () => (await window.refresh(), window.text().split("Running").length === 3), { label: "it runs in both places" });
  await window.says("Link Titles is added", "It is on for everyone who is signed in to T3 Code");
  assert.deepEqual(s.paths(), ["plugins/stage", "plugins/add"]);
  assert.equal(controller.events.filter(({ event }) => event === "plugin-failed").length, 0);
});

test("a folder with a newer version leads to the update, and one with an older version changes nothing", async (t) => {
  const s = await setup(t);
  const { window, folder } = s;
  await addFrom(s, folder("1.0.0"));
  await s.fromList(folder("0.9.0"));
  await window.says("Version 1.0.0 is installed, and this package holds 0.9.0. To install a change, give it a higher version.");
  await s.fromVersions(folder("0.9.0"));
  await window.says("0.9.0 is not newer", "Version 1.0.0 is installed. To install a change, give it a higher version.");

  const newer = folder("1.1.0");
  writeFileSync(join(newer, "CHANGELOG.md"), "# Changelog\n\n## 1.1.0\n\nTitles show at once.\n");
  await s.fromList(newer);
  await window.says("Version 1.0.0 is installed, and this package holds 1.1.0.");
  window.press("Update to 1.1.0");
  await window.says("Update Link Titles to 1.1.0", "You have 1.0.0.", "Titles show at once.", "What it uses");
  window.press("Update to 1.1.0");
  await window.says("Link Titles 1.1.0 is installed");

  await s.fromVersions(folder("1.2.0"));
  await window.says("Update Link Titles to 1.2.0", "Its author wrote no notes for this version.");
  assert.doesNotMatch(window.text(), /Look at it on|undefined/u);
  window.press("Update to 1.2.0");
  await window.says("Link Titles 1.2.0 is installed");
  assert.ok(!s.paths().includes("plugins/trust"));
});

test("a package that is another plugin, or comes from somewhere else, changes nothing", async (t) => {
  const s = await setup(t);
  const { window, folder } = s;
  await addFrom(s, folder("1.0.0"));
  await s.fromVersions(folder("2.0.0", { pluginId: "acme.tools" }));
  await window.says("This package holds another plugin", "It is Link Titles (acme.tools). Nothing was changed.");
  await s.fromVersions(folder("2.0.0", { name: "@acme/kiroshi-links" }));
  await window.says("This package comes from somewhere else", "The installed plugin is @example/kiroshi-links from a folder on the server, and takes versions only from there.");
  await s.fromList(folder("2.0.0", { name: "@acme/kiroshi-links" }));
  await window.says(`Another package is installed as ${PLUGIN}`, "@example/kiroshi-links from a folder on the server has the same ID");
});

test("a broken package says what is wrong with it, and one whose code does not start points at the log", async (t) => {
  const s = await setup(t);
  const { window, folder, controller, here } = s;
  await s.fromList(join(here.scratch, "missing"));
  await window.says(`There is no folder ${join(here.scratch, "missing")}`, "Check its path. Kiroshi looks for it on the machine that the Controller runs on. Nothing was added.", "Try again");
  const directory = folder("1.0.0", { manifest: { places: ["nowhere"] } });
  await s.fromList(directory);
  await window.says("This plugin cannot be added", "places", "Nothing was added.");
  // Its author puts it right and tries again on the same page.
  const repaired = folder("1.0.0", { load: "missingName();" });
  await s.fromList(repaired);
  await window.says("Where it runs");
  window.press("Add Link Titles");
  await window.says("This plugin cannot be added", "Its code does not start. The Controller's log says why. Nothing was added.");
  const failed = controller.events.filter(({ event }) => event === "plugin-failed");
  assert.equal(failed.length, 1);
  assert.match(failed[0].pluginSays[0], /missingName is not defined/u);
  assert.doesNotMatch(window.text(), /missingName/u);
  // Trying again reads the folder again.
  writeFileSync(join(repaired, "backend.mjs"), "export const invoke = () => [0, {}];\nexport const resume = (outcome) => [0, outcome];\n");
  window.press("Try again");
  await window.says("Where it runs");
  window.press("Add Link Titles");
  await window.says("Link Titles is added");
  await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session: s.owner });

  await addFrom(s, folder("1.0.0"));
  const newer = folder("1.1.0", { load: "missingName();" });
  await s.fromVersions(newer);
  await window.says("Update Link Titles to 1.1.0");
  window.press("Update to 1.1.0");
  await window.says("This version cannot be installed", "Its code does not start. The Controller's log says why. 1.0.0 keeps working. Nothing was changed.");
  writeFileSync(join(newer, "backend.mjs"), "export const invoke = () => [0, {}];\nexport const resume = (outcome) => [0, outcome];\n");
  window.press("Try again");
  await window.says("Update Link Titles to 1.1.0", "Not now");
  await s.fromVersions(join(here.scratch, "missing"));
  await window.says(`There is no folder ${join(here.scratch, "missing")}`, "Check its path.", "1.0.0 keeps working.");
});

test("a package from another registry takes the same page, and a registry that is down says so", async (t) => {
  const s = await setup(t);
  const { window } = s;
  const bytes = packDirectoryToTarball(s.folder("1.0.0", { name: "links" }));
  const server = createServer((request, response) => {
    if (request.url.endsWith(".tgz")) return void response.end(bytes);
    if (request.url !== "/links/1.0.0") return void response.writeHead(404).end();
    response.end(JSON.stringify({ name: "links", version: "1.0.0", dist: { tarball: `${registry}/links.tgz`, integrity: sha512Integrity(bytes) } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const registry = `http://127.0.0.1:${server.address().port}`;
  const open = (registryUrl) => window.go("/controller/plugins/add/package", { from: { kind: "public-registry", packageName: "links", version: "1.0.0", registryUrl } });
  await open(registry);
  await window.says("Where it runs", "127.0.0.1", "Add it only if you trust its author.");
  window.press("Add Link Titles");
  await window.says("Link Titles is added");
  await open("http://127.0.0.1:9");
  await window.says("This plugin cannot be added", "The registry at 127.0.0.1:9 does not answer.", "Try again");

  // The address alone names no package.
  await window.go("/controller/plugins/add/package");
  await window.says("Nothing is published yet", "Add from a folder or registry");
});

/** Somebody's open T3 Code window: what the plugin's part in it says, each time the window took one up. */
async function openT3Code(t, s) {
  const { createLiveActivation } = await loadFrontendRuntime(s.here.scratch);
  const APP = "t3code://app";
  const loaded = [];
  const activation = createLiveActivation({
    storage: null,
    reconnectBaseMs: 50,
    webSocket: (url) => new WebSocket(url, { headers: { Origin: APP } }),
    onDefinitionsChange() {},
    fetch: async (input, init = {}) => String(input).startsWith("/")
      ? Response.json({ kind: "kiroshi-service-configuration", version: 1, origin: s.controller.origin, apiUrl: `${s.controller.origin}/api/`, eventsUrl: `${s.controller.origin.replace("http", "ws")}/ws` })
      : fetch(input, { ...init, headers: { Origin: APP, ...init.headers } }),
    async loadModule(plugin, { config, session }) {
      const answer = await fetch(new URL(plugin.apiBundlePath, config.apiUrl), { headers: { Origin: APP, Authorization: `Bearer ${session}` } });
      loaded.push([plugin.version, (await answer.text()).trim()]);
      return {};
    },
  });
  t.after(() => activation.close());
  await activation.start();
  assert.ok(await activation.setSession(s.owner));
  return loaded;
}

test("an author changes a line and installs the same version again: it runs on the Controller, on a server and in an open window", async (t) => {
  const s = await setup(t);
  const { window, controller, owner, here } = s;
  await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } });
  const directory = s.folder("1.0.0", { manifest: { frontend: { module: "frontend.mjs" } } });
  const write = (line) => {
    writeFileSync(join(directory, "backend.mjs"), `export const invoke = () => [0, { line: ${JSON.stringify(line)} }];\nexport const resume = (outcome) => [0, outcome];\n`);
    writeFileSync(join(directory, "frontend.mjs"), `// ${line}\n`);
  };
  const says = async (target) => (await controller.v1("calls", { method: "POST", session: owner, body: { callId: crypto.randomUUID(), operation: OPERATION, target, input: {} } })).body?.result;
  const both = [{ kind: "controller" }, { kind: "server", environmentId: "env-a" }];

  write("first");
  await s.fromList(directory);
  await window.says("Where it runs");
  window.byId("use-on").choose();
  window.press("Add Link Titles");
  await window.says("Change where it runs");
  const inT3Code = await openT3Code(t, s);
  await waitFor(() => inT3Code.length === 1, { label: "the window has the plugin" });
  assert.deepEqual(inT3Code[0], ["1.0.0", "// first"]);

  // The list leads there too.
  write("second");
  await s.fromList(directory);
  await window.says("Link Titles is already added", "Version 1.0.0 is installed. The folder changed since.");
  window.press("Review it again");
  for (const [version, line, next] of [["1.0.0+2", "second", "third"], ["1.0.0+3", "third", "fourth"], ["1.0.0+4", "fourth", null]]) {
    await window.says("Install Link Titles again", "What it uses", `Its package.json says 1.0.0. Kiroshi counts each install of it from the folder, so this one is ${version}.`);
    assert.doesNotMatch(window.text(), /What's new/u);
    window.press("Install again");
    await window.says("Change where it runs");
    await waitFor(async () => (await window.refresh(), window.text().includes(`Link Titles ${version} is installed`)), { label: `${version} is installed everywhere` });
    for (const target of both) await waitFor(async () => (await says(target))?.line === line, { label: `${line} on the ${target.kind}` });
    await waitFor(() => inT3Code.at(-1)[0] === version, { label: `${version} in the open window` });
    assert.deepEqual(inT3Code.at(-1), [version, `// ${line}`]);
    if (next === null) break;
    // Nothing changed yet, so there is nothing to install. Trying again on the same page finds the change.
    await s.fromVersions(directory);
    await window.says("Nothing changed in the folder", `It holds exactly what is installed, ${version}.`);
    if (version === "1.0.0+2") {
      await s.fromList(directory);
      await window.says(`Version ${version} is installed. The folder holds nothing new.`);
    }
    write(next);
    await window.go(`/controller/plugins/${PLUGIN}/versions`);
    await window.says(`so this one is ${version}.`);
    window.press("Install from a folder or registry");
    // The dialog knows the folder.
    assert.equal(window.byId("package-folder").value, directory);
    window.press("Review package");
  }
  assert.deepEqual([...new Set(inT3Code.map(([version]) => version))], ["1.0.0", "1.0.0+2", "1.0.0+3", "1.0.0+4"]);

  // What was installed on the way does not pile up: the one before stays for calls that are in it.
  assert.deepEqual(readdirSync(join(controller.state, "controller", "plugins", "installed", PLUGIN)).sort(), ["1.0.0+3", "1.0.0+4"]);
  assert.equal(readdirSync(join(controller.state, "controller", "plugins", "tarballs")).length, 2);
  const { state, port } = controller;
  await here.stop(controller);
  const restarted = await here.again({ state, port });
  assert.equal((await restarted.api("plugins", { session: owner })).body.plugins[0].version, "1.0.0+4");
  await waitFor(async () => (await restarted.v1("calls", { method: "POST", session: owner, body: { callId: crypto.randomUUID(), operation: OPERATION, target: both[0], input: {} } })).body?.result?.line === "fourth", { label: "it runs after a start" });

  // A higher version ends the counting.
  const { body } = await restarted.api("plugins/stage", { method: "POST", session: owner, body: { kind: "local", directory: s.folder("1.0.1") } });
  assert.deepEqual([body.version, body.installed, body.again], ["1.0.1", "1.0.0+4", undefined]);
});

test("the number behind a version satisfies the ranges of the version, and none is given twice", async (t) => {
  const s = await setup(t);
  const { controller, owner } = s;
  const post = async (path, body) => {
    const answer = await controller.api(path, { method: "POST", session: owner, body });
    assert.ok(answer.status < 300, JSON.stringify(answer.body));
    return answer.body;
  };
  const install = async (options) => {
    const staged = await post("plugins/stage", { kind: "local", directory: s.folder("1.0.0", options) });
    await post("plugins/trust", { stagedId: staged.stagedId, confirm: staged.targetExposure });
    return staged.version;
  };
  const line = (text) => ({ load: `// ${text}` });
  assert.deepEqual([await install(line("one")), await install(line("one")), await install(line("two"))], ["1.0.0", "1.0.0", "1.0.0+2"]);
  // Another plugin that needs 1.0.0 has it.
  await install({ name: "@example/kiroshi-notes", pluginId: "example.notes", manifest: { dependencies: { [PLUGIN]: ">=1.0.0 <1.0.1" } } });
  assert.equal(await install(line("three")), "1.0.0+3");
  const { plugins } = (await controller.api("plugins", { session: owner })).body;
  const { version, source, newerVersions } = plugins.find(({ pluginId }) => pluginId === PLUGIN);
  assert.deepEqual([version, source.version, newerVersions], ["1.0.0+3", "1.0.0", []]);
});

test("an error without words says that Kiroshi refused it", () => {
  assert.deepEqual(whyUnread({ code: "internal" }, { kind: "local", directory: "/srv/links" }, "This plugin cannot be added", "Nothing was added."), ["This plugin cannot be added", "Kiroshi refused it. Nothing was added."]);
});

test("what was installed before never comes back, and only a folder installs a version again", async (t) => {
  const s = await setup(t);
  const { controller, owner, here } = s;
  const send = (path, body) => controller.api(path, { method: "POST", session: owner, body, headers: { "Kiroshi-Api-Version": "1.6" } });
  const stage = async (options, version = "1.0.0") => (await send("plugins/stage", { kind: "local", directory: s.folder(version, options) })).body;
  const trust = ({ stagedId, targetExposure }) => send("plugins/trust", { stagedId, confirm: targetExposure });
  const update = (staged, requestId) => send("plugins/update", updateFor(staged, requestId, { confirm: staged.offer.confirm }));
  const installed = async () => (await controller.api("plugins", { session: owner })).body.plugins[0].version;
  const refused = ({ status, body }) => assert.deepEqual([status, body.error.reason], [409, "incompatible_upgrade"], JSON.stringify(body));
  const content = (version) => readFileSync(join(controller.state, "controller", "plugins", "installed", PLUGIN, version, "backend.mjs"), "utf8").split("\n")[0];

  assert.equal((await trust(await stage({ load: "// one" }))).status, 201);
  // Two owners read other content of the folder at the same time. The second one's page is old once the first has installed.
  const [two, other] = [await stage({ load: "// two" }), await stage({ load: "// other" })];
  assert.deepEqual([two.version, other.version], ["1.0.0+2", "1.0.0+2"]);
  assert.equal((await update(two, "two")).status, 200);
  assert.notEqual((await update(other, "other")).status, 200);
  refused(await trust(other));
  assert.deepEqual([await installed(), content("1.0.0+2")], ["1.0.0+2", "// two"]);

  // The one before stays for calls that are in it, and for nothing else, also once the trust in the new one is gone.
  const back = async () => {
    refused(await send("plugins/pin", { pluginId: PLUGIN, version: "1.0.0" }));
    refused(await controller.v1("changes", { method: "POST", session: owner, body: { change: { kind: "plugin.pin", pluginId: PLUGIN, version: "1.0.0" } } }));
  };
  await back();
  assert.equal((await send(`plugins/${PLUGIN}/revoke-trust`, {})).status, 200);
  await back();
  assert.equal(await installed(), "1.0.0+2");
  const three = await stage({ load: "// three" });
  assert.equal(three.version, "1.0.0+3");
  assert.equal((await trust(three)).status, 201);

  // A registry cannot count: what it has under a version stays.
  await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner });
  const packages = new Map();
  const server = createServer((request, response) => {
    const [, version, isFile] = /^\/@example\/kiroshi-links\/([^/]+?)(\.tgz)?$/u.exec(decodeURIComponent(request.url)) ?? [];
    const bytes = packages.get(version);
    if (!bytes) return void response.writeHead(404).end();
    if (isFile) return void response.end(bytes);
    response.end(JSON.stringify({ name: "@example/kiroshi-links", version, dist: { tarball: `${registryUrl}/@example/kiroshi-links/${encodeURIComponent(version)}.tgz`, integrity: sha512Integrity(bytes) } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const registryUrl = `http://127.0.0.1:${server.address().port}`;
  const publish = (version, load) => packages.set(version, packDirectoryToTarball(writePlugin(here.scratch, version, { load })));
  const read = (version) => send("plugins/stage", { kind: "public-registry", packageName: "@example/kiroshi-links", version, registryUrl });
  publish("1.0.0", "// published");
  assert.equal((await trust((await read("1.0.0")).body)).status, 201);
  publish("1.0.0+2", "// again");
  refused(await read("1.0.0+2"));
  publish("1.0.0", "// changed");
  refused(await read("1.0.0"));
  publish("1.0.1", "// newer");
  assert.equal((await read("1.0.1")).body.installed, "1.0.0");
});
