// What a service owner decides for a plugin holds for everyone at once: a required plugin, a locked
// setting and the values of owner settings, also for a person whose own settings conflict with the
// team's. What people chose themselves comes back afterwards, and nobody reads another person's.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { add, PLUGIN, READS_SETTINGS, refusalOf, requestFor, SERVERS, stage, world, writePlugin } from "./support/adding.mjs";
import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { startNpm } from "./support/npm.mjs";
import { CONTRACT_HEADERS, writePluginPackage } from "./support/policy-helpers.mjs";

const IDENTITY = "example.identity";
const configuration = {
  title: "Identity",
  suggestedRequired: ["name"],
  settings: {
    name: { type: "string", title: "Name", own: true, suggest: "account.name", minLength: 2 },
    email: { type: "string", own: true, format: "email" },
    style: { type: "string", enum: ["plain", "rich"] },
  },
  ownerSettings: { project: { type: "string", title: "The project of the owners" } },
};
const identity = (scratch, more = {}) => writePlugin(scratch, "1.0.0", { name: "@example/kiroshi-identity", pluginId: IDENTITY, code: READS_SETTINGS, manifest: { configuration }, backend: { backendContract: "1.4" }, ...more });

/** The requests of an owner and of people on one Controller. */
function requests(controller, owner) {
  const read = async (session) => (await controller.api("configuration", { session })).body;
  let calls = 0;
  return {
    read,
    plugin: async (session, id = IDENTITY) => (await controller.api("plugins", { session })).body.plugins.find(({ pluginId }) => pluginId === id),
    people: (session, id = IDENTITY, headers = CONTRACT_HEADERS) => controller.api(`plugins/${id}/people`, { session, headers }),
    async publish(change) {
      const { latest } = (await read(owner)).base;
      const published = await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: latest.revision, layer: latest.layer, ...change } });
      assert.equal(published.status, 201, JSON.stringify(published.body));
      return published.body.published;
    },
    async save(session, plugins) {
      const { personal } = await read(session);
      return controller.api("configuration/personal", { method: "PUT", session, body: { expectedRevision: personal.revision, layers: [{ id: "personal", name: "Personal", plugins }] } });
    },
    grants: (session, method, id = IDENTITY) => controller.api(`plugins/${id}/grants`, { method, session, body: { access: ["config.read"] } }),
    call: async (session, { id = IDENTITY, target = { kind: "controller" } } = {}) => (await controller.v1("calls", { method: "POST", session, body: { callId: `call-${(calls += 1)}`, operation: `${id}/v1/where`, target, input: {} } })).body,
  };
}

