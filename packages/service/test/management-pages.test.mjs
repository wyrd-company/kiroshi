// The Controller's Servers and Activity pages in a small fake DOM against a running Controller.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createManagementPages } from "../src/extensions/ui/management-pages.js";
import { add, PLUGIN, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { fakeDocument, FakeElement } from "./support/fake-dom.mjs";
import { waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const configuration = { title: "Link Titles", settings: { when: { type: "string", title: "When to look", enum: ["on-thread-open", "on-demand"] } } };

/** An owner's window on one of these pages. */
async function open(t, controller, session, address) {
  const page = new FakeElement("main");
  const all = () => [...page.all(), ...document.body.all()];
  const globals = { document: fakeDocument((id) => all().find((element) => element.id === id) ?? null), location: { origin: controller.origin } };
  for (const [name, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]));
  }
  const { body: known } = await controller.api("configuration", { session });
  const api = async (path, options) => {
    const { status, body } = await controller.api(path, { ...options, headers: { "Kiroshi-Api-Version": "1.3", ...options?.headers }, session });
    return { status, ok: status < 400, body };
  };
  await createManagementPages({ page, api, configuration: () => known, showToast() {}, showWaiting() {} }).open(address);
  return { all, text: () => [page, document.body].map(({ textContent }) => textContent).join(" "), byId: (id) => document.getElementById(id) };
}

const count = (text, words) => text.split(words).length - 1;

test("Servers names a server that is still on an older Kiroshi, and an opened one shows its plugins once and no IDs", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const old = await here.agent(controller, owner, "a");
  const current = await here.agent(controller, owner, "b");
  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { manifest: { configuration } }) });
  assert.equal((await add(controller, owner, requestFor(staged, "add-links"))).status, 201);
  await waitFor(() => [old, current].every(({ agent }) => agent.status().activePlugins.length === 1), { label: "the plugin on both" });
  for (const one of [old.agent, current.agent, controller]) await here.stop(one);
  const file = join(controller.state, "controller", "agents.json");
  const records = JSON.parse(readFileSync(file, "utf8"));
  records.agents.find(({ agentId }) => agentId === old.agentId).runtime.kiroshi = "0.1.0";
  writeFileSync(file, JSON.stringify(records));
  controller = await here.again(controller);

  const page = await open(t, controller, owner, "/controller/servers");
  const row = (name) => page.all().find(({ tagName, textContent }) => tagName === "li" && textContent.startsWith(name)).textContent;
  assert.match(row("server-a"), /Kiroshi 0\.1\.0 when it was last here.*Update it once on the server itself/u);
  assert.doesNotMatch(row("server-b"), /when it was last here/u);
  for (const { agentId } of [old, current]) assert.equal(count(page.text(), agentId), 0);
  assert.doesNotMatch(page.text(), /env-[ab]|example\.links/u);
  assert.equal(count(row("server-a"), "Link Titles"), 1);
});

test("approving a server says once what the code can do there", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  for (const [pluginId, title] of [[PLUGIN, "Link Titles"], ["example.other", "Other Things"]]) {
    const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { pluginId, name: `@example/${pluginId}`, manifest: { configuration: { title, settings: {} } } }) });
    assert.equal((await add(controller, owner, requestFor(staged, pluginId))).status, 201);
  }
  const { agentId } = await here.waiting(controller, "a");
  const page = await open(t, controller, owner, "/controller/servers");
  page.byId(`approve-${agentId}`).press();
  await waitFor(() => page.text().includes("What will run here"), { label: "the approval" });
  assert.match(page.text(), /Link Titles 1\.0\.0Other Things 1\.0\.0Their code runs with Kiroshi's own rights\./u);
  assert.doesNotMatch(page.text(), /can read/u);

  // A plugin with only a browser part runs no code on the server.
  const staged = await stage(controller, owner, { kind: "local", directory: writePluginPackage(join(here.scratch, "window"), { name: "@example/window", version: "1.0.0", type: "module", kiroshi: { pluginId: "example.window", hostApi: "^1.0.0", places: ["server"], configuration: { title: "Window Only", settings: {} }, frontend: { module: "frontend.mjs" } } }, { "frontend.mjs": "export default {};\n" }) });
  assert.equal((await add(controller, owner, requestFor(staged, "add-window"))).status, 201);
  const mixed = await open(t, controller, owner, "/controller/servers");
  mixed.byId(`approve-${agentId}`).press();
  await waitFor(() => mixed.text().includes("What will run here"), { label: "the next approval" });
  assert.match(mixed.text(), /Window Only 1\.0\.0The code of Link Titles and Other Things runs with Kiroshi's own rights\./u);
});

test("Activity says plugins and choices in words", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  await here.agent(controller, owner, "a");
  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { manifest: { configuration } }) });
  assert.equal((await add(controller, owner, requestFor(staged, "add-links"))).status, 201);
  const { layer, revision } = (await controller.api("configuration", { session: owner })).body.base.latest;
  const changed = { ...layer, plugins: { ...layer.plugins, [PLUGIN]: { enabled: true, settings: { when: "on-thread-open" } } } };
  const saved = await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: revision, summary: `Changed the settings of ${PLUGIN}`, layer: changed, locked: { [PLUGIN]: [] }, required: { [PLUGIN]: { settings: [], first: true } } } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));

  // A short ID is not the end of another word.
  const short = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { pluginId: "hanged", name: "@example/hanged", manifest: { configuration: { title: "Short Name", settings: {} } } }) });
  assert.equal((await add(controller, owner, requestFor(short, "add-hanged"))).status, 201);

  const page = await open(t, controller, owner, "/controller/activity");
  for (const details of page.all().filter(({ tagName }) => tagName === "details")) {
    details.open = true;
    details.listeners.get("toggle")({ currentTarget: details });
  }
  await waitFor(() => page.text().includes("When to look"), { label: "the changes" });
  assert.match(page.text(), /Changed the settings of Link Titles/u);
  assert.match(page.text(), /Link Titles, When to lookNot set → On thread open/u);
  assert.match(page.text(), /Link Titles, Required/u);
  assert.doesNotMatch(page.text(), /Same for everyone/u);
  assert.doesNotMatch(page.text(), /can read everything/u);
  const addition = page.all().find(({ tagName, textContent }) => tagName === "details" && textContent.startsWith("Added Link Titles"));
  await waitFor(() => addition.textContent.includes("Go back to before this change"), { label: "the addition details" });
  assert.equal(count(addition.textContent, "Link Titles 1.0.0"), 1);
  assert.match(addition.textContent, /Link Titles 1\.0\.0 on Kiroshi Controller and server-a.*Go back to before this change/u);
  assert.doesNotMatch(page.text(), /example\.links|on-thread-open/u);
});

test("Servers warns about missing local access only where an assigned plugin offers tools", async (t) => {
  const here = await world(t);
  here.servers.connector.localSession = async () => { throw new Error("No local access"); };
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  await here.agent(controller, owner, "a");
  const servers = () => open(t, controller, owner, "/controller/servers");
  assert.doesNotMatch((await servers()).text(), /No tools for coding agents/u);
  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", {
    manifest: { configuration, access: undefined, uses: ["config.read", "agent.tools"] }, backend: { backendContract: "1.6" },
  }) });
  assert.equal((await add(controller, owner, requestFor(staged, "add-links"))).status, 201);
  assert.match((await servers()).text(), /No tools for coding agents/u);
});
