// Signing in from T3 Code Desktop: the front end's own runtime against a real Controller and a
// synthetic provider. A test plays the browser and hands the runtime the link that comes back.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import WebSocket from "ws";

import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { APP, freePort, readCallbackPage, startSignedIn } from "./support/extensions.mjs";
import { startProvider } from "./support/oidc-provider.mjs";
import { waitFor } from "./support/policy-helpers.mjs";

const ALICE = { sub: "alice", name: "Alice Example", email: "alice@example.invalid" };
const BEN = { sub: "ben", name: "Ben Example", email: "ben@example.invalid" };

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-desktop-signin-"));
let provider;
let runtime;
before(async () => {
  provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] } } });
  const source = join(scratch, "web");
  cpSync(new URL("../../frontend-extensions/src/", import.meta.url), join(source, "frontend-extensions"), { recursive: true });
  for (const file of ["registry-store.ts", "activation.ts"]) cpSync(new URL(`../../../derivation/web/kiroshi/${file}`, import.meta.url), join(source, "host", file));
  runtime = await import(pathToFileURL(join(source, "host", "activation.ts")).href);
});
after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function startController(t, options) {
  const port = await freePort();
  provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port}/oauth/callback`);
  Object.assign(provider.state, { user: ALICE, outage: null });
  const service = await startSignedIn({ scratch, provider, port, options });
  t.after(() => service.stop());
  return service;
}

/** An installed Desktop: its `localStorage`, and the windows that are opened on it one after another. */
function installDesktop(t) {
  const stored = new Map();
  const storage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) };
  return {
    stored,
    kept: (service) => JSON.parse(stored.get(runtime.kiroshiMemoryKey(service.origin)) ?? "{}"),
    async open(service, { answer = (_url, send) => send(), started = true, answerMs } = {}) {
      const window = { requests: [], opened: [] };
      const watch = await openWatch(service.origin);
      window.activation = runtime.createLiveActivation({
        storage,
        openExternal: (url) => window.opened.push(url),
        webSocket: (url) => new WebSocket(url, { headers: { Origin: APP } }),
        onDefinitionsChange: () => {},
        pollIntervalMs: 20,
        answerMs,
        fetch: async (input, init = {}) => {
          const url = String(input);
          window.requests.push({ url, authorization: init.headers?.Authorization, body: init.body });
          const send = async () => {
            if (!url.startsWith("/")) return await fetch(url, { ...init, headers: { Origin: APP, ...init.headers } });
            const asset = await fetchAsset(service.origin, url, watch.identity);
            return new Response(asset.body, { status: asset.status, headers: { "Content-Type": "application/json" } });
          };
          return answer(url, send, init.body, init.signal);
        },
      });
      window.state = () => window.activation.getState();
      window.close = () => {
        window.activation.close();
        watch.stream.destroy();
      };
      t.after(window.close);
      const start = window.activation.start();
      if (started) await start;
      return window;
    },
  };
}

/** Signs in at the provider in the browser. Returns what the callback page hands over. */
async function browse(authorizationUrl, user = provider.state.user) {
  provider.state.user = user;
  const page = await (await fetch(await provider.authorize(authorizationUrl))).text();
  return { page, attemptId: /kiroshi-signin:([\w-]+)/u.exec(page)?.[1], ...readCallbackPage(page) };
}

/** Presses **Sign in**, signs in in the browser and opens the link. */
async function signIn(window, user) {
  await window.activation.beginSignIn();
  const { attemptId, returnValue } = await browse(window.opened.at(-1), user);
  return window.activation.finishSignIn(attemptId, returnValue);
}

const sessionStatus = async (service, session) => (await service.api("auth/session", { session })).status;

test("the first and returning accounts sign in directly, and a different account waits for confirmation", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  const window = await desktop.open(service);
  assert.equal(window.state().status, "signed-out");

  await window.activation.beginSignIn();
  const { signIn: attempt } = desktop.kept(service);
  assert.deepEqual([window.state().status, window.state().pendingSignIn], ["signing-in", { attemptId: attempt.attemptId, authorizationUrl: window.opened[0] }]);
  assert.ok(!JSON.stringify(window.state()).includes(attempt.secret), "the state that every view reads holds no secret");
  assert.ok(!window.opened[0].includes(attempt.secret));

  const { attemptId, returnValue } = await browse(window.opened[0]);
  assert.equal(await window.activation.finishSignIn(attemptId, returnValue), true);
  assert.deepEqual([window.state().status, window.state().user.name, window.state().accountToConfirm], ["signed-in", ALICE.name, null]);
  const { session, account } = desktop.kept(service);
  assert.deepEqual([await sessionStatus(service, session), account], [200, window.state().user.userId]);

  // The same account is not asked about again, and signing out leaves no session behind.
  await window.activation.signOut();
  assert.deepEqual([window.state().status, desktop.kept(service), await sessionStatus(service, session)], ["signed-out", { account }, 401]);
  assert.equal(await signIn(window, ALICE), true);
  assert.deepEqual([window.state().status, window.state().accountToConfirm], ["signed-in", null]);

  // Another account is, and "That's not me" ends its session.
  await window.activation.signOut();
  const first = window.requests.length;
  await signIn(window, BEN);
  assert.deepEqual([window.state().status, window.state().accountToConfirm.name, window.state().accountToConfirm.email], ["signed-out", BEN.name, BEN.email]);
  assert.deepEqual(desktop.kept(service), { account }, "the new account is not stored before the person agrees");
  await new Promise((done) => setTimeout(done, 60));
  assert.ok(window.requests.slice(first).every(({ authorization }) => authorization === undefined), "and no request carries the session");
  const before = service.events.filter(({ event }) => event === "signed-out").length;
  await window.activation.confirmAccount(false);
  assert.deepEqual([window.state().status, window.state().accountToConfirm, desktop.kept(service)], ["signed-out", null, { account }]);
  assert.equal(service.events.filter(({ event }) => event === "signed-out").length, before + 1, "the session ended at the Controller");

  await signIn(window, BEN);
  await window.activation.confirmAccount(true);
  assert.deepEqual([window.state().status, window.state().user.name, window.state().accountToConfirm], ["signed-in", BEN.name, null]);
  assert.equal(desktop.kept(service).account, window.state().user.userId);
});

test("a link that belongs to no pending sign-in sends nothing and changes nothing", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  const window = await desktop.open(service);
  const other = await installDesktop(t).open(service);
  await other.activation.beginSignIn();
  const theirs = await browse(other.opened[0], BEN);

  const refuses = async ({ attemptId, returnValue }) => {
    const before = [window.state(), desktop.kept(service), window.requests.length];
    assert.equal(await window.activation.finishSignIn(attemptId, returnValue), false);
    assert.deepEqual([window.state(), desktop.kept(service), window.requests.length], before);
  };
  await refuses(theirs);

  // While a sign-in of its own is pending, one that was replaced is as foreign as one from elsewhere.
  await window.activation.beginSignIn();
  const replaced = await browse(window.opened[0], ALICE);
  await window.activation.beginSignIn();
  assert.equal(desktop.kept(service).signIn.authorizationUrl, window.opened[1]);
  const polled = window.requests.length;
  for (const link of [theirs, replaced, { attemptId: "", returnValue: "" }]) assert.equal(await window.activation.finishSignIn(link.attemptId, link.returnValue), false);
  assert.ok(window.requests.slice(polled).every(({ body }) => !body?.includes("returnValue")));
  assert.equal(window.state().status, "signing-in");

  // The pending one still finishes, and its link works once.
  const mine = await browse(window.opened[1], ALICE);
  assert.equal(await window.activation.finishSignIn(mine.attemptId, mine.returnValue), true);
  assert.equal(window.state().status, "signed-in");
  await refuses(mine);
});

test("the code from the browser signs the window in, and five wrong ones end the sign-in", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  const window = await desktop.open(service);
  await window.activation.beginSignIn();
  const { typedCode } = await browse(window.opened[0]);
  const stranger = await installDesktop(t).open(service);
  await stranger.activation.beginSignIn();
  const { typedCode: theirs } = await browse(stranger.opened[0], BEN);

  await window.activation.enterSignInCode(theirs);
  assert.deepEqual([window.state().status, window.state().lastError], ["signing-in", "That is not the code on the page. Check it and try again. Tries left: 4."]);
  await new Promise((done) => setTimeout(done, 60));
  assert.match(window.state().lastError, /Tries left: 4/u, "the message stays while the window waits");
  await window.activation.enterSignInCode(` ${typedCode.toLowerCase().replace("-", " ")} `);
  assert.deepEqual([window.state().status, window.state().user.name, window.state().accountToConfirm], ["signed-in", ALICE.name, null]);

  await window.activation.signOut();
  await window.activation.beginSignIn();
  for (let i = 0; i < 5; i += 1) await window.activation.enterSignInCode("ZZZZ-ZZZZ");
  assert.deepEqual([window.state().status, window.state().pendingSignIn, window.state().lastError], ["signed-out", null, "The code was wrong too many times. Start again."]);
  assert.equal(desktop.kept(service).signIn, undefined);
});

test("a cancelled sign-in whose answer is slow does not hold up the next one, for the link and the code", async (t) => {
  const service = await startController(t);
  for (const [name, finish] of [
    ["returnValue", (window, { attemptId, returnValue }) => window.activation.finishSignIn(attemptId, returnValue)],
    ["typedCode", (window, { typedCode }) => window.activation.enterSignInCode(typedCode)],
  ]) {
    // The Controller answers each value when the test lets it.
    const values = [];
    const window = await installDesktop(t).open(service, {
      async answer(_url, send, body) {
        const response = await send();
        if (body?.includes(name)) await new Promise((release) => values.push(release));
        return response;
      },
    });
    await window.activation.beginSignIn();
    const cancelled = finish(window, await browse(window.opened[0], ALICE));
    await waitFor(() => values.length === 1, { label: "the first answer to be on its way" });
    window.activation.cancelSignIn();

    await window.activation.beginSignIn();
    const { attemptId } = window.state().pendingSignIn;
    await waitFor(() => window.requests.some(({ url }) => url.endsWith(attemptId)), { label: `a question about the new sign-in (${name})` });
    const back = await browse(window.opened[1], BEN);
    const finished = finish(window, back);
    await waitFor(() => values.length === 2, { label: "the second answer to be on its way" });

    // The late answer to the first changes nothing, and the second is still asked about once.
    values[0]();
    await cancelled;
    assert.deepEqual([window.state().status, window.state().accountToConfirm], ["signing-in", null]);
    void finish(window, back);
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(values.length, 2, "pressing the link again sends nothing while its value is on the way");
    values[1]();
    await finished;
    assert.deepEqual([window.state().user?.name, window.state().accountToConfirm], [BEN.name, null], `${name}: the new sign-in finishes`);
  }
});

test("a sign-in that does not finish says why and offers to start again", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  let offline = false;
  const window = await desktop.open(service, {
    answer: (_url, send) => (offline ? Promise.reject(new TypeError("offline")) : send()),
  });
  const ends = async (message) => {
    await waitFor(() => window.state().pendingSignIn === null, { label: message });
    assert.deepEqual([window.state().status, window.state().lastError, desktop.kept(service)], ["signed-out", message, {}]);
  };
  t.after(() => Object.assign(provider.state, { deny: false, tamper: null }));

  await window.activation.beginSignIn();
  provider.state.deny = true;
  await browse(window.opened.at(-1));
  await ends("You did not finish signing in. Nothing changed.");
  Object.assign(provider.state, { deny: false, tamper: { nonce: "replayed" } });
  await window.activation.beginSignIn();
  await browse(window.opened.at(-1));
  await ends("Your identity provider did not sign you in. Nothing changed.");
  provider.state.tamper = null;

  // Losing the Controller for a moment ends nothing. The person can open the link or type the code again.
  await window.activation.beginSignIn();
  const { attemptId, returnValue } = await browse(window.opened.at(-1));
  offline = true;
  await window.activation.finishSignIn(attemptId, returnValue);
  assert.deepEqual([window.state().status, /cannot be reached/u.test(window.state().lastError)], ["signing-in", true]);
  offline = false;
  await window.activation.finishSignIn(attemptId, returnValue);
  assert.equal(window.state().user.name, ALICE.name);
  await window.activation.signOut();

  offline = true;
  await window.activation.beginSignIn();
  assert.deepEqual([window.state().status, /cannot be reached/u.test(window.state().lastError)], ["signed-out", true]);
  offline = false;
});

test("an expired sign-in, one the Controller forgot and an unreachable provider say so", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  let instead = null;
  const window = await desktop.open(service, { answer: (url, send) => (instead && url.includes("/auth/sign-in/") ? Promise.resolve(instead()) : send()) });
  const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  for (const [answer, message] of [
    [json(200, { status: "failed", reason: "expired" }), "The sign-in took too long. Start again."],
    [json(401, { error: { code: "unauthenticated", message: "No sign-in is waiting here. Start again.", reason: "invalid" } }), "This sign-in has ended. Start again."],
  ]) {
    await window.activation.beginSignIn();
    instead = answer;
    await waitFor(() => window.state().pendingSignIn === null, { label: message });
    assert.deepEqual([window.state().status, window.state().lastError], ["signed-out", message]);
    instead = null;
  }

  const port = await freePort();
  const down = await startSignedIn({ scratch, provider: { issuer: `http://127.0.0.1:${await freePort()}` }, port });
  t.after(() => down.stop());
  const waiting = await installDesktop(t).open(down);
  await waiting.activation.beginSignIn();
  assert.deepEqual([waiting.state().status, waiting.state().pendingSignIn, waiting.opened], ["signed-out", null, []]);
  assert.match(waiting.state().lastError, /identity provider cannot be reached/u);
});

