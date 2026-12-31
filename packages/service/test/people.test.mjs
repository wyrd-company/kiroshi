// The people a service owner sees and signs out: who has an account, when each was last seen, and what
// ends when a person is signed out everywhere.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { API_VERSION_HEADER, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createAccounts } from "../src/extensions/accounts.mjs";
import { openEvents, signIn } from "./support/extensions.mjs";
import { applyOwnerChange, CONTRACT_HEADERS, installLocalPlugin, setPersonalPluginEnabled, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const MINUTE = 60_000;
const MONTH = 30 * 24 * 60 * MINUTE;
const ANA = { sub: "owner-1", name: "Ana", email: "ana@example.com" };
const ALICE = { sub: "alice-subject", name: "Alice Example", email: "alice@example.invalid" };
const valid = (definition, body) => assert.ok(isApiValue(definition, body), `${JSON.stringify(body)} is not a ${definition}`);

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-people-"));
let provider;
before(async () => {
  provider = await startOidcProvider();
});
after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

test("a service owner signs a person out everywhere at once, running work and jobs included, and nobody else", async () => {
  const waiting = [];
  const controller = await startController({
    scratch,
    provider,
    owners: ["owner-1"],
    extraOptions: { "pairing-origins": JSON.stringify(["https://tracker.example"]) },
    connectionExecutor: ({ signal }) => new Promise((resolve, reject) => {
      waiting.push(resolve);
      signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    }),
  });
  const outside = (path, options) => controller.api(path, { ...options, headers: CONTRACT_HEADERS });
  const sessionOf = async (user) => (provider.setUser(user), (await signIn(controller, provider)).done.body);
  try {
    const owner = await sessionOf(ANA);
    const [first, second] = [await sessionOf(ALICE), await sessionOf(ALICE)];

    const plugin = writePluginPackage(join(scratch, "pkg-waits"), {
      name: "@example/waits",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.waits",
        hostApi: "^1.0.0",
        access: { required: ["connection.call:issues"], optional: [] },
        backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.0", operations: [{ name: "example.waits/v1/wait", input: { type: "object" }, result: { type: "object" }, access: ["connection.call:issues"], thread: "none" }] },
      },
    }, { "backend.mjs": `export const invoke = () => [1, { operation: "connection.call", input: { connection: "issues", action: "wait", payload: {} } }];\nexport const resume = () => [0, { finished: true }];\n` });
    await installLocalPlugin(controller, owner.session, plugin);
    await applyOwnerChange(controller, owner.session, { kind: "policy.put", policy: "team", plugins: ["example.waits"] });
    await applyOwnerChange(controller, owner.session, { kind: "binding.create", policy: "team", selector: { kind: "controller" } });
    await controller.api("connections", { method: "POST", session: owner.session, body: { name: "issues", url: "https://tracker.example/rpc", allowedActions: ["wait"], bearerToken: "synthetic" } });
    for (const { session } of [owner, first]) {
      await setPersonalPluginEnabled(controller, session, { "example.waits": true });
    }

    const work = { operation: "example.waits/v1/wait", target: { kind: "controller" }, input: {} };
    const aliceId = first.user.userId;
    const calls = [first, owner].map(({ session }, index) => controller.v1("calls", { method: "POST", session, body: { callId: `waits-${index}`, ...work } }));
    const job = controller.extensions.dispatcher.invokeJob({ userId: aliceId, ...work });
    await waitFor(() => waiting.length === 3, { label: "both calls and the job to wait" });
    const socket = await openEvents(controller);
    socket.send({ type: "hello", apiVersion: "1.1", session: second.session });
    await socket.next((message) => message.type === "welcome");
    const accounts = controller.extensions.accounts;

    // Only an owner reads the people and signs them out.
    const denied = await outside(`people/${owner.user.userId}/sign-out`, { method: "POST", session: first.session, body: {} });
    assert.deepEqual([denied.status, denied.body.error.reason], [403, "not_owner"]);
    assert.equal((await outside("people", { session: first.session })).body.error.reason, "not_owner");
    assert.equal((await controller.api("people", { session: owner.session, headers: { [API_VERSION_HEADER]: "1.1" } })).body.error.code, "unsupported_version");
    const unknown = await outside("people/user-unknown/sign-out", { method: "POST", session: owner.session, body: {} });
    assert.deepEqual([unknown.status, unknown.body.error.reason], [409, "unknown_user"]);

    const before = await outside("people", { session: owner.session });
    valid("PersonList", before.body);
    assert.deepEqual(before.body.people.map(({ user, signedIn }) => [user.name, user.owner, signedIn]), [["Ana", true, true], ["Alice Example", false, true]]);
    assert.ok(before.body.people.every(({ lastSeenAt }) => Math.abs(Date.now() - Date.parse(lastSeenAt)) < MINUTE));

    const ended = await outside(`people/${aliceId}/sign-out`, { method: "POST", session: owner.session, body: {} });
    valid("SignedOutPerson", ended.body);
    assert.deepEqual([ended.status, ended.body], [200, { userId: aliceId, ended: 2 }]);
    const [hers] = await Promise.all([calls[0], socket.closed]);
    assert.deepEqual([hers.status, hers.body.error.code, hers.body.error.reason], [502, "interrupted", "access_revoked"]);
    const jobEnd = await job;
    assert.deepEqual([jobEnd.outcome, jobEnd.error.code, jobEnd.error.reason], ["error", "interrupted", "access_revoked"], "a background job stops too, though it runs without a session");
    assert.equal(socket.messages.at(-1).error.reason, "revoked");
    for (const token of [first.session, second.session]) assert.equal(accounts.verify(token).reason, "revoked");

    for (const finish of waiting) finish({ ok: true });
    assert.deepEqual((await calls[1]).body.result, { finished: true }, "another person's work goes on");
    const later = await outside("people", { session: owner.session });
    assert.deepEqual(later.body.people.map(({ signedIn }) => signedIn), [true, false]);
  } finally {
    await controller.stop();
  }
});

