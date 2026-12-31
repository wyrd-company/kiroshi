import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

async function loadActivationHarness(t) {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-activation-unit-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  cpSync(new URL("../packages/frontend-extensions/src/", import.meta.url), join(scratch, "frontend-extensions"), { recursive: true });
  cpSync(new URL("../packages/frontend-extensions/test/support/fake-dom.ts", import.meta.url), join(scratch, "fake-dom.ts"));
  cpSync(new URL("../derivation/web/kiroshi/registry-store.ts", import.meta.url), join(scratch, "host", "registry-store.ts"));
  cpSync(new URL("../derivation/web/kiroshi/activation.ts", import.meta.url), join(scratch, "host", "activation.ts"));
  const activationMod = await import(pathToFileURL(join(scratch, "host", "activation.ts")).href);
  const fe = await import(pathToFileURL(join(scratch, "frontend-extensions", "index.ts")).href);
  const { fakeContainer } = await import(pathToFileURL(join(scratch, "fake-dom.ts")).href);
  const registry = await import(pathToFileURL(join(scratch, "host", "registry-store.ts")).href);
  return { ...activationMod, ...registry, fe, fakeContainer };
}

function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  };
}

function fakeSocketFactory() {
  const sockets = [];
  return {
    sockets,
    open(url) {
      const listeners = { open: new Set(), close: new Set(), error: new Set(), message: new Set() };
      const sent = [];
      const socket = {
        url,
        sent,
        closed: false,
        send(payload) {
          sent.push(JSON.parse(payload));
        },
        close() {
          if (socket.closed) return;
          socket.closed = true;
          for (const fn of listeners.close) fn();
        },
        addEventListener(type, fn) {
          listeners[type]?.add(fn);
        },
        emit(type, arg) {
          for (const fn of listeners[type] ?? []) fn(arg);
        },
      };
      sockets.push(socket);
      queueMicrotask(() => socket.emit("open"));
      return socket;
    },
  };
}

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });

const serviceConfig = (origin) => ({
  kind: "kiroshi-service-configuration",
  signInRequired: true,
  version: 1,
  origin,
  apiUrl: `${origin}/api/`,
  eventsUrl: `${origin.replace(/^http/u, "ws")}/ws`,
});

test("a Controller without a session endpoint releases the window and drops the stored session or pending attempt", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const origin = "http://127.0.0.1:3780";
  const key = kiroshiMemoryKey(origin);
  const { signInRequired: _unused, ...config } = serviceConfig(origin);
  for (const kept of [{ session: "stored" }, { signIn: { attemptId: "pending", secret: "secret", authorizationUrl: origin } }]) {
    const storage = memoryStorage();
    storage.setItem(key, JSON.stringify({ account: "alice", ...kept }));
    const requests = [];
    const activation = createLiveActivation({
      storage,
      fetch: async (input) => {
        if (String(input).endsWith("/kiroshi-config.json")) return jsonResponse(200, config);
        requests.push(String(input));
        return new Response("Not found", { status: 404 });
      },
    });
    t.after(() => activation.close());
    await activation.start();
    assert.equal(activation.getState().status, "signed-out");
    assert.equal(activation.getState().pendingSignIn, null);
    assert.deepEqual(requests, kept.session ? [`${origin}/api/auth/session`] : []);
    assert.deepEqual(JSON.parse(storage.getItem(key)), { account: "alice" });
  }
});

test("a failed session request without a sign-in flag neither locks the window nor erases a possible older session", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const origin = "http://127.0.0.1:3780";
  const storage = memoryStorage();
  const key = kiroshiMemoryKey(origin);
  storage.setItem(key, JSON.stringify({ session: "stored" }));
  const activation = createLiveActivation({
    storage,
    fetch: async (input) => {
      if (String(input).endsWith("/kiroshi-config.json")) return jsonResponse(200, { ...serviceConfig(origin), signInRequired: undefined });
      throw new TypeError("Failed to fetch");
    },
  });
  t.after(() => activation.close());
  await activation.start();
  assert.equal(activation.getState().status, "signed-out");
  assert.equal(JSON.parse(storage.getItem(key)).session, "stored");
});

test("authenticated requests carry the session, end it on 401, and configuration events reach listeners", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const origin = "http://127.0.0.1:3780";
  const storage = memoryStorage();
  storage.setItem(kiroshiMemoryKey(origin), JSON.stringify({ session: "tok" }));
  const wsFactory = fakeSocketFactory();
  const user = { userId: "alice", name: "Alice", email: "alice@example.test", owner: false };
  const sent = [];
  let status = 200;
  const activation = createLiveActivation({
    storage,
    webSocket: wsFactory.open,
    onDefinitionsChange: () => {},
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
      if (url.endsWith("/api/auth/session")) return jsonResponse(200, { user });
      if (url.endsWith("/api/frontend/activation")) return jsonResponse(200, { revision: 1, user, plugins: [], suspended: [] });
      sent.push([init.method, new URL(url).pathname, init.headers.Authorization, init.body]);
      if (status === null) throw new TypeError("offline");
      return jsonResponse(status, { ok: status });
    },
  });
  t.after(() => activation.close());
  await activation.start();

  let changes = 0;
  const stop = activation.onServiceChange(() => (changes += 1));
  const [socket] = wsFactory.sockets;
  await new Promise((done) => setTimeout(done, 0));
  const message = (value) => socket.emit("message", { data: JSON.stringify(value) });
  message({ type: "welcome", apiVersion: "1.6" });
  const [hello, , configuration] = socket.sent;
  assert.equal(hello.apiVersion, "1.6");
  assert.equal(configuration.topic, "configuration");
  message({ type: "subscribed", subscriptionId: configuration.subscriptionId });
  message({ type: "event", subscriptionId: configuration.subscriptionId, seq: 1, event: { topic: "configuration", baseRevision: 0, latestBaseRevision: 1, personalRevision: 0 } });
  assert.equal(changes, 2, "a new subscription and an event each ask for a reload");
  stop();

  assert.deepEqual(await activation.request("configuration/personal", { method: "PUT", body: { a: 1 } }), { status: 200, body: { ok: 200 } });
  assert.deepEqual(sent, [["PUT", "/api/configuration/personal", "Bearer tok", '{"a":1}']]);
  status = null;
  await assert.rejects(activation.request("configuration"), { code: "unavailable" });
  status = 401;
  await assert.rejects(activation.request("configuration"), { code: "unauthenticated" });
  assert.equal(activation.getState().status, "signed-out");
  await assert.rejects(activation.request("configuration"), { code: "unauthenticated", reason: "missing" });

  // The event connection of a session that has ended says nothing about the next one.
  assert.equal(await activation.setSession("next"), true);
  const ended = { type: "error", error: { code: "unauthenticated", message: "Your Kiroshi session ended." } };
  message(ended);
  assert.equal(activation.getState().status, "signed-in");
  wsFactory.sockets.at(-1).emit("message", { data: JSON.stringify(ended) });
  assert.equal(activation.getState().status, "signed-out");
});

