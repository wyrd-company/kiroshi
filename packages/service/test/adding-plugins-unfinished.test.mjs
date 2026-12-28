// What an owner changes after a save failed while adding a plugin, and before the request is sent again.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, PLUGIN, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { installLocalPlugin, waitFor } from "./support/policy-helpers.mjs";
import { stopWritesAfter } from "./support/stopped-writes.mjs";

test("an unfinished Add is completed before another change, which is kept", async (t) => {
  const here = await world(t);
  const local = (version) => ({ kind: "local", directory: writePlugin(here.scratch, version) });

  /** The plugin, the assignment's revision and what an owner confirmed for it. None of these reads a person's settings, because that can save them. */
  const read = async (controller, session) => {
    const [plugins, history] = await Promise.all([controller.api("plugins", { session }), controller.api("controller/history", { session })]);
    return {
      plugins: plugins.body.plugins.map(({ version, retainedVersions, trust, userGrants, assignedTargets }) => ({ version, retainedVersions, trusted: trust.revokedAt === null, userGrants, places: assignedTargets.flatMap(({ bindings }) => bindings) })),
      revision: history.body.revision,
      confirmed: history.body.history[0]?.exposure.map(({ version }) => version) ?? [],
    };
  };
  const base = async (controller, session) => (await controller.api("configuration", { session })).body.base.latest;

  /**
   * Each case fails one save of an Add, and has another change ready to send. `expect` is where the
   * result differs from what a complete Add leaves: version 1.0.0 trusted and placed everywhere, on for everyone, with its permission.
   */
  const cases = {
    "a team base is published": {
      fails: "configuration.json",
      async prepare(controller, session) {
        return async () => {
          // The page reads the latest revision again when it was refused for an older one.
          const send = async (expectedRevision, { layer }) => controller.api("configuration/base", { method: "POST", session, body: { expectedRevision, layer: { ...layer, plugins: { ...layer.plugins, "example.other": { enabled: true } } } } });
          const first = await send(0, { layer: { id: "base", name: "Team base", plugins: {} } });
          if (first.status !== 409) return first;
          const latest = await base(controller, session);
          return send(latest.revision, latest);
        };
      },
      expect: { base: [PLUGIN, "example.other"] },
    },
    "a policy is changed": {
      fails: "agents.json",
      prepare: async (controller, session) => () => controller.v1("changes", { method: "POST", session, body: { change: { kind: "policy.put", policy: "other", plugins: [] } } }),
      expect: { policies: ["managed-1", "other"], revision: 2, confirmed: [] },
    },
    "a newer version is trusted": {
      fails: "configuration.json",
      async prepare(controller, session) {
        const { stagedId } = await stage(controller, session, local("2.0.0"));
        return async () => {
          const send = (confirm) => controller.api("plugins/trust", { method: "POST", session, body: { stagedId, confirm } });
          const first = await send([]);
          return first.body.error?.exposure ? send(first.body.error.exposure) : first;
        };
      },
      expect: { plugin: { version: "2.0.0", retainedVersions: ["1.0.0", "2.0.0"] }, revision: 2, confirmed: ["2.0.0"] },
    },
    "a kept version is pinned": {
      fails: "configuration.json",
      // An earlier Kiroshi let an owner go back, so a newer version than the pinned one can be kept.
      async before(controller, session) {
        await installLocalPlugin(controller, session, local("0.9.0").directory);
        await installLocalPlugin(controller, session, local("2.0.0").directory);
        return (records) => (records.plugins[PLUGIN].version = "0.9.0");
      },
      async prepare(controller, session) {
        return async () => {
          const send = (confirm) => controller.api("plugins/pin", { method: "POST", session, body: { pluginId: PLUGIN, version: "2.0.0", ...(confirm && { confirm }) } });
          const first = await send();
          return first.body.error?.exposure ? send(first.body.error.exposure) : first;
        };
      },
      expect: { plugin: { version: "2.0.0", retainedVersions: ["0.9.0", "1.0.0", "2.0.0"] }, revision: 2, confirmed: ["2.0.0"] },
    },
    "trust is revoked": {
      fails: "configuration.json",
      prepare: async (controller, session) => () => controller.api(`plugins/${PLUGIN}/revoke-trust`, { method: "POST", session, body: {} }),
      expect: { plugin: { trusted: false }, revision: 2, confirmed: [] },
    },
    "a permission is revoked": {
      fails: "configuration.json",
      prepare: async (controller, session) => () => controller.api(`plugins/${PLUGIN}/grants`, { method: "DELETE", session, body: {} }),
      expect: { plugin: { userGrants: [] } },
    },
  };

  /** A Controller whose Add of version 1.0.0 failed at one save, and what to send next. `meanwhile` runs before the disk takes saves again. */
  const failed = async ({ fails, before, prepare }, meanwhile = async () => {}) => {
    let controller = await here.start();
    const session = await here.session(controller, "owner-1", "Ana");
    if (before) {
      const edit = await before(controller, session);
      await here.stop(controller);
      const file = join(controller.state, "controller", "plugins", "plugins.json");
      const records = JSON.parse(readFileSync(file, "utf8"));
      edit(records);
      writeFileSync(file, JSON.stringify(records));
      controller = await here.again(controller);
    }
    const request = requestFor(await stage(controller, session, local("1.0.0")), "add-1");
    const change = await prepare(controller, session);
    const writes = stopWritesAfter(Infinity, { before: fails });
    try {
      assert.equal((await add(controller, session, request)).status, 500);
      assert.equal(writes.stopped(), fails);
      await meanwhile({ controller, session, change });
    } finally {
      writes.restore();
    }
    return { controller, session, request, change };
  };

  for (const [name, { expect, ...setup }] of Object.entries(cases)) {
    await t.test(name, async () => {
      let { controller, session, request, change } = await failed(setup);
      const changed = await change();
      assert.ok([200, 201].includes(changed.status), JSON.stringify(changed.body));
      const repeated = await add(controller, session, request);
      await here.stop(controller);
      controller = await here.again(controller);
      const complete = {
        plugins: [{ version: "1.0.0", retainedVersions: ["1.0.0"], trusted: true, userGrants: ["config.read"], places: ["managed-1:everywhere"], ...expect.plugin }],
        revision: expect.revision ?? 1,
        confirmed: expect.confirmed ?? ["1.0.0"],
      };
      assert.deepEqual(await read(controller, session), complete, "what is left after Add was sent again and the Controller started again");
      const { layer } = await base(controller, session);
      assert.deepEqual(Object.keys(layer.plugins).filter((pluginId) => layer.plugins[pluginId].enabled).sort(), expect.base ?? [PLUGIN], "the team base after that");
      assert.deepEqual((await controller.v1("policies", { session })).body.policies.map((policy) => policy.name), expect.policies ?? ["managed-1"], "the policies after that");
      assert.deepEqual([repeated.status, repeated.body.requestId, repeated.body.version], [201, "add-1", "1.0.0"], "the answer to Add when it was sent again");
      await here.stop(controller);
    });

    await t.test(`${name} while the disk is still full`, async () => {
      const { controller } = await failed(setup, async ({ controller: running, session, change }) => {
        const left = await read(running, session);
        assert.equal((await change()).status, 500);
        assert.deepEqual(await read(running, session), left, "a change that cannot be saved changes nothing");
      });
      await here.stop(controller);
    });
  }
});

