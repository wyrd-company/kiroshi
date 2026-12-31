// Who owns a plugin's calls, data and triggers: a thread, the team or a person. Ana, a service owner,
// and Ben are paired with one T3 Code server and work in the same thread, and a coding agent works there
// too. The plugin is placed on the Controller and beside that server.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { AGENT_PROTOCOL_VERSION, checkTranscript } from "@wyrd-company/kiroshi-service-contract";

import { signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, setPersonalPluginEnabled, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const PLUGIN = "example.links";
const RUN = `${PLUGIN}/v1/run`;
const SERVER = "http://127.0.0.1:45931";
const THREAD = { environmentId: "env-a", threadId: "thread-1" };
const OTHER_THREAD = { environmentId: "env-a", threadId: "thread-2" };
const PLACES = { "the Controller": { kind: "controller" }, "the server's Agent": { kind: "server", environmentId: "env-a" } };
const USES = ["config.read", "account.read", "state.read", "state.write", "shared.read", "shared.write", "thread.read", "plugin.invoke", "connection.call:issues"];

/** A plugin that asks for the host operations of its input one after the other and returns what each answered. */
function links(scratch, { version = "1.0.0", access = { uses: USES }, backendContract = "1.6" } = {}) {
  const operation = (name, thread) => ({ name: `${PLUGIN}/v1/${name}`, input: { type: "object" }, result: { type: "object" }, access: [], thread });
  const isOwned = backendContract === "1.6";
  return writePluginPackage(
    join(scratch, `links-${version}`),
    {
      name: "@example/links",
      version,
      type: "module",
      kiroshi: {
        pluginId: PLUGIN,
        hostApi: "^1.0.0",
        ...access,
        configuration: { settings: { greeting: { type: "string" } } },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract,
          operations: [operation("run", "none"), ...(isOwned ? [operation("count", "required"), operation("look", "required")] : [])],
          ...(isOwned && {
            sharedReads: [`${PLUGIN}/v1/look`],
            triggers: [{ name: "created", event: "thread.created", operation: `${PLUGIN}/v1/count`, target: "thread-server" }],
            jobs: ["shared", "user"].map((scope) => ({
              name: `${scope}-tidy`,
              operation: RUN,
              schedule: { intervalMs: 60_000 },
              scope,
              target: "controller",
              input: { steps: [{ operation: "state.write", input: { owner: scope === "shared" ? "team" : "person", key: "tidied-by", value: scope } }] },
            })),
          }),
        },
      },
    },
    {
      "backend.mjs": `
let steps = [];
let isCounting = false;
const outcomes = [];
export const invoke = ({ operation, input }) => {
  isCounting = operation.endsWith("/count");
  steps = isCounting ? [{ operation: "state.read", input: { owner: "thread", key: "runs" } }] : [...input.steps];
  return [1, steps.shift()];
};
export const resume = (outcome) => {
  outcomes.push(outcome);
  if (isCounting && outcomes.length === 1) return [1, { operation: "state.write", input: { owner: "thread", key: "runs", value: (outcome.result.value ?? 0) + 1 } }];
  return steps.length > 0 ? [1, steps.shift()] : [0, { outcomes }];
};
`,
    },
  );
}

const read = (owner, key) => ({ operation: "state.read", input: { owner, key } });
const write = (owner, key, value) => ({ operation: "state.write", input: { owner, key, value } });

