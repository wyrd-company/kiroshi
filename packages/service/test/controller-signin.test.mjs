// Signing in on the Controller's page: its own scripts, run in a small fake DOM against a real
// service and a synthetic provider, with a tab that follows every redirect as a browser does.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { freePort, startSignedIn } from "./support/extensions.mjs";
import { fakeDocument, FakeElement, fakeWindow } from "./support/fake-dom.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-page-signin-"));
let provider;
let service;
before(async () => {
  const port = await freePort();
  provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [`http://127.0.0.1:${port}/oauth/callback`] } } });
  service = await startSignedIn({ scratch, provider, port });
});
after(async () => {
  await service.stop();
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

const SESSION = "kiroshi.controller.session";
const ATTEMPT = "kiroshi.controller.sign-in";
const SCRIPTS = { "/controller": "app.js", "/controller/signed-in": "signed-in.js" };
const realFetch = globalThis.fetch;
let instances = 0;

/** Waits until a page has nothing left to do: no request running and its last answer handled. */
async function idle(page) {
  for (let quiet = 0; quiet < 5; quiet += 1) {
    await new Promise((done) => setTimeout(done, 2));
    if (page.running > 0) quiet = -1;
  }
}

/** A tab with its own sessionStorage. `visit` follows an address to the page it ends on, and `press` clicks there. */
function openTab() {
  const stored = new Map();
  const tab = {
    stored,
    page: null,
    element: (id) => tab.page.elements.get(id) ?? tab.page.elements.set(id, new FakeElement()).get(id),
    async visit(address) {
      let next = new URL(address);
      while (next !== null) {
        if (next.origin === provider.issuer || next.pathname === "/oauth/callback") {
          const response = await realFetch(next, { redirect: "manual" });
          assert.equal(response.status, 302, `${next.pathname} sends the browser on`);
          next = new URL(response.headers.get("location"));
        } else {
          await tab.load(next);
          next = tab.page.goesTo;
        }
      }
      return tab.page.address.href;
    },
    async load(address) {
      const page = { address: new URL(address), elements: new Map(), requests: [], running: 0, goesTo: null, socket: null };
      tab.page = page;
      Object.assign(globalThis, {
        document: fakeDocument(tab.element),
        window: fakeWindow(),
        sessionStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) },
        history: { replaceState: (_state, _title, path) => (page.address = new URL(path, page.address)) },
        location: { get href() { return page.address.href; }, get hash() { return page.address.hash; }, get pathname() { return page.address.pathname; }, replace: (to) => (page.goesTo = new URL(to, page.address)) },
        WebSocket: class extends FakeElement {
          constructor() {
            super();
            page.socket = this;
          }
          send() {}
          close() {}
        },
        async fetch(path, options) {
          page.requests.push({ path, from: page.address.href });
          page.running += 1;
          try {
            return await realFetch(new URL(path, page.address), { ...options, headers: { Origin: page.address.origin, ...options.headers } });
          } finally {
            page.running -= 1;
          }
        },
      });
      tab.element("personal-layer-editor").hidden = true;
      await import(`../src/extensions/ui/${SCRIPTS[page.address.pathname]}?tab=${(instances += 1)}`);
      await idle(page);
    },
    /** Clicks and follows where the page goes, if it goes anywhere. */
    async press(id) {
      const { page } = tab;
      await tab.element(id).listeners.get("click")();
      await idle(page);
      return page.goesTo === null ? page.address.href : tab.visit(page.goesTo);
    },
  };
  return tab;
}

const signInCount = () => service.events.filter(({ event }) => event === "sign-in-started").length;

test("opening a page without a session ends on that page signed in, with nothing pressed and no value left in an address", async () => {
  const asked = `${service.origin}/controller?from=desktop#an-update`;
  const tab = openTab();
  await tab.load(asked);
  const { attemptId, secret, returnTo } = JSON.parse(tab.stored.get(ATTEMPT));
  assert.equal(returnTo, asked);
  assert.ok(!tab.page.goesTo.href.includes(secret), "the secret stays in the tab");
  assert.ok(!tab.page.goesTo.href.includes(attemptId));

  const loaded = [];
  const { load } = tab;
  tab.load = async (address) => (loaded.push(new URL(address)), await load(address), loaded.at(-1).page = tab.page);
  assert.equal(await tab.visit(tab.page.goesTo), asked);
  assert.deepEqual(loaded.map(({ pathname }) => pathname), ["/controller/signed-in", "/controller"]);
  const [signedIn] = loaded;
  assert.match(signedIn.hash, new RegExp(`^#${attemptId}\\.[\\w-]{43}$`, "u"));
  assert.deepEqual(signedIn.page.requests.map(({ path, from }) => [path, from]), [[`/api/auth/sign-in/${attemptId}`, `${service.origin}/controller/signed-in`]], "the fragment is gone before the first request");
  assert.match(tab.stored.get(SESSION), /^kiroshi_/u);
  assert.equal(tab.stored.has(ATTEMPT), false);
  assert.equal(tab.element("account-name").textContent, "Alice Example");

  // A reload keeps the session. A tab whose session has ended signs in again when it is opened.
  const before = signInCount();
  await tab.visit(asked);
  assert.equal(signInCount(), before);
  tab.stored.set(SESSION, "kiroshi_ended");
  assert.equal(await tab.visit(asked), asked);
  assert.equal(signInCount(), before + 1);
  assert.notEqual(tab.stored.get(SESSION), "kiroshi_ended");
});

