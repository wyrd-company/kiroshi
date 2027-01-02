import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, on, once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { startAgent } from "../src/agent/runtime.mjs";
import { discoverTools } from "../src/agent/tool-server.mjs";
import { openEvents } from "./support/extensions.mjs";
import { AGENT_PROTOCOL_VERSION, checkTranscript, isApiValue } from "@wyrd-company/kiroshi-service-contract";
import { add, OPERATION, PLUGIN, SERVERS, requestFor, stage, update, updateFor, world, writePlugin } from "./support/adding.mjs";
import { applyOwnerChange, enrollAndApproveAgent, waitFor } from "./support/policy-helpers.mjs";

async function command(t, { command, args }, threadId) {
  const proc = spawn(command, args, { env: { T3CODE_THREAD_ID: threadId }, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => proc.kill());
  const messages = [];
  createInterface({ input: proc.stdout }).on("line", (line) => messages.push(JSON.parse(line)));
  let id = 0;
  const send = (body) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
  const rpc = async (method, params) => {
    const key = ++id;
    send({ id: key, method, params });
    return (await waitFor(() => messages.find((reply) => reply.id === key), { label: method, timeoutMs: 15_000 })).result;
  };
  await rpc("initialize", { protocolVersion: "2025-03-26" });
  send({ method: "notifications/initialized" });
  return { messages, send, list: async () => (await rpc("tools/list")).tools, call: (name, args) => rpc("tools/call", { name, arguments: args }) };
}

test("the Agent maintains one command, updates an open thread and runs only its current exports", async (t) => {
  const here = await world(t);
  let entry;
  const writes = [];
  here.servers.connector.localSession = async () => ({
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    environmentId: async () => "env-a",
    async *watchThreads(signal) { yield { ready: true }; await once(signal, "abort"); },
    toolEntry: async () => entry,
    async setToolEntry(value) { writes.push(value); entry = value; },
    async close() {},
    readThread: async (threadId) => ({ id: threadId }),
  });
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent, config, agentId } = await here.agent(controller, owner, "a");
  const offer = async (version, name) => stage(controller, owner, {
    kind: "local",
    directory: writePlugin(here.scratch, version, {
      manifest: { access: undefined, places: undefined, uses: ["agent.tools", "thread.read", "state.write", "state.read"] },
      backend: { backendContract: "1.6", operations: [] },
      code: `
        export const tools = async ({ settings }) => [{
          name: "${name}", description: settings.label ?? "Save a link",
          inputSchema: { type: "object", required: ["url"], properties: { url: { type: "string" } } },
          async run({ url }, { thread, server, kiroshi, fail }) {
            if (url === "own words") fail("That link is saved already.");
            if (url === "wait") await new Promise(() => {});
            if (url === "throw") throw new Error("private detail");
            if (url === "invalid") return 1n;
            if (url === "nothing") {
              await kiroshi("state.write", { owner: "thread", key: "side-effect", value: true });
              return;
            }
            const read = await kiroshi("thread.read", {});
            await kiroshi("state.write", { owner: "thread", key: "link", value: url });
            return { thread, read, server: server.environmentId, saved: await kiroshi("state.read", { owner: "thread", key: "link" }) };
          }
        }];`,
    }),
  });
  const added = await add(controller, owner, requestFor(await offer("1.0.0", "add"), "add-links", "everywhere", "off"));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  await waitFor(() => entry, { label: "Agent command", timeoutMs: 15_000 });
  const session = await command(t, entry.transport, "one");
  const outside = await command(t, entry.transport, "");
  assert.deepEqual(await outside.list(), []);
  const missing = JSON.parse((await outside.call("links_add", {})).content[0].text);
  assert.ok(isApiValue("ApiError", missing, "1.6"));
  assert.equal(missing.reason, "thread_context_missing");
  assert.deepEqual((await session.list()).map((tool) => tool.name), ["links_add"]);
  const reply = await session.call("links_add", { url: "here", threadId: "two", environmentId: "elsewhere" });
  assert.equal(reply.isError, undefined, JSON.stringify(reply));
  const value = JSON.parse(reply.content[0].text);
  assert.deepEqual(value.thread, { environmentId: "env-a", threadId: "one" });
  assert.equal(value.read.id, "one");
  assert.equal(value.saved.value, "here");
  const refused = async (args) => {
    const { isError, content } = await session.call("links_add", args);
    assert.equal(isError, true);
    return JSON.parse(content[0].text);
  };
  assert.deepEqual(await refused({}), { code: "invalid_input", reason: "input_schema", message: "Wrong arguments: `url` is missing." });
  assert.deepEqual(await refused({ url: 7 }), { code: "invalid_input", reason: "input_schema", message: 'Wrong arguments: `url` must match {"type":"string"}.' });
  assert.deepEqual(await refused({ url: "own words" }), { code: "example.links/failed", message: "That link is saved already." });
  const empty = await session.call("links_add", { url: "nothing" });
  assert.equal(empty.isError, undefined);
  assert.equal(empty.content[0].text, "null");
  const thrown = await session.call("links_add", { url: "throw" });
  assert.equal(thrown.isError, true);
  assert.deepEqual(JSON.parse(thrown.content[0].text), { code: "backend_failed", message: "The plugin failed while running the tool." });
  assert.equal(JSON.parse((await session.call("links_add", { url: "invalid" })).content[0].text).code, "invalid_reply");
  const framesOf = () => agent.transcripts().at(-1).frames;
  session.send({ id: "cancel", method: "tools/call", params: { name: "links_add", arguments: { url: "wait" } } });
  await waitFor(() => framesOf().some(({ message }) => message.type === "dispatch" && message.input.url === "wait"));
  session.send({ id: "cancel", method: "tools/call", params: { name: "links_missing", arguments: {} } });
  const duplicate = await waitFor(() => session.messages.find(({ id }) => id === "cancel"));
  const repeated = JSON.parse(duplicate.result.content[0].text);
  assert.ok(isApiValue("ApiError", repeated, "1.6"));
  assert.equal(repeated.reason, "malformed_request");
  session.send({ method: "notifications/cancelled", params: { requestId: "cancel" } });
  await waitFor(() => framesOf().some(({ message }) => message.type === "terminated"));
  const base = (await controller.api("configuration", { session: owner })).body.base.latest;
  const published = await controller.api("configuration/base", { method: "POST", session: owner, body: {
    expectedRevision: base.revision, summary: "Rename", layer: { id: "base", name: "Team", plugins: { [PLUGIN]: { enabled: false, settings: { label: "Team label" } } } },
  } });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  await waitFor(async () => (await session.list())[0]?.description === "Team label", { label: "updated settings" });
  const updated = await update(controller, owner, updateFor(await offer("1.1.0", "save"), "update-links"));
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  await waitFor(async () => (await session.list())[0]?.name === "links_save", { label: "new pin" });
  for (const name of ["links_add", "links_never_existed"]) {
    const result = await session.call(name, { url: "old" });
    assert.equal(result.isError, true);
    const error = JSON.parse(result.content[0].text);
    assert.ok(isApiValue("ApiError", error, "1.6"), JSON.stringify(error));
    assert.deepEqual(error, {
      code: "unavailable", reason: "not_assigned", target: { kind: "server", environmentId: "env-a" },
      message: "This tool is not available on this server.",
    });
  }
  assert.ok(session.messages.some((message) => message.method === "notifications/tools/list_changed"));
  assert.equal((await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [] })).status, 200);
  await waitFor(() => entry === null, { label: "entry removed" });
  assert.deepEqual(await session.list(), []);
  assert.equal((await session.call("links_save", { url: "stale" })).isError, true);
  const { frames } = agent.transcripts().at(-1);
  assert.deepEqual(checkTranscript(frames, { controllerVersions: [AGENT_PROTOCOL_VERSION], complete: true }), []);

  assert.equal((await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: "everywhere" })).status, 200);
  await waitFor(() => entry, { label: "entry restored" });
  const installed = entry;
  await here.stop(agent);
  assert.equal(entry, installed, "the entry survives a normal shutdown");
  const offline = await session.call("links_save", { url: "offline" });
  assert.equal(offline.isError, true);
  writes.length = 0;
  const restarted = await startAgent(config, { connector: here.servers.connector });
  here.running.add(restarted);
  await waitFor(async () => (await session.list())[0]?.name === "links_save", { label: "command reconnect", timeoutMs: 15_000 });
  assert.deepEqual(writes, [], "a restart makes no changes to the settings");
  const saved = await session.call("links_save", { url: "again" });
  assert.equal(JSON.parse(saved.content[0].text).saved.revision, 2, "the offline call was not replayed");
  assert.equal((await applyOwnerChange(controller, owner, { kind: "agent.revoke", agentId })).status, 200);
  await waitFor(() => entry === null, { label: "revocation removes the command" });
});

