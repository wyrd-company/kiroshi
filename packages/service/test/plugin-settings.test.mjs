// Plugin settings on a running Controller and Agent: the merged schemas a settings interface
// renders, `config.read` on both targets, `configuration` events, and what a plugin upgrade that
// tightens its own settings schema does to pins and to settings already saved.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { WebSocket, WebSocketServer } from "ws";

import { startAgent } from "../src/agent/runtime.mjs";
import { openEvents, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const PLUGIN = "example.identity";
const OPERATION = `${PLUGIN}/v1/settings`;
const SERVER = "http://127.0.0.1:45901";
const OLD_SERVER = "http://127.0.0.1:45902";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-plugin-settings-"));
let provider;
let servers;
let controller;
let agent;
let owner;
let member;

/** A plugin whose one operation returns what `config.read` answers. `max` is its schema's own limit. */
function writeIdentityPlugin(version, max, extra = {}) {
  return writePluginPackage(
    join(scratch, `identity-${version}`),
    {
      name: "@example/identity",
      version,
      type: "module",
      kiroshi: {
        pluginId: PLUGIN,
        hostApi: "^1.0.0",
        access: { required: ["config.read"], optional: ["state.read"] },
        configuration: {
          title: "Identity",
          settings: {
            defaultIdentity: { type: "string", title: "Default identity", maxLength: 40 },
            limit: { type: "integer", title: "Limit", minimum: 1, maximum: max, ...extra },
          },
        },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.1",
          operations: [{ name: OPERATION, input: { type: "object" }, result: { type: "object" }, access: ["config.read"], thread: "none" }],
        },
      },
    },
    {
      "backend.mjs": `
export const invoke = (message) => [1, { operation: "config.read", input: message.input.pass ?? {} }];
export const resume = (outcome) => [0, outcome];
`,
    },
  );
}

const configuration = async (session) => (await controller.api("configuration", { session })).body;

async function savePersonal(session, plugins) {
  const { personal } = await configuration(session);
  return controller.api("configuration/personal", { method: "PUT", session, body: { expectedRevision: personal.revision, layers: [{ id: "personal", name: "Personal", plugins }] } });
}

async function publish(layerPlugins, schemas) {
  const { base } = await configuration(owner);
  return controller.api("configuration/base", {
    method: "POST",
    session: owner,
    body: { expectedRevision: base.latest.revision, summary: "test", layer: { id: "base", name: "Team base", plugins: layerPlugins }, ...(schemas ? { schemas } : {}) },
  });
}

let calls = 0;
const readSettings = (session, target, input = {}) =>
  controller.v1("calls", { method: "POST", session, body: { callId: `settings-${(calls += 1)}`, operation: OPERATION, target, input } });

async function subscribe(session, { apiVersion = "1.1" } = {}) {
  const events = await openEvents(controller);
  events.send({ type: "hello", apiVersion, session });
  assert.ok(await events.next((message) => message.type === "welcome"));
  events.send({ type: "subscribe", subscriptionId: "config", topic: "configuration" });
  const answer = await events.next((message) => message.subscriptionId === "config");
  return { ...events, answer, close: () => events.socket.close() };
}

before(async () => {
  provider = await startOidcProvider();
  servers = createFakeServers();
  servers.add(SERVER, "env-a", { label: "Server A" });
  servers.add(OLD_SERVER, "env-old", { label: "Old server" });
  controller = await startController({ scratch, provider, connector: servers.connector });

  provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
  owner = (await signIn(controller, provider)).done.body.session;
  provider.setUser({ sub: "member-1", name: "Ben Member", email: "ben@example.com" });
  member = (await signIn(controller, provider)).done.body.session;

  agent = await enrollAndApproveAgent({ scratch, controller, ownerSession: owner, serverUrl: SERVER, connector: servers.connector, name: "agent-a" });
  assert.equal((await controller.api("pairings", { method: "POST", session: member, body: { link: servers.link(SERVER), environmentId: "env-a" } })).status, 201);

  await installLocalPlugin(controller, owner, writeIdentityPlugin("1.0.0", 100));
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "identity", plugins: [PLUGIN] });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "identity", selector: { kind: "controller" } });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "identity", selector: { kind: "agent", agentId: agent.agentId } });
  await waitFor(async () => {
    const { body } = await controller.api("plugins", { session: member });
    return body.plugins[0].assignedTargets.length === 2 && body.plugins[0].assignedTargets.every((entry) => entry.status === "active");
  }, { label: "the plugin active on both targets" });
});

