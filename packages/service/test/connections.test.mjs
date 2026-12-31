// The credential of a connection, from the owner who enters it to the call that uses it: where it is
// kept, who can use it, and that nothing else gets to see it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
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

/** The connections of a Controller with a made-up OpenBao, without the Controller. `again` opens them as one that starts anew, with other `vault` settings. */
async function open(t) {
  const bao = await startOpenBao();
  t.after(() => bao.close());
  const dir = folder();
  const installed = { "example.tracker": manifest, "example.other": {} };
  const again = (vault = {}) =>
    createConnections({
      dir,
      secrets: createStoredSecrets({ vault: { address: bao.address, mount: "kv", "write-path": "kiroshi", auth: { mode: "token", token: OPENBAO_TOKEN }, ...vault } }),
      manifestOf: (pluginId) => installed[pluginId] ?? null,
    });
  return { bao, installed, again, connections: again(), saved: () => JSON.parse(readFileSync(join(dir, CONNECTIONS_FILE), "utf8")).connections[NAME] };
}

const enter = (connections, host, credential = { value: host }) => connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: `https://${host}.example/`, credential });

const call = (connections, pluginId = "example.tracker") => connections.authorize(pluginId, { connection: NAME, action: "list" });
const reached = async (connections) => {
  const { authorization } = await call(connections);
  return [authorization.url, authorization.bearerToken];
};

test("a call that reads the credential while an owner changes it and the address never sends one to the other's address", async (t) => {
  const { bao, connections } = await open(t);
  bao.write("kv/team/tracker", { token: "saved by hand" });
  await enter(connections, "old");
  const callDuring = async (host, credential) => {
    let change;
    bao.onRequest = async () => {
      if (change) return;
      change = enter(connections, host, credential);
      await change;
    };
    return reached(connections);
  };
  assert.deepEqual(await callDuring("new"), ["https://new.example/", "new"]);
  assert.deepEqual(await callDuring("newer", { path: "team/tracker", key: "token" }), ["https://newer.example/", "saved by hand"], "the one it began with is deleted by then");
});

test("a call that no person began any more once its credential is read is refused", async (t) => {
  const { bao, installed, connections } = await open(t);
  installed["example.tracker"] = { connections: [{ ...manifest.connections[0], personOnly: true }] };
  await enter(connections, "first");
  let origin = "person";
  const begun = { origin: () => origin, place: "controller", hasPerson: true };
  const ask = () => connections.authorize("example.tracker", { connection: NAME, action: "list" }, begun);
  assert.equal((await ask()).authorization.bearerToken, "first");
  bao.onRequest = async () => void (origin = null);
  const { outcome } = await ask();
  assert.deepEqual([outcome.error.code, outcome.error.reason], ["denied", "grant_missing"]);
  assert.match(outcome.error.message, /who began this call/u);
});

test("a call that the connection does not serve is denied whether or not its credential can be read", async (t) => {
  const { bao, installed, connections } = await open(t);
  installed["example.tracker"] = { connections: [{ ...manifest.connections[0], personOnly: true }] };
  await enter(connections, "first");
  const ask = (origin) => connections.authorize("example.tracker", { connection: NAME, action: "list" }, { origin: () => origin, place: "controller", hasPerson: true });
  const asked = bao.requests.length;
  const denied = await ask("agent");
  assert.match(denied.outcome.error.message, /only calls that a person began/u);
  bao.deleteLatest(PLACE);
  assert.deepEqual(await ask("agent"), denied);
  assert.equal(bao.requests.length, asked, "OpenBao is not asked for a call that is refused");
  assert.equal((await ask("person")).outcome.error.code, "backend_failed");
});

