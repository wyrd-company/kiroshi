// A trigger runs once for a new thread: also when a report of the thread comes after a restart of the
// Controller, or while the Agent is away for a moment. What a trigger may have begun never begins again.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createTriggerRunner, TRIGGER_WAIT_MS, TRIGGERS_FILE } from "../src/extensions/triggers.mjs";
import { signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";
import { stopWritesAfter } from "./support/stopped-writes.mjs";

const PLUGIN = "example.counter";
const SERVER = "http://127.0.0.1:45951";
const threadOf = (threadId) => ({ environmentId: "env-a", threadId });

/** Two people paired with one server, whose Agent runs a plugin that counts in each thread how often its trigger ran. */
async function twoPeople(t) {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-triggers-"));
  const servers = createFakeServers();
  servers.add(SERVER, "env-a");
  const provider = await startOidcProvider();
  const options = { scratch, provider, connector: servers.connector };
  const world = { servers, controller: await startController(options) };
  t.after(async () => {
    await world.agent?.stop();
    await world.controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const people = [];
  for (const [name, sub] of [["Ana", "owner-1"], ["Ben", "member-1"]]) {
    provider.setUser({ sub, name, email: `${name}@example.com` });
    people.push((await signIn(world.controller, provider)).done.body.session);
  }
  const [owner] = people;
  const { agent, agentId } = await enrollAndApproveAgent({ ...options, controller: world.controller, ownerSession: owner, serverUrl: SERVER, name: "studio" });
  world.agent = agent;
  for (const session of people) assert.equal((await world.controller.api("pairings", { method: "POST", session, body: { link: servers.link(SERVER), environmentId: "env-a" } })).status, 201);
  const operation = (name) => ({ name: `${PLUGIN}/v1/${name}`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "required" });
  const manifest = {
    pluginId: PLUGIN,
    hostApi: "^1.0.0",
    uses: ["state.read", "state.write"],
    backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.6", operations: [operation("count"), operation("read")], triggers: [{ name: "created", event: "thread.created", operation: `${PLUGIN}/v1/count`, target: "thread-server" }] },
  };
  await installLocalPlugin(world.controller, owner, writePluginPackage(join(scratch, "counter"), { name: "@example/counter", version: "1.0.0", type: "module", kiroshi: manifest }, {
    "backend.mjs": `
const runs = { owner: "thread", key: "runs" };
let isCounting = false;
export const invoke = ({ operation }) => {
  isCounting = operation.endsWith("/count");
  return [1, { operation: "state.read", input: runs }];
};
export const resume = ({ result }) => {
  if (!isCounting) return [0, { runs: result.value ?? null }];
  isCounting = false;
  return [1, { operation: "state.write", input: { ...runs, value: (result.value ?? 0) + 1 } }];
};
`,
  }));
  await applyOwnerChange(world.controller, owner, { kind: "policy.put", policy: "counter", plugins: [PLUGIN] });
  await applyOwnerChange(world.controller, owner, { kind: "binding.create", policy: "counter", selector: { kind: "agent", agentId } });
  const isRunning = () => world.controller.extensions.agents.getControllerModel().agents.some(({ reconciled, active }) => reconciled && active.length === 1);
  await waitFor(isRunning, { label: "the plugin on the Agent" });

  const messages = (type) => world.controller.extensions.agents.transcripts().flatMap(({ frames }) => frames.map(({ message }) => message)).filter((message) => message.type === type);
  return Object.assign(world, {
    isRunning,
    reports: (threadId) => messages("event").filter(({ event }) => event.threadId === threadId && event.kind === "thread.created").length,
    /** How often the trigger was sent to the Agent since the Controller started. */
    dispatches: (threadId) => messages("dispatch").filter(({ thread, caller }) => thread.threadId === threadId && caller.origin === "trigger").length,
    async runs(threadId) {
      await world.controller.extensions.triggers.whenIdle();
      const { result, error } = await world.controller.extensions.dispatcher.invokeForThread({ origin: "agent", thread: threadOf(threadId), operation: `${PLUGIN}/v1/read`, input: {} });
      assert.ok(result, JSON.stringify(error));
      return result.result.runs;
    },
    async stopController() {
      const { state, port } = world.controller;
      await world.controller.stop();
      return async () => {
        world.controller = await startController({ ...options, stateDir: state, buildDir: join(scratch, `build-${port}`), listenPort: port });
      };
    },
  });
}

const created = (threadId) => ({ threadId, kind: "thread.created", data: {} });

test("a report that comes after a restart of the Controller does not run the trigger again", async (t) => {
  const world = await twoPeople(t);
  world.servers.emit(SERVER, created("thread-split"), { only: 0 });
  await waitFor(() => world.dispatches("thread-split") === 1, { label: "the trigger to start" });
  assert.equal(await world.runs("thread-split"), 1);

  const start = await world.stopController();
  await start();
  await waitFor(world.isRunning, { label: "the Agent to be back" });
  assert.equal(await world.runs("thread-split"), 1);
  world.servers.emit(SERVER, created("thread-split"), { only: 1 });
  await waitFor(() => world.reports("thread-split") === 1, { label: "the second report" });
  assert.equal(await world.runs("thread-split"), 1);
  assert.equal(world.dispatches("thread-split"), 0, "since the restart");

  world.servers.emit(SERVER, created("thread-control"));
  await waitFor(() => world.reports("thread-control") === 2, { label: "both reports of another thread" });
  assert.equal(await world.runs("thread-control"), 1);
});

test("a trigger whose start cannot be saved is not sent, and a later report runs it once", async (t) => {
  const world = await twoPeople(t);
  const writes = stopWritesAfter(Number.POSITIVE_INFINITY, { before: TRIGGERS_FILE, once: true });
  try {
    world.servers.emit(SERVER, created("thread-unsaved"), { only: 0 });
    await waitFor(() => world.controller.events.some(({ event, threadId }) => event === "trigger-failed" && threadId === "thread-unsaved"), { label: "the line in the log" });
  } finally {
    writes.restore();
  }
  assert.equal(writes.stopped(), TRIGGERS_FILE);
  assert.deepEqual([world.dispatches("thread-unsaved"), await world.runs("thread-unsaved")], [0, null]);

  const start = await world.stopController();
  await start();
  await waitFor(world.isRunning, { label: "the Agent to be back" });
  world.servers.emit(SERVER, created("thread-unsaved"), { only: 1 });
  await waitFor(() => world.reports("thread-unsaved") === 1, { label: "the second report" });
  assert.deepEqual([await world.runs("thread-unsaved"), world.dispatches("thread-unsaved")], [1, 1]);
});

test("a thread that is created while the Agent is away from the Controller, or not ready yet, gets its trigger once", async (t) => {
  const world = await twoPeople(t);
  const start = await world.stopController();
  world.servers.emit(SERVER, created("thread-away"));

  // The Agent has done everything for its assignment and has not said so yet.
  const { packageStore } = world.agent;
  const sync = packageStore.syncAssignment;
  let release;
  let isHeld = false;
  packageStore.syncAssignment = async (...args) => {
    const synced = await sync.apply(packageStore, args);
    isHeld = true;
    await new Promise((done) => (release = done));
    return synced;
  };
  await start();
  await waitFor(() => isHeld, { label: "the Agent to reconcile" });
  assert.deepEqual([world.agent.status().connected, world.agent.status().reconciled], [true, false]);
  world.servers.emit(SERVER, created("thread-reconciling"));
  await new Promise((done) => setTimeout(done, 50));
  packageStore.syncAssignment = sync;
  release();
  await waitFor(world.isRunning, { label: "the Agent to be back" });
  world.servers.emit(SERVER, created("thread-after"));

  for (const threadId of ["thread-away", "thread-reconciling", "thread-after"]) {
    await waitFor(() => world.reports(threadId) === 2, { label: `both reports of ${threadId}` });
    assert.equal(await world.runs(threadId), 1, threadId);
    assert.equal(world.dispatches(threadId), 1, threadId);
  }
});

/** The runner with a dispatcher that answers as each test says. */
function runner(t, { dir = mkdtempSync(join(tmpdir(), "kiroshi-trigger-runner-")), answers, ...options }) {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines = [];
  const calls = [];
  let report;
  let activeChanged;
  const triggers = createTriggerRunner({
    dir,
    events: { onThreadEvent: (listener) => ((report = listener), () => {}) },
    pairings: {},
    agents: { onActiveChanged: (listener) => ((activeChanged = listener), () => {}) },
    plugins: { isStartupValidated: () => true, listInstalledPlugins: () => [{ pluginId: PLUGIN, pinned: { trust: { revokedAt: null }, manifest: { backend: { triggers: [{ name: "created", event: "thread.created", operation: `${PLUGIN}/v1/count`, target: "thread-server" }] } } } }] },
    dispatcher: {
      async invokeForThread({ thread, onInvocationStarted }) {
        calls.push(thread.threadId);
        const { isSent, ...outcome } = answers.shift();
        if (isSent) onInvocationStarted();
        return outcome;
      },
    },
    log: (event, { reason, code }) => lines.push([event, code ?? null, reason ?? null]),
    ...options,
  });
  t.after(() => triggers.close());
  return {
    dir,
    calls,
    lines,
    async report(threadId = "thread-1") {
      report({ environmentId: "env-a", event: created(threadId) });
      await triggers.whenIdle();
    },
    async back() {
      activeChanged();
      await triggers.whenIdle();
    },
    kept: () => Object.keys(JSON.parse(readFileSync(join(dir, TRIGGERS_FILE), "utf8"))).map((key) => key.split("\0").at(-1)),
  };
}
const refused = (reason, more = {}) => ({ outcome: "error", error: { code: "unavailable", reason }, progress: "not_started", ...more });
const ran = { outcome: "result", isSent: true, progress: "ended" };

test("a trigger that no Agent took waits for it, and one that an Agent took is done", async (t) => {
  // The Controller finds the first refusal itself, and the Agent gives the second.
  const world = runner(t, { answers: [refused("agent_disconnected"), refused("reconciling", { isSent: true }), ran] });
  await world.report();
  await world.report();
  assert.equal(world.calls.length, 1, "a second report while it waits changes nothing");
  await world.back();
  assert.deepEqual(world.kept(), []);
  await world.back();
  assert.deepEqual(world.kept(), ["thread-1"]);
  await world.back();
  await world.report();
  assert.equal(world.calls.length, 3);
  assert.deepEqual(world.lines, [["trigger-dispatched", null, null]]);
});

test("a trigger that lost its Agent on the way does not run again", async (t) => {
  const lost = { outcome: "error", error: { code: "interrupted", reason: "connection_lost" }, isSent: true, progress: "in_worker" };
  const world = runner(t, { answers: [lost] });
  await world.report();
  await world.back();
  await world.report();
  assert.equal(world.calls.length, 1);
  assert.deepEqual(world.lines, [["trigger-dispatched", "interrupted", "connection_lost"]]);
});

test("a trigger waits for a bounded time and is then dropped with a line in the log, and one whose plugin runs nowhere does not wait", async (t) => {
  const world = runner(t, { waitMs: 30, answers: [refused("agent_disconnected"), refused("not_assigned")] });
  await world.report();
  await waitFor(() => world.lines.length > 0, { label: "the trigger to be dropped" });
  assert.deepEqual(world.lines, [["trigger-dropped", null, "agent_disconnected"]]);
  await world.back();
  assert.equal(world.calls.length, 1);
  await world.report("thread-2");
  await world.back();
  assert.deepEqual([world.calls.length, world.lines.at(-1)], [2, ["trigger-dispatched", "unavailable", "not_assigned"]]);
});

test("what started is kept for as long as a late report can come, and not for ever", async (t) => {
  let now = Date.now();
  const clock = () => now;
  const first = runner(t, { clock, answers: [ran, ran] });
  await first.report("thread-1");
  now += TRIGGER_WAIT_MS * 2;
  await first.report("thread-2");
  const restarted = runner(t, { dir: first.dir, clock, answers: [ran] });
  await restarted.report("thread-1");
  assert.deepEqual(restarted.calls, []);
  now += TRIGGER_WAIT_MS * 5;
  await restarted.report("thread-3");
  assert.deepEqual(restarted.kept(), ["thread-2", "thread-3"]);
});
