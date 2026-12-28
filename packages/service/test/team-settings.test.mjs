// What a service owner decides for everyone, held to the plugins that are installed: requiring a
// plugin without settings, and each way of moving a pin to a version that does not accept the team
// settings.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, PLUGIN, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { installLocalPlugin } from "./support/policy-helpers.mjs";

const settings = (label) => ({ manifest: { configuration: { settings: { label } } }, backend: { backendContract: "1.4" } });

test("a plugin without settings is required for its permissions, and a pin never moves to a version that the team settings do not fit", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const local = (version, more) => writePlugin(here.scratch, version, more);
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0", { name: "@example/plain", pluginId: "example.plain", manifest: { configuration: undefined } }));
  // An earlier Kiroshi let an owner go back, so a newer version than the pinned one can be kept.
  await installLocalPlugin(controller, owner, local("1.0.0"));
  await installLocalPlugin(controller, owner, local("2.0.0", settings({ type: "string", own: true })));
  await here.stop(controller);
  const file = join(controller.state, "controller", "plugins", "plugins.json");
  const records = JSON.parse(readFileSync(file, "utf8"));
  records.plugins[PLUGIN].version = "1.0.0";
  writeFileSync(file, JSON.stringify(records));
  controller = await here.again(controller);

  const publish = async (request) => controller.api("configuration/base", { method: "POST", session: owner, body: { ...request, expectedRevision: (await controller.api("configuration", { session: owner })).body.base.latest.revision } });
  const layer = { id: "base", name: "Team base", plugins: { [PLUGIN]: { enabled: true, settings: { label: "Everyone's" } } } };
  const required = { "example.plain": { settings: [], first: true } };
  const published = await publish({ layer, required });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  assert.deepEqual(published.body.published.required, required);
  const preview = async (body) => (await controller.api("configuration/preview", { method: "POST", session: owner, body: { kind: "base", layer, ...body } })).body;
  assert.equal((await preview({ required })).valid, true);
  assert.deepEqual((await preview({ required: { "example.gone": required["example.plain"] } })).conflicts.map(({ decision, pluginId }) => [decision, pluginId]), [["required", "example.gone"]], "a preview refuses what a publish does");

  // Version 2.0.0 makes the setting each person's own, and version 3.0.0 has no such value.
  const staged = async (version, label) => stage(controller, owner, { kind: "local", directory: local(version, settings(label)) });
  const own = await staged("2.1.0", { type: "string", own: true });
  const narrower = await staged("3.0.0", { type: "string", enum: ["Mine"] });
  const post = (path, body) => controller.api(path, { method: "POST", session: owner, body });
  for (const [route, answer] of [
    ["trusting it under Advanced", await post("plugins/trust", { stagedId: own.stagedId })],
    ["trusting one that refuses the value", await post("plugins/trust", { stagedId: narrower.stagedId })],
    ["pinning a kept one", await post("plugins/pin", { pluginId: PLUGIN, version: "2.0.0" })],
    ["pinning it with a change", await controller.v1("changes", { method: "POST", session: owner, body: { change: { kind: "plugin.pin", pluginId: PLUGIN, version: "2.0.0" } } })],
    ["adding it", await add(controller, owner, requestFor(own, "add-1"))],
  ]) {
    assert.deepEqual([answer.status, answer.body.error?.reason], [409, "incompatible_upgrade"], `${route}: ${JSON.stringify(answer.body)}`);
    assert.match(answer.body.error.message, /label/u, route);
  }
  const { version } = (await controller.api("plugins", { session: owner })).body.plugins.find(({ pluginId }) => pluginId === PLUGIN);
  assert.equal(version, "1.0.0");
  assert.equal((await publish({ layer })).status, 201, "the same team settings are still published");
  // Once the team sets no value for it, the version is pinned.
  assert.equal((await publish({ layer: { ...layer, plugins: { [PLUGIN]: { enabled: true } } } })).status, 201);
  assert.equal((await post("plugins/trust", { stagedId: own.stagedId })).status, 201);
});
