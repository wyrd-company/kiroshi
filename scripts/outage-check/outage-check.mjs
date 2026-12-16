#!/usr/bin/env node
// The on-demand asset check: compares a Kiroshi build with the stock reference of the same release
// in a browser, against unmodified T3 Code servers of that release with synthetic projects.
//
// For each build it starts fresh servers and pairs a fresh browser profile, measures cold starts,
// then walks every route of the app's route tree and a set of lazy panels, checking each one's
// intended content: the stock build with its assets served, as the reference, and both builds with
// the asset server down. During the outage it records document loads, Vite preload errors, the
// stock error and unavailable pages, every failed request and a screenshot per step; afterwards it
// retries every feature that failed, first in the loaded document and then after one reload. It also compares a terminal opened before the outage with one
// opened during it, renders a failed start, imports every retained chunk during the outage, and
// runs the retention runtime in Chromium for failed, pending and unavailable chunks.
// summary.mjs decides the results. See derivation/README.md.
//
//   node scripts/outage-check/outage-check.mjs --input release-inputs/v0.1.16.json \
//     --kiroshi <kiroshi build dir> --stock <stock reference dir> \
//     --server-archive <t3-<version>-linux-x64.tar.gz> --out <evidence dir> [--runs 3] \
//     [--steps <regex>]
//
// --steps walks only the steps whose id matches, to try a change quickly. Such a run cannot pass.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { loadReleaseInput } from "../release-input.mjs";
import { upstreamCiRecord } from "../upstream-build.mjs";
import { startAssetServer } from "./proxy.mjs";
import { runRetentionProbe } from "./retention-probe.mjs";
import { summarize } from "./summary.mjs";
import { openNewTerminal, result, runInTerminal } from "./terminal.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const kiroshiRoot = resolve(here, "..", "..");
const { values: options } = parseArgs({
  options: {
    input: { type: "string" },
    kiroshi: { type: "string" },
    stock: { type: "string" },
    "server-archive": { type: "string" },
    out: { type: "string" },
    runs: { type: "string", default: "3" },
    container: { type: "string", default: "kiroshi-outage-check" },
    port: { type: "string", default: "18774" },
    // The server image tag. The default names the Dockerfile and archive digest, so runs that
    // must not replace a shared tag pass their own.
    image: { type: "string" },
    steps: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
if (options.help || !options.input || !options.kiroshi || !options.stock || !options["server-archive"] || !options.out) {
  process.stdout.write("Usage: node scripts/outage-check/outage-check.mjs --input <release input> --kiroshi <dir> --stock <dir> --server-archive <file> --out <dir> [--runs 3] [--steps <regex>] [--container <name>] [--port <port>] [--image <tag>]\n");
  process.exit(options.help ? 0 : 2);
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const progress = (message) => process.stderr.write(`${message}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const run = (command, args, extra = {}) =>
  execFileSync(command, args, { encoding: "utf8", stdio: [extra.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...extra }).trim();

const out = resolve(options.out);
mkdirSync(join(out, "shots"), { recursive: true });
const work = join(out, "work");
const input = loadReleaseInput(resolve(options.input));
const builds = { stock: resolve(options.stock), kiroshi: resolve(options.kiroshi) };
const results = { kind: "kiroshi-outage-check", result: "failed", startedAt: new Date().toISOString(), input: { tag: input.tag, commit: input.commit, version: input.version }, stepsFilter: options.steps ?? null, provenance: {}, server: {}, builds: {}, checks: [] };
const stepFilter = options.steps ? new RegExp(options.steps, "u") : null;

// Ties the run to its inputs before anything runs.
function provenance() {
  const revision = run("git", ["-C", kiroshiRoot, "rev-parse", "HEAD"]);
  const dirty = run("git", ["-C", kiroshiRoot, "status", "--porcelain", "--untracked-files=no"]);
  const inputSha256 = sha256(readFileSync(resolve(options.input)));
  const reports = Object.fromEntries(Object.entries(builds).map(([name, dir]) => [name, JSON.parse(readFileSync(join(dir, "report.json"), "utf8"))]));
  const problems = [];
  if (reports.stock.kind !== "stock-reference" || reports.stock.result !== "passed") problems.push(`${builds.stock} is not a passing stock reference`);
  if (reports.kiroshi.kind !== "kiroshi-build" || reports.kiroshi.result !== "passed") problems.push(`${builds.kiroshi} is not a passing Kiroshi build`);
  for (const [name, report] of Object.entries(reports)) if (report.inputSha256 !== inputSha256) problems.push(`the ${name} build used a different release input`);
  if (reports.stock.output?.canonicalSha256 !== input.reference.canonicalSha256) problems.push("the stock build differs from the reference the release input records");
  for (const [name, dir] of Object.entries(builds)) {
    const listing = readFileSync(join(dir, "dist.sha256"), "utf8");
    if (sha256(listing) !== reports[name].output.sha256) problems.push(`${name} dist.sha256 differs from its report`);
    try {
      run("sha256sum", ["--check", "--strict", "--quiet"], { cwd: reports[name].output.directory, input: listing });
    } catch {
      problems.push(`the ${name} build folder no longer matches its dist.sha256`);
    }
  }
  const asset = input.server.assets["linux-x64"];
  const archive = readFileSync(resolve(options["server-archive"]));
  if (sha256(archive) !== asset.sha256 || archive.length !== asset.size) problems.push(`${options["server-archive"]} is not the verified ${asset.name}`);
  results.provenance = {
    kiroshiRevision: revision,
    kiroshiDirty: dirty !== "",
    inputSha256,
    stock: { revision: reports.stock.kiroshi.revision, canonicalSha256: reports.stock.output.canonicalSha256, upstreamCi: upstreamCiRecord(reports.stock.upstreamCi) },
    kiroshi: { revision: reports.kiroshi.kiroshi.revision, dirty: reports.kiroshi.kiroshi.dirty, canonicalSha256: reports.kiroshi.output.canonicalSha256, sourceTree: reports.kiroshi.sourceDifference.tree, upstreamCi: upstreamCiRecord(reports.kiroshi.upstreamCi) },
    server: { name: asset.name, sha256: asset.sha256, size: asset.size },
  };
  results.checks.push({ name: "provenance", result: problems.length === 0 ? "passed" : "failed", detail: problems.join("; ") || `stock ${reports.stock.output.canonicalSha256.slice(0, 12)}, Kiroshi ${reports.kiroshi.output.canonicalSha256.slice(0, 12)} at ${reports.kiroshi.kiroshi.revision.slice(0, 12)}` });
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return reports;
}

/** Builds the server image from the verified archive, labelled with its digest. */
function buildServerImage() {
  const asset = input.server.assets["linux-x64"];
  const context = join(work, "server-context");
  mkdirSync(context, { recursive: true });
  copyFileSync(resolve(options["server-archive"]), join(context, asset.name));
  const image = options.image ?? `kiroshi-outage-server:${sha256(readFileSync(join(here, "Dockerfile")) + asset.sha256).slice(0, 12)}`;
  progress(`==> build ${image} from the verified ${asset.name}`);
  run("docker", ["build", "-q", "-f", join(here, "Dockerfile"), "--build-arg", `SERVER_ASSET=${asset.name}`, "--build-arg", `SERVER_SHA256=${asset.sha256}`, "-t", image, context]);
  results.server.image = image;
  results.server.imageId = run("docker", ["image", "inspect", "-f", "{{.Id}}", image]);
  return image;
}

/** Starts fresh servers with fresh synthetic projects, so each build meets the same fixtures. */
function startServer(image, name) {
  const container = `${options.container}-${name}`;
  progress(`==> start fresh servers for the ${name} build`);
  try {
    run("docker", ["rm", "-f", container]);
  } catch {}
  run("docker", ["run", "-d", "--name", container, "--hostname", "kiroshi-synthetic", "-p", `127.0.0.1:${options.port}:3773`, "-v", `${join(builds.kiroshi, "source")}:/work/t3code:ro`, "-v", `${here}:/harness:ro`, image, "/harness/start-server.sh"]);
  const deadline = Date.now() + 240_000;
  while (!run("docker", ["logs", container]).includes("outage-check server ready")) {
    if (Date.now() > deadline || run("docker", ["inspect", "-f", "{{.State.Running}}", container]) !== "true") throw new Error(`the server did not start:\n${run("docker", ["logs", container])}`);
    execFileSync("sleep", ["1"]);
  }
  const exec = (...args) => run("docker", ["exec", container, ...args]);
  const fixtures = JSON.parse(exec("cat", "/home/node/fixtures.json"));
  if (fixtures.primary.serverVersion !== input.version || fixtures.linked.serverVersion !== input.version || !fixtures.links.includes("reachable")) throw new Error(`the servers are not ready: ${JSON.stringify(fixtures)}`);
  return {
    container,
    fixtures,
    pair: () => /Token: (\S+)/u.exec(exec("/opt/t3/t3", "pair", "--ttl", "5m", "--base-dir", "/home/node/t3home"))[1],
    read: (path) => exec("sh", "-c", `cat ${path} 2>/dev/null || true`),
    stop: () => run("docker", ["rm", "-f", container]),
  };
}

async function loadPlaywright() {
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(builds.kiroshi, "cache", "ms-playwright");
  return (await import(pathToFileURL(join(builds.kiroshi, "source", "apps", "web", "node_modules", "playwright", "index.mjs")).href)).chromium;
}

// Recorded in every page before its scripts run: the first render, the splash notice, document
// loads and every Vite preload error, through a listener added before any of the app's own.
const INIT_SCRIPT = `(() => {
  const state = { firstRender: null, splashNotice: null, preloadErrors: [] };
  Object.defineProperty(window, "__outageCheck", { value: state });
  window.addEventListener("vite:preloadError", (event) => {
    const payload = event.payload;
    state.preloadErrors.push({ at: performance.now(), message: payload instanceof Error ? payload.message : String(payload) });
  });
  const observer = new MutationObserver(() => {
    if (state.firstRender === null && document.getElementById("root") && !document.getElementById("boot-shell")) {
      state.firstRender = performance.now();
      observer.disconnect();
    }
  });
  document.addEventListener("DOMContentLoaded", () => {
    state.splashNotice = document.getElementById("kiroshi-boot-notice")?.textContent ?? null;
    observer.observe(document.getElementById("root") ?? document.documentElement, { childList: true, subtree: true });
  });
})();`;

async function launch(chromium, profile) {
  const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1440, height: 900 }, args: ["--disable-extensions"] });
  await context.addInitScript(INIT_SCRIPT);
  const page = context.pages()[0] ?? (await context.newPage());
  const events = { loads: 0, consoleErrors: [], pageErrors: [] };
  page.on("load", () => (events.loads += 1));
  page.on("console", (message) => message.type() === "error" && events.consoleErrors.push(message.text().slice(0, 300)));
  page.on("pageerror", (error) => events.pageErrors.push(String(error.message).slice(0, 300)));
  return { context, page, events };
}

const waitForApp = (page, timeout = 60_000) => page.waitForFunction(() => window.__outageCheck?.firstRender !== null && !document.getElementById("boot-shell"), null, { timeout });

async function waitForSettled(page, name) {
  if (name === "kiroshi") {
    await page.waitForFunction(() => ["complete", "incomplete", "unavailable"].includes(window.__KIROSHI__?.retention().state), null, { timeout: 180_000, polling: 250 });
    return page.evaluate(() => window.__KIROSHI__.retention());
  }
  await page.waitForLoadState("networkidle", { timeout: 60_000 }).catch(() => undefined);
  return null;
}

/** Resident and proportional memory of the renderers of the browser that runs `profile`, from /proc. */
function rendererMemory(profile) {
  const processes = run("ps", ["-eo", "pid=,ppid=,args="])
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
    .filter(Boolean)
    .map(([, pid, ppid, args]) => ({ pid: Number(pid), ppid: Number(ppid), args }));
  const root = processes.find((entry) => entry.args.includes(`--user-data-dir=${profile}`) && !entry.args.includes("--type="));
  const descendants = new Set(root ? [root.pid] : []);
  for (let grew = true; grew; ) {
    grew = false;
    for (const entry of processes) if (descendants.has(entry.ppid) && !descendants.has(entry.pid)) (descendants.add(entry.pid), (grew = true));
  }
  let rss = 0;
  let pss = 0;
  let renderers = 0;
  for (const entry of processes.filter((candidate) => descendants.has(candidate.pid) && candidate.args.includes("--type=renderer"))) {
    try {
      const rollup = readFileSync(`/proc/${entry.pid}/smaps_rollup`, "utf8");
      rss += Number(/^Rss:\s+(\d+)/mu.exec(rollup)?.[1] ?? 0) * 1024;
      pss += Number(/^Pss:\s+(\d+)/mu.exec(rollup)?.[1] ?? 0) * 1024;
      renderers += 1;
    } catch {}
  }
  return { renderers, rss, pss };
}

const copyProfile = (profile, label) => {
  const copy = join(work, label);
  rmSync(copy, { recursive: true, force: true });
  cpSync(profile, copy, { recursive: true });
  return copy;
};

async function measure(chromium, name, base, profile, index) {
  const copy = copyProfile(profile, `${name}-measure-${index}`);
  const { context, page } = await launch(chromium, copy);
  const started = Date.now();
  await page.goto(`${base.origin}/`, { waitUntil: "commit" });
  await waitForApp(page);
  const timing = await page.evaluate(() => ({ firstRender: window.__outageCheck.firstRender, splashNotice: window.__outageCheck.splashNotice }));
  const retention = await waitForSettled(page, name);
  await sleep(5000);
  const attribution = await page.evaluate(() => {
    const label = document.querySelector("[data-kiroshi-unofficial]");
    const home = document.querySelector('a[aria-label="Kiroshi home"]');
    return { splash: null, sidebarLabel: Boolean(label && label.offsetParent && label.textContent.trim() === "unofficial"), sidebarDescription: home?.getAttribute("title") ?? null };
  });
  attribution.splash = timing.splashNotice;
  const cdp = await context.newCDPSession(page);
  await cdp.send("HeapProfiler.collectGarbage").catch(() => undefined);
  await cdp.send("Performance.enable");
  const metrics = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((metric) => [metric.name, metric.value]));
  const memory = rendererMemory(copy);
  const frontendRequests = base.log.filter((entry) => entry.at >= started).length;
  await context.close();
  rmSync(copy, { recursive: true, force: true });
  return {
    firstRenderMs: Math.round(timing.firstRender),
    retention: retention && { state: retention.state, js: retention.js.retained, css: retention.css.retained, failed: retention.js.failed.length + retention.css.failed.length, durationMs: Math.round(retention.finishedAt - retention.startedAt) },
    jsHeapUsed: metrics.JSHeapUsedSize,
    domNodes: metrics.Nodes,
    frontendRequests,
    attribution,
    ...memory,
  };
}

// In-app navigation as the router sees a back or forward step, without a document load.
const navigate = (page, path) =>
  page.evaluate((target) => {
    window.history.pushState(window.history.state, "", target);
    window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
  }, path);

// Text of the page, including shadow roots, where the diff and code views render.
const deepText = (page) =>
  page.evaluate(() => {
    const walk = (node) => [...node.childNodes].map((child) => (child.nodeType === 3 ? child.textContent : `${child.shadowRoot ? walk(child.shadowRoot) : ""}${walk(child)}`)).join(" ");
    return walk(document.body);
  });

async function keys(page, combo) {
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await page.keyboard.press(combo);
}

async function openFile(page, query) {
  await keys(page, "Control+p");
  await sleep(800);
  await page.keyboard.type(query, { delay: 30 });
  await sleep(1200);
  await page.keyboard.press("Enter");
}

/** Runs a shell command in the focused terminal; see terminal.mjs. */
const runCommand = (page, server, command, file, expected) => runInTerminal(page, server, command, file, expected, { errorText });

const visible = (page, selector) => page.evaluate((target) => [...document.querySelectorAll(target)].some((element) => element.getClientRects().length > 0), selector);
const errorText = async (page) => (/(Unable to load[^\n]{0,80}|Setting up fake worker failed[^\n]{0,80}|[^\n]{0,40}unavailable[^\n]{0,60}|could not[^\n]{0,60}|failed to[^\n]{0,60})/iu.exec(await deepText(page)) ?? [null])[0];

/** Fills each route's parameters from the fixtures; a route without fixtures stops the check. */
function routePaths(server) {
  const tree = readFileSync(join(builds.kiroshi, "source", "apps", "web", "src", "routeTree.gen.ts"), "utf8");
  const routes = [...new Set([...tree.matchAll(/fullPath: '([^']*)'/gu)].map((match) => match[1]))].sort((a, b) => (a === "/new" ? -1 : b === "/new" ? 1 : a < b ? -1 : 1));
  const { primary, linked } = server.fixtures;
  const values = {
    $environmentId: primary.environmentId,
    $threadId: encodeURIComponent(primary.threadId),
    $projectKey: `${primary.environmentId}:${primary.projectId}`,
    $viaEnvironmentId: primary.environmentId,
    $linkedEnvironmentId: linked.environmentId,
    $linkedThreadId: encodeURIComponent(linked.threadId),
  };
  return routes.map((route) => ({
    route,
    // A draft id exists only once the app creates the draft, so that route opens as a user opens
    // it: with the new-thread shortcut.
    newDraft: route === "/draft/$draftId",
    path: () => {
      return route.replace(/\$[A-Za-z]+/gu, (name) => {
        if (!(name in values)) throw new Error(`no fixture for ${name} in ${route}`);
        return values[name];
      });
    },
  }));
}

const normalize = (text, server) =>
  text
    .replaceAll(server.fixtures.primary.environmentId, "<environment>")
    .replaceAll(server.fixtures.linked.environmentId, "<linked-environment>")
    .replaceAll(encodeURIComponent(server.fixtures.primary.threadId), "<thread>")
    .replaceAll(encodeURIComponent(server.fixtures.linked.threadId), "<linked-thread>")
    .replaceAll(server.fixtures.primary.projectId, "<project>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, "<id>")
    .replace(/Kiroshi|T3 Code/gu, "<app>");

async function signature(page, server) {
  const raw = await page.evaluate(() => ({
    path: location.pathname,
    headings: [...document.querySelectorAll('h1,h2,[role="heading"],[role="dialog"] [data-slot="dialog-title"]')]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => element.innerText.trim().replace(/\s+/gu, " "))
      .filter(Boolean)
      .slice(0, 8),
  }));
  return { path: normalize(raw.path, server), headings: raw.headings.map((heading) => normalize(heading, server).replace(/\d+/gu, "#")) };
}

/** The walk: every route of the route tree, then lazy panels on the thread route, each with its check. */
// Each asset fetched at use that may fail in a step during the outage, as a path pattern, with the
// message the feature shows when that asset is the cause. A failed step counts as an exception
// only when a declared asset failed in it and the step showed that asset's message; any other
// failed request in a step fails the check. See summary.mjs.
const atUse = (asset, symptom = null) => ({ asset: asset.source, symptom: symptom?.source ?? null });
const GHOSTTY_WASM = /^\/assets\/ghostty-vt-[\w-]{8}\.wasm$/u;

/** Counts the distinct colours an element renders, from its screenshot. */
async function renderedColours(page, locator) {
  const png = (await locator.screenshot()).toString("base64");
  return page.evaluate(async (data) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, image.width, image.height).data;
    const colours = new Set();
    for (let index = 0; index < pixels.length; index += 4) colours.add((pixels[index] << 16) | (pixels[index + 1] << 8) | pixels[index + 2]);
    return colours.size;
  }, png);
}

// Routes whose content is more than their headings, with checks for that content. Stock with its
// assets served must pass the same check.
const ROUTE_CONTENT = {
  "/settings/open-source-licenses": {
    check: async (page) => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const text = await page.evaluate(() => document.body.innerText);
        if (/@babel\/runtime/u.test(text)) return result(true, "listed the third-party licenses");
        if (/Open-source notices are unavailable/u.test(text)) return result(false, "Open-source notices are unavailable");
        await sleep(500);
      }
      return result(false, "no license list");
    },
    // The page offers Try again after a failed load.
    recover: (path) => async (page) => {
      await navigate(page, path());
      await sleep(1500);
      const retry = page.getByRole("button", { name: "Try again" });
      if (await retry.count()) await retry.first().click();
    },
    atUse: [atUse(/^\/third-party-licenses\.json$/u, /Open-source notices are unavailable/u)],
  },
  "/settings/appearance": {
    // The terminal font preview draws sample text with the terminal engine and its symbols font.
    // Drawn, it shows thousands of colours; without the engine it is a blank box of a few dozen.
    check: async (page) => {
      const preview = page.getByLabel("Terminal font preview", { exact: true }).first();
      for (let attempt = 0; attempt < 10; attempt += 1) {
        if (await preview.isVisible().catch(() => false)) {
          const colours = await renderedColours(page, preview).catch(() => 0);
          if (colours >= 500) return result(true, `drew the terminal font preview (${colours} colours)`);
          if (attempt === 9) return result(false, `the terminal font preview is blank (${colours} colours)`);
        }
        await sleep(500);
      }
      return result(false, "no terminal font preview");
    },
    atUse: [atUse(GHOSTTY_WASM, /terminal font preview is blank/u), atUse(/^\/assets\/SymbolsNerdFontMono-Regular-[\w-]{8}\.woff2$/u, /terminal font preview is blank/u)],
  },
};

function steps(server, marker) {
  const threadPath = `/${server.fixtures.primary.environmentId}/${encodeURIComponent(server.fixtures.primary.threadId)}`;
  const routes = routePaths(server).map(({ route, path, newDraft }) => ({
    id: `route ${route}`,
    kind: "route",
    action: async (page) => {
      if (!newDraft) return navigate(page, path());
      await navigate(page, threadPath);
      await sleep(1500);
      await keys(page, "Control+n");
    },
    check: async (page) => {
      const state = await page.evaluate(() => ({ text: document.body.innerText, path: location.pathname }));
      const broken = /Something went wrong\.|doesn't point to a page in/u.exec(state.text)?.[0];
      const wrongDraft = newDraft && !state.path.startsWith("/draft/");
      const shown = result(!broken && !wrongDraft && state.text.trim().length > 0, broken ?? `at ${normalize(state.path, server)}`);
      return shown.ok && ROUTE_CONTENT[route] ? ROUTE_CONTENT[route].check(page) : shown;
    },
    ...(ROUTE_CONTENT[route] && { recover: ROUTE_CONTENT[route].recover?.(path), atUse: ROUTE_CONTENT[route].atUse }),
  }));
  const terminalCommand = (page, label) => runCommand(page, server, `echo ${marker}-${label} > /tmp/${marker}-${label}.txt`, `/tmp/${marker}-${label}.txt`, `${marker}-${label}`);
  const filePanel = (name, test) => async (page) => {
    const open = await visible(page, `[aria-label="Close ${name}"]`);
    const text = await deepText(page);
    const ok = open && (await test(page, text));
    return result(ok, ok ? "opened with its content" : (await errorText(page)) ?? (open ? "content missing" : "tab missing"));
  };
  const previewRequests = () => server.read("/home/node/preview/requests.log").split("\n").filter(Boolean).length;
  const panels = [
    {
      id: "panel terminal",
      action: (page) => keys(page, "Control+j"),
      check: (page) => terminalCommand(page, "first-open"),
      // The failed terminal keeps its message; a new terminal loads again once assets return.
      recover: async (page) => {
        if (!(await visible(page, 'button[aria-label="New Terminal (Ctrl+N)"]'))) await keys(page, "Control+j");
        const opened = await openNewTerminal(page);
        if (!opened.ok) throw new Error(opened.observed);
      },
      atUse: [atUse(GHOSTTY_WASM, /Unable to load libghostty-vt/u)],
    },
    { id: "close terminal", action: (page) => keys(page, "Control+j"), check: async (page) => result(!(await visible(page, "textarea.t3-ghostty-input")), "closed") },
    {
      id: "panel diff, expanded",
      action: async (page) => {
        await keys(page, "Control+d");
        await page.locator('button[aria-label="Expand src/greeting.ts"]').first().click({ timeout: 10_000 });
      },
      check: async (page) => {
        for (let attempt = 0; attempt < 12; attempt += 1) {
          const text = await deepText(page);
          if (text.includes("farewell") && text.includes("goodbye")) return result(true, "showed the change");
          await sleep(500);
        }
        return result(false, (await errorText(page)) ?? "no diff body");
      },
      // The diff falls back to the main thread when its worker fails, so the worker's failure
      // explains no broken diff.
      atUse: [atUse(/^\/assets\/worker-[\w-]{8}\.js$/u)],
      recover: async (page) => {
        await page.locator('button[aria-label="Refresh diff"]').first().click({ timeout: 5000 }).catch(() => undefined);
        await sleep(1500);
        const collapse = page.locator('button[aria-label="Collapse src/greeting.ts"]');
        if (await collapse.count()) await collapse.first().click();
        await page.locator('button[aria-label="Expand src/greeting.ts"]').first().click({ timeout: 10_000 });
      },
    },
    { id: "panel file preview: source", action: (page) => openFile(page, "greeting.ts"), check: filePanel("greeting.ts", (page, text) => text.includes("farewell") && text.includes("goodbye")) },
    {
      id: "panel file preview: CSV table",
      action: (page) => openFile(page, "table.csv"),
      check: filePanel("table.csv", (page, text) => text.includes("alpha") && text.includes("beta")),
      atUse: [atUse(/^\/assets\/largeText\.worker-[\w-]{8}\.js$/u, /Could not load the text viewer/u)],
    },
    {
      id: "panel file preview: PDF",
      action: (page) => openFile(page, "sample.pdf"),
      check: filePanel("sample.pdf", (page, text) => text.includes("Synthetic PDF for Kiroshi")),
      // The viewer offers Try again after a failed load.
      recover: async (page) => {
        await openFile(page, "sample.pdf");
        await sleep(1500);
        const retry = page.getByRole("button", { name: "Try again" });
        if (await retry.count()) await retry.first().click();
      },
      atUse: [atUse(/^\/assets\/pdf\.worker\.min-[\w-]{8}\.mjs$/u, /Setting up fake worker failed/u)],
    },
    {
      id: "panel file preview: image",
      action: (page) => openFile(page, "mark.png"),
      check: filePanel("mark.png", (page) => page.evaluate(() => [...document.querySelectorAll("img")].some((image) => image.getClientRects().length > 0 && image.naturalWidth === 16))),
    },
    { id: "panel file preview: Mermaid diagram", action: (page) => openFile(page, "diagram.mmd"), check: filePanel("diagram.mmd", (page, text) => /Stock/u.test(text) && /Kiroshi/u.test(text)) },
    {
      id: "panel file preview: SQLite database",
      action: (page) => openFile(page, "sample.db"),
      check: filePanel("sample.db", (page, text) => /\bitems\b/u.test(text)),
      atUse: [atUse(/^\/assets\/binaryPreview\.worker-[\w-]{8}\.js$/u, /Could not load the file viewer/u)],
    },
    {
      id: "panel browser preview",
      action: async (page) => {
        await keys(page, "Control+Shift+j");
        const field = page.getByPlaceholder("Search or enter URL").first();
        await field.waitFor({ state: "visible", timeout: 15_000 });
        for (let attempt = 0; attempt < 60 && !(await field.isEnabled()); attempt += 1) await sleep(500);
        page.__previewBefore = previewRequests();
        await field.fill(server.fixtures.previewUrl);
        await field.press("Enter");
      },
      check: async (page) => {
        for (let attempt = 0; attempt < 30 && previewRequests() <= (page.__previewBefore ?? 0); attempt += 1) await sleep(500);
        const ok = previewRequests() > (page.__previewBefore ?? 0) && (await visible(page, "canvas"));
        return result(ok, ok ? "the server browser loaded the synthetic page" : (await errorText(page)) ?? "no page load");
      },
    },
    { id: "panel command palette", action: (page) => keys(page, "Control+k"), check: async (page) => result(await visible(page, '[role="dialog"][aria-label="Command palette"]'), "dialog") },
    {
      id: "dialog use in another app (MCP)",
      action: async (page) => {
        await keys(page, "Control+k");
        await sleep(600);
        await page.keyboard.type("in another app", { delay: 20 });
        await sleep(800);
        await page.keyboard.press("Enter");
      },
      check: async (page) => {
        await sleep(1500);
        const text = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].map((element) => element.innerText).join(" "));
        return result(/in another app/iu.test(text), text.slice(0, 80) || "no dialog");
      },
    },
    { id: "panel project search", action: (page) => keys(page, "Control+Shift+f"), check: async (page) => result(await visible(page, '[role="dialog"][aria-label="Search project contents"]'), "dialog") },
    {
      id: "panel model picker",
      action: async (page) => {
        await keys(page, "Escape");
        await page.locator('button[aria-label="Showcase"]').first().click({ timeout: 10_000 });
      },
      check: async (page) => {
        let text = "";
        for (let attempt = 0; attempt < 10 && !/Write approval/u.test(text); attempt += 1) {
          await sleep(400);
          text = await page.evaluate(() => [...document.querySelectorAll('[role="listbox"],[role="menu"],[role="dialog"]')].filter((element) => element.getClientRects().length > 0).map((element) => element.innerText).join(" "));
        }
        return result(/Write approval/u.test(text), text.slice(0, 80) || "no picker");
      },
    },
    {
      id: "panel theme picker",
      action: (page) => keys(page, "Control+Alt+a"),
      check: async (page) => result(/Change theme/u.test(await page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].map((element) => element.innerText).join(" "))), "dialog"),
    },
    {
      id: "panel theme editor",
      action: (page) => keys(page, "Control+Alt+Shift+t"),
      check: async (page) => {
        await sleep(1200);
        const text = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"],aside,section')].filter((element) => element.getClientRects().length > 0).map((element) => element.innerText).join(" "));
        return result(/theme/iu.test(text) && /(color|colour|accent|canvas)/iu.test(text), text.slice(0, 80) || "no editor");
      },
      recover: (page) => keys(page, "Control+Alt+Shift+t"),
    },
    {
      id: "panel find in thread",
      action: (page) => keys(page, "Control+f"),
      check: async (page) => {
        await sleep(600);
        const field = await page.evaluate(() => {
          const active = document.activeElement;
          return `${active?.getAttribute("placeholder") ?? ""} ${active?.getAttribute("aria-label") ?? ""}`;
        });
        return result(/find/iu.test(field), field.trim() || "no find field");
      },
    },
    { id: "panel usage", action: (page) => keys(page, "Control+u"), check: async (page) => result((await page.evaluate(() => location.pathname)) === "/usage", "route") },
  ].map((panel) => ({ kind: "panel", ...panel }));
  return [...routes, { id: "route thread, again", kind: "route", action: (page) => navigate(page, threadPath), check: async () => result(true, "thread") }, ...panels];
}

async function detect(page, server) {
  return page
    .evaluate(() => ({
      marker: window.__outageMarker ?? null,
      // A new document has a new time origin, so this tells the loaded document from a reload.
      document: performance.timeOrigin,
      title: document.title,
      errorPage: document.body.innerText.includes("Something went wrong."),
      unavailablePage: document.title === "Custom frontend unavailable",
      preloadErrors: window.__outageCheck?.preloadErrors.map((error) => error.message) ?? [],
      fallbacks: window.__KIROSHI__?.retention().fallbacks ?? [],
      retention: window.__KIROSHI__?.retention() ?? null,
    }))
    .catch((error) => ({ evaluationFailed: String(error.message).slice(0, 200), preloadErrors: [], fallbacks: [] }));
}

async function walk(chromium, name, base, profile, server, outage) {
  const label = `${name}-${outage ? "outage" : "up"}`;
  progress(`==> walk the ${name} build with the asset server ${outage ? "down" : "up"}`);
  const copy = copyProfile(profile, label);
  const { context, page, events } = await launch(chromium, copy);
  const threadPath = `/${server.fixtures.primary.environmentId}/${encodeURIComponent(server.fixtures.primary.threadId)}`;
  await page.goto(`${base.origin}${threadPath}`, { waitUntil: "commit" });
  await waitForApp(page);
  const retention = await waitForSettled(page, name);
  await sleep(3000);
  await page.evaluate(() => (window.__outageMarker = "loaded"));
  const record = { build: name, outage, document: (await detect(page, server)).document, retentionBefore: retention, steps: [], importAll: null, recovery: null, windowLostAt: null };
  const marker = `walk-${label}-${randomBytes(3).toString("hex")}`;
  base.setOutage(outage);
  const loadsBefore = events.loads;
  for (const step of steps(server, marker).filter((candidate) => !stepFilter || stepFilter.test(candidate.id))) {
    const logStart = base.log.length;
    const before = await detect(page, server);
    let check;
    try {
      await step.action(page);
      await sleep(1500);
      check = await step.check(page);
    } catch (error) {
      check = result(false, `action failed: ${String(error.message).split("\n")[0].slice(0, 160)}`);
    }
    const seen = await detect(page, server);
    // The declared messages the page shows, as the check's own text may be another feature's.
    const pageText = check.ok ? "" : await deepText(page).catch(() => "");
    const shown = (step.atUse ?? []).flatMap((entry) => (entry.symptom ? (new RegExp(entry.symptom, "u").exec(pageText)?.[0] ?? []) : []));
    const shot = `${label}-${String(record.steps.length + 1).padStart(2, "0")}.png`;
    await page.screenshot({ path: join(out, "shots", shot) }).catch(() => undefined);
    const entry = {
      id: step.id,
      kind: step.kind,
      check,
      signature: step.kind === "route" ? await signature(page, server).catch(() => null) : null,
      title: seen.title,
      documentLoads: events.loads - loadsBefore,
      document: seen.document,
      windowKept: seen.marker === "loaded" && seen.document === record.document,
      errorPage: Boolean(seen.errorPage),
      unavailablePage: Boolean(seen.unavailablePage),
      preloadErrors: seen.preloadErrors.slice(before.preloadErrors.length),
      fallbacksApplied: seen.fallbacks.slice(before.fallbacks.length),
      failedRequests: base.log.slice(logStart).filter((request) => request.status >= 400).map((request) => ({ path: request.path, status: request.status, destination: request.destination })),
      requests: base.log.length - logStart,
      declared: step.atUse ?? [],
      shown: [...new Set(shown)],
      screenshot: `shots/${shot}`,
    };
    entry._step = step;
    record.steps.push(entry);
    if (!entry.windowKept) {
      record.windowLostAt = entry.id;
      break;
    }
  }
  if (name === "kiroshi" && outage && record.windowLostAt === null) {
    progress("==> import every retained chunk during the outage");
    const logStart = base.log.length;
    record.importAll = await page.evaluate(async () => {
      const data = JSON.parse(document.getElementById("kiroshi-build").textContent);
      const outcomes = await Promise.all(data.retain.js.map((path) => import(path).then(() => ({ path, ok: true }), (error) => ({ path, ok: false, message: String(error?.message ?? error).slice(0, 200) }))));
      const fetchFailures = outcomes.filter((outcome) => !outcome.ok && /Failed to fetch dynamically imported module|Importing a module script failed/u.test(outcome.message));
      const evaluationErrors = outcomes.filter((outcome) => !outcome.ok && !fetchFailures.includes(outcome));
      return { chunks: outcomes.length, imported: outcomes.filter((outcome) => outcome.ok).length, fetchFailures, evaluationErrors };
    });
    record.importAll.requests = base.log.length - logStart;
    record.importAll.windowKept = (await detect(page, server)).marker === "loaded";
  }
  base.setOutage(false);
  if (outage && record.windowLostAt === null) {
    // Every failed feature is retried first in the document that stayed loaded through the
    // outage, as a user retries. Only then, if any is still broken, the window reloads once, which
    // the served assets now allow, and those are retried again.
    progress("==> retry every feature that failed in the loaded window, with assets served again");
    const retry = async (entry) => {
      let outcome;
      try {
        await navigate(page, threadPath);
        await sleep(1500);
        await (entry._step.recover ?? entry._step.action)(page);
        await sleep(1500);
        outcome = await entry._step.check(page);
      } catch (error) {
        outcome = result(false, `retry failed: ${String(error.message).split("\n")[0].slice(0, 160)}`);
      }
      return { ...outcome, document: (await detect(page, server)).document };
    };
    const shoot = async (entry, kind) => {
      const shot = `${label}-${kind}-${String(record.steps.indexOf(entry) + 1).padStart(2, "0")}.png`;
      await page.screenshot({ path: join(out, "shots", shot) }).catch(() => undefined);
      return `shots/${shot}`;
    };
    const failed = record.steps.filter((candidate) => !candidate.check.ok);
    const loadsBeforeRetry = events.loads;
    for (const entry of failed) {
      const inPlace = { ...(await retry(entry)), screenshot: null };
      inPlace.screenshot = await shoot(entry, "recovery");
      entry.recovery = { ok: inPlace.ok, inPlace, afterReload: null };
    }
    const settled = await detect(page, server);
    record.recovery = {
      windowKept: settled.marker === "loaded" && settled.document === record.document,
      errorPage: Boolean(settled.errorPage),
      documentLoadsInPlace: events.loads - loadsBeforeRetry,
      reloads: 0,
      reloadedDocument: null,
    };
    const stillBroken = failed.filter((entry) => !entry.recovery.ok);
    if (stillBroken.length > 0) {
      progress(`==> reload the window once and retry what still fails: ${stillBroken.map((entry) => entry.id).join(", ")}`);
      await page.reload({ waitUntil: "commit" });
      await waitForApp(page);
      record.recovery.reloads = 1;
      record.recovery.reloadedDocument = (await detect(page, server)).document;
      for (const entry of stillBroken) {
        const afterReload = { ...(await retry(entry)), screenshot: null };
        afterReload.screenshot = await shoot(entry, "reload");
        entry.recovery.afterReload = afterReload;
        entry.recovery.ok = afterReload.ok;
      }
    }
  }
  for (const entry of record.steps) delete entry._step;
  record.finalRetention = (await detect(page, server)).retention;
  record.consoleErrors = events.consoleErrors.length;
  record.pageErrors = events.pageErrors.slice(0, 20);
  await context.close();
  rmSync(copy, { recursive: true, force: true });
  return record;
}

/** A terminal opened before the outage, used during it, and a new terminal opened during it. */
async function terminalContinuity(chromium, name, base, profile, server) {
  progress(`==> compare a running terminal with a new one in the ${name} build during the outage`);
  const copy = copyProfile(profile, `${name}-terminal`);
  const { context, page } = await launch(chromium, copy);
  const marker = `terminal-${name}-${randomBytes(3).toString("hex")}`;
  const threadPath = `/${server.fixtures.primary.environmentId}/${encodeURIComponent(server.fixtures.primary.threadId)}`;
  await page.goto(`${base.origin}${threadPath}`, { waitUntil: "commit" });
  await waitForApp(page);
  await waitForSettled(page, name);
  await sleep(2000);
  await keys(page, "Control+j");
  // The first shell sets KIROSHI_MARK. The running terminal must still have it during the outage;
  // a new terminal must be a distinct active terminal whose fresh shell does not.
  const before = await runCommand(page, server, `export KIROSHI_MARK=${marker}; echo "$KIROSHI_MARK" > /tmp/${marker}-before.txt`, `/tmp/${marker}-before.txt`, marker);
  base.setOutage(true);
  const running = await runCommand(page, server, `echo "$KIROSHI_MARK" > /tmp/${marker}-running.txt`, `/tmp/${marker}-running.txt`, marker);
  const newTerminal = await openNewTerminal(page);
  const opened = newTerminal.ok
    ? await runCommand(page, server, `echo "${marker}-new:\${KIROSHI_MARK:-unset}" > /tmp/${marker}-new.txt`, `/tmp/${marker}-new.txt`, `${marker}-new:unset`)
    : newTerminal;
  await page.screenshot({ path: join(out, "shots", `${name}-terminal-outage.png`) }).catch(() => undefined);
  base.setOutage(false);
  await context.close();
  rmSync(copy, { recursive: true, force: true });
  return {
    before: before.ok,
    running: running.ok,
    opened: opened.ok,
    observed: { before: before.observed, running: running.observed, newTerminal: newTerminal.observed, opened: opened.observed },
    screenshot: `shots/${name}-terminal-outage.png`,
  };
}

/** Renders a failed start: the main chunk fails on the first load and on the chunk guard's reload. */
async function failedStart(chromium, name, base, profile) {
  progress(`==> render a failed start of the ${name} build`);
  const copy = copyProfile(profile, `${name}-failed-start`);
  const { context, page } = await launch(chromium, copy);
  base.setFailing(/^\/assets\/main-[^/]+\.js$/u);
  try {
    await page.goto(`${base.origin}/`, { waitUntil: "commit" });
    await page.waitForSelector("#boot-error", { timeout: 60_000 });
    await sleep(500);
    const state = await page.evaluate(() => ({
      heading: document.querySelector("#boot-error h1")?.textContent ?? null,
      notice: document.getElementById("kiroshi-boot-error-notice")?.textContent ?? null,
      reload: Boolean(document.getElementById("boot-error-reload")),
      title: document.title,
    }));
    await page.screenshot({ path: join(out, "shots", `${name}-failed-start.png`) });
    return { ...state, notice: Boolean(state.notice), noticeText: state.notice, screenshot: `shots/${name}-failed-start.png` };
  } finally {
    base.setFailing(null);
    await context.close();
    rmSync(copy, { recursive: true, force: true });
  }
}

/** Pixel difference between two screenshots, computed in a blank page, with a side-by-side image. */
async function compareShots(chromium, pairs) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const outcomes = [];
  for (const { id, stock, kiroshi, file } of pairs) {
    const toData = (path) => `data:image/png;base64,${readFileSync(join(out, path)).toString("base64")}`;
    const outcome = await page.evaluate(
      async ([a, b]) => {
        const load = (src) => new Promise((resolve, reject) => Object.assign(new Image(), { onload() { resolve(this); }, onerror: reject, src }));
        const [left, right] = await Promise.all([load(a), load(b)]);
        const width = left.width;
        const height = left.height;
        const canvas = new OffscreenCanvas(width * 3, height);
        const context = canvas.getContext("2d");
        context.drawImage(left, 0, 0);
        context.drawImage(right, width, 0);
        const pa = context.getImageData(0, 0, width, height).data;
        const pb = context.getImageData(width, 0, width, height).data;
        const diff = context.createImageData(width, height);
        let changed = 0;
        for (let index = 0; index < pa.length; index += 4) {
          const differs = Math.abs(pa[index] - pb[index]) + Math.abs(pa[index + 1] - pb[index + 1]) + Math.abs(pa[index + 2] - pb[index + 2]) > 48;
          if (differs) changed += 1;
          diff.data.set(differs ? [255, 0, 80, 255] : [pa[index] / 3, pa[index + 1] / 3, pa[index + 2] / 3, 255], index);
        }
        context.putImageData(diff, width * 2, 0);
        const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return { changedShare: changed / (width * height), image: btoa(binary) };
      },
      [toData(stock), toData(kiroshi)],
    );
    writeFileSync(join(out, file), Buffer.from(outcome.image, "base64"));
    outcomes.push({ id, stock, kiroshi, comparison: file, changedShare: Number(outcome.changedShare.toFixed(4)) });
  }
  await browser.close();
  return outcomes;
}

async function pairProfile(chromium, name, base, server) {
  progress(`==> pair a fresh ${name} profile`);
  const profile = join(work, `${name}-profile`);
  rmSync(profile, { recursive: true, force: true });
  const paired = await launch(chromium, profile);
  await paired.page.goto(`${base.origin}/pair#token=${server.pair()}`, { waitUntil: "commit" });
  await waitForApp(paired.page);
  await paired.page.waitForFunction(() => window.location.pathname !== "/pair", null, { timeout: 60_000 });
  await waitForSettled(paired.page, name);
  await sleep(3000);
  await paired.context.close();
  return profile;
}

let exitCode = 1;
const servers = [];
try {
  const reports = provenance();
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const image = buildServerImage();
  const chromium = await loadPlaywright();
  progress("==> run the retention runtime in Chromium for failed, pending and unavailable chunks");
  results.retentionProbe = await runRetentionProbe(chromium, join(kiroshiRoot, "derivation", "web", "kiroshi", "retention.ts"));
  for (const name of ["stock", "kiroshi"]) {
    const server = startServer(image, name);
    servers.push(server);
    const base = await startAssetServer({ dist: reports[name].output.directory, backend: `http://127.0.0.1:${options.port}` });
    try {
      results.server[name] = { container: server.container, fixtures: { primary: server.fixtures.primary.serverVersion, linked: server.fixtures.linked.serverVersion, links: server.fixtures.links.split("\n")[1]?.trim() ?? "" } };
      const profile = await pairProfile(chromium, name, base, server);
      const measurements = [];
      for (let index = 0; index < Number(options.runs); index += 1) {
        progress(`==> measure ${name} start ${index + 1} of ${options.runs}`);
        measurements.push(await measure(chromium, name, base, profile, index));
      }
      const walks = {};
      if (name === "stock") walks.up = await walk(chromium, name, base, profile, server, false);
      walks.outage = await walk(chromium, name, base, profile, server, true);
      const terminal = await terminalContinuity(chromium, name, base, profile, server);
      const bootError = await failedStart(chromium, name, base, profile);
      results.builds[name] = { measurements, walks, terminal, bootError };
    } finally {
      await base.close();
      server.stop();
    }
  }
  const pairs = results.builds.stock.walks.up.steps
    .map((step) => [step, results.builds.kiroshi.walks.outage.steps.find((other) => other.id === step.id)])
    .filter(([stock, kiroshi]) => stock.screenshot && kiroshi?.screenshot)
    .map(([stock, kiroshi], index) => ({ id: stock.id, stock: stock.screenshot, kiroshi: kiroshi.screenshot, file: `shots/compare-${String(index + 1).padStart(2, "0")}.png` }));
  results.comparisons = await compareShots(chromium, pairs);
  const retained = new Set([...reports.kiroshi.retention.retain.js, ...reports.kiroshi.retention.retain.css]);
  results.checks.push(...summarize(results, retained));
  results.checks.push(...results.retentionProbe.map((entry) => ({ name: `retention probe: ${entry.name}`, result: entry.result, detail: JSON.stringify(entry.observed) })));
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  results.summary = Object.fromEntries(
    Object.entries(results.builds).map(([name, build]) => [
      name,
      {
        firstRenderMs: median(build.measurements.map((entry) => entry.firstRenderMs)),
        jsHeapUsedMB: Number((median(build.measurements.map((entry) => entry.jsHeapUsed)) / 1e6).toFixed(1)),
        rendererPssMB: Number((median(build.measurements.map((entry) => entry.pss)) / 1e6).toFixed(1)),
        rendererRssMB: Number((median(build.measurements.map((entry) => entry.rss)) / 1e6).toFixed(1)),
        retentionMs: name === "kiroshi" ? median(build.measurements.map((entry) => entry.retention?.durationMs ?? 0)) : null,
        frontendRequests: median(build.measurements.map((entry) => entry.frontendRequests)),
      },
    ]),
  );
  exitCode = results.checks.every((entry) => entry.result !== "failed") ? 0 : 1;
  results.result = exitCode === 0 ? "passed" : "failed";
} catch (error) {
  results.error = String(error.stack ?? error);
  progress(results.error);
} finally {
  results.finishedAt = new Date().toISOString();
  for (const server of servers) {
    try {
      server.stop();
    } catch {}
  }
  writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  rmSync(work, { recursive: true, force: true });
  for (const entry of results.checks) progress(`${entry.result.toUpperCase()} ${entry.name}${entry.detail ? `: ${entry.detail}` : ""}`);
  process.stdout.write(`${results.result}: outage check ${input.tag} (${relative(process.cwd(), join(out, "results.json"))})\n`);
}
process.exit(exitCode);