test("a listener hears of its own plugin's data, of the thread it names, and again after the connection was away", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const origin = "http://127.0.0.1:3780";
  const storage = memoryStorage();
  storage.setItem(kiroshiMemoryKey(origin), JSON.stringify({ session: "tok" }));
  const wsFactory = fakeSocketFactory();
  const user = { userId: "alice", name: "Alice", email: "alice@example.test", owner: false };
  const activation = createLiveActivation({
    storage,
    reconnectBaseMs: 1,
    webSocket: wsFactory.open,
    onDefinitionsChange: () => {},
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
      return jsonResponse(200, { revision: 1, user, plugins: [], suspended: [] });
    },
  });
  t.after(() => activation.close());
  await activation.start();

  const thread = { environmentId: "env-a", threadId: "one" };
  const heard = [];
  const stop = activation.onDataChange("example.links", { owner: "thread", thread }, () => heard.push("this thread"));
  activation.onDataChange("example.links", { owner: "thread" }, () => heard.push("any thread"));
  activation.onDataChange("example.links", { owner: "team" }, () => heard.push("team"));
  activation.onDataChange("example.other", { owner: "team" }, () => heard.push("other plugin"));
  const listen = () => {
    const socket = wsFactory.sockets.at(-1);
    const message = (value) => socket.emit("message", { data: JSON.stringify(value) });
    message({ type: "welcome", apiVersion: "1.6" });
    const { subscriptionId } = socket.sent.find(({ topic }) => topic === "data");
    message({ type: "subscribed", subscriptionId });
    return { socket, changed: (event) => message({ type: "event", subscriptionId, seq: 1, event: { topic: "data", pluginId: "example.links", ...event } }) };
  };
  const { socket, changed } = listen();
  assert.deepEqual(heard.splice(0), ["this thread", "any thread", "team", "other plugin"], "what was written before the window listened");
  changed({ owner: "thread", thread });
  changed({ owner: "thread", thread: { ...thread, threadId: "two" } });
  changed({ owner: "team" });
  changed({ owner: "person" });
  assert.deepEqual(heard.splice(0), ["this thread", "any thread", "any thread", "team"]);

  stop();
  socket.close();
  while (wsFactory.sockets.length < 2) await new Promise((done) => setTimeout(done, 5));
  listen();
  assert.deepEqual(heard, ["any thread", "team", "other plugin"]);
});

test("absent or non-JSON /kiroshi-config.json leaves registry empty and writes no storage", async (t) => {
  const { createLiveActivation } = await loadActivationHarness(t);
  const storage = memoryStorage();
  const registryUpdates = [];
  const activation = createLiveActivation({
    storage,
    fetch: async () => new Response("<!doctype html><html></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    onDefinitionsChange: (entries) => registryUpdates.push(entries),
  });
  t.after(() => activation.close());

  await activation.start();
  assert.equal(activation.getState().status, "unavailable");
  assert.equal(activation.getState().config, null);
  assert.equal(storage.data.size, 0);
  assert.deepEqual(registryUpdates, []);
});

test("a session restores on its own Controller and is never sent to another one", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const storage = memoryStorage();
  const wsFactory = fakeSocketFactory();
  const originA = "http://127.0.0.1:3780";
  const originB = "http://127.0.0.1:4780";
  const authHeadersSeenByB = [];

  const fetchFor = (origin) => async (input, init) => {
    const url = typeof input === "string" ? input : input.href;
    if (origin === originB && init?.headers?.Authorization) {
      authHeadersSeenByB.push(init.headers.Authorization);
    }
    if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
    if (url.endsWith("/api/auth/session") && init?.headers?.Authorization === "Bearer token-from-A") {
      return jsonResponse(200, {
        user: { userId: "alice", name: "Alice", email: "alice@example.test", owner: true },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith("/api/frontend/activation")) {
      return jsonResponse(200, {
        revision: 1,
        user: { userId: "alice", name: "Alice", email: "alice@example.test", owner: true },
        plugins: [],
        suspended: [],
      });
    }
    return jsonResponse(401, { error: { code: "unauthenticated", message: "Nope" } });
  };

  // Sign in on Controller A, which keeps the session under A's origin.
  const onA = createLiveActivation({ storage, fetch: fetchFor(originA), webSocket: wsFactory.open, onDefinitionsChange: () => {} });
  t.after(() => onA.close());
  await onA.start();
  assert.equal(await onA.setSession("token-from-A"), true);
  assert.deepEqual(JSON.parse(storage.getItem(kiroshiMemoryKey(originA))), { session: "token-from-A", account: "alice" });

  // Same-service reload on Controller A restores cleanly.
  const reloadedA = createLiveActivation({ storage, fetch: fetchFor(originA), webSocket: wsFactory.open, onDefinitionsChange: () => {} });
  t.after(() => reloadedA.close());
  await reloadedA.start();
  assert.equal(reloadedA.getState().status, "signed-in");
  assert.equal(reloadedA.getState().user?.userId, "alice");

  // Switching Desktop to Controller B reusing the same storage NEVER sends A's bearer token to B.
  const onB = createLiveActivation({ storage, fetch: fetchFor(originB), webSocket: wsFactory.open, onDefinitionsChange: () => {} });
  t.after(() => onB.close());
  await onB.start();
  assert.equal(onB.getState().status, "signed-out");
  assert.deepEqual(authHeadersSeenByB, [], "Controller B must never receive Controller A's bearer token");

  // Unreadable storage counts as signed out.
  storage.setItem(kiroshiMemoryKey(originB), "not JSON");
  const unreadableB = createLiveActivation({ storage, fetch: fetchFor(originB), webSocket: wsFactory.open, onDefinitionsChange: () => {} });
  t.after(() => unreadableB.close());
  await unreadableB.start();
  assert.equal(unreadableB.getState().status, "signed-out");
});

test("a bundle that fails to load, belongs to another plugin or declares what the contract refuses is recorded", async (t) => {
  const { createLiveActivation } = await loadActivationHarness(t);
  const origin = "http://127.0.0.1:3780";
  const user = { userId: "alice", name: "Alice", email: "alice@example.test", owner: false };
  const plugin = (pluginId) => ({ pluginId, version: "1.0.0", integrity: "sha512", bundlePath: `/${pluginId}`, apiBundlePath: pluginId, runtime: null, activeTargets: [{ kind: "controller" }], grants: { required: [], optional: [], granted: [], missingRequired: [] } });
  const definition = (pluginId, contractVersion = "1.0") => ({ default: { pluginId, contractVersion, contributions: [] } });
  const bundles = {
    "example.good": () => definition("example.good"),
    "example.broken": () => { throw new SyntaxError("Unexpected token"); },
    "example.other": () => definition("example.good"),
    "example.newer": () => definition("example.newer", "9.0"),
  };
  const activation = createLiveActivation({
    storage: memoryStorage(),
    fetch: async (input) => {
      const { pathname } = new URL(input, origin);
      if (pathname === "/kiroshi-config.json") return jsonResponse(200, serviceConfig(origin));
      if (pathname === "/api/auth/session") return jsonResponse(200, { user });
      return jsonResponse(200, { revision: 1, user, plugins: Object.keys(bundles).map(plugin), suspended: [] });
    },
    webSocket: fakeSocketFactory().open,
    loadModule: async ({ pluginId }) => bundles[pluginId](),
    onDefinitionsChange: () => {},
  });
  t.after(() => activation.close());
  await activation.start();
  assert.equal(await activation.setSession("session-token"), true);
  const recorded = Object.fromEntries(activation.getState().loadDiagnostics.map(({ pluginId, message }) => [pluginId, message]));
  assert.deepEqual(Object.keys(recorded).sort(), ["example.broken", "example.newer", "example.other"]);
  assert.equal(recorded["example.broken"], "Unexpected token");
  assert.match(recorded["example.newer"], /9\.0/u);
});

test("two windows merge visibility choices before storage events and follow changes until closed", async (t) => {
  const { createLiveActivation, KIROSHI_HIDDEN_STORAGE_KEY } = await loadActivationHarness(t);
  const storage = memoryStorage();
  const origin = "http://127.0.0.1:3780";
  const user = { userId: "alice", name: "Alice", email: "alice@example.test", owner: true };
  const fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
    if (url.endsWith("/api/auth/session")) return jsonResponse(200, { user });
    if (url.endsWith("/api/frontend/activation")) return jsonResponse(200, { revision: 1, user, plugins: [], suspended: [] });
    throw new Error(url);
  };
  const events = new EventTarget();
  globalThis.window = Object.assign(events, { location: { origin }, localStorage: storage });
  t.after(() => { delete globalThis.window; });
  const notify = (key) => events.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea: storage }));
  const open = async () => {
    const activation = createLiveActivation({ storage, fetch, webSocket: fakeSocketFactory().open, onDefinitionsChange() {} });
    t.after(() => activation.close());
    await activation.start();
    if (!activation.getState().user) assert.equal(await activation.setSession("alice"), true);
    return activation;
  };
  const first = await open();
  const second = await open();
  first.hideContribution("issues/links");
  second.hideContribution("budget/details");
  const saved = JSON.parse(storage.getItem(KIROSHI_HIDDEN_STORAGE_KEY)).byAccount[origin].alice;
  assert.deepEqual(saved, ["issues/links", "budget/details"]);
  notify(KIROSHI_HIDDEN_STORAGE_KEY);
  assert.deepEqual(first.getState().hiddenContributions, saved);
  first.showContribution("issues/links");
  second.showContribution("notes/pins");
  notify("kiroshi:shown-contributions:v1");
  assert.deepEqual(first.getState().shownContributions, ["issues/links", "notes/pins"]);
  assert.deepEqual(second.getState().hiddenContributions, ["budget/details"]);
  second.close();
  storage.data.clear();
  notify(null);
  assert.deepEqual(first.getState().hiddenContributions, []);
  assert.deepEqual(first.getState().shownContributions, []);
  assert.deepEqual(second.getState().hiddenContributions, ["budget/details"]);
});