test("a network-only Agent keeps its pairing and plugin across an upgrade and reports the missing local session", async (t) => {
  const here = await world(t);
  const { connector } = here.servers;
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent, config } = await enrollAndApproveAgent({
    scratch: here.scratch, controller, ownerSession: owner, serverUrl: SERVERS.a, connector,
    agentRuntimeOptions: { protocolVersion: "1.5" },
  });
  here.running.add(agent);
  const paired = await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } });
  assert.equal(paired.status, 201, JSON.stringify(paired.body));
  const plugin = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") });
  assert.equal((await add(controller, owner, requestFor(plugin, "add-links"))).status, 201);
  const invoke = (callId) => controller.v1("calls", { method: "POST", session: owner, body: {
    callId, operation: OPERATION, target: { kind: "server", environmentId: "env-a" }, input: {},
  } });
  const record = async () => (await controller.v1("agents", { session: owner })).body.agents[0];
  await waitFor(async () => (await record()).acknowledged?.active.length);
  assert.equal((await invoke("before")).status, 200);
  await here.stop(agent);

  connector.localSession = async () => { throw new Error("No access to the T3 Code data directory"); };
  const upgraded = await startAgent(config, { connector, heartbeatMs: 500, recordTranscripts: true });
  here.running.add(upgraded);
  await waitFor(async () => {
    const current = await record();
    return current.ready && current.ownSession === false;
  }, { label: "confirmed through the existing pairing" });
  assert.equal((await invoke("after")).status, 200);
  assert.equal((await controller.v1("agents", { session: owner, headers: { "Kiroshi-Api-Version": "1.5" } })).body.agents[0].ownSession, undefined);
  assert.equal(upgraded.status().heldPairings.length, 1);
});

