import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { AGENT_PROTOCOL_VERSION, checkTranscript, isApiValue } from "@wyrd-company/kiroshi-service-contract";
import WebSocket, { WebSocketServer } from "ws";

import { resolveAgentConfiguration } from "../src/agent/config.mjs";
import { generateChallenge, loadEd25519Identity, signChallenge } from "../src/agent/crypto.mjs";
import { startAgent } from "../src/agent/runtime.mjs";
import { AGENT_WS_PATH, MAX_PENDING_AGENTS } from "../src/extensions/agents.mjs";
import { resolveConfiguration, startService } from "../src/main.mjs";
import { makeBuild } from "./support/builds.mjs";
import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { APP, freePort, openEvents, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const exec = promisify(execFile);
const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "kiroshi-service.mjs");
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-agents-"));

const OWNER = { sub: "owner-subject", name: "Owner Example", email: "owner@example.invalid" };
const ALICE = { sub: "alice-subject", name: "Alice Example", email: "alice@example.invalid" };
const BOB = { sub: "bob-subject", name: "Bob Example", email: "bob@example.invalid" };
const V1 = { "Kiroshi-Api-Version": "1.0" };
const ENV_A = "env-a";
const ENV_B = "env-b";
const SERVER_A = "http://127.0.0.1:4201";
const SERVER_B = "http://127.0.0.1:4202";

let provider;
let seq = 0;

before(async () => {
  provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] } } });
});
after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function waitFor(fn, { timeoutMs = 4_000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function startController({
  fake,
  state,
  owners = [OWNER.sub],
  pairingOrigins = [],
  options = {},
  agentOptions = {},
  localAgentOptions = {},
} = {}) {
  seq += 1;
  const port = await freePort();
  provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port}/oauth/callback`);
  const dir = state ?? join(scratch, `ctrl-${seq}`);
  const build = makeBuild(join(scratch, `build-${seq}`), `build-${seq}`);
  const all = {
    state: dir,
    build,
    origin: `http://127.0.0.1:${port}`,
    listen: `127.0.0.1:${port}`,
    "oidc-issuer": provider.issuer,
    "oidc-client-id": "kiroshi-personal",
    owners: JSON.stringify(owners),
    ...(pairingOrigins.length > 0 ? { "pairing-origins": JSON.stringify(pairingOrigins) } : {}),
    ...options,
  };
  const events = [];
  const running = await startService(resolveConfiguration(all, {}), {
    log: (event, fields) => events.push({ event, ...fields }),
    connector: fake?.connector,
    agentOptions: { heartbeatMs: 120, revokeWaitMs: 600, endWaitMs: 1_500, recordTranscripts: true, ...agentOptions },
    localAgentOptions: { heartbeatMs: 120, backoffBaseMs: 30, backoffMaxMs: 120, retryBaseMs: 30, retryMaxMs: 120, ...localAgentOptions },
  });
  const api = (path, { method = "GET", body, session, origin = APP, headers = {} } = {}) =>
    fetch(new URL(`/api/${path}`, all.origin), {
      method,
      headers: {
        ...(origin ? { Origin: origin } : {}),
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (response) => ({ status: response.status, headers: response.headers, body: await response.json().catch(() => null) }));
  return { ...running, events, state: dir, port, origin: all.origin, api };
}

async function as(controller, user) {
  provider.state.user = user;
  return (await signIn(controller, provider)).done.body;
}

/** Whether a listed Agent can take a pairing: the Controller refuses one until the Agent has reconciled. */
const canPair = (agent) => agent.connected && agent.reason !== "reconciling";

async function enrollAndStartAgent({ controller, fake, serverUrl, stateDir, heartbeatMs = 120, protocolVersion } = {}) {
  seq += 1;
  const dir = stateDir ?? join(scratch, `agent-${seq}`);
  const config = resolveAgentConfiguration(
    {
      state: dir,
      "agent-controller": controller.origin,
      "agent-server": serverUrl,
    },
    {},
  );
  return startAgent(config, {
    connector: fake.connector,
    backoffBaseMs: 30,
    backoffMaxMs: 120,
    retryBaseMs: 30,
    retryMaxMs: 120,
    heartbeatMs,
    ...(protocolVersion ? { protocolVersion } : {}),
  });
}

function assertAllTranscriptsClean(controller) {
  const list = controller.extensions.agents.transcripts();
  assert.ok(list.length > 0, "expected recorded Agent protocol transcripts");
  for (const entry of list) {
    const violations = checkTranscript(entry.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] });
    assert.deepEqual(violations, [], `transcript ${entry.connectionId} (${entry.agentId ?? "unauthenticated"}) violated rules: ${JSON.stringify(violations)}`);
  }
}

