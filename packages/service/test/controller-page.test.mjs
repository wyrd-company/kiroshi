// The Controller page's own script (`/controller/app.js`), run in a small fake DOM against delayed
// answers: whatever order they arrive in, the page ends on the newest configuration of its session.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fakeDocument, FakeElement, fakeWindow } from "./support/fake-dom.mjs";

let instances = 0;

const configuration = (revision, layers = [], { owner = false, baseRevision = 1, baseLayer = { id: "base", plugins: {} }, baseSchemas = {} } = {}) => ({
  user: { userId: "ana", name: "Ana", owner },
  base: { latest: { revision: baseRevision, summary: "", layer: baseLayer, schemas: baseSchemas }, history: [] },
  session: {
    pinnedBaseRevision: baseRevision,
    activeBaseRevision: baseRevision,
    targetBaseRevision: baseRevision,
    latestBaseRevision: baseRevision,
    updatePending: false,
    rolledBack: false,
  },
  personal: { revision, layers },
  effective: { plugins: {} },
  conflicts: [],
  pendingConflicts: [],
});

const settle = () => new Promise((done) => setImmediate(done));

async function mountControllerPage(section = "personal", { pluginRequests = false } = {}) {
  const pathname = section.startsWith("/") ? section : `/controller/advanced/${section}`;
  const elements = new Map();
  const element = (id) => elements.get(id) ?? elements.set(id, new FakeElement()).get(id);
  const sockets = [];
  /** Requests waiting for `answer`, oldest first. */
  const waiting = [];
  const intervals = new Map();

  class FakeSocket extends FakeElement {
    constructor() {
      super();
      this.sent = [];
      sockets.push(this);
    }
    send(message) {
      this.sent.push(JSON.parse(message));
    }
    close() {}
    receive(message) {
      this.listeners.get("message")({ data: JSON.stringify(message) });
    }
  }

  const stored = new Map([["kiroshi.controller.session", "session-1"]]);
  Object.assign(globalThis, {
    document: fakeDocument(element),
    window: { ...fakeWindow(), setInterval: (callback, delay) => intervals.set(delay, callback) },
    history: { pushState() {}, replaceState() {} },
    sessionStorage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => stored.set(key, value),
      removeItem: (key) => stored.delete(key),
    },
    location: { href: `http://127.0.0.1:1${pathname}`, pathname },
    WebSocket: FakeSocket,
    fetch: (path, { method, body, headers }) =>
      pluginRequests || path.startsWith("/api/configuration") || path.startsWith("/api/auth")
        ? new Promise((respond) => waiting.push({ path, method, body, headers, respond }))
        : Promise.resolve({ status: 503, ok: false, json: async () => null }),
  });
  element("personal-layer-editor").hidden = true;
  await import(`../src/extensions/ui/app.js?instance=${++instances}`);

  /** Answers one waiting request. */
  async function answer(request, body, status = 200) {
    waiting.splice(waiting.indexOf(request), 1);
    request.respond({ status, ok: status < 400, json: async () => body });
    await settle();
  }

  const reads = () => waiting.filter(({ path, method }) => path === "/api/configuration" && method === "GET");
  const put = () => waiting.find(({ path, method }) => path === "/api/configuration/personal" && method === "PUT");
  const postBase = () => waiting.find(({ path, method }) => path === "/api/configuration/base" && method === "POST");
  const shown = () => element("stat-personal-rev").textContent;
  const layersShown = () => element("personal-layers-list").children.map(({ dataset }) => dataset.layerId);
  const layerButton = (layerId, label) => {
    const row = element("personal-layers-list").children.find(({ dataset }) => dataset.layerId === layerId);
    assert.ok(row, `layer row ${layerId} not rendered`);
    const btn = row.children[1].children.find(({ textContent }) => textContent === label);
    assert.ok(btn, `button ${label} not found on layer ${layerId}`);
    return btn;
  };
  const cleanup = () => {
    element("toast-dismiss").listeners.get("click")();
  };

  return { element, sockets, waiting, answer, reads, put, postBase, shown, layersShown, layerButton, cleanup, intervals };
}

