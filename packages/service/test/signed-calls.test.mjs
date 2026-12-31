// The calls that the Controller signs for outside services: that a service with only the public key
// learns who began each one, that nothing but the Controller can say so, and that a limited
// connection refuses the others before they leave.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import { API_VERSION_HEADER, isApiValue, validatePluginManifest } from "@wyrd-company/kiroshi-service-contract";

import { formatMcpToolName, MCP_PATH } from "../src/mcp/index.mjs";
import { freePort, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, CONTRACT_HEADERS, enrollAndApproveAgent, installLocalPlugin, setPersonalPluginEnabled, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const SERVER = "http://127.0.0.1:45871";
const THREAD = { environmentId: "env-a", threadId: "thread-1" };
const CONTROLLER = { kind: "controller" };
const BESIDE_SERVER = { kind: "server", environmentId: "env-a" };
const TEAM = "example.team";
const NAMED = `plugin.invoke:${TEAM}`;

/** The rules of each connection that `example.team` declares. */
const CONNECTIONS = {
  votes: { signed: true, personOnly: true, controllerOnly: true },
  open: { signed: true },
  people: { personOnly: true },
  placed: { controllerOnly: true },
  plain: {},
};
const ACCESS = {
  [TEAM]: { required: ["connection.call"] },
  "example.front": { required: [NAMED, `connection.call:${TEAM}.votes`] },
  "example.outer": { required: ["plugin.invoke:example.front", "plugin.invoke:example.loose"] },
  // It asks for every plugin, and for one of them by its name as well.
  "example.loose": { required: ["plugin.invoke"], optional: [NAMED] },
};

const ask = (connection, payload = { for: "lunch" }) => ({ operation: "connection.call", input: { connection: `${TEAM}.${connection}`, action: "vote", payload } });
/** Runs a plugin with the host operations that it makes one after the other. */
const run = (pluginId, steps, target = CONTROLLER) => ({ operation: "plugin.invoke", input: { operation: `${pluginId}/v1/run`, target, input: { steps } } });

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-signed-calls-"));
const servers = createFakeServers();
let provider;
let controller;
let service;
let agent;
let ana;
let thread;
let checkCall;

/** A plugin that does what its input says, and that reports every outcome. By itself, it votes. */
function puppet(pluginId, { version = "1.0.0", access: { required, optional = [] } = ACCESS[pluginId] } = {}) {
  const shape = { input: { type: "object" }, result: { type: "object" }, access: [] };
  const job = (name, steps) => ({ name, operation: `${pluginId}/v1/run`, schedule: { intervalMs: 60_000 }, scope: "user", target: "controller", input: { steps } });
  const byItself = { signed: ask("open"), votes: ask("votes") };
  return writePluginPackage(
    join(scratch, `${pluginId}-${version}`),
    {
      name: `@example/${pluginId.replace(".", "-")}`,
      version,
      type: "module",
      kiroshi: {
        pluginId,
        hostApi: "^1.0.0",
        access: { required, optional },
        ...(pluginId === TEAM && { connections: Object.entries(CONNECTIONS).map(([name, rules]) => ({ name, title: name, actions: ["vote"], credential: false, ...rules })) }),
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.5",
          operations: [
            { name: `${pluginId}/v1/run`, ...shape, thread: "none", tool: { name: "run", target: "controller" } },
            ...(pluginId === TEAM ? [{ name: `${pluginId}/v1/on-thread`, ...shape, thread: "required" }] : []),
          ],
          ...(pluginId === TEAM && { jobs: [job("hourly", Object.values(byItself))], triggers: [{ name: "created", event: "thread.created", operation: `${pluginId}/v1/on-thread`, target: "controller" }] }),
          ...(pluginId === "example.front" && { jobs: [job("nested", [run(TEAM, Object.values(byItself))])] }),
        },
      },
    },
    {
      "backend.mjs": `
let steps;
const outcomes = [];
export const invoke = ({ input }) => {
  steps = [...(input.steps ?? ${JSON.stringify(Object.values(byItself))})];
  return [1, steps.shift()];
};
export const resume = (outcome) => {
  outcomes.push(outcome);
  return steps.length > 0 ? [1, steps.shift()] : [0, { outcomes }];
};
`,
    },
  );
}

const page = () => readFileSync(new URL("../../../docs/user/signed-calls.md", import.meta.url), "utf8");
/** The code of the guide, block by block. */
const codeOnPage = () => [...page().matchAll(/```js\n([\s\S]*?)```/gu)].map(([, code]) => code);