test("two Agents alongside distinct servers enroll, approve, confirm via first pairing, isolate events, and keep Desktop frontend stable", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Env A" });
  fake.add(SERVER_B, ENV_B, { label: "Env B" });
  const controller = await startController({ fake });
  let agentA;
  let agentB;
  try {
    const owner = await as(controller, OWNER);
    const alice = await as(controller, ALICE);
    const bob = await as(controller, BOB);

    // Desktop loads signed frontend from the Controller before any Agent exists.
    const watch = await openWatch(controller.origin);
    assert.ok(watch, "Desktop opens the signed watch stream");
    const initialAsset = await fetchAsset(controller.origin, "/", watch.identity, { accept: "text/html" });
    assert.equal(initialAsset.status, 200);
    const initialInstance = watch.identity.instance;

    // Enrollment-code creation endpoint has been removed.
    const removedCodesEndpoint = await controller.api("agents/enrollment-codes", { method: "POST", session: owner.session, body: {} });
    assert.equal(removedCodesEndpoint.status, 404);

    // Agent cannot enroll when its T3 Code server is stopped.
    fake.stop(SERVER_A);
    await assert.rejects(
      enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A }),
      /is unreachable/u,
    );
    fake.start(SERVER_A);

    // Enroll both Agents alongside their distinct T3 Code servers by requesting enrollment.
    agentA = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A });
    agentB = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_B });

    // Owner can rename pending or approved Agents via PATCH /api/agents/:agentId.
    const renameDenied = await controller.api(`agents/${agentA.enrollment().agentId}`, { method: "PATCH", session: alice.session, body: { name: "Hijack" } });
    assert.deepEqual([renameDenied.status, renameDenied.body.error.code, renameDenied.body.error.reason], [403, "denied", "not_owner"]);
    const renamedA = await controller.api(`agents/${agentA.enrollment().agentId}`, { method: "PATCH", session: owner.session, body: { name: "Agent A" } });
    assert.equal(renamedA.status, 200);
    assert.equal(renamedA.body.name, "Agent A");

    // Owner sees both pending Agents with matching fingerprints; non-owner sees neither (enrolling grants no user access).
    const ownerAgentsPending = await controller.api("v1/agents", { session: owner.session, headers: V1 });
    assert.equal(ownerAgentsPending.status, 200);
    assert.equal(isApiValue("AgentList", ownerAgentsPending.body), true);
    assert.equal(ownerAgentsPending.body.agents.length, 2);
    const recA = ownerAgentsPending.body.agents.find((a) => a.agentId === agentA.enrollment().agentId);
    const recB = ownerAgentsPending.body.agents.find((a) => a.agentId === agentB.enrollment().agentId);
    assert.equal(recA.state, "pending");
    assert.equal(recA.ready, false);
    assert.equal(recA.reason, "agent_pending");
    assert.equal(recA.fingerprint, agentA.identity.fingerprint);
    assert.equal(recA.server.environmentId, ENV_A);
    assert.equal(recB.state, "pending");
    assert.equal(recB.fingerprint, agentB.identity.fingerprint);
    assert.equal(recB.server.environmentId, ENV_B);

    const aliceAgentsBefore = await controller.api("v1/agents", { session: alice.session, headers: V1 });
    assert.deepEqual(aliceAgentsBefore.body.agents, [], "enrolling Agents grants non-owner users no visibility or access");

    // Non-owner cannot approve an Agent.
    const deniedApprove = await controller.api("v1/changes", {
      method: "POST",
      session: alice.session,
      headers: V1,
      body: { change: { kind: "agent.approve", agentId: recA.agentId } },
    });
    assert.deepEqual([deniedApprove.status, deniedApprove.body.error.code, deniedApprove.body.error.reason], [403, "denied", "not_owner"]);

    // Owner approves both Agents. They connect and reconcile, staying server_unconfirmed until first pairing.
    const approveA = await controller.api("v1/changes", {
      method: "POST",
      session: owner.session,
      headers: V1,
      body: { change: { kind: "agent.approve", agentId: recA.agentId } },
    });
    assert.deepEqual([approveA.status, approveA.body.outcome], [200, "applied"]);
    const approveB = await controller.api("v1/changes", {
      method: "POST",
      session: owner.session,
      headers: V1,
      body: { change: { kind: "agent.approve", agentId: recB.agentId } },
    });
    assert.deepEqual([approveB.status, approveB.body.outcome], [200, "applied"]);

    await waitFor(async () => {
      const list = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents;
      return list.every((a) => a.connected && a.reason === "server_unconfirmed");
    }, { label: "both approved Agents connected and server_unconfirmed" });

    // Pair Alice with Env A through unready Agent A, and Bob with Env B through unready Agent B.
    const pairedA = await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    assert.equal(pairedA.status, 201, JSON.stringify(pairedA.body));
    assert.equal(pairedA.body.holder, recA.agentId);
    assert.equal(pairedA.body.environmentId, ENV_A);
    assert.ok(pairedA.body.sessionId && pairedA.body.tokenExpiry);

    const pairedB = await controller.api("pairings", { method: "POST", session: bob.session, body: { link: fake.link(SERVER_B), environmentId: ENV_B } });
    assert.equal(pairedB.status, 201, JSON.stringify(pairedB.body));
    assert.equal(pairedB.body.holder, recB.agentId);

    // Credentials stay ONLY in each Agent's private store, never in Controller's credentials folder!
    assert.equal(readdirSync(join(controller.state, "controller", "credentials")).length, 0);
    assert.equal(readdirSync(join(agentA.store.dir, "credentials")).length, 1);
    assert.equal(readdirSync(join(agentB.store.dir, "credentials")).length, 1);

    // Both Agents are now confirmed and ready; each user sees only the Agent whose server they paired.
    const readyList = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body;
    assert.equal(isApiValue("AgentList", readyList), true);
    assert.deepEqual(readyList.agents.map((a) => [a.agentId, a.ready, a.reason ?? null]), [
      [recA.agentId, true, null],
      [recB.agentId, true, null],
    ]);
    const aliceVisible = (await controller.api("v1/agents", { session: alice.session, headers: V1 })).body.agents;
    assert.deepEqual(aliceVisible.map((a) => a.agentId), [recA.agentId]);
    const bobVisible = (await controller.api("v1/agents", { session: bob.session, headers: V1 })).body.agents;
    assert.deepEqual(bobVisible.map((a) => a.agentId), [recB.agentId]);

    // Thread events flow through Agent A for Alice only and Agent B for Bob only.
    const aliceWs = await openEvents(controller);
    aliceWs.send({ type: "hello", apiVersion: "1.0", session: alice.session });
    await aliceWs.next((m) => m.type === "welcome");
    aliceWs.send({ type: "subscribe", subscriptionId: "sub-a", topic: "thread", environmentId: ENV_A });
    aliceWs.send({ type: "subscribe", subscriptionId: "sub-b", topic: "thread", environmentId: ENV_B });
    assert.ok(await aliceWs.next((m) => m.type === "subscribed" && m.subscriptionId === "sub-a"));
    const deniedSub = await aliceWs.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-b");
    assert.deepEqual([deniedSub.error.code, deniedSub.error.reason], ["denied", "no_pairing"]);

    fake.emit(SERVER_B, { threadId: "t-b", kind: "thread.updated", data: { who: "bob" } });
    fake.emit(SERVER_A, { threadId: "t-a", kind: "thread.updated", data: { who: "alice" } });
    const ev = await aliceWs.next((m) => m.type === "event");
    assert.equal(ev.subscriptionId, "sub-a");
    assert.equal(ev.seq, 1);
    assert.equal(ev.event.environmentId, ENV_A);
    assert.equal(ev.event.threadId, "t-a");
    assert.equal(aliceWs.messages.filter((m) => m.type === "event").length, 1);
    aliceWs.socket.close();

    // Desktop frontend stayed on the exact same Controller instance with zero disruption.
    assert.equal(watch.identity.instance, initialInstance);
    const afterAsset = await fetchAsset(controller.origin, "/", watch.identity, { accept: "text/html" });
    assert.equal(afterAsset.status, 200);
    watch.close();

    assertAllTranscriptsClean(controller);
  } finally {
    await agentA?.stop();
    await agentB?.stop();
    await controller.stop();
  }
});