test("hidden widgets belong to one user on one Controller, and a plugin with the wrong ID does not load", async (t) => {
  const { createLiveActivation, KIROSHI_HIDDEN_STORAGE_KEY } = await loadActivationHarness(t);
  const storage = memoryStorage();
  const wsFactory = fakeSocketFactory();
  const originA = "http://127.0.0.1:3780";
  const originB = "http://127.0.0.1:4780";
  const loadedDefinitions = [];

  const usersByToken = {
    "session-token-alice": { userId: "alice", name: "Alice", email: "alice@example.test", owner: true },
    "session-token-bob": { userId: "bob", name: "Bob", email: "bob@example.test", owner: false },
  };

  const makeFetch = (origin) => async (input, init) => {
    const url = typeof input === "string" ? input : input.href;
    if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
    if (url.endsWith("/api/auth/sign-out") && init?.method === "POST") {
      return jsonResponse(200, { signedOut: true });
    }
    const token = (init?.headers?.Authorization ?? "").replace(/^Bearer /u, "");
    const user = usersByToken[token];
    if (!user) return jsonResponse(401, { error: { code: "unauthenticated", message: "Invalid session." } });
    if (url.endsWith("/api/auth/session")) {
      return jsonResponse(200, { user, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    }
    if (url.endsWith("/api/frontend/activation")) {
      return jsonResponse(200, {
        revision: 3,
        user,
        plugins: [
          {
            pluginId: "example.good",
            version: "1.0.0",
            integrity: "sha512-good",
            bundlePath: "/plugins/managed/example.good/1.0.0/frontend.mjs",
            apiBundlePath: "frontend/bundles/example.good/1.0.0/frontend.mjs",
            runtime: "javascript",
            activeTargets: [{ kind: "controller" }],
            grants: { required: [], optional: [], granted: [], missingRequired: [] },
          },
          {
            pluginId: "example.mismatched",
            version: "1.0.0",
            integrity: "sha512-bad",
            bundlePath: "/plugins/managed/example.mismatched/1.0.0/frontend.mjs",
            apiBundlePath: "frontend/bundles/example.mismatched/1.0.0/frontend.mjs",
            runtime: "javascript",
            activeTargets: [{ kind: "controller" }],
            grants: { required: [], optional: [], granted: [], missingRequired: [] },
          },
        ],
        suspended: [],
      });
    }
    return jsonResponse(404, { error: { code: "not_found", message: "Not found" } });
  };

  const loadModule = async (plugin) => {
    if (plugin.pluginId === "example.mismatched") {
      return { default: { pluginId: "spoofed.other", contractVersion: "1.0", contributions: [] } };
    }
    return {
      default: {
        pluginId: plugin.pluginId,
        contractVersion: "1.0",
        contributions: [{ point: "sidebar-widget", id: "hello", title: "Hello", mount() {} }],
      },
    };
  };

  const activation = createLiveActivation({
    storage,
    fetch: makeFetch(originA),
    webSocket: wsFactory.open,
    loadModule,
    onDefinitionsChange: (entries) => loadedDefinitions.push(entries),
  });
  t.after(() => activation.close());

  await activation.start();
  assert.equal(await activation.setSession("session-token-alice"), true);
  assert.equal(activation.getState().status, "signed-in");
  assert.equal(activation.getState().user?.userId, "alice");
  assert.equal(loadedDefinitions.at(-1)?.length, 1);
  assert.equal(activation.getState().loadDiagnostics[0]?.pluginId, "example.mismatched");

  // Alice hides widget -> Bob signs in on the SAME controller & storage -> Bob does NOT see Alice's hidden widget!
  activation.hideContribution("example.good/hello");
  assert.equal(activation.isContributionHidden("example.good/hello"), true);
  await activation.signOut();
  assert.deepEqual(activation.getState().hiddenContributions, []);

  assert.equal(await activation.setSession("session-token-bob"), true);
  assert.equal(activation.getState().user?.userId, "bob");
  assert.deepEqual(activation.getState().hiddenContributions, [], "Bob must not inherit Alice's hidden widgets");
  assert.equal(activation.isContributionHidden("example.good/hello"), false);
  await activation.signOut();

  // Alice signs back in on Controller A (or reloads) -> Alice's hidden widget is preserved!
  assert.equal(await activation.setSession("session-token-alice"), true);
  assert.deepEqual(activation.getState().hiddenContributions, ["example.good/hello"]);

  // Alice on Controller B does NOT inherit Controller A's hidden widgets.
  const aliceOnB = createLiveActivation({
    storage,
    fetch: makeFetch(originB),
    webSocket: wsFactory.open,
    loadModule,
    onDefinitionsChange: () => {},
  });
  t.after(() => aliceOnB.close());
  await aliceOnB.start();
  assert.equal(await aliceOnB.setSession("session-token-alice"), true);
  assert.deepEqual(aliceOnB.getState().hiddenContributions, [], "hidden widgets must be scoped per Controller origin");

  // Unhiding cleans up the storage key completely when no hidden entries remain.
  activation.showContribution("example.good/hello");
  assert.equal(storage.getItem(KIROSHI_HIDDEN_STORAGE_KEY), null);
});

test("in-flight refresh decoded after sign-out neither imports modules nor restores signed-in state", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const storage = memoryStorage();
  const wsFactory = fakeSocketFactory();
  const origin = "http://127.0.0.1:3780";
  let releaseJson = null;
  let refreshCount = 0;
  let importCount = 0;

  const mockFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.href;
    if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
    if (url.endsWith("/api/auth/session")) {
      return jsonResponse(200, { user: { userId: "alice", name: "Alice", email: null, owner: true } });
    }
    if (url.endsWith("/api/auth/sign-out")) return jsonResponse(200, { signedOut: true });
    if (url.endsWith("/api/frontend/activation")) {
      refreshCount += 1;
      if (refreshCount === 1) {
        return jsonResponse(200, {
          revision: 1,
          user: { userId: "alice", name: "Alice", email: null, owner: true },
          plugins: [],
          suspended: [],
        });
      }
      // Second refresh pauses inside response.json() while the user signs out.
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "Content-Type": "application/json" }),
        json: () =>
          new Promise((resolve) => {
            releaseJson = () =>
              resolve({
                revision: 2,
                user: { userId: "alice", name: "Alice", email: null, owner: true },
                plugins: [
                  {
                    pluginId: "example.late",
                    version: "1.0.0",
                    integrity: "sha512-late",
                    bundlePath: "/plugins/managed/example.late/1.0.0/frontend.mjs",
                    apiBundlePath: "frontend/bundles/example.late/1.0.0/frontend.mjs",
                    runtime: "javascript",
                    activeTargets: [{ kind: "controller" }],
                    grants: { required: [], optional: [], granted: [], missingRequired: [] },
                  },
                ],
                suspended: [],
              });
          }),
      };
    }
    return jsonResponse(404, {});
  };

  const activation = createLiveActivation({
    storage,
    fetch: mockFetch,
    webSocket: wsFactory.open,
    loadModule: async () => {
      importCount += 1;
      return { default: { pluginId: "example.late", contractVersion: "1.0", contributions: [] } };
    },
    onDefinitionsChange: () => {},
  });
  t.after(() => activation.close());

  await activation.start();
  assert.equal(await activation.setSession("alice-tok"), true);

  const pendingRefresh = activation.refresh();
  await new Promise((done) => setTimeout(done, 10));
  assert.ok(releaseJson, "refresh must be paused in response.json()");

  await activation.signOut();
  assert.equal(activation.getState().status, "signed-out");
  releaseJson();
  await pendingRefresh;

  assert.equal(importCount, 0, "stale refresh after sign-out must never import modules");
  assert.equal(activation.getState().status, "signed-out", "stale refresh must never flip UI back to signed-in");
  assert.deepEqual(JSON.parse(storage.getItem(kiroshiMemoryKey(origin))), { account: "alice" }, "no session stored after sign-out");
});

