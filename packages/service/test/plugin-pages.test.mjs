// The Controller's pages about plugins, walked by their own script in a small fake DOM against a running
// Controller, as an owner walks them: what each says, what its buttons send and what is true afterwards.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { startAgent } from "../src/agent/runtime.mjs";
import { createPluginPages } from "../src/extensions/ui/plugin-pages.js";
import { createPolicyUi } from "../src/extensions/ui/policy-ui.js";
import { accessText, ago, codeCanRead, placeState, pluginState } from "../src/extensions/ui/words.js";
import { PLUGIN, records, SERVERS, world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";
import { fakeDocument, FakeElement } from "./support/fake-dom.mjs";
import { startNpm } from "./support/npm.mjs";
import { applyOwnerChange, installLocalPlugin, waitFor } from "./support/policy-helpers.mjs";

/** Words an owner meets under **Advanced** alone. */
const ADVANCED_WORDS = /\b(polic(y|ies)|bindings?|pin(s|ned)?|layers?|revisions?)\b/iu;
const TITLES = { configuration: { title: "Link Titles", description: "Shows what a link leads to.", settings: { label: { type: "string" } } } };
const LISTED = "/controller/plugins/add/npm/@example/kiroshi-links";

test("permissions distinguish calls to this plugin from calls to another one", () => {
  assert.equal(accessText(`plugin.invoke:${PLUGIN}`, PLUGIN), "Run another part of this plugin");
  assert.equal(accessText("plugin.invoke:example.notes", PLUGIN), "Run another plugin (example.notes)");
});

/** A browser window of a person on the plugin pages, with everything it showed checked for words it must not say. */
async function openWindow(t, controller, session) {
  const page = new FakeElement("main");
  /** Everything the page said since it opened, also what the next answer replaced at once. */
  const said = [];
  page.replaceChildren = (...children) => {
    FakeElement.prototype.replaceChildren.apply(page, children);
    said.push(page.textContent);
  };
  const find = (id) => [...page.all(), ...document.body.all()].find((element) => element.id === id) ?? null;
  const globals = { document: fakeDocument(find), location: { pathname: "/controller", search: "" }, history: { state: null, replaceState() {} } };
  for (const [name, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]));
  }
  const { document } = globals;
  const sent = [];
  let configuration;
  const read = async () => ({ body: configuration } = await controller.api("configuration", { session }));
  await read();
  const pages = createPluginPages({
    page,
    async api(path, options) {
      if (window.offline) throw new TypeError("fetch failed");
      sent.push({ path, ...options });
      if (path === window.held?.path) await window.held.until;
      const { status, body } = await controller.api(path, { ...options, session });
      return { status, ok: status < 400, body };
    },
    configuration: () => configuration,
    navigate: (address, { state = null } = {}) => void window.go(address, state),
    showToast() {},
  });
  const elements = () => [...page.all(), ...document.body.all()];
  const window = {
    sent,
    said,
    text: () => [page, document.body].map(({ textContent }) => textContent).join(" "),
    find: (tag, text) => elements().find(({ tagName, textContent, hidden }) => tagName === tag && !hidden && textContent.includes(text)),
    byId: find,
    /** Waits for the page to say something, and checks everything it says. */
    async says(...texts) {
      await waitFor(() => texts.every((text) => window.text().includes(text)), { label: `“${texts.join("”, “")}”` }).catch((error) => {
        throw new Error(`${error.message} The page says: ${window.text()}`);
      });
      assert.doesNotMatch(window.text(), ADVANCED_WORDS);
    },
    async go(address, state = null) {
      Object.assign(globals.history, { state });
      Object.assign(globals.location, { pathname: address });
      await read();
      await pages.open(address);
    },
    follow: (text) => window.go(window.find("a", text).attributes.href),
    press: (text) => window.find("button", text).press(),
    refresh: async () => (await read(), pages.refresh()),
    hear: () => pages.refresh(),
    /** Keeps the answers to a request back until the function this returns is called. */
    hold(path) {
      const { promise, resolve } = Promise.withResolvers();
      window.held = { path, until: promise };
      return () => {
        window.held = null;
        resolve();
      };
    },
  };
  await window.go("/controller");
  return window;
}