test("the visible People table refreshes while the owner keeps editing", async () => {
  const pluginId = "example.links";
  const path = `/api/plugins/${pluginId}/people`;
  const { element, waiting, answer, reads, intervals } = await mountControllerPage(`/controller/plugins/${pluginId}/people`, { pluginRequests: true });
  const view = element("plugins-view");
  const config = { ...configuration(1, [], { owner: true }), schemas: { [pluginId]: { settings: {} } } };
  config.base.latest.required = { [pluginId]: { settings: [], first: false } };
  const roster = (finished) => ({
    people: [{ user: { userId: "ben", name: "Ben" }, enabled: true, finished, missing: { settings: [], access: [] }, unset: [] }],
  });
  const take = (path) => waiting.find((request) => request.path === path);
  await answer(reads()[0], config);
  assert.equal(take("/api/plugins").headers["Kiroshi-Api-Version"], "1.6", "the Controller page keeps the plugin API version");
  await answer(take("/api/plugins"), { plugins: [{ pluginId, packageName: "example-links", configuration: { title: "Link Titles" } }] });
  await answer(take("/api/v1/policies"), { policies: [], bindings: [] });
  await answer(take(path), roster(false));
  assert.match(view.textContent, /BenNeeds setup/u);

  const first = [...view.all()].find(({ id }) => id === "setup-first");
  first.focus();
  first.choose();
  const tick = intervals.get(30_000);
  assert.equal(typeof tick, "function");
  document.hidden = true;
  tick();
  document.hidden = false;
  view.hidden = true;
  tick();
  view.hidden = false;
  assert.equal(take(path), undefined);

  tick();
  await answer(take(path), null, 503);
  assert.match(view.textContent, /BenNeeds setup/u);
  assert.doesNotMatch(view.textContent, /Could not load/u);

  tick();
  await answer(take(path), roster(true));
  assert.match(view.textContent, /BenFinished/u);
  assert.equal(first.checked, true);
  assert.equal(document.activeElement, first);
  assert.equal(take("/api/configuration/base"), undefined);
});