after(async () => {
  await agent?.agent.stop();
  await controller?.stop();
  await provider?.close();
  rmSync(scratch, { recursive: true, force: true });
});

test("the plugin list carries each manifest's settings schema and whether the caller paired each target", async () => {
  const mine = (await controller.api("plugins", { session: member })).body.plugins[0];
  assert.equal(mine.configuration.settings.limit.maximum, 100);
  assert.deepEqual(mine.assignedTargets.map(({ target, paired }) => [target.kind, paired]), [["controller", true], ["agent", true]]);
  // The owner sees the Agent without having paired its server.
  const owners = (await controller.api("plugins", { session: owner })).body.plugins[0];
  assert.deepEqual(owners.assignedTargets.map(({ target, paired }) => [target.kind, paired]), [["controller", true], ["agent", false]]);
});

test("a published base tightens the manifest schema and cannot widen it", async () => {
  const widened = await publish({}, { [PLUGIN]: { settings: { limit: { type: "integer", maximum: 500 } } } });
  assert.equal(widened.status, 422);
  assert.equal(widened.body.error.conflicts[0].code, "invalid_schema");
  assert.equal(widened.body.error.conflicts[0].setting, "limit");

  const published = await publish({ [PLUGIN]: { enabled: true, settings: { limit: 10 } } }, { [PLUGIN]: { settings: { limit: { type: "integer", maximum: 80 } } } });
  assert.equal(published.status, 201);
  // The revision applies at the next sign-in, so this session still validates against the manifest alone.
  assert.equal((await configuration(member)).schemas[PLUGIN].settings.limit.maximum, 100);
  provider.setUser({ sub: "member-1", name: "Ben Member", email: "ben@example.com" });
  member = (await signIn(controller, provider)).done.body.session;
  const view = await configuration(member);
  assert.deepEqual(view.schemas[PLUGIN].settings.limit, { type: "integer", title: "Limit", minimum: 1, maximum: 80 });
  assert.equal(view.base.target.revision, view.session.targetBaseRevision);
  const refused = await savePersonal(member, { [PLUGIN]: { enabled: true, settings: { limit: 81 } } });
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error.conflicts[0].setting, "limit");
});

test("config.read returns the caller's own effective settings on the Controller and through an Agent", async () => {
  const targets = [{ kind: "controller" }, { kind: "server", environmentId: "env-a" }];
  const denied = await readSettings(member, targets[0]);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.reason, "grant_missing");

  assert.equal((await controller.api(`plugins/${PLUGIN}/grants`, { method: "POST", session: member, body: { access: ["config.read"] } })).status, 200);
  assert.equal((await savePersonal(member, { [PLUGIN]: { enabled: true, settings: { defaultIdentity: "Ben <ben@example.com>" } } })).status, 200);
  const { effective } = await configuration(member);
  for (const target of targets) {
    const read = await readSettings(member, target);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.deepEqual(read.body.result, {
      result: { baseRevision: effective.baseRevision, personalRevision: effective.personalRevision, settings: { limit: 10, defaultIdentity: "Ben <ben@example.com>" } },
    });
    // The worker cannot name a user, plugin or revision.
    const smuggled = await readSettings(member, target, { pass: { userId: "someone-else" } });
    assert.equal(smuggled.body.result.error.code, "invalid_input");
    assert.equal(smuggled.body.result.error.reason, "malformed_request");
  }
});

/** Relays an Agent's connection, telling the Controller that the Agent offered protocol 1.0 and the Agent that they agreed on its own. */
async function startDowngradingProxy() {
  const http = createServer();
  const relay = new WebSocketServer({ server: http });
  relay.on("connection", (client) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${controller.port}/ws/agent`, { headers: { Host: new URL(controller.origin).host } });
    const opened = new Promise((done) => upstream.once("open", done));
    client.on("message", async (raw) => {
      const message = JSON.parse(raw);
      await opened;
      upstream.send(JSON.stringify(message.type === "hello" ? { ...message, protocol: "1.0" } : message));
    });
    upstream.on("message", (raw) => {
      const message = JSON.parse(raw);
      client.send(JSON.stringify(message.type === "welcome" ? { ...message, protocol: "1.1" } : message));
    });
    upstream.on("error", () => client.terminate());
    upstream.on("close", () => client.close());
    client.on("close", () => upstream.close());
  });
  await new Promise((done) => http.listen(0, "127.0.0.1", done));
  return {
    url: `ws://127.0.0.1:${http.address().port}`,
    close: () => {
      for (const client of relay.clients) client.terminate();
      http.close();
    },
  };
}

