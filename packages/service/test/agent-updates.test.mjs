// A Controller updates a running Agent: the Agent waits for its calls, hands over to the Feature's
// launcher, and the next process says how it went. The test takes the part of the update command and
// the launcher, which have their own tests.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { AGENT_PROTOCOL_VERSION, checkTranscript, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { resolveAgentConfiguration } from "../src/agent/config.mjs";
import { startAgent } from "../src/agent/runtime.mjs";
import { readInstallation } from "../src/agent/updates.mjs";
import { add, requestFor, SERVERS, stage, world, writePlugin } from "./support/adding.mjs";
import { openEvents } from "./support/extensions.mjs";
import { waitFor } from "./support/policy-helpers.mjs";

const OLD = "0.8.0";
const NEW = "0.8.1";
const PLUGIN = "example.slow";
const OPERATION = `${PLUGIN}/v1/wait`;

/** An installation whose update command stages every release but the ones it is told to fail on or to take long for. */
function installation(dir) {
  const root = join(dir, "opt");
  mkdirSync(root, { recursive: true });
  const updater = join(dir, "kiroshi-update");
  writeFileSync(updater, `#!/bin/sh
echo "$@" >> ${dir}/asked
if [ -e ${dir}/fails ]; then echo "[kiroshi-update] ERROR: The registry does not answer." >&2; exit 1; fi
if [ -e ${dir}/slow ]; then sleep 30; fi
printf '{"attemptId":"%s","targetVersion":"%s","originVersion":"${OLD}"}' "$2" "$4" > ${root}/staged.json
`, { mode: 0o755 });
  return { root, updater };
}

const has = (root, name) => existsSync(join(root, `${name}.json`));
const ask = (root, question) =>
  new Promise((resolve, reject) => {
    const socket = createConnection(join(root, "agent.sock"), () => socket.write(`${JSON.stringify(question)}\n`));
    socket.on("error", reject).once("data", (data) => resolve(JSON.parse(data)));
  });

/** A Controller of the new release and an Agent of the old one that a plugin's call can keep busy. */
async function open(t, { updateOptions = {}, agentOptions = {}, runtime = {} } = {}) {
  const here = await world(t);
  const controller = await here.start({ agentOptions: { version: NEW, ...agentOptions } });
  const owner = await here.session(controller, "owner-1", "Ana");
  const dir = join(here.scratch, "feature");
  mkdirSync(dir);
  const installed = installation(dir);
  let release;
  const gate = new Promise((done) => (release = done));
  let restarts = 0;
  const options = {
    version: OLD,
    installation: installed,
    connectionExecutor: async () => {
      await gate;
      return {};
    },
    updateOptions: { idleCheckMs: 20, ...updateOptions },
    onRestart: () => (restarts += 1),
    ...runtime,
  };
  const { agent, agentId, stateDir } = await here.agent(controller, owner, "a", options);
  assert.equal((await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
  const v17 = (path, method = "GET", body = method === "GET" ? undefined : {}, session = owner) => controller.api(path, { method, session, body, headers: { "Kiroshi-Api-Version": "1.7" } });
  const record = async () => (await v17("v1/agents")).body.agents.find((one) => one.agentId === agentId);
  const until = (phase) => waitFor(async () => (await record()).updateState?.phase === phase, { label: phase });
  return {
    here, controller, owner, agent, agentId, stateDir, options, dir, root: installed.root, v17, record, until,
    restarts: () => restarts,
    release,
    /** Starts a call that goes on until \`release\`. Resolves with its answer, and \`busy\` once it runs. */
    async call() {
      assert.equal((await controller.api("connections", { method: "POST", session: owner, body: { name: "gate", url: "https://gate.example/wait", allowedActions: ["wait"] } })).status, 201);
      const code = `export const invoke = () => [1, { operation: "connection.call", input: { connection: "gate", action: "wait", payload: {} } }];\nexport const resume = () => [0, { finished: true }];\n`;
      const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { pluginId: PLUGIN, name: "@example/slow", code, manifest: { access: { required: ["connection.call:gate"] } }, backend: { operations: [{ name: OPERATION, input: { type: "object" }, result: { type: "object" }, access: ["connection.call:gate"], thread: "none" }] } }) });
      assert.equal((await add(controller, owner, requestFor(staged, "add-slow", [{ kind: "agent", agentId }]))).status, 201);
      await waitFor(() => agent.status().activePlugins.length === 1, { label: "the plugin" });
      await waitFor(async () => (await record()).acknowledged.active.length === 1, { label: "its acknowledgement" });
      const invoke = (callId) => controller.v1("calls", { method: "POST", session: owner, body: { callId, operation: OPERATION, target: { kind: "server", environmentId: "env-a" }, input: {}, deadlineMs: 15_000 } });
      const answer = invoke("slow-1");
      await waitFor(async () => (await ask(installed.root, { type: "handoff", attemptId: "none" })).reason === "A plugin works on a call.", { label: "the call" });
      return { answer, invoke };
    },
  };
}

