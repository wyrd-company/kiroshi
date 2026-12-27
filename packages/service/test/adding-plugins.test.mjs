// Adding a plugin in one request on a running Controller: from a registry to calls on the Controller
// and a server, for someone who signed in before, and every refusal, which leaves the records and
// the working version as they were.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";

import { API_VERSION_HEADER, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { startAgent } from "../src/agent/runtime.mjs";
import { packDirectoryToTarball, sha512Integrity } from "../src/plugins/index.mjs";
import { add, OPERATION, PLUGIN, records, refusalOf, requestFor, SERVERS, stage, world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";
import { applyOwnerChange, CONTRACT_HEADERS, installLocalPlugin, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

/** npm with the packages that `publish` receives, on a local port in place of its own address. */
async function startNpm(t) {
  const answers = new Map();
  const packages = [];
  const server = createServer((request, response) => {
    const answer = answers.get(decodeURIComponent(request.url.split("?")[0]));
    response.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" }).end(answer);
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => server.close());
  const { fetch } = globalThis;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const { origin, hostname, pathname, search } = new URL(input);
    if (origin === "https://registry.npmjs.org" || origin === "https://api.npmjs.org") return fetch(`http://127.0.0.1:${server.address().port}${pathname}${search}`, options);
    assert.equal(hostname, "127.0.0.1", "this test reaches no other host");
    return fetch(input, options);
  });
  return {
    publish(directory) {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      const { name, version } = manifest;
      const tarball = packDirectoryToTarball(directory);
      answers.set(`/${name}/-/${version}.tgz`, tarball);
      answers.set(`/${name}`, JSON.stringify({ name, "dist-tags": { latest: version }, time: { [version]: "2026-12-20T09:30:00.000Z" }, versions: { [version]: { ...manifest, dist: { tarball: `https://registry.npmjs.org/${name}/-/${version}.tgz`, integrity: sha512Integrity(tarball) } } } }));
      packages.push({ package: { name } });
      answers.set("/-/v1/search", JSON.stringify({ total: packages.length, objects: packages }));
    },
  };
}

test("a published plugin is picked from the list and added everywhere in one request, for people who are signed in already and servers that join later", async (t) => {
  const here = await world(t);
  const npm = await startNpm(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  const a = await here.agent(controller, owner, "a");
  assert.equal((await controller.api("pairings", { method: "POST", session: member, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);

  const window = await openEvents(controller);
  window.send({ type: "hello", apiVersion: "1.2", session: member });
  await window.next(({ type }) => type === "welcome");
  for (const topic of ["availability", "configuration"]) window.send({ type: "subscribe", subscriptionId: topic, topic });
  await window.next(({ type, subscriptionId }) => type === "subscribed" && subscriptionId === "configuration");

  npm.publish(writePlugin(here.scratch, "1.0.0", { keywords: ["kiroshi-plugin"] }));
  const [{ source, packageName, version }] = (await controller.api("plugin-catalog", { session: owner, headers: CONTRACT_HEADERS })).body.plugins;
  const staged = await stage(controller, owner, { source, packageName, version });
  assert.ok(isApiValue("StagedPlugin", staged), JSON.stringify(staged));
  assert.deepEqual([staged.placeKinds, staged.places.map(({ target, state }) => [target.label ?? target.kind, state])], [["controller", "server"], [["controller", "available"], ["server-a", "available"]]]);
  assert.ok(staged.places.every((place) => isApiValue("PlaceOption", place)));
  const request = requestFor(staged, "add-1");
  const added = await add(controller, owner, request);
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.ok(isApiValue("PluginAddResult", added.body));
  const after = await records(controller, owner);
  assert.deepEqual(after, { pins: [[PLUGIN, "1.0.0", ["config.read"]]], bindings: ["managed-1:everywhere"], revision: staged.revision + 1, base: [1, { [PLUGIN]: true }], added: 1 });
  assert.deepEqual([added.body.revision, added.body.baseRevision], [after.revision, 1]);

  // Ben signed in before it. It is on for him, his open window learned of it, and he approves its permission himself.
  assert.equal((await controller.api("configuration", { session: member })).body.effective.plugins[PLUGIN]?.enabled, true);
  assert.ok(await window.next(({ event }) => event?.topic === "configuration" && event.baseRevision === 1));
  await waitFor(() => a.agent.status().activePlugins.length === 1, { label: "the plugin on the Agent" });
  assert.ok(await window.next(({ event }) => event?.topic === "availability" && event.plugins.some(({ pluginId, targets }) => pluginId === PLUGIN && targets.length === 2)));
  window.socket.close();
  let calls = 0;
  const call = async (target) => (await controller.v1("calls", { method: "POST", session: member, body: { callId: `call-${(calls += 1)}`, operation: OPERATION, target, input: {} } })).body;
  assert.equal((await call({ kind: "controller" })).error.reason, "grant_missing");
  assert.equal((await controller.api(`plugins/${PLUGIN}/grants`, { method: "POST", session: member, body: { access: ["config.read"] } })).status, 200);
  assert.deepEqual([(await call({ kind: "controller" })).result, (await call({ kind: "server", environmentId: "env-a" })).result], [{ version: "1.0.0" }, { version: "1.0.0" }]);

  // The same request adds nothing more, also after a restart, when its staged package is gone.
  assert.deepEqual((await add(controller, owner, request)).body, added.body);
  await here.stop(controller);
  controller = await here.again(controller);
  const repeated = await add(controller, owner, request);
  assert.deepEqual([repeated.status, repeated.body], [201, added.body]);
  assert.deepEqual(await records(controller, owner), after);

  // `everywhere` reaches a server that is approved later, and its approval lists what the plugin reads there.
  const b = await here.agent(controller, owner, "b");
  await waitFor(() => b.agent.status().activePlugins.length === 1, { label: "the plugin on the server that joined" });
  const [approval] = (await controller.api("controller/history", { session: owner })).body.history;
  assert.deepEqual([approval.kind, approval.exposure.map(({ pluginId, target }) => [pluginId, target.environmentId])], ["agent.approve", [[PLUGIN, "env-b"]]]);

  // The owner narrows it down, and removes it with its policy.
  const [{ placeKinds, places }] = (await controller.api("plugins", { session: owner })).body.plugins;
  assert.deepEqual([placeKinds, places.map(({ target, state, exposure }) => [target.label ?? target.kind, state, exposure])], [["controller", "server"], [["controller", "available", undefined], ["server-a", "available", undefined], ["server-b", "available", undefined]]]);
  assert.equal((await controller.api("plugins", { session: member })).body.plugins[0].places, undefined, "where it could run is for owners");
  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [{ kind: "agent", agentId: b.agentId }] });
  await waitFor(() => a.agent.status().activePlugins.length === 0, { label: "the plugin is withdrawn from the first server" });
  assert.deepEqual((await records(controller, owner)).bindings, [`managed-1:agent:${b.agentId}`]);
  assert.deepEqual((await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner })).body, { removed: PLUGIN });
  assert.deepEqual((await controller.v1("policies", { session: owner })).body.policies, []);
  await waitFor(() => b.agent.status().activePlugins.length === 0, { label: "the plugin is withdrawn from the second server" });
});

test("a request that no longer fits what the owner saw changes nothing and says what is true now", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  const local = (directory) => ({ kind: "local", directory });
  const staged = await stage(controller, owner, local(writePlugin(here.scratch, "1.0.0")));
  const request = requestFor(staged, "add-1");
  let before = await records(controller, owner);
  /** Refuses a request, with an error of the contract, and leaves everything as it was. */
  const refused = async (body, { session = owner, headers } = {}) => {
    const answer = await add(controller, session, body, headers);
    assert.ok(answer.status >= 400 && isApiValue("ApiError", answer.body.error), JSON.stringify(answer.body));
    assert.deepEqual(await records(controller, owner), before);
    return answer;
  };

  assert.deepEqual(refusalOf(await refused(request, { session: member })), [403, "not_owner", undefined]);
  assert.deepEqual(refusalOf(await refused(request, { headers: { [API_VERSION_HEADER]: "1.1" } })), [400, "api", undefined]);
  const broken = await stage(controller, owner, local(writePlugin(here.scratch, "1.0.0", { load: "throw new Error('no');" })));
  assert.deepEqual(refusalOf(await refused(requestFor(broken, "add-2"))), [409, "invalid_package", [PLUGIN]]);
  const alone = await stage(controller, owner, local(writePlugin(here.scratch, "1.0.0", { manifest: { dependencies: { "example.core": "^1.0.0" } } })));
  assert.deepEqual(refusalOf(await refused(requestFor(alone, "add-3"))), [409, "incompatible_upgrade", [PLUGIN, "example.core"]]);

  // A server joined since the screen loaded.
  await here.agent(controller, owner, "a");
  before = await records(controller, owner);
  const joined = await refused(request);
  assert.deepEqual(refusalOf(joined), [409, "exposure_unconfirmed", [PLUGIN]]);
  assert.deepEqual([joined.body.error.exposure.map(({ target }) => target.environmentId ?? target.kind), joined.body.error.revision], [["controller", "env-a"], before.revision]);

  // Another one joins while the Controller checks the plugin's code.
  const loading = join(here.scratch, "loading");
  const slow = await stage(controller, owner, local(writePlugin(here.scratch, "1.0.0", { load: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(loading)}, "");\nfor (const until = Date.now() + 1_500; Date.now() < until; );` })));
  const b = await here.waiting(controller, "b");
  const answer = add(controller, owner, requestFor(slow, "add-4"));
  await waitFor(() => existsSync(loading), { label: "the Controller loads the plugin" });
  assert.equal((await applyOwnerChange(controller, owner, { kind: "agent.approve", agentId: b.agentId })).body.outcome, "applied");
  before = await records(controller, owner);
  const late = await answer;
  assert.deepEqual([...refusalOf(late), late.body.error?.exposure.map(({ target }) => target.environmentId ?? target.kind)], [409, "exposure_unconfirmed", [PLUGIN], ["controller", "env-a", "env-b"]]);
  assert.deepEqual(await records(controller, owner), before);

  // The team settings, or only the assignment's revision, changed since.
  const current = { ...request, confirm: late.body.error.exposure, expectedRevision: late.body.error.revision };
  assert.equal((await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: 0, layer: { id: "base", name: "Team base", plugins: {} } } })).status, 201);
  before = await records(controller, owner);
  assert.deepEqual(refusalOf(await refused(current)), [409, "revision_conflict", ["team-base"]]);
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "empty", plugins: [] });
  before = await records(controller, owner);
  assert.deepEqual(refusalOf(await refused({ ...current, expectedBaseRevision: 1 })), [409, "revision_conflict", ["assignment"]]);

  // Two windows send the request for what is true now at once, and it is added once.
  const now = { ...current, expectedBaseRevision: 1, expectedRevision: before.revision };
  const [one, two] = await Promise.all([add(controller, owner, now), add(controller, owner, now)]);
  assert.deepEqual([one.status, one.body], [201, two.body]);
  assert.deepEqual([(await records(controller, owner)).revision, (await records(controller, owner)).added], [before.revision + 1, 1]);
});

test("every request that brings an older version is refused before any of its code is loaded", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const loaded = join(here.scratch, "loaded");
  const older = writePlugin(here.scratch, "1.0.0", { load: `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(loaded)}, "");` });
  await installLocalPlugin(controller, owner, older);
  rmSync(loaded);
  const newer = { kind: "local", directory: writePlugin(here.scratch, "2.0.0") };
  assert.equal((await add(controller, owner, requestFor(await stage(controller, owner, newer), "add-2"))).status, 201);
  const before = await records(controller, owner);
  assert.deepEqual(before.pins, [[PLUGIN, "2.0.0", ["config.read"]]]);

  const refusedEverywhere = async () => {
    const staged = await stage(controller, owner, { kind: "local", directory: older });
    const answers = [
      await add(controller, owner, requestFor(staged, "add-1")),
      await controller.api("plugins/trust", { method: "POST", session: owner, body: { stagedId: staged.stagedId, confirm: staged.targetExposure } }),
      await controller.api("plugins/pin", { method: "POST", session: owner, body: { pluginId: PLUGIN, version: "1.0.0" } }),
      await controller.v1("changes", { method: "POST", session: owner, body: { change: { kind: "plugin.pin", pluginId: PLUGIN, version: "1.0.0" } } }),
    ];
    assert.deepEqual(answers.map(refusalOf), answers.map(() => [409, "incompatible_upgrade", [`${PLUGIN}@2.0.0`]]));
    assert.equal(existsSync(loaded), false, "none of its code was loaded");
  };
  await refusedEverywhere();
  assert.deepEqual(await records(controller, owner), before);
  assert.equal((await controller.v1("assignment", { session: owner })).body.targets[0].plugins[0].status, "active");

  // While its trust is revoked the plugin runs nowhere, and adding it again lists its places again.
  assert.equal((await controller.api(`plugins/${PLUGIN}/revoke-trust`, { method: "POST", session: owner, body: {} })).status, 200);
  await refusedEverywhere();
  const again = await stage(controller, owner, newer);
  assert.deepEqual(again.places.map(({ target, exposure }) => [target.kind, exposure?.version]), [["controller", "2.0.0"]]);
  assert.equal((await add(controller, owner, requestFor(again, "add-3"))).status, 201);
  assert.equal((await controller.v1("assignment", { session: owner })).body.targets[0].plugins[0].status, "active");
});

test("an owner's own policy stays beside the added plugin, also on a server that waits for approval", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const a = await here.agent(controller, owner, "a");
  const b = await here.waiting(controller, "b");
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0"));
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "team", plugins: [PLUGIN] });
  for (const { agentId } of [a, b]) await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "team", selector: { kind: "agent", agentId } });

  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.1.0") });
  assert.deepEqual(staged.places.map(({ target, byPolicy, exposure }) => [target.environmentId ?? target.kind, byPolicy, exposure?.version]), [["controller", undefined, "1.1.0"], ["env-a", true, "1.1.0"], ["env-b", true, "1.1.0"]]);
  const added = await add(controller, owner, requestFor(staged, "add-1", [{ kind: "controller" }]));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  assert.deepEqual((await records(controller, owner)).bindings, [`team:agent:${a.agentId}`, `team:agent:${b.agentId}`, "managed-1:controller"]);
  assert.equal((await controller.v1("changes", { method: "POST", session: owner, body: { change: { kind: "agent.approve", agentId: b.agentId } } })).body.outcome, "applied", "the owner confirmed that place already");
  for (const { agent } of [a, b]) await waitFor(() => agent.status().activePlugins[0]?.version === "1.1.0", { label: "the new version on both servers" });

  assert.deepEqual(refusalOf(await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner })), [409, "plugin_in_policy", ["team"]]);
});

test("a plugin with only a browser part is added like any other, off until a person turns it on", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  const directory = writePluginPackage(join(here.scratch, "theme"), { name: "@example/theme", version: "1.0.0", kiroshi: { pluginId: "example.theme", hostApi: "^1.0.0", frontend: { module: "ui.mjs" } } }, { "ui.mjs": "export default {};\n" });
  const request = requestFor(await stage(controller, owner, { kind: "local", directory }), "add-1", "everywhere", "off");
  assert.deepEqual(request.confirm, [], "it runs no code on a target");
  assert.equal((await add(controller, owner, request)).status, 201);
  const active = async () => (await controller.api("frontend/activation", { session: member })).body.plugins.map(({ pluginId, activeTargets }) => [pluginId, activeTargets.map(({ kind }) => kind)]);
  assert.deepEqual([(await records(controller, owner)).base, await active()], [[1, { "example.theme": false }], []]);
  const save = async (expectedRevision, layers) => assert.equal((await controller.api("configuration/personal", { method: "PUT", session: member, body: { expectedRevision, layers } })).status, 200);
  await save(0, [{ id: "mine", name: "Mine", plugins: { "example.theme": { enabled: true } } }]);
  assert.deepEqual(await active(), [["example.theme", ["controller"]]]);

  // When the owner turns it on for everyone later, that reaches an open window as well.
  await save(1, []);
  const window = await openEvents(controller);
  window.send({ type: "hello", apiVersion: "1.2", session: member });
  await window.next(({ type }) => type === "welcome");
  window.send({ type: "subscribe", subscriptionId: "availability", topic: "availability" });
  await window.next(({ type }) => type === "subscribed");
  assert.deepEqual(await active(), []);
  assert.equal((await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: 1, layer: { id: "base", name: "Team base", plugins: { "example.theme": { enabled: true } } } } })).status, 201);
  assert.deepEqual((await window.next(({ event }) => event?.topic === "availability"))?.event.plugins, [{ pluginId: "example.theme", targets: [{ kind: "controller" }] }]);
  window.socket.close();
  assert.deepEqual(await active(), [["example.theme", ["controller"]]]);

  // Without trust it runs nowhere, and every answer says so.
  assert.equal((await controller.api("plugins/example.theme/revoke-trust", { method: "POST", session: owner, body: {} })).status, 200);
  assert.deepEqual([(await controller.v1("assignment", { session: owner })).body.targets[0].plugins.map(({ status }) => status), (await controller.v1("availability", { session: member })).body.plugins[0].targets, await active()], [["inactive"], [], []]);
  assert.equal((await add(controller, owner, requestFor(await stage(controller, owner, { kind: "local", directory }), "add-again"))).status, 201);
  assert.deepEqual(await active(), [["example.theme", ["controller"]]]);

  // A plugin that gives up its backend stays where it is placed, and nothing of it runs there.
  assert.equal((await add(controller, owner, requestFor(await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") }), "add-2"))).status, 201);
  const bare = writePluginPackage(join(here.scratch, "bare"), { name: "@example/kiroshi-links", version: "2.0.0", kiroshi: { pluginId: PLUGIN, hostApi: "^1.0.0", frontend: { module: "ui.mjs" } } }, { "ui.mjs": "export default {};\n" });
  const without = requestFor(await stage(controller, owner, { kind: "local", directory: bare }), "add-3");
  assert.deepEqual([without.confirm, (await add(controller, owner, without)).status], [[], 201]);
  assert.deepEqual((await controller.v1("assignment", { session: owner })).body.targets[0].plugins.map(({ pluginId, version, status }) => [pluginId, version, status]), [["example.theme", "1.0.0", "active"], [PLUGIN, "2.0.0", "active"]]);
});

test("in combined mode one confirmation is enough, and a plugin that a change of roles holds is not released with another", async (t) => {
  const here = await world(t);
  let calls = 0;
  /** What the plugin answers in each place, or why it does not run there. */
  const answers = async (controller, session, pluginId) => {
    await controller.api(`plugins/${pluginId}/grants`, { method: "POST", session, body: { access: ["config.read"] } });
    const answer = async (target) => {
      const { body } = await controller.v1("calls", { method: "POST", session, body: { callId: `combined-${(calls += 1)}`, operation: `${pluginId}/v1/where`, target, input: {} } });
      return body.result?.version ?? body.error.reason;
    };
    return [await answer({ kind: "controller" }), await answer({ kind: "server", environmentId: "env-a" })];
  };
  /** Approves the Agent of a combined Controller and pairs its server. */
  const join = async (controller, session) => {
    const agent = controller.localAgent();
    const { agentId } = await waitFor(() => agent.enrollment(), { label: "the local Agent asks to join" });
    await applyOwnerChange(controller, session, { kind: "agent.approve", agentId });
    await waitFor(() => agent.status().reconciled, { label: "the local Agent is ready" });
    assert.equal((await controller.api("pairings", { method: "POST", session, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
    return { agent, target: { kind: "agent", agentId, environmentId: "env-a" } };
  };
  /** The places where a plugin waits for an owner to confirm what its code can read. */
  const held = async (controller, session) => (await controller.v1("assignment", { session })).body.targets.filter(({ plugins }) => plugins.some(({ reason }) => reason === "exposure_unconfirmed")).map(({ target }) => target.kind);
  const runsOn = (agent, pluginId) => waitFor(() => agent.status().activePlugins.some((active) => active.pluginId === pluginId), { label: `${pluginId} on the Agent` });

  // A new installation: the list names both stores for each place, and after Add the plugin answers in both.
  const fresh = await here.start({ combinedServer: SERVERS.a });
  const ana = await here.session(fresh, "owner-1", "Ana");
  const { agent } = await join(fresh, ana);
  const staged = await stage(fresh, ana, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") });
  assert.deepEqual(staged.places.map(({ exposure }) => exposure.reach.stores), [["controller", "agent"], ["controller", "agent"]]);
  assert.equal((await add(fresh, ana, requestFor(staged, "add-1"))).status, 201);
  assert.deepEqual(await held(fresh, ana), [], "no place waits for another confirmation");
  await runsOn(agent, PLUGIN);
  assert.deepEqual(await answers(fresh, ana, PLUGIN), ["1.0.0", "1.0.0"]);
  await here.stop(fresh);

  // In the other order, approving the local server lists both stores too, and the plugin runs there as well.
  const later = await here.start({ combinedServer: SERVERS.a });
  const eve = await here.session(later, "owner-1", "Eve");
  assert.equal((await add(later, eve, requestFor(await stage(later, eve, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") }), "add-1"))).status, 201);
  const approved = await join(later, eve);
  const [approval] = (await later.api("controller/history", { session: eve })).body.history;
  assert.deepEqual([approval.kind, approval.exposure.map(({ reach }) => reach.stores)], ["agent.approve", [["controller", "agent"]]]);
  await runsOn(approved.agent, PLUGIN);
  assert.deepEqual(await answers(later, eve, PLUGIN), ["1.0.0", "1.0.0"]);
  await here.stop(later);

  // An installation that becomes combined while a plugin runs on its Controller still asks about that plugin.
  const alone = await here.start();
  const owner = await here.session(alone, "owner-1", "Ana");
  assert.equal((await add(alone, owner, requestFor(await stage(alone, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") }), "add-1", [{ kind: "controller" }]))).status, 201);
  assert.deepEqual((await answers(alone, owner, PLUGIN))[0], "1.0.0");
  await here.stop(alone);
  const combined = await here.again({ ...alone, combinedServer: SERVERS.a });
  const joined = await join(combined, owner);
  assert.deepEqual((await answers(combined, owner, PLUGIN))[0], "exposure_unconfirmed");

  // The list for a second plugin does not show the first, so confirming it releases neither where the first is held.
  const second = await stage(combined, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { pluginId: "example.second" }) });
  assert.equal((await add(combined, owner, requestFor(second, "add-2"))).status, 201);
  await runsOn(joined.agent, "example.second");
  assert.deepEqual([(await answers(combined, owner, PLUGIN))[0], await answers(combined, owner, "example.second")], ["exposure_unconfirmed", ["exposure_unconfirmed", "1.0.0"]]);

  // Once the first is alone there, the list for its new version shows all of the code it releases.
  assert.equal((await combined.api("plugins/example.second", { method: "DELETE", session: owner })).status, 200);
  const upgrade = await stage(combined, owner, { kind: "local", directory: writePlugin(here.scratch, "1.1.0") });
  assert.equal((await combined.api("plugins/trust", { method: "POST", session: owner, body: { stagedId: upgrade.stagedId, confirm: upgrade.targetExposure } })).status, 201);
  assert.deepEqual((await answers(combined, owner, PLUGIN))[0], "1.1.0");
});

test("a version that an offline server cannot run is refused with that server, which runs the working one when it returns", async (t) => {
  // The Agents of this process report the platform that `reported` names, and nothing else reads it.
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  let reported = platform.value;
  Object.defineProperty(process, "platform", { configurable: true, get: () => (new Error().stack.includes("/src/agent/runtime.mjs") ? reported : platform.value) });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const a = await here.agent(controller, owner, "a");
  reported = platform.value === "darwin" ? "linux" : "darwin";
  const b = await here.agent(controller, owner, "b");
  assert.equal((await add(controller, owner, requestFor(await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") }), "add-1"))).status, 201);
  const runs = (agent, version) => waitFor(() => agent.status().activePlugins[0]?.version === version, { label: `${version} on an Agent` });
  await runs(b.agent, "1.0.0");

  const upgrade = async (requestId, places) => {
    const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "2.0.0", { os: [platform.value] }) });
    return add(controller, owner, requestFor(staged, requestId, places));
  };
  const before = await records(controller, owner);
  assert.deepEqual(refusalOf(await upgrade("add-2", "everywhere")), [409, "incompatible_upgrade", [b.agentId]], "while it is connected");
  await here.stop(b.agent);
  assert.deepEqual(refusalOf(await upgrade("add-3", "everywhere")), [409, "incompatible_upgrade", [b.agentId]], "while it is not");
  assert.deepEqual(await records(controller, owner), before);
  const back = await startAgent(b.config, { connector: here.servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  here.running.add(back);
  await runs(back, "1.0.0");

  const places = [{ kind: "controller" }, { kind: "agent", agentId: a.agentId }];
  assert.equal((await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places })).body.outcome, "applied");
  const upgraded = await upgrade("add-4", places);
  assert.equal(upgraded.status, 201, JSON.stringify(upgraded.body));
  await runs(a.agent, "2.0.0");
  await waitFor(() => back.status().activePlugins.length === 0, { label: "the plugin is withdrawn from the other server" });
  assert.deepEqual(refusalOf(await controller.v1("changes", { method: "POST", session: owner, body: { change: { kind: "plugin.pin", pluginId: PLUGIN, version: "1.0.0" } } })), [409, "incompatible_upgrade", [`${PLUGIN}@2.0.0`]]);
  assert.deepEqual((await records(controller, owner)).pins, [[PLUGIN, "2.0.0", ["config.read"]]]);
});
