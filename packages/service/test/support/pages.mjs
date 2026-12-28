// A person's browser window on the Controller's pages about plugins, in a small fake DOM against a running
// Controller.
import assert from "node:assert/strict";

import { createPluginPages } from "../../src/extensions/ui/plugin-pages.js";
import { fakeDocument, FakeElement } from "./fake-dom.mjs";
import { waitFor } from "./policy-helpers.mjs";

/** Words an owner meets under **Advanced** alone. */
const ADVANCED_WORDS = /\b(polic(y|ies)|bindings?|pin(s|ned)?|layers?|revisions?)\b/iu;

/** A browser window of a person on the plugin pages, with everything it showed checked for words it must not say. */
export async function openWindow(t, controller, session) {
  const page = new FakeElement("main");
  /** Everything the page said since it opened, also what the next answer replaced at once. */
  const said = [];
  page.replaceChildren = (...children) => {
    FakeElement.prototype.replaceChildren.apply(page, children);
    said.push(page.textContent);
  };
  /** How many answers the page waits for. It can still read when a test ends, and needs its document until then. */
  let waiting = 0;
  t.after(() => waitFor(() => waiting === 0, { label: "the page is done" }));
  const find = (id) => [...page.all(), ...document.body.all()].find((element) => element.id === id) ?? null;
  const globals = { document: fakeDocument(find), location: { pathname: "/controller", search: "" }, history: { state: null, replaceState() {} } };
  for (const [name, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name]));
  }
  const { document } = globals;
  const sent = [];
  let configuration;
  const read = async () => ({ body: configuration } = await controller.api("configuration", { session }));
  await read();
  const pages = createPluginPages({
    page,
    async api(path, options) {
      if (window.offline) throw new TypeError("fetch failed");
      sent.push({ path, ...options });
      waiting += 1;
      try {
        if (path === window.held?.path) await window.held.until;
        const { status, body } = await controller.api(path, { ...options, session });
        return { status, ok: status < 400, body };
      } finally {
        waiting -= 1;
      }
    },
    configuration: () => configuration,
    navigate: (address, { state = null } = {}) => void window.go(address, state),
    showToast() {},
  });
  const elements = () => [...page.all(), ...document.body.all()];
  const window = {
    sent,
    said,
    text: () => [page, document.body].map(({ textContent }) => textContent).join(" "),
    find: (tag, text) => elements().find(({ tagName, textContent, hidden }) => tagName === tag && !hidden && textContent.includes(text)),
    byId: find,
    /** Waits for the page to say something, and checks everything it says. */
    async says(...texts) {
      await waitFor(() => texts.every((text) => window.text().includes(text)), { label: `“${texts.join("”, “")}”` }).catch((error) => {
        throw new Error(`${error.message} The page says: ${window.text()}`);
      });
      assert.doesNotMatch(window.text(), ADVANCED_WORDS);
    },
    async go(address, state = null) {
      Object.assign(globals.history, { state });
      Object.assign(globals.location, { pathname: address });
      await read();
      await pages.open(address);
    },
    follow: (text) => window.go(window.find("a", text).attributes.href),
    press: (text) => window.find("button", text).press(),
    refresh: async () => (await read(), pages.refresh()),
    hear: () => pages.refresh(),
    /** Keeps the answers to a request back until the function this returns is called. */
    hold(path) {
      const { promise, resolve } = Promise.withResolvers();
      window.held = { path, until: promise };
      return () => {
        window.held = null;
        resolve();
      };
    },
  };
  await window.go("/controller");
  return window;
}