test("the Controller page shows the newest configuration whatever order answers arrive in", async () => {
  const { element, sockets, waiting, answer, reads, put, shown, layersShown, cleanup } = await mountControllerPage();
  await answer(reads()[0], configuration(1));
  assert.equal(shown(), "rev 1");

  // A change between the first read and the subscription is read once the subscription starts.
  const [socket] = sockets;
  socket.receive({ type: "welcome" });
  assert.equal(socket.sent.at(-1).topic, "configuration");
  socket.receive({ type: "subscribed" });
  assert.equal(reads().length, 1);
  await answer(reads()[0], configuration(2));
  assert.equal(shown(), "rev 2");

  // The older of two reads answers last.
  socket.receive({ type: "event" });
  socket.receive({ type: "event" });
  const [older, newer] = reads();
  await answer(newer, configuration(4));
  await answer(older, configuration(3));
  assert.equal(shown(), "rev 4");

  // Another window saves while this page's save is answered: the save reads again and drops older reads.
  element("personal-save-btn").listeners.get("click")();
  const save = put();
  socket.receive({ type: "event" });
  const during = reads()[0];
  await answer(save, { configuration: configuration(5) });
  const after = reads().at(-1);
  assert.notEqual(after, during);
  await answer(after, configuration(6));
  await answer(during, configuration(4));
  assert.equal(shown(), "rev 6");

  // A read shows a later revision before the save's answer arrives: the page never goes back.
  element("personal-save-btn").listeners.get("click")();
  const slow = put();
  socket.receive({ type: "event" });
  await answer(reads()[0], configuration(8, [{ id: "later", name: "Later", plugins: {} }]));
  assert.equal(shown(), "rev 8");
  await answer(slow, { configuration: configuration(7) });
  assert.equal(shown(), "rev 8");
  await answer(reads()[0], configuration(8));
  assert.equal(shown(), "rev 8");

  // The same while the save's own draft is still unsaved, which holds the shown revision back.
  element("personal-layer-editor").hidden = false;
  element("personal-save-btn").listeners.get("click")();
  const drafted = put();
  socket.receive({ type: "event" });
  await answer(reads()[0], configuration(10));
  assert.equal(shown(), "rev 8");
  element("personal-layer-editor").hidden = true;
  await answer(drafted, { configuration: configuration(9) });
  assert.equal(shown(), "rev 10");
  await answer(reads()[0], configuration(10));

  // A draft in progress keeps the revision it started from, so saving it reports the conflict.
  element("personal-add-layer-btn").listeners.get("click")();
  Object.assign(element("personal-layer-id"), { value: "mine" });
  Object.assign(element("personal-layer-name"), { value: "Mine" });
  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  socket.receive({ type: "event" });
  await answer(reads()[0], configuration(11, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }]));
  assert.equal(shown(), "rev 10");
  assert.deepEqual(layersShown(), ["mine"]);
  element("personal-save-btn").listeners.get("click")();
  assert.equal(JSON.parse(put().body).expectedRevision, 10);
  await answer(put(), { error: { code: "revision_conflict", message: "Conflict." } }, 409);
  assert.deepEqual(layersShown(), ["mine"]);

  // Discarding it shows what the draft held back, and the next save starts from there.
  element("personal-reset-btn").listeners.get("click")();
  assert.equal(shown(), "rev 11");
  assert.deepEqual(layersShown(), ["elsewhere"]);
  element("personal-save-btn").listeners.get("click")();
  assert.equal(JSON.parse(put().body).expectedRevision, 11);
  await answer(put(), { configuration: configuration(12, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }]) });
  await answer(reads()[0], configuration(12, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }]));

  // Cancelling an open editor does the same, but keeps a draft that has other unsaved changes.
  element("personal-add-layer-btn").listeners.get("click")();
  socket.receive({ type: "event" });
  await answer(reads()[0], configuration(13, [{ id: "newest", name: "Newest", plugins: {} }]));
  assert.equal(shown(), "rev 12");
  element("personal-editor-cancel").listeners.get("click")();
  assert.equal(shown(), "rev 13");
  assert.deepEqual(layersShown(), ["newest"]);
  element("personal-add-layer-btn").listeners.get("click")();
  Object.assign(element("personal-layer-id"), { value: "mine" });
  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  element("personal-add-layer-btn").listeners.get("click")();
  element("personal-editor-cancel").listeners.get("click")();
  assert.deepEqual(layersShown(), ["newest", "mine"]);
  element("personal-reset-btn").listeners.get("click")();

  // An answer to the ended session changes nothing.
  socket.receive({ type: "event" });
  const ended = reads()[0];
  element("personal-save-btn").listeners.get("click")();
  const endedSave = put();
  element("sign-out-btn").listeners.get("click")();
  await answer(waiting.find(({ path }) => path === "/api/auth/sign-out"), {});
  await answer(ended, configuration(14));
  await answer(endedSave, { configuration: configuration(15) });
  assert.equal(element("workspace-view").hidden, true);
  assert.equal(shown(), "rev 13");
  assert.deepEqual(waiting, []);
  cleanup();
});

