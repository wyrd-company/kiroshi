import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { completeDeletion, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import {
  agentKeyFingerprint,
  generateChallenge,
  importRawPublicKey,
  loadEd25519Identity,
  localRuntime,
  signChallenge,
  verifyChallenge,
} from "../src/agent/crypto.mjs";
import { createAgentServerPolicy, createAgentServerSessions } from "../src/agent/server-sessions.mjs";
import { openAgentStore } from "../src/agent/store.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-agent-unit-"));

test("Ed25519 identity key, fingerprint, and mutual challenge signing match the Agent protocol", () => {
  const dir = scratch();
  try {
    const keyFile = join(dir, "identity", "key.pem");
    const first = loadEd25519Identity(keyFile);
    const second = loadEd25519Identity(keyFile);
    assert.equal(second.publicKey, first.publicKey);
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(statSync(first.file).mode & 0o777, 0o600);
    assert.match(first.fingerprint, /^SHA256:[A-Za-z0-9_-]{43}$/u);
    assert.equal(agentKeyFingerprint(first.publicKey), first.fingerprint);
    assert.ok(importRawPublicKey(first.publicKey));
    assert.equal(importRawPublicKey("not-a-valid-key"), null);

    const challenge = generateChallenge();
    const agentSig = signChallenge(first.key, "agent", challenge);
    const controllerSig = signChallenge(first.key, "controller", challenge);
    assert.equal(verifyChallenge(first.publicKey, "agent", challenge, agentSig), true);
    assert.equal(verifyChallenge(first.publicKey, "controller", challenge, controllerSig), true);
    assert.equal(verifyChallenge(first.publicKey, "controller", challenge, agentSig), false, "role separation is enforced");
    assert.equal(verifyChallenge(first.publicKey, "agent", `${challenge}x`, agentSig), false, "challenge tampering fails");

    const other = loadEd25519Identity(join(dir, "other.pem"));
    assert.equal(verifyChallenge(other.publicKey, "agent", challenge, agentSig), false, "another key fails verification");

    assert.equal(isApiValue("Runtime", localRuntime()), true);

    chmodSync(first.file, 0o644);
    assert.throws(() => loadEd25519Identity(keyFile), /readable by other accounts/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Agent server policy allows only the configured T3 Code server origin and blocks unsafe destinations", () => {
  const policy = createAgentServerPolicy("http://127.0.0.1:3773");
  assert.equal(policy.authorizeUrl("http://127.0.0.1:3773/api/auth/websocket-ticket").port, 3773);
  assert.throws(() => policy.authorizeUrl("http://127.0.0.1:3774/.well-known/t3/environment"), /not in this Controller's configured/u);
  assert.throws(() => createAgentServerPolicy("http://169.254.169.254:3773"), /unsafe address/u);
});

test("Agent server sessions confirm identity, delete mismatched sessions in order, survive single-session removal with a second pairing, and classify 401 revocations", async () => {
  const dir = scratch();
  const fake = createFakeServers();
  const SERVER = "http://127.0.0.1:4101";
  const ENV_A = "env-a";
  fake.add(SERVER, ENV_A, { label: "Server A" });
  try {
    const store = openAgentStore(join(dir, "agent-a"));
    const observations = [];
    const rejections = [];
    const events = [];
    const sessions = createAgentServerSessions({
      store,
      serverUrl: SERVER,
      approvedEnvironmentId: ENV_A,
      connector: fake.connector,
      retryBaseMs: 40,
      retryMaxMs: 120,
      onObservation: (obs) => observations.push(obs),
      onThreadEvent: (pairingId, event) => events.push({ pairingId, event }),
      onSessionRejected: (rejection) => rejections.push(rejection),
    });

    const desc = await sessions.readDescriptor();
    assert.deepEqual(desc, { environmentId: ENV_A, label: "Server A", platform: "linux" });
    assert.deepEqual(sessions.observation(), { state: "unconfirmed" });

    // Mismatched server identity during pairing deletes the new session in strict 4-step order.
    const wrong = await sessions.pair({
      pairingId: "pair-wrong",
      userId: "user-1",
      pairingToken: new URLSearchParams(new URL(fake.link(SERVER)).hash.slice(1)).get("token"),
      expectedEnvironmentId: "env-other",
    });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.reason, "identity_mismatch");
    assert.equal(wrong.expected, "env-other");
    assert.equal(wrong.observed, ENV_A);
    assert.equal(completeDeletion(wrong.deletion), true);
    assert.equal(readdirSync(join(store.dir, "credentials")).length, 0);
    assert.deepEqual(sessions.observation(), { state: "unconfirmed" });

    // First valid pairing confirms the server.
    const first = await sessions.pair({
      pairingId: "pair-1",
      userId: "user-1",
      pairingToken: new URLSearchParams(new URL(fake.link(SERVER)).hash.slice(1)).get("token"),
      expectedEnvironmentId: ENV_A,
    });
    assert.equal(first.ok, true);
    assert.equal(first.environmentId, ENV_A);
    assert.deepEqual(sessions.observation(), { state: "confirmed", environmentId: ENV_A });
    assert.equal(readdirSync(join(store.dir, "credentials")).length, 1);

    // Second pairing for another user: removing the first keeps the server confirmed via the second.
    const second = await sessions.pair({
      pairingId: "pair-2",
      userId: "user-2",
      pairingToken: new URLSearchParams(new URL(fake.link(SERVER)).hash.slice(1)).get("token"),
      expectedEnvironmentId: ENV_A,
    });
    assert.equal(second.ok, true);
    const ack1 = await sessions.endHeldPairing("pair-1");
    assert.equal(completeDeletion(ack1), true);
    assert.deepEqual(sessions.observation(), { state: "confirmed", environmentId: ENV_A });

    // Thread events flow through the remaining held pairing.
    fake.emit(SERVER, { threadId: "t-1", kind: "thread.updated", data: { ok: true } });
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(events.length, 1);
    assert.equal(events[0].pairingId, "pair-2");

    // Stopping the server reports unavailable without dropping the session; restarting confirms it again.
    fake.stop(SERVER);
    await new Promise((done) => setTimeout(done, 60));
    assert.deepEqual(sessions.observation(), { state: "unavailable" });
    assert.equal(rejections.length, 0, "disconnect is not a definitive session rejection");

    fake.start(SERVER);
    await new Promise((done) => setTimeout(done, 250));
    assert.deepEqual(sessions.observation(), { state: "confirmed", environmentId: ENV_A });

    // Server replacement reports changed.
    fake.replaceEnvironment(SERVER, "env-replaced");
    await sessions.probeNow();
    assert.deepEqual(sessions.observation(), { state: "changed", environmentId: "env-replaced" });
    fake.replaceEnvironment(SERVER, ENV_A);
    await sessions.probeNow();
    assert.deepEqual(sessions.observation(), { state: "confirmed", environmentId: ENV_A });

    // Revoking the stock session at the server triggers definitive session_rejected.
    fake.revoke(SERVER, second.sessionId);
    await sessions.probeNow();
    assert.equal(rejections.length, 1);
    assert.deepEqual(rejections[0], { pairingId: "pair-2", sessionId: second.sessionId, cause: "session_revoked" });

    // Ending the last pairing moves observation back to unconfirmed and deletes its credential.
    const ack2 = await sessions.endHeldPairing("pair-2");
    assert.equal(completeDeletion(ack2), true);
    assert.deepEqual(sessions.observation(), { state: "unconfirmed" });
    assert.equal(readdirSync(join(store.dir, "credentials")).length, 0);

    await sessions.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
