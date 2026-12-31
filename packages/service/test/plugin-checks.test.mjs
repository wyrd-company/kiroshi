// What is left to do for a plugin on each host, on a running Controller with real Agents: when a check runs,
// that nobody but the Controller can start one, what it can reach, and what a check that hangs, fails or
// answers nonsense does to the server, to the other plugins and to the people who use them.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { AGENT_PROTOCOL_VERSION, checkTranscript, HOST_OPERATIONS, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { startAgent } from "../src/agent/runtime.mjs";
import { add, PLUGIN, refusalOf, requestFor, SERVERS, stage, world, writePlugin } from "./support/adding.mjs";
import { checksOn, helperOn, STEP, writeChecked } from "./support/checks.mjs";
import { openEvents } from "./support/extensions.mjs";
import { applyOwnerChange, CONTRACT_HEADERS, enrollAndApproveAgent, waitFor } from "./support/policy-helpers.mjs";

const READY = { state: "ready" };
const unknown = (reason) => ({ state: "unknown", reason });

/** A Controller with an owner and one server that is paired. `agentRuntimeOptions` are of its Agent. */
async function start(t, agentRuntimeOptions = {}) {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const join = async (name, options = {}) => {
    const enrolled = await enrollAndApproveAgent({ scratch: here.scratch, controller, ownerSession: owner, serverUrl: SERVERS[name], connector: here.servers.connector, name: `server-${name}`, agentRuntimeOptions: options });
    here.running.add(enrolled.agent);
    await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS[name]), environmentId: `env-${name}` } });
    return { ...enrolled, target: { kind: "agent", agentId: enrolled.agentId, environmentId: `env-${name}` } };
  };
  const server = await join("a", agentRuntimeOptions);
  const plugins = async (session = owner) => (await controller.api("plugins", { session })).body.plugins;
  return {
    ...here,
    controller,
    owner,
    server,
    join,
    plugins,
    async install(directory) {
      const staged = await stage(controller, owner, { kind: "local", directory });
      const added = await add(controller, owner, requestFor(staged, `add-${staged.stagedId}`));
      assert.equal(added.status, 201, JSON.stringify(added.body));
    },
    /** What is left to do for a plugin on each target where it is active: `[label, result]`. */
    async left(pluginId = PLUGIN) {
      const { checks } = (await plugins()).find((plugin) => plugin.pluginId === pluginId);
      assert.ok(checks.every((check) => isApiValue("PluginCheck", check)), JSON.stringify(checks));
      return checks.map(({ target, result }) => [target.label ?? target.kind, result]);
    },
    check: (target, { pluginId = PLUGIN, session = owner, headers = CONTRACT_HEADERS, ...more } = {}) => controller.api(`plugins/${pluginId}/check`, { method: "POST", session, headers, body: { target, ...more } }),
  };
}

const everywhere = (result) => [["controller", result], ["server-a", result]];
const settled = (read, expected, label) => waitFor(async () => JSON.stringify(await read()) === JSON.stringify(expected), { label, timeoutMs: 60_000 }).catch(async (error) => assert.deepEqual(await read(), expected, error.message));

