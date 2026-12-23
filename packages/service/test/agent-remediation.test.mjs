import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { AGENT_PROTOCOL_VERSION, checkTranscript } from "@wyrd-company/kiroshi-service-contract";
import WebSocket, { WebSocketServer } from "ws";

import { resolveAgentConfiguration } from "../src/agent/config.mjs";
import { startAgent } from "../src/agent/runtime.mjs";
import { AGENT_HEARTBEAT_MS } from "../src/extensions/agents.mjs";
import { resolveConfiguration, startService } from "../src/main.mjs";
import { makeBuild } from "./support/builds.mjs";
import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { APP, freePort, openEvents, signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const exec = promisify(execFile);
const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "kiroshi-service.mjs");
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-agent-remediation-"));

const OWNER = { sub: "owner-subject", name: "Owner Example", email: "owner@example.invalid" };
const ALICE = { sub: "alice-subject", name: "Alice Example", email: "alice@example.invalid" };
const V1 = { "Kiroshi-Api-Version": "1.0" };
const ENV_A = "env-a";
const ENV_B = "env-b";
const SERVER_A = "http://127.0.0.1:4301";
const SERVER_B = "http://127.0.0.1:4302";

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
  build,
  port: requestedPort,
  options = {},
  agentOptions = {},
  localAgentOptions = {},
} = {}) {
  seq += 1;
  const port = requestedPort ?? (await freePort());
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  if (!provider.clients["kiroshi-personal"].redirectUris.includes(redirectUri)) {
    provider.clients["kiroshi-personal"].redirectUris.push(redirectUri);
  }
  const dir = state ?? join(scratch, `ctrl-${seq}`);
  const buildDir = build ?? makeBuild(join(scratch, `build-${seq}`), `build-${seq}`);
  const all = {
    state: dir,
    build: buildDir,
    origin: `http://127.0.0.1:${port}`,
    listen: `127.0.0.1:${port}`,
    "oidc-issuer": provider.issuer,
    "oidc-client-id": "kiroshi-personal",
    owners: JSON.stringify([OWNER.sub]),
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
  return { ...running, events, state: dir, build: buildDir, port, origin: all.origin, api };
}

async function as(controller, user) {
  provider.state.user = user;
  return (await signIn(controller, provider)).done.body;
}

function assertAllTranscriptsClean(controller) {
  const transcripts = controller.extensions.agents.transcripts();
  assert.ok(transcripts.length > 0, "expected at least one recorded Agent transcript");
  for (const trace of transcripts) {
    const violations = checkTranscript(trace.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] });
    assert.deepEqual(violations, [], `Transcript ${trace.connectionId} (${trace.agentId ?? "unassigned"}) had violations`);
  }
}