test("cancelling a sign-in discards an answer that is on its way", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const storage = memoryStorage();
  const wsFactory = fakeSocketFactory();
  const origin = "http://127.0.0.1:3780";
  let release = null;

  const mockFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.href;
    if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
    if (url.endsWith("/api/auth/sign-in") && init?.method === "POST") {
      return jsonResponse(201, {
        attemptId: "att-cancel",
        authorizationUrl: "https://idp.example.test/authorize?state=cancel",
        secret: "sec-cancel",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith("/api/auth/sign-in/att-cancel")) {
      return new Promise((resolve) => {
        release = () =>
          resolve(jsonResponse(200, { status: "signed_in", session: "cancelled-session-token", user: { userId: "alice", name: "Alice", email: null, owner: true } }));
      });
    }
    return jsonResponse(404, {});
  };

  const activation = createLiveActivation({
    storage,
    fetch: mockFetch,
    webSocket: wsFactory.open,
    openExternal: () => {},
    onDefinitionsChange: () => {},
    pollIntervalMs: 10,
  });
  t.after(() => activation.close());

  await activation.start();
  await activation.beginSignIn();
  const finished = activation.finishSignIn("att-cancel", "the-value");
  await new Promise((done) => setTimeout(done, 0));
  assert.ok(release, "the value is on its way");

  activation.cancelSignIn();
  assert.equal(activation.getState().status, "signed-out");
  release();
  await finished;

  assert.equal(activation.getState().status, "signed-out", "cancelled sign-in must never flip to signed-in");
  assert.deepEqual([JSON.parse(storage.getItem(kiroshiMemoryKey(origin))), activation.getState().accountToConfirm], [{}, null], "cancelled sign-in must never persist token");
  assert.equal(wsFactory.sockets.length, 0, "cancelled sign-in must never open WebSocket");
});