test("a provider that goes away after a sign-in is noticed before the browser is sent there", async (t) => {
  const service = await startController(t);
  const window = await installDesktop(t).open(service);
  await signIn(window);
  await window.activation.signOut();

  provider.state.outage = "down";
  await window.activation.beginSignIn();
  assert.deepEqual([window.state().status, window.state().pendingSignIn, window.opened.length], ["signed-out", null, 1]);
  assert.match(window.state().lastError, /identity provider cannot be reached/u);
  provider.state.outage = null;
  assert.equal(await signIn(window), true);
  assert.equal(window.state().status, "signed-in", "and signing in works again once it is back");
});

test("the session and a pending sign-in outlive the window, for their own Controller only", async (t) => {
  const service = await startController(t);
  const elsewhere = await startController(t);
  const desktop = installDesktop(t);
  let window = await desktop.open(service);

  // Desktop closes while the browser is at the provider, and the link reaches the window that opens
  // next, even before that window has read what it kept.
  await window.activation.beginSignIn();
  const { attemptId, returnValue } = await browse(window.opened[0]);
  window.close();
  window = await desktop.open(service);
  assert.equal(window.state().pendingSignIn.attemptId, attemptId);
  window.close();
  window = await desktop.open(service, { started: false });
  assert.equal(await window.activation.finishSignIn(attemptId, returnValue), true);
  const { session } = desktop.kept(service);
  window.close();

  const other = await desktop.open(elsewhere);
  assert.equal(other.state().status, "signed-out");
  assert.ok(other.requests.every(({ authorization }) => authorization === undefined), "no Controller gets another's session");
  other.close();

  // A proxy's error while the Controller restarts does not cost the session.
  let status = 502;
  window = await desktop.open(service, { answer: (url, send) => (status === 502 && url.endsWith("/auth/session") ? Promise.resolve(new Response("", { status })) : send()) });
  assert.equal(desktop.kept(service).session, session);
  await waitFor(() => window.state().status === "signed-in", { label: "the session is taken up again" });
  window.close();
  status = 200;

  window = await desktop.open(service);
  assert.deepEqual([window.state().status, window.state().user.name], ["signed-in", ALICE.name]);
  await window.activation.signOut();
  window.close();
  window = await desktop.open(service);
  assert.deepEqual([window.state().status, window.state().lastError], ["signed-out", null]);
});