test("a call follows the connection as it is once its credential is read", async (t) => {
  const { bao, installed, connections } = await open(t);
  bao.write("kv/team/tracker", { token: "saved by hand" });
  const begun = { origin: () => "agent", place: "server", hasPerson: true };
  /** What a call gets when `change` happens while OpenBao is asked for the credential. */
  const callDuring = async (name, change) => {
    let isChanged = false;
    bao.onRequest = async () => {
      if (isChanged) return;
      isChanged = true;
      await change();
    };
    const { authorization, outcome } = await connections.authorize("example.tracker", { connection: name, action: "list" }, begun);
    assert.ok(isChanged);
    return outcome?.error.message ?? { signed: authorization.signed === true };
  };
  const share = (rules) => connections.register(OWNER, { name: "shared", url: "https://shared.example/", allowedActions: ["list"], credential: { path: "team/tracker", key: "token" }, ...rules });
  const declare = (rules) => (installed["example.tracker"] = { connections: rules && [{ ...manifest.connections[0], ...rules }] });
  const signed = { signed: true };
  for (const [rules, expected] of [
    [signed, signed],
    [{ personOnly: true }, /only calls that a person began/u],
    [{ controllerOnly: true }, /only calls that run on the Controller/u],
    [{ onlyPlugin: "example.other" }, /serves only the plugin/u],
    [{ allowedActions: ["read"] }, /is not allowed/u],
  ]) {
    await share({});
    const shared = await callDuring("shared", () => share(rules));
    if (expected === signed) assert.deepEqual(shared, signed);
    else assert.match(shared, expected);
    if (rules.onlyPlugin || rules.allowedActions) continue;
    // The same when an update of the plugin changes what it declares.
    declare({});
    await enter(connections, "first");
    const own = await callDuring(NAME, async () => declare(rules));
    if (expected === signed) assert.deepEqual(own, signed);
    else assert.match(own, expected);
  }
  declare({});
  assert.match(await callDuring(NAME, async () => declare(undefined)), /is not allowed/u, "a version that no longer declares it");
});

test("a plugin's connection has a credential only while the pinned version declares one, and keeps it meanwhile", async (t) => {
  const { bao, installed, connections, saved } = await open(t);
  await enter(connections, "old");
  const kept = saved().credential;
  const declare = (rules) => (installed["example.tracker"] = { connections: [{ ...manifest.connections[0], ...rules }] });
  const ask = () => connections.authorize("example.tracker", { connection: NAME, action: "list" }, { origin: () => "person", place: "controller", hasPerson: true });
  /** What a call takes along, and whether OpenBao was asked for it. */
  const taken = async () => {
    const asked = bao.requests.length;
    const { authorization } = await ask();
    return [authorization.url, authorization.bearerToken, authorization.signed === true, bao.requests.length > asked];
  };
  // The token is retired, as the version that follows needs none, with signed calls or without.
  bao.deleteLatest(PLACE);
  assert.equal((await ask()).outcome.error.code, "backend_failed");
  for (const signed of [true, false]) {
    declare({ credential: false, signed });
    assert.deepEqual(await taken(), ["https://old.example/", undefined, signed, false]);
  }
  // It stays stored, also when an owner saves another address, and a version that asks for one again gets it.
  await connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: "https://new.example/" });
  assert.deepEqual(saved().credential, kept);
  bao.write(PLACE, { credential: "put back" });
  declare({});
  assert.deepEqual(await taken(), ["https://new.example/", "put back", false, true]);
  // An owner can still take it away, also while none is declared.
  declare({ credential: false });
  await connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: "https://new.example/", credential: null });
  assert.equal(saved().credential, undefined);
});