test("personal-layer edits made while a save is in flight stay dirty and rebase onto the saved revision", async () => {
  const { element, sockets, waiting, answer, reads, put, shown, layersShown, layerButton, cleanup } = await mountControllerPage();
  const firstLayer = { id: "first", name: "First", plugins: { "example.notes": { enabled: true, settings: {} } } };
  await answer(reads()[0], configuration(1, [firstLayer]));
  assert.deepEqual(layersShown(), ["first"]);

  // Add a second layer and start saving [first, second] on top of rev 1.
  element("personal-add-layer-btn").listeners.get("click")();
  Object.assign(element("personal-layer-id"), { value: "second" });
  Object.assign(element("personal-layer-name"), { value: "Second" });
  Object.assign(element("personal-layer-plugins"), { value: JSON.stringify({ "example.notes": { enabled: false, settings: {} } }) });
  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  assert.deepEqual(layersShown(), ["first", "second"]);

  element("personal-save-btn").listeners.get("click")();
  const firstSave = put();
  assert.equal(JSON.parse(firstSave.body).expectedRevision, 1);
  assert.deepEqual(
    JSON.parse(firstSave.body).layers.map(({ id }) => id),
    ["first", "second"],
  );

  // While the save is in flight, add a third layer, reorder, and remove the first layer.
  element("personal-add-layer-btn").listeners.get("click")();
  Object.assign(element("personal-layer-id"), { value: "third" });
  Object.assign(element("personal-layer-name"), { value: "Third" });
  Object.assign(element("personal-layer-plugins"), { value: JSON.stringify({ "example.notes": { enabled: true, settings: {} } }) });
  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  layerButton("third", "Move up").listeners.get("click")();
  layerButton("first", "Remove").listeners.get("click")();
  assert.deepEqual(layersShown(), ["third", "second"]);

  // The in-flight save returns rev 2 ([first, second]) and triggers a reload.
  const savedLayers = [firstLayer, { id: "second", name: "Second", plugins: { "example.notes": { enabled: false, settings: {} } } }];
  await answer(firstSave, { configuration: configuration(2, savedLayers) });
  await answer(reads()[0], configuration(2, savedLayers));

  // Post-send edits survive, remain marked dirty, and rebase onto rev 2.
  assert.deepEqual(layersShown(), ["third", "second"]);
  assert.equal(element("personal-dirty-note").hidden, false);
  assert.equal(shown(), "rev 2");
  assert.match(element("toast-message").textContent, /unsaved/i);

  // Saving again sends the post-send draft against rev 2 and clears the dirty flag once it lands.
  element("personal-save-btn").listeners.get("click")();
  const secondSave = put();
  assert.equal(JSON.parse(secondSave.body).expectedRevision, 2);
  assert.deepEqual(
    JSON.parse(secondSave.body).layers.map(({ id }) => id),
    ["third", "second"],
  );
  const finalLayers = JSON.parse(secondSave.body).layers;
  await answer(secondSave, { configuration: configuration(3, finalLayers) });
  await answer(reads()[0], configuration(3, finalLayers));
  assert.deepEqual(layersShown(), ["third", "second"]);
  assert.equal(element("personal-dirty-note").hidden, true);
  assert.equal(shown(), "rev 3");

  // External change from another window after our save must not be silently overwritten on follow-up save.
  const [socket] = sockets;
  element("personal-save-btn").listeners.get("click")();
  const thirdSave = put();
  assert.equal(JSON.parse(thirdSave.body).expectedRevision, 3);

  // Local post-send edit removes "second" while another window saves rev 5 ("external") on top of our rev 4.
  layerButton("second", "Remove").listeners.get("click")();
  assert.deepEqual(layersShown(), ["third"]);
  socket.receive({ type: "event" });
  await answer(reads()[0], configuration(5, [{ id: "external", name: "External", plugins: {} }]));

  await answer(thirdSave, { configuration: configuration(4, finalLayers) });
  await answer(reads()[0], configuration(5, [{ id: "external", name: "External", plugins: {} }]));

  // Draft stays on rev 4 (our own save), NOT rev 5, so saving reports the 409 conflict instead of overwriting rev 5.
  assert.deepEqual(layersShown(), ["third"]);
  assert.equal(element("personal-dirty-note").hidden, false);
  assert.equal(shown(), "rev 4");
  element("personal-save-btn").listeners.get("click")();
  assert.equal(JSON.parse(put().body).expectedRevision, 4);
  await answer(put(), { error: { code: "revision_conflict", message: "Conflict." } }, 409);

  // Discarding the conflicting draft reveals rev 5 from the other window.
  element("personal-reset-btn").listeners.get("click")();
  assert.equal(shown(), "rev 5");
  assert.deepEqual(layersShown(), ["external"]);
  assert.deepEqual(waiting, []);
  cleanup();
});