test("rejects unenrolled, pending, substituted, version-mismatched, wrong-Controller, and browser-Origin Agent connections", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  const controller = await startController({ fake });
  let agent;
  let rogueServer;
  try {
    const owner = await as(controller, OWNER);
    agent = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A });
    const agentId = agent.enrollment().agentId;

    // Browser Origin header on /ws/agent is refused with 403; wrong Host is refused with 421.
    const wsUrl = `${controller.origin.replace("http://", "ws://")}${AGENT_WS_PATH}`;
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: { Origin: "https://evil.example" } });
        ws.on("open", () => resolve());
        ws.on("unexpected-response", (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
      }),
      (err) => err.status === 403,
    );
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: { Host: "other.lan:9999" } });
        ws.on("open", () => resolve());
        ws.on("unexpected-response", (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })));
      }),
      (err) => err.status === 421,
    );

    const exchangeAuth = (helloProto, makeSecond) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const received = [];
        ws.on("open", () => ws.send(JSON.stringify({ type: "hello", protocol: helloProto })));
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString());
          received.push(msg);
          if (msg.type === "welcome" && makeSecond) ws.send(JSON.stringify(makeSecond(msg.challenge)));
        });
        ws.on("close", () => resolve(received));
        ws.on("error", reject);
      });

    // Unsupported major version -> version_mismatch.
    const mismatch = await exchangeAuth("2.0");
    assert.equal(mismatch[0].type, "version_mismatch");
    assert.equal(mismatch[0].received, "2.0");

    // Legacy `enroll` frame carrying a `code` field is rejected as a protocol error.
    const legacyKey = loadEd25519Identity(join(scratch, "legacy-code-key.pem"));
    const legacyEnroll = await exchangeAuth(AGENT_PROTOCOL_VERSION, (ch) => ({
      type: "enroll",
      code: "enroll_legacy_code",
      publicKey: legacyKey.publicKey,
      signature: signChallenge(legacyKey.key, "agent", ch),
      challenge: generateChallenge(),
      server: { environmentId: ENV_A, label: "Env A", platform: "linux" },
      runtime: { platform: "linux", arch: "x64", node: process.versions.node, kiroshi: "0.2.0", hostApi: "1.0.0", backendContracts: ["1.0"] },
    }));
    assert.equal(legacyEnroll[1].type, "protocol_error");

    // Unenrolled agentId -> unknown_key.
    const otherKey = loadEd25519Identity(join(scratch, "other-key.pem"));
    const unknown = await exchangeAuth("1.0", (ch) => ({
      type: "authenticate",
      agentId: "agent-unknown",
      signature: signChallenge(otherKey.key, "agent", ch),
      challenge: generateChallenge(),
    }));
    assert.deepEqual(unknown[1], { type: "authentication_failed", reason: "unknown_key" });

    // Pending (unapproved) Agent -> pending.
    const pending = await exchangeAuth("1.0", (ch) => ({
      type: "authenticate",
      agentId,
      signature: signChallenge(agent.identity.key, "agent", ch),
      challenge: generateChallenge(),
    }));
    assert.deepEqual(pending[1], { type: "authentication_failed", reason: "pending" });

    // Approve Agent, then try authenticating with a substituted key -> bad_signature.
    await controller.api("v1/changes", {
      method: "POST",
      session: owner.session,
      headers: V1,
      body: { change: { kind: "agent.approve", agentId } },
    });
    const substituted = await exchangeAuth("1.0", (ch) => ({
      type: "authenticate",
      agentId,
      signature: signChallenge(otherKey.key, "agent", ch),
      challenge: generateChallenge(),
    }));
    assert.deepEqual(substituted[1], { type: "authentication_failed", reason: "bad_signature" });

    // Spoofed Controller proving the wrong identity key is rejected by the Agent.
    await agent.stop();
    const rogueKey = loadEd25519Identity(join(scratch, "rogue-controller.pem"));
    const rogueMessages = [];
    rogueServer = createServer();
    const rogueWss = new WebSocketServer({ server: rogueServer, path: AGENT_WS_PATH });
    rogueWss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        rogueMessages.push(msg);
        if (msg.type === "hello") ws.send(JSON.stringify({ type: "welcome", protocol: "1.0", challenge: generateChallenge() }));
        else if (msg.type === "authenticate") {
          ws.send(JSON.stringify({ type: "authenticated", signature: signChallenge(rogueKey.key, "controller", msg.challenge) }));
        }
      });
    });
    await new Promise((done) => rogueServer.listen(0, "127.0.0.1", done));
    const roguePort = rogueServer.address().port;
    const rogueConfig = resolveAgentConfiguration({
      state: agent.store.dir,
      "agent-controller": `http://127.0.0.1:${roguePort}`,
      "agent-server": SERVER_A,
    }, {});
    const spoofCheck = await startAgent(rogueConfig, { connector: fake.connector, backoffBaseMs: 500, backoffMaxMs: 500 });
    await waitFor(() => rogueMessages.some((m) => m.type === "protocol_error"), { label: "Agent rejects rogue Controller" });
    assert.equal(spoofCheck.status().reconciled, false);
    await spoofCheck.stop();

    assertAllTranscriptsClean(controller);
  } finally {
    await agent?.stop();
    if (rogueServer) await new Promise((done) => rogueServer.close(() => done()));
    await controller.stop();
  }
});