test("a stored session survives optional sign-in and a configuration without the flag, even after a failed or late read", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  const first = await desktop.open(service);
  await signIn(first);
  first.close();
  const { session } = desktop.kept(service);

  // 0.6 uses false when nothing comes first. Older configurations can omit the flag altogether.
  for (const signInRequired of [false, undefined]) {
    const late = Promise.withResolvers();
    let reads = 0;
    const window = await desktop.open(service, {
      async answer(url, send) {
        if (!url.endsWith("/kiroshi-config.json")) return send();
        reads += 1;
        if (reads === 1) throw new TypeError("offline");
        if (reads === 2) return late.promise;
        return Response.json({ ...(await (await send()).json()), signInRequired });
      },
    });
    assert.equal(window.state().unanswered, true);
    assert.equal(desktop.kept(service).session, session);
    const earlier = window.activation.readConfiguration();
    await window.activation.readConfiguration();
    late.resolve(new Response("", { status: 503 }));
    await earlier;
    assert.deepEqual([window.state().status, window.state().user?.name, window.state().unanswered], ["signed-in", ALICE.name, false]);
    assert.equal(desktop.kept(service).session, session);
    assert.equal(window.requests.filter(({ url }) => url.endsWith("/auth/session")).length, 1);
    window.close();
  }
});