test("an open personal-layer editor with unapplied text stays open when an in-flight save succeeds", async () => {
  const { element, sockets, waiting, answer, reads, put, shown, layersShown, layerButton, cleanup } = await mountControllerPage();
  const existing = { id: "mine", name: "Mine", plugins: { "example.notes": { enabled: true, settings: {} } } };
  await answer(reads()[0], configuration(1, [existing]));

  // Start saving rev 1 -> rev 2, then open the layer editor and type unapplied edits while the save runs.
  element("personal-save-btn").listeners.get("click")();
  const save = put();
  layerButton("mine", "Edit").listeners.get("click")();
  assert.equal(element("personal-layer-editor").hidden, false);
  element("personal-layer-name").value = "Mine (edited mid-save)";
  element("personal-layer-plugins").value = JSON.stringify({ "example.notes": { enabled: false, settings: {} } });

  await answer(save, { configuration: configuration(2, [existing]) });
  await answer(reads()[0], configuration(2, [existing]));

  // The editor remains open with the user's unapplied input intact, and applying updates the layer in place.
  assert.equal(element("personal-layer-editor").hidden, false);
  assert.equal(element("personal-layer-name").value, "Mine (edited mid-save)");
  assert.equal(shown(), "rev 2");
  assert.equal(element("personal-dirty-note").hidden, true);
  assert.match(element("toast-message").textContent, /editor/i);

  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  assert.equal(element("personal-layer-editor").hidden, true);
  assert.equal(element("personal-dirty-note").hidden, false);
  assert.deepEqual(layersShown(), ["mine"]);

  element("personal-save-btn").listeners.get("click")();
  const nextSave = put();
  const nextBody = JSON.parse(nextSave.body);
  assert.equal(nextBody.expectedRevision, 2);
  assert.equal(nextBody.layers[0].name, "Mine (edited mid-save)");
  assert.equal(nextBody.layers[0].plugins["example.notes"].enabled, false);
  await answer(nextSave, { configuration: configuration(3, nextBody.layers) });
  await answer(reads()[0], configuration(3, nextBody.layers));
  assert.equal(shown(), "rev 3");

  // If another window saved rev 5 while an editor was open during our rev 4 save, cancelling reveals rev 5.
  const [socket] = sockets;
  element("personal-save-btn").listeners.get("click")();
  const slowSave = put();
  element("personal-add-layer-btn").listeners.get("click")();
  element("personal-layer-id").value = "typing";
  socket.receive({ type: "event" });
  await answer(reads()[0], configuration(5, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }]));
  await answer(slowSave, { configuration: configuration(4, nextBody.layers) });
  await answer(reads()[0], configuration(5, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }]));
  assert.equal(element("personal-layer-editor").hidden, false);
  assert.equal(element("personal-layer-id").value, "typing");
  assert.equal(shown(), "rev 4");
  element("personal-editor-cancel").listeners.get("click")();
  assert.equal(shown(), "rev 5");
  assert.deepEqual(layersShown(), ["elsewhere"]);
  assert.deepEqual(waiting, []);
  cleanup();
});