test("stop, restart, replace, revoke while disconnected/connected, server_changed identity approval, and confirming-session removal", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Server A" });
  fake.add(SERVER_B, ENV_B, { label: "Server B" });
  const controller = await startController({ fake });
  let agentA;
  let agentA2;
  let agentB;
  try {
    const owner = await as(controller, OWNER);
    const alice = await as(controller, ALICE);
    const bob = await as(controller, BOB);
    const watch = await openWatch(controller.origin);
    assert.ok(watch);

    // Enroll, approve, and pair Agent A (Alice + Bob) and Agent B (Bob).
    const stateA = join(scratch, "lifecycle-agent-a");
    agentA = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A, stateDir: stateA });
    agentB = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_B });
    const idA = agentA.enrollment().agentId;
    const idB = agentB.enrollment().agentId;

    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idA } } });
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idB } } });
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.tags", agentId: idA, tags: ["team-a"] } } });
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.every(canPair));

    await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    await controller.api("pairings", { method: "POST", session: bob.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    await controller.api("pairings", { method: "POST", session: bob.session, body: { link: fake.link(SERVER_B), environmentId: ENV_B } });

    // Open active subscriptions on both Agent A and Agent B.
    const aliceWs = await openEvents(controller);
    aliceWs.send({ type: "hello", apiVersion: "1.0", session: alice.session });
    await aliceWs.next((m) => m.type === "welcome");
    aliceWs.send({ type: "subscribe", subscriptionId: "sub-a", topic: "thread", environmentId: ENV_A });
    assert.ok(await aliceWs.next((m) => m.type === "subscribed" && m.subscriptionId === "sub-a"));

    const bobWs = await openEvents(controller);
    bobWs.send({ type: "hello", apiVersion: "1.0", session: bob.session });
    await bobWs.next((m) => m.type === "welcome");
    bobWs.send({ type: "subscribe", subscriptionId: "sub-b", topic: "thread", environmentId: ENV_B });
    assert.ok(await bobWs.next((m) => m.type === "subscribed" && m.subscriptionId === "sub-b"));

    // 1. Stop Agent A: subscription ends with connection_lost; Agent B and Desktop keep working.
    await agentA.stop();
    const lostA = await aliceWs.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a");
    assert.deepEqual([lostA.error.code, lostA.error.reason], ["interrupted", "connection_lost"]);
    const stateDown = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA);
    assert.deepEqual([stateDown.connected, stateDown.ready, stateDown.reason], [false, false, "agent_disconnected"]);

    fake.emit(SERVER_B, { threadId: "tb-1", kind: "thread.updated", data: { step: 1 } });
    assert.ok(await bobWs.next((m) => m.type === "event" && m.event.threadId === "tb-1"));
    assert.equal((await fetchAsset(controller.origin, "/", watch.identity, { accept: "text/html" })).status, 200);

    // Unpair Alice while Agent A is disconnected -> deletion_unconfirmed until Agent A reconnects and reconciles!
    const unpairOffline = await controller.api(`pairings/${ENV_A}`, { method: "DELETE", session: alice.session });
    assert.equal(unpairOffline.status, 200);
    assert.equal(unpairOffline.body.session.state, "deletion_unconfirmed");

    // 2. Restart Agent A with retained state -> reconciles pending deletion (now deleted), stays confirmed via Bob's pairing!
    agentA = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A, stateDir: stateA });
    await waitFor(async () => {
      const a = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA);
      return a.connected && a.ready;
    }, { label: "Agent A restarted and reconfirmed through Bob's pairing" });
    const sessionsAfterReconnect = (await controller.api("v1/sessions", { session: alice.session, headers: V1 })).body.sessions;
    const aliceEnded = sessionsAfterReconnect.find((s) => s.sessionId === unpairOffline.body.session.sessionId);
    assert.equal(aliceEnded.state, "deleted", "reconciling Agent A ended Alice's removed pairing in 4-step order");

    // Removing Bob's last pairing on Agent A moves Agent A to server_unconfirmed (re-pair Alice afterwards).
    const unpairBobA = await controller.api(`pairings/${ENV_A}`, { method: "DELETE", session: bob.session });
    assert.equal(unpairBobA.body.session.state, "deleted");
    await waitFor(async () => {
      const a = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA);
      return !a.ready && a.reason === "server_unconfirmed";
    }, { label: "Agent A unconfirmed after last pairing removed" });
    await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA).ready);

    // 3. Server A stops -> server_unavailable; restarts -> confirmed again.
    fake.stop(SERVER_A);
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA).reason === "server_unavailable");
    fake.start(SERVER_A);
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA).ready);

    // 4. Server A changes identity -> server_changed; owner approves new identity via agent.identity -> old pairing ends & new pairing confirms!
    const ENV_A_NEW = "env-a-new";
    fake.replaceEnvironment(SERVER_A, ENV_A_NEW);
    await agentA.probeServer();
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA).reason === "server_changed");
    const approveId = await controller.api("v1/changes", {
      method: "POST",
      session: owner.session,
      headers: V1,
      body: { change: { kind: "agent.identity", agentId: idA, environmentId: ENV_A_NEW } },
    });
    assert.deepEqual([approveId.status, approveId.body.outcome], [200, "applied"]);
    await waitFor(async () => {
      const a = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA);
      return a.connected && a.server.environmentId === ENV_A_NEW && a.reason === "server_unconfirmed";
    }, { label: "Agent A reconciled new server identity" });
    const pairNew = await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A_NEW } });
    assert.equal(pairNew.status, 201, JSON.stringify(pairNew.body));
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA).ready);

    // 5. Replace Agent A (lost state -> new Agent enrolls for ENV_A_NEW -> approving revokes old Agent A and moves its tags).
    await agentA.stop();
    agentA2 = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A });
    const idA2 = agentA2.enrollment().agentId;
    const replaceResp = await controller.api("v1/changes", {
      method: "POST",
      session: owner.session,
      headers: V1,
      body: { change: { kind: "agent.approve", agentId: idA2 } },
    });
    assert.deepEqual([replaceResp.status, replaceResp.body.outcome], [200, "applied"]);
    const afterReplace = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents;
    const oldA = afterReplace.find((a) => a.agentId === idA);
    const newA = afterReplace.find((a) => a.agentId === idA2);
    assert.deepEqual([oldA.state, oldA.reason, oldA.tags], ["revoked", "agent_revoked", []]);
    assert.deepEqual([newA.state, newA.tags], ["approved", ["team-a"]]);
    // Lost old Agent's pairing session stays visible as deletion_unconfirmed!
    const unconfirmedAfterReplace = (await controller.api("v1/sessions", { session: owner.session, headers: V1 })).body.sessions.filter(
      (s) => s.environmentId === ENV_A_NEW && s.state === "deletion_unconfirmed",
    );
    assert.equal(unconfirmedAfterReplace.length, 1);

    // Old revoked Agent A trying to reconnect is refused as revoked and never restored!
    const oldReconnect = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A, stateDir: stateA });
    await waitFor(() => oldReconnect.status().revoked && oldReconnect.status().lastAuthReason === "revoked", { label: "revoked Agent refused on reconnect" });
    await oldReconnect.stop();

    // 6. Revoke Agent A2 while disconnected -> reconnecting does not restore it; Agent B is unaffected!
    await waitFor(async () => canPair((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA2)));
    await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A_NEW } });
    const stateA2 = agentA2.store.dir;
    await agentA2.stop();
    const revokeA2 = await controller.api("v1/changes", {
      method: "POST",
      session: owner.session,
      headers: V1,
      body: { change: { kind: "agent.revoke", agentId: idA2 } },
    });
    assert.deepEqual([revokeA2.status, revokeA2.body.outcome], [200, "applied"]);
    const retryA2 = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A, stateDir: stateA2 });
    await waitFor(() => retryA2.status().revoked && retryA2.status().lastAuthReason === "revoked", { label: "disconnected revoked Agent A2 refused on reconnect" });
    await retryA2.stop();

    // Agent B is completely unaffected and still streams events.
    fake.emit(SERVER_B, { threadId: "tb-2", kind: "thread.updated", data: { step: 2 } });
    assert.ok(await bobWs.next((m) => m.type === "event" && m.event.threadId === "tb-2"));

    // Rejecting a second Agent that asks to run beside Agent B's server leaves B's live subscriptions alone.
    const rival = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_B });
    const rejected = await controller.api("v1/changes", {
      method: "POST",
      session: owner.session,
      headers: V1,
      body: { change: { kind: "agent.revoke", agentId: rival.enrollment().agentId } },
    });
    assert.deepEqual([rejected.status, rejected.body.outcome], [200, "applied"]);
    await rival.stop();
    fake.emit(SERVER_B, { threadId: "tb-3", kind: "thread.updated", data: { step: 3 } });
    assert.ok(await bobWs.next((m) => m.type === "event" && m.event.threadId === "tb-3"));
    assert.equal(bobWs.messages.filter((m) => m.type === "subscription_ended").length, 0);

    // 7. Revoke connected Agent B -> sends revoke, Agent B ends pairing in 4-step order (deleted), subscription ends with agent_revoked.
    const revokeB = await controller.api("v1/changes", {
      method: "POST",
      session: owner.session,
      headers: V1,
      body: { change: { kind: "agent.revoke", agentId: idB } },
    });
    assert.deepEqual([revokeB.status, revokeB.body.outcome], [200, "applied"]);
    const endedSubB = await bobWs.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-b");
    assert.deepEqual([endedSubB.error.code, endedSubB.error.reason], ["interrupted", "agent_revoked"]);
    const bobSessions = (await controller.api("v1/sessions", { session: bob.session, headers: V1 })).body.sessions;
    assert.ok(bobSessions.some((s) => s.environmentId === ENV_B && s.state === "deleted"), "connected revoked Agent B acknowledged deletion in order");
    assert.equal(readdirSync(join(agentB.store.dir, "credentials")).length, 0);

    aliceWs.socket.close();
    bobWs.socket.close();
    watch.close();
    assertAllTranscriptsClean(controller);
  } finally {
    await agentA?.stop();
    await agentA2?.stop();
    await agentB?.stop();
    await controller.stop();
  }
});

