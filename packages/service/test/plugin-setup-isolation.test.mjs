import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { CONTRACT_HEADERS as headers } from "./support/policy-helpers.mjs";

const affected = "example.first";
const other = "example.second";
const list = (controller, session) => controller.api("plugins", { session, headers });
const status = (reply, id) => reply.body.plugins.find(({ pluginId }) => pluginId === id).setup;
const retry = (controller, session) => controller.api(`plugins/${affected}/setup`, { session, method: "POST", headers, body: {} });

async function fixture(t, { people = 2, workerLimits } = {}) {
  const here = await world(t);
  const controller = await here.start({ workerLimits });
  const sessions = [await here.session(controller, "owner-1", "Ana")];
  for (let i = 1; i < people; i++) sessions.push(await here.session(controller, `person-${i}`, `Person${i}`));
  const [ana, ben] = sessions;
  const marker = join(here.scratch, "condition");
  const condition = (value) => writeFileSync(marker, value);
  condition("initial");
  const install = async (pluginId, load) => {
    const directory = writePlugin(here.scratch, "1.0.0", {
      pluginId, name: `@example/${pluginId}`, load,
      manifest: { places: ["server"] }, backend: { backendContract: "1.6" },
    });
    const staged = await stage(controller, ana, { kind: "local", directory });
    const reply = await add(controller, ana, requestFor(staged, `add-${pluginId}`, "everywhere", "required"));
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
  };
  await install(affected, `import { readFileSync } from "node:fs";
    const condition = readFileSync(${JSON.stringify(marker)}, "utf8");
    if (condition === "throw") throw Error("Cannot start");
    if (condition === "hang") await new Promise(() => {});
    export function checkSetup({ settings }) {
      if (condition === "slow") return new Promise(() => {});
      return settings.label === "ready" || condition === "fixed" || "Complete setup";
    }`);
  await install(other, 'export const checkSetup = () => true;');
  const layers = [{ id: "mine", name: "Mine", plugins: { [affected]: { enabled: true, settings: { label: "ready" } } } }];
  const saved = await controller.api("configuration/personal", { session: ben, method: "PUT", body: { expectedRevision: 0, layers } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body.error));
  return { here, controller, sessions, ana, ben, condition };
}

for (const mode of ["throw", "hang"]) {
  test(`a backend that will ${mode} at startup leaves other setup checks working and can recover on retry`, async (t) => {
    const { here, controller, ana, ben, condition } = await fixture(t);
    await here.stop(controller);
    condition(mode);
    const start = Date.now();
    const next = await here.again(controller);
    const startupMs = Date.now() - start;
    const [waiting, ready] = await Promise.all([list(next, ana), list(next, ben)]);
    condition("fixed");
    const recovered = await retry(next, ana);
    t.diagnostic(JSON.stringify({ mode, startupMs, other: status(waiting, other), waiting: status(waiting, affected), ready: status(ready, affected), retry: recovered.body }));
    assert.ok(startupMs < 10_000, "one hung setup module must not consume the whole window deadline at startup");
    assert.deepEqual(status(waiting, other), { ready: true });
    assert.deepEqual(status(ready, other), { ready: true });
    assert.deepEqual(status(waiting, affected), { ready: false, unavailable: true });
    assert.deepEqual(status(ready, affected), { ready: true, unavailable: true });
    assert.deepEqual(recovered.body, { ready: true });
    const after = await list(next, ana);
    assert.deepEqual(status(after, affected), { ready: true });
    assert.equal(after.body.startupValidated, false, "setup retry must not reopen activation for the whole installation");
  });
}

test("a hanging check cannot fail concurrent plugin lists when its worker slots fill", async (t) => {
  const { controller, sessions, ana, condition } = await fixture(t, { people: 8, workerLimits: { maxQueuedPerPlugin: 1 } });
  for (const session of sessions) assert.deepEqual(status(await list(controller, session), other), { ready: true });
  condition("slow");
  const { layer, revision } = (await controller.api("configuration", { session: ana })).body.base.latest;
  layer.plugins[affected].settings = { label: "changed" };
  const published = await controller.api("configuration/base", { session: ana, method: "POST", body: { expectedRevision: revision, layer } });
  assert.equal(published.status, 201, JSON.stringify(published.body.error));
  const start = Date.now();
  const replies = await Promise.all(sessions.map((session) => list(controller, session)));
  const elapsedMs = Date.now() - start;
  t.diagnostic(JSON.stringify({ elapsedMs, responses: replies.map(({ status }) => status) }));
  assert.ok(elapsedMs < 10_000, "all lists fit the window deadline");
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.status, 200);
    assert.deepEqual(status(reply, other), { ready: true });
    assert.deepEqual(status(reply, affected), { ready: index === 1, unavailable: true });
  }
});

test("setup never imports a package whose installed tree failed verification", async (t) => {
  const { here, controller, ana, ben } = await fixture(t);
  await here.stop(controller);
  const marker = join(here.scratch, "ran");
  const file = join(controller.state, "controller/plugins/installed", affected, "1.0.0", "backend.mjs");
  assert.ok(existsSync(file));
  writeFileSync(file, `import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(marker)}, "ran");
    export const invoke = () => [0, {}];
    export const resume = () => [0, {}];
    export const checkSetup = () => true;`);
  const next = await here.again(controller);
  const reply = await list(next, ana);
  assert.equal(reply.body.startupValidated, false);
  assert.deepEqual(status(reply, affected), { ready: false, unavailable: true });
  assert.deepEqual((await retry(next, ben)).body, { ready: true, unavailable: true });
  assert.equal(existsSync(marker), false);
  assert.deepEqual(status(reply, other), { ready: true });
});
