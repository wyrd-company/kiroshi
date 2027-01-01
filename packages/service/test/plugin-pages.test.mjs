// The Controller's pages about plugins, walked by their own script in a small fake DOM against a running
// Controller, as an owner walks them: what each says, what its buttons send and what is true afterwards.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { HOST_OPERATIONS } from "@wyrd-company/kiroshi-service-contract";
import { startAgent } from "../src/agent/runtime.mjs";
import { createControllerUi } from "../src/extensions/controller-ui.mjs";
import { accessText, ago, codeCanRead, placeState, pluginState, useLines } from "../src/extensions/ui/words.js";
import { PLUGIN, records, SERVERS, world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";
import { startNpm } from "./support/npm.mjs";
import { openWindow } from "./support/pages.mjs";
import { applyOwnerChange, installLocalPlugin, waitFor } from "./support/policy-helpers.mjs";

const UI = new URL("../src/extensions/ui/", import.meta.url);
const TITLES = { configuration: { title: "Link Titles", description: "Shows what a link leads to.", settings: { label: { type: "string" } } } };
const LISTED = "/controller/plugins/add/npm/@example/kiroshi-links";

test("owners see agent tools and the distinction between calls to this plugin and to another one", () => {
  for (const name of [...HOST_OPERATIONS, "setup.changed", "message.check", "agent.tools"]) {
    assert.ok(!accessText(name, PLUGIN).includes(name), `Explain ${name} in words`);
  }
  assert.equal(accessText("connection.call:issues", PLUGIN), "Call a service that you name");
  const connections = [{ name: "issues", title: "Issue tracker" }, { name: "builds", title: "Build server" }];
  assert.equal(accessText(`connection.call:${PLUGIN}.issues`, PLUGIN, connections), "Call Issue tracker");
  assert.equal(accessText("connection.call", PLUGIN, connections), "Call Issue tracker and Build server");
  assert.deepEqual(useLines({ uses: ["config.read", "state.read", "state.write"] }), ["Keep data for threads, the team or each person"]);
  assert.deepEqual(useLines({ uses: ["config.read"] }), []);
  assert.deepEqual(useLines({ uses: ["account.read"] }), ["See the email address that a person signs in with, when they use the plugin"]);
  assert.equal(accessText("agent.tools", PLUGIN), "Gives agents tools");
  assert.equal(accessText(`plugin.invoke:${PLUGIN}`, PLUGIN), "Run another part of this plugin");
  assert.equal(accessText("plugin.invoke:example.notes", PLUGIN), "Run another plugin (example.notes)");
  assert.equal(accessText("plugin.invoke", PLUGIN), "Run any available plugin");
});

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
  const icon = '<svg xmlns="http://www.w3.org/2000/svg"><circle fill="#c0ffee" r="4"/></svg>';
  publish(npm, here, { manifest: { icon, access: undefined, uses: ["config.read", "agent.tools", `connection.call:${PLUGIN}.issues`], connections: [{ name: "issues", title: "Issue tracker", credential: true, actions: ["read"] }] }, backend: { backendContract: "1.6" } }, { daysAgo: 2, weekly: 1240, repository: "https://github.com/example/links" });

  const window = await openWindow(t, controller, owner);
  await window.says("No plugins yet");
  await window.follow("Add plugin");
  await window.says("Link Titles", "Shows what a link leads to.", "1.0.0 by example", "Call Issue tracker");
  const earlier = { session: owner, headers: { "Kiroshi-Api-Version": "1.5" } };
  assert.equal("connections" in (await controller.api("plugin-catalog", earlier)).body.plugins[0], false);
  const stage = await controller.api("plugins/stage", { ...earlier, method: "POST", body: { source: "npm", packageName: "@example/kiroshi-links", version: "1.0.0" } });
  assert.equal("connections" in stage.body.plugin, false);
  const checkImage = () => assert.equal(window.find("img", "").attributes.src, `data:image/svg+xml,${encodeURIComponent(icon)}`);
  await window.says("Gives agents tools");
  assert.doesNotMatch(window.text(), /Built from|days ago|downloads a week|owner-only settings|View/u);
  checkImage();
  await window.follow("Link Titles");
  await window.says("What it uses", "Gives agents tools", "Call Issue tracker");
  checkImage();
  await window.says("Everywhere it can run", "Kiroshi Controller and server-a, and servers you add later", "Built from github.com/example/links", "1.0.0, 2 days ago", "1,240 downloads a week", "Its code runs with Kiroshi's own rights. Add it only if you trust example.");
  assert.doesNotMatch(window.text(), /What its code can read|Everything Kiroshi stores|owner-only settings/u);

  assert.ok(window.byId("use-off").checked);
  window.byId("use-on").choose();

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
  await window.says("Link Titles is added", "It is on for everyone who is signed in to T3 Code", "On by default", "Off until a person turns it on.");
  assert.equal(window.find("a", "Restart agent session")?.attributes.href, "https://wyrd.foo/docs/kiroshi/use-plugins#use-new-tools-in-a-thread-that-is-already-running");
  assert.ok(window.byId("use-on").checked);
  assert.equal("connections" in (await controller.api("plugins", earlier)).body.plugins[0], false);
  const current = await controller.api("plugins", { session: owner, headers: { "Kiroshi-Api-Version": "1.6" } });
  assert.deepEqual(current.body.plugins[0].connections, [{ name: "issues", title: "Issue tracker" }]);
  await window.says("What it uses", "Gives agents tools", "Call Issue tracker");
  checkImage();
  assert.doesNotMatch(window.said.join("\n"), /not installed/u, "the page never says that what was just added is missing");

  await window.follow("Versions");
  await window.says("1.0.0", "Installed", "@example/kiroshi-links", "Built from github.com/example/links");
  await window.go("/controller");
  await window.says("Link Titles", "1.0.0, by example", "Working", "2 of 2 people use it");
  await window.follow("Add plugin");
  await window.says("Added");
  assert.equal(window.find("a", "Link Titles"), undefined, "an added plugin is not offered again");
  await window.go(LISTED);
  await window.says("Link Titles is already added");

  // Somebody who is not an owner reads what is installed, whatever the address.
  const others = await openWindow(t, controller, member);
  await others.go(LISTED);
  await others.says("Service owners manage the plugins here", "Link Titles", "Shows what a link leads to.");
  assert.deepEqual([...others.sent].map(({ path }) => path).filter((path) => path !== "plugins"), [], "the page asks for nothing that a member may not read");
  assert.equal(others.find("a", ""), undefined);
  assert.ok(others.find("button", "Export team settings"));
  assert.equal(others.find("button", "Import team settings"), undefined);
});

