#!/usr/bin/env node
// The on-demand asset check: compares a Kiroshi build with the stock reference of the same release
// in a browser, against the unmodified T3 Code server of that release with a synthetic project.
//
// For each build it pairs a fresh browser profile, measures startup time and memory over several
// cold starts, then walks every route of the web app and a set of lazy panels while the asset
// server is down and the backend keeps answering. It records document reloads, Vite preload
// errors, the stock error page, every failed frontend request and a screenshot per step. In the
// Kiroshi build it then imports every retained chunk during the outage. See derivation/README.md.
//
//   node scripts/outage-check/outage-check.mjs --input release-inputs/v0.1.16.json \
//     --kiroshi <kiroshi build dir> --stock <stock reference dir> \
//     --server-archive <t3-<version>-linux-x64.tar.gz> --out <evidence dir>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { loadReleaseInput } from "../release-input.mjs";
import { startAssetServer } from "./proxy.mjs";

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
    container: { type: "string", default: "kiroshi-outage-check-server" },
    port: { type: "string", default: "18774" },
    help: { type: "boolean", short: "h" },
  },
});
if (options.help || !options.input || !options.kiroshi || !options.stock || !options["server-archive"] || !options.out) {
  process.stdout.write("Usage: node scripts/outage-check/outage-check.mjs --input <release input> --kiroshi <dir> --stock <dir> --server-archive <file> --out <dir> [--runs 3]\n");
  process.exit(options.help ? 0 : 2);
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
const progress = (message) => process.stderr.write(`${message}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (command, args, extra = {}) => execFileSync(command, args, { encoding: "utf8", stdio: [extra.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...extra }).trim();

const out = resolve(options.out);
mkdirSync(join(out, "shots"), { recursive: true });
const work = join(out, "work");
const input = loadReleaseInput(resolve(options.input));
const builds = { stock: resolve(options.stock), kiroshi: resolve(options.kiroshi) };
const results = { kind: "kiroshi-outage-check", result: "failed", startedAt: new Date().toISOString(), input: { tag: input.tag, commit: input.commit, version: input.version }, provenance: {}, server: {}, builds: {}, checks: [] };
const check = (name, passed, detail) => {
  results.checks.push({ name, result: passed ? "passed" : "failed", detail });
  progress(`${passed ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};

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
    stock: { dir: builds.stock, revision: reports.stock.kiroshi.revision, canonicalSha256: reports.stock.output.canonicalSha256 },
    kiroshi: { dir: builds.kiroshi, revision: reports.kiroshi.kiroshi.revision, dirty: reports.kiroshi.kiroshi.dirty, canonicalSha256: reports.kiroshi.output.canonicalSha256, sourceTree: reports.kiroshi.sourceDifference.tree },
    server: { name: asset.name, sha256: asset.sha256, size: asset.size },
  };
  check("provenance", problems.length === 0, problems.join("; ") || `stock ${reports.stock.output.canonicalSha256.slice(0, 12)}, Kiroshi ${reports.kiroshi.output.canonicalSha256.slice(0, 12)} at ${reports.kiroshi.kiroshi.revision.slice(0, 12)}`);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return reports;
}