test("config.read never crosses a connection that settled on Agent protocol 1.0", async () => {
  const proxy = await startDowngradingProxy();
  let old;
  try {
    // The first run is an Agent that ignores what the connection settled on, so the Controller must
    // refuse the frame. The second knows, and answers its worker without sending one.
    for (const [name, options] of [["ignorant", { connectUrl: proxy.url, hostHeader: new URL(controller.origin).host }], ["aware", { protocolVersion: "1.0" }]]) {
      // Enroll and approve normally first (protocol 1.2), then reconnect that already-enrolled Agent on protocol 1.0.
      const enrolled = await enrollAndApproveAgent({ scratch, controller, ownerSession: owner, serverUrl: OLD_SERVER, connector: servers.connector, name });
      await enrolled.agent.stop();
      const reconnected = await startAgent(enrolled.config, {
        connector: servers.connector,
        heartbeatMs: 5_000,
        probeMs: 1_500,
        backoffBaseMs: 50,
        backoffMaxMs: 250,
        retryBaseMs: 50,
        retryMaxMs: 250,
        recordTranscripts: true,
        ...options,
      });
      await waitFor(() => reconnected.status().reconciled, { label: `agent ${enrolled.agentId} reconnected on 1.0` });
      old = { ...enrolled, agent: reconnected };
      await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "identity", selector: { kind: "agent", agentId: old.agentId } });
      const paired = await controller.api("pairings", { method: "POST", session: member, body: { link: servers.link(OLD_SERVER), environmentId: "env-old" } });
      assert.equal(paired.status, 201, JSON.stringify(paired.body));
      const target = { kind: "server", environmentId: "env-old" };
      let read;
      await waitFor(async () => (read = await readSettings(member, target)).body.error?.code !== "unavailable", { label: "the plugin active on the old Agent" });
      const refusals = controller.extensions.agents.transcripts().filter(({ agentId, frames }) => agentId === old.agentId && frames.some(({ from, message }) => from === "controller" && message.type === "protocol_error"));
      if (name === "ignorant") {
        assert.equal(read.body.error?.reason, "connection_lost", JSON.stringify(read.body));
        assert.match(refusals[0].frames.at(-1).message.message, /1\.0 does not define config\.read/u);
      } else {
        assert.equal(read.body.result?.error?.code, "backend_failed", JSON.stringify(read.body));
        assert.deepEqual(refusals, []);
      }
      await old.agent.stop();
      await applyOwnerChange(controller, owner, { kind: "agent.revoke", agentId: old.agentId });
    }
  } finally {
    await old?.agent.stop();
    proxy.close();
  }
});

test("configuration events reach the user's own API 1.1 subscriptions", async () => {
  const [mine, owners, old] = await Promise.all([subscribe(member), subscribe(owner), subscribe(member, { apiVersion: "1.0" })]);
  try {
    assert.equal(mine.answer.type, "subscribed");
    assert.equal(old.answer.type, "subscription_ended");
    assert.equal(old.answer.error.code, "invalid_input");

    // A settings-only edit changes no availability, and is the member's alone.
    await savePersonal(member, { [PLUGIN]: { enabled: true, settings: { limit: 20 } } });
    const first = await mine.next((message) => message.type === "event" && message.seq === 1);
    const view = await configuration(member);
    assert.deepEqual(first.event, {
      topic: "configuration",
      baseRevision: view.effective.baseRevision,
      latestBaseRevision: view.session.latestBaseRevision,
      personalRevision: view.personal.revision,
    });

    // A published base reaches everyone. It is the owner's first event, so the member's edit never reached them.
    await publish({ [PLUGIN]: { enabled: true, settings: { limit: 10 } } });
    const [toMember, toOwner] = await Promise.all([mine.next((message) => message.type === "event" && message.seq === 2), owners.next((message) => message.type === "event")]);
    assert.equal(toMember.event.latestBaseRevision, view.session.latestBaseRevision + 1);
    assert.equal(toOwner.seq, 1);
    assert.equal(toOwner.event.latestBaseRevision, view.session.latestBaseRevision + 1);
    assert.equal(old.messages.some((message) => message.type === "event"), false);
  } finally {
    for (const events of [mine, owners, old]) events.close();
  }
});

