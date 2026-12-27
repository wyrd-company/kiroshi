import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ATTEMPT_MS, CONFIRM_MS, createSignIn, discoverProvider, MAX_ATTEMPTS_PER_PEER, MAX_CONFIRM_TRIES, MAX_STARTS_PER_PEER, SignInError } from "../src/extensions/signin.mjs";
import { createAccounts } from "../src/extensions/accounts.mjs";
import { MAX_TIMEOUT_MS, scheduleExpiry } from "../src/extensions/events.mjs";
import { createExtensions } from "../src/extensions/index.mjs";
import { loadIdentity } from "../src/identity.mjs";
import { ConfigurationError, resolveConfiguration } from "../src/main.mjs";
import { desktopOrigin } from "../src/origin.mjs";
import { CHALLENGE_HEADER } from "../src/protocol.mjs";
import { createFrontendServer } from "../src/server.mjs";
import WebSocket from "ws";
import { makeBuild } from "./support/builds.mjs";
import { fetchAsset, get, openWatch } from "./support/desktop.mjs";
import { APP, extractConfirmToken, freePort, openEvents, signIn, startSignedIn } from "./support/extensions.mjs";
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
  assert.throws(() => resolve({ "oidc-client-id": "x" }), /--oidc-client-id needs oidc\.issuer/u);
  assert.throws(() => resolve({ "oidc-issuer": "http://idp.example.com", "oidc-client-id": "x" }), /https URL, or http only on a loopback host/u);
  assert.throws(() => resolve({ "oidc-issuer": issuer }), /--oidc-client-id/u);
  assert.throws(
    () => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", origin: "http://192.168.1.20:3780" }),
    (error) => error instanceof ConfigurationError && /plain HTTP beyond loopback/u.test(error.message),
    "a plain HTTP extension API origin on a private network address is refused",
  );
  assert.throws(
    () => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", origin: "http://192.168.1.20:3780", "oidc-redirect-uri": "http://127.0.0.1:43780/oauth/callback" }),
    (error) => error instanceof ConfigurationError && /plain HTTP beyond loopback/u.test(error.message),
    "a non-loopback HTTP extension API origin is refused even when a forwarded loopback callback is configured",
  );
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", "oidc-redirect-uri": "http://localhost:3780/oauth/callback" }), /plain HTTP beyond loopback/u, "RFC 8252 asks for a loopback IP literal, not localhost");
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", "oidc-redirect-uri": "http://127.0.0.1:3780/other" }), /path is \/oauth\/callback/u);
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", owners: "alice" }), /JSON array/u);
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", "session-ttl": "0s" }), /positive duration/u);
  assert.throws(() => resolve({ "oidc-issuer": issuer, "oidc-client-id": "x", "session-ttl": "60" }), /positive duration/u);

  const personal = resolve({ "oidc-issuer": issuer, "oidc-client-id": "kiroshi" }).signIn;
  assert.equal(personal.oidc.redirectUri, "http://127.0.0.1:3780/oauth/callback", "a loopback service's callback defaults to its own origin");
  assert.equal(personal.oidc.insecure, true);
  const forwarded = resolve({ "oidc-issuer": issuer, "oidc-client-id": "kiroshi", origin: "http://127.0.0.1:43780", listen: "0.0.0.0:3780" });
  assert.equal(forwarded.origin.origin, "http://127.0.0.1:43780");
  assert.deepEqual(forwarded.listen, { host: "0.0.0.0", port: 3780 });
  assert.equal(forwarded.signIn.oidc.redirectUri, "http://127.0.0.1:43780/oauth/callback", "a forwarded personal service with a loopback Desktop-facing origin is accepted");
  const proxyTls = resolve({ "oidc-issuer": "https://idp.example.com/realms/team", "oidc-client-id": "kiroshi", origin: "https://kiroshi.lan:8443", listen: "127.0.0.1:3780" });
  assert.equal(proxyTls.origin.origin, "https://kiroshi.lan:8443");
  assert.equal(proxyTls.tls, null, "external TLS termination at a proxy keeps working without local --tls-cert/--tls-key");
  assert.equal(proxyTls.signIn.oidc.redirectUri, "https://kiroshi.lan:8443/oauth/callback");
  const shared = resolve({ "oidc-issuer": "https://idp.example.com/realms/team", "oidc-client-id": "kiroshi", origin: "https://kiroshi.lan:8443", owners: '["alice"]', "session-ttl": "60s" }).signIn;
  assert.deepEqual([shared.oidc.redirectUri, shared.oidc.insecure, shared.owners, shared.sessionTtlMs], ["https://kiroshi.lan:8443/oauth/callback", false, ["alice"], 60_000]);
});