test("Team Base publish preserves mid-publish editor edits and does not wipe an unsaved personal draft", async () => {
  const { element, sockets, waiting, answer, reads, postBase, shown, layersShown, cleanup } = await mountControllerPage("base");
  const baseV1 = { id: "base", plugins: { "example.notes": { enabled: true, settings: { mode: "v1" } } } };
  await answer(reads()[0], configuration(1, [], { owner: true, baseRevision: 1, baseLayer: baseV1 }));
  assert.equal(element("base-expected-rev").value, "1");

  // Create an unsaved personal draft before publishing a Team Base change.
  element("personal-add-layer-btn").listeners.get("click")();
  Object.assign(element("personal-layer-id"), { value: "my-draft" });
  Object.assign(element("personal-layer-name"), { value: "My Draft" });
  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  assert.deepEqual(layersShown(), ["my-draft"]);
  assert.equal(element("personal-dirty-note").hidden, false);

  // Submit Team Base rev 2, then edit the base form while the publish is in flight.
  const baseV2 = { id: "base", plugins: { "example.notes": { enabled: true, settings: { mode: "v2" } } } };
  element("base-summary").value = "Publish v2";
  element("base-layer-json").value = JSON.stringify(baseV2, null, 2);
  element("base-owner-form").listeners.get("submit")({ preventDefault() {} });
  const publish = postBase();
  assert.equal(JSON.parse(publish.body).expectedRevision, 1);

  const baseV3 = { id: "base", plugins: { "example.notes": { enabled: false, settings: { mode: "v3" } } } };
  element("base-summary").value = "Follow-up v3";
  element("base-layer-json").value = JSON.stringify(baseV3, null, 2);

  // Even if another owner publishes rev 3 before our rev 2 answer arrives, expectedRevision advances only to 2.
  const [socket] = sockets;
  socket.receive({ type: "event" });
  await answer(reads()[0], configuration(2, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }], { owner: true, baseRevision: 3, baseLayer: baseV2 }));

  await answer(publish, {
    published: { revision: 2 },
    configuration: configuration(1, [], { owner: true, baseRevision: 2, baseLayer: baseV2 }),
  }, 201);
  await answer(reads()[0], configuration(2, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }], { owner: true, baseRevision: 3, baseLayer: baseV2 }));

  // Mid-publish Team Base edits survive, expectedRevision is 2 (not 3), and personal draft + base revision stay intact.
  assert.equal(element("base-summary").value, "Follow-up v3");
  assert.equal(element("base-layer-json").value, JSON.stringify(baseV3, null, 2));
  assert.equal(element("base-expected-rev").value, "2");
  assert.match(element("toast-message").textContent, /kept/i);
  assert.deepEqual(layersShown(), ["my-draft"]);
  assert.equal(element("personal-dirty-note").hidden, false);
  assert.equal(shown(), "rev 1");

  // A publish with no mid-flight edits refreshes the base form to the latest revision while still keeping the personal draft.
  element("base-expected-rev").value = "3";
  element("base-owner-form").listeners.get("submit")({ preventDefault() {} });
  const cleanPublish = postBase();
  await answer(cleanPublish, {
    published: { revision: 4 },
    configuration: configuration(2, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }], { owner: true, baseRevision: 4, baseLayer: baseV3 }),
  }, 201);
  await answer(reads()[0], configuration(2, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }], { owner: true, baseRevision: 4, baseLayer: baseV3 }));

  assert.equal(element("base-expected-rev").value, "4");
  assert.equal(element("base-summary").value, "");
  assert.equal(element("base-layer-json").value, JSON.stringify(baseV3, null, 2));
  assert.deepEqual(layersShown(), ["my-draft"]);
  assert.equal(element("personal-dirty-note").hidden, false);
  assert.deepEqual(waiting, []);
  cleanup();
});

