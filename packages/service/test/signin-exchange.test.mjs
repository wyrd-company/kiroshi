// The sign-in that Desktop and the Controller's page share, against a synthetic provider: what the
// callback hands the browser, what finishing answers in each state, and how long each client's
// session lasts.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { API_VERSION_HEADER, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createAccounts, SHORT_SESSION_MS } from "../src/extensions/accounts.mjs";
import { createSignIn, MAX_ATTEMPTS_PER_PEER, SignInError } from "../src/extensions/signin.mjs";
import { get } from "./support/desktop.mjs";
import { freePort, readCallbackPage, startSignedIn } from "./support/extensions.mjs";
import { startProvider } from "./support/oidc-provider.mjs";
import { CONTRACT_HEADERS } from "./support/policy-helpers.mjs";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-exchange-"));
let provider;
before(async () => {
  provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] } } });
});
after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** A service whose callback is registered, with requests in API 1.2 from the Controller's own page. */
async function start(choose = {}) {
  const port = await freePort();
  const options = typeof choose === "function" ? choose(port) : choose;
  provider.clients["kiroshi-personal"].redirectUris.push(options["oidc-redirect-uri"] ?? `http://127.0.0.1:${port}/oauth/callback`);
  const service = await startSignedIn({ scratch, provider, port, options });
  const call = (path, options = {}) => service.api(path, { origin: service.origin, ...options, headers: { ...CONTRACT_HEADERS, ...options.headers } });
  return {
    ...service,
    call,
    begin: async (client) => (await call("auth/sign-in", { method: "POST", body: { client } })).body,
    finish: (attemptId, body) => call(`auth/sign-in/${attemptId}`, { method: "POST", body }),
    /** The browser's part: signs in at the provider and lands on the callback, without following its redirect. */
    async browse({ authorizationUrl }) {
      const callback = await provider.authorize(authorizationUrl);
      const response = await fetch(callback, { redirect: "manual" });
      const location = response.headers.get("location");
      const page = await response.text();
      const [, attemptId, returnValue] = /(?:signed-in#|kiroshi-signin:)([\w-]+)(?:\.([\w-]+))?/u.exec(location ?? page) ?? [];
      return { callback, response, location, page, attemptId, returnValue, typedCode: readCallbackPage(page).typedCode };
    },
  };
}

const unknownAttempt = { error: { code: "unauthenticated", message: "No sign-in is waiting here. Start again.", reason: "invalid" } };
const valid = (definition, body) => assert.ok(isApiValue(definition, body), `${JSON.stringify(body)} is not a ${definition}`);

test("the page signs in with one redirect, for 12 hours, and nothing secret reaches a log, the provider or disk", async () => {
  const service = await start();
  try {
    const started = await service.call("auth/sign-in", { method: "POST", body: { client: "page" } });
    assert.equal(started.status, 201);
    valid("SignInStarted", started.body);
    const { attemptId, secret } = started.body;

    const { callback, response, location, returnValue, attemptId: returned } = await service.browse(started.body);
    assert.equal(response.status, 302);
    assert.equal(location, `${service.origin}/controller/signed-in#${attemptId}.${returnValue}`);
    assert.equal(returned, attemptId);
    assert.match(returnValue, /^[A-Za-z0-9_-]{43}$/u);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/u);
    assert.deepEqual((await service.finish(attemptId, { secret })).body.status, "pending", "the callback signs nobody in by itself");
    assert.ok(!readdirSync(join(service.state, "controller")).includes("sessions.json"), "the callback creates no session");

    const again = await fetch(callback, { redirect: "manual" });
    assert.deepEqual([again.status, again.headers.get("location")], [400, null], "a state works once");
    const { code } = Object.fromEntries(new URL(callback).searchParams);
    assert.equal(provider.state.tokenRequests.filter((request) => request.code === code).length, 1, "and its second use does not reach the provider");

    const done = await service.finish(attemptId, { secret, returnValue });
    assert.equal(done.status, 200);
    valid("SignInResult", done.body);
    assert.deepEqual([done.body.status, done.body.user.subject], ["signed_in", "alice-subject"]);
    const lasts = Date.parse(done.body.expiresAt) - Date.now();
    assert.ok(lasts > SHORT_SESSION_MS - MINUTE && lasts <= SHORT_SESSION_MS, `a session of the page lasts 12 hours, not ${lasts} ms`);
    assert.equal((await service.api("auth/session", { session: done.body.session })).status, 200);
    assert.deepEqual((await service.finish(attemptId, { secret, returnValue })).body, unknownAttempt, "the attempt gives one session");

    const kept = [secret, returnValue, done.body.session, done.body.session.slice(8), code];
    const logs = JSON.stringify(service.events);
    const addresses = JSON.stringify(provider.state.authorizations) + started.body.authorizationUrl;
    const files = readdirSync(join(service.state, "controller"), { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(service.state, "controller", entry.name), "utf8")).join("\n");
    for (const value of kept) {
      assert.ok(!logs.includes(value), "no secret is logged");
      assert.ok(!addresses.includes(value), "no secret is in an address the provider sees");
      assert.ok(!files.includes(value), "no secret is on disk");
    }
  } finally {
    await service.stop();
  }
});

