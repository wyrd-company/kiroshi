// The credential of a connection, from the owner who enters it to the call that uses it: where it is
// kept, who can use it, and that nothing else gets to see it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { API_VERSION_HEADER, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createStoredSecrets } from "../src/extensions/stored-secrets.mjs";
import { CONNECTIONS_FILE, createConnections } from "../src/plugins/connections.mjs";
import { signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { OPENBAO_TOKEN, startOpenBao } from "./support/openbao.mjs";
import { applyOwnerChange, CONTRACT_HEADERS, enrollAndApproveAgent, installLocalPlugin, setPersonalPluginEnabled, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const NAME = "example.tracker.issues";
const PLACE = `kv/kiroshi/connections/${NAME}`;
const ADDRESS = "https://tracker.example/rpc";
const OWNER = { userId: "user-ana", owner: true };

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-connections-"));
let provider;
before(async () => {
  provider = await startOidcProvider();
});
after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

let folders = 0;
const folder = () => {
  const dir = join(scratch, `folder-${(folders += 1)}`);
  mkdirSync(dir);
  return dir;
};

const manifest = { connections: [{ name: "issues", title: "Issue tracker", actions: ["list"], credential: true }] };

/** The connections of a Controller with a made-up OpenBao, without the Controller. */
async function open(t, dir = folder()) {
  const bao = await startOpenBao();
  t.after(() => bao.close());
  const secrets = createStoredSecrets({ vault: { address: bao.address, mount: "kv", "write-path": "kiroshi", auth: { mode: "token", token: OPENBAO_TOKEN } } });
  return { bao, dir, connections: createConnections({ dir, secrets, manifestOf: (pluginId) => (pluginId === "example.tracker" ? manifest : null) }) };
}

const call = (connections, pluginId = "example.tracker") => connections.authorize(pluginId, { connection: NAME, action: "list" });
const reached = async (connections) => {
  const { authorization } = await call(connections);
  return [authorization.url, authorization.bearerToken];
};

test("a call that reads the credential while an owner changes it and the address never sends one to the other's address", async (t) => {
  const { bao, connections } = await open(t);
  await connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: "https://old.example/", credential: { value: "old" } });
  let change;
  bao.onRequest = async () => {
    if (change) return;
    change = connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: "https://new.example/", credential: { value: "new" } });
    await change;
  };
  assert.deepEqual(await reached(connections), ["https://new.example/", "new"]);
});

test("a Controller that stops while it writes a credential does not send it to the old address", async (t) => {
  const { bao, dir, connections } = await open(t);
  await connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: "https://old.example/", credential: { value: "old" } });
  bao.loseWrites = "after";
  await assert.rejects(connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: "https://new.example/", credential: { value: "new" } }), { code: "unavailable" });

  // What is on disk now is what a Controller finds that starts again.
  const again = createConnections({ dir, secrets: createStoredSecrets({ vault: { address: bao.address, mount: "kv", "write-path": "kiroshi", auth: { mode: "token", token: OPENBAO_TOKEN } } }), manifestOf: () => manifest });
  assert.equal((await call(again)).outcome.error.code, "backend_failed");
  bao.loseWrites = null;
  const entered = await again.setOfPlugin(OWNER, "example.tracker", "issues", { url: "https://new.example/", credential: { value: "newer" } });
  assert.equal(entered.url, "https://new.example/");
  assert.deepEqual(await reached(again), ["https://new.example/", "newer"]);
});

test("two owners who enter a credential at once are served one after the other", async (t) => {
  const { bao, connections } = await open(t);
  const enter = (host) => connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: `https://${host}.example/`, credential: { value: host } });
  await Promise.all([enter("first"), enter("second")]);
  assert.deepEqual(await reached(connections), ["https://second.example/", "second"]);
  assert.deepEqual(bao.versions(PLACE), [{ credential: "first" }, { credential: "second" }]);
});

test("a first credential that OpenBao refuses leaves no connection, and one it refuses to delete leaves the connection", async (t) => {
  const { bao, connections } = await open(t);
  bao.allows = (method) => method === "GET";
  await assert.rejects(connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: ADDRESS, credential: { value: "first" } }), { code: "refused" });
  assert.deepEqual(connections.list(OWNER), []);
  assert.equal((await call(connections)).outcome.error.code, "denied");

  bao.allows = (method, url) => !url.includes("/delete/");
  await connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: ADDRESS, credential: { value: "first" } });
  await assert.rejects(connections.removeOfPlugin(OWNER, "example.tracker", "issues"), { code: "refused" });
  await assert.rejects(connections.remove(OWNER, NAME), { code: "refused" });
  assert.deepEqual(await reached(connections), [ADDRESS, "first"]);
});

