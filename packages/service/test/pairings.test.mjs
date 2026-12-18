import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { parsePairingLink } from "../src/extensions/pairings.mjs";
import { freePort, openEvents, signIn, startSignedIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-pairing-"));
const ALICE = { sub: "alice-subject", name: "Alice Example", email: "alice@example.invalid" };
const BOB = { sub: "bob-subject", name: "Bob Example", email: "bob@example.invalid" };
const ENV_A = "env-a";
const ENV_B = "env-b";
const SERVER_A = "http://10.0.0.11:3773";
const SERVER_B = "http://10.0.0.12:3773";
const V1 = { "Kiroshi-Api-Version": "1.0" };
let provider;
before(async () => {
  provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] } } });
});
after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function start({ fake, state, owners, pairingOrigins = [SERVER_A, SERVER_B] } = {}) {
  const port = await freePort();
  provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port}/oauth/callback`);
  return startSignedIn({
    scratch,
    provider,
    port,
    connector: fake.connector,
    options: {
      ...(state ? { state } : {}),
      ...(owners ? { owners: JSON.stringify(owners) } : {}),
      ...(pairingOrigins !== undefined ? { "pairing-origins": JSON.stringify(pairingOrigins) } : {}),
    },
  });
}
async function as(service, user) {
  provider.state.user = user;
  return (await signIn(service, provider)).done.body;
}

test("a pairing link is read as the stock CLI prints it, and anything else is refused", () => {
  assert.deepEqual(parsePairingLink("http://10.0.0.11:3773/pair#token=abc"), { serverUrl: "http://10.0.0.11:3773", token: "abc" });
  assert.deepEqual(parsePairingLink("https://t3.example.lan/base/pair#token=abc"), { serverUrl: "https://t3.example.lan/base", token: "abc" });
  for (const link of ["http://10.0.0.11:3773/pair", "http://10.0.0.11:3773/pair?token=abc", "ftp://10.0.0.11/pair#token=abc", "http://u:p@10.0.0.11/pair#token=abc", "not a link", 42]) {
    assert.throws(() => parsePairingLink(link), (error) => error.code === "invalid_input", String(link));
  }
});

test("two users pair separate environments; credentials stay private and every other account is refused", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  fake.add(SERVER_B, ENV_B);
  const service = await start({ fake });
  try {
    const alice = await as(service, ALICE);
    const bob = await as(service, BOB);
    assert.notEqual(alice.user.userId, bob.user.userId);

    const paired = await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    assert.equal(paired.status, 201, JSON.stringify(paired.body));
    assert.deepEqual([paired.body.environmentId, paired.body.holder, paired.body.serverUrl], [ENV_A, "controller", SERVER_A]);
    const alicesSession = fake.sessions(SERVER_A)[0];
    assert.equal(paired.body.sessionId, alicesSession.sessionId);
    assert.ok(alicesSession.proof, "the session is bound to a proof key");
    assert.equal((await service.api("pairings", { method: "POST", session: bob.session, body: { link: fake.link(SERVER_B), environmentId: ENV_B } })).status, 201);
    assert.equal((await service.api("pairings", { method: "POST", session: bob.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } })).status, 201, "two users can pair the same server");
    assert.equal(fake.sessions(SERVER_A).length, 2, "each pairing is its own stock session");
    assert.notEqual(fake.sessions(SERVER_A)[0].proof, fake.sessions(SERVER_A)[1].proof, "each pairing has its own proof key");

    // Private state: one 600 file per pairing in a 700 folder, records without any credential.
    const store = join(service.state, "controller");
    const files = readdirSync(join(store, "credentials"));
    assert.equal(files.length, 3);
    assert.equal(statSync(join(store, "credentials")).mode & 0o777, 0o700);
    for (const file of files) assert.equal(statSync(join(store, "credentials", file)).mode & 0o777, 0o600);
    const records = readFileSync(join(store, "pairings.json"), "utf8");
    for (const file of files) {
      const held = JSON.parse(readFileSync(join(store, "credentials", file), "utf8"));
      assert.ok(held.accessToken && held.dpopKey?.d, "the private file holds the token and its proof key");
      assert.ok(!records.includes(held.accessToken) && !records.includes(held.dpopKey.d), "the records hold neither");
    }

    // Each user sees and reaches only their own pairings.
    const alicesList = await service.api("pairings", { session: alice.session });
    assert.deepEqual(alicesList.body.pairings.map((pairing) => pairing.environmentId), [ENV_A]);
    assert.deepEqual((await service.api("pairings", { session: bob.session })).body.pairings.map((pairing) => pairing.environmentId).sort(), [ENV_A, ENV_B]);
    const crossStatus = await service.api(`pairings/${ENV_B}`, { session: alice.session });
    assert.deepEqual([crossStatus.status, crossStatus.body.error.code, crossStatus.body.error.reason], [403, "denied", "no_pairing"], "Alice cannot use Bob's pairing");
    const crossEnd = await service.api(`pairings/${ENV_B}`, { method: "DELETE", session: alice.session });
    assert.deepEqual([crossEnd.status, crossEnd.body.error.reason], [403, "no_pairing"], "Alice cannot end Bob's pairing");
    assert.equal(fake.open(SERVER_B), 1, "Bob's connection is untouched");

    assert.deepEqual([(await service.api(`pairings/${ENV_A}`, { session: alice.session })).body.state], ["confirmed"]);
    assert.equal((await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } })).body.error.code, "already_paired");

    // Thread events reach only the user whose pairing observed them.
    const alicesEvents = await openEvents(service);
    alicesEvents.send({ type: "hello", apiVersion: "1.0", session: alice.session });
    await alicesEvents.next((message) => message.type === "welcome");
    alicesEvents.send({ type: "subscribe", subscriptionId: "own", topic: "thread", environmentId: ENV_A });
    alicesEvents.send({ type: "subscribe", subscriptionId: "other", topic: "thread", environmentId: ENV_B });
    alicesEvents.send({ type: "subscribe", subscriptionId: "plugins", topic: "availability" });
    assert.ok(await alicesEvents.next((message) => message.type === "subscribed" && message.subscriptionId === "own"));
    assert.ok(await alicesEvents.next((message) => message.type === "subscribed" && message.subscriptionId === "plugins"));
    const refused = await alicesEvents.next((message) => message.type === "subscription_ended" && message.subscriptionId === "other");
    assert.deepEqual([refused.error.code, refused.error.reason], ["denied", "no_pairing"]);
    fake.emit(SERVER_B, { threadId: "thread-b", kind: "thread.updated", data: { kind: "thread.updated", thread: { id: "thread-b" } } });
    fake.emit(SERVER_A, { threadId: "thread-a", kind: "thread.updated", data: { kind: "thread.updated", thread: { id: "thread-a" } } });
    const event = await alicesEvents.next((message) => message.type === "event");
    assert.deepEqual(event, { type: "event", subscriptionId: "own", seq: 1, event: { topic: "thread", environmentId: ENV_A, threadId: "thread-a", kind: "thread.updated", data: { kind: "thread.updated", thread: { id: "thread-a" } } } });
    assert.equal(alicesEvents.messages.filter((message) => message.type === "event").length, 1, "Bob's server's event never reached Alice");
    alicesEvents.socket.close();
  } finally {
    await service.stop();
  }
});

test("a server that is not the named environment is refused before or after the exchange, and its session ends", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  fake.add(SERVER_B, ENV_B, { descriptorEnvironmentId: ENV_A });
  const service = await start({ fake });
  try {
    const alice = await as(service, ALICE);
    const link = fake.link(SERVER_A);
    const wrong = await service.api("pairings", { method: "POST", session: alice.session, body: { link, environmentId: ENV_B } });
    assert.deepEqual([wrong.status, wrong.body.error.code, wrong.body.error.expected, wrong.body.error.reported], [409, "identity_mismatch", ENV_B, ENV_A]);
    assert.equal(fake.sessions(SERVER_A).length, 0, "the descriptor check refused before any exchange");
    assert.equal((await service.api("pairings", { method: "POST", session: alice.session, body: { link, environmentId: ENV_A } })).status, 201, "the unspent link still pairs the right environment");

    // A server whose public descriptor claims env-a, but whose authenticated connection is env-b.
    const spoofed = await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_B), environmentId: ENV_A } });
    assert.equal(spoofed.body.error.code, "already_paired");
    const bob = await as(service, BOB);
    const caught = await service.api("pairings", { method: "POST", session: bob.session, body: { link: fake.link(SERVER_B), environmentId: ENV_A } });
    assert.deepEqual([caught.status, caught.body.error.code, caught.body.error.expected, caught.body.error.reported], [409, "identity_mismatch", ENV_A, ENV_B]);
    assert.equal(caught.body.error.session.state, "deleted", "the new session was ended in order and recorded");
    assert.equal(fake.open(SERVER_B), 0, "its connection closed");
    assert.deepEqual((await service.api("pairings", { session: bob.session })).body.pairings, []);
    const recorded = await service.api("v1/sessions", { session: bob.session, headers: V1 });
    assert.deepEqual(recorded.body.sessions.map((session) => [session.environmentId, session.sessionId, session.state]), [[ENV_B, fake.sessions(SERVER_B)[0].sessionId, "deleted"]]);
    assert.equal(readdirSync(join(service.state, "controller", "credentials")).length, 1, "only Alice's credential remains");

    const replay = await service.api("pairings", { method: "POST", session: bob.session, body: { link, environmentId: ENV_A } });
    assert.deepEqual([replay.status, replay.body.error.code], [409, "exchange_rejected"], "a pairing link works once");
  } finally {
    await service.stop();
  }
});

test("an unreachable server leaves the pairing held; a revoked session ends it; removal ends it in order", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  fake.add(SERVER_B, ENV_B);
  const service = await start({ fake, owners: [BOB.sub] });
  try {
    const alice = await as(service, ALICE);
    const bob = await as(service, BOB);
    await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_B), environmentId: ENV_B } });

    fake.stop(SERVER_A);
    const down = await service.api(`pairings/${ENV_A}`, { session: alice.session });
    assert.deepEqual([down.status, down.body.state, down.body.reason], [200, "unavailable", "server_unavailable"]);
    const subscription = await openEvents(service);
    subscription.send({ type: "hello", apiVersion: "1.0", session: alice.session });
    subscription.send({ type: "subscribe", subscriptionId: "down", topic: "thread", environmentId: ENV_A });
    const unavailable = await subscription.next((message) => message.type === "subscription_ended");
    assert.deepEqual([unavailable.error.code, unavailable.error.reason], ["unavailable", "server_unavailable"]);
    subscription.socket.close();
    fake.start(SERVER_A);
    assert.equal((await service.api(`pairings/${ENV_A}`, { session: alice.session })).body.state, "confirmed", "the held session works once the server returns");

    const sessionId = fake.sessions(SERVER_A)[0].sessionId;
    fake.revoke(SERVER_A, sessionId);
    const rejected = await service.api(`pairings/${ENV_A}`, { session: alice.session });
    assert.deepEqual([rejected.body.state, rejected.body.reason, rejected.body.cause, rejected.body.session.state], ["ended", "session_rejected", "session_revoked", "deleted"]);
    assert.equal((await service.api(`pairings/${ENV_A}`, { session: alice.session })).body.error.reason, "no_pairing");

    const removed = await service.api(`pairings/${ENV_B}`, { method: "DELETE", session: alice.session });
    assert.deepEqual([removed.status, removed.body.session.state, removed.body.session.environmentId], [200, "deleted", ENV_B]);
    assert.equal(fake.open(SERVER_B), 0, "its connection closed before the credential was deleted");
    assert.deepEqual(readdirSync(join(service.state, "controller", "credentials")), []);

    // The recorded sessions, as the service contract gives them.
    assert.equal((await service.api("v1/sessions", { session: alice.session })).body.error.code, "unsupported_version");
    const mine = await service.api("v1/sessions", { session: alice.session, headers: V1 });
    assert.deepEqual(mine.body.sessions.map((session) => session.environmentId).sort(), [ENV_A, ENV_B]);
    assert.deepEqual(Object.keys(mine.body.sessions[0]).sort(), ["environmentId", "sessionId", "state", "tokenExpiry", "userId"]);
    const owner = await service.api("v1/sessions", { session: bob.session, headers: V1 });
    assert.equal(owner.body.sessions.length, 2, "a service owner sees every recorded session");

    const outsider = await as(service, { sub: "carol-subject", name: "Carol" });
    const notYours = await service.api("v1/sessions/mark-revoked", { method: "POST", session: outsider.session, headers: V1, body: { environmentId: ENV_B, sessionId: removed.body.session.sessionId } });
    assert.deepEqual([notYours.status, notYours.body.error.code, notYours.body.error.reason], [403, "denied", "not_owner"]);
    const unknown = await service.api("v1/sessions/mark-revoked", { method: "POST", session: alice.session, headers: V1, body: { environmentId: ENV_B, sessionId: "session-unknown" } });
    assert.deepEqual([unknown.status, unknown.body.error.reason], [409, "unknown_session"]);
    const marked = await service.api("v1/sessions/mark-revoked", { method: "POST", session: alice.session, headers: V1, body: { environmentId: ENV_B, sessionId: removed.body.session.sessionId } });
    assert.deepEqual([marked.status, marked.body.state], [200, "marked_revoked"]);
    assert.deepEqual((await service.api("v1/sessions", { session: alice.session, headers: V1 })).body.sessions.map((session) => session.environmentId), [ENV_A]);
  } finally {
    await service.stop();
  }
});

test("pairings and recorded sessions survive a restart, and signing out leaves them in place", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  const state = join(scratch, "restart-state");
  let service = await start({ fake, state });
  const alice = await as(service, ALICE);
  await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
  await service.stop();
  assert.equal(fake.open(SERVER_A), 0, "stopping the service closes its connections");
  assert.equal(fake.sessions(SERVER_A).filter((session) => !session.revoked).length, 1, "and ends no session");

  service = await start({ fake, state });
  try {
    assert.equal((await service.api(`pairings/${ENV_A}`, { session: alice.session })).body.state, "confirmed", "the session and pairing survive a restart");
    await service.api("auth/sign-out", { method: "POST", session: alice.session });
    const again = await as(service, ALICE);
    assert.equal(again.user.userId, alice.user.userId, "the same subject is the same account");
    assert.equal((await service.api(`pairings/${ENV_A}`, { session: again.session })).body.state, "confirmed", "signing out ends the Kiroshi session, not the pairing");
    assert.ok(existsSync(join(state, "controller", "credentials")));
  } finally {
    await service.stop();
  }
});

test("two pairing requests for the same environment at once pair it once", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  const service = await start({ fake });
  try {
    const alice = await as(service, ALICE);
    const both = await Promise.all([fake.link(SERVER_A), fake.link(SERVER_A)].map((link) => service.api("pairings", { method: "POST", session: alice.session, body: { link, environmentId: ENV_A } })));
    assert.deepEqual(both.map((answer) => answer.status).sort(), [201, 409]);
    assert.equal(both.find((answer) => answer.status === 409).body.error.code, "already_paired");
    assert.equal(fake.sessions(SERVER_A).length, 1, "only one link was exchanged");
    assert.equal((await service.api("pairings", { session: alice.session })).body.pairings.length, 1);
  } finally {
    await service.stop();
  }
});

test("owner grants are scoped to the configured issuer and subject across restarts and provider changes", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  const state = join(scratch, "owner-issuer-state");
  const secondProvider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] } } });
  try {
    // 1. First run under provider A: Alice pairs and ends a session; Bob signs in with subject BOB.sub.
    const first = await start({ fake, state, owners: [BOB.sub] });
    let alice;
    let oldBob;
    let endedSession;
    try {
      alice = await as(first, ALICE);
      oldBob = await as(first, BOB);
      assert.equal(oldBob.user.owner, true, "matching configured issuer and subject grants owner");
      await first.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
      endedSession = (await first.api(`pairings/${ENV_A}`, { method: "DELETE", session: alice.session })).body.session;
      assert.equal((await first.api("v1/sessions", { session: oldBob.session, headers: V1 })).body.sessions.length, 1);
    } finally {
      await first.stop();
    }

    // 2. Restart with the same Controller state but a DIFFERENT OIDC issuer that happens to share BOB.sub in --owners.
    const port = await freePort();
    secondProvider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port}/oauth/callback`);
    const second = await startSignedIn({
      scratch,
      provider: secondProvider,
      port,
      connector: fake.connector,
      options: { state, owners: JSON.stringify([BOB.sub]), "pairing-origins": JSON.stringify([SERVER_A]) },
    });
    try {
      // Old-issuer persisted session still authenticates, but MUST NOT receive owner privileges under the new issuer.
      const oldSessionInfo = await second.api("auth/session", { session: oldBob.session });
      assert.equal(oldSessionInfo.status, 200);
      assert.equal(oldSessionInfo.body.user.owner, false, "persisted session from old issuer must not be owner");
      assert.equal(second.extensions.accounts.isOwner(oldSessionInfo.body.user), false);
      const oldVisible = await second.api("v1/sessions", { session: oldBob.session, headers: V1 });
      assert.deepEqual(oldVisible.body.sessions, [], "old-issuer non-owner cannot list another user's ended sessions");
      const oldMark = await second.api("v1/sessions/mark-revoked", {
        method: "POST",
        session: oldBob.session,
        headers: V1,
        body: { environmentId: ENV_A, sessionId: endedSession.sessionId },
      });
      assert.deepEqual([oldMark.status, oldMark.body.error.code, oldMark.body.error.reason], [403, "denied", "not_owner"]);

      // A user signing in from the NEW configured issuer with BOB.sub DOES get owner access.
      secondProvider.state.user = BOB;
      const newBob = (await signIn(second, secondProvider)).done.body;
      assert.equal(newBob.user.owner, true, "new-issuer account with matching subject is owner");
      assert.notEqual(newBob.user.userId, oldBob.user.userId, "distinct issuers remain distinct accounts");
      const newVisible = await second.api("v1/sessions", { session: newBob.session, headers: V1 });
      assert.equal(newVisible.body.sessions.length, 1);
      const newMark = await second.api("v1/sessions/mark-revoked", {
        method: "POST",
        session: newBob.session,
        headers: V1,
        body: { environmentId: ENV_A, sessionId: endedSession.sessionId },
      });
      assert.deepEqual([newMark.status, newMark.body.state], [200, "marked_revoked"]);
    } finally {
      await second.stop();
    }
  } finally {
    await secondProvider.close();
  }
});

