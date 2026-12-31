// Runs the synthetic fixtures the way the release routine's `<point>/synthetic` checks do:
// mount in a host element, receive the scope, update with a new scope and dispose.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  VIEW_POINTS_THROUGH_13,
  createRegistry,
  createScope,
  fieldFilterChoices,
  fieldKeepsThread,
  groupThreadsByField,
  hostThreadField,
  hostView,
  threadKey,
} from "../src/index.ts";
import type { ComposerButtonHost, ContributionHost, MessageCheckHost, RightPanelTabHost, SettingsSectionHost, SidebarPageHost, ThreadRef, ViewPointThrough13 as ViewPointId } from "../src/index.ts";
import companion, { COMPANION_PLUGIN_ID, syntheticTurns } from "../fixtures/synthetic-companion.ts";
import specExample from "../fixtures/spec-example.ts";
import synthetic, { SYNTHETIC_PLUGIN_ID, syntheticStatus } from "../fixtures/synthetic-plugin.ts";
import { fakeContainer } from "./support/fake-dom.ts";
import type { FakeElement } from "./support/fake-dom.ts";

const FIXTURES = new URL("../fixtures/", import.meta.url);

const registry = createRegistry([
  { source: "fixtures/synthetic-plugin.ts", definition: synthetic, granted: ["message.check"] },
  { source: "fixtures/synthetic-companion.ts", definition: companion },
]);

const threadA: ThreadRef = { environmentId: "env-a", threadId: "thread-1" };
const threadB: ThreadRef = { environmentId: "env-b", threadId: "thread-1" };

function settingsScope(effective: Record<string, unknown>, status: "active" | "inactive"): unknown {
  return {
    pluginId: SYNTHETIC_PLUGIN_ID,
    settings: { effective, provenance: { enabled: null, settings: {} }, conflicts: [], revisions: { baseRevision: 1, personalRevision: 0 } },
    targets: [{ target: { kind: "controller" }, status }],
  };
}

const scopes: { readonly [P in ViewPointId]: readonly [unknown, unknown] } = {
  "sidebar-widget": [
    { activeThread: threadA, activeProject: { environmentId: "env-a", projectId: "project-1" } },
    { activeThread: threadB, activeProject: null },
  ],
  "sidebar-page": [{ location: { path: "" } }, { location: { path: "recent", search: { page: "2" } } }],
  "thread-details-widget": [
    { thread: threadA, project: { environmentId: "env-a", projectId: "project-1" }, isServerThread: true },
    { thread: threadB, project: null, isServerThread: false },
  ],
  "right-panel-tab": [
    { thread: threadA, project: null, isServerThread: true, visible: true },
    { thread: threadA, project: null, isServerThread: true, visible: false },
  ],
  "settings-section": [settingsScope({}, "active"), settingsScope({ greeting: "hello" }, "inactive")],
  "composer-button": [
    { thread: threadA, project: null, isServerThread: true },
    { thread: threadB, project: null, isServerThread: false },
  ],
  "message-check": [
    { thread: threadA, project: null, isServerThread: true, limitReached: true, message: null },
    {
      thread: threadA,
      project: null,
      isServerThread: true,
      limitReached: false,
      message: { messageId: "message-1", thread: threadA, project: { environmentId: "env-a", projectId: "project-1" }, isServerThread: true, providerInstanceId: "codex", model: "gpt", delivery: "queue" },
    },
  ],
};

const expectedText: { readonly [P in ViewPointId]: readonly [string, string] } = {
  "sidebar-widget": ["active thread env-a/thread-1", "active thread env-b/thread-1"],
  "sidebar-page": ["path /", "path /recent?page=2"],
  "thread-details-widget": ["thread env-a/thread-1; project env-a/project-1; server", "thread env-b/thread-1; project none; draft"],
  "right-panel-tab": ["thread env-a/thread-1; project none; server; visible", "thread env-a/thread-1; project none; server; hidden"],
  "settings-section": ["settings {}; 0 conflicts; 1/1 targets active", 'settings {"greeting":"hello"}; 0 conflicts; 0/1 targets active'],
  "composer-button": ["thread env-a/thread-1; project none; server", "thread env-b/thread-1; project none; draft"],
  "message-check": ["thread env-a/thread-1; project none; server; no message; limit", "thread env-a/thread-1; project none; server; queue message-1"],
};

