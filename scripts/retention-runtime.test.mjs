// Tests the retention runtime in derivation/web/kiroshi/retention.ts against a small fake document,
// for what Node can show: which preloads and fetches it makes, what it counts as retained, and how
// the stylesheet fallback answers preload errors. The browser outage check runs it in Chromium.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { test } from "node:test";

const MODULE = new URL("../derivation/web/kiroshi/retention.ts", import.meta.url).href;
let fresh = 0;

/**
 * A document whose links load or fail as `outcomes` says, keyed by URL, and a fetch that answers
 * from `stylesheets`. `existing` lists links already in the head: { rel, href, sheet }.
 */
function fakeBrowser({ outcomes = {}, stylesheets = {}, existing = [] }) {
  const appended = [];
  const fetched = [];
  const head = {
    appendChild(element) {
      appended.push(element);
      if (element.rel === "modulepreload") {
        const outcome = outcomes[element.href] ?? "load";
        queueMicrotask(() => element.listeners[outcome]?.forEach((listener) => listener()));
      }
      return element;
    },
  };
  const document = {
    baseURI: "https://app.invalid/",
    head,
    createElement: (tag) => ({ tag, rel: "", href: "", crossOrigin: null, dataset: {}, textContent: "", listeners: {}, addEventListener(type, listener) {
      (this.listeners[type] ??= []).push(listener);
    } }),
    querySelectorAll: (selector) => existing.filter((link) => selector.includes(`"${link.rel}"`)),
  };
  const window = { requestIdleCallback: (callback) => setTimeout(callback, 0) };
  globalThis.window = window;
  globalThis.document = document;
  globalThis.fetch = async (url) => {
    fetched.push(url);
    if (!(url in stylesheets)) return { ok: false, status: 502, text: async () => "" };
    return { ok: true, status: 200, text: async () => stylesheets[url] };
  };
  return { appended, fetched, window };
}

async function load() {
  fresh += 1;
  return import(`${MODULE}?case=${fresh}`);
}

const data = (js, css = []) => ({ version: 1, release: "v-test", retain: { js, css } });

test("preloads every chunk itself, even one an earlier link failed or still loads", async () => {
  const browser = fakeBrowser({
    existing: [
      { rel: "modulepreload", href: "https://app.invalid/assets/failed-link.js" },
      { rel: "modulepreload", href: "https://app.invalid/assets/pending-link.js" },
    ],
  });
  const retention = await load();
  const status = await retention.startRetention(data(["/assets/failed-link.js", "/assets/pending-link.js", "/assets/new.js"]));
  assert.deepEqual(
    browser.appended.map((element) => [element.rel, element.href]),
    [
      ["modulepreload", "https://app.invalid/assets/failed-link.js"],
      ["modulepreload", "https://app.invalid/assets/pending-link.js"],
      ["modulepreload", "https://app.invalid/assets/new.js"],
    ],
  );
  assert.deepEqual([status.state, status.js.retained, status.js.total, status.js.failed], ["complete", 3, 3, []]);
});

test("reports a chunk whose preload fails, and does not count it", async () => {
  fakeBrowser({ outcomes: { "https://app.invalid/assets/broken.js": "error" } });
  const retention = await load();
  const status = await retention.startRetention(data(["/assets/ok.js", "/assets/broken.js"]));
  assert.deepEqual([status.state, status.js.retained, status.js.failed], ["incomplete", 1, ["/assets/broken.js"]]);
});

test("counts a stylesheet only when the document applied it or its copy is held", async () => {
  const browser = fakeBrowser({
    existing: [
      { rel: "stylesheet", href: "https://app.invalid/assets/applied.css", sheet: {} },
      { rel: "stylesheet", href: "https://app.invalid/assets/failed.css", sheet: null },
    ],
    stylesheets: { "https://app.invalid/assets/failed.css": "a{color:red}" },
  });
  const retention = await load();
  const status = await retention.startRetention(data([], ["/assets/applied.css", "/assets/failed.css", "/assets/unavailable.css"]));
  assert.deepEqual(browser.fetched, ["https://app.invalid/assets/failed.css", "https://app.invalid/assets/unavailable.css"]);
  assert.deepEqual([status.state, status.css.retained, status.css.failed], ["incomplete", 2, ["/assets/unavailable.css"]]);
});

test("answers a held stylesheet's failure and leaves every other preload error to the chunk guard", async () => {
  const browser = fakeBrowser({ stylesheets: { "https://app.invalid/assets/view.css": "a{background:url(img.png)}" } });
  const retention = await load();
  await retention.startRetention(data([], ["/assets/view.css"]));
  const hook = browser.window[retention.PRELOAD_ERROR_HOOK];
  const event = (message) => ({ payload: new Error(message), prevented: false, stopped: false, preventDefault() {
    this.prevented = true;
  }, stopImmediatePropagation() {
    this.stopped = true;
  } });
  const other = event("Unable to preload CSS for https://app.invalid/assets/other.css");
  const script = event("Failed to fetch dynamically imported module: https://app.invalid/assets/view.js");
  const held = event("Unable to preload CSS for https://app.invalid/assets/view.css");
  hook(other);
  hook(script);
  hook(held);
  assert.deepEqual([other.prevented, other.stopped, script.prevented, script.stopped, held.prevented, held.stopped], [false, false, false, false, true, true]);
  const styles = browser.appended.filter((element) => element.tag === "style");
  assert.deepEqual(styles.map((style) => [style.dataset.kiroshiRetainedCss, style.textContent]), [["/assets/view.css", "a{background:url(https://app.invalid/assets/img.png)}"]]);
  assert.deepEqual(retention.retentionStatus().fallbacks, ["/assets/view.css"]);
});
