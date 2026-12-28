// A newer version of an installed plugin on a running Controller: how the Controller finds it and whom it
// tells, and what every way of moving to it keeps true of the places where the plugin runs.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createPolicyUi } from "../src/extensions/ui/policy-ui.js";
import { createPluginUpdates } from "../src/extensions/updates.mjs";
import { PackageSourceError } from "../src/plugins/sources.mjs";
import { add, PLUGIN, records, refusalOf, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";
import { fakeDocument, FakeElement } from "./support/fake-dom.mjs";
import { startNpm } from "./support/npm.mjs";
import { applyOwnerChange, installLocalPlugin, waitFor } from "./support/policy-helpers.mjs";

const NAME = "@example/kiroshi-links";
const HOUR = 60 * 60 * 1000;

/** A Controller whose clock a test moves, with `example.links` 1.0.0 added from npm. */
async function withPlugin(t, options = {}) {
  const here = await world(t);
  const npm = await startNpm(t);
  let ahead = 0;
  const clock = () => Date.now() + ahead;
  const controller = await here.start({ clock });
  const owner = await here.session(controller, "owner-1", "Ana");
  npm.publish(writePlugin(here.scratch, "1.0.0", options));
  const added = await add(controller, owner, requestFor(await stage(controller, owner, { source: "npm", packageName: NAME, version: "1.0.0" }), "add-1"));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  return { here, npm, controller, clock, owner, later: (ms) => (ahead += ms) };
}

/** A window that watches the installed plugins, and the changes it hears of. */
async function watching(t, controller, session) {
  const window = await openEvents(controller);
  t.after(() => window.socket.close());
  window.send({ type: "hello", apiVersion: "1.3", session });
  await window.next(({ type }) => type === "welcome");
  window.send({ type: "subscribe", subscriptionId: "plugins", topic: "plugins" });
  assert.equal((await window.next(({ subscriptionId }) => subscriptionId === "plugins")).type, "subscribed");
  const heard = () => window.messages.filter(({ type }) => type === "event").map(({ seq, event }) => [seq, event.pluginId, event.change]);
  return { ...window, heard };
}
const installed = async (controller, session) => (await controller.api("plugins", { session })).body.plugins;

/** The Controller again, with a plugin at an older version that it still keeps, as an earlier Kiroshi let an owner go back. */
async function wentBack(here, controller, version) {
  await here.stop(controller);
  const file = join(controller.state, "controller", "plugins", "plugins.json");
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept.plugins[PLUGIN].version = version;
  writeFileSync(file, JSON.stringify(kept));
  return here.again(controller);
}

test("the Controller finds a newer version when an owner looks and when it starts, and tells the owners alone", async (t) => {
  const { here, npm, controller: first, clock, owner, later } = await withPlugin(t);
  let controller = first;
  const member = await here.session(controller, "member-1", "Ben");
  const windows = [await watching(t, controller, owner), await watching(t, controller, member)];
  npm.publish(writePlugin(here.scratch, "1.1.0"), { daysAgo: 1 });
  assert.equal((await installed(controller, member))[0].update, null);
  assert.equal((await installed(controller, owner))[0].update, null, "the answer does not wait for npm");
  await waitFor(() => windows[0].heard().length > 0, { label: "the owner's window hears of it" });
  const [{ update }] = await installed(controller, owner);
  assert.ok(isApiValue("PluginUpdate", update) && update.version === "1.1.0", JSON.stringify(update));

  // An npm that does not answer takes nothing back.
  npm.setDown(true);
  later(HOUR);
  await installed(controller, owner);
  await waitFor(() => controller.events.some(({ event }) => event === "plugin-update-look-failed"), { label: "npm does not answer" });
  assert.deepEqual((await installed(controller, member))[0].update, update, "everybody can read on the plugin's page that it exists");
  npm.setDown(false);

  // A change that concerns everyone is the first thing that the other window hears.
  assert.equal((await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner })).status, 200);
  await waitFor(() => windows[1].heard().length > 0, { label: "the other window hears that the plugin is gone" });
  assert.deepEqual(windows.map(({ heard }) => heard()), [[[1, PLUGIN, "update_changed"], [2, PLUGIN, "removed"]], [[1, PLUGIN, "removed"]]]);

  // It is known again after a restart, without an owner who asks.
  const staged = await stage(controller, owner, { kind: "public-registry", registryUrl: "https://registry.npmjs.org", packageName: NAME, version: "1.1.0" });
  assert.equal((await add(controller, owner, requestFor(staged, "add-2"))).status, 201);
  await waitFor(() => windows[1].heard().length > 1, { label: "the other window hears that the plugin is back" });
  assert.deepEqual(windows[1].heard()[1], [2, PLUGIN, "installed"]);
  npm.publish(writePlugin(here.scratch, "1.2.0"));
  await here.stop(controller);
  controller = await here.start({ stateDir: controller.state, listenPort: controller.port, clock });
  await waitFor(async () => (await installed(controller, member))[0].update?.version === "1.2.0", { label: "the newer version after a restart" });
});

