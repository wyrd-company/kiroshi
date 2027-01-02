// The Controller's page that updates a plugin, walked by its own script in a small fake DOM against a
// running Controller: how an owner gets there, what it says before anything changes, what its button sends,
// and what it says when the Controller does not take the update.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { notes } from "../src/extensions/ui/notes.js";
import { add, PLUGIN, records, refusalOf, reportPlatforms, requestFor, stage, update, updateFor, writePlugin } from "./support/adding.mjs";
import { fakeDocument, FakeElement } from "./support/fake-dom.mjs";
import { openWindow } from "./support/pages.mjs";
import { applyOwnerChange, CONTRACT_HEADERS, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";
import { HOUR, withPlugin } from "./support/updating.mjs";

const configuration = { title: "Link Titles", settings: { label: { type: "string" } } };
const UPDATE = `/controller/plugins/${PLUGIN}/update`;
const lastUpdate = (window) => window.sent.findLast(({ path }) => path === "plugins/update").body;

/** Publishes a newer version, and waits until the owner's page knows it. */
async function released({ npm, later }, window, directory, listing) {
  npm.publish(directory, listing);
  later(HOUR);
  await window.go("/controller");
  await waitFor(async () => (await window.refresh(), window.find("a", "Update ")), { label: "the page knows the newer version" });
}

test("an owner sees on the start page that an update is there, reads what it changes and installs it with one button", async (t) => {
  const setup = await withPlugin(t, { manifest: { configuration, access: { required: ["config.read"], optional: ["state.write"] } } });
  const { here, controller, owner } = setup;
  const member = await here.session(controller, "member-1", "Ben");
  const directory = writePlugin(here.scratch, "1.1.0", {
    manifest: {
      access: { required: ["config.read", "state.read"], optional: ["thread.read"] },
      configuration: { ...configuration, settings: { ...configuration.settings, handle: { type: "string", title: "Your handle", own: true } } },
      frontend: { module: "ui.mjs" },
    },
    backend: { backendContract: "1.4" },
  });
  writeFileSync(join(directory, "ui.mjs"), "export default {};\n");
  writeFileSync(join(directory, "CHANGELOG.md"), "# Changelog\n\n## 1.1.0\n\n- Closed issues are struck through.\n\n## 1.0.0\n\n- The first version.\n");
  const window = await openWindow(t, controller, owner);
  await window.says("Link Titles", "Working");
  assert.equal(window.find("a", "Update"), undefined);
  await window.go(UPDATE);
  await window.says("Link Titles has no update", "You have 1.0.0, and Kiroshi knows no newer version.");

  await released(setup, window, directory, { daysAgo: 1, repository: "https://github.com/example/links" });
  await window.says("Update Link Titles to 1.1.0");
  assert.doesNotMatch(window.text(), /1 update is available|Link Titles 1\.1\.0/u);
  await window.go(`/controller/plugins/${PLUGIN}`);
  await window.says("1.1.0 is available", "You have 1.0.0.");
  await window.follow("Versions");
  await window.says("1.1.0Newest", "1.0.0Installed");
  await window.follow("Review update");
  await window.says("Update Link Titles to 1.1.0", "You have 1.0.0.", "Built from github.com/example/links", "1.1.0, yesterday", "Closed issues are struck through.");
  await window.says("New: Read data for threads, the team or each person", "New: Read the thread it runs in", "Each person can fill in: Your handle", "No longer: Keep data for threads, the team or each person");
  await window.says("Its code runs with Kiroshi's own rights. Install it only if you trust example. You cannot go back to 1.0.0 afterwards.");
  assert.doesNotMatch(window.text(), /can read/u);
  await window.says("You cannot go back to 1.0.0 afterwards.");
  assert.doesNotMatch(window.text(), /The first version/u, "what is installed already is not new");
  await window.hear();
  assert.equal(window.sent.filter(({ path }) => path === "plugins/stage").length, 1, "what the page hears meanwhile fetches the package no second time");

  // The answer is lost, and the same request finds what the first one did. Nothing is sent twice while it is on its way.
  const release = window.hold("plugins/update");
  const [button] = [window.byId("update")];
  button.press();
  button.press();
  await window.hear();
  release();
  await window.says("Link Titles 1.1.0 is installed", "Where it runs");
  assert.doesNotMatch(window.text(), /Restart agent session/u);
  assert.equal(window.sent.filter(({ path }) => path === "plugins/update").length, 1);
  assert.equal(location.pathname, `/controller/plugins/${PLUGIN}`);
  assert.deepEqual([lastUpdate(window).places, lastUpdate(window).base], [undefined, undefined], "nothing else changes");
  assert.deepEqual((await records(controller, owner)).pins, [[PLUGIN, "1.1.0", ["config.read", "state.read", "thread.read"]]]);
  await window.go("/controller");
  assert.doesNotMatch(window.text(), /update/iu);

  // Somebody who is not an owner reads on this page nothing of it.
  const others = await openWindow(t, controller, member);
  await others.go(UPDATE);
  await others.says("Service owners manage the plugins here");
  assert.deepEqual(others.sent.filter(({ path }) => path !== "plugins"), []);
});

test("an update that leaves the Controller distinguishes the installation check from running on a server", async (t) => {
  const setup = await withPlugin(t, { manifest: { configuration } }, (here, controller, owner) => here.agent(controller, owner, "a"));
  const window = await openWindow(t, setup.controller, setup.owner);
  await released(setup, window, writePlugin(setup.here.scratch, "1.1.0", { manifest: { configuration, places: ["server"] }, backend: { requires: ["server-host"] } }));
  await window.follow("Update ");
  await window.says("Stops running on: Kiroshi Controller", "Its code runs with Kiroshi's own rights.");
  assert.doesNotMatch(window.text(), /On the Kiroshi Controller's machine/u);
});

test("a server that cannot run the new version is named with what to do, and the button leaves it and updates the rest", async (t) => {
  const platforms = reportPlatforms(t);
  const agents = {};
  const setup = await withPlugin(t, { manifest: { configuration } }, async (here, controller, owner) => {
    agents.a = await here.agent(controller, owner, "a");
    platforms.report(platforms.other);
    agents.b = await here.agent(controller, owner, "b");
  });
  const { here, npm, controller, owner } = setup;
  const window = await openWindow(t, controller, owner);
  await released(setup, window, writePlugin(here.scratch, "1.1.0", { os: [platforms.here], manifest: { configuration } }));

  // While an owner's own policy keeps it there, there is nothing to press but the way to that policy.
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "macs", plugins: [PLUGIN] });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "macs", selector: { kind: "agent", agentId: agents.b.agentId } });
  await window.go(UPDATE);
  await window.says("1.1.0 cannot run on server-b", `The plugin does not run on ${platforms.other}.`, "These shared rules also run it there: macs.", "Keep 1.0.0");
  assert.equal(window.byId("update"), null);
  assert.equal(window.find("a", "Change them first").attributes.href, `/controller/plugins/${PLUGIN}`);
  await applyOwnerChange(controller, owner, { kind: "binding.remove", id: `macs:agent:${agents.b.agentId}` });

  await window.go(UPDATE);
  await window.says("Stop using Link Titles on server-b. It keeps working everywhere else. It does not start by itself on servers you add later: you choose them on its page.");
  assert.doesNotMatch(window.text(), /On server-b:/u, "its code reads nothing there any more");
  window.press("Stop on server-b and update");
  await window.says("Where it runs", "server-a");
  assert.deepEqual(lastUpdate(window).places, [{ kind: "controller" }, { kind: "agent", agentId: agents.a.agentId }]);
  await waitFor(() => agents.b.agent.status().activePlugins.length === 0, { label: "the plugin leaves the server" });
  assert.deepEqual((await records(controller, owner)).pins.map(([, version]) => version), ["1.1.0"]);

  // A version for the Controller alone leaves the servers, and one that then cannot run anywhere says so.
  await released(setup, window, writePlugin(here.scratch, "1.2.0", { manifest: { configuration, places: ["controller"] } }));
  await window.follow("Update ");
  await window.says("1.2.0 cannot run on server-a", "It runs in Kiroshi itself, not on servers.");
  window.press("Stop on server-a and update");
  await window.says("Where it runs");
  assert.deepEqual(lastUpdate(window).places, [{ kind: "controller" }]);
  await released(setup, window, writePlugin(here.scratch, "1.3.0", { os: [platforms.other], manifest: { configuration } }));
  await window.follow("Update ");
  await window.says("It then runs nowhere until you choose another place.");
});

