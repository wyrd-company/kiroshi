// A Controller that stops in the middle of adding, updating or removing a plugin, before each of its writes in turn.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, PLUGIN, records, requestFor, stage, update, updateFor, world, writePlugin } from "./support/adding.mjs";
import { stopWritesAfter } from "./support/stopped-writes.mjs";

test("a Controller stopped in the middle of adding, updating or removing a plugin starts with all of it or none of it", async (t) => {
  const here = await world(t);
  const first = await here.start();
  const owner = await here.session(first, "owner-1", "Ana");
  const configuration = { settings: { label: { type: "string" }, name: { type: "string", own: true } }, ownerSettings: { project: { type: "string" } } };
  const directory = writePlugin(here.scratch, "1.0.0", { manifest: { configuration }, backend: { backendContract: "1.4" } });
  const before = await records(first, owner);
  await here.stop(first);
  const empty = join(here.scratch, "empty");
  cpSync(first.state, empty, { recursive: true });

  /** Runs one request on a copy of a store, stopped before each of its writes in turn, and reads what the next start finds. */
  const atEveryStop = async (template, prepare, read = records) => {
    const outcomes = [];
    for (let count = 0; ; count += 1) {
      const state = mkdtempSync(join(here.scratch, "run-"));
      const controller = await here.again({ state, port: first.port, from: template });
      const send = await prepare(controller);
      const writes = stopWritesAfter(count, { removed: ["adding.json"] });
      let answer;
      try {
        answer = await send(controller);
        await here.stop(controller).catch(() => {});
      } finally {
        writes.restore();
      }
      const next = await here.again(controller);
      outcomes.push({ stopped: writes.stopped(), passed: writes.passed, status: answer.status, records: await read(next, owner), repeated: await send(next), once: await read(next, owner) });
      await here.stop(next);
      if (writes.stopped() === null) return { outcomes, state };
    }
  };

  const { outcomes: adding, state: added } = await atEveryStop(empty, async (controller) => {
    const request = requestFor(await stage(controller, owner, { kind: "local", directory }), "add-1");
    return (running) => add(running, owner, request);
  });
  const complete = { pins: [[PLUGIN, "1.0.0", ["config.read"]]], bindings: ["managed-1:everywhere"], revision: before.revision + 1, base: [1, { [PLUGIN]: true }], added: 1 };
  const result = { requestId: "add-1", pluginId: PLUGIN, version: "1.0.0", revision: before.revision + 1, baseRevision: 1 };
  for (const { stopped, passed, status, ...outcome } of adding) {
    const recorded = passed.includes("adding.json");
    assert.equal(status, stopped === null ? 201 : 500, stopped);
    assert.deepEqual(outcome.records, recorded ? complete : before, `stopped before ${stopped}`);
    if (recorded) assert.deepEqual([outcome.repeated.status, outcome.repeated.body, outcome.once], [201, result, complete], `repeated after a stop before ${stopped}`);
    else assert.deepEqual([outcome.repeated.body.error.reason, outcome.once], ["unknown_version", before], `repeated after a stop before ${stopped}`);
  }
  assert.deepEqual(["plugins.json", "grants.json", "configuration.json", "agents.json", "removal of adding.json"].filter((write) => !adding.some(({ stopped }) => stopped === write)), [], "it was stopped before each part");

  // A full disk fails one save, and the same request completes the change without a restart, on the disk as well.
  const pinned = async (controller) => (await controller.api("plugins", { session: owner })).body.plugins.map(({ version, userGrants }) => [version, userGrants]);
  const saved = { "plugins.json": [], "grants.json": [["1.0.0", []]], "configuration.json": [["1.0.0", ["config.read"]]], "agents.json": [["1.0.0", ["config.read"]]] };
  for (const file of Object.keys(saved)) {
    const controller = await here.again({ state: join(here.scratch, `failing-${file}`), port: first.port, from: empty });
    const request = requestFor(await stage(controller, owner, { kind: "local", directory }), "add-1");
    const writes = stopWritesAfter(adding.findIndex(({ stopped }) => stopped === file));
    try {
      assert.equal((await add(controller, owner, request)).status, 500);
      assert.equal(writes.stopped(), file);
    } finally {
      writes.restore();
    }
    assert.deepEqual(await pinned(controller), saved[file], `memory is as the disk after ${file} was not saved`);
    // No settings are read before the restart, because reading a person's settings can save them.
    assert.deepEqual((await add(controller, owner, request)).body, result, `retried after ${file} was not saved`);
    await here.stop(controller);
    const next = await here.again(controller);
    assert.deepEqual([await records(next, owner), (await add(next, owner, request)).body], [complete, result], `started again after ${file} was not saved at first`);
    await here.stop(next);
  }

  // An Add that Kiroshi 0.4.0 recorded names no permissions, and is completed with each required one.
  const interrupted = await here.again({ state: join(here.scratch, "interrupted"), port: first.port, from: empty });
  const earlier = requestFor(await stage(interrupted, owner, { kind: "local", directory }), "add-1");
  const writes = stopWritesAfter(adding.findIndex(({ stopped }) => stopped === "plugins.json"));
  assert.equal((await add(interrupted, owner, earlier)).status, 500);
  await here.stop(interrupted).catch(() => {});
  writes.restore();
  const file = join(interrupted.state, "controller", "adding.json");
  const { grants, ...recorded } = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(grants, ["config.read"]);
  writeFileSync(file, JSON.stringify(recorded));
  const upgraded = await here.again(interrupted);
  assert.deepEqual(await records(upgraded, owner), complete);
  await here.stop(upgraded);

  // An update that also corrects the team settings and approves what the new version asks for.
  const newer = writePlugin(here.scratch, "1.1.0", { manifest: { access: { required: ["config.read", "state.read"] } } });
  const base = { layer: { id: "base", name: "Team base", plugins: { [PLUGIN]: { enabled: true, settings: { label: "Ours" } } } } };
  const { outcomes: updating } = await atEveryStop(added, async (controller) => {
    const request = updateFor(await stage(controller, owner, { kind: "local", directory: newer }), "update-1", { base });
    return (running) => update(running, owner, request);
  });
  const updated = { ...complete, pins: [[PLUGIN, "1.1.0", ["config.read", "state.read"]]], revision: complete.revision + 1, base: [2, { [PLUGIN]: true }] };
  for (const { stopped, passed, status, ...outcome } of updating) {
    const recorded = passed.includes("adding.json");
    assert.deepEqual([status, outcome.records], [stopped === null ? 200 : 500, recorded ? updated : complete], `updating stopped before ${stopped}`);
    assert.deepEqual([outcome.repeated.status, outcome.once], recorded ? [200, updated] : [409, complete], `updated again after a stop before ${stopped}`);
  }
  assert.deepEqual(["plugins.json", "grants.json", "configuration.json", "agents.json", "removal of adding.json"].filter((write) => !updating.some(({ stopped }) => stopped === write)), [], "the update was stopped before each part");

  // The plugin that is removed is required, and has a lock and an owner's value.
  const decided = { required: { [PLUGIN]: { settings: ["name"], first: true } }, locked: { [PLUGIN]: ["label"] }, owner: { [PLUGIN]: { project: "KIR" } } };
  const controller = await here.again({ state: join(here.scratch, "required"), port: first.port, from: added });
  const { layer } = (await controller.api("configuration", { session: owner })).body.base.latest;
  assert.equal((await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: 1, layer, ...decided } })).status, 201);
  await here.stop(controller);
  const remove = (running) => running.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner });
  const read = async (running) => {
    const { pins, bindings, revision } = await records(running, owner);
    const { history } = (await running.api("controller/history", { session: owner })).body;
    const { required, locked, owner: values } = (await running.api("configuration", { session: owner })).body.base.latest;
    return { pins, bindings, revision, removals: history.filter(({ kind }) => kind === "plugin.remove").length, decided: { required, locked, owner: values } };
  };
  const [everything, nothing] = [{ pins: complete.pins, bindings: complete.bindings, revision: complete.revision, removals: 0, decided }, { pins: [], bindings: [], revision: complete.revision + 1, removals: 1, decided: { required: {}, locked: {}, owner: {} } }];
  const { outcomes: removing } = await atEveryStop(controller.state, async () => remove, read);
  for (const { stopped, passed, status, records: left, once } of removing) {
    assert.equal(status, stopped === null ? 200 : 500, stopped);
    assert.deepEqual(left, passed.includes("adding.json") ? nothing : everything, `stopped before ${stopped}`);
    assert.deepEqual(once, nothing, `removed again after a stop before ${stopped}`);
  }
  const parts = ["agents.json", "configuration.json", "plugins.json"];
  assert.deepEqual(removing.map(({ stopped }) => stopped), ["adding.json", ...parts, "jobs.json", "removal of adding.json", null], "it was stopped before each part");

  // After a full disk failed one save, the next change completes the removal without a restart.
  for (const file of parts) {
    const failing = await here.again({ state: join(here.scratch, `removing-${file}`), port: first.port, from: controller.state });
    const writes = stopWritesAfter(Infinity, { before: file });
    try {
      assert.equal((await remove(failing)).status, 500);
      assert.equal(writes.stopped(), file);
    } finally {
      writes.restore();
    }
    assert.deepEqual(await pinned(failing), [["1.0.0", ["config.read"]]], `memory is as the disk after ${file} was not saved`);
    assert.equal((await remove(failing)).body.error.reason, "unknown_plugin", "it is gone by the time the request is read again");
    assert.deepEqual(await read(failing), nothing);
    await here.stop(failing);
    const next = await here.again(failing);
    assert.deepEqual(await read(next), nothing, `started again after ${file} was not saved at first`);
    await here.stop(next);
  }
});
