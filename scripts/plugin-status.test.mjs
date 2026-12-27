// What Settings → Plugins says of each plugin: its state, what is wrong with it, and which come first.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

// The derivation copies these folders side by side into the web app.
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-plugin-status-unit-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
cpSync(new URL("../packages/frontend-extensions/src/", import.meta.url), join(scratch, "frontend-extensions"), { recursive: true });
for (const file of ["registry-store.ts", "activation.ts", "personal-layers.ts", "plugin-settings.ts", "plugin-status.ts"]) {
  cpSync(new URL(`../derivation/web/kiroshi/${file}`, import.meta.url), join(scratch, "host", file));
}
const { accessText, placeStatus, pluginRows, publisherOf } = await import(pathToFileURL(join(scratch, "host/plugin-status.ts")).href);

const CONTROLLER = { target: { kind: "controller" }, status: "active", paired: true };
/** A server a plugin is placed on: running, or stopped by `reason`. */
const server = (label, reason, paired = true) => ({ target: { kind: "agent", agentId: `agent-${label}`, environmentId: `env-${label}`, label }, status: reason ? "inactive" : "active", ...(reason ? { reason } : {}), paired });
const installed = (pluginId, { places = [CONTROLLER], required = [], granted = required, ...rest } = {}) => ({
  pluginId, version: "1.0.0", packageName: `@acme/${pluginId}`, hasFrontend: true, access: { required, optional: [] }, userGrants: granted, trust: { revokedAt: null }, assignedTargets: places, ...rest,
});

/** The rows for these plugins, all on unless `off` names them. */
function rows(plugins, { off = [], named = [], conflicts = [], owner = false, status = "signed-in", suspended = {}, notLoaded = [], failures = [] } = {}) {
  const ids = [...plugins.map(({ pluginId }) => pluginId), ...named];
  const configuration = {
    base: { target: { revision: 1, layer: { id: "base", name: "Team base", plugins: {} } } },
    personal: { revision: 1, layers: [] },
    schemas: Object.fromEntries(plugins.map(({ pluginId }) => [pluginId, { title: pluginId.toUpperCase(), description: `What ${pluginId} does.`, settings: {} }])),
    effective: { plugins: Object.fromEntries(ids.map((id) => [id, { enabled: !off.includes(id), settings: {} }])) },
    conflicts,
  };
  return pluginRows({ configuration, plugins }, { status, user: { userId: "ana", owner }, suspendedByPlugin: suspended, loadDiagnostics: notLoaded }, failures);
}
const statusOf = (plugin, options) => rows([plugin], options)[0].status;
const said = ({ label, problem }) => [label, problem];