test("a plugin added as required is on for everyone, and each person and the owner read what is missing and no value", async (t) => {
  const here = await world(t);
  const npm = await startNpm(t);
  const controller = await here.start();
  const [ana, ben, eva] = [await here.session(controller, "owner-1", "Ana"), await here.session(controller, "member-1", "Ben"), await here.session(controller, "member-2", "Eva")];
  const { read, plugin, people, publish, save, grants, call } = requests(controller, ana);

  npm.publish(identity(here.scratch, { keywords: ["kiroshi-plugin"] }));
  const staged = await stage(controller, ana, { source: "npm", packageName: "@example/kiroshi-identity", version: "1.0.0" });
  assert.ok(isApiValue("StagedPlugin", staged), JSON.stringify(staged));
  assert.equal("suggestedRequired" in staged, false);
  const added = await add(controller, ana, requestFor(staged, "add-1", "everywhere", "required"));
  assert.deepEqual([added.status, added.body.baseRevision], [201, 1], JSON.stringify(added.body));
  const { latest } = (await read(ben)).base;
  assert.deepEqual([latest.revision, latest.required, latest.layer.plugins], [1, { [IDENTITY]: { settings: [], first: true } }, { [IDENTITY]: { enabled: true } }], "one revision holds everything");

  assert.equal((await plugin(ben)).use, "required");
  await publish({ required: { [IDENTITY]: { settings: ["name"], first: false } } });

  // Turning it off changes nothing until it is not required any more.
  assert.equal((await save(ben, { [IDENTITY]: { enabled: false, settings: { email: "ben@secret.example" } } })).status, 200);
  assert.equal((await read(ben)).effective.plugins[IDENTITY].enabled, true);
  const setup = async (session) => {
    const { setup: own } = await plugin(session);
    assert.ok(isApiValue("RequiredSetup", own), JSON.stringify(own));
    return own;
  };
  assert.deepEqual(await setup(ben), { first: false, finished: false, missing: { settings: ["name"], access: [] } });
  assert.deepEqual((await setup(ana)).missing, { settings: ["name"], access: [] });
  for (const method of ["POST", "DELETE"]) {
    const { status, body } = await grants(ben, method);
    assert.equal(status, 410);
    assert.equal(body.error.code, "gone");
    assert.match(body.error.message, /Personal grants have been removed/u);
  }
  assert.ok((await call(ben)).result);

  assert.equal((await save(ben, { [IDENTITY]: { enabled: false, settings: { email: "ben@secret.example", name: "Benjamin" } } })).status, 200);
  assert.deepEqual(await setup(ben), { first: false, finished: true, missing: { settings: [], access: [] } });

  // What a form refuses is refused from every client, and stays missing.
  for (const settings of [{ name: "E" }, { name: "Eva", email: "eva" }]) assert.equal((await save(eva, { [IDENTITY]: { enabled: true, settings } })).status, 422);

  const table = await people(ana);
  assert.equal(table.status, 200);
  assert.ok(isApiValue("PluginPeople", table.body), JSON.stringify(table.body));
  assert.deepEqual(table.body.people.map(({ user, enabled, finished, missing, unset }) => [user.name, enabled, finished, missing.settings, missing.access, unset]), [
    ["Ana", true, false, ["name"], [], ["name", "email"]],
    ["Ben", true, true, [], [], []],
    ["Eva", true, false, ["name"], [], ["name", "email"]],
  ]);
  assert.ok(table.body.people.every(({ lastSeenAt }) => typeof lastSeenAt === "string"));
  for (const answer of [table.body, await read(ana), await plugin(ana), await read(eva), await plugin(eva)]) assert.equal(/Benjamin|secret\.example/u.test(JSON.stringify(answer)), false, "nobody reads what Ben filled in");
  assert.deepEqual(refusalOf(await people(ben)), [403, "not_owner", undefined]);
  assert.deepEqual(refusalOf(await people(ana, "example.gone")), [409, "unknown_plugin", ["example.gone"]]);
  assert.equal((await people(ana, IDENTITY, { "Kiroshi-Api-Version": "1.2" })).body.error.code, "unsupported_version");

  // Lifted, it is off again for Ben alone, and goes on working for the others.
  await publish({ required: null });
  assert.deepEqual([(await read(ben)).effective.plugins[IDENTITY].enabled, (await read(eva)).effective.plugins[IDENTITY].enabled], [false, true]);
  assert.equal((await plugin(ben)).setup, undefined);
  assert.equal((await call(ben)).error.reason, "plugin_disabled");
  assert.deepEqual((await call(eva)).result, { baseRevision: 3, personalRevision: 0, settings: {}, owner: {} });
});

