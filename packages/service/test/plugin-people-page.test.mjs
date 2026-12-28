// The plugin's People form publishes through the real Controller, with the same API calls as the browser.
import assert from "node:assert/strict";
import { test } from "node:test";

import { world, writePlugin } from "./support/adding.mjs";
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