test("Agent-held pairing handoff cases: mismatch deletion, replacing a direct Controller pairing, and 401 stock session revocation", async () => {
  const fake = createFakeServers();
  const SERVER_SPOOF = "http://127.0.0.1:4203";
  fake.add(SERVER_A, ENV_A, { label: "Env A" });
  fake.add(SERVER_SPOOF, "env-real-other", { label: "Spoof", descriptorEnvironmentId: "env-claimed" });
  const controller = await startController({ fake, pairingOrigins: [SERVER_A] });
  let agentA;
  let agentSpoof;
  try {
    const owner = await as(controller, OWNER);
    const alice = await as(controller, ALICE);

    // 1. Alice first pairs directly with the Controller before any Agent exists for ENV_A.
    const direct = await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    assert.equal(direct.status, 201);
    assert.equal(direct.body.holder, "controller");
    assert.equal(readdirSync(join(controller.state, "controller", "credentials")).length, 1);

    // 2. Enroll and approve Agent A for ENV_A. Direct pairing still exists until Alice pairs again.
    agentA = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A });
    const idA = agentA.enrollment().agentId;
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idA } } });
    await waitFor(async () => canPair((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA)));

    // Direct pairing still serves status before replacement.
    assert.equal((await controller.api(`pairings/${ENV_A}`, { session: alice.session })).body.holder, "controller");

    // Pairing again replaces the direct Controller pairing with an Agent-held pairing and deletes the direct credential!
    const replaced = await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    assert.equal(replaced.status, 201, JSON.stringify(replaced.body));
    assert.equal(replaced.body.holder, idA);
    assert.equal(readdirSync(join(controller.state, "controller", "credentials")).length, 0, "direct Controller credential was deleted");
    assert.equal(readdirSync(join(agentA.store.dir, "credentials")).length, 1, "new pairing credential is held by Agent A");
    const recordedDirect = (await controller.api("v1/sessions", { session: alice.session, headers: V1 })).body.sessions.find(
      (s) => s.sessionId === direct.body.sessionId,
    );
    assert.equal(recordedDirect.state, "deleted");

    // 3. Definitive 401 session revocation through Agent A ends the pairing in order and unconfirms the server.
    fake.revoke(SERVER_A, replaced.body.sessionId);
    await agentA.probeServer();
    await waitFor(async () => {
      const list = (await controller.api("pairings", { session: alice.session })).body.pairings;
      const agentState = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA);
      const sess = (await controller.api("v1/sessions", { session: alice.session, headers: V1 })).body.sessions.find((s) => s.sessionId === replaced.body.sessionId);
      return list.length === 0 && agentState.reason === "server_unconfirmed" && sess?.state === "deleted";
    }, { label: "Agent A ended revoked stock session and reported server_unconfirmed" });
    assert.equal(readdirSync(join(agentA.store.dir, "credentials")).length, 0);

    // 4. Spoofed server whose public descriptor claimed env-claimed while authenticated connection reports env-real-other.
    agentSpoof = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_SPOOF });
    const idSpoof = agentSpoof.enrollment().agentId;
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idSpoof } } });
    await waitFor(async () => canPair((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idSpoof)));

    const mismatch = await controller.api("pairings", {
      method: "POST",
      session: alice.session,
      body: { link: fake.link(SERVER_SPOOF), environmentId: "env-claimed" },
    });
    assert.deepEqual([mismatch.status, mismatch.body.error.code, mismatch.body.error.expected, mismatch.body.error.reported], [409, "identity_mismatch", "env-claimed", "env-real-other"]);
    assert.equal(mismatch.body.error.session.state, "deleted");
    assert.equal(readdirSync(join(agentSpoof.store.dir, "credentials")).length, 0);
    assert.equal((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idSpoof).reason, "server_unconfirmed");

    assertAllTranscriptsClean(controller);
  } finally {
    await agentA?.stop();
    await agentSpoof?.stop();
    await controller.stop();
  }
});