test("an update keeps groups that still work and names a group that has to split", async (t) => {
  const platforms = reportPlatforms(t);
  const setup = await withPlugin(t, { manifest: { configuration } }, async (here, controller, owner) => {
    const { agentId } = await here.agent(controller, owner, "a");
    await applyOwnerChange(controller, owner, { kind: "agent.tags", agentId, tags: ["all", "studio"] });
    platforms.report(platforms.other);
    const other = await here.agent(controller, owner, "b");
    await applyOwnerChange(controller, owner, { kind: "agent.tags", agentId: other.agentId, tags: ["all"] });
  });
  const { here, controller, owner } = setup;
  const studio = { kind: "tag", tag: "studio" };
  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [studio, { kind: "tag", tag: "all" }] });
  const window = await openWindow(t, controller, owner);
  await released(setup, window, writePlugin(here.scratch, "1.1.0", { os: [platforms.here], manifest: { configuration } }));
  await window.go(UPDATE);
  await window.says("Updating removes “all” from the places you chose.");
  window.press("Stop on server-b and update");
  await window.says("Where it runs", "Every server in “studio”");
  assert.deepEqual(lastUpdate(window).places, [studio]);
});

test("a plugin that runs everywhere goes on doing so when the new version is only meant for fewer kinds of place", async (t) => {
  const platforms = reportPlatforms(t);
  platforms.report(platforms.other);
  const setup = await withPlugin(t, { manifest: { configuration } }, (here, controller, owner) => here.agent(controller, owner, "a"));
  const { here, controller, owner } = setup;
  const window = await openWindow(t, controller, owner);
  // It names the Controller's system too, which the server does not have. That plays no part where it is not meant to run.
  await released(setup, window, writePlugin(here.scratch, "1.1.0", { os: [platforms.here], manifest: { configuration, places: ["controller"] } }));
  await window.follow("Update ");
  await window.says("1.1.0 cannot run on server-a", "Stop using Link Titles on server-a. It keeps working everywhere else.");
  assert.doesNotMatch(window.text(), /servers you add later/u);
  window.press("Stop on server-a and update");
  await window.says("Where it runs");
  assert.equal(lastUpdate(window).places, "everywhere");
  assert.deepEqual((await records(controller, owner)).bindings, ["managed-1:everywhere"]);

  // So a later version that is meant for servers again reaches them by itself. The same holds when an owner's own policy is what runs it everywhere.
  await released(setup, window, writePlugin(here.scratch, "1.2.0", { manifest: { configuration, access: undefined, uses: ["config.read", "agent.tools"] }, backend: { backendContract: "1.6" } }));
  await window.follow("Update ");
  await window.says("Starts to run on: server-a");
  window.press("Update to 1.2.0");
  await window.says("Link Titles 1.2.0 is installed", "server-a");
  assert.ok(window.find("a", "Restart agent session"));
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "all", plugins: [PLUGIN] });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "all", selector: { kind: "everywhere" } });
  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [] });
  await released(setup, window, writePlugin(here.scratch, "1.3.0", { manifest: { configuration, places: ["controller"] } }));
  await window.follow("Update ");
  await window.says("Stop using Link Titles on server-a. It keeps working everywhere else.");
  window.press("Stop on server-a and update");
  await window.says("Link Titles 1.3.0 is installed", "Kiroshi Controller");
  assert.deepEqual((await records(controller, owner)).bindings, ["all:everywhere"]);
});