const publish = (npm, here, options = {}, listing = {}) => npm.publish(writePlugin(here.scratch, "1.0.0", { keywords: ["kiroshi-plugin"], ...options, manifest: { ...TITLES, ...options.manifest } }), listing);
const lastBody = (window, path) => window.sent.findLast((request) => request.path === path && request.method === "POST")?.body;

test("an owner adds a published plugin without typing anything, and its pages say where it runs and who uses it", async (t) => {
  const here = await world(t);
  const npm = await startNpm(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  await here.agent(controller, owner, "a");
  await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } });
  publish(npm, here, {}, { daysAgo: 2, weekly: 1240, repository: "https://github.com/example/links" });

  const window = await openWindow(t, controller, owner);
  await window.says("No plugins yet");
  await window.follow("Add plugin");
  await window.says("Link Titles", "Shows what a link leads to.", "example", "Built from github.com/example/links", "1.0.0, 2 days ago", "1,240 downloads a week");
  await window.follow("View");
  await window.says("Everywhere it can run", "Kiroshi Controller and server-a, and servers you add later", "Read your settings for this plugin", "On the Kiroshi Controller's machine and server-a, its code can read everything that the account Kiroshi runs under can read there.", "Everything Kiroshi stores", "On server-a:", "Add it only if you trust example.");
  assert.doesNotMatch(window.text(), /In T3 Code, it can/u, "it has no part there");

  // Until the answer is here, what was sent cannot be changed or sent again.
  const release = window.hold("plugins/add");
  window.press("Add Link Titles");
  window.byId("places-chosen").choose();
  window.byId("use-off").choose();
  window.byId("add").press();
  release();
  await window.says("Change where it runs");
  assert.equal(window.sent.filter(({ path }) => path === "plugins/add").length, 1);
  assert.equal(location.pathname, `/controller/plugins/${PLUGIN}`);
  assert.deepEqual([lastBody(window, "plugins/add").places, lastBody(window, "plugins/add").use], ["everywhere", "on"]);
  await waitFor(async () => (await window.refresh(), window.text().split("Running").length === 3), { label: "it runs in both places" });
  await window.says("Link Titles is added", "It is on for everyone who is signed in to T3 Code", "On for everyone. 1 of 2 people use it.");
  assert.doesNotMatch(window.said.join("\n"), /not installed/u, "the page never says that what was just added is missing");

  await window.follow("Versions");
  await window.says("1.0.0", "Installed", "@example/kiroshi-links", "Built from github.com/example/links");
  await window.go("/controller");
  await window.says("Link Titles", "1.0.0, by example", "Working", "1 of 2 people use it");
  await window.follow("Add plugin");
  await window.says("Added");
  assert.equal(window.find("a", "View"), undefined, "an added plugin is not offered again");
  await window.go(LISTED);
  await window.says("Link Titles is already added");

  // Somebody who is not an owner reads what is installed, whatever the address.
  const others = await openWindow(t, controller, member);
  await others.go(LISTED);
  await others.says("Service owners manage the plugins here", "Link Titles", "Shows what a link leads to.");
  assert.deepEqual([...others.sent].map(({ path }) => path).filter((path) => path !== "plugins"), [], "the page asks for nothing that a member may not read");
  assert.equal(others.find("a", "") ?? others.find("button", ""), undefined, "and offers nothing they cannot use");
});