describe("the state of a plugin", () => {
  test("a plugin that works says nothing is wrong, or which server is offline", () => {
    assert.deepEqual(statusOf(installed("notes")), { label: "On", tone: "success", problem: null, needsPerson: false });
    assert.deepEqual(said(statusOf(installed("notes", { places: [CONTROLLER, server("build box", "agent_disconnected")] }))), ["On", "Not on build box, which is offline."]);
    assert.deepEqual(said(statusOf(installed("notes", { places: [server("studio"), server("lab", "server_unavailable"), server("build box", "agent_disconnected")] }))), ["On", "Not on lab and build box, which are offline."]);
  });

  test("off comes before everything else", () => {
    assert.deepEqual(statusOf(installed("notes", { required: ["thread.read"], granted: [], places: [] }), { off: ["notes"] }), { label: "Off", tone: "secondary", problem: null, needsPerson: false });
  });

  test("a missing permission waits for the person, before its places count", () => {
    const status = statusOf(installed("notes", { required: ["config.read", "thread.read"], granted: ["config.read"], places: [server("studio", "agent_disconnected")] }));
    assert.deepEqual([...said(status), status.needsPerson], ["Needs permission", "It waits until you allow what it wants to do.", true]);
  });

  test("a plugin that only the configuration names is not installed", () => {
    const [row] = rows([], { named: ["acme.gone"] });
    assert.deepEqual([row.title, row.plugin, ...said(row.status)], ["acme.gone", undefined, "Not installed", "Your settings name this plugin, but it is not installed."]);
    assert.deepEqual(said(rows([], { named: ["acme.gone"], off: ["acme.gone"] })[0].status), ["Off", "Your settings name this plugin, but it is not installed."]);
  });

  test("a plugin without a place says who chooses one", () => {
    const plugin = installed("notes", { places: [] });
    assert.deepEqual(said(statusOf(plugin)), ["Not assigned", "It does not run anywhere that you can use yet."]);
    assert.match(statusOf(plugin).notice.text, /^A service owner chooses/u);
    assert.match(statusOf(plugin, { owner: true }).notice.text, /^Choose where it runs/u);
  });

  test("a plugin that runs only on servers the owner has not paired waits for pairing", () => {
    const status = statusOf(installed("notes", { places: [server("studio", undefined, false), server("lab", "server_unconfirmed", false)] }), { owner: true });
    assert.deepEqual(said(status), ["Not paired yet", "Runs on studio and lab, which you have not paired with Kiroshi yet."]);
    assert.equal(status.notice.title, "studio and lab are not paired yet");
    // A server that somebody else uses says nothing about a plugin that works for this person.
    assert.deepEqual(said(statusOf(installed("notes", { places: [CONTROLLER, server("studio", undefined, false)] }), { owner: true })), ["On", null]);
  });

  test("offline names every server it waits for", () => {
    const status = statusOf(installed("notes", { places: [server("build box", "agent_disconnected")] }));
    assert.deepEqual(said(status), ["Offline", "Runs on build box, which cannot be reached. It comes back by itself."]);
    assert.equal(status.notice.title, "Waiting for build box");
    assert.equal(statusOf(installed("notes", { places: [server("a", "agent_disconnected"), server("b", "server_unavailable")] })).notice.title, "Waiting for a and b");
  });

  test("unavailable gives the reason of each place", () => {
    const because = (reason, options) => said(statusOf(installed("notes", { places: [server("studio", reason)] }), options));
    assert.deepEqual(because("incompatible"), ["Unavailable", "studio cannot run it."]);
    assert.deepEqual(because("reconciling"), ["Unavailable", "studio is still installing it."]);
    assert.deepEqual(because("server_changed"), ["Unavailable", "Another T3 Code server answers on studio."]);
    assert.deepEqual(because("server_unconfirmed"), ["Unavailable", "studio is not paired yet."]);
    assert.deepEqual(because("exposure_unconfirmed"), ["Unavailable", "A service owner has to allow what its code can read on studio."]);
    assert.deepEqual(because("exposure_unconfirmed", { owner: true }), ["Unavailable", "You have to allow what its code can read on studio."]);
    assert.deepEqual(said(statusOf(installed("notes", { places: [server("a", "incompatible"), server("b", "agent_disconnected"), server("c", "incompatible")] }))), ["Unavailable", "a and c cannot run it. b is offline."]);
    assert.deepEqual(said(statusOf(installed("notes", { places: [server("studio", "agent_pending", false)] }), { owner: true })), ["Unavailable", "studio waits for approval."]);
    // Nor does a server that somebody else uses say why the plugin fails on this person's own.
    assert.deepEqual(said(statusOf(installed("notes", { places: [server("studio", "incompatible"), server("lab", undefined, false)] }), { owner: true })), ["Unavailable", "studio cannot run it."]);
  });

  test("unavailable when an owner stopped trusting it, or a plugin it needs does not work", () => {
    assert.deepEqual(said(statusOf(installed("notes", { trust: { revokedAt: "2026-01-01T00:00:00Z" }, places: [server("studio", "reconciling")] }))), ["Unavailable", "A service owner no longer trusts this version."]);
    const suspended = { child: { pluginId: "child", reason: "plugin-disabled", detail: "dependency_plugin_disabled", dependency: "notes" } };
    const child = rows([installed("child"), installed("notes")], { off: ["notes"], suspended }).find(({ pluginId }) => pluginId === "child");
    assert.deepEqual(said(child.status), ["Unavailable", "It needs NOTES, which does not work for you right now."]);
  });

  test("a plugin whose part in T3 Code did not load says so, apart from one that cannot be reached", () => {
    const notLoaded = [{ pluginId: "notes", version: "1.0.0", message: "Unexpected token" }];
    const status = statusOf(installed("notes"), { notLoaded });
    assert.deepEqual([...said(status), status.tone], ["Not loaded", "Its part in T3 Code did not load. What it adds to this window is missing.", "warning"]);
    assert.match(status.notice.text, /Reload T3 Code to try again.*What went wrong: Unexpected token$/u);
    // What stops the plugin itself comes first.
    assert.equal(statusOf(installed("notes", { places: [server("lab", "agent_disconnected")] }), { notLoaded }).label, "Offline");
    assert.equal(statusOf(installed("other"), { notLoaded }).label, "On");
  });

  test("a widget or field that stopped is named on a plugin that works", () => {
    const failures = [{ pluginId: "notes", title: "Summary" }, { pluginId: "notes", title: "Summary" }, { pluginId: "notes", title: "Mood" }, { pluginId: "other", title: "Else" }];
    assert.deepEqual(said(statusOf(installed("notes"), { failures })), ["On", "Summary and Mood do not work in this window."]);
    assert.deepEqual(said(statusOf(installed("other", { places: [CONTROLLER, server("lab", "agent_disconnected")] }), { failures })), ["On", "Else does not work in this window. Not on lab, which is offline."]);
  });

  test("everything that is on is paused while the Controller does not answer", () => {
    const paused = rows([installed("a", { required: ["thread.read"], granted: [] }), installed("b"), installed("c")], { off: ["c"], status: "reconnecting" });
    assert.deepEqual(paused.map(({ status }) => [...said(status), status.needsPerson]), [["Paused", null, false], ["Paused", null, false], ["Off", null, false]]);
  });
});