test("one trigger runs on an unpaired server and the Agent still reports just once after somebody pairs", async (t) => {
  const here = await world(t);
  const changes = new EventEmitter();
  here.servers.connector.localSession = async () => ({
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    environmentId: async () => "env-a",
    async *watchThreads(signal) {
      yield { ready: true };
      for await (const [event] of on(changes, "event", { signal })) yield event;
    },
    toolEntry: async () => undefined,
    async close() {},
  });
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent } = await here.agent(controller, owner, "a");
  const plugin = await stage(controller, owner, {
    kind: "local",
    directory: writePlugin(here.scratch, "1.0.0", {
      manifest: { access: undefined, uses: [] },
      backend: {
        backendContract: "1.6",
        operations: [{ name: OPERATION, input: { type: "object" }, result: { type: "object" }, access: [], thread: "required" }],
        triggers: [{ name: "created", event: "thread.created", operation: OPERATION, target: "thread-server" }],
      },
    }),
  });
  const added = await add(controller, owner, requestFor(plugin, "add-trigger"));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const frames = () => agent.transcripts().at(-1).frames.map(({ message }) => message);
  await waitFor(() => frames().some((m) => m.type === "assignment_ack" && m.active.length > 0));
  const created = (threadId) => ({ threadId, kind: "thread.created", data: {} });
  const runs = () => frames().filter((m) => m.type === "dispatch" && m.caller.origin === "trigger").map((m) => m.thread.threadId);
  changes.emit("event", created("first"));
  await waitFor(() => runs().length === 1);
  await controller.extensions.triggers.whenIdle();
  assert.deepEqual(runs(), ["first"]);

  const paired = await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } });
  assert.equal(paired.status, 201);
  const socket = await openEvents(controller);
  t.after(() => socket.socket.close());
  socket.send({ type: "hello", apiVersion: "1.6", session: owner });
  assert.ok(await socket.next((m) => m.type === "welcome"));
  socket.send({ type: "subscribe", subscriptionId: "threads", topic: "thread", environmentId: "env-a" });
  assert.ok(await socket.next((m) => m.type === "subscribed"));
  const second = created("second/with:opaque%id");
  here.servers.emit(SERVERS.a, second);
  changes.emit("event", second);
  assert.ok(await socket.next((m) => m.event?.threadId === second.threadId));
  await waitFor(() => runs().length === 2);
  await controller.extensions.triggers.whenIdle();
  assert.deepEqual(runs(), ["first", second.threadId]);
  assert.deepEqual(frames().filter((m) => m.type === "event").map((m) => [m.pairingId, m.event.threadId]), [[undefined, "first"], [undefined, second.threadId]]);
  assert.deepEqual(checkTranscript(agent.transcripts().at(-1).frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }), []);
});

test("a shared short name expands to each full plugin ID, and an overlong name is omitted", async () => {
  const active = ["wyrd.bookmarks", "other.bookmarks", "example.links", "example." + "x".repeat(61)].map((pluginId) => ({ pluginId, version: "1.0.0" }));
  const packages = { acquireBackend: () => ({ runtime: "javascript", manifest: { backend: { backendContract: "1.6" }, uses: ["agent.tools"] }, release() {} }) };
  const worker = { validateBackend: async () => ({ ok: true, details: { tools: [{ name: "add" }] } }) };
  const logged = [];
  const tools = await discoverTools(active.map((plugin) => ({ ...plugin, toolSettings: {} })), active, packages, worker, (event) => logged.push(event));
  assert.deepEqual([...tools.keys()], ["wyrd_bookmarks_add", "other_bookmarks_add", "links_add"]);
  assert.deepEqual(logged, ["agent-tool-name-too-long"]);
});