test("host retains suspended contribution display metadata on revocation and active sign-out without running disabled code, and authoring pattern ignores superseded replies", async (t) => {
  const { createLiveActivation, fe, fakeContainer } = await loadActivationHarness(t);
  const storage = memoryStorage();
  const wsFactory = fakeSocketFactory();
  const origin = "http://127.0.0.1:3780";

  let manifestMode = "active";
  let mountCalls = 0;
  let updateCalls = 0;
  let disposeCalls = 0;
  let currentRegistry = fe.createRegistry([]);

  const mockFetch = async (input) => {
    const url = typeof input === "string" ? input : input.href;
    if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
    if (url.endsWith("/api/auth/session")) {
      return jsonResponse(200, { user: { userId: "alice", name: "Alice", email: null, owner: true } });
    }
    if (url.endsWith("/api/auth/sign-out")) return jsonResponse(200, { signedOut: true });
    if (url.endsWith("/api/frontend/activation")) {
      if (manifestMode === "active") {
        return jsonResponse(200, {
          revision: 1,
          user: { userId: "alice", name: "Alice", email: null, owner: true },
          plugins: [
            {
              pluginId: "example.notes",
              version: "1.0.0",
              integrity: "sha512-notes",
              bundlePath: "/plugins/managed/example.notes/1.0.0/frontend.mjs",
              apiBundlePath: "frontend/bundles/example.notes/1.0.0/frontend.mjs",
              runtime: "javascript",
              activeTargets: [{ kind: "controller" }],
              grants: { required: ["state.read"], optional: [], granted: ["state.read"], missingRequired: [] },
            },
          ],
          suspended: [],
        });
      }
      return jsonResponse(200, {
        revision: 2,
        user: { userId: "alice", name: "Alice", email: null, owner: true },
        plugins: [],
        suspended: [{ pluginId: "example.notes", reason: "grant-revoked", detail: "missing_required_grant" }],
      });
    }
    return jsonResponse(404, {});
  };

  // Track active hosted views driven purely by registry updates (the real host transition).
  const activeViews = new Map();
  const container = fakeContainer();
  let currentThread = { environmentId: "env-a", threadId: "thr-A" };

  const syncHostViews = () => {
    const details = currentRegistry.contributions("thread-details-widget");
    const activeIds = new Set(details.map((c) => c.qualifiedId));
    for (const [id, hosted] of [...activeViews]) {
      if (!activeIds.has(id)) {
        hosted.dispose();
        activeViews.delete(id);
      }
    }
    for (const reg of details) {
      if (!activeViews.has(reg.qualifiedId)) {
        const hosted = fe.hostView(reg, {
          element: container.element,
          scope: fe.createScope("thread-details-widget", { thread: currentThread, project: null, isServerThread: true }),
          host: { reportError() {}, openThread() {}, openPage() {} },
        });
        activeViews.set(reg.qualifiedId, hosted);
      }
    }
  };

  const activation = createLiveActivation({
    storage,
    fetch: mockFetch,
    webSocket: wsFactory.open,
    loadModule: async () => ({
      default: {
        pluginId: "example.notes",
        contractVersion: "1.0",
        contributions: [
          {
            point: "thread-details-widget",
            id: "notes-details",
            title: "Notes details",
            mount({ element, scope }) {
              mountCalls += 1;
              element.textContent = `mounted:${scope.thread.threadId}`;
              return {
                update(next) {
                  updateCalls += 1;
                  element.textContent = `mounted:${next.thread.threadId}`;
                },
                dispose() {
                  disposeCalls += 1;
                },
              };
            },
          },
        ],
      },
    }),
    onDefinitionsChange: (entries) => {
      currentRegistry = fe.createRegistry(entries);
      syncHostViews();
    },
  });
  t.after(() => {
    for (const hosted of activeViews.values()) hosted.dispose();
    activation.close();
  });

  await activation.start();
  assert.equal(await activation.setSession("alice-tok"), true);
  assert.equal(mountCalls, 1);
  assert.equal(container.fake.textContent, "mounted:thr-A");

  // Navigate thread A -> thread B.
  currentThread = { environmentId: "env-a", threadId: "thr-B" };
  activeViews.get("example.notes/notes-details").update(
    fe.createScope("thread-details-widget", { thread: currentThread, project: null, isServerThread: true }),
  );
  assert.equal(updateCalls, 1);
  assert.equal(container.fake.textContent, "mounted:thr-B");

  // Grant revoked -> registry empties, plugin disposes, ZERO disabled plugin code runs, host retains display metadata!
  manifestMode = "revoked";
  await activation.refresh();
  assert.equal(disposeCalls, 1);
  assert.equal(currentRegistry.isEmpty(), true);
  assert.equal(container.fake.textContent, "", "disabled plugin DOM is detached");
  assert.deepEqual(activation.getState().suspendedContributions, [
    {
      pluginId: "example.notes",
      id: "notes-details",
      qualifiedId: "example.notes/notes-details",
      point: "thread-details-widget",
      title: "Notes details",
      order: 0,
      reason: "grant-revoked",
      detail: "missing_required_grant",
    },
  ]);

  // Restore grant -> plugin remounts and suspended notice clears; then sign out while active -> suspended notice shows `signed-out`!
  manifestMode = "active";
  await activation.refresh();
  assert.equal(mountCalls, 2);
  assert.deepEqual(activation.getState().suspendedContributions, []);

  await activation.signOut();
  assert.equal(disposeCalls, 2);
  assert.equal(currentRegistry.isEmpty(), true);
  assert.equal(activation.getState().suspendedContributions[0]?.reason, "signed-out");
  assert.equal(activation.getState().suspendedContributions[0]?.title, "Notes details");

  // Verify the AUTHORING.md thread-navigation + target-change + superseded-reply pattern directly:
  const requestedThreads = [];
  const pendingReplies = new Map();
  let targetListener = null;
  const probeContainer = fakeContainer();
  const probeReg = fe.createRegistry([
    {
      source: "authoring-check",
      definition: {
        pluginId: "example.probe",
        contractVersion: "1.0",
        contributions: [
          {
            point: "thread-details-widget",
            id: "probe-details",
            title: "Server probe",
            async mount({ element, scope, signal, host }) {
              let activeThread = scope.thread;
              let requestSeq = 0;
              const render = async () => {
                const seq = ++requestSeq;
                const thread = activeThread;
                const reply = await host.callOperation("example.probe/v1/echo", {
                  target: { kind: "server", environmentId: thread.environmentId },
                  input: { mode: "direct", text: thread.threadId },
                  thread,
                  signal,
                });
                if (seq !== requestSeq || signal.aborted) return;
                element.textContent = reply.result.text;
              };
              void render();
              host.onActiveTargetsChange?.(() => {
                void render();
              });
              return {
                update(next) {
                  activeThread = next.thread;
                  void render();
                },
              };
            },
          },
        ],
      },
    },
  ]).contributions("thread-details-widget")[0];

  const probeView = fe.hostView(probeReg, {
    element: probeContainer.element,
    scope: fe.createScope("thread-details-widget", {
      thread: { environmentId: "env-a", threadId: "thr-A" },
      project: null,
      isServerThread: true,
    }),
    host: {
      reportError() {},
      openThread() {},
      openPage() {},
      callOperation(_op, opts) {
        const tid = opts.input.text;
        requestedThreads.push(tid);
        return new Promise((resolve) => {
          const list = pendingReplies.get(tid) ?? [];
          list.push(() => resolve({ callId: `c-${tid}`, result: { text: `reply:${tid}` } }));
          pendingReplies.set(tid, list);
        });
      },
      onActiveTargetsChange(listener) {
        targetListener = listener;
        return () => {};
      },
    },
  });
  await new Promise((done) => setImmediate(done));
  // Navigate from A to B before A settles, then trigger a target change notification.
  probeView.update(
    fe.createScope("thread-details-widget", {
      thread: { environmentId: "env-a", threadId: "thr-B" },
      project: null,
      isServerThread: true,
    }),
  );
  targetListener?.([{ kind: "agent", agentId: "agent-a", environmentId: "env-a" }]);
  assert.deepEqual(requestedThreads, ["thr-A", "thr-B", "thr-B"], "target notification after navigation must request B, never A");
  // Settle B first, then settle stale A: B must remain displayed!
  pendingReplies.get("thr-B")?.pop()?.();
  await new Promise((done) => setImmediate(done));
  assert.equal(probeContainer.fake.textContent, "reply:thr-B");
  pendingReplies.get("thr-A")?.pop()?.();
  await new Promise((done) => setImmediate(done));
  assert.equal(probeContainer.fake.textContent, "reply:thr-B", "superseded reply for A must not overwrite B");
  probeView.dispose();
});

async function signInPlugin(t, icon) {
  const { createLiveActivation, getKiroshiRegistry, subscribeKiroshiRegistry, fe, fakeContainer } = await loadActivationHarness(t);
  const pluginId = "example.notes";
  const plugin = { pluginId, icon, version: "1.0.0", integrity: "notes", activeTargets: [], grants: { granted: ["message.check"] } };
  const service = { online: true, enabled: true, configured: true, user: { userId: "alice" } };
  const mounts = [];
  const settings = [];
  const contexts = [];
  // Like the browser module cache, always return the same definition, even after sign-out.
  const definition = {
    pluginId, contractVersion: "1.4",
    contributions: [
      {
        point: "thread-details-widget", id: "notes", title: "Notes",
        mount({ host, signal }) {
          mounts.push({ host, signal, initial: host.getSettings() });
          host.onSettingsChange((value) => settings.push(value));
        },
      },
      { point: "right-panel-tab", id: "panel", title: "Notes", mount() {} },
      {
        point: "thread-field", id: "flag", title: "Flag", valueType: "text", capabilities: ["display"],
        icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>', singular: "flag", plural: "flags",
        observe(context) { contexts.push(context); },
      },
      {
        point: "message-check", id: "check", title: "Check", progress: "Checking", mount() {},
        check(_message, context) { contexts.push(context); return { action: "send" }; },
      },
    ],
  };
  const activation = createLiveActivation({
    storage: memoryStorage(), webSocket: fakeSocketFactory().open,
    loadModule: async () => ({ default: definition }),
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig("https://example.test"));
      if (url.endsWith("/api/auth/session")) return jsonResponse(200, { user: service.user });
      if (url.endsWith("/api/auth/sign-out")) return jsonResponse(200, {});
      if (service.expired) return jsonResponse(401, { error: { code: "unauthenticated" } });
      if (!service.online) throw new TypeError("offline");
      if (url.endsWith("/api/frontend/activation")) {
        return jsonResponse(200, { user: service.user, revision: 1, plugins: service.enabled ? [plugin] : [], suspended: [] });
      }
      if (url.endsWith("/api/configuration") && service.configured) {
        return jsonResponse(200, { effective: { baseRevision: 1, personalRevision: 1, plugins: {} } });
      }
      return jsonResponse(503, { error: { code: "unavailable" } });
    },
  });
  let previous;
  let view;
  const unsubscribe = subscribeKiroshiRegistry(() => {
    const [registration] = getKiroshiRegistry().contributions("thread-details-widget");
    if (registration === previous) return;
    previous = registration;
    view?.dispose();
    if (registration) {
      view = fe.hostView(registration, {
        element: fakeContainer().element,
        scope: fe.createScope("thread-details-widget", { thread: { environmentId: "env", threadId: "thread" }, project: null, isServerThread: true }),
        host: {
          getSettings: () => activation.pluginSettings(pluginId),
          onSettingsChange: (listener) => activation.onPluginSettingsChange(pluginId, listener),
        },
      });
    }
  });
  t.after(() => { unsubscribe(); view?.dispose(); activation.close(); });
  await activation.start();
  return { activation, service, mounts, settings, contexts, fe, getKiroshiRegistry };
}

