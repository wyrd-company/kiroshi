// Takes a team from Kiroshi 0.6.1 to this checkout, with the released packages of Kiroshi and of its
// plugins. The Controller is updated first, and the servers follow one by one. README.md says how to run it.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { once } from "node:events";

import * as nextAgentConfig from "../../packages/service/src/agent/config.mjs";
import * as nextAgent from "../../packages/service/src/agent/runtime.mjs";
import * as nextService from "../../packages/service/src/main.mjs";
import { makeBuild } from "../../packages/service/test/support/builds.mjs";
import { APP, freePort, signIn } from "../../packages/service/test/support/extensions.mjs";
import { createFakeServers } from "../../packages/service/test/support/fake-t3.mjs";
import { startNpm } from "../../packages/service/test/support/npm.mjs";
import { loadFrontendRuntime, memoryStorage } from "../../packages/service/test/support/frontend-runtime.mjs";
import { startOidcProvider, waitFor, writePluginPackage } from "../../packages/service/test/support/policy-helpers.mjs";

const packages = resolve(process.env.KIROSHI_REHEARSAL_PACKAGES ?? assert.fail("Set KIROSHI_REHEARSAL_PACKAGES, as README.md says."));
const installed = (folder, name) => join(packages, folder, "node_modules", "@wyrd-company", name);
const release = async (version) => {
  const from = (path) => import(pathToFileURL(join(installed(`kiroshi-${version}`, "kiroshi"), "src", path)).href);
  assert.equal(JSON.parse(readFileSync(join(installed(`kiroshi-${version}`, "kiroshi"), "package.json"), "utf8")).version, version);
  const [service, agentConfig, agent] = await Promise.all([from("main.mjs"), from("agent/config.mjs"), from("agent/runtime.mjs")]);
  return { version, startService: service.startService, resolveConfiguration: service.resolveConfiguration, resolveAgentConfiguration: agentConfig.resolveAgentConfiguration, startAgent: agent.startAgent };
};
const NEXT = { version: "0.7.0", ...nextService, ...nextAgentConfig, ...nextAgent };

const IDENTITY = "wyrd.git-identity";
const PROMPTS = "wyrd.quick-prompts";
const BROAM = "wyrd.broam";
const DESK = "example.desk";
const TOOLBOX = "example.toolbox";
const LAMP = "example.lamp";
const CONTROLLER = { kind: "controller" };
const DELEGATED = `thread:delegated-task:${encodeURIComponent("command:mcp:one:delegate-task:two")}`;
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExampleEx ben@example.com";
const PROMPT = { id: "0a000000-0000-4000-8000-000000000001", title: "Mine", text: "Only for me" };
const TEAM_PROMPT = { id: "0b000000-0000-4000-8000-000000000002", title: "Ours", text: "For everyone" };

/** Fifteen servers. The first five Agents are of 0.6.0, eight are of 0.6.1, one waits for approval and one was rejected. */
const SERVERS = Array.from({ length: 15 }, (_, index) => ({ name: `server-${index + 1}`, url: `http://127.0.0.1:${46_201 + index}`, environmentId: `env-${index + 1}`, version: index < 5 ? "0.6.0" : "0.6.1" }));
const [FIRST] = SERVERS;
const SIXTH = SERVERS[5];
const APPROVED = SERVERS.slice(0, 13);
/** It is off while the Controller is updated. */
const AWAY = APPROVED[11];
const [WAITING, REJECTED] = SERVERS.slice(13);

