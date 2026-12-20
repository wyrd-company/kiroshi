import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

async function loadActivationModule(t) {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-activation-unit-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  cpSync(new URL("../packages/frontend-extensions/src/", import.meta.url), join(scratch, "frontend-extensions"), { recursive: true });
  cpSync(new URL("../derivation/web/kiroshi/registry-store.ts", import.meta.url), join(scratch, "host", "registry-store.ts"));
  cpSync(new URL("../derivation/web/kiroshi/activation.ts", import.meta.url), join(scratch, "host", "activation.ts"));
  return import(pathToFileURL(join(scratch, "host", "activation.ts")).href);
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

test("absent or non-JSON /kiroshi-config.json leaves registry empty and writes no storage", async (t) => {
  const { createLiveActivation } = await loadActivationModule(t);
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

test("code-in-browser sign-in opens external URL, displays code, finishes automatically on poll, and restores across reload", async (t) => {
  const { createLiveActivation, KIROSHI_SESSION_STORAGE_KEY } = await loadActivationModule(t);
  const storage = memoryStorage();
  const openedUrls = [];
  const wsFactory = fakeSocketFactory();
  let pollCount = 0;
  let browserConfirmed = false;
  const loadedDefinitions = [];

  const mockFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.href;
    if (url.endsWith("/kiroshi-config.json")) {
      return jsonResponse(200, {
        kind: "kiroshi-service-configuration",
        version: 1,
        origin: "http://127.0.0.1:3780",
        apiUrl: "http://127.0.0.1:3780/api/",
        eventsUrl: "ws://127.0.0.1:3780/ws",
      });
    }
    if (url.endsWith("/api/auth/sign-in") && init?.method === "POST") {
      return jsonResponse(201, {
        attemptId: "att-1",
        authorizationUrl: "https://idp.example.test/authorize?state=1",
        secret: "poll-secret-1",
        confirmation: { mode: "enter_code_in_browser", code: "ABCD-EFGH" },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (url.endsWith("/api/auth/sign-in/att-1") && init?.method === "POST") {
      pollCount += 1;
      if (!browserConfirmed) return jsonResponse(200, { status: "pending" });
      return jsonResponse(200, {
        status: "signed_in",
        session: "session-token-alice",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: { userId: "alice", name: "Alice", email: "alice@example.test", owner: true },
      });
    }
    if (url.endsWith("/api/auth/session")) {
      const auth = init?.headers?.Authorization;
      if (auth === "Bearer session-token-alice") {
        return jsonResponse(200, {
          user: { userId: "alice", name: "Alice", email: "alice@example.test", owner: true },
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      return jsonResponse(401, { error: { code: "unauthenticated", message: "Invalid session." } });
    }
    if (url.endsWith("/api/frontend/activation")) {
      return jsonResponse(200, {
        revision: 3,
        user: { userId: "alice", name: "Alice", email: "alice@example.test", owner: true },
        plugins: [
          {
            pluginId: "example.good",
            version: "1.0.0",
            integrity: "sha512-good",
            bundlePath: "/plugins/example.good/1.0.0/frontend.mjs",
            apiBundlePath: "frontend/bundles/example.good/1.0.0/frontend.mjs",
            runtime: "javascript",
            activeTargets: [{ kind: "controller" }],
            grants: { required: [], optional: [], granted: [], missingRequired: [] },
          },
          {
            pluginId: "example.mismatched",
            version: "1.0.0",
            integrity: "sha512-bad",
            bundlePath: "/plugins/example.mismatched/1.0.0/frontend.mjs",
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
    fetch: mockFetch,
    webSocket: wsFactory.open,
    openExternal: (url) => openedUrls.push(url),
    loadModule,
    onDefinitionsChange: (entries) => loadedDefinitions.push(entries),
    pollIntervalMs: 15,
  });
  t.after(() => activation.close());

  await activation.start();
  assert.equal(activation.getState().status, "signed-out");

  const pending = await activation.beginSignIn();
  assert.equal(pending.confirmationCode, "ABCD-EFGH");
  assert.deepEqual(openedUrls, ["https://idp.example.test/authorize?state=1"]);
  assert.equal(activation.getState().status, "signing-in");

  // Confirm in browser after first pending poll; Desktop must finish automatically without a second step.
  await new Promise((done) => setTimeout(done, 25));
  assert.ok(pollCount >= 1);
  browserConfirmed = true;
  await new Promise((done) => setTimeout(done, 60));

  assert.equal(activation.getState().status, "signed-in");
  assert.equal(activation.getState().user?.userId, "alice");
  assert.equal(storage.getItem(KIROSHI_SESSION_STORAGE_KEY), "session-token-alice");
  assert.equal(loadedDefinitions.at(-1)?.length, 1, "mismatched pluginId bundle is rejected without breaking valid sibling");
  assert.equal(activation.getState().loadDiagnostics.length, 1);
  assert.equal(activation.getState().loadDiagnostics[0].pluginId, "example.mismatched");

  // Hiding and restoring a contribution persists only while hidden.
  assert.equal(activation.isContributionHidden("example.good/hello"), false);
  activation.hideContribution("example.good/hello");
  assert.equal(activation.isContributionHidden("example.good/hello"), true);
  assert.ok(storage.getItem("kiroshi:hidden-contributions:v1"));

  // Simulate reload with the same storage: restores session and hidden widgets cleanly.
  const reloaded = createLiveActivation({
    storage,
    fetch: mockFetch,
    webSocket: wsFactory.open,
    loadModule,
    onDefinitionsChange: () => {},
  });
  t.after(() => reloaded.close());
  await reloaded.start();
  assert.equal(reloaded.getState().status, "signed-in");
  assert.equal(reloaded.getState().user?.userId, "alice");
  assert.equal(reloaded.isContributionHidden("example.good/hello"), true);

  reloaded.showContribution("example.good/hello");
  assert.equal(storage.getItem("kiroshi:hidden-contributions:v1"), null, "clearing hidden widgets removes storage key");
});