test("a session that ends stops the plugins, says so and reads the signed configuration again", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  let configuration = null;
  const window = await desktop.open(service, {
    async answer(url, send) {
      const response = await send();
      if (!url.endsWith("/kiroshi-config.json") || configuration === null) return response;
      return new Response(JSON.stringify({ ...(await response.json()), ...configuration }), { headers: { "Content-Type": "application/json" } });
    },
  });
  await signIn(window);
  await waitFor(() => window.state().eventsConnected, { label: "the event connection" });

  configuration = { signInRequired: true };
  await service.api("auth/sign-out", { method: "POST", session: desktop.kept(service).session });
  await waitFor(() => window.state().status === "signed-out", { label: "the end of the session" });
  assert.match(window.state().lastError, /signed out|ended|expired/u);
  assert.equal(desktop.kept(service).session, undefined);
  await waitFor(() => window.state().config.signInRequired === true, { label: "the configuration of now" });

  // A session that ended while Desktop was closed is reported when it opens.
  configuration = null;
  await signIn(window);
  const { session } = desktop.kept(service);
  window.close();
  await service.api("auth/sign-out", { method: "POST", session });
  const reopened = await desktop.open(service);
  assert.deepEqual([reopened.state().status, reopened.state().lastError], ["signed-out", "Your Kiroshi session ended. Sign in again."]);
});

