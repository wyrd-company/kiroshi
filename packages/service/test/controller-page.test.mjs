// The Controller page's own script (`/controller/app.js`), run in a small fake DOM against delayed
// answers: whatever order they arrive in, the page ends on the newest configuration of its session.
import assert from "node:assert/strict";
import { test } from "node:test";

class FakeElement {
  constructor() {
    this.listeners = new Map();
    this.children = [];
    this.classList = { toggle() {}, add() {}, remove() {} };
    this.dataset = {};
    this.hidden = false;
    this.value = "";
    this.textContent = "";
  }
  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  querySelectorAll() {
    return [];
  }
  setAttribute() {}
  focus() {}
}

const elements = new Map();
const element = (id) => elements.get(id) ?? elements.set(id, new FakeElement()).get(id);
const sockets = [];
/** Requests waiting for `answer`, oldest first. */
const waiting = [];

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

const configuration = (revision, layers = []) => ({
  user: { userId: "ana", name: "Ana", owner: false },
  base: { latest: { revision: 1, layer: {}, schemas: {} }, history: [] },
  session: { pinnedBaseRevision: 1, activeBaseRevision: 1, targetBaseRevision: 1, latestBaseRevision: 1, updatePending: false, rolledBack: false },
  personal: { revision, layers },
  effective: { plugins: {} },
  conflicts: [],
  pendingConflicts: [],
});

const settle = () => new Promise((done) => setImmediate(done));
/** Answers one waiting request. */
async function answer(request, body, status = 200) {
  waiting.splice(waiting.indexOf(request), 1);
  request.respond({ status, ok: status < 400, json: async () => body });
  await settle();
}
const reads = () => waiting.filter(({ path, method }) => path === "/api/configuration" && method === "GET");
const shown = () => element("stat-personal-rev").textContent;

test("the Controller page shows the newest configuration whatever order answers arrive in", async () => {
  const stored = new Map([["kiroshi.controller.session", "session-1"]]);
  Object.assign(globalThis, {
    document: { getElementById: element, createElement: () => new FakeElement(), createTextNode: (text) => ({ textContent: text }), querySelectorAll: () => [] },
    sessionStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) },
    location: { href: "http://127.0.0.1:1/controller" },
    WebSocket: FakeSocket,
    fetch: (path, { method, body }) =>
      path.startsWith("/api/configuration") || path.startsWith("/api/auth")
        ? new Promise((respond) => waiting.push({ path, method, body, respond }))
        : Promise.resolve({ status: 503, ok: false, json: async () => null }),
  });
  element("personal-layer-editor").hidden = true;
  await import("../src/extensions/ui/app.js");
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
  const save = waiting.find(({ method }) => method === "PUT");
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
  const slow = waiting.find(({ method }) => method === "PUT");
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
  const drafted = waiting.find(({ method }) => method === "PUT");
  socket.receive({ type: "event" });
  await answer(reads()[0], configuration(10));
  assert.equal(shown(), "rev 8");
  element("personal-layer-editor").hidden = true;
  await answer(drafted, { configuration: configuration(9) });
  assert.equal(shown(), "rev 10");
  await answer(reads()[0], configuration(10));

  // A draft in progress keeps the revision it started from, so saving it reports the conflict.
  const put = () => waiting.find(({ method }) => method === "PUT");
  const layersShown = () => element("personal-layers-list").children.map(({ dataset }) => dataset.layerId);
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
  const endedSave = waiting.find(({ method }) => method === "PUT");
  element("sign-out-btn").listeners.get("click")();
  await answer(waiting.find(({ path }) => path === "/api/auth/sign-out"), {});
  await answer(ended, configuration(14));
  await answer(endedSave, { configuration: configuration(15) });
  assert.equal(element("workspace-view").hidden, true);
  assert.equal(shown(), "rev 13");
  assert.deepEqual(waiting, []);
  element("toast-dismiss").listeners.get("click")();
});
