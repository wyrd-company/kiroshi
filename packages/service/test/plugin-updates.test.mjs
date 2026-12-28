// A newer version of an installed plugin on a running Controller: what every way of moving to it keeps
// true of the places where the plugin runs.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createPolicyUi } from "../src/extensions/ui/policy-ui.js";
import { add, PLUGIN, records, refusalOf, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { fakeDocument, FakeElement } from "./support/fake-dom.mjs";
import { applyOwnerChange, installLocalPlugin } from "./support/policy-helpers.mjs";

/** The Controller again, with a plugin at an older version that it still keeps, as an earlier Kiroshi let an owner go back. */
async function wentBack(here, controller, version) {
  await here.stop(controller);
  const file = join(controller.state, "controller", "plugins", "plugins.json");
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept.plugins[PLUGIN].version = version;
  writeFileSync(file, JSON.stringify(kept));
  return here.again(controller);
}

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
