// A newer version of an installed plugin on a running Controller: how the Controller finds it and whom it
// tells, what an owner reads before the update, the update as one change, every refusal, which leaves the
// installed version running, and what every way of moving to it keeps true of where the plugin runs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { startAgent } from "../src/agent/runtime.mjs";
import { createPluginUpdates } from "../src/extensions/updates.mjs";
import { createNpmCatalog } from "../src/plugins/npm-catalog.mjs";
import { PackageSourceError } from "../src/plugins/sources.mjs";
import { add, OPERATION, PLUGIN, records, refusalOf, reportPlatforms, requestFor, stage, update, updateFor, world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";
import { openWindow } from "./support/pages.mjs";
import { applyOwnerChange, CONTRACT_HEADERS, installLocalPlugin, waitFor } from "./support/policy-helpers.mjs";
import { HOUR, NAME, withPlugin } from "./support/updating.mjs";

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
const installed = async (controller, session) => (await controller.api("plugins", { session, headers: CONTRACT_HEADERS })).body.plugins;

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
  await installed(controller, member);
  assert.equal((await installed(controller, owner))[0].update, null, "the answer does not wait for npm");
  await waitFor(() => windows[0].heard().length > 0, { label: "the owner's window hears of it" });
  const [{ update }] = await installed(controller, owner);
  assert.ok(isApiValue("PluginUpdate", update) && update.version === "1.1.0", JSON.stringify(update));

  // An npm that does not answer takes nothing back.
  npm.setDown(true);
  later(HOUR);
  await installed(controller, owner);
  await waitFor(() => controller.events.some(({ event }) => event === "plugin-update-look-failed"), { label: "npm does not answer" });
  assert.deepEqual((await installed(controller, owner))[0].update, update);
  assert.equal("update" in (await installed(controller, member))[0], false, "nobody else is told, in the answer as in the event");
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
  const asked = () => globalThis.fetch.mock.calls.filter(({ arguments: [url] }) => String(url) === `https://registry.npmjs.org/${encodeURIComponent(NAME)}`).length;
  const before = asked();
  controller = await here.start({ stateDir: controller.state, listenPort: controller.port, clock });
  await waitFor(() => asked() > before, { label: "the Controller asks npm when it starts" });
  await waitFor(async () => (await installed(controller, owner))[0].update?.version === "1.2.0", { label: "the newer version after a restart" });
  assert.equal(asked(), before + 1, "and an owner who reads asks it nothing more");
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
    catalogOf: (source) => (source === "npm" ? { latest: (name) => (asked.push(name), answer()) } : undefined),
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

const CHANGELOG = `# Changelog

## [2.0.0] - 2026-12-26

### Breaking

- Links open in a **panel**.

## v1.1.0

- Titles load faster.

### 1.0.1

## 1.0.0

- The first version.
`;
const stageUpdate = (controller, session, version, { pluginId = PLUGIN, headers = CONTRACT_HEADERS } = {}) => controller.api("plugins/stage", { method: "POST", session, headers, body: { pluginId, version } });

test("when npm takes no more requests, the look stops, keeps what it knows and goes on when npm said so", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = Date.now();
  /** What npm answers to the next requests, or 200 with the newest version. */
  let refusal = null;
  const asked = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    asked.push(decodeURIComponent(new URL(url).pathname.slice(1)));
    if (refusal) return new Response("", { status: 429, headers: refusal });
    return Response.json({ "dist-tags": { latest: "1.1.0" }, time: { "1.1.0": "2026-12-27T08:00:00.000Z" }, versions: { "1.1.0": {} } });
  });
  const all = ["a", "b", "c"].map((packageName) => ({ pluginId: packageName, version: "1.0.0", pinned: { source: { kind: "public-registry", registryUrl: "https://registry.npmjs.org", packageName } } }));
  const clock = () => now;
  const npm = createNpmCatalog({ clock });
  const updates = createPluginUpdates({ plugins: { listInstalledPlugins: () => all, getInstalledPlugin: (id) => all.find(({ pluginId }) => pluginId === id) }, catalogOf: () => npm, changed() {}, clock });
  t.after(updates.close);
  /** What an owner's look at the start page asks, `minutes` after the last. */
  const lookAfter = async (minutes) => {
    now += minutes * 60 * 1000;
    updates.ownerReads();
    await new Promise((done) => setTimeout(done, 20));
    return asked.splice(0);
  };
  const known = () => all.map((plugin) => updates.updateOf(plugin)?.version);

  assert.deepEqual([await lookAfter(0), known()], [["a", "b", "c"], ["1.1.0", "1.1.0", "1.1.0"]]);
  refusal = { "Retry-After": "3600" };
  assert.deepEqual([await lookAfter(60), known()], [["a"], ["1.1.0", "1.1.0", "1.1.0"]], "the rest of the look is left out");
  refusal = null;
  assert.deepEqual([await lookAfter(16), await lookAfter(43)], [[], []], "an owner who reads does not get around it");
  assert.deepEqual(await lookAfter(1), ["a", "b", "c"], "an hour after npm refused");

  refusal = { "Retry-After": new Date(Date.now() + 2 * HOUR).toUTCString() };
  assert.deepEqual(await lookAfter(60), ["a"]);
  refusal = null;
  assert.deepEqual([await lookAfter(118), await lookAfter(3)], [[], ["a", "b", "c"]], "a date is read as well");

  // npm says nothing of when. The next regular look asks again, and no owner before.
  refusal = {};
  now += 6 * HOUR;
  updates.start();
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(asked.splice(0), ["a"]);
  refusal = null;
  assert.deepEqual(await lookAfter(5 * 60), []);
  now += HOUR;
  t.mock.timers.tick(6 * HOUR);
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(asked.splice(0), ["a", "b", "c"]);
});

