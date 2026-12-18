import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ConfigurationError, resolveConfiguration } from "../src/main.mjs";
import { CHALLENGE_HEADER } from "../src/protocol.mjs";
import { fetchAsset, get, openWatch } from "./support/desktop.mjs";
import { APP, freePort, openEvents, signIn, startSignedIn } from "./support/extensions.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-signin-"));
let provider;
before(async () => {
  // The provider registers each callback exactly, as a real one does; tests use these ports.
  provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] }, "kiroshi-shared": { redirectUris: [], secret: "synthetic-client-secret" } } });
});
after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

// Starts a service and registers its callback at the provider exactly, as an operator does.
async function start(options = {}) {
  const port = options.port ?? (await freePort());
  const client = options["oidc-client-id"] ?? "kiroshi-personal";
  provider.clients[client].redirectUris.push(options["oidc-redirect-uri"] ?? `http://127.0.0.1:${port}/oauth/callback`);
  provider.state.authorizations.length = 0;
  const { port: _port, ...rest } = options;
  return startSignedIn({ scratch, provider, port, options: rest });
}

const resolve = (options) => resolveConfiguration({ state: join(scratch, "unused"), ...options }, {});

test("sign-in settings that would leak the code or cannot work are refused at startup", () => {
  const issuer = "http://127.0.0.1:5556/dex";
  assert.equal(resolve({}).signIn, null, "no issuer leaves sign-in off");
  assert.throws(() => resolve({ "oidc-client-id": "x" }), /--oidc-client-id needs --oidc-issuer/u);
  assert.throws(() => resolve({ "oidc-issuer": "http://idp.example.com", "oidc-client-id": "x" }), /https URL, or http only on a loopback host/u);
  assert.throws(() => resolve({ "oidc-issuer": issuer }), /--oidc-client-id/u);
  assert.throws(
    () => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", origin: "http://192.168.1.20:3780" }),
    (error) => error instanceof ConfigurationError && /plain HTTP beyond loopback/u.test(error.message),
    "a plain HTTP callback on a private network address is refused",
  );
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", "oidc-redirect-uri": "http://localhost:3780/oauth/callback" }), /plain HTTP beyond loopback/u, "RFC 8252 asks for a loopback IP literal, not localhost");
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", "oidc-redirect-uri": "http://127.0.0.1:3780/other" }), /path is \/oauth\/callback/u);
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", owners: "alice" }), /JSON array/u);
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", "session-ttl": "0" }), /whole number of seconds/u);

  const personal = resolve({ "oidc-issuer": issuer, "oidc-client-id": "kiroshi" }).signIn;
  assert.equal(personal.oidc.redirectUri, "http://127.0.0.1:3780/oauth/callback", "a loopback service's callback defaults to its own origin");
  assert.equal(personal.oidc.insecure, true);
  const forwarded = resolve({ "oidc-issuer": issuer, "oidc-client-id": "kiroshi", origin: "http://192.168.1.20:3780", "oidc-redirect-uri": "http://127.0.0.1:43780/oauth/callback" }).signIn;
  assert.equal(forwarded.oidc.redirectUri, "http://127.0.0.1:43780/oauth/callback", "a forwarded loopback callback is accepted");
  const shared = resolve({ "oidc-issuer": "https://idp.example.com/realms/team", "oidc-client-id": "kiroshi", origin: "https://kiroshi.lan:8443", owners: '["alice"]', "session-ttl": "60" }).signIn;
  assert.deepEqual([shared.oidc.redirectUri, shared.oidc.insecure, shared.owners, shared.sessionTtlMs], ["https://kiroshi.lan:8443/oauth/callback", false, ["alice"], 60_000]);
});

