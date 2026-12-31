import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, PLUGIN, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";
import { CONTRACT_HEADERS as headers, waitFor } from "./support/policy-helpers.mjs";

const configuration = {
  settings: { key: { type: "string", own: true, pattern: "public-.*", patternHint: "Start with public-" } },
  ownerSettings: { team: { type: "string" } },
};
const check = `
export function checkSetup({ settings, owner }) {
  if (owner.team === "away") return new Promise(() => {});
  if (owner.team === "broken") throw Error("private diagnostic");
  if (owner.team === "invalid") return { unknown: "Invalid field" };
  if (owner.team === "closed") return "Registration is closed";
  if (!settings.key) return { key: "Enter your public key" };
  if (settings.key.includes("PRIVATE")) return { key: "Keep your private key private. Use your .pub file." };
  return true;
}`;

async function fixture(t) {
  const here = await world(t);
  let controller = await here.start();
  const ana = await here.session(controller, "owner-1", "Ana");
  const ben = await here.session(controller, "ben", "Ben");
  const api = (...args) => controller.api(...args);
  const read = async (session) => (await api("configuration", { session })).body;
  const path = `plugins/${PLUGIN}`;
  return {
    here, ana, ben, read,
    get controller() { return controller; },
    async restart() {
      await here.stop(controller);
      controller = await here.again(controller);
    },
    async install(load = check, { places = ["server"], use = "required", version = "1.0.0" } = {}) {
      const directory = writePlugin(here.scratch, version, {
        load, manifest: { access: undefined, uses: ["setup.changed"], configuration, places },
        code: 'export const invoke = () => [1, { operation: "setup.changed", input: {} }]; export const resume = ({ result }) => [0, result];',
        backend: { backendContract: "1.6", operations: [{ name: `${PLUGIN}/v1/where`, input: { type: "object" }, result: { type: "object" }, access: ["setup.changed"], thread: "none" }] },
      });
      const staged = await stage(controller, ana, { kind: "local", directory });
      const added = await add(controller, ana, requestFor(staged, `install-${version}`, "everywhere", use));
      assert.equal(added.status, 201, JSON.stringify(added.body));
    },
    async team(team) {
      const { revision, layer } = (await read(ana)).base.latest;
      const answer = await api("configuration/base", { session: ana, method: "POST", body: { expectedRevision: revision, layer, owner: { [PLUGIN]: { team } } } });
      assert.equal(answer.status, 201, JSON.stringify(answer.body));
    },
    async plugin(session, version = headers) {
      const answer = await api("plugins", { session, headers: version });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body.plugins[0];
    },
    retry: (session, body = {}) => api(`${path}/setup`, { session, method: "POST", headers, body }),
    people: async () => (await api(`${path}/people`, { session: ana, headers })).body.people,
    async save(session, key) {
      const { personal } = await read(session);
      const plugins = { [PLUGIN]: { enabled: true, settings: { key } } };
      return api("configuration/personal", { session, method: "PUT", body: { expectedRevision: personal.revision, layers: [{ id: "mine", name: "Mine", plugins }] } });
    },
  };
}

test("server-only setup without an Agent refuses a private key before storage and before the pattern hint", async (t) => {
  const f = await fixture(t);
  await f.install();
  const plugin = await f.plugin(f.ben);
  assert.deepEqual(plugin.assignedTargets, []);
  assert.equal(plugin.use, "required");
  assert.deepEqual(plugin.setup, { ready: false, problem: { key: "Enter your public key" } });
  const secret = "PRIVATE-EXAMPLE";
  const refused = await f.save(f.ben, secret);
  assert.equal(refused.status, 422);
  assert.deepEqual(refused.body.error.setup, { ready: false, problem: { key: "Keep your private key private. Use your .pub file." } });
  assert.equal((await f.read(f.ben)).personal.revision, 0);
  assert.deepEqual((await f.plugin(f.ben)).setup, plugin.setup);
  const stored = readFileSync(join(f.controller.state, "controller/configuration.json"), "utf8");
  assert.ok(![stored, JSON.stringify(f.controller.events), JSON.stringify(refused.body)].some((value) => value.includes(secret)));
  const pattern = await f.save(f.ben, "wrong");
  assert.equal(pattern.status, 422);
  assert.match(pattern.body.error.message, /Start with public-/u);
  assert.equal((await f.save(f.ben, "public-example")).status, 200);
  assert.equal((await f.save(f.ben, secret)).status, 422);
  assert.deepEqual((await f.plugin(f.ben)).setup, { ready: true });
  assert.deepEqual((await f.read(f.ben)).personal.layers[0].plugins[PLUGIN].settings, { key: "public-example" });
  const people = await f.people();
  assert.deepEqual(people.map(({ user, finished }) => [user.name, finished]), [["Ana", false], ["Ben", true]]);
  assert.doesNotMatch(JSON.stringify(people), /public-example|Enter your public key/u);
  assert.deepEqual((await f.plugin(f.ana, { "Kiroshi-Api-Version": "1.5" })).setup, { first: true, finished: false, missing: { settings: [], access: [] } });
  t.diagnostic("Draft refused with the plugin's .pub message. Revision stayed 0. No rejected value in configuration, logs or reply. After a valid save Ben stayed ready through a refusal.");
});