function startServer(reports) {
  progress("==> start the T3 Code server with a synthetic project");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "server"), { recursive: true });
  run("tar", ["-xzf", resolve(options["server-archive"]), "-C", join(work, "server")]);
  const serverDir = join(work, "server", readdirSync(join(work, "server"))[0]);
  const image = `kiroshi-outage-server:${sha256(readFileSync(join(here, "Dockerfile"))).slice(0, 12)}`;
  run("docker", ["build", "-q", "-t", image, here]);
  run("docker", ["rm", "-f", options.container]);
  run("docker", ["run", "-d", "--name", options.container, "-p", `127.0.0.1:${options.port}:3773`, "-v", `${serverDir}:/t3:ro`, "-v", `${join(builds.kiroshi, "source")}:/work/t3code:ro`, "-v", `${here}:/harness:ro`, image, "/harness/start-server.sh"]);
  const deadline = Date.now() + 180_000;
  while (!run("docker", ["logs", options.container]).includes("outage-check server ready")) {
    if (Date.now() > deadline || run("docker", ["inspect", "-f", "{{.State.Running}}", options.container]) !== "true") throw new Error(`the server did not start:\n${run("docker", ["logs", options.container])}`);
    execFileSync("sleep", ["1"]);
  }
  const t3 = (...args) => run("docker", ["exec", options.container, "/t3/t3", ...args, "--base-dir", "/home/node/t3home"]);
  const environment = JSON.parse(run("curl", ["-s", "-m", "10", `http://127.0.0.1:${options.port}/.well-known/t3/environment`]));
  const threads = JSON.parse(t3("thread", "list", "--project", "/home/node/project", "--json"));
  const thread = threads.find((entry) => entry.title === "Synthetic thread");
  if (!thread) throw new Error("the synthetic thread is missing");
  results.server = { image, imageId: run("docker", ["image", "inspect", "-f", "{{.Id}}", image]), container: options.container, serverVersion: environment.serverVersion, environmentId: environment.environmentId, threadId: thread.threadId, projectId: thread.projectId };
  check("server", environment.serverVersion === input.version, `server ${environment.serverVersion}, synthetic thread ${thread.threadId}`);
  return { t3, environmentId: environment.environmentId, threadId: thread.threadId, projectId: thread.projectId };
}

async function loadPlaywright() {
  const source = join(builds.kiroshi, "source");
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(builds.kiroshi, "cache", "ms-playwright");
  const module = await import(pathToFileURL(join(source, "apps", "web", "node_modules", "playwright", "index.mjs")).href);
  return module.chromium;
}