test("each package from npm is looked at every six hours, and no sooner than 15 minutes later when an owner reads", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  const from = (source, version = "1.0.0") => ({ version, pinned: { source } });
  const plugins = {
    a: from({ kind: "public-registry", registryUrl: "https://registry.npmjs.org/", packageName: "a" }),
    folder: from({ kind: "local", directory: "/plugins/links" }),
    other: from({ kind: "public-registry", registryUrl: "https://npm.example.com", packageName: "other" }),
    private: from({ kind: "private-registry", registryUrl: "https://registry.npmjs.org", packageName: "private" }),
  };
  const all = Object.entries(plugins).map(([pluginId, plugin]) => Object.assign(plugin, { pluginId }));
  let answer = async () => ({ version: "1.1.0", publishedAt: "2026-12-27T08:00:00.000Z" });
  const [asked, changed] = [[], []];
  const updates = createPluginUpdates({
    plugins: { listInstalledPlugins: () => all, getInstalledPlugin: (pluginId) => plugins[pluginId] },
    npm: { latest: (name) => (asked.push(name), answer()) },
    changed: (pluginId) => changed.push(pluginId),
    clock: () => now,
  });
  t.after(updates.close);
  /** What was asked of npm and told since the last time. */
  const since = async () => {
    await new Promise(setImmediate);
    return [asked.splice(0), changed.splice(0), all.map((plugin) => updates.updateOf(plugin)?.version)];
  };
  const known = ["1.1.0", undefined, undefined, undefined];
  updates.start();
  assert.deepEqual(await since(), [["a"], ["a"], known]);
  updates.ownerReads();
  now += 14 * 60 * 1000;
  updates.ownerReads();
  assert.deepEqual(await since(), [[], [], known], "a page that reads often asks npm nothing");
  now += 60 * 1000;
  updates.ownerReads();
  assert.deepEqual(await since(), [["a"], [], known], "and says nothing when nothing changed");
  now += 6 * HOUR;
  answer = async () => { throw new PackageSourceError("source_unreachable", "npm is not available right now."); };
  t.mock.timers.tick(6 * HOUR);
  assert.deepEqual(await since(), [["a"], [], known]);
  updates.ownerReads();
  assert.deepEqual(await since(), [[], [], known], "an npm that refuses is not asked again at once");
  // The version that was found is gone from npm, or what npm says is no version.
  answer = async () => ({ version: "1.1.0" });
  t.mock.timers.tick(6 * HOUR);
  assert.deepEqual(await since(), [["a"], ["a"], [undefined, undefined, undefined, undefined]]);
  // An older `latest` than the installed version is no update.
  answer = async () => ({ version: "0.9.0", publishedAt: "2026-12-27T08:00:00.000Z" });
  t.mock.timers.tick(6 * HOUR);
  assert.deepEqual(await since(), [["a"], [], [undefined, undefined, undefined, undefined]]);
});

test("under Advanced, a version that would leave a server is refused with that server until an owner says where the plugin runs", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const onController = (version) => writePlugin(here.scratch, version, { manifest: { places: ["controller"] } });
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0"));
  await installLocalPlugin(controller, owner, onController("1.1.0"));
  controller = await wentBack(here, controller, "1.0.0");
  const { agentId } = await here.agent(controller, owner, "a");
  assert.equal((await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: "everywhere" })).body.outcome, "applied");
  const before = await records(controller, owner);
  const staged = await stage(controller, owner, { kind: "local", directory: onController("1.2.0") });
  const post = (path, body) => controller.api(path, { method: "POST", session: owner, body });
  const pin = { kind: "plugin.pin", pluginId: PLUGIN, version: "1.1.0" };
  const ways = [
    () => post("plugins/trust", { stagedId: staged.stagedId, confirm: staged.targetExposure }),
    () => post("plugins/pin", { pluginId: PLUGIN, version: "1.1.0" }),
    () => controller.v1("changes", { method: "POST", session: owner, body: { change: pin } }),
  ];
  for (const way of ways) assert.deepEqual(refusalOf(await way()), [409, "incompatible_upgrade", [agentId]]);
  assert.deepEqual(await records(controller, owner), before);

  // The page there says the server's name.
  const elements = new Map();
  const element = (id) => elements.get(id) ?? elements.set(id, new FakeElement()).get(id);
  t.after(() => delete globalThis.document);
  globalThis.document = fakeDocument(element);
  const api = (path, options) => controller.api(path, { ...options, session: owner }).then(({ status, body }) => ({ ok: status < 400, status, body }));
  await createPolicyUi({ $: element, api, showToast() {}, getUser: () => ({ owner: true }) }).loadAll();
  [...element("plugins-tbody").all()].find(({ textContent, tagName }) => tagName === "button" && textContent === "Pin 1.1.0").press();
  await t.waitFor(() => assert.match(element("plugins-error-message").textContent, new RegExp(`would leave them.*\\(server-a \\(${agentId}\\)\\)$`, "u")));

  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [{ kind: "controller" }] });
  assert.equal((await applyOwnerChange(controller, owner, pin)).body.outcome, "applied");
  // An owner who adds the plugin again says where it runs, and a version for the Controller alone has nowhere else to go.
  assert.equal((await add(controller, owner, requestFor(await stage(controller, owner, { kind: "local", directory: onController("1.2.0") }), "add-1"))).status, 201);
  assert.deepEqual((await records(controller, owner)).pins, [[PLUGIN, "1.2.0", ["config.read"]]]);
});