/** A plugin of a team's own, with what the released ones do not use: jobs, a tool, a trigger, owner settings and a credential. */
function deskPlugin(scratch, version = "1.0.0") {
  const operation = (name, more = {}) => ({ name: `${DESK}/v1/${name}`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none", ...more });
  return writePluginPackage(join(scratch, `desk-${version}`), {
    name: "@example/kiroshi-desk", version, type: "module",
    kiroshi: {
      pluginId: DESK, hostApi: "^1.0.0",
      access: { required: ["config.read", "state.read", "state.write", "shared.read", "shared.write", `connection.call:${DESK}.tickets`], optional: ["thread.read"] },
      connections: [{ name: "tickets", title: "Tickets", actions: ["count"], credential: true }],
      configuration: { settings: { color: { type: "string", enum: ["red", "blue"] }, nickname: { type: "string", own: true } }, ownerSettings: { project: { type: "string" } } },
      backend: {
        runtime: "javascript", module: "backend.mjs", backendContract: version === "1.0.0" ? "1.5" : "1.6",
        operations: [operation("run"), operation("ask", { tool: { name: "ask", description: "Asks.", target: "thread-server" }, thread: "required" }), operation("on-thread", { thread: "required" })],
        jobs: [{ name: "hourly", operation: `${DESK}/v1/run`, schedule: { intervalMs: 3_600_000 }, scope: "user", target: "controller", input: { steps: [{ operation: "state.write", input: { key: "job", value: "ran" } }] } },
          { name: "shared", operation: `${DESK}/v1/run`, schedule: { intervalMs: 3_600_000 }, scope: "shared", target: "controller", input: { steps: [{ operation: "shared.list", input: {} }] } },
          { name: "beside", operation: `${DESK}/v1/run`, schedule: { intervalMs: 3_600_000 }, scope: "shared", target: "server", input: { steps: [] } }],
        triggers: [{ name: "created", event: "thread.created", operation: `${DESK}/v1/on-thread`, target: "thread-server" }],
      },
    },
  }, {
    "backend.mjs": `
let steps = [];
const outcomes = [];
const next = () => (steps.length > 0 ? [1, steps.shift()] : [0, { outcomes }]);
export const invoke = ({ input }) => { steps = [...(input.steps ?? [])]; return next(); };
export const resume = (outcome) => { outcomes.push(outcome); return next(); };
`,
  });
}

/** A plugin that says nothing about where it runs. Its only reason to run beside a server is the tool, whose operation its window calls too. */
function toolboxPlugin(scratch, pluginId, name) {
  return writePluginPackage(join(scratch, pluginId), {
    name, version: "1.0.0", type: "module",
    kiroshi: { pluginId, hostApi: "^1.0.0", access: { required: [] }, backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.5", operations: [{ name: `${pluginId}/v1/where`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "required", tool: { name: "where", description: "Says where.", target: "thread-server" } }] } },
  }, { "backend.mjs": "export const invoke = ({ target }) => [0, { kind: target.kind }];\nexport const resume = (outcome) => [0, outcome];\n" });
}

/** The outside service of a plugin's connection, which answers any call and keeps the headers of the last one. */
async function outsideService(t) {
  const seen = {};
  const server = createServer(async (request, response) => {
    await buffer(request);
    seen.authorization = request.headers.authorization;
    response.writeHead(200, { "Content-Type": "application/json" }).end('{"result":{"providers":[]}}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}/calls`, seen };
}

/** Every request of a person or an owner, with the headers that the clients of `version` send. */
function client(origin, version) {
  const headers = { "Kiroshi-Api-Version": version === "0.7.0" ? "1.6" : "1.5" };
  const api = async (path, { method = "GET", body, session, headers: more = headers } = {}) => {
    const response = await fetch(new URL(`/api/${path}`, origin), {
      method,
      headers: { Origin: APP, ...(session && { Authorization: `Bearer ${session}` }), ...(body !== undefined && { "Content-Type": "application/json" }), ...more },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const ok = async (path, options) => {
    const { status, body } = await api(path, options);
    assert.ok(status < 300, `${options?.method ?? "GET"} ${path}: ${status} ${JSON.stringify(body)}`);
    return body;
  };
  let calls = 0;
  return {
    api,
    ok,
    async change(session, change) {
      const first = await ok("v1/changes", { method: "POST", session, body: { change } });
      return first.outcome === "confirmation_required" ? ok("v1/changes", { method: "POST", session, body: { change, confirm: first.exposure } }) : first;
    },
    async call(session, operation, input = {}, { target = CONTROLLER, thread } = {}) {
      calls += 1;
      const { status, body } = await api("v1/calls", { method: "POST", session, body: { callId: `call-${version}-${process.pid}-${calls}`, operation, target, input, ...(thread && { thread }) } });
      return status === 200 ? body.result : { refused: body.error?.reason ?? body.error?.code, message: body.error?.message };
    },
    async publish(session, change) {
      const { latest } = (await ok("configuration", { session })).base;
      return ok("configuration/base", { method: "POST", session, body: { expectedRevision: latest.revision, layer: latest.layer, ...change } });
    },
    /** Saves a person's layers, the strongest last. */
    async save(session, ...layers) {
      const { personal } = await ok("configuration", { session });
      return ok("configuration/personal", { method: "PUT", session, body: { expectedRevision: personal.revision, layers: layers.map((plugins, index) => ({ id: `layer-${index + 1}`, name: `Layer ${index + 1}`, plugins })) } });
    },
  };
}

test("a team of fifteen servers goes from 0.6.1 to this version", async (t) => {
  const [V060, V061] = [await release("0.6.0"), await release("0.6.1")];
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-upgrade-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  // Git Identity keeps its records in the home folder of the account that runs the Agent.
  Object.assign(process.env, { HOME: join(scratch, "home"), XDG_STATE_HOME: join(scratch, "home", "state"), KIROSHI_GIT_IDENTITY_STATE_DIR: join(scratch, "identities") });
  // Every server here belongs to one person, so its Agent may bind a thread as it is created.
  process.env.KIROSHI_GIT_IDENTITY_ALLOW_CREATE_TRIGGER = "1";

  const npm = await startNpm(t);
  for (const name of ["git-identity", "quick-prompts", "broam"]) npm.publish(installed("plugins", `kiroshi-plugin-${name}`));
  npm.publish(deskPlugin(scratch));
  npm.publish(toolboxPlugin(scratch, TOOLBOX, "@example/kiroshi-toolbox"));
  npm.publish(toolboxPlugin(scratch, LAMP, "@example/kiroshi-lamp"));
  const outside = await outsideService(t);
  const servers = createFakeServers();
  for (const { url, environmentId, name } of SERVERS) servers.add(url, environmentId, { label: name });
  const provider = await startOidcProvider();
  t.after(() => provider.close());

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  provider.clients["kiroshi-personal"].redirectUris.push(`${origin}/oauth/callback`);
  const state = join(scratch, "controller");
  const running = new Set();
  t.after(async () => {
    for (const one of [...running].reverse()) await one.stop().catch(() => {});
  });
  const stop = async (one) => {
    running.delete(one);
    await one.stop();
  };

  let events = [];
  async function startController({ version, startService, resolveConfiguration }) {
    events = [];
    const log = (event, fields) => events.push({ event, ...fields });
    const options = { state, build: makeBuild(join(scratch, `build-${version}`), version), origin, listen: `127.0.0.1:${port}`, "oidc-issuer": provider.issuer, "oidc-client-id": "kiroshi-personal", owners: JSON.stringify(["owner-1"]) };
    const controller = await startService(resolveConfiguration(options, {}), { connector: servers.connector, agentOptions: { heartbeatMs: 5_000, recordTranscripts: true }, jobOptions: { tickIntervalMs: 0 }, log });
    running.add(controller);
    // Connections of this process to the Controller before are dead, and the first request on each fails.
    await waitFor(async () => (await Promise.allSettled(Array.from({ length: 8 }, () => fetch(`${origin}/healthz`)))).every(({ status }) => status === "fulfilled"), { label: "the Controller answers" });
    return Object.assign(controller, client(origin, version));
  }
  const agents = new Map();
  async function startAgentOf({ startAgent, resolveAgentConfiguration }, { name, url }, options = {}) {
    const configuration = resolveAgentConfiguration({ state: join(scratch, name), "agent-controller": origin, "agent-server": url }, {});
    const agent = await startAgent(configuration, { connector: servers.connector, heartbeatMs: 5_000, probeMs: 1_500, backoffBaseMs: 50, backoffMaxMs: 250, retryBaseMs: 50, retryMaxMs: 250, ...options });
    running.add(agent);
    agents.set(name, agent);
    return agent;
  }
  const idOf = ({ name }) => agents.get(name).enrollment().agentId;
  const targetOf = ({ environmentId }) => ({ kind: "server", environmentId });
  const sessionOf = async (controller, sub, name) => {
    provider.setUser({ sub, name, email: `${name.toLowerCase()}@example.com` });
    const { done } = await signIn({ api: (path, { method, body }) => controller.api(path, { method, body }) }, provider);
    assert.ok(done.body.session, JSON.stringify(done.body));
    return done.body.session;
  };
  const everyoneIsBack = (controller, session, those = APPROVED) => waitFor(async () => {
    const { agents: listed } = await controller.ok("v1/agents", { session });
    return those.every(({ environmentId }) => listed.some(({ server, connected, ready }) => server.environmentId === environmentId && connected && ready));
  }, { label: "all approved Agents are connected and ready", timeoutMs: 15_000 });
  const agentsRunPlugins = (controller, session, ids) => waitFor(async () => {
    const { targets } = await controller.ok("v1/assignment", { session });
    return ids.every((id) => APPROVED.every(({ environmentId }) => targets.some(({ target, plugins }) => target.environmentId === environmentId && plugins.some(({ pluginId, status }) => pluginId === id && status === "active"))));
  }, { label: `${ids} active on all servers`, timeoutMs: 15_000 });

  // --- 0.6.1 with a team's data ---
  let controller = await startController(V061);
  const [ana, ben, cleo, dev] = [await sessionOf(controller, "owner-1", "Ana"), await sessionOf(controller, "member-1", "Ben"), await sessionOf(controller, "member-2", "Cleo"), await sessionOf(controller, "member-3", "Dev")];
  for (const server of SERVERS) await startAgentOf(server.version === "0.6.0" ? V060 : V061, server);
  for (const server of APPROVED) {
    await controller.ok(`agents/${idOf(server)}`, { method: "PATCH", session: ana, body: { name: server.name } });
    await controller.change(ana, { kind: "agent.approve", agentId: idOf(server) });
  }
  await controller.change(ana, { kind: "agent.revoke", agentId: idOf(REJECTED) });
  await controller.change(ana, { kind: "agent.tags", agentId: idOf(SIXTH), tags: ["studio"] });
  // Somebody is paired with each server: Ana with all of them, and Ben with two.
  await waitFor(() => APPROVED.every(({ name }) => agents.get(name).status().reconciled), { label: "all approved Agents are connected", timeoutMs: 15_000 });
  for (const [session, theirs] of [[ana, APPROVED], [ben, [FIRST, SIXTH]]]) for (const server of theirs) await controller.ok("pairings", { method: "POST", session, body: { link: servers.link(server.url), environmentId: server.environmentId } });
  await everyoneIsBack(controller, ana);

  async function add(packageName, version, use, places) {
    const staged = await controller.ok("plugins/stage", { method: "POST", session: ana, body: { source: "npm", packageName, version } });
    const chosen = places ?? "everywhere";
    const confirm = staged.places.filter(({ target }) => chosen === "everywhere" || chosen.some(({ kind }) => kind === target.kind)).flatMap(({ exposure }) => (exposure ? [exposure] : []));
    await controller.ok("plugins/add", { method: "POST", session: ana, body: { requestId: `add-${packageName.split("/")[1]}`, stagedId: staged.stagedId, places: chosen, use, confirm, expectedRevision: staged.revision, expectedBaseRevision: staged.baseRevision } });
  }
  await add("@wyrd-company/kiroshi-plugin-git-identity", "0.3.0", "required");
  await add("@wyrd-company/kiroshi-plugin-quick-prompts", "0.1.0", "off");
  await add("@wyrd-company/kiroshi-plugin-broam", "0.1.1", "on");
  await add("@example/kiroshi-desk", "1.0.0", "on");
  await add("@example/kiroshi-toolbox", "1.0.0", "on");
  // It has the same tool for servers, and the owner wants it on the Controller alone.
  await add("@example/kiroshi-lamp", "1.0.0", "on", [CONTROLLER]);
  await controller.ok(`plugins/${BROAM}/connections/service`, { method: "PUT", session: ana, body: { url: outside.url } });
  await controller.ok(`plugins/${DESK}/connections/tickets`, { method: "PUT", session: ana, body: { url: outside.url, credential: { value: "ticket-secret" } } });
  await controller.publish(ana, {
    summary: "What the team decided",
    layer: { id: "base", name: "Team base", plugins: { [IDENTITY]: { enabled: true, settings: { autoApplyMode: "on-thread-created" } }, [PROMPTS]: { enabled: false }, [BROAM]: { enabled: true }, [TOOLBOX]: { enabled: true }, [LAMP]: { enabled: true }, [DESK]: { enabled: true, settings: { color: "red" } } } },
    required: { [IDENTITY]: { settings: ["name", "defaultEmail"], first: false } },
    locked: { [IDENTITY]: ["autoApplyMode"] },
    owner: { [DESK]: { project: "KIR" } },
  });
  // Ben uses everything and has two layers that disagree, Cleo turned prompts on and allowed nothing yet, and Dev never touched a plugin.
  await controller.save(ben, { [IDENTITY]: { enabled: true, settings: { name: "Ben", defaultEmail: "ben@example.com", sshPublicKey: KEY } }, [PROMPTS]: { enabled: true, settings: {} }, [DESK]: { enabled: true, settings: { color: "red", nickname: "B" } } }, { [DESK]: { enabled: true, settings: { color: "blue" } } });
  await controller.save(cleo, { [PROMPTS]: { enabled: true, settings: {} }, [BROAM]: { enabled: false, settings: {} } });
  for (const session of [ana, ben]) for (const [id, access] of Object.entries({ [IDENTITY]: ["config.read"], [PROMPTS]: ["state.read", "state.write", "shared.read", "shared.write"], [BROAM]: [`connection.call:${BROAM}.service`], [DESK]: ["config.read", "state.read", "state.write", "shared.read", "shared.write", `connection.call:${DESK}.tickets`] })) {
    await controller.ok(`plugins/${id}/grants`, { method: "POST", session, body: { access } });
  }
  await agentsRunPlugins(controller, ana, [IDENTITY]);
  const jobs = await Promise.all([controller.ok("jobs", { method: "POST", session: ben, body: { pluginId: DESK, job: "hourly" } }), controller.ok("jobs", { method: "POST", session: ana, body: { pluginId: DESK, job: "shared" } }), controller.ok("jobs", { method: "POST", session: ana, body: { pluginId: DESK, job: "beside", environmentId: SIXTH.environmentId } })]);

  const steps = (...list) => ({ steps: list.map(([operation, input]) => ({ operation, input })) });
  const outcomes = async (at, session, ...list) => (await at.call(session, `${DESK}/v1/run`, steps(...list))).outcomes?.map(({ result, error }) => result ?? error);
  const threadAt = (server, threadId) => ({ target: targetOf(server), thread: { environmentId: server.environmentId, threadId } });
  assert.equal((await controller.call(ben, `${PROMPTS}/v1/save`, { scope: "mine", ...PROMPT, revision: null })).saved, true);
  assert.equal((await controller.call(ben, `${PROMPTS}/v1/save`, { scope: "team", ...TEAM_PROMPT, revision: null })).saved, true);
  await outcomes(controller, ben, ["state.write", { key: "draft", value: { text: "kept" } }], ["shared.write", { key: "list", value: [1], expectedRevision: null }]);
  assert.equal((await controller.call(ben, `${IDENTITY}/v1/bind-thread-identity`, {}, threadAt(FIRST, "ordinary-1"))).status, "bound");
  assert.equal((await controller.call(ben, `${IDENTITY}/v1/bind-thread-identity`, {}, threadAt(SIXTH, DELEGATED))).status, "bound");

  /** What people and owners rely on, read through the API as `version` defines it. */
  async function readEverything(at) {
    const [{ plugins }, bens, cleos, { agents: listed, revision }, { bindings, policies }, bensPairings] = await Promise.all([at.ok("plugins", { session: ana }), at.ok("configuration", { session: ben }), at.ok("configuration", { session: cleo }), at.ok("v1/agents", { session: ana }), at.ok("v1/policies", { session: ana }), at.ok("pairings", { session: ben })]);
    const settingsOf = ({ base, personal, effective }) => ({ layer: base.latest.layer, locked: base.latest.locked, owner: base.latest.owner, required: Object.keys(base.latest.required ?? {}), base: base.latest.revision, personal: { revision: personal.revision, layers: personal.layers }, effective: effective.plugins });
    const mine = await at.call(ben, `${PROMPTS}/v1/list`, { scope: "mine" });
    const team = await at.call(ben, `${PROMPTS}/v1/list`, { scope: "team" });
    return {
      plugins: plugins.map(({ pluginId, version, trust, placeKinds, assignedTargets }) => ({ pluginId, version, trust, placeKinds, on: assignedTargets.map(({ target, status }) => `${target.environmentId ?? "controller"} ${status}`).sort() })),
      ben: settingsOf(bens),
      cleo: settingsOf(cleos),
      agents: listed.map(({ agentId, name, state: approval, tags, server }) => ({ agentId, name, approval, tags, server })),
      revision,
      bindings: bindings.map(({ id }) => id).sort(),
      policies: policies.map(({ name }) => name).sort(),
      pairings: bensPairings,
      prompts: [mine.prompts, team.prompts],
      desk: await outcomes(at, ben, ["state.read", { key: "draft" }], ["shared.read", { key: "list" }], ["config.read", {}], ["connection.call", { connection: `${DESK}.tickets`, action: "count", payload: {} }]),
      credential: outside.seen.authorization,
      broam: await at.call(ben, `${BROAM}/v1/call`, { action: "overview", payload: {} }),
      identities: [await at.call(ben, `${IDENTITY}/v1/get-thread-identity`, {}, threadAt(FIRST, "ordinary-1")), await at.call(ben, `${IDENTITY}/v1/get-thread-identity`, {}, threadAt(SIXTH, DELEGATED))],
      toolbox: await at.call(ben, `${TOOLBOX}/v1/where`, {}, threadAt(FIRST, "ordinary-1")),
      jobs: [await at.ok("jobs", { session: ben }), await at.ok("jobs", { session: ana })],
    };
  }
  /** What plugins do by themselves for a new thread and at a job's time, on `server`. */
  let hours = 0;
  async function byThemselves(server, threadId) {
    hours += 1;
    await controller.ok("jobs/tick", { method: "POST", session: ana, body: { now: Date.now() + hours * 3_600_000 + 60_000 } });
    const [own, shared, beside] = await Promise.all(jobs.map(async ({ instanceId }, index) => (await controller.ok(`v1/jobs/${encodeURIComponent(instanceId)}/records`, { session: index === 0 ? ben : ana })).records.map(({ state: done, reason, error }) => [done, reason ?? error?.reason].filter(Boolean).join(" "))));
    const mark = events.length;
    servers.emit(server.url, { threadId, kind: "thread.created", data: {} });
    const triggered = () => events.slice(mark).filter((entry) => entry.threadId === threadId && entry.pluginId !== undefined);
    const plugins = [DESK, IDENTITY];
    await waitFor(() => plugins.every((id) => triggered().some(({ pluginId }) => pluginId === id)), { label: "the triggers of a new thread" });
    await controller.extensions.triggers.whenIdle();
    const { bound } = await controller.call(ben, `${IDENTITY}/v1/get-thread-identity`, {}, threadAt(server, threadId));
    return { jobs: { own, shared, beside }, triggers: [...new Set(triggered().map(({ pluginId, outcome, reason }) => `${pluginId} ${reason ?? outcome}`))].sort(), bound };
  }
  const promptsOf = (session) => controller.call(session, `${PROMPTS}/v1/list`, { scope: "team" });
  const statesOf = async (...of) => {
    const { agents: listed } = await controller.ok("v1/agents", { session: ana });
    return of.map((server) => listed.find((agent) => agent.server.environmentId === server.environmentId).state);
  };
  const RAN = [`${DESK} result`, `${IDENTITY} result`];
  assert.equal((await promptsOf(cleo)).refused, "grant_missing");
  assert.deepEqual(await byThemselves(SIXTH, "created-0.6.1"), { jobs: { own: ["completed"], shared: ["completed"], beside: ["completed"] }, triggers: RAN, bound: true });
  const before = await readEverything(controller);
  assert.deepEqual([before.credential, before.desk[0].value, before.toolbox, before.prompts.map(({ length }) => length), before.identities.map(({ bound }) => bound), before.broam, before.plugins.find(({ pluginId }) => pluginId === LAMP).on, before.ben.effective[DESK].settings], ["Bearer ticket-secret", { text: "kept" }, { kind: "agent" }, [1, 1], [true, true], { result: { providers: [] } }, ["controller active"], { color: "blue", nickname: "B" }], "0.6.1 did all of this");
  await stop(agents.get(AWAY.name));
  await stop(controller);
  const backup = join(scratch, "backup");
  cpSync(state, backup, { recursive: true });

  const isTheSame = async (label, { except = [] } = {}) => {
    const after = await readEverything(controller);
    for (const part of Object.keys(before).filter((name) => !except.includes(name))) await t.test(`${label}: the same ${part}`, () => assert.deepEqual(after[part], before[part]));
  };

  // --- The Controller first ---
  controller = await startController(NEXT);
  await t.test("each approved server is back with its Agent of 0.6, and one that was off once it is on again", async () => {
    await everyoneIsBack(controller, ana, APPROVED.filter((server) => server !== AWAY));
    const { agents: listed } = await controller.ok("v1/agents", { session: ana });
    assert.deepEqual(listed.filter(({ state: approval, connected }) => approval === "approved" && !connected).map(({ name }) => name), [AWAY.name]);
    await startAgentOf(V061, AWAY);
    await everyoneIsBack(controller, ana);
    await agentsRunPlugins(controller, ana, [IDENTITY, DESK, TOOLBOX]);
  });
  await t.test("everybody is still signed in", async () => {
    for (const session of [ana, ben, cleo, dev]) await controller.ok("auth/session", { session });
  });
  await isTheSame("0.7.0 with Agents of 0.6");
  await t.test("a plugin that was on works without the permissions that were missing", async () => assert.equal((await promptsOf(cleo)).prompts.length, 1));
  await t.test("a request of a 0.6 window to allow something is answered as gone", async () => assert.equal((await controller.api(`plugins/${PROMPTS}/grants`, { method: "POST", session: cleo, body: { access: ["state.read"] }, headers: {} })).status, 410));
  await t.test("the released plugins ask nobody for a setup, whatever is missing", async () => {
    const { plugins } = await controller.ok("plugins", { session: cleo });
    assert.deepEqual([plugins.length, plugins.filter(({ setup }) => setup?.ready !== true)], [6, []]);
    assert.equal(plugins.find(({ pluginId }) => pluginId === IDENTITY).use, "required");
  });
  await t.test("what somebody hid stays hidden", async () => {
    const { createLiveActivation, kiroshiMemoryKey } = await loadFrontendRuntime(scratch);
    const { user } = await controller.ok("auth/session", { session: ben });
    const storage = memoryStorage();
    const hidden = [`${IDENTITY}/thread-identity`, `${BROAM}/budget`];
    storage.setItem("kiroshi:hidden-contributions:v1", JSON.stringify({ v: 1, byAccount: { [origin]: { [user.userId]: hidden } } }));
    storage.setItem(kiroshiMemoryKey(origin), JSON.stringify({ session: ben }));
    const activation = createLiveActivation({
      storage,
      loadModule: async () => ({}),
      webSocket: (url) => new WebSocket(url, { headers: { Origin: APP } }),
      fetch: (url, init) => (url === "/kiroshi-config.json" ? Response.json({ kind: "kiroshi-service-configuration", version: 1, origin, apiUrl: `${origin}/api/`, eventsUrl: `${origin.replace("http:", "ws:")}/ws` }) : fetch(url, { ...init, headers: { Origin: APP, ...init?.headers } })),
    });
    try {
      await activation.start();
      await waitFor(() => activation.getState().user, { label: "the window is signed in with the session it kept" });
      assert.deepEqual([activation.getState().user.userId, activation.getState().hiddenContributions], [user.userId, hidden]);
    } finally {
      activation.close();
    }
  });
  await t.test("on an Agent of 0.6, what has no person does not run", async () => {
    const found = await byThemselves(SIXTH, "created-0.7.0");
    assert.deepEqual(found, { jobs: { own: Array(2).fill("completed"), shared: Array(2).fill("completed"), beside: ["completed", "unavailable incompatible"] }, triggers: [`${DESK} incompatible`, `${IDENTITY} incompatible`], bound: false });
  });
  await t.test("a server that waited still waits and one that was rejected stays out, until an owner decides", async () => {
    assert.deepEqual(await statesOf(WAITING, REJECTED), ["pending", "revoked"]);
    await controller.change(ana, { kind: "agent.approve", agentId: idOf(WAITING) });
    await waitFor(() => agents.get(WAITING.name).status().reconciled, { label: "the server is connected" });
  });

  // --- The servers one by one, one from each release, and both that were not approved ---
  await t.test("servers follow one by one", async () => {
    for (const server of [FIRST, SIXTH, WAITING, REJECTED]) {
      await stop(agents.get(server.name));
      await startAgentOf(NEXT, server);
      await everyoneIsBack(controller, ana);
      await agentsRunPlugins(controller, ana, [IDENTITY, DESK, TOOLBOX]);
    }
    assert.deepEqual(await statesOf(FIRST, SIXTH, WAITING, REJECTED), ["approved", "approved", "approved", "revoked"]);
  });
  await t.test("a plugin's update for 0.7 names each server that has to follow first, and changes nothing yet", async () => {
    npm.publish(deskPlugin(scratch, "2.0.0"));
    const { blocked } = await controller.ok("plugins/stage", { method: "POST", session: ana, body: { pluginId: DESK, version: "2.0.0" } });
    assert.deepEqual(blocked.map(({ target, reason }) => `${target.environmentId} ${reason}`).sort(), APPROVED.filter((server) => ![FIRST, SIXTH].includes(server)).map(({ environmentId }) => `${environmentId} incompatible`).sort());
    const { version, assignedTargets } = (await controller.ok("plugins", { session: ana })).plugins.find(({ pluginId }) => pluginId === DESK);
    assert.equal(version, "1.0.0");
    assert.deepEqual(APPROVED.filter(({ environmentId }) => !assignedTargets.some(({ target, status }) => target.environmentId === environmentId && status === "active")), []);
  });
  await t.test("each server keeps its name, its groups and its approval when its Agent is updated", async () => {
    const { agents: listed } = await controller.ok("v1/agents", { session: ana });
    const now = listed.map(({ agentId, name, state: approval, tags, server }) => ({ agentId, name, approval, tags, server }));
    assert.deepEqual(now, before.agents.map((agent) => (agent.server.environmentId === WAITING.environmentId ? { ...agent, approval: "approved" } : agent)));
    assert.deepEqual(now.find(({ name }) => name === SIXTH.name).tags, ["studio"]);
  });
  await isTheSame("with updated and older Agents", { except: ["agents", "plugins", "revision", "jobs"] });
  await t.test("on an updated Agent, what has no person runs again without the missed run, and Git Identity 0.3.0 finds no person to bind", async () => {
    const found = await byThemselves(SIXTH, "created-later");
    assert.deepEqual(found, { jobs: { own: Array(3).fill("completed"), shared: Array(3).fill("completed"), beside: ["completed", "unavailable incompatible", "completed"] }, triggers: RAN, bound: false });
  });

  await t.test("without the setting that lets a server bind at creation, Git Identity 0.3.0 tells its window to bind", async () => {
    delete process.env.KIROSHI_GIT_IDENTITY_ALLOW_CREATE_TRIGGER;
    const thread = threadAt(SIXTH, "created-later");
    assert.equal((await controller.call(ben, `${IDENTITY}/v1/get-thread-identity`, {}, thread)).createTriggerAllowed, false);
    assert.equal((await controller.call(ben, `${IDENTITY}/v1/bind-thread-identity`, { replace: false }, thread)).status, "bound");
    process.env.KIROSHI_GIT_IDENTITY_ALLOW_CREATE_TRIGGER = "1";
  });

  // --- And back, with Agents of three releases ---
  await stop(controller);
  rmSync(state, { recursive: true });
  cpSync(backup, state, { recursive: true });
  controller = await startController(V061);
  await t.test("0.6.1 starts from its backup", async () => {
    await everyoneIsBack(controller, ana);
    await agentsRunPlugins(controller, ana, [IDENTITY, DESK, TOOLBOX]);
  });
  await isTheSame("back on 0.6.1");
  await t.test("an updated Agent goes back to 0.6.1 on its own state", async () => {
    await stop(agents.get(SIXTH.name));
    await startAgentOf(V061, SIXTH);
    await everyoneIsBack(controller, ana);
    await agentsRunPlugins(controller, ana, [IDENTITY, DESK, TOOLBOX]);
  });
});