/** The example service of the documentation, as the page shows it. It knows the Controller's address and nothing secret. */
async function documentedCheck() {
  const file = join(scratch, "documented-check.mjs");
  writeFileSync(file, codeOnPage()[0]);
  return (await import(pathToFileURL(file))).createCallCheck;
}

/** The whole service of the guide, in one file as the page says, as a process of its own. */
async function startDocumentedService(t, kiroshi) {
  const file = join(scratch, "service.mjs");
  writeFileSync(file, codeOnPage().join("\n"));
  const port = await freePort();
  const running = spawn(process.execPath, [file], { env: { PATH: process.env.PATH, KIROSHI_URL: kiroshi, PORT: String(port) }, stdio: "ignore" });
  const isRunning = () => running.exitCode === null && running.signalCode === null;
  t.after(async () => {
    if (!isRunning()) return;
    running.kill();
    await once(running, "exit");
  });
  const isListening = () => new Promise((done) => { const socket = connect(port, "127.0.0.1", () => done(socket.end())).on("error", () => done(null)); });
  await waitFor(async () => !isRunning() || (await isListening()), { label: "the guide's service to listen", timeoutMs: 30_000 });
  assert.ok(isRunning(), "the guide's service ended by itself");
  return { url: `http://127.0.0.1:${port}/`, isRunning };
}

