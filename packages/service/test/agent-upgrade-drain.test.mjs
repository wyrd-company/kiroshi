// End-to-end tests verifying that a connected Kiroshi Agent keeps a previous plugin version's
// package directory on disk until its last in-flight invocation completes, reports the new
// version active immediately for new calls, and deletes the old directory once draining ends.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { add, requestFor, SERVERS, stage, update, updateFor, world } from "./support/adding.mjs";
import { applyOwnerChange, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const PLUGIN = "example.drain";
const OPERATION = `${PLUGIN}/v1/read-bundled`;

function writeBundledPlugin(scratch, version, bundledText) {
  return writePluginPackage(
    join(scratch, `drain-${version}-${Math.random().toString(36).slice(2, 8)}`),
    {
      name: "@example/kiroshi-drain",
      version,
      type: "module",
      kiroshi: {
        pluginId: PLUGIN,
        hostApi: "^1.0.0",
        places: ["server"],
        access: { required: ["connection.call:gate"] },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.3",
          operations: [
            {
              name: OPERATION,
              input: {
                type: "object",
                properties: {
                  pause: { type: "boolean" },
                  tag: { type: "string" },
                },
                required: ["pause"],
                additionalProperties: false,
              },
              result: {
                type: "object",
                properties: {
                  version: { type: "string" },
                  bundled: { type: "string" },
                  gate: { type: "string" },
                },
                required: ["version", "bundled", "gate"],
                additionalProperties: false,
              },
              access: ["connection.call:gate"],
              thread: "none",
            },
          ],
        },
      },
    },
    {
      "bundled.txt": bundledText,
      "backend.mjs": `import { readFileSync } from "node:fs";
export function invoke(msg) {
  if (msg.input.pause) {
    return [1, { operation: "connection.call", input: { connection: "gate", action: "wait", payload: { tag: msg.input.tag ?? "" } } }];
  }
  const bundled = readFileSync(new URL("./bundled.txt", import.meta.url), "utf8");
  return [0, { version: ${JSON.stringify(version)}, bundled, gate: "immediate" }];
}
export function resume(outcome) {
  if (outcome.error) return [0, { version: ${JSON.stringify(version)}, bundled: "error", gate: outcome.error.code }];
  const bundled = readFileSync(new URL("./bundled.txt", import.meta.url), "utf8");
  return [0, { version: ${JSON.stringify(version)}, bundled, gate: String(outcome.result?.gate ?? "resumed") }];
}
`,
    },
  );
}

