// The independent client against a fake Controller that decides with the contract's reference
// rules, over real HTTP and WebSocket connections. Every value either side sends is checked
// against the published schemas.
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";

import { WebSocket } from "ws";

import { createClient, KiroshiError } from "../src/index.ts";
import type { ClientOptions, Event, KiroshiClient } from "../src/index.ts";
import { START, startFakeController } from "./support/fake-controller.ts";
import type { FakeController } from "./support/fake-controller.ts";
import { API_VERSION } from "@wyrd-company/kiroshi-service-contract";
import { bound, withAgent } from "@wyrd-company/kiroshi-service-contract/conformance";

let fake: FakeController;
const clients: KiroshiClient[] = [];

let next = 0;

function client(session: string, overrides: Partial<ClientOptions> = {}): KiroshiClient {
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
    fake.state = START;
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
    await until(() => fake.held.has("user:ana call-slow"), "the Controller to hold the call");
    controller.abort();
    const error = await rejection(pending);
    assert.deepEqual([error.code, fake.cancelled.at(-1)], ["cancelled", "user:ana call-slow"]);
    assert.deepEqual(await client("session-ana").cancel("call-slow"), { callId: "call-slow", outcome: "finished" }, "the Controller remembers a call that ended");
  });

  it("sends nothing for a call whose signal was already aborted", async () => {
    const seen: string[] = [];
    const made = client("session-ana", { fetch: async (url, init) => (seen.push(new URL(String(url)).pathname), fetch(url, init)) });
    const error = await rejection(made.call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "release" }, signal: AbortSignal.abort(), callId: "pre-aborted" }));
    assert.deepEqual([error.code, error.status, seen, fake.ran.filter((entry) => entry.endsWith(" pre-aborted"))], ["cancelled", 0, [], []]);
  });

  it("keeps callers' calls apart even when they choose the same call ID", async () => {
    const pending = rejection(client("session-ana").call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "slow" }, callId: "same-id" }));
    await until(() => fake.held.has("user:ana same-id"), "the Controller to hold Ana's call");
    assert.deepEqual(await client("session-ben").cancel("same-id"), { callId: "same-id", outcome: "unknown" }, "Ben has no call with Ana's ID");
    assert.ok(fake.held.has("user:ana same-id"), "Ben's cancel left Ana's call running");
    const ben = await rejection(client("session-ben").call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "ben" }, callId: "same-id" }));
    assert.equal(ben.code, "cancelled", "Ben's early cancel of that ID stops only his own call with it");
    assert.ok(fake.held.has("user:ana same-id"), "Ana's call is still running");
    assert.deepEqual(await client("session-ana").cancel("same-id"), { callId: "same-id", outcome: "cancelled" });
    assert.equal((await pending).code, "cancelled");
    const duplicate = await rejection(client("session-ana").call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "again" }, callId: "same-id" }));
    assert.deepEqual([duplicate.code, duplicate.reason], ["invalid_input", "duplicate_call"]);
  });

  it("reports an invalid reply instead of a result its operation does not declare", async () => {
    const error = await rejection(client("session-ana").call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "malformed" }, callId: "malformed" }));
    assert.deepEqual([error.status, error.code], [502, "invalid_reply"]);
    assert.deepEqual(fake.ran.filter((entry) => entry.endsWith(" malformed")), ["user:ana malformed"], "the backend ran and its malformed result was withheld");
  });

  it("reads only what each caller may see", async () => {
    const ben = client("session-ben");
    const policies = await rejection(ben.policies());
    assert.deepEqual([policies.status, policies.code, policies.reason], [403, "denied", "not_owner"]);
    assert.deepEqual((await ben.agents()).agents.map((agent) => agent.agentId), ["agent-b"]);
    assert.deepEqual((await ben.sessions()).sessions.map((session) => session.sessionId), ["session-old"]);
    assert.deepEqual((await client("session-ana").sessions()).sessions.map((session) => session.sessionId), ["session-old", "session-ana-old"]);
    assert.deepEqual(await ben.jobRecords("job-ben"), { records: [] });
    assert.equal((await rejection(ben.jobRecords("job-ana"))).reason, "not_owner");
    const thread = client("session-thread");
    assert.deepEqual((await thread.operations()).operations.map((operation) => operation.name), ["example.probe/v1/inspect"]);
    for (const read of [() => thread.agents(), () => thread.sessions(), () => thread.policies(), () => thread.assignment(), () => thread.availability(), () => thread.jobRecords("job-ana")]) {
      const error = await rejection(read());
      assert.deepEqual([error.code, error.reason], ["denied", "outside_session_scope"]);
    }
    const change = await rejection(thread.change({ change: { kind: "policy.put", policy: "team", plugins: [] } }));
    assert.deepEqual([change.code, change.reason], ["denied", "outside_session_scope"], "an owner's thread session changes nothing");
  });

  it("records a session marked revoked for its owner or a service owner, and lists it no more", async () => {
    const ben = client("session-ben");
    const refused = await rejection(ben.markSessionRevoked({ environmentId: "env-a", sessionId: "session-ana-old" }));
    assert.deepEqual([refused.code, refused.reason], ["denied", "not_owner"]);
    const unknown = await rejection(ben.markSessionRevoked({ environmentId: "env-b", sessionId: "session-none" }));
    assert.deepEqual([unknown.code, unknown.reason], ["refused", "unknown_session"]);
    const marked = await ben.markSessionRevoked({ environmentId: "env-b", sessionId: "session-old" });
    assert.equal(marked.state, "marked_revoked");
    assert.deepEqual((await ben.sessions()).sessions, []);
    const thread = await rejection(client("session-thread").markSessionRevoked({ environmentId: "env-a", sessionId: "session-ana-old" }));
    assert.deepEqual([thread.code, thread.reason], ["denied", "outside_session_scope"]);
  });

  it("approves a changed server identity only from a service owner, after confirmation", async () => {
    fake.state = { ...START, agents: START.agents.map((agent) => (agent.agentId === "agent-a" ? { ...agent, serverState: "changed", observedServer: { environmentId: "env-a2", label: "Server env-a2", platform: "linux" } } : agent)) };
    const change = { kind: "agent.identity", agentId: "agent-a", environmentId: "env-a2" } as const;
    const denied = await rejection(client("session-ben").change({ change }));
    assert.deepEqual([denied.code, denied.reason], ["denied", "not_owner"]);
    const ana = client("session-ana");
    const first = await ana.change({ change });
    assert.ok(first.outcome === "confirmation_required");
    assert.deepEqual(first.exposure.map((item) => item.target), [{ kind: "agent", agentId: "agent-a", environmentId: "env-a2" }]);
    assert.equal((await ana.change({ change, confirm: first.exposure })).outcome, "applied");
    const agentA = (await ana.agents()).agents.find((agent) => agent.agentId === "agent-a");
    assert.deepEqual([agentA?.server.environmentId, agentA?.ready], ["env-a2", false]);
    assert.ok((await ana.sessions()).sessions.some((session) => session.sessionId === "session-ana-a" && session.state === "deletion_unconfirmed"), "the old server's session is recorded");
  });

  it("limits a thread session's events to its own thread", async () => {
    const thread = client("session-thread");
    const own = thread.subscribe({ topic: "thread", environmentId: "env-a", threadId: "thread-1" }, { event: () => {} });
    await own.ready;
    for (const request of [{ topic: "thread", environmentId: "env-a", threadId: "thread-2" }, { topic: "thread", environmentId: "env-a" }, { topic: "availability" }, { topic: "configuration" }, { topic: "plugins" }] as const) {
      const end = await thread.subscribe(request, { event: () => assert.fail("no event") }).ended;
      assert.deepEqual(end.kind === "error" && [end.error.code, "reason" in end.error && end.error.reason], ["denied", "outside_session_scope"]);
    }
  });

  it("subscribes a user to configuration changes", async () => {
    const received: unknown[] = [];
    const subscription = client("session-ben").subscribe({ topic: "configuration" }, { event: (event, seq) => received.push([seq, event]) });
    await subscription.ready;
    const event = { topic: "configuration", baseRevision: 1, latestBaseRevision: 2, personalRevision: 3 } as const;
    fake.changeConfiguration(event);
    await until(() => received.length > 0, "the configuration event");
    assert.deepEqual(received, [[1, event]]);
    subscription.unsubscribe();
    await subscription.ended;
  });

  it("tells a user that a plugin changed, and a service owner alone about a newer version", async () => {
    const [ana, ben]: [unknown[], unknown[]] = [[], []];
    const subscriptions = ([["session-ana", ana], ["session-ben", ben]] as const).map(([session, received]) => client(session).subscribe({ topic: "plugins" }, { event: (event, seq) => received.push([seq, "change" in event && event.change]) }));
    await Promise.all(subscriptions.map((subscription) => subscription.ready));
    for (const change of ["update_changed", "updated"] as const) fake.changePlugin({ topic: "plugins", pluginId: "example.notes", change });
    await until(() => ana.length === 2 && ben.length === 1, "the plugin events");
    assert.deepEqual([ana, ben], [[[1, "update_changed"], [2, "updated"]], [[1, "updated"]]]);
    for (const subscription of subscriptions) subscription.unsubscribe();
    await Promise.all(subscriptions.map((subscription) => subscription.ended));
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
    assert.equal((await client("session-ana").policies()).bindings.length, 3);
    assert.equal((await client("session-ana").agents()).agents.length, 2);
    assert.equal((await ben.sessions()).sessions[0]?.state, "deletion_unconfirmed");
  });

  it("sends each availability subscriber its own view when a change moves its plugins", async () => {
    const received: Record<string, [number, string[]][]> = { ana: [], ben: [] };
    const subscribe = (who: "ana" | "ben") =>
      client(`session-${who}`).subscribe({ topic: "availability" }, {
        event: (event, seq) => {
          const notes = event.topic === "availability" ? event.plugins.find((plugin) => plugin.pluginId === "example.notes")?.targets ?? [] : [];
          received[who]!.push([seq, notes.map((target) => (target.kind === "controller" ? "controller" : target.agentId))]);
        },
      });
    const subscriptions = [subscribe("ana"), subscribe("ben")];
    await Promise.all(subscriptions.map((subscription) => subscription.ready));
    const ana = client("session-ana");
    const change = { kind: "policy.put", policy: "server-tools", plugins: ["example.probe", "example.notes"] } as const;
    const first = await ana.change({ change });
    assert.ok(first.outcome === "confirmation_required");
    await ana.change({ change, confirm: first.exposure });
    await until(() => received.ana!.length === 1 && received.ben!.length === 1, `both views, got ${JSON.stringify(received)} with violations ${JSON.stringify(fake.violations)}`);
    assert.deepEqual(received, { ana: [[1, ["controller", "agent-a", "agent-b"]]], ben: [[1, ["controller", "agent-b"]]] });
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

describe("an abort while the call is being sent", () => {
  let slow: FakeController;
  before(async () => {
    slow = await startFakeController({ admitDelayMs: 300 });
  });
  after(async () => {
    await slow.close();
  });

  it("stops the call before it runs, even when the cancel arrives first", async () => {
    const controller = new AbortController();
    const made = createClient({ apiUrl: slow.apiUrl, eventsUrl: slow.eventsUrl, session: () => "session-ana" });
    const pending = made.call("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "race" }, signal: controller.signal, callId: "racing" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    const error = await rejection(pending);
    assert.deepEqual([error.code, slow.cancelled, slow.ran], ["cancelled", ["user:ana racing"], []]);
    assert.deepEqual(slow.violations, []);
  });
});

describe("the client against a Controller of a later minor version", () => {
  let newer: FakeController;
  before(async () => {
    newer = await startFakeController({ implements: "1.7" });
  });
  after(async () => {
    await newer.close();
  });

  it("is answered in its own version on HTTP and on the event connection", async () => {
    const made = createClient({ apiUrl: newer.apiUrl, eventsUrl: newer.eventsUrl, session: () => "session-ana", webSocket: (url) => new WebSocket(url) as never });
    const result = await made.call<{ summary: string }>("example.notes/v1/summarize", { target: { kind: "controller" }, input: { topic: "older" } });
    assert.equal(result.result.summary, "Notes on older.");
    const subscription = made.subscribe({ topic: "availability" }, { event: () => {} });
    await subscription.ready;
    subscription.unsubscribe();
    assert.deepEqual(await subscription.ended, { kind: "unsubscribed" });
    made.close();
    assert.deepEqual(newer.violations, [], "every value either side sent is valid in the version the client declared");
  });
});

describe("the client against a Controller that answers in another version", () => {
  let wrong: FakeController;
  before(async () => {
    wrong = await startFakeController({ implements: "1.7", welcomeVersion: "1.7" });
  });
  after(async () => {
    await wrong.close();
  });

  it("refuses the connection instead of reading messages it may not understand", async () => {
    const made = createClient({ apiUrl: wrong.apiUrl, eventsUrl: wrong.eventsUrl, session: () => "session-ana", webSocket: (url) => new WebSocket(url) as never });
    const end = await made.subscribe({ topic: "availability" }, { event: () => {} }).ended;
    assert.deepEqual(end.kind === "error" && [end.error.code, "reason" in end.error && end.error.reason], ["unsupported_version", "api"]);
    made.close();
  });
});

describe("a request body of a later version", () => {
  let current: FakeController;
  before(async () => {
    current = await startFakeController();
  });
  after(async () => {
    await current.close();
  });

  it("is refused for its version before its body is validated", async () => {
    const send = (version: string) =>
      fetch(new URL("v1/calls", current.apiUrl), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer session-ana", "Kiroshi-Api-Version": version },
        body: JSON.stringify({ callId: `later-${version}`, operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { topic: "x" }, priority: "high" }),
      }).then(async (response) => [response.status, ((await response.json()) as { error: { code: string; reason: string } }).error] as const);
    const [laterStatus, later] = await send("1.7");
    assert.deepEqual([laterStatus, later.code, later.reason], [400, "unsupported_version", "api"]);
    const [currentStatus, malformed] = await send(API_VERSION);
    assert.deepEqual([currentStatus, malformed.code, malformed.reason], [400, "invalid_input", "malformed_request"]);
    assert.deepEqual(current.ran, [], "neither request ran");
  });
});

describe("the client's receive boundaries", () => {
  const call = { callId: "boundary", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { topic: "x" } } as const;
  const reply = { callId: "boundary", operation: "example.notes/v1/summarize", target: { kind: "controller" }, result: { summary: "Notes." } };
  const over = (status: number, body: unknown) => createClient({ apiUrl: "http://unused.test/", eventsUrl: "ws://unused.test/", session: () => "s", fetch: async () => Response.json(body, { status }) });
  const answer = (status: number, body: unknown) =>
    over(status, body)
      .call(call.operation, call)
      .then(() => "accepted", (error: unknown) => (error instanceof KiroshiError ? error.code : String(error)));

  it("accept a reply valid in the declared version and refuse one with a member it does not define", { timeout: 5000 }, async () => {
    assert.equal(await answer(200, reply), "accepted");
    assert.equal(await answer(200, { ...reply, laterMember: true }), "invalid_reply");
    assert.equal(await answer(200, { ...reply, target: { kind: "controller", region: "eu" } }), "invalid_reply", "a nested member counts too");
    assert.equal(await answer(200, null), "invalid_reply");
    for (const name of ["toString", "constructor", "__proto__"]) {
      const named = JSON.parse(`{${JSON.stringify(name)}:"metadata",${JSON.stringify(reply).slice(1)}`) as unknown;
      assert.equal(await answer(200, named), "invalid_reply", `a member named ${name} is not one the version defines`);
    }
    assert.equal(await answer(403, { error: { code: "denied", message: "No.", reason: "no_pairing" } }), "denied");
    assert.equal(await answer(403, { error: { code: "denied", message: "No.", reason: "no_pairing", hint: "pair first" } }), "invalid_reply");
    assert.equal(await answer(403, { error: { code: "denied", message: "No.", reason: "a later reason" } }), "invalid_reply", "a reason the version does not define");
  });

  /** Drives the client's event connection through an in-memory socket that answers with the given messages. */
  async function events(answers: (sent: { type: string; subscriptionId?: string }) => readonly unknown[]): Promise<string> {
    const listeners = new Map<string, (event?: { data: unknown }) => void>();
    const deliver = (type: string, data?: unknown): void => listeners.get(type)?.(data === undefined ? undefined : { data: JSON.stringify(data) });
    const socket = {
      addEventListener: (type: string, listener: (event?: { data: unknown }) => void) => void listeners.set(type, listener),
      send: (data: string) => {
        for (const message of answers(JSON.parse(data) as { type: string; subscriptionId?: string })) queueMicrotask(() => deliver("message", message));
      },
      close: () => deliver("close"),
    };
    const made = createClient({ apiUrl: "http://unused.test/", eventsUrl: "ws://unused.test/", session: () => "s", webSocket: () => socket as never, id: () => "sub-1" });
    const subscription = made.subscribe({ topic: "availability" }, { event: () => {} });
    queueMicrotask(() => deliver("open"));
    const end = await subscription.ended;
    return end.kind === "error" ? end.error.code : end.kind;
  }

  // A client that read an unchecked message would wait forever for its subscription to end; the timeout makes that a failure.
  it("accept a valid welcome and refuse a welcome or event with a member the version does not define", { timeout: 5000 }, async () => {
    const welcome = { type: "welcome", apiVersion: API_VERSION };
    const event = { type: "event", subscriptionId: "sub-1", seq: 1, event: { topic: "availability", revision: 1, plugins: [] } };
    assert.equal(
      await events((sent) => (sent.type === "hello" ? [welcome] : sent.type === "subscribe" ? [{ type: "subscribed", subscriptionId: "sub-1" }, { type: "subscription_ended", subscriptionId: "sub-1" }] : [])),
      "unsubscribed",
      "a valid exchange runs to its end",
    );
    assert.equal(await events((sent) => (sent.type === "hello" ? [{ ...welcome, laterMember: true }] : [])), "invalid_reply");
    assert.equal(await events((sent) => (sent.type === "hello" ? [{ ...welcome, toString: "metadata" }] : [])), "invalid_reply", "a member named like an inherited property");
    assert.equal(await events((sent) => (sent.type === "hello" ? [welcome] : sent.type === "subscribe" ? [{ type: "subscribed", subscriptionId: "sub-1" }, { ...event, laterMember: true }] : [])), "invalid_reply");
    assert.equal(await events((sent) => (sent.type === "hello" ? [welcome] : sent.type === "subscribe" ? [{ type: "subscribed", subscriptionId: "sub-1" }, "not an object"] : [])), "invalid_reply");
  });
});

describe("call bodies the Controller cannot read", () => {
  let controller: FakeController;
  before(async () => {
    controller = await startFakeController();
  });
  after(async () => {
    await controller.close();
  });

  const post = (version: string, body: string) =>
    fetch(new URL("v1/calls", controller.apiUrl), { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer session-ana", "Kiroshi-Api-Version": version }, body }).then(
      async (response) => [response.status, ((await response.json()) as { error?: { code: string; reason?: string } }).error] as const,
    );

  it("are refused before any member is read or the call ID is used, and a valid call still runs", async () => {
    for (const body of ["null", "[]", "7", '"call"', "not json", JSON.stringify({ callId: "body-1", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { topic: "x" }, priority: "high" })]) {
      const [status, error] = await post("1.4", body);
      assert.deepEqual([status, error?.code, error?.reason], [400, "invalid_input", "malformed_request"], body);
    }
    const [later, unsupported] = await post("1.7", "null");
    assert.deepEqual([later, unsupported?.code, unsupported?.reason], [400, "unsupported_version", "api"]);
    const [ok] = await post("1.4", JSON.stringify({ callId: "body-1", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { topic: "x" } }));
    assert.equal(ok, 200, "the refused requests left call ID body-1 free");
    assert.deepEqual(controller.ran, ["user:ana body-1"], "only the valid call reached a backend");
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
