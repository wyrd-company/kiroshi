// T3 Code gives its servers and threads the IDs it likes, and Kiroshi passes each one on as it is. Here
// a thread that an agent delegated, a fork, and one of a form nobody has used go the whole way: from the
// window through the Controller to the Agent's plugin and back, as an event, and to a trigger.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { AGENT_PROTOCOL_VERSION, API_VERSION, API_VERSION_HEADER, checkTranscript, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { APP, openEvents, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { loadFrontendRuntime, memoryStorage } from "./support/frontend-runtime.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, setPersonalPluginEnabled, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const PLUGIN = "example.keeper";
const COMMAND = "mcp:ccaf6865-ec91-4a1a-9b87-5e74071d4e97";
const UNUSED_FORM = " 途中/🧵?group=a,b#one%2F%ZZ/../__proto__ ";
const THREADS = {
  "a delegated thread": `thread:delegated-task:${encodeURIComponent(`command:${COMMAND}:delegate-task:bookmarks`)}`,
  "a fork": `${COMMAND}:fork`,
  "a thread of a form nobody has used": UNUSED_FORM,
  "a thread with a slash, a percent sign and a comma": "a/b%2F,c",
  "a thread named like a member that every object inherits": "__proto__",
  "a thread with the longest ID": "🧵".repeat(4096),
};

/** A plugin that keeps what it is given for its thread, and says which thread that is. */
function keeper(scratch) {
  const operation = (name, thread) => ({ name: `${PLUGIN}/v1/${name}`, input: { type: "object" }, result: { type: "object" }, access: [], thread });
  return writePluginPackage(join(scratch, "keeper"), {
    name: "@example/keeper", version: "1.0.0", type: "module",
    kiroshi: {
      pluginId: PLUGIN, hostApi: "^1.0.0", uses: ["state.read", "state.write", "thread.read", "plugin.invoke"],
      backend: {
        runtime: "javascript", module: "backend.mjs", backendContract: "1.6",
        operations: [operation("run", "required"), operation("created", "required"), operation("tidy", "none")],
        triggers: [{ name: "created", event: "thread.created", operation: `${PLUGIN}/v1/created`, target: "thread-server" }],
        jobs: [{ name: "tidy", operation: `${PLUGIN}/v1/tidy`, scope: "shared", target: "server", schedule: { intervalMs: 60_000 } }],
      },
    },
  }, {
    "backend.mjs": `
let about;
export const invoke = ({ operation, input, target, thread }) => {
  about = { target, thread };
  if (operation.endsWith("/tidy")) return [0, { target }];
  return [1, operation.endsWith("/created") ? { operation: "state.write", input: { owner: "thread", key: "created", value: input.thread } } : input];
};
export const resume = (outcome) => [0, { ...about, outcome }];
`,
  });
}