test("an owner reads what a newer version changes and installs it as one change for everyone", async (t) => {
  const { here, npm, controller: first, owner } = await withPlugin(t, { manifest: { access: { required: ["config.read"], optional: ["state.write", "state.read"] } } });
  let controller = first;
  const ben = await here.session(controller, "member-1", "Ben");
  await here.session(controller, "member-2", "Chloe");
  const a = await here.agent(controller, owner, "a");
  let calls = 0;
  const answer = async (session) => {
    const { body } = await controller.v1("calls", { method: "POST", session, body: { callId: `call-${(calls += 1)}`, operation: OPERATION, target: { kind: "controller" }, input: {} } });
    return body.result?.version ?? body.error.reason;
  };

  const directory = writePlugin(here.scratch, "2.0.0", {
    manifest: {
      access: { required: ["config.read", "state.read"], optional: ["thread.read"] },
      configuration: { settings: { label: { type: "string" }, handle: { type: "string", title: "Your handle", own: true } } },
      frontend: { module: "ui.mjs" },
    },
    backend: { backendContract: "1.4" },
  });
  writeFileSync(join(directory, "CHANGELOG.md"), CHANGELOG);
  writeFileSync(join(directory, "ui.mjs"), "export default {};\n");
  const windows = await Promise.all([owner, owner, ben].map((session) => watching(t, controller, session)));
  npm.publish(directory, { repository: "https://github.com/example/links" });
  const answered = await stageUpdate(controller, owner, "2.0.0");
  assert.equal(answered.status, 201, JSON.stringify(answered.body));
  const staged = answered.body;
  assert.ok(isApiValue("StagedUpdate", staged), JSON.stringify(staged));
  const { plugin, installed: from, notes, settings, configuration, conflicts, hasFrontend, grows, blocked, places, revision } = staged;
  assert.deepEqual([plugin.version, plugin.repository, from], ["2.0.0", "https://github.com/example/links", "1.0.0"]);
  assert.deepEqual(notes, [{ version: "2.0.0", text: "### Breaking\n\n- Links open in a **panel**." }, { version: "1.1.0", text: "- Titles load faster." }]);
  assert.deepEqual(plugin.uses, ["config.read", "state.read", "thread.read"]);
  assert.equal("access" in staged || "peopleToAsk" in staged, false);
  const older = await stageUpdate(controller, owner, "2.0.0", { headers: { "Kiroshi-Api-Version": "1.5" } });
  assert.ok(isApiValue("StagedUpdate", older.body, "1.5"), JSON.stringify(older.body));
  assert.deepEqual(older.body.access, { required: ["thread.read"], optional: [], removed: ["state.write"] });
  assert.equal(older.body.peopleToAsk, 0);
  assert.deepEqual([settings, configuration.settings.handle.own, conflicts, hasFrontend, grows, blocked], [[{ key: "handle", title: "Your handle" }], true, [], true, ["browser-bundle"], []]);
  assert.deepEqual(places.map(({ target, exposure }) => [target.label ?? target.kind, exposure.version]), [["controller", "2.0.0"], ["server-a", "2.0.0"]]);

  await waitFor(async () => (await installed(controller, owner))[0].update?.version === "2.0.0", { label: "the owner sees the version before installing it" });
  await waitFor(() => windows.slice(0, 2).every(({ heard }) => heard().length === 1), { label: "both owner windows hear about the update" });
  assert.deepEqual(windows.map(({ heard }) => heard()), [[[1, PLUGIN, "update_changed"]], [[1, PLUGIN, "update_changed"]], []]);
  assert.equal("update" in (await installed(controller, ben))[0], false);
  const before = await records(controller, owner);
  const request = updateFor(staged, "update-1");
  const updated = await update(controller, owner, request);
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.deepEqual(updated.body, { requestId: "update-1", pluginId: PLUGIN, version: "2.0.0", revision: revision + 1, baseRevision: before.base[0] });
  const after = { ...before, pins: [[PLUGIN, "2.0.0", ["config.read", "state.read", "thread.read"]]], revision: revision + 1 };
  assert.deepEqual(await records(controller, owner), after);
  assert.deepEqual([await answer(owner), await answer(ben)], ["2.0.0", "2.0.0"]);
  await waitFor(() => windows.every(({ heard }) => heard().at(-1)?.[2] === "updated"), { label: "all open windows hear that the new version is installed" });
  assert.equal((await installed(controller, owner))[0].update, null);
  assert.equal("update" in (await installed(controller, ben))[0], false);
  await waitFor(() => a.agent.status().activePlugins[0]?.version === "2.0.0", { label: "the new version on the server" });
  const [entry] = (await controller.api("controller/history", { session: owner })).body.history;
  assert.deepEqual([entry.kind, entry.from, entry.version, entry.exposure], ["plugin.update", "1.0.0", "2.0.0", request.confirm]);

  // The same request changes nothing more, also after a restart, when its staged package is gone.
  await here.stop(controller);
  controller = await here.again(controller);
  assert.deepEqual([(await update(controller, owner, request)).body, await records(controller, owner)], [updated.body, after]);
});