test("paired server loss ends affected active subscriptions with server_lost, requires fresh environment confirmation on resubscription, and keeps unrelated work live", async () => {
  const fake = createFakeServers();
  fake.add(SERVER_A, ENV_A);
  fake.add(SERVER_B, ENV_B);
  const service = await start({ fake });
  try {
    const alice = await as(service, ALICE);
    await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_A), environmentId: ENV_A } });
    await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER_B), environmentId: ENV_B } });

    const events = await openEvents(service);
    events.send({ type: "hello", apiVersion: "1.0", session: alice.session });
    assert.ok(await events.next((m) => m.type === "welcome"));
    events.send({ type: "subscribe", subscriptionId: "sub-a1", topic: "thread", environmentId: ENV_A });
    events.send({ type: "subscribe", subscriptionId: "sub-a2", topic: "thread", environmentId: ENV_A });
    events.send({ type: "subscribe", subscriptionId: "sub-b", topic: "thread", environmentId: ENV_B });
    events.send({ type: "subscribe", subscriptionId: "sub-avail", topic: "availability" });
    for (const id of ["sub-a1", "sub-a2", "sub-b", "sub-avail"]) {
      assert.ok(await events.next((m) => m.type === "subscribed" && m.subscriptionId === id));
    }

    // Stop SERVER_A: both ENV_A subscriptions end with interrupted/server_lost; ENV_B & WS stay live.
    fake.stop(SERVER_A);
    const endedA1 = await events.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a1", 2000);
    const endedA2 = await events.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a2", 2000);
    assert.deepEqual([endedA1?.error?.code, endedA1?.error?.reason, endedA1?.error?.target?.kind], ["interrupted", "server_lost", "controller"]);
    assert.deepEqual([endedA2?.error?.code, endedA2?.error?.reason, endedA2?.error?.target?.kind], ["interrupted", "server_lost", "controller"]);

    // Unrelated subscription on SERVER_B still receives live events on the same WebSocket.
    fake.emit(SERVER_B, { threadId: "thread-b1", kind: "thread.updated", data: { threadId: "thread-b1" } });
    const eventB = await events.next((m) => m.type === "event" && m.subscriptionId === "sub-b", 2000);
    assert.equal(eventB?.event?.threadId, "thread-b1");
    assert.equal(events.messages.some((m) => m.type === "subscription_ended" && (m.subscriptionId === "sub-b" || m.subscriptionId === "sub-avail")), false);

    // Resubscribing while SERVER_A is down reports server_unavailable.
    events.send({ type: "subscribe", subscriptionId: "sub-a-down", topic: "thread", environmentId: ENV_A });
    const downResub = await events.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a-down", 2000);
    assert.deepEqual([downResub?.error?.code, downResub?.error?.reason], ["unavailable", "server_unavailable"]);

    // If another environment answers at SERVER_A's address, resubscription fails authenticated confirmation with server_changed.
    fake.replaceEnvironment(SERVER_A, "env-impostor");
    fake.start(SERVER_A);
    events.send({ type: "subscribe", subscriptionId: "sub-a-changed", topic: "thread", environmentId: ENV_A });
    const changedResub = await events.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a-changed", 2000);
    assert.deepEqual([changedResub?.error?.code, changedResub?.error?.reason], ["unavailable", "server_changed"]);

    // Once the real ENV_A returns, fresh resubscription confirms and streams live events again.
    fake.replaceEnvironment(SERVER_A, ENV_A);
    events.send({ type: "subscribe", subscriptionId: "sub-a-back", topic: "thread", environmentId: ENV_A });
    assert.ok(await events.next((m) => m.type === "subscribed" && m.subscriptionId === "sub-a-back", 2000));
    fake.emit(SERVER_A, { threadId: "thread-a2", kind: "thread.updated", data: { threadId: "thread-a2" } });
    const eventA = await events.next((m) => m.type === "event" && m.subscriptionId === "sub-a-back", 2000);
    assert.equal(eventA?.event?.threadId, "thread-a2");

    // Removing the pairing ends its active subscription with access_revoked (distinct from server_lost).
    const removed = await service.api(`pairings/${ENV_A}`, { method: "DELETE", session: alice.session });
    assert.equal(removed.status, 200);
    const revokedSub = await events.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a-back", 2000);
    assert.deepEqual([revokedSub?.error?.code, revokedSub?.error?.reason], ["interrupted", "access_revoked"]);

    events.socket.close();
  } finally {
    await service.stop();
  }
});
