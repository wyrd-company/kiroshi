import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEdit, NO_EDIT } from "../../derivation/web/kiroshi/personal-layers.ts";
import { world, writePlugin, READS_SETTINGS, stage, requestFor, add, PLUGIN, OPERATION } from "../../packages/service/test/support/adding.mjs";

test("what Settings shows and what the plugin reads agree across three personal layers", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const session = await here.session(controller, "member-1", "Ben");
  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { code: READS_SETTINGS }) });
  assert.equal((await add(controller, owner, requestFor(staged, "add-links"))).status, 201);
  const read = async () => (await controller.api("configuration", { session })).body;
  const { layer, revision } = (await read()).base.latest;
  layer.plugins[PLUGIN].settings = { label: "Team" };
  assert.equal((await controller.api("configuration/base", { session: owner, method: "POST", body: { layer, expectedRevision: revision } })).status, 201);
  async function check(layers, expected) {
    const saved = await controller.api("configuration/personal", {
      session,
      method: "PUT",
      body: { layers, expectedRevision: (await read()).personal.revision },
    });
    assert.ok(saved.status < 300, JSON.stringify(saved.body));
    const { personal, effective } = await read();
    const result = await controller.v1("calls", {
      session,
      method: "POST",
      body: { callId: "read-" + personal.revision, operation: OPERATION, target: { kind: "controller" }, input: {} },
    });
    const shown = effective.plugins[PLUGIN].settings.label;
    const applied = result.body.result?.settings.label;
    console.log(JSON.stringify({ layers: personal.layers.map((l) => l.plugins[PLUGIN]?.settings?.label ?? null), shown, applied }));
    assert.deepEqual([shown, applied], [expected, expected], JSON.stringify(result.body));
    assert.deepEqual(
      personal.layers.map((l) => l.id),
      ["a", "b", "c"],
    );
    return personal.layers;
  }
  const edit = (layers, change) => applyEdit(layers, PLUGIN, { ...NO_EDIT, ...change }, { inherited: true, effective: true });
  let layers = await check(
    ["a", "b", "c"].map((id) => ({ id, name: id, plugins: id === "b" ? {} : { [PLUGIN]: { enabled: true, settings: { label: id } } } })),
    "c",
  );
  layers = await check(edit(layers, { settings: { label: "Edited" } }), "Edited");
  layers = await check(edit(layers, { resets: ["label"] }), "Team");
  assert.ok(layers.every((layer) => layer.plugins[PLUGIN]?.settings?.label === undefined));
});
