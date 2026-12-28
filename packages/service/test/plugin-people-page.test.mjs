// The plugin's People form publishes through the real Controller, with the same API calls as the browser.
import assert from "node:assert/strict";
import { test } from "node:test";

import { world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";
import { openWindow } from "./support/pages.mjs";
import { installLocalPlugin, waitFor } from "./support/policy-helpers.mjs";

const PLUGIN = "example.links";
const ADDRESS = `/controller/plugins/${PLUGIN}`;
const configuration = {
  title: "Link Titles",
  settings: {
    name: { type: "string", title: "Display name", own: true },
    email: { type: "string", title: "Work email", own: true },
    greeting: { type: "string", title: "Greeting" },
  },
  suggestedRequired: ["name"],
};

test("the People form keeps concurrent edits and sends a required map only when it changes", async (t) => {
  const here = await world(t);
  const controller = await here.start({ owners: ["owner-1", "owner-2"] });
  const ana = await here.session(controller, "owner-1", "Ana");
  const dev = await here.session(controller, "owner-2", "Dev");
  const ben = await here.session(controller, "ben", "Ben");
  await installLocalPlugin(controller, ana, writePlugin(here.scratch, "1.0.0", { manifest: { configuration }, backend: { backendContract: "1.4" } }));
  const base = async () => (await controller.api("configuration", { session: ana })).body.base.latest;
  let lost = false;
  const window = await openWindow(t, {
    async api(path, options) {
      const answer = await controller.api(path, options);
      if (lost && path === "configuration/base") {
        lost = false;
        throw new TypeError("The save succeeded but its answer was lost.");
      }
      return answer;
    },
  }, ana);
  await window.go(`${ADDRESS}/settings`);
  await window.follow("Choose which ones are required");
  const at = (id) => window.byId(id);
  const published = () => window.sent.filter(({ path }) => path === "configuration/base").at(-1).body;
  const save = async () => {
    at("save-people").press();
    await window.says("Saved. It applies to everyone now.");
  };

  at("use-on").choose();
  await save();
  assert.equal(Object.hasOwn(published(), "required"), false);
  await window.says("Hasn't allowed it yet");
  assert.equal((await controller.api(`plugins/${PLUGIN}/grants`, { method: "POST", session: dev, body: { access: ["config.read"] } })).status, 200);
  await window.refresh();
  await window.says("Using it");

  at("use-required").choose();
  assert.equal(at("require-name").checked, true);
  assert.equal(at("require-email").checked, false);
  assert.equal(at("require-greeting"), null);
  assert.equal(at("setup-remind").checked, true);
  await window.says("3 of 3 people will be asked to set it up.", "The bundled frontend, the mobile app and other clients never show it.");
  at("require-email").choose();
  at("setup-first").choose();

  const { revision, layer } = await base();
  const other = await controller.api("configuration/base", {
    method: "POST",
    session: dev,
    body: { expectedRevision: revision, layer: { ...layer, plugins: { ...layer.plugins, [PLUGIN]: { enabled: true, settings: { greeting: "Welcome" } } } } },
  });
  assert.equal(other.status, 201);
  at("save-people").press();
  await window.says("Another owner saved first", "Look at the current choices, then save again.", "On for everyone.");
  assert.ok(at("use-required").checked && at("require-email").checked && at("setup-first").checked);
  assert.equal((await base()).required?.[PLUGIN], undefined);

  at("save-people").press();
  await window.says("see the setup now, or when they open T3 Code.");
  const required = { settings: ["name", "email"], first: true };
  assert.deepEqual((await base()).required[PLUGIN], required);
  assert.deepEqual((await base()).layer.plugins[PLUGIN].settings, { greeting: "Welcome" });
  await window.says("Needs setup", "Still needs to fill in Display name and Work email.", "Still needs to allow Read your settings for this plugin.");

  at("use-off").choose();
  lost = true;
  await save();
  assert.equal(lost, false);
  assert.doesNotMatch(window.text(), /Could not (?:confirm|save)/u);
  assert.deepEqual(published().required, {});
  assert.equal((await base()).required?.[PLUGIN], undefined);
  assert.equal((await base()).layer.plugins[PLUGIN].enabled, false);
  await waitFor(() => window.find("th", "State"), { label: "the table reflects the saved use" });

  await window.says("Turned off");

  const member = await controller.api("plugins/example.links/people", { session: ben, headers: { "Kiroshi-Api-Version": "1.3" } });
  assert.equal(member.status, 403);
});

test("live changes by another owner show what is in force without losing the open draft", async (t) => {
  const here = await world(t);
  const controller = await here.start({ owners: ["owner-1", "owner-2"] });
  const ana = await here.session(controller, "owner-1", "Ana");
  const dev = await here.session(controller, "owner-2", "Dev");
  await installLocalPlugin(controller, ana, writePlugin(here.scratch, "1.0.0", { manifest: { configuration }, backend: { backendContract: "1.4" } }));

  const latest = async () => (await controller.api("configuration", { session: ana })).body.base.latest;
  async function publishUse(session, enabled, requirement) {
    const { layer, revision, required } = await latest();
    const requirements = { ...required };
    if (requirement) requirements[PLUGIN] = requirement;
    else delete requirements[PLUGIN];
    const publication = await controller.api("configuration/base", {
      method: "POST",
      session,
      body: {
        expectedRevision: revision,
        layer: { ...layer, plugins: { ...layer.plugins, [PLUGIN]: { ...layer.plugins[PLUGIN], enabled } } },
        required: requirements,
      },
    });
    assert.equal(publication.status, 201, JSON.stringify(publication.body));
    return publication.body.published.revision;
  }

  await publishUse(ana, true, { settings: ["name"], first: true });
  const window = await openWindow(t, controller, ana);
  await window.go(`${ADDRESS}/people`);
  const events = await openEvents(controller, { origin: controller.origin });
  t.after(() => events.socket.close());
  events.send({ type: "hello", apiVersion: "1.3", session: ana });
  events.send({ type: "subscribe", subscriptionId: "configuration", topic: "configuration" });
  assert.ok(await events.next(({ type, subscriptionId }) => type === "subscribed" && subscriptionId === "configuration"));

  const at = (id) => window.byId(id);
  at("require-email").choose();
  for (const [enabled, shown] of [[true, "On for everyone."], [false, "People turn it on."]]) {
    const revision = await publishUse(dev, enabled);
    // The Controller page reloads configuration when its WebSocket announces a new team revision.
    assert.ok(await events.next(({ event }) => event?.topic === "configuration" && event.baseRevision === revision));
    await window.refresh();
    await window.says("Another owner saved first", `In force now. ${shown}`, "then save again.");
    assert.ok(at("use-required").checked && at("require-email").checked && at("setup-first").checked);
    assert.equal((await latest()).required?.[PLUGIN], undefined);
  }

  at("save-people").press();
  await window.says("see the setup now, or when they open T3 Code.");
  assert.deepEqual((await latest()).required[PLUGIN], { settings: ["name", "email"], first: true });
  assert.doesNotMatch(window.text(), /Another owner saved first/u);
});
