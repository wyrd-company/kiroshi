// The independent client against a fake Controller that decides with the contract's reference
// rules, over real HTTP and WebSocket connections. Every value either side sends is checked
// against the published schemas.
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";

import { WebSocket } from "ws";

import { createClient, KiroshiError } from "../src/index.ts";
import type { ClientOptions, Event, KiroshiClient } from "../src/index.ts";
import { startFakeController } from "./support/fake-controller.ts";
import type { FakeController } from "./support/fake-controller.ts";
import { bound, withAgent } from "@wyrd-company/kiroshi-service-contract/conformance";

let fake: FakeController;
const clients: KiroshiClient[] = [];

function client(session: string, overrides: Partial<ClientOptions> = {}): KiroshiClient {
  let next = 0;
  const made = createClient({
    apiUrl: fake.apiUrl,
    eventsUrl: fake.eventsUrl,
    session: () => session,
    id: () => `${session}-${++next}`,
    webSocket: (url) => new WebSocket(url) as never,
    ...overrides,
  });
  clients.push(made);
  return made;
}

/** Waits until a condition holds, for at most two seconds. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited >= 2000) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function rejection(promise: Promise<unknown>): Promise<KiroshiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof KiroshiError, `expected a KiroshiError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the request to fail");
}

const thread = { environmentId: "env-a", threadId: "thread-1" } as const;

describe("the client", () => {
  before(async () => {
    fake = await startFakeController();
  });
  afterEach(() => {
    fake.state = bound;
    for (const made of clients.splice(0)) made.close();
    assert.deepEqual(fake.violations.splice(0), [], "every value either side sent conforms to the published schemas");
  });
  after(async () => {
    await fake.close();
  });

  it("calls an operation by its published name on the target it names", async () => {
    const result = await client("session-ana").call<{ files: number }>("example.probe/v1/inspect", { target: { kind: "server", environmentId: "env-a" }, input: {}, thread });
    assert.deepEqual(result.target, { kind: "agent", agentId: "agent-a", environmentId: "env-a" });
    assert.equal(result.result.files, 3);
    const notes = await client("session-ana").call<{ summary: string }>("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "release" } });
    assert.deepEqual([notes.target, notes.result.summary], [{ kind: "controller" }, "Notes on release."]);
  });

  it("calls a thread tool with a thread session, whose target comes from the session", async () => {
    const result = await client("session-thread").call("example.probe/v1/inspect", { target: { kind: "thread-server" }, input: {} });
    assert.deepEqual(result.target, { kind: "agent", agentId: "agent-a", environmentId: "env-a" });
  });

  it("reports a denied call with its reason, before anything is dispatched", async () => {
    const error = await rejection(client("session-ben").call("example.probe/v1/inspect", { target: { kind: "server", environmentId: "env-a" }, input: {} }));
    assert.deepEqual([error.status, error.code, error.reason], [403, "denied", "no_pairing"]);
  });

  it("reports an unavailable target and never runs the call elsewhere", async () => {
    fake.state = withAgent(bound, "agent-b", { connected: false, reconciled: false });
    const error = await rejection(client("session-ben").call("example.probe/v1/inspect", { target: { kind: "server", environmentId: "env-b" }, input: {}, thread: { environmentId: "env-b", threadId: "thread-9" } }));
    assert.deepEqual([error.status, error.code, error.reason], [503, "unavailable", "agent_disconnected"]);
    assert.deepEqual("target" in error.error ? error.error.target : undefined, { kind: "server", environmentId: "env-b" });
  });

  it("reports invalid input, an unknown operation and another major version", async () => {
    const ana = client("session-ana");
    const invalid = await rejection(ana.call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: 7 } }));
    assert.deepEqual([invalid.code, invalid.reason], ["invalid_input", "input_schema"]);
    assert.equal((await rejection(ana.call("example.notes/v1/forget", { target: { kind: "controller" }, input: {} }))).code, "unknown_operation");
    const version = await rejection(ana.call("example.notes/v2/summarize", { target: { kind: "controller" }, input: {} }));
    assert.deepEqual([version.code, version.reason, "supported" in version.error && version.error.supported], ["unsupported_version", "operation", ["example.notes/v1/summarize"]]);
  });

  it("reports an unknown session as unauthenticated", async () => {
    const error = await rejection(client("session-nobody").availability());
    assert.deepEqual([error.status, error.code, error.reason], [401, "unauthenticated", "invalid"]);
  });

  it("cancels a call when its signal aborts, and the call ends with the Controller's answer", async () => {
    const controller = new AbortController();
    const pending = client("session-ana").call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "slow" }, signal: controller.signal, callId: "call-slow" });
    await until(() => fake.held.has("call-slow"), "the Controller to hold the call");
    controller.abort();
    const error = await rejection(pending);
    assert.deepEqual([error.code, fake.cancelled.at(-1)], ["cancelled", "call-slow"]);
    assert.deepEqual(await client("session-ana").cancel("call-slow"), { callId: "call-slow", outcome: "unknown" });
  });

  it("reads where plugins are active for each caller, and what each may see", async () => {
    const ben = client("session-ben");
    const targets = (await ben.availability()).plugins.map((plugin) => [plugin.pluginId, plugin.targets.map((target) => (target.kind === "controller" ? "controller" : target.agentId))]);
    assert.deepEqual(targets, [["example.notes", ["controller"]], ["example.probe", ["agent-b"]]]);
    const seen = (await ben.assignment()).targets.map(({ target }) => (target.kind === "controller" ? "controller" : target.agentId));
    assert.deepEqual(seen, ["controller", "agent-b"]);
    const all = (await client("session-ana").assignment()).targets.map(({ target }) => (target.kind === "controller" ? "controller" : target.agentId));
    assert.deepEqual(all, ["controller", "agent-a", "agent-b"]);
    assert.deepEqual((await ben.operations()).operations.map((operation) => operation.name), ["example.notes/v1/summarize", "example.probe/v1/inspect"]);
    assert.equal((await ben.policies()).bindings.length, 3);
    assert.equal((await ben.agents()).agents.length, 2);
    assert.equal((await ben.sessions()).sessions[0]?.state, "deletion_unconfirmed");
  });

  it("makes an owner change through confirmation, and a user cannot", async () => {
    const ana = client("session-ana");
    const change = { kind: "policy.put", policy: "server-tools", plugins: ["example.probe", "example.notes"] } as const;
    const first = await ana.change({ change });
    assert.equal(first.outcome, "confirmation_required");
    assert.ok(first.outcome === "confirmation_required");
    const applied = await ana.change({ change, confirm: first.exposure });
    assert.deepEqual(applied, { outcome: "applied", revision: bound.revision + 1 });
    const refused = await rejection(ana.change({ change: { kind: "policy.delete", policy: "server-tools" } }));
    assert.deepEqual([refused.status, refused.code, refused.reason, "names" in refused.error && refused.error.names], [409, "refused", "policy_in_use", ["server-tools:tag:build", "server-tools:agent:agent-a"]]);
    const denied = await rejection(client("session-ben").change({ change }));
    assert.deepEqual([denied.code, denied.reason], ["denied", "not_owner"]);
  });

  it("receives only the events its own pairing observed, in sequence, until access ends", async () => {
    const received: [string, number, Event][] = [];
    const ben = client("session-ben").subscribe({ topic: "thread", environmentId: "env-b" }, { event: (event, seq) => received.push(["ben", seq, event]) });
    const ana = client("session-ana").subscribe({ topic: "thread", environmentId: "env-b" }, { event: (event, seq) => received.push(["ana", seq, event]) });
    await Promise.all([ben.ready, ana.ready]);
    const event = { topic: "thread", environmentId: "env-b", threadId: "thread-9", kind: "thread.updated", data: { turn: 1 } } as const;
    fake.emit("pair-ben-b", event);
    fake.emit("pair-ben-b", { ...event, data: { turn: 2 } });
    fake.emit("pair-ana-b", { ...event, data: { turn: 3 } });
    await until(() => received.length === 3, "three events");
    const turns = (who: string) => received.filter(([name]) => name === who).map(([, seq, value]) => [seq, (value as { data: { turn: number } }).data.turn]);
    assert.deepEqual(turns("ben"), [[1, 1], [2, 2]], "Ben receives his pairing's events, numbered from 1");
    assert.deepEqual(turns("ana"), [[1, 3]], "Ana receives only her own pairing's event");
    fake.lose({ kind: "pairing_ended", pairingId: "pair-ben-b" });
    const end = await ben.ended;
    assert.deepEqual(end.kind === "error" && [end.error.code, "reason" in end.error && end.error.reason], ["interrupted", "access_revoked"]);
    ana.unsubscribe();
    assert.deepEqual(await ana.ended, { kind: "unsubscribed" });
  });

  it("is refused a subscription to a server it has not paired", async () => {
    const subscription = client("session-ben").subscribe({ topic: "thread", environmentId: "env-a" }, { event: () => assert.fail("no event") });
    const end = await subscription.ended;
    assert.deepEqual(end.kind === "error" && [end.error.code, "reason" in end.error && end.error.reason], ["denied", "no_pairing"]);
    await assert.rejects(subscription.ready);
  });

  it("ends a subscription when an event is missing", async () => {
    const subscription = client("session-ben").subscribe({ topic: "thread", environmentId: "env-b" }, { event: () => {} });
    await subscription.ready;
    const event = { topic: "thread", environmentId: "env-b", threadId: "thread-9", kind: "thread.updated", data: {} } as const;
    fake.raw({ type: "event", subscriptionId: subscription.subscriptionId, seq: 1, event });
    fake.raw({ type: "event", subscriptionId: subscription.subscriptionId, seq: 3, event });
    assert.deepEqual(await subscription.ended, { kind: "gap", expected: 2, received: 3 });
  });
});

describe("the client against a Controller of another API version", () => {
  let other: FakeController;
  before(async () => {
    other = await startFakeController({ implements: "2.0" });
  });
  after(async () => {
    await other.close();
  });

  it("learns the incompatibility before anything is dispatched, on HTTP and on the event connection", async () => {
    const made = createClient({ apiUrl: other.apiUrl, eventsUrl: other.eventsUrl, session: () => "session-ana", webSocket: (url) => new WebSocket(url) as never });
    const error = await rejection(made.call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "x" } }));
    assert.deepEqual([error.code, error.reason, "supported" in error.error && error.error.supported], ["unsupported_version", "api", ["2.0"]]);
    const end = await made.subscribe({ topic: "availability" }, { event: () => {} }).ended;
    assert.deepEqual(end.kind === "error" && [end.error.code, "reason" in end.error && end.error.reason], ["unsupported_version", "api"]);
    made.close();
    assert.deepEqual(other.violations, []);
  });
});
