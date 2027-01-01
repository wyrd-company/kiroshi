// A disk that takes nothing, such as a full one, while the Controller and the Agent run. Neither ends, the
// log says what was not stored, and each goes on by itself when there is room again.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveAgentConfiguration } from "../src/agent/config.mjs";
import { startAgent } from "../src/agent/runtime.mjs";
import { createAccounts } from "../src/extensions/accounts.mjs";
import { runSupervisor } from "../src/supervisor.mjs";
import { add, OPERATION, PLUGIN, requestFor, SERVERS, stage, world, writePlugin } from "./support/adding.mjs";
import { makeBuild } from "./support/builds.mjs";
import { isolatedCliEnv } from "./support/cli-env.mjs";
import { freePort, openEvents } from "./support/extensions.mjs";
import { CONTRACT_HEADERS, waitFor } from "./support/policy-helpers.mjs";
import { stopWritesAfter } from "./support/stopped-writes.mjs";

const bin = fileURLToPath(new URL("../bin/kiroshi-service.mjs", import.meta.url));
const TRIES = { backoffBaseMs: 50, backoffMaxMs: 100, retryBaseMs: 50, retryMaxMs: 100, heartbeatMs: 5_000 };

test("a server that connects while the disk is full joins by itself once there is room", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent, config } = await here.agent(controller, owner, "a");
  await here.stop(agent);

  const disk = stopWritesAfter(0);
  t.after(disk.restore);
  const back = await startAgent(config, { connector: here.servers.connector, ...TRIES });
  here.running.add(back);
  const count = (name) => controller.events.filter(({ event }) => event === name).length;
  const tried = count("agent-authenticated");
  await waitFor(() => count("agent-authenticated") > tried + 2, { label: "a third try" });
  assert.equal(count("agent-message-failed"), 1, "the log says it once for an outage");
  assert.equal((await fetch(`${controller.origin}/healthz`)).status, 200);
  assert.deepEqual(readdirSync(join(controller.state, "controller")).filter((name) => name.endsWith(".tmp")), [], "a failed write leaves nothing behind");

  disk.restore();
  await waitFor(() => back.status().reconciled, { label: "the server is back" });
  const again = stopWritesAfter(0);
  t.after(again.restore);
  await here.stop(back);
  here.running.add(await startAgent(config, { connector: here.servers.connector, ...TRIES }));
  await waitFor(() => count("agent-message-failed") === 2, { label: "the next outage in the log" });
});

/** Does something while a write fails, and again with room. It has to fail as a whole and then happen as a whole. */
async function twice(t, act, done, failing = [0]) {
  const disk = stopWritesAfter(...failing);
  t.after(disk.restore);
  assert.equal((await act()).status, 500);
  assert.notEqual(disk.stopped(), null);
  disk.restore();
  const answer = await act();
  assert.ok(answer.status < 300, JSON.stringify(answer.body));
  assert.notEqual(answer.body?.outcome, "unchanged");
  await done();
}