test("an update that is refused or whose code does not start leaves the installed version running", async (t) => {
  const { here, npm, controller, owner } = await withPlugin(t);
  const member = await here.session(controller, "member-1", "Ben");
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0", { name: "@example/folder", pluginId: "example.folder" }));
  const before = await records(controller, owner);

  // What cannot be staged. Nothing is asked of npm for a plugin that did not come from there.
  npm.publish(writePlugin(here.scratch, "2.0.0", { pluginId: "example.other" }));
  const stagings = [
    [{ session: member, version: "2.0.0" }, [403, "not_owner", undefined]],
    [{ version: "2.0.0", headers: { "Kiroshi-Api-Version": "1.2" } }, [400, "api", undefined]],
    [{ version: "2.0.0", pluginId: "example.absent" }, [409, "unknown_plugin", ["example.absent"]]],
    [{ version: "2.0.0", pluginId: "example.folder" }, [409, "unknown_version", ["example.folder@2.0.0"]]],
    [{ version: "1.0.0" }, [409, "incompatible_upgrade", [`${PLUGIN}@1.0.0`]]],
    [{ version: "3.0.0" }, [409, "unknown_version", [`${NAME}@3.0.0`]]],
    [{ version: "2.0.0" }, [409, "invalid_package", [NAME]]],
  ];
  for (const [{ session = owner, version, ...more }, expected] of stagings) assert.deepEqual(refusalOf(await stageUpdate(controller, session, version, more)), expected);
  npm.setDown(true);
  assert.deepEqual(refusalOf(await stageUpdate(controller, owner, "4.0.0")), [503, "source_unreachable", undefined]);
  npm.setDown(false);

  const publish = async (version, options) => {
    npm.publish(writePlugin(here.scratch, version, options));
    const { status, body } = await stageUpdate(controller, owner, version);
    assert.equal(status, 201, JSON.stringify(body));
    return body;
  };
  const broken = await publish("2.1.0", { load: "throw new Error('no');" });
  const needy = await publish("2.2.0", { manifest: { dependencies: { "example.core": "^1.0.0" } } });
  const good = updateFor(await publish("2.3.0"), "update-3");
  const updates = [
    [updateFor(broken, "update-1"), {}, [409, "invalid_package", [PLUGIN]]],
    [updateFor(needy, "update-2"), {}, [409, "incompatible_upgrade", [PLUGIN, "example.core"]]],
    [good, { session: member }, [403, "not_owner", undefined]],
    [good, { headers: { "Kiroshi-Api-Version": "1.2" } }, [400, "api", undefined]],
    [{ ...good, places: "somewhere" }, {}, [400, "malformed_request", undefined]],
    [{ ...good, stagedId: "stage-0" }, {}, [409, "unknown_version", ["stage-0"]]],
    [{ ...good, confirm: [] }, {}, [409, "exposure_unconfirmed", [PLUGIN]]],
    [{ ...good, expectedRevision: good.expectedRevision - 1 }, {}, [409, "revision_conflict", ["assignment"]]],
    [{ ...good, expectedBaseRevision: good.expectedBaseRevision - 1 }, {}, [409, "revision_conflict", ["team-base"]]],
  ];
  for (const [body, { session = owner, headers }, expected] of updates) assert.deepEqual(refusalOf(await update(controller, session, body, headers)), expected);
  assert.deepEqual(await records(controller, owner), before);
  const call = await controller.v1("calls", { method: "POST", session: owner, body: { callId: "call-1", operation: OPERATION, target: { kind: "controller" }, input: {} } });
  assert.deepEqual(call.body.result, { version: "1.0.0" });
  assert.equal((await update(controller, owner, good)).status, 200);

  // A plugin that is stopped because nobody trusts its version any more runs again with a newer one.
  assert.equal((await controller.api(`plugins/${PLUGIN}/revoke-trust`, { method: "POST", session: owner, body: {} })).status, 200);
  const again = await update(controller, owner, updateFor(await publish("2.4.0"), "update-4"));
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual((await controller.v1("assignment", { session: owner })).body.targets[0].plugins.map(({ pluginId, version, status }) => [pluginId, version, status]), [[PLUGIN, "2.4.0", "active"]]);
});