test("a lock, a requirement and owner values reach a person whose configuration is rolled back, and the backend alone reads owner values", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const [ana, ben] = [await here.session(controller, "owner-1", "Ana"), await here.session(controller, "member-1", "Ben")];
  const { read, plugin, publish, save, call } = requests(controller, ana);
  await here.agent(controller, ana, "a");
  assert.equal((await controller.api("pairings", { method: "POST", session: ben, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
  // One backend of the contract that defines owner settings, and one from before it.
  for (const directory of [identity(here.scratch), writePlugin(here.scratch, "1.0.0", { code: READS_SETTINGS })]) {
    const staged = await stage(controller, ana, { kind: "local", directory });
    assert.equal((await add(controller, ana, requestFor(staged, `add-${staged.manifest.pluginId}`, "everywhere", "off"))).status, 201);
  }
  assert.equal((await save(ben, { [IDENTITY]: { enabled: false, settings: { style: "rich", name: "Benjamin" } }, [PLUGIN]: { enabled: true, settings: { label: "Longer than the team allows" } } })).status, 200);

  const layer = { id: "base", name: "Team base", plugins: { [IDENTITY]: { enabled: false, settings: { style: "plain" } }, [PLUGIN]: { enabled: false } } };
  const project = "the-project-of-the-owners";
  const decided = await publish({ layer, schemas: { [PLUGIN]: { settings: { label: { type: "string", maxLength: 10 } } } }, required: { [IDENTITY]: { settings: ["name"], first: true } }, locked: { [IDENTITY]: ["style"] }, owner: { [IDENTITY]: { project } } });
  const rolledBack = await read(ben);
  assert.deepEqual([rolledBack.session.rolledBack, rolledBack.session.activeBaseRevision, rolledBack.conflicts.map(({ pluginId, setting }) => [pluginId, setting])], [true, decided.revision - 1, [[PLUGIN, "label"]]]);
  const own = rolledBack.effective.plugins[IDENTITY];
  assert.deepEqual([own.enabled, own.settings, own.provenance.settings.style.layerKind], [true, { style: "plain", name: "Benjamin" }, "base"]);
  assert.deepEqual((await plugin(ben)).setup, { first: true, finished: true, missing: { settings: [], access: [] } }, "a conflict elsewhere does not make Ben unfinished");

  for (const target of [{ kind: "controller" }, { kind: "server", environmentId: "env-a" }]) {
    assert.deepEqual((await call(ben, { target })).result, { baseRevision: decided.revision - 1, personalRevision: 1, settings: { style: "plain", name: "Benjamin" }, owner: { project } });
    assert.deepEqual((await call(ben, { id: PLUGIN, target })).result, { baseRevision: decided.revision - 1, personalRevision: 1, settings: { label: "Longer than the team allows" } });
  }
  const preview = (session, body) => controller.api("configuration/preview", { method: "POST", session, body });
  for (const answer of [rolledBack, await plugin(ben), await controller.api("frontend/activation", { session: ben }), await preview(ben, { kind: "personal", layers: [] }), await save(ben, {})]) assert.equal(JSON.stringify(answer).includes(project), false, "no person who is no owner reads the value");
  assert.equal((await read(ana)).base.latest.owner[IDENTITY].project, project);

  // A save beneath the lock keeps the person's value, and lifting the lock brings it back.
  assert.equal((await save(ben, { [IDENTITY]: { enabled: false, settings: { style: "rich" } } })).body.configuration.effective.plugins[IDENTITY].settings.style, "plain");
  await publish({ required: null, locked: null, owner: null });
  const { user } = await read(ben);
  const at = (revision) => controller.extensions.configuration.effectiveSettings(user, revision, IDENTITY).owner;
  assert.deepEqual([at(decided.revision), at(decided.revision + 1)], [{ project }, {}], "a call that started before reads what applied then");
  const { enabled, settings } = (await read(ben)).effective.plugins[IDENTITY];
  assert.deepEqual([enabled, settings], [false, { style: "rich" }]);
});

test("the signed configuration says whether signing in comes first, and a removed plugin leaves nothing that the team decided", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const ana = await here.session(controller, "owner-1", "Ana");
  const watch = await openWatch(controller.origin);
  t.after(() => watch.close?.());
  const asset = async () => JSON.parse((await fetchAsset(controller.origin, "/kiroshi-config.json", watch.identity)).body);
  assert.equal((await asset()).signInRequired, false);
  const staged = await stage(controller, ana, { kind: "local", directory: identity(here.scratch) });
  await add(controller, ana, requestFor(staged, "add-1", "everywhere", "required"));
  const { read, publish } = requests(controller, ana);
  assert.equal((await asset()).signInRequired, true, "required from the start");
  await publish({ required: { [IDENTITY]: { settings: ["name"], first: true } }, locked: { [IDENTITY]: ["style"] }, owner: { [IDENTITY]: { project: "KIR" } }, layer: { id: "base", name: "Team base", plugins: { [IDENTITY]: { enabled: true, settings: { style: "plain" } } } } });
  const required = await asset();
  assert.ok(isApiValue("ServiceConfiguration", required), JSON.stringify(required));
  assert.deepEqual([required.signInRequired, JSON.stringify(required).includes("identity")], [true, false]);

  assert.equal((await controller.api(`plugins/${IDENTITY}`, { method: "DELETE", session: ana })).status, 200);
  const { base } = await read(ana);
  assert.deepEqual([base.latest.revision, base.latest.required, base.latest.locked, base.latest.owner, base.latest.summary], [3, {}, {}, {}, `Removed ${IDENTITY}`]);
  assert.deepEqual(base.latest.layer.plugins[IDENTITY], { enabled: true, settings: { style: "plain" } }, "the team's values are there when it is added again");
  assert.equal((await asset()).signInRequired, false);
  assert.equal((await publish({})).revision, 4, "the next publish is accepted");

  const again = await stage(controller, ana, { kind: "local", directory: identity(here.scratch) });
  assert.equal((await add(controller, ana, requestFor(again, "add-2", "everywhere", "required"))).status, 201);
  await publish({ required: { [IDENTITY]: { settings: [], first: true } } });
  await here.stop(controller);
  controller = await here.again(controller);
  const next = await openWatch(controller.origin);
  t.after(() => next.close?.());
  assert.equal(JSON.parse((await fetchAsset(controller.origin, "/kiroshi-config.json", next.identity)).body).signInRequired, true);
});

test("turning a plugin off for one person leaves another person's views, tools and background work, and a requirement brings back both", async (t) => {
  const here = await world(t);
  let time = Date.now();
  const controller = await here.start({ clock: () => time, jobOptions: { tickIntervalMs: 0 } });
  const [ana, ben, eva] = [await here.session(controller, "owner-1", "Ana"), await here.session(controller, "member-1", "Ben"), await here.session(controller, "member-2", "Eva")];
  const operation = "example.digest/v1/make";
  const directory = writePluginPackage(
    join(here.scratch, "digest"),
    {
      name: "@example/kiroshi-digest",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.digest",
        hostApi: "^1.0.0",
        access: { required: ["connection.call:issues"], optional: ["connection.call"] },
        frontend: { module: "frontend.mjs" },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [{ name: operation, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none", tool: { name: "digest", target: "controller" } }],
          jobs: [{ name: "daily", operation, schedule: { intervalMs: 5_000 }, scope: "user", target: "controller", input: {} }],
        },
      },
    },
    { "frontend.mjs": "export default {};\n", "backend.mjs": "export const invoke = () => [0, {}];\nexport const resume = () => [0, {}];\n" },
  );
  const staged = await stage(controller, ana, { kind: "local", directory });
  assert.equal((await add(controller, ana, requestFor(staged, "add-1", [{ kind: "controller" }]))).status, 201);
  const jobs = new Map();
  for (const session of [ben, eva]) {
    const enabled = await controller.api("jobs", { method: "POST", session, body: { pluginId: "example.digest", job: "daily", startAt: time + 5_000 } });
    assert.equal(enabled.status, 201, JSON.stringify(enabled.body));
    jobs.set(session, enabled.body.instanceId);
  }
  const { plugin, publish, save } = requests(controller, ana);
  assert.deepEqual((await plugin(ana, "example.digest")).people, { using: 3, total: 3 });
  /** Whether each person has the plugin's view and its tool, and how its latest background run ended for them. */
  const has = async () => {
    time += 5_000;
    await controller.extensions.jobs.tick(time);
    return Promise.all([ben, eva].map(async (session) => {
      const views = (await controller.api("frontend/activation", { session })).body.plugins;
      const listed = await fetch(new URL("/mcp", controller.origin), { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      const { records } = (await controller.v1(`jobs/${encodeURIComponent(jobs.get(session))}/records`, { session })).body;
      return [views.length, (await listed.json()).result.tools.length, records.toSorted((a, b) => a.dueAt.localeCompare(b.dueAt)).at(-1).state];
    }));
  };
  const [works, off] = [[1, 1, "completed"], [0, 0, "denied"]];
  assert.deepEqual(await has(), [works, works]);
  assert.equal((await save(ben, { "example.digest": { enabled: false } })).status, 200);
  assert.deepEqual(await has(), [off, works]);
  await publish({ required: { "example.digest": { settings: [], first: false } } });
  assert.deepEqual(await has(), [works, works]);
  assert.deepEqual((await plugin(ben, "example.digest")).setup, { first: false, finished: true, missing: { settings: [], access: [] } });
  await publish({ required: null });
  assert.deepEqual(await has(), [off, works]);
});

test("the catalog, staged package and installed plugin disclose the same icon and uses without approval controls", async (t) => {
  const here = await world(t);
  const npm = await startNpm(t);
  const controller = await here.start();
  const session = await here.session(controller, "owner-1", "Ana");
  const icon = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  const uses = ["config.read", "agent.tools"];
  npm.publish(writePlugin(here.scratch, "1.0.0", { keywords: ["kiroshi-plugin"], manifest: { access: undefined, icon, uses }, backend: { backendContract: "1.6" } }));
  const body = { source: "npm", packageName: "@example/kiroshi-links", version: "1.0.0" };
  const headers = { "Kiroshi-Api-Version": "1.6" };
  const catalog = await controller.api("plugin-catalog", { session, headers });
  const earlier = await controller.api("plugins/stage", { method: "POST", session, headers: { "Kiroshi-Api-Version": "1.5" }, body });
  assert.deepEqual(earlier.body.access, { required: uses, optional: [] });
  assert.deepEqual(earlier.body.suggestedRequired, []);
  const staged = await stage(controller, session, body);
  assert.equal("access" in staged, false);
  assert.equal((await add(controller, session, requestFor(staged, "add-1", "everywhere", "off"))).status, 201);
  const installed = (await controller.api("plugins", { session, headers })).body.plugins[0];
  for (const plugin of [catalog.body.plugins[0], staged.plugin, installed]) {
    assert.deepEqual(plugin.uses, uses);
    assert.equal(plugin.icon, icon);
    assert.equal("access" in plugin || "userGrants" in plugin, false);
  }
  assert.equal(installed.use, "off");
  const legacy = (await controller.api("plugins", { session })).body.plugins[0];
  assert.deepEqual([legacy.access, legacy.userGrants], [{ required: [], optional: [] }, []]);
});
