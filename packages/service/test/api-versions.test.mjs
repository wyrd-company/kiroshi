// What a Controller of API 1.3 makes of callers from before it, and who reads what an owner decided.
import assert from "node:assert/strict";
import { test } from "node:test";

import { add, PLUGIN, refusalOf, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";

const as = (version) => ({ "Kiroshi-Api-Version": version });
const PROJECT = "the-owners-own-project";
const SETTING = "The owners' own setting";

test("a caller of API 1.2 goes on as before, and only service owners read owner settings and their values", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  const configuration = { settings: { label: { type: "string" }, name: { type: "string", own: true, suggest: "account.name" } }, suggestedRequired: ["name"], ownerSettings: { project: { type: "string", title: SETTING, minLength: 2 } } };
  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { manifest: { configuration }, backend: { backendContract: "1.4" } }) });

  // API 1.2 defines neither a required plugin nor another source than npm. In API 1.3 a source is served once an owner added it.
  assert.deepEqual(refusalOf(await add(controller, owner, requestFor(staged, "add-1", "everywhere", "required"), as("1.2"))), [400, "malformed_request", undefined], "a requirement is never dropped without a word");
  for (const [version, refusal] of [["1.2", [400, "malformed_request", undefined]], ["1.3", [409, "unknown_source", ["github:acme-robotics"]]]]) {
    const listed = await controller.api("plugins/stage", { method: "POST", session: owner, headers: as(version), body: { source: "github:acme-robotics", packageName: "@example/kiroshi-links", version: "1.0.0" } });
    assert.deepEqual(refusalOf(listed), refusal, "a package of another source is never looked for on npm");
  }
  assert.deepEqual((await controller.api("plugins", { session: owner })).body.plugins, []);
  assert.equal((await add(controller, owner, requestFor(staged, "add-1"), as("1.3"))).status, 201);

  const publish = (body) => controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: 1, ...body } });
  const read = async (session) => (await controller.api("configuration", { session })).body;
  const { layer } = (await read(owner)).base.latest;
  const refused = await publish({ layer, owner: { [PLUGIN]: { project: "x" } } });
  assert.deepEqual([refused.status, refused.body.error.conflicts.map(({ code, decision, setting }) => [code, decision, setting])], [422, [["invalid_schema", "owner", "project"]]]);
  assert.equal((await publish({ layer, owner: { [PLUGIN]: { project: PROJECT } }, locked: { [PLUGIN]: ["label"] } })).status, 201);
  // The page of an earlier version sends the layer alone.
  assert.equal((await publish({ expectedRevision: 2, layer })).status, 201);

  const { base } = await read(owner);
  assert.deepEqual([base.latest.revision, base.latest.owner, base.latest.locked], [3, { [PLUGIN]: { project: PROJECT } }, { [PLUGIN]: ["label"] }]);
  const saved = await controller.api("configuration/personal", { method: "PUT", session: member, body: { expectedRevision: 0, layers: [{ id: "personal", name: "Personal", plugins: { [PLUGIN]: { enabled: true, settings: { name: "Ben" } } } }] } });
  assert.equal(saved.status, 200);
  const plugins = async (session) => (await controller.api("plugins", { session })).body;
  for (const answer of [await read(member), saved.body, await plugins(member)]) for (const kept of [PROJECT, SETTING, "ownerSettings"]) assert.equal(JSON.stringify(answer).includes(kept), false, `a member reads ${kept}`);
  for (const answer of [await read(owner), await plugins(owner)]) assert.equal(JSON.stringify(answer).includes(SETTING), true, "an owner reads what the settings are");
  assert.deepEqual((await read(member)).base.latest.locked, { [PLUGIN]: ["label"] }, "a person reads what is locked");

  for (const version of ["1.2", "1.3"]) {
    const { socket, send, next } = await openEvents(controller);
    t.after(() => socket.close());
    send({ type: "hello", apiVersion: version, session: member });
    assert.equal((await next(({ type }) => type === "welcome")).apiVersion, version);
    send({ type: "subscribe", subscriptionId: "plugins", topic: "plugins" });
    const { type, error } = await next(({ subscriptionId }) => subscriptionId === "plugins");
    assert.deepEqual([type, error?.reason], version === "1.3" ? ["subscribed", undefined] : ["subscription_ended", "malformed_request"], "the topic came with API 1.3");
  }
});

test("only an owner's connection of API 1.7 listens for updates of servers", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  const listen = async (apiVersion, session) => {
    const { socket, send, next } = await openEvents(controller);
    t.after(() => socket.close());
    send({ type: "hello", apiVersion, session });
    await next(({ type }) => type === "welcome");
    send({ type: "subscribe", subscriptionId: "servers", topic: "servers" });
    const { type, error } = await next((message) => message.type !== "welcome");
    return [type, error?.reason];
  };
  assert.deepEqual(await listen("1.7", owner), ["subscribed", undefined]);
  assert.deepEqual(await listen("1.7", member), ["subscription_ended", "not_owner"]);
  assert.deepEqual(await listen("1.6", owner), ["error", "malformed_request"]);
});

test("a caller of API 1.2 that adds a newer version leaves what the team requires, and one of API 1.3 says what it wants", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  const own = { type: "string", own: true };
  const configuration = { settings: { label: { type: "string" }, name: own, email: own }, suggestedRequired: ["name"] };
  const update = async (version, use, apiVersion) => {
    const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, version, { manifest: { configuration }, backend: { backendContract: "1.4" } }) });
    const added = await add(controller, owner, requestFor(staged, `add-${version}`, "everywhere", use), as(apiVersion));
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const { base } = (await controller.api("configuration", { session: member })).body;
    const [plugin] = (await controller.api("plugins", { session: member, headers: as(apiVersion) })).body.plugins;
    assert.equal(plugin.version, version);
    return [base.latest.required?.[PLUGIN], base.latest.locked, plugin.setup];
  };
  assert.deepEqual((await update("1.0.0", "required", "1.3"))[0], { settings: [], first: true });
  const [required, locked] = [{ settings: ["name", "email"], first: true }, { [PLUGIN]: ["label"] }];
  const { layer } = (await controller.api("configuration", { session: owner })).body.base.latest;
  assert.equal((await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: 1, layer, required: { [PLUGIN]: required }, locked } })).status, 201);

  const setup = { first: true, finished: true, missing: { settings: [], access: [] } };
  for (const [version, use, apiVersion] of [["1.1.0", "on", "1.2"], ["1.2.0", "off", "1.2"], ["1.3.0", "required", "1.3"]]) {
    assert.deepEqual(await update(version, use, apiVersion), [{ settings: [], first: true }, locked, setup], `${use} from API ${apiVersion}`);
  }
  assert.deepEqual(await update("1.4.0", "on", "1.3"), [undefined, locked, undefined], "it says that people can turn it off again");
});