test("a server that an owner's own policy names is kept until that policy changes, also when the version could run there", async (t) => {
  const agents = {};
  const setup = await withPlugin(t, { manifest: { configuration } }, async (here, controller, owner) => (agents.a = await here.agent(controller, owner, "a")));
  const { here, controller, owner } = setup;
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "links", plugins: [PLUGIN] });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "links", selector: { kind: "agent", agentId: agents.a.agentId } });
  const window = await openWindow(t, controller, owner);
  await released(setup, window, writePlugin(here.scratch, "2.0.0", { manifest: { configuration, places: ["controller"] } }));
  await window.follow("Update ");
  await window.says("2.0.0 cannot run on server-a", "These shared rules also run it there: links.");
  assert.equal(window.byId("update"), null);

  // The request says no more than the page does.
  const staged = (await controller.api("plugins/stage", { method: "POST", session: owner, headers: CONTRACT_HEADERS, body: { pluginId: PLUGIN, version: "2.0.0" } })).body;
  assert.deepEqual(staged.blocked.map(({ reason, policies }) => [reason, policies]), [["not_meant", ["links"]]]);
  for (const places of ["everywhere", [{ kind: "controller" }]]) assert.deepEqual(refusalOf(await update(controller, owner, { ...updateFor(staged, "update-1"), places, confirm: staged.offer.confirm })), [409, "incompatible_upgrade", [agents.a.agentId]]);
  assert.deepEqual((await records(controller, owner)).pins.map(([, version]) => version), ["1.0.0"]);
  await applyOwnerChange(controller, owner, { kind: "binding.remove", id: `links:agent:${agents.a.agentId}` });
  await window.go(UPDATE);
  window.press("Stop on server-a and update");
  await window.says("Link Titles 2.0.0 is installed");
});

