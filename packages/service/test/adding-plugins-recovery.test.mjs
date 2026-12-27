// A Controller that stops in the middle of adding or removing a plugin, before each of its writes in turn.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, PLUGIN, records, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { stopWritesAfter } from "./support/stopped-writes.mjs";

test("a Controller stopped in the middle of adding or removing a plugin starts with all of it or none of it", async (t) => {
  const here = await world(t);
  const first = await here.start();
  const owner = await here.session(first, "owner-1", "Ana");
  const directory = writePlugin(here.scratch, "1.0.0");
  const before = await records(first, owner);
  await here.stop(first);
  const empty = join(here.scratch, "empty");
  cpSync(first.state, empty, { recursive: true });

  /** Runs one request on a copy of a store, stopped before each of its writes in turn, and reads what the next start finds. */
  const atEveryStop = async (template, prepare, removed) => {
    const outcomes = [];
    for (let count = 0; ; count += 1) {
      const state = mkdtempSync(join(here.scratch, "run-"));
      const controller = await here.again({ state, port: first.port, from: template });
      const send = await prepare(controller);
      const writes = stopWritesAfter(count, { removed });
      let answer;
      try {
        answer = await send(controller);
        await here.stop(controller).catch(() => {});
      } finally {
        writes.restore();
      }
      const next = await here.again(controller);
      outcomes.push({ stopped: writes.stopped(), passed: writes.passed, status: answer.status, records: await records(next, owner), repeated: await send(next), once: await records(next, owner) });
      await here.stop(next);
      if (writes.stopped() === null) return { outcomes, state };
    }
  };

  const { outcomes: adding, state: added } = await atEveryStop(empty, async (controller) => {
    const request = requestFor(await stage(controller, owner, { kind: "local", directory }), "add-1");
    return (running) => add(running, owner, request);
  }, ["adding.json"]);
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

  const { outcomes: removing } = await atEveryStop(added, async () => (running) => running.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner }));
  const gone = ({ pins, bindings }) => [pins, bindings];
  const found = Object.fromEntries(removing.map(({ stopped, records: left }) => [stopped, gone(left)]));
  assert.deepEqual([found["agents.json"], found["plugins.json"], found.null], [[complete.pins, complete.bindings], [complete.pins, []], [[], []]], "a plugin can be left that runs nowhere, and never a policy without its plugin");
  for (const { stopped, once } of removing) assert.deepEqual(gone(once), [[], []], `removed again after a stop before ${stopped}`);
});
