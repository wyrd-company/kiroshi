// What Kiroshi 0.6 stored for a plugin still says where the plugin runs. The rehearsal in
// scripts/upgrade-rehearsal takes the released versions through the whole update.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, OPERATION, PLUGIN, requestFor, stage, world, writePlugin } from "./support/adding.mjs";

test("a 0.6 plugin with a tool beside the server still runs on the servers after the update", async (t) => {
  const here = await world(t);
  const first = await here.start();
  const owner = await here.session(first, "owner-1", "Ana");
  await here.agent(first, owner, "a");
  const tool = { name: "where", target: "thread-server" };
  const operation = { name: OPERATION, input: { type: "object" }, result: { type: "object" }, access: ["config.read"], thread: "none", tool };
  const directory = writePlugin(here.scratch, "1.0.0", { manifest: { places: undefined }, backend: { operations: [operation] } });
  assert.equal((await add(first, owner, requestFor(await stage(first, owner, { kind: "local", directory }), "add-1"))).status, 201);
  await here.stop(first);

  const file = join(first.state, "controller", "plugins", "plugins.json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  const { manifest } = stored.plugins[PLUGIN].releases["1.0.0"];
  manifest.access = { required: manifest.uses, optional: [] };
  manifest.backend.operations[0].tool = tool;
  for (const added of ["uses", "places"]) delete manifest[added];
  writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });

  const updated = await here.again(first);
  const [{ placeKinds, assignedTargets }] = (await updated.api("plugins", { session: owner })).body.plugins;
  assert.deepEqual([placeKinds, assignedTargets.map(({ target }) => target.kind).sort()], [["controller", "server"], ["agent", "controller"]]);
});