test("the page names each server that the new version starts on, also for a plugin with only a part in T3 Code", async (t) => {
  const setup = await withPlugin(t, { manifest: { configuration } }, (here, controller, owner) => here.agent(controller, owner, "a"));
  const { here, npm, controller, owner, later } = setup;
  assert.equal((await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner })).status, 200);
  await here.agent(controller, owner, "b");
  const browserOnly = (version, places) => {
    const directory = writePluginPackage(join(here.scratch, `browser-${version}`), { name: "@example/kiroshi-links", version, keywords: ["kiroshi-plugin"], kiroshi: { pluginId: PLUGIN, hostApi: "^1.0.0", places, configuration, frontend: { module: "ui.mjs" } } }, { "ui.mjs": "export default {};\n" });
    npm.publish(directory);
    later(HOUR);
  };
  browserOnly("3.0.0", ["controller"]);
  const first = await stage(controller, owner, { source: "npm", packageName: "@example/kiroshi-links", version: "3.0.0" });
  assert.equal((await add(controller, owner, requestFor(first, "add-3"))).status, 201);
  const runsOn = async () => (await controller.v1("assignment", { session: owner })).body.targets.filter(({ plugins }) => plugins.length > 0).map(({ target }) => target.label ?? target.kind);
  assert.deepEqual(await runsOn(), ["controller"]);

  const window = await openWindow(t, controller, owner);
  browserOnly("3.1.0", ["controller", "server"]);
  await window.go("/controller");
  await waitFor(async () => (await window.refresh(), window.find("a", "Update ")), { label: "the page knows the newer version" });
  await window.follow("Update ");
  await window.says("Starts to run on: server-a and server-b");
  assert.doesNotMatch(window.text(), /Nobody has to do anything/u);
  window.press("Update to 3.1.0");
  await window.says("Link Titles 3.1.0 is installed", "server-a");
  assert.deepEqual(await runsOn(), ["controller", "server-a", "server-b"], "and it starts there and nowhere else");
});