/** `environmentId` is the ID of the T3 Code server, and `threads` are the IDs of threads there. */
function theWholeWay(name, environmentId, serverUrl, threads) {
  describe(name, () => {
    const scratch = mkdtempSync(join(tmpdir(), "kiroshi-opaque-"));
    const servers = createFakeServers();
    const server = { kind: "server", environmentId };
    const path = `pairings/${encodeURIComponent(environmentId)}`;
    let provider;
    let controller;
    let agent;
    let session;
    let activation;
    const run = (threadId, step, target = server) => activation.callOperation(PLUGIN, `${PLUGIN}/v1/run`, { target, thread: { environmentId, threadId }, input: step });
    const read = (key) => ({ operation: "state.read", input: { owner: "thread", key } });

    before(async () => {
      servers.add(serverUrl, environmentId);
      provider = await startOidcProvider();
      controller = await startController({ scratch, provider, connector: servers.connector, jobOptions: { tickIntervalMs: 0 } });
      provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
      session = (await signIn(controller, provider)).done.body.session;
      agent = await enrollAndApproveAgent({ scratch, controller, ownerSession: session, serverUrl, connector: servers.connector, name: "studio" });
      const paired = await controller.api("pairings", { method: "POST", session, body: { link: servers.link(serverUrl), environmentId } });
      assert.equal(paired.status, 201, JSON.stringify(paired.body));
      assert.equal(paired.body.environmentId, environmentId);
      await installLocalPlugin(controller, session, keeper(scratch));
      await applyOwnerChange(controller, session, { kind: "policy.put", policy: "keeper", plugins: [PLUGIN] });
      for (const selector of [{ kind: "controller" }, { kind: "agent", agentId: agent.agentId }]) await applyOwnerChange(controller, session, { kind: "binding.create", policy: "keeper", selector });
      await setPersonalPluginEnabled(controller, session, { [PLUGIN]: true });
      await waitFor(async () => (await controller.v1("assignment", { session })).body.targets.every(({ plugins }) => plugins.some(({ status }) => status === "active")), { label: "the plugin on both targets" });

      const { createLiveActivation, kiroshiMemoryKey } = await loadFrontendRuntime(scratch);
      const watch = await openWatch(controller.origin);
      const asset = await fetchAsset(controller.origin, "/kiroshi-config.json", watch.identity);
      watch.stream.destroy();
      const storage = memoryStorage();
      storage.setItem(kiroshiMemoryKey(controller.origin), JSON.stringify({ session }));
      activation = createLiveActivation({
        storage,
        async fetch(url, init) {
          if (url === "/kiroshi-config.json") return new Response(asset.body, { status: asset.status, headers: { "Content-Type": asset.type } });
          return fetch(url, { ...init, headers: { Origin: APP, ...init?.headers } });
        },
      });
      await activation.start();
      assert.equal(activation.getState().status, "signed-in");
    });

    after(async () => {
      activation?.close();
      await agent?.agent.stop();
      await controller?.stop();
      await provider?.close();
      rmSync(scratch, { recursive: true, force: true });
    });

    test("the pairing is found by the server's ID in an address", async () => {
      const { status, body } = await controller.api(path, { session });
      assert.deepEqual([status, body.environmentId, body.state], [200, environmentId, "confirmed"]);
      assert.equal((await controller.api("pairings/%E0%A4%A", { session })).status, 400, "what no address can hold");
    });

    for (const [who, threadId] of Object.entries(threads)) {
      test(`${who}: a call reaches the plugin on both targets, and its data is that thread's alone`, async () => {
        for (const target of [server, { kind: "controller" }]) {
          const { result } = await run(threadId, { operation: "state.write", input: { owner: "thread", key: "kept", value: who } }, target);
          assert.deepEqual(result.thread, { environmentId, threadId });
          assert.equal(result.target.environmentId, target.environmentId);
          assert.equal(result.outcome.result.written, true, JSON.stringify(result.outcome));
        }
        assert.equal((await run(threadId, read("kept"))).result.outcome.result.value, who);
        assert.equal((await run(`${threadId.slice(0, 20)}x`, read("kept"))).result.outcome.result.exists, false);
        const seen = (await run(threadId, { operation: "thread.read", input: {} })).result.outcome.result;
        assert.deepEqual([seen.environmentId, seen.threadId], [environmentId, threadId], "the server is asked for this thread");
        const nested = (await run(threadId, { operation: "plugin.invoke", input: { operation: `${PLUGIN}/v1/run`, target: server, input: read("kept") } })).result.outcome.result;
        assert.deepEqual([nested.thread, nested.outcome.result.value], [{ environmentId, threadId }, who]);
        const itsOwn = await controller.extensions.dispatcher.invokeForThread({ origin: "agent", thread: { environmentId, threadId }, operation: `${PLUGIN}/v1/run`, input: read("kept") });
        assert.equal(itsOwn.result.result.outcome.result.value, who, "an agent in the thread");
      });

      test(`${who}: its events arrive with the same ID, and its trigger runs once`, async (t) => {
        const events = await openEvents(controller);
        t.after(() => events.socket.close());
        events.send({ type: "hello", apiVersion: API_VERSION, session });
        await events.next(({ type }) => type === "welcome");
        events.send({ type: "subscribe", subscriptionId: "one", topic: "thread", environmentId, threadId });
        assert.ok(await events.next(({ type }) => type === "subscribed"), JSON.stringify(events.messages));
        servers.emit(serverUrl, { threadId, kind: "thread.created", data: {} });
        const { event, seq } = await events.next(({ type }) => type === "event");
        assert.deepEqual([event.environmentId, event.threadId, event.kind, seq], [environmentId, threadId, "thread.created", 1]);
        await waitFor(() => controller.events.some((entry) => entry.trigger === "created" && entry.threadId === threadId), { label: "the trigger" });
        const { result } = (await run(threadId, read("created"))).result.outcome;
        assert.deepEqual([result.value, result.revision], [{ environmentId, threadId }, 1]);
      });
    }

    test("a job on the server runs there", async () => {
      const at = Date.now() + 1_000;
      const { status, body } = await controller.api("jobs", { method: "POST", session, body: { pluginId: PLUGIN, job: "tidy", environmentId, startAt: at } });
      assert.deepEqual([status, body.environmentId], [201, environmentId]);
      await controller.extensions.jobs.tick(at);
      const history = (await controller.v1(`jobs/${encodeURIComponent(body.instanceId)}/records`, { session })).body;
      assert.ok(isApiValue("JobHistory", history));
      assert.deepEqual(history.records.map(({ targetKey, state }) => [targetKey, state]), [[environmentId, "completed"]]);
      const sent = controller.extensions.agents.transcripts().flatMap(({ frames }) => frames.map(({ message }) => message)).findLast(({ type }) => type === "dispatch");
      assert.deepEqual([sent.recordId, sent.environmentId], [history.records[0].recordId, environmentId]);
    });

    test("the messages to the Agent keep to their protocol, and the state file has the threads apart", () => {
      for (const { frames } of controller.extensions.agents.transcripts()) assert.deepEqual(checkTranscript(frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }), []);
      const { threads: kept } = JSON.parse(readFileSync(join(controller.state, "controller", "plugin-state.json"), "utf8"));
      assert.deepEqual(Object.keys(kept), [environmentId]);
      assert.deepEqual(Object.keys(kept[environmentId]).sort(), Object.values(threads).sort());
    });

    test("the pairing ends by the server's ID in an address", async () => {
      assert.equal((await controller.api(path, { method: "DELETE", session })).status, 200);
      assert.deepEqual((await controller.api("pairings", { session })).body.pairings, []);
    });
  });
}

