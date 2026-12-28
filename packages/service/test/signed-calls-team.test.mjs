// Signed calls beside what a team sets up for everyone: the owner's form on the Controller's page, a
// credential that OpenBao keeps for another connection of the same plugin, and a plugin's own check of a
// host, which nobody began.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { add, requestFor, SERVERS, stage, update, updateFor, world, writePlugin } from "./support/adding.mjs";
import { OPENBAO_TOKEN, startOpenBao } from "./support/openbao.mjs";
import { openWindow } from "./support/pages.mjs";
import { CONTRACT_HEADERS, enrollAndApproveAgent, waitFor } from "./support/policy-helpers.mjs";

const PLUGIN = "example.links";
const ACCESS = "connection.call";
const ON_CONTROLLER = { kind: "controller" };
const BESIDE_SERVER = { kind: "server", environmentId: "env-a" };

/** The receiver that docs/user/signed-calls.md shows. */
async function documentedCheck(scratch) {
  const page = readFileSync(new URL("../../../docs/user/signed-calls.md", import.meta.url), "utf8");
  const file = join(scratch, "documented-check.mjs");
  writeFileSync(file, /```js\n([\s\S]*?)```/u.exec(page)[1]);
  return (await import(pathToFileURL(file))).createCallCheck;
}

/** A service that records each request with its headers and body. */
async function startService(t) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    requests.push({ path: request.url, headers: request.headers, body: Buffer.concat(parts) });
    response.writeHead(200, { "Content-Type": "application/json" }).end('{"items":[]}');
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

/**
 * A plugin that asks each of the connections it is given, one after the other, and answers with what came of
 * each. Its check, when it has one, asks all that it declares and says the outcomes in the step it reports.
 */
function teamPlugin(scratch, connections, { check = false, version = "1.0.0", backendContract = "1.5" } = {}) {
  const operation = (name, access) => ({ name: `${PLUGIN}/v1/${name}`, input: { type: "object" }, result: { type: "object" }, access, thread: "none" });
  return writePlugin(scratch, version, {
    manifest: { access: { required: [ACCESS] }, configuration: undefined, connections },
    backend: { backendContract, operations: [operation("ask", [ACCESS]), ...(check ? [operation("left", [])] : [])], ...(check && { check: `${PLUGIN}/v1/left` }) },
    code: `
let left;
let checking;
let outcomes;
const next = () => {
  const name = left.shift();
  if (name) return [1, { operation: "connection.call", input: { connection: "${PLUGIN}." + name, action: "read", payload: { name } } }];
  return checking ? [0, { state: "action-needed", title: "Asked", text: outcomes.join(" "), command: "none" }] : [0, { outcomes }];
};
export const invoke = ({ operation, input }) => {
  checking = operation.endsWith("/left");
  left = checking ? ${JSON.stringify(connections.map(({ name }) => name))} : [...input.names];
  outcomes = [];
  return next();
};
export const resume = (outcome) => {
  outcomes.push(outcome.error ? outcome.error.code : "answered");
  return next();
};
`,
  });
}

