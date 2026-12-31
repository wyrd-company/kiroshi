import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createSetup } from "../src/extensions/setup.mjs";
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

async function fixture(t, options) {
  const here = await world(t);
  let controller = await here.start(options);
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
  const elapsedMs = Date.now() - start;
  assert.ok(elapsedMs < 10_000, "the window still has time to receive the answer");
  t.diagnostic(JSON.stringify({ elapsedMs, Ben: ben.setup, Ana: ana.setup, save: attempt.status, revision: 1 }));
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

test("the log says that a setup check failed or gave no valid answer, without what was typed or answered", async (t) => {
  const f = await fixture(t);
  await f.install();
  const failures = () => f.controller.events.filter(({ event }) => event === "plugin-failed").map(({ event: _event, ...fields }) => fields);
  await f.save(f.ben, "public-example");
  await f.team("closed");
  await f.retry(f.ben);
  assert.deepEqual(failures(), [], "an answer is no failure");
  for (const [failure, code, message] of [["broken", "backend_failed", "The setup check failed."], ["invalid", "invalid_reply", "The setup check gave an answer that Kiroshi does not understand."]]) {
    const before = failures().length;
    await f.team(failure);
    await f.retry(f.ben);
    const latest = failures().slice(before);
    assert.ok(latest.length > 0);
    assert.deepEqual(latest[0], { pluginId: PLUGIN, step: "setup", code, message });
    await f.team("closed");
  }
  assert.doesNotMatch(JSON.stringify(failures()), /private diagnostic|Invalid field|unknown|public-example/u);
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
  assert.equal((await f.plugin(f.ana)).setup.problem, "Before sign-in");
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

test("after restart a connected person hears that team settings made them ready", async (t) => {
  const f = await fixture(t);
  await f.install('export const checkSetup = ({ owner }) => owner.team === "open" || "Closed";');
  assert.equal((await f.plugin(f.ben)).setup.ready, false);
  await f.restart();
  const events = await openEvents(f.controller, { origin: f.controller.origin });
  t.after(() => events.socket.close());
  events.send({ type: "hello", apiVersion: "1.6", session: f.ben });
  events.send({ type: "subscribe", topic: "plugins", subscriptionId: "plugins" });
  assert.ok(await events.next(({ type }) => type === "subscribed"));
  await f.team("open");
  assert.ok(await events.next(({ event }) => event?.pluginId === PLUGIN && event.change === "updated"));
  assert.deepEqual((await f.plugin(f.ben)).setup, { ready: true });
});

test("a cold read of plugins and People during a save does not invalidate the draft", async (t) => {
  const f = await fixture(t);
  const started = join(f.here.scratch, "started");
  const finish = join(f.here.scratch, "finish");
  await f.install(`import { existsSync, writeFileSync } from "node:fs";
    export async function checkSetup({ settings }) {
      if (!settings.key) return "Missing key";
      writeFileSync(${JSON.stringify(started)}, "started");
      while (!existsSync(${JSON.stringify(finish)})) await new Promise(resolve => setTimeout(resolve, 10));
      return true;
    }`);
  await f.restart();
  const saving = f.save(f.ben, "public-example");
  await waitFor(() => existsSync(started), { label: "the draft reaches the worker" });
  assert.equal((await f.plugin(f.ben)).setup.ready, false);
  assert.equal((await f.people()).find(({ user }) => user.name === "Ben").finished, false);
  writeFileSync(finish, "done");
  const result = await saving;
  assert.equal(result.status, 200, JSON.stringify(result.body.error));
  assert.deepEqual((await f.plugin(f.ben)).setup, { ready: true });
});

test("team edits recheck just the changed plugin for connected people, once per person", async (t) => {
  const f = await fixture(t);
  const calls = join(f.here.scratch, "calls");
  const load = `import { appendFileSync } from "node:fs";
    export function checkSetup({ owner }) {
      appendFileSync(${JSON.stringify(calls)}, (owner.team || "initial") + "\\n");
      return true;
    }`;
  await f.install(load);
  await Promise.all([f.plugin(f.ana), f.plugin(f.ben)]);
  for (let i = 0; i < 2; i++) {
    const events = await openEvents(f.controller, { origin: f.controller.origin });
    t.after(() => events.socket.close());
    events.send({ type: "hello", apiVersion: "1.6", session: f.ben });
    assert.ok(await events.next(({ type }) => type === "welcome"));
  }
  writeFileSync(calls, "");
  await f.team("changed");
  await f.plugin(f.ben);
  await f.people();
  const directory = writePlugin(f.here.scratch, "1.0.0", { pluginId: "example.other", name: "@example/kiroshi-other" });
  const staged = await stage(f.controller, f.ana, { kind: "local", directory });
  assert.equal((await add(f.controller, f.ana, requestFor(staged, "install-other"))).status, 201);
  await f.plugin(f.ben);
  await f.people();
  assert.equal(readFileSync(calls, "utf8"), "changed\n");
  const signedIn = await f.here.session(f.controller, "owner-1", "Ana");
  await f.plugin(signedIn);
  assert.equal(readFileSync(calls, "utf8"), "changed\nchanged\n");
});

test("a full Controller queue never becomes a cached plugin fault", async (t) => {
  const f = await fixture(t, { workerLimits: { maxConcurrentPerPlugin: 1, maxQueuedPerPlugin: 1 } });
  const marker = join(f.here.scratch, "busy");
  const finish = join(f.here.scratch, "finish");
  await f.install(`import { existsSync, writeFileSync } from "node:fs";
    export async function checkSetup() {
      writeFileSync(${JSON.stringify(marker)}, "started");
      while (!existsSync(${JSON.stringify(finish)})) await new Promise(resolve => setTimeout(resolve, 10));
      return true;
    }`);
  const first = f.retry(f.ana);
  await waitFor(() => existsSync(marker), { label: "first worker started" });
  const attempts = [f.save(f.ana, "public-example"), f.retry(f.ben)];
  const busy = await Promise.race(attempts);
  writeFileSync(finish, "done");
  assert.equal(busy.status, 503);
  assert.deepEqual(busy.body.error.target, { kind: "controller" });
  assert.equal(busy.body.error.setup, undefined);
  assert.equal((await first).status, 200);
  assert.deepEqual((await Promise.all(attempts)).map(({ status }) => status).sort(), [200, 503]);
  assert.deepEqual((await f.plugin(f.ben)).setup, { ready: true });
});

test("a later backend minor version checks drafts and only a real invalidation makes one stale", async () => {
  const entry = { pluginId: PLUGIN, pinned: { manifest: { backend: { runtime: "javascript", backendContract: "1.7" } }, trust: { revokedAt: null } } };
  const setup = createSetup({
    plugins: { isVerifiedForSetup: () => true, getInstalledPlugin: () => entry, listInstalledPlugins: () => [entry] },
    configuration: { wasReady: () => false, rememberReady() {}, setupInput: () => ({ settings: {} }) },
    events: { connectedUsers: () => new Set(), notifyPluginChanged() {} },
    workerHost: { checkSetup: async ({ input }) => input.settings.key ? true : "Needs a key" },
  });
  assert.deepEqual(await setup.status("ben", PLUGIN), { ready: false, problem: "Needs a key" });
  const proposed = { [PLUGIN]: { settings: { key: "public-example" } } };
  const save = setup.checkDraft("ben", [], [{ plugins: proposed }], proposed, {});
  setup.refresh(PLUGIN, "ben");
  assert.throws((await save).accept, { status: 409 });
  const checked = await setup.checkDraft("ben", [], [{ plugins: proposed }], proposed, {});
  entry.pinned.trust = { revokedAt: new Date().toISOString() };
  assert.throws(checked.accept, { status: 409 });
  setup.close();
});

for (const state of ["queued", "running"]) {
  test(`withdrawing trust cancels a ${state} personal check before it can approve a save`, async (t) => {
    const f = await fixture(t, { workerLimits: { maxConcurrentPerPlugin: 1 } });
    const path = (name) => join(f.here.scratch, name);
    await f.install(`import { existsSync, writeFileSync } from "node:fs";
      export async function checkSetup({ settings }) {
        if (settings.key === "public-initial") return true;
        if (!settings.key) {
          writeFileSync(${JSON.stringify(path("busy"))}, "busy");
          return new Promise(() => {});
        }
        writeFileSync(${JSON.stringify(path("started"))}, "started");
        while (!existsSync(${JSON.stringify(path("finish"))})) await new Promise(resolve => setTimeout(resolve, 10));
        writeFileSync(${JSON.stringify(path("answered"))}, "answered");
        return true;
      }`);
    assert.equal((await f.save(f.ana, "public-initial")).status, 200);
    const host = f.controller.extensions.controllerWorkerHost;
    const blocker = state === "queued" ? f.retry(f.ben) : null;
    if (blocker) await waitFor(() => existsSync(path("busy")), { label: "the only worker is occupied" });
    const saving = f.save(f.ben, "public-proposed");
    if (blocker) await waitFor(() => host.activeCount() === 2, { label: "the draft is queued" });
    else await waitFor(() => existsSync(path("started")), { label: "the draft is running" });
    const revoke = await f.controller.api(`plugins/${PLUGIN}/revoke-trust`, { method: "POST", session: f.ana, body: {} });
    assert.equal(revoke.status, 200);
    writeFileSync(path("finish"), "done");
    const saved = await saving;
    await blocker;
    const { setup } = await f.plugin(f.ben);
    t.diagnostic(JSON.stringify({ state, started: existsSync(path("started")), answered: existsSync(path("answered")), save: saved.status, setup }));
    assert.equal(existsSync(path("started")), state === "running");
    assert.equal(existsSync(path("answered")), false);
    assert.equal(saved.status, 409);
    assert.equal((await f.read(f.ben)).personal.revision, 0);
    assert.deepEqual(setup, { ready: false, unavailable: true });
    assert.deepEqual((await f.retry(f.ana)).body, setup);
    assert.ok((await f.people()).every(({ finished }) => !finished));
    assert.equal(host.activeCount(), 0);
  });
}

test("a setup timeout after waiting for a worker is retried on the next list", async (t) => {
  const f = await fixture(t, { workerLimits: { maxConcurrentPerPlugin: 1 } });
  const path = (name) => join(f.here.scratch, name);
  await f.install(`import { existsSync, writeFileSync } from "node:fs";
    export async function checkSetup({ settings }) {
      if (settings.key) {
        writeFileSync(${JSON.stringify(path("busy"))}, "busy");
        while (!existsSync(${JSON.stringify(path("release"))})) await new Promise(resolve => setTimeout(resolve, 10));
        return true;
      }
      if (existsSync(${JSON.stringify(path("started"))})) return true;
      writeFileSync(${JSON.stringify(path("started"))}, "started");
      return new Promise(() => {});
    }`);
  const saving = f.save(f.ana, "public-example");
  await waitFor(() => existsSync(path("busy")), { label: "the only worker is occupied" });
  const first = f.plugin(f.ben);
  await waitFor(() => f.controller.extensions.controllerWorkerHost.activeCount() === 2, { label: "the list check is queued" });
  writeFileSync(path("release"), "done");
  assert.equal((await saving).status, 200);
  const { setup } = await first;
  assert.ok(existsSync(path("started")), "the queued worker actually ran");
  const next = await f.plugin(f.ben);
  t.diagnostic(JSON.stringify({ first: setup, next: next.setup }));
  assert.deepEqual(setup, { ready: false, unavailable: true });
  assert.deepEqual(next.setup, { ready: true });
});