test("combined mode runs local Agent over loopback with the same enrollment, approval, server requirement, and revocation checks", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Local Server" });
  fake.add(SERVER_B, ENV_B, { label: "Remote Server" });
  const controller = await startController({
    fake,
    options: { "agent-server": SERVER_A },
  });
  let remoteAgent;
  try {
    const owner = await as(controller, OWNER);
    const alice = await as(controller, ALICE);

    // The local Agent requests enrollment through loopback /ws/agent on startup, like a separate Agent.
    await waitFor(() => controller.localAgent().enrollment(), { label: "local Agent requested enrollment" });
    const localId = controller.localAgent().enrollment().agentId;

    // Local Agent stays pending until owner approves (no authority shortcut from sharing the instance).
    const beforeApprove = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === localId);
    assert.deepEqual([beforeApprove.state, beforeApprove.ready, beforeApprove.reason], ["pending", false, "agent_pending"]);
    assert.equal(existsSync(join(controller.state, "agent", "agent-key.pem")), true, "local Agent keeps its own private store");

    // Approve local Agent -> connects over loopback, reconciles with reach ["controller", "agent"], stays server_unconfirmed until paired!
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: localId } } });
    await waitFor(async () => {
      const a = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === localId);
      return a.connected && a.reason === "server_unconfirmed";
    }, { label: "combined local Agent connected and unconfirmed" });

    // Verify stored reach includes both controller and agent stores.
    const storedAgents = JSON.parse(readFileSync(join(controller.state, "controller", "agents.json"), "utf8"));
    const storedLocal = storedAgents.agents.find((a) => a.agentId === localId);
    assert.deepEqual([...storedLocal.reach].sort(), ["agent", "controller"]);

    // Pair through local Agent -> confirms server and becomes ready.
    const paired = await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    assert.equal(paired.status, 201);
    assert.equal(paired.body.holder, localId);
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === localId).ready);

    // Combined Controller also accepts separate remote Agents!
    remoteAgent = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_B });
    const remoteId = remoteAgent.enrollment().agentId;
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: remoteId } } });
    await waitFor(async () => canPair((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === remoteId)));
    await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_B), environmentId: ENV_B } });
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === remoteId).ready);

    // Stopping the local T3 Code server makes the local Agent unavailable while Controller and remote Agent keep working!
    fake.stop(SERVER_A);
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === localId).reason === "server_unavailable");
    assert.equal((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === remoteId).ready, true);

    // Revoking local Agent revokes it like any separate Agent while Controller stays up.
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.revoke", agentId: localId } } });
    assert.equal((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === localId).state, "revoked");
    assert.equal((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === remoteId).ready, true);

    assertAllTranscriptsClean(controller);
  } finally {
    await remoteAgent?.stop();
    await controller.stop();
  }
});