/** An outside service that records every request, and what the documented check makes of it. */
async function startOutsideService() {
  const requests = [];
  const hooks = { onRequest: null };
  const server = createServer(async (request, response) => {
    const body = await buffer(request);
    const { connection } = JSON.parse(body.toString());
    const entry = { headers: request.headers, body, call: connection === undefined ? null : await checkCall(connection)(request.headers, body) };
    requests.push(entry);
    await hooks.onRequest?.(entry);
    response.writeHead(200, { "Content-Type": "application/json" }).end('{"counted":true}');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}/votes`,
    hooks,
    /** What arrived while `act` ran, with what it returned. */
    async during(act) {
      requests.length = 0;
      const outcome = await act();
      return { outcome, arrived: [...requests] };
    },
    close: () => new Promise((done) => server.close(done)),
  };
}

let calls = 0;
const send = (session, pluginId, steps, target = CONTROLLER) => controller.v1("calls", { method: "POST", session, body: { callId: `signed-${(calls += 1)}`, operation: `${pluginId}/v1/run`, target, input: { steps } } });
/** Calls a tool through the MCP endpoint, as a coding agent does. */
const tool = async (session, pluginId, steps) => {
  const response = await fetch(new URL(MCP_PATH, controller.origin), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: (calls += 1), method: "tools/call", params: { name: formatMcpToolName(pluginId, "run"), arguments: { steps } } }),
  });
  return { body: (await response.json()).result.structuredContent };
};
const work = async (pluginId, job) => {
  const enabled = await controller.api("jobs", { method: "POST", session: ana, body: { pluginId, job, startAt: Date.now() + 1_000 } });
  assert.equal(enabled.status, 201, JSON.stringify(enabled.body));
  await controller.extensions.jobs.tick(Date.now() + 2_000);
  await controller.api(`jobs/${encodeURIComponent(enabled.body.instanceId)}`, { method: "DELETE", session: ana });
};
const createThread = async (threadId) => {
  servers.emit(SERVER, { threadId, kind: "thread.created", data: {} });
  await waitFor(() => controller.events.some((entry) => entry.trigger === "created" && entry.threadId === threadId), { label: "the trigger to run", timeoutMs: 30_000 });
};
const grants = (method, pluginId, access) => controller.api(`plugins/${pluginId}/grants`, { method, session: ana, body: { access } });
/** The outcome of each step, down through the calls that plugins made to each other. */
const outcomesOf = ({ body }) => (body.result?.outcomes ?? []).flatMap((outcome) => (outcome.result?.outcomes ? outcomesOf({ body: outcome }) : [outcome]));

before(async () => {
  provider = await startOidcProvider();
  servers.add(SERVER, THREAD.environmentId);
  servers.addThread(SERVER, THREAD.threadId, { title: "Lunch" });
  service = await startOutsideService();
  controller = await startController({ scratch, provider, connector: servers.connector, jobOptions: { tickIntervalMs: 0 }, workerLimits: { maxConcurrentPerUser: 16, maxConcurrentPerPlugin: 16 } });
  const createCallCheck = await documentedCheck();
  const checks = new Map();
  checkCall = (connection) => checks.get(connection) ?? checks.set(connection, createCallCheck({ kiroshi: controller.origin, connection })).get(connection);

  provider.setUser({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
  ana = (await signIn(controller, provider)).done.body.session;
  agent = await enrollAndApproveAgent({ scratch, controller, ownerSession: ana, serverUrl: SERVER, connector: servers.connector, name: "studio" });
  assert.equal((await controller.api("pairings", { method: "POST", session: ana, body: { link: servers.link(SERVER), environmentId: THREAD.environmentId } })).status, 201);

  const plugins = Object.keys(ACCESS);
  for (const pluginId of plugins) await installLocalPlugin(controller, ana, puppet(pluginId));
  await applyOwnerChange(controller, ana, { kind: "policy.put", policy: "team", plugins });
  for (const selector of [{ kind: "controller" }, { kind: "agent", agentId: agent.agentId }]) await applyOwnerChange(controller, ana, { kind: "binding.create", policy: "team", selector });
  await setPersonalPluginEnabled(controller, ana, Object.fromEntries(plugins.map((pluginId) => [pluginId, true])));
  for (const pluginId of plugins) assert.equal((await grants("POST", pluginId, ACCESS[pluginId].required)).status, 200);
  await waitFor(async () => (await controller.v1("assignment", { session: ana })).body.targets.every(({ plugins: placed }) => placed.length === plugins.length && placed.every(({ status }) => status === "active")), { label: "the plugins to run on both", timeoutMs: 30_000 });

  for (const name of Object.keys(CONNECTIONS)) {
    // An owner enters the address and nothing else.
    const entered = await controller.api(`plugins/${TEAM}/connections/${name}`, { method: "PUT", session: ana, body: { url: service.url }, headers: CONTRACT_HEADERS });
    assert.equal(entered.status, 200, JSON.stringify(entered.body));
    assert.deepEqual([entered.body.needsCredential, entered.body.credential], [false, null]);
  }
  const approved = await controller.api("thread-sessions", { method: "POST", session: ana, body: { ...THREAD, tools: plugins.map((pluginId) => ({ pluginId, tool: "run" })) } });
  assert.equal(approved.status, 201, JSON.stringify(approved.body));
  thread = approved.body.token;
});

after(async () => {
  await agent?.agent.stop();
  await controller?.stop();
  await service?.close();
  await provider?.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** Every way to begin a call at once, with what the service has to read. Each runs the steps in `example.team`. */
const BEGINNINGS = [
  ["a person", "person", "controller", (steps) => send(ana, TEAM, steps)],
  ["a person, through another plugin", "person", "controller", (steps) => send(ana, "example.front", [run(TEAM, steps)])],
  ["a person, through two other plugins", "person", "controller", (steps) => send(ana, "example.outer", [run("example.front", [run(TEAM, steps)])])],
  ["a person, beside a T3 Code server", "person", "server", (steps) => send(ana, TEAM, steps, BESIDE_SERVER)],
  ["a person, through another plugin beside a T3 Code server", "person", "server", (steps) => send(ana, "example.front", [run(TEAM, steps)], BESIDE_SERVER)],
  ["an agent's thread session", "agent", "controller", (steps) => send(thread, TEAM, steps)],
  ["an agent's thread session, through two other plugins", "agent", "controller", (steps) => send(thread, "example.outer", [run("example.front", [run(TEAM, steps)])])],
  ["an agent's thread session, through a plugin that may run every other", "agent", "controller", (steps) => send(thread, "example.loose", [run(TEAM, steps)])],
  ["an agent's thread session at the MCP endpoint", "agent", "controller", (steps) => tool(thread, TEAM, steps)],
  ["an agent at the MCP endpoint with a person's own session", "agent", "controller", (steps) => tool(ana, TEAM, steps)],
  ["an agent at the MCP endpoint with a person's own session, through another plugin", "agent", "controller", (steps) => tool(ana, "example.front", [run(TEAM, steps)])],
];

/** Three at a time, because each nested call has a worker of its own. */
async function eachBeginning(act) {
  const waiting = [...BEGINNINGS];
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (waiting.length > 0) await act(...waiting.shift());
  }));
}

test("a service with only the public key learns what began a call, and a limited connection serves only the calls it is for", async () => {
  const user = { issuer: provider.issuer, subject: "owner-1", name: "Ana" };
  const answers = new Map();
  const { arrived } = await service.during(() => eachBeginning(async (who, origin, place, begin) => void answers.set(who, await begin(["open", "votes", "people", "placed"].map((name) => ask(name, { who, name }))))));
  for (const [who, origin, place] of BEGINNINGS) {
    const answer = answers.get(who);
    const outcomes = outcomesOf(answer);
    const isPerson = origin === "person";
    const isController = place === "controller";
    const served = { open: true, votes: isPerson && isController, people: isPerson, placed: isController };
    assert.deepEqual(outcomes.map(({ error }) => error?.code), Object.values(served).map((isServed) => (isServed ? undefined : "denied")), `${who}: ${JSON.stringify(answer.body)}`);
    const { 2: people, 3: placed } = outcomes;
    if (!isPerson) assert.match(people.error.message, /only calls that a person began/u, who);
    if (!isController) assert.match(placed.error.message, /only calls that run on the Controller/u, who);

    const its = arrived.filter(({ body }) => JSON.parse(body.toString()).payload.who === who);
    assert.deepEqual(its.map(({ body }) => JSON.parse(body.toString()).payload.name), Object.keys(served).filter((name) => served[name]), `${who}: a refused call never leaves`);
    for (const { call } of its.filter((entry) => entry.call !== null)) {
      assert.ok(isApiValue("SignedCall", call), `${who}: ${JSON.stringify(call)}`);
      assert.deepEqual(call.caller, { origin, place, pluginId: TEAM, user }, who);
    }
    assert.deepEqual(its.filter(({ call }) => call !== null).map(({ call }) => call.connection), [`${TEAM}.open`, ...(served.votes ? [`${TEAM}.votes`] : [])], who);
  }
});

test("a person's job is never a person, and reaches no connection for people", async () => {
  const user = { issuer: provider.issuer, subject: "owner-1", name: "Ana" };
  for (const [who, act] of [["a job", () => work(TEAM, "hourly")], ["a job, through another plugin", () => work("example.front", "nested")]]) {
    const { arrived } = await service.during(act);
    assert.deepEqual(arrived.map(({ call }) => [call?.connection, call?.caller]), [[`${TEAM}.open`, { origin: "job", place: "controller", pluginId: TEAM, user }]], who);
  }
});

test("what a thread or the team does by itself reaches no connection that is told whose call it is", async () => {
  const { dispatcher } = controller.extensions;
  const names = ["open", "people", "plain"];
  const steps = names.map((name) => ask(name));
  const itsOwn = { operation: `${TEAM}/v1/run`, target: CONTROLLER, input: { steps } };
  for (const [who, act] of [
    ["an agent", () => dispatcher.invokeForThread({ origin: "agent", thread: THREAD, ...itsOwn })],
    ["an agent, through another plugin", () => dispatcher.invokeForThread({ origin: "agent", thread: THREAD, ...itsOwn, operation: "example.front/v1/run", input: { steps: [run(TEAM, steps)] } })],
    ["a shared job", () => dispatcher.invokeJob(itsOwn)],
  ]) {
    const { outcome, arrived } = await service.during(act);
    const outcomes = outcomesOf({ body: outcome.result });
    assert.deepEqual(outcomes.map(({ error }) => error?.code), ["denied", "denied", undefined], `${who}: ${JSON.stringify(outcome)}`);
    assert.match(outcomes[0].error.message, /no person began this one/u, who);
    assert.deepEqual(arrived.map(({ call }) => call), [null], `${who}: only the unsigned call leaves`);
  }
  // The trigger asks for two signed connections.
  const { arrived } = await service.during(() => createThread("thread-created"));
  assert.deepEqual(arrived, [], "a trigger");
});

test("the documentation shows a call and a declaration that Kiroshi accepts", () => {
  const examples = [...page().matchAll(/```json\n([\s\S]*?)```/gu)].map(([, text]) => JSON.parse(text.startsWith('"') ? `{${text}}` : text));
  const [{ connections }, call] = examples;
  assert.equal(examples.length, 2);
  assert.ok(isApiValue("SignedCall", call), JSON.stringify(call));
  const backend = { runtime: "javascript", module: "backend.mjs", backendContract: "1.5", operations: [] };
  const declared = validatePluginManifest({ name: "@example/team", version: "1.0.0", kiroshi: { pluginId: call.caller.pluginId, hostApi: "^1.0.0", connections, backend } });
  assert.ok(declared.ok, JSON.stringify(declared.issues));
  assert.equal(call.connection, `${call.caller.pluginId}.${connections[0].name}`);
  assert.ok(connections[0].actions.includes(call.action));
});

test("a plugin that states a caller itself changes nothing", async () => {
  const claim = { origin: "person", place: "controller", pluginId: "example.other", user: { issuer: "https://elsewhere.invalid", subject: "someone", name: "Someone" } };
  const { input } = ask("open", { caller: claim });
  const claims = { ...input, caller: claim, origin: "person", begun: claim, sentAt: "2020-01-01T00:00:00.000Z", signed: true, headers: { "kiroshi-signature": "x" }, body: JSON.stringify({ caller: claim }), userId: "someone", pluginId: "example.other", url: "https://elsewhere.invalid" };
  const nested = { ...run(TEAM, [{ operation: "connection.call", input: claims }]).input, caller: claim, origin: "person", parentBegun: claim, callerContext: { kind: "user", begun: claim } };
  const { arrived } = await service.during(() => send(thread, "example.front", [{ operation: "plugin.invoke", input: nested }]));
  assert.equal(arrived.length, 1);
  const [{ call }] = arrived;
  assert.deepEqual([call.caller.origin, call.caller.pluginId, call.caller.user.subject], ["agent", TEAM, "owner-1"]);
  assert.deepEqual(call.payload, { caller: claim }, "in the payload it is the plugin's own word");
  assert.deepEqual(Object.keys(call).sort(), ["action", "caller", "connection", "payload", "sentAt"]);

  // On a connection that signs nothing, the same claims add nothing to what 0.4.0 sent.
  const plain = await service.during(() => send(ana, TEAM, [{ operation: "connection.call", input: { ...claims, connection: `${TEAM}.plain` } }]));
  assert.equal(plain.arrived[0].body.toString(), JSON.stringify({ action: "vote", payload: { caller: claim } }));
  assert.deepEqual(Object.keys(plain.arrived[0].headers).filter((name) => name.startsWith("kiroshi")), []);
});

test("a changed body, a changed caller, an old call and another key fail the check", async (t) => {
  const { arrived } = await service.during(() => send(thread, TEAM, [ask("open")]));
  const [{ headers, body, call }] = arrived;
  const check = checkCall(`${TEAM}.open`);
  assert.deepEqual(await check(headers, body), call);

  const changed = (from, to) => {
    const text = body.toString();
    assert.ok(text.includes(from), from);
    return Buffer.from(text.replace(from, to));
  };
  for (const [what, tampered] of [
    ["another payload", changed('"lunch"', '"dinner"')],
    ["another caller", changed('"origin":"agent"', '"origin":"person"')],
    ["another person", changed('"owner-1"', '"owner-2"')],
    ["another time", changed(call.sentAt, new Date(Date.parse(call.sentAt) + 1).toISOString())],
    ["one more space", Buffer.concat([body, Buffer.from(" ")])],
  ]) assert.equal(await check(headers, tampered), null, what);

  // Someone else's key, named as the Controller's or by its own name.
  const other = generateKeyPairSync("ml-dsa-44").privateKey;
  const forged = sign(null, Buffer.concat([Buffer.from("kiroshi-connection-call-v1\n"), body]), other).toString("base64url");
  for (const fingerprint of [headers["kiroshi-signing-key"], "0000 0000 0000 0000 0000 0000", undefined]) assert.equal(await check({ "kiroshi-signing-key": fingerprint, "kiroshi-signature": forged }, body), null);
  assert.equal(await check({ "kiroshi-signing-key": headers["kiroshi-signing-key"] }, body), null, "no signature");
  // The key signs Desktop's assets too, so the signature is for these bytes only with what they are for.
  assert.equal(verify(null, body, controller.identity.key, Buffer.from(headers["kiroshi-signature"], "base64url")), false);

  assert.equal(await checkCall(`${TEAM}.votes`)(headers, body), null, "it was sent on another connection");

  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(call.sentAt) + 59_000 });
  assert.deepEqual(await check(headers, body), call);
  t.mock.timers.setTime(Date.parse(call.sentAt) + 61_000);
  assert.equal(await check(headers, body), null, "it is older than a minute");
});

test("a person began a nested call only when each plugin on the way was allowed to run the next one by its name", async () => {
  const votes = [ask("open"), ask("votes"), ask("people"), ask("plain")];
  for (const [way, pluginId, steps] of [
    ["the only step", "example.loose", [run(TEAM, votes)]],
    ["the second step of two", "example.outer", [run("example.loose", [run(TEAM, votes)])]],
    ["the first step of two", "example.loose", [run("example.front", [run(TEAM, votes)])]],
  ]) {
    const { outcome, arrived } = await service.during(() => send(ana, pluginId, steps));
    const outcomes = outcomesOf(outcome);
    assert.deepEqual(outcomes.map(({ error }) => error?.code), ["denied", "denied", "denied", undefined], `${way}: ${JSON.stringify(outcome.body)}`);
    assert.match(outcomes[0].error.message, /plugin\.invoke:<plugin ID>/u, way);
    assert.deepEqual(arrived.map(({ call }) => call), [null], `${way}: only the connection that says nothing about its caller is called`);
  }

  // A plugin may not run another one at all without either permission.
  const refused = await service.during(() => send(ana, "example.front", [run("example.outer", [])]));
  assert.deepEqual([refused.outcome.body.error.code, refused.outcome.body.error.reason, refused.arrived.length], ["interrupted", "access_revoked", 0]);
});

test("a person who takes the named permission back while a call is under way began nothing that follows", async () => {
  assert.equal((await grants("POST", "example.loose", ["plugin.invoke", NAMED])).status, 200);
  const takeBack = (pluginId) => {
    service.hooks.onRequest = async () => {
      service.hooks.onRequest = null;
      assert.equal((await grants("DELETE", pluginId, [NAMED])).status, 200);
    };
  };
  try {
    // It may still run every plugin, so the call goes on without anyone to state.
    takeBack("example.loose");
    const goesOn = await service.during(() => send(ana, "example.loose", [run(TEAM, [ask("votes"), ask("votes"), ask("open"), ask("plain")])]));
    assert.deepEqual(outcomesOf(goesOn.outcome).map(({ error }) => error?.code), [undefined, "denied", "denied", undefined], JSON.stringify(goesOn.outcome.body));
    assert.deepEqual(goesOn.arrived.map(({ call }) => call?.caller.origin), ["person", undefined]);

    // It may run no other plugin any more, so everything stops.
    takeBack("example.front");
    const stops = await service.during(() => send(ana, "example.front", [run(TEAM, [ask("votes"), ask("votes")])]));
    assert.deepEqual([stops.outcome.body.error.code, stops.outcome.body.error.reason, stops.arrived.length], ["interrupted", "access_revoked", 1]);
  } finally {
    service.hooks.onRequest = null;
    await grants("POST", "example.front", [NAMED]);
  }
});

test("what a person allows in the middle of a nested call counts for the next one", async () => {
  const give = () => grants("POST", "example.loose", [NAMED]);
  const takeBack = () => grants("DELETE", "example.loose", [NAMED]);
  const during = (change) => {
    service.hooks.onRequest = async () => {
      service.hooks.onRequest = null;
      await change();
    };
  };
  const origins = ({ arrived }) => arrived.map(({ call }) => call?.caller.origin);
  try {
    await takeBack();
    during(give);
    const given = await service.during(() => send(ana, "example.loose", [run(TEAM, [ask("plain"), ask("votes"), ask("open"), ask("people")]), run(TEAM, [ask("votes")])]));
    assert.deepEqual(outcomesOf(given.outcome).map(({ error }) => error?.code), [undefined, "denied", "denied", "denied", undefined], JSON.stringify(given.outcome.body));
    assert.deepEqual(origins(given), [undefined, "person"], "the second nested call began with the permission");

    during(async () => {
      await takeBack();
      await give();
    });
    const givenBack = await service.during(() => send(ana, "example.loose", [run(TEAM, [ask("votes"), ask("votes")]), run(TEAM, [ask("votes")])]));
    assert.deepEqual(outcomesOf(givenBack.outcome).map(({ error }) => error?.code), [undefined, "denied", undefined], JSON.stringify(givenBack.outcome.body));
  } finally {
    service.hooks.onRequest = null;
    await takeBack();
  }
});

test("an agent's call in the middle of a person's is the agent's", async () => {
  let agentsOwn;
  service.hooks.onRequest = async ({ call }) => {
    if (call.caller.origin === "person" && agentsOwn === undefined) agentsOwn = await tool(thread, "example.front", [run(TEAM, [ask("open"), ask("votes")])]);
  };
  try {
    const { outcome, arrived } = await service.during(() => send(ana, "example.front", [run(TEAM, [ask("votes"), ask("open")])]));
    assert.deepEqual(arrived.map(({ call }) => [call.connection, call.caller.origin]), [[`${TEAM}.votes`, "person"], [`${TEAM}.open`, "agent"], [`${TEAM}.open`, "person"]]);
    assert.deepEqual([outcomesOf(outcome), outcomesOf(agentsOwn)].map((outcomes) => outcomes.map(({ error }) => error?.code)), [[undefined, undefined], [undefined, "denied"]]);
  } finally {
    service.hooks.onRequest = null;
  }
});

test("the Controller sends a signed call itself, so a T3 Code server's machine never holds one", async () => {
  const performed = () => agent.agent.transcripts().flatMap(({ frames }) => frames).filter(({ message }) => message.type === "host_perform").map(({ message }) => message.authorization);
  const before = performed().length;
  const { arrived } = await service.during(() => send(ana, TEAM, [ask("open"), ask("plain")], BESIDE_SERVER));
  assert.equal(arrived.length, 2);
  assert.deepEqual(performed().slice(before).map(({ connection }) => connection), [`${TEAM}.plain`]);
  assert.equal(JSON.stringify(agent.agent.transcripts()).includes(arrived[0].headers["kiroshi-signature"]), false);
});

test("anyone can read the public key, and only an API version that has them reads the rules of a connection", async () => {
  const key = await controller.api("v1/signing-key", { originHeader: null, headers: CONTRACT_HEADERS });
  assert.equal(key.status, 200);
  assert.ok(isApiValue("SigningKey", key.body), JSON.stringify(key.body));
  assert.deepEqual([key.body.fingerprint, key.body.publicKey], [controller.identity.fingerprint, controller.identity.publicKey]);
  assert.equal(JSON.stringify(key.body).includes("PRIVATE"), false);
  assert.equal((await controller.api("v1/signing-key", { headers: { [API_VERSION_HEADER]: "1.3" } })).body.error.code, "unsupported_version");

  const path = `plugins/${TEAM}/connections`;
  const rules = async (version, options) => {
    const { body } = await controller.api(options ? `${path}/votes` : path, { session: ana, headers: { [API_VERSION_HEADER]: version }, ...options });
    const { signed, personOnly, controllerOnly } = options ? body : body.connections.find(({ name }) => name === "votes");
    return { signed, personOnly, controllerOnly };
  };
  const none = { signed: undefined, personOnly: undefined, controllerOnly: undefined };
  const enter = { method: "PUT", body: { url: service.url } };
  assert.deepEqual(await rules("1.4"), CONNECTIONS.votes);
  assert.deepEqual(await rules("1.4", enter), CONNECTIONS.votes);
  assert.deepEqual([await rules("1.3"), await rules("1.3", enter), await rules("1.3", { method: "DELETE" })], [none, none, none]);
  assert.deepEqual(await rules("1.4", enter), CONNECTIONS.votes);
});

test("an owner limits a connection for every plugin to one plugin, to people and to the Controller, and has its calls signed", async () => {
  const register = (more) => controller.api("connections", { method: "POST", session: ana, body: { name: "shared", url: service.url, allowedActions: ["vote"], ...more } });
  for (const wrong of [{ signed: "yes" }, { personOnly: 1 }, { controllerOnly: null }, { onlyPlugin: "Not A Plugin" }]) assert.equal((await register(wrong)).body.error?.reason, "malformed_request", JSON.stringify(wrong));

  const before = await register({});
  assert.deepEqual(before.body, { name: "shared", url: service.url, allowedActions: ["vote"], hasCredentials: false }, "a connection without rules is what it was");
  const all = { signed: true, personOnly: true, controllerOnly: true, onlyPlugin: TEAM };
  assert.deepEqual((await register(all)).body, { ...before.body, ...all });
  assert.deepEqual((await controller.api("connections", { session: ana })).body.connections, [{ ...before.body, ...all }]);

  const vote = [{ operation: "connection.call", input: { connection: "shared", action: "vote" } }];
  const { outcome, arrived } = await service.during(async () => (await Promise.all([send(ana, TEAM, vote), send(thread, TEAM, vote), send(ana, TEAM, vote, BESIDE_SERVER)])).flatMap(outcomesOf));
  assert.deepEqual(outcome.map(({ error }) => error?.code), [undefined, "denied", "denied"], JSON.stringify(outcome));
  assert.deepEqual(arrived.map(({ call }) => [call.connection, call.payload, call.caller.origin]), [["shared", null, "person"]]);

  await register({ ...all, onlyPlugin: "example.front" });
  const [wrongPlugin] = outcomesOf(await send(ana, TEAM, vote));
  assert.match(wrongPlugin.error.message, /serves only the plugin `example\.front`/u);
});

test("the guide's service runs as the page shows it, serves only its own plugin, and goes on when Kiroshi gives no key", async (t) => {
  let isKeyThere = false;
  const kiroshi = createServer(async (request, response) => {
    if (!isKeyThere) return response.writeHead(503).end();
    const key = await controller.api(request.url.replace("/api/", ""), { headers: { [API_VERSION_HEADER]: request.headers[API_VERSION_HEADER.toLowerCase()] } });
    response.writeHead(key.status, { "Content-Type": "application/json" }).end(JSON.stringify(key.body));
  });
  await new Promise((done) => kiroshi.listen(0, "127.0.0.1", done));
  t.after(() => {
    kiroshi.closeAllConnections();
    return new Promise((done) => kiroshi.close(done));
  });
  const documented = await startDocumentedService(t, `http://127.0.0.1:${kiroshi.address().port}`);
  const own = `plugins/${TEAM}/connections/votes`;
  const enter = (url) => controller.api(own, { method: "PUT", session: ana, body: { url }, headers: CONTRACT_HEADERS });
  t.after(async () => {
    await controller.api(`connections/${TEAM}.votes`, { method: "DELETE", session: ana });
    await enter(service.url);
  });
  const outcome = async (session, pluginId) => outcomesOf(await send(session, pluginId, [ask("votes")]))[0];
  const refusedWith = (status) => ({ error: { code: "backend_failed", message: `External connection \`${TEAM}.votes\` answered with status ${status}.` } });

  assert.equal((await enter(documented.url)).status, 200);
  assert.deepEqual(await outcome(ana, TEAM), refusedWith(503));
  assert.ok(documented.isRunning(), "a key that it cannot read ended the service");
  isKeyThere = true;
  assert.deepEqual(await outcome(ana, TEAM), { result: { votedBy: "Ana" } });
  assert.equal((await fetch(documented.url, { method: "POST", body: "{}" })).status, 401);

  // An owner gives the plugin's connection up and registers one of the same name for every plugin.
  assert.equal((await controller.api(own, { method: "DELETE", session: ana, headers: CONTRACT_HEADERS })).status, 200);
  const shared = await controller.api("connections", { method: "POST", session: ana, body: { name: `${TEAM}.votes`, url: documented.url, allowedActions: ["vote"], signed: true } });
  assert.equal(shared.status, 201, JSON.stringify(shared.body));
  assert.deepEqual(await outcome(ana, TEAM), { result: { votedBy: "Ana" } });
  assert.deepEqual(await outcome(ana, "example.front"), refusedWith(403), "the signature is valid, and another plugin's");
  assert.deepEqual(await outcome(thread, TEAM), refusedWith(403), "an agent's");
});

test("a permission from before an update counts only while the plugin still asks for it", async () => {
  assert.equal((await grants("POST", "example.loose", [NAMED])).status, 200);
  const votes = () => service.during(() => send(ana, "example.loose", [run(TEAM, [ask("votes")])]));
  assert.equal((await votes()).arrived.length, 1);
  const directory = puppet("example.loose", { version: "1.1.0", access: { required: ["plugin.invoke"] } });
  const { body: staged } = await controller.api("plugins/stage", { method: "POST", session: ana, body: { kind: "local", directory } });
  const updated = await controller.api("plugins/trust", { method: "POST", session: ana, body: { stagedId: staged.stagedId, confirm: staged.targetExposure } });
  assert.equal(updated.status, 201, JSON.stringify(updated.body));
  const { outcome, arrived } = await votes();
  assert.deepEqual([outcomesOf(outcome).map(({ error }) => error?.code), arrived.length], [["denied"], 0], JSON.stringify(outcome.body));
});