/** A plugin whose operation asks a connection and answers with everything its worker was ever given. */
function askingPlugin(pluginId, connections) {
  return writePluginPackage(
    join(folder(), pluginId),
    {
      name: `@example/${pluginId.replace(".", "-")}`,
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId,
        hostApi: "^1.0.0",
        access: { required: ["connection.call:issues", `connection.call:${NAME}`], optional: [] },
        ...(connections && { connections }),
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.4",
          operations: [{ name: `${pluginId}/v1/ask`, input: { type: "object" }, result: { type: "object" }, access: ["connection.call:issues", `connection.call:${NAME}`], thread: "none" }],
        },
      },
    },
    {
      "backend.mjs": `
const seen = [];
export const invoke = (...given) => {
  seen.push(given, process.argv, process.env);
  const { connection, action = "list" } = JSON.parse(JSON.stringify(given)).map((part) => part?.input ?? part).find((part) => part?.connection);
  return [1, { operation: "connection.call", input: { connection, action, payload: {} } }];
};
export const resume = (...given) => {
  seen.push(given);
  return [0, { seen: JSON.stringify(seen), outcome: given.at(-1) }];
};
`,
    },
  );
}

const filesBelow = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

/** A Controller with an owner, a member and two plugins that are on for both, and all that came out of it. */
async function startWithPlugins({ stateDir, extraOptions = {} } = {}) {
  const asked = [];
  const answers = [];
  const connectionExecutor = async ({ url, action, headers }) => {
    asked.push([url, action, headers.authorization]);
    return { items: ["ISSUE-1"] };
  };
  const servers = createFakeServers();
  servers.add("http://127.0.0.1:41811", "env-a");
  const controller = await startController({
    scratch,
    provider,
    connector: servers.connector,
    stateDir,
    extraOptions: { "pairing-origins": JSON.stringify(["https://tracker.example"]), ...extraOptions },
    connectionExecutor,
  });
  const sessionOf = async (user) => (provider.setUser(user), (await signIn(controller, provider)).done.body.session);
  const owner = await sessionOf({ sub: "owner-1", name: "Ana", email: "ana@example.com" });
  const member = await sessionOf({ sub: "member-1", name: "Ben", email: "ben@example.com" });
  const send = async (path, options) => {
    const answer = await controller.api(path, { ...options, headers: { ...CONTRACT_HEADERS, ...options.headers } });
    answers.push(answer);
    return answer;
  };
  if (!stateDir) {
    for (const [pluginId, connections] of [["example.tracker", manifest.connections], ["example.other"]]) await installLocalPlugin(controller, owner, askingPlugin(pluginId, connections));
    await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "team", plugins: ["example.tracker", "example.other"] });
    await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "team", selector: { kind: "controller" } });
    for (const session of [owner, member]) {
      await setPersonalPluginEnabled(controller, session, { "example.tracker": true, "example.other": true });
      for (const pluginId of ["example.tracker", "example.other"]) await controller.api(`plugins/${pluginId}/grants`, { method: "POST", session, body: { access: ["connection.call:issues", `connection.call:${NAME}`] } });
    }
  }
  let calls = 0;
  const agents = [];
  return {
    controller,
    owner,
    /** Runs both plugins on an Agent too, whose server the owner paired. */
    async addAgent() {
      const log = (event, fields) => controller.events.push({ event, ...fields });
      const added = await enrollAndApproveAgent({ scratch, controller, ownerSession: owner, serverUrl: "http://127.0.0.1:41811", connector: servers.connector, name: "studio", agentRuntimeOptions: { connectionExecutor, log } });
      agents.push(added);
      assert.equal((await controller.api("pairings", { method: "POST", session: owner, body: { link: servers.link("http://127.0.0.1:41811"), environmentId: "env-a" } })).status, 201);
      await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "team", selector: { kind: "agent", agentId: added.agentId } });
      await waitFor(async () => (await controller.v1("assignment", { session: owner })).body.targets.find(({ target }) => target.kind === "agent")?.plugins.every(({ status }) => status === "active"), { label: "the plugins to run on the Agent" });
    },
    async stop() {
      for (const { agent } of agents) await agent.stop();
      await controller.stop();
    },
    member,
    asked,
    send,
    /** Everything but the credential's own way to the service: each answer, the log and the files of the state. */
    everything: () => JSON.stringify([answers.map(({ headers, body }) => [[...headers], body]), controller.events]) + [controller.state, ...agents.map(({ stateDir: at }) => at)].flatMap(filesBelow).map((file) => readFileSync(file, "latin1")).join("\n"),
    ask: async (pluginId, input = { connection: NAME }, session = member, target = { kind: "controller" }) => {
      const { status, body } = await send("v1/calls", { method: "POST", session, body: { callId: `asks-${(calls += 1)}-${pluginId}`, operation: `${pluginId}/v1/ask`, target, input } });
      assert.equal(status, 200, JSON.stringify(body));
      assert.ok(body.result.seen.includes(JSON.stringify(body.result.outcome)), "the answer holds what the worker was given");
      return body.result.outcome;
    },
  };
}