test("the team settings that the new version does not accept are removed or corrected on the page, in the same change", async (t) => {
  const settings = {
    label: { type: "string", title: "Label" },
    mode: { type: "string", title: "Preview", enum: ["popup", "page"] },
    code: { type: "string", title: "Code" },
    size: { type: "integer", title: "Size" },
    flags: { type: "array", title: "Flags", items: { type: "string" } },
    name: { type: "string", title: "Name", own: true },
  };
  const setup = await withPlugin(t, { manifest: { configuration: { title: "Link Titles", settings, ownerSettings: { project: { type: "string", title: "Project" }, area: { type: "string", title: "Area" } } } }, backend: { backendContract: "1.4" } });
  const { here, controller, owner } = setup;
  const team = async () => (await controller.api("configuration", { session: owner })).body.base.latest;
  const publish = async (body) => {
    const answer = await controller.api("configuration/base", { method: "POST", session: owner, body: { ...body, expectedRevision: (await team()).revision } });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
  };
  const layer = { id: "base", name: "Team base", plugins: { [PLUGIN]: { enabled: true, settings: { label: "Ours", mode: "page", code: "abc", size: 3, flags: ["yes"] } }, "example.other": { enabled: false } } };
  const schemas = { [PLUGIN]: { settings: { size: { type: "integer", maximum: 5 } } } };
  await publish({ layer, schemas, required: { [PLUGIN]: { settings: ["name"], first: false } }, locked: { [PLUGIN]: ["label", "mode", "size"] }, owner: { [PLUGIN]: { project: "links", area: "north" } } });

  const changed = {
    label: { ...settings.label, own: true },
    mode: { ...settings.mode, enum: ["popup", "none"] },
    code: { ...settings.code, pattern: "[0-9]+", patternHint: "Write digits alone." },
    size: { ...settings.size, minimum: 10 },
    flags: { ...settings.flags, items: { type: "boolean" } },
    name: { type: "string", title: "Name" },
  };
  const window = await openWindow(t, controller, owner);
  await released(setup, window, writePlugin(here.scratch, "2.0.0", { manifest: { configuration: { title: "Link Titles", settings: changed, ownerSettings: { project: { type: "integer", title: "Project" } } } }, backend: { backendContract: "1.4" } }));
  await window.follow("Update ");
  await window.says("Your team settings", "2.0.0 does not accept some of them.");
  await window.says("You set it to “Ours” for everyone. In 2.0.0 it belongs to each person, so your value is removed.", "You keep people from changing it. In 2.0.0 it belongs to each person, so each can change it.");
  await window.says("You set it to “page” for everyone, which 2.0.0 does not accept.", "The limits you set for it do not suit 2.0.0, so they are removed.");
  await window.says("You set it to “links”, which 2.0.0 does not accept.", "You set it to “north”. 2.0.0 does not have it any more, so your value is removed.");
  assert.doesNotMatch(window.text(), /“abc”/u, "nobody has checked the pattern yet");

  window.byId("correct-value-mode-replace").choose();
  window.press("Update to");
  assert.equal(document.activeElement, window.byId("correct-value-mode-value"));
  await window.says("Set a value, or remove it.");
  window.byId("correct-value-mode-value").pick("none");
  window.byId("correct-owner-project-replace").choose();
  window.byId("correct-owner-project-value").type("7");
  window.byId("correct-value-flags-replace").choose();
  window.byId("correct-value-flags-value").pick("On");
  window.press("Add");
  window.press("Update to 2.0.0");
  await window.says("Some of your team settings still do not fit", "You set it to “abc” for everyone, which 2.0.0 does not accept.");
  window.byId("correct-value-code-replace").choose();
  window.byId("correct-value-code-value").type("12a");
  window.press("Update to 2.0.0");
  await window.says("Write digits alone.");
  assert.equal(document.activeElement, window.byId("correct-value-code-value"));
  assert.equal((await records(controller, owner)).pins[0][1], "1.0.0");
  window.byId("correct-value-code-value").type("12");

  // Another owner saved something else meanwhile. That stays, and so does what was chosen here.
  await publish({ layer: { ...layer, plugins: { ...layer.plugins, "example.other": { enabled: true } } } });
  window.press("Update to 2.0.0");
  await window.says("Look at this once more", "nothing was changed yet");
  assert.deepEqual(["value-mode", "owner-project", "value-code"].map((id) => window.byId(`correct-${id}-value`)?.value), ["1", "7", "12"]);
  // The page knows the other owner's settings now, and its form is still made from those before. It cannot overwrite them.
  const count = (path) => window.sent.filter((request) => request.path === path).length;
  const [reads, updates] = [count("plugins"), count("plugins/update")];
  const release = window.hold("plugins");
  const refreshing = window.refresh();
  await waitFor(() => count("plugins") > reads, { label: "the page reads again" });
  window.press("Update to 2.0.0");
  await waitFor(() => count("plugins/update") > updates, { label: "the update is sent" });
  release();
  await refreshing;
  await window.says("Look at this once more");
  assert.equal((await records(controller, owner)).pins[0][1], "1.0.0");
  await window.refresh();
  window.press("Update to 2.0.0");
  await window.says("Link Titles 2.0.0 is installed");
  const now = await team();
  assert.deepEqual([now.layer.plugins, now.schemas, now.required, now.locked, now.owner], [
    { [PLUGIN]: { enabled: true, settings: { mode: "none", code: "12", flags: [true] } }, "example.other": { enabled: true } },
    { [PLUGIN]: { settings: {} } },
    { [PLUGIN]: { settings: [], first: true } },
    { [PLUGIN]: ["mode"] },
    { [PLUGIN]: { project: 7 } },
  ]);
});