test("discarding and rebuilding a personal draft during a pending save keeps the original expectedRevision", async () => {
  const { element, waiting, answer, reads, put, shown, layersShown, cleanup } = await mountControllerPage();
  const existing = { id: "existing", name: "Existing", plugins: { "example.notes": { enabled: true, settings: {} } } };
  await answer(reads()[0], configuration(1, [existing]));

  // Add "submitted" and start saving [existing, submitted] on top of rev 1.
  element("personal-add-layer-btn").listeners.get("click")();
  Object.assign(element("personal-layer-id"), { value: "submitted" });
  Object.assign(element("personal-layer-name"), { value: "Submitted" });
  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  element("personal-save-btn").listeners.get("click")();
  const firstSave = put();
  assert.equal(JSON.parse(firstSave.body).expectedRevision, 1);

  // While PUT is in flight, discard back to rev 1 ([existing]) and build a replacement draft [existing, replacement].
  element("personal-reset-btn").listeners.get("click")();
  assert.deepEqual(layersShown(), ["existing"]);
  element("personal-add-layer-btn").listeners.get("click")();
  Object.assign(element("personal-layer-id"), { value: "replacement" });
  Object.assign(element("personal-layer-name"), { value: "Replacement" });
  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  assert.deepEqual(layersShown(), ["existing", "replacement"]);

  // The in-flight save lands as rev 2 ([existing, submitted]).
  const savedLayers = [existing, { id: "submitted", name: "Submitted", plugins: { "example.notes": { enabled: true, settings: {} } } }];
  await answer(firstSave, { configuration: configuration(2, savedLayers) });
  await answer(reads()[0], configuration(2, savedLayers));

  // The replacement draft stays on expectedRevision 1 so saving triggers a 409 conflict instead of deleting "submitted".
  assert.deepEqual(layersShown(), ["existing", "replacement"]);
  assert.equal(element("personal-dirty-note").hidden, false);
  assert.equal(shown(), "rev 1");
  element("personal-save-btn").listeners.get("click")();
  assert.equal(JSON.parse(put().body).expectedRevision, 1);
  await answer(put(), { error: { code: "revision_conflict", message: "Conflict." } }, 409);

  // Discarding the conflicting replacement draft reveals rev 2 with "submitted".
  element("personal-reset-btn").listeners.get("click")();
  assert.equal(shown(), "rev 2");
  assert.deepEqual(layersShown(), ["existing", "submitted"]);
  assert.deepEqual(waiting, []);
  cleanup();
});

test("Team Base Reload latest revision refills only Team Base and preserves unsaved personal drafts and open editors", async () => {
  const { element, waiting, answer, reads, postBase, shown, layersShown, cleanup } = await mountControllerPage("base");
  const baseV1 = { id: "base", plugins: { "example.notes": { enabled: true, settings: { mode: "v1" } } } };
  await answer(reads()[0], configuration(1, [], { owner: true, baseRevision: 1, baseLayer: baseV1 }));

  // Create an unsaved personal draft and also open the personal layer editor with unapplied text.
  element("personal-add-layer-btn").listeners.get("click")();
  Object.assign(element("personal-layer-id"), { value: "draft" });
  Object.assign(element("personal-layer-name"), { value: "Draft" });
  element("personal-layer-editor").listeners.get("submit")({ preventDefault() {} });
  element("personal-add-layer-btn").listeners.get("click")();
  element("personal-layer-id").value = "in-progress";

  // Trigger a Team Base 409 conflict, then click Reload latest revision.
  element("base-owner-form").listeners.get("submit")({ preventDefault() {} });
  await answer(postBase(), { error: { code: "revision_conflict", message: "Base conflict." } }, 409);
  assert.equal(element("base-reload-latest-btn").hidden, false);

  const baseV2 = { id: "base", plugins: { "example.notes": { enabled: false, settings: { mode: "v2" } } } };
  element("base-reload-latest-btn").listeners.get("click")();
  await answer(reads()[0], configuration(2, [{ id: "elsewhere", name: "Elsewhere", plugins: {} }], { owner: true, baseRevision: 2, baseLayer: baseV2 }));

  // Team Base form is refilled to rev 2 while personal draft, personal expectedRevision, and open editor stay intact.
  assert.equal(element("base-expected-rev").value, "2");
  assert.equal(element("base-layer-json").value, JSON.stringify(baseV2, null, 2));
  assert.deepEqual(layersShown(), ["draft"]);
  assert.equal(element("personal-dirty-note").hidden, false);
  assert.equal(shown(), "rev 1");
  assert.equal(element("personal-layer-editor").hidden, false);
  assert.equal(element("personal-layer-id").value, "in-progress");
  assert.deepEqual(waiting, []);
  cleanup();
});