function hostCalls(log: string[]): SidebarPageHost & RightPanelTabHost & ComposerButtonHost & MessageCheckHost & SettingsSectionHost & ContributionHost {
  return {
    reportError: (message) => log.push(`reportError ${message}`),
    openThread: (thread) => log.push(`openThread ${threadKey(thread)}`),
    openPage: (pageId, location) => log.push(`openPage ${pageId} ${JSON.stringify(location ?? {})}`),
    navigate: (location, options) => log.push(`navigate ${JSON.stringify(location)} ${JSON.stringify(options ?? {})}`),
    close: () => log.push("close"),
    show: (options) => log.push(`show ${JSON.stringify(options ?? {})}`),
    modelName: () => null,
    send: async (options) => {
      log.push(`send ${JSON.stringify(options)}`);
      return { ok: true };
    },
    updateSettings: async (patch) => {
      log.push(`updateSettings ${JSON.stringify(patch)}`);
      return { ok: false, code: "revision_conflict", message: "Changed elsewhere." };
    },
    resetSetting: async (key) => {
      log.push(`resetSetting ${key}`);
      return { ok: false, code: "revision_conflict", message: "Changed elsewhere." };
    },
  };
}

const syntheticLine = (root: FakeElement, point: string) => root.find((element) => element.getAttribute("data-synthetic-point") === point);

describe("pinned synthetic contribution", () => {
  for (const point of VIEW_POINTS_THROUGH_13) {
    it(`${point}/synthetic mounts, receives its scope, updates and is disposed`, () => {
      const contribution = registry.find(point, SYNTHETIC_PLUGIN_ID, synthetic.contributions.find((entry) => entry.point === point)!.id);
      assert.ok(contribution);
      const { fake, element } = fakeContainer();
      const states: string[] = [];
      const view = hostView(contribution, {
        element,
        scope: createScope(point, scopes[point][0]),
        host: hostCalls([]),
        onStateChange: (state) => states.push(state.status),
        onError: (event) => assert.fail(`${event.phase}: ${String(event.error)}`),
      });
      assert.equal(syntheticLine(fake, point)?.textContent, expectedText[point][0]);
      view.update(createScope(point, scopes[point][1]));
      assert.equal(syntheticLine(fake, point)?.textContent, expectedText[point][1]);
      assert.equal(syntheticLine(fake, point)?.getAttribute("data-synthetic-updates"), "1");
      view.dispose();
      assert.equal(fake.children.length, 0);
      assert.deepEqual(states, ["mounting", "mounted", "disposed"]);
    });
  }

  it("thread-field/synthetic displays, groups and filters its values", () => {
    const field = registry.find("thread-field", SYNTHETIC_PLUGIN_ID, "status");
    assert.ok(field);
    const rows = [threadA, threadB, { environmentId: "env-a", threadId: "thread-2" }, { environmentId: "env-c", threadId: "thread-9" }];
    const hosted = hostThreadField(field, { threads: rows.slice(0, 2), onError: (event) => assert.fail(String(event.error)) });
    for (const row of rows.slice(0, 2)) assert.equal(hosted.value(row), syntheticStatus(row));
    hosted.update(rows);
    for (const row of rows) assert.equal(hosted.value(row), syntheticStatus(row));
    const groups = groupThreadsByField(field, rows, (row) => hosted.value(row));
    assert.deepEqual(
      groups.flatMap((group) => group.threads.map((row) => [group.label, threadKey(row)])),
      ["open", "review", "done"].flatMap((status) =>
        rows.filter((row) => syntheticStatus(row) === status).map((row) => [field.choices?.find((choice) => choice.value === status)?.label, threadKey(row)]),
      ),
    );
    assert.deepEqual(fieldFilterChoices(hosted), field.choices);
    const open = rows.filter((row) => fieldKeepsThread(hosted, row, new Set(["review", "done"])));
    assert.deepEqual(open, rows.filter((row) => syntheticStatus(row) === "open"));
    hosted.dispose();
    assert.equal(hosted.values.size, 0);
  });

  it("makes host calls until it is disposed", () => {
    const log: string[] = [];
    const widget = registry.find("sidebar-widget", SYNTHETIC_PLUGIN_ID, "summary");
    const page = registry.find("sidebar-page", SYNTHETIC_PLUGIN_ID, "notes");
    const tab = registry.find("right-panel-tab", SYNTHETIC_PLUGIN_ID, "inspector");
    assert.ok(widget && page && tab);
    const buttons = (point: ViewPointId, scope: unknown, contribution: typeof widget | typeof page | typeof tab) => {
      const { fake, element } = fakeContainer();
      const view = hostView(contribution as typeof widget, { element, scope: createScope(point, scope) as never, host: hostCalls(log) });
      return { view, buttons: fake.descendants().filter((child) => child.tagName === "BUTTON"), fake };
    };
    const w = buttons("sidebar-widget", scopes["sidebar-widget"][0], widget);
    for (const button of w.buttons) button.click();
    const p = buttons("sidebar-page", scopes["sidebar-page"][0], page);
    for (const button of p.buttons) button.click();
    const t = buttons("right-panel-tab", scopes["right-panel-tab"][0], tab);
    for (const button of t.buttons) button.click();
    t.view.dispose();
    for (const button of t.buttons) button.click();
    assert.deepEqual(log, [
      'openPage notes {"path":"recent"}',
      `openThread ${threadKey(threadA)}`,
      'navigate {"path":"recent","search":{"page":"1"}} {}',
      "close",
    ]);
  });

  it("moves focus only when the host asks", () => {
    const page = registry.find("sidebar-page", SYNTHETIC_PLUGIN_ID, "notes");
    assert.ok(page);
    const { document, element } = fakeContainer();
    const view = hostView(page, { element, scope: createScope("sidebar-page", scopes["sidebar-page"][0]), host: hostCalls([]) });
    const active = (): FakeElement | null => document.activeElement;
    assert.equal(active(), null);
    view.focus();
    assert.equal(active()?.tagName, "H2");
  });
});

