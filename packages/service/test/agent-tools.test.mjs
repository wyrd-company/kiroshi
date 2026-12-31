import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { checkTranscript } from "@wyrd-company/kiroshi-service-contract";
import { add, PLUGIN, requestFor, stage, update, updateFor, world, writePlugin } from "./support/adding.mjs";
import { applyOwnerChange, waitFor } from "./support/policy-helpers.mjs";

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
  here.servers.connector.localSession = async () => ({
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    environmentId: async () => "env-a",
    async *watchThreads(signal) { yield { ready: true }; await once(signal, "abort"); },
    toolEntry: async () => entry,
    async setToolEntry(value) { entry = value; },
    async close() {},
    readThread: async (threadId) => ({ id: threadId }),
  });
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent } = await here.agent(controller, owner, "a");
  const offer = async (version, name) => stage(controller, owner, {
    kind: "local",
    directory: writePlugin(here.scratch, version, {
      manifest: { access: undefined, places: undefined, uses: ["agent.tools", "thread.read", "state.write", "state.read"] },
      backend: { backendContract: "1.6", operations: [] },
      code: `
        export const tools = async ({ settings }) => [{
          name: "${name}", description: settings.label ?? "Save a link",
          inputSchema: { type: "object", required: ["url"], properties: { url: { type: "string" } } },
          async run({ url }, { thread, server, kiroshi }) {
            if (url === "wait") await new Promise(() => {});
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
  assert.deepEqual((await session.list()).map((tool) => tool.name), ["links_add"]);
  const reply = await session.call("links_add", { url: "here", threadId: "two", environmentId: "elsewhere" });
  assert.equal(reply.isError, undefined, JSON.stringify(reply));
  const value = JSON.parse(reply.content[0].text);
  assert.deepEqual(value.thread, { environmentId: "env-a", threadId: "one" });
  assert.equal(value.read.id, "one");
  assert.equal(value.saved.value, "here");
  assert.equal((await session.call("links_add", {})).isError, true);
  const framesOf = () => agent.transcripts().at(-1).frames;
  session.send({ id: "cancel", method: "tools/call", params: { name: "links_add", arguments: { url: "wait" } } });
  await waitFor(() => framesOf().some(({ message }) => message.type === "dispatch" && message.input.url === "wait"));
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
  assert.equal((await session.call("links_add", { url: "old" })).isError, true);
  assert.ok(session.messages.some((message) => message.method === "notifications/tools/list_changed"));
  assert.equal((await applyOwnerChange(controller, owner, { kind: "plugin.place", pluginId: PLUGIN, places: [] })).status, 200);
  await waitFor(() => entry === null, { label: "entry removed" });
  assert.deepEqual(await session.list(), []);
  assert.equal((await session.call("links_save", { url: "stale" })).isError, true);
  const { frames } = agent.transcripts().at(-1);
  assert.deepEqual(checkTranscript(frames, { controllerVersions: ["1.6"], complete: true }), []);
});