// Recorded in every page before its scripts run: the first render, document loads and every
// Vite preload error, through a capture listener added before any of the app's own.
const INIT_SCRIPT = `(() => {
  const state = { firstRender: null, preloadErrors: [], loads: (window.__outageLoads ?? 0) + 1 };
  Object.defineProperty(window, "__outageCheck", { value: state });
  window.addEventListener("vite:preloadError", (event) => {
    const payload = event.payload;
    state.preloadErrors.push({ at: performance.now(), message: payload instanceof Error ? payload.message : String(payload) });
  }, { capture: true });
  const observer = new MutationObserver(() => {
    if (state.firstRender === null && document.getElementById("root") && !document.getElementById("boot-shell")) {
      state.firstRender = performance.now();
      observer.disconnect();
    }
  });
  document.addEventListener("DOMContentLoaded", () => observer.observe(document.getElementById("root") ?? document.documentElement, { childList: true, subtree: true }));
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

async function waitForApp(page, timeout = 60_000) {
  await page.waitForFunction(() => window.__outageCheck?.firstRender !== null && !document.getElementById("boot-shell"), null, { timeout });
}

async function waitForSettled(page, name) {
  if (name === "kiroshi") {
    await page.waitForFunction(() => ["complete", "incomplete", "unavailable"].includes(window.__KIROSHI__?.retention().state), null, { timeout: 180_000, polling: 250 });
    return page.evaluate(() => window.__KIROSHI__.retention());
  }
  await page.waitForLoadState("networkidle", { timeout: 60_000 }).catch(() => undefined);
  return null;
}

/**
 * Resident and proportional memory of the renderer processes of the browser that runs `profile`,
 * in bytes, read from /proc. The browser process names the profile on its command line, and its
 * renderers descend from it.
 */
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

async function measure(chromium, name, base, profile, index) {
  const copy = join(work, `${name}-measure-${index}`);
  rmSync(copy, { recursive: true, force: true });
  cpSync(profile, copy, { recursive: true });
  const { context, page } = await launch(chromium, copy);
  const started = Date.now();
  await page.goto(`${base.origin}/`, { waitUntil: "commit" });
  await waitForApp(page);
  const timing = await page.evaluate(() => ({ firstRender: window.__outageCheck.firstRender, domContentLoaded: performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd ?? null }));
  const retention = await waitForSettled(page, name);
  await sleep(5000);
  const cdp = await context.newCDPSession(page);
  await cdp.send("HeapProfiler.collectGarbage").catch(() => undefined);
  await cdp.send("Performance.enable");
  const metrics = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((metric) => [metric.name, metric.value]));
  const memory = rendererMemory(copy);
  const assets = base.log.filter((entry) => entry.at >= started).length;
  await context.close();
  rmSync(copy, { recursive: true, force: true });
  return { firstRenderMs: Math.round(timing.firstRender), domContentLoadedMs: Math.round(timing.domContentLoaded ?? 0), retention: retention && { state: retention.state, js: retention.js.retained, css: retention.css.retained, failed: retention.js.failed.length + retention.css.failed.length, durationMs: Math.round(retention.finishedAt - retention.startedAt), finishedAtMs: Math.round(retention.finishedAt) }, jsHeapUsed: metrics.JSHeapUsedSize, jsHeapTotal: metrics.JSHeapTotalSize, domNodes: metrics.Nodes, frontendRequests: assets, ...memory };
}

// In-app navigation as the router sees a back or forward step, without a document load.
const navigate = (page, path) =>
  page.evaluate((target) => {
    window.history.pushState(window.history.state, "", target);
    window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
  }, path);

function steps(server) {
  const thread = `/${server.environmentId}/${server.threadId}`;
  const routes = [
    "/",
    "/new",
    "/settings",
    ...["general", "appearance", "chat", "keybindings", "providers", "tools", "connections", "devices", "access", "integrations", "source-control", "browser", "diffs", "projects", "worktrees", "threads", "archived", "scheduled-tasks", "secrets", "snap-shot", "voice", "storage", "maintenance", "diagnostics", "labs", "beta", "open-source-licenses", "about"].map((page) => `/settings/${page}`),
    "/usage",
    "/workflows",
    "/pull-requests",
    "/issues",
    `/projects/${server.environmentId}:${server.projectId}`,
    `/threads/${server.environmentId}/${server.threadId}`,
    "/welcome",
    "/connect",
    "/connect-agent",
    "/approve-agent",
    "/guest",
  ].map((path) => ({ id: `route ${path.replace(server.environmentId, "<environment>").replace(server.threadId, "<thread>").replace(server.projectId, "<project>")}`, kind: "route", action: (page) => navigate(page, path) }));
  // A shortcut pressed with nothing focused reaches the app's global key bindings.
  const keys = (combo) => async (page) => {
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press(combo);
  };
  const openFile = (query) => async (page) => {
    await keys("Control+p")(page);
    await sleep(800);
    await page.keyboard.type(query, { delay: 30 });
    await sleep(1200);
    await page.keyboard.press("Enter");
  };
  const panels = [
    ["panel terminal (Ctrl+J)", keys("Control+j")],
    ["panel terminal closed (Ctrl+J)", keys("Control+j")],
    ["panel diff (Ctrl+D)", keys("Control+d")],
    ["panel file preview: source file", openFile("greeting.ts")],
    ["panel file preview: CSV table", openFile("table.csv")],
    ["panel file preview: PDF", openFile("sample.pdf")],
    ["panel file preview: image", openFile("mark.png")],
    ["panel right panel (Ctrl+Alt+B)", keys("Control+Alt+b")],
    ["panel thread panel (Ctrl+Shift+B)", keys("Control+Shift+b")],
    ["panel browser preview (Ctrl+Shift+J)", keys("Control+Shift+j")],
    ["panel command palette (Ctrl+K)", keys("Control+k")],
    ["panel project search (Ctrl+Shift+F)", keys("Control+Shift+f")],
    ["panel model picker (Ctrl+Shift+M)", keys("Control+Shift+m")],
    ["panel theme picker (Ctrl+Alt+A)", keys("Control+Alt+a")],
    ["panel find in thread (Ctrl+F)", keys("Control+f")],
    ["panel usage (Ctrl+U)", keys("Control+u")],
  ].map(([id, action]) => ({ id, kind: "panel", action }));
  return [...routes, { id: `route ${"/<environment>/<thread>"}`, kind: "route", action: (page) => navigate(page, thread) }, ...panels];
}

async function detect(page) {
  return page.evaluate(() => ({
    marker: window.__outageMarker ?? null,
    title: document.title,
    errorPage: document.body.innerText.includes("Something went wrong."),
    unavailablePage: document.title === "Custom frontend unavailable",
    notFound: document.body.innerText.includes("doesn't point to a page in"),
    preloadErrors: window.__outageCheck?.preloadErrors ?? [],
    retention: window.__KIROSHI__?.retention() ?? null,
    path: window.location.pathname,
  })).catch((error) => ({ evaluationFailed: String(error.message).slice(0, 200) }));
}

async function walk(chromium, name, base, profile, server, outage) {
  const label = `${name}-${outage ? "outage" : "up"}`;
  progress(`==> walk the ${name} build with the asset server ${outage ? "down" : "up"}`);
  const copy = join(work, label);
  rmSync(copy, { recursive: true, force: true });
  cpSync(profile, copy, { recursive: true });
  const { context, page, events } = await launch(chromium, copy);
  const thread = `/${server.environmentId}/${server.threadId}`;
  await page.goto(`${base.origin}${thread}`, { waitUntil: "commit" });
  await waitForApp(page);
  const retention = await waitForSettled(page, name);
  await sleep(3000);
  await page.evaluate(() => (window.__outageMarker = "loaded"));
  const record = { build: name, outage, retentionBefore: retention, steps: [], importAll: null, recovery: null };
  base.setOutage(outage);
  const loadsBefore = events.loads;
  let lost = null;
  for (const step of steps(server)) {
    const logStart = base.log.length;
    const preloadStart = (await detect(page)).preloadErrors?.length ?? 0;
    const consoleStart = events.consoleErrors.length;
    try {
      await step.action(page);
    } catch (error) {
      record.steps.push({ id: step.id, kind: step.kind, actionFailed: String(error.message).slice(0, 200) });
      continue;
    }
    await sleep(2000);
    const seen = await detect(page);
    const requests = base.log.slice(logStart);
    const shot = `${label}-${String(record.steps.length + 1).padStart(2, "0")}.png`;
    await page.screenshot({ path: join(out, "shots", shot) }).catch(() => undefined);
    const entry = {
      id: step.id,
      kind: step.kind,
      path: seen.path,
      title: seen.title,
      documentLoads: events.loads - loadsBefore,
      windowKept: seen.marker === "loaded",
      errorPage: seen.errorPage,
      unavailablePage: seen.unavailablePage,
      notFound: seen.notFound,
      preloadErrors: (seen.preloadErrors ?? []).slice(preloadStart).map((error) => error.message),
      failedRequests: requests.filter((request) => request.status >= 400).map((request) => ({ path: request.path, status: request.status, destination: request.destination })),
      requests: requests.length,
      consoleErrors: events.consoleErrors.slice(consoleStart).slice(0, 5),
      screenshot: `shots/${shot}`,
    };
    record.steps.push(entry);
    if (!entry.windowKept) {
      lost = entry.id;
      break;
    }
  }
  record.windowLostAt = lost;
  if (name === "kiroshi" && outage && !lost) {
    progress("==> import every retained chunk during the outage");
    const logStart = base.log.length;
    record.importAll = await page.evaluate(async () => {
      const data = JSON.parse(document.getElementById("kiroshi-build").textContent);
      const outcomes = await Promise.all(
        data.retain.js.map((path) =>
          import(path).then(
            () => ({ path, ok: true }),
            (error) => ({ path, ok: false, message: String(error?.message ?? error).slice(0, 200) }),
          ),
        ),
      );
      const fetchFailures = outcomes.filter((outcome) => !outcome.ok && /Failed to fetch dynamically imported module|Importing a module script failed/u.test(outcome.message));
      const evaluationErrors = outcomes.filter((outcome) => !outcome.ok && !fetchFailures.includes(outcome));
      return { chunks: outcomes.length, imported: outcomes.filter((outcome) => outcome.ok).length, fetchFailures, evaluationErrors };
    });
    record.importAll.requests = base.log.slice(logStart).length;
    record.importAll.windowKept = (await detect(page)).marker === "loaded";
  }
  base.setOutage(false);
  if (!lost) {
    const logStart = base.log.length;
    await navigate(page, "/settings/general");
    await sleep(2000);
    const seen = await detect(page);
    record.recovery = { path: seen.path, windowKept: seen.marker === "loaded", errorPage: seen.errorPage, requests: base.log.slice(logStart).length };
  }
  record.finalRetention = (await detect(page)).retention;
  record.consoleErrors = events.consoleErrors.length;
  record.pageErrors = events.pageErrors.slice(0, 20);
  await context.close();
  rmSync(copy, { recursive: true, force: true });
  return record;
}

/** Pixel difference between two screenshots, computed in a blank page, with a side-by-side image. */
async function compareShots(chromium, pairs) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const outcomes = [];
  for (const { id, stock, kiroshi, file } of pairs) {
    const toData = (path) => `data:image/png;base64,${readFileSync(join(out, path)).toString("base64")}`;
    const result = await page.evaluate(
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
          const delta = Math.abs(pa[index] - pb[index]) + Math.abs(pa[index + 1] - pb[index + 1]) + Math.abs(pa[index + 2] - pb[index + 2]);
          const differs = delta > 48;
          if (differs) changed += 1;
          diff.data.set(differs ? [255, 0, 80, 255] : [pa[index] / 3, pa[index + 1] / 3, pa[index + 2] / 3, 255], index);
        }
        context.putImageData(diff, width * 2, 0);
        const blob = await canvas.convertToBlob({ type: "image/png" });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return { changedPixels: changed, share: changed / (width * height), image: btoa(binary) };
      },
      [toData(stock), toData(kiroshi)],
    );
    writeFileSync(join(out, file), Buffer.from(result.image, "base64"));
    outcomes.push({ id, stock, kiroshi, comparison: file, changedPixels: result.changedPixels, changedShare: Number(result.share.toFixed(4)) });
  }
  await browser.close();
  return outcomes;
}

function summarize(retained) {
  const kiroshiOutage = results.builds.kiroshi.walks.outage;
  const stockOutage = results.builds.stock.walks.outage;
  const failedAssets = kiroshiOutage.steps.flatMap((step) => step.failedRequests.map((request) => ({ step: step.id, ...request })));
  // A request for a retained chunk or stylesheet means retention missed it; any other failed
  // request is an asset the app fetches at use, listed for the operator.
  const scriptOrStyle = failedAssets.filter((request) => retained.has(request.path));
  check("kiroshi: retention completed before the outage", kiroshiOutage.retentionBefore?.state === "complete", JSON.stringify({ js: kiroshiOutage.retentionBefore?.js, css: kiroshiOutage.retentionBefore?.css }));
  check("kiroshi: the window stayed loaded through every route and panel", kiroshiOutage.windowLostAt === null && kiroshiOutage.steps.every((step) => step.documentLoads === 0 && step.windowKept), kiroshiOutage.windowLostAt ? `lost at ${kiroshiOutage.windowLostAt}` : `${kiroshiOutage.steps.length} steps`);
  check("kiroshi: no step showed the stock error or unavailable page", kiroshiOutage.steps.every((step) => !step.errorPage && !step.unavailablePage), kiroshiOutage.steps.filter((step) => step.errorPage || step.unavailablePage).map((step) => step.id).join(", "));
  const unhandled = kiroshiOutage.steps.flatMap((step) => step.preloadErrors.filter((message) => !message.startsWith("Unable to preload CSS for")).map((message) => `${step.id}: ${message}`));
  check("kiroshi: no preload error reached the chunk guard", unhandled.length === 0 && kiroshiOutage.steps.every((step) => step.documentLoads === 0), unhandled.join("; ") || `held stylesheets applied: ${(kiroshiOutage.finalRetention?.fallbacks ?? []).join(", ") || "none"}`);
  check("kiroshi: no retained JavaScript or CSS was requested during the outage, apart from held stylesheets standing in", scriptOrStyle.every((request) => request.path.endsWith(".css") && (kiroshiOutage.finalRetention?.fallbacks ?? []).includes(request.path)), scriptOrStyle.map((request) => `${request.step}: ${request.path}`).join("; "));
  check("kiroshi: every retained chunk imports during the outage without a request", kiroshiOutage.importAll && kiroshiOutage.importAll.fetchFailures.length === 0 && kiroshiOutage.importAll.windowKept, kiroshiOutage.importAll && `${kiroshiOutage.importAll.imported}/${kiroshiOutage.importAll.chunks} imported, ${kiroshiOutage.importAll.fetchFailures.length} fetch failures, ${kiroshiOutage.importAll.evaluationErrors.length} evaluation errors, ${kiroshiOutage.importAll.requests} frontend requests`);
  check("kiroshi: the window works again when the asset server returns", kiroshiOutage.recovery?.windowKept && !kiroshiOutage.recovery.errorPage, JSON.stringify(kiroshiOutage.recovery));
  results.atUse = failedAssets.filter((request) => !scriptOrStyle.includes(request));
  results.stockOutage = { windowLostAt: stockOutage.windowLostAt, steps: stockOutage.steps.length };
}

let exitCode = 1;
let server;
try {
  const reports = provenance();
  server = startServer(reports);
  const chromium = await loadPlaywright();
  for (const name of ["stock", "kiroshi"]) {
    const dist = reports[name].output.directory;
    const base = await startAssetServer({ dist, backend: `http://127.0.0.1:${options.port}` });
    try {
      progress(`==> pair a fresh ${name} profile`);
      const profile = join(work, `${name}-profile`);
      rmSync(profile, { recursive: true, force: true });
      const token = /Token: (\S+)/u.exec(server.t3("pair", "--ttl", "5m", "--label", `outage-check-${name}`))[1];
      const paired = await launch(chromium, profile);
      await paired.page.goto(`${base.origin}/pair#token=${token}`, { waitUntil: "commit" });
      await waitForApp(paired.page);
      await paired.page.waitForFunction(() => window.location.pathname !== "/pair", null, { timeout: 60_000 });
      await waitForSettled(paired.page, name);
      await sleep(3000);
      await paired.context.close();
      const measurements = [];
      for (let index = 0; index < Number(options.runs); index += 1) {
        progress(`==> measure ${name} start ${index + 1} of ${options.runs}`);
        measurements.push(await measure(chromium, name, base, profile, index));
      }
      const walks = {};
      if (name === "stock") walks.up = await walk(chromium, name, base, profile, server, false);
      walks.outage = await walk(chromium, name, base, profile, server, true);
      results.builds[name] = { dist, measurements, walks };
    } finally {
      await base.close();
    }
  }
  const pairs = results.builds.stock.walks.up.steps
    .map((step) => [step, results.builds.kiroshi.walks.outage.steps.find((other) => other.id === step.id)])
    .filter(([stock, kiroshi]) => stock.screenshot && kiroshi?.screenshot)
    .map(([stock, kiroshi], index) => ({ id: stock.id, stock: stock.screenshot, kiroshi: kiroshi.screenshot, file: `shots/compare-${String(index + 1).padStart(2, "0")}.png` }));
  results.comparisons = await compareShots(await loadPlaywright(), pairs);
  summarize(new Set([...reports.kiroshi.retention.retain.js, ...reports.kiroshi.retention.retain.css]));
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
  exitCode = results.checks.every((entry) => entry.result === "passed") ? 0 : 1;
  results.result = exitCode === 0 ? "passed" : "failed";
} catch (error) {
  results.error = String(error.stack ?? error);
  progress(results.error);
} finally {
  results.finishedAt = new Date().toISOString();
  try {
    // The server's last lines, without the pairing links and tokens it prints.
    if (server) results.server.log = run("docker", ["logs", "--tail", "60", options.container]).split("\n").filter((line) => !/token|pairing url|app link/iu.test(line)).slice(-40);
  } catch {}
  try {
    run("docker", ["rm", "-f", options.container]);
  } catch {}
  writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  rmSync(work, { recursive: true, force: true });
  process.stdout.write(`${results.result}: outage check ${input.tag} (${relative(process.cwd(), join(out, "results.json"))})\n`);
}
process.exit(exitCode);