test("adding a required plugin without required settings leaves everyone finished", async (t) => {
  const here = await world(t);
  const npm = await startNpm(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  publish(npm, here, { manifest: { access: undefined, uses: ["config.read"] }, backend: { backendContract: "1.6" } });
  const window = await openWindow(t, controller, owner);
  await window.go(LISTED);
  await window.says("Who uses it");
  window.byId("use-required").choose();
  window.press("Add Link Titles");
  await window.says("Link Titles is added", "It is on for everyone and nobody can turn it off.");
  assert.doesNotMatch(window.text(), /Until they have|Check who is ready/u);
  await window.follow("People");
  await window.says("Finished");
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
  await window.says("Nothing proves where its code comes from", "No extra access.");
  window.byId("use-off").choose();

  window.offline = true;
  window.press("Add Link Titles");
  await window.says("Kiroshi does not answer", "The plugin is not added twice.");
  window.offline = false;
  await here.agent(controller, owner, "a");
  window.press("Add Link Titles");
  await window.says("Look at this once more", "Kiroshi Controller and server-a");
  assert.doesNotMatch(window.text(), /does not answer/u, "only what happened last is said");
  assert.deepEqual((await records(controller, owner)).pins, []);
  assert.equal(window.byId("use-off").attributes.checked, "", "the choice made before is kept");
  window.press("Add Link Titles");
  await window.says("Link Titles is added", "Optional");
  assert.doesNotMatch(window.text(), /Restart agent session/u);
  assert.ok(window.byId("use-off").checked);
  const { pins, bindings, base } = await records(controller, owner);
  assert.deepEqual([pins, bindings, base[1]], [[[PLUGIN, "1.0.0", ["config.read"]]], ["managed-1:everywhere"], { [PLUGIN]: false }]);

  window.byId("use-required").choose();
  assert.equal(window.byId("setup-first"), null);
  window.byId("save-people").press();
  await window.says("Saved. It applies to everyone now.");
  await window.go("/controller");
  await window.says("Required");
  await window.follow("Link Titles");
  assert.ok(window.byId("use-required").checked);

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
  assert.equal(window.find("a", "Open"), undefined);
  await window.follow("Link Titles");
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
  await window.says("Shared rules include this plugin: team.");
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

  // The server had an older Node.js when the owner chose it for the plugin, and comes back with one that fits.
  await here.stop(enrolled.agent);
  await here.stop(controller);
  const file = join(controller.state, "controller", "agents.json");
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept.agents[0].runtime.node = "22.0.0";
  writeFileSync(file, JSON.stringify(kept));
  controller = await here.again(controller);
  for (const pluginId of [PLUGIN, "example.other"]) await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId, places: [{ kind: "controller" }, { kind: "agent", agentId: enrolled.agentId }] });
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

test("Versions offers only a kept version that is newer", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  for (const version of ["1.0.0", "1.1.0"]) await installLocalPlugin(controller, owner, writePlugin(here.scratch, version));
  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: "everywhere" });
  const versions = `/controller/plugins/${PLUGIN}/versions`;
  const current = await openWindow(t, controller, owner);
  await current.go(versions);
  assert.equal(current.find("button", "Use 1.0.0"), undefined);

  // Kiroshi let an owner go back to a kept version once, so a newer one can be waiting.
  await here.stop(controller);
  const file = join(controller.state, "controller", "plugins", "plugins.json");
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept.plugins[PLUGIN].version = "1.0.0";
  writeFileSync(file, JSON.stringify(kept));
  controller = await here.again(controller);
  const earlier = await openWindow(t, controller, owner);
  await earlier.go(versions);
  earlier.press("Use 1.1.0");
  earlier.press("Install 1.1.0");
  await earlier.says("Run these plugins here?");
  earlier.press("Save and run");
  await waitFor(async () => (await records(controller, owner)).pins[0][1] === "1.1.0", { label: "the retained version runs" });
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
  assert.equal(placeState(at("studio", "incompatible"), { kind: "node", required: ">=26", actual: "22.0.0" }).detail, "The plugin needs Node.js >=26, and this place has 22.0.0. Update Node.js on studio.");
  const now = Date.parse("2026-12-27T12:00:00Z");
  assert.deepEqual(["2026-12-27T11:00:00Z", "2026-12-26T12:00:00Z", "2026-12-06T12:00:00Z", "2026-08-27T12:00:00Z", "2023-12-27T12:00:00Z"].map((time) => ago(time, now)), ["today", "yesterday", "3 weeks ago", "4 months ago", "3 years ago"]);
});