for (const path of ["while reconnecting", "while disabled", "before configuration loads"]) {
  test(`plugin sign-in ends on sign-out ${path}`, async (t) => {
    const { activation, service, mounts, settings } = await signInPlugin(t);
    const early = path === "before configuration loads";
    service.configured = !early;
    assert.equal(await activation.setSession("first"), true);
    const [first] = mounts;
    assert.equal(first.initial === null, early);
    if (!early) {
      service.online = path !== "while reconnecting";
      service.enabled = false;
      await activation.refresh();
      assert.equal(first.signal.aborted, true);
    }
    let ends = 0;
    first.host.signInSignal?.addEventListener("abort", () => ends++);
    await activation.signOut();
    const endedAtSignOut = ends;
    assert.deepEqual(settings, []);
    assert.equal(first.signal.aborted, true);
    Object.assign(service, { online: true, enabled: true, configured: true, user: { userId: "bob" } });
    assert.equal(await activation.setSession("second"), true);
    const second = mounts.at(-1);
    assert.ok(second.initial);
    t.diagnostic(`${path}: settings notifications ${settings.length}, aborts at sign-out ${endedAtSignOut}, distinct signals ${first.host.signInSignal !== second.host.signInSignal}, next mount has settings ${!!second.initial}`);
    assert.equal(endedAtSignOut, 1);
    assert.equal(ends, 1);
    assert.equal(first.host.signInSignal.aborted, true);
    assert.notEqual(first.host.signInSignal, second.host.signInSignal);
    assert.equal(second.host.signInSignal.aborted, false);
  });
}

test("plugin sign-in survives settings refresh, reconnect and remount across all callbacks", async (t) => {
  const { activation, service, mounts, settings, contexts, fe, getKiroshiRegistry } = await signInPlugin(t);
  assert.equal(await activation.setSession("first"), true);
  const { host, signal } = mounts[0];
  assert.equal(await activation.setSession("first"), true);
  assert.equal(mounts.length, 1);
  activation.syncConfiguration({ effective: { baseRevision: 1, personalRevision: 2, plugins: {} } });
  assert.equal(settings.length, 1);
  service.online = false;
  await activation.refresh();
  assert.equal(activation.getState().status, "reconnecting");
  assert.equal(signal.aborted, true);
  assert.equal(host.signInSignal?.aborted, false);
  service.online = true;
  await activation.refresh();
  assert.equal(mounts.length, 2);
  const registry = getKiroshiRegistry();
  const [field] = registry.contributions("thread-field");
  const [check] = registry.contributions("message-check");
  fe.hostThreadField(field, { threads: [{ environmentId: "env", threadId: "thread" }] }).dispose();
  await fe.askMessageChecks([{ check, message: {} }], { contextFor: () => ({}), signal: new AbortController().signal });
  assert.equal(contexts.length, 2);
  assert.equal(host.signInSignal.aborted, false);
  for (const context of [mounts[1].host, ...contexts]) {
    assert.equal(context.signInSignal, host.signInSignal);
  }
  assert.equal(await activation.setSession("second"), true);
  assert.equal(host.signInSignal.aborted, true);
  assert.notEqual(mounts.at(-1).host.signInSignal, host.signInSignal, "same person, new session");
  activation.close();
  assert.equal(mounts.at(-1).host.signInSignal.aborted, true);
});

test("a panel tab inherits the package icon and the new sign-in signal after an account change", async (t) => {
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><circle cx="1" cy="1" r="1"/></svg>';
  const { activation, service, getKiroshiRegistry, mounts } = await signInPlugin(t, icon);
  const tab = () => getKiroshiRegistry().find("right-panel-tab", "example.notes", "panel");
  assert.equal(await activation.setSession("first"), true);
  const first = tab();
  assert.equal(first.icon, icon);
  service.user = { userId: "bob" };
  assert.equal(await activation.setSession("second"), true);
  const second = tab();
  assert.equal(second.icon, icon);
  assert.equal(first.signInSignal.aborted, true);
  assert.notEqual(second.signInSignal, first.signInSignal);
  assert.equal(second.signInSignal, mounts[1].host.signInSignal);
  assert.equal(second.signInSignal.aborted, false);
});

test("plugin sign-in ends when activation changes accounts or the Controller ends the session", async (t) => {
  const { activation, service, mounts } = await signInPlugin(t);
  assert.equal(await activation.setSession("first"), true);
  service.user = { userId: "bob" };
  service.configured = false;
  await activation.refresh();
  const [first, second] = mounts;
  assert.equal(first.host.signInSignal.aborted, true);
  assert.notEqual(second.host.signInSignal, first.host.signInSignal);
  assert.equal(second.initial, null, "the new account starts without the previous account's settings");
  service.expired = true;
  await activation.refresh();
  assert.equal(activation.getState().status, "signed-out");
  assert.equal(second.host.signInSignal.aborted, true);
});

