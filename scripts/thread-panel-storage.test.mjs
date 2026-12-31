import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

// The derivation copies the contract beside the host in the generated checkout.
const host = new URL(
  "../derivation/web/kiroshi/panel-storage.ts",
  import.meta.url,
);
const contract = new URL(
  "../packages/frontend-extensions/src/index.ts",
  import.meta.url,
);
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      context.parentURL === host.href &&
        specifier === "../frontend-extensions/index.ts"
        ? contract.href
        : specifier,
      context,
    );
  },
});
const {
  KIROSHI_PANEL_STORAGE_KEY,
  kiroshiPanelSurface,
  stockPanelTabsFirst,
  withKiroshiPanelStorage,
} = await import(host.href);
hook.deregister();

const stockKey = "t3code:right-panel-state:v2";
const diff = { kind: "diff", id: "diff" };
const terminal = { kind: "terminal", id: "terminal:one" };
const plugin = kiroshiPanelSurface("kiroshi.synthetic", "notes", "Notes");
const nextPlugin = kiroshiPanelSurface("kiroshi.synthetic", "stats", "Stats");

function state(threads) {
  return {
    version: 2,
    state: { byThreadKey: threads, anotherStockProperty: true },
  };
}

function panel(surfaces, activeSurfaceId, isOpen = true) {
  return { surfaces, activeSurfaceId, isOpen };
}

function setup() {
  const entries = new Map();
  const forgotten = [];
  const rawStorage = {
    getItem: (name) => entries.get(name) ?? null,
    setItem: (name, value) => entries.set(name, value),
    removeItem: (name) => entries.delete(name),
  };
  const stockStorage = {
    getItem: (name) => {
      const raw = entries.get(name);
      return raw === undefined ? null : JSON.parse(raw);
    },
    setItem: (name, value) => entries.set(name, JSON.stringify(value)),
    removeItem: (name) => entries.delete(name),
    forget: (key) => forgotten.push(key),
  };
  return {
    entries,
    forgotten,
    open: () => withKiroshiPanelStorage(stockStorage, 2, rawStorage),
  };
}

test("an empty plugin panel snapshot preserves stock storage and writes no plugin key", () => {
  const { entries, open } = setup();
  const snapshot = state({ "environment/one": panel([diff], diff.id) });
  open().setItem(stockKey, snapshot);
  assert.deepEqual(JSON.parse(entries.get(stockKey)), snapshot);
  assert.deepEqual([...entries.keys()], [stockKey]);
  assert.deepEqual(open().getItem(stockKey), snapshot);
});

test("plugin tabs restore their own selection by thread and environment and stay out of bundled storage", () => {
  const { entries, open } = setup();
  const first = "local/same-thread";
  const second = "paired/same-thread";
  const third = "paired/other-thread";
  const snapshot = state({
    [first]: panel([diff, plugin, nextPlugin], plugin.id),
    [second]: panel([terminal, nextPlugin], terminal.id),
    [third]: panel([plugin], plugin.id, false),
  });
  const storage = open();
  storage.setItem(stockKey, snapshot);
  const bundled = JSON.parse(entries.get(stockKey));
  assert.deepEqual(bundled.state.byThreadKey, {
    [first]: panel([diff], diff.id),
    [second]: panel([terminal], terminal.id),
    [third]: panel([], null, false),
  });
  assert.equal(bundled.state.anotherStockProperty, true);
  assert.deepEqual(open().getItem(stockKey), snapshot);
  storage.setItem(stockKey, state({ [first]: panel([diff], diff.id) }));
  assert.equal(entries.has(KIROSHI_PANEL_STORAGE_KEY), false);
});

test("forgetting a removed thread clears its saved plugin tabs and forwards to stock storage", () => {
  const { entries, forgotten, open } = setup();
  const first = "local/first";
  const second = "local/second";
  const storage = open();
  storage.setItem(
    stockKey,
    state({
      [first]: panel([diff, plugin], plugin.id),
      [second]: panel([terminal, nextPlugin], terminal.id),
    }),
  );
  storage.forget(first);
  assert.deepEqual(forgotten, [first]);
  const saved = JSON.parse(entries.get(KIROSHI_PANEL_STORAGE_KEY));
  assert.deepEqual(Object.keys(saved), [second]);
  storage.forget(second);
  assert.equal(entries.has(KIROSHI_PANEL_STORAGE_KEY), false);
});

test("opening additional stock tabs preserves contribution opening order", () => {
  const inOrder = panel([diff, plugin, nextPlugin], nextPlugin.id);
  assert.equal(stockPanelTabsFirst(inOrder), inOrder);
  const interleaved = panel([diff, plugin, terminal, nextPlugin], terminal.id);
  assert.deepEqual(
    stockPanelTabsFirst(interleaved),
    panel([diff, terminal, plugin, nextPlugin], terminal.id),
  );
});

test("a malformed plugin snapshot leaves stock storage readable", () => {
  const { entries, open } = setup();
  const snapshot = state({ "environment/one": panel([diff], diff.id) });
  const data = JSON.stringify(snapshot);
  for (const malformed of [
    "{",
    JSON.stringify({
      "environment/one": { surfaces: [null, { pluginId: "invalid!" }] },
    }),
  ]) {
    entries.set(stockKey, data);
    entries.set(KIROSHI_PANEL_STORAGE_KEY, malformed);
    assert.deepEqual(open().getItem(stockKey), snapshot);
  }
});

test("falls back to in-memory plugin storage when window.localStorage getter throws", () => {
  const entries = new Map();
  const stockStorage = {
    getItem: (name) => {
      const raw = entries.get(name);
      return raw === undefined ? null : JSON.parse(raw);
    },
    setItem: (name, value) => entries.set(name, JSON.stringify(value)),
    removeItem: (name) => entries.delete(name),
    forget: () => {},
  };
  const previousWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.defineProperty({}, "localStorage", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    }),
  });
  try {
    const storage = withKiroshiPanelStorage(stockStorage, 2);
    const snapshot = state({ "local/thread": panel([diff, plugin], plugin.id) });
    storage.setItem(stockKey, snapshot);
    assert.deepEqual(storage.getItem(stockKey), snapshot);
    assert.deepEqual(JSON.parse(entries.get(stockKey)).state.byThreadKey, {
      "local/thread": panel([diff], diff.id),
    });
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, "window", { configurable: true, value: previousWindow });
  }
});

test("two windows keep independent tabs through reload and forget a thread saved elsewhere", () => {
  const { entries, open } = setup();
  const a = open();
  const b = open();
  a.getItem(stockKey);
  b.getItem(stockKey);
  const x = panel([plugin], plugin.id);
  const y = panel([nextPlugin], nextPlugin.id);
  a.setItem(stockKey, state({ x }));
  b.setItem(stockKey, state({ y }));
  assert.deepEqual(open().getItem(stockKey).state.byThreadKey, { x, y });
  assert.doesNotMatch(entries.get(stockKey), /kiroshi/u);
  b.forget("x");
  a.setItem(stockKey, state({ x, z: x }));
  assert.deepEqual(JSON.parse(entries.get(KIROSHI_PANEL_STORAGE_KEY)), { y, z: x });
  a.setItem(stockKey, state({}));
  assert.deepEqual(open().getItem(stockKey).state.byThreadKey, { y });
});