test("an owner enters the credential of a plugin's connection, which only that plugin's calls carry and nothing shows", async (t) => {
  const bao = await startOpenBao();
  t.after(() => bao.close());
  const tokenFile = join(folder(), "token");
  writeFileSync(tokenFile, OPENBAO_TOKEN, { mode: 0o600 });
  const team = await startWithPlugins({ extraOptions: { "vault-address": bao.address, "vault-mount": "kv", "vault-auth-mode": "token", "vault-auth-token-file": tokenFile } });
  const { owner, member, asked, send, ask } = team;
  try {
    const path = "plugins/example.tracker/connections";
    const planted = "planted-credential-7c21";
    const listed = await send(path, { session: owner });
    assert.ok(isApiValue("PluginConnectionList", listed.body), JSON.stringify(listed.body));
    const nothingYet = { name: "issues", title: "Issue tracker", actions: ["list"], needsCredential: true, url: null, credential: null, keepsCredential: { kept: "vault", mount: "kv", path: `kiroshi/connections/${NAME}` } };
    assert.deepEqual(listed.body, { pluginId: "example.tracker", connections: [nothingYet] });
    assert.equal(JSON.stringify(await ask("example.tracker")).includes("is not configured"), true);

    const entered = await send(`${path}/issues`, { method: "PUT", session: owner, body: { url: ADDRESS, credential: { value: planted } } });
    assert.equal(entered.status, 200, JSON.stringify(entered.body));
    assert.ok(isApiValue("PluginConnection", entered.body), JSON.stringify(entered.body));
    assert.deepEqual([entered.body.url, entered.body.credential.kept, entered.body.credential.key], [ADDRESS, "vault", "credential"]);
    assert.deepEqual(bao.versions(PLACE), [{ credential: planted }]);

    assert.equal(JSON.stringify(await ask("example.tracker")).includes("ISSUE-1"), true);
    assert.deepEqual(asked, [[ADDRESS, "list", `Bearer ${planted}`]]);
    assert.equal(JSON.stringify(await ask("example.other")).includes("belongs to another plugin"), true);
    assert.equal(JSON.stringify(await ask("example.tracker", { connection: NAME, action: "delete" })).includes("is not allowed"), true);
    assert.equal(asked.length, 1);

    await team.addAgent();
    const there = [{ connection: NAME }, owner, { kind: "server", environmentId: "env-a" }];
    assert.equal(JSON.stringify(await ask("example.tracker", ...there)).includes("ISSUE-1"), true);
    assert.deepEqual(asked.splice(1), [[ADDRESS, "list", `Bearer ${planted}`]]);
    assert.equal(JSON.stringify(await ask("example.other", ...there)).includes("belongs to another plugin"), true);

    // Replaced in OpenBao by hand, then deleted there.
    bao.write(PLACE, { credential: "planted-by-hand-90ab" });
    await ask("example.tracker");
    assert.deepEqual(asked.at(-1), [ADDRESS, "list", "Bearer planted-by-hand-90ab"]);
    bao.deleteLatest(PLACE);
    assert.equal(JSON.stringify(await ask("example.tracker")).includes("backend_failed"), true);
    assert.equal(asked.length, 2, "a call without its credential is not sent");

    // Only a service owner reads or changes it, with an API version that has it.
    for (const [method, target, body] of [["GET", path], ["PUT", `${path}/issues`, { url: ADDRESS, credential: { value: planted } }], ["DELETE", `${path}/issues`]]) {
      assert.deepEqual((await send(target, { method, session: member, body })).body.error.reason, "not_owner");
      assert.deepEqual((await send(target, { method, session: owner, body, headers: { [API_VERSION_HEADER]: "1.2" } })).body.error.code, "unsupported_version");
    }
    assert.deepEqual((await send("connections", { session: member })).body, { connections: [] });
    assert.deepEqual((await send("connections", { session: owner })).body.connections.map(({ name, allowedActions, hasCredentials }) => [name, allowedActions, hasCredentials]), [[NAME, ["list"], true]]);

    // Refusals hold no secret either.
    const put = (target, body) => send(target, { method: "PUT", session: owner, body });
    assert.equal((await put(`${path}/builds`, { url: ADDRESS, credential: { value: planted } })).body.error.reason, "unknown_connection");
    assert.equal((await put("plugins/example.gone/connections/issues", { url: ADDRESS, credential: { value: planted } })).body.error.reason, "unknown_plugin");
    assert.equal((await put(`${path}/issues`, { url: "https://elsewhere.invalid/", credential: { value: planted } })).body.error.code, "denied");
    assert.equal((await put(`${path}/issues`, { url: ADDRESS, credential: { secret: planted } })).body.error.code, "invalid_input");
    bao.write(PLACE, { credential: "planted-by-hand-90ab" });
    assert.equal((await put(`${path}/issues`, { url: ADDRESS, credential: { value: planted } })).body.error.reason, "secret_changed");
    bao.allows = () => false;
    assert.equal((await put(`${path}/issues`, { url: ADDRESS, credential: { value: planted } })).body.error.reason, "secret_refused");
    bao.allows = () => true;

    const removed = await send(`${path}/issues`, { method: "DELETE", session: owner });
    assert.deepEqual([removed.status, removed.body], [200, nothingYet]);
    assert.deepEqual(bao.latest(PLACE), { credential: "planted-by-hand-90ab" }, "somebody else wrote it");

    const everything = team.everything();
    assert.ok(everything.includes("ISSUE-1") && everything.includes("connection-configured"));
    for (const secret of [planted, "planted-by-hand-90ab", OPENBAO_TOKEN]) assert.equal(everything.includes(secret), false, secret);
  } finally {
    await team.stop();
  }
});