test("a list that changed while the owner looked is shown again before anything is added", async (t) => {
  const here = await world(t);
  const npm = await startNpm(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  publish(npm, here, {}, { maintainers: ["mira", "noor"], repository: undefined });
  const window = await openWindow(t, controller, owner);
  const opening = window.go(LISTED);
  await waitFor(() => window.sent.some(({ path }) => path.startsWith("plugin-catalog")), { label: "the page looks the plugin up" });
  await Promise.all([opening, window.hear(), window.hear()]);
  assert.equal(window.sent.filter(({ path }) => path === "plugins/stage").length, 1, "what the page hears meanwhile fetches the package no second time");
  await window.says("Nothing proves where its code comes from", "Look before you add it");
  window.byId("use-off").choose();

  window.offline = true;
  window.press("Add Link Titles");
  await window.says("Kiroshi does not answer", "The plugin is not added twice.");
  window.offline = false;
  await here.agent(controller, owner, "a");
  window.press("Add Link Titles");
  await window.says("Look at this once more", "On server-a:");
  assert.doesNotMatch(window.text(), /does not answer/u, "only what happened last is said");
  assert.deepEqual((await records(controller, owner)).pins, []);
  assert.equal(window.byId("use-off").attributes.checked, "", "the choice made before is kept");
  window.press("Add Link Titles");
  await window.says("Link Titles is added", "People turn it on.");
  const { pins, bindings, base } = await records(controller, owner);
  assert.deepEqual([pins, bindings, base[1]], [[[PLUGIN, "1.0.0", ["config.read"]]], ["managed-1:everywhere"], { [PLUGIN]: false }]);

  // A package that takes the ID of an installed plugin cannot be mistaken for it.
  npm.publish(writePlugin(here.scratch, "9.0.0", { name: "kiroshi-links-too", keywords: ["kiroshi-plugin"], manifest: TITLES }), { maintainers: ["someone"] });
  await window.go("/controller/plugins/add/npm/kiroshi-links-too");
  await window.says(`Another package is installed as ${PLUGIN}`);
  assert.equal(window.find("button", "Add"), undefined);
});

test("npm that does not answer, a name it does not know and a package it cannot give are said in words", async (t) => {
  const here = await world(t);
  const npm = await startNpm(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const window = await openWindow(t, controller, owner);
  await window.follow("Add plugin");
  await window.says("Nothing is published yet");
  await window.go("/controller/plugins/add/npm/unknown-package");
  await window.says("npm has no such plugin");
  npm.setDown(true);
  await window.go(LISTED);
  await window.says("npm is not available right now", "Installed plugins keep working");
  npm.setDown(false);
  publish(npm, here, { load: "throw new Error('no');" });
  window.press("Try again");
  await window.says("Where it runs");
  window.press("Add Link Titles");
  await window.says("This plugin cannot be added");
  assert.deepEqual((await records(controller, owner)).pins, []);
});

test("an owner changes where a plugin runs and removes it, and is told what keeps it", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent, agentId } = await here.agent(controller, owner, "a");
  await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } });
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0", { manifest: TITLES }));

  const window = await openWindow(t, controller, owner);
  await window.says("Runs nowhere", "Choose where it runs");
  await window.follow("Open");
  await window.says("It runs nowhere.");
  window.press("Change where it runs");
  await window.says("The plugin stays installed and runs nowhere.");
  window.byId(`place-${agentId}`).choose();
  await window.says("What its code can read in the added places", "On server-a, its code can read everything that the account Kiroshi runs under can read there.", "On server-a:");
  const release = window.hold("v1/changes");
  window.press("Save");
  window.byId("place-controller").choose();
  window.press("Save");
  window.press("Cancel");
  assert.ok(window.find("button", "Save"), "the form is there until the answer is");
  release();
  await window.says("Change where it runs");
  assert.equal(window.sent.filter(({ path }) => path === "v1/changes").length, 1);
  assert.deepEqual((await records(controller, owner)).bindings, [`managed-1:agent:${agentId}`]);
  await waitFor(() => agent.status().activePlugins.length === 1, { label: "the plugin on the server" });

  // The form opens with what is chosen, and leaves out a place again without asking what it can read there.
  window.press("Change where it runs");
  assert.equal(window.byId(`place-${agentId}`).checked, true);
  window.byId("place-controller").choose();
  window.byId(`place-${agentId}`).choose(false);
  window.press("Save");
  await window.says("Change where it runs", "Kiroshi Controller");
  assert.deepEqual((await records(controller, owner)).bindings, ["managed-1:controller"]);

  // With no place left it stays installed and runs nowhere.
  window.press("Change where it runs");
  window.byId("place-controller").choose(false);
  window.press("Save");
  await window.says("Change where it runs", "It runs nowhere.");
  const { pins, bindings } = await records(controller, owner);
  assert.deepEqual([pins.map(([pluginId]) => pluginId), bindings], [[PLUGIN], []]);
  window.press("Change where it runs");
  window.byId("place-controller").choose();
  window.press("Save");
  await window.says("Change where it runs", "Kiroshi Controller");

  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "team", plugins: [PLUGIN] });
  await window.follow("Versions");
  await window.says("A folder on the server");
  window.press("Remove Link Titles");
  await window.says("Remove Link Titles?", "It stops for you, the only person here.");
  const confirm = () => [...document.body.all()].find(({ attributes }) => attributes.type === "submit");
  const cancel = [...document.body.all()].find(({ textContent, tagName }) => tagName === "button" && textContent === "Cancel");
  const answer = window.hold(`plugins/${PLUGIN}`);
  confirm().press();
  cancel.press();
  assert.ok(confirm(), "a question that was answered cannot be taken back");
  confirm().press();
  answer();
  await window.says("Your own choices under Advanced also run it: team.");
  assert.equal(window.sent.filter(({ path }) => path === `plugins/${PLUGIN}`).length, 1, "or answered twice");
  await applyOwnerChange(controller, owner, { kind: "policy.delete", policy: "team" });
  await controller.api(`plugins/${PLUGIN}/revoke-trust`, { method: "POST", session: owner, body: {} });
  await window.go(`/controller/plugins/${PLUGIN}`);
  await window.says("Link Titles is stopped", "Kiroshi ControllerThe service itselfStopped");
  confirm().press();
  await window.says("No plugins yet");
  assert.deepEqual((await records(controller, owner)).pins, []);
});