describe("companion fixture", () => {
  it("mounts asynchronously and remounts without update", async () => {
    const turns = registry.find("thread-details-widget", COMPANION_PLUGIN_ID, "turns");
    assert.ok(turns);
    const { fake, element } = fakeContainer();
    const view = hostView(turns, { element, scope: createScope("thread-details-widget", scopes["thread-details-widget"][0]), host: hostCalls([]) });
    assert.equal(view.state.status, "mounting");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(view.state.status, "mounted");
    assert.equal(fake.textContent, `${syntheticTurns(threadA)} turns`);
    assert.notEqual(syntheticTurns(threadA), syntheticTurns(threadB), "the same thread ID in two environments gets distinct values");
    view.update(createScope("thread-details-widget", scopes["thread-details-widget"][1]));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.textContent, `${syntheticTurns(threadB)} turns`);
  });
});

describe("specification example", () => {
  it("is fixtures/spec-example.ts, which registers and mounts", async () => {
    const design = await readFile(new URL("../../../docs/technical-designs/frontend-extension-runtime.yml", import.meta.url), "utf8");
    const block = /```ts\n([\s\S]*?)\n    ```/.exec(design)?.[1];
    assert.ok(block, "the frontend extension runtime design has a TypeScript example");
    const example = block
      .split("\n")
      .map((line) => line.replace(/^ {4}/, ""))
      .join("\n")
      .replace('from "@wyrd-company/kiroshi-frontend-extensions"', 'from "../src/index.ts"');
    assert.equal(`${example}\n`, await readFile(new URL("spec-example.ts", FIXTURES), "utf8"));
    const loaded = createRegistry([{ source: "spec-example", definition: specExample }]);
    assert.deepEqual(loaded.diagnostics, []);
    const widget = loaded.find("thread-details-widget", "acme.tasks", "linked-task");
    assert.ok(widget);
    const { fake, element } = fakeContainer();
    const view = hostView(widget, { element, scope: createScope("thread-details-widget", scopes["thread-details-widget"][0]), host: hostCalls([]) });
    assert.equal(fake.textContent, "Task for thread-1");
    view.update(createScope("thread-details-widget", { thread: { environmentId: "env-a", threadId: "thread-2" }, project: null, isServerThread: true }));
    assert.equal(fake.textContent, "Task for thread-2");
  });
});

describe("fixture bundles", () => {
  for (const name of ["synthetic-plugin.ts", "synthetic-companion.ts", "spec-example.ts"]) {
    it(`${name} has no runtime imports and loads as a standalone module`, async () => {
      const source = await readFile(new URL(name, FIXTURES), "utf8");
      const javascript = stripTypeScriptTypes(source);
      assert.doesNotMatch(javascript, /^\s*import\b|\bimport\s*\(|^\s*export\s[^;]*\bfrom\b|\brequire\s*\(/m);
      const directory = await mkdtemp(join(tmpdir(), "kiroshi-fixture-"));
      try {
        const file = join(directory, name.replace(/\.ts$/, ".mjs"));
        await writeFile(file, javascript);
        const module = (await import(pathToFileURL(file).href)) as { default: unknown };
        const loaded = createRegistry([{ source: file, definition: module.default }]);
        assert.deepEqual(loaded.diagnostics, []);
        assert.equal(loaded.plugins.length, 1);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});