test("an owner reads what a plugin's code can do, whichever parts it has", () => {
  const account = (...stores) => ({ kind: "account", stores });
  const agent = { target: { kind: "agent", agentId: "studio", label: "studio" }, reach: account("agent") };
  const window = "In T3 Code, it can do everything that T3 Code's own window can do.";
  const backend = (where) => `On ${where}, its code can read everything that the account Kiroshi runs under can read there.`;
  assert.deepEqual(codeCanRead({ controllerReach: account("controller"), hasFrontend: true }, [agent]).sentences, ["The Controller still loads the code to check the plugin. During checks, the code can read everything Kiroshi can read on the Controller.", backend("studio"), window]);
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

test("the page's scripts never read text as HTML, and each script that one of them imports is served", () => {
  const scripts = readdirSync(UI).filter((name) => name.endsWith(".js"));
  const ui = createControllerUi({ origin: new URL("http://kiroshi.example") });
  const status = (path) => {
    let answered;
    const response = { writeHead: (code) => ((answered = code), response), end() {} };
    ui.handle({ method: "GET", url: path, headers: { host: "kiroshi.example" } }, response);
    return answered;
  };
  for (const file of scripts) {
    const text = readFileSync(new URL(file, UI), "utf8");
    assert.doesNotMatch(text, /\.(?:innerHTML|outerHTML|insertAdjacentHTML|setHTML\w*)\b|document\.write/u, file);
    for (const [, name] of text.matchAll(/ from "\.\/([^"]+)"/gu)) assert.equal(status(`/controller/${name}`), 200, `${file} imports ${name}`);
  }
});