theWholeWay("a server whose ID has a form nobody has used", UNUSED_FORM, "http://127.0.0.1:45961", THREADS);
theWholeWay("a server that is called controller", "controller", "http://127.0.0.1:45962", { "a fork": THREADS["a fork"] });

test("a pairing is checked and ended whatever its server is called", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-opaque-pairings-"));
  const servers = createFakeServers();
  const provider = await startOidcProvider();
  const controller = await startController({ scratch, provider, connector: servers.connector });
  t.after(async () => {
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
  const session = (await signIn(controller, provider)).done.body.session;
  const post = (path, body) => controller.api(path, { method: "POST", session, body });
  const names = [...Object.values(THREADS), ".", "..", "%2E", "status", "end"];
  for (const [index, environmentId] of names.entries()) {
    const url = `http://127.0.0.1:${46_100 + index}`;
    servers.add(url, environmentId);
    assert.equal((await post("pairings", { link: servers.link(url), environmentId })).status, 201, environmentId.slice(0, 40));
  }
  for (const [index, environmentId] of names.entries()) {
    const checked = await post("pairings/status", { environmentId });
    assert.deepEqual([checked.status, checked.body.environmentId, checked.body.state], [200, environmentId, "confirmed"]);
    const ended = await post("pairings/end", { environmentId });
    assert.deepEqual([ended.status, ended.body.session.environmentId], [200, environmentId]);
    assert.equal((await controller.api("pairings", { session })).body.pairings.length, names.length - index - 1, "this one and no other");
  }
  assert.equal((await post("pairings/end", {})).status, 400);
});

test("the session that an ended pairing leaves at its server is named by its own ID, to whoever speaks a version that can", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-opaque-sessions-"));
  const servers = createFakeServers();
  const url = "http://127.0.0.1:45963";
  servers.add(url, "env-a", { sessionIds: ["session-1", UNUSED_FORM] });
  const provider = await startOidcProvider();
  const controller = await startController({ scratch, provider, connector: servers.connector });
  let agent;
  t.after(async () => {
    await agent?.agent.stop();
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
  const session = (await signIn(controller, provider)).done.body.session;
  agent = await enrollAndApproveAgent({ scratch, controller, ownerSession: session, serverUrl: url, connector: servers.connector, name: "studio" });
  for (const sessionId of ["session-1", UNUSED_FORM]) {
    assert.equal((await controller.api("pairings", { method: "POST", session, body: { link: servers.link(url), environmentId: "env-a" } })).status, 201);
    const ended = await controller.api("pairings/env-a", { method: "DELETE", session });
    assert.deepEqual([ended.status, ended.body.session.sessionId, ended.body.session.state], [200, sessionId, "deleted"], "the Agent ended this one");
  }

  const as = (version) => ({ session, headers: { [API_VERSION_HEADER]: version } });
  const listed = async (version) => {
    const { body } = await controller.v1("sessions", as(version));
    assert.ok(isApiValue("SessionList", body, version), version);
    return body.sessions.map(({ sessionId }) => sessionId).sort();
  };
  const mark = (version, sessionId) => controller.v1("sessions/mark-revoked", { method: "POST", ...as(version), body: { environmentId: "env-a", sessionId } });
  for (const version of ["1.0", "1.5"]) {
    assert.deepEqual(await listed(version), ["session-1"], version);
    const refused = await mark(version, UNUSED_FORM);
    assert.deepEqual([refused.status, refused.body.error.reason], [400, "malformed_request"], version);
  }
  assert.deepEqual(await listed("1.6"), [UNUSED_FORM, "session-1"].sort());
  const marked = await mark("1.6", UNUSED_FORM);
  assert.deepEqual([marked.status, marked.body.sessionId, marked.body.state], [200, UNUSED_FORM, "marked_revoked"]);
  assert.equal((await mark("1.5", "session-1")).status, 200);
  assert.deepEqual(await listed("1.6"), []);
});