test("Desktop finishes with the link's value or the typed code, for session-ttl, which is 30 days by default", async () => {
  const service = await start();
  try {
    for (const present of [({ returnValue }) => ({ returnValue }), ({ typedCode }) => ({ typedCode: ` ${typedCode.toLowerCase().replace("-", " ")} ` })]) {
      const started = await service.begin("desktop");
      const returned = await service.browse(started);
      assert.equal(returned.response.status, 200);
      assert.match(returned.page, /Alice Example, alice@example\.invalid/u, "the page names the account");
      assert.ok(returned.page.includes(`href="t3code://pair?pairingUrl=kiroshi-signin:${started.attemptId}.${returned.returnValue}"`));
      assert.match(returned.typedCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/u);
      assert.match(returned.page, /only where you started signing in yourself/u);
      assert.equal(returned.response.headers.get("referrer-policy"), "no-referrer");
      const done = await service.finish(started.attemptId, { secret: started.secret, ...present(returned) });
      assert.equal(done.body.status, "signed_in");
      const lasts = Date.parse(done.body.expiresAt) - Date.now();
      assert.ok(lasts > 30 * DAY - MINUTE && lasts <= 30 * DAY, `a Desktop session lasts 30 days, not ${lasts} ms`);
      const logs = JSON.stringify(service.events);
      for (const value of [started.secret, returned.returnValue, returned.typedCode, returned.typedCode.replace("-", "")]) assert.ok(!logs.includes(value), "no secret is logged");
    }
  } finally {
    await service.stop();
  }
});

test("a shorter session-ttl also ends the page's sessions", async () => {
  const service = await start({ "session-ttl": "1h" });
  try {
    const started = await service.begin("page");
    const { returnValue } = await service.browse(started);
    const done = await service.finish(started.attemptId, { secret: started.secret, returnValue });
    assert.ok(Date.parse(done.body.expiresAt) - Date.now() <= 60 * MINUTE);
  } finally {
    await service.stop();
  }
});

test("a thread session lasts 12 hours at most, or session-ttl when that is shorter, however it is asked for", async () => {
  const longest = (accounts) => {
    const { user } = accounts.signIn({ issuer: provider.issuer, subject: "ana", name: "Ana" });
    const thread = { environmentId: "env-a", threadId: "th-1", tools: [{ pluginId: "example.notes", tool: "read" }], ttlMs: 30 * DAY };
    const { token } = accounts.registerAdapter(user, { name: "codex", environmentId: "env-a" });
    const { adapter } = accounts.verifyAdapter(token);
    const asked = [accounts.requestThreadSession(adapter, thread), accounts.requestThreadSession(adapter, thread)];
    return [
      asked[0].proposedExpiresAt,
      accounts.approveThreadSessionRequest(user, asked[0].requestId).approvedExpiresAt,
      accounts.approveThreadSessionRequest(user, asked[1].requestId, { ttlMs: 30 * DAY }).approvedExpiresAt,
      accounts.issueThreadSession(user, thread).approvedExpiresAt,
    ].map((at) => Math.round((Date.parse(at) - Date.now()) / MINUTE));
  };
  const service = await start();
  try {
    assert.deepEqual(longest(service.extensions.accounts), [720, 720, 720, 720], "with the default session-ttl of 30 days");
  } finally {
    await service.stop();
  }
  assert.deepEqual(longest(createAccounts({ dir: mkdtempSync(join(scratch, "short-")), issuer: provider.issuer, ttlMs: 60 * MINUTE })), [60, 60, 60, 60]);
});