test("pluginSettings caches strictly scoped per-plugin settings, updates on configuration events and syncConfiguration, and clears on sign-out", async (t) => {
  const { createLiveActivation, pluginSettingsHref, kiroshiMemoryKey } = await loadActivationHarness(t);
  assert.equal(pluginSettingsHref("example.git-identity"), "/settings/plugins/example.git-identity");
  assert.equal(pluginSettingsHref(), "/settings/plugins");

  const origin = "http://127.0.0.1:3780";
  const storage = memoryStorage();
  storage.setItem(kiroshiMemoryKey(origin), JSON.stringify({ session: "tok" }));
  const wsFactory = fakeSocketFactory();
  const user = { userId: "alice", name: "Alice", email: "alice@example.test", owner: false };
  let personalRevision = 1;
  let identityValue = "bob";

  const configPayload = () => ({
    effective: {
      baseRevision: 1,
      personalRevision,
      plugins: {
        "example.git-identity": {
          enabled: true,
          settings: { defaultIdentity: identityValue },
          provenance: {
            enabled: { layerId: "personal", layerName: "Personal", layerKind: "personal", revision: personalRevision },
            settings: {
              defaultIdentity: { layerId: "personal", layerName: "Personal", layerKind: "personal", revision: personalRevision },
            },
          },
        },
        "other.plugin": {
          enabled: true,
          settings: { secretLike: "not-for-git-identity" },
          provenance: { enabled: null, settings: {} },
        },
      },
    },
    conflicts: [],
  });

  const activation = createLiveActivation({
    storage,
    webSocket: wsFactory.open,
    onDefinitionsChange: () => {},
    loadModule: async () => ({
      default: { pluginId: "example.git-identity", contractVersion: "1.1", contributions: [] },
    }),
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
      if (url.endsWith("/api/auth/session")) return jsonResponse(200, { user });
      if (url.endsWith("/api/frontend/activation")) {
        return jsonResponse(200, {
          revision: 1,
          user,
          plugins: [
            {
              pluginId: "example.git-identity",
              version: "1.0.0",
              integrity: "sha512-abc",
              bundlePath: "/plugins/managed/example.git-identity/1.0.0/index.js",
              apiBundlePath: "frontend/bundles/example.git-identity/1.0.0/index.js",
              runtime: "javascript",
              activeTargets: [{ kind: "agent", agentId: "agent-1", environmentId: "env-a", label: "Devbox" }],
              grants: { required: [], optional: [], granted: [], missingRequired: [] },
            },
          ],
          suspended: [],
        });
      }
      if (url.endsWith("/api/configuration")) return jsonResponse(200, configPayload());
      return jsonResponse(404, {});
    },
  });
  t.after(() => activation.close());

  const seen = [];
  const unsub = activation.onPluginSettingsChange("example.git-identity", (snapshot) => {
    seen.push(snapshot?.effective?.defaultIdentity ?? null);
  });

  await activation.start();
  const initial = activation.pluginSettings("example.git-identity");
  assert.deepEqual(initial?.effective, { defaultIdentity: "bob" });
  assert.equal(Object.hasOwn(initial?.effective ?? {}, "secretLike"), false);
  assert.deepEqual(activation.activeTargets("example.git-identity"), [
    { kind: "agent", agentId: "agent-1", environmentId: "env-a", label: "Devbox" },
  ]);

  // Live configuration WS event triggers reload and notifies listeners.
  const [socket] = wsFactory.sockets;
  await new Promise((done) => setTimeout(done, 0));
  const emit = (value) => socket.emit("message", { data: JSON.stringify(value) });
  emit({ type: "welcome", apiVersion: "1.1" });
  const [, , cfgSub] = socket.sent;
  identityValue = "ira";
  personalRevision = 2;
  emit({
    type: "event",
    subscriptionId: cfgSub.subscriptionId,
    seq: 1,
    event: { topic: "configuration", baseRevision: 1, latestBaseRevision: 1, personalRevision: 2 },
  });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(activation.pluginSettings("example.git-identity")?.effective.defaultIdentity, "ira");

  // Direct syncConfiguration updates listeners immediately without waiting on WS.
  identityValue = "alice";
  personalRevision = 3;
  activation.syncConfiguration(configPayload());
  assert.equal(activation.pluginSettings("example.git-identity")?.effective.defaultIdentity, "alice");

  // Sign-out clears cached settings and notifies listeners with null.
  await activation.signOut();
  assert.equal(activation.pluginSettings("example.git-identity"), null);
  assert.deepEqual(seen, ["bob", "ira", "alice", null]);
  unsub();
});

test("delayed GET /api/configuration cannot overwrite a newer syncConfiguration write snapshot", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const origin = "http://127.0.0.1:3781";
  const storage = memoryStorage();
  storage.setItem(kiroshiMemoryKey(origin), JSON.stringify({ session: "tok" }));
  const wsFactory = fakeSocketFactory();
  const user = { userId: "alice", name: "Alice", email: "alice@example.test", owner: false };

  const makePayload = (value, rev) => ({
    effective: {
      baseRevision: 1,
      personalRevision: rev,
      plugins: {
        "example.git-identity": {
          enabled: true,
          settings: { defaultIdentity: value },
          provenance: {
            enabled: { layerId: "personal", layerName: "Personal", layerKind: "personal", revision: rev },
            settings: {
              defaultIdentity: { layerId: "personal", layerName: "Personal", layerKind: "personal", revision: rev },
            },
          },
        },
      },
    },
    conflicts: [],
  });

  let releaseStaleGet = null;
  let configCalls = 0;

  const activation = createLiveActivation({
    storage,
    webSocket: wsFactory.open,
    onDefinitionsChange: () => {},
    loadModule: async () => ({
      default: { pluginId: "example.git-identity", contractVersion: "1.1", contributions: [] },
    }),
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
      if (url.endsWith("/api/auth/session")) return jsonResponse(200, { user });
      if (url.endsWith("/api/frontend/activation")) {
        return jsonResponse(200, {
          revision: 1,
          user,
          plugins: [
            {
              pluginId: "example.git-identity",
              version: "1.0.0",
              integrity: "sha512-abc",
              bundlePath: "/plugins/managed/example.git-identity/1.0.0/index.js",
              apiBundlePath: "frontend/bundles/example.git-identity/1.0.0/index.js",
              runtime: "javascript",
              activeTargets: [{ kind: "controller" }],
              grants: { required: [], optional: [], granted: [], missingRequired: [] },
            },
          ],
          suspended: [],
        });
      }
      if (url.endsWith("/api/configuration")) {
        configCalls += 1;
        if (configCalls === 1) {
          return new Promise((resolve) => {
            releaseStaleGet = () => resolve(jsonResponse(200, makePayload("old", 1)));
          });
        }
        return jsonResponse(200, makePayload("saved", 2));
      }
      return jsonResponse(404, {});
    },
  });
  t.after(() => activation.close());

  const seen = [];
  const unsub = activation.onPluginSettingsChange("example.git-identity", (snapshot) => {
    seen.push(snapshot?.effective?.defaultIdentity ?? null);
  });

  const startPromise = activation.start();
  // Wait until the first GET /api/configuration is in flight.
  while (!releaseStaleGet) {
    await new Promise((done) => setTimeout(done, 5));
  }

  // Publish the completed write snapshot while the older GET is still in flight.
  activation.syncConfiguration(makePayload("saved", 2));
  assert.equal(activation.pluginSettings("example.git-identity")?.effective.defaultIdentity, "saved");

  // Resolve the older GET last: it must NOT overwrite "saved" with "old".
  releaseStaleGet();
  await startPromise;
  await new Promise((done) => setTimeout(done, 10));

  assert.equal(activation.pluginSettings("example.git-identity")?.effective.defaultIdentity, "saved");
  assert.deepEqual(seen, ["saved"]);
  unsub();
});