test("discoverTools holds each candidate's package directory during validation and releases it afterward", async () => {
  const active = [
    { pluginId: "example.ok", version: "1.0.0" },
    { pluginId: "example.throws", version: "1.0.0" },
    { pluginId: "example.notools", version: "1.0.0" },
  ];
  const holds = new Map();
  const acquired = [];
  const released = [];
  const packages = {
    resolveBackend() {
      throw new Error("discoverTools must acquire a package hold via acquireBackend, not resolveBackend");
    },
    acquireBackend(pluginId, version) {
      const key = `${pluginId}@${version}`;
      acquired.push(key);
      holds.set(key, (holds.get(key) ?? 0) + 1);
      const uses = pluginId === "example.notools" ? [] : ["agent.tools"];
      return {
        runtime: "javascript",
        packageDir: `/virtual/${pluginId}/${version}`,
        manifest: { backend: { backendContract: "1.6" }, uses },
        release() {
          released.push(key);
          const next = (holds.get(key) ?? 0) - 1;
          if (next > 0) holds.set(key, next);
          else holds.delete(key);
        },
      };
    },
  };
  const seenHeldDuringValidate = [];
  const worker = {
    async validateBackend({ pluginId }) {
      const key = `${pluginId}@1.0.0`;
      // Yield across an async boundary so releasing before awaiting validateBackend fails this check.
      await new Promise((resolve) => setImmediate(resolve));
      seenHeldDuringValidate.push([key, holds.get(key) ?? 0]);
      // Non-tool candidate must already have released its hold before validation runs.
      assert.equal(holds.get("example.notools@1.0.0") ?? 0, 0);
      if (pluginId === "example.throws") throw new Error("boom");
      return { ok: true, details: { tools: [{ name: "ping" }] } };
    },
  };
  const tools = await discoverTools(active.map((plugin) => ({ ...plugin, toolSettings: {} })), active, packages, worker, () => {});
  assert.deepEqual([...tools.keys()], ["ok_ping"]);
  assert.deepEqual(seenHeldDuringValidate.sort(), [["example.ok@1.0.0", 1], ["example.throws@1.0.0", 1]]);
  assert.equal(holds.size, 0, "every package hold is released after discovery finishes");
  assert.deepEqual(acquired.sort(), ["example.notools@1.0.0", "example.ok@1.0.0", "example.throws@1.0.0"]);
  assert.deepEqual(released.sort(), ["example.notools@1.0.0", "example.ok@1.0.0", "example.throws@1.0.0"]);
});

test("a plugin that never lists its tools cannot delay reconciliation or another plugin", async (t) => {
  const here = await world(t);
  let entry;
  here.servers.connector.localSession = async () => ({
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    environmentId: async () => "env-a",
    async *watchThreads(signal) { yield { ready: true }; await once(signal, "abort"); },
    toolEntry: async () => entry,
    async setToolEntry(value) { entry = value; },
    async close() {},
  });
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent, config } = await here.agent(controller, owner, "a");
  const install = async (pluginId, code) => {
    const directory = writePlugin(here.scratch, "1.0.0", {
      pluginId, manifest: { access: undefined, places: undefined, uses: ["agent.tools"] },
      backend: { backendContract: "1.6", operations: [] }, code,
    });
    const staged = await stage(controller, owner, { kind: "local", directory });
    const added = await add(controller, owner, requestFor(staged, pluginId, "everywhere", "off"));
    assert.equal(added.status, 201, JSON.stringify(added.body));
  };
  await install("example.hangs", "export const tools = async () => new Promise(() => {});");
  await install(PLUGIN, 'export const tools = [{ name: "go", description: "Go", inputSchema: { type: "object" }, run: () => "done" }];');
  await waitFor(() => entry, { label: "tools on assignment" });
  await here.stop(agent);
  const failed = [];
  const restarted = await startAgent(config, {
    connector: here.servers.connector,
    log(event, detail) { if (event === "agent-tool-list-failed") failed.push(detail); },
  });
  here.running.add(restarted);
  await waitFor(() => restarted.status().reconciled);
  const session = await command(t, entry.transport, "one");
  await waitFor(async () => (await session.list())[0]?.name === "links_go");
  assert.equal((await session.call("links_go", {})).content[0].text, "done");
  assert.deepEqual(failed, [], "the other tool worked before the hanging plugin timed out");
  await waitFor(() => failed.length, { label: "discovery timeout", timeoutMs: 8_000 });
  assert.deepEqual(failed, [{ pluginId: "example.hangs", version: "1.0.0", reason: "timeout" }]);
  assert.deepEqual((await session.list()).map(({ name }) => name), ["links_go"]);
});