test("a removal that failed half way while another plugin was being added is completed first", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const session = await here.session(controller, "owner-1", "Ana");
  const send = async (directory, requestId, use) => add(controller, session, requestFor(await stage(controller, session, { kind: "local", directory }), requestId, "everywhere", use));
  assert.equal((await send(writePlugin(here.scratch, "1.0.0"), "add-1", "required")).status, 201);

  // The Controller loads the other plugin's code until the test lets it go on.
  const [loading, loaded] = ["loading", "loaded"].map((name) => join(here.scratch, name));
  const load = `import { existsSync, writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(loading)}, "");\nwhile (!existsSync(${JSON.stringify(loaded)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);`;
  const other = await stage(controller, session, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { name: "@example/other", pluginId: "example.other", load }) });
  const adding = add(controller, session, requestFor(other, "add-2"));
  await waitFor(() => existsSync(loading), { label: "the Controller loads the other plugin" });
  const writes = stopWritesAfter(Infinity, { before: "plugins.json" });
  try {
    assert.equal((await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session })).status, 500);
    assert.equal(writes.stopped(), "plugins.json");
  } finally {
    writes.restore();
  }
  writeFileSync(loaded, "");
  // What the owner read before the removal is out of date.
  const late = await adding;
  assert.deepEqual([late.status, late.body.error?.reason], [409, "revision_conflict"], JSON.stringify(late.body));
  const left = async () => (await controller.api("plugins", { session })).body.plugins.map(({ pluginId }) => pluginId);
  assert.deepEqual(await left(), []);
  assert.equal((await send(writePlugin(here.scratch, "1.0.0", { name: "@example/other", pluginId: "example.other" }), "add-3")).status, 201);
  assert.deepEqual(await left(), ["example.other"]);
});
