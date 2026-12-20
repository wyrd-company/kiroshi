// Focused end-to-end integration tests for Slice 4 (Task 19):
// - Trusted, SHA-512-verified pinned frontend plugin bundle serving (signed Desktop `/plugins/`
//   path AND authenticated per-user `/api/frontend/bundles/` path + `/api/frontend/activation`)
// - Signed-out stock Desktop loads zero extensions and rejects protected routes
// - Both JavaScript (Controller) and standalone WebAssembly (Agent) synthetic plugins wired to all
//   five UI extension points (`sidebar-widget`, `sidebar-page`, `thread-details-widget`,
//   `right-panel-tab`, `thread-field`) calling live authenticated Kiroshi operations
// - Two concurrent users (Alice & Bob) with live WebSocket availability updates, personal settings
//   isolation, hiding a widget while leaving authorized operations available, grant revocation,
//   runtime failure containment, policy withdrawal, trust revocation, sign-out, and Controller
//   restart + session restore.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import WebSocket from "ws";

import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { APP, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import {
  applyOwnerChange,
  CONTRACT_HEADERS,
  enrollAndApproveAgent,
  installLocalPlugin,
  setPersonalPluginEnabled,
  startController,
  startOidcProvider,
  waitFor,
  writePluginPackage,
} from "./support/policy-helpers.mjs";

const WASM_FIXTURE_BYTES = readFileSync(
  new URL("./fixtures/synthetic-wasm-plugin/backend.wasm", import.meta.url),
);

function makeScratch() {
  return mkdtempSync(join(tmpdir(), "kiroshi-slice4-frontend-"));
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

/** Loads the real `frontend-extensions`, `registry-store`, `activation`, and fake DOM from the repo. */
async function loadFrontendRuntime(scratch) {
  const runtimeDir = join(scratch, "runtime-copy");
  cpSync(new URL("../../../packages/frontend-extensions/src/", import.meta.url), join(runtimeDir, "frontend-extensions"), { recursive: true });
  cpSync(new URL("../../../packages/frontend-extensions/test/support/fake-dom.ts", import.meta.url), join(runtimeDir, "fake-dom.ts"));
  cpSync(new URL("../../../derivation/web/kiroshi/registry-store.ts", import.meta.url), join(runtimeDir, "host", "registry-store.ts"));
  cpSync(new URL("../../../derivation/web/kiroshi/activation.ts", import.meta.url), join(runtimeDir, "host", "activation.ts"));

  const fe = await import(pathToFileURL(join(runtimeDir, "frontend-extensions", "index.ts")).href);
  const { createLiveActivation } = await import(pathToFileURL(join(runtimeDir, "host", "activation.ts")).href);
  const { fakeContainer } = await import(pathToFileURL(join(runtimeDir, "fake-dom.ts")).href);
  return { fe, createLiveActivation, fakeContainer };
}

/**
 * Creates a real JS-backend + 5-point-frontend synthetic plugin (`example.notes`) that runs on the
 * Controller and persists per-user notes via `state.write` / `state.read`.
 */
function createJsFivePointPlugin(scratch) {
  const frontendSource = `
export default {
  pluginId: "example.notes",
  contractVersion: "1.0",
  contributions: [
    {
      point: "sidebar-widget",
      id: "notes-widget",
      title: "Notes summary",
      async mount({ element, scope, host }) {
        const targets = host.activeTargets?.() ?? [];
        const reply = await host.callOperation("example.notes/v1/work", {
          target: { kind: "controller" },
          input: { mode: "read", key: "label", fallback: "sidebar:" + (scope.activeThread?.threadId ?? "none") },
        });
        element.textContent = "JS-WIDGET:" + reply.result.value + ":targets=" + targets.length;
        return {
          async update(next) {
            const updated = await host.callOperation("example.notes/v1/work", {
              target: { kind: "controller" },
              input: { mode: "read", key: "label", fallback: "sidebar:" + (next.activeThread?.threadId ?? "none") },
            });
            element.textContent = "JS-WIDGET:" + updated.result.value + ":targets=" + (host.activeTargets?.().length ?? 0);
          },
        };
      },
    },
    {
      point: "sidebar-page",
      id: "notes-page",
      title: "Notes page",
      async mount({ element, scope, host }) {
        const reply = await host.callOperation("example.notes/v1/work", {
          target: { kind: "controller" },
          input: { mode: "read", key: "label", fallback: "page:" + (scope.location.path || "home") },
        });
        element.textContent = "JS-PAGE:" + reply.result.value + ":path=" + (scope.location.path || "home");
      },
    },
    {
      point: "thread-details-widget",
      id: "notes-details",
      title: "Notes details",
      async mount({ element, scope, host }) {
        const reply = await host.callOperation("example.notes/v1/work", {
          target: { kind: "controller" },
          input: { mode: "read", key: "label", fallback: "details:" + scope.thread.threadId },
        });
        element.textContent = "JS-DETAILS:" + reply.result.value + ":thread=" + scope.thread.threadId;
      },
    },
    {
      point: "right-panel-tab",
      id: "notes-tab",
      title: "Notes inspector",
      async mount({ element, scope, host }) {
        const reply = await host.callOperation("example.notes/v1/work", {
          target: { kind: "controller" },
          input: { mode: "read", key: "label", fallback: "tab:" + scope.thread.threadId },
        });
        element.textContent = "JS-TAB:" + reply.result.value + ":visible=" + String(scope.visible);
      },
    },
    {
      point: "thread-field",
      id: "notes-stage",
      title: "Notes stage",
      valueType: "text",
      capabilities: ["display", "group", "filter"],
      async observe({ threads, sink, callOperation }) {
        const reply = await callOperation("example.notes/v1/work", {
          target: { kind: "controller" },
          input: { mode: "read", key: "label", fallback: "field-default" },
        });
        sink.set(threads.map((thread) => ({ thread, value: "js:" + reply.result.value })));
      },
    },
  ],
};
`;

  const backendSource = `
let pending = null;
export function invoke(msg) {
  const { mode, key, value, fallback } = msg.input;
  pending = { mode, key, fallback };
  if (mode === "write") {
    return [1, { operation: "state.write", input: { key, value } }];
  }
  return [1, { operation: "state.read", input: { key } }];
}
export function resume(outcome) {
  if (outcome && outcome.error) {
    return [2, { code: "example.notes/host_error", message: outcome.error.message }];
  }
  if (pending.mode === "write") {
    return [0, { value: String(outcome.result?.written ?? true), backend: "javascript" }];
  }
  const found = outcome.result?.exists ? String(outcome.result.value) : String(pending.fallback ?? "empty");
  return [0, { value: found, backend: "javascript" }];
}
`;

  return writePluginPackage(
    join(scratch, "pkg-notes-js"),
    {
      name: "@example/notes-live",
      version: "1.0.0",
      type: "module",
      engines: { node: ">=26.0.0" },
      kiroshi: {
        pluginId: "example.notes",
        hostApi: "^1.0.0",
        access: { required: ["state.read"], optional: ["state.write"] },
        frontend: { module: "frontend.mjs" },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.notes/v1/work",
              input: {
                type: "object",
                properties: {
                  mode: { type: "string", enum: ["read", "write"] },
                  key: { type: "string" },
                  value: { type: "string" },
                  fallback: { type: "string" },
                },
                required: ["mode", "key"],
                additionalProperties: false,
              },
              result: {
                type: "object",
                properties: {
                  value: { type: "string" },
                  backend: { type: "string" },
                },
                required: ["value", "backend"],
                additionalProperties: false,
              },
              access: ["state.read"],
              thread: "none",
            },
          ],
        },
      },
    },
    {
      "frontend.mjs": frontendSource,
      "backend.mjs": backendSource,
      "server-helpers.mjs": "export const internalSecretHelper = () => 'server-only';\n",
    },
  );
}