test("Finding 1: CLI rejects mismatched Agent-only --heartbeat-ms and Agent B keeps one continuous connection and subscription across Agent A lifecycle", async () => {
  // The CLI must not allow overriding heartbeat timing on the Agent side alone (which mismatches the
  // Controller's fixed 15s heartbeat and causes agent-controller-heartbeat-timeout disconnects).
  await assert.rejects(
    exec(process.execPath, [
      BIN,
      "agent",
      "--state",
      join(scratch, "hb-cli-state"),
      "--agent-controller",
      "http://127.0.0.1:3780",
      "--agent-server",
      SERVER_A,
      "--heartbeat-ms",
      "100",
    ]),
    (err) => err.code === 2,
    "kiroshi-service agent must reject --heartbeat-ms so peers cannot drift out of sync on the CLI",
  );

  // Both peers share the fixed protocol heartbeat interval on the CLI (`AGENT_HEARTBEAT_MS = 15s`),
  // and `resolveAgentConfiguration` does not expose an Agent-only override.
  assert.equal(AGENT_HEARTBEAT_MS, 15_000);
  const defaultCfg = resolveAgentConfiguration({ state: join(scratch, "hb-default-cfg"), "agent-controller": "http://127.0.0.1:3780", "agent-server": SERVER_A }, {});
  assert.equal("heartbeatMs" in defaultCfg, false);

  // With both peers sharing the same heartbeat interval (80ms in test), Agent B maintains one
  // continuous connection and one unbroken WSS thread subscription across Agent A's full lifecycle
  // (stop, restart, replace, and revoke while disconnected) over >6 heartbeat intervals.
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Server A" });
  fake.add(SERVER_B, ENV_B, { label: "Server B" });
  const controller = await startController({ fake, agentOptions: { heartbeatMs: 80 } });
  let agentA;
  let agentA2;
  let agentB;
  let aliceEvents;
  const agentBEvents = [];
  try {
    const owner = await as(controller, OWNER);
    const alice = await as(controller, ALICE);
    const codeA = (await controller.api("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Agent A" } })).body.code;
    const codeB = (await controller.api("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Agent B" } })).body.code;
    const dirA = join(scratch, "hb-agent-a");
    const dirB = join(scratch, "hb-agent-b");
    agentA = await startAgent(resolveAgentConfiguration({ state: dirA, "agent-controller": controller.origin, "agent-server": SERVER_A }, { KIROSHI_AGENT_ENROLL_CODE_VALUE: codeA }), {
      connector: fake.connector,
      heartbeatMs: 80,
      backoffBaseMs: 30,
      backoffMaxMs: 120,
    });
    agentB = await startAgent(resolveAgentConfiguration({ state: dirB, "agent-controller": controller.origin, "agent-server": SERVER_B }, { KIROSHI_AGENT_ENROLL_CODE_VALUE: codeB }), {
      connector: fake.connector,
      heartbeatMs: 80,
      backoffBaseMs: 30,
      backoffMaxMs: 120,
      log: (event, fields) => agentBEvents.push({ event, ...fields }),
    });
    const idA = agentA.enrollment().agentId;
    const idB = agentB.enrollment().agentId;

    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idA } } });
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idB } } });
    await waitFor(async () => {
      const agents = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents;
      const a = agents.find((entry) => entry.agentId === idA);
      const b = agents.find((entry) => entry.agentId === idB);
      return a?.connected && a?.reason !== "reconciling" && b?.connected && b?.reason !== "reconciling";
    }, { label: "Agents A and B reconciled" });

    assert.equal((await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } })).status, 201);
    assert.equal((await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_B), environmentId: ENV_B } })).status, 201);
    await waitFor(async () => {
      const agents = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents;
      return agents.find((a) => a.agentId === idA)?.ready && agents.find((a) => a.agentId === idB)?.ready;
    }, { label: "Agents A and B ready" });

    aliceEvents = await openEvents(controller);
    aliceEvents.send({ type: "hello", apiVersion: "1.0", session: alice.session });
    const welcomed = await aliceEvents.next((m) => m.type === "welcome");
    assert.equal(welcomed?.type, "welcome");
    aliceEvents.send({ type: "subscribe", subscriptionId: "sub-a", topic: "thread", environmentId: ENV_A });
    aliceEvents.send({ type: "subscribe", subscriptionId: "sub-b", topic: "thread", environmentId: ENV_B });
    await aliceEvents.next((m) => m.type === "subscribed" && m.subscriptionId === "sub-a");
    await aliceEvents.next((m) => m.type === "subscribed" && m.subscriptionId === "sub-b");

    // 1. Live event on B before Agent A stops.
    fake.emit(SERVER_B, { threadId: "t-b-1", kind: "updated", data: { step: "before-stop" } });
    const evB1 = await aliceEvents.next((m) => m.type === "event" && m.subscriptionId === "sub-b");
    assert.equal(evB1.seq, 1);

    // 2. Stop Agent A and hold across multiple heartbeat intervals while B keeps streaming.
    await agentA.stop();
    agentA = null;
    const endedA = await aliceEvents.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a");
    assert.equal(endedA.error.reason, "connection_lost");
    await new Promise((done) => setTimeout(done, 320));
    fake.emit(SERVER_B, { threadId: "t-b-2", kind: "updated", data: { step: "during-outage" } });
    const evB2 = await aliceEvents.next((m) => m.type === "event" && m.subscriptionId === "sub-b" && m.seq > 1);
    assert.equal(evB2.seq, 2);

    // 3. Restart Agent A -> recovers cleanly while B stays continuously connected.
    agentA = await startAgent(resolveAgentConfiguration({ state: dirA, "agent-controller": controller.origin, "agent-server": SERVER_A }, {}), {
      connector: fake.connector,
      heartbeatMs: 80,
      backoffBaseMs: 30,
      backoffMaxMs: 120,
    });
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA)?.ready, { label: "Agent A recovered" });

    // 4. Replace Agent A with A2 and revoke A2 while disconnected across further heartbeat ticks.
    await agentA.stop();
    agentA = null;
    const codeA2 = (await controller.api("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Agent A2" } })).body.code;
    agentA2 = await startAgent(resolveAgentConfiguration({ state: join(scratch, "hb-agent-a2"), "agent-controller": controller.origin, "agent-server": SERVER_A }, { KIROSHI_AGENT_ENROLL_CODE_VALUE: codeA2 }), {
      connector: fake.connector,
      heartbeatMs: 80,
      backoffBaseMs: 30,
      backoffMaxMs: 120,
    });
    const idA2 = agentA2.enrollment().agentId;
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idA2 } } });
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA2)?.connected, { label: "Agent A2 connected" });
    await agentA2.stop();
    agentA2 = null;
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.revoke", agentId: idA2 } } });

    await new Promise((done) => setTimeout(done, 320));
    fake.emit(SERVER_B, { threadId: "t-b-3", kind: "updated", data: { step: "after-replace-revoke" } });
    const evB3 = await aliceEvents.next((m) => m.type === "event" && m.subscriptionId === "sub-b" && m.seq > 2);
    assert.equal(evB3.seq, 3);

    // Verify Agent B never disconnected, never timed out, never re-authenticated, and sub-b never ended!
    assert.equal(controller.events.filter((e) => e.event === "agent-authenticated" && e.agentId === idB).length, 1, "one continuous Agent B authentication");
    assert.equal(controller.events.filter((e) => e.event === "agent-disconnected" && e.agentId === idB).length, 0, "zero Agent B Controller disconnects");
    assert.equal(controller.events.filter((e) => e.event === "agent-heartbeat-timeout" && e.agentId === idB).length, 0, "zero Controller heartbeat timeouts on Agent B");
    assert.equal(agentBEvents.filter((e) => e.event === "agent-controller-heartbeat-timeout").length, 0, "zero Agent B heartbeat timeouts");
    assert.equal(agentBEvents.filter((e) => e.event === "agent-reconciled").length, 1, "one continuous Agent B reconcile");
    assert.equal(aliceEvents.messages.filter((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-b").length, 0, "zero subscription_ended events on sub-b");
    assertAllTranscriptsClean(controller);
  } finally {
    aliceEvents?.socket?.close();
    await agentA?.stop();
    await agentA2?.stop();
    await agentB?.stop();
    await controller.stop();
  }
});

