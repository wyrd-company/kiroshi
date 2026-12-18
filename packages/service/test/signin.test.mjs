import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ATTEMPT_MS, createSignIn, discoverProvider, MAX_ATTEMPTS_PER_PEER, MAX_STARTS_PER_PEER, SignInError } from "../src/extensions/signin.mjs";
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

test("requests from other, null, or empty origins and other hosts are refused on HTTP and on the WebSocket", async () => {
  const service = await start();
  try {
    const { done } = await signIn(service, provider);
    const session = done.body.session;
    for (const badOrigin of ["https://attacker.example", "null", ""]) {
      const refused = await get(service.origin, "/api/auth/session", { Origin: badOrigin, Authorization: `Bearer ${session}` });
      const parsed = JSON.parse(refused.body.toString("utf8"));
      assert.deepEqual([refused.status, parsed.error.code, parsed.error.reason], [401, "unauthenticated", "origin"], `HTTP GET must reject Origin=${JSON.stringify(badOrigin)}`);
      assert.equal(refused.headers["access-control-allow-origin"], undefined);
      assert.equal(refused.headers["access-control-allow-credentials"], undefined);
      assert.equal(refused.headers["set-cookie"], undefined);

      const refusedPreflight = await new Promise((resolve, reject) => {
        const req = httpRequest(
          new URL("/api/auth/session", service.origin),
          { method: "OPTIONS", headers: { Origin: badOrigin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Private-Network": "true" } },
          (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.deepEqual([refusedPreflight.status, refusedPreflight.headers["access-control-allow-origin"], refusedPreflight.headers["access-control-allow-private-network"]], [401, undefined, undefined], `OPTIONS must reject Origin=${JSON.stringify(badOrigin)}`);

      await assert.rejects(openEvents(service, { origin: badOrigin }), (error) => error.status === 403, `WS must reject Origin=${JSON.stringify(badOrigin)}`);
    }

    const own = await service.api("auth/session", { session, origin: service.origin });
    assert.equal(own.status, 200, "the service's own origin may call");
    assert.equal(own.headers.get("access-control-allow-origin"), service.origin);
    assert.equal(own.headers.get("access-control-allow-credentials"), null);
    assert.equal(own.headers.get("set-cookie"), null);

    const none = await service.api("auth/session", { session, origin: null });
    assert.equal(none.status, 200, "a caller with no Origin header may call");
    assert.equal(none.headers.get("access-control-allow-origin"), APP, "absent Origin gets explicit t3code://app, never wildcard");
    assert.equal(none.headers.get("vary"), "Origin");
    assert.equal(none.headers.get("access-control-allow-credentials"), null);
    assert.equal(none.headers.get("set-cookie"), null);

    const rebound = await get(service.origin, "/api/auth/session", { Host: "rebound.example:80", Authorization: `Bearer ${session}` });
    assert.equal(rebound.status, 421, "a request for another host name is refused");

    const preflight = await fetch(`${service.origin}/api/auth/session`, { method: "OPTIONS", headers: { Origin: APP, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), APP);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
    assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/u);

    const originless = await fetch(`${service.origin}/api/auth/session`, { method: "OPTIONS", headers: { "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization", "Access-Control-Request-Private-Network": "true" } });
    assert.equal(originless.headers.get("access-control-allow-origin"), APP, "absent Origin preflight gets explicit t3code://app");
    assert.equal(originless.headers.get("access-control-allow-credentials"), null);
    assert.equal(originless.headers.get("access-control-allow-private-network"), "true", "a private network preflight is answered");

    await assert.rejects(openEvents(service, { host: "rebound.example" }), (error) => error.status === 421);
    const events = await openEvents(service);
    events.send({ type: "hello", apiVersion: "1.0", session });
    assert.deepEqual(await events.next((message) => message.type === "welcome"), { type: "welcome", apiVersion: "1.0" });
    events.socket.close();
    const originlessEvents = await openEvents(service, { origin: null });
    originlessEvents.send({ type: "hello", apiVersion: "1.0", session });
    assert.deepEqual(await originlessEvents.next((message) => message.type === "welcome"), { type: "welcome", apiVersion: "1.0" });
    originlessEvents.socket.close();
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

const postFromPeer = (origin, path, { localAddress, headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      new URL(`/api/${path}`, origin),
      {
        method: "POST",
        localAddress,
        headers: {
          Origin: APP,
          ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });

test("sign-in bounds outstanding attempts and start rate per direct peer with 5 min TTL, Retry-After, no forwarded-header trust and no eviction", async () => {
  assert.equal(ATTEMPT_MS, 5 * 60 * 1000, "attempt lifetime is 5 minutes");
  const service = await start();
  try {
    // Peer A (127.0.0.1) fills its per-peer outstanding cap, sending spoofed forwarded headers on every try.
    const peerAAttempts = [];
    for (let i = 0; i < MAX_ATTEMPTS_PER_PEER; i += 1) {
      const started = await postFromPeer(service.origin, "auth/sign-in", {
        localAddress: "127.0.0.1",
        headers: { "X-Forwarded-For": `203.0.113.${i + 1}`, Forwarded: `for=198.51.100.${i + 1}`, "X-Real-IP": `192.0.2.${i + 1}` },
      });
      assert.equal(started.status, 201);
      const ttl = Date.parse(started.body.expiresAt) - Date.now();
      assert.ok(ttl > 0 && ttl <= ATTEMPT_MS + 1000, "attempt expiry is bounded by 5 minutes");
      peerAAttempts.push(started.body);
    }
    const capped = await postFromPeer(service.origin, "auth/sign-in", {
      localAddress: "127.0.0.1",
      headers: { "X-Forwarded-For": "203.0.113.99", "X-Real-IP": "192.0.2.99" },
    });
    assert.deepEqual([capped.status, capped.body.error.code, capped.body.error.reason], [429, "sign_in_rate_limited", "peer_limit"]);
    assert.ok(Number(capped.headers["retry-after"]) >= 1 && Number(capped.headers["retry-after"]) <= 300, "Retry-After is set");

    // Peer B (distinct direct peer 127.0.0.2) is unaffected and can still start and complete sign-in!
    const peerB = await postFromPeer(service.origin, "auth/sign-in", { localAddress: "127.0.0.2" });
    assert.equal(peerB.status, 201, "peer A cannot exhaust peer B's capacity");
    const callback = await provider.authorize(peerB.body.authorizationUrl);
    assert.equal((await fetch(callback)).status, 200);
    const done = await postFromPeer(service.origin, `auth/sign-in/${peerB.body.attemptId}`, { localAddress: "127.0.0.2", body: { secret: peerB.body.secret } });
    assert.deepEqual([done.status, done.body.status], [200, "signed_in"]);

    // Peer A's first attempt was NOT evicted.
    const stillPending = await postFromPeer(service.origin, `auth/sign-in/${peerAAttempts[0].attemptId}`, { localAddress: "127.0.0.1", body: { secret: peerAAttempts[0].secret } });
    assert.deepEqual([stillPending.status, stillPending.body.status], [200, "pending"]);
  } finally {
    await service.stop();
  }

  // Deterministic unit check for per-peer rate limit, global ceiling, non-eviction and TTL recovery.
  let now = 1_700_000_000_000;
  const fakeAccounts = { signIn: (u) => ({ token: "kiroshi_t", expiresAt: new Date(now + 60_000).toISOString(), user: { userId: "u1", ...u } }) };
  const signInModel = createSignIn({
    oidc: { issuer: provider.issuer, clientId: "kiroshi-personal", redirectUri: "http://127.0.0.1:3780/oauth/callback", insecure: true },
    accounts: fakeAccounts,
    clock: () => now,
    maxAttempts: 3,
    maxAttemptsPerPeer: 2,
    maxStartsPerPeer: 3,
    rateWindowMs: 60_000,
    discover: discoverProvider,
  });
  const a1 = await signInModel.begin("198.51.100.1");
  const b1 = await signInModel.begin("198.51.100.2");
  const c1 = await signInModel.begin("198.51.100.3");
  // Global ceiling (3) hit by peer D -> 503 with Retry-After, and existing attempts a1/b1/c1 are NOT evicted.
  await assert.rejects(
    signInModel.begin("198.51.100.4"),
    (error) => error instanceof SignInError && error.status === 503 && error.reason === "global_limit" && error.retryAfter === 300,
  );
  assert.equal(signInModel.complete(a1.attemptId, a1.secret).status, "pending", "a1 not evicted");
  assert.equal(signInModel.complete(b1.attemptId, b1.secret).status, "pending", "b1 not evicted");
  assert.equal(signInModel.complete(c1.attemptId, c1.secret).status, "pending", "c1 not evicted");

  // Advance past 5-minute TTL -> attempts expire; peer A then hits per-peer start rate limit (3/min) while peer B still succeeds.
  now += ATTEMPT_MS + 1;
  const r1 = await signInModel.begin("198.51.100.1");
  // Consume attempts via failed callback or allow up to rate limit across a second peer check
  now += 1000;
  const r2 = await signInModel.begin("198.51.100.1");
  // Expire r1 and r2 by moving 5 min? No, rate window is 60s, so test rate limit with maxAttemptsPerPeer > maxStartsPerPeer:
  const rateModel = createSignIn({
    oidc: { issuer: provider.issuer, clientId: "kiroshi-personal", redirectUri: "http://127.0.0.1:3780/oauth/callback", insecure: true },
    accounts: fakeAccounts,
    clock: () => now,
    maxAttempts: 20,
    maxAttemptsPerPeer: 10,
    maxStartsPerPeer: MAX_STARTS_PER_PEER,
    rateWindowMs: 60_000,
    discover: discoverProvider,
  });
  for (let i = 0; i < MAX_STARTS_PER_PEER; i += 1) {
    await rateModel.begin("::ffff:198.51.100.10");
  }
  await assert.rejects(
    rateModel.begin("198.51.100.10"),
    (error) => error instanceof SignInError && error.status === 429 && error.reason === "rate_limited" && error.retryAfter === 60,
    "IPv4-mapped IPv6 normalizes to same peer and hits rate limit",
  );
  const otherPeer = await rateModel.begin("198.51.100.11");
  assert.ok(otherPeer.attemptId, "other peer is unaffected by peer 10's rate limit");
  assert.ok(r1.attemptId && r2.attemptId);
});
