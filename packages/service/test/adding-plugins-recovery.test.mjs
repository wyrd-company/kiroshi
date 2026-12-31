// A Controller that stops in the middle of adding, updating or removing a plugin, before each of its writes in turn.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  /** Whether every part was written before it stopped. The placement is the last one. */
  const isDone = ({ passed }) => passed.includes("adding.json") && passed.includes("agents.json", passed.indexOf("adding.json"));
  for (const outcome of adding) {
    const label = `stopped before ${outcome.stopped}`;
    assert.deepEqual([outcome.status, outcome.records], isDone(outcome) ? [201, complete] : [500, before], label);
    if (isDone(outcome)) assert.deepEqual([outcome.repeated.status, outcome.repeated.body, outcome.once], [201, result, complete], `repeated, ${label}`);
    else assert.deepEqual([outcome.repeated.body.error.reason, outcome.once], ["unknown_version", before], `repeated, ${label}`);
  }
  const PARTS = ["plugins.json", "configuration.json", "agents.json", "removal of adding.json"];
  assert.deepEqual(PARTS.filter((write) => !adding.some(({ stopped }) => stopped === write)), [], "it was stopped before each part");

  // Kiroshi 0.4.0 recorded the change itself and finished it when it started. Its record is still finished, from the parts it had written.
  const earlier = await here.again({ state: join(here.scratch, "earlier"), port: first.port, from: added });
  await here.stop(earlier);
  const folder = join(earlier.state, "controller");
  const stored = (name) => JSON.parse(readFileSync(join(folder, name), "utf8"));
  const [{ changeHistory, policies, bindings, confirmedPlaces, confirmedReach }, plugin, { baseHistory }] = [stored("agents.json"), stored(join("plugins", "plugins.json")).plugins[PLUGIN], stored("configuration.json")];
  for (const name of ["agents.json", "configuration.json"]) rmSync(join(folder, name));
  const { manifest } = plugin.releases[plugin.version];
  manifest.access = { required: manifest.uses, optional: [] };
  delete manifest.uses;
  manifest.backend.operations[0].tool = { name: "where", target: "controller" };
  writeFileSync(join(folder, "adding.json"), JSON.stringify({ plugin, base: baseHistory.at(-1), placement: { policies, bindings, confirmedPlaces, confirmedReach, entry: changeHistory.at(-1) } }), { mode: 0o600 });
  const upgraded = await here.again(earlier);
  assert.deepEqual(await records(upgraded, owner), complete);
  const { operations } = (await upgraded.v1("operations", { session: owner })).body;
  assert.equal(operations.length, 1);
  assert.equal(Object.hasOwn(operations[0], "tool"), false, "the operation survives without its 0.6 tool declaration");
  assert.equal(existsSync(join(folder, "adding.json")), false);
  await here.stop(upgraded);

  // An update that also corrects the team settings and approves what the new version asks for.
  const newer = writePlugin(here.scratch, "1.1.0", { manifest: { access: { required: ["config.read", "state.read"] } } });
  const base = { layer: { id: "base", name: "Team base", plugins: { [PLUGIN]: { enabled: true, settings: { label: "Ours" } } } } };
  const { outcomes: updating } = await atEveryStop(added, async (controller) => {
    const request = updateFor(await stage(controller, owner, { kind: "local", directory: newer }), "update-1", { base });
    return (running) => update(running, owner, request);
  });
  const updated = { ...complete, pins: [[PLUGIN, "1.1.0", ["config.read", "state.read"]]], revision: complete.revision + 1, base: [2, { [PLUGIN]: true }] };
  for (const outcome of updating) {
    const label = `updating stopped before ${outcome.stopped}`;
    assert.deepEqual([outcome.status, outcome.records], isDone(outcome) ? [200, updated] : [500, complete], label);
    assert.deepEqual([outcome.repeated.status, outcome.once], isDone(outcome) ? [200, updated] : [409, complete], `repeated, ${label}`);
  }
  assert.deepEqual(PARTS.filter((write) => !updating.some(({ stopped }) => stopped === write)), [], "the update was stopped before each part");

  // The disk takes the last file and does not confirm it, so the files go back, and that stops at each of them in turn.
  for (let undone = 0; undone <= PARTS.length; undone += 1) {
    const label = `${undone} steps of putting the files back`;
    const controller = await here.again({ state: join(here.scratch, `undone-${undone}`), port: first.port, from: added });
    const request = updateFor(await stage(controller, owner, { kind: "local", directory: newer }), "update-1", { base });
    const writes = stopWritesAfter(Infinity, { before: "agents.json", removed: ["adding.json"], undone });
    try {
      assert.equal((await update(controller, owner, request)).status, 500, label);
      assert.deepEqual((await controller.api("plugins", { session: owner })).body.plugins.map(({ version }) => version), ["1.0.0"], label);
      await here.stop(controller).catch(() => {});
    } finally {
      writes.restore();
    }
    const next = await here.again(controller);
    assert.deepEqual(await records(next, owner), undone === 0 ? updated : complete, `started again after ${label}`);
    await here.stop(next);
  }

  // The plugin that is removed is required, and has a lock and an owner's value.
  const decided = { required: { [PLUGIN]: { settings: [], first: true } }, locked: { [PLUGIN]: ["label"] }, owner: { [PLUGIN]: { project: "KIR" } } };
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
    assert.deepEqual([status, left], isDone({ passed }) ? [200, nothing] : [500, everything], `stopped before ${stopped}`);
    assert.deepEqual(once, nothing, `removed again after a stop before ${stopped}`);
  }
  const parts = ["plugins.json", "configuration.json", "agents.json"];
  assert.deepEqual(removing.map(({ stopped }) => stopped), ["adding.json", ...parts, "jobs.json", "removal of adding.json", null], "it was stopped before each part");

  // After a full disk failed one save, the plugin is still there, and is removed whole once the disk takes it.
  for (const file of parts) {
    const failing = await here.again({ state: join(here.scratch, `removing-${file}`), port: first.port, from: controller.state });
    const writes = stopWritesAfter(Infinity, { before: file });
    try {
      assert.equal((await remove(failing)).status, 500);
      assert.equal(writes.stopped(), file);
    } finally {
      writes.restore();
    }
    assert.deepEqual(await read(failing), everything, `after ${file} was not saved`);
    assert.equal((await remove(failing)).status, 200);
    assert.deepEqual(await read(failing), nothing);
    await here.stop(failing);
    const next = await here.again(failing);
    assert.deepEqual(await read(next), nothing, `started again after ${file} was not saved at first`);
    await here.stop(next);
  }
});