test("Finding 2: definitive stock session rejection learned during reconnect is retained across reconciliation and ends the pairing in order", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Server A" });
  const controller = await startController({ fake });
  const agentDir = join(scratch, "revoked-offline-agent");
  let agent;
  try {
    const owner = await as(controller, OWNER);
    const alice = await as(controller, ALICE);
    const code = (await controller.api("agents/enrollment-codes", { method: "POST", session: owner.session, body: {} })).body.code;
    agent = await startAgent(
      resolveAgentConfiguration({ state: agentDir, "agent-controller": controller.origin, "agent-server": SERVER_A }, { KIROSHI_AGENT_ENROLL_CODE_VALUE: code }),
      { connector: fake.connector, heartbeatMs: 120, backoffBaseMs: 30, backoffMaxMs: 120, retryBaseMs: 30, retryMaxMs: 120 },
    );
    const agentId = agent.enrollment().agentId;
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId } } });
    await waitFor(async () => {
      const a = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((entry) => entry.agentId === agentId);
      return a?.connected && a?.reason !== "reconciling";
    }, { label: "Agent reconciled" });

    const paired = await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    assert.equal(paired.status, 201);
    const sessionId = fake.sessions(SERVER_A)[0].sessionId;
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === agentId)?.ready, { label: "Agent ready before restart" });

    // Stop the Agent, revoke its stock session while it is offline, then restart it.
    await agent.stop();
    agent = null;
    fake.revoke(SERVER_A, sessionId);

    agent = await startAgent(
      resolveAgentConfiguration({ state: agentDir, "agent-controller": controller.origin, "agent-server": SERVER_A }, {}),
      { connector: fake.connector, heartbeatMs: 120, backoffBaseMs: 30, backoffMaxMs: 120, retryBaseMs: 30, retryMaxMs: 120 },
    );

    // After reconnect + reconcile, the preserved rejection must reach the Controller, trigger
    // end_pairing -> 4-step credential deletion -> pairing_ended, remove the pairing, record the
    // session as deleted, and return the Agent to server_unconfirmed.
    await waitFor(async () => {
      const pairings = (await controller.api("pairings", { session: alice.session })).body.pairings;
      const agentRec = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === agentId);
      const sessions = (await controller.api("v1/sessions", { session: owner.session, headers: V1 })).body.sessions;
      const rec = sessions.find((s) => s.sessionId === sessionId);
      return pairings.length === 0 && agentRec?.connected && !agentRec?.ready && agentRec?.reason === "server_unconfirmed" && rec?.state === "deleted";
    }, { timeoutMs: 5_000, label: "offline stock revocation delivered after reconcile and pairing ended in order" });

    assert.deepEqual(readdirSync(join(agentDir, "credentials")), [], "revoked credential file deleted from Agent store");
    assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "pairings.json"), "utf8")), {}, "revoked pairing record removed from Agent store");
    assertAllTranscriptsClean(controller);
  } finally {
    await agent?.stop();
    await controller.stop();
  }
});