for (const [what, ...failing] of [["nothing", 0], ["everything but the list of servers", 99, { before: "agents.json", once: true }], ["everything but the pairings", 99, { before: "pairings.json", once: true }]]) {
  test(`a server is removed as a whole after the disk took ${what}`, async (t) => {
    const here = await world(t);
    let controller = await here.start();
    const owner = await here.session(controller, "owner-1", "Ana");
    const { agent, agentId } = await here.agent(controller, owner, "a", TRIES);
    assert.equal((await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
    const state = async () => (await controller.v1("agents", { session: owner })).body.agents[0].state;
    await twice(t, () => controller.v1("changes", { method: "POST", session: owner, body: { change: { kind: "agent.revoke", agentId } } }), async () => {
      await waitFor(() => agent.status().revoked && !agent.status().connected, { label: "the server is cut off" });
      assert.equal(await state(), "revoked");
    }, failing);
    const sessions = async () => (await controller.v1("sessions", { session: owner })).body.sessions.length;
    assert.equal(await sessions(), 1, "its session ended once");
    await here.stop(controller);
    controller = await here.again(controller);
    assert.equal(await state(), "revoked");
    assert.deepEqual([await sessions(), (await controller.api("pairings", { session: owner })).body.pairings], [1, []]);
  });
}

test("a person is signed out as a whole, by themselves and by an owner", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const mine = await here.session(controller, "ben", "Ben");
  const other = await here.session(controller, "ben", "Ben");
  const check = async (session) => (await controller.api("auth/session", { session })).status;
  const { userId } = (await controller.api("auth/session", { session: mine })).body.user;
  const closed = async (session) => {
    const events = await openEvents(controller, { origin: controller.origin });
    t.after(() => events.socket.close());
    events.send({ type: "hello", apiVersion: "1.6", session });
    assert.ok(await events.next(({ type }) => type === "welcome"));
    return () => events.next(({ type, error }) => type === "error" && error.reason === "revoked");
  };
  for (const [session, act] of [
    [mine, () => controller.api("auth/sign-out", { method: "POST", session: mine, body: {} })],
    [other, () => controller.api(`people/${userId}/sign-out`, { method: "POST", session: owner, body: {}, headers: CONTRACT_HEADERS })],
  ]) {
    const hears = await closed(session);
    await twice(t, act, async () => {
      assert.ok(await hears(), "the open window hears it");
      assert.equal(await check(session), 401);
    });
  }
  await here.stop(controller);
  controller = await here.again(controller);
  assert.deepEqual([await check(mine), await check(other)], [401, 401]);
});

test("trust is withdrawn as a whole, and every server hears of it although the list of servers took nothing", async (t) => {
  for (const [stored, ...failing] of [[false, 0], [true, 99, { before: "agents.json", once: true }]]) {
    await t.test(stored ? "the list of servers fails" : "the plugins fail", async (t) => {
      const here = await world(t);
      let controller = await here.start();
      const owner = await here.session(controller, "owner-1", "Ana");
      const { agent } = await here.agent(controller, owner, "a");
      const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") });
      assert.equal((await add(controller, owner, requestFor(staged, "add-links"))).status, 201);
      const runs = () => agent.status().activePlugins.length;
      // The Agent can start the plugin before the Controller saves its acknowledgement.
      // Let that write finish so only the trust change can hit the simulated disk failure.
      await waitFor(() => controller.events.some(({ event, active }) => event === "agent-assignment-ack" && active === 1), { label: "the Controller recorded the running plugin" });
      assert.equal(runs(), 1);
      const revoked = () => controller.extensions.plugins.getInstalledPlugin(PLUGIN).pinned.trust.revokedAt !== null;
      let tries = 0;
      await twice(t, async () => {
        const answer = await controller.api(`plugins/${PLUGIN}/revoke-trust`, { method: "POST", session: owner, body: {} });
        if ((tries += 1) === 1) {
          assert.equal(revoked(), stored);
          if (stored) await waitFor(() => runs() === 0, { label: "the server hears of it at once" });
          else assert.equal(runs(), 1);
        }
        return answer;
      }, () => waitFor(() => runs() === 0, { label: "the plugin stops" }), failing);
      await here.stop(controller);
      controller = await here.again(controller);
      assert.equal(revoked(), true);
    });
  }
});

test("a pairing ends as a whole, and an Agent's word that it deleted the session is kept", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const unpair = (environmentId) => controller.api(`pairings/${environmentId}`, { method: "DELETE", session: owner });
  const pair = (name) => controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS[name]), environmentId: `env-${name}` } });
  const states = async () => (await controller.v1("sessions", { session: owner })).body.sessions.map(({ environmentId, state }) => [environmentId, state]);
  const { agent, config } = await here.agent(controller, owner, "a");
  assert.equal((await pair("a")).status, 201);
  assert.equal((await pair("b")).status, 201);
  // One that the Controller holds itself.
  for (const name of ["pairings.json", "ended-sessions.json"]) {
    await twice(t, () => unpair("env-b"), async () => assert.deepEqual(await states(), [["env-b", "deleted"]]), [99, { before: name, once: true }]);
    const [{ environmentId, sessionId }] = (await controller.v1("sessions", { session: owner })).body.sessions;
    assert.equal((await controller.v1("sessions/mark-revoked", { method: "POST", session: owner, body: { environmentId, sessionId } })).status, 200);
    assert.deepEqual(await states(), [], "marking it once is enough");
    assert.equal((await pair("b")).status, 201);
  }
  await here.stop(agent);
  await twice(t, () => unpair("env-a"), async () => assert.deepEqual(await states(), [["env-a", "deletion_unconfirmed"]]), [99, { before: "pairings.json", once: true }]);

  const disk = stopWritesAfter(99, { before: "ended-sessions.json", once: true });
  t.after(disk.restore);
  const back = await startAgent(config, { connector: here.servers.connector, ...TRIES });
  here.running.add(back);
  const ofA = async () => (await states()).filter(([environmentId]) => environmentId === "env-a");
  await waitFor(async () => (await ofA())[0][1] === "deleted", { label: "the Agent says it again" });
  assert.equal(disk.stopped(), "ended-sessions.json");
  await here.stop(controller);
  controller = await here.again(controller);
  assert.deepEqual(await ofA(), [["env-a", "deleted"]]);
});

