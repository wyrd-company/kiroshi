// `everywhere` bindings on a running Controller: a caller of an earlier API version never meets one,
// and an Agent that begins to meet a plugin's requirements runs it by itself. Where an owner named the
// Agent, it runs only once an owner confirms the place, which outlasts a restart.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { API_VERSION_HEADER } from "@wyrd-company/kiroshi-service-contract";

import { startAgent } from "../src/agent/runtime.mjs";
import { signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const SERVER = "http://127.0.0.1:42101";
const everywhere = { kind: "binding.create", policy: "tools", selector: { kind: "everywhere" } };

test("an everywhere binding keeps to its caller's API version and runs on a server once it fits, and a named server waits for an owner", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-everywhere-"));
  const provider = await startOidcProvider();
  const servers = createFakeServers();
  servers.add(SERVER, "env-a", { label: "Server A" });
  const open = [];
  t.after(async () => {
    for (const running of open.reverse()) await running.stop().catch(() => {});
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const start = async (from = {}) => {
    const controller = await startController({ scratch, provider, connector: servers.connector, ...from });
    open.push(controller);
    return controller;
  };

  let controller = await start();
  provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
  const session = (await signIn(controller, provider)).done.body.session;
  await installLocalPlugin(
    controller,
    session,
    writePluginPackage(
      join(scratch, "pkg"),
      { name: "@example/host", version: "1.0.0", type: "module", engines: { node: ">=26" }, kiroshi: { pluginId: "example.host", hostApi: "^1.0.0", places: ["server"], backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.3", operations: [] } } },
      { "backend.mjs": "export function invoke() { return [0, {}]; }\nexport function resume(outcome) { return [0, outcome]; }\n" },
    ),
  );
  const enrolled = await enrollAndApproveAgent({ scratch, controller, ownerSession: session, serverUrl: SERVER, connector: servers.connector, name: "server-a" });

  // While both are stopped, the Controller remembers an Agent on an older Node.js.
  await enrolled.agent.stop();
  await open.pop().stop();
  const agentsFile = join(controller.state, "controller", "agents.json");
  const records = JSON.parse(readFileSync(agentsFile, "utf8"));
  records.agents[0].runtime.node = "22.0.0";
  writeFileSync(agentsFile, JSON.stringify(records));
  const again = { stateDir: controller.state, listenPort: controller.port };
  controller = await start(again);

  await applyOwnerChange(controller, session, { kind: "policy.put", policy: "tools", plugins: ["example.host"] });
  const earlier = { headers: { [API_VERSION_HEADER]: "1.1" } };
  const undefinedThere = await controller.v1("changes", { method: "POST", session, body: { change: everywhere }, ...earlier });
  assert.deepEqual([undefinedThere.status, undefinedThere.body.error.reason], [400, "malformed_request"]);
  assert.equal((await controller.v1("changes", { method: "POST", session, body: { change: everywhere } })).body.outcome, "applied", "the only server does not meet the requirement, so nothing is exposed");

  assert.deepEqual((await controller.v1("policies", { session })).body.bindings.map(({ id }) => id), ["tools:everywhere"]);
  assert.deepEqual((await controller.v1("policies", { session, ...earlier })).body.bindings, []);
  const placement = async (options = {}) => (await controller.v1("assignment", { session, ...options })).body.targets[1].plugins[0];
  assert.equal(await placement(), undefined);

  // The Agent comes back on the Node.js that runs this test, which meets it.
  let agent = await startAgent(enrolled.config, { connector: servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  open.push(agent);
  await waitFor(() => agent.status().reconciled, { label: "the Agent is back" });
  await waitFor(() => agent.status().activePlugins.length === 1, { label: "the plugin reaches the Agent by itself" });
  assert.deepEqual((await placement()).bindings, ["tools:everywhere"]);
  assert.deepEqual((await placement(earlier)).bindings, [`tools:agent:${enrolled.agentId}`]);

  // The same with the Agent named, from the start.
  await open.splice(open.indexOf(agent), 1)[0].stop();
  await applyOwnerChange(controller, session, { kind: "binding.remove", id: "tools:everywhere" });
  await open.splice(open.indexOf(controller), 1)[0].stop();
  writeFileSync(agentsFile, JSON.stringify({ ...JSON.parse(readFileSync(agentsFile, "utf8")), agents: records.agents }));
  controller = await start(again);
  assert.equal((await applyOwnerChange(controller, session, { kind: "binding.create", policy: "tools", selector: { kind: "agent", agentId: enrolled.agentId } })).body.outcome, "applied");
  agent = await startAgent(enrolled.config, { connector: servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  open.push(agent);
  await waitFor(() => agent.status().reconciled, { label: "the Agent is back again" });
  assert.equal((await placement()).reason, "exposure_unconfirmed");
  assert.deepEqual(agent.status().activePlugins, [], "the Agent never received the plugin");

  const target = { kind: "agent", agentId: enrolled.agentId, environmentId: "env-a" };
  const confirm = (version) => controller.v1("changes", { method: "POST", session, body: { change: { kind: "placement.confirm", pluginId: "example.host", version, target, reach: { kind: "account", stores: ["agent"] } } } });
  const stale = await confirm("0.9.0");
  assert.deepEqual([stale.status, stale.body.error.reason, stale.body.error.exposure.map((item) => item.version)], [409, "exposure_unconfirmed", ["1.0.0"]]);
  assert.equal((await confirm("1.0.0")).body.outcome, "applied");
  await waitFor(() => agent.status().activePlugins.length === 1, { label: "the confirmed plugin reaches the Agent" });

  await open.splice(open.indexOf(controller), 1)[0].stop();
  controller = await start(again);
  await waitFor(async () => agent.status().reconciled && (await placement())?.reason !== "agent_disconnected", { label: "the Agent reconnects" });
  assert.equal((await confirm("1.0.0")).body.outcome, "unchanged", "the confirmation outlasts a restart");
});

test("an upgrade that a target can run for the first time is confirmed there by the owner who trusts it", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-upgrade-place-"));
  const provider = await startOidcProvider();
  const controller = await startController({ scratch, provider, connector: createFakeServers().connector });
  t.after(async () => {
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
  const session = (await signIn(controller, provider)).done.body.session;
  const release = (version, node) =>
    writePluginPackage(
      join(scratch, version),
      { name: "@example/later", version, type: "module", engines: { node }, kiroshi: { pluginId: "example.later", hostApi: "^1.0.0", backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.0", operations: [] } } },
      { "backend.mjs": "export function invoke() { return [0, {}]; }\nexport function resume(outcome) { return [0, outcome]; }\n" },
    );
  const status = async () => (await controller.v1("assignment", { session })).body.targets[0].plugins[0];

  await installLocalPlugin(controller, session, release("1.0.0", ">=99"));
  await applyOwnerChange(controller, session, { kind: "policy.put", policy: "team", plugins: ["example.later"] });
  await applyOwnerChange(controller, session, { kind: "binding.create", policy: "team", selector: { kind: "controller" } });
  assert.equal((await status()).reason, "incompatible");

  const staged = await controller.api("plugins/stage", { method: "POST", session, body: { kind: "local", directory: release("1.1.0", ">=26") } });
  const trusted = await controller.api("plugins/trust", { method: "POST", session, body: { stagedId: staged.body.stagedId, confirm: staged.body.targetExposure } });
  assert.equal(trusted.status, 201);
  assert.deepEqual([(await status()).version, (await status()).status], ["1.1.0", "active"]);
});

test("records of an earlier release keep what ran, hold what no owner confirmed, and read its kept releases", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-earlier-records-"));
  const provider = await startOidcProvider();
  const servers = createFakeServers();
  servers.add(SERVER, "env-a", { label: "Server A" });
  const open = [];
  t.after(async () => {
    for (const running of open.reverse()) await running.stop().catch(() => {});
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const stop = (running) => open.splice(open.indexOf(running), 1)[0].stop();
  let controller = await startController({ scratch, provider, connector: servers.connector });
  open.push(controller);
  provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
  const session = (await signIn(controller, provider)).done.body.session;
  const release = (name, { version = "1.0.0", node = ">=20", contract = "1.0", ...manifest } = {}) =>
    writePluginPackage(
      join(scratch, `${name}-${version}`),
      { name: `@example/${name}`, version, type: "module", engines: { node }, kiroshi: { pluginId: `example.${name}`, hostApi: "^1.0.0", ...manifest, backend: { runtime: "javascript", module: "backend.mjs", backendContract: contract, operations: [] } } },
      { "backend.mjs": "export function invoke() { return [0, {}]; }\nexport function resume(outcome) { return [0, outcome]; }\n" },
    );
  const change = (next) => applyOwnerChange(controller, session, next);
  const bind = async (name, selector) => {
    await change({ kind: "policy.put", policy: name, plugins: [`example.${name}`] });
    assert.equal((await change({ kind: "binding.create", policy: name, selector })).body.outcome, "applied");
  };
  const placement = async (index) => Object.fromEntries((await controller.v1("assignment", { session })).body.targets[index].plugins.map(({ pluginId, status, reason }) => [pluginId, reason ?? status]));

  for (const packed of [release("ran"), release("later", { node: ">=26" }), release("shown"), release("unseen"), release("kept"), release("kept", { version: "2.0.0" }), release("again")]) await installLocalPlugin(controller, session, packed);
  const { agent: first, agentId, config } = await enrollAndApproveAgent({ scratch, controller, ownerSession: session, serverUrl: SERVER, connector: servers.connector, name: "server-a" });
  open.push(first);
  for (const name of ["ran", "later", "again"]) await bind(name, { kind: "agent", agentId });
  await change({ kind: "binding.remove", id: `again:agent:${agentId}` });
  await installLocalPlugin(controller, session, release("again", { version: "2.0.0", node: ">=26" }));
  await bind("again", { kind: "agent", agentId });
  for (const name of ["shown", "unseen"]) await bind(name, { kind: "controller" });
  await stop(first);
  await stop(controller);

  // The records as the last release before this one leaves them. It keeps neither which places are
  // confirmed nor where a plugin is meant to run, its Agents report backend contract 1.2, and it let
  // an owner go back to a kept version. An Agent on an older Node.js could not run `later`, so its
  // binding listed nothing to confirm, and neither did that of `unseen` on the Controller. `ran`
  // began to run on the Agent by itself, which left nothing in the history either. An owner confirmed
  // `again` 1.0.0 and withdrew it, and the Agent could not run 2.0.0 when it was bound later.
  const edit = (file, change) => {
    const records = JSON.parse(readFileSync(file, "utf8"));
    change(records);
    writeFileSync(file, JSON.stringify(records));
  };
  edit(join(controller.state, "controller", "agents.json"), (records) => {
    delete records.confirmedPlaces;
    for (const entry of records.changeHistory) if (entry.change?.policy !== "shown" && !entry.exposure.some(({ pluginId, version }) => pluginId === "example.again" && version === "1.0.0")) entry.exposure = [];
    Object.assign(records.agents[0].runtime, { node: "22.0.0", backendContracts: ["1.2"] });
  });
  edit(join(controller.state, "controller", "plugins", "plugins.json"), ({ plugins }) => {
    for (const { releases } of Object.values(plugins)) for (const { manifest } of Object.values(releases)) delete manifest.release.places;
    plugins["example.kept"].version = "1.0.0";
  });
  controller = await startController({ scratch, provider, connector: servers.connector, stateDir: controller.state, listenPort: controller.port });
  open.push(controller);
  assert.deepEqual(await placement(0), { "example.shown": "active", "example.unseen": "exposure_unconfirmed" });

  // An Agent of that release would reject a manifest with `kiroshi.places`, so the upgrade is refused.
  const staged = await controller.api("plugins/stage", { method: "POST", session, body: { kind: "local", directory: release("ran", { version: "1.1.0", contract: "1.3", places: ["server"] }) } });
  const trusted = await controller.api("plugins/trust", { method: "POST", session, body: { stagedId: staged.body.stagedId, confirm: staged.body.targetExposure } });
  assert.deepEqual([trusted.status, trusted.body.error.reason, trusted.body.error.names], [409, "incompatible_upgrade", [agentId]]);

  const agent = await startAgent(config, { connector: servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  open.push(agent);
  await waitFor(() => agent.status().reconciled && agent.status().activePlugins.length > 0, { label: "the Agent is back" });
  assert.deepEqual(agent.status().activePlugins, [{ pluginId: "example.ran", version: "1.0.0" }], "the Agent now meets all three, and runs only what it ran before, in the version that worked");
  const { "example.later": later, "example.again": again } = await placement(1);
  assert.deepEqual([later, again], ["exposure_unconfirmed", "exposure_unconfirmed"]);

  await bind("kept", { kind: "everywhere" });
  const pinned = await change({ kind: "plugin.pin", pluginId: "example.kept", version: "2.0.0" });
  assert.deepEqual([pinned.status, pinned.body.outcome], [200, "applied"], "a newer version kept by that release can be pinned");
});

test("a plugin with only a browser part is placed like any other, also on a server that could not run its code", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-browser-only-"));
  const provider = await startOidcProvider();
  const servers = createFakeServers();
  servers.add(SERVER, "env-a", { label: "Server A" });
  const open = [];
  t.after(async () => {
    for (const running of open.reverse()) await running.stop().catch(() => {});
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const start = async (from = {}) => {
    const controller = await startController({ scratch, provider, connector: servers.connector, ...from });
    open.push(controller);
    return controller;
  };
  let controller = await start();
  provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
  const session = (await signIn(controller, provider)).done.body.session;
  const release = (version) =>
    writePluginPackage(
      join(scratch, version),
      { name: "@example/theme", version, engines: { node: ">=99" }, kiroshi: { pluginId: "example.theme", hostApi: "^1.0.0", places: ["controller", "server"], frontend: { module: "ui.mjs" } } },
      { "ui.mjs": "export default {};\n" },
    );
  await installLocalPlugin(controller, session, release("1.0.0"));
  const enrolled = await enrollAndApproveAgent({ scratch, controller, ownerSession: session, serverUrl: SERVER, connector: servers.connector, name: "server-a" });
  await enrolled.agent.stop();
  await open.pop().stop();

  // As an earlier release leaves them: no release for a plugin without a backend, and an Agent of an older backend contract.
  const edit = (file, change) => {
    const path = join(controller.state, "controller", file);
    const records = JSON.parse(readFileSync(path, "utf8"));
    change(records);
    writeFileSync(path, JSON.stringify(records));
  };
  edit("agents.json", ({ agents }) => (agents[0].runtime.backendContracts = ["1.2"]));
  edit("plugins/plugins.json", ({ plugins }) => (plugins["example.theme"].releases["1.0.0"].manifest.release = null));
  controller = await start({ stateDir: controller.state, listenPort: controller.port });

  const placed = await controller.v1("changes", { method: "POST", session, body: { change: { kind: "plugin.place", pluginId: "example.theme", places: "everywhere" } } });
  assert.deepEqual([placed.status, placed.body.outcome], [200, "applied"], "it runs no code on a target, so there is nothing to confirm");
  const placements = async () => (await controller.api("plugins", { session })).body.plugins[0].assignedTargets.map(({ target, status, reason }) => [target.kind, reason ?? status]);
  assert.deepEqual(await placements(), [["controller", "active"], ["agent", "agent_disconnected"]]);

  const agent = await startAgent(enrolled.config, { connector: servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  open.push(agent);
  await waitFor(() => agent.status().reconciled, { label: "the Agent is back" });
  assert.equal((await controller.api("pairings", { method: "POST", session, body: { link: servers.link(SERVER), environmentId: "env-a" } })).status, 201);
  assert.deepEqual(await placements(), [["controller", "active"], ["agent", "active"]]);
  assert.deepEqual(agent.status().activePlugins, [], "the Agent receives no package for it");

  assert.equal((await controller.api("configuration/personal", { method: "PUT", session, body: { expectedRevision: 0, layers: [{ id: "mine", name: "Mine", plugins: { "example.theme": { enabled: true } } }] } })).status, 200);
  const active = async () => (await controller.api("frontend/activation", { session })).body.plugins.map(({ version, activeTargets }) => [version, activeTargets.map(({ kind }) => kind)]);
  assert.deepEqual(await active(), [["1.0.0", ["controller", "agent"]]]);
  await installLocalPlugin(controller, session, release("1.1.0"));
  assert.deepEqual(await active(), [["1.1.0", ["controller", "agent"]]], "a newer version replaces it where it is placed");
  await applyOwnerChange(controller, session, { kind: "plugin.place", pluginId: "example.theme", places: [{ kind: "agent", agentId: enrolled.agentId }] });
  assert.deepEqual(await active(), [["1.1.0", ["agent"]]]);
});