test("a server that cannot run the new version is named, also while it is offline, and the update leaves it when the owner says so", async (t) => {
  const platforms = reportPlatforms(t);
  const { here, npm, controller, owner } = await withPlugin(t);
  const a = await here.agent(controller, owner, "a");
  platforms.report(platforms.other);
  const b = await here.agent(controller, owner, "b");
  const runs = (agent, version) => waitFor(() => agent.status().activePlugins[0]?.version === version, { label: `${version ?? "no plugin"} on an Agent` });
  await runs(b.agent, "1.0.0");
  npm.publish(writePlugin(here.scratch, "2.0.0", { os: [platforms.here] }));

  const before = await records(controller, owner);
  const staged = async () => (await stageUpdate(controller, owner, "2.0.0")).body;
  const requirement = { kind: "os", required: platforms.here, actual: platforms.other };
  const named = async (requestId, policies = []) => {
    const body = await staged();
    assert.ok(isApiValue("StagedUpdate", body), JSON.stringify(body));
    assert.deepEqual(body.blocked.map(({ target, ...why }) => ({ name: target.label, ...why })), [{ name: "server-b", reason: "incompatible", requirement, policies }]);
    assert.deepEqual(refusalOf(await update(controller, owner, updateFor(body, requestId))), [409, "incompatible_upgrade", [b.agentId]]);
    assert.deepEqual((await records(controller, owner)).pins, before.pins);
    return body;
  };
  await named("update-1");
  await here.stop(b.agent);
  await named("update-2");
  const back = await startAgent(b.config, { connector: here.servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  here.running.add(back);
  await runs(back, "1.0.0");

  // An owner's own policy keeps it there, whatever places the update names.
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "team", plugins: [PLUGIN] });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "team", selector: { kind: "agent", agentId: b.agentId } });
  const places = [{ kind: "controller" }, { kind: "agent", agentId: a.agentId }];
  const kept = updateFor(await named("update-3", ["team"]), "update-4", { places });
  assert.deepEqual(refusalOf(await update(controller, owner, kept)), [409, "incompatible_upgrade", [b.agentId]]);
  await applyOwnerChange(controller, owner, { kind: "binding.remove", id: `team:agent:${b.agentId}` });

  await runs(a.agent, "1.0.0");
  await here.stop(a.agent);
  const packageCache = join(a.stateDir, "agent-packages", PLUGIN);
  assert.deepEqual(readdirSync(packageCache), ["1.0.0"]);

  const updated = await update(controller, owner, updateFor(await staged(), "update-5", { places }));
  assert.equal(updated.status, 200, JSON.stringify(updated.body));

  platforms.report(platforms.here);
  const restarted = await startAgent(a.config, { connector: here.servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  here.running.add(restarted);
  await waitFor(() => restarted.status().reconciled, { label: "the Agent reconciles after the offline update" });
  assert.deepEqual(restarted.status().activePlugins, [{ pluginId: PLUGIN, version: "2.0.0" }]);
  assert.deepEqual(readdirSync(packageCache), ["2.0.0"], "the first assignment keeps only the updated package");
  await runs(back, undefined);
  const { pins, bindings } = await records(controller, owner);
  assert.deepEqual([pins, bindings], [[[PLUGIN, "2.0.0", ["config.read"]]], ["managed-1:controller", `managed-1:agent:${a.agentId}`]]);
});

