// End-to-end tests verifying that a connected Kiroshi Agent keeps a previous plugin version's
// package directory on disk until its last in-flight invocation completes, reports the new
// version active immediately for new calls, and deletes the old directory once draining ends.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
const waitSab = new Int32Array(new SharedArrayBuffer(4));
export function invoke(msg) {
  if (msg.input.pause) {
    return [1, { operation: "connection.call", input: { connection: "gate", action: "wait", payload: { tag: msg.input.tag ?? "" } } }];
  }
  const bundled = readFileSync(new URL("./bundled.txt", import.meta.url), "utf8");
  return [0, { version: ${JSON.stringify(version)}, bundled, gate: "immediate" }];
}
export function resume(outcome) {
  if (outcome.error) {
    // Stay alive until the host terminates the worker so withdrawal tests control exit timing.
    Atomics.wait(waitSab, 0, 0, 10_000);
    return [0, { version: ${JSON.stringify(version)}, bundled: "error", gate: outcome.error.code }];
  }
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

test("withdrawing a plugin while an Agent call is running interrupts the call and keeps its package directory until the worker exits", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");

  const started = Promise.withResolvers();
  const { agent, agentId, stateDir } = await here.agent(controller, owner, "a", {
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

  // Hold the Agent's worker termination behind a gate so we can assert the package directory
  // stays on disk after syncAssignment([]) finishes and is deleted only once the worker exits.
  const interruptRequested = Promise.withResolvers();
  const allowWorkerStop = Promise.withResolvers();
  const realInterrupt = agent.workerHost.interrupt;
  agent.workerHost.interrupt = (invocationId, reason) => {
    interruptRequested.resolve();
    void allowWorkerStop.promise.then(() => realInterrupt(invocationId, reason));
  };

  // Withdraw the plugin from the Agent while the call is in flight.
  const removed = await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [] });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));

  const callOutcome = await inFlight;
  assert.equal(callOutcome.status, 502, JSON.stringify(callOutcome.body));
  assert.equal(callOutcome.body.error.code, "interrupted");
  assert.equal(callOutcome.body.error.reason, "withdrawn");

  const pluginCacheDir = join(stateDir, "agent-packages", PLUGIN);
  await interruptRequested.promise;
  await waitFor(() => agent.status().activePlugins.length === 0, { label: "Agent finishes empty assignment sync while worker is still running" });
  assert.equal(existsSync(join(pluginCacheDir, "1.0.0")), true, "package directory stays on disk until the interrupted worker exits");

  allowWorkerStop.resolve();
  await waitFor(() => !existsSync(pluginCacheDir), { label: "withdrawn package directory removed after worker exit" });
});

test("upgrading a plugin while an Agent check is running keeps the old package until the check reads bundled files and finishes", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent, agentId, stateDir } = await here.agent(controller, owner, "a");
  assert.equal((await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);

  const checkStarted = join(here.scratch, "check-started");
  const checkRelease = join(here.scratch, "check-release");
  const checkBundled = join(here.scratch, "check-bundled");
  const checkOp = `${PLUGIN}/v1/check`;

  const writeCheckPlugin = (version, bundledText, { waitForRelease = false } = {}) =>
    writePluginPackage(
      join(here.scratch, `drain-check-${version}-${Math.random().toString(36).slice(2, 8)}`),
      {
        name: "@example/kiroshi-drain",
        version,
        type: "module",
        kiroshi: {
          pluginId: PLUGIN,
          hostApi: "^1.0.0",
          places: ["server"],
          access: { required: [] },
          backend: {
            runtime: "javascript",
            module: "backend.mjs",
            backendContract: "1.4",
            check: checkOp,
            operations: [
              {
                name: checkOp,
                input: { type: "object", additionalProperties: false },
                result: { type: "object", properties: { state: { type: "string" } }, required: ["state"], additionalProperties: false },
                access: [],
                thread: "none",
              },
            ],
          },
        },
      },
      {
        "bundled.txt": bundledText,
        "backend.mjs": waitForRelease
          ? `import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const sab = new Int32Array(new SharedArrayBuffer(4));
export function invoke() {
  writeFileSync(${JSON.stringify(checkStarted)}, "started");
  const deadline = Date.now() + 8_000;
  while (!existsSync(${JSON.stringify(checkRelease)}) && Date.now() < deadline) {
    Atomics.wait(sab, 0, 0, 10);
  }
  const bundled = readFileSync(new URL("./bundled.txt", import.meta.url), "utf8");
  const tmp = ${JSON.stringify(`${checkBundled}.tmp`)};
  writeFileSync(tmp, bundled);
  renameSync(tmp, ${JSON.stringify(checkBundled)});
  return [0, { state: "ready" }];
}
export function resume(outcome) { return [0, outcome]; }
`
          : `import { readFileSync } from "node:fs";
export function invoke() {
  readFileSync(new URL("./bundled.txt", import.meta.url), "utf8");
  return [0, { state: "ready" }];
}
export function resume(outcome) { return [0, outcome]; }
`,
      },
    );

  // Adding 1.0.0 automatically triggers the Agent's check on server-a.
  const stagedV1 = await stage(controller, owner, { kind: "local", directory: writeCheckPlugin("1.0.0", "check-from-1.0.0", { waitForRelease: true }) });
  const addedV1 = await add(controller, owner, requestFor(stagedV1, "add-drain-check-v1", [{ kind: "agent", agentId }]));
  assert.equal(addedV1.status, 201, JSON.stringify(addedV1.body));
  await waitFor(() => existsSync(checkStarted), { label: "1.0.0 check worker paused before reading bundled.txt" });

  // Upgrade to 2.0.0 while the 1.0.0 check worker is still paused.
  const stagedV2 = await stage(controller, owner, { kind: "local", directory: writeCheckPlugin("2.0.0", "check-from-2.0.0") });
  const upgraded = await update(controller, owner, updateFor(stagedV2, "update-drain-check-v2"));
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.body));

  await waitFor(
    async () => {
      const res = await controller.v1("agents", { session: owner });
      const target = res.body.agents.find((entry) => entry.agentId === agentId);
      return target?.acknowledged?.active?.some((entry) => entry.pluginId === PLUGIN && entry.version === "2.0.0");
    },
    { label: "Agent acknowledges 2.0.0 while 1.0.0 check is running" },
  );
  assert.deepEqual(agent.status().activePlugins, [{ pluginId: PLUGIN, version: "2.0.0" }]);

  const pluginCacheDir = join(stateDir, "agent-packages", PLUGIN);
  assert.deepEqual(readdirSync(pluginCacheDir).sort(), ["1.0.0", "2.0.0"], "1.0.0 package directory stays on disk while its check worker runs");

  // Release the paused 1.0.0 check worker so it reads 1.0.0's bundled file and exits.
  writeFileSync(checkRelease, "go");
  await waitFor(() => existsSync(checkBundled) && readFileSync(checkBundled, "utf8") === "check-from-1.0.0", { label: "1.0.0 check worker read bundled.txt" });
  await waitFor(() => readdirSync(pluginCacheDir).length === 1, { label: "1.0.0 package directory removed after check worker exits" });
  assert.deepEqual(readdirSync(pluginCacheDir), ["2.0.0"]);
});