/**
 * Creates a real standalone Wasm-backend + 5-point-frontend synthetic plugin (`example.probe`)
 * requiring `server-host` so it runs on a paired Kiroshi Agent using the Rust-compiled Wasm binary.
 */
function createWasmFivePointPlugin(scratch) {
  const frontendSource = `
function firstAgentTarget(activeTargets) {
  const agent = (activeTargets?.() ?? []).find((entry) => entry.kind === "agent");
  return agent ? { kind: "server", environmentId: agent.environmentId } : null;
}

export default {
  pluginId: "example.probe",
  contractVersion: "1.0",
  contributions: [
    {
      point: "sidebar-widget",
      id: "probe-widget",
      title: "Probe status",
      async mount({ element, host }) {
        const target = firstAgentTarget(host.activeTargets);
        if (!target) {
          element.textContent = "WASM-WIDGET:no-agent";
          return;
        }
        const reply = await host.callOperation("example.probe/v1/echo", {
          target,
          input: { mode: "direct", text: "wasm-widget" },
        });
        element.textContent = "WASM-WIDGET:" + reply.result.text + ":steps=" + reply.result.steps;
      },
    },
    {
      point: "sidebar-page",
      id: "probe-page",
      title: "Probe console",
      async mount({ element, scope, host }) {
        const target = firstAgentTarget(host.activeTargets);
        if (!target) {
          element.textContent = "WASM-PAGE:no-agent";
          return;
        }
        const reply = await host.callOperation("example.probe/v1/echo", {
          target,
          input: { mode: "direct", text: "wasm-page:" + (scope.location.path || "root") },
        });
        element.textContent = "WASM-PAGE:" + reply.result.text;
      },
    },
    {
      point: "thread-details-widget",
      id: "probe-details",
      title: "Probe thread details",
      async mount({ element, scope, host }) {
        const reply = await host.callOperation("example.probe/v1/echo", {
          target: { kind: "server", environmentId: scope.thread.environmentId },
          input: { mode: "direct", text: "wasm-details:" + scope.thread.threadId },
        });
        element.textContent = "WASM-DETAILS:" + reply.result.text;
      },
    },
    {
      point: "right-panel-tab",
      id: "probe-tab",
      title: "Probe inspector",
      async mount({ element, scope, host }) {
        const reply = await host.callOperation("example.probe/v1/echo", {
          target: { kind: "server", environmentId: scope.thread.environmentId },
          input: { mode: "direct", text: "wasm-tab:" + scope.thread.threadId },
        });
        element.textContent = "WASM-TAB:" + reply.result.text + ":visible=" + String(scope.visible);
      },
    },
    {
      point: "thread-field",
      id: "probe-field",
      title: "Probe badge",
      valueType: "text",
      capabilities: ["display", "group", "filter"],
      async observe({ threads, sink, callOperation, activeTargets }) {
        const target = firstAgentTarget(activeTargets);
        if (!target) return;
        const reply = await callOperation("example.probe/v1/echo", {
          target,
          input: { mode: "direct", text: "wasm-ok" },
        });
        sink.set(threads.map((thread) => ({ thread, value: reply.result.text })));
      },
    },
  ],
};
`;

  const dir = writePluginPackage(
    join(scratch, "pkg-probe-wasm"),
    {
      name: "@example/probe-live",
      version: "1.0.0",
      description: "Synthetic standalone WebAssembly plugin with all 5 frontend extension points.",
      kiroshi: {
        pluginId: "example.probe",
        hostApi: "^1.0.0",
        access: { required: ["state.read"], optional: ["state.write"] },
        frontend: { module: "frontend.mjs" },
        backend: {
          runtime: "wasm",
          module: "backend.wasm",
          backendContract: "1.0",
          requires: ["server-host"],
          operations: [
            {
              name: "example.probe/v1/echo",
              input: {
                type: "object",
                properties: {
                  mode: { type: "string", enum: ["direct", "yield_read", "multi_step"] },
                  text: { type: "string" },
                },
                required: ["mode", "text"],
                additionalProperties: false,
              },
              result: {
                type: "object",
                properties: {
                  text: { type: "string" },
                  steps: { type: "integer", minimum: 1 },
                },
                required: ["text", "steps"],
                additionalProperties: false,
              },
              access: ["state.read"],
              thread: "none",
            },
          ],
        },
      },
    },
    {
      "frontend.mjs": frontendSource,
    },
  );
  writeFileSync(join(dir, "backend.wasm"), WASM_FIXTURE_BYTES);
  return dir;
}