test("a callback at another address, such as a forwarded port, brings the page back to the Controller's own origin", async () => {
  const service = await start((port) => ({ listen: `0.0.0.0:${port}`, "oidc-redirect-uri": `http://127.0.0.2:${port}/oauth/callback` }));
  try {
    const started = await service.begin("page");
    const { callback, location, returnValue } = await service.browse(started);
    assert.equal(new URL(callback).hostname, "127.0.0.2");
    assert.equal(location, `${service.origin}/controller/signed-in#${started.attemptId}.${returnValue}`);
    assert.equal((await service.finish(started.attemptId, { secret: started.secret, returnValue })).body.status, "signed_in");
  } finally {
    await service.stop();
  }
});

test("nobody signs in with another attempt's value, a wrong secret or a fifth wrong value", async () => {
  const service = await start();
  try {
    const mine = await service.begin("page");
    const theirs = await service.begin("desktop");
    const back = await service.browse(mine);
    const other = await service.browse(theirs);

    // Only the holder of the secret learns that an attempt exists, or uses up its tries.
    const wrongSecret = await service.finish(mine.attemptId, { secret: theirs.secret, returnValue: back.returnValue });
    const unknown = await service.finish("00000000-0000-0000-0000-000000000000", { secret: mine.secret, returnValue: back.returnValue });
    assert.deepEqual([wrongSecret.status, wrongSecret.body], [401, unknownAttempt]);
    assert.deepEqual([unknown.status, unknown.body], [wrongSecret.status, wrongSecret.body]);
    for (let i = 0; i < 6; i += 1) await service.finish(mine.attemptId, { secret: theirs.secret, returnValue: other.returnValue });

    const answers = [];
    for (const value of [{ returnValue: other.returnValue }, { typedCode: other.typedCode }, { typedCode: "short" }, { returnValue: "A".repeat(43) }, { typedCode: other.typedCode }]) {
      const answer = await service.finish(mine.attemptId, { secret: mine.secret, ...value });
      valid("SignInResult", answer.body);
      answers.push(answer.body);
    }
    assert.deepEqual(answers, [4, 3, 2, 1, 0].map((triesLeft) => ({ status: "wrong_value", triesLeft })));
    assert.deepEqual((await service.finish(mine.attemptId, { secret: mine.secret, returnValue: back.returnValue })).body, unknownAttempt, "the fifth wrong value ends the attempt");
    assert.equal((await service.finish(theirs.attemptId, { secret: theirs.secret, returnValue: other.returnValue })).body.status, "signed_in", "the other attempt is untouched");
  } finally {
    await service.stop();
  }
});

test("a sign-in the person cancelled or the provider refused says so, on the page too", async () => {
  const service = await start();
  try {
    provider.state.deny = true;
    const cancelled = await service.begin("page");
    const { location } = await service.browse(cancelled);
    assert.equal(location, `${service.origin}/controller/signed-in#${cancelled.attemptId}`, "the page learns which attempt ended, with no value");
    const cancelledDesktop = await service.begin("desktop");
    assert.match((await service.browse(cancelledDesktop)).page, /Go back to T3 Code/u);
    provider.state.deny = false;
    for (const { attemptId, secret } of [cancelled, cancelledDesktop]) {
      const answer = await service.finish(attemptId, { secret });
      assert.deepEqual([answer.status, answer.body], [200, { status: "failed", reason: "cancelled" }]);
      valid("SignInResult", answer.body);
      assert.deepEqual((await service.finish(attemptId, { secret })).body, unknownAttempt);
    }

    provider.state.tamper = { nonce: "replayed-nonce" };
    const refused = await service.begin("page");
    const { returnValue } = await service.browse(refused);
    provider.state.tamper = null;
    assert.equal(returnValue, undefined);
    assert.deepEqual((await service.finish(refused.attemptId, { secret: refused.secret })).body, { status: "failed", reason: "provider_refused" });
  } finally {
    Object.assign(provider.state, { deny: false, tamper: null });
    await service.stop();
  }
});