test("a plugin from before 0.7 still waits on a named server that fits later, also after the first write failed", async (t) => {
  const here = await world(t);
  let controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent, agentId, config } = await here.agent(controller, owner, "a");
  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { engines: { node: ">=26" } }) });
  assert.equal((await add(controller, owner, requestFor(staged, "add-links", [{ kind: "agent", agentId }]))).status, 201);
  await here.stop(agent);
  await here.stop(controller);
  // The records of an earlier Kiroshi do not say which places an owner confirmed, and the server had an older Node.js.
  const file = join(controller.state, "controller", "agents.json");
  const { confirmedPlaces: _none, ...records } = JSON.parse(readFileSync(file, "utf8"));
  records.agents[0].runtime.node = "22.0.0";
  writeFileSync(file, JSON.stringify(records));
  controller = await here.again(controller);

  const disk = stopWritesAfter(99, { before: "agents.json", once: true });
  t.after(disk.restore);
  const back = await startAgent(config, { connector: here.servers.connector, ...TRIES });
  here.running.add(back);
  const count = (name) => controller.events.filter(({ event }) => event === name).length;
  await waitFor(() => count("agent-reconciled") === 1, { label: "the server is back" });
  assert.equal(count("agent-message-failed"), 1);
  assert.equal((await controller.v1("assignment", { session: owner })).body.targets[1].plugins[0].reason, "exposure_unconfirmed");
  assert.deepEqual(back.status().activePlugins, []);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).confirmedPlaces, { controller: [], [agentId]: [] });
});

test("an Agent that could not store its enrolment asks again by itself", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const disk = stopWritesAfter(99, { before: "identity.json", once: true });
  t.after(disk.restore);
  const configuration = resolveAgentConfiguration({ state: join(here.scratch, "late"), "agent-controller": controller.origin, "agent-server": SERVERS.a }, {});
  const agent = await startAgent(configuration, { connector: here.servers.connector, ...TRIES, retryInitialEnroll: true });
  here.running.add(agent);
  await waitFor(() => existsSync(join(here.scratch, "late", "identity.json")), { label: "the stored enrolment" });
  assert.equal(disk.stopped(), "identity.json");
  const { agentId } = agent.enrollment();
  assert.equal((await controller.v1("changes", { method: "POST", session: owner, body: { change: { kind: "agent.approve", agentId } } })).status, 200);
  await waitFor(() => agent.status().reconciled, { label: "the Agent connects" });
});

test("a write that fails in the Agent ends its connection and not the process it shares with the Controller", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const logged = [];
  const { agent } = await here.agent(controller, owner, "a", { ...TRIES, log: (event) => logged.push(event) });
  const pair = () => controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } });

  const disk = stopWritesAfter(99, { before: "pairings.json", once: true });
  t.after(disk.restore);
  assert.equal((await pair()).status, 503);
  assert.ok(logged.includes("agent-message-failed"));
  await waitFor(() => agent.status().reconciled, { label: "the Agent is back" });
  assert.equal((await pair()).status, 201);
});