test("an update that cannot be fetched or does not start says that the installed version works on", async (t) => {
  const setup = await withPlugin(t, { manifest: { configuration } });
  const { here, npm, controller, owner } = setup;
  const window = await openWindow(t, controller, owner);
  await released(setup, window, writePlugin(here.scratch, "1.1.0", { manifest: { configuration }, load: "throw new Error('no');" }));
  npm.setDown(true);
  await window.go(UPDATE);
  await window.says("npm is not available right now", "1.0.0 keeps working. Nothing was changed.");
  npm.setDown(false);
  window.press("Try again");
  await window.says("What's new", "Its author wrote no notes for this version.", "The same as 1.0.0. Nobody has to do anything.");
  assert.equal(window.find("a", "Look at it on npm").attributes.href, "https://www.npmjs.com/package/@example/kiroshi-links/v/1.1.0");
  window.offline = true;
  window.press("Update to 1.1.0");
  await window.says("Kiroshi does not answer", "The update is not installed twice.");
  window.offline = false;
  window.press("Update to 1.1.0");
  await window.says("This version cannot be installed", "1.0.0 keeps working. Nothing was changed.");
  const [first, second] = window.sent.filter(({ path }) => path === "plugins/update");
  assert.equal(second, undefined, `${first.body.requestId} is the first request that reached the Controller`);

  await released(setup, window, writePlugin(here.scratch, "1.2.0", { manifest: { configuration, dependencies: { "example.core": "^1.0.0" } } }));
  await window.follow("Update ");
  window.press("Update to 1.2.0");
  await window.says("This version does not fit here", "It does not suit example.core, which it needs or which needs it.");
  // The plugin goes while the page is open.
  await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner });
  await window.hear();
  await window.says("This plugin is not installed");
});

test("the notes of a version are drawn as headings, lists, paragraphs, code and links to the web, and as nothing else", (t) => {
  t.after(() => delete globalThis.document);
  globalThis.document = fakeDocument(() => null);
  const drawn = (markdown) => {
    const outline = (element) => (element instanceof FakeElement ? `<${element.tagName}${element.attributes.href ? ` ${element.attributes.href}` : ""}>${element.children.map(outline).join("")}</${element.tagName}>` : element.textContent);
    return notes(markdown).map(outline).join("");
  };
  assert.equal(drawn("### Fixes\n\n- One\n  goes on\n- **Two** with `code`\n\nA paragraph\nof two lines.\n1. Three"), "<h3>Fixes</h3><ul><li>One goes on</li><li><b>Two</b> with <code>code</code></li></ul><p>A paragraph of two lines.</p><ul><li>Three</li></ul>");
  assert.equal(drawn("```sh\n# not a heading\n- not a list\n```\n[Read more](https://example.com/a) [no](javascript:alert(1)) <img src=x>"), "<pre><code># not a heading\n- not a list</code></pre><p><a https://example.com/a>Read more</a> [no](javascript:alert(1)) <img src=x></p>");
});