test("an attempt lives five minutes and its values two, and its client learns that it expired", async () => {
  let now = Date.now();
  const clock = () => now;
  const redirectUri = `http://127.0.0.1:${await freePort()}/oauth/callback`;
  provider.clients["kiroshi-personal"].redirectUris.push(redirectUri);
  const accounts = createAccounts({ dir: mkdtempSync(join(scratch, "expiry-")), issuer: provider.issuer, ttlMs: 30 * DAY, clock });
  const signIn = createSignIn({ oidc: { issuer: provider.issuer, clientId: "kiroshi-personal", redirectUri, insecure: true }, accounts, clock });
  const comeBack = async ({ authorizationUrl }) => signIn.callback(new URL(await provider.authorize(authorizationUrl)).search);
  const valueOf = ({ location }) => location.split(".").at(-1);
  const refusesUnknown = (attempt) => assert.throws(() => signIn.finish(attempt.attemptId, attempt), (error) => error instanceof SignInError && error.status === 401 && error.reason === "invalid");
  const expired = { status: "failed", reason: "expired" };

  // The value expires two minutes after the browser came back.
  const slow = await signIn.start("127.0.0.1", "page");
  const slowValue = valueOf(await comeBack(slow));
  now += 2 * MINUTE;
  assert.deepEqual(signIn.finish(slow.attemptId, { secret: slow.secret, returnValue: slowValue }), expired);
  refusesUnknown(slow);

  // It never outlives the attempt.
  const late = await signIn.start("127.0.0.1", "page");
  now += 4 * MINUTE;
  const lateValue = valueOf(await comeBack(late));
  now += MINUTE - 1;
  assert.equal(signIn.finish(late.attemptId, { secret: late.secret }).status, "pending");
  now += 1;
  assert.deepEqual(signIn.finish(late.attemptId, { secret: late.secret, returnValue: lateValue }), expired);

  // The browser comes back too late: the state is refused, and the client still learns why it waits.
  const never = await signIn.start("127.0.0.1", "page");
  now += 5 * MINUTE;
  assert.equal((await comeBack(never)).status, 400);
  assert.deepEqual(signIn.finish(never.attemptId, { secret: never.secret }), expired);

  // The attempt expires while the provider's answer is checked: no value is made for it.
  const checking = await signIn.start("127.0.0.1", "page");
  const { tokenRequests } = provider.state;
  provider.state.tokenRequests = { push: () => (now += 5 * MINUTE) };
  const tooLate = await comeBack(checking);
  provider.state.tokenRequests = tokenRequests;
  assert.equal(new URL(tooLate.location).hash, `#${checking.attemptId}`);
  assert.deepEqual(signIn.finish(checking.attemptId, { secret: checking.secret }), expired);

  // An attempt nobody asks about is forgotten, and does not count against the limits once it expired.
  const forgotten = await signIn.start("127.0.0.1", "page");
  now += 10 * MINUTE;
  refusesUnknown(forgotten);
});

test("starts beyond a limit and an unreachable provider are answered as unavailable", async () => {
  const service = await start();
  try {
    for (let i = 0; i < MAX_ATTEMPTS_PER_PEER; i += 1) assert.ok((await service.begin("page")).attemptId);
    const refused = await service.call("auth/sign-in", { method: "POST", body: { client: "page" } });
    assert.equal(refused.status, 503);
    valid("ErrorResponse", refused.body);
    assert.deepEqual([refused.body.error.code, refused.body.error.reason], ["unavailable", "too_many_sign_ins"]);
    const retryAfter = Number(refused.headers.get("retry-after"));
    assert.ok(retryAfter >= 1 && retryAfter <= 300);
  } finally {
    await service.stop();
  }

  const down = await startSignedIn({ scratch, provider: { issuer: `http://127.0.0.1:${await freePort()}` } });
  try {
    const unreachable = await down.api("auth/sign-in", { method: "POST", body: { client: "page" }, headers: CONTRACT_HEADERS });
    assert.equal(unreachable.status, 503);
    valid("ErrorResponse", unreachable.body);
    assert.equal(unreachable.body.error.reason, "identity_provider_unreachable");
  } finally {
    await down.stop();
  }
});