test("an Agent requests enrollment without a code and connects once the owner approves it", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Env A" });
  const controller = await startController({ fake });
  const agents = [];
  try {
    const owner = await as(controller, OWNER);
    const list = async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents;
    const change = (body) => controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: body } });
    const stateDir = join(scratch, "agent-requested");

    // An owner's open page hears about the request.
    const events = await openEvents(controller);
    events.send({ type: "hello", apiVersion: "1.1", session: owner.session });
    await events.next((m) => m.type === "welcome");
    events.send({ type: "subscribe", subscriptionId: "agents", topic: "availability" });
    await events.next((m) => m.type === "subscribed");

    const agent = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A, stateDir });
    agents.push(agent);
    const { agentId } = agent.enrollment();
    assert.ok(await events.next((m) => m.type === "event" && m.subscriptionId === "agents"));
    events.socket.close();

    const [pending] = await list();
    assert.deepEqual(
      [pending.agentId, pending.name, pending.state, pending.fingerprint, pending.connected],
      [agentId, "Env A", "pending", agent.identity.fingerprint, false],
    );
    await waitFor(() => agent.status().lastAuthReason === "pending", { label: "Agent waits for approval" });

    // An Agent that lost the answer to its request asks again with its key and gets the same record.
    await agent.stop();
    rmSync(join(stateDir, "identity.json"));
    const again = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A, stateDir });
    agents.push(again);
    assert.equal(again.enrollment().agentId, agentId);
    assert.equal((await list()).length, 1);

    assert.equal((await change({ kind: "agent.approve", agentId })).status, 200);
    await waitFor(async () => (await list())[0].connected, { label: "approved Agent connected" });

    // A revoked Agent cannot ask again with the same key.
    await change({ kind: "agent.revoke", agentId });
    await again.stop();
    rmSync(join(stateDir, "identity.json"));
    await assert.rejects(
      enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A, stateDir }),
      (error) => error.code === "enrollment_refused" && error.reason === "key_revoked",
    );
    assertAllTranscriptsClean(controller);
  } finally {
    for (const agent of agents) await agent.stop();
    await controller.stop();
  }
});

test("the Controller limits pending enrollment requests and rejects earlier protocols that cannot request enrollment", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Env A" });
  const controller = await startController({ fake });
  const agents = [];
  const request = async () => {
    const agent = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A });
    agents.push(agent);
    await agent.stop();
    return agent;
  };
  try {
    const owner = await as(controller, OWNER);
    // The Agent stops with an actionable error when the connection settles on 1.1, as with a 0.2.0 Controller.
    await assert.rejects(
      enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A, protocolVersion: "1.1" }),
      (error) => error.code === "version_mismatch" && /does not support enrollment requests\. Upgrade the Controller/u.test(error.message),
    );

    for (let i = 0; i < MAX_PENDING_AGENTS; i += 1) await request();
    await assert.rejects(request(), (error) => error.reason === "too_many_pending");

    // Rejecting one pending request makes room for a new Agent.
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.revoke", agentId: agents[0].enrollment().agentId } } });
    await request();
    assertAllTranscriptsClean(controller);
  } finally {
    for (const agent of agents) await agent.stop();
    await controller.stop();
  }
});

test("already-enrolled Agents keep working after upgrade even when a legacy enrollment-codes.json remains on disk", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Env A" });
  const stateDir = join(scratch, "upgrade-ctrl-state");
  const buildDir = makeBuild(join(scratch, "upgrade-ctrl-build"), "upgrade-ctrl-build");
  const port = await freePort();
  const agentState = join(scratch, "upgrade-agent-state");

  let ctrl = await startController({ fake, state: stateDir, build: buildDir, port });
  let agent;
  let agentId;
  try {
    const owner = await as(ctrl, OWNER);
    agent = await enrollAndStartAgent({ controller: ctrl, fake, serverUrl: SERVER_A, stateDir: agentState });
    agentId = agent.enrollment().agentId;
    await ctrl.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId } } });
    await waitFor(async () => canPair((await ctrl.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === agentId)));
    await agent.stop();
    agent = null;
  } finally {
    await ctrl.stop();
  }

  // Simulate an upgraded Controller directory that still contains an old enrollment-codes.json file.
  writeFileSync(join(stateDir, "controller", "enrollment-codes.json"), JSON.stringify([{ digest: "legacy", expiresAt: Date.now() + 60_000, used: true }]));
  ctrl = await startController({ fake, state: stateDir, build: buildDir, port });
  try {
    const owner = await as(ctrl, OWNER);
    agent = await enrollAndStartAgent({ controller: ctrl, fake, serverUrl: SERVER_A, stateDir: agentState });
    await waitFor(async () => {
      const rec = (await ctrl.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === agentId);
      return rec?.connected && rec?.state === "approved";
    }, { label: "already-enrolled Agent reconnected after upgrade" });
    assert.equal(agent.enrollment().agentId, agentId);
    assertAllTranscriptsClean(ctrl);
  } finally {
    await agent?.stop();
    await ctrl.stop();
  }
});

test("Controller drops an Agent connection after three missed heartbeats", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  const controller = await startController({ fake, agentOptions: { heartbeatMs: 60 } });
  let agent;
  let silentWs;
  try {
    const owner = await as(controller, OWNER);
    agent = await enrollAndStartAgent({ controller, fake, serverUrl: SERVER_A });
    const idA = agent.enrollment().agentId;
    await agent.stop();
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idA } } });

    // Open a raw Agent socket that completes reconcile and then sends NO heartbeats.
    const wsUrl = `${controller.origin.replace("http://", "ws://")}${AGENT_WS_PATH}`;
    const closed = new Promise((done) => {
      silentWs = new WebSocket(wsUrl);
      silentWs.on("open", () => silentWs.send(JSON.stringify({ type: "hello", protocol: "1.0" })));
      silentWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "welcome") {
          silentWs.send(JSON.stringify({
            type: "authenticate",
            agentId: idA,
            signature: signChallenge(agent.identity.key, "agent", msg.challenge),
            challenge: generateChallenge(),
          }));
        } else if (msg.type === "authenticated") {
          silentWs.send(JSON.stringify({
            type: "report",
            runtime: { platform: "linux", arch: "x64", node: process.versions.node, kiroshi: "0.1.0", hostApi: "1.0.0", backendContracts: ["1.0"] },
            reach: ["agent"],
            server: { state: "unconfirmed" },
            installed: [],
            journal: [],
            terminated: [],
            deletions: [],
          }));
        } else if (msg.type === "reconcile") {
          silentWs.send(JSON.stringify({
            type: "reconciled",
            revision: msg.revision,
            active: [],
            server: { state: "unconfirmed" },
            deletions: [],
          }));
        }
      });
      silentWs.on("close", () => done(true));
    });
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA).connected);
    await closed;
    await waitFor(async () => !(await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA).connected, { label: "Controller marked silent Agent disconnected" });
    assertAllTranscriptsClean(controller);
  } finally {
    silentWs?.terminate();
    await agent?.stop();
    await controller.stop();
  }
});