/** Sends a request whose body stays open, so the service is reading it, until `finish` sends the rest. */
async function hold(service, path, { session, headers = {} }) {
  let body;
  const stream = new ReadableStream({ start: (controller) => (body = controller) });
  const send = (text) => body.enqueue(new TextEncoder().encode(text));
  const answer = fetch(`${service.origin}/api/${path}`, { method: "POST", duplex: "half", headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/json", ...headers }, body: stream });
  send("{");
  await new Promise((done) => setTimeout(done, 100));
  return async (rest) => {
    send(rest);
    body.close();
    const response = await answer;
    return { status: response.status, body: await response.json() };
  };
}

test("an owner whose own session ends while their request arrives signs nobody out", async () => {
  const service = await startController({ scratch, provider, owners: ["owner-1"] });
  try {
    provider.setUser(ALICE);
    const alice = (await signIn(service, provider)).done.body;
    provider.setUser(ANA);
    const owner = (await signIn(service, provider)).done.body;
    const finish = await hold(service, `people/${alice.user.userId}/sign-out`, { session: owner.session, headers: CONTRACT_HEADERS });
    await service.api("auth/sign-out", { method: "POST", session: owner.session });
    const answer = await finish("}");
    assert.deepEqual([answer.status, answer.body.error?.reason], [401, "revoked"]);
    assert.equal((await service.api("auth/session", { session: alice.session })).status, 200, "the other person stays signed in");
  } finally {
    await service.stop();
  }
});

test("signing a person out also ends the sign-ins that were verified and not finished, and nobody else's", async () => {
  const service = await startController({ scratch, provider, owners: ["owner-1"] });
  const current = (path, body) => service.api(path, { method: "POST", body, headers: CONTRACT_HEADERS });
  /** Signs `user` in at the provider and stops before the client finishes. Returns how it would. */
  const verified = async (user, client) => {
    provider.setUser(user);
    const { attemptId, secret, authorizationUrl } = (await current("auth/sign-in", { client })).body;
    const landed = await fetch(await provider.authorize(authorizationUrl), { redirect: "manual" });
    const returnValue = /(?:#|kiroshi-signin:)[\w-]+\.([\w-]{43})/u.exec(landed.headers.get("location") ?? (await landed.text()))[1];
    return () => current(`auth/sign-in/${attemptId}`, { secret, returnValue });
  };
  try {
    provider.setUser(ANA);
    const owner = (await signIn(service, provider)).done.body;
    provider.setUser(ALICE);
    const alice = (await signIn(service, provider)).done.body;
    const hers = [await verified(ALICE, "desktop"), await verified(ALICE, "page")];
    const anas = await verified(ANA, "page");

    const ended = await service.api(`people/${alice.user.userId}/sign-out`, { method: "POST", session: owner.session, body: {}, headers: CONTRACT_HEADERS });
    assert.deepEqual([ended.status, ended.body.ended], [200, 1]);
    for (const finish of hers) {
      const answer = await finish();
      assert.deepEqual([answer.status, answer.body.error?.reason], [401, "invalid"]);
    }
    assert.equal((await anas()).body.status, "signed_in", "another person's sign-in goes on");
    assert.equal((await (await verified(ALICE, "page"))()).body.status, "signed_in", "a new sign-in works as before");
  } finally {
    await service.stop();
  }
});

test("when a person was last seen is kept to the minute and survives a restart", () => {
  let now = Date.parse("2026-12-27T12:00:00Z");
  const options = { dir: mkdtempSync(join(scratch, "seen-")), issuer: "https://id.example.com", ttlMs: MONTH, clock: () => now };
  const accounts = createAccounts(options);
  const { token } = accounts.signIn({ issuer: "https://id.example.com", subject: "ana", name: "Ana" });
  assert.equal(accounts.people()[0].lastSeenAt, undefined, "nothing was asked with the session yet");
  accounts.verify(token);
  now += MINUTE - 1;
  accounts.verify(token);
  assert.equal(accounts.people()[0].lastSeenAt, "2026-12-27T12:00:00.000Z");
  now += 1;
  accounts.verify(token);
  assert.equal(createAccounts(options).people()[0].lastSeenAt, "2026-12-27T12:01:00.000Z");
});

test("an account's verified email is that of its latest sign-in at this provider, and says who one person is", () => {
  let now = Date.parse("2026-12-27T12:00:00Z");
  const issuer = "https://id.example.com";
  const dir = mkdtempSync(join(scratch, "verified-"));
  const before = { userId: "user-before", issuer, subject: "before", email: "before@example.com", createdAt: "2026-12-01T00:00:00Z" };
  writeFileSync(join(dir, "users.json"), JSON.stringify({ [before.userId]: before }), { mode: 0o600 });
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ before: { userId: before.userId, createdAt: now, expiresAt: now + MONTH } }), { mode: 0o600 });
  const accounts = createAccounts({ dir, issuer, ttlMs: MONTH, clock: () => now });
  const emailAfter = (subject, verifiedEmail, more = {}) => accounts.verifiedEmail(accounts.signIn({ issuer, subject, email: verifiedEmail, verifiedEmail, ...more }).user.userId);

  assert.equal(accounts.isUserSessionActive("before"), true);
  assert.equal(accounts.verifiedEmail(before.userId), null, "nobody knows whether this one was verified");
  assert.equal(emailAfter("before", "before@example.com"), "before@example.com");
  assert.equal(accounts.verifiedEmail("nobody"), null);

  // Changed, not verified any more, and removed. What people see may stay.
  assert.equal(emailAfter("ana", "ana@example.com"), "ana@example.com");
  assert.equal(emailAfter("ana", "ana@new.example"), "ana@new.example");
  assert.equal(emailAfter("ana", null, { email: "ben@example.com" }), null);
  assert.equal(emailAfter("ana", "ana@example.com"), "ana@example.com");
  assert.equal(emailAfter("ana", null, { email: null }), null);
  assert.equal(accounts.people().find(({ user }) => user.subject === "ana").user.email, "ana@example.com");

  // Another person with the same address, for as long as their sign-in counts.
  emailAfter("ana", "ana@example.com");
  const [ana] = accounts.people().filter(({ user }) => user.subject === "ana").map(({ user }) => user.userId);
  assert.equal(emailAfter("twin", "ANA@example.com"), null);
  assert.equal(accounts.verifiedEmail(ana), null);

  // A person's jobs go on without a sign-in, and the provider may have given the address to somebody else.
  now += MONTH + 1;
  assert.equal(accounts.verifiedEmail(ana), null);
  const windows = [1, 2].map(() => accounts.verify(accounts.signIn({ issuer, subject: "ana", email: "ana@example.com", verifiedEmail: "ana@example.com" }).token).key);
  const left = windows.map((key) => [accounts.signOut(key), accounts.verifiedEmail(ana)]);
  assert.deepEqual(left, [[true, "ana@example.com"], [true, null]], "until the last window is signed out");
  assert.equal(emailAfter("twin", "ANA@example.com"), "ANA@example.com");
  now += MONTH + 1;
  assert.equal(emailAfter("ana", "ana@example.com"), "ana@example.com");

  // An account of the provider from before says nothing about people at this one.
  assert.equal(emailAfter("ana", "carol@example.com", { issuer: "https://old.example.com" }), null);
  assert.equal(emailAfter("carol", "carol@example.com"), "carol@example.com");
});