test("a place that waits for the owner is shown with what the code can read there, and runs once the owner allows it", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const enrolled = await here.agent(controller, owner, "a");
  const plugin = (id, title) => writePlugin(here.scratch, "1.0.0", { pluginId: id, engines: { node: ">=26" }, manifest: { configuration: { title, settings: {} } } });
  await installLocalPlugin(controller, owner, plugin(PLUGIN, "Link Titles"));
  await installLocalPlugin(controller, owner, plugin("example.other", "Other Things"));

  // The server had an older Node.js when the owner placed the plugin everywhere, and comes back with one that fits.
  await here.stop(enrolled.agent);
  await here.stop(controller);
  const file = join(controller.state, "controller", "agents.json");
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept.agents[0].runtime.node = "22.0.0";
  writeFileSync(file, JSON.stringify(kept));
  controller = await here.again(controller);
  for (const pluginId of [PLUGIN, "example.other"]) await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId, places: "everywhere" });
  const agent = await startAgent(enrolled.config, { connector: here.servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  here.running.add(agent);
  await waitFor(() => agent.status().reconciled, { label: "the server is back" });

  let window = await openWindow(t, controller, owner);
  await window.says("Waiting for you", "On server-a");
  await window.go(`/controller/plugins/${PLUGIN}`);
  window.press("Review");
  await window.says("Run Link Titles on server-a?", "This place can run it now.", "On server-a, its code can read everything that the account Kiroshi runs under can read there.", "On server-a:");
  window.press("Run it on server-a");
  await waitFor(() => agent.status().activePlugins.length === 1, { label: "the plugin on the server" });
  assert.equal(agent.status().activePlugins[0].pluginId, PLUGIN, "the other plugin still waits for the owner");

  // The Controller begins to run beside a server too, so its account can read more, and both plugins there wait.
  await here.stop(agent);
  await here.stop(controller);
  controller = await here.again({ ...controller, combinedServer: SERVERS.b });
  window = await openWindow(t, controller, owner);
  await window.go(`/controller/plugins/${PLUGIN}`);
  window.byId("allow-controller").press();
  await window.says("Run Link Titles on Kiroshi Controller?", "Its code can read more there than an owner has allowed.", "On the Kiroshi Controller's machine, its code can read everything", "The T3 Code sign-ins of everyone who uses a plugin on the server beside it", "This also starts Other Things, which waits for the same.");
  window.press("Run it on Kiroshi Controller");
  const onController = async () => (await controller.v1("assignment", { session: owner })).body.targets[0].plugins.map(({ status }) => status);
  await waitFor(async () => (await onController()).every((status) => status === "active"), { label: "both run on the Controller again" });
});