test("a window that waits for a sign-in learns whether it comes first, and whether the Controller answers", async (t) => {
  const service = await startController(t);
  let signInRequired = true;
  let offline = false;
  const window = await installDesktop(t).open(service, {
    async answer(url, send) {
      if (offline) return url.startsWith("/") ? new Response("", { status: 502 }) : Promise.reject(new TypeError("offline"));
      const response = await send();
      return url.endsWith("/kiroshi-config.json") ? new Response(JSON.stringify({ ...(await response.json()), signInRequired }), { headers: { "Content-Type": "application/json" } }) : response;
    },
  });
  const { activation, state } = window;
  const known = () => [state().config.signInRequired, state().unanswered];
  assert.deepEqual(known(), [true, false]);

  // T3 Code does not work without signing in now, so nothing says that it does.
  provider.state.outage = "down";
  await activation.beginSignIn();
  assert.equal(state().lastError, "Your identity provider cannot be reached. Try again in a few minutes.");
  provider.state.outage = null;

  offline = true;
  await activation.readConfiguration();
  assert.deepEqual(known(), [true, true], "what the window knew stays");
  offline = false;
  await activation.readConfiguration();
  assert.deepEqual(known(), [true, false]);
  offline = true;
  await activation.beginSignIn();
  assert.deepEqual(known(), [true, true]);

  // An owner takes it back while the browser is at the provider.
  offline = false;
  await activation.beginSignIn();
  signInRequired = false;
  await activation.readConfiguration();
  assert.deepEqual([...known(), state().status], [false, false, "signing-in"]);
  const { attemptId, returnValue } = await browse(window.opened.at(-1));
  assert.equal(await activation.finishSignIn(attemptId, returnValue), true, "and the sign-in still finishes");
});