test("a user signs in with PKCE through the system browser and receives the session once", async () => {
  const service = await start();
  try {
    const { started, callback, landed, done } = await signIn(service, provider);
    const authorization = provider.state.authorizations.at(-1);
    assert.equal(authorization.code_challenge_method, "S256");
    assert.match(authorization.code_challenge, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(authorization.redirect_uri, `${service.origin}/oauth/callback`);
    assert.ok(authorization.state && authorization.nonce && authorization.scope.split(" ").includes("openid"));
    assert.ok(!started.authorizationUrl.includes(started.secret), "the poll secret never goes to the provider");
    const tokenRequest = provider.state.tokenRequests.at(-1);
    assert.match(tokenRequest.code_verifier, /^[A-Za-z0-9_-]{43,128}$/u, "the code is exchanged with the attempt's verifier");

    assert.equal(landed.status, 200);
    assert.match(landed.page, /Signed in to Kiroshi/u);
    assert.equal(landed.headers.get("referrer-policy"), "no-referrer", "the page that holds the code leaks no referrer");
    assert.equal(done.status, 200);
    assert.equal(done.body.status, "signed_in");
    assert.match(done.body.session, /^kiroshi_[A-Za-z0-9_-]{43}$/u);
    assert.equal(done.body.user.subject, "alice-subject");
    assert.equal(done.body.user.issuer, provider.issuer);

    const again = await service.api(`auth/sign-in/${started.attemptId}`, { method: "POST", body: { secret: started.secret } });
    assert.equal(again.status, 404, "the completion secret works once");
    const replay = await fetch(callback);
    assert.equal(replay.status, 400, "a replayed callback is refused");
    assert.match(await replay.text(), /already used/u);
    assert.equal(provider.state.tokenRequests.filter((request) => request.code === tokenRequest.code).length, 1, "the replayed code never reached the provider");

    const me = await service.api("auth/session", { session: done.body.session });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.userId, done.body.user.userId);
    assert.equal(me.headers.get("access-control-allow-origin"), APP, "Desktop's app origin may read the answer");

    // The store keeps a digest of the session, never the session itself, in private files.
    const store = join(service.state, "controller");
    assert.equal(statSync(store).mode & 0o777, 0o700);
    for (const file of readdirSync(store, { withFileTypes: true }).filter((entry) => entry.isFile())) {
      assert.equal(statSync(join(store, file.name)).mode & 0o777, 0o600, `${file.name} is private`);
      assert.ok(!readFileSync(join(store, file.name), "utf8").includes(done.body.session.slice(8)), `${file.name} holds no session`);
    }
  } finally {
    await service.stop();
  }
});

test("a poll before the browser returns is pending, a wrong secret learns nothing, and a denied sign-in fails", async () => {
  const service = await start();
  try {
    const started = (await service.api("auth/sign-in", { method: "POST" })).body;
    const pending = await service.api(`auth/sign-in/${started.attemptId}`, { method: "POST", body: { secret: started.secret } });
    assert.deepEqual([pending.status, pending.body.status], [200, "pending"]);
    const wrong = await service.api(`auth/sign-in/${started.attemptId}`, { method: "POST", body: { secret: "x".repeat(43) } });
    const unknown = await service.api("auth/sign-in/00000000-0000-0000-0000-000000000000", { method: "POST", body: { secret: started.secret } });
    assert.deepEqual([wrong.status, wrong.body.error.code], [404, "unknown_sign_in"]);
    assert.deepEqual(unknown.body, wrong.body, "a wrong secret and an unknown attempt get the same answer");

    provider.state.deny = true;
    const callback = await provider.authorize(started.authorizationUrl);
    provider.state.deny = false;
    assert.equal((await fetch(callback)).status, 400);
    const failed = await service.api(`auth/sign-in/${started.attemptId}`, { method: "POST", body: { secret: started.secret } });
    assert.deepEqual([failed.status, failed.body.error.code, failed.body.error.reason], [400, "sign_in_failed", "access_denied"]);
  } finally {
    await service.stop();
  }
});