test("a silent check preserves one ready person across restart, leaves the other waiting and refuses a save", async (t) => {
  const f = await fixture(t);
  await f.install();
  assert.equal((await f.save(f.ben, "public-example")).status, 200);
  await f.team("away");
  await f.restart();
  const start = Date.now();
  const [ben, ana, attempt] = await Promise.all([f.plugin(f.ben), f.plugin(f.ana), f.save(f.ben, "public-new")]);
  assert.deepEqual(ben.setup, { ready: true, unavailable: true });
  assert.deepEqual(ana.setup, { ready: false, unavailable: true });
  assert.equal(attempt.status, 422);
  assert.deepEqual(attempt.body.error.setup, ben.setup);
  assert.equal((await f.read(f.ben)).personal.revision, 1);
  t.diagnostic(JSON.stringify({ elapsedMs: Date.now() - start, Ben: ben.setup, Ana: ana.setup, save: attempt.status, revision: 1 }));
  for (const failure of ["broken", "invalid"]) {
    await f.team(failure);
    assert.deepEqual((await f.plugin(f.ben)).setup, ben.setup);
    assert.deepEqual((await f.plugin(f.ana)).setup, ana.setup);
  }
  assert.equal((await f.save(f.ben, "public-example")).status, 200, "no setting changed");
  await f.team("closed");
  assert.deepEqual((await f.retry(f.ben)).body, { ready: false, problem: "Registration is closed" });
  assert.equal((await f.retry(f.ben, { userId: "other" })).status, 400);
  await f.team("broken");
  assert.deepEqual((await f.plugin(f.ben)).setup, ana.setup);
});

test("a broken check cannot block a switch, an unchanged form or another plugin's settings", async (t) => {
  const f = await fixture(t);
  await f.install(check, { use: "on" });
  const other = "example.other";
  const directory = writePlugin(f.here.scratch, "1.0.0", { pluginId: other, name: "@example/kiroshi-other" });
  const staged = await stage(f.controller, f.ana, { kind: "local", directory });
  assert.equal((await add(f.controller, f.ana, requestFor(staged, "install-other"))).status, 201);
  assert.equal((await f.save(f.ben, "public-example")).status, 200);
  await f.team("broken");
  assert.equal((await f.save(f.ben, "public-new")).status, 422);
  const { layers } = (await f.read(f.ben)).personal;
  const { plugins } = layers[0];
  const save = async (expectedRevision) => {
    const result = await f.controller.api("configuration/personal", { session: f.ben, method: "PUT", body: { expectedRevision, layers } });
    assert.equal(result.status, 200, JSON.stringify(result.body.error));
    return result.body.configuration.effective.plugins;
  };
  await save(1);
  plugins[PLUGIN].enabled = false;
  assert.equal((await save(2))[PLUGIN].enabled, false);
  plugins[other] = { enabled: true, settings: { label: "My label" } };
  assert.equal((await save(3))[other].settings.label, "My label");
  plugins[PLUGIN].enabled = true;
  assert.equal((await save(4))[PLUGIN].enabled, true);
  assert.equal((await f.save(f.ben, "public-new")).status, 422);
});