test("plugins that wait for the person come first, then the others by title", () => {
  const plugins = [installed("zebra", { required: ["thread.read"], granted: [] }), installed("beta"), installed("alpha", { places: [server("lab", "agent_disconnected")] }), installed("repair")];
  const listed = rows(plugins, { off: ["repair"], named: ["gone"], conflicts: [{ code: "x", layerName: "Personal", pluginId: "repair", setting: "limit", message: "at most 5" }] });
  assert.deepEqual(listed.map(({ pluginId, status }) => [pluginId, status.label]), [["repair", "Off"], ["zebra", "Needs permission"], ["alpha", "Offline"], ["beta", "On"], ["gone", "Not installed"]]);
  assert.equal(listed[0].status.problem, "Some of your settings for it are not in use.");
  assert.equal(listed[3].description, "What beta does.");
});

test("a place says what stops the plugin there, to an owner and to everybody else", () => {
  assert.equal(placeStatus(CONTROLLER, false), null);
  assert.deepEqual(placeStatus(server("studio", undefined, false), true), { label: "Not paired yet", tone: "warning", detail: "It starts here once you pair this T3 Code server with Kiroshi." });
  assert.equal(placeStatus(server("studio", "incompatible", false), true).label, "Cannot run here", "pairing it would not help");
  assert.equal(placeStatus(server("studio", "exposure_unconfirmed"), true).label, "Waiting for you");
  assert.equal(placeStatus(server("studio", "exposure_unconfirmed"), false).label, "Waiting for approval");
});

test("permissions and publishers in words", () => {
  assert.equal(accessText("connection.call:issues"), "Call an external service (issues)");
  assert.equal(accessText("future.power"), "future.power");
  assert.equal(publisherOf(installed("notes")), "acme");
  assert.equal(publisherOf(installed("notes", { packageName: "notes" })), undefined);
  assert.equal(publisherOf(installed("notes", { packageName: "notes", source: { owner: { kind: "maintainers", names: ["mira", "sol"] } } })), "mira and sol");
});