/** Never answers, and ends as a request does whose time is up. */
const hang = (signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

test("a Controller that hangs is one that does not answer, and a late failure does not outvote a newer answer", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  const hanging = new Set();
  const window = await desktop.open(service, { answerMs: 150, answer: (url, send, _body, signal) => ([...hanging].some((path) => url.endsWith(path)) ? hang(signal) : send()) });
  const { activation, state } = window;

  hanging.add("/auth/sign-in");
  await activation.beginSignIn();
  assert.deepEqual([state().status, state().unanswered], ["signed-out", true]);
  assert.match(state().lastError, /cannot be reached/u);
  await activation.readConfiguration();
  assert.deepEqual([state().unanswered, state().lastError], [false, null], "the message ends with the outage");
  hanging.clear();

  hanging.add("/kiroshi-config.json");
  const slow = activation.readConfiguration();
  hanging.clear();
  await activation.readConfiguration();
  await slow;
  assert.equal(state().unanswered, false);

  // The same for a person who is signed in: what they wait for gives up, and the window says so at once and
  // comes back by itself.
  await signIn(window);
  await waitFor(() => state().eventsConnected, { label: "the event connection" });
  for (const path of ["/configuration", "/frontend/activation"]) hanging.add(path);
  const asked = Date.now();
  await assert.rejects(activation.request("configuration"), /could not be reached/u);
  assert.deepEqual([state().status, Date.now() - asked < 300], ["reconnecting", true]);
  hanging.clear();
  await waitFor(() => state().status === "signed-in", { label: "the window to notice the answer", timeoutMs: 8_000 });

  // Signing out meanwhile does not hide that nobody answers, nor that the owner can have changed something.
  for (const path of ["/kiroshi-config.json", "/configuration", "/frontend/activation"]) hanging.add(path);
  await assert.rejects(activation.request("configuration"), /could not be reached/u);
  void activation.signOut();
  assert.deepEqual([state().status, state().unanswered, state().outdated], ["signed-out", true, true]);
  hanging.clear();
  await activation.readConfiguration();
  assert.deepEqual([state().unanswered, state().outdated], [false, false]);
});