test("a provider the Controller has reached before is asked again at every start, for five seconds at most", async () => {
  const service = await start();
  try {
    const waiting = await service.begin("page");
    const { state } = provider;
    const refused = async (client) => {
      const { status, body } = await service.call("auth/sign-in", { method: "POST", body: { client } });
      return [status, body.error?.code, body.error?.reason];
    };
    const unreachable = [503, "unavailable", "identity_provider_unreachable"];
    state.outage = "down";
    assert.deepEqual([await refused("desktop"), await refused("page")], [unreachable, unreachable]);
    state.outage = "silent";
    const asked = Date.now();
    const silent = refused("page");
    // Somebody who is at the provider already comes back while the start still waits, and finishes.
    await new Promise((done) => setTimeout(done, 100));
    state.outage = null;
    const { returnValue } = await service.browse(waiting);
    assert.equal((await service.finish(waiting.attemptId, { secret: waiting.secret, returnValue })).body.status, "signed_in");
    assert.deepEqual(await silent, unreachable);
    assert.ok(Date.now() - asked < 8_000, `the start gave up after ${Date.now() - asked} ms`);
    assert.ok((await service.begin("desktop")).attemptId, "a start works again once the provider is back");
  } finally {
    provider.state.outage = null;
    await service.stop();
  }
});

test("the callback page opens the link by itself with the Controller's own script, also at another address", async () => {
  const service = await start((port) => ({ listen: `0.0.0.0:${port}`, "oidc-redirect-uri": `http://127.0.0.2:${port}/oauth/callback` }));
  try {
    const started = await service.begin("desktop");
    const { callback, response, page } = await service.browse(started);
    const policy = response.headers.get("content-security-policy");
    assert.match(policy, /default-src 'none'; script-src 'self';/u);
    assert.match(policy, /form-action 'none'; base-uri 'none'; frame-ancestors 'none'/u);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.ok(!/<script(?! src="\/oauth\/callback\.js"><\/script>)|\son\w+=/u.test(page), "no script is written into the page");
    assert.equal(page.match(/<script/gu).length, 1);

    for (const origin of [new URL(callback).origin, service.origin]) {
      const script = await fetch(`${origin}/oauth/callback.js`);
      assert.deepEqual([script.status, script.headers.get("content-type"), script.headers.get("x-content-type-options")], [200, "text/javascript; charset=utf-8", "nosniff"]);
      const clicked = [];
      new Function("document", await script.text())({ getElementById: (id) => ({ click: () => clicked.push(id) }) });
      assert.deepEqual(clicked, ["open-t3-code"], "the script presses the link once");
    }
    for (const path of ["/oauth/callback", "/oauth/callback.js"]) assert.equal((await get(service.origin, path, { Host: "rebound.example" })).status, 421, `${path} answers its own hosts only`);
    assert.match(page, /id="open-t3-code" href="t3code:\/\/pair\?/u);

    const reloaded = await fetch(callback);
    assert.equal(reloaded.status, 400);
    assert.ok(!(await reloaded.text()).includes("t3code:"), "loading the page again opens nothing");
    assert.equal((await fetch(callback, { method: "POST" })).status, 405, "nothing can be typed into the browser");
  } finally {
    await service.stop();
  }
});

test("a person's name and address cannot change the callback page", async () => {
  const service = await start();
  const { user } = provider.state;
  try {
    provider.state.user = { ...user, name: '"><script src="/oauth/callback.js"></script><a href="//evil.example">', email: "<b>@example.invalid" };
    const { page } = await service.browse(await service.begin("desktop"));
    assert.equal(page.match(/<script/gu).length, 1);
    assert.equal(page.match(/<a /gu).length, 1);
    assert.ok(!page.includes("<b>"));
  } finally {
    provider.state.user = user;
    await service.stop();
  }
});

test("a window that was open during the update is asked to reload, and a request the contract does not have is refused", async () => {
  const service = await start();
  try {
    const page = await service.begin("page");
    for (const path of ["auth/sign-in", `auth/sign-in/${page.attemptId}`]) {
      const before = await service.api(path, { method: "POST", ...(path === "auth/sign-in" ? {} : { body: { secret: page.secret } }) });
      assert.deepEqual([before.status, before.body.error.code, before.body.error.message], [400, "unsupported_version", "Kiroshi was updated. Reload this window, then sign in again."]);
      const early = await service.call(path, { method: "POST", body: { client: "page" }, headers: { [API_VERSION_HEADER]: "1.1" } });
      assert.deepEqual([early.status, early.body.error.code], [400, "unsupported_version"], `${path} came with API 1.2`);
    }
    for (const [path, body] of [["auth/sign-in", { client: "phone" }], ["auth/sign-in", undefined], [`auth/sign-in/${page.attemptId}`, { secret: page.secret, returnValue: "short" }]]) {
      const malformed = await service.call(path, { method: "POST", body });
      assert.deepEqual([malformed.status, malformed.body.error.reason], [400, "malformed_request"]);
    }
  } finally {
    await service.stop();
  }
});
