import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("the host retains unchanged registrations and replaces updated or removed contributions", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-registry-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  cpSync(new URL("../packages/frontend-extensions/src/", import.meta.url), join(scratch, "frontend-extensions"), { recursive: true });
  cpSync(new URL("../derivation/web/kiroshi/registry-store.ts", import.meta.url), join(scratch, "host", "registry-store.ts"));
  const { getKiroshiRegistry, setKiroshiDefinitions, subscribeKiroshiRegistry } =
    await import(pathToFileURL(join(scratch, "host", "registry-store.ts")).href);
  const definition = (pluginId, point) => ({
    source: pluginId,
    definition: { pluginId, contractVersion: "1.0", contributions: [{ point, id: "one", title: "Original", mount() {} }] },
  });
  const sidebar = definition("synthetic.sidebar", "sidebar-widget");
  const details = definition("synthetic.details", "thread-details-widget");
  const empty = getKiroshiRegistry();
  const observed = [];
  const unsubscribe = subscribeKiroshiRegistry(() => observed.push(getKiroshiRegistry()));
  t.after(unsubscribe);

  setKiroshiDefinitions([sidebar, details]);
  const both = getKiroshiRegistry();
  const sidebarViews = both.contributions("sidebar-widget");
  const original = both.find("sidebar-widget", "synthetic.sidebar", "one");
  assert.equal(original?.title, "Original");
  assert.equal(both.contributions("thread-details-widget").length, 1);

  setKiroshiDefinitions([sidebar]);
  const sidebarOnly = getKiroshiRegistry();
  assert.notEqual(sidebarOnly, both);
  assert.equal(sidebarOnly.contributions("sidebar-widget"), sidebarViews);
  assert.equal(sidebarOnly.find("sidebar-widget", "synthetic.sidebar", "one"), original);
  assert.equal(sidebarOnly.find("thread-details-widget", "synthetic.details", "one"), undefined);

  sidebar.definition.contributions[0].title = "Updated";
  setKiroshiDefinitions([sidebar]);
  const updated = getKiroshiRegistry();
  assert.notEqual(updated.contributions("sidebar-widget"), sidebarViews);
  const updatedEntry = updated.find("sidebar-widget", "synthetic.sidebar", "one");
  assert.notEqual(updatedEntry, original);
  assert.equal(updatedEntry?.title, "Updated");

  setKiroshiDefinitions([]);
  assert.equal(getKiroshiRegistry(), empty);
  assert.equal(empty.isEmpty(), true);
  assert.deepEqual(observed, [both, sidebarOnly, updated, empty]);
});