test("an ID token for another audience, issuer or nonce signs nobody in", async () => {
  const service = await start();
  try {
    for (const tamper of [{ aud: "another-client" }, { iss: "http://127.0.0.1:1/other" }, { nonce: "replayed-nonce" }]) {
      provider.state.tamper = tamper;
      const { done, landed } = await signIn(service, provider);
      assert.equal(landed.status, 400, JSON.stringify(tamper));
      assert.deepEqual([done.status, done.body.error.reason], [400, "provider_rejected"], JSON.stringify(tamper));
    }
  } finally {
    provider.state.tamper = null;
    await service.stop();
  }
});

test("the provider enforces PKCE: the code works once and only with its verifier", async () => {
  // A negative control on the provider the tests rely on, so a passing exchange above means the
  // verifier was checked. The live check repeats this against an independent provider.
  const service = await start();
  try {
    const started = (await service.api("auth/sign-in", { method: "POST" })).body;
    const code = new URL(await provider.authorize(started.authorizationUrl)).searchParams.get("code");
    const exchange = (verifier) =>
      fetch(`${provider.issuer}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: `${service.origin}/oauth/callback`, client_id: "kiroshi-personal", code_verifier: verifier }) });
    assert.equal((await exchange("a".repeat(43))).status, 400, "a wrong verifier is refused");
    assert.equal((await exchange("a".repeat(43))).status, 400, "and the code is spent");
  } finally {
    await service.stop();
  }
});

test("a confidential client authenticates to the provider with its secret file", async () => {
  const secretFile = join(scratch, "client-secret");
  writeFileSync(secretFile, "synthetic-client-secret\n", { mode: 0o644 });
  const port = await freePort();
  const options = { port, "oidc-client-id": "kiroshi-shared", "oidc-client-secret-file": secretFile };
  await assert.rejects(start(options), /readable by other accounts/u, "a secret other accounts can read stops the start");
  rmSync(secretFile);
  writeFileSync(secretFile, "synthetic-client-secret\n", { mode: 0o600 });
  const service = await start(options);
  try {
    const { done } = await signIn(service, provider);
    assert.equal(done.body.status, "signed_in");
    assert.equal(provider.state.tokenRequests.at(-1).authenticated, true);
  } finally {
    await service.stop();
  }
});

test("requests from other pages and hosts are refused on HTTP and on the WebSocket", async () => {
  const service = await start();
  try {
    const { done } = await signIn(service, provider);
    const session = done.body.session;
    const foreign = await service.api("auth/session", { session, origin: "https://attacker.example" });
    assert.deepEqual([foreign.status, foreign.body.error.code, foreign.body.error.reason], [401, "unauthenticated", "origin"]);
    assert.equal(foreign.headers.get("access-control-allow-origin"), null);
    const own = await service.api("auth/session", { session, origin: service.origin });
    assert.equal(own.status, 200, "the service's own origin may call");
    const none = await service.api("auth/session", { session, origin: null });
    assert.equal(none.status, 200, "a caller with no Origin header may call");
    assert.equal(none.headers.get("access-control-allow-origin"), "*", "Desktop's window can send no Origin header, as the stock server's CORS layer allows for");
    const rebound = await get(service.origin, "/api/auth/session", { Host: "rebound.example:80", Authorization: `Bearer ${session}` });
    assert.equal(rebound.status, 421, "a request for another host name is refused");

    const preflight = await fetch(`${service.origin}/api/auth/session`, { method: "OPTIONS", headers: { Origin: APP, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), APP);
    assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/u);
    const originless = await fetch(`${service.origin}/api/auth/session`, { method: "OPTIONS", headers: { "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization", "Access-Control-Request-Private-Network": "true" } });
    assert.equal(originless.headers.get("access-control-allow-origin"), "*");
    assert.equal(originless.headers.get("access-control-allow-private-network"), "true", "a private network preflight is answered");
    const foreignPreflight = await fetch(`${service.origin}/api/auth/session`, { method: "OPTIONS", headers: { Origin: "https://attacker.example", "Access-Control-Request-Method": "GET", "Access-Control-Request-Private-Network": "true" } });
    assert.deepEqual([foreignPreflight.status, foreignPreflight.headers.get("access-control-allow-origin"), foreignPreflight.headers.get("access-control-allow-private-network")], [401, null, null], "another page's preflight gets no CORS or private network grant");

    await assert.rejects(openEvents(service, { origin: "https://attacker.example" }), (error) => error.status === 403);
    await assert.rejects(openEvents(service, { host: "rebound.example" }), (error) => error.status === 421);
    const events = await openEvents(service);
    events.send({ type: "hello", apiVersion: "1.0", session });
    assert.deepEqual(await events.next((message) => message.type === "welcome"), { type: "welcome", apiVersion: "1.0" });
    events.socket.close();
  } finally {
    await service.stop();
  }
});

test("missing, invalid, signed-out and expired sessions are refused on HTTP and close the WebSocket", async () => {
  const service = await start({ "session-ttl": "2" });
  try {
    assert.equal((await service.api("auth/session")).body.error.reason, "missing");
    assert.equal((await service.api("auth/session", { session: "kiroshi_forged" })).body.error.reason, "invalid");

    const first = (await signIn(service, provider)).done.body.session;
    const events = await openEvents(service);
    events.send({ type: "hello", apiVersion: "1.0", session: first });
    await events.next((message) => message.type === "welcome");
    const out = await service.api("auth/sign-out", { method: "POST", session: first });
    assert.deepEqual([out.status, out.body], [200, { signedOut: true }]);
    const told = await events.next((message) => message.type === "error");
    assert.deepEqual([told.error.code, told.error.reason], ["unauthenticated", "revoked"]);
    assert.equal((await events.closed).code, 1008, "signing out closes the WebSocket it authenticated");
    const after = await service.api("auth/session", { session: first });
    assert.deepEqual([after.status, after.body.error.reason], [401, "revoked"]);
    assert.equal((await service.api("auth/sign-out", { method: "POST", session: first })).status, 401, "a signed-out session cannot sign out again");

    const second = (await signIn(service, provider)).done.body.session;
    const late = await openEvents(service);
    late.send({ type: "hello", apiVersion: "1.0", session: second });
    await late.next((message) => message.type === "welcome");
    const expired = await late.next((message) => message.type === "error");
    assert.equal(expired.error.reason, "expired", "the WebSocket closes when its session expires");
    assert.equal((await service.api("auth/session", { session: second })).body.error.reason, "expired");

    const refused = await openEvents(service);
    refused.send({ type: "hello", apiVersion: "1.0", session: second });
    assert.equal((await refused.next((message) => message.type === "error")).error.reason, "expired");
    const unsupported = await openEvents(service);
    unsupported.send({ type: "hello", apiVersion: "2.0", session: first });
    assert.equal((await unsupported.next((message) => message.type === "error")).error.code, "unsupported_version");
  } finally {
    await service.stop();
  }
});

test("a provider that is down costs only sign-in: Desktop still gets the signed frontend", async () => {
  const port = await freePort();
  const down = `http://127.0.0.1:${await freePort()}`;
  const service = await startSignedIn({ scratch, provider: { issuer: down }, port });
  try {
    const watch = await openWatch(service.origin);
    assert.ok(watch, "Desktop accepts the watch with sign-in configured");
    const document = await fetchAsset(service.origin, "/", watch.identity, { accept: "text/html" });
    assert.equal(document.status, 200);
    const config = await fetchAsset(service.origin, "/kiroshi-config.json", watch.identity);
    assert.equal(JSON.parse(config.body).apiUrl, `${service.origin}/api/`);
    const signed = await get(service.origin, "/api/auth/session", { [CHALLENGE_HEADER]: "a".repeat(32) });
    assert.equal(signed.status, 404, "Desktop's signed path still answers /api with an unsigned 404");
    assert.equal(signed.headers["x-t3code-frontend-proof"], undefined);
    const attempt = await service.api("auth/sign-in", { method: "POST" });
    assert.deepEqual([attempt.status, attempt.body.error.code], [503, "sign_in_unavailable"]);
    watch.stream.destroy();
  } finally {
    await service.stop();
  }
});