test("Finding 3: reconciliation ends locally held pairings absent from Controller grants before reporting readiness", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Server A" });
  const controller = await startController({ fake });

  // Transparent WebSocket proxy that drops the connection when the Agent sends `paired` on the
  // first pairing attempt, so the Agent commits the credential locally while the Controller never
  // records the pairing (the lost-pairing-response race).
  let interceptedPaired = false;
  const proxyServer = createServer();
  const proxyWss = new WebSocketServer({ noServer: true });
  proxyServer.on("upgrade", (req, socket, head) => {
    proxyWss.handleUpgrade(req, socket, head, (clientWs) => {
      const upstreamWs = new WebSocket(`ws://127.0.0.1:${controller.port}/ws/agent`, {
        headers: { Host: new URL(controller.origin).host },
      });
      const queuedFromClient = [];
      upstreamWs.on("open", () => {
        for (const item of queuedFromClient.splice(0)) upstreamWs.send(item);
      });
      clientWs.on("message", (raw) => {
        const text = raw.toString("utf8");
        const parsed = JSON.parse(text);
        if (!interceptedPaired && parsed.type === "paired") {
          interceptedPaired = true;
          // Drop both sides before `paired` ever reaches the Controller!
          clientWs.terminate();
          upstreamWs.terminate();
          return;
        }
        if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(text);
        else queuedFromClient.push(text);
      });
      upstreamWs.on("message", (raw) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(raw.toString("utf8"));
      });
      clientWs.on("close", () => {
        if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) upstreamWs.close();
      });
      upstreamWs.on("close", () => {
        if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) clientWs.close();
      });
    });
  });
  await new Promise((done) => proxyServer.listen(0, "127.0.0.1", done));
  const proxyPort = proxyServer.address().port;

  const agentDir = join(scratch, "ungranted-pairing-agent");
  let agent;
  try {
    const owner = await as(controller, OWNER);
    const alice = await as(controller, ALICE);
    const code = (await controller.api("agents/enrollment-codes", { method: "POST", session: owner.session, body: {} })).body.code;
    agent = await startAgent(
      resolveAgentConfiguration({ state: agentDir, "agent-controller": controller.origin, "agent-server": SERVER_A }, { KIROSHI_AGENT_ENROLL_CODE_VALUE: code }),
      {
        connectUrl: `ws://127.0.0.1:${proxyPort}/ws/agent`,
        hostHeader: new URL(controller.origin).host,
        connector: fake.connector,
        heartbeatMs: 120,
        backoffBaseMs: 30,
        backoffMaxMs: 120,
        retryBaseMs: 30,
        retryMaxMs: 120,
      },
    );
    const agentId = agent.enrollment().agentId;
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId } } });
    await waitFor(async () => {
      const a = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((entry) => entry.agentId === agentId);
      return a?.connected && a?.reason !== "reconciling";
    }, { label: "Agent reconciled" });

    // Pair Alice; the proxy drops `paired` after the Agent commits the credential locally.
    const failedPair = await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    assert.equal(interceptedPaired, true, "proxy intercepted Agent's paired response");
    assert.equal(failedPair.status, 503, "Controller failed the pairing when the Agent disconnected");
    assert.deepEqual((await controller.api("pairings", { session: alice.session })).body.pairings, [], "Controller recorded no pairing");

    // Wait for Agent to reconnect and reconcile cleanly against Controller's empty grant list.
    await waitFor(
      () => controller.events.filter((e) => e.event === "agent-reconciled" && e.agentId === agentId).length >= 2,
      { timeoutMs: 5_000, label: "Agent reconnected and reconciled after lost paired response" },
    );

    const afterReconcile = (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === agentId);
    assert.equal(afterReconcile.connected, true);
    assert.equal(afterReconcile.ready, false, "Agent must NOT be ready with an ungranted local pairing");
    assert.equal(afterReconcile.reason, "server_unconfirmed");
    assert.deepEqual(readdirSync(join(agentDir, "credentials")), [], "ungranted credential file must be deleted on reconcile");
    assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "pairings.json"), "utf8")), {}, "ungranted pairing metadata must be removed on reconcile");
    assertAllTranscriptsClean(controller);
  } finally {
    await agent?.stop();
    await new Promise((done) => proxyWss.close(() => proxyServer.close(() => done())));
    await controller.stop();
  }
});

