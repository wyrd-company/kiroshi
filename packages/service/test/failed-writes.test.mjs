// A disk that takes nothing, such as a full one, while the Controller and the Agent run. Neither ends, the
// log says what was not stored, and each goes on by itself when there is room again.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { startAgent } from "../src/agent/runtime.mjs";
import { createAccounts } from "../src/extensions/accounts.mjs";
import { runSupervisor } from "../src/supervisor.mjs";
import { add, OPERATION, PLUGIN, requestFor, SERVERS, stage, world, writePlugin } from "./support/adding.mjs";
import { makeBuild } from "./support/builds.mjs";
import { isolatedCliEnv } from "./support/cli-env.mjs";
import { freePort } from "./support/extensions.mjs";
import { waitFor } from "./support/policy-helpers.mjs";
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
  await waitFor(() => controller.events.filter(({ event }) => event === "agent-message-failed").length > 1, { label: "a second try" });
  assert.equal((await fetch(`${controller.origin}/healthz`)).status, 200);
  assert.deepEqual(readdirSync(join(controller.state, "controller")).filter((name) => name.endsWith(".tmp")), [], "a failed write leaves nothing behind");

  disk.restore();
  await waitFor(() => back.status().reconciled, { label: "the server is back" });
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
  await waitFor(() => agent.status().activePlugins.length === 1, { label: "the plugin runs" });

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
  assert.ok(logged.includes("supervisor-state-not-stored"));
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
