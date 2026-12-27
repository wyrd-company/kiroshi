// `everywhere` bindings on a running Controller: a caller of an earlier API version never meets one,
// and an Agent that begins to meet a plugin's requirements by itself runs it only once an owner
// confirms the place, which outlasts a restart.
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

test("an everywhere binding keeps to its caller's API version and starts nothing on a place no owner confirmed", async (t) => {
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
      { name: "@example/host", version: "1.0.0", type: "module", engines: { node: ">=26" }, kiroshi: { pluginId: "example.host", hostApi: "^1.0.0", places: ["server"], backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.0", operations: [] } } },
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
  const agent = await startAgent(enrolled.config, { connector: servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  open.push(agent);
  await waitFor(() => agent.status().reconciled, { label: "the Agent is back" });
  assert.deepEqual([(await placement()).reason, (await placement()).bindings], ["exposure_unconfirmed", ["tools:everywhere"]]);
  assert.deepEqual((await placement(earlier)).bindings, [`tools:agent:${enrolled.agentId}`]);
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
