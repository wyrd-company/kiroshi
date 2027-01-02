// The host API version is how a plugin package says that its window needs a later frontend contract:
// what 1.1.0 keeps running, what a version above it looks like to an owner, and which server cannot follow.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue, satisfiesRange } from "@wyrd-company/kiroshi-service-contract";
import { WebSocket } from "ws";

import { CONTRACT_VERSION } from "../../frontend-extensions/src/index.ts";
import { generateChallenge, KIROSHI_HOST_API_VERSION, localRuntime, signChallenge } from "../src/agent/crypto.mjs";
import { AGENT_WS_PATH } from "../src/extensions/agents.mjs";
import { OPERATION, PLUGIN, refusalOf, update, updateFor, writePlugin } from "./support/adding.mjs";
import { CONTRACT_HEADERS, waitFor } from "./support/policy-helpers.mjs";
import { HOUR, NAME, withPlugin } from "./support/updating.mjs";

/** The host API minor version that each frontend contract since 1.4 came with. Raise both together. */
const HOST_API_OF = { "1.4": "1.0.0", "1.5": "1.1.0" };

/** A version of the plugin whose window is written against a frontend contract. */
function withWindow(scratch, version, { hostApi, contractVersion }) {
  const directory = writePlugin(scratch, version, { manifest: { hostApi, frontend: { module: "ui.mjs" } } });
  writeFileSync(join(directory, "ui.mjs"), `export default { pluginId: "${PLUGIN}", contractVersion: "${contractVersion}", contributions: [] };\n`);
  return directory;
}

const stageUpdate = (controller, session, version) => controller.api("plugins/stage", { method: "POST", session, headers: CONTRACT_HEADERS, body: { pluginId: PLUGIN, version } });
const answer = async (controller, session, callId, target) => (await controller.v1("calls", { method: "POST", session, body: { callId, operation: OPERATION, target, input: {} } })).body.result;

/** Connects as an approved Agent of Kiroshi 0.7.0, which reports its runtime and leaves. */
function reportAsKiroshi07(controller, agent) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${controller.origin.replace("http://", "ws://")}${AGENT_WS_PATH}`);
    const send = (message) => socket.send(JSON.stringify(message));
    socket.on("open", () => send({ type: "hello", protocol: "1.6" }));
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === "welcome") send({ type: "authenticate", agentId: agent.enrollment().agentId, signature: signChallenge(agent.identity.key, "agent", message.challenge), challenge: generateChallenge() });
      else if (message.type === "authenticated") {
        send({
          type: "report",
          runtime: { ...localRuntime(), kiroshi: "0.7.0", hostApi: "1.0.0", backendContracts: ["1.6"] },
          reach: ["agent"], server: { state: "unconfirmed" }, installed: [], journal: [], terminated: [], deletions: [],
        });
      } else if (message.type === "reconcile") socket.close();
      else reject(new Error(`the Controller answered ${raw}`));
    });
    socket.on("close", resolve);
    socket.on("error", reject);
  });
}

test("a Kiroshi with a later frontend contract has a later host API minor version", () => {
  assert.equal(KIROSHI_HOST_API_VERSION, HOST_API_OF[CONTRACT_VERSION]);
  assert.equal(localRuntime().hostApi, KIROSHI_HOST_API_VERSION);
  assert.deepEqual(["^1.0.0", "^1.1.0", "^1.2.0", "^2.0.0"].map((range) => satisfiesRange(KIROSHI_HOST_API_VERSION, range)), [true, true, false, false]);
});

test("plugins for host API ^1.0.0 and ^1.1.0 run, and one above it needs a newer Kiroshi, whatever its window says", async (t) => {
  const { here, npm, controller, owner, later } = await withPlugin(t);
  const view = async () => (await controller.api("plugins", { session: owner, headers: CONTRACT_HEADERS })).body.plugins[0];
  assert.equal((await view()).hostApi, "^1.0.0");
  assert.deepEqual(await answer(controller, owner, "call-1", { kind: "controller" }), { version: "1.0.0" });

  npm.publish(withWindow(here.scratch, "1.1.0", { hostApi: "^1.1.0", contractVersion: "1.5" }), { daysAgo: 1 });
  later(HOUR);
  await waitFor(async () => (await view()).update?.version === "1.1.0", { label: "1.1.0 is an update" });
  const staged = await stageUpdate(controller, owner, "1.1.0");
  assert.equal(staged.status, 201, JSON.stringify(staged.body));
  assert.equal((await update(controller, owner, updateFor(staged.body, "update-1"))).status, 200);
  assert.deepEqual(await answer(controller, owner, "call-2", { kind: "controller" }), { version: "1.1.0" });

  npm.publish(withWindow(here.scratch, "1.2.0", { hostApi: "^1.2.0", contractVersion: "1.6" }), { daysAgo: 1 });
  later(HOUR);
  await waitFor(async () => (await view()).incompatibleUpdate?.version === "1.2.0", { label: "1.2.0 needs a newer Kiroshi" });
  assert.equal((await view()).update, null);
  // The member came with API 1.7, so nobody who declares an earlier version, or none, reads it.
  for (const version of [undefined, "1.3", "1.6"]) {
    const [entry] = (await controller.api("plugins", { session: owner, ...(version && { headers: { "Kiroshi-Api-Version": version } }) })).body.plugins;
    assert.deepEqual([entry.update, "incompatibleUpdate" in entry], [null, false], `API ${version}`);
  }
  assert.deepEqual(refusalOf(await stageUpdate(controller, owner, "1.2.0")), [409, "incompatible_upgrade", [PLUGIN]]);
  assert.deepEqual(await answer(controller, owner, "call-3", { kind: "controller" }), { version: "1.1.0" });
});

test("a server whose Agent reports host API 1.0.0 is named as unable to run a ^1.1.0 plugin, and keeps its ^1.0.0 version", async (t) => {
  const { here, npm, controller, owner } = await withPlugin(t);
  const current = await here.agent(controller, owner, "a");
  const older = await here.agent(controller, owner, "b");
  for (const { agent } of [current, older]) await waitFor(() => agent.status().activePlugins[0]?.version === "1.0.0", { label: "1.0.0 on an Agent" });
  await here.stop(older.agent);
  await reportAsKiroshi07(controller, older.agent);

  npm.publish(withWindow(here.scratch, "1.1.0", { hostApi: "^1.1.0", contractVersion: "1.5" }));
  const { status, body } = await stageUpdate(controller, owner, "1.1.0");
  assert.equal(status, 201, JSON.stringify(body));
  assert.ok(isApiValue("StagedUpdate", body), JSON.stringify(body));
  assert.deepEqual(body.blocked.map(({ target, reason, requirement }) => [target.label, reason, requirement]), [["server-b", "incompatible", { kind: "host-api", required: "^1.1.0", actual: "1.0.0" }]]);
  assert.deepEqual(refusalOf(await update(controller, owner, updateFor(body, "update-1"))), [409, "incompatible_upgrade", [older.agentId]]);
  const { targets } = (await controller.v1("assignment", { session: owner })).body;
  assert.deepEqual(targets.map(({ plugins }) => plugins.map(({ version }) => version)), [["1.0.0"], ["1.0.0"], ["1.0.0"]], `${NAME} stays everywhere`);
});