test("without OpenBao a credential is in one private file, and one that Kiroshi 0.4.0 kept there still works", async () => {
  const team = await startWithPlugins();
  const { controller, owner, asked, send, ask } = team;
  const file = join(controller.state, "controller", CONNECTIONS_FILE);
  const planted = "planted-credential-41fe";
  try {
    const entered = await send("plugins/example.tracker/connections/issues", { method: "PUT", session: owner, body: { url: ADDRESS, credential: { value: planted } } });
    assert.deepEqual([entered.body.credential, entered.body.keepsCredential], [{ kept: "controller" }, { kept: "controller" }]);
    await ask("example.tracker");
    assert.deepEqual(asked, [[ADDRESS, "list", `Bearer ${planted}`]]);
    assert.deepEqual(filesBelow(controller.state).filter((name) => readFileSync(name, "latin1").includes(planted)), [file]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const { connections: kept } = JSON.parse(readFileSync(file, "utf8"));
    rmSync(file);
    assert.equal(team.everything().includes(planted), false);
    writeFileSync(file, JSON.stringify({ connections: kept }), { mode: 0o600 });
  } finally {
    await controller.stop();
  }

  // As 0.4.0 wrote it, for every plugin.
  writeFileSync(file, JSON.stringify({ connections: { issues: { name: "issues", url: ADDRESS, allowedActions: ["list"], bearerToken: "kept-by-0.4.0", headers: { "x-team": "tools" } } } }), { mode: 0o600 });
  const bao = await startOpenBao();
  const tokenFile = join(folder(), "token");
  writeFileSync(tokenFile, OPENBAO_TOKEN, { mode: 0o600 });
  const upgraded = await startWithPlugins({ stateDir: controller.state, extraOptions: { "vault-address": bao.address, "vault-mount": "kv", "vault-auth-mode": "token", "vault-auth-token-file": tokenFile } });
  try {
    for (const pluginId of ["example.tracker", "example.other"]) await upgraded.ask(pluginId, { connection: "issues" });
    assert.deepEqual(upgraded.asked, [[ADDRESS, "list", "Bearer kept-by-0.4.0"], [ADDRESS, "list", "Bearer kept-by-0.4.0"]]);

    // Entered again, it goes to OpenBao.
    const register = (body) => upgraded.send("connections", { method: "POST", session: upgraded.owner, body: { name: "issues", url: ADDRESS, allowedActions: ["list"], ...body } });
    assert.deepEqual((await register({ bearerToken: "entered-again" })).body, { name: "issues", url: ADDRESS, allowedActions: ["list"], hasCredentials: true });
    assert.deepEqual(bao.versions("kv/kiroshi/connections/issues"), [{ credential: "entered-again" }]);
    assert.equal(/kept-by-0\.4\.0|entered-again/u.test(readFileSync(file, "utf8")), false);
    bao.write("kv/team/tracker", { token: "saved by hand" });
    assert.equal((await register({ credential: { path: "team/tracker", key: "token" } })).status, 201);
    await upgraded.ask("example.other", { connection: "issues" });
    assert.deepEqual(upgraded.asked.at(-1), [ADDRESS, "list", "Bearer saved by hand"]);
    assert.equal(bao.latest("kv/kiroshi/connections/issues"), null);
    assert.equal((await register({ credential: { value: 5 } })).body.error.code, "invalid_input");
  } finally {
    await upgraded.controller.stop();
    await bao.close();
  }
});