test("a version that leaves a lock, an owner value or a team value invalid is installed once the same request corrects them", async (t) => {
  const settings = { label: { type: "string" }, mode: { enum: ["popup", "page"], type: "string" }, code: { type: "string" }, name: { type: "string", own: true } };
  const { here, npm, controller, owner } = await withPlugin(t, { manifest: { configuration: { settings, ownerSettings: { project: { type: "string" } } } }, backend: { backendContract: "1.4" } });
  const read = async () => (await controller.api("configuration", { session: owner })).body.base.latest;
  const publishTeam = async (body) => {
    const { revision } = await read();
    const { status, body: answer } = await controller.api("configuration/base", { method: "POST", session: owner, body: { ...body, expectedRevision: revision } });
    assert.equal(status, 201, JSON.stringify(answer));
  };
  const layer = (values) => ({ id: "base", name: "Team base", plugins: { [PLUGIN]: { enabled: true, settings: values } } });
  await publishTeam({
    layer: layer({ label: "Ours", mode: "page", code: "abc" }),
    schemas: { [PLUGIN]: { settings: { code: { type: "string", maxLength: 5 } } } },
    required: { [PLUGIN]: { settings: ["name"], first: true } },
    locked: { [PLUGIN]: ["label", "mode"] },
    owner: { [PLUGIN]: { project: "links" } },
  });

  // Every setting changes so that what the team decided for it does not fit, `code` by a pattern alone.
  const changed = { label: { type: "string", own: true }, mode: { enum: ["popup", "none"], type: "string" }, code: { type: "string", pattern: "[0-9]+" }, name: { type: "string" } };
  npm.publish(writePlugin(here.scratch, "2.0.0", { manifest: { configuration: { settings: changed, ownerSettings: { project: { type: "integer" } } } }, backend: { backendContract: "1.4" } }));
  const staged = (await stageUpdate(controller, owner, "2.0.0")).body;
  assert.ok(isApiValue("StagedUpdate", staged), JSON.stringify(staged));
  const which = (conflicts) => conflicts.map(({ decision, setting }) => `${decision ?? "value"} ${setting}`).sort();
  const seen = ["locked label", "owner project", "value label", "value mode"];
  assert.deepEqual(which(staged.conflicts), seen, "a pattern of a version that nobody trusts does not run");
  const before = [await records(controller, owner), await read()];
  /** Refuses the update with what is still not accepted, and changes nothing. */
  const refused = async (more, conflicts) => {
    const answer = await update(controller, owner, updateFor(staged, "update-1", more));
    assert.ok(isApiValue("ApiError", answer.body.error), JSON.stringify(answer.body));
    assert.deepEqual([...refusalOf(answer), which(answer.body.error.conflicts)], [409, "incompatible_upgrade", [PLUGIN], conflicts]);
    assert.deepEqual([await records(controller, owner), await read()], before);
  };
  await refused({}, [...seen, "value code"].sort());
  const correction = { layer: layer({ mode: "none", code: "abc" }), required: { [PLUGIN]: { settings: [], first: true } }, locked: { [PLUGIN]: ["mode"] }, owner: { [PLUGIN]: { project: 7 } } };
  await refused({ base: correction }, ["value code"]);

  const base = { ...correction, layer: layer({ mode: "none", code: "123" }) };
  assert.deepEqual(refusalOf(await update(controller, owner, updateFor(staged, "update-2", { base, expectedBaseRevision: staged.baseRevision - 1 }))), [409, "revision_conflict", ["team-base"]]);
  const updated = await update(controller, owner, updateFor(staged, "update-1", { base }));
  assert.deepEqual([updated.status, updated.body.baseRevision], [200, staged.baseRevision + 1], JSON.stringify(updated.body));
  const { revision, summary, layer: kept, schemas, required, locked, owner: values } = await read();
  assert.deepEqual({ layer: kept, required, locked, owner: values }, base);
  assert.deepEqual([revision, summary, schemas[PLUGIN].settings.code.maxLength], [staged.baseRevision + 1, `Updated ${PLUGIN} to 2.0.0`, 5], "what the request leaves out stays");
});