describe("an update from the Controller", { concurrency: true }, () => {
  test("waits for the call that runs, and is over once the new release stays and is ready", async (t) => {
    const it = await open(t);
    const events = await openEvents(it.controller);
    events.send({ type: "hello", apiVersion: "1.7", session: it.owner });
    events.send({ type: "subscribe", subscriptionId: "servers", topic: "servers" });
    await events.next(({ type }) => type === "subscribed");
    const { answer, invoke } = await it.call();

    const started = await it.v17("controller/update-servers", "POST");
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.ok(isApiValue("ServerRollout", started.body, "1.7"));
    await it.until("waiting_idle");
    assert.equal(it.restarts(), 0);
    assert.equal((await it.v17("controller/update-servers", "POST")).body.error.reason, "update_in_progress");
    it.release();
    assert.deepEqual((await answer).body.result, { finished: true }, "the call that ran gets its answer");
    await waitFor(() => it.restarts() === 1, { label: "the restart" });
    assert.deepEqual([has(it.root, "staged"), has(it.root, "pending")], [false, true]);
    assert.match(readFileSync(join(it.dir, "asked"), "utf8"), /^--attempt-id \S+ --stage-only 0\.8\.1\n$/u);
    const late = await invoke("late-1");
    assert.equal(late.body.error.code, "unavailable", "a call that comes too late never starts");
    await it.here.stop(it.agent);

    // The launcher starts the new release, and keeps it after the Agent is back.
    const { attemptId } = JSON.parse(readFileSync(join(it.root, "pending.json"), "utf8"));
    const configuration = resolveAgentConfiguration({ state: it.stateDir, "agent-controller": it.controller.origin, "agent-server": SERVERS.a }, {});
    const next = await startAgent(configuration, { connector: it.here.servers.connector, retryBaseMs: 50, retryMaxMs: 250, ...it.options, version: NEW, trialAttemptId: attemptId });
    it.here.running.add(next);
    await waitFor(async () => (await it.record()).ready && (await it.record()).runtime.kiroshi === NEW, { label: "the new release" });
    const status = await ask(it.root, { type: "status" });
    assert.deepEqual([status.version, status.pid, status.attemptId, status.previousVersion, status.agent.reconciled, status.agent.server], [NEW, process.pid, attemptId, OLD, true, "confirmed"]);
    assert.equal((await it.record()).updateState.phase, "restarting", "being back does not show that it stays");
    writeFileSync(join(it.root, "outcome.json"), JSON.stringify({ attemptId, targetVersion: NEW, result: "succeeded", runningVersion: NEW }));
    assert.deepEqual(await ask(it.root, { type: "trial_committed", attemptId }), { accepted: true });
    await it.until("succeeded");

    const list = await it.v17("v1/agents");
    assert.ok(isApiValue("AgentList", list.body, "1.7"), JSON.stringify(list.body));
    assert.deepEqual([list.body.controllerVersion, list.body.rollout.phase, list.body.agents[0].updateSupport], [NEW, "completed", "devcontainer-feature"]);
    assert.ok(events.messages.some(({ event }) => event?.topic === "servers" && event.change === "rollout_updated"));
    for (const message of events.messages.filter(({ type }) => type === "event")) assert.ok(isApiValue("EventMessage", message, "1.7"));
    const history = (await it.controller.api("controller/history", { session: it.owner })).body.history.find(({ kind }) => kind === "agent.update");
    assert.deepEqual([history.owner.name, history.rollout.phase, history.rollout.agents.map(({ name, phase }) => [name, phase])], ["Ana", "completed", [["server-a", "succeeded"]]]);
    for (const { frames } of it.controller.extensions.agents.transcripts()) assert.deepEqual(checkTranscript(frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }), []);
    for (const { frames } of [...it.agent.transcripts(), ...next.transcripts()]) assert.deepEqual(checkTranscript(frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }), []);
    events.socket.close();
  });

  test("never restarts an Agent after the owner stopped it", async (t) => {
    const it = await open(t);
    const { answer } = await it.call();
    await it.v17("controller/update-servers", "POST");
    await it.until("waiting_idle");
    assert.equal((await it.v17("controller/update-servers/cancel", "POST")).status, 200);
    await it.until("cancelled");
    it.release();
    await answer;
    await sleep(150);
    assert.equal(it.restarts(), 0);
    assert.deepEqual([has(it.root, "staged"), has(it.root, "pending")], [false, false]);
    assert.equal((await it.v17("v1/agents")).body.rollout.phase, "cancelled");
    assert.equal((await it.v17("controller/update-servers/cancel", "POST")).body.error.reason, "no_update_in_progress");
  });

  test("never restarts an Agent that lost its Controller", async (t) => {
    // A Controller that stops ends the call first. So often, the Agent would see that before the connection is gone.
    const it = await open(t, { updateOptions: { idleCheckMs: 1 } });
    await it.call();
    await it.v17("controller/update-servers", "POST");
    await it.until("waiting_idle");
    await it.here.stop(it.controller);
    it.release();
    await sleep(300);
    assert.equal(it.restarts(), 0);
    assert.equal(has(it.root, "pending"), false);
    const again = await it.here.again(it.controller);
    const { rollout } = (await again.api("v1/agents", { session: it.owner, headers: { "Kiroshi-Api-Version": "1.7" } })).body;
    assert.deepEqual([rollout.phase, rollout.agents[0].updateState.phase], ["interrupted", "disconnected"]);
  });

  test("puts a busy Agent off, and says why a release could not be installed", async (t) => {
    const it = await open(t, { updateOptions: { idleWaitMs: 100 } });
    writeFileSync(join(it.dir, "fails"), "");
    await it.v17(`controller/agents/${it.agentId}/update`, "POST");
    await it.until("failed");
    assert.equal((await it.record()).updateState.reason, "The registry does not answer.");
    rmSync(join(it.dir, "fails"));
    await it.call();
    await it.v17("controller/update-servers", "POST");
    await it.until("deferred");
    assert.equal((await it.record()).updateState.reason, "busy");
    assert.equal(it.restarts(), 0);
    assert.equal((await it.v17("v1/agents")).body.rollout.phase, "halted");
    it.release();
  });

  test("ends the download of an Agent that takes too long", async (t) => {
    const it = await open(t, { agentOptions: { updateStepMs: { staging: 300, waiting_idle: 300, restarting: 300 } } });
    writeFileSync(join(it.dir, "slow"), "");
    await it.v17("controller/update-servers", "POST");
    await it.until("timed_out");
    await sleep(100);
    assert.equal(has(it.root, "staged"), false);
    assert.equal(it.restarts(), 0);
  });

  test("shows why a release did not stay once the one before is back", async (t) => {
    const it = await open(t);
    await it.v17("controller/update-servers", "POST");
    await waitFor(() => it.restarts() === 1, { label: "the restart" });
    await it.here.stop(it.agent);
    const { attemptId } = JSON.parse(readFileSync(join(it.root, "pending.json"), "utf8"));
    writeFileSync(join(it.root, "outcome.json"), JSON.stringify({ attemptId, targetVersion: NEW, result: "rolled_back", reason: "Kiroshi 0.8.1 exited with code 3 while it started.", runningVersion: OLD }));
    const configuration = resolveAgentConfiguration({ state: it.stateDir, "agent-controller": it.controller.origin, "agent-server": SERVERS.a }, {});
    it.here.running.add(await startAgent(configuration, { connector: it.here.servers.connector, retryBaseMs: 50, retryMaxMs: 250, ...it.options }));
    await it.until("rolled_back");
    assert.match((await it.record()).updateState.reason, /exited with code 3/u);
    await waitFor(async () => (await it.record()).ready, { label: "the release before" });
    assert.equal((await it.record()).runtime.kiroshi, OLD);
  });

  test("is for service owners, and for Agents that can go back by themselves", async (t) => {
    const it = await open(t, { runtime: { protocolVersion: "1.6" } });
    assert.equal((await it.record()).updateSupport, undefined);
    assert.equal((await it.v17("controller/update-servers", "POST")).body.error.reason, "no_servers_to_update");
    assert.equal((await it.v17(`controller/agents/${it.agentId}/update`, "POST")).body.error.reason, "no_servers_to_update");
    assert.equal((await it.v17("controller/agents/agent-99/update", "POST")).body.error.reason, "unknown_agent");
    const ben = await it.here.session(it.controller, "ben", "Ben");
    for (const path of ["controller/update-servers", "controller/update-servers/cancel", `controller/agents/${it.agentId}/update`]) {
      const denied = await it.v17(path, "POST", {}, ben);
      assert.deepEqual([denied.status, denied.body.error.reason], [403, "not_owner"]);
      assert.equal((await it.controller.api(path, { method: "POST", session: it.owner, body: { more: 1 }, headers: { "Kiroshi-Api-Version": "1.6" } })).body.error.code, "unsupported_version");
      assert.equal((await it.v17(path, "POST", { more: 1 })).status, 400);
    }
    const earlier = (await it.controller.api("v1/agents", { session: it.owner, headers: { "Kiroshi-Api-Version": "1.6" } })).body;
    assert.ok(isApiValue("AgentList", earlier, "1.6"), JSON.stringify(earlier));
  });

  test("hands over to the update command only when no call runs", async (t) => {
    const it = await open(t);
    writeFileSync(join(it.root, "staged.json"), JSON.stringify({ attemptId: "by-hand", targetVersion: NEW, originVersion: OLD }));
    assert.equal((await ask(it.root, { type: "handoff", attemptId: "another" })).accepted, false);
    const { answer } = await it.call();
    assert.deepEqual(await ask(it.root, { type: "handoff", attemptId: "by-hand" }), { accepted: false, reason: "A plugin works on a call." });
    it.release();
    await answer;
    await waitFor(async () => (await ask(it.root, { type: "handoff", attemptId: "by-hand" })).accepted, { label: "the handoff" });
    await waitFor(() => it.restarts() === 1, { label: "the restart" });
    assert.equal(has(it.root, "pending"), true);
    await it.v17("controller/update-servers", "POST");
    await it.until("failed");
    assert.equal((await it.record()).updateState.reason, "update_in_progress");
  });
});