describe("a thread that two people and an agent work in", () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-ownership-"));
  const servers = createFakeServers();
  const people = {};
  let provider;
  let controller;
  let agent;
  let calls = 0;

  /** What each host operation answered. */
  const answersOf = (outcome) => {
    assert.ok(outcome.result?.result?.outcomes, JSON.stringify(outcome));
    return outcome.result.result.outcomes;
  };
  const values = (answers) => answers.map(({ result, error }) => (error ? `${error.code}/${error.reason}` : result.value));
  /** A person's own call, from their window. */
  const asPerson = async (name, steps, { target = PLACES["the Controller"], thread } = {}) =>
    answersOf({ result: (await controller.v1("calls", { method: "POST", session: people[name], body: { callId: `call-${(calls += 1)}`, operation: RUN, target, input: { steps }, ...(thread && { thread }) } })).body });
  const callAsAgent = (steps, { target = PLACES["the Controller"], thread = THREAD, ...more } = {}) =>
    controller.extensions.dispatcher.invokeForThread({ origin: "agent", thread, operation: RUN, target, input: { steps }, ...more });
  /** The coding agent's call from its thread. */
  const asAgent = async (steps, options) => answersOf(await callAsAgent(steps, options));
  const dispatched = () => controller.extensions.agents.transcripts().flatMap(({ frames }) => frames.map(({ message }) => message)).filter(({ type }) => type === "dispatch");

  before(async () => {
    provider = await startOidcProvider();
    servers.add(SERVER, THREAD.environmentId);
    servers.addThread(SERVER, THREAD.threadId, { title: "Release notes" });
    controller = await startController({ scratch, provider, connector: servers.connector, connectionExecutor: async () => ({ issues: 3 }), jobOptions: { tickIntervalMs: 0 } });
    for (const [name, sub] of [["Ana", "owner-1"], ["Ben", "member-1"]]) {
      provider.setUser({ sub, name, email: `${name}@example.com` });
      people[name] = (await signIn(controller, provider)).done.body.session;
    }
    agent = await enrollAndApproveAgent({ scratch, controller, ownerSession: people.Ana, serverUrl: SERVER, connector: servers.connector, name: "studio" });
    for (const session of Object.values(people)) assert.equal((await controller.api("pairings", { method: "POST", session, body: { link: servers.link(SERVER), environmentId: THREAD.environmentId } })).status, 201);

    await installLocalPlugin(controller, people.Ana, links(scratch));
    await applyOwnerChange(controller, people.Ana, { kind: "policy.put", policy: "links", plugins: [PLUGIN] });
    for (const selector of [{ kind: "controller" }, { kind: "agent", agentId: agent.agentId }]) await applyOwnerChange(controller, people.Ana, { kind: "binding.create", policy: "links", selector });
    await waitFor(async () => (await controller.v1("assignment", { session: people.Ana })).body.targets.every(({ plugins }) => plugins.some(({ status }) => status === "active")), { label: "the plugin on both targets" });
  });

  after(async () => {
    await agent?.agent.stop();
    await controller?.stop();
    await provider?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  test("an agent's call runs though nobody turned the plugin on or allowed anything, and is recorded as the thread's", async () => {
    for (const [place, target] of Object.entries(PLACES)) {
      assert.deepEqual(values(await asAgent([write("thread", "first", place), read("thread", "first")], { target })), [undefined, place], place);
    }
    const records = controller.events.filter(({ event, owner }) => event === "operation-dispatched" && owner === "thread");
    assert.equal(records.length, 2);
    for (const record of records) {
      assert.deepEqual(record, { event: "operation-dispatched", owner: "thread", origin: "agent", ...THREAD, operation: RUN, outcome: "result" });
    }
    const [onServer] = dispatched();
    assert.deepEqual([onServer.caller, onServer.thread], [{ owner: "thread", origin: "agent" }, THREAD]);

    // A person's own call still needs the plugin turned on.
    const refused = await controller.v1("calls", { method: "POST", session: people.Ben, body: { callId: "ben-off", operation: RUN, target: PLACES["the Controller"], input: { steps: [] } } });
    assert.deepEqual([refused.status, refused.body.error.reason], [403, "plugin_disabled"]);
  });

  describe("once both people turned it on", () => {
    before(async () => {
      for (const session of Object.values(people)) {
        await setPersonalPluginEnabled(controller, session, { [PLUGIN]: true });
      }
    });

    test("a shared read on the server runs for the thread, and each caller gets its own answer", async () => {
      await asAgent([write("thread", "seen", "by all")]);
      const before = dispatched().length;
      const body = (callId) => ({ callId, operation: `${PLUGIN}/v1/look`, target: PLACES["the server's Agent"], thread: THREAD, input: { steps: [read("thread", "seen")] } });
      const answers = await Promise.all(["Ana", "Ben", "Ana", "Ben"].map((name, index) => controller.v1("calls", { method: "POST", session: people[name], body: body(`look-${index}`) })));
      for (const [index, { body: answer }] of answers.entries()) assert.deepEqual([answer.callId, values(answersOf({ result: answer }))], [`look-${index}`, ["by all"]]);
      const runs = dispatched().slice(before);
      assert.ok(runs.length >= 1 && runs.length <= 2, `${runs.length} runs`);
      for (const { caller, thread } of runs) assert.deepEqual([caller, thread], [{ owner: "thread", origin: "trigger" }, THREAD]);
    });

    test("only a person's own call is shared: a plugin on a server cannot use one to reach a connection for the Controller alone, and a job keeps its person", async () => {
      const registered = await controller.api("connections", { method: "POST", session: people.Ana, body: { name: "issues", url: "https://tracker.example.com/api", allowedActions: ["list"], controllerOnly: true } });
      assert.equal(registered.status, 201, JSON.stringify(registered.body));
      const look = { operation: "plugin.invoke", input: { operation: `${PLUGIN}/v1/look`, target: PLACES["the Controller"], input: { steps: [{ operation: "connection.call", input: { connection: "issues", action: "list" } }] } } };
      const through = async (target) => (await asPerson("Ben", [look], { target, thread: THREAD }))[0].result.outcomes[0];
      assert.match((await through(PLACES["the server's Agent"])).error?.message ?? "it was served", /only calls that run on the Controller/u);
      assert.deepEqual((await through(PLACES["the Controller"])).result, { issues: 3 });

      await asPerson("Ben", [write("person", "width", 320)]);
      const { userId } = controller.extensions.accounts.people().find(({ user }) => user.name === "Ben").user;
      let accepted = 0;
      const job = await controller.extensions.dispatcher.invokeJob({ userId, operation: `${PLUGIN}/v1/look`, target: PLACES["the Controller"], thread: THREAD, input: { steps: [read("person", "width")] }, onAccepted: () => (accepted += 1) });
      assert.deepEqual([values(answersOf(job)), accepted], [[320], 1]);
    });

    test("everyone in a thread has the same data, and another thread has its own", async () => {
      await asAgent([write("thread", "links", ["the brief"])], { target: PLACES["the server's Agent"] });
      for (const [name, target] of [["Ana", PLACES["the Controller"]], ["Ben", PLACES["the server's Agent"]]]) {
        assert.deepEqual(values(await asPerson(name, [read("thread", "links")], { target, thread: THREAD })), [["the brief"]], name);
      }
      await asPerson("Ben", [write("thread", "links", ["the brief", "the board"])], { thread: THREAD });
      assert.deepEqual(values(await asPerson("Ana", [read("thread", "links")], { thread: THREAD })), [["the brief", "the board"]]);
      assert.deepEqual(values(await asAgent([read("thread", "links")])), [["the brief", "the board"]]);
      assert.deepEqual(values(await asPerson("Ana", [read("thread", "links")], { thread: OTHER_THREAD })), [null]);
      assert.deepEqual(values(await asAgent([read("thread", "links")], { thread: OTHER_THREAD })), [null]);
      assert.deepEqual(values(await asPerson("Ana", [read("thread", "links")])), ["denied/thread_context_required"], "a call from no thread");

      // Ben began it, and it is about the thread. Without a thread it is the team's.
      const ben = controller.extensions.accounts.people().find(({ user }) => user.name === "Ben").user.userId;
      assert.deepEqual(dispatched().findLast(({ caller }) => caller.origin === "person").caller, { owner: "thread", origin: "person", userId: ben });
      const latest = () => controller.events.findLast(({ event, origin }) => event === "operation-dispatched" && origin === "person");
      await asPerson("Ben", [read("thread", "links")], { thread: THREAD });
      assert.deepEqual(latest(), { event: "operation-dispatched", callerKind: "user", owner: "thread", origin: "person", userId: ben, ...THREAD, outcome: "result" });
      await asPerson("Ben", [read("team", "links")]);
      assert.deepEqual([latest().owner, latest().userId, latest().threadId], ["team", ben, undefined]);
    });

    test("of two writers at the same time one is told, a person as well as an agent, and no change is lost", async () => {
      const key = "shelf";
      const writeAt = (value, expectedRevision) => ({ operation: "state.write", input: { owner: "thread", key, value, expectedRevision } });
      const beside = { target: PLACES["the server's Agent"], thread: THREAD };
      const writers = {
        Ana: (steps) => asPerson("Ana", steps, { thread: THREAD }),
        Ben: (steps) => asPerson("Ben", steps, beside),
        "the agent": (steps) => asAgent(steps, beside),
        "the agent on the Controller": (steps) => asAgent(steps),
      };
      const names = Object.keys(writers);
      const [none] = await writers.Ana([read("thread", key)]);
      assert.deepEqual(none.result, { key, exists: false, revision: null, value: null });

      // All of them want to create it, and then all change what they read.
      let expected = null;
      let present = [];
      for (const round of [1, 2]) {
        const answers = (await Promise.all(names.map((name) => writers[name]([writeAt([...present, `${name} ${round}`], expected)])))).map(([{ result }]) => result);
        const won = answers.findIndex(({ written }) => written);
        present = [...present, `${names[won]} ${round}`];
        assert.deepEqual(answers[won], { key, written: true, revision: round });
        for (const answer of answers.toSpliced(won, 1)) assert.deepEqual(answer, { written: false, current: { key, exists: true, revision: round, value: present } });
        expected = round;
      }

      // Everyone who is told tries again from what is there, and in the end all changes are.
      await Promise.all(names.map(async (name) => {
        let [{ result: seen }] = await writers[name]([read("thread", key)]);
        for (;;) {
          const [{ result }] = await writers[name]([writeAt([...seen.value, name], seen.revision)]);
          if (result.written) return;
          seen = result.current;
        }
      }));
      const [{ result: last }] = await writers.Ben([read("thread", key)]);
      assert.equal(last.revision, 2 + names.length);
      assert.deepEqual(last.value.slice(2).sort(), [...names].sort());

      const [any] = await writers.Ana([write("thread", key, "all new")]);
      assert.deepEqual(any.result, { key, written: true, revision: 3 + names.length }, "without a revision it is written in any case");
    });

    test("the team's data is the same for everyone, in and out of a thread", async () => {
      await asPerson("Ana", [write("team", "board", "https://example.com/board")]);
      for (const steps of [asPerson("Ben", [read("team", "board")]), asPerson("Ben", [read("team", "board")], { thread: THREAD }), asAgent([read("team", "board")]), asAgent([read("team", "board")], { thread: OTHER_THREAD })]) {
        assert.deepEqual(values(await steps), ["https://example.com/board"]);
      }
    });

    test("a person's data is theirs alone, and no one's in a call without a person", async () => {
      for (const name of Object.keys(people)) await asPerson(name, [write("person", "width", name)], { thread: THREAD });
      for (const name of Object.keys(people)) assert.deepEqual(values(await asPerson(name, [read("person", "width")])), [name]);
      assert.deepEqual(values(await asAgent([read("person", "width"), write("person", "width", 1)])), ["denied/grant_missing", "denied/grant_missing"]);
      assert.deepEqual(values(await asPerson("Ana", [read("person", "width")])), ["Ana"]);
    });

    test("a person's call learns the email of their own sign-in, and a call without a person learns none", async () => {
      const ask = { operation: "account.read", input: {} };
      for (const target of Object.values(PLACES)) {
        for (const name of Object.keys(people)) {
          const [own, other] = await asPerson(name, [ask, { operation: "account.read", input: { email: "Ana@example.com" } }], { target, thread: THREAD });
          assert.deepEqual(own, { result: { email: `${name}@example.com` } });
          assert.equal(other.error.code, "invalid_input");
        }
        const [none] = await asAgent([ask], { target });
        assert.deepEqual([none.error.code, none.error.reason], ["denied", "grant_missing"]);
      }

      // The latest sign-in counts, and only an address that the provider stands for.
      try {
        const address = "ben@home.example";
        provider.setUser({ sub: "member-1", name: "Ben", email: address });
        for (const [claims, email] of [
          ...[true, "true", "True", undefined].map((claim) => [{ email_verified: claim }, address]),
          ...[false, "false", "False", null, 0, 1, "0", "", "unverified", " true "].map((claim) => [{ email_verified: claim }, null]),
          [{ email: "  ben@home.example " }, address],
          ...["   ", "", 12345, null, undefined, ["ben@home.example"]].map((claim) => [{ email: claim }, null]),
          // Ana signs in with it too.
          [{ email: "ANA@example.com" }, null],
        ]) {
          provider.state.tamper = claims;
          const session = (await signIn(controller, provider)).done.body.session;
          const { body } = await controller.v1("calls", { method: "POST", session, body: { callId: `verified-${(calls += 1)}`, operation: RUN, target: PLACES["the Controller"], input: { steps: [ask] } } });
          assert.deepEqual(answersOf({ result: body }), [{ result: { email } }], JSON.stringify(claims));
        }
      } finally {
        provider.state.tamper = null;
      }
    });

    test("a plugin that does not say that it uses the sign-in's email does not get it", async () => {
      const pluginId = "example.curious";
      const operation = { name: `${pluginId}/v1/run`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" };
      const code = 'export const invoke = () => [1, { operation: "account.read", input: {} }];\nexport const resume = (outcome) => [0, outcome];\n';
      await installLocalPlugin(controller, people.Ana, writePluginPackage(join(scratch, "curious"), { name: "@example/curious", version: "1.0.0", type: "module", kiroshi: { pluginId, hostApi: "^1.0.0", uses: ["config.read"], backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.6", operations: [operation] } } }, { "backend.mjs": code }));
      await applyOwnerChange(controller, people.Ana, { kind: "policy.put", policy: "curious", plugins: [pluginId] });
      await applyOwnerChange(controller, people.Ana, { kind: "binding.create", policy: "curious", selector: { kind: "controller" } });
      await setPersonalPluginEnabled(controller, people.Ana, { [PLUGIN]: true, [pluginId]: true });
      const { status, body } = await controller.v1("calls", { method: "POST", session: people.Ana, body: { callId: "curious", operation: operation.name, target: PLACES["the Controller"], input: {} } });
      assert.notEqual(status, 200);
      assert.deepEqual([body.error.code, body.error.reason], ["interrupted", "access_revoked"]);
      assert.doesNotMatch(JSON.stringify(body), /@example\.com/u);
    });

    test("a value names its owner, and only owners that the call has", async () => {
      for (const input of [{ key: "links" }, { owner: "Ana", key: "links" }, { owner: "thread", key: "links", threadId: OTHER_THREAD.threadId }, { owner: "thread", key: "links", expectedRevision: 1 }]) {
        assert.deepEqual(values(await asPerson("Ana", [{ operation: "state.read", input }], { thread: THREAD })), ["invalid_input/malformed_request"], JSON.stringify(input));
      }
    });

    test("a call without a person reads the team's settings, and shared data that it changed names nobody", async () => {
      const { body } = await controller.api("configuration", { session: people.Ana });
      const layer = { id: "base", name: "Team", plugins: { [PLUGIN]: { enabled: false, settings: { greeting: "Hello, team" } } } };
      assert.equal((await controller.api("configuration/base", { method: "POST", session: people.Ana, body: { expectedRevision: body.base.latest.revision, summary: "Team settings", layer } })).status, 201);
      const { body: mine } = await controller.api("configuration", { session: people.Ana });
      const own = { id: "personal", name: "Personal", plugins: { [PLUGIN]: { enabled: true, settings: { greeting: "Hello, Ana" } } } };
      assert.equal((await controller.api("configuration/personal", { method: "PUT", session: people.Ana, body: { expectedRevision: mine.personal.revision, layers: [own] } })).status, 200);

      const settings = { operation: "config.read", input: {} };
      assert.equal((await asPerson("Ana", [settings], { thread: THREAD }))[0].result.settings.greeting, "Hello, Ana");
      const [team, shared] = await asAgent([settings, { operation: "shared.write", input: { key: "note", value: 1, expectedRevision: null } }]);
      assert.deepEqual([team.result.settings, team.result.personalRevision], [{ greeting: "Hello, team" }, 0]);
      assert.deepEqual(shared.result.entry.updatedBy, { name: null });
    });

    test("a call that a plugin makes for a thread stays the thread's", async () => {
      const nested = (target) => ({ operation: "plugin.invoke", input: { operation: RUN, target, input: { steps: [write("thread", "nested", target.kind), read("person", "width")] } } });
      const answers = await asAgent([nested(PLACES["the Controller"]), nested({ kind: "thread-server" }), read("thread", "nested")]);
      assert.deepEqual(values(answers.at(-1) && [answers.at(-1)]), ["thread-server"]);
      for (const { result } of answers.slice(0, 2)) assert.deepEqual(values(result.outcomes), [undefined, "denied/grant_missing"]);
      const elsewhere = await asAgent([{ ...nested(PLACES["the Controller"]), input: { ...nested(PLACES["the Controller"]).input, thread: OTHER_THREAD } }]);
      assert.deepEqual(values(elsewhere), ["invalid_input/target_conflict"]);
    });

    test("both targets check declared access before input and reject malformed requests before performing them", async () => {
      const performed = () => controller.extensions.agents.transcripts().flatMap(({ frames }) => frames).filter(({ message }) => message.type === "host_perform").length;
      const before = performed();
      for (const target of Object.values(PLACES)) {
        const options = { target, thread: THREAD };
        const malformed = await asPerson("Ben", [{ operation: "thread.read", input: [] }], options);
        assert.deepEqual(values(malformed), ["invalid_input/malformed_request"]);
        const ask = (connection) => ({ operation: "connection.call", input: { connection, action: "list" } });
        const answers = await asPerson("Ben", [ask(""), ask("bad name"), read("team", "after-malformed")], options);
        assert.deepEqual(values(answers), ["invalid_input/malformed_request", "invalid_input/malformed_request", null]);
        assert.equal((await callAsAgent([ask("other")], { target })).error.reason, "access_revoked");
        for (const input of [{ command: "send" }, []]) {
          const steps = [{ operation: "thread.command", input }];
          const { body } = await controller.v1("calls", { method: "POST", session: people.Ben, body: { callId: `call-${(calls += 1)}`, operation: RUN, ...options, input: { steps } } });
          assert.equal(body.error?.reason, "access_revoked", JSON.stringify(body));
        }
      }
      assert.equal(performed(), before);
    });

    test("no person's pairing serves a call without a person", async () => {
      const steps = [{ operation: "thread.read", input: {} }];
      assert.equal((await asPerson("Ana", steps, { target: PLACES["the server's Agent"], thread: THREAD }))[0].result.title, "Release notes");
      for (const target of Object.values(PLACES)) {
        const [{ error }] = await asAgent(steps, { target });
        assert.deepEqual([error.code, error.reason], ["unavailable", "server_unconfirmed"], JSON.stringify(error));
      }
    });

    test("a trigger for a new thread runs once, though two people see the thread", async () => {
      const created = { environmentId: "env-a", threadId: "thread-new" };
      const before = dispatched().length;
      servers.emit(SERVER, { threadId: created.threadId, kind: "thread.created", data: {} });
      const reports = () => controller.extensions.agents.transcripts().flatMap(({ frames }) => frames.map(({ message }) => message)).filter(({ type, event }) => type === "event" && event.threadId === created.threadId);
      await waitFor(() => new Set(reports().map(({ pairingId }) => pairingId)).size === 2, { label: "both pairings to report the thread" });
      await waitFor(async () => values(await asAgent([read("thread", "runs")], { thread: created }))[0] !== null, { label: "the trigger to run" });
      await controller.extensions.triggers.whenIdle();
      assert.deepEqual(values(await asAgent([read("thread", "runs")], { thread: created })), [1]);
      assert.deepEqual(dispatched().slice(before).map(({ caller, thread }) => [caller, thread]), [[{ owner: "thread", origin: "trigger" }, created]]);
    });

    test("a shared job is the team's and a person's job is theirs", async () => {
      for (const [name, job] of [["Ana", "shared-tidy"], ["Ben", "user-tidy"]]) {
        assert.equal((await controller.api("jobs", { method: "POST", session: people[name], body: { pluginId: PLUGIN, job, startAt: Date.now() + 1_000 } })).status, 201, job);
      }
      await controller.extensions.jobs.tick(Date.now() + 2_000);
      assert.deepEqual(values(await asPerson("Ana", [read("team", "tidied-by"), read("person", "tidied-by")])), ["shared", null]);
      assert.deepEqual(values(await asPerson("Ben", [read("team", "tidied-by"), read("person", "tidied-by")])), ["shared", "user"]);
    });

    test("what a person turns off or takes away stops their calls and not the thread's, and an owner stops both", async () => {
      for (const session of Object.values(people)) {
        await setPersonalPluginEnabled(controller, session, { [PLUGIN]: false });
      }
      for (const target of Object.values(PLACES)) assert.deepEqual(values(await asAgent([read("thread", "links")], { target })), [["the brief", "the board"]]);

      await applyOwnerChange(controller, people.Ana, { kind: "binding.remove", id: `links:agent:${agent.agentId}` });
      const { error } = await callAsAgent([read("thread", "links")], { target: { kind: "thread-server" } });
      assert.deepEqual([error.code, error.reason], ["unavailable", "not_assigned"]);
      assert.deepEqual(values(await asAgent([read("thread", "links")])), [["the brief", "the board"]], "it stays where the owner left it");
    });

    test("every message between the Controller and the Agent is one that their protocol allows", () => {
      const transcripts = controller.extensions.agents.transcripts();
      assert.ok(transcripts.length > 0);
      for (const { frames } of transcripts) assert.deepEqual(checkTranscript(frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }), []);
    });
  });
});

test("an Agent of protocol 1.5 runs what a person began, and nothing without one", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-ownership-earlier-"));
  const servers = createFakeServers();
  servers.add(SERVER, THREAD.environmentId);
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
  agent = await enrollAndApproveAgent({ scratch, controller, ownerSession: session, serverUrl: SERVER, connector: servers.connector, name: "studio", agentRuntimeOptions: { protocolVersion: "1.5" } });
  assert.equal((await controller.api("pairings", { method: "POST", session, body: { link: servers.link(SERVER), environmentId: THREAD.environmentId } })).status, 201);
  const access = ["state.read", "state.write"];
  await installLocalPlugin(controller, session, links(scratch, { access: { access: { required: access } }, backendContract: "1.5" }));
  await applyOwnerChange(controller, session, { kind: "policy.put", policy: "links", plugins: [PLUGIN] });
  await applyOwnerChange(controller, session, { kind: "binding.create", policy: "links", selector: { kind: "agent", agentId: agent.agentId } });
  await setPersonalPluginEnabled(controller, session, { [PLUGIN]: true });
  await waitFor(async () => (await controller.v1("assignment", { session })).body.targets.some(({ plugins }) => plugins.some(({ status }) => status === "active")), { label: "the plugin on the Agent" });

  const call = { operation: RUN, target: { kind: "server", environmentId: "env-a" }, input: { steps: [{ operation: "state.read", input: { key: "a" } }] } };
  const byPerson = await controller.v1("calls", { method: "POST", session, body: { callId: "by-ana", thread: THREAD, ...call } });
  assert.equal(byPerson.status, 200, JSON.stringify(byPerson.body));
  const { error } = await controller.extensions.dispatcher.invokeForThread({ origin: "agent", thread: THREAD, ...call });
  assert.deepEqual([error.code, error.reason], ["unavailable", "incompatible"]);
  const dispatches = controller.extensions.agents.transcripts().flatMap(({ frames }) => frames.map(({ message }) => message)).filter(({ type }) => type === "dispatch");
  assert.deepEqual(dispatches.map(({ caller }) => caller.kind), ["user"]);

  for (const input of [{}, []]) {
    const steps = [{ operation: "thread.read", input }];
    const { body } = await controller.v1("calls", { method: "POST", session, body: { ...call, callId: Array.isArray(input) ? "read-array" : "read-object", thread: THREAD, input: { steps } } });
    assert.equal(body.error?.reason, "access_revoked", JSON.stringify(body));
  }
});

test("what a plugin made for 0.6 kept for a person is still there, for it and for the version that names owners", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-ownership-upgrade-"));
  const servers = createFakeServers();
  const provider = await startOidcProvider();
  let controller = await startController({ scratch, provider, connector: servers.connector });
  t.after(async () => {
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const sessions = {};
  const ids = {};
  for (const [name, sub] of [["Ana", "owner-1"], ["Ben", "member-1"]]) {
    provider.setUser({ sub, name, email: `${name}@example.com` });
    const { body } = (await signIn(controller, provider)).done;
    [sessions[name], ids[name]] = [body.session, body.user.userId];
  }

  // The file as Kiroshi 0.6 wrote it.
  const { state } = controller;
  const file = join(state, "controller", "plugin-state.json");
  await controller.stop();
  rmSync(file, { force: true });
  writeFileSync(file, JSON.stringify({ users: { [ids.Ana]: { [PLUGIN]: { theme: "dark" } }, [ids.Ben]: { [PLUGIN]: { theme: "light" } } } }), { mode: 0o600 });
  controller = await startController({ scratch, provider, connector: servers.connector, stateDir: state });

  const access = ["state.read", "state.write"];
  await installLocalPlugin(controller, sessions.Ana, links(scratch, { access: { access: { required: access } }, backendContract: "1.5" }));
  await applyOwnerChange(controller, sessions.Ana, { kind: "policy.put", policy: "links", plugins: [PLUGIN] });
  await applyOwnerChange(controller, sessions.Ana, { kind: "binding.create", policy: "links", selector: { kind: "controller" } });
  for (const session of Object.values(sessions)) {
    await setPersonalPluginEnabled(controller, session, { [PLUGIN]: true });
  }
  let calls = 0;
  let answers;
  const run = async (name, ...steps) => {
    const { body } = await controller.v1("calls", { method: "POST", session: sessions[name], body: { callId: `up-${(calls += 1)}`, operation: RUN, target: { kind: "controller" }, input: { steps } } });
    answers = body.result.outcomes.map(({ result, error }) => error ?? result);
    return answers.map(({ code, value }) => code ?? value);
  };

  const old = (operation, input) => ({ operation, input });
  assert.deepEqual(await run("Ana", old("state.read", { key: "theme" }), old("state.write", { key: "theme", value: "dim" }), old("state.read", { key: "theme" })), ["dark", undefined, "dim"]);
  assert.deepEqual(answers, [{ key: "theme", exists: true, value: "dark" }, { key: "theme", written: true }, { key: "theme", exists: true, value: "dim" }], "it gets what 0.6 gave it");
  // What it says of a revision means nothing yet, and it writes in any case.
  assert.deepEqual(await run("Ana", old("state.write", { key: "theme", value: "dim", expectedRevision: 99 })), [undefined]);
  assert.deepEqual(await run("Ben", old("state.read", { key: "theme" }), old("state.read", { key: "theme", owner: "team" })), ["light", "light"], "an owner that it names means nothing yet");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).users, { [ids.Ana]: { [PLUGIN]: { theme: "dim" } }, [ids.Ben]: { [PLUGIN]: { theme: "light" } } }, "in the place where it was");

  // Without a person it has no data, and it gets nobody's.
  const itsOwn = await controller.extensions.dispatcher.invokeForThread({ origin: "agent", thread: THREAD, operation: RUN, target: { kind: "controller" }, input: { steps: [old("state.read", { key: "theme" })] } });
  assert.equal(itsOwn.result.result.outcomes[0].error.code, "denied");

  const ownersPost = (path, body) => controller.api(path, { method: "POST", session: sessions.Ana, body });
  const { stagedId, targetExposure } = (await ownersPost("plugins/stage", { kind: "local", directory: links(scratch, { version: "2.0.0", access: { uses: access } }) })).body;
  const updated = await ownersPost("plugins/trust", { stagedId, confirm: targetExposure });
  assert.equal(updated.status, 201, JSON.stringify(updated.body));
  assert.deepEqual(await run("Ana", read("person", "theme"), read("team", "theme")), ["dim", null], "an update moves nothing");
  assert.equal(answers[0].revision, 3, "the two writes counted");
  assert.deepEqual(await run("Ben", read("person", "theme"), { operation: "state.write", input: { owner: "person", key: "theme", value: "dark", expectedRevision: 1 } }, read("person", "theme")), ["light", undefined, "dark"]);
  assert.deepEqual(answers.map(({ revision }) => revision), [1, 2, 2], "what 0.6 left has a revision to write from");
});