test("after signing out, and when a session ends in an open page, the page waits for the button", async () => {
  const tab = openTab();
  const address = await tab.visit(`${service.origin}/controller`);
  const before = signInCount();
  // The Controller closes the page's event socket with the session, before the page has its answer.
  const { fetch } = globalThis;
  globalThis.fetch = async (path, options) => {
    const answer = await fetch(path, options);
    if (path === "/api/auth/sign-out") tab.page.socket.listeners.get("close")();
    return answer;
  };
  assert.equal(await tab.press("sign-out-btn"), address);
  assert.deepEqual([tab.element("start-signin-btn").hidden, tab.element("signin-progress").hidden, tab.element("signin-error").hidden, tab.stored.size], [false, true, true, 0]);
  assert.equal(signInCount(), before, "the page did not sign in again by itself");
  assert.equal(await tab.press("start-signin-btn"), address);
  assert.equal(tab.element("account-name").textContent, "Alice Example");

  await service.api("auth/sign-out", { method: "POST", session: tab.stored.get(SESSION) });
  tab.page.socket.listeners.get("message")({ data: JSON.stringify({ type: "error" }) });
  await idle(tab.page);
  assert.equal(tab.page.goesTo, null);
  assert.equal(tab.element("signin-error").textContent, "Your session ended. Sign in again.");
  assert.equal(tab.element("plugins-view").hidden, true);
  assert.equal(tab.element("management-view").hidden, true);
});

test("a tab that did not start the sign-in changes nothing and offers to start again", async () => {
  const theirs = openTab();
  await theirs.load(`${service.origin}/controller`);
  const back = await realFetch(await provider.authorize(theirs.page.goesTo), { redirect: "manual" });
  const link = back.headers.get("location");

  // With no attempt, and with an attempt of its own that waits.
  const mine = openTab();
  await mine.load(link);
  assert.deepEqual([mine.page.requests.length, mine.stored.size, mine.page.goesTo], [0, 0, null]);
  assert.equal(mine.page.address.href, `${service.origin}/controller/signed-in`);
  assert.equal(mine.element("signed-in-problem").textContent, "No sign-in is waiting in this tab.");
  assert.equal(mine.element("signed-in-retry").hidden, false);
  await mine.load(`${service.origin}/controller`);
  const waiting = new Map(mine.stored);
  await mine.load(link);
  assert.deepEqual([mine.page.requests.length, mine.stored], [0, waiting]);
  assert.equal(await mine.press("signed-in-retry"), `${service.origin}/controller`);
  assert.match(mine.stored.get(SESSION), /^kiroshi_/u);

  assert.equal(await theirs.visit(link), `${service.origin}/controller`, "the value still works in the tab that started it");
});

test("a cancelled sign-in and an unreachable provider are explained beside the button", async () => {
  const asked = `${service.origin}/controller#asked`;
  const tab = openTab();
  provider.state.deny = true;
  assert.equal(await tab.visit(asked), `${service.origin}/controller/signed-in`);
  provider.state.deny = false;
  assert.equal(tab.element("signed-in-problem").textContent, "The sign-in was cancelled. Nothing changed.");
  assert.equal(await tab.press("signed-in-retry"), asked, "trying again still ends on the page the person asked for");

  const port = await freePort();
  const down = await startSignedIn({ scratch, provider: { issuer: `http://127.0.0.1:${await freePort()}` }, port });
  try {
    const offline = openTab();
    assert.equal(await offline.visit(`${down.origin}/controller`), `${down.origin}/controller`);
    assert.match(offline.element("signin-error").textContent, /identity provider cannot be reached/u);
    assert.deepEqual([offline.element("signin-error").hidden, offline.element("start-signin-btn").hidden], [false, false]);
  } finally {
    await down.stop();
  }
});