test("on Versions, a version that would leave a server is refused with that server until an owner says where the plugin runs", async (t) => {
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

  const window = await openWindow(t, controller, owner);
  await window.go(`/controller/plugins/${PLUGIN}/versions`);
  window.press("Use 1.1.0");
  window.press("Install 1.1.0");
  await window.says("server-a");

  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [{ kind: "controller" }] });
  assert.equal((await applyOwnerChange(controller, owner, pin)).body.outcome, "applied");
  // An owner who adds the plugin again says where it runs, and a version for the Controller alone has nowhere else to go.
  assert.equal((await add(controller, owner, requestFor(await stage(controller, owner, { kind: "local", directory: onController("1.2.0") }), "add-1"))).status, 201);
  assert.deepEqual((await records(controller, owner)).pins, [[PLUGIN, "1.2.0", ["config.read"]]]);
});

test("a newer version that needs a newer Kiroshi is not offered as an ordinary update, stages as incompatible_upgrade, and leaves the installed version working", async (t) => {
  const { here, npm, controller, owner, later } = await withPlugin(t);
  const member = await here.session(controller, "member-1", "Ben");
  const windows = await Promise.all([owner, member].map((session) => watching(t, controller, session)));
  const installedView = async (session = owner) => (await installed(controller, session))[0];

  const cases = [
    ["2.0.0", { manifest: { commands: [{ name: "open" }] } }, "commands"],
    ["2.1.0", { backend: { backendContract: "1.7" } }, "1.7"],
    ["2.2.0", { manifest: { access: undefined, uses: ["config.read"] }, backend: { backendContract: "2.0" } }, "2.0"],
    ["2.3.0", { manifest: { hostApi: "^1.2.0" } }, "^1.2.0"],
    ["2.4.0", { manifest: { hostApi: "^2.0.0" } }, "^2.0.0"],
  ];
  let expectedEvents = 0;
  for (const [version, options, detailToken] of cases) {
    const dir = writePlugin(here.scratch, version, options);
    npm.publish(dir, { daysAgo: 1 });
    later(HOUR);
    await waitFor(async () => (await installedView()).incompatibleUpdate?.version === version, { label: `incompatibleUpdate ${version}` });
    expectedEvents += 1;
    await waitFor(() => windows[0].heard().length === expectedEvents, { label: `owner hears update_changed for ${version}` });
    assert.deepEqual(windows[0].heard().at(-1), [expectedEvents, PLUGIN, "update_changed"]);
    assert.deepEqual(windows[1].heard(), [], "non-owners do not hear update_changed for incompatible updates");
    const ownerEntry = await installedView(owner);
    assert.equal(ownerEntry.update, null, `${version} must not be offered as an ordinary update`);
    assert.ok(isApiValue("PluginUpdate", ownerEntry.incompatibleUpdate), JSON.stringify(ownerEntry.incompatibleUpdate));
    assert.equal("incompatibleUpdate" in (await installedView(member)), false, "non-owners do not receive update metadata");

    // Both update staging and listed staging classify it as incompatible_upgrade, not invalid_package.
    assert.deepEqual(refusalOf(await stageUpdate(controller, owner, version)), [409, "incompatible_upgrade", [PLUGIN]], `stageUpdate ${version}`);
    assert.deepEqual(
      refusalOf(await controller.api("plugins/stage", { method: "POST", session: owner, headers: CONTRACT_HEADERS, body: { source: "npm", packageName: NAME, version } })),
      [409, "incompatible_upgrade", [PLUGIN]],
      `stage listed ${version}`,
    );
    // Staging the same directory locally also reports incompatible_upgrade and includes the manifest issue detail.
    const localRefusal = await controller.api("plugins/stage", { method: "POST", session: owner, headers: CONTRACT_HEADERS, body: { kind: "local", directory: dir } });
    assert.deepEqual(refusalOf(localRefusal), [409, "incompatible_upgrade", [PLUGIN]], `stage local ${version}`);
    assert.match(localRefusal.body.error.message, new RegExp(detailToken.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"), `stage local detail ${version}`);
  }

  // A newer-Kiroshi release under the same package name but a different pluginId must not surface as incompatibleUpdate or stage as incompatible_upgrade.
  const wrongPluginDir = writePlugin(here.scratch, "2.4.1", { pluginId: "example.other", manifest: { futureField: true } });
  npm.publish(wrongPluginDir, { daysAgo: 1 });
  later(HOUR);
  await waitFor(async () => (await installedView()).incompatibleUpdate === null, { label: "wrong pluginId clears incompatibleUpdate" });
  expectedEvents += 1;
  await waitFor(() => windows[0].heard().length === expectedEvents, { label: "owner hears update_changed when incompatibleUpdate clears" });
  assert.deepEqual(windows[0].heard().at(-1), [expectedEvents, PLUGIN, "update_changed"]);
  assert.deepEqual(windows[1].heard(), [], "non-owners still hear no update_changed");
  assert.deepEqual(refusalOf(await stageUpdate(controller, owner, "2.4.1")), [409, "invalid_package", [NAME]]);

  // A genuinely malformed package is still refused as invalid_package (and invalid_input locally), never as requiring a newer Kiroshi.
  const malformedDir = writePlugin(here.scratch, "2.5.0", { manifest: { futureField: true, frontend: { module: "../escape.mjs" } } });
  npm.publish(malformedDir, { daysAgo: 1 });
  later(HOUR);
  await waitFor(async () => (await installedView()).incompatibleUpdate === null, { label: "malformed package keeps incompatibleUpdate null" });
  assert.deepEqual(refusalOf(await stageUpdate(controller, owner, "2.5.0")), [409, "invalid_package", [NAME]]);
  const localMalformed = await controller.api("plugins/stage", { method: "POST", session: owner, headers: CONTRACT_HEADERS, body: { kind: "local", directory: malformedDir } });
  assert.deepEqual([localMalformed.status, localMalformed.body.error.code], [422, "invalid_input"]);

  // Installed 1.0.0 continues working throughout.
  const call = await controller.v1("calls", { method: "POST", session: owner, body: { callId: "still-works", operation: OPERATION, target: { kind: "controller" }, input: {} } });
  assert.deepEqual(call.body.result, { version: "1.0.0" });
});
