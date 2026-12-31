import assert from "node:assert/strict";
import { test } from "node:test";

import { add, PLUGIN, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { applyOwnerChange, waitFor } from "./support/policy-helpers.mjs";

test("a group follows its servers, and only the owner can read settings from a previous publication", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const session = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  const { agent, agentId } = await here.agent(controller, session, "a");
  const groups = (tags) => applyOwnerChange(controller, session, { kind: "agent.tags", agentId, tags });
  await groups(["build"]);
  const staged = await stage(controller, session, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") });
  const body = requestFor(staged, "add-1", [{ kind: "agent", agentId }]);
  body.places = [{ kind: "tag", tag: "build" }];
  const result = await add(controller, session, body);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  await waitFor(() => agent.status().activePlugins[0]?.pluginId === PLUGIN, { label: "the server runs its group's plugin" });
  assert.deepEqual((await controller.api("plugins", { session })).body.servers[0].tags, ["build"]);
  assert.equal((await controller.api("plugins", { session: member })).body.servers, undefined);
  await groups([]);
  await waitFor(() => agent.status().activePlugins.length === 0, { label: "leaving the group stops the plugin" });
  const path = `controller/team-settings/${result.body.baseRevision}`;
  assert.equal((await controller.api(path, { session: member })).status, 403);
  const { before, after } = (await controller.api(path, { session })).body;
  assert.equal(before.layer.plugins[PLUGIN], undefined);
  assert.equal(after.layer.plugins[PLUGIN].enabled, true);
});