test("a call leaves without the credential when the plugin stops declaring one while it is read", async (t) => {
  const { bao, installed, connections } = await open(t);
  await enter(connections, "old");
  const declare = (credential) => (installed["example.tracker"] = { connections: [{ ...manifest.connections[0], credential }] });
  /** What a call gets when the plugin is updated while OpenBao is asked for the credential. */
  const updatedMeanwhile = async () => {
    declare(true);
    let isAsked = false;
    bao.onRequest = async () => {
      isAsked = true;
      declare(false);
    };
    const answer = await call(connections);
    bao.onRequest = async () => {};
    assert.ok(isAsked);
    return [answer.ok, answer.authorization?.bearerToken];
  };
  assert.deepEqual(await updatedMeanwhile(), [true, undefined]);
  // Then it does not matter either that the secret cannot be read.
  bao.deleteLatest(PLACE);
  assert.deepEqual(await updatedMeanwhile(), [true, undefined]);
});

test("a call of a plugin on an Agent is signed or ends when an owner changes signing while its credential is read", async (t) => {
  const bao = await startOpenBao();
  t.after(() => bao.close());
  const tokenFile = join(folder(), "token");
  writeFileSync(tokenFile, OPENBAO_TOKEN, { mode: 0o600 });
  const team = await startWithPlugins({ extraOptions: { "vault-address": bao.address, "vault-mount": "kv", "vault-auth-mode": "token", "vault-auth-token-file": tokenFile } });
  t.after(() => team.stop());
  bao.write("kv/team/tracker", { token: "saved by hand" });
  await team.addAgent();
  const share = async (rules) => {
    const answer = await team.send("connections", { method: "POST", session: team.owner, body: { name: "issues", url: ADDRESS, allowedActions: ["list"], credential: { path: "team/tracker", key: "token" }, ...rules } });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
  };
  /** A call through the Agent, during which an owner changes the connection at the given read of its credential. */
  const callWhile = async (before, after, read) => {
    await share(before);
    team.signatures.length = 0;
    let reads = 0;
    bao.onRequest = async (method, url) => {
      if (method !== "GET" || !url.includes("/data/team/tracker")) return;
      reads += 1;
      if (reads === read) await share(after);
    };
    const outcome = await team.ask("example.other", { connection: "issues" }, team.owner, { kind: "server", environmentId: "env-a" });
    bao.onRequest = async () => {};
    assert.ok(reads >= read, `${reads} reads`);
    return { outcome, signatures: [...team.signatures] };
  };
  const answered = { result: { items: ["ISSUE-1"] } };
  assert.deepEqual(await callWhile({}, { signed: true }, 1), { outcome: answered, signatures: [true] });
  const ended = await callWhile({ signed: true }, {}, 2);
  assert.deepEqual([ended.outcome.error.code, ended.outcome.error.message, ended.signatures], ["interrupted", "External connection `issues` was changed during the call.", []]);
  assert.deepEqual(await callWhile({}, {}, 1), { outcome: answered, signatures: [false] });
});

test("a Controller that stops while it writes a credential goes on with the address and the credential before", async (t) => {
  const { bao, connections, again } = await open(t);
  await enter(connections, "old");
  bao.loseWrites = "after";
  await assert.rejects(enter(connections, "new"), { code: "unavailable" });
  assert.deepEqual(bao.latest(PLACE), { credential: "new" });

  // What is on disk now is what a Controller finds that starts again.
  const later = again();
  assert.deepEqual(await reached(later), ["https://old.example/", "old"]);
  bao.loseWrites = null;
  await enter(later, "newer");
  assert.deepEqual(await reached(later), ["https://newer.example/", "newer"]);
});

test("a credential is deleted only once the connection is saved with another one", async (t) => {
  const { bao, connections, again, saved } = await open(t);
  bao.write("kv/team/tracker", { token: "saved by hand" });
  await enter(connections, "old");

  const savedAtDeletion = [];
  bao.onRequest = async (method, url) => {
    if (url.includes("/delete/")) savedAtDeletion.push(saved().credential.path);
  };
  // As when the Controller stops before it deletes, or OpenBao does not let it.
  bao.allows = (method, url) => !url.includes("/delete/");
  await enter(connections, "new", { path: "team/tracker", key: "token" });
  assert.deepEqual(savedAtDeletion, ["team/tracker"]);
  assert.deepEqual(bao.latest(PLACE), { credential: "old" });

  const later = again();
  assert.deepEqual(await reached(later), ["https://new.example/", "saved by hand"]);
  bao.allows = () => true;
  await later.removeOfPlugin(OWNER, "example.tracker", "issues");
  assert.equal(bao.latest(PLACE), null, "Kiroshi remembers what it still has to delete");
  assert.deepEqual(bao.latest("kv/team/tracker"), { token: "saved by hand" });
});