test("Advanced offers to pin only a kept version that is newer, and leaves the managed policy to the plugin's page", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  for (const version of ["1.0.0", "1.1.0"]) await installLocalPlugin(controller, owner, writePlugin(here.scratch, version));
  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: "everywhere" });
  /** What the buttons and links of a section say. */
  const offers = async (section) => {
    const elements = new Map();
    const element = (id) => elements.get(id) ?? elements.set(id, new FakeElement()).get(id);
    globalThis.document = fakeDocument(element);
    const api = (path, options) => controller.api(path, { ...options, session: owner }).then(({ status, body }) => ({ ok: status < 400, body }));
    await createPolicyUi({ $: element, api, showToast() {}, getUser: () => ({ owner: true }) }).loadAll();
    return [...element(section).all()].filter(({ tagName }) => tagName === "button" || tagName === "a").map(({ textContent }) => textContent);
  };
  assert.deepEqual(await offers("plugins-tbody"), ["Approve grants", "Revoke my grants", "Remove"]);
  assert.deepEqual([await offers("policies-tbody"), await offers("bindings-tbody")], [["Managed on the plugin's page"], ["Managed on the plugin's page"]]);

  // Kiroshi let an owner go back to a kept version once, so a newer one can be waiting.
  await here.stop(controller);
  const file = join(controller.state, "controller", "plugins", "plugins.json");
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept.plugins[PLUGIN].version = "1.0.0";
  writeFileSync(file, JSON.stringify(kept));
  controller = await here.again(controller);
  assert.ok((await offers("plugins-tbody")).includes("Pin 1.1.0"));
});

test("an owner's open page hears that a server installed a plugin, also a server that only somebody else paired", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  await here.agent(controller, owner, "a");
  await controller.api("pairings", { method: "POST", session: member, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } });
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0"));
  const socket = await openEvents(controller);
  t.after(() => socket.socket.close());
  socket.send({ type: "hello", apiVersion: "1.2", session: owner });
  await socket.next(({ type }) => type === "welcome");
  socket.send({ type: "subscribe", subscriptionId: "page", topic: "availability" });
  await socket.next(({ type }) => type === "subscribed");
  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: "everywhere" });
  const states = async () => (await controller.api("plugins", { session: owner })).body.plugins[0].assignedTargets.map(({ status }) => status);
  // The page reads again on each event and on nothing else. One of them finds the plugin running.
  let last = 0;
  do {
    const heard = await socket.next(({ seq, event }) => event?.topic === "availability" && seq > last);
    assert.ok(heard, "the page never hears that the plugin runs");
    last = heard.seq;
  } while ((await states()).includes("inactive"));
});

