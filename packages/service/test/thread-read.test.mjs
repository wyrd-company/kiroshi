// `thread.read` with `only: "thread"` answers for a thread whose messages exceed a worker's message, for a
// person and without one, wherever the plugin runs and whoever reads the thread.
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import { add, PLUGIN, requestFor, SERVERS, stage, world, writePlugin } from "./support/adding.mjs";
import { enrollAndApproveAgent, waitFor } from "./support/policy-helpers.mjs";

const READ = `${PLUGIN}/v1/read`;
const LONG = {
  thread: { id: "long", title: "A long one", lineage: { parentThreadId: "parent", relationshipToParent: "fork", rootThreadId: "parent" } },
  runs: [{ id: "run-1" }],
  messages: Array.from({ length: 600 }, (_, index) => ({ id: `message-${index}`, text: "x".repeat(1_000) })),
  turnItems: [],
};
const THREAD = { environmentId: "env-a", threadId: "long" };

/** A plugin that returns what `thread.read` answered for its input, on the Controller and beside a server. */
async function reading(t, { protocolVersion, ownSession = true } = {}) {
  const here = await world(t);
  here.servers.addThread(SERVERS.a, "long", LONG);
  if (ownSession) {
    here.servers.connector.localSession = async () => ({
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      environmentId: async () => "env-a",
      async *watchThreads(signal) { yield { ready: true }; await once(signal, "abort"); },
      toolEntry: async () => null,
      async setToolEntry() {},
      async close() {},
      readThread: async () => LONG,
    });
  }
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent } = await enrollAndApproveAgent({ scratch: here.scratch, controller, ownerSession: owner, serverUrl: SERVERS.a, connector: here.servers.connector, name: "server-a", agentRuntimeOptions: { ...(protocolVersion && { protocolVersion }) } });
  here.running.add(agent);
  assert.equal((await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", {
    manifest: { access: undefined, uses: ["thread.read"] },
    backend: { backendContract: "1.6", operations: [{ name: READ, input: { type: "object" }, result: { type: "object" }, access: [], thread: "required" }] },
    code: `export const invoke = ({ input }) => [1, { operation: "thread.read", input }];\nexport const resume = (outcome) => [0, outcome];`,
  }) });
  const added = await add(controller, owner, requestFor(staged, "add-links", protocolVersion ? [{ kind: "controller" }] : "everywhere", "on"));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  await waitFor(async () => (await controller.v1("assignment", { session: owner })).body.targets.filter(({ plugins }) => plugins.length).every(({ plugins }) => plugins.every(({ status }) => status === "active")), { label: "the plugin on each target", timeoutMs: 15_000 });
  let calls = 0;
  const asPerson = async (target, input) => (await controller.v1("calls", { method: "POST", session: owner, body: { callId: `call-${(calls += 1)}`, operation: READ, target, thread: THREAD, input } })).body;
  const asAgent = (target, input) => controller.extensions.dispatcher.invokeForThread({ origin: "agent", thread: THREAD, operation: READ, target, input });
  return { controller, asPerson, asAgent };
}

const PLACES = { "on the Controller": { kind: "controller" }, "beside the server": { kind: "server", environmentId: "env-a" } };
const SHORT = { result: { thread: LONG.thread } };

test("a long thread is read without its messages, for a person and without one, on both targets", async (t) => {
  const { controller, asPerson, asAgent } = await reading(t);
  await waitFor(() => controller.extensions.agents.getControllerModel(null).agents.some(({ connected }) => connected));
  for (const [place, target] of Object.entries(PLACES)) {
    assert.deepEqual((await asPerson(target, { only: "thread" })).result, SHORT, `a person ${place}`);
    const alone = await asAgent(target, { only: "thread" });
    assert.deepEqual(alone.result?.result, SHORT, `without a person ${place}: ${JSON.stringify(alone.error)}`);
    assert.equal((await asPerson(target, {})).error.code, "invalid_reply", `all of it ${place}`);
    assert.equal((await asPerson(target, { only: "messages" })).result.error.reason, "malformed_request");
  }
  const sent = controller.extensions.agents.transcripts().flatMap(({ frames }) => frames.map(({ message }) => message));
  const reduced = sent.filter(({ type, outcome }) => (type === "thread_outcome" || type === "host_outcome") && JSON.stringify(outcome).length < 1_000);
  assert.equal(reduced.length, 4, "the Agent takes the messages away before it answers");
});

test("the Controller takes the messages away when an earlier Agent sends all of them", async (t) => {
  const { controller, asPerson } = await reading(t, { protocolVersion: "1.5", ownSession: false });
  assert.deepEqual((await asPerson(PLACES["on the Controller"], { only: "thread" })).result, SHORT);
  const sent = controller.extensions.agents.transcripts().flatMap(({ frames }) => frames.map(({ message }) => message));
  assert.equal(sent.some((message) => message.type === "thread_perform" && "only" in message), false);
});