test("upgrading a plugin on a connected Agent keeps the old package until paused calls read bundled files and finish, while new calls use the new version immediately", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");

  const gates = new Map(); // tag -> { started: Promise, release: () => void }
  const makeGate = (tag) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    gates.set(tag, { started: started.promise, markStarted: started.resolve, waitRelease: release.promise, release: release.resolve });
  };
  makeGate("call-1");
  makeGate("call-2");

  const { agent, agentId, stateDir } = await here.agent(controller, owner, "a", {
    connectionExecutor: async ({ payload, signal }) => {
      const gate = gates.get(payload?.tag);
      if (!gate) return { gate: "unblocked" };
      gate.markStarted();
      await Promise.race([
        gate.waitRelease,
        new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
      ]);
      return { gate: `released:${payload.tag}` };
    },
  });

  // Pair Ana with server-a and register the `gate` connection.
  assert.equal((await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
  assert.equal(
    (await controller.api("connections", { method: "POST", session: owner, body: { name: "gate", url: "https://gate.example/wait", allowedActions: ["wait"], bearerToken: "gate-token" } })).status,
    201,
  );

  // Install and place version 1.0.0 on server-a.
  const stagedV1 = await stage(controller, owner, { kind: "local", directory: writeBundledPlugin(here.scratch, "1.0.0", "bundled-from-1.0.0") });
  const addedV1 = await add(controller, owner, requestFor(stagedV1, "add-drain-v1", [{ kind: "agent", agentId }]));
  assert.equal(addedV1.status, 201, JSON.stringify(addedV1.body));
  await waitFor(
    async () => {
      const res = await controller.v1("agents", { session: owner });
      const target = res.body.agents.find((entry) => entry.agentId === agentId);
      return target?.acknowledged?.active?.some((entry) => entry.pluginId === PLUGIN && entry.version === "1.0.0");
    },
    { label: "Agent acknowledges 1.0.0" },
  );

  const pluginCacheDir = join(stateDir, "agent-packages", PLUGIN);
  assert.deepEqual(readdirSync(pluginCacheDir), ["1.0.0"]);

  const invoke = (callId, input) =>
    controller.v1("calls", {
      method: "POST",
      session: owner,
      body: { callId, operation: OPERATION, target: { kind: "server", environmentId: "env-a" }, input, deadlineMs: 15_000 },
    });

  // Start two calls on 1.0.0 and pause both BEFORE their resume() reads bundled.txt.
  const pausedCall1 = invoke("c-v1-paused-1", { pause: true, tag: "call-1" });
  const pausedCall2 = invoke("c-v1-paused-2", { pause: true, tag: "call-2" });
  await Promise.all([gates.get("call-1").started, gates.get("call-2").started]);

  // Upgrade to 2.0.0 while both 1.0.0 invocations remain paused.
  const stagedV2 = await stage(controller, owner, { kind: "local", directory: writeBundledPlugin(here.scratch, "2.0.0", "bundled-from-2.0.0") });
  const upgraded = await update(controller, owner, updateFor(stagedV2, "update-drain-v2"));
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.body));

  // The Agent must report 2.0.0 active immediately without waiting for the paused 1.0.0 calls.
  await waitFor(
    async () => {
      const res = await controller.v1("agents", { session: owner });
      const target = res.body.agents.find((entry) => entry.agentId === agentId);
      return target?.acknowledged?.active?.some((entry) => entry.pluginId === PLUGIN && entry.version === "2.0.0");
    },
    { label: "Agent acknowledges 2.0.0 while 1.0.0 calls drain" },
  );
  assert.deepEqual(agent.status().activePlugins, [{ pluginId: PLUGIN, version: "2.0.0" }]);
  assert.deepEqual(readdirSync(pluginCacheDir).sort(), ["1.0.0", "2.0.0"], "old package directory stays on disk while paused 1.0.0 calls are in flight");

  // A new call runs immediately against 2.0.0 while both 1.0.0 calls are still paused.
  const newVersionCall = await invoke("c-v2-while-draining", { pause: false });
  assert.equal(newVersionCall.status, 200, JSON.stringify(newVersionCall.body));
  assert.deepEqual(newVersionCall.body.result, { version: "2.0.0", bundled: "bundled-from-2.0.0", gate: "immediate" });

  // Resume the first paused 1.0.0 call: it reads 1.0.0's bundled file and completes, while 1.0.0 stays for call-2.
  gates.get("call-1").release();
  const res1 = await pausedCall1;
  assert.equal(res1.status, 200, JSON.stringify(res1.body));
  assert.deepEqual(res1.body.result, { version: "1.0.0", bundled: "bundled-from-1.0.0", gate: "released:call-1" });
  assert.equal(existsSync(join(pluginCacheDir, "1.0.0")), true, "1.0.0 stays on disk while the second paused call is still running");

  // Resume the second paused 1.0.0 call: it also reads 1.0.0's bundled file, and once it ends 1.0.0 is removed.
  gates.get("call-2").release();
  const res2 = await pausedCall2;
  assert.equal(res2.status, 200, JSON.stringify(res2.body));
  assert.deepEqual(res2.body.result, { version: "1.0.0", bundled: "bundled-from-1.0.0", gate: "released:call-2" });

  assert.deepEqual(readdirSync(pluginCacheDir), ["2.0.0"], "old package directory is removed once the last original call ends");

  // Subsequent calls continue using 2.0.0 cleanly.
  const afterDrainCall = await invoke("c-v2-after-drain", { pause: false });
  assert.equal(afterDrainCall.status, 200, JSON.stringify(afterDrainCall.body));
  assert.deepEqual(afterDrainCall.body.result, { version: "2.0.0", bundled: "bundled-from-2.0.0", gate: "immediate" });
});

test("withdrawing a plugin while an Agent call is running interrupts the call and removes its package directory once the worker exits", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");

  const started = Promise.withResolvers();
  const { agentId, stateDir } = await here.agent(controller, owner, "a", {
    connectionExecutor: async ({ signal }) => {
      started.resolve();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { gate: "aborted" };
    },
  });

  assert.equal((await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
  assert.equal(
    (await controller.api("connections", { method: "POST", session: owner, body: { name: "gate", url: "https://gate.example/wait", allowedActions: ["wait"], bearerToken: "gate-token" } })).status,
    201,
  );

  const stagedV1 = await stage(controller, owner, { kind: "local", directory: writeBundledPlugin(here.scratch, "1.0.0", "bundled-from-1.0.0") });
  const addedV1 = await add(controller, owner, requestFor(stagedV1, "add-drain-withdraw", [{ kind: "agent", agentId }]));
  assert.equal(addedV1.status, 201, JSON.stringify(addedV1.body));
  await waitFor(
    async () => {
      const res = await controller.v1("agents", { session: owner });
      const target = res.body.agents.find((entry) => entry.agentId === agentId);
      return target?.acknowledged?.active?.some((entry) => entry.pluginId === PLUGIN && entry.version === "1.0.0");
    },
    { label: "Agent acknowledges 1.0.0 before withdrawal" },
  );

  const inFlight = controller.v1("calls", {
    method: "POST",
    session: owner,
    body: { callId: "c-withdraw", operation: OPERATION, target: { kind: "server", environmentId: "env-a" }, input: { pause: true, tag: "withdraw" }, deadlineMs: 15_000 },
  });
  await started.promise;

  // Withdraw the plugin from the Agent while the call is in flight.
  const removed = await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [] });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));

  const callOutcome = await inFlight;
  assert.equal(callOutcome.status, 502, JSON.stringify(callOutcome.body));
  assert.equal(callOutcome.body.error.code, "interrupted");
  assert.equal(callOutcome.body.error.reason, "withdrawn");

  const pluginCacheDir = join(stateDir, "agent-packages", PLUGIN);
  await waitFor(() => !existsSync(pluginCacheDir), { label: "withdrawn package directory removed after worker exit" });
});