test("only the Controller itself starts, ends or refuses a session, and no gateway before it", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  let window = await desktop.open(service);
  await signIn(window);
  const { session } = desktop.kept(service);
  window.close();
  const says = (status, type, body) => () => new Response(body, { status, headers: { "Content-Type": type } });
  const gateways = [
    says(502, "text/html", "<h1>Bad Gateway</h1>"),
    says(503, "text/plain", ""),
    says(504, "application/json", '{"message":"Endpoint request timed out"}'),
    says(401, "text/html", "<!doctype html><title>Sign in to the network</title>"),
    says(200, "text/html", "<!doctype html><title>Back soon</title>"),
    says(200, "application/json", '{"user":{"name":'),
  ];
  for (const gateway of gateways) {
    let silent = "/auth/session";
    window = await desktop.open(service, { answer: async (url, send) => (silent && url.endsWith(silent) ? gateway() : send()) });
    const { activation, state } = window;
    assert.deepEqual([state().status, desktop.kept(service).session], ["reconnecting", session]);
    await waitFor(() => state().status === "signed-in", { label: "the session is taken up again" });
    // The activation is what says that a window with a session gets no answer.
    silent = "/frontend/activation";
    await activation.refresh();
    assert.deepEqual([state().status, desktop.kept(service).session], ["reconnecting", session]);
    window.close();
  }

  // What it says about a kept session does not count any more once the person has begun to sign in.
  let answerNow = null;
  window = await desktop.open(service, { started: false, answer: (url, send) => (url.endsWith("/auth/session") ? new Promise((done) => (answerNow = () => done(send()))) : send()) });
  await waitFor(() => answerNow, { label: "the question about the session" });
  await window.activation.beginSignIn();
  answerNow();
  await window.activation.start();
  assert.deepEqual([window.state().status, window.state().user], ["signing-in", null]);
  window.activation.cancelSignIn();
  window.close();

  window = await desktop.open(service);
  await window.activation.signOut();
  window.close();
  let silent = null;
  window = await desktop.open(service, { answer: async (url, send) => (silent?.path.test(url) ? silent.gateway() : send()) });
  const { activation, state } = window;
  for (const gateway of gateways) {
    silent = { gateway, path: /\/auth\/sign-in$/u };
    await activation.beginSignIn();
    assert.deepEqual([state().status, state().unanswered], ["signed-out", true]);
    silent = null;
    await activation.beginSignIn();
    assert.deepEqual([state().status, state().unanswered], ["signing-in", false]);
    silent = { gateway, path: /\/auth\/sign-in\/./u };
    await activation.enterSignInCode("ABCD-EFGH");
    assert.deepEqual([state().status, state().unanswered], ["signing-in", true], "and the sign-in goes on");
    silent = null;
    activation.cancelSignIn();
  }
  // The Controller's own word about the identity provider is an answer.
  provider.state.outage = "down";
  await activation.beginSignIn();
  assert.deepEqual([state().unanswered, /identity provider/u.test(state().lastError)], [false, true]);
});

test("a window that started without the Controller takes it up when it answers, with what it kept", async (t) => {
  const service = await startController(t);
  const desktop = installDesktop(t);
  let window = await desktop.open(service);
  await signIn(window);
  window.close();

  let instead = () => Promise.reject(new TypeError("offline"));
  const answer = (_url, send) => (instead ? instead() : send());
  window = await desktop.open(service, { answer });
  assert.deepEqual([window.state().status, window.state().unanswered], ["unavailable", true]);
  await window.activation.readConfiguration();
  assert.equal(window.state().status, "unavailable");
  instead = null;
  await Promise.all([window.activation.readConfiguration(), window.activation.readConfiguration()]);
  assert.deepEqual([window.state().status, window.state().user?.name, window.state().unanswered], ["signed-in", ALICE.name, false]);
  assert.equal(window.requests.filter(({ url }) => url.endsWith("/auth/session")).length, 1, "once");
  await window.activation.signOut();
  window.close();

  // Without a session it waits for the sign-in, and a folder that serves no Kiroshi is not asked again.
  for (const [status, body] of [[503, ""], [200, '{"kind":"kiroshi-service-']]) {
    instead = () => Promise.resolve(new Response(body, { status, headers: { "Content-Type": "application/json" } }));
    window = await desktop.open(service, { answer });
    assert.equal(window.state().unanswered, true);
    instead = null;
    await window.activation.readConfiguration();
    assert.equal(window.state().status, "signed-out");
    window.close();
  }
  for (const [status, type, body] of [[404, "text/plain", ""], [200, "text/html", "<!doctype html>"]]) {
    instead = () => Promise.resolve(new Response(body, { status, headers: { "Content-Type": type } }));
    window = await desktop.open(service, { answer });
    assert.deepEqual([window.state().status, window.state().unanswered], ["unavailable", false]);
    window.close();
  }
});
