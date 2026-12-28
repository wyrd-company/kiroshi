// What is left to do on a server, on the plugin's page against a running Controller with a real Agent: the
// step, the command, and what the page says once the command was run, or when a check says nothing.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { KIROSHI_BACKEND_CONTRACTS } from "../src/agent/crypto.mjs";
import { checkState, pluginState } from "../src/extensions/ui/words.js";
import { add, PLUGIN, requestFor, stage, world } from "./support/adding.mjs";
import { helperOn, STEP, writeChecked } from "./support/checks.mjs";
import { openWindow } from "./support/pages.mjs";
import { applyOwnerChange, waitFor } from "./support/policy-helpers.mjs";

const TITLES = { configuration: { title: "Link Titles", description: "Shows what a link leads to.", settings: {} } };

/** An owner's window on the page of a plugin that runs on one paired server alone. */
async function open(t, options) {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agentId, agent } = await here.agent(controller, owner, "a");
  await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link("http://127.0.0.1:46101"), environmentId: "env-a" } });
  const staged = await stage(controller, owner, { kind: "local", directory: writeChecked(here.scratch, PLUGIN, { ...options, manifest: { places: ["server"], ...TITLES } }) });
  const added = await add(controller, owner, requestFor(staged, "add"));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const window = await openWindow(t, controller, owner);
  const found = async () => (await controller.api("plugins", { session: owner })).body.plugins[0].checks[0]?.result;
  await waitFor(async () => (await found()) !== undefined && (await found()).reason !== "not_checked", { label: "the server was checked" });
  return { ...here, window, agent, agentId, found };
}

test("an owner sees the step that is left on a server, runs it there and sees that nothing is left", async (t) => {
  // The author ended the command with a line break, which nobody sees.
  const { window, scratch, agentId, found } = await open(t, { body: `return [0, existsSync(helper) ? { state: "ready" } : ${JSON.stringify({ ...STEP, command: `${STEP.command}\n` })}];` });
  await window.go("/controller");
  await window.says("One step left", "On server-a");
  await window.go(`/controller/plugins/${PLUGIN}`);
  await window.says("server-a", "One step left", STEP.title);

  const copied = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => void copied.push(text) } });
  t.after(() => delete navigator.clipboard);
  window.press("Show it");
  await window.says(STEP.title, STEP.text, "Run this yourself on server-a. Kiroshi does not run it:");
  window.press("Copy command");
  await window.says("Copied.");
  assert.deepEqual([copied, window.find("code", STEP.command).textContent], [[STEP.command], STEP.command], "what is copied is what is shown");
  const checksSent = () => window.sent.filter(({ path }) => path === `plugins/${PLUGIN}/check`);
  window.press("Check again");
  window.press("Checking…");
  await window.says("This step is still left.");
  assert.equal(checksSent().length, 1, "one press, one check");
  assert.deepEqual(checksSent()[0].body, { target: { kind: "agent", agentId, environmentId: "env-a" } });

  writeFileSync(helperOn(scratch, agentId), "");
  window.press("Check again");
  await window.says("Running", "Nothing is left to do here.");
  assert.deepEqual(await found(), { state: "ready" });
  assert.equal(window.find("button", "Show it"), undefined);
  assert.equal(window.find("dialog", ""), undefined, "the dialog is closed");
  await window.go("/controller");
  await window.says("Working");
});

test("a check that says nothing leaves the plugin running, with the reason and a button that checks again", async (t) => {
  const { window, scratch, agentId } = await open(t, { body: `if (!existsSync(helper)) throw new Error("no"); return [0, { state: "ready" }];` });
  await window.go(`/controller/plugins/${PLUGIN}`);
  await window.says("Running, not checked", "Kiroshi cannot tell what is left to do here. The plugin's check failed.");
  await window.go("/controller");
  await window.says("Running, not checked", "Kiroshi cannot tell what is left to do on server-a");
  await window.go(`/controller/plugins/${PLUGIN}`);
  writeFileSync(helperOn(scratch, agentId), "");
  window.press("Check again");
  await window.says("Checking…");
  window.press("Checking…");
  await window.says("Nothing is left to do here.");
  assert.equal(window.sent.filter(({ path }) => path.endsWith("/check")).length, 1, "one press, one check");
  await window.go("/controller");
  await window.says("Working");
});

test("a server whose Kiroshi is too old for the plugin is named with what helps, also when the plugin runs everywhere it can", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  // Its Agent speaks of the backend contract that the last Kiroshi without checks has.
  const contracts = KIROSHI_BACKEND_CONTRACTS.splice(0, 1, "1.3");
  await here.agent(controller, owner, "a").finally(() => KIROSHI_BACKEND_CONTRACTS.splice(0, 1, ...contracts));
  const staged = await stage(controller, owner, { kind: "local", directory: writeChecked(here.scratch, PLUGIN, { manifest: TITLES }) });
  assert.equal((await add(controller, owner, requestFor(staged, "add"))).status, 201);
  const window = await openWindow(t, controller, owner);
  await window.go(`/controller/plugins/${PLUGIN}`);
  await window.says("server-a", "Cannot run here", "The plugin needs another version of Kiroshi than this place has. Update Kiroshi on server-a.");

  await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [{ kind: "controller" }] });
  await window.go(`/controller/plugins/${PLUGIN}`);
  await window.says("Kiroshi Controller");
  assert.doesNotMatch(window.text(), /server-a/u, "an owner who chose other places is not told");
});

test("each answer has its words, and what a plugin says stays text", () => {
  const unknown = (reason) => checkState({ state: "unknown", reason });
  assert.match(unknown("agent_protocol").detail, /too old for it\. Update it there/u);
  assert.match(unknown("timeout").detail, /no answer in 10 seconds/u);
  assert.match(unknown("invalid_answer").detail, /does not understand the answer/u);
  assert.match(unknown("not_checked").detail, /not checked yet/u);
  for (const reason of ["agent_protocol", "timeout", "invalid_answer", "failed"]) assert.deepEqual([unknown(reason).tone, unknown(reason).label], ["warning", "Running, not checked"], reason);
  assert.deepEqual([unknown("not_checked").tone, unknown("not_checked").label], ["neutral", "Running, not checked"], "it is checked soon");

  const place = (agentId, more = {}) => ({ target: { kind: "agent", agentId, label: agentId }, status: "active", ...more });
  const found = (agentId, result) => ({ target: { kind: "agent", agentId, label: agentId }, result });
  const offline = { status: "inactive", reason: "agent_disconnected" };
  const list = (assignedTargets, checks) => {
    const { tone, label, detail } = pluginState({ trust: {}, assignedTargets, checks });
    return [tone, label, detail];
  };
  const failed = { state: "unknown", reason: "failed" };
  assert.deepEqual(list([place("studio"), place("lab", offline)], [found("studio", STEP)]), ["warning", "Partly working", "lab is offline. One step is left on studio"], "an outage comes first");
  assert.deepEqual(list([place("studio"), place("lab")], [found("studio", STEP), found("lab", failed)]), ["warning", "One step left", "On studio"]);
  assert.deepEqual(list([place("studio"), place("lab")], [found("studio", { state: "ready" }), found("lab", failed)]), ["warning", "Running, not checked", "Kiroshi cannot tell what is left to do on lab"]);
  assert.deepEqual(list([place("studio")], [found("studio", { state: "unknown", reason: "not_checked" })]), ["neutral", "Running, not checked", "Kiroshi has not checked studio yet"]);
  assert.deepEqual(list([place("studio")], [found("studio", { state: "ready" })]), ["success", "Working", undefined]);
});
