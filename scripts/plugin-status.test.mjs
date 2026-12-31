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
cpSync(new URL("../packages/service/src/extensions/ui/plugin-uses.js", import.meta.url), join(scratch, "plugin-uses.js"));
for (const file of ["registry-store.ts", "activation.ts", "personal-layers.ts", "plugin-settings.ts", "plugin-status.ts"]) {
  cpSync(new URL(`../derivation/web/kiroshi/${file}`, import.meta.url), join(scratch, "host", file));
}
const { accessText, placeKey, placesOf, placeStatus, pluginRows, publisherOf } = await import(pathToFileURL(join(scratch, "host/plugin-status.ts")).href);

const CONTROLLER = { target: { kind: "controller" }, status: "active", paired: true };
/** A server a plugin is placed on: running, or stopped by `reason`. */
const server = (label, reason, paired = true) => ({ target: { kind: "agent", agentId: `agent-${label}`, environmentId: `env-${label}`, label }, status: reason ? "inactive" : "active", ...(reason ? { reason } : {}), paired });
/** How connecting a server of this window for the plugin `notes` stands. */
const connection = (label, state, message) => ({ environmentId: `env-${label}`, label, plugins: ["notes"], state, ...(message ? { message } : {}) });
const installed = (pluginId, { places = [CONTROLLER], required = [], granted = required, ...rest } = {}) => ({
  pluginId, version: "1.0.0", packageName: `@acme/${pluginId}`, hasFrontend: true, access: { required, optional: [] }, userGrants: granted, trust: { revokedAt: null }, assignedTargets: places, ...rest,
});