test("an upgrade whose schema contradicts the latest team base keeps the working pin", async () => {
  const upgrade = async (version, max, extra) => {
    const staged = await controller.api("plugins/stage", { method: "POST", session: owner, body: { kind: "local", directory: writeIdentityPlugin(version, max, extra) } });
    assert.equal(staged.status, 201, JSON.stringify(staged.body));
    return controller.api("plugins/trust", { method: "POST", session: owner, body: { stagedId: staged.body.stagedId, confirm: staged.body.targetExposure } });
  };
  // The latest team base sets limit to 10.
  const value = await upgrade("1.1.0", 5);
  assert.equal(value.status, 409);
  assert.equal(value.body.error.reason, "incompatible_upgrade");
  assert.equal(value.body.error.conflicts[0].setting, "limit");
  const type = await upgrade("1.2.0", undefined, { type: "string", minimum: undefined });
  assert.equal(type.status, 409);
  assert.equal(type.body.error.conflicts[0].code, "invalid_schema");
  assert.equal((await controller.api("plugins", { session: member })).body.plugins[0].version, "1.0.0");

  // A compatible upgrade can still refuse what a user saved: the member's limit is 20.
  const events = await subscribe(member);
  try {
    const pinned = await upgrade("1.3.0", 15);
    assert.equal(pinned.status, 201, JSON.stringify(pinned.body));
    assert.ok(await events.next((message) => message.type === "event"), "the new schema reaches open windows");
  } finally {
    events.close();
  }
  const view = await configuration(member);
  assert.equal(view.session.rolledBack, true);
  assert.equal(view.conflicts[0].setting, "limit");
  assert.equal(view.effective.plugins[PLUGIN].settings.limit, 10, "the plugin falls back to its team base entry");
  const read = await readSettings(member, { kind: "controller" });
  assert.equal(read.body.result.result.settings.limit, 10, "the backend never receives the refused value");

  const repaired = await savePersonal(member, { [PLUGIN]: { enabled: true, settings: { limit: 15 } } });
  assert.equal(repaired.status, 200);
  assert.equal(repaired.body.configuration.session.rolledBack, false);

  // Rolling the pin back is held to the same check.
  assert.equal((await publish({ [PLUGIN]: { enabled: true, settings: { limit: 12 } } }, { [PLUGIN]: { settings: { limit: { type: "integer", maximum: 14 } } } })).status, 201);
  const exposure = (await controller.api("plugins/pin", { method: "POST", session: owner, body: { pluginId: PLUGIN, version: "1.0.0" } })).body.error?.exposure;
  assert.equal((await controller.api("plugins/pin", { method: "POST", session: owner, body: { pluginId: PLUGIN, version: "1.0.0", confirm: exposure } })).status, 200);
});