/** An OpenBao beside the Controller, with the options that connect it. */
async function startVault(t) {
  const bao = await startOpenBao();
  t.after(() => bao.close());
  const folder = mkdtempSync(join(tmpdir(), "kiroshi-signed-team-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "token"), OPENBAO_TOKEN, { mode: 0o600 });
  /** What OpenBao was asked about the credential of one of the plugin's connections. It records each request as a line of method and address. */
  const lookups = (name) => bao.requests.filter((request) => request.includes(`/connections/${PLUGIN}.${name}`));
  return { bao, lookups, extraOptions: { "vault-address": bao.address, "vault-mount": "kv", "vault-auth-mode": "token", "vault-auth-token-file": join(folder, "token") } };
}

/** The Settings view of the plugin on the Controller's page, and what an owner does in the form of each connection. */
async function openConnections(t, controller, owner) {
  const window = await openWindow(t, controller, owner);
  await window.go(`/controller/plugins/${PLUGIN}/settings`);
  await window.says("Connections");
  const formOf = (name) => {
    const form = window.byId(`connection-${name}-title`).parent;
    return {
      form,
      address: (url) => window.byId(`connection-${name}-address`).type(url),
      credential: (value) => window.byId(`connection-${name}-credential`).type(value),
      save: () => [...form.all()].find(({ tagName, textContent }) => tagName === "button" && textContent === "Save connection").press(),
    };
  };
  return { window, formOf };
}

/** A Controller with an owner, the plugin on the Controller and on one server's Agent, and calls of the owner. */
async function start(t, { connections, check, backendContract, extraOptions }) {
  const here = await world(t);
  const controller = await here.start({ extraOptions });
  const owner = await here.session(controller, "owner-1", "Ana");
  const server = await enrollAndApproveAgent({ scratch: here.scratch, controller, ownerSession: owner, serverUrl: SERVERS.a, connector: here.servers.connector, name: "studio" });
  here.running.add(server.agent);
  assert.equal((await controller.api("pairings", { method: "POST", session: owner, body: { link: here.servers.link(SERVERS.a), environmentId: "env-a" } })).status, 201);
  const first = teamPlugin(here.scratch, connections, { check, backendContract });
  const runs = (version) =>
    waitFor(async () => server.agent.status().activePlugins[0]?.version === version && (await controller.v1("assignment", { session: owner })).body.targets.every(({ plugins }) => plugins.length === 1 && plugins[0].status === "active"), { label: `${version} to run on both`, timeoutMs: 30_000 });
  /** Adds the first release while the plugin is not installed, and the owner allows it what it asks for. */
  const install = async (requestId) => {
    const staged = await stage(controller, owner, { kind: "local", directory: first });
    const added = await add(controller, owner, requestFor(staged, requestId));
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal((await controller.api(`plugins/${PLUGIN}/grants`, { method: "POST", session: owner, body: { access: [ACCESS] } })).status, 200);
    await runs("1.0.0");
  };
  await install("add-team");
  let calls = 0;
  return {
    ...here,
    controller,
    owner,
    server,
    /** The owner updates the plugin to a release with these connections. */
    async updateTo(version, next) {
      const staged = await stage(controller, owner, { kind: "local", directory: teamPlugin(here.scratch, next, { version }) });
      const updated = await update(controller, owner, updateFor(staged, `update-${version}`));
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      await runs(version);
    },
    /** A pin only goes forward, so the way back is to remove the plugin and add the first release again. */
    async addFirstAgain() {
      assert.equal((await controller.api(`plugins/${PLUGIN}`, { method: "DELETE", session: owner })).status, 200);
      await waitFor(() => server.agent.status().activePlugins.length === 0, { label: "the server to drop the plugin" });
      await install("add-team-again");
    },
    /** A person's call. Resolves to what came of each connection that it asked. */
    async ask(names, target = ON_CONTROLLER) {
      const { status, body } = await controller.v1("calls", { method: "POST", session: owner, body: { callId: `team-${(calls += 1)}`, operation: `${PLUGIN}/v1/ask`, target, input: { names } } });
      assert.equal(status, 200, JSON.stringify(body));
      return body.result?.outcomes ?? body;
    },
  };
}

test("an owner connects a signed service and one with a credential in OpenBao in the same form, and each call carries only its own", async (t) => {
  const { bao, lookups, extraOptions } = await startVault(t);
  const service = await startService(t);
  const team = await start(t, {
    connections: [
      { name: "tracker", title: "Issue tracker", actions: ["read"], credential: true },
      { name: "votes", title: "Voting service", actions: ["read"], credential: false, signed: true, personOnly: true },
    ],
    extraOptions,
  });
  const { controller, owner } = team;

  const { window, formOf } = await openConnections(t, controller, owner);
  await window.says("Issue tracker", "Voting service");
  // A signed service needs an address and nothing else, so the form asks for no credential.
  assert.equal(window.byId("connection-votes-credential"), null);
  assert.doesNotMatch(formOf("votes").form.textContent, /credential/iu);
  formOf("votes").address(`${service.url}/votes`);
  formOf("votes").save();
  await window.says(`Saved. ${PLUGIN} can call it now.`);
  formOf("tracker").address(`${service.url}/issues`);
  formOf("tracker").credential("planted-credential-5e21");
  formOf("tracker").save();
  await window.says(`Kept in OpenBao at kv/kiroshi/connections/${PLUGIN}.tracker with the key credential.`);
  // The page reads the connections as API 1.3, which has none of the new members.
  assert.deepEqual(window.sent.filter(({ method, path }) => method === "PUT" && path.includes("/connections/")).map(({ body }) => Object.keys(body)), [["url"], ["url", "credential"]]);
  const { body } = await controller.api(`plugins/${PLUGIN}/connections`, { session: owner, headers: { "Kiroshi-Api-Version": "1.4" } });
  assert.deepEqual(body.connections.map(({ name, signed, personOnly, needsCredential, credential }) => [name, signed, personOnly, needsCredential, credential?.kept ?? null]), [
    ["tracker", undefined, undefined, true, "vault"],
    ["votes", true, true, false, null],
  ]);

  const checkCall = (await documentedCheck(team.scratch))({ kiroshi: controller.origin, connection: `${PLUGIN}.votes` });
  for (const [place, target] of [["controller", ON_CONTROLLER], ["server", BESIDE_SERVER]]) {
    service.requests.length = 0;
    assert.deepEqual(await team.ask(["tracker", "votes"], target), ["answered", "answered"], place);
    const [tracker, votes] = service.requests;
    assert.deepEqual([tracker.path, tracker.headers.authorization, tracker.headers["kiroshi-signature"]], ["/issues", "Bearer planted-credential-5e21", undefined], place);
    assert.equal(tracker.body.toString(), JSON.stringify({ action: "read", payload: { name: "tracker" } }), place);
    assert.deepEqual([votes.path, votes.headers.authorization], ["/votes", undefined], place);
    const call = await checkCall(votes.headers, votes.body);
    assert.deepEqual([call?.caller.origin, call?.caller.place, call?.caller.pluginId, call?.payload], ["person", place, PLUGIN, { name: "votes" }], place);
    assert.equal(votes.body.toString().includes("planted-credential"), false, place);
  }
  // Neither the form nor a call asked OpenBao about the signed service. The other one shows that it would be seen.
  assert.ok(lookups("tracker").length > 0, bao.requests.join("\n"));
  assert.deepEqual(lookups("votes"), []);
});

test("an update that declares no credential has the owner's form and the calls go without the one that is kept, and the way back has it again", async (t) => {
  const { bao, lookups, extraOptions } = await startVault(t);
  const service = await startService(t);
  const tracker = { name: "tracker", title: "Issue tracker", actions: ["read"] };
  const team = await start(t, { backendContract: "1.4", connections: [{ ...tracker, credential: true }], extraOptions });
  const { controller, owner } = team;
  const PLACE = `kv/kiroshi/connections/${PLUGIN}.tracker`;
  /** A call from the Controller and one from the server: what each came to, and what arrived of each. */
  const calls = async () => {
    service.requests.length = 0;
    const outcomes = [...(await team.ask(["tracker"])), ...(await team.ask(["tracker"], BESIDE_SERVER))];
    return { outcomes, arrived: service.requests.map(({ headers }) => [headers.authorization, headers["kiroshi-signature"] !== undefined]) };
  };
  const both = (authorization, isSigned) => ({ outcomes: ["answered", "answered"], arrived: [[authorization, isSigned], [authorization, isSigned]] });

  const before = await openConnections(t, controller, owner);
  before.formOf("tracker").address(`${service.url}/issues`);
  before.formOf("tracker").credential("planted-credential-5e21");
  before.formOf("tracker").save();
  await before.window.says(`Kept in OpenBao at ${PLACE} with the key credential.`);
  assert.deepEqual(await calls(), both("Bearer planted-credential-5e21", false));
  bao.deleteLatest(PLACE);
  assert.deepEqual(await calls(), { outcomes: ["backend_failed", "backend_failed"], arrived: [] }, "the retired token stops the version that declares it");

  // The next version has its calls signed instead. The owner saves the address, and is asked for no credential.
  await team.updateTo("1.1.0", [{ ...tracker, credential: false, signed: true }]);
  const asked = lookups("tracker").length;
  const after = await openConnections(t, controller, owner);
  assert.equal(after.window.byId("connection-tracker-credential"), null);
  after.formOf("tracker").address(`${service.url}/issues/v2`);
  after.formOf("tracker").save();
  await after.window.says(`Saved. ${PLUGIN} can call it now.`);
  assert.deepEqual(await calls(), both(undefined, true));
  const checkCall = (await documentedCheck(team.scratch))({ kiroshi: controller.origin, connection: `${PLUGIN}.tracker` });
  for (const { headers, body } of service.requests) assert.equal((await checkCall(headers, body))?.caller.origin, "person");
  // What is stored stays stored, and the answer to a save says so as before.
  const { status, body } = await controller.api(`plugins/${PLUGIN}/connections/tracker`, { method: "PUT", session: owner, headers: CONTRACT_HEADERS, body: { url: `${service.url}/issues/v2` } });
  assert.deepEqual([status, body.needsCredential, body.credential?.kept], [200, false, "vault"], JSON.stringify(body));

  // The same without signing.
  await team.updateTo("1.2.0", [{ ...tracker, credential: false }]);
  assert.deepEqual(await calls(), both(undefined, false));
  assert.equal(lookups("tracker").length, asked, "OpenBao is not asked about it while none is declared");

  // Back to the first version, with a token that works again.
  bao.write(PLACE, { credential: "planted-again-90ab" });
  await team.addFirstAgain();
  assert.deepEqual(await calls(), both("Bearer planted-again-90ab", false));
});

test("a plugin's check reaches no connection that names who began a call, also when an owner asks for it, on the Controller or beside a server", async (t) => {
  const service = await startService(t);
  const team = await start(t, {
    check: true,
    connections: [
      { name: "votes", title: "Voting service", actions: ["read"], credential: false, signed: true },
      { name: "people", title: "For people", actions: ["read"], credential: false, personOnly: true },
    ],
  });
  const { controller, owner, server } = team;
  for (const name of ["votes", "people"]) {
    assert.equal((await controller.api(`plugins/${PLUGIN}/connections/${name}`, { method: "PUT", session: owner, headers: CONTRACT_HEADERS, body: { url: `${service.url}/${name}` } })).status, 200);
  }
  const listed = async () => (await controller.api("plugins", { session: owner })).body.plugins[0].checks ?? [];
  const DENIED = { state: "action-needed", title: "Asked", text: "denied denied", command: "none" };
  await waitFor(async () => (await listed()).filter(({ result }) => result.state !== "unknown").length === 2, { label: "both checks to answer", timeoutMs: 30_000 });
  assert.deepEqual((await listed()).map(({ target, result }) => [target.kind, result]), [["controller", DENIED], ["agent", DENIED]]);
  // The owner's own request is a person's. It still starts a check, which is nobody's call.
  for (const target of [ON_CONTROLLER, { kind: "agent", agentId: server.agentId, environmentId: "env-a" }]) {
    const { status, body } = await controller.api(`plugins/${PLUGIN}/check`, { method: "POST", session: owner, headers: CONTRACT_HEADERS, body: { target } });
    assert.deepEqual([status, body.result], [200, DENIED], JSON.stringify(body));
  }
  assert.deepEqual(service.requests, [], "nothing that a check asked for left Kiroshi");
  const asked = [...controller.extensions.agents.transcripts()].flatMap(({ frames }) => frames).filter(({ message }) => message.type === "host_request");
  assert.deepEqual(asked, [], "the Agent asked the Controller for nothing");
  // Neither a person nor a plugin can run the check as a call, which would give it a caller.
  const direct = await controller.v1("calls", { method: "POST", session: owner, body: { callId: "check-as-a-call", operation: `${PLUGIN}/v1/left`, target: ON_CONTROLLER, input: {} } });
  assert.deepEqual([direct.body.error?.code, service.requests.length], ["unknown_operation", 0], JSON.stringify(direct.body));

  assert.deepEqual(await team.ask(["votes", "people"]), ["answered", "answered"]);
  assert.deepEqual(service.requests.map(({ path, headers }) => [path, headers["kiroshi-signature"] !== undefined]), [["/votes", true], ["/people", false]]);
  assert.equal(JSON.parse(service.requests[0].body.toString()).caller.origin, "person");
});