test("a newer version that needs a newer Kiroshi is not offered as an ordinary update on Plugins or the plugin's pages, and explains why", async (t) => {
  const setup = await withPlugin(t, { manifest: { configuration } });
  const { here, npm, controller, owner, later } = setup;
  const window = await openWindow(t, controller, owner);

  const futureDir = writePlugin(here.scratch, "2.0.0", {
    manifest: { configuration, futureField: true },
    backend: { backendContract: "1.7" },
  });
  npm.publish(futureDir, { daysAgo: 1 });
  later(HOUR);
  await window.go("/controller");
  await waitFor(async () => (await window.refresh(), window.text().includes("2.0.0 needs a newer Kiroshi")), { label: "Plugins list notes incompatible newer version" });
  assert.equal(window.find("a", "Update"), undefined, "the list does not offer an ordinary Update button");
  await window.says("Link Titles", "Working", "2.0.0 needs a newer Kiroshi");

  await window.follow("Link Titles");
  await window.says("2.0.0 needs a newer Kiroshi", "You have 1.0.0, which keeps working. Update Kiroshi before updating this plugin.");
  assert.equal(window.find("a", "Update to"), undefined, "the detail page does not offer an ordinary Update button");

  await window.follow("Versions");
  await window.says("2.0.0", "Needs a newer Kiroshi", "Update Kiroshi first", "1.0.0", "Installed");
  assert.equal(window.find("a", "Review update"), undefined, "Versions does not offer Review update");

  await window.go(UPDATE);
  await window.says("2.0.0 needs a newer Kiroshi", "You have 1.0.0, which keeps working. Update Kiroshi before updating this plugin.");
  assert.doesNotMatch(window.text(), /damaged|has no update/u);

  // Installing an incompatible version from a folder explains that it needs a newer Kiroshi and names the first manifest issue so authors can spot typos.
  await window.go(`/controller/plugins/${PLUGIN}/versions`);
  window.press("Install from a folder or registry");
  window.byId("package-folder").value = futureDir;
  window.press("Review package");
  await window.says("This version needs a newer Kiroshi", "futureField", "Update Kiroshi before installing this version. 1.0.0 keeps working. Nothing was changed.");
  assert.doesNotMatch(window.text(), /damaged/u);

  const typoDir = writePlugin(here.scratch, "2.0.1", { manifest: { configuration, dependancies: {} } });
  await window.go(`/controller/plugins/${PLUGIN}/versions`);
  window.press("Install from a folder or registry");
  window.byId("package-folder").value = typoDir;
  window.press("Review package");
  await window.says("This version needs a newer Kiroshi", "dependancies", "Update Kiroshi before installing this version. 1.0.0 keeps working. Nothing was changed.");

  // A genuinely malformed package from a folder still reports that it cannot be installed.
  const brokenDir = writePlugin(here.scratch, "2.1.0", { manifest: { configuration, places: ["nowhere"] } });
  await window.go(`/controller/plugins/${PLUGIN}/versions`);
  window.press("Install from a folder or registry");
  window.byId("package-folder").value = brokenDir;
  window.press("Review package");
  await window.says("This version cannot be installed", "places", "1.0.0 keeps working. Nothing was changed.");

  // Adding an incompatible plugin from a folder also says it needs a newer Kiroshi and names the unknown field.
  const otherFutureDir = writePlugin(here.scratch, "1.0.0", {
    name: "@example/future-tool",
    pluginId: "example.future",
    manifest: { futureFeature: true },
  });
  await window.go("/controller/plugins/add/package", { from: { kind: "local", directory: otherFutureDir } });
  await window.says("This plugin needs a newer Kiroshi", "futureFeature", "Update Kiroshi before adding this plugin. Nothing was added.");
  assert.doesNotMatch(window.text(), /damaged/u);
});