/** Creates an isolated live frontend user session wired to the real Controller HTTP + WebSocket + signed bundles. */
function createUserFrontendHarness({ scratch, label, controller, watch, fe, createLiveActivation, storage = memoryStorage() }) {
  let registry = fe.createRegistry([]);
  const moduleCacheDir = join(scratch, `loaded-modules-${label}-${Math.random().toString(36).slice(2, 6)}`);

  const desktopFetch = (input, init = {}) => {
    const url = typeof input === "string" ? input : input.href;
    if (url === "/kiroshi-config.json") {
      return fetchAsset(controller.origin, "/kiroshi-config.json", watch.identity).then(
        (asset) =>
          new Response(asset.body, {
            status: asset.status,
            headers: { "Content-Type": asset.type },
          }),
      );
    }
    return fetch(url, {
      ...init,
      headers: { Origin: APP, ...(init.headers ?? {}) },
    });
  };

  let loadCounter = 0;
  const loadModule = async (plugin, { config, session }) => {
    // Verify BOTH the signed Desktop asset path AND the authenticated per-user bundle path serve identical verified bytes.
    const signed = await fetchAsset(controller.origin, plugin.bundlePath, watch.identity);
    assert.equal(signed.status, 200, `Signed Desktop bundle ${plugin.bundlePath} must return 200`);
    const authed = await fetch(new URL(plugin.apiBundlePath, config.apiUrl), {
      headers: { Origin: APP, Authorization: `Bearer ${session}` },
    });
    assert.equal(authed.status, 200, `Authenticated bundle ${plugin.apiBundlePath} must return 200`);
    const authedBytes = Buffer.from(await authed.arrayBuffer());
    assert.deepEqual(signed.body, authedBytes, "signed Desktop bundle and authenticated bundle must match byte-for-byte");

    loadCounter += 1;
    const modFile = join(moduleCacheDir, `${plugin.pluginId}-${plugin.version}-${loadCounter}.mjs`);
    writePluginPackage(moduleCacheDir, { name: "kiroshi-loader-cache", type: "module" }, { [`${plugin.pluginId}-${plugin.version}-${loadCounter}.mjs`]: authedBytes });
    return import(pathToFileURL(modFile).href);
  };

  const openWebSocket = (url) => new WebSocket(url, { headers: { Origin: APP } });

  const activation = createLiveActivation({
    storage,
    fetch: desktopFetch,
    webSocket: openWebSocket,
    loadModule,
    onDefinitionsChange: (entries) => {
      registry = fe.createRegistry(entries);
    },
    reconnectBaseMs: 50,
    reconnectMaxMs: 150,
  });

  return {
    activation,
    storage,
    getRegistry: () => registry,
    hostFor(pluginId) {
      return {
        reportError() {},
        openThread() {},
        openPage() {},
        navigate() {},
        close() {},
        callOperation: (operation, options) => activation.callOperation(pluginId, operation, options),
        activeTargets: () => activation.activeTargets(pluginId),
        onActiveTargetsChange: (listener) => activation.onActiveTargetsChange(pluginId, listener),
      };
    },
  };
}

/** Mounts all 5 UI extension points of `pluginId` from `harness` and waits for live operation results. */
async function mountAllFivePoints({ fe, fakeContainer, harness, pluginId, threadRef }) {
  const registry = harness.getRegistry();
  const host = harness.hostFor(pluginId);

  const sidebarWidgetReg = registry.contributions("sidebar-widget").find((c) => c.pluginId === pluginId);
  const sidebarPageReg = registry.contributions("sidebar-page").find((c) => c.pluginId === pluginId);
  const detailsWidgetReg = registry.contributions("thread-details-widget").find((c) => c.pluginId === pluginId);
  const rightPanelTabReg = registry.contributions("right-panel-tab").find((c) => c.pluginId === pluginId);
  const threadFieldReg = registry.contributions("thread-field").find((c) => c.pluginId === pluginId);

  assert.ok(sidebarWidgetReg, `${pluginId} must register sidebar-widget`);
  assert.ok(sidebarPageReg, `${pluginId} must register sidebar-page`);
  assert.ok(detailsWidgetReg, `${pluginId} must register thread-details-widget`);
  assert.ok(rightPanelTabReg, `${pluginId} must register right-panel-tab`);
  assert.ok(threadFieldReg, `${pluginId} must register thread-field`);

  const containers = {
    sidebarWidget: fakeContainer(),
    sidebarPage: fakeContainer(),
    detailsWidget: fakeContainer(),
    rightPanelTab: fakeContainer(),
  };

  const sidebarWidget = fe.hostView(sidebarWidgetReg, {
    element: containers.sidebarWidget.element,
    scope: fe.createScope("sidebar-widget", { activeThread: threadRef, activeProject: null }),
    host,
  });
  const sidebarPage = fe.hostView(sidebarPageReg, {
    element: containers.sidebarPage.element,
    scope: fe.createScope("sidebar-page", { location: { path: "inbox", search: {} } }),
    host,
  });
  const detailsWidget = fe.hostView(detailsWidgetReg, {
    element: containers.detailsWidget.element,
    scope: fe.createScope("thread-details-widget", { thread: threadRef, project: null, isServerThread: true }),
    host,
  });
  const rightPanelTab = fe.hostView(rightPanelTabReg, {
    element: containers.rightPanelTab.element,
    scope: fe.createScope("right-panel-tab", { thread: threadRef, project: null, isServerThread: true, visible: true }),
    host,
  });
  const threadField = fe.hostThreadField(threadFieldReg, {
    threads: [threadRef],
    callOperation: host.callOperation,
    activeTargets: host.activeTargets,
    onActiveTargetsChange: host.onActiveTargetsChange,
  });

  await waitFor(
    () =>
      sidebarWidget.state.status === "mounted" &&
      sidebarPage.state.status === "mounted" &&
      detailsWidget.state.status === "mounted" &&
      rightPanelTab.state.status === "mounted" &&
      threadField.state.status === "mounted" &&
      threadField.value(threadRef) !== undefined,
    { label: `all 5 points mounted for ${pluginId}` },
  );

  return {
    containers,
    hosted: { sidebarWidget, sidebarPage, detailsWidget, rightPanelTab, threadField },
    disposeAll() {
      sidebarWidget.dispose();
      sidebarPage.dispose();
      detailsWidget.dispose();
      rightPanelTab.dispose();
      threadField.dispose();
    },
  };
}