test("a user signs in with PKCE and explicit POST confirmation and receives the session once with no secret logs", async () => {
  const service = await start();
  try {
    const startedRes = await service.api("auth/sign-in", { method: "POST" });
    assert.equal(startedRes.status, 201);
    const started = startedRes.body;
    assert.equal(started.confirmation.mode, "enter_code_in_browser");
    assert.match(started.confirmation.code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/u);
    assert.ok(!started.authorizationUrl.includes(started.secret), "the poll secret never goes to the provider");
    assert.ok(!started.authorizationUrl.includes(started.confirmation.code.replace("-", "")), "the confirmation code never goes to the provider");

    const callback = await provider.authorize(started.authorizationUrl);
    const authorization = provider.state.authorizations.at(-1);
    assert.equal(authorization.code_challenge_method, "S256");
    assert.match(authorization.code_challenge, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(authorization.redirect_uri, `${service.origin}/oauth/callback`);
    assert.ok(authorization.state && authorization.nonce && authorization.scope.split(" ").includes("openid"));

    // GET callback exchanges OIDC code and shows the protected confirmation page, but mints NO session.
    const landedRes = await fetch(callback);
    const landedPage = await landedRes.text();
    const tokenRequest = provider.state.tokenRequests.at(-1);
    assert.match(tokenRequest.code_verifier, /^[A-Za-z0-9_-]{43,128}$/u, "the code is exchanged with the attempt's verifier");
    assert.equal(landedRes.status, 200);
    assert.match(landedPage, /Confirm Kiroshi sign-in/u);
    assert.match(landedPage, /Alice Example/u);
    assert.match(landedPage, /alice@example\.invalid/u);
    assert.match(landedPage, /alice-subject/u);
    assert.ok(landedPage.includes(service.origin), "confirmation page identifies the service");
    assert.match(landedPage, /your own Desktop window/iu, "confirmation page instructs user to use only their own Desktop's code");
    assert.match(landedPage, /unsolicited/iu, "confirmation page warns to cancel unsolicited requests");
    assert.equal(landedRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(landedRes.headers.get("x-frame-options"), "DENY");
    assert.match(landedRes.headers.get("content-security-policy") ?? "", /form-action 'self'/u);
    assert.match(landedRes.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/u);

    // Crucial invariant: GET callback MUST NOT mint or deliver a session.
    const beforeConfirm = await service.api(`auth/sign-in/${started.attemptId}`, { method: "POST", body: { secret: started.secret } });
    assert.deepEqual([beforeConfirm.status, beforeConfirm.body.status], [200, "pending"], "poll stays pending before explicit POST confirmation");
    assert.ok(!readdirSync(join(service.state, "controller")).includes("sessions.json"), "GET callback wrote no session to disk");

    // Cross-origin, missing-origin, cross-site and wrong-content-type POSTs are refused without spending the token.
    const confirmToken = extractConfirmToken(landedPage);
    assert.ok(confirmToken);
    const formBody = new URLSearchParams({ token: confirmToken, code: started.confirmation.code, action: "confirm" }).toString();
    const crossOrigin = await fetch(`${service.origin}/oauth/callback`, { method: "POST", headers: { Origin: "https://attacker.example", "Content-Type": "application/x-www-form-urlencoded" }, body: formBody });
    assert.equal(crossOrigin.status, 403);
    const noOrigin = await fetch(`${service.origin}/oauth/callback`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: formBody });
    assert.equal(noOrigin.status, 403);
    const crossSite = await fetch(`${service.origin}/oauth/callback`, { method: "POST", headers: { Origin: service.origin, "Sec-Fetch-Site": "cross-site", "Content-Type": "application/x-www-form-urlencoded" }, body: formBody });
    assert.equal(crossSite.status, 403);
    const nullOriginNoFetchSite = await fetch(`${service.origin}/oauth/callback`, { method: "POST", headers: { Origin: "null", "Content-Type": "application/x-www-form-urlencoded" }, body: formBody });
    assert.equal(nullOriginNoFetchSite.status, 403);
    const nullOriginCrossSite = await fetch(`${service.origin}/oauth/callback`, { method: "POST", headers: { Origin: "null", "Sec-Fetch-Site": "cross-site", "Content-Type": "application/x-www-form-urlencoded" }, body: formBody });
    assert.equal(nullOriginCrossSite.status, 403);
    const jsonPost = await fetch(`${service.origin}/oauth/callback`, { method: "POST", headers: { Origin: service.origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" }, body: JSON.stringify({ token: confirmToken, code: started.confirmation.code }) });
    assert.equal(jsonPost.status, 415);

    // Explicit same-origin POST with confirmation code (including Origin: null + Sec-Fetch-Site: same-origin,
    // which Chromium sends on a same-origin form POST from a Referrer-Policy: no-referrer page).
    const confirmed = await fetch(`${service.origin}/oauth/callback`, {
      method: "POST",
      headers: { Origin: "null", "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: confirmToken, code: started.confirmation.code.replace("-", "").toLowerCase(), action: "confirm" }).toString(),
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.headers.get("referrer-policy"), "no-referrer");
    assert.match(await confirmed.text(), /Signed in to Kiroshi/u);

    // Confirmation token is single-use: replaying POST is refused.
    const postReplay = await fetch(`${service.origin}/oauth/callback`, {
      method: "POST",
      headers: { Origin: service.origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody,
    });
    assert.equal(postReplay.status, 400);

    // Initiating client polls with its bound secret to mint and receive the session once.
    const done = await service.api(`auth/sign-in/${started.attemptId}`, { method: "POST", body: { secret: started.secret } });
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

    // No secret, confirmation code, confirmToken, OIDC code or session token appears in any log entry.
    const allLogs = JSON.stringify(service.events);
    for (const secretValue of [started.secret, started.confirmation.code, started.confirmation.code.replace("-", ""), confirmToken, done.body.session, done.body.session.slice(8), tokenRequest.code]) {
      assert.equal(allLogs.includes(secretValue), false, "logs must never contain sign-in secrets or tokens");
    }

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
  const service = await start({ "session-ttl": "2s" });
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
    const confirmPage = await (await fetch(callback)).text();
    const confirmToken = extractConfirmToken(confirmPage);
    const confirmed = await fetch(`${service.origin}/oauth/callback`, {
      method: "POST",
      headers: { Origin: service.origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: confirmToken, code: peerB.body.confirmation.code, action: "confirm" }).toString(),
    });
    assert.equal(confirmed.status, 200);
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
    maxAttempts: 2 * MAX_STARTS_PER_PEER,
    maxAttemptsPerPeer: 2 * MAX_STARTS_PER_PEER,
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

test("confirmation enforces bounded retries, token rotation, cancel, short expiry, and shared HTTPS Controllers use the same explicit POST confirmation flow", async () => {
  const service = await start();
  try {
    // 1. Wrong confirmation codes rotate the single-use token and fail the attempt after MAX_CONFIRM_TRIES.
    const started = (await service.api("auth/sign-in", { method: "POST" })).body;
    const callback = await provider.authorize(started.authorizationUrl);
    let page = await (await fetch(callback)).text();
    let token = extractConfirmToken(page);
    const firstToken = token;
    for (let i = 1; i <= MAX_CONFIRM_TRIES; i += 1) {
      const attempt = await fetch(`${service.origin}/oauth/callback`, {
        method: "POST",
        headers: { Origin: service.origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, code: "ZZZZ-ZZZZ", action: "confirm" }).toString(),
      });
      assert.equal(attempt.status, 400);
      page = await attempt.text();
      if (i === 1) {
        // Replaying the consumed first token fails without granting extra retries.
        const replayOld = await fetch(`${service.origin}/oauth/callback`, {
          method: "POST",
          headers: { Origin: service.origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: firstToken, code: started.confirmation.code, action: "confirm" }).toString(),
        });
        assert.equal(replayOld.status, 400);
        assert.match(await replayOld.text(), /expired or already used/u);
      }
      if (i < MAX_CONFIRM_TRIES) {
        token = extractConfirmToken(page);
        assert.ok(token && token !== firstToken, "each retry gets a fresh single-use token");
      } else {
        assert.match(page, /Too many incorrect confirmation codes/u);
      }
    }
    const failed = await service.api(`auth/sign-in/${started.attemptId}`, { method: "POST", body: { secret: started.secret } });
    assert.deepEqual([failed.status, failed.body.error.code, failed.body.error.reason], [400, "sign_in_failed", "confirmation_failed"]);

    // 2. Explicit cancel invalidates the attempt and mints no session.
    const cancelled = await signIn(service, provider, { action: "cancel" });
    assert.equal(cancelled.confirmed.status, 200);
    assert.match(cancelled.confirmed.page, /Sign-in cancelled/u);
    assert.deepEqual([cancelled.done.status, cancelled.done.body.error.reason], [400, "cancelled"]);
  } finally {
    await service.stop();
  }

  // 3. Short confirmation expiry invalidates unconfirmed attempts without minting a session.
  let now = 1_700_000_000_000;
  let signedInCount = 0;
  const fakeAccounts = {
    signIn: (u) => {
      signedInCount += 1;
      return { token: "kiroshi_t", expiresAt: new Date(now + 60_000).toISOString(), user: { userId: "u1", ...u } };
    },
  };
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/oauth/callback`;
  provider.clients["kiroshi-personal"].redirectUris.push(redirectUri);
  const expModel = createSignIn({
    oidc: { issuer: provider.issuer, clientId: "kiroshi-personal", redirectUri, insecure: true },
    origin: new URL(`http://127.0.0.1:${port}`),
    accounts: fakeAccounts,
    clock: () => now,
    discover: discoverProvider,
  });
  const expStart = await expModel.begin("127.0.0.1");
  const expCb = new URL(await provider.authorize(expStart.authorizationUrl));
  const expPage = await expModel.callback(expCb.search);
  assert.equal(expPage.kind, "confirm");
  assert.equal(signedInCount, 0, "GET callback never calls accounts.signIn");
  now += CONFIRM_MS + 1;
  const tooLate = expModel.confirm({ token: expPage.confirmToken, code: expStart.confirmation.code });
  assert.equal(tooLate.status, 400);
  assert.throws(
    () => expModel.complete(expStart.attemptId, expStart.secret),
    (error) => error instanceof SignInError && error.reason === "confirmation_expired",
  );
  assert.equal(signedInCount, 0, "expired confirmation never mints a session");

  // 4. Shared HTTPS Controller uses the exact same code-in-browser POST confirmation flow with confidential client.
  const tlsDir = join(scratch, "shared-tls");
  mkdirSync(tlsDir, { recursive: true });
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=kiroshi.lan", "-addext", "subjectAltName=DNS:kiroshi.lan", "-keyout", join(tlsDir, "key.pem"), "-out", join(tlsDir, "cert.pem")], { stdio: "ignore" });
  const secretFile = join(tlsDir, "secret");
  writeFileSync(secretFile, "synthetic-client-secret\n", { mode: 0o600 });
  const sharedPort = await freePort();
  const sharedOrigin = `https://kiroshi.lan:${sharedPort}`;
  provider.clients["kiroshi-shared"].redirectUris.push(`${sharedOrigin}/oauth/callback`);
  const ca = readFileSync(join(tlsDir, "cert.pem"));
  const shared = await startSignedIn({
    scratch,
    provider,
    port: sharedPort,
    options: {
      origin: sharedOrigin,
      listen: `127.0.0.1:${sharedPort}`,
      "tls-cert": join(tlsDir, "cert.pem"),
      "tls-key": join(tlsDir, "key.pem"),
      "oidc-client-id": "kiroshi-shared",
      "oidc-client-secret-file": secretFile,
    },
  });
  const httpsReq = (url, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
      const req = httpsRequest(
        new URL(url),
        {
          method,
          ca,
          lookup: (_h, opts, done) => (opts?.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)),
          agent: false,
          headers: { ...(payload && typeof body !== "string" ? { "Content-Type": "application/json" } : {}), ...headers },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode, headers: res.headers, text, body: json });
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  try {
    const started = await httpsReq(`${sharedOrigin}/api/auth/sign-in`, { method: "POST", headers: { Origin: APP } });
    assert.equal(started.status, 201);
    assert.equal(started.body.confirmation.mode, "enter_code_in_browser");
    const cbUrl = await provider.authorize(started.body.authorizationUrl);
    const landed = await httpsReq(cbUrl);
    assert.equal(landed.status, 200);
    assert.match(landed.text, /Confirm Kiroshi sign-in/u);
    assert.ok(landed.text.includes(sharedOrigin), "shared confirmation page identifies the shared service origin");
    assert.match(landed.text, /your own Desktop window/iu);
    assert.match(landed.text, /unsolicited/iu);
    assert.equal(landed.headers["referrer-policy"], "no-referrer");
    assert.equal(landed.headers["x-frame-options"], "DENY");
    // GET callback on shared Controller never mints a session.
    const pending = await httpsReq(`${sharedOrigin}/api/auth/sign-in/${started.body.attemptId}`, { method: "POST", headers: { Origin: APP }, body: { secret: started.body.secret } });
    assert.deepEqual([pending.status, pending.body.status], [200, "pending"]);
    assert.ok(!readdirSync(join(shared.state, "controller")).includes("sessions.json"));
    // Cross-origin POST refused; same-origin POST confirms and poll mints session once.
    const token = extractConfirmToken(landed.text);
    const crossPost = await httpsReq(`${sharedOrigin}/oauth/callback`, { method: "POST", headers: { Origin: "https://attacker.example", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, code: started.body.confirmation.code, action: "confirm" }).toString() });
    assert.equal(crossPost.status, 403);
    const confirmed = await httpsReq(`${sharedOrigin}/oauth/callback`, { method: "POST", headers: { Origin: "null", "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, code: started.body.confirmation.code, action: "confirm" }).toString() });
    assert.equal(confirmed.status, 200);
    assert.match(confirmed.text, /Signed in to Kiroshi/u);
    const done = await httpsReq(`${sharedOrigin}/api/auth/sign-in/${started.body.attemptId}`, { method: "POST", headers: { Origin: APP }, body: { secret: started.body.secret } });
    assert.deepEqual([done.status, done.body.status], [200, "signed_in"]);
    assert.equal(provider.state.tokenRequests.at(-1).authenticated, true, "shared Controller used confidential client credentials");
    const replayPoll = await httpsReq(`${sharedOrigin}/api/auth/sign-in/${started.body.attemptId}`, { method: "POST", headers: { Origin: APP }, body: { secret: started.body.secret } });
    assert.equal(replayPoll.status, 404);
    const sessionCheck = await httpsReq(`${sharedOrigin}/api/auth/session`, { headers: { Authorization: `Bearer ${done.body.session}` } });
    assert.equal(sessionCheck.status, 200);
    assert.equal(sessionCheck.headers["access-control-allow-origin"], APP);
  } finally {
    await shared.stop();
  }
});

test("over HTTPS with sign-in enabled, resetting a given-up watch preserves extension API and WSS and tracks connections cleanly", async () => {
  const tlsDir = join(scratch, "recovery-ext-tls");
  mkdirSync(tlsDir, { recursive: true });
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=kiroshi.lan", "-addext", "subjectAltName=DNS:kiroshi.lan", "-keyout", join(tlsDir, "key.pem"), "-out", join(tlsDir, "cert.pem")], { stdio: "ignore" });
  const secretFile = join(tlsDir, "secret");
  writeFileSync(secretFile, "synthetic-client-secret\n", { mode: 0o600 });
  const port = await freePort();
  const originUrl = `https://kiroshi.lan:${port}`;
  provider.clients["kiroshi-shared"].redirectUris.push(`${originUrl}/oauth/callback`);
  const ca = readFileSync(join(tlsDir, "cert.pem"));
  const tls = { cert: ca, key: readFileSync(join(tlsDir, "key.pem")) };
  const state = join(scratch, "recovery-ext-state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const folder = makeBuild(join(scratch, "recovery-ext-build"), "recovery-ext");
  const config = resolveConfiguration(
    {
      state,
      build: folder,
      origin: originUrl,
      listen: `127.0.0.1:${port}`,
      "tls-cert": join(tlsDir, "cert.pem"),
      "tls-key": join(tlsDir, "key.pem"),
      "oidc-issuer": provider.issuer,
      "oidc-client-id": "kiroshi-shared",
      "oidc-client-secret-file": secretFile,
    },
    {},
  );
  const events = [];
  const log = (event, fields) => events.push({ event, ...fields });
  let server = null;
  const extensions = createExtensions({
    state,
    origin: config.origin,
    listen: config.listen,
    boundAddress: () => server?.server?.address?.() ?? null,
    settings: config.signIn,
    log,
  });
  server = createFrontendServer({
    folder,
    build: "recovery-ext",
    identity: loadIdentity(state),
    origin: config.origin,
    tls,
    log,
    heartbeatMs: 50,
    extensions,
  });
  await server.listen("127.0.0.1", port);
  const httpsReq = (url, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
      const req = httpsRequest(
        new URL(url),
        {
          method,
          ca,
          lookup: (_h, opts, done) => (opts?.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)),
          agent: false,
          headers: { ...(payload && typeof body !== "string" ? { "Content-Type": "application/json" } : {}), ...headers },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {}
            resolve({ status: res.statusCode, headers: res.headers, text, body: json });
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  const watch = async () => {
    const opened = await openWatch(originUrl, { ca, address: "127.0.0.1" });
    const stateObj = { ...opened, ended: false, error: null, beats: 0 };
    opened.stream.on("data", (chunk) => {
      if (chunk.toString() === ": ping\n\n") stateObj.beats += 1;
    });
    opened.stream.on("error", () => {});
    opened.stream.socket.on("error", (error) => {
      stateObj.error = error.code ?? error.message;
    });
    opened.stream.on("close", () => {
      stateObj.ended = true;
    });
    return stateObj;
  };
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const waitUntil = async (predicate, timeout = 2000) => {
    const startedAt = Date.now();
    while (!predicate()) {
      if (Date.now() - startedAt > timeout) throw new Error("timed out");
      await sleep(10);
    }
  };
  try {
    // 1. Sign in via shared HTTPS POST confirmation and open authenticated WSS.
    const started = await httpsReq(`${originUrl}/api/auth/sign-in`, { method: "POST", headers: { Origin: APP } });
    assert.equal(started.status, 201);
    const cbUrl = await provider.authorize(started.body.authorizationUrl);
    const landed = await httpsReq(cbUrl);
    const token = extractConfirmToken(landed.text);
    const confirmed = await httpsReq(`${originUrl}/oauth/callback`, {
      method: "POST",
      headers: { Origin: originUrl, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, code: started.body.confirmation.code, action: "confirm" }).toString(),
    });
    assert.equal(confirmed.status, 200);
    const done = await httpsReq(`${originUrl}/api/auth/sign-in/${started.body.attemptId}`, {
      method: "POST",
      headers: { Origin: APP },
      body: { secret: started.body.secret },
    });
    assert.deepEqual([done.status, done.body.status], [200, "signed_in"]);

    const wss = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`wss://kiroshi.lan:${port}/ws`, {
        ca,
        lookup: (_h, opts, cb) => (opts?.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4)),
        headers: { Origin: APP },
      });
      const messages = [];
      ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
      ws.on("open", () => resolve({ ws, messages }));
      ws.on("error", reject);
    });
    wss.ws.send(JSON.stringify({ type: "hello", apiVersion: "1.0", session: done.body.session }));
    await waitUntil(() => wss.messages.some((m) => m.type === "welcome"));

    // 2. Open watches, stall one, and trigger recovery reset while WSS is active.
    const followed = await watch();
    const stalled = await watch();
    const stalledId = server.watches().find((w) => w.remotePort === stalled.stream.socket.localPort)?.id;
    server.stallWatches(true, stalledId);
    await sleep(300);
    const reopened = await watch();
    await waitUntil(() => stalled.ended, 1500);
    assert.equal(stalled.error, "ECONNRESET", "given-up watch is reset even with extensions enabled");
    assert.ok(events.some((e) => e.event === "watch-given-up" && e.watch === stalledId && e.ended === "reset"));
    assert.equal(events.filter((e) => e.event === "watch-reset-unavailable").length, 0);

    // 3. Extension WSS and protected HTTP API stay alive after watch reset.
    assert.equal(wss.ws.readyState, WebSocket.OPEN, "extension WSS stays open when a stalled watch is reset");
    wss.ws.send(JSON.stringify({ type: "subscribe", subscriptionId: "sub-1", topic: "availability" }));
    await waitUntil(() => wss.messages.some((m) => m.type === "subscribed" && m.subscriptionId === "sub-1"));
    const sessionRes = await httpsReq(`${originUrl}/api/auth/session`, { headers: { Authorization: `Bearer ${done.body.session}` } });
    assert.equal(sessionRes.status, 200);
    assert.equal(sessionRes.headers["access-control-allow-origin"], APP);

    // 4. Closing watches and WSS releases every tracked TLS TCP connection.
    followed.close();
    reopened.close();
    wss.ws.close();
    await waitUntil(() => server.trackedConnections() === 0, 2000);
  } finally {
    await extensions.close();
    await server.close();
  }
});

test("concurrent sign-in starts reserve per-peer and global capacity atomically before async work and release on errors", async () => {
  const dir = mkdtempSync(join(scratch, "concurrent-quota-"));
  const accounts = createAccounts({ dir, issuer: provider.issuer, owners: [], ttlMs: 60_000 });
  const oidcOpts = { issuer: provider.issuer, clientId: "kiroshi-personal", redirectUri: "http://127.0.0.1:3780/oauth/callback", insecure: true };
  const realConfig = await discoverProvider(oidcOpts);

  // 1. Single peer burst during delayed async discovery never exceeds maxAttemptsPerPeer.
  let discoverCalls = 0;
  const peerModel = createSignIn({
    oidc: oidcOpts,
    origin: desktopOrigin("http://127.0.0.1:3780"),
    accounts,
    maxAttempts: 20,
    maxAttemptsPerPeer: 4,
    maxStartsPerPeer: 20,
    discover: async () => {
      discoverCalls += 1;
      await new Promise((r) => setTimeout(r, 50));
      return realConfig;
    },
  });
  const peerBurst = await Promise.allSettled(Array.from({ length: 10 }, () => peerModel.begin("10.0.0.1")));
  assert.equal(peerBurst.filter((r) => r.status === "fulfilled").length, 4, "per-peer ceiling enforced atomically under concurrency");
  const peerRejected = peerBurst.filter((r) => r.status === "rejected").map((r) => r.reason);
  assert.equal(peerRejected.length, 6);
  assert.ok(peerRejected.every((e) => e instanceof SignInError && e.status === 429 && e.reason === "peer_limit" && e.retryAfter >= 1));
  assert.equal(discoverCalls, 1, "shared discovery promise ran once while reservations blocked excess starts");

  // 2. Multi-peer concurrent burst never exceeds global maxAttempts.
  const globalModel = createSignIn({
    oidc: oidcOpts,
    origin: desktopOrigin("http://127.0.0.1:3780"),
    accounts,
    maxAttempts: 6,
    maxAttemptsPerPeer: 4,
    maxStartsPerPeer: 20,
    discover: async () => {
      await new Promise((r) => setTimeout(r, 50));
      return realConfig;
    },
  });
  const globalBurst = await Promise.allSettled([
    ...Array.from({ length: 5 }, () => globalModel.begin("10.0.0.10")),
    ...Array.from({ length: 5 }, () => globalModel.begin("10.0.0.11")),
  ]);
  assert.equal(globalBurst.filter((r) => r.status === "fulfilled").length, 6, "global ceiling enforced atomically across concurrent peers");
  const globalReasons = globalBurst.filter((r) => r.status === "rejected").map((r) => r.reason);
  assert.ok(globalReasons.some((e) => e instanceof SignInError && e.status === 503 && e.reason === "global_limit" && e.retryAfter >= 1));

  // 3. Discovery failures release all active reservations so retries succeed once the provider recovers.
  let shouldFail = true;
  const recoverModel = createSignIn({
    oidc: oidcOpts,
    origin: desktopOrigin("http://127.0.0.1:3780"),
    accounts,
    maxAttempts: 4,
    maxAttemptsPerPeer: 4,
    maxStartsPerPeer: 20,
    discover: async () => {
      await new Promise((r) => setTimeout(r, 30));
      if (shouldFail) throw new Error("provider temporarily down");
      return realConfig;
    },
  });
  const failedBurst = await Promise.allSettled(Array.from({ length: 4 }, () => recoverModel.begin("10.0.0.20")));
  assert.equal(failedBurst.filter((r) => r.status === "rejected").length, 4);
  assert.ok(failedBurst.every((r) => r.reason instanceof SignInError && r.reason.status === 503 && r.reason.code === "sign_in_unavailable"));
  shouldFail = false;
  const recoveredBurst = await Promise.allSettled(Array.from({ length: 4 }, () => recoverModel.begin("10.0.0.20")));
  assert.equal(recoveredBurst.filter((r) => r.status === "fulfilled").length, 4, "failed discovery released all reservations for retry");
});

test("bounded expiry timers step cleanly past Node's 32-bit delay cap and preserve 30-day WebSocket sessions with prompt revocation", async () => {
  // 1. Direct timer-boundary unit checks: multi-chunk stepping, immediate expiry, and cancellation.
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  assert.ok(thirtyDaysMs > MAX_TIMEOUT_MS, "30 days exceeds Node's 32-bit signed setTimeout limit");
  let fakeNow = 1_000;
  const scheduled = [];
  let fired = 0;
  const handle = scheduleExpiry(fakeNow + thirtyDaysMs, () => (fired += 1), {
    clock: () => fakeNow,
    maxDelayMs: MAX_TIMEOUT_MS,
    setTimer: (fn, delay) => {
      const entry = { fn, delay, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimer: (entry) => {
      entry.cleared = true;
    },
  });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, MAX_TIMEOUT_MS, "first chunk is clamped to MAX_TIMEOUT_MS");
  assert.equal(fired, 0);
  fakeNow += scheduled[0].delay;
  scheduled[0].fn();
  assert.equal(fired, 0, "does not fire early after first chunk");
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].delay, thirtyDaysMs - MAX_TIMEOUT_MS, "second chunk covers the exact remaining lifetime");
  fakeNow += scheduled[1].delay;
  scheduled[1].fn();
  assert.equal(fired, 1, "fires right when deadline is reached");
  handle.cancel();

  // Past-deadline fires immediately; cancelled handle clears its timer and never fires.
  let immediate = 0;
  scheduleExpiry(fakeNow, () => (immediate += 1), { clock: () => fakeNow });
  assert.equal(immediate, 1);
  let afterCancel = 0;
  const cancelList = [];
  const cancellable = scheduleExpiry(fakeNow + 10_000, () => (afterCancel += 1), {
    clock: () => fakeNow,
    setTimer: (fn, delay) => {
      const entry = { fn, delay, cleared: false };
      cancelList.push(entry);
      return entry;
    },
    clearTimer: (entry) => {
      entry.cleared = true;
    },
  });
  cancellable.cancel();
  assert.equal(cancelList[0].cleared, true);
  fakeNow += 20_000;
  cancelList[0].fn();
  assert.equal(afterCancel, 0);

  // 2. End-to-end 30-day session on real HTTP + event WebSocket with zero TimeoutOverflowWarning and prompt sign-out revocation.
  const service = await start({ "session-ttl": "30d" });
  const warnings = [];
  const onWarning = (w) => warnings.push(w.name);
  process.on("warning", onWarning);
  try {
    const { done } = await signIn(service, provider);
    const session = done.body.session;
    const httpSession = await service.api("auth/session", { session });
    assert.equal(httpSession.status, 200);
    const events = await openEvents(service);
    events.send({ type: "hello", apiVersion: "1.0", session });
    assert.ok(await events.next((m) => m.type === "welcome"));
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(events.messages.some((m) => m.type === "error"), false, "30-day WebSocket stays open after welcome");
    assert.equal(warnings.includes("TimeoutOverflowWarning"), false, "no TimeoutOverflowWarning emitted");

    // Prompt revocation still closes the 30-day WebSocket immediately.
    const out = await service.api("auth/sign-out", { method: "POST", session });
    assert.equal(out.status, 200);
    const revoked = await events.next((m) => m.type === "error", 2000);
    assert.equal(revoked?.error?.reason, "revoked");
    assert.equal((await events.closed).code, 1008);
  } finally {
    process.off("warning", onWarning);
    await service.stop();
  }
});