test("a plugin with no check is ready even with a legacy list and a reminder stored", async (t) => {
  const f = await fixture(t);
  await f.install("");
  const { state } = f.controller;
  await f.here.stop(f.controller);
  const file = join(state, "controller/configuration.json");
  const saved = JSON.parse(readFileSync(file));
  saved.baseHistory.at(-1).required[PLUGIN] = { settings: ["removed"], first: false };
  writeFileSync(file, JSON.stringify(saved));
  const next = await f.here.again(f.controller);
  const [plugin] = (await next.api("plugins", { session: f.ben, headers })).body.plugins;
  assert.deepEqual(plugin.setup, { ready: true });
  const { latest } = (await next.api("configuration", { session: f.ana })).body.base;
  assert.deepEqual(latest.required[PLUGIN], { settings: [], first: true });
  assert.equal((await next.api("configuration/base", { session: f.ana, method: "POST", body: { expectedRevision: latest.revision, layer: latest.layer } })).status, 201);
  t.diagnostic("No export, no personal layers, retired setting in the saved base. Ready after restart and the next team publication succeeded.");
});

test("sign-in, a host request, enablement and a changed pin refresh the caller's setup", async (t) => {
  const f = await fixture(t);
  const marker = join(f.here.scratch, "answer");
  const load = `import { readFileSync } from "node:fs";
    export const checkSetup = () => JSON.parse(readFileSync(${JSON.stringify(marker)}, "utf8"));`;
  const answer = (value) => writeFileSync(marker, JSON.stringify(value));
  answer("Before sign-in");
  await f.install(load, { places: ["controller"], use: "off" });
  assert.deepEqual((await f.plugin(f.ben)).setup, { ready: false, problem: "Before sign-in" });
  answer("Signed in again");
  const session = await f.here.session(f.controller, "ben", "Ben");
  assert.equal((await f.plugin(session)).setup.problem, "Signed in again");
  answer(true);
  const enabled = await f.controller.api("configuration/personal", { session, method: "PUT", body: { expectedRevision: 0, layers: [{ id: "mine", name: "Mine", plugins: { [PLUGIN]: { enabled: true } } }] } });
  assert.equal(enabled.status, 200);
  assert.deepEqual((await f.plugin(session)).setup, { ready: true });
  assert.equal((await f.plugin(f.ana)).setup.problem, "Before sign-in");
  const events = await openEvents(f.controller, { origin: f.controller.origin });
  t.after(() => events.socket.close());
  events.send({ type: "hello", apiVersion: "1.6", session });
  events.send({ type: "subscribe", topic: "plugins", subscriptionId: "plugins" });
  await events.next(({ type }) => type === "subscribed");
  answer("Check again");
  const call = await f.controller.v1("calls", { method: "POST", session, body: { callId: "changed", operation: `${PLUGIN}/v1/where`, target: { kind: "controller" }, input: {} } });
  assert.deepEqual(call.body.result, {}, JSON.stringify(call.body));
  assert.ok(await events.next(({ event }) => event?.pluginId === PLUGIN && event.change === "updated"));
  assert.equal((await f.plugin(session)).setup.problem, "Check again");
  assert.equal((await f.plugin(f.ana)).setup.problem, "Before sign-in");
  await f.install('export const checkSetup = () => "New release"', { places: ["controller"], version: "2.0.0" });
  assert.equal((await f.plugin(session)).setup.problem, "New release");
});

test("a team change while a draft is being checked prevents a stale commit", async (t) => {
  const f = await fixture(t);
  const marker = join(f.here.scratch, "started");
  await f.install(`import { writeFileSync } from "node:fs";
    export async function checkSetup({ settings, owner }) {
      if (settings.key) {
        writeFileSync(${JSON.stringify(marker)}, "started");
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
      return owner.team || true;
    }`);
  const saving = f.save(f.ben, "public-late");
  await waitFor(() => existsSync(marker), { label: "the draft reaches the worker" });
  await f.team("Changed while saving");
  assert.equal((await saving).status, 409);
  assert.equal((await f.read(f.ben)).personal.revision, 0);
  assert.equal((await f.plugin(f.ben)).setup.problem, "Changed while saving");
});
