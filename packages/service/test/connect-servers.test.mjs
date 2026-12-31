// Connecting a person's T3 Code servers by itself: the front end's own runtime in a window with several
// servers, against a real Controller and Agents. The test plays T3 Code, which makes the pairing links.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import WebSocket from "ws";

import { add, requestFor, SERVERS, stage, world, writePlugin } from "./support/adding.mjs";
import { APP } from "./support/extensions.mjs";
import { applyOwnerChange, waitFor } from "./support/policy-helpers.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-connect-servers-"));
let runtime;
before(async () => {
  cpSync(new URL("../../frontend-extensions/src/", import.meta.url), join(scratch, "frontend-extensions"), { recursive: true });
  for (const file of ["registry-store.ts", "activation.ts"]) cpSync(new URL(`../../../derivation/web/kiroshi/${file}`, import.meta.url), join(scratch, "host", file));
  runtime = await import(pathToFileURL(join(scratch, "host", "activation.ts")).href);
});
after(() => rmSync(scratch, { recursive: true, force: true }));

const settle = (ms = 150) => new Promise((done) => setTimeout(done, ms));

/** A Controller with an owner, Ben, and two T3 Code servers whose Agents an owner approved. */
async function team(t, { agents = ["a", "b"] } = {}) {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const ben = await here.session(controller, "member-1", "Ben");
  const running = {};
  for (const name of agents) running[name] = await here.agent(controller, owner, name);
  /** Adds a plugin that runs in `places`, everywhere unless Agents are named, and is on for everyone or for nobody. */
  const install = async (pluginId, { places = "everywhere", use = "off", manifest = {} } = {}) => {
    const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { name: `@example/${pluginId.replace(".", "-")}`, pluginId, manifest: { places: ["server"], access: { required: [] }, ...manifest }, backend: { operations: [{ name: `${pluginId}/v1/where`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" }] } }) });
    const added = await add(controller, owner, requestFor(staged, `add-${pluginId}`, places === "everywhere" ? places : places.map((name) => ({ kind: "agent", agentId: running[name].agentId })), use));
    assert.equal(added.status, 201, JSON.stringify(added.body));
  };
  /** Turns plugins on or off as Settings does. */
  const turn = async (session, plugins) => {
    const { body } = await controller.api("configuration", { session });
    const saved = await controller.api("configuration/personal", { method: "PUT", session, body: { expectedRevision: body.personal.revision, layers: [{ id: "personal", name: "Personal", plugins: { ...body.personal.layers[0]?.plugins, ...Object.fromEntries(Object.entries(plugins).map(([id, enabled]) => [id, { enabled }])) } }] } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
  };
  const paired = async (session) => (await controller.api("pairings", { session })).body.pairings.map(({ environmentId }) => environmentId).sort();
  const call = async (session, pluginId, name) => (await controller.v1("calls", { method: "POST", session, body: { callId: crypto.randomUUID(), operation: `${pluginId}/v1/where`, target: { kind: "server", environmentId: `env-${name}` }, input: {} } })).body;
  return { here, controller, owner, ben, running, install, turn, paired, call };
}

/** A T3 Code window with these servers. `refuse` answers why T3 Code makes no link, `slow` waits before it makes one, `spent` makes one that no longer works, and `send` sends each request. */
async function openWindow(t, { here, controller }, session, { servers = ["a", "b"], offline = [], refuse = () => null, slow = () => {}, spent = false, send = fetch } = {}) {
  const window = { links: [], tokens: [], requests: [] };
  window.activation = runtime.createLiveActivation({
    storage: null,
    webSocket: (url) => new WebSocket(url, { headers: { Origin: APP } }),
    onDefinitionsChange: () => {},
    reconnectBaseMs: 50,
    fetch: async (input, init = {}) => {
      const url = String(input);
      window.requests.push({ url, body: init.body, limited: init.signal !== undefined });
      if (url.startsWith("/")) return new Response(JSON.stringify({ kind: "kiroshi-service-configuration", version: 1, origin: controller.origin, apiUrl: `${controller.origin}/api/`, eventsUrl: `${controller.origin.replace("http", "ws")}/ws` }), { headers: { "Content-Type": "application/json" } });
      return send(url, { ...init, headers: { Origin: APP, ...init.headers } });
    },
  });
  t.after(() => window.activation.close());
  const makeLink = async (environmentId) => {
    window.links.push(environmentId);
    await slow();
    const refused = refuse(environmentId);
    if (refused) throw refused;
    const link = spent ? `${SERVERS[environmentId.slice("env-".length)]}/pair#token=spent` : here.servers.link(SERVERS[environmentId.slice("env-".length)]);
    window.tokens.push(link.split("#token=")[1]);
    return link;
  };
  window.has = (names, without = []) => window.activation.setServers(names.map((name) => ({ environmentId: `env-${name}`, label: `Server ${name.toUpperCase()}`, connected: !without.includes(name) })), makeLink);
  window.has(servers, offline);
  window.stands = () => Object.fromEntries(window.activation.getState().serverConnections.map(({ environmentId, state }) => [environmentId, state]));
  window.says = (environmentId, state) => waitFor(() => window.stands()[environmentId] === state, { label: `${environmentId} is ${state}, not ${JSON.stringify(window.stands())}` });
  if (session) assert.equal(await window.activation.setSession(session), true);
  return window;
}

test("a comma in a T3 Code environment ID does not join two servers into one", async (t) => {
  const here = await team(t, { agents: [] });
  const window = await openWindow(t, here, here.ben, { servers: ["a,env-b"] });
  const requested = () => window.requests.filter(({ url }) => url.includes("/frontend/activation")).map(({ body }) => JSON.parse(body).servers);
  assert.deepEqual(requested().at(-1), ["env-a,env-b"]);
  window.has(["a", "b"]);
  await waitFor(() => requested().at(-1)?.length === 2, { label: "the new server list refreshes activation" });
  assert.deepEqual(requested().at(-1), ["env-a", "env-b"]);
});

test("a server whose ID leaves no room for more in a request holds up neither the plugins nor the other servers", async (t) => {
  const here = await team(t);
  await here.install("example.probe", { use: "on" });
  // The longest IDs that T3 Code may give, more than one request takes. Taken in their order, three of them and the filler leave no room for "a".
  const long = ["1", "2", "3", "4"].map((end) => "🧵".repeat(4_091) + end);
  const window = await openWindow(t, here, here.ben, { servers: [...long, "x".repeat(25), "a", "b"] });
  await waitFor(async () => (await here.paired(here.ben)).length === 2, { label: "both ordinary servers are connected" });
  const { status, lastError } = window.activation.getState();
  assert.deepEqual([status, lastError], ["signed-in", null]);
  const { servers } = JSON.parse(window.requests.findLast(({ url }) => url.endsWith("/frontend/activation")).body);
  assert.deepEqual(servers.slice(-2), ["env-a", "env-b"]);
  assert.ok(servers.length > 2, "it names what fits");
});

test("turning a plugin on connects the server it runs on, and nothing else", async (t) => {
  const here = await team(t);
  await here.install("example.probe", { places: ["a"] });
  const window = await openWindow(t, here, here.ben);
  await settle();
  assert.deepEqual([window.links, window.stands()], [[], {}], "a window without such a plugin makes no link");

  await here.turn(here.ben, { "example.probe": true });
  await waitFor(async () => (await here.paired(here.ben)).length === 1, { label: "the server is connected" });
  await waitFor(async () => (await here.call(here.ben, "example.probe", "a")).result?.version === "1.0.0", { label: "the plugin answers there" });
  await waitFor(() => Object.keys(window.stands()).length === 0, { label: "the window hears of it" });
  await settle();
  assert.deepEqual([window.links, await here.paired(here.ben), await here.paired(here.owner)], [["env-a"], ["env-a"], []]);

  // The link's token went to the Controller in the body of one request, and is nowhere else.
  const [token] = window.tokens;
  const carried = window.requests.filter((request) => JSON.stringify(request).includes(token));
  assert.deepEqual(carried.map(({ url }) => url), [`${here.controller.origin}/api/pairings`]);
  assert.ok(!carried[0].url.includes(token));
  assert.deepEqual([carried[0].limited, window.requests.some(({ url, limited }) => url.includes("/frontend/activation") && !limited)], [false, false], "nobody waits for this one, so it may take its time");
  assert.ok(!JSON.stringify([window.activation.getState(), here.controller.events]).includes(token), "neither the state that plugins can read nor a log has it");

  // A server that is connected is left alone, by another window too.
  const another = await openWindow(t, here, here.ben);
  await settle();
  assert.deepEqual([another.links, another.stands()], [[], {}]);
});

test("a plugin that an owner turned on for everyone connects at sign-in, and in an open window when it arrives", async (t) => {
  const here = await team(t);
  await here.install("example.probe", { use: "on" });
  const window = await openWindow(t, here, here.ben, { servers: ["a"] });
  await waitFor(async () => (await here.paired(here.ben)).length === 1, { label: "the window's server is connected" });
  await settle();
  assert.deepEqual([window.links, await here.paired(here.ben)], [["env-a"], ["env-a"]], "server B runs the plugin and is not in this window");

  // The window gets the other server, and an owner's own window hears of a plugin that is added while it is open.
  window.has(["a", "b"]);
  await waitFor(async () => (await here.paired(here.ben)).length === 2, { label: "the other server is connected" });
  await here.turn(here.owner, { "example.probe": false });
  const owners = await openWindow(t, here, here.owner);
  await here.install("example.second", { places: ["b"], use: "on" });
  await waitFor(async () => (await here.paired(here.owner)).length === 1, { label: "the owner's server is connected" });
  assert.deepEqual([owners.links, await here.paired(here.owner)], [["env-b"], ["env-b"]]);
});

test("a connection that somebody ended stays ended until the person turns a plugin on that runs there", async (t) => {
  const here = await team(t);
  await here.install("example.probe", { places: ["a"], use: "on" });
  await here.install("example.elsewhere", { places: ["b"] });
  const window = await openWindow(t, here, here.ben);
  const connected = (yes) => waitFor(async () => (await here.paired(here.ben)).includes("env-a") === yes, { label: yes ? "server A is connected" : "server A is not connected" });
  await connected(true);
  const endings = {
    async "in T3 Code"() {
      for (const { sessionId } of here.here.servers.sessions(SERVERS.a)) here.here.servers.revoke(SERVERS.a, sessionId);
      // The stock server closes the connections of a session that it revokes.
      here.here.servers.stop(SERVERS.a);
      here.here.servers.start(SERVERS.a);
    },
    async "through the API"() {
      assert.equal((await here.controller.api("pairings/env-a", { method: "DELETE", session: here.ben })).status, 200);
    },
  };
  for (const [how, end] of Object.entries(endings)) {
    window.links.length = 0;
    await end();
    await window.says("env-a", "ended");
    await here.turn(here.ben, { "example.elsewhere": true });
    await waitFor(async () => (await here.paired(here.ben)).includes("env-b"), { label: "server B is connected" });
    const next = await openWindow(t, here, here.ben);
    await next.says("env-a", "ended");
    await settle();
    assert.deepEqual([window.links.filter((id) => id === "env-a"), next.links, await here.paired(here.ben)], [[], [], ["env-b"]], `ended ${how}`);
    next.activation.close();

    await here.turn(here.ben, { "example.probe": false });
    await here.turn(here.ben, { "example.probe": true });
    await connected(true);
    await here.turn(here.ben, { "example.elsewhere": false });
  }
});

test("a server that cannot be connected says why, is not tried again and again, and connects when that changes", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  let refusal = new runtime.LinkRefused("The authenticated token is missing the required scope: access:write.", true);
  const window = await openWindow(t, here, here.ben, { servers: ["a"], refuse: () => refusal });
  await window.says("env-a", "no_access");
  // Other people's changes reach the window and change nothing about this server.
  await here.turn(here.owner, { "example.probe": false });
  for (let times = 0; times < 3; times += 1) {
    await window.activation.refresh();
    await settle();
  }
  assert.deepEqual(window.links, ["env-a"], "one attempt");

  // T3 Code loses its connection to the server, and gets it back with another access.
  window.has(["a"], ["a"]);
  await window.says("env-a", "server_offline");
  refusal = new Error("Network request failed.");
  window.has(["a"]);
  await window.says("env-a", "failed");
  assert.equal(window.activation.getState().serverConnections[0].message, "Network request failed.");
  await window.activation.refresh();
  assert.equal(window.links.length, 2);

  // The Agent goes away before it gets the link. The window tries once more when it is back.
  refusal = null;
  await here.running.a.agent.stop();
  window.has(["a"], ["a"]);
  window.has(["a"]);
  await window.says("env-a", "agent_disconnected");
  await window.activation.refresh();
  assert.equal(window.links.length, 3);
  const { startAgent } = await import("../src/agent/runtime.mjs");
  const back = await startAgent(here.running.a.config, { connector: here.here.servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250 });
  t.after(() => back.stop());
  await waitFor(async () => (await here.paired(here.ben)).length === 1, { label: "the server is connected" });
  assert.equal(window.links.length, 4);
});

test("a server that its Agent cannot reach connects when it answers again", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  // The Agent notices this through the owner's connection. Ben has none yet.
  await openWindow(t, here, here.owner, { servers: ["a"] });
  await waitFor(async () => (await here.paired(here.owner)).length === 1, { label: "the owner is connected" });
  here.here.servers.stop(SERVERS.a);
  await waitFor(() => here.running.a.agent.status().server.state === "unavailable", { label: "the Agent notices" });
  const window = await openWindow(t, here, here.ben, { servers: ["a"] });
  await window.says("env-a", "server_unavailable");
  // From here on, only an event makes the window ask again.
  await waitFor(() => window.activation.getState().eventsConnected, { label: "the window hears events" });
  await settle();
  here.here.servers.start(SERVERS.a);
  await waitFor(async () => (await here.paired(here.ben)).length === 1, { label: "Ben is connected" });
  assert.deepEqual(window.links, ["env-a"]);
});

test("a server whose Agent waits for approval says so, and connects after it", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  const { agentId } = await here.here.waiting(here.controller, "b");
  const window = await openWindow(t, here, here.ben, { servers: ["b"] });
  await window.says("env-b", "agent_pending");
  assert.deepEqual(window.links, []);
  assert.equal((await applyOwnerChange(here.controller, here.owner, { kind: "agent.approve", agentId })).status, 200);
  await waitFor(async () => (await here.paired(here.ben)).length === 1, { label: "the server is connected" });
  assert.deepEqual(window.links, ["env-b"]);
});

test("a link that is ready after the person signed out or turned the plugin off goes nowhere", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  for (const change of [(window) => window.activation.signOut(), () => here.turn(here.ben, { "example.probe": false })]) {
    let release;
    const held = new Promise((done) => (release = done));
    const session = await here.here.session(here.controller, "member-1", "Ben");
    const window = await openWindow(t, here, session, { servers: ["a"], slow: () => held });
    await waitFor(() => window.links.length === 1, { label: "T3 Code is asked for a link" });
    await change(window);
    await waitFor(() => Object.keys(window.stands()).length === 0, { label: "the window lets go of the server" });
    release();
    await settle();
    assert.deepEqual([window.tokens.length, window.requests.some(({ url }) => url.endsWith("/pairings"))], [1, false]);
    window.activation.close();
  }
});

test("a link that is ready after another account signed in, or after its server left the window, goes nowhere", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  await here.turn(here.owner, { "example.probe": false });
  // The Controller's next answer is late, so the window itself has to know.
  const changes = {
    "another account": (window) => void window.activation.setSession(here.owner),
    "the same account in another session": async (window) => void window.activation.setSession(await here.here.session(here.controller, "member-1", "Ben")),
    "the server left": (window) => window.has([]),
  };
  for (const [what, change] of Object.entries(changes)) {
    let release;
    let answer = () => {};
    const held = new Promise((done) => (release = done));
    let late = null;
    const send = async (url, init) => {
      if (url.includes("frontend/activation")) await late;
      return fetch(url, init);
    };
    const window = await openWindow(t, here, here.ben, { servers: ["a"], slow: () => held, send });
    await waitFor(() => window.links.length === 1 && window.activation.getState().eventsConnected, { label: "T3 Code is asked for a link" });
    await settle(50);
    late = new Promise((done) => (answer = done));
    await change(window);
    await settle(100);
    release();
    await settle(100);
    assert.deepEqual([window.tokens.length, window.requests.some(({ url }) => url.endsWith("/pairings"))], [1, false], what);
    window.activation.close();
    answer();
  }
  assert.deepEqual([await here.paired(here.ben), await here.paired(here.owner)], [[], []]);
});

test("the request that carries a link does not follow a redirect", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  const arrived = [];
  const listen = (answer) => new Promise((done) => {
    const server = createServer(answer).listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${server.address().port}/`));
    t.after(() => server.close());
  });
  const elsewhere = await listen((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk)).on("end", () => (arrived.push(body), response.writeHead(201, { "Content-Type": "application/json" }).end("{}")));
  });
  const proxy = await listen((request, response) => (request.resume(), response.writeHead(307, { Location: elsewhere }).end()));
  const window = await openWindow(t, here, here.ben, { servers: ["a"], send: (url, init) => fetch(url.endsWith("/pairings") ? proxy : url, init) });
  await window.says("env-a", "failed");
  assert.deepEqual([window.tokens.length, arrived], [1, []]);
});

test("a second window tries by itself after the first one's attempt fails", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  /** Two windows whose links arrive while the first one is still being used. */
  const both = async (second) => {
    const release = here.here.servers.holdExchanges(SERVERS.a);
    const windows = [await openWindow(t, here, here.ben, { servers: ["a"], spent: true })];
    await waitFor(() => windows[0].requests.some(({ url }) => url.endsWith("/pairings")), { label: "the first request" });
    await settle(50);
    windows.push(await openWindow(t, here, here.ben, { servers: ["a"], ...second }));
    await waitFor(() => windows[1].requests.some(({ url }) => url.endsWith("/pairings")), { label: "the second request" });
    await settle(50);
    release();
    return windows;
  };
  for (const window of await both({ spent: true })) {
    await window.says("env-a", "failed");
    window.activation.close();
  }
  const windows = await both({});
  await waitFor(async () => (await here.paired(here.ben)).length === 1, { label: "the second link is used" });
  for (const window of windows) await waitFor(() => Object.keys(window.stands()).length === 0, { label: "no window waits any more" });
  assert.deepEqual(windows.map(({ links }) => links.length), [1, 1]);
});

test("turning a plugin on counts while the server's Agent waits for approval", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  const window = await openWindow(t, here, here.ben, { servers: ["a"] });
  await waitFor(async () => (await here.paired(here.ben)).length === 1, { label: "the server is connected" });
  await here.controller.api("pairings/env-a", { method: "DELETE", session: here.ben });
  await window.says("env-a", "ended");
  assert.equal((await applyOwnerChange(here.controller, here.owner, { kind: "agent.revoke", agentId: here.running.a.agentId })).status, 200);
  const { agentId } = await here.here.waiting(here.controller, "a");
  await window.says("env-a", "ended");
  await here.turn(here.ben, { "example.probe": false });
  await here.turn(here.ben, { "example.probe": true });
  await window.says("env-a", "agent_pending");
  assert.equal((await applyOwnerChange(here.controller, here.owner, { kind: "agent.approve", agentId })).status, 200);
  await waitFor(async () => (await here.paired(here.ben)).length === 1, { label: "the server is connected again" });
});

test("only what somebody wanted keeps a connection ended, also for a pairing without an Agent and one of an earlier version", async (t) => {
  const here = await team(t, { agents: [] });
  /** Ben's own pairing with server A ends because the server refuses its session, and the record says `recorded`. */
  const endings = { session_expired: "connected", session_revoked: "ended", "0.3.2": "connected" };
  for (const [index, [reason, expected]] of Object.entries(endings).entries()) {
    const person = `person-${index}`;
    const session = await here.here.session(here.controller, person, person);
    assert.equal((await here.controller.api("pairings", { method: "POST", session, body: { link: here.here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
    here.here.servers.revoke(SERVERS.a, here.here.servers.sessions(SERVERS.a).at(-1).sessionId, reason === "0.3.2" ? "session_expired" : reason);
    assert.equal((await here.controller.api("pairings/env-a", { session })).body.state, "ended");
    endings[reason] = { session, expected };
  }
  // Kiroshi 0.3.2 did not record whether such a session had expired or was revoked.
  const { state, port } = here.controller;
  await here.here.stop(here.controller);
  const file = join(state, "controller", "ended-sessions.json");
  const records = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(records.map(({ cause }) => cause), ["session_rejected:session_expired", "session_rejected:session_revoked", "session_rejected:session_expired"]);
  records[2].cause = "session_rejected";
  writeFileSync(file, JSON.stringify(records), { mode: 0o600 });
  const controller = await here.here.again({ state, port });
  await here.here.agent(controller, here.owner, "a");
  const again = { ...here, controller };
  const staged = await stage(controller, here.owner, { kind: "local", directory: writePlugin(here.here.scratch, "1.0.0", { manifest: { places: ["server"], access: { required: [] } }, backend: { operations: [] } }) });
  assert.equal((await add(controller, here.owner, requestFor(staged, "add-links"))).status, 201);
  for (const [reason, { session, expected }] of Object.entries(endings)) {
    const window = await openWindow(t, again, session, { servers: ["a"] });
    if (expected === "ended") await window.says("env-a", "ended");
    else await waitFor(async () => (await controller.api("pairings", { session })).body.pairings.length === 1, { label: `${reason} is connected again` });
    assert.equal(window.links.length, expected === "ended" ? 0 : 1, reason);
    window.activation.close();
  }
});

test("a command that T3 Code refuses for want of a permission says so, and the connection stays", async (t) => {
  const here = await team(t, { agents: ["a"] });
  await here.install("example.probe", { use: "on" });
  await openWindow(t, here, here.ben, { servers: ["a"] });
  await waitFor(() => here.running.a.agent.status().server.state === "confirmed", { label: "the server is connected" });
  const { pairings } = here.controller.extensions;
  const { user } = (await here.controller.api("auth/session", { session: here.ben })).body;
  const send = (text) => pairings.performThreadOp(user, "env-a", { operation: "thread.command", threadId: "thread-1", command: "message.dispatch", args: { text } });
  await assert.rejects(send("/logout"), { code: "backend_failed", message: "T3 Code refused the thread operation, because it needs a permission that Kiroshi does not have at this server." });
  assert.deepEqual([(await send("Hello")).accepted, await here.paired(here.ben)], [true, ["env-a"]]);
});

test("the Controller speaks only of servers that the request names, and tells nothing apart that the person has no use for", async (t) => {
  const here = await team(t);
  await here.install("example.probe", { places: ["a"], use: "on" });
  await here.install("example.off", { places: ["b"] });
  // No owner confirms anything for a plugin without a backend, so only its place keeps it off a server.
  await here.install("example.window", { places: ["b"], use: "on", manifest: { backend: undefined, frontend: { module: "backend.mjs" } } });
  const waiting = async (session, ...servers) => (await here.controller.api(`frontend/activation?${new URLSearchParams(servers.map((id) => ["server", id]))}`, { session })).body.waitingServers;
  for (const session of [here.ben, here.owner]) {
    assert.deepEqual(await waiting(session), []);
    assert.deepEqual(await waiting(session, "env-nobody"), [], "a server that Kiroshi does not know");
    assert.deepEqual(await waiting(session, "env-a", "env-a"), [{ environmentId: "env-a", plugins: ["example.probe"] }]);
    assert.deepEqual(await waiting(session, "env-b"), [{ environmentId: "env-b", plugins: ["example.window"] }], "not the plugin that is off");
  }
  // What does not run there for another reason does not wait for a connection.
  assert.equal((await here.controller.api("plugins/example.probe/revoke-trust", { method: "POST", session: here.owner, body: {} })).status, 200);
  assert.deepEqual(await waiting(here.ben, "env-a"), []);
});