test("kiroshi-service agent CLI validates configuration, enrolls with --enroll-only, and prints its Agent fingerprint", async () => {
  // Missing required options -> exit 2.
  await assert.rejects(
    exec(process.execPath, [BIN, "agent", "--state", join(scratch, "cli-bad")]),
    (err) => err.code === 2,
  );
  // Plain HTTP non-loopback Controller -> exit 2.
  await assert.rejects(
    exec(process.execPath, [BIN, "agent", "--state", join(scratch, "cli-bad2"), "--agent-controller", "http://kiroshi.lan:8443", "--agent-server", "http://127.0.0.1:3773"]),
    (err) => err.code === 2,
  );

  // Real HTTP server answering /.well-known/t3/environment so CLI agent can enroll end to end.
  const stubT3 = createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ environmentId: "env-cli", label: "CLI Server", platform: { os: "linux", arch: "x64" }, serverVersion: "0.1.16", capabilities: { repositoryIdentity: true } }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((done) => stubT3.listen(0, "127.0.0.1", done));
  const t3Url = `http://127.0.0.1:${stubT3.address().port}`;
  const controller = await startController({ agentOptions: { heartbeatMs: 15_000 } });
  try {
    const owner = await as(controller, OWNER);
    const cliState = join(scratch, "cli-agent-state");
    const enrolled = await exec(
      process.execPath,
      [
        BIN,
        "agent",
        "--state",
        cliState,
        "--agent-controller",
        controller.origin,
        "--agent-server",
        t3Url,
        "--enroll-only",
      ],
    );
    const event = enrolled.stdout.split("\n").map((line) => line.trim()).filter(Boolean)
      .map((line) => JSON.parse(line)).find(({ event }) => event === "agent-enrolled");
    assert.equal(event?.approveAt, controller.origin + "/controller/servers");

    const fp = await exec(process.execPath, [BIN, "fingerprint", "--state", cliState]);
    assert.match(fp.stdout, /^fingerprint: SHA256:[A-Za-z0-9_-]{43}\npublic key: [A-Za-z0-9_-]+\n$/u);

    // A first start needs only the two addresses: the Agent keeps its state in the default private folder.
    const env = { ...process.env, XDG_STATE_HOME: join(scratch, "xdg-state"), XDG_CONFIG_HOME: join(scratch, "xdg-config") };
    const addresses = ["--agent-controller", controller.origin, "--agent-server", t3Url];
    const bare = await exec(process.execPath, [BIN, "agent", ...addresses, "--enroll-only"], { env });
    const bareFingerprint = JSON.parse(bare.stdout.split("\n").find((line) => line.includes('"agent-enrolled"'))).fingerprint;
    const defaultState = join(scratch, "xdg-state", "kiroshi", "agent");
    assert.equal(statSync(defaultState).mode & 0o777, 0o700);
    assert.ok((await exec(process.execPath, [BIN, "fingerprint"], { env })).stdout.includes(bareFingerprint));
    const shown = JSON.parse((await exec(process.execPath, [BIN, "config", "show", "--json", "--role", "agent", ...addresses], { env })).stdout);
    assert.equal(shown.config.agent.state, defaultState);
    // An Agent for another server must not take over that identity.
    await assert.rejects(
      exec(process.execPath, [BIN, "agent", "--agent-controller", controller.origin, "--agent-server", "http://127.0.0.1:9", "--enroll-only"], { env }),
      (err) => err.code === 3 && /set its own folder with --state/u.test(err.stderr),
    );
    try {
      // The supervisor hands its child the default folder explicitly; the check still applies.
      await assert.rejects(
        exec(process.execPath, [BIN, "supervise", "start", "--role", "agent", "--supervisor-max-restarts", "0", "--supervisor-ready-timeout", "10s", "--", "--agent-controller", controller.origin, "--agent-server", "http://127.0.0.1:9"], { env }),
        (err) => err.code === 3 && /set its own folder with --state/u.test(err.stderr + readFileSync(join(defaultState, "supervisor.log"), "utf8")),
      );
      // For the same server, the supervised Agent keeps its enrollment.
      await exec(process.execPath, [BIN, "supervise", "start", "--role", "agent", "--", ...addresses], { env });
      assert.match(readFileSync(join(defaultState, "supervisor.log"), "utf8"), new RegExp(`"agent-ready".*"enrolled":true.*${bareFingerprint}`, "u"));
    } finally {
      await exec(process.execPath, [BIN, "supervise", "stop", "--role", "agent"], { env });
    }

    // Standalone CLI process stays alive across `pending` authentication failures, reconnects once
    // approved, and shuts down cleanly on SIGTERM.
    const daemonState = join(scratch, "cli-agent-daemon");
    const child = spawn(
      process.execPath,
      [BIN, "agent", "--state", daemonState, "--agent-controller", controller.origin, "--agent-server", t3Url],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let daemonOut = "";
    child.stdout.on("data", (chunk) => (daemonOut += chunk.toString()));
    try {
      await waitFor(() => daemonOut.includes('"event":"agent-auth-failed"') && daemonOut.includes('"reason":"pending"'), { label: "CLI Agent hit pending" });
      assert.equal(child.exitCode, null, "standalone Agent process stays alive while waiting for approval");
      const daemonEnrolled = JSON.parse(daemonOut.split("\n").find((line) => line.includes('"agent-enrolled"')));
      const pendingAgent = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === daemonEnrolled.agentId);
      await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: pendingAgent.agentId } } });
      await waitFor(async () => {
        const a = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === pendingAgent.agentId);
        return a?.connected && a?.reason === "server_unconfirmed";
      }, { label: "standalone CLI Agent reconnected after approval" });
      assert.equal(child.exitCode, null);
    } finally {
      const exited = new Promise((done) => child.once("exit", done));
      child.kill("SIGTERM");
      await exited;
    }
    assertAllTranscriptsClean(controller);
  } finally {
    await controller.stop();
    await new Promise((done) => stubT3.close(() => done()));
  }
});