test("each state of a place has its words, for its row and for the list", () => {
  const at = (label, reason) => ({ target: { kind: "agent", agentId: label, environmentId: label, label }, ...(reason ? { status: "inactive", reason } : { status: "active" }) });
  const state = (...assignedTargets) => Object.values(pluginState({ trust: { revokedAt: null }, assignedTargets }));
  assert.deepEqual(state(at("studio")), ["success", "Working"]);
  assert.deepEqual(state(at("studio"), at("lab", "agent_disconnected"), at("build", "agent_disconnected")), ["warning", "Partly working", "lab and build are offline"]);
  assert.deepEqual(state(at("lab", "agent_disconnected"), at("build", "server_unconfirmed")), ["warning", "Not working", "lab is offline. build is not paired yet"]);
  assert.deepEqual(state(at("studio", "reconciling"), at("lab", "agent_disconnected")), ["neutral", "Installing"]);
  assert.equal(pluginState({ trust: { revokedAt: "2026-12-27T00:00:00.000Z" }, assignedTargets: [at("studio", "reconciling")] }).label, "Stopped");
  for (const reason of ["reconciling", "exposure_unconfirmed", "agent_disconnected", "agent_pending", "server_unavailable", "server_unconfirmed", "server_changed"]) assert.ok(placeState(at("studio", reason)).label, reason);
  assert.equal(placeState(at("studio", "incompatible"), { kind: "node", required: ">=26", actual: "22.0.0" }).detail, "The plugin needs Node.js >=26, and this place has 22.0.0.");
  const now = Date.parse("2026-12-27T12:00:00Z");
  assert.deepEqual(["2026-12-27T11:00:00Z", "2026-12-26T12:00:00Z", "2026-12-06T12:00:00Z", "2026-08-27T12:00:00Z", "2023-12-27T12:00:00Z"].map((time) => ago(time, now)), ["today", "yesterday", "3 weeks ago", "4 months ago", "3 years ago"]);
});

test("an owner reads what a plugin's code can do, whichever parts it has", () => {
  const account = (...stores) => ({ kind: "account", stores });
  const agent = { target: { kind: "agent", agentId: "studio", label: "studio" }, reach: account("agent") };
  const window = "In T3 Code, it can do everything that T3 Code's own window can do.";
  const backend = (where) => `On ${where}, its code can read everything that the account Kiroshi runs under can read there.`;
  assert.deepEqual(codeCanRead({ controllerReach: account("controller"), hasFrontend: true }, [agent]).sentences, [backend("the Kiroshi Controller's machine and studio"), window]);
  assert.deepEqual(codeCanRead({ hasFrontend: true }, []).sentences, [window], "a browser part alone");
  const wasm = { kind: "host-operations" };
  assert.deepEqual(codeCanRead({ controllerReach: wasm, hasFrontend: false }, [{ ...agent, reach: wasm }]), { sentences: [], details: [] }, "a backend that reads nothing by itself");
});

test("the source of the installed version stays when npm has a newer one, and only the list can know it", async (t) => {
  const here = await world(t);
  const npm = await startNpm(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  publish(npm, here, {}, { repository: "https://github.com/example/links" });
  let window = await openWindow(t, controller, owner);
  await window.go(LISTED);
  await window.says("Where it runs");
  window.press("Add Link Titles");
  await window.says("Link Titles is added");

  // A newer version from elsewhere is out, and the Controller has nothing in memory.
  npm.publish(writePlugin(here.scratch, "1.1.0", { keywords: ["kiroshi-plugin"], manifest: TITLES }));
  await here.stop(controller);
  controller = await here.again(controller);
  window = await openWindow(t, controller, owner);
  await window.go(`/controller/plugins/${PLUGIN}/versions`);
  await window.says("Built from github.com/example/links", "1.0.0");
  assert.ok(window.sent.every(({ path }) => !path.startsWith("plugin-catalog")), "nothing is looked up");

  // Of a package from a folder nobody can say where it was built.
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0", { pluginId: "example.local" }));
  await window.go("/controller/plugins/example.local/versions");
  await window.says("A folder on the server");
  assert.doesNotMatch(window.text(), /Built from|Nothing proves/u);
});

test("the page's scripts never read text as HTML", () => {
  for (const file of ["app.js", "dom.js", "plugin-pages.js", "policy-ui.js", "words.js"]) assert.doesNotMatch(readFileSync(new URL(`../src/extensions/ui/${file}`, import.meta.url), "utf8"), /\.(?:innerHTML|outerHTML|insertAdjacentHTML|setHTML\w*)\b|document\.write/u, file);
});