test("the package in the published settings guide installs, and its backend and panel work", async () => {
  const guide = readFileSync(new URL("../../../docs/user/plugin-settings.md", import.meta.url), "utf8");
  const block = (start) => new RegExp(`\`\`\`(?:json|js)\\n(${start}[\\s\\S]*?)\`\`\``, "u").exec(guide)?.[1] ?? assert.fail(`the guide has no block starting ${start}`);
  const manifest = JSON.parse(block("\\{"));
  const frontend = block("// frontend\\.mjs");
  // The guide's plugin has the ID the other tests use; installing it as an upgrade would fail on their team base.
  const own = (text) => text.replaceAll("example.identity", "example.guide");
  const directory = writePluginPackage(join(scratch, "guide"), JSON.parse(own(JSON.stringify(manifest))), { "backend.mjs": own(block("// backend\\.mjs")), "frontend.mjs": own(frontend) });
  await installLocalPlugin(controller, owner, directory);
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "guide", plugins: ["example.guide"] });
  for (const selector of [{ kind: "controller" }, { kind: "agent", agentId: agent.agentId }]) await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "guide", selector });
  await savePersonal(member, { "example.guide": { enabled: true, settings: { defaultIdentity: "Ana <ana@work.example.com>" } } });
  await controller.api("plugins/example.guide/grants", { method: "POST", session: member, body: { access: ["config.read"] } });
  const call = await controller.v1("calls", { method: "POST", session: member, body: { callId: "guide", operation: "example.guide/v1/discover", target: { kind: "controller" }, input: {} } });
  assert.equal(call.body.result?.selected, "Ana <ana@work.example.com>", JSON.stringify(call.body));

  const { createRegistry, createSettingsSectionScope } = await import("../../frontend-extensions/src/index.ts");
  const { fakeContainer } = await import("../../frontend-extensions/test/support/fake-dom.ts");
  const definition = (await import(`${directory}/frontend.mjs`)).default;
  const registry = createRegistry([{ source: "guide", definition }]);
  assert.deepEqual(registry.diagnostics, []);
  const [section] = registry.contributions("settings-section");

  // The panel, as Desktop mounts it for a user who paired the Agent's server.
  const targets = await waitFor(async () => {
    const { body } = await controller.api("plugins", { session: member });
    const { assignedTargets } = body.plugins.find(({ pluginId }) => pluginId === "example.guide");
    return assignedTargets.length === 2 && assignedTargets.every(({ status }) => status === "active") && assignedTargets.map(({ target, status }) => ({ target, status }));
  }, { label: "the guide's plugin active on both targets" });
  const { effective } = await configuration(member);
  const { settings, provenance } = effective.plugins["example.guide"];
  const scope = createSettingsSectionScope({
    pluginId: "example.guide",
    settings: { effective: settings, provenance, conflicts: [], revisions: { baseRevision: effective.baseRevision, personalRevision: effective.personalRevision } },
    targets,
  });
  const saved = [];
  const host = {
    callOperation: async (operation, { target, input }) => (await controller.v1("calls", { method: "POST", session: member, body: { callId: "guide-panel", operation, target, input } })).body,
    updateSettings: async (patch) => (saved.push(patch), { ok: true }),
    reportError: (message) => assert.fail(message),
  };
  const { fake, element } = fakeContainer();
  const mounted = new AbortController();
  const panel = (section.contribution ?? section).mount({ element, scope, host, signal: mounted.signal });
  const buttons = () => fake.descendants().filter(({ tagName }) => tagName === "BUTTON");
  await waitFor(() => buttons().length === 2, { label: "the panel's identities" });
  assert.deepEqual(buttons().map((button) => [button.textContent, button.getAttribute("aria-pressed")]), [["Ana <ana@example.com>", "false"], ["Ana <ana@work.example.com>", "true"]]);
  buttons()[0].click();
  assert.deepEqual(saved, [{ defaultIdentity: "Ana <ana@example.com>" }]);

  // Discoveries that overlap: only the latest scope's answer shows, and only its failure is reported.
  const discoveries = [];
  const reported = [];
  host.callOperation = () => new Promise((resolve, reject) => discoveries.push({ resolve, reject }));
  host.reportError = (message) => reported.push(message);
  const choosing = (defaultIdentity) => panel.update(createSettingsSectionScope({ ...structuredClone(scope), settings: { ...structuredClone(scope.settings), effective: { defaultIdentity } } }));
  const answer = async (index, identities) => {
    if (identities) discoveries[index].resolve({ result: { identities } });
    else discoveries[index].reject(new Error(`discovery ${index} failed`));
    await new Promise((done) => setImmediate(done));
  };
  const pressed = () => buttons().map((button) => [button.textContent, button.getAttribute("aria-pressed")]);
  choosing("a");
  choosing("b");
  await answer(1, ["a", "b"]);
  await answer(0, ["a", "b"]);
  assert.deepEqual(pressed(), [["a", "false"], ["b", "true"]]);
  choosing("a");
  choosing("b");
  await answer(2, null);
  assert.deepEqual(reported, []);
  await answer(3, null);
  assert.deepEqual(reported, ["discovery 3 failed"]);
  choosing("a");
  mounted.abort();
  await answer(4, null);
  assert.deepEqual([reported.length, pressed().length], [1, 2]);
});