test("a check runs where its plugin is active, again when the server was away and when an owner asks, and owners alone read its answer", async (t) => {
  const { controller, owner, server, scratch, session, running, install, plugins, left, check, servers, stop } = await start(t);
  const member = await session(controller, "member-1", "Ben");
  const heard = async (who) => {
    const window = await openEvents(controller);
    t.after(() => window.socket.close());
    window.send({ type: "hello", apiVersion: "1.3", session: who });
    await window.next(({ type }) => type === "welcome");
    window.send({ type: "subscribe", subscriptionId: "plugins", topic: "plugins" });
    await window.next(({ subscriptionId }) => subscriptionId === "plugins");
    return () => window.messages.filter(({ event }) => event?.change === "check_changed").length;
  };
  const [toOwner, toMember] = [await heard(owner), await heard(member)];

  await install(writeChecked(scratch, PLUGIN));
  await settled(left, everywhere(STEP), "both places say what is left");
  await waitFor(() => toOwner() === 2, { label: "the owner's window hears of both" });
  assert.equal((await plugins(member))[0].checks, undefined);

  // After the command, an owner has the server checked again.
  writeFileSync(helperOn(scratch, server.agentId), "");
  assert.deepEqual(await check(server.target).then(({ status, body }) => [status, body]), [200, { target: { ...server.target, label: "server-a" }, result: READY }]);
  assert.deepEqual(await left(), [["controller", STEP], ["server-a", READY]]);
  await waitFor(() => toOwner() === 3, { label: "every window hears of it" });
  writeFileSync(helperOn(scratch, "controller"), "");
  assert.deepEqual((await check({ kind: "controller" })).body.result, READY);

  // What happened while the T3 Code server was started again is found once it is back.
  rmSync(helperOn(scratch, server.agentId));
  servers.stop(SERVERS.a);
  await settled(left, [["controller", READY]], "the T3 Code server is away");
  servers.start(SERVERS.a);
  await settled(left, [["controller", READY], ["server-a", STEP]], "the T3 Code server is back and was checked");

  // The same goes for its Agent.
  writeFileSync(helperOn(scratch, server.agentId), "");
  await stop(server.agent);
  await settled(left, [["controller", READY]], "the server is offline");
  const back = await startAgent(server.config, { connector: servers.connector, heartbeatMs: 5_000, backoffBaseMs: 50, recordTranscripts: true });
  running.add(back);
  await settled(left, [["controller", READY], ["server-a", READY]], "the server is back and was checked");
  assert.equal(checksOn(scratch, server.agentId).filter(([, at]) => at === "began").length, 4, "once when it was added, once for the owner and once each time it was back");
  assert.equal(toMember(), 0);

  // An Agent that does not run it gives no answer either.
  back.packageStore.resolveBackend = () => null;
  assert.deepEqual(refusalOf(await check(server.target)), [503, "not_assigned", undefined]);
  assert.deepEqual(await left(), [["controller", READY], ["server-a", READY]]);
  for (const { frames } of [...controller.extensions.agents.transcripts(), ...server.agent.transcripts(), ...back.transcripts()]) {
    assert.deepEqual(checkTranscript(frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }), []);
  }
});