/** The rows for these plugins, all on unless `off` names them. */
function rows(plugins, { off = [], named = [], conflicts = [], owner = false, status = "signed-in", suspended = {}, notLoaded = [], failures = [], connections = [] } = {}) {
  const ids = [...plugins.map(({ pluginId }) => pluginId), ...named];
  const configuration = {
    base: { target: { revision: 1, layer: { id: "base", name: "Team base", plugins: {} } } },
    personal: { revision: 1, layers: [] },
    schemas: Object.fromEntries(plugins.map(({ pluginId }) => [pluginId, { title: pluginId.toUpperCase(), description: `What ${pluginId} does.`, settings: {} }])),
    effective: { plugins: Object.fromEntries(ids.map((id) => [id, { enabled: !off.includes(id), settings: {} }])) },
    conflicts,
  };
  return pluginRows({ configuration, plugins }, { status, user: { userId: "ana", owner }, suspendedByPlugin: suspended, loadDiagnostics: notLoaded, serverConnections: connections }, failures);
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

  test("a required plugin that is not set up comes before every other state, and says what is missing", () => {
    const required = (settings, access) => installed("notes", { required: ["config.read"], granted: [], places: [], setup: { first: false, finished: false, missing: { settings, access } } });
    const details = statusOf(required(["name"], ["config.read"]));
    assert.deepEqual([...said(details), details.needsPerson, details.action], ["Set up needed", "Your team requires this. It needs a few details from you.", true, "Set up"]);
    assert.deepEqual(said(statusOf(required([], ["config.read"]))), ["Set up needed", "Your team requires this. It waits until you allow what it wants to do."]);
    // A setting that its rules refuse is missing too, and the sentence says so.
    const refused = statusOf(required(["name"], []), { conflicts: [{ pluginId: "notes" }] });
    assert.deepEqual([...said(refused), refused.action], ["Set up needed", "Some of your settings for it are not in use.", "Review"]);
    assert.equal(statusOf(required(["name"], []), { status: "reconnecting" }).label, "Paused");
    assert.equal(statusOf(installed("notes", { setup: { first: false, finished: true, missing: { settings: [], access: [] } } })).label, "On");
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

  test("a plugin whose server this window can connect says how that stands, and what helps", () => {
    const nowhere = installed("notes", { places: [] });
    const stands = (state, message, options) => statusOf(nowhere, { connections: [connection("studio", state, message)], ...options });
    assert.deepEqual(stands("connecting"), { label: "Connecting", tone: "secondary", problem: null, needsPerson: false });
    const cases = {
      ended: ["Not connected", "Kiroshi's connection to studio was ended.", /Turn this plugin off and on again to connect it\./u],
      no_access: ["Not connected", "Your access to studio does not allow connecting Kiroshi.", /Ask the person who runs the server for a pairing link/u],
      failed: ["Not connected", "Kiroshi could not connect to studio.", /Turn this plugin off and on again to try once more.*What went wrong: It said no\./u],
      server_offline: ["Offline", "T3 Code is not connected to studio right now.", /by itself when T3 Code does/u],
      agent_disconnected: ["Offline", "Kiroshi is offline on studio.", /by itself when it is back/u],
      agent_pending: ["Waiting for approval", "studio waits for approval.", /a service owner has to approve it\. It connects by itself after that/u],
      server_unavailable: ["T3 Code does not answer", "Kiroshi cannot reach T3 Code on studio.", /by itself when T3 Code answers/u],
      server_changed: ["Another server answers", "Another T3 Code server answers on studio than the one that was approved.", /Tell a service owner/u],
    };
    for (const [state, [label, problem, help]] of Object.entries(cases)) {
      const status = stands(state, "It said no.");
      assert.deepEqual([...said(status), status.tone, status.needsPerson], [label, problem, "warning", false], state);
      assert.equal(status.notice.title, "studio is not connected");
      assert.ok(status.notice.text.startsWith(problem), state);
      assert.match(status.notice.text, help, state);
      const [place] = placesOf(nowhere, [connection("studio", state, "It said no.")]);
      assert.equal(placeStatus(place, false).label, label);
      assert.match(placeStatus(place, false).detail, help);
    }
    assert.match(stands("agent_pending", undefined, { owner: true }).notice.text, /you have to approve it/u);
    // Two servers, one of them on its way: it works soon, and the page has a row for the other.
    const both = [connection("studio", "ended"), connection("lab", "connecting")];
    assert.equal(statusOf(nowhere, { connections: both }).label, "Connecting");
    assert.deepEqual(placesOf(nowhere, both).map((place) => placeStatus(place, false).label), ["Not connected", "Connecting"]);
  });

  test("a server that waits is named beside the places where the plugin works, once, and only for that plugin", () => {
    const works = installed("notes", { places: [CONTROLLER] });
    assert.deepEqual(said(statusOf(works, { connections: [connection("studio", "ended")] })), ["On", "Kiroshi's connection to studio was ended."]);
    assert.deepEqual(said(statusOf(works, { connections: [connection("studio", "connecting")] })), ["On", null]);
    assert.deepEqual(said(statusOf(installed("other"), { connections: [connection("studio", "ended")] })), ["On", null]);
    // An owner's list has the server already, with what the owner may know of it.
    const owned = installed("notes", { places: [CONTROLLER, server("studio", undefined, false), server("lab", undefined, false)] });
    assert.deepEqual(placesOf(owned, [connection("studio", "no_access")]).map((place) => [place.target.label, placeStatus(place, true)?.label]), [[undefined, undefined], ["studio", "Not connected"], ["lab", "Not paired yet"]]);
    // The list can say that the server is paired before the window hears that it waits no longer.
    assert.equal(placeStatus(placesOf(installed("notes", { places: [server("studio")] }), [connection("studio", "connecting")])[0], false), null);
  });

  test("a plugin that runs only on servers that are not in this window waits for one that is", () => {
    const status = statusOf(installed("notes", { places: [server("studio", undefined, false), server("lab", "server_unconfirmed", false)] }), { owner: true });
    assert.deepEqual(said(status), ["Not paired yet", "Runs on studio and lab, which this window does not have."]);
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
  assert.deepEqual(placeStatus(server("studio", undefined, false), true), { label: "Not paired yet", tone: "warning", detail: "It connects by itself when you open T3 Code with this server." });
  assert.equal(placeStatus(server("studio", "incompatible", false), true).label, "Cannot run here", "pairing it would not help");
  assert.equal(placeStatus(server("studio", "exposure_unconfirmed"), true).label, "Waiting for you");
  assert.equal(placeStatus(server("studio", "exposure_unconfirmed"), false).label, "Waiting for approval");
});

test("permissions and publishers in words", () => {
  assert.equal(accessText("connection.call:issues", "example.notes"), "Call a service that you name");
  assert.equal(accessText("connection.call:example.notes.issues", "example.notes", [{ name: "issues", title: "Issue tracker" }]), "Call Issue tracker");
  assert.equal(accessText("future.power", "example.notes"), "The publisher lists “future.power”, which Kiroshi does not recognize");
  assert.equal(accessText("plugin.invoke:example.notes", "example.notes"), "Run another part of this plugin");
  assert.equal(accessText("plugin.invoke:example.links", "example.notes"), "Run another plugin (example.links)");
  assert.equal(accessText("plugin.invoke", "example.notes"), "Run any available plugin");
  assert.equal(publisherOf(installed("notes")), "acme");
  assert.equal(publisherOf(installed("notes", { packageName: "notes" })), undefined);
  assert.equal(publisherOf(installed("notes", { packageName: "notes", source: { owner: { kind: "maintainers", names: ["mira", "sol"] } } })), "mira and sol");
});

test("the places of a plugin are told apart, also when a server goes by the name of the Controller or of an Agent", () => {
  const agent = { ...server("lab"), target: { kind: "agent", agentId: "agent-1", environmentId: "env-lab", label: "lab" } };
  const waiting = ["controller", "agent-1"].map((environmentId) => ({ ...connection("x", "connecting"), environmentId }));
  const before = placesOf(installed("notes", { places: [CONTROLLER, agent] }), waiting).map(placeKey);
  assert.equal(new Set(before).size, 4, JSON.stringify(before));
  // Once it is paired, the server called controller is known by its Agent.
  const paired = { ...server("x"), target: { kind: "agent", agentId: "agent-2", environmentId: "controller", label: "x" } };
  const after = placesOf(installed("notes", { places: [CONTROLLER, agent, paired] }), waiting).map(placeKey);
  assert.equal(new Set(after).size, 4, JSON.stringify(after));
  assert.deepEqual([after[0], after[1]], [before[0], before[1]]);
});