test("a connection stays usable when OpenBao refuses a part of its removal", async (t) => {
  const { bao, connections, again } = await open(t);
  await enter(connections, "first");
  // The path to write to moves, and OpenBao keeps what Kiroshi wrote at the old one.
  bao.allows = (_method, url) => !url.includes("/delete/kiroshi/");
  const moved = again({ "write-path": "moved" });
  await enter(moved, "second");
  for (const remove of [() => moved.removeOfPlugin(OWNER, "example.tracker", "issues"), () => enter(moved, "third", null)]) {
    await assert.rejects(remove(), { code: "refused" });
    assert.deepEqual(await reached(moved), ["https://second.example/", "second"]);
  }

  // At its own place, a change that stopped is the latest version, and the one in use is before it.
  bao.loseWrites = "after";
  await assert.rejects(enter(moved, "third"), { code: "unavailable" });
  bao.loseWrites = null;
  bao.allows = (_method, url) => !url.includes("/delete/moved/");
  await assert.rejects(moved.removeOfPlugin(OWNER, "example.tracker", "issues"), { code: "refused" });
  assert.deepEqual(await reached(moved), ["https://second.example/", "second"]);

  bao.allows = () => true;
  await moved.removeOfPlugin(OWNER, "example.tracker", "issues");
  assert.deepEqual([bao.latest(PLACE), bao.latest(`kv/moved/connections/${NAME}`)], [null, null]);
});

test("two owners who enter a credential at once are served one after the other", async (t) => {
  const { bao, connections } = await open(t);
  await Promise.all([enter(connections, "first"), enter(connections, "second")]);
  assert.deepEqual(await reached(connections), ["https://second.example/", "second"]);
  assert.deepEqual(bao.versions(PLACE), [{ credential: "first" }, { credential: "second" }]);
});

test("a first credential that OpenBao refuses leaves no connection, and one it refuses to delete leaves the connection", async (t) => {
  const { bao, connections, saved } = await open(t);
  bao.allows = (method) => method === "GET";
  await assert.rejects(enter(connections, "first"), { code: "refused" });
  assert.equal(saved(), undefined);
  assert.equal((await call(connections)).outcome.error.code, "denied");

  bao.allows = (method, url) => !url.includes("/delete/");
  await enter(connections, "first");
  await assert.rejects(connections.removeOfPlugin(OWNER, "example.tracker", "issues"), { code: "refused" });
  assert.deepEqual(await reached(connections), ["https://first.example/", "first"]);
});

