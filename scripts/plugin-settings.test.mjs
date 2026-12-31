// The logic behind Settings → Plugins: where an edit lands in the personal layers, and how the
// settings controller queues writes, keeps drafts and answers a plugin's settings section.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import validation from "../derivation/web/kiroshi/settings-validation.fixture.json" with { type: "json" };
import { emptyBaseRevision, resolveEffectiveConfiguration } from "../packages/service-contract/src/configuration.ts";

// The derivation copies these folders side by side into the web app.
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-plugin-settings-unit-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
cpSync(new URL("../packages/frontend-extensions/src/", import.meta.url), join(scratch, "frontend-extensions"), { recursive: true });
for (const file of ["registry-store.ts", "activation.ts", "personal-layers.ts", "plugin-settings.ts"]) {
  cpSync(new URL(`../derivation/web/kiroshi/${file}`, import.meta.url), join(scratch, "host", file));
}
const load = (file) => import(pathToFileURL(join(scratch, file)).href);
const { applyEdit, declaredEnabled, mergeEdits, NO_EDIT } = await load("host/personal-layers.ts");
const { configuredPlugins, createPluginSettings, grantedRequired, missingAccess, savedSettings, settingsSnapshot, shownConflicts, shownValues, targetAvailability } = await load("host/plugin-settings.ts");
const { KiroshiOperationError } = await load("host/activation.ts");
const { createSettingsSectionScope } = await load("frontend-extensions/index.ts");

const P = "acme.notes";
const layer = (id, plugins) => ({ id, name: id, plugins });
/** Applies an edit while `effective` is on, or, as on a clean page, while what the layers declare is. */
const apply = (layers, edit, inherited = false, effective = declaredEnabled(layers, P, inherited)) => applyEdit(layers, P, mergeEdits(NO_EDIT, edit), { inherited, effective });

describe("where an edit lands", () => {
  const other = { "acme.other": { enabled: true } };

  test("the last layer that declares the plugin takes the value", () => {
    const layers = [layer("work", { [P]: { enabled: false, settings: { a: 1 } } }), layer("focus", { [P]: { enabled: true, settings: { b: 2 } } }), layer("personal", other)];
    const next = apply(layers, { settings: { a: 9 } });
    assert.deepEqual(next, [layers[0], layer("focus", { [P]: { enabled: true, settings: { b: 2, a: 9 } } }), layers[2]]);
    assert.deepEqual(layers[1].plugins[P].settings, { b: 2 }, "the loaded layers stay as they were");
  });

  test("an existing personal layer takes a plugin no layer declares", () => {
    const next = apply([layer("personal", other), layer("later", other)], { settings: { a: 1 } }, true);
    assert.deepEqual(next, [layer("personal", { ...other, [P]: { enabled: true, settings: { a: 1 } } }), layer("later", other)]);
  });

  test("a personal layer is appended when there is none, without enabling the plugin", () => {
    assert.deepEqual(apply([layer("work", other)], { settings: { a: 1 } }), [
      layer("work", other),
      { id: "personal", name: "Personal", plugins: { [P]: { enabled: false, settings: { a: 1 } } } },
    ]);
  });

  test("the switch keeps the settings", () => {
    const layers = [layer("personal", { [P]: { enabled: true, settings: { a: 1 } } })];
    assert.deepEqual(apply(layers, { enabled: false })[0].plugins[P], { enabled: false, settings: { a: 1 } });
  });

  test("resetting a setting removes it from every layer and prunes an entry that then says nothing", () => {
    const layers = [layer("work", { [P]: { enabled: true, settings: { a: 1, b: 2 } } }), layer("personal", { [P]: { enabled: true, settings: { a: 3 } } })];
    assert.deepEqual(apply(layers, { resets: ["a"] }, true), [layer("work", { [P]: { enabled: true, settings: { b: 2 } } }), layer("personal", {})]);
    assert.deepEqual(apply(layers, { resets: ["a"] }, false)[1].plugins[P], { enabled: true, settings: {} }, "an entry that enables the plugin stays");
  });

  test("a pruned entry never uncovers an earlier layer's opposite switch", () => {
    const layers = [layer("work", { [P]: { enabled: false } }), layer("personal", { [P]: { enabled: true, settings: { a: 3 } } })];
    assert.deepEqual(apply(layers, { resets: ["a"] }, true)[1].plugins[P], { enabled: true, settings: {} });
  });

  test("resetting the plugin removes it from every layer", () => {
    const layers = [layer("work", { [P]: { enabled: false }, ...other }), layer("personal", { [P]: { enabled: true } })];
    assert.deepEqual(apply(layers, { resetPlugin: true }), [layer("work", other), layer("personal", {})]);
  });

  test("repairing a setting keeps a plugin off that its conflict turned off", () => {
    const layers = [layer("personal", { [P]: { enabled: true, settings: { limit: 500 } } })];
    assert.deepEqual(apply(layers, { settings: { limit: 5 } }, true, false)[0].plugins[P], { enabled: false, settings: { limit: 5 } });
    assert.deepEqual(apply(layers, { resets: ["limit"] }, true, false)[0].plugins[P], { enabled: false, settings: {} });
    assert.equal(apply(layers, { settings: { limit: 5 }, enabled: true }, true, false)[0].plugins[P].enabled, true);
    assert.deepEqual(apply(layers, { resetPlugin: true }, true, false), [layer("personal", {})], "resetting the plugin returns to the team's choice");
  });

  test("later edits in a draft win", () => {
    let edit = mergeEdits(NO_EDIT, { settings: { a: 1, b: 1 } });
    edit = mergeEdits(edit, { resets: ["a"] });
    assert.deepEqual([edit.settings, edit.resets], [{ b: 1 }, ["a"]]);
    edit = mergeEdits(edit, { settings: { a: 2 } });
    assert.deepEqual([edit.settings, edit.resets], [{ b: 1, a: 2 }, []]);
    assert.deepEqual(mergeEdits(edit, { resetPlugin: true }), { ...NO_EDIT, resetPlugin: true });
  });
});