test("a changed setting reaches the coding agents' tools although the Controller could not store its revision", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const { agent } = await here.agent(controller, owner, "a");
  const staged = await stage(controller, owner, {
    kind: "local",
    directory: writePlugin(here.scratch, "1.0.0", { manifest: { access: undefined, uses: ["agent.tools"], places: ["server"] }, backend: { backendContract: "1.6", operations: [] }, code: "export const tools = () => [];" }),
  });
  assert.equal((await add(controller, owner, requestFor(staged, "add-links", "everywhere", "off"))).status, 201);
  await waitFor(() => controller.events.some(({ event, active }) => event === "agent-assignment-ack" && active === 1), { label: "the Controller recorded the running plugin" });

  const { revision } = (await controller.api("configuration", { session: owner })).body.base.latest;
  const disk = stopWritesAfter(99, { before: "agents.json", once: true });
  t.after(disk.restore);
  const saved = await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: revision, summary: "Label", layer: { id: "base", name: "Team", plugins: { [PLUGIN]: { enabled: false, settings: { label: "Team" } } } } } });
  assert.equal(saved.status, 201);
  await waitFor(() => agent.transcripts().at(-1).frames.some(({ message }) => message.type === "assignment" && message.assignment[0]?.toolSettings.label === "Team"), { label: "the new setting" });
  assert.ok(controller.events.some(({ event }) => event === "agents-not-stored"));
});