test("nobody but the Controller can start a check", async (t) => {
  const { controller, owner, server, scratch, session, install, plugins, left, check } = await start(t);
  await install(writeChecked(scratch, PLUGIN));
  const caller = "example.caller";
  const operation = `${PLUGIN}/v1/left`;
  const access = `plugin.invoke:${PLUGIN}`;
  await install(
    writePlugin(scratch, "1.0.0", {
      pluginId: caller,
      name: "@example/kiroshi-caller",
      code: `export const invoke = ({ target, input }) => [1, { operation: "plugin.invoke", input: { operation: input.operation, target: target.kind === "controller" ? target : { kind: "server", environmentId: target.environmentId }, input: {} } }];\nexport const resume = (outcome) => [0, outcome];\n`,
      manifest: { access: { required: [access] }, backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.4", operations: [{ name: `${caller}/v1/call`, input: { type: "object" }, result: { type: "object" }, access: [access], thread: "none" }] } },
    }),
  );
  await settled(left, everywhere(STEP), "the plugin was checked");
  await waitFor(async () => (await plugins()).every(({ assignedTargets }) => assignedTargets.every(({ status }) => status === "active")), { label: "both plugins run", timeoutMs: 60_000 });
  const began = [checksOn(scratch, "controller").length, checksOn(scratch, server.agentId).length];
  const targets = [{ kind: "controller" }, { kind: "server", environmentId: "env-a" }];
  const { dispatcher, accounts } = controller.extensions;
  const { userId } = accounts.people().find(({ user }) => user.owner).user;

  for (const target of targets) {
    const call = (body, who = owner) => controller.v1("calls", { method: "POST", session: who, body: { callId: `call-${Math.random()}`, target, input: {}, ...body } });
    assert.equal((await call({ operation: `${PLUGIN}/v1/where` })).body.result.state, "answered", "another operation of the plugin answers");

    const byApi = await call({ operation });
    assert.deepEqual([byApi.status, byApi.body.error?.code], [404, "unknown_operation"], "a call to the API");
    const byPlugin = await call({ operation: `${caller}/v1/call`, input: { operation } });
    assert.equal(byPlugin.body.result?.error?.code, "unknown_operation", "another plugin");
    assert.equal((await call({ operation: `${caller}/v1/call`, input: { operation: `${PLUGIN}/v1/where` } })).body.result.result.state, "answered", "which calls another operation");
    assert.equal((await dispatcher.invokeJob({ userId, operation, target, input: {} })).error?.code, "unknown_operation", "a job");
    assert.equal((await dispatcher.invokeForThread({ origin: "trigger", thread: { environmentId: "env-a", threadId: "thread-1" }, operation, target, input: {} })).error?.code, "unknown_operation", "a trigger");
    const thread = await controller.api("thread-sessions", { method: "POST", session: owner, body: { environmentId: "env-a", threadId: "thread-1", tools: [{ pluginId: PLUGIN, tool: "left" }] } });
    assert.equal((await call({ operation }, thread.body.token)).body.error?.code, "unknown_operation", "a tool");
  }
  assert.ok(!(await controller.v1("operations", { session: owner })).body.operations.some(({ name }) => name === operation), "and nobody reads of it");

  // A manifest that would let a job, a trigger or a tool run it is refused.
  const [where, checked] = ["where", "left"].map((name) => ({ name: `${PLUGIN}/v1/${name}`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" }));
  for (const backend of [
    { jobs: [{ name: "sweep", operation, scope: "user", target: "controller", schedule: { intervalMs: 60_000 } }] },
    { triggers: [{ name: "on-new-thread", event: "thread.created", operation, target: "controller" }] },
    { operations: [where, { ...checked, tool: { name: "left", target: "controller" } }] },
  ]) {
    const refused = await controller.api("plugins/stage", { method: "POST", session: owner, body: { kind: "local", directory: writeChecked(scratch, PLUGIN, { backend }) } });
    assert.ok(refused.status >= 400, JSON.stringify(backend));
    assert.match(refused.body.error.message, /kiroshi\.backend\.check|the Controller alone runs it/u);
  }

  // An Agent runs the operation that the manifest names, whatever the message says.
  const other = await controller.extensions.agents.askCheck({ target: server.target, plugin: { pluginId: PLUGIN, version: "1.0.0" }, operation: `${PLUGIN}/v1/where`, deadlineAt: Date.now() + 10_000 });
  assert.deepEqual([other.error?.code, other.error?.reason], ["unavailable", "not_assigned"]);

  // An owner asks for a check, names no operation, and no one else asks for one.
  const member = await session(controller, "member-1", "Ben");
  assert.deepEqual(refusalOf(await check(server.target, { session: member })), [403, "not_owner", undefined]);
  assert.equal((await check(server.target, { operation: `${PLUGIN}/v1/where` })).body.error?.reason, "malformed_request");
  assert.equal((await check(server.target, { headers: { "Kiroshi-Api-Version": "1.2" } })).body.error.code, "unsupported_version");
  assert.deepEqual(refusalOf(await check(server.target, { pluginId: "example.gone" })), [409, "unknown_plugin", ["example.gone"]]);
  assert.deepEqual(await check(server.target, { pluginId: caller }).then(({ status, body }) => [status, body.error?.code]), [404, "unknown_operation"]);
  assert.deepEqual(refusalOf(await check({ ...server.target, environmentId: "env-b" })), [503, "no_agent", undefined]);
  assert.deepEqual([checksOn(scratch, "controller").length, checksOn(scratch, server.agentId).length], began, "none of this ran a check");
});

test("a check gets no user, no thread and no host operation", async (t) => {
  const { controller, server, scratch, install, left } = await start(t);
  const inputs = { "state.write": { key: "seen", value: 1 }, "shared.write": { key: "seen", value: 1, expectedRevision: null } };
  await install(
    writeChecked(scratch, PLUGIN, {
      body: `globalThis.message = message; globalThis.asked = []; return next();`,
      resume: `asked.push(outcome.error ? outcome.error.code : "DONE"); return next();\n}\nconst inputs = ${JSON.stringify(inputs)};\nconst left = ${JSON.stringify(HOST_OPERATIONS)};\nfunction next() {\n  const operation = left.shift();\n  return operation ? [1, { operation, input: inputs[operation] ?? {} }] : [0, { state: "action-needed", title: "Saw", text: JSON.stringify(message), command: asked.join() }];`,
    }),
  );
  const saw = (target) => ({ state: "action-needed", title: "Saw", text: JSON.stringify({ operation: `${PLUGIN}/v1/left`, input: {}, target }), command: HOST_OPERATIONS.map(() => "denied").join() });
  await settled(left, [["controller", saw({ kind: "controller" })], ["server-a", saw(server.target)]], "each check says what it got");
  const asked = controller.extensions.agents.transcripts().flatMap(({ frames }) => frames).filter(({ message }) => message.type === "host_request");
  assert.deepEqual(asked, [], "an Agent does not even ask the Controller");

  // Nothing would stop a check on a host whose clock is behind, so an Agent counts its ten seconds itself.
  const { workerHost } = server.agent;
  const { invoke } = workerHost;
  let given;
  workerHost.invoke = (work) => ((given = work.deadlineAt - Date.now()), invoke.call(workerHost, work));
  await controller.extensions.agents.askCheck({ target: server.target, plugin: { pluginId: PLUGIN, version: "1.0.0" }, operation: `${PLUGIN}/v1/left`, deadlineAt: Date.now() + 3_600_000 });
  assert.ok(given <= 10_000, `it gave ${given} ms`);
});

/**
 * Counts the checks that an Agent runs: which plugins they were for, how many run now and how many ran at once
 * at most. Its ten seconds are over for the one that hangs once `isOver` says so.
 */
function countChecks({ workerHost }, isOver = () => true) {
  const counted = { plugins: [], now: 0, most: 0 };
  const { invoke } = workerHost;
  workerHost.invoke = async (work) => {
    if (!work.invocationId.startsWith("check-")) return invoke.call(workerHost, work);
    counted.plugins.push(work.pluginId);
    counted.now += 1;
    counted.most = Math.max(counted.most, counted.now);
    const clock = setInterval(() => work.pluginId === "example.hangs" && isOver() && workerHost.expire(work.invocationId), 100);
    try {
      return await invoke.call(workerHost, work);
    } finally {
      clearInterval(clock);
      counted.now -= 1;
    }
  };
  return counted;
}

test("a check that hangs, fails or answers nonsense is unknown, changes nothing else, and is the only one on its server", async (t) => {
  // This server runs one worker at a time, so a check that took its place would stop every call.
  const limits = { workerLimits: { maxConcurrentTotal: 1 } };
  const { controller, owner, server, scratch, servers, stop, running, install, plugins, left, check } = await start(t, limits);
  let isOver = true;
  const first = countChecks(server.agent, () => isOver);
  const checks = {
    "example.hangs": ["for (;;);", "timeout"],
    "example.throws": ["throw new Error('no');", "failed"],
    "example.refuses": ["return [2, { code: 'example.refuses/no', message: 'no' }];", "failed"],
    "example.babbles": ["return [0, { state: 'ready', html: '<b>Ready</b>' }];", "invalid_answer"],
    "example.breaks": ["return 'ready';", "invalid_answer"],
    "example.works": [undefined, undefined],
  };
  const names = Object.keys(checks);
  const results = names.map((pluginId) => [["server-a", checks[pluginId][1] ? unknown(checks[pluginId][1]) : STEP]]);
  const found = () => Promise.all(names.map((pluginId) => left(pluginId)));
  for (const pluginId of names) await install(writeChecked(scratch, pluginId, { body: checks[pluginId][0], manifest: { places: ["server"] } }));
  await settled(found, results, "every check was tried");
  assert.deepEqual([first.plugins.toSorted(), first.most], [names.toSorted(), 1]);
  assert.ok((await plugins()).every(({ assignedTargets }) => assignedTargets.every(({ status }) => status === "active")), "each plugin runs as before");

  // A server that leaves during a check gives no answer, which an owner hears at once, and what was known stays.
  isOver = false;
  const during = check(server.target, { pluginId: "example.hangs" });
  await waitFor(() => first.now === 1, { label: "the owner's check runs", timeoutMs: 60_000 });
  await stop(server.agent);
  assert.deepEqual(await Promise.race([during.then(refusalOf), new Promise((late) => setTimeout(late, 5_000, "too late"))]), [503, "agent_disconnected", undefined]);

  // Back again, it is asked about each plugin once more, one after another. Meanwhile it answers people.
  await settled(found, names.map(() => []), "the server is away");
  const back = await startAgent(server.config, { connector: servers.connector, heartbeatMs: 5_000, backoffBaseMs: 50, ...limits });
  running.add(back);
  const second = countChecks(back, () => isOver);
  await waitFor(() => second.plugins.at(-1) === "example.hangs", { label: "the check that hangs runs", timeoutMs: 60_000 });
  const asked = [check(server.target, { pluginId: "example.hangs" }), check(server.target, { pluginId: "example.hangs" })];
  const { body } = await controller.v1("calls", { method: "POST", session: owner, body: { callId: "during", operation: "example.hangs/v1/where", target: { kind: "server", environmentId: "env-a" }, input: {} } });
  assert.deepEqual([body.result?.state, second.plugins.at(-1), second.now], ["answered", "example.hangs", 1], "a person's call is answered while the check hangs");
  isOver = true;
  assert.deepEqual((await Promise.all(asked)).map(({ body: answer }) => answer.result), [unknown("timeout"), unknown("timeout")], "an owner who asks meanwhile takes the answer of the check that runs");
  await waitFor(() => second.plugins.length === names.length && second.now === 0, { label: "every plugin was asked about", timeoutMs: 60_000 });
  assert.deepEqual([second.plugins.toSorted(), second.most], [names.toSorted(), 1]);
  assert.deepEqual(await found(), results);

  // Where a plugin does not run, or runs no more when its check ends, there is nothing to say.
  assert.deepEqual(refusalOf(await check({ kind: "controller" }, { pluginId: "example.works" })), [503, "not_assigned", undefined]);
  assert.deepEqual(checksOn(scratch, "controller"), [], "no code of it ran there");
  isOver = false;
  const leaving = check(server.target, { pluginId: "example.hangs" });
  await waitFor(() => second.now === 1, { label: "the owner's check runs", timeoutMs: 60_000 });
  assert.equal((await controller.api("plugins/example.hangs", { method: "DELETE", session: owner })).status, 200);
  isOver = true;
  assert.deepEqual(refusalOf(await leaving), [503, "not_assigned", undefined]);
});

/** Keeps the checks of a worker host waiting that `isHeld` names, until the function this returns is called. */
function hold(workerHost, isHeld = () => true) {
  const { invoke } = workerHost;
  const { promise, resolve } = Promise.withResolvers();
  const held = { count: 0, release: resolve };
  workerHost.invoke = async (work) => {
    if (work.invocationId.startsWith("check-") && isHeld(work)) {
      held.count += 1;
      await promise;
    }
    return invoke.call(workerHost, work);
  };
  return held;
}

test("an answer belongs to the server and to the version that gave it", async (t) => {
  const { controller, owner, server, scratch, servers, install, left, check } = await start(t);
  await install(writeChecked(scratch, PLUGIN));
  await settled(left, everywhere(STEP), "the first server says what is left");

  // An owner lets the Agent run beside another server. What the first one said is not said of it.
  const other = hold(server.agent.workerHost);
  servers.replaceEnvironment(SERVERS.a, "env-other");
  await server.agent.probeServer();
  const identity = { kind: "agent.identity", agentId: server.agentId, environmentId: "env-other" };
  await waitFor(async () => (await applyOwnerChange(controller, owner, identity)).body.outcome === "applied", { label: "the owner lets it run beside the other server", timeoutMs: 60_000 });
  await waitFor(async () => (await controller.api("pairings", { method: "POST", session: owner, body: { link: servers.link(SERVERS.a), environmentId: "env-other" } })).status === 201, { label: "the other server is paired", timeoutMs: 60_000 });
  await waitFor(() => other.count === 1, { label: "the other server is asked", timeoutMs: 60_000 });
  assert.deepEqual(await left(), [["controller", STEP], ["server-a", unknown("not_checked")]]);
  other.release();
  await settled(left, everywhere(STEP), "the other server says what is left");

  // A check of the version before an update is under way when the new version runs.
  const before = hold(controller.extensions.controllerWorkerHost, ({ packageDir }) => packageDir.includes("1.0.0"));
  const asked = [check({ kind: "controller" })];
  await waitFor(() => before.count === 1, { label: "the check of the version before runs", timeoutMs: 60_000 });
  await install(writeChecked(scratch, PLUGIN, { version: "2.0.0", body: `return [0, { state: "ready" }];` }));
  asked.push(check({ kind: "controller" }));
  const second = await Promise.race([asked[1].then(({ body }) => body.result), new Promise((late) => setTimeout(late, 30_000, "it waits for the version before"))]);
  before.release();
  assert.deepEqual(second, READY, "an owner who asks now does not get the answer of the version before");
  assert.deepEqual((await asked[0]).body.result, READY, "and neither does the one who asked before");
  await settled(left, everywhere(READY), "every place answers for the new version");
});

test("an answer with a character that nobody sees is not shown", async (t) => {
  const { scratch, install, check, left } = await start(t);
  await install(writeChecked(scratch, PLUGIN, { manifest: { places: ["controller"] }, body: `return [0, existsSync(helper) ? JSON.parse(readFileSync(helper, "utf8")) : { state: "ready" }];` }));
  await settled(left, [["controller", READY]], "the plugin was checked");
  const answered = async (answer) => {
    writeFileSync(helperOn(scratch, "controller"), JSON.stringify({ ...STEP, ...answer }));
    return (await check({ kind: "controller" })).body.result;
  };
  const seen = { text: "Größe, 设置 and “quotes” — all seen.", command: "example-links \\\n\tinstall --all" };
  assert.deepEqual(await answered(seen), { ...STEP, ...seen });
  for (const unseen of ["\u200b", "\u202e", "\u2066", "\u00a0", "\u2003", "\u2028", "\u0007", "\r", "\u00ad", "\u3164", "\u2800", "\ufe0f", "\u{e0041}"]) {
    assert.deepEqual(await answered({ command: `example-links${unseen}install` }), unknown("invalid_answer"), JSON.stringify(unseen));
  }
  for (const member of ["title", "text"]) assert.deepEqual(await answered({ [member]: "Install\u200b it" }), unknown("invalid_answer"), member);
});

test("a check ends after ten seconds on the Controller, and an Agent that never answers holds up no other plugin", async (t) => {
  const { controller, server, scratch, install, left } = await start(t);
  const { workerHost } = server.agent;
  const { invoke } = workerHost;
  workerHost.invoke = (work) => (work.pluginId === "example.hangs" ? new Promise(() => {}) : invoke.call(workerHost, work));
  await install(writeChecked(scratch, "example.hangs", { body: "for (;;);" }));
  await install(writeChecked(scratch, "example.works"));
  const began = Date.now();
  await settled(() => left("example.hangs"), everywhere(unknown("timeout")), "both gave up");
  assert.ok(Date.now() - began < 14_000);
  await settled(() => left("example.works"), everywhere(STEP), "the next plugin was checked");
  const { message } = controller.extensions.agents.transcripts().flatMap(({ frames }) => frames).find((frame) => frame.message.type === "check");
  assert.ok(Math.abs(Date.parse(message.deadlineAt) - began - 10_000) < 4_000, "the Agent is told when");
});

test("an Agent of the earlier protocol is not asked", async (t) => {
  const { controller, server, scratch, install, left, check } = await start(t, { protocolVersion: "1.3" });
  await install(writeChecked(scratch, PLUGIN));
  await settled(left, [["controller", STEP], ["server-a", unknown("agent_protocol")]], "the Controller says why it does not know");
  assert.deepEqual((await check(server.target)).body.result, unknown("agent_protocol"));
  assert.deepEqual(checksOn(scratch, server.agentId), []);
  assert.ok(!controller.extensions.agents.transcripts().some(({ frames }) => frames.some(({ message }) => message.type === "check")));
});
