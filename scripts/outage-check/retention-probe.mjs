// Runs the retention runtime from derivation/web/kiroshi/retention.ts in Chromium against a small
// synthetic origin, for the cases the app cannot set up on demand: a chunk whose earlier preload
// link failed or is still loading, a chunk unavailable while retention runs, and stylesheet
// failures retention does and does not hold. The outage check calls it; see outage-check.mjs.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";

const PAGE = `<!doctype html><div id="probe">probe</div><script>
window.addEventListener("vite:preloadError", (event) => window.__kiroshiPreloadError?.(event));
window.addEventListener("vite:preloadError", () => { window.reachedChunkGuard = (window.reachedChunkGuard ?? 0) + 1; });
</script>`;

export async function runRetentionProbe(chromium, retentionSource) {
  const runtime = stripTypeScriptTypes(readFileSync(retentionSource, "utf8"));
  const state = { offline: false, delays: {}, requests: [] };
  const server = createServer((request, response) => {
    const path = new URL(request.url, "http://probe.invalid").pathname;
    if (path === "/retention.js") return response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end(runtime);
    if (!path.startsWith("/assets/")) return response.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    state.requests.push({ path, offline: state.offline });
    if (state.offline) return response.writeHead(502).end("offline");
    const send = () =>
      path.endsWith(".css")
        ? response.writeHead(200, { "content-type": "text/css", "cache-control": "no-store" }).end("#probe { color: rgb(1, 2, 3) }")
        : response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" }).end(`window.evaluated = [...(window.evaluated ?? []), ${JSON.stringify(path)}]; export const loaded = true;`);
    if (state.delays[path]) setTimeout(send, state.delays[path]);
    else send();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });
  const cases = [];
  const record = (name, passed, observed) => cases.push({ name, result: passed ? "passed" : "failed", observed });
  const page = async () => {
    const tab = await browser.newPage();
    await tab.goto(origin);
    return tab;
  };
  const retain = (tab, js, css) => tab.evaluate(async ([scripts, sheets]) => (await import("/retention.js")).startRetention({ version: 1, release: "probe", retain: { js: scripts, css: sheets } }), [js, css]);
  const importWhileOffline = async (tab, path) => {
    state.offline = true;
    const before = state.requests.length;
    const outcome = await tab.evaluate(async (target) => import(target).then((module) => ({ loaded: module.loaded }), (error) => ({ error: String(error.message) })), path);
    state.offline = false;
    return { ...outcome, requests: state.requests.slice(before).map((entry) => entry.path) };
  };
  const addLink = (tab, path) =>
    tab.evaluate(
      (href) =>
        new Promise((resolve) => {
          const link = Object.assign(document.createElement("link"), { rel: "modulepreload", crossOrigin: "", href });
          link.addEventListener("load", () => resolve("load"), { once: true });
          link.addEventListener("error", () => resolve("error"), { once: true });
          document.head.appendChild(link);
          setTimeout(() => resolve("pending"), 200);
        }),
      path,
    );
  try {
    {
      const tab = await page();
      const status = await retain(tab, ["/assets/lazy.js"], ["/assets/lazy.css"]);
      const held = await tab.evaluate(() => ({ evaluated: window.evaluated ?? [], color: getComputedStyle(document.getElementById("probe")).color }));
      const imported = await importWhileOffline(tab, "/assets/lazy.js");
      record("retains a chunk and a stylesheet without running or applying them, and serves the chunk with no request while offline", status.state === "complete" && held.evaluated.length === 0 && held.color !== "rgb(1, 2, 3)" && imported.loaded === true && imported.requests.length === 0, { status: status.state, held, imported });
      await tab.close();
    }
    {
      const tab = await page();
      state.offline = true;
      const link = await addLink(tab, "/assets/failed-link.js");
      state.offline = false;
      const status = await retain(tab, ["/assets/failed-link.js"], []);
      const imported = await importWhileOffline(tab, "/assets/failed-link.js");
      record("retains a chunk whose earlier preload link failed", link === "error" && status.state === "complete" && status.js.retained === 1 && imported.loaded === true && imported.requests.length === 0, { link, status: status.state, retained: status.js.retained, imported });
      await tab.close();
    }
    {
      const tab = await page();
      state.delays["/assets/pending-link.js"] = 1500;
      const link = await addLink(tab, "/assets/pending-link.js");
      const status = await retain(tab, ["/assets/pending-link.js"], []);
      delete state.delays["/assets/pending-link.js"];
      const imported = await importWhileOffline(tab, "/assets/pending-link.js");
      record("waits for a chunk whose preload link is still loading", link === "pending" && status.state === "complete" && imported.loaded === true && imported.requests.length === 0, { link, status: status.state, imported });
      await tab.close();
    }
    {
      const tab = await page();
      state.offline = true;
      const status = await tab.evaluate(async () => (await import("/retention.js")).startRetention({ version: 1, release: "probe", retain: { js: ["/assets/down.js"], css: ["/assets/down.css"] } }));
      state.offline = false;
      record("reports a chunk and a stylesheet unavailable while retention runs as failed", status.state === "incomplete" && status.js.failed.includes("/assets/down.js") && status.css.failed.includes("/assets/down.css") && status.js.retained === 0, { state: status.state, js: status.js, css: status.css });
      await tab.close();
    }
    {
      const tab = await page();
      await retain(tab, [], ["/assets/held.css"]);
      const outcome = await tab.evaluate(() => {
        const fire = (url) => {
          const event = new Event("vite:preloadError", { cancelable: true });
          event.payload = new Error(`Unable to preload CSS for ${location.origin}${url}`);
          window.dispatchEvent(event);
          return event.defaultPrevented;
        };
        const held = fire("/assets/held.css");
        const heldGuard = window.reachedChunkGuard ?? 0;
        const other = fire("/assets/other.css");
        return { held, heldGuard, other, otherGuard: (window.reachedChunkGuard ?? 0) - heldGuard, color: getComputedStyle(document.getElementById("probe")).color };
      });
      record("answers only a held stylesheet's failure and leaves any other to the chunk guard", outcome.held && outcome.heldGuard === 0 && !outcome.other && outcome.otherGuard === 1 && outcome.color === "rgb(1, 2, 3)", outcome);
      await tab.close();
    }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
  return cases;
}