test("a job whose start cannot be stored runs once there is room", async (t) => {
  const here = await world(t);
  const controller = await here.start({ jobOptions: { tickIntervalMs: 0 } });
  const owner = await here.session(controller, "owner-1", "Ana");
  const staged = await stage(controller, owner, {
    kind: "local",
    directory: writePlugin(here.scratch, "1.0.0", { manifest: { access: undefined, uses: [], places: ["controller"] }, backend: { backendContract: "1.6", operations: [{ name: OPERATION, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" }], jobs: [{ name: "sweep", operation: OPERATION, schedule: { intervalMs: 60_000 }, scope: "shared", target: "controller", input: {} }] } }),
  });
  assert.equal((await add(controller, owner, requestFor(staged, "add-links"))).status, 201);
  const startAt = Date.now() + 1_000;
  const enabled = await controller.api("jobs", { method: "POST", session: owner, body: { pluginId: PLUGIN, job: "sweep", startAt } });
  assert.equal(enabled.status, 201, JSON.stringify(enabled.body));
  const { instanceId } = enabled.body;
  const states = async () => (await controller.v1(`jobs/${encodeURIComponent(instanceId)}/records`, { session: owner })).body.records.map(({ state }) => state);

  // The occurrence is stored, and its start is not.
  const disk = stopWritesAfter(1);
  t.after(disk.restore);
  await assert.rejects(controller.extensions.jobs.tick(startAt));
  disk.restore();
  assert.deepEqual(await states(), ["pending"]);
  await controller.extensions.jobs.tick(startAt);
  assert.deepEqual(await states(), ["completed"]);
});

test("nobody is refused because Kiroshi cannot note when they were here", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-seen-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logged = [];
  let now = Date.now();
  const accounts = createAccounts({ dir, issuer: "https://id.example", ttlMs: 3_600_000, clock: () => now, log: (event) => logged.push(event) });
  const { token } = accounts.signIn({ issuer: "https://id.example", subject: "ana" });
  assert.equal(accounts.verify(token).ok, true);
  now += 120_000;
  const disk = stopWritesAfter(0);
  t.after(disk.restore);
  assert.equal(accounts.verify(token).ok, true);
  assert.deepEqual(logged, ["last-seen-not-stored"]);
});

test("a supervisor that can store neither its log nor its state keeps the service running", { timeout: 30_000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-full-supervisor-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const state = join(scratch, "state");
  // A folder in the place of each file refuses every write, as a full disk does.
  for (const name of ["supervisor.log", "supervisor.json"]) {
    mkdirSync(join(state, name), { recursive: true });
    writeFileSync(join(state, name, "kept"), "");
  }
  const origin = `http://127.0.0.1:${await freePort()}`;
  const logged = [];
  const ended = runSupervisor({ stateDir: state, role: "controller", childArgs: ["--build", makeBuild(join(scratch, "build"), "v1"), "--origin", origin], env: isolatedCliEnv(scratch), log: (event) => logged.push(event) });
  await waitFor(() => logged.includes("supervisor-child-ready"), { label: "the service", timeoutMs: 15_000 });
  assert.equal((await fetch(`${origin}/healthz`)).status, 200);
  assert.equal(logged.filter((event) => event === "supervisor-state-not-stored").length, 1);
  assert.deepEqual(readdirSync(state).filter((name) => name.endsWith(".tmp")), []);
  process.emit("SIGTERM");
  assert.equal(await ended, 0);
});

test("a service whose log is a file on a full disk keeps running", { timeout: 30_000 }, async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-full-log-"));
  const origin = `http://127.0.0.1:${await freePort()}`;
  const file = join(scratch, "service.log");
  writeFileSync(file, Buffer.alloc(3_000_000));
  const log = openSync(file, "a");
  // The limit is below the size of the log and above every other file, so only the log is refused.
  const child = spawn("bash", ["-c", 'trap "" XFSZ; ulimit -f 2000; exec "$@"', "bash", process.execPath, bin, "run", "--role", "controller", "--state", join(scratch, "state"), "--build", makeBuild(join(scratch, "build"), "v1"), "--origin", origin], { env: isolatedCliEnv(scratch), stdio: ["ignore", log, "inherit"] });
  closeSync(log);
  const exited = new Promise((done) => child.once("exit", done));
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    rmSync(scratch, { recursive: true, force: true });
  });
  await waitFor(() => child.exitCode !== null || fetch(`${origin}/healthz`).then(({ status }) => status === 200, () => false), { label: "the service", timeoutMs: 15_000 });
  assert.equal(child.exitCode, null);
});

for (const reconnect of [false, true]) {
  test(`an Agent retries an installation when its disk has room again during ${reconnect ? "reconciliation" : "an assignment"}`, async (t) => {
    const here = await world(t);
    const controller = await here.start();
    const owner = await here.session(controller, "owner-1", "Ana");
    const options = { installationRetryMs: 100, connector: here.servers.connector };
    const { agent, config } = await here.agent(controller, owner, "a", options);
    if (reconnect) await here.stop(agent);
    const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0") });
    const { renameSync } = fs;
    let full = true;
    let attempts = 0;
    const target = join(agent.packageStore.storeDir, "agent-packages", PLUGIN, "1.0.0");
    t.mock.method(fs, "renameSync", (from, to) => {
      if (to === target) attempts += 1;
      if (full && to === target) throw Object.assign(new Error("No space left"), { code: "ENOSPC" });
      return renameSync(from, to);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const start = controller.events.length;
    assert.equal((await add(controller, owner, requestFor(staged, "add-links"))).status, 201);
    const running = reconnect ? await startAgent(config, options) : agent;
    here.running.add(running);
    const initial = reconnect ? "agent-reconciled" : "agent-assignment-ack";
    await waitFor(() => attempts > 0 && controller.events.slice(start).some(({ event, active }) => event === initial && active === 0), { label: "the Agent could not store the package" });
    full = false;
    await waitFor(() => controller.events.some(({ event, active }) => event === "agent-assignment-ack" && active === 1), { label: "the Agent retried without restarting" });
    assert.equal(running.status().activePlugins.length, 1);
    const server = (await controller.v1("agents", { session: owner })).body.agents[0];
    assert.deepEqual(server.acknowledged.active, [{ pluginId: PLUGIN, version: "1.0.0" }]);
  });
}
