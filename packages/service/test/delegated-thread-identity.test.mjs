import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AGENT_PROTOCOL_VERSION, API_VERSION, API_VERSION_HEADER } from "@wyrd-company/kiroshi-service-contract";

import { openEvents, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, setPersonalPluginEnabled, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const PLUGIN = "wyrd.git-identity";
const GET = PLUGIN + "/v1/get-thread-identity";
const BIND = PLUGIN + "/v1/bind-thread-identity";
const ENVIRONMENT = "env-a";
const SERVER = "http://127.0.0.1:45871";
const ORDINARY_ID = "mcp:ccaf6865-ec91-4a1a-9b87-5e74071d4e97";
const DELEGATED_ID = `thread:delegated-task:${encodeURIComponent(`command:mcp:${"a".repeat(36)}:delegate-task:${"b".repeat(36)}`)}`;
const IDENTITY = { name: "Example Author", defaultEmail: "author@example.test", hasSshKey: false };

// A stand-in for Git Identity 0.3.0. The Agent receives the same operation names, inputs and thread
// context as the widget uses. A file lets the next invocation read what the bind wrote.
function identityPlugin(scratch, records) {
  const operation = (name, properties) => ({
    name, thread: "required", access: [],
    input: { type: "object", properties, additionalProperties: false },
    result: { type: "object" },
  });
  return writePluginPackage(join(scratch, "plugin"), {
    name: "@example/git-identity", version: "0.3.0", type: "module",
    kiroshi: {
      pluginId: PLUGIN, hostApi: "^1.0.0", places: ["server"], access: { required: [] },
      backend: {
        runtime: "javascript", module: "backend.mjs", backendContract: "1.4",
        operations: [operation(GET, {}), operation(BIND, { replace: { type: "boolean" } })],
      },
    },
  }, {
    "backend.mjs": `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export function invoke({ operation, input, thread: { threadId } }) {
  const file = join(${JSON.stringify(records)}, encodeURIComponent(threadId) + ".json");
  if (operation === ${JSON.stringify(BIND)} && input.replace) {
    const identity = ${JSON.stringify(IDENTITY)};
    writeFileSync(file, JSON.stringify({ threadId, identity }));
    return [0, { status: "bound", threadId, identity }];
  }
  const identity = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).identity : null;
  return [0, { bound: identity !== null, threadId, identity, createTriggerAllowed: false }];
}
export function resume() { throw new Error("No host operations to resume."); }
`,
  });
}

test("the Git Identity widget reads and binds ordinary and delegated IDs on the paired Agent", () => exerciseIdentity(AGENT_PROTOCOL_VERSION));

test("protocol 1.4 keeps the paired Agent connection working when a delegated ID is encountered", () => exerciseIdentity("1.4"));

async function exerciseIdentity(protocolVersion) {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-delegated-identity-"));
  const records = join(scratch, "records");
  mkdirSync(records);
  const servers = createFakeServers();
  servers.add(SERVER, ENVIRONMENT);
  for (const threadId of [ORDINARY_ID, DELEGATED_ID]) servers.addThread(SERVER, threadId, { title: threadId });
  const provider = await startOidcProvider();
  let controller;
  let agent;
  const eventSockets = [];
  try {
    provider.setUser({ sub: "owner-1", name: "Example Author", email: IDENTITY.defaultEmail });
    controller = await startController({ scratch, provider, connector: servers.connector });
    const { session, user } = (await signIn(controller, provider)).done.body;
    ({ agent } = await enrollAndApproveAgent({ scratch, controller, ownerSession: session, serverUrl: SERVER, connector: servers.connector, agentRuntimeOptions: { protocolVersion } }));
    const agentId = agent.enrollment().agentId;
    const target = { kind: "server", environmentId: ENVIRONMENT };
    await installLocalPlugin(controller, session, identityPlugin(scratch, records));
    await applyOwnerChange(controller, session, { kind: "policy.put", policy: "identity", plugins: [PLUGIN] });
    await applyOwnerChange(controller, session, { kind: "binding.create", policy: "identity", selector: { kind: "agent", agentId } });
    await setPersonalPluginEnabled(controller, session, { [PLUGIN]: true });
    let callCount = 0;
    const call = (operation, threadId, input, apiVersion = API_VERSION) => controller.v1("calls", {
      method: "POST", session, headers: { [API_VERSION_HEADER]: apiVersion },
      body: { callId: `identity-${++callCount}`, operation, target, thread: { environmentId: ENVIRONMENT, threadId }, input },
    });
    const result = async (...args) => {
      const reply = await call(...args);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      return reply.body.result;
    };
    const denied = await call(BIND, DELEGATED_ID, { replace: true });
    assert.equal(denied.body.error?.reason, "no_pairing", JSON.stringify(denied.body));
    const paired = await controller.api("pairings", { method: "POST", session, body: { link: servers.link(SERVER), environmentId: ENVIRONMENT } });
    assert.equal(paired.status, 201, JSON.stringify(paired.body));

    await waitFor(async () => (await controller.v1("assignment", { session })).body.targets
      .some((entry) => entry.target.agentId === agentId && entry.plugins.some((plugin) => plugin.pluginId === PLUGIN && plugin.status === "active")),
    { label: "Git Identity active on the Agent" });

    const oldRequest = await call(GET, DELEGATED_ID, {}, "1.4");
    assert.equal(oldRequest.body.error?.reason, "malformed_request", JSON.stringify(oldRequest.body));
    const negotiated = controller.extensions.agents.transcripts()
      .find(({ agentId: connectedId }) => connectedId === agentId);
    assert.equal(negotiated.frames.find(({ message }) => message.type === "welcome")?.message.protocol, protocolVersion);

    if (protocolVersion === "1.4") {
      const incompatible = await call(GET, DELEGATED_ID, {});
      assert.deepEqual([incompatible.status, incompatible.body.error?.reason], [503, "incompatible"]);
      await assert.rejects(controller.extensions.agents.performThreadOp(agentId, {
        pairingId: controller.extensions.pairings.findForUser(user, ENVIRONMENT).pairingId, environmentId: ENVIRONMENT, operation: "thread.read", threadId: DELEGATED_ID,
      }), (error) => error.details?.reason === "incompatible");
    }

    for (const apiVersion of ["1.4", API_VERSION]) {
      const events = await openEvents(controller);
      eventSockets.push(events);
      events.send({ type: "hello", apiVersion, session });
      assert.ok(await events.next(({ type }) => type === "welcome"));
      events.send({ type: "subscribe", subscriptionId: "threads", topic: "thread", environmentId: ENVIRONMENT });
      assert.ok(await events.next(({ type }) => type === "subscribed"));
    }
    for (const threadId of [DELEGATED_ID, ORDINARY_ID]) servers.emit(SERVER, { threadId, kind: "thread.updated", data: {} });
    for (const [index, events] of eventSockets.entries()) {
      const ordinary = await events.next(({ event }) => event?.threadId === ORDINARY_ID);
      const supportsDelegated = index === 1 && protocolVersion === AGENT_PROTOCOL_VERSION;
      assert.ok(ordinary);
      assert.deepEqual(
        events.messages.filter(({ type }) => type === "event").map(({ event, seq }) => [event.threadId, seq]),
        supportsDelegated ? [[DELEGATED_ID, 1], [ORDINARY_ID, 2]] : [[ORDINARY_ID, 1]],
      );
    }

    const ids = protocolVersion === "1.4" ? [ORDINARY_ID] : [ORDINARY_ID, DELEGATED_ID];
    for (const threadId of ids) {
      assert.deepEqual(await result(GET, threadId, {}), { bound: false, threadId, identity: null, createTriggerAllowed: false });
      assert.deepEqual(await result(BIND, threadId, { replace: true }), { status: "bound", threadId, identity: IDENTITY });
      assert.deepEqual(await result(GET, threadId, {}), { bound: true, threadId, identity: IDENTITY, createTriggerAllowed: false });
      const file = join(records, encodeURIComponent(threadId) + ".json");
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { threadId, identity: IDENTITY });
    }
    assert.equal(readdirSync(records).length, ids.length);
  } finally {
    for (const { socket } of eventSockets) socket.close();
    await agent?.stop();
    await controller?.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}
