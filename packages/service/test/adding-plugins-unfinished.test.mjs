// A save that fails in the middle of adding, updating or removing a plugin: the request answers with an error, and
// what ran before runs on without a restart, whatever changes next and whether the disk recovers.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, OPERATION, PLUGIN, requestFor, SERVERS, stage, update, updateFor, world, writePlugin } from "./support/adding.mjs";
import { applyOwnerChange, waitFor } from "./support/policy-helpers.mjs";
import { stopWritesAfter } from "./support/stopped-writes.mjs";

const FILES = ["plugins.json", "grants.json", "configuration.json", "agents.json"];

test("a save that fails while a plugin is added, updated or removed changes nothing, and what ran before runs on without a restart", async (t) => {
  const here = await world(t);
  const local = (version, more) => ({ kind: "local", directory: writePlugin(here.scratch, version, more) });
  const newer = { manifest: { access: { required: ["config.read", "state.read"] } } };
  let calls = 0;

  /** Everything the change would touch, as an owner reads it, and what the plugin answers on the Controller and on the server. */
  const read = async (controller, session) => {
    const [plugins, configuration, policies, history] = await Promise.all([controller.api("plugins", { session }), controller.api("configuration", { session }), controller.v1("policies", { session }), controller.api("controller/history", { session })]);
    const answer = async (target) => {
      const { body } = await controller.v1("calls", { method: "POST", session, body: { callId: `call-${(calls += 1)}`, operation: OPERATION, target, input: {} } });
      return body.result?.version ?? body.error.reason ?? body.error.code;
    };
    const { layer, revision, required } = configuration.body.base.latest;
    return {
      plugins: plugins.body.plugins.map(({ version, retainedVersions, trust, userGrants, assignedTargets }) => ({ version, retainedVersions, trusted: trust.revokedAt === null, userGrants, places: assignedTargets.map(({ status, bindings }) => [status, ...bindings]) })),
      team: [revision, layer.plugins, required ?? {}],
      placement: [history.body.revision, history.body.history.map(({ kind }) => kind), policies.body.bindings.map(({ id }) => id)],
      answers: [await answer({ kind: "controller" }), await answer({ kind: "server", environmentId: "env-a" })],
    };
  };

  /** The request that fails, for a Controller where version 1.0.0 runs and for one without the plugin. */
  const requests = {
    update: async (controller, session) => {
      const body = updateFor(await stage(controller, session, local("1.1.0", newer)), "change-1", { base: { layer: { id: "base", name: "Team base", plugins: { [PLUGIN]: { enabled: true, settings: { label: "Ours" } } } } } });
      return () => update(controller, session, body);
    },
    add: async (controller, session) => {
      const body = requestFor(await stage(controller, session, local("1.1.0", newer)), "change-1");
      return () => add(controller, session, body);
    },
    remove: async (controller, session) => () => controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session }),
  };

  for (const [kind, prepare] of Object.entries(requests)) {
    let controller = await here.start();
    const session = await here.session(controller, "owner-1", "Ana");
    const { agent } = await here.agent(controller, session, "a");
    assert.equal((await controller.api("pairings", { method: "POST", session, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
    if (kind !== "add") {
      // A plugin that is required has something in the team settings that goes with it.
      assert.equal((await add(controller, session, requestFor(await stage(controller, session, local("1.0.0")), "add-1", "everywhere", "required"))).status, 201);
      await waitFor(() => agent.status().activePlugins[0]?.version === "1.0.0", { label: "the plugin on the server" });
    }
    const before = await read(controller, session);
    if (kind !== "add") assert.deepEqual(before.answers, ["1.0.0", "1.0.0"]);

    for (const file of FILES.filter((name) => kind !== "remove" || name !== "grants.json")) {
      for (const recovers of [true, false]) {
        const label = `${kind}, ${file} is not saved, and the disk ${recovers ? "takes the next one" : "takes nothing more"}`;
        const send = await prepare(controller, session);
        const writes = stopWritesAfter(Infinity, { before: file, once: recovers });
        try {
          assert.equal((await send()).status, 500, label);
          assert.equal(writes.stopped(), file, label);
        } finally {
          writes.restore();
        }
        if (recovers) assert.equal(existsSync(join(controller.state, "controller", "adding.json")), false, `${label}: the files are put back at once`);
        assert.deepEqual(await read(controller, session), before, label);
      }
    }

    // What an owner changes next holds, although the last failure left files behind, and a restart finds both.
    await applyOwnerChange(controller, session, { kind: "policy.put", policy: "other", plugins: [] });
    const { layer, revision } = (await controller.api("configuration", { session })).body.base.latest;
    assert.equal((await controller.api("configuration/base", { method: "POST", session, body: { expectedRevision: revision, layer: { ...layer, plugins: { ...layer.plugins, "example.other": { enabled: true } } } } })).status, 201);
    const changed = await read(controller, session);
    assert.deepEqual([changed.plugins, changed.answers], [before.plugins, before.answers]);
    await here.stop(controller);
    controller = await here.again(controller);
    await waitFor(() => agent.status().reconciled, { label: "the server is back" });
    await waitFor(async () => (await read(controller, session)).answers.join() === before.answers.join(), { label: "the plugin answers as before the restart" });
    assert.deepEqual(await read(controller, session), changed, `${kind}: after a restart`);

    // The same change is made once the disk takes it.
    const done = await (await prepare(controller, session))();
    assert.ok([200, 201].includes(done.status), JSON.stringify(done.body));
    if (kind === "remove") {
      await waitFor(() => agent.status().activePlugins.length === 0, { label: "the plugin leaves the server" });
      const { plugins, team } = await read(controller, session);
      assert.deepEqual([plugins, team[2]], [[], {}]);
      continue;
    }
    await waitFor(() => agent.status().activePlugins[0]?.version === "1.1.0", { label: "the new version on the server" });
    const after = await read(controller, session);
    assert.deepEqual([after.plugins[0].version, after.plugins[0].userGrants, after.answers], ["1.1.0", ["config.read", "state.read"], ["1.1.0", "1.1.0"]]);
    await here.stop(agent);
    await here.stop(controller);
  }
});

test("a removal that failed while another plugin was being added leaves both", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const session = await here.session(controller, "owner-1", "Ana");
  assert.equal((await add(controller, session, requestFor(await stage(controller, session, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") }), "add-1", "everywhere", "required"))).status, 201);

  // The Controller loads the other plugin's code until the test lets it go on.
  const [loading, loaded] = ["loading", "loaded"].map((name) => join(here.scratch, name));
  const load = `import { existsSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(loading)}, "");\nwhile (!existsSync(${JSON.stringify(loaded)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`;
  const other = await stage(controller, session, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { name: "@example/other", pluginId: "example.other", load }) });
  const adding = add(controller, session, requestFor(other, "add-2"));
  await waitFor(() => existsSync(loading), { label: "the Controller loads the other plugin" });
  // The disk takes the plugin away and nothing after that, so the removal leaves a file behind.
  const writes = stopWritesAfter(Infinity, { before: "agents.json" });
  try {
    assert.equal((await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session })).status, 500);
    assert.equal(writes.stopped(), "agents.json");
  } finally {
    writes.restore();
  }
  writeFileSync(loaded, "");
  assert.equal((await adding).status, 201);
  const installed = async () => [(await controller.api("plugins", { session })).body.plugins.map(({ pluginId }) => pluginId), Object.keys((await controller.api("configuration", { session })).body.base.latest.required)];
  assert.deepEqual(await installed(), [[PLUGIN, "example.other"], [PLUGIN]]);
  await here.stop(controller);
  controller = await here.again(controller);
  assert.deepEqual(await installed(), [[PLUGIN, "example.other"], [PLUGIN]]);
});