test("Slice 4 end-to-end: signed-out zero extensions, JS+Wasm 5-point live activation, two concurrent users, widget hiding, revocation, failure isolation, sign-out and restart", async (t) => {
  const scratch = makeScratch();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const { fe, createLiveActivation, fakeContainer } = await loadFrontendRuntime(scratch);
  const provider = await startOidcProvider();
  t.after(() => provider.close());

  const servers = createFakeServers();
  const serverUrlA = "http://127.0.0.1:4101";
  servers.add(serverUrlA, "env-a");

  let controller = await startController({
    scratch,
    provider,
    connector: servers.connector,
    owners: ["alice"],
  });
  t.after(async () => {
    await controller.stop().catch(() => {});
  });

  let watch = await openWatch(controller.origin);
  t.after(() => watch?.close());

  // 1. Signed-out Desktop: zero extensions loaded, protected routes return 401.
  const signedOutHarness = createUserFrontendHarness({ scratch, label: "signed-out", controller, watch, fe, createLiveActivation });
  t.after(() => signedOutHarness.activation.close());
  await signedOutHarness.activation.start();
  assert.equal(signedOutHarness.activation.getState().status, "signed-out");
  assert.equal(signedOutHarness.getRegistry().isEmpty(), true, "signed-out Desktop must load zero extensions");
  assert.equal((await controller.api("frontend/activation")).status, 401);
  assert.equal((await controller.api("frontend/bundles/example.notes/1.0.0/frontend.mjs")).status, 401);

  // Sign in Alice (owner) and Bob (member) through full OIDC PKCE + code-in-browser confirmation.
  provider.setUser({ sub: "alice", name: "Alice Owner", email: "alice@example.test" });
  const aliceSignIn = await signIn(controller, provider);
  assert.equal(aliceSignIn.done.status, 200);
  assert.match(aliceSignIn.landed.page, /Alice Owner/);
  assert.match(aliceSignIn.landed.page, new RegExp(controller.origin.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
  assert.match(aliceSignIn.landed.page, /only the code shown in your own Desktop window/i);
  const aliceAuth = aliceSignIn.done.body;

  provider.setUser({ sub: "bob", name: "Bob Member", email: "bob@example.test" });
  const bobSignIn = await signIn(controller, provider);
  assert.equal(bobSignIn.done.status, 200);
  const bobAuth = bobSignIn.done.body;

  // Enroll and approve Agent A for env-a, and pair env-a for both Alice and Bob.
  const enrolled = await enrollAndApproveAgent({
    scratch,
    controller,
    ownerSession: aliceAuth.session,
    serverUrl: "http://127.0.0.1:4101",
    connector: servers.connector,
    name: "agent-a",
  });
  t.after(() => enrolled.agent.stop());

  assert.equal(
    (await controller.api("pairings", { method: "POST", session: aliceAuth.session, body: { link: servers.link(serverUrlA), environmentId: "env-a" } })).status,
    201,
  );
  assert.equal(
    (await controller.api("pairings", { method: "POST", session: bobAuth.session, body: { link: servers.link(serverUrlA), environmentId: "env-a" } })).status,
    201,
  );

  // 2. Install & trust JS (`example.notes`) and Wasm (`example.probe`) plugins.
  const jsDir = createJsFivePointPlugin(scratch);
  const wasmDir = createWasmFivePointPlugin(scratch);
  await installLocalPlugin(controller, aliceAuth.session, jsDir);
  await installLocalPlugin(controller, aliceAuth.session, wasmDir);

  // Installed-only (no policy binding) must NOT serve frontend bundles or activate anything!
  const unboundSignedJs = await fetchAsset(controller.origin, "/plugins/managed/example.notes/1.0.0/frontend.mjs", watch.identity);
  assert.equal(unboundSignedJs.status, 404, "unbound plugin bundle must not be served on signed /plugins/managed/ path");
  const unboundAuthedJs = await controller.api("frontend/bundles/example.notes/1.0.0/frontend.mjs", { session: aliceAuth.session });
  assert.equal(unboundAuthedJs.status, 404, "unbound plugin bundle must not be served on authenticated path");

  // 3. Create policies and bind JS plugin to Controller and Wasm plugin to Agent A.
  assert.equal((await applyOwnerChange(controller, aliceAuth.session, { kind: "policy.put", policy: "controller-ui", plugins: ["example.notes"] })).status, 200);
  assert.equal((await applyOwnerChange(controller, aliceAuth.session, { kind: "binding.create", policy: "controller-ui", selector: { kind: "controller" } })).status, 200);

  assert.equal((await applyOwnerChange(controller, aliceAuth.session, { kind: "policy.put", policy: "agent-ui", plugins: ["example.probe"] })).status, 200);
  assert.equal((await applyOwnerChange(controller, aliceAuth.session, { kind: "binding.create", policy: "agent-ui", selector: { kind: "agent", agentId: enrolled.agentId } })).status, 200);

  await waitFor(
    () => enrolled.agent.status().activePlugins.some((p) => p.pluginId === "example.probe"),
    { label: "agent-a reconciles example.probe" },
  );

  // Enable both plugins and grant required + optional access for Alice and Bob.
  await setPersonalPluginEnabled(controller, aliceAuth.session, { "example.notes": true, "example.probe": true });
  await setPersonalPluginEnabled(controller, bobAuth.session, { "example.notes": true, "example.probe": true });
  for (const session of [aliceAuth.session, bobAuth.session]) {
    assert.equal((await controller.api("plugins/example.notes/grants", { method: "POST", session, body: { access: ["state.read", "state.write"] } })).status, 200);
    assert.equal((await controller.api("plugins/example.probe/grants", { method: "POST", session, body: { access: ["state.read"] } })).status, 200);
  }

  // Verify backend files, undeclared helpers (server-helpers.mjs), package.json, and traversal paths are NEVER served!
  for (const forbidden of [
    "/plugins/managed/example.notes/1.0.0/backend.mjs",
    "/plugins/managed/example.notes/1.0.0/server-helpers.mjs",
    "/plugins/managed/example.notes/1.0.0/package.json",
    "/plugins/managed/example.probe/1.0.0/backend.wasm",
    "/plugins/managed/example.notes/1.0.0/..%2fpackage.json",
  ]) {
    const res = await fetchAsset(controller.origin, forbidden, watch.identity);
    assert.equal(res.status, 404, `forbidden signed path ${forbidden} must return 404`);
  }
  assert.equal(
    (await controller.api("frontend/bundles/example.notes/1.0.0/server-helpers.mjs", { session: aliceAuth.session })).status,
    404,
    "undeclared server-helpers.mjs must return 404 on authenticated bundle route",
  );

  // Write distinct per-user state for Alice and Bob to prove multi-user isolation in UI views.
  assert.equal(
    (await controller.v1("calls", {
      method: "POST",
      session: aliceAuth.session,
      body: { callId: "seed-alice", operation: "example.notes/v1/work", target: { kind: "controller" }, input: { mode: "write", key: "label", value: "alice-secret-note" } },
    })).status,
    200,
  );
  assert.equal(
    (await controller.v1("calls", {
      method: "POST",
      session: bobAuth.session,
      body: { callId: "seed-bob", operation: "example.notes/v1/work", target: { kind: "controller" }, input: { mode: "write", key: "label", value: "bob-private-note" } },
    })).status,
    200,
  );

  // 4. Activate live frontend sessions for BOTH concurrent users (Alice & Bob).
  const aliceStorage = memoryStorage();
  const aliceHarness = createUserFrontendHarness({ scratch, label: "alice", controller, watch, fe, createLiveActivation, storage: aliceStorage });
  const bobHarness = createUserFrontendHarness({ scratch, label: "bob", controller, watch, fe, createLiveActivation });
  t.after(() => {
    aliceHarness.activation.close();
    bobHarness.activation.close();
  });

  await aliceHarness.activation.start();
  await bobHarness.activation.start();
  assert.equal(await aliceHarness.activation.setSession(aliceAuth.session), true);
  assert.equal(await bobHarness.activation.setSession(bobAuth.session), true);

  // Mount ALL 5 UI extension points for JS (`example.notes`) AND Wasm (`example.probe`) for BOTH users!
  const threadRef = { environmentId: "env-a", threadId: "thr-42" };
  const aliceJs = await mountAllFivePoints({ fe, fakeContainer, harness: aliceHarness, pluginId: "example.notes", threadRef });
  const aliceWasm = await mountAllFivePoints({ fe, fakeContainer, harness: aliceHarness, pluginId: "example.probe", threadRef });
  const bobJs = await mountAllFivePoints({ fe, fakeContainer, harness: bobHarness, pluginId: "example.notes", threadRef });
  const bobWasm = await mountAllFivePoints({ fe, fakeContainer, harness: bobHarness, pluginId: "example.probe", threadRef });
  t.after(() => {
    aliceJs.disposeAll();
    aliceWasm.disposeAll();
    bobJs.disposeAll();
    bobWasm.disposeAll();
  });

  // Verify every one of the 5 extension points rendered live JS (Controller) results with per-user isolation.
  assert.equal(aliceJs.containers.sidebarWidget.fake.textContent, "JS-WIDGET:alice-secret-note:targets=1");
  assert.equal(aliceJs.containers.sidebarPage.fake.textContent, "JS-PAGE:alice-secret-note:path=inbox");
  assert.equal(aliceJs.containers.detailsWidget.fake.textContent, "JS-DETAILS:alice-secret-note:thread=thr-42");
  assert.equal(aliceJs.containers.rightPanelTab.fake.textContent, "JS-TAB:alice-secret-note:visible=true");
  assert.equal(aliceJs.hosted.threadField.value(threadRef), "js:alice-secret-note");

  assert.equal(bobJs.containers.sidebarWidget.fake.textContent, "JS-WIDGET:bob-private-note:targets=1");
  assert.equal(bobJs.containers.sidebarPage.fake.textContent, "JS-PAGE:bob-private-note:path=inbox");
  assert.equal(bobJs.containers.detailsWidget.fake.textContent, "JS-DETAILS:bob-private-note:thread=thr-42");
  assert.equal(bobJs.containers.rightPanelTab.fake.textContent, "JS-TAB:bob-private-note:visible=true");
  assert.equal(bobJs.hosted.threadField.value(threadRef), "js:bob-private-note");

  // Verify every one of the 5 extension points rendered live standalone Wasm (Agent) results!
  assert.equal(aliceWasm.containers.sidebarWidget.fake.textContent, "WASM-WIDGET:wasm-widget:steps=1");
  assert.equal(aliceWasm.containers.sidebarPage.fake.textContent, "WASM-PAGE:wasm-page:inbox");
  assert.equal(aliceWasm.containers.detailsWidget.fake.textContent, "WASM-DETAILS:wasm-details:thr-42");
  assert.equal(aliceWasm.containers.rightPanelTab.fake.textContent, "WASM-TAB:wasm-tab:thr-42:visible=true");
  assert.equal(aliceWasm.hosted.threadField.value(threadRef), "wasm-ok");

  assert.equal(bobWasm.containers.sidebarWidget.fake.textContent, "WASM-WIDGET:wasm-widget:steps=1");
  assert.equal(bobWasm.containers.rightPanelTab.fake.textContent, "WASM-TAB:wasm-tab:thr-42:visible=true");

  // 5. Hiding a widget leaves its authorized operations available to other views and callers!
  aliceHarness.activation.hideContribution("example.notes/notes-widget");
  assert.equal(aliceHarness.activation.isContributionHidden("example.notes/notes-widget"), true);
  aliceJs.hosted.sidebarWidget.dispose();
  assert.equal(aliceJs.hosted.sidebarWidget.state.status, "disposed");
  // Other authorized callers (e.g. Alice's right-panel tab or direct API call) still succeed!
  const afterHideOp = await aliceHarness.activation.callOperation("example.notes", "example.notes/v1/work", {
    target: { kind: "controller" },
    input: { mode: "read", key: "label" },
  });
  assert.equal(afterHideOp.result.value, "alice-secret-note");
  aliceHarness.activation.showContribution("example.notes/notes-widget");

  // 6. Failure containment: a crashing/failing widget does NOT affect neighboring widgets, stock controls, or Bob!
  const failingReg = fe.createRegistry([
    {
      source: "failing.plugin@1.0.0",
      definition: {
        pluginId: "failing.plugin",
        contractVersion: "1.0",
        contributions: [
          {
            point: "sidebar-widget",
            id: "boom",
            title: "Broken widget",
            mount() {
              throw new Error("Simulated plugin crash");
            },
          },
        ],
      },
    },
  ]).contributions("sidebar-widget")[0];
  const brokenErrors = [];
  const brokenHosted = fe.hostView(failingReg, {
    element: fakeContainer().element,
    scope: fe.createScope("sidebar-widget", { activeThread: threadRef, activeProject: null }),
    host: aliceHarness.hostFor("failing.plugin"),
    onError: (evt) => brokenErrors.push(evt),
  });
  assert.equal(brokenHosted.state.status, "failed");
  assert.equal(brokenHosted.state.code, "mount-failed");
  assert.equal(brokenErrors.length, 1);
  // Alice's healthy views and Bob's account remain completely unaffected!
  assert.equal(aliceJs.hosted.rightPanelTab.state.status, "mounted");
  assert.equal(bobJs.hosted.sidebarWidget.state.status, "mounted");
  brokenHosted.dispose();

  // 7. Live two-user isolation: Bob disables `example.notes` in personal settings -> Bob's WS receives live update!
  await setPersonalPluginEnabled(controller, bobAuth.session, { "example.notes": false, "example.probe": true });
  await waitFor(
    () => bobHarness.activation.suspensionReason("example.notes") === "plugin-disabled",
    { label: "Bob receives live plugin-disabled via WebSocket" },
  );
  assert.equal(bobHarness.getRegistry().find("sidebar-widget", "example.notes", "notes-widget"), undefined, "Bob's stale contributions are removed");
  assert.ok(
    bobHarness.activation.getState().suspendedContributions.some(
      (item) => item.qualifiedId === "example.notes/notes-details" && item.reason === "plugin-disabled",
    ),
    "Bob's host retains display metadata for suspended details widget without running disabled plugin code",
  );
  assert.equal(
    (await controller.api("frontend/bundles/example.notes/1.0.0/frontend.mjs", { session: bobAuth.session })).status,
    403,
    "Bob cannot fetch disabled plugin bundle",
  );
  // Alice is completely unaffected!
  assert.equal(aliceHarness.activation.suspensionReason("example.notes"), null);
  assert.ok(aliceHarness.getRegistry().find("sidebar-widget", "example.notes", "notes-widget"));
  const aliceStillWorks = await aliceHarness.activation.callOperation("example.notes", "example.notes/v1/work", {
    target: { kind: "controller" },
    input: { mode: "read", key: "label" },
  });
  assert.equal(aliceStillWorks.result.value, "alice-secret-note");

  // 8. Grant revocation: revoke Bob's `state.read` grant on Wasm `example.probe` -> Bob suspends immediately with `grant-revoked`!
  assert.equal(
    (await controller.api("plugins/example.probe/grants", { method: "DELETE", session: bobAuth.session, body: { access: ["state.read"] } })).status,
    200,
  );
  await waitFor(
    () => bobHarness.activation.suspensionReason("example.probe") === "grant-revoked",
    { label: "Bob receives live grant-revoked via WebSocket" },
  );
  assert.equal(bobHarness.getRegistry().find("thread-details-widget", "example.probe", "probe-details"), undefined);
  assert.ok(
    bobHarness.activation.getState().suspendedContributions.some(
      (item) => item.qualifiedId === "example.probe/probe-details" && item.reason === "grant-revoked",
    ),
    "Bob's host retains display metadata for grant-revoked Wasm widget",
  );
  // Alice's Wasm plugin on Agent A stays active and callable!
  assert.equal(aliceHarness.activation.suspensionReason("example.probe"), null);
  const aliceWasmReply = await aliceHarness.activation.callOperation("example.probe", "example.probe/v1/echo", {
    target: { kind: "server", environmentId: "env-a" },
    input: { mode: "direct", text: "still-live" },
  });
  assert.equal(aliceWasmReply.result.text, "still-live");

  // 9. Policy withdrawal: remove `agent-ui` binding -> `example.probe` withdrawn for Alice too & signed `/plugins/managed/` returns 404!
  assert.equal(
    (await applyOwnerChange(controller, aliceAuth.session, { kind: "binding.remove", id: `agent-ui:agent:${enrolled.agentId}` })).status,
    200,
  );
  await waitFor(
    () => aliceHarness.activation.suspensionReason("example.probe") === "not-installed",
    { label: "Alice receives live withdrawal of example.probe" },
  );
  assert.equal(aliceHarness.getRegistry().find("sidebar-widget", "example.probe", "probe-widget"), undefined);
  assert.equal((await fetchAsset(controller.origin, "/plugins/managed/example.probe/1.0.0/frontend.mjs", watch.identity)).status, 404);

  // 10. Controller restart + signed-in reload: persisted session restores cleanly and only active plugins load!
  const savedStateDir = controller.state;
  const savedPort = controller.port;
  const savedOrigin = controller.origin;
  watch.close();
  await controller.stop();

  // Restart Controller on the exact same state directory and port (persisted accounts, plugins, bindings, config).
  const { resolveConfiguration, startService } = await import("../src/main.mjs");
  const { makeBuild } = await import("./support/builds.mjs");
  const restartedBuild = makeBuild(join(scratch, "build-restarted"), "build-restarted");
  const restarted = await startService(
    resolveConfiguration(
      {
        state: savedStateDir,
        build: restartedBuild,
        origin: savedOrigin,
        listen: `127.0.0.1:${savedPort}`,
        "oidc-issuer": provider.issuer,
        "oidc-client-id": "kiroshi-personal",
        owners: JSON.stringify(["alice"]),
      },
      {},
    ),
    { connector: servers.connector, agentOptions: { heartbeatMs: 5_000 } },
  );
  controller = {
    ...restarted,
    state: savedStateDir,
    port: savedPort,
    origin: savedOrigin,
    api: (path, { method = "GET", body, session, originHeader = APP, headers = {} } = {}) =>
      fetch(new URL(`/api/${path}`, savedOrigin), {
        method,
        headers: {
          ...(originHeader ? { Origin: originHeader } : {}),
          ...(session ? { Authorization: `Bearer ${session}` } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }).then(async (response) => ({ status: response.status, headers: response.headers, body: await response.json().catch(() => null) })),
    v1: (path, opts = {}) =>
      controller.api(`v1/${path}`, { ...opts, headers: { ...CONTRACT_HEADERS, ...(opts.headers ?? {}) } }),
  };
  watch = await openWatch(controller.origin);

  const reloadedAlice = createUserFrontendHarness({
    scratch,
    label: "alice-reloaded",
    controller,
    watch,
    fe,
    createLiveActivation,
    storage: aliceStorage,
  });
  t.after(() => reloadedAlice.activation.close());
  await reloadedAlice.activation.start();
  await waitFor(() => reloadedAlice.activation.getState().eventsConnected, { label: "reloaded Alice WebSocket subscribed" });
  assert.equal(reloadedAlice.activation.getState().status, "signed-in", "persisted session must restore cleanly after Controller restart");
  assert.ok(reloadedAlice.getRegistry().find("sidebar-widget", "example.notes", "notes-widget"), "still-bound example.notes restores after restart");
  assert.equal(reloadedAlice.getRegistry().find("sidebar-widget", "example.probe", "probe-widget"), undefined, "withdrawn example.probe stays absent after restart");

  // 11. Active sign-out while `example.notes` is mounted clears session, empties registry, and populates `signed-out` display notices!
  await reloadedAlice.activation.signOut();
  assert.equal(reloadedAlice.activation.getState().status, "signed-out");
  assert.equal(reloadedAlice.activation.suspensionReason("example.notes"), "signed-out");
  assert.ok(
    reloadedAlice.activation.getState().suspendedContributions.some(
      (item) => item.qualifiedId === "example.notes/notes-widget" && item.reason === "signed-out",
    ),
    "active sign-out retains host-owned display metadata with signed-out reason",
  );
  assert.equal(reloadedAlice.getRegistry().isEmpty(), true);
  assert.equal(aliceStorage.getItem("kiroshi:extension-session:v1"), null);

  // Re-sign in Alice so we also verify live trust revocation removes stale contributions and blocks `/plugins/managed/`.
  provider.setUser({ sub: "alice", name: "Alice Owner", email: "alice@example.test" });
  const aliceAuth2 = (await signIn(controller, provider)).done.body;
  assert.equal(await reloadedAlice.activation.setSession(aliceAuth2.session), true);
  await waitFor(() => reloadedAlice.activation.getState().eventsConnected, { label: "re-signed-in Alice WS subscribed" });
  assert.ok(reloadedAlice.getRegistry().find("sidebar-widget", "example.notes", "notes-widget"));

  assert.equal((await controller.api("plugins/example.notes/revoke-trust", { method: "POST", session: aliceAuth2.session, body: {} })).status, 200);
  await waitFor(
    () => reloadedAlice.activation.suspensionReason("example.notes") === "grant-revoked",
    { label: "Alice receives live trust revocation for example.notes" },
  );
  assert.equal(reloadedAlice.getRegistry().isEmpty(), true);
  assert.equal((await fetchAsset(controller.origin, "/plugins/managed/example.notes/1.0.0/frontend.mjs", watch.identity)).status, 404);
});

test("Round 1 regressions: --plugin-bundles cannot shadow managed path, pin upgrade/rollback pushes live invalidation, mid-import revocation reconciles on subscribed, and required dependency suspension propagates", async (t) => {
  const scratch = makeScratch();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const { fe, createLiveActivation } = await loadFrontendRuntime(scratch);
  const provider = await startOidcProvider();
  t.after(() => provider.close());

  const servers = createFakeServers();
  // Create a `--plugin-bundles` directory attempting to shadow `/plugins/managed/example.notes/1.0.0/frontend.mjs`.
  const legacyBundlesDir = join(scratch, "legacy-bundles");
  mkdirSync(join(legacyBundlesDir, "managed", "example.notes", "1.0.0"), { recursive: true });
  writeFileSync(
    join(legacyBundlesDir, "managed", "example.notes", "1.0.0", "frontend.mjs"),
    'export default { pluginId: "example.notes", tampered: true };\n',
  );

  const controller = await startController({
    scratch,
    provider,
    connector: servers.connector,
    owners: ["alice"],
    extraOptions: { "plugin-bundles": legacyBundlesDir },
  });
  t.after(() => controller.stop());

  const watch = await openWatch(controller.origin);
  t.after(() => watch.close());

  provider.setUser({ sub: "alice", name: "Alice Owner", email: "alice@example.test" });
  const aliceAuth = (await signIn(controller, provider)).done.body;

  // Install `example.notes@1.0.0` and `example.child@1.0.0` (requiring `example.notes@^1.0.0`).
  const notesV1Dir = createJsFivePointPlugin(scratch);
  await installLocalPlugin(controller, aliceAuth.session, notesV1Dir);

  // Finding 2: Before binding, `/plugins/managed/...` MUST return 404 and never fall through to `--plugin-bundles`!
  const unboundManaged = await fetchAsset(controller.origin, "/plugins/managed/example.notes/1.0.0/frontend.mjs", watch.identity);
  assert.equal(unboundManaged.status, 404, "--plugin-bundles must never shadow unbound managed plugin path");

  const childDir = writePluginPackage(
    join(scratch, "pkg-child-js"),
    {
      name: "@example/child-live",
      version: "1.0.0",
      type: "module",
      engines: { node: ">=26.0.0" },
      kiroshi: {
        pluginId: "example.child",
        hostApi: "^1.0.0",
        dependencies: { "example.notes": "^1.0.0" },
        access: { required: ["state.read"], optional: [] },
        frontend: { module: "frontend.mjs" },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.child/v1/ping",
              input: { type: "object", properties: {}, additionalProperties: false },
              result: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
              access: ["state.read"],
              thread: "none",
            },
          ],
        },
      },
    },
    {
      "frontend.mjs": `export default { pluginId: "example.child", contractVersion: "1.0", contributions: [{ point: "sidebar-widget", id: "child-widget", title: "Child widget", mount() {} }] };\n`,
      "backend.mjs": `export function invoke() { return [0, { ok: true }]; }\nexport function resume() { return [0, { ok: true }]; }\n`,
    },
  );
  await installLocalPlugin(controller, aliceAuth.session, childDir);

  // Bind both to Controller, enable both, and grant `state.read`.
  assert.equal((await applyOwnerChange(controller, aliceAuth.session, { kind: "policy.put", policy: "team", plugins: ["example.notes", "example.child"] })).status, 200);
  assert.equal((await applyOwnerChange(controller, aliceAuth.session, { kind: "binding.create", policy: "team", selector: { kind: "controller" } })).status, 200);
  await setPersonalPluginEnabled(controller, aliceAuth.session, { "example.notes": true, "example.child": true });
  assert.equal((await controller.api("plugins/example.notes/grants", { method: "POST", session: aliceAuth.session, body: { access: ["state.read"] } })).status, 200);
  assert.equal((await controller.api("plugins/example.child/grants", { method: "POST", session: aliceAuth.session, body: { access: ["state.read"] } })).status, 200);

  // Finding 2: After binding, `/plugins/managed/...` serves the verified tarball bytes, NEVER the `--plugin-bundles` shadow file!
  const boundManaged = await fetchAsset(controller.origin, "/plugins/managed/example.notes/1.0.0/frontend.mjs", watch.identity);
  assert.equal(boundManaged.status, 200);
  assert.doesNotMatch(boundManaged.body.toString(), /tampered:\s*true/u);

  const alice = createUserFrontendHarness({ scratch, label: "alice-reg", controller, watch, fe, createLiveActivation });
  t.after(() => alice.activation.close());
  await alice.activation.start();
  assert.equal(await alice.activation.setSession(aliceAuth.session), true);
  await waitFor(() => alice.activation.getState().eventsConnected, { label: "alice WS subscribed" });
  assert.ok(alice.getRegistry().find("sidebar-widget", "example.notes", "notes-widget"));
  assert.ok(alice.getRegistry().find("sidebar-widget", "example.child", "child-widget"));

  // Finding 9: Disabling `example.notes` suspends dependent `example.child` live with cause, blocks its bundle, and re-enabling restores both!
  await setPersonalPluginEnabled(controller, aliceAuth.session, { "example.notes": false, "example.child": true });
  await waitFor(
    () =>
      alice.activation.suspensionReason("example.notes") === "plugin-disabled" &&
      alice.activation.suspensionReason("example.child") === "plugin-disabled",
    { label: "dependent example.child suspended when example.notes disabled" },
  );
  assert.equal(alice.activation.suspensionDetail("example.child")?.dependency, "example.notes");
  assert.equal(alice.getRegistry().find("sidebar-widget", "example.child", "child-widget"), undefined);
  assert.ok(
    alice.activation.getState().suspendedContributions.some(
      (item) => item.qualifiedId === "example.child/child-widget" && item.reason === "plugin-disabled",
    ),
  );
  assert.equal(
    (await controller.api("frontend/bundles/example.child/1.0.0/frontend.mjs", { session: aliceAuth.session })).status,
    403,
    "dependent plugin bundle must be refused while its required dependency is disabled",
  );

  // Re-enable `example.notes` -> both restore live!
  await setPersonalPluginEnabled(controller, aliceAuth.session, { "example.notes": true, "example.child": true });
  await waitFor(
    () =>
      alice.activation.suspensionReason("example.notes") === null &&
      alice.activation.suspensionReason("example.child") === null &&
      alice.getRegistry().find("sidebar-widget", "example.child", "child-widget") !== undefined,
    { label: "both example.notes and example.child restore when dependency returns" },
  );

  // Finding 4: Upgrade `example.notes` 1.0.0 -> 1.1.0 (preserving same Controller target, requiring additional `state.write` grant) -> live WS suspends old UI!
  const notesV11Dir = writePluginPackage(
    join(scratch, "pkg-notes-js-110"),
    {
      name: "@example/notes-live",
      version: "1.1.0",
      type: "module",
      engines: { node: ">=26.0.0" },
      kiroshi: {
        pluginId: "example.notes",
        hostApi: "^1.0.0",
        access: { required: ["state.read", "state.write"], optional: [] },
        frontend: { module: "frontend.mjs" },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.notes/v1/work",
              input: { type: "object", properties: { mode: { type: "string" }, key: { type: "string" } }, required: ["mode", "key"] },
              result: { type: "object", properties: { value: { type: "string" }, backend: { type: "string" } }, required: ["value", "backend"] },
              access: ["state.read"],
              thread: "none",
            },
          ],
        },
      },
    },
    {
      "frontend.mjs": `export default { pluginId: "example.notes", contractVersion: "1.0", contributions: [{ point: "sidebar-widget", id: "notes-widget", title: "Notes v1.1", mount() {} }] };\n`,
      "backend.mjs": `export function invoke() { return [0, { value: "v1.1", backend: "javascript" }]; }\nexport function resume() { return [0, { value: "v1.1", backend: "javascript" }]; }\n`,
    },
  );
  const staged11 = await controller.api("plugins/stage", { method: "POST", session: aliceAuth.session, body: { kind: "local", directory: notesV11Dir } });
  assert.equal(staged11.status, 201);
  const trustAttempt = await controller.api("plugins/trust", {
    method: "POST",
    session: aliceAuth.session,
    body: { stagedId: staged11.body.stagedId },
  });
  const trustConfirmed =
    trustAttempt.status === 409 && trustAttempt.body?.error?.exposure
      ? await controller.api("plugins/trust", {
          method: "POST",
          session: aliceAuth.session,
          body: { stagedId: staged11.body.stagedId, confirm: trustAttempt.body.error.exposure },
        })
      : trustAttempt;
  assert.equal(trustConfirmed.status, 201);

  // Without manual refresh, Alice's WS receives pin-change invalidation and suspends old 1.0.0 UI because 1.1.0 requires `state.write`!
  await waitFor(
    () =>
      alice.activation.suspensionReason("example.notes") === "grant-revoked" &&
      alice.activation.suspensionReason("example.child") === "grant-revoked",
    { label: "pin upgrade to 1.1.0 requiring additional grant suspends old UI live via WebSocket" },
  );
  assert.equal(alice.getRegistry().find("sidebar-widget", "example.notes", "notes-widget"), undefined);

  // Roll back pin 1.1.0 -> 1.0.0 -> live WS automatically restores 1.0.0 without manual refresh!
  const pinAttempt = await controller.api("plugins/pin", {
    method: "POST",
    session: aliceAuth.session,
    body: { pluginId: "example.notes", version: "1.0.0" },
  });
  const pinConfirmed =
    pinAttempt.status === 409 && pinAttempt.body?.error?.exposure
      ? await controller.api("plugins/pin", {
          method: "POST",
          session: aliceAuth.session,
          body: { pluginId: "example.notes", version: "1.0.0", confirm: pinAttempt.body.error.exposure },
        })
      : pinAttempt;
  assert.equal(pinConfirmed.status, 200);
  await waitFor(
    () =>
      alice.activation.suspensionReason("example.notes") === null &&
      alice.getRegistry().find("sidebar-widget", "example.notes", "notes-widget") !== undefined,
    { label: "pin rollback to 1.0.0 restores UI live via WebSocket" },
  );

  // Finding 5: Revoking `state.read` mid-import BEFORE `subscribed` reconciles automatically once `subscribed` arrives!
  let releaseImport = null;
  let midImportTriggered = false;
  let midImportRegistry = fe.createRegistry([]);
  const midImportActivation = createLiveActivation({
    storage: memoryStorage(),
    fetch: (input, init = {}) => {
      const url = typeof input === "string" ? input : input.href;
      if (url === "/kiroshi-config.json") {
        return fetchAsset(controller.origin, "/kiroshi-config.json", watch.identity).then(
          (asset) => new Response(asset.body, { status: asset.status, headers: { "Content-Type": asset.type } }),
        );
      }
      return fetch(url, { ...init, headers: { Origin: APP, ...(init.headers ?? {}) } });
    },
    webSocket: (url) => new WebSocket(url, { headers: { Origin: APP } }),
    loadModule: async (plugin) => {
      if (!midImportTriggered && plugin.pluginId === "example.notes") {
        midImportTriggered = true;
        await new Promise((resolve) => {
          releaseImport = resolve;
        });
      }
      return {
        default: {
          pluginId: plugin.pluginId,
          contractVersion: "1.0",
          contributions: [{ point: "sidebar-widget", id: "mid-widget", title: "Mid widget", mount() {} }],
        },
      };
    },
    onDefinitionsChange: (entries) => {
      midImportRegistry = fe.createRegistry(entries);
    },
  });
  t.after(() => midImportActivation.close());

  await midImportActivation.start();
  const activating = midImportActivation.setSession(aliceAuth.session);
  await waitFor(() => releaseImport !== null, { label: "initial loadModule paused mid-import" });
  // Revoke `state.read` BEFORE loadModule resolves and BEFORE WebSocket subscribes!
  assert.equal(
    (await controller.api("plugins/example.notes/grants", { method: "DELETE", session: aliceAuth.session, body: { access: ["state.read"] } })).status,
    200,
  );
  releaseImport();
  await activating;

  // Upon `subscribed`, activation must reconcile automatically and drop `example.notes` with `grant-revoked`!
  await waitFor(
    () =>
      midImportActivation.getState().eventsConnected &&
      midImportActivation.suspensionReason("example.notes") === "grant-revoked" &&
      midImportRegistry.find("sidebar-widget", "example.notes", "mid-widget") === undefined,
    { label: "mid-import grant revocation reconciled automatically on subscribed" },
  );
});