test("an Agent can be updated from the Controller only where the Feature runs it and can go back", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-installation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packageRoot = join(dir, "opt", "versions", OLD, "lib");
  mkdirSync(packageRoot, { recursive: true });
  const { updater, root } = installation(dir);
  const featureEnv = join(dir, "config.env");
  const settings = { KIROSHI_INSTALL_ROOT: root, KIROSHI_INSTALL_ROLE: "agent", KIROSHI_UPDATER_CAPABILITIES: "handoff-v1,remote-update-v1" };
  const read = (change = {}, more = {}) => {
    writeFileSync(featureEnv, Object.entries({ ...settings, ...change }).map(([name, value]) => `${name}=${value}\n`).join(""));
    return readInstallation({ role: "agent", env: { KIROSHI_FEATURE_SERVICE: "1" }, featureEnv, updater, packageRoot, ...more });
  };
  assert.deepEqual(read(), { root, updater });
  assert.equal(read({ KIROSHI_UPDATER_CAPABILITIES: "" }), null, "a Feature from before this");
  assert.equal(read({ KIROSHI_UPDATER_CAPABILITIES: "handoff-v1" }), null);
  assert.equal(read({ KIROSHI_INSTALL_ROLE: "combined" }), null);
  assert.equal(read({}, { role: "combined" }), null);
  assert.equal(read({}, { env: {} }), null, "an Agent that somebody started by hand");
  assert.equal(read({}, { packageRoot: dir }), null, "an Agent from npm in the same container");
  chmodSync(updater, 0o644);
  assert.equal(read(), null);
  symlinkSync("nowhere", join(dir, "gone"));
  assert.equal(read({}, { featureEnv: join(dir, "gone") }), null);
});