test("syncConfiguration with an older save response does not discard an in-flight GET carrying a newer revision", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const origin = "http://127.0.0.1:3782";
  const storage = memoryStorage();
  storage.setItem(kiroshiMemoryKey(origin), JSON.stringify({ session: "tok" }));
  const wsFactory = fakeSocketFactory();
  const user = { userId: "alice", name: "Alice", email: "alice@example.test", owner: false };

  const makePayload = (value, rev) => ({
    effective: {
      baseRevision: 1,
      personalRevision: rev,
      plugins: {
        "example.git-identity": {
          enabled: true,
          settings: { defaultIdentity: value },
          provenance: {
            enabled: { layerId: "personal", layerName: "Personal", layerKind: "personal", revision: rev },
            settings: {
              defaultIdentity: { layerId: "personal", layerName: "Personal", layerKind: "personal", revision: rev },
            },
          },
        },
      },
    },
    conflicts: [],
  });

  let releaseNewerGet = null;
  let configCalls = 0;

  const activation = createLiveActivation({
    storage,
    webSocket: wsFactory.open,
    onDefinitionsChange: () => {},
    loadModule: async () => ({
      default: { pluginId: "example.git-identity", contractVersion: "1.1", contributions: [] },
    }),
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
      if (url.endsWith("/api/auth/session")) return jsonResponse(200, { user });
      if (url.endsWith("/api/frontend/activation")) {
        return jsonResponse(200, {
          revision: 1,
          user,
          plugins: [
            {
              pluginId: "example.git-identity",
              version: "1.0.0",
              integrity: "sha512-abc",
              bundlePath: "/plugins/managed/example.git-identity/1.0.0/index.js",
              apiBundlePath: "frontend/bundles/example.git-identity/1.0.0/index.js",
              runtime: "javascript",
              activeTargets: [{ kind: "controller" }],
              grants: { required: [], optional: [], granted: [], missingRequired: [] },
            },
          ],
          suspended: [],
        });
      }
      if (url.endsWith("/api/configuration")) {
        configCalls += 1;
        if (configCalls === 1) return jsonResponse(200, makePayload("initial", 1));
        return new Promise((resolve) => {
          releaseNewerGet = () => resolve(jsonResponse(200, makePayload("from-window-b", 3)));
        });
      }
      return jsonResponse(404, {});
    },
  });
  t.after(() => activation.close());

  const seen = [];
  const unsub = activation.onPluginSettingsChange("example.git-identity", (snapshot) => {
    seen.push(snapshot?.effective?.defaultIdentity ?? null);
  });

  await activation.start();
  assert.equal(activation.pluginSettings("example.git-identity")?.effective.defaultIdentity, "initial");

  // Window B saves revision 3, triggering a configuration WS event that starts GET(rev 3).
  const [socket] = wsFactory.sockets;
  await new Promise((done) => setTimeout(done, 0));
  const emit = (value) => socket.emit("message", { data: JSON.stringify(value) });
  emit({ type: "welcome", apiVersion: "1.1" });
  const [, , cfgSub] = socket.sent;
  emit({
    type: "event",
    subscriptionId: cfgSub.subscriptionId,
    seq: 1,
    event: { topic: "configuration", baseRevision: 1, latestBaseRevision: 1, personalRevision: 3 },
  });
  while (!releaseNewerGet) {
    await new Promise((done) => setTimeout(done, 5));
  }

  // While GET(rev 3) is still in flight, Window A processes its own delayed save response for rev 2.
  activation.syncConfiguration(makePayload("from-window-a", 2));
  assert.equal(activation.pluginSettings("example.git-identity")?.effective.defaultIdentity, "from-window-a");

  // Releasing GET(rev 3) MUST update widgets to revision 3 rather than being discarded.
  releaseNewerGet();
  await new Promise((done) => setTimeout(done, 20));

  assert.equal(activation.pluginSettings("example.git-identity")?.effective.defaultIdentity, "from-window-b");
  assert.deepEqual(seen, ["initial", "from-window-a", "from-window-b"]);
  unsub();
});

test("legitimate configuration rollback applies lower effective baseRevision without looping GET requests", async (t) => {
  const { createLiveActivation, kiroshiMemoryKey } = await loadActivationHarness(t);
  const origin = "http://127.0.0.1:3783";
  const storage = memoryStorage();
  storage.setItem(kiroshiMemoryKey(origin), JSON.stringify({ session: "tok" }));
  const wsFactory = fakeSocketFactory();
  const user = { userId: "alice", name: "Alice", email: "alice@example.test", owner: false };

  const base2State = {
    personal: { revision: 1, layers: [] },
    session: { pinnedBaseRevision: 2, activeBaseRevision: 2, targetBaseRevision: 2, latestBaseRevision: 2, updatePending: false, rolledBack: false },
    effective: {
      baseRevision: 2,
      personalRevision: 1,
      plugins: {
        "example.git-identity": {
          enabled: true,
          settings: { itemLimit: 12 },
          provenance: { enabled: null, settings: {} },
        },
      },
    },
    conflicts: [],
  };

  // Another window pinned to base 1 saved personal revision 2 (40 items), so this base-2 window
  // legitimately rolls back from effective (2, 1) to effective (1, 2).
  const rolledBackState = {
    personal: { revision: 2, layers: [] },
    session: { pinnedBaseRevision: 2, activeBaseRevision: 1, targetBaseRevision: 2, latestBaseRevision: 2, updatePending: false, rolledBack: true },
    effective: {
      baseRevision: 1,
      personalRevision: 2,
      plugins: {
        "example.git-identity": {
          enabled: true,
          settings: { itemLimit: 40 },
          provenance: { enabled: null, settings: {} },
        },
      },
    },
    conflicts: [],
  };

  let currentResponse = base2State;
  let configGetCount = 0;

  const activation = createLiveActivation({
    storage,
    webSocket: wsFactory.open,
    onDefinitionsChange: () => {},
    loadModule: async () => ({
      default: { pluginId: "example.git-identity", contractVersion: "1.1", contributions: [] },
    }),
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/kiroshi-config.json")) return jsonResponse(200, serviceConfig(origin));
      if (url.endsWith("/api/auth/session")) return jsonResponse(200, { user });
      if (url.endsWith("/api/frontend/activation")) {
        return jsonResponse(200, {
          revision: 1,
          user,
          plugins: [
            {
              pluginId: "example.git-identity",
              version: "1.0.0",
              integrity: "sha512-abc",
              bundlePath: "/plugins/managed/example.git-identity/1.0.0/index.js",
              apiBundlePath: "frontend/bundles/example.git-identity/1.0.0/index.js",
              runtime: "javascript",
              activeTargets: [{ kind: "controller" }],
              grants: { required: [], optional: [], granted: [], missingRequired: [] },
            },
          ],
          suspended: [],
        });
      }
      if (url.endsWith("/api/configuration")) {
        configGetCount += 1;
        return jsonResponse(200, currentResponse);
      }
      return jsonResponse(404, {});
    },
  });
  t.after(() => activation.close());

  const seen = [];
  const unsub = activation.onPluginSettingsChange("example.git-identity", (snapshot) => {
    seen.push(snapshot?.effective?.itemLimit ?? null);
  });

  await activation.start();
  assert.equal(activation.pluginSettings("example.git-identity")?.effective.itemLimit, 12);
  assert.equal(configGetCount, 1);

  const [socket] = wsFactory.sockets;
  await new Promise((done) => setTimeout(done, 0));
  const emit = (value) => socket.emit("message", { data: JSON.stringify(value) });
  emit({ type: "welcome", apiVersion: "1.1" });
  const [, , cfgSub] = socket.sent;

  // Deliver WS event after rollback and verify exactly 1 GET updates widgets to 40 items.
  currentResponse = rolledBackState;
  emit({
    type: "event",
    subscriptionId: cfgSub.subscriptionId,
    seq: 1,
    event: { topic: "configuration", baseRevision: 1, latestBaseRevision: 2, personalRevision: 2 },
  });
  await new Promise((done) => setTimeout(done, 30));

  assert.equal(configGetCount, 2, "rollback must fetch configuration once, never loop");
  assert.equal(activation.pluginSettings("example.git-identity")?.effective.itemLimit, 40);
  assert.deepEqual(activation.pluginSettings("example.git-identity")?.revisions, { baseRevision: 1, personalRevision: 2 });

  // Repeated delivery of the same rollback response stays bounded and idempotent.
  emit({
    type: "event",
    subscriptionId: cfgSub.subscriptionId,
    seq: 2,
    event: { topic: "configuration", baseRevision: 1, latestBaseRevision: 2, personalRevision: 2 },
  });
  await new Promise((done) => setTimeout(done, 30));

  assert.equal(configGetCount, 3, "repeated rollback event must trigger at most one GET");
  assert.equal(activation.pluginSettings("example.git-identity")?.effective.itemLimit, 40);
  assert.deepEqual(seen, [12, 40]);
  unsub();
});