test("a connection that every plugin can call and one of a plugin never take each other's place", async (t) => {
  const { bao, installed, connections, saved } = await open(t);
  const share = (bearerToken) => connections.register(OWNER, { name: NAME, url: "https://shared.example/", allowedActions: ["list"], bearerToken });
  const exists = (error) => {
    assert.ok(isApiValue("ApiError", { code: error.code, message: error.message, ...error.details }));
    assert.equal(error.details.reason, "connection_exists", error.message);
    return true;
  };
  const shownToOwner = () => connections.ofPlugin("example.tracker").connections.map(({ url, credential }) => [url, credential]);

  // A shared one, as 0.4.0 made them, that has the name a plugin declares later.
  await share("shared");
  const before = saved();
  assert.deepEqual(shownToOwner(), [[null, null]]);
  await assert.rejects(connections.setOfPlugin(OWNER, "example.tracker", "issues", { url: "https://elsewhere.example/" }), exists);
  await assert.rejects(enter(connections, "owned"), exists);
  await assert.rejects(connections.removeOfPlugin(OWNER, "example.tracker", "issues"), exists);
  assert.deepEqual(saved(), before);
  for (const pluginId of ["example.tracker", "example.other"]) assert.equal((await call(connections, pluginId)).authorization.bearerToken, "shared");
  await connections.remove(OWNER, NAME);

  // A plugin's own one, while the plugin declares it and after it was removed.
  await enter(connections, "owned");
  await assert.rejects(share("shared"), exists);
  await assert.rejects(connections.remove(OWNER, NAME), exists);
  assert.deepEqual(connections.list(OWNER), []);
  assert.equal((await call(connections, "example.other")).outcome.error.code, "denied");
  delete installed["example.tracker"];
  await assert.rejects(share("shared"), exists);
  assert.equal((await call(connections, "example.other")).outcome.error.code, "denied");
  assert.deepEqual(bao.latest(PLACE), { credential: "owned" });
  assert.deepEqual(connections.list({ owner: false }), []);
  assert.deepEqual(connections.list(OWNER), [{ name: NAME, pluginId: "example.tracker", url: "https://owned.example/", allowedActions: [], hasCredentials: true }]);
  await connections.remove(OWNER, NAME);
  assert.equal(bao.latest(PLACE), null);
  await share("shared");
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
async function startWithPlugins({ stateDir, extraOptions = {}, resolver } = {}) {
  const asked = [];
  const answers = [];
  const signatures = [];
  /** With a `resolver`, calls leave this process instead. */
  const connectionExecutor = resolver
    ? null
    : async ({ url, action, headers }) => {
        asked.push([url, action, headers.authorization]);
        signatures.push(headers["kiroshi-signature"] !== undefined);
        return { items: ["ISSUE-1"] };
      };
  const servers = createFakeServers();
  servers.add("http://127.0.0.1:41811", "env-a");
  const controller = await startController({
    scratch,
    provider,
    connector: servers.connector,
    stateDir,
    extraOptions,
    connectionExecutor,
    resolver,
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
      const added = await enrollAndApproveAgent({ scratch, controller, ownerSession: owner, serverUrl: "http://127.0.0.1:41811", connector: servers.connector, name: "studio", agentRuntimeOptions: { connectionExecutor, resolver, log } });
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
    /** Whether each call was signed. */
    signatures,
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
  const { controller, owner, member, asked, send, ask } = team;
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
    for (const session of [owner, member]) assert.deepEqual((await send("connections", { session })).body, { connections: [] });

    // The requests for a shared connection are older than API 1.3, so an earlier caller reads a reason it knows.
    const share = (method, target, body, version) => controller.api(target, { method, session: owner, body, headers: version ? { [API_VERSION_HEADER]: version } : {} });
    const refusedIn = async (reason, earlier, method, target, body) => {
      const answers = [];
      for (const version of [undefined, "1.2", "1.3"]) answers.push(await share(method, target, body, version));
      assert.deepEqual(answers.map(({ body: { error } }) => error.reason), [earlier, earlier, reason]);
      assert.equal(JSON.stringify(answers).includes(planted), false);
      const [first] = answers;
      for (const { status, body: { error } } of answers) assert.deepEqual([status, error.code, error.message], [first.status, first.body.error.code, first.body.error.message]);
    };
    const other = { name: "other", url: ADDRESS, allowedActions: ["list"], bearerToken: planted };
    await refusedIn("connection_exists", "policy_in_use", "POST", "connections", { ...other, name: NAME });
    await refusedIn("connection_exists", "policy_in_use", "DELETE", `connections/${NAME}`);
    await refusedIn("secret_unreadable", "policy_in_use", "POST", "connections", { ...other, bearerToken: undefined, credential: { path: "team/gone", key: "token" } });
    bao.write("kv/kiroshi/connections/other", { credential: "theirs" });
    await refusedIn("secret_changed", "policy_in_use", "POST", "connections", other);
    bao.allows = () => false;
    await refusedIn("secret_refused", "policy_in_use", "POST", "connections", other);
    bao.allows = () => true;
    bao.deleteLatest("kv/kiroshi/connections/other");
    bao.loseWrites = "before";
    await refusedIn("secrets_unreachable", "server_unavailable", "POST", "connections", other);
    bao.loseWrites = null;
    assert.equal((await share("DELETE", "connections/other")).status, 200);

    // Refusals hold no secret either.
    const put = (target, body) => send(target, { method: "PUT", session: owner, body });
    assert.equal((await put(`${path}/builds`, { url: ADDRESS, credential: { value: planted } })).body.error.reason, "unknown_connection");
    assert.equal((await put("plugins/example.gone/connections/issues", { url: ADDRESS, credential: { value: planted } })).body.error.reason, "unknown_plugin");
    assert.equal((await put(`${path}/issues`, { url: "http://169.254.169.254/", credential: { value: planted } })).body.error.reason, "destination_unsafe");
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

test("a call goes only to the address that an owner saved, and never where Kiroshi does not connect, on the Controller and on an Agent", async () => {
  const received = [];
  const service = createServer((request, response) => {
    received.push([request.url, request.headers.authorization]);
    if (request.url === "/moved") return response.writeHead(302, { Location: "/elsewhere" }).end();
    return response.writeHead(200, { "Content-Type": "application/json" }).end('{"items":["ISSUE-1"]}');
  });
  await new Promise((done) => service.listen(0, "0.0.0.0", done));
  const { port } = service.address();
  const outside = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === "IPv4" && !internal).address;
  const team = await startWithPlugins({ resolver: async (host) => [{ address: { "metadata.example": "169.254.169.254", "tracker.example": outside }[host] ?? "127.0.0.1", family: 4 }] });
  const { controller, owner, send, ask } = team;
  const save = (url) => send("plugins/example.tracker/connections/issues", { method: "PUT", session: owner, body: { url, credential: { value: "the-credential" } } });
  try {
    await team.addAgent();
    for (const target of [{ kind: "controller" }, { kind: "server", environmentId: "env-a" }]) {
      const answerOf = async () => JSON.stringify(await ask("example.tracker", { connection: NAME }, owner, target));
      for (const host of ["127.0.0.1", "localhost", "tracker.example"]) {
        assert.equal((await save(`http://${host}:${port}/rpc`)).status, 200);
        assert.match(await answerOf(), /ISSUE-1/u, host);
        assert.deepEqual(received.splice(0), [["/rpc", "Bearer the-credential"]]);
      }
      // Names that lead there, or to a link-local address, only once somebody asks where they lead.
      for (const name of ["rebound.example", "metadata.example"]) {
        assert.equal((await save(`http://${name}:${port}/rpc`)).status, 200);
        assert.match(await answerOf(), /leads to where Kiroshi never connects/u);
      }
      assert.deepEqual(received, []);
      assert.equal((await save(`http://127.0.0.1:${port}/moved`)).status, 200);
      assert.match(await answerOf(), /a redirect, which Kiroshi does not follow/u);
      assert.deepEqual(received.splice(0).map(([path]) => path), ["/moved"]);
    }
    for (const [url, reason] of [[controller.origin, "destination_self"], ["http://169.254.169.254/", "destination_unsafe"], [`http://ana:secret@127.0.0.1:${port}/`, "malformed_request"]]) {
      const { status, body } = await save(url);
      assert.deepEqual([body.error.reason, /pairing/iu.test(body.error.message)], [reason, false], `${status} ${body.error.message}`);
    }
  } finally {
    await team.stop();
    await new Promise((done) => service.close(done));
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
