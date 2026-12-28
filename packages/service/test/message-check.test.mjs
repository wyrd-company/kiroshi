// The permission to check messages, from the owner's list of what a plugin wants to the window: the real
// activation runtime against a running Controller, with the package that docs/user/check-messages.md builds.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import WebSocket from "ws";

import { accessText, codeCanRead } from "../src/extensions/ui/words.js";
import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { APP, signIn } from "./support/extensions.mjs";
import { applyOwnerChange, installLocalPlugin, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const PLUGIN = "example.freeze";
const WORDS = "See when you send a message, and hold it back. Kiroshi does not give it the message";
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-message-check-"));
const repository = new URL("../../../", import.meta.url);
let provider;
let controller;
let owner;
let member;
let runtime;
let directory;

before(async () => {
  provider = await startOidcProvider();
  controller = await startController({ scratch, provider });
  provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
  owner = (await signIn(controller, provider)).done.body.session;
  provider.setUser({ sub: "member-1", name: "Ben Member", email: "ben@example.com" });
  member = (await signIn(controller, provider)).done.body.session;
  cpSync(new URL("packages/frontend-extensions/src/", repository), join(scratch, "frontend-extensions"), { recursive: true });
  cpSync(new URL("packages/frontend-extensions/test/support/fake-dom.ts", repository), join(scratch, "fake-dom.ts"));
  cpSync(new URL("derivation/web/kiroshi/", repository), join(scratch, "host"), { recursive: true });
  const load = (path) => import(pathToFileURL(join(scratch, path)).href);
  const [extensions, registry, activation, status, dom] = await Promise.all(["frontend-extensions/index.ts", "host/registry-store.ts", "host/activation.ts", "host/plugin-status.ts", "fake-dom.ts"].map(load));
  runtime = { ...extensions, ...registry, ...activation, ...dom, wordsInSettings: status.accessText };

  const guide = readFileSync(new URL("docs/user/check-messages.md", repository), "utf8");
  const block = (start) => new RegExp(`\`\`\`(?:json|js)\\n(${start}[\\s\\S]*?)\`\`\``, "u").exec(guide)?.[1] ?? assert.fail(`the guide has no block starting ${start}`);
  directory = writePluginPackage(join(scratch, "freeze"), JSON.parse(block("\\{")), { "frontend.mjs": block("// frontend\\.mjs") });
  await installLocalPlugin(controller, owner, directory);
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "freeze", plugins: [PLUGIN] });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "freeze", selector: { kind: "controller" } });
});

after(async () => {
  await controller?.stop();
  await provider?.close();
  rmSync(scratch, { recursive: true, force: true });
});

test("the owner's pages and the user's settings say what Kiroshi gives the plugin, in the same words, and the owner's what its code can do", async () => {
  const { body } = await controller.api("plugins", { session: owner });
  const plugin = body.plugins.find(({ pluginId }) => pluginId === PLUGIN);
  const { access } = plugin;
  assert.deepEqual(access.required.map((name) => accessText(name, PLUGIN)), [WORDS]);
  assert.deepEqual(access.required.map((name) => runtime.wordsInSettings(name, PLUGIN)), [WORDS]);
  assert.match(JSON.stringify(codeCanRead(plugin, [])), /In T3 Code, it can do everything that T3 Code's own window can do\./u);
});

test("the plugin is asked about a message only while the user allows it", async (t) => {
  const watch = await openWatch(controller.origin);
  t.after(() => watch.close());
  const view = await controller.api("configuration", { session: member });
  const saved = await controller.api("configuration/personal", {
    method: "PUT",
    session: member,
    body: { expectedRevision: view.body.personal.revision, layers: [{ id: "personal", name: "Personal", plugins: { [PLUGIN]: { enabled: true, settings: { until: "2999-01-01" } } } }] },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  const memory = new Map();
  const activation = runtime.createLiveActivation({
    storage: { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value), removeItem: (key) => memory.delete(key) },
    fetch: async (input, init = {}) => {
      const url = String(input);
      if (url !== "/kiroshi-config.json") return fetch(url, { ...init, headers: { Origin: APP, ...init.headers } });
      const asset = await fetchAsset(controller.origin, url, watch.identity);
      return new Response(asset.body, { status: asset.status, headers: { "Content-Type": asset.type } });
    },
    webSocket: (url) => new WebSocket(url, { headers: { Origin: APP } }),
    loadModule: () => import(pathToFileURL(join(directory, "frontend.mjs")).href),
    onDefinitionsChange: runtime.setKiroshiDefinitions,
  });
  t.after(() => activation.close());
  await activation.start();
  await activation.setSession(member);
  const checks = () => runtime.getKiroshiRegistry().contributions("message-check");
  const grants = (method) => controller.api(`plugins/${PLUGIN}/grants`, { method, session: member, body: { access: ["message.check"] } });
  assert.equal(activation.getState().status, "signed-in", activation.getState().lastError ?? "");
  assert.equal(checks().length, 0, "nobody allowed it yet");

  assert.equal((await grants("POST")).status, 200);
  await activation.refresh();
  assert.equal(checks().length, 1);
  const thread = { environmentId: "server", threadId: "thread" };
  const message = runtime.createCheckedMessage({ messageId: "message", thread, project: { environmentId: "server", projectId: "project" }, isServerThread: true, providerInstanceId: "codex", model: "gpt", delivery: "new-turn" });
  const ask = () => runtime.askMessageChecks([{ check: checks()[0], message }], { contextFor: ({ pluginId }) => ({ getSettings: () => activation.pluginSettings(pluginId) }), signal: new AbortController().signal, onError: ({ error }) => assert.fail(error) });
  await waitFor(() => activation.pluginSettings(PLUGIN) !== null, { label: "the user's settings" });
  assert.equal((await ask())?.message, message, "the guide's plugin asks during the freeze");

  const errors = [];
  const { fake, element } = runtime.fakeContainer();
  const calls = [];
  const scope = (extra) => runtime.createMessageCheckScope({ thread, project: null, isServerThread: true, limitReached: false, message: null, ...extra });
  const hosted = runtime.hostView(checks()[0], {
    element,
    scope: scope(),
    host: { getSettings: () => activation.pluginSettings(PLUGIN), reportError: (text) => errors.push(text), show: () => {}, close: () => calls.push("close"), send: async (options) => (calls.push(options), { ok: true }) },
    onError: ({ error }) => errors.push(error),
  });
  const buttons = () => fake.descendants().filter(({ tagName }) => tagName === "BUTTON");
  assert.equal(buttons().length, 0);
  hosted.update(scope({ message }));
  assert.deepEqual(buttons().map(({ textContent }) => textContent), ["Send anyway", "Back to the message"]);
  for (const button of buttons()) button.click();
  hosted.update(scope({ message: runtime.createCheckedMessage({ ...message, delivery: "running-turn" }) }));
  assert.deepEqual(buttons().map(({ textContent }) => textContent), ["Hide"]);
  assert.deepEqual(calls, [{ messageId: "message" }, "close"]);
  hosted.dispose();
  assert.deepEqual(errors, []);

  assert.equal((await grants("DELETE")).status, 200);
  await activation.refresh();
  assert.equal(checks().length, 0, "taking the permission back ends it");
});
