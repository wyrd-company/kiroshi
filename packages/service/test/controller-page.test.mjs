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

async function mountControllerPage(pathname = "/controller", { pluginRequests = false } = {}) {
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
  await import(`../src/extensions/ui/app.js?instance=${++instances}`);

  /** Answers one waiting request. */
  async function answer(request, body, status = 200) {
    waiting.splice(waiting.indexOf(request), 1);
    request.respond({ status, ok: status < 400, json: async () => body });
    await settle();
  }

  const reads = () => waiting.filter(({ path, method }) => path === "/api/configuration" && method === "GET");
  const shown = () => element("account-name").textContent;
  const cleanup = () => {
    element("toast-dismiss").listeners.get("click")();
  };

  return { element, sockets, waiting, answer, reads, shown, cleanup, intervals };
}

test("the visible People table refreshes while the owner keeps editing", async () => {
  const pluginId = "example.links";
  const path = `/api/plugins/${pluginId}/people`;
  const { element, waiting, answer, reads, intervals } = await mountControllerPage(`/controller/plugins/${pluginId}/people`, { pluginRequests: true });
  const view = element("plugins-view");
  const config = { ...configuration(1, [], { owner: true }), schemas: { [pluginId]: { settings: {} } } };
  const roster = (finished) => ({
    people: [{ user: { userId: "ben", name: "Ben" }, enabled: true, finished, missing: { settings: [], access: [] }, unset: [] }],
  });
  const take = (path) => waiting.find((request) => request.path === path);
  await answer(reads()[0], config);
  assert.equal(take("/api/plugins").headers["Kiroshi-Api-Version"], "1.6", "the Controller page keeps the plugin API version");
  await answer(take("/api/plugins"), { plugins: [{ pluginId, packageName: "example-links", use: "required", tellsSetup: true, configuration: { title: "Link Titles" } }] });
  await answer(take("/api/v1/policies"), { policies: [], bindings: [] });
  await answer(take(path), roster(false));
  assert.match(view.textContent, /BenNeeds setup/u);

  const first = [...view.all()].find(({ id }) => id === "use-off");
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

  const table = () => [...view.all()].find(({ tagName }) => tagName === "table");
  const status = [...view.all()].find(({ id }) => id === "people-save-status");
  const before = table();
  const unsaved = status.children[0];
  assert.equal(unsaved.textContent, "Not saved yet.");
  tick();
  await answer(take(path), roster(false));
  assert.equal(table(), before);
  assert.equal(status.children[0], unsaved);

  tick();
  await answer(take(path), roster(true));
  assert.match(view.textContent, /BenFinished/u);
  assert.equal(first.checked, true);
  assert.equal(document.activeElement, first);
  assert.equal(take("/api/configuration/base"), undefined);
});

test("the Controller page shows the newest configuration whatever order answers arrive in", async () => {
  const { element, sockets, waiting, answer, reads, shown, cleanup } = await mountControllerPage();
  const named = (revision) => ({ ...configuration(revision), user: { name: `rev ${revision}`, owner: false } });
  await answer(reads()[0], named(1));
  assert.equal(shown(), "rev 1");

  // A change between the first read and the subscription is read once the subscription starts.
  const [socket] = sockets;
  socket.receive({ type: "welcome" });
  assert.equal(socket.sent.at(-1).topic, "configuration");
  socket.receive({ type: "subscribed" });
  assert.equal(reads().length, 1);
  await answer(reads()[0], named(2));
  assert.equal(shown(), "rev 2");

  // The older of two reads answers last.
  socket.receive({ type: "event" });
  socket.receive({ type: "event" });
  const [older, newer] = reads();
  await answer(newer, named(4));
  await answer(older, named(3));
  assert.equal(shown(), "rev 4");

  socket.receive({ type: "event" });
  const old = reads()[0];
  element("sign-out-btn").listeners.get("click")();
  await answer(waiting.find(({ path }) => path === "/api/auth/sign-out"), {});
  await answer(old, named(1));
  assert.equal(element("account-bar").hidden, true);
  cleanup();
});