/** A Controller holding one user's layers. `limit` above `max` is refused, for any plugin. */
function fakeActivation({ layers = [], max = 100, required = {} } = {}) {
  const base = { id: "base", name: "Team base", plugins: { [P]: { enabled: true, settings: { limit: 10 } } } };
  const server = { revision: 1, layers, max, offline: false, requests: [], respond: null, held: null, stopped: [], lastValid: null };
  const conflictsOf = (candidate) =>
    candidate.flatMap((entry) =>
      Object.entries(entry.plugins).flatMap(([pluginId, { settings = {} }]) =>
        settings.limit > server.max ? [{ code: "invalid_setting_value", layerId: entry.id, layerName: entry.name, layerKind: "personal", pluginId, setting: "limit", message: `at most ${server.max}` }] : [],
      ),
    );
  const view = () => {
    const plugins = {};
    for (const [kind, entry] of [["base", base], ...server.layers.map((item) => ["personal", item])]) {
      for (const [pluginId, declared] of Object.entries(entry.plugins)) {
        const source = { layerId: entry.id, layerName: entry.name, layerKind: kind, revision: kind === "base" ? 1 : server.revision };
        const plugin = (plugins[pluginId] ??= { settings: {}, provenance: { settings: {} } });
        plugin.enabled = declared.enabled;
        plugin.provenance.enabled = source;
        for (const [key, value] of Object.entries(declared.settings ?? {})) {
          plugin.settings[key] = value;
          plugin.provenance.settings[key] = source;
        }
      }
    }
    const conflicts = conflictsOf(server.layers);
    for (const pluginId of server.stopped) if (conflicts.length > 0) Object.assign(plugins[pluginId], { enabled: false, settings: {} });
    if (conflicts.length > 0 && server.lastValid) for (const [pluginId, settings] of Object.entries(server.lastValid)) plugins[pluginId].settings = settings;
    for (const pluginId of Object.keys(required)) plugins[pluginId].enabled = true;
    return structuredClone({
      base: { target: { revision: 1, layer: base }, latest: { required } },
      session: { activeBaseRevision: 1, targetBaseRevision: 1, latestBaseRevision: 1, updatePending: false, rolledBack: conflicts.length > 0 },
      personal: { revision: server.revision, layers: server.layers },
      schemas: {},
      effective: { baseRevision: 1, personalRevision: server.revision, plugins },
      conflicts,
      pendingConflicts: [],
    });
  };
  const state = { status: "signed-in", user: { userId: "ana" }, config: { origin: "https://kiroshi.test" } };
  const stateListeners = new Set();
  const changeListeners = new Set();
  return {
    server,
    changed: () => changeListeners.forEach((listener) => listener()),
    become(patch) {
      Object.assign(state, patch);
      stateListeners.forEach((listener) => listener());
    },
    getState: () => state,
    subscribe: (listener) => (stateListeners.add(listener), () => stateListeners.delete(listener)),
    onServiceChange: (listener) => (changeListeners.add(listener), () => changeListeners.delete(listener)),
    async request(path, { method = "GET", body } = {}) {
      server.requests.push([method, path, body]);
      await new Promise((done) => setTimeout(done, 1));
      if (server.offline) throw new KiroshiOperationError("unavailable", "The Kiroshi service could not be reached.", 503);
      const answer = server.respond?.(method, path, body);
      if (answer) return answer;
      if (path === "configuration") return { status: 200, body: view() };
      if (path === "plugins") return { status: 200, body: { plugins: [{ pluginId: P, userGrants: [] }] } };
      if (path === "configuration/preview") {
        const conflicts = conflictsOf(body.layers);
        return { status: 200, body: { valid: conflicts.length === 0, conflicts } };
      }
      if (path === "configuration/personal") {
        if (body.expectedRevision !== server.revision) return { status: 409, body: { error: { code: "revision_conflict", message: "changed" } } };
        const conflicts = conflictsOf(body.layers);
        if (conflicts.length > 0) await server.held;
        if (conflicts.length > 0) return { status: 422, body: { error: { code: "invalid_configuration", message: "The proposed layers are invalid.", conflicts } } };
        server.revision += 1;
        server.layers = body.layers;
        const saved = { status: 200, body: { configuration: view() } };
        await server.held;
        return saved;
      }
      if (path === `plugins/${P}/grants`) return { status: 200, body: { granted: method === "POST" ? body.access : [] } };
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
}

async function start(options) {
  const activation = fakeActivation(options);
  const settings = createPluginSettings(activation);
  const stop = settings.follow();
  while (settings.getState().configuration === null) await new Promise((done) => setTimeout(done, 1));
  return { activation, server: activation.server, settings, stop };
}

const until = async (check) => {
  for (let tries = 0; !check(); tries += 1) {
    assert.ok(tries < 500, "timed out");
    await new Promise((done) => setTimeout(done, 1));
  }
};

describe("the settings controller", () => {
  test("a plugin refusal belongs to the draft and clears one corrected field at a time", async () => {
    const { settings, server } = await start();
    const setup = { ready: false, problem: { name: "Use a full name.", key: "Use a public key." } };
    server.respond = (method) => method === "PUT" && { status: 422, body: { error: { pluginId: P, setup, message: "Invalid." } } };
    await settings.edit(P, { settings: { name: "Ana", key: "private" } }, { stage: true });
    assert.equal(await settings.save(P), false);
    assert.deepEqual(settings.getState().drafts[P].setup, setup);
    await settings.edit(P, { settings: { key: "public" } }, { stage: true });
    assert.deepEqual(settings.getState().drafts[P].setup.problem, { name: "Use a full name." });
    assert.equal(shownValues(settings.getState(), P).settings.key, "public");
    assert.deepEqual(server.layers, []);
  });

  test("a clean card saves at once and shows the value while it does", async () => {
    const { settings, server } = await start();
    const saving = settings.edit(P, { settings: { limit: 20 } });
    assert.equal(shownValues(settings.getState(), P).settings.limit, 20);
    await saving;
    assert.deepEqual(server.layers, [{ id: "personal", name: "Personal", plugins: { [P]: { enabled: true, settings: { limit: 20 } } } }]);
    assert.deepEqual([settings.getState().drafts, settings.getState().saving], [{}, []]);
    await settings.edit(P, { resets: ["limit"] });
    assert.deepEqual(server.layers[0].plugins, {}, "the entry only repeated the team base");
    assert.equal(shownValues(settings.getState(), P).settings.limit, 10);
  });

  test("overlapping writes queue on the revision each one leaves", async () => {
    const { settings, server } = await start();
    const host = settings.hostCalls(P);
    const results = await Promise.all([settings.edit(P, { enabled: false }), host.updateSettings({ a: 1, b: 2 }), host.updateSettings({ c: 3 }, { reset: ["a"] }), host.resetSetting("b")]);
    assert.deepEqual(results.slice(1).map((result) => result.ok), [true, true, true]);
    assert.deepEqual(server.layers[0].plugins[P], { enabled: false, settings: { c: 3 } });
    assert.equal(server.revision, 5);
    assert.equal(results[3].settings.effective.c, 3);
    // The snapshot is what a settings section's scope carries.
    createSettingsSectionScope({ pluginId: P, settings: results[3].settings, targets: [] });
  });

  test("a refused edit stays in a draft that saves as one revision", async () => {
    const { settings, server } = await start();
    await settings.edit(P, { settings: { limit: 500 } });
    let state = settings.getState();
    assert.equal(server.revision, 1);
    assert.equal(state.drafts[P].message, "The proposed layers are invalid.");
    assert.equal(shownConflicts(state, P)[0].setting, "limit");
    assert.equal(shownValues(state, P).settings.limit, 500);
    assert.equal(settingsSnapshot(state.configuration, P).effective.limit, 10, "the effective values wait for a save");

    // Later edits join the draft and preview instead of saving on their own.
    await settings.edit(P, { settings: { limit: 50, other: true } });
    state = settings.getState();
    assert.deepEqual(shownConflicts(state, P), []);
    assert.equal(server.revision, 1);
    await settings.save(P);
    assert.deepEqual(server.layers[0].plugins[P].settings, { limit: 50, other: true });
    assert.deepEqual(settings.getState().drafts, {});
  });

  test("a correction made while a save is refused replaces the refused value", async () => {
    const { settings, server } = await start();
    let answer;
    server.held = new Promise((done) => (answer = done));
    const edits = [settings.edit(P, { settings: { limit: 500, first: 1 } })];
    await until(() => server.requests.at(-1)[0] === "PUT");
    edits.push(settings.edit(P, { settings: { limit: 50 } }), settings.edit("acme.other", { settings: { limit: 7 } }), settings.edit(P, { settings: { last: 1 } }));
    assert.equal(shownValues(settings.getState(), P).settings.limit, 50);
    answer();
    await Promise.all(edits);
    const state = settings.getState();
    assert.deepEqual(state.drafts[P].edit.settings, { limit: 50, first: 1, last: 1 });
    assert.equal(shownValues(state, P).settings.limit, 50);
    assert.deepEqual([state.drafts[P].message, shownConflicts(state, P), state.saving], [null, [], []], "the correction answers the refusal");
    assert.deepEqual(server.layers.map((entry) => Object.keys(entry.plugins)), [["acme.other"]], "nothing of the draft is saved on its own");
    await settings.save(P);
    assert.deepEqual(server.layers[0].plugins[P].settings, { limit: 50, first: 1, last: 1 });
  });

  test("repairing a setting saves the switch as the page shows it", async () => {
    const activation = fakeActivation({ layers: [layer("personal", { [P]: { enabled: true, settings: { limit: 90 } } })], max: 50 });
    activation.server.stopped = [P];
    const settings = createPluginSettings(activation);
    await settings.reload();
    assert.equal(shownValues(settings.getState(), P).enabled, false);
    await settings.edit(P, { settings: { limit: 40 } });
    await settings.save(P);
    assert.deepEqual(activation.server.layers[0].plugins[P], { enabled: false, settings: { limit: 40 } });
  });

  test("repairing one setting keeps every other value the user had saved", async () => {
    const saved = [layer("work", { [P]: { enabled: true, settings: { tags: ["a", "b", "c"] } } }), layer("personal", { [P]: { enabled: true, settings: { limit: 90 } } })];
    const activation = fakeActivation({ layers: saved, max: 50 });
    activation.server.lastValid = { [P]: { limit: 10, tags: ["a"] } };
    const settings = createPluginSettings(activation);
    await settings.reload();
    const { configuration } = settings.getState();
    assert.deepEqual(configuration.effective.plugins[P].settings, { limit: 10, tags: ["a"] });
    const { tags } = shownValues(settings.getState(), P).settings;
    assert.deepEqual(tags, ["a", "b", "c"], "the page edits what is saved, not the older value in use");
    assert.equal(shownValues(settings.getState(), P).settings.limit, 90);
    const { sources } = savedSettings(configuration, P);
    assert.deepEqual([sources.tags.layerName, sources.limit.layerName], ["work", "personal"]);
    await settings.edit(P, { settings: { tags: [...tags, "d"], limit: 40 } });
    await settings.save(P);
    assert.deepEqual(activation.server.layers[1].plugins[P].settings, { tags: ["a", "b", "c", "d"], limit: 40 });
  });

  test("a plugin whose settings are all refused still has a card", async () => {
    const { settings } = await start({ layers: [layer("personal", { "acme.gone": { enabled: true, settings: { limit: 90 } } })], max: 50 });
    const { configuration } = settings.getState();
    assert.deepEqual(configuredPlugins({ ...configuration, effective: { ...configuration.effective, plugins: {} } }), [P, "acme.gone"]);
  });

  test("a plugin's own save replaces an older draft of the same setting", async () => {
    const { settings, server } = await start();
    const host = settings.hostCalls(P);
    const draft = () => settings.getState().drafts[P]?.edit;
    await settings.edit(P, { settings: { limit: 500, kept: 1 } });
    assert.equal((await host.updateSettings({ limit: 500 })).ok, false);
    assert.deepEqual(draft().settings, { limit: 500, kept: 1 }, "a refused save leaves the draft alone");
    assert.equal((await host.updateSettings({ limit: 20 })).ok, true);
    assert.deepEqual(draft().settings, { kept: 1 });
    assert.equal(shownValues(settings.getState(), P).settings.limit, 20);
    await until(() => shownConflicts(settings.getState(), P).length === 0);

    // An edit made after the plugin's save began is newer than it.
    let answer;
    server.held = new Promise((done) => (answer = done));
    const saving = host.updateSettings({ limit: 30, kept: 2 });
    await settings.edit(P, { settings: { limit: 35 } });
    answer();
    await saving;
    assert.deepEqual(draft().settings, { limit: 35 });

    // Save chosen while the plugin's save waits uses the draft as that save leaves it.
    const [, , last] = await Promise.all([host.updateSettings({ limit: 40 }), settings.save(P), host.resetSetting("kept")]);
    assert.equal(last.ok, true);
    assert.equal(draft(), undefined);
    assert.deepEqual(server.layers[0].plugins[P].settings, { limit: 40 });
  });

  test("a plugin's own save survives an older draft that resets the plugin", async () => {
    const { settings, server } = await start({ layers: [layer("personal", { [P]: { enabled: true, settings: { limit: 90, a: 1 } } })], max: 50 });
    await settings.edit(P, { resetPlugin: true });
    assert.equal((await settings.hostCalls(P).updateSettings({ limit: 40 })).ok, true);
    assert.deepEqual(shownValues(settings.getState(), P).settings, { limit: 40 });
    await settings.save(P);
    assert.deepEqual(server.layers[0].plugins[P].settings, { limit: 40 });
  });

  test("a saved draft keeps only the changes made while it saved", async () => {
    const { settings, activation, server } = await start();
    const draft = () => settings.getState().drafts[P]?.edit;
    /** Saves the draft `before` makes, and makes the `during` changes before the save is answered. */
    const saveWhile = async (before, ...during) => {
      await settings.edit(P, { settings: { limit: 500 } });
      for (const change of [{ settings: { limit: 20 } }, ...before]) await settings.edit(P, change);
      let answer;
      server.held = new Promise((done) => (answer = done));
      const { revision } = server;
      const saving = settings.save(P);
      await until(() => server.revision === revision + 1);
      for (const change of during) await settings.edit(P, change);
      answer();
      await saving;
    };

    await saveWhile([{ enabled: false }, { resets: ["gone"] }], { settings: { other: 1 } });
    assert.deepEqual(draft(), { settings: { other: 1 }, resets: [], resetPlugin: false });
    // Another window's later value survives saving what is left.
    server.revision += 1;
    server.layers = [layer("personal", { [P]: { enabled: true, settings: { limit: 33 } } })];
    activation.changed();
    await until(() => shownValues(settings.getState(), P).settings.limit === 33);
    await settings.save(P);
    assert.deepEqual(server.layers[0].plugins[P], { enabled: true, settings: { limit: 33, other: 1 } });
    assert.equal(draft(), undefined);

    // A setting changed again, and the switch, stay.
    await saveWhile([{ enabled: false, settings: { kept: 1 } }], { settings: { limit: 21 } }, { enabled: true });
    assert.deepEqual(draft(), { enabled: true, settings: { limit: 21 }, resets: [], resetPlugin: false });
    settings.discard(P);

    // A reset of the plugin that was saved is over; one asked for while saving still waits.
    await saveWhile([{ resetPlugin: true }], { settings: { other: 2 } });
    assert.deepEqual(draft(), { settings: { other: 2 }, resets: [], resetPlugin: false });
    settings.discard(P);
    await saveWhile([{ enabled: false }], { resetPlugin: true });
    assert.deepEqual(draft(), { settings: {}, resets: [], resetPlugin: true });
  });

  test("conflicting plugins are repaired together", async () => {
    const plugins = { [P]: { enabled: true, settings: { limit: 90 } }, "acme.other": { enabled: true, settings: { limit: 80 } } };
    const { settings, server } = await start({ layers: [layer("personal", plugins)], max: 50 });
    assert.equal(shownConflicts(settings.getState(), P).length, 1);
    await settings.edit(P, { settings: { limit: 40 } });
    assert.equal(server.revision, 1, "an edit waits while layers need repair");
    await settings.edit("acme.other", { settings: { limit: 30 } });
    await settings.save(P);
    assert.equal(server.revision, 2);
    assert.deepEqual(Object.values(server.layers[0].plugins).map((entry) => entry.settings.limit), [40, 30]);
    assert.deepEqual(settings.getState().drafts, {});
  });

  test("a change made elsewhere is loaded and never overwritten", async () => {
    const { settings, server } = await start();
    const elsewhere = () => {
      server.revision += 1;
      server.layers = [layer("personal", { [P]: { enabled: true, settings: { limit: 33 } } })];
    };
    elsewhere();
    await settings.edit(P, { settings: { other: 1 } });
    assert.match(settings.getState().drafts[P].message, /another window/);
    assert.equal(settingsSnapshot(settings.getState().configuration, P).effective.limit, 33);
    assert.equal(server.layers[0].plugins[P].settings.other, undefined);
    await settings.save(P);
    assert.deepEqual(server.layers[0].plugins[P].settings, { limit: 33, other: 1 });

    elsewhere();
    const result = await settings.hostCalls(P).updateSettings({ other: 2 });
    assert.deepEqual([result.ok, result.code], [false, "revision_conflict"]);
  });

  test("a save never hides a change that arrives while it is answered", async () => {
    const { settings, activation, server } = await start();
    for (const reloadEndsFirst of [true, false]) {
      let answer;
      server.held = new Promise((done) => (answer = done));
      const before = server.revision;
      const saving = settings.edit(P, { settings: { limit: before } });
      // The Controller has saved; before its answer arrives, another window saves the next revision.
      await until(() => server.revision === before + 1);
      server.revision += 1;
      activation.changed();
      if (reloadEndsFirst) await until(() => settings.getState().configuration.personal.revision === before + 2);
      const shown = [];
      const stop = settings.subscribe(() => shown.push(settings.getState().configuration.personal.revision));
      answer();
      await saving;
      stop();
      if (reloadEndsFirst) assert.deepEqual(shown.filter((revision) => revision !== before + 2), [], "the page never goes back");
      await until(() => settings.getState().configuration.personal.revision === before + 2);
    }
  });

  test("a plugin learns why a write failed", async () => {
    const { settings, server, activation } = await start();
    const host = settings.hostCalls(P);
    const invalid = await host.updateSettings({ limit: 101 });
    assert.deepEqual([invalid.code, invalid.conflicts[0].setting], ["validation_failed", "limit"]);
    server.respond = (_method, path) => (path === "configuration/personal" ? { status: 403, body: { error: { message: "no" } } } : null);
    assert.deepEqual(await host.resetSetting("limit"), { ok: false, code: "request_failed", message: "no" });
    server.respond = (_method, path) => (path === "configuration/personal" ? { status: 500, body: null } : null);
    assert.equal((await host.resetSetting("limit")).code, "service_unreachable");
    server.respond = null;
    server.offline = true;
    assert.equal((await host.resetSetting("limit")).code, "service_unreachable");
    server.offline = false;
    assert.deepEqual(settings.getState().drafts, {}, "a plugin's own failed write leaves no draft");
    activation.become({ status: "signed-out", user: null });
    assert.equal((await host.resetSetting("limit")).code, "unauthenticated");
  });

  test("a replacement sign-in for the same account asks again and drops the old draft", async () => {
    const { settings, activation } = await start();
    const valid = settings.session();
    await settings.edit(P, { settings: { limit: 500 } });
    activation.become({ signInSignal: new AbortController().signal });
    assert.equal(valid(), false);
    assert.deepEqual([settings.getState().configuration, settings.getState().drafts], [null, {}]);
    await until(() => settings.getState().configuration !== null);
  });

  test("one account's settings and drafts never reach the next", async () => {
    const { settings, activation } = await start();
    await settings.edit(P, { settings: { limit: 500 } });
    activation.become({ status: "signed-out", user: null });
    assert.deepEqual([settings.getState().configuration, settings.getState().drafts], [null, {}]);
    activation.become({ status: "signed-in", user: { userId: "ben" } });
    await until(() => settings.getState().configuration !== null);
  });

  test("an answer to an ended session's save changes nothing in the next one", async () => {
    for (const next of ["ben", "ana"]) {
      const { settings, activation, server } = await start();
      let answer;
      server.held = new Promise((done) => (answer = done));
      const host = settings.hostCalls(P);
      const writes = [settings.edit(P, { settings: { limit: 20 } }), host.updateSettings({ a: 1 })];
      await until(() => server.revision === 2);
      activation.become({ status: "signed-out", user: null });
      activation.become({ status: "signed-in", user: { userId: next } });
      server.revision = 9;
      server.layers = [];
      await until(() => settings.getState().configuration !== null);
      const before = settings.getState();
      answer();
      const [, result] = await Promise.all(writes);
      assert.equal(result.code, "unauthenticated");
      assert.equal(settings.getState(), before, `${next}'s settings stay as loaded`);
      assert.equal(server.revision, 9, "a write queued before the switch is never sent");
      assert.equal(server.requests.filter(([method]) => method === "PUT").length, 1);
    }
  });

  test("a plugin's save that ends after a switch returns no settings", async () => {
    const { settings, activation, server } = await start();
    let answer;
    server.held = new Promise((done) => (answer = done));
    const saving = settings.hostCalls(P).updateSettings({ limit: 20 });
    await until(() => server.revision === 2);
    activation.become({ status: "signed-in", user: { userId: "ben" } });
    answer();
    assert.deepEqual([(await saving).ok, (await saving).settings], [false, undefined]);
  });

  test("the page follows changes and recovers after an outage", async () => {
    const { settings, activation, server, stop } = await start();
    server.revision = 7;
    activation.changed();
    await until(() => settings.getState().configuration.personal.revision === 7);
    server.offline = true;
    await settings.reload();
    assert.match(settings.getState().error, /could not be reached/);
    assert.equal(settings.getState().configuration.personal.revision, 7, "the last settings stay readable");
    activation.become({ status: "reconnecting" });
    server.offline = false;
    server.revision = 8;
    activation.become({ status: "signed-in" });
    await until(() => settings.getState().configuration.personal.revision === 8);
    assert.equal(settings.getState().error, null);
    stop();
    const seen = server.requests.length;
    activation.changed();
    assert.equal(server.requests.length, seen, "a closed page loads nothing");
  });

  test("settings followers share one reload and stop following only after the last one leaves", async () => {
    const { settings, activation, server, stop } = await start();
    const stopSearch = settings.follow();
    const seen = server.requests.length;
    server.revision = 2;
    activation.changed();
    await until(() => settings.getState().configuration.personal.revision === 2);
    assert.equal(server.requests.length - seen, 2, "load configuration and installed plugins once");

    stop();
    server.revision = 3;
    activation.changed();
    await until(() => settings.getState().configuration.personal.revision === 3);
    stopSearch();
    const afterSearch = server.requests.length;
    activation.changed();
    assert.equal(server.requests.length, afterSearch);
  });

  test("a list that could not be loaded counts as such until one is, also after a save", async () => {
    const { settings, server } = await start();
    server.respond = (_method, path) => (path === "plugins" ? { status: 500, body: { error: { code: "internal", message: "The plugins could not be read." } } } : null);
    assert.equal(await settings.reload(), false);
    await settings.edit(P, { settings: { limit: 20 } });
    assert.deepEqual([server.revision, settings.getState().error], [2, "The plugins could not be read."]);
    server.respond = null;
    assert.equal(await settings.reload(), true);
    assert.equal(settings.getState().error, null);
  });

  test("a load says whether the latest answer is shown, also when a later load took over", async () => {
    const { settings, server, activation } = await start();
    const first = settings.reload();
    const { request } = activation;
    let release;
    const held = new Promise((done) => (release = done));
    activation.request = async (...asked) => {
      const answer = await request(...asked);
      await held;
      return answer;
    };
    const second = settings.reload();
    // The first has its answer long before the second, and says nothing yet.
    assert.equal(await Promise.race([first, new Promise((done) => setTimeout(done, 50, "waits"))]), "waits");
    release();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    server.offline = true;
    assert.equal(await settings.reload(), false);
    server.offline = false;
    const ended = settings.reload();
    activation.become({ user: { userId: "ben" } });
    server.offline = true;
    assert.equal(await ended, false, "the answer belongs to an ended session");
  });

  test("a base grant covers its scoped access", () => {
    const access = { required: ["config.read", "connection.call:issues"], optional: ["state.read"] };
    assert.deepEqual(missingAccess({ access, userGrants: [] }), access.required);
    assert.deepEqual(missingAccess({ access, userGrants: ["config.read", "connection.call"] }), []);
    assert.deepEqual(grantedRequired({ access, userGrants: ["config.read", "connection.call", "state.read"] }), ["config.read", "connection.call"], "an optional permission stays approved");
  });

  test("a plugin is offline only when reaching a target is all it lacks", () => {
    const having = (...reasons) => targetAvailability({ assignedTargets: reasons.map((reason) => ({ target: { kind: "controller" }, status: reason ? "inactive" : "active", ...(reason ? { reason } : {}), paired: true })) });
    assert.equal(having(), "unassigned");
    assert.equal(targetAvailability({ assignedTargets: [{ target: { kind: "controller" }, status: "active", paired: false }] }), "unassigned");
    assert.equal(having("incompatible", undefined), "active");
    assert.equal(having("agent_disconnected", "server_unavailable"), "offline");
    for (const reason of ["incompatible", "exposure_unconfirmed", "reconciling", "server_changed"]) assert.equal(having(reason, "agent_disconnected"), "unavailable", reason);
  });

  test("a save and a permission say whether they succeeded", async () => {
    const { settings, server } = await start();
    await settings.edit(P, { settings: { limit: 500 } }, { stage: true });
    assert.equal(await settings.save(P), false, "refused by the Controller");
    await settings.edit(P, { settings: { limit: 50 } });
    assert.equal(await settings.save(P, { name: "Ana Lee" }), true);
    assert.deepEqual(server.layers.at(-1).plugins[P].settings, { limit: 50, name: "Ana Lee" });
    const saves = () => server.requests.filter(([method, path]) => method === "PUT" && path === "configuration/personal").length;
    const before = saves();
    assert.equal(await settings.save(P, { name: "Ana Lee" }), true, "nothing is left to save");
    assert.equal(saves(), before);
    assert.equal(await settings.setGrants(P, ["config.read"], true), true);
    server.respond = (method, path) => (path.endsWith("/grants") ? { status: 403, body: { error: { message: "No." } } } : undefined);
    assert.equal(await settings.setGrants(P, ["config.read"], true), false);
    server.offline = true;
    await settings.edit(P, { settings: { limit: 40 } }, { stage: true });
    assert.equal(await settings.save(P), false);
    assert.equal(await settings.setGrants(P, ["config.read"], true), false);
  });

  test("setting up a required plugin keeps the switch that the person had chosen", async () => {
    const { settings, server } = await start({ layers: [layer("personal", { [P]: { enabled: false } })], required: { [P]: { settings: ["name"], first: false } } });
    assert.equal(settings.getState().configuration.effective.plugins[P].enabled, true);
    assert.equal(await settings.save(P, { name: "Ana Lee" }), true);
    assert.deepEqual(server.layers.at(-1).plugins[P], { enabled: false, settings: { name: "Ana Lee" } });
  });

  test("a permission changes only the user's grants", async () => {
    const { settings, server } = await start();
    await settings.setGrants(P, ["config.read", "state.write"], true);
    assert.deepEqual(settings.getState().plugins[0].userGrants, ["config.read", "state.write"]);
    await settings.setGrants(P, ["config.read"], false);
    assert.deepEqual(settings.getState().plugins[0].userGrants, []);
    assert.deepEqual(server.requests.slice(-2).map(([method, path, body]) => [method, path, body]), [
      ["POST", `plugins/${P}/grants`, { access: ["config.read", "state.write"] }],
      ["DELETE", `plugins/${P}/grants`, { access: ["config.read"] }],
    ]);
    server.respond = () => ({ status: 409, body: { error: { message: "not trusted" } } });
    await settings.setGrants(P, ["config.read"], true);
    assert.equal(settings.getState().grantErrors[P], "not trusted");
  });
});

test("the Chromium fixture uses the Controller's current refusal messages", () => {
  const { pluginId, schema, conflicts } = validation;
  for (const [setting, { value, conflict }] of Object.entries(conflicts)) {
    const personal = { revision: 1, layers: [layer("personal", { [pluginId]: { enabled: true, settings: { [setting]: value } } })] };
    personal.layers[0].name = "Personal";
    assert.deepEqual(resolveEffectiveConfiguration({ base: emptyBaseRevision(), personal, manifestSchemas: { [pluginId]: schema } }), { outcome: "invalid", conflicts: [conflict] });
  }
});
