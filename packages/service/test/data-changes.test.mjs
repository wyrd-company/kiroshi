// A plugin's windows hear that its data changed, whoever wrote it, and read it again. Ana, a service owner,
// and Ben work in one thread with a coding agent. Cara uses the plugin too, and cannot open their server.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { openEvents, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, installLocalPlugin, setPersonalPluginEnabled, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const PLUGIN = "example.links";
const SERVER = "http://127.0.0.1:45971";
const THREAD = { environmentId: "env-a", threadId: "thread-1" };
const OTHER = { environmentId: "env-a", threadId: "thread-2" };
const ON_THREAD = { topic: "data", pluginId: PLUGIN, owner: "thread", thread: THREAD };

describe("a plugin's data that several windows show", () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-data-changes-"));
  const starts = join(scratch, "starts");
  const servers = createFakeServers();
  const people = {};
  const windows = [];
  let provider;
  let controller;
  let calls = 0;

  /** The operations that the plugin's workers ran, one for each worker. */
  const runs = () => readFileSync(starts, "utf8").trim().split("\n");
  const call = async (name, operation, input = {}, { thread, headers, deadlineMs } = {}) =>
    (await controller.v1("calls", { method: "POST", session: people[name], headers, body: { callId: `call-${(calls += 1)}`, operation: `${PLUGIN}/v1/${operation}`, target: { kind: "controller" }, input, ...(thread && { thread }), ...(deadlineMs && { deadlineMs }) } })).body;
  const save = (name, input, thread) => call(name, "save", input, { thread });
  const asAgent = (input, thread = THREAD) =>
    controller.extensions.dispatcher.invokeForThread({ origin: "agent", thread, operation: `${PLUGIN}/v1/save`, target: { kind: "controller" }, input });
  /** A window that listens as T3 Code's does. `heard` is what it was told, without the envelope. */
  const open = async (name) => {
    const socket = await openEvents(controller);
    windows.push(socket);
    socket.send({ type: "hello", apiVersion: "1.6", session: people[name] });
    await socket.next(({ type }) => type === "welcome");
    socket.send({ type: "subscribe", subscriptionId: "data", topic: "data" });
    assert.ok(await socket.next(({ type }) => type === "subscribed"));
    return Object.assign(socket, { heard: () => socket.messages.filter(({ type }) => type === "event").map(({ event }) => event) });
  };
  const settled = () => new Promise((done) => setTimeout(done, 200));

  before(async () => {
    provider = await startOidcProvider();
    servers.add(SERVER, THREAD.environmentId);
    controller = await startController({ scratch, provider, connector: servers.connector, jobOptions: { tickIntervalMs: 0 } });
    for (const [name, sub] of [["Ana", "owner-1"], ["Ben", "member-1"], ["Cara", "member-2"], ["Dan", "member-3"]]) {
      provider.setUser({ sub, name, email: `${name}@example.com` });
      people[name] = (await signIn(controller, provider)).done.body.session;
    }
    for (const name of ["Ana", "Ben"]) {
      assert.equal((await controller.api("pairings", { method: "POST", session: people[name], body: { link: servers.link(SERVER), environmentId: THREAD.environmentId } })).status, 201);
    }
    const operation = (name) => ({ name: `${PLUGIN}/v1/${name}`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" });
    await installLocalPlugin(controller, people.Ana, writePluginPackage(
      join(scratch, "links"),
      {
        name: "@example/links",
        version: "1.0.0",
        type: "module",
        kiroshi: {
          pluginId: PLUGIN,
          hostApi: "^1.0.0",
          uses: ["state.read", "state.write", "shared.read", "shared.write", "setup.changed", "account.read", "thread.command", "connection.call:issues", "plugin.invoke"],
          backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.6", operations: ["save", "list", "look"].map(operation), sharedReads: [`${PLUGIN}/v1/list`, `${PLUGIN}/v1/look`] },
        },
      },
      {
        "backend.mjs": `
import { appendFileSync } from "node:fs";
let steps;
export const invoke = ({ operation, input }) => {
  const name = operation.split("/").at(-1);
  appendFileSync(${JSON.stringify(starts)}, name + "\\n");
  steps = name === "list" ? [["state.read", { owner: "thread", key: "links" }]] : [...input.steps];
  return next();
};
const next = () => { const [operation, input] = steps.shift(); return [1, { operation, input }]; };
export const resume = (outcome) => steps.length ? next() : [0, outcome];
`,
      },
    ));
    await applyOwnerChange(controller, people.Ana, { kind: "policy.put", policy: "links", plugins: [PLUGIN] });
    await applyOwnerChange(controller, people.Ana, { kind: "binding.create", policy: "links", selector: { kind: "controller" } });
    for (const name of ["Ana", "Ben", "Cara"]) await setPersonalPluginEnabled(controller, people[name], { [PLUGIN]: true });
  });

  after(async () => {
    for (const { socket } of windows) socket.terminate();
    await controller?.stop();
    await provider?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  const write = (owner, value, more = {}) => ({ steps: [["state.write", { owner, key: "links", value, ...more }]] });

  test("everyone who can open the thread hears a write by a person and by an agent, and nobody hears what was written", async () => {
    const [ana, second, ben, cara] = [await open("Ana"), await open("Ana"), await open("Ben"), await open("Cara")];
    assert.equal((await save("Ana", write("thread", ["secret"]), THREAD)).result.result.written, true);
    for (const window of [ana, second, ben]) assert.ok(await window.next(({ type, seq }) => type === "event" && seq === 1));
    assert.equal((await asAgent(write("thread", ["secret", "two"]))).outcome, "result");
    for (const window of [ana, second, ben]) {
      assert.ok(await window.next(({ type, seq }) => type === "event" && seq === 2));
      assert.deepEqual(window.heard(), [ON_THREAD, ON_THREAD]);
    }
    assert.deepEqual((await call("Ben", "list", {}, { thread: THREAD })).result.result.value, ["secret", "two"]);

    await asAgent(write("thread", []), OTHER);
    assert.deepEqual((await ben.next(({ type, seq }) => type === "event" && seq === 3)).event.thread, OTHER);
    assert.deepEqual(cara.heard(), []);
  });

  test("a person's data is heard in their own windows alone, the team's by everyone with the plugin on, and a refused write by nobody", async () => {
    const [ana, ben, cara] = [await open("Ana"), await open("Ben"), await open("Cara")];
    await save("Ben", write("person", 1));
    assert.ok(await ben.next(({ type }) => type === "event"));
    assert.deepEqual([ana.heard(), cara.heard()], [[], []]);
    assert.deepEqual(ben.heard(), [{ topic: "data", pluginId: PLUGIN, owner: "person" }]);

    const refused = await save("Ana", write("team", 1, { expectedRevision: 7 }));
    assert.equal(refused.result.result.written, false);
    await settled();
    assert.deepEqual(ana.heard(), []);

    const team = { topic: "data", pluginId: PLUGIN, owner: "team" };
    await save("Ana", write("team", 1));
    await cara.next(({ type, seq }) => type === "event" && seq === 1);
    await save("Ana", { steps: [["shared.write", { key: "board", value: 1, expectedRevision: null }]] });
    await cara.next(({ type, seq }) => type === "event" && seq === 2);
    assert.deepEqual(cara.heard(), [team, team]);
    await setPersonalPluginEnabled(controller, people.Cara, { [PLUGIN]: false });
    await save("Ana", write("team", 2));
    await ana.next(({ type, seq }) => type === "event" && seq === 3);
    assert.equal(cara.heard().length, 2, "someone who switched the plugin off");
  });

  test("a write asks nothing about people it cannot concern, and stores nothing for anybody", async () => {
    const { accounts, configuration } = controller.extensions;
    const idOf = (name) => accounts.people().find(({ user }) => user.name === name).user.userId;
    const asked = new Set();
    const { get, isEnabledFor } = configuration;
    configuration.get = (user, ...rest) => (asked.add(user.userId), get(user, ...rest));
    configuration.isEnabledFor = (userId) => (asked.add(userId), isEnabledFor(userId));
    try {
      const [ben, dan] = [await open("Ben"), await open("Dan")];
      await open("Cara");
      asked.clear();
      await save("Ben", write("person", 2));
      assert.ok(await ben.next(({ type }) => type === "event"));
      assert.deepEqual([...asked], [idOf("Ben")]);

      const stored = () => readFileSync(join(controller.state, "controller", "configuration.json"), "utf8");
      const before = stored();
      await asAgent(write("thread", ["for two"]));
      assert.ok(await ben.next(({ type, seq }) => type === "event" && seq === 2));
      assert.equal(asked.has(idOf("Cara")) || asked.has(idOf("Dan")), false, "people who cannot open the thread");
      await save("Ben", write("team", 3));
      assert.ok(await ben.next(({ type, seq }) => type === "event" && seq === 3));
      assert.deepEqual(dan.heard(), [], "someone who never turned the plugin on");
      assert.ok(stored() === before, "asking whether the plugin is on changed what is stored");
    } finally {
      Object.assign(configuration, { get, isEnabledFor });
    }
  });

  test("the topic belongs to API 1.6", async () => {
    const socket = await openEvents(controller);
    windows.push(socket);
    socket.send({ type: "hello", apiVersion: "1.5", session: people.Ana });
    await socket.next(({ type }) => type === "welcome");
    socket.send({ type: "subscribe", subscriptionId: "data", topic: "data" });
    assert.equal((await socket.next(({ type }) => type === "subscription_ended")).error.message, "The `data` topic needs API 1.6.");
  });

  test("a hundred windows that hear of a write and read again take two workers at most", async () => {
    const before = runs().length;
    const names = Array.from({ length: 100 }, (_, index) => (index % 2 ? "Ana" : "Ben"));
    const open100 = await Promise.all(names.map(open));
    assert.equal(runs().length, before, "listening starts no worker");
    await asAgent(write("thread", ["for all"]));
    const answers = await Promise.all(open100.map(async (window, index) => {
      assert.ok(await window.next(({ type }) => type === "event"));
      return call(names[index], "list", {}, { thread: THREAD });
    }));
    for (const { result } of answers) assert.deepEqual(result.result.value, ["for all"]);
    assert.equal(new Set(answers.map(({ callId }) => callId)).size, 100, "each caller gets their own call's answer");
    const [wrote, ...reads] = runs().slice(before);
    assert.equal(wrote, "save");
    assert.ok(reads.length <= 2, reads.join());
  });

  test("a shared read never answers with what was there before its caller asked", async () => {
    const first = call("Ana", "list", {}, { thread: THREAD });
    await waitFor(() => runs().at(-1) === "list");
    await asAgent(write("thread", ["later"]));
    const late = await call("Ben", "list", {}, { thread: THREAD });
    assert.deepEqual(late.result.result.value, ["later"]);
    await first;
  });

  test("a caller with little time ends its own call alone", async () => {
    const options = { thread: THREAD };
    const [ana, ben] = await Promise.all([call("Ana", "list", {}, { ...options, deadlineMs: 5 }), call("Ben", "list", {}, { ...options, deadlineMs: 10_000 })]);
    assert.equal(ana.error.code, "timeout");
    assert.deepEqual(ben.result?.result.value, ["later"], JSON.stringify(ben));
  });

  test("a shared read only reads what Kiroshi keeps for the thread and the team", async () => {
    const look = async (operation, input) => (await call("Ben", "look", { steps: [[operation, input]] }, { thread: THREAD })).result;
    for (const [operation, input] of [
      ["state.write", { owner: "team", key: "looked", value: true }],
      ["shared.write", { key: "looked", value: true, expectedRevision: null }],
      ["shared.delete", { key: "board", expectedRevision: 1 }],
      ["setup.changed", {}],
      ["account.read", {}],
      ["thread.command", { command: "send" }],
      ["connection.call", { connection: "issues", action: "list" }],
      ["plugin.invoke", { operation: `${PLUGIN}/v1/save`, target: { kind: "controller" }, input: write("team", "looked") }],
      ["state.read", { owner: "person", key: "links" }],
    ]) {
      const answer = await look(operation, input);
      assert.ok(answer, `${operation} ended the call`);
      const { error } = answer;
      assert.deepEqual(error, { code: "denied", reason: "grant_missing", message: `\`${PLUGIN}/v1/look\` is a shared read, so it cannot use \`${operation}\`${operation === "state.read" ? " for a person" : ""}.` }, operation);
    }
    assert.equal((await look("state.read", { owner: "team", key: "looked" })).result.exists, false);
    assert.equal((await look("shared.read", { key: "looked" })).result.entry, null);
    assert.equal((await look("shared.read", { key: "board" })).result.entry.value, 1);
  });

  test("a shared read checks each caller, and ends for one caller alone", async () => {
    assert.equal((await call("Cara", "list", {}, { thread: THREAD })).error.reason, "plugin_disabled");
    const [ana, ben] = [call("Ana", "list", {}, { thread: THREAD }), call("Ben", "list", {}, { thread: THREAD })];
    await waitFor(() => controller.extensions.controllerWorkerHost.activeCount() > 0);
    const cancelled = await controller.v1(`calls/call-${calls - 1}/cancel`, { method: "POST", session: people.Ana });
    assert.equal(cancelled.body.outcome, "cancelled");
    assert.equal((await ana).error.code, "cancelled");
    assert.deepEqual((await ben).result.result.value, ["later"]);
  });
});