test("Finding 4: combined mode keeps serving signed frontend when local T3 Code server is down at initial enrollment and enrolls on recovery", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A, { label: "Combined Server A" });

  // Bootstrap Controller state and mint a single-use enrollment code while Server A is stopped.
  const sharedState = join(scratch, "combined-down-state");
  const sharedBuild = makeBuild(join(scratch, "combined-down-build"), "combined-down-build");
  const port = await freePort();
  const bootstrap = await startController({ fake, state: sharedState, build: sharedBuild, port });
  let enrollCode;
  try {
    const owner = await as(bootstrap, OWNER);
    enrollCode = (await bootstrap.api("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Combined Delayed" } })).body.code;
  } finally {
    await bootstrap.stop();
  }

  // Take the local T3 Code server down BEFORE starting combined mode with `--agent-enroll-code`.
  fake.stop(SERVER_A);

  let controller;
  let watch;
  try {
    const enrollFile = join(scratch, "combined-down-enroll.code");
    writeFileSync(enrollFile, `${enrollCode}\n`, { mode: 0o600 });
    controller = await startController({
      fake,
      state: sharedState,
      build: sharedBuild,
      port,
      options: { "agent-server": SERVER_A, "agent-enroll-code-file": enrollFile },
    });

    // Controller must still be up serving its signed frontend and watch stream while Server A is down.
    watch = await openWatch(controller.origin);
    assert.ok(watch, "Desktop watch stream opens normally while local T3 Code server is down");
    const index = await fetchAsset(controller.origin, "/index.html", watch.identity);
    assert.equal(index.status, 200, "signed frontend serves normally while local T3 Code server is down");

    const owner = await as(controller, OWNER);
    const alice = await as(controller, ALICE);
    assert.deepEqual((await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents, [], "not enrolled yet while local server is down");

    // Start the local T3 Code server -> local Agent retries enrollment automatically!
    fake.start(SERVER_A);
    const pending = await waitFor(
      async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.name === "Combined Delayed"),
      { timeoutMs: 5_000, label: "combined local Agent enrolled automatically once Server A started" },
    );
    assert.equal(pending.state, "pending");

    // Approve & pair -> combined local Agent reaches ready!
    await controller.api("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: pending.agentId } } });
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === pending.agentId)?.reason === "server_unconfirmed");
    const paired = await controller.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    assert.equal(paired.status, 201);
    await waitFor(async () => (await controller.api("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === pending.agentId)?.ready === true);
    assertAllTranscriptsClean(controller);
  } finally {
    await watch?.close();
    await controller?.stop();
  }
});
