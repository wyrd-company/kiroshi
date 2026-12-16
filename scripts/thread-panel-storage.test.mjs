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
  const storage = {
    getItem: (name) => entries.get(name) ?? null,
    setItem: (name, value) => entries.set(name, value),
    removeItem: (name) => entries.delete(name),
  };
  return { entries, open: () => withKiroshiPanelStorage(storage, 2) };
}

test("an empty plugin panel snapshot preserves stock storage bytes and writes no plugin key", () => {
  const { entries, open } = setup();
  const data = JSON.stringify(
    state({ "environment/one": panel([diff], diff.id) }),
    null,
    2,
  );
  open().setItem(stockKey, data);
  assert.equal(entries.get(stockKey), data);
  assert.deepEqual([...entries.keys()], [stockKey]);
  assert.equal(open().getItem(stockKey), data);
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
  storage.setItem(stockKey, JSON.stringify(snapshot));
  const bundled = JSON.parse(entries.get(stockKey));
  assert.deepEqual(bundled.state.byThreadKey, {
    [first]: panel([diff], diff.id),
    [second]: panel([terminal], terminal.id),
    [third]: panel([], null, false),
  });
  assert.equal(bundled.state.anotherStockProperty, true);
  assert.deepEqual(JSON.parse(open().getItem(stockKey)), snapshot);
  storage.setItem(
    stockKey,
    JSON.stringify(state({ [first]: panel([diff], diff.id) })),
  );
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
  const data = JSON.stringify(
    state({ "environment/one": panel([diff], diff.id) }),
  );
  for (const malformed of [
    "{",
    JSON.stringify({
      "environment/one": { surfaces: [null, { pluginId: "invalid!" }] },
    }),
  ]) {
    entries.set(stockKey, data);
    entries.set(KIROSHI_PANEL_STORAGE_KEY, malformed);
    assert.equal(open().getItem(stockKey), data);
  }
});
