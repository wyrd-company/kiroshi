#!/usr/bin/env node
// The signed Desktop check: runs a Kiroshi build from the Kiroshi service in unmodified T3 Code
// Desktop of the same release and proves the same-release parts of the release routine's transition
// check, the service's trust rules and the outage behavior the retained asset assumption states.
// See README.md in this folder for what each part does and how to read the results.
//
//   node scripts/signed-check/signed-check.mjs --input release-inputs/v0.1.16.json \
//     --kiroshi <kiroshi build dir> --stock <stock reference dir> --candidate <candidate build dir> \
//     --downloads <verified downloads dir> --image <signed-check image> --out <evidence dir> \
//     [--prefix <name>] [--cdp-port <port>] [--cold-starts 5] [--parts <regex>]
//
// It starts failed and exits 0 only when every part passed. --parts runs only the matching parts
// after setup, for trying a change; such a run always fails.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { checkDownloadRecord, loadReleaseInput } from "../release-input.mjs";
import { Desktop, VIEW } from "./desktop.mjs";
import { writeCertificates, writeProject } from "./fixtures.mjs";
import { Environment, expect, now, run, ServiceHost, sleep, waitFor } from "./lib.mjs";
import { summarize } from "./summary.mjs";
import { atUseSteps, deepText, go, viewSteps, walk } from "./walk.mjs";
import { buildWork, checkWork } from "./work.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const kiroshiRoot = resolve(here, "..", "..");
const { values: options } = parseArgs({
  options: {
    input: { type: "string" },
    kiroshi: { type: "string" },
    stock: { type: "string" },
    candidate: { type: "string" },
    downloads: { type: "string" },
    image: { type: "string" },
    out: { type: "string" },
    prefix: { type: "string" },
    "cdp-port": { type: "string", default: "19611" },
    "cold-starts": { type: "string", default: "5" },
    parts: { type: "string" },
    node: { type: "string", default: dirname(dirname(process.execPath)) },
    "service-image": { type: "string", default: "node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5" },
    keep: { type: "boolean" },
  },
});
for (const name of ["input", "kiroshi", "stock", "candidate", "downloads", "image", "out"]) {
  if (!options[name]) {
    process.stderr.write(`signed-check needs --${name}. See the usage at the top of this file.\n`);
    process.exit(2);
  }
}

const out = resolve(options.out);
mkdirSync(join(out, "shots"), { recursive: true });
const work = join(out, "work");
mkdirSync(work, { recursive: true });
const prefix = options.prefix ?? `ksc-${randomBytes(3).toString("hex")}`;
const builds = { kiroshi: resolve(options.kiroshi), stock: resolve(options.stock), candidate: resolve(options.candidate) };
const dist = (dir) => join(dir, "source", "apps", "web", "dist");
const input = loadReleaseInput(resolve(options.input));
const partFilter = options.parts ? new RegExp(options.parts, "u") : null;
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const environment = new Environment({ prefix, evidence: out });
const results = { kind: "kiroshi-signed-check", result: "failed", startedAt: now(), prefix, partsFilter: options.parts ?? null, provenance: null, parts: [], loads: [], measurements: null, notes: [] };
const save = () => writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
save();

// ---- Provenance ----

// Paths a build reads from the Kiroshi repository. A build at another revision with the same trees
// for these paths has the same inputs as one at the checked revision.
const BUILD_INPUTS = ["derivation", "packages/frontend-extensions", "release-inputs", "scripts/kiroshi-build.mjs", "scripts/change-set.mjs", "scripts/stock-reference.mjs", "scripts/release-input.mjs", "scripts/upstream-build.mjs", "scripts/identity.mjs", "scripts/retention.mjs", "scripts/branding.mjs", "scripts/compare-output.mjs", "packages/service/src/protocol.mjs"];
const git = (...args) => run("git", ["-C", kiroshiRoot, ...args], { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))) });
const treeOf = (revision) => Object.fromEntries(BUILD_INPUTS.map((path) => [path, git("rev-parse", `${revision}:${path}`)]));

function provenance() {
  const revision = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain", "--untracked-files=no");
  expect(dirty === "", `The Kiroshi checkout has uncommitted changes:\n${dirty}`);
  const inputSha256 = sha256(readFileSync(resolve(options.input)));
  const reports = {};
  for (const [name, dir] of Object.entries(builds)) {
    const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
    const listing = readFileSync(join(dir, "dist.sha256"), "utf8");
    expect(report.result === "passed", `${name}: the build report's result is ${report.result}`);
    expect(report.inputSha256 === inputSha256, `${name}: the build used another release input`);
    expect(report.output?.sha256 === sha256(listing), `${name}: dist.sha256 differs from its report`);
    expect(!report.kiroshi?.dirty, `${name}: built from a checkout with changes`);
    const sameInputs = report.kiroshi.revision === revision || JSON.stringify(treeOf(report.kiroshi.revision)) === JSON.stringify(treeOf(revision));
    expect(sameInputs, `${name}: built at ${report.kiroshi.revision}, whose build inputs differ from ${revision}`);
    run("sha256sum", ["--check", "--strict", "--quiet"], { cwd: dist(dir), input: listing });
    reports[name] = { kind: report.kind, revision: report.kiroshi.revision, sameRevision: report.kiroshi.revision === revision, files: report.output.files, listingSha256: report.output.sha256, changeSet: report.changeSet ?? report.integration?.changeSet ?? null, checks: report.checks?.map((check) => `${check.name} ${check.result}`) ?? [] };
  }
  expect(reports.stock.kind === "stock-reference" && reports.kiroshi.kind === "kiroshi-build" && reports.candidate.kind === "kiroshi-build", "The builds are not a stock reference and two Kiroshi builds");
  expect(reports.candidate.listingSha256 !== reports.kiroshi.listingSha256, "The candidate is the same build as the known-good build");
  const record = JSON.parse(readFileSync(join(options.downloads, "desktop.json"), "utf8"));
  const verified = checkDownloadRecord(record, { input, revision: record.kiroshi?.revision ?? revision, platform: "linux-x64" });
  const image = JSON.parse(run("docker", ["image", "inspect", options.image]))[0];
  const labels = image.Config.Labels ?? {};
  expect(labels["dev.kiroshi.release.version"] === input.version, `The image is labelled for ${labels["dev.kiroshi.release.version"]}`);
  for (const kind of ["desktop", "server"]) expect(labels[`dev.kiroshi.${kind}.sha256`] === verified[kind].local.sha256, `The image did not install the verified ${kind} download`);
  return {
    kiroshiRevision: revision,
    buildInputTrees: treeOf(revision),
    releaseInput: { file: options.input, sha256: inputSha256, tag: input.tag, commit: input.commit, version: input.version },
    builds: reports,
    downloads: Object.values(verified).map((asset) => ({ kind: asset.kind, name: asset.name, size: asset.local.size, sha256: asset.local.sha256 })),
    image: { name: options.image, id: image.Id, labels },
    serviceImage: options["service-image"],
    node: { host: process.version, runtime: run(join(options.node, "bin", "node"), ["--version"]) },
    docker: run("docker", ["version", "--format", "{{.Server.Version}}"]),
  };
}

// ---- Parts ----

let stopAll = false;
async function part(name, caseName, body, { required = false } = {}) {
  if (partFilter && !partFilter.test(name) && !required) {
    results.parts.push({ part: name, case: caseName, result: "skipped", observed: "not selected by --parts" });
    save();
    return null;
  }
  process.stderr.write(`==> ${name}\n`);
  const started = Date.now();
  const entry = { part: name, case: caseName, result: "failed", startedAt: now() };
  results.parts.push(entry);
  save();
  if (stopAll) {
    entry.result = "skipped";
    entry.observed = "an earlier part that later parts depend on failed";
    save();
    return null;
  }
  try {
    const observed = await body(entry);
    entry.result = entry.failures?.length ? "failed" : "passed";
    entry.observed = observed ?? entry.observed ?? null;
  } catch (error) {
    entry.result = "failed";
    entry.error = String(error.stack ?? error.message).split("\n").slice(0, 4).join("\n");
    try {
      entry.screenshot = environment.screenshot(`failed-${name}`);
    } catch {}
  }
  entry.finishedAt = now();
  entry.events = (desktop?.since(started) ?? []).filter((event) => event.kind !== "load").map(({ at, kind, url, status, failure, document }) => ({ at, kind, path: url?.replace("t3code://app", ""), status, failure, document }));
  entry.unavailablePageAppeared = entry.events.some((event) => event.kind === "failed-response" && event.document && event.status === 503) || (entry.documents ?? []).some((document) => document.unavailable);
  save();
  if (required && entry.result !== "passed") stopAll = true;
  return entry;
}

/** Adds a failure to the part without stopping it, so the rest of its sequence is still recorded. */
const fail = (entry, message) => {
  entry.failures ??= [];
  entry.failures.push(message);
  process.stderr.write(`   FAIL ${message}\n`);
};
const check = (entry, condition, message) => {
  if (!condition) fail(entry, message);
  return condition;
};

// Every new document the window loads, with how long it took to be usable.
async function recordLoad(partName, trigger, since, kind = "kiroshi", timeout, after = null) {
  const outcome = await desktop.waitUsable(since, { kind, timeout, after });
  const load = { index: results.loads.length + 1, part: partName, trigger, at: now(), kind, usable: outcome.usable, domReadyMs: outcome.domReadyMs ?? null, visibleMs: outcome.visibleMs ?? null, firstContentfulPaintMs: outcome.firstContentfulPaint ?? null, retention: outcome.retention?.state ?? null, timeOrigin: outcome.state?.timeOrigin ?? null, title: outcome.state?.title ?? null, unavailable: outcome.state?.unavailable ?? null };
  results.loads.push(load);
  save();
  return load;
}

let desktop;
let loop;
let lan;
let stockHost;
let loopProcess;
let lanProcess;
let stockProcess;
const LOOP_ORIGIN = "http://127.0.0.1:3780";
const LAN_ORIGIN = "https://kiroshi.lan:8443";
const STOCK_ORIGIN = "http://127.0.0.1:3785";
const TAMPER_ORIGIN = "http://127.0.0.1:3782";

async function indexDigest() {
  return desktop.evaluate(async () => {
    const bytes = await (await fetch("/index.html", { cache: "no-store" })).arrayBuffer();
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  });
}
const listingOf = (dir) => new Map(readFileSync(join(dir, "dist.sha256"), "utf8").split("\n").filter(Boolean).map((line) => [line.slice(66), line.slice(0, 64)]));

/** Starts a loopback service process and waits until it listens. */
async function startLoop(extra = {}) {
  const process = loop.start({ build: "/builds/kiroshi", ...extra });
  await loop.ready(process, extra.holdListen ? "holding" : "listening");
  return process;
}

/**
 * Puts the window on Kiroshi from the loopback service, as a part that needs it starts, whatever
 * an earlier part left. Records the selection when one is needed.
 */
async function ensureLoop(entry) {
  if (!loop.alive(loopProcess)) loopProcess = await startLoop();
  const state = await desktop.state().catch(() => null);
  if (desktop.savedSource()?.server === LOOP_ORIGIN && state?.kiroshi && !state.unavailable) return;
  const since = Date.now();
  await desktop.choose(LOOP_ORIGIN, { shot: `${entry.part}-select-loop` });
  await recordLoad(entry.part, "select the loopback service for this part", since, "kiroshi", undefined, state?.timeOrigin ?? null);
  entry.startedFrom = { saved: "other", reselected: LOOP_ORIGIN };
}

/** The window's current document, so a later wait counts only a new one. */
const documentNow = async () => (await desktop.state().catch(() => null))?.timeOrigin ?? null;

/** Waits until the window is back on Kiroshi after Desktop's own recovery, without any input. */
async function automaticRecovery(entry, since, label, after) {
  const load = await recordLoad(entry.part, label, since, "kiroshi", 120_000, after);
  check(entry, load.usable, `${label}: the window did not return to Kiroshi on its own within 120 s`);
  return load;
}

async function main() {
  await part("provenance", "setup", async () => {
    results.provenance = provenance();
    return results.provenance;
  }, { required: true });

  await part("setup", "setup", async () => {
    writeProject(join(work, "fixtures"));
    const tls = writeCertificates(join(work, "tls"), "kiroshi.lan");
    mkdirSync(join(work, "plugins", "synthetic", "1.0.0"), { recursive: true });
    writeFileSync(join(work, "plugins", "synthetic", "1.0.0", "index.js"), 'globalThis.__kiroshiSyntheticPlugin = "loaded";\nexport const loaded = true;\n');
    for (const dir of ["state-loop", "state-lan", "state-lan-other", "state-stock", "logs-loop", "logs-lan"]) mkdirSync(join(work, dir), { recursive: true });
    chmodSync(join(work, "fixtures"), 0o755);
    run("docker", ["network", "create", environment.names.network]);
    const mounts = (pairs) => pairs.flatMap(([from, to, mode = "ro"]) => ["-v", `${from}:${to}:${mode}`]);
    run("docker", ["run", "-d", "--name", environment.names.desktop, "--network", environment.names.network, "--shm-size=2g", "-p", `127.0.0.1:${options["cdp-port"]}:9223`, ...mounts([[join(here, "start.sh"), "/harness/start.sh"], [join(here, "desktop.sh"), "/harness/desktop.sh"], [join(work, "fixtures"), "/fixtures"], [options.node, "/opt/node"], [join(builds.kiroshi, "source"), "/work/t3code"], [tls.ca, "/ca/ca.pem"]]), options.image, "/harness/start.sh"]);
    await waitFor(() => environment.exec(environment.names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", "The Desktop container did not become ready", 60_000, 500);
    const serviceMounts = (logs, state) => mounts([[join(kiroshiRoot, "packages", "service"), "/service"], [dist(builds.kiroshi), "/builds/kiroshi"], [dist(builds.stock), "/builds/stock"], [dist(builds.candidate), "/builds/candidate"], [join(work, "plugins"), "/plugins"], [join(work, logs), "/logs", "rw"], [join(work, state), "/state", "rw"]]);
    run("docker", ["run", "-d", "--name", environment.names.loop, "--network", `container:${environment.names.desktop}`, "--user", "1000:1000", ...serviceMounts("logs-loop", "state-loop"), ...mounts([[join(work, "state-stock"), "/state-stock", "rw"], [join(here, "tamper.mjs"), "/tamper.mjs"]]), options["service-image"], "sleep", "infinity"]);
    run("docker", ["run", "-d", "--name", environment.names.lan, "--network", environment.names.network, "--network-alias", "kiroshi.lan", "--user", "1000:1000", ...serviceMounts("logs-lan", "state-lan"), ...mounts([[join(work, "state-lan-other"), "/state-other", "rw"], [tls.cert, "/tls/cert.pem"], [tls.key, "/tls/key.pem"]]), options["service-image"], "sleep", "infinity"]);
    loop = new ServiceHost(environment, { container: environment.names.loop, origin: LOOP_ORIGIN, listen: "127.0.0.1:3780", controlBase: 4100, label: "loop" });
    stockHost = new ServiceHost(environment, { container: environment.names.loop, origin: STOCK_ORIGIN, listen: "127.0.0.1:3785", controlBase: 4300, label: "stock" });
    lan = new ServiceHost(environment, { container: environment.names.lan, origin: LAN_ORIGIN, listen: "0.0.0.0:8443", controlBase: 4500, label: "lan", tls: true });
    loopProcess = await startLoop();
    lanProcess = lan.start({ build: "/builds/kiroshi" });
    await lan.ready(lanProcess);
    stockProcess = stockHost.start({ state: "/state-stock", build: "/builds/stock" });
    await stockHost.ready(stockProcess);
    const { chromium } = await import(join(builds.kiroshi, "source", "apps", "web", "node_modules", "playwright", "index.mjs"));
    desktop = new Desktop(environment, { cdp: `http://127.0.0.1:${options["cdp-port"]}`, chromium });
    await desktop.launch();
    return {
      containers: environment.names,
      services: {
        loopback: { origin: LOOP_ORIGIN, fingerprint: loop.events(loopProcess).find((event) => event.event === "ready").fingerprint },
        privateHttps: { origin: LAN_ORIGIN, fingerprint: lan.events(lanProcess).find((event) => event.event === "ready").fingerprint, certificate: "signed by a synthetic authority trusted in the profile's NSS database" },
        stockReference: { origin: STOCK_ORIGIN },
      },
    };
  }, { required: true });

  // The bundled frontend, as a new user meets it, and the state that must carry over.
  let bundledBridge;
  let work1;
  await part("bundled-start", "bundled frontend before selection", async (entry) => {
    const page = desktop.page;
    await waitFor(async () => (await desktop.state()).hash === "#/welcome", "Desktop did not open the welcome route");
    entry.signInScreen = environment.screenshot("bundled-welcome-sign-in");
    const welcome = await page.evaluate(() => document.body.innerText);
    check(entry, /Sign in with GitHub/u.test(welcome) && /Skip for now/u.test(welcome), "The bundled welcome does not offer T3 sign-in");
    await page.getByText("Skip for now").click();
    await page.getByRole("button", { name: "Start without an agent" }).click();
    await page.getByRole("button", { name: "Add project" }).first().click();
    await page.getByText("Local folder", { exact: true }).click();
    const field = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
    await field.fill("~/project/");
    await sleep(800);
    await field.press("Enter");
    await waitFor(async () => /^#\/draft\//u.test((await desktop.state()).hash), "The project did not open a draft");
    // Pair the second server, as an existing remote connection.
    const pairingUrl = environment.desktopShell("grep -o 'Pairing URL: [^ ]*' /tmp/remote-server.log | tail -1 | cut -d' ' -f3");
    await go(page, "#/settings/connections");
    await waitFor(async () => /\d+ machines?/u.test(await page.evaluate(() => document.body.innerText)), "Settings → Connections did not render");
    await page.getByText("Add environment", { exact: true }).first().click();
    await page.getByPlaceholder("backend.example.com").fill(pairingUrl);
    await sleep(600);
    await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
    await waitFor(async () => (await page.evaluate(() => document.body.innerText)).includes("synthetic-remote"), "The second server was not paired", 30_000);
    await page.keyboard.press("Escape").catch(() => {});
    bundledBridge = await bridgeFacts();
    entry.bridge = bundledBridge;
    await go(page, "#/");
    await sleep(1500);
    work1 = await buildWork(desktop, "first");
    entry.work = work1;
    entry.workCheck = await checkWork(desktop, work1);
    check(entry, entry.workCheck.passed, `The bundled work is incomplete: ${JSON.stringify(entry.workCheck.items)}`);
    entry.screenshot = environment.screenshot("bundled-work");
    return { route: work1.route, bridge: bundledBridge.summary };
  }, { required: true });

  await part("first-selection", "first-selection (loopback, no fingerprint prompt)", async (entry) => {
    await desktop.mark();
    const previous = await documentNow();
    const since = Date.now();
    entry.picker = await desktop.choose(LOOP_ORIGIN, { shot: "first-selection-loop" });
    check(entry, entry.picker.dialog === null, "Desktop asked to trust a loopback service");
    const load = await recordLoad(entry.part, "Use Custom Frontend…", since, "kiroshi", undefined, previous);
    check(entry, load.usable, "Kiroshi did not load from the loopback service");
    entry.retention = await desktop.waitRetention();
    entry.saved = desktop.savedSource();
    check(entry, entry.saved?.server === LOOP_ORIGIN, `Desktop saved ${JSON.stringify(entry.saved)}`);
    entry.digest = await indexDigest();
    check(entry, entry.digest === listingOf(builds.kiroshi).get("index.html"), "The window's index.html is not the Kiroshi build's");
    entry.workCheck = await checkWork(desktop, work1, { navigate: true });
    entry.continuity = entry.workCheck.items;
    for (const item of ["route", "turn", "approval", "terminalCommand"]) check(entry, entry.workCheck.items[item] === "pass", `${item} did not continue: ${entry.workCheck.items[item]}`);
    entry.draftCarryOver = entry.workCheck.items.draft;
    entry.bridge = await bridgeFacts();
    check(entry, JSON.stringify(entry.bridge.methods) === JSON.stringify(bundledBridge.methods), "The desktop bridge differs from the bundled frontend's");
    check(entry, entry.bridge.localServer === bundledBridge.localServer, `The backend address changed: ${entry.bridge.localServer} vs ${bundledBridge.localServer}`);
    check(entry, entry.bridge.environments.includes("synthetic-remote"), "The paired environment is missing");
    check(entry, !entry.bridge.kiroshiSignInAsked, "Kiroshi asked for a sign-in");
    await go(desktop.page, work1.route);
    await sleep(1000);
    entry.screenshot = environment.screenshot("first-selection-kiroshi");
    entry.endState = { frontend: "kiroshi", saved: entry.saved?.server, watcher: "running", build: "known-good" };
    return { load, retention: entry.retention.state, bridge: entry.bridge.summary };
  }, { required: true });

  await part("signed-assets", "configuration and plugin bundle under Desktop's policy", async (entry) => {
    const page = desktop.page;
    entry.configuration = await desktop.evaluate(async () => {
      const response = await fetch("/kiroshi-config.json", { cache: "no-store" });
      return { status: response.status, type: response.headers.get("content-type"), text: await response.text() };
    });
    const configuration = JSON.parse(entry.configuration.text);
    check(entry, configuration.origin === LOOP_ORIGIN && configuration.apiUrl === `${LOOP_ORIGIN}/api/` && configuration.eventsUrl === "ws://127.0.0.1:3780/ws", `Configuration ${entry.configuration.text}`);
    check(entry, !/token|secret|password|bearer|cookie|key/iu.test(entry.configuration.text), "The configuration names a credential");
    entry.bundle = await page.evaluate(async () => {
      const module = await import("/plugins/synthetic/1.0.0/index.js");
      return { loaded: module.loaded, global: globalThis.__kiroshiSyntheticPlugin ?? null };
    });
    check(entry, entry.bundle.loaded === true && entry.bundle.global === "loaded", `The signed plugin bundle did not run: ${JSON.stringify(entry.bundle)}`);
    entry.crossOrigin = await page.evaluate(async (origin) => {
      const violations = [];
      document.addEventListener("securitypolicyviolation", (event) => violations.push(`${event.violatedDirective} ${event.blockedURI}`));
      try {
        await import(`${origin}/plugins/synthetic/1.0.0/index.js`);
        return { blocked: false, violations };
      } catch (error) {
        await new Promise((done) => setTimeout(done, 200));
        return { blocked: true, error: String(error.message).slice(0, 120), violations };
      }
    }, LOOP_ORIGIN);
    check(entry, entry.crossOrigin.blocked && entry.crossOrigin.violations.some((violation) => violation.startsWith("script-src")), `A script from the service's own origin outside Desktop's proxy was not blocked: ${JSON.stringify(entry.crossOrigin)}`);
    entry.directRequest = await page.evaluate(async (origin) => {
      try {
        const response = await fetch(`${origin}/kiroshi-config.json`);
        return { status: response.status };
      } catch (error) {
        return { error: String(error.message).slice(0, 80) };
      }
    }, LOOP_ORIGIN);
    check(entry, entry.directRequest.status === 404 || entry.directRequest.error, "The service served an asset to a request without Desktop's challenge");
    return { configuration, bundle: entry.bundle, crossOrigin: entry.crossOrigin, directRequest: entry.directRequest };
  });

  await part("watch-reconnect", "watch-reconnect (stream ended by the service, then stalled)", async (entry) => {
    await ensureLoop(entry);
    const work = await buildWork(desktop, "watch");
    entry.work = work;
    entry.trials = [];
    for (const [trial, action] of [["ended by the service", () => loop.control(loopProcess, "POST", "/watches/end")], ["stalled: three missed heartbeats", () => loop.control(loopProcess, "POST", "/watches/stall")]]) {
      const before = await desktop.state();
      const instanceBefore = loop.control(loopProcess, "GET", "/status").instance;
      await desktop.mark();
      const since = Date.now();
      action();
      const load = await automaticRecovery(entry, since, `watch ${trial}`, before.timeOrigin);
      const after = await desktop.state();
      const instance = loop.control(loopProcess, "GET", "/status");
      if (trial.startsWith("stalled")) loop.control(loopProcess, "POST", "/watches/resume");
      const workCheck = await checkWork(desktop, work, { navigate: true });
      const documents = new Set(desktop.since(since, "load").map((event) => event.at)).size;
      // A watch Desktop opened after the trial began, on the process that kept serving. Desktop does
      // not close a stream it timed out, so the stalled one can stay open on the service.
      const reopened = loop.events(loopProcess).filter((event) => event.event === "watch-open" && Date.parse(event.at) >= since).length;
      entry.trials.push({ trial, reloadAfterMs: load.domReadyMs, visibleAfterMs: load.visibleMs, documentsLoaded: documents, sameInstance: instance.instance === instanceBefore, watchesReopened: reopened, watchesOpenOnService: instance.watches.open, before: before.timeOrigin, after: after.timeOrigin, workCheck: workCheck.items, screenshot: environment.screenshot(`watch-${trial.split(":")[0].replaceAll(" ", "-")}`) });
      check(entry, instance.instance === instanceBefore && reopened >= 1, `${trial}: Desktop did not reopen the watch on the same instance`);
      check(entry, after.timeOrigin !== before.timeOrigin, `${trial}: Desktop did not reload the window`);
      check(entry, workCheck.passed, `${trial}: work lost ${JSON.stringify(workCheck.items)}`);
    }
    entry.endState = { frontend: "kiroshi", watcher: "running on the same instance" };
    return entry.trials;
  });

  await part("service-outage", "service-outage: navigation and use while the service process is stopped", async (entry) => {
    await ensureLoop(entry);
    const work = await buildWork(desktop, "outage");
    entry.work = work;
    const marker = await desktop.mark();
    const before = await desktop.state();
    await loop.stop(loopProcess);
    const since = Date.now();
    const context = { desktop, environment, page: desktop.page, work, previewUrl: "http://127.0.0.1:8000/" };
    entry.walk = await walk(context, viewSteps({ work, previewUrl: context.previewUrl, marker }), { tag: "outage-view" });
    for (const record of entry.walk) {
      check(entry, record.ok, `${record.id}: ${record.observed}`);
      check(entry, record.timeOrigin === before.timeOrigin && record.marker === marker && !record.unavailable, `${record.id}: the window reloaded or showed the unavailable page`);
    }
    // The walk left the stream thread; the user returns to it, which is navigation, not a reload.
    await go(desktop.page, work.route);
    await sleep(1500);
    entry.workDuringOutage = await checkWork(desktop, work);
    check(entry, entry.workDuringOutage.passed, `Work during the outage: ${JSON.stringify(entry.workDuringOutage.items)}`);
    entry.failedRequests = desktop.since(since).filter((event) => event.kind.startsWith("failed")).map(({ url, status, failure }) => ({ path: url.replace("t3code://app", ""), status, failure }));
    entry.stillLoaded = sameDocumentAs(before, await desktop.state());
    check(entry, entry.stillLoaded, "The window left the loaded document during navigation");
    // The service returns; Desktop reloads the window onto the replacement.
    const back = Date.now();
    loopProcess = await startLoop();
    entry.recovery = await automaticRecovery(entry, back, "service returned after navigation", before.timeOrigin);
    entry.workAfter = await checkWork(desktop, work, { navigate: true });
    check(entry, entry.workAfter.passed, `Work after the service returned: ${JSON.stringify(entry.workAfter.items)}`);
    entry.endState = { frontend: "kiroshi", watcher: "running on the replacement instance" };
    return { steps: entry.walk.length, passed: entry.walk.filter((record) => record.ok).length, failedRequests: entry.failedRequests.length };
  });

  await part("fresh-loads", "service-outage: fresh document requests while the service is stopped", async (entry) => {
    await ensureLoop(entry);
    const work = await buildWork(desktop, "fresh");
    entry.work = work;
    entry.trials = [];
    const trials = [
      ["View → Reload", () => desktop.viewMenu(VIEW.reload)],
      ["View → Force Reload", () => desktop.viewMenu(VIEW.forceReload)],
      ["Ctrl+R", () => desktop.keys("ctrl+r")],
      ["stock reload action (window.location.reload(), as the boot error, Clerk retry, pairing and first-run pages call it)", () => desktop.page.evaluate(() => setTimeout(() => window.location.reload(), 0))],
      ["renderer crash, recovered by Desktop", () => desktop.page.context().newCDPSession(desktop.page).then((session) => session.send("Page.crash").catch(() => {}))],
    ];
    for (const [trial, action] of trials) {
      await desktop.waitRetention();
      await go(desktop.page, work.route);
      await sleep(1500);
      const before = await desktop.state();
      await loop.stop(loopProcess);
      const since = Date.now();
      await action();
      const shown = await waitFor(async () => {
        if (!desktop.page || desktop.page.isClosed()) await desktop.connect(5000).catch(() => {});
        const state = await desktop.state().catch(() => null);
        return state && state.timeOrigin !== before.timeOrigin ? state : null;
      }, `${trial}: no new document`, 30_000, 250).catch((error) => ({ error: error.message }));
      const page = shown.unavailable ? { title: shown.title, screenshot: environment.screenshot(`fresh-${entry.trials.length + 1}-unavailable`) } : null;
      const menu = await desktop.peekViewMenu(`fresh-${entry.trials.length + 1}-view-menu`).catch(() => null);
      await sleep(5000);
      const stillThere = await desktop.state().catch(() => null);
      const back = Date.now();
      loopProcess = await startLoop();
      const recovery = await automaticRecovery(entry, back, `service returned after ${trial}`, shown.timeOrigin ?? before.timeOrigin);
      const crash = trial.startsWith("renderer crash");
      // Desktop recovers a crashed renderer by loading the app's start URL, not the route; the
      // bundled-recovery part records what the bundled frontend does after the same crash.
      const routeAfter = (await desktop.state().catch(() => ({}))).hash ?? null;
      const workCheck = await checkWork(desktop, work, { navigate: true });
      entry.trials.push({ trial, newDocument: shown.timeOrigin ?? null, unavailablePage: shown.unavailable ?? null, unavailable: page, stayedOnUnavailablePageFor5s: stillThere?.unavailable ?? null, nativeMenu: menu, recovery: { automatic: recovery.usable, ms: recovery.domReadyMs, visibleMs: recovery.visibleMs }, routeAfter, workCheck: workCheck.items, error: shown.error ?? null });
      check(entry, shown.unavailable === true, `${trial}: Desktop did not show its unavailable page for the fresh document`);
      const items = Object.entries(workCheck.items).filter(([item]) => !(crash && item === "route"));
      check(entry, items.every(([, value]) => value === "pass"), `${trial}: work lost ${JSON.stringify(workCheck.items)}`);
      if (crash) entry.crashRoute = { before: work.route, after: routeAfter };
      void since;
    }
    return entry.trials.map(({ trial, unavailablePage, recovery }) => ({ trial, unavailablePage, recovery }));
  });

  await part("bundled-recovery", "Restore Bundled Frontend and Use bundled frontend during the outage", async (entry) => {
    await ensureLoop(entry);
    const work = await buildWork(desktop, "restore");
    entry.work = work;
    entry.paths = [];
    // View → Restore Bundled Frontend while the service is stopped.
    await loop.stop(loopProcess);
    let since = Date.now();
    await desktop.viewMenu(VIEW.restoreBundled, "restore-menu");
    let load = await recordLoad(entry.part, "View → Restore Bundled Frontend during the outage", since, "bundled");
    let saved = desktop.savedSource();
    let workCheck = await checkWork(desktop, work, { navigate: true });
    entry.paths.push({ path: "View → Restore Bundled Frontend", load, saved, workCheck: workCheck.items, screenshot: environment.screenshot("restore-menu-bundled") });
    check(entry, load.usable && saved === null, `View → Restore Bundled Frontend: usable ${load.usable}, saved ${JSON.stringify(saved)}`);
    check(entry, workCheck.passed, `After View → Restore Bundled Frontend: ${JSON.stringify(workCheck.items)}`);
    // The same renderer crash in the bundled frontend, for comparison with fresh-loads.
    await go(desktop.page, work.route);
    await sleep(1500);
    const crashBefore = await desktop.state();
    await desktop.page.context().newCDPSession(desktop.page).then((session) => session.send("Page.crash").catch(() => {}));
    const crashed = await recordLoad(entry.part, "renderer crash in the bundled frontend", Date.now(), "bundled", 60_000, crashBefore.timeOrigin);
    entry.bundledCrash = { routeBefore: work.route, routeAfter: crashed.usable ? (await desktop.state()).hash : null, usable: crashed.usable, screenshot: environment.screenshot("bundled-crash-recovered") };
    const kiroshiCrash = results.parts.find((candidate) => candidate.part === "fresh-loads")?.crashRoute;
    if (kiroshiCrash) {
      const sameRule = (kiroshiCrash.after === kiroshiCrash.before) === (entry.bundledCrash.routeAfter === work.route);
      entry.crashParity = { kiroshi: kiroshiCrash, bundled: entry.bundledCrash, sameRouteRule: sameRule };
      check(entry, sameRule, `After a renderer crash Kiroshi ${kiroshiCrash.after === kiroshiCrash.before ? "kept" : "lost"} the route and bundled ${entry.bundledCrash.routeAfter === work.route ? "kept" : "lost"} it`);
    }
    const crashWork = await checkWork(desktop, work, { navigate: true });
    entry.bundledCrash.workCheck = crashWork.items;
    // Return to Kiroshi, then use the unavailable page's own button.
    loopProcess = await startLoop();
    let previous = await documentNow();
    since = Date.now();
    await desktop.choose(LOOP_ORIGIN, { shot: "restore-reselect" });
    await recordLoad(entry.part, "reselect after restore", since, "kiroshi", undefined, previous);
    await desktop.waitRetention();
    await go(desktop.page, work.route);
    await sleep(1500);
    await loop.stop(loopProcess);
    desktop.keys("ctrl+r");
    await waitFor(async () => (await desktop.state()).unavailable, "Reload did not show the unavailable page", 30_000);
    since = Date.now();
    await desktop.page.getByRole("button", { name: "Use bundled frontend" }).click();
    load = await recordLoad(entry.part, "Use bundled frontend on the unavailable page", since, "bundled");
    saved = desktop.savedSource();
    workCheck = await checkWork(desktop, work, { navigate: true });
    entry.paths.push({ path: "Use bundled frontend on Desktop's unavailable page", load, saved, workCheck: workCheck.items, screenshot: environment.screenshot("restore-button-bundled") });
    check(entry, load.usable && saved === null, `Use bundled frontend: usable ${load.usable}, saved ${JSON.stringify(saved)}`);
    check(entry, workCheck.passed, `After Use bundled frontend: ${JSON.stringify(workCheck.items)}`);
    loopProcess = await startLoop();
    previous = await documentNow();
    since = Date.now();
    await desktop.choose(LOOP_ORIGIN, { shot: "restore-reselect-2" });
    await recordLoad(entry.part, "reselect after Use bundled frontend", since, "kiroshi", undefined, previous);
    entry.endState = { frontend: "kiroshi", saved: desktop.savedSource()?.server };
    return entry.paths.map(({ path, load: { usable, domReadyMs } }) => ({ path, usable, domReadyMs }));
  });

  await part("same-version-restart", "same-version-restart with both signed-handover intervals held open", async (entry) => {
    await ensureLoop(entry);
    await desktop.waitRetention();
    const work = await buildWork(desktop, "restart");
    entry.work = work;
    entry.handover = await handover(entry, { work, replacement: {} });
    return entry.handover;
  });

  await part("same-version-promotion", "same-version-promotion with both handover probes in both intervals, each followed by rollback", async (entry) => {
    await ensureLoop(entry);
    entry.trials = [];
    const known = listingOf(builds.kiroshi).get("index.html");
    const candidate = listingOf(builds.candidate).get("index.html");
    for (const probe of ["navigate", "reload"]) {
      for (const interval of [1, 2]) {
        await desktop.waitRetention();
        const work = await buildWork(desktop, `promote-${probe}-${interval}`);
        const promotion = await handover(entry, { work, replacement: { build: "/builds/candidate" }, probe, interval });
        const promoted = await indexDigest();
        check(entry, promoted === candidate, `Promotion ${probe} ${interval}: the window does not show the candidate`);
        await desktop.waitRetention();
        const rollback = await handover(entry, { work, replacement: { rollback: true } });
        const rolledBack = await indexDigest();
        check(entry, rolledBack === known, `Rollback after ${probe} ${interval}: the window does not show the known-good build`);
        entry.trials.push({ probe, interval, promotion: { ...promotion, showsCandidate: promoted === candidate }, rollback: { ...rollback, showsKnownGood: rolledBack === known } });
      }
    }
    return entry.trials.map(({ probe, interval, promotion, rollback }) => ({ probe, interval, promotion: promotion.summary, rollback: rollback.summary }));
  });

  await part("rollback", "same-version rollback (the rollbacks recorded in same-version-promotion)", async (entry) => {
    const promotion = results.parts.find((candidate) => candidate.part === "same-version-promotion");
    expect(promotion?.trials?.length === 4, "same-version-promotion did not run its four trials");
    for (const trial of promotion.trials) {
      check(entry, trial.rollback.showsKnownGood && trial.rollback.passed, `Rollback after ${trial.probe} ${trial.interval}: ${JSON.stringify(trial.rollback.summary)}`);
    }
    entry.endState = { frontend: "kiroshi", build: "known-good", watcher: "running on the replacement instance" };
    return promotion.trials.map((trial) => trial.rollback.summary);
  });

  await part("desktop-start", "desktop-start with the service up and with it down", async (entry) => {
    await ensureLoop(entry);
    entry.trials = [];
    // Up.
    await desktop.quit();
    let since = await desktop.launch();
    let load = await recordLoad(entry.part, "Desktop start, service up", since);
    entry.trials.push({ service: "up", frontend: load.usable ? "kiroshi" : (await desktop.state().catch(() => ({}))).title, load, saved: desktop.savedSource()?.server, screenshot: environment.screenshot("desktop-start-up") });
    check(entry, load.usable, "Desktop did not start on Kiroshi with the service up");
    // Down.
    await desktop.quit();
    await loop.stop(loopProcess);
    since = await desktop.launch();
    load = await recordLoad(entry.part, "Desktop start, service down", since, "bundled");
    const menu = await desktop.peekViewMenu("desktop-start-down-view-menu").catch(() => null);
    loopProcess = await startLoop();
    await sleep(20_000);
    const after20 = await desktop.state();
    since = Date.now();
    const picker = await desktop.choose(LOOP_ORIGIN, { shot: "desktop-start-down-return" });
    const back = await recordLoad(entry.part, "manual return with Use Custom Frontend…", since, "kiroshi", undefined, after20.timeOrigin);
    entry.trials.push({ service: "down", load, saved: desktop.savedSource()?.server, viewMenu: menu, frontendAfter20s: after20.customFrontend ? "custom" : "bundled", manualReturn: { picker, load: back }, screenshot: environment.screenshot("desktop-start-down-returned") });
    check(entry, load.usable, "Desktop did not start on its bundled frontend with the service down");
    check(entry, after20.customFrontend === false, "Desktop switched to the service without the user");
    check(entry, back.usable, "The manual return to Kiroshi failed");
    entry.endState = { frontend: "kiroshi", watcher: "running" };
    return entry.trials.map(({ service, load: { usable, domReadyMs, visibleMs } }) => ({ service, usable, domReadyMs, visibleMs }));
  });

  await part("private-https", "first-selection on a private HTTPS host with fingerprint approval, path blocked and network interrupted", async (entry) => {
    const lanFingerprint = lan.events(lanProcess).find((event) => event.event === "ready").fingerprint;
    const previous = await documentNow();
    let since = Date.now();
    entry.picker = await desktop.choose(LAN_ORIGIN, { shot: "lan-select" });
    check(entry, entry.picker.dialog !== null, "Desktop did not ask to trust the private service");
    const load = await recordLoad(entry.part, "Use Custom Frontend… with fingerprint approval", since, "kiroshi", undefined, previous);
    check(entry, load.usable, "Kiroshi did not load from the private HTTPS service");
    const saved = desktop.savedSource();
    const shownFingerprint = createHash("sha256").update(saved.publicKey).digest("hex").slice(0, 24).replace(/.{4}(?=.)/gu, "$& ");
    entry.fingerprint = { service: lanFingerprint, savedKey: shownFingerprint, dialog: entry.picker.dialog?.screenshot };
    check(entry, shownFingerprint === lanFingerprint, `Desktop saved a key with fingerprint ${shownFingerprint}, the service has ${lanFingerprint}`);
    await desktop.waitRetention();
    const work = await buildWork(desktop, "lan");
    entry.work = work;
    // A short block keeps the watch: retained navigation and first use, then retry in the same document.
    const marker = await desktop.mark();
    const before = await desktop.state();
    run("docker", ["network", "disconnect", environment.names.network, environment.names.lan]);
    environment.log("path-blocked", { detail: "kiroshi.lan disconnected" });
    since = Date.now();
    const blocked = await walk({ desktop, environment, page: desktop.page, work }, [
      ...viewSteps({ work, previewUrl: "http://127.0.0.1:8000/", marker }).filter((step) => /^settings (keybindings|diffs|threads)$/u.test(step.id)),
      ...atUseSteps({ marker }).filter((step) => /^licenses/u.test(step.id)),
    ], { tag: "lan-blocked" });
    run("docker", ["network", "connect", "--alias", "kiroshi.lan", environment.names.network, environment.names.lan]);
    environment.log("path-restored", { detail: "kiroshi.lan reconnected" });
    entry.blockedMs = Date.now() - since;
    const retry = await walk({ desktop, environment, page: desktop.page, work }, atUseSteps({ marker }).filter((step) => /^licenses/u.test(step.id)).map((step) => ({ ...step, action: async (context) => {
      await step.recover?.(context);
      await step.action(context);
    } })), { tag: "lan-retry" });
    const afterRetry = await desktop.state();
    entry.shortBlock = { blocked, retry, sameDocument: afterRetry.timeOrigin === before.timeOrigin && afterRetry.marker === marker, blockedMs: entry.blockedMs };
    for (const record of blocked.filter((step) => step.view)) check(entry, record.ok && record.timeOrigin === before.timeOrigin, `Blocked path: ${record.id}: ${record.observed}`);
    // A block past three heartbeats ends the watch; Desktop reconnects when the path clears.
    await go(desktop.page, work.route);
    await sleep(1500);
    await desktop.mark();
    const longBefore = await desktop.state();
    run("docker", ["network", "disconnect", environment.names.network, environment.names.lan]);
    environment.log("path-blocked", { detail: "kiroshi.lan disconnected for 60 s" });
    await sleep(60_000);
    const during = await desktop.state();
    since = Date.now();
    run("docker", ["network", "connect", "--alias", "kiroshi.lan", environment.names.network, environment.names.lan]);
    environment.log("path-restored", { detail: "kiroshi.lan reconnected" });
    const reconnect = await automaticRecovery(entry, since, "network interruption ended", longBefore.timeOrigin);
    const workCheck = await checkWork(desktop, work, { navigate: true });
    entry.longBlock = { stayedLoadedFor60s: during.timeOrigin === longBefore.timeOrigin && !during.unavailable, reconnect, workCheck: workCheck.items };
    check(entry, entry.longBlock.stayedLoadedFor60s, "The window left its document during a 60-second block");
    check(entry, workCheck.passed, `Work after the network interruption: ${JSON.stringify(workCheck.items)}`);
    return { fingerprint: entry.fingerprint, shortBlock: { sameDocument: entry.shortBlock.sameDocument, retry: retry.map(({ id, ok, observed }) => ({ id, ok, observed })) }, longBlock: { stayedLoadedFor60s: entry.longBlock.stayedLoadedFor60s, reconnectMs: reconnect.domReadyMs } };
  });

  await part("identity-change", "an untrusted identity at the saved address", async (entry) => {
    if (desktop.savedSource()?.server !== LAN_ORIGIN) {
      const previous = await documentNow();
      const since = Date.now();
      await desktop.choose(LAN_ORIGIN, { shot: "identity-select-lan" });
      await recordLoad(entry.part, "select the private service", since, "kiroshi", undefined, previous);
    }
    await desktop.waitRetention();
    const before = await desktop.state();
    await desktop.mark();
    await lan.stop(lanProcess);
    const impostor = lan.start({ state: "/state-other", build: "/builds/kiroshi" });
    await lan.ready(impostor);
    const impostorFingerprint = lan.events(impostor).find((event) => event.event === "ready").fingerprint;
    await sleep(15_000);
    const watching = await desktop.state();
    entry.whileWatching = { sameDocument: watching.timeOrigin === before.timeOrigin, unavailable: watching.unavailable, impostorWatchRequests: lan.events(impostor).filter((event) => event.event === "watch-open").length };
    check(entry, entry.whileWatching.sameDocument && !watching.unavailable, "Desktop left the loaded document when another identity answered");
    check(entry, entry.whileWatching.impostorWatchRequests >= 1, "Desktop never tried the new identity's watch");
    entry.whileWatching.impostorWatchOpens = lan.events(impostor).filter((event) => event.event === "watch-open").map((event) => event.at);
    const reloadAt = Date.now();
    desktop.keys("ctrl+r");
    // Desktop answers a document request that gets no response within 30 seconds with its
    // unavailable page, so the wait is longer than that.
    const reloaded = await waitFor(async () => {
      const state = await desktop.state();
      return state.timeOrigin !== before.timeOrigin ? state : null;
    }, "Reload made no new document within 60 seconds", 60_000);
    entry.reload = { unavailable: reloaded.unavailable, ms: Date.now() - reloadAt, screenshot: environment.screenshot("identity-reload") };
    check(entry, reloaded.unavailable, "Reload showed the other identity's assets");
    // Choosing the service again in the same Desktop session: recorded as observed.
    entry.pickerSameSession = await desktop.choose(LAN_ORIGIN, { decision: "cancel", shot: "identity-picker-same-session" });
    const keyOf = (saved) => createHash("sha256").update(saved.publicKey).digest("hex").slice(0, 24).replace(/.{4}(?=.)/gu, "$& ");
    let saved = desktop.savedSource();
    check(entry, saved.server === LAN_ORIGIN && keyOf(saved) !== impostorFingerprint, "Desktop saved the new identity");
    // Desktop starts with the new identity answering: it keeps its bundled frontend.
    await desktop.quit();
    let since = await desktop.launch();
    const start = await recordLoad(entry.part, "Desktop start with another identity at the saved address", since, "bundled");
    entry.startup = { bundled: start.usable, saved: desktop.savedSource()?.server, screenshot: environment.screenshot("identity-startup") };
    check(entry, start.usable, "Desktop did not keep its bundled frontend when the saved identity changed");
    entry.picker = await desktop.choose(LAN_ORIGIN, { decision: "cancel", shot: "identity-picker" });
    check(entry, entry.picker.dialog !== null, "After restart, Desktop did not warn about the changed identity");
    saved = desktop.savedSource();
    check(entry, saved.server === LAN_ORIGIN && keyOf(saved) !== impostorFingerprint, "Cancelling saved the new identity");
    await lan.stop(impostor);
    lanProcess = lan.start({ build: "/builds/kiroshi" });
    await lan.ready(lanProcess);
    const bundledDocument = await documentNow();
    since = Date.now();
    entry.trusted = await desktop.choose(LAN_ORIGIN, { shot: "identity-trusted-again" });
    check(entry, entry.trusted.dialog === null, "Desktop asked again for the identity it already trusts");
    const back = await recordLoad(entry.part, "reselect the trusted identity", since, "kiroshi", undefined, bundledDocument);
    check(entry, back.usable, "Kiroshi did not load from the trusted identity");
    return { whileWatching: entry.whileWatching, reload: { unavailable: entry.reload.unavailable, ms: entry.reload.ms }, pickerSameSession: { warned: Boolean(entry.pickerSameSession.dialog), refused: Boolean(entry.pickerSameSession.pickerError) }, startup: entry.startup.bundled, warnedAfterRestart: Boolean(entry.picker.dialog) };
  });

  await part("tampering-and-origins", "tampered responses and origins Desktop or the service refuse", async (entry) => {
    // A relay that changes bytes after the service signed them.
    run("docker", ["exec", "-d", environment.names.loop, "sh", "-c", "exec node /tamper.mjs 3782 3780 >> /logs/tamper.log 2>&1"]);
    await sleep(1000);
    let previous = await documentNow();
    let since = Date.now();
    await desktop.choose(TAMPER_ORIGIN, { shot: "tamper-select" });
    const load = await recordLoad(entry.part, "select the relay", since, "kiroshi", undefined, previous);
    check(entry, load.usable, "Kiroshi did not load through the faithful relay");
    const tamper = (path) => environment.exec(environment.names.desktop, `curl -s -X POST 'http://127.0.0.1:3783/tamper?path=${encodeURIComponent(path)}'`);
    tamper("/plugins/synthetic/1.0.0/index.js");
    entry.bundle = await desktop.page.evaluate(async () => {
      try {
        await import("/plugins/synthetic/1.0.0/index.js?tampered");
        return { loaded: true };
      } catch (error) {
        return { loaded: false, error: String(error.message).slice(0, 120) };
      }
    });
    entry.bundleResponse = desktop.since(since).filter((event) => event.kind === "failed-response" && event.url.includes("/plugins/")).map(({ url, status }) => ({ path: url.replace("t3code://app", ""), status }));
    check(entry, !entry.bundle.loaded && entry.bundleResponse.some((response) => response.status === 503), `A tampered plugin bundle ran: ${JSON.stringify(entry)}`);
    tamper("/");
    const before = await desktop.state();
    desktop.keys("ctrl+r");
    const reloaded = await waitFor(async () => {
      const state = await desktop.state();
      return state.timeOrigin !== before.timeOrigin ? state : null;
    }, "Reload made no new document", 30_000);
    entry.document = { unavailable: reloaded.unavailable, screenshot: environment.screenshot("tamper-document") };
    check(entry, reloaded.unavailable, "A tampered document was shown");
    // Back to the service itself.
    previous = await documentNow();
    since = Date.now();
    await desktop.choose(LOOP_ORIGIN, { shot: "tamper-return" });
    await recordLoad(entry.part, "return to the service", since, "kiroshi", undefined, previous);
    environment.exec(environment.names.loop, "pkill -f tamper.mjs || true");
    // Origins Desktop refuses in the picker.
    entry.refusedByDesktop = [];
    for (const origin of ["https://example.com", `${LOOP_ORIGIN}/kiroshi`]) {
      const picked = await desktop.choose(origin, { shot: `origin-${entry.refusedByDesktop.length + 1}` });
      entry.refusedByDesktop.push({ origin, refused: picked.pickerError !== null && picked.dialog === null, screenshot: picked.pickerError });
      check(entry, picked.pickerError !== null, `Desktop accepted ${origin}`);
    }
    check(entry, desktop.savedSource()?.server === LOOP_ORIGIN, "A refused origin changed the saved source");
    // Origins and hosts the service refuses.
    const curl = (args) => environment.exec(environment.names.desktop, `curl -s -o /dev/null -w '%{http_code}' ${args}`);
    entry.refusedByService = {
      foreignPageOrigin: curl(`-H 'x-t3code-desktop-frontend: ${"0".repeat(32)}' -H 'Origin: https://attacker.example' ${LOOP_ORIGIN}/`),
      otherHost: curl(`-H 'x-t3code-desktop-frontend: ${"0".repeat(32)}' -H 'Host: attacker.example:3780' ${LOOP_ORIGIN}/`),
      withoutChallenge: curl(`${LOOP_ORIGIN}/`),
      publicOrigin: environment.exec(environment.names.loop, "node /service/bin/kiroshi-service.mjs serve --state /tmp/public --origin https://kiroshi.example.com 2>&1; echo exit=$?").split("\n").slice(-2).join(" "),
    };
    check(entry, entry.refusedByService.foreignPageOrigin === "403" && entry.refusedByService.otherHost === "421" && entry.refusedByService.withoutChallenge === "404" && /exit=2/u.test(entry.refusedByService.publicOrigin), `The service answered ${JSON.stringify(entry.refusedByService)}`);
    return { bundle: entry.bundle, document: entry.document.unavailable, refusedByDesktop: entry.refusedByDesktop.map(({ origin, refused }) => ({ origin, refused })), refusedByService: entry.refusedByService };
  });

  await part("at-use", "service-outage: first use of each feature that fetches assets at use", async (entry) => {
    await ensureLoop(entry);
    // A fresh document in which no feature has been used yet.
    const previous = await documentNow();
    let since = Date.now();
    desktop.keys("ctrl+shift+r");
    await recordLoad(entry.part, "fresh document for first use", since, "kiroshi", undefined, previous);
    await desktop.waitRetention();
    const work = { route: (await desktop.state()).hash };
    // A finished reply for read aloud, made through the backend before the outage.
    environment.desktopShell("timeout 300 /opt/t3-server/t3 thread start /home/t3/project 'Synthetic reply' --title 'Synthetic reply' --provider devReplay --model showcase --wait >/dev/null 2>&1 || true");
    const replyThread = environment.backendThreads().find((thread) => thread.title === "Synthetic reply");
    expect(replyThread, "The finished reply was not made");
    const reply = { route: `#/${new URL(replyThread.link).pathname.split("/").slice(-2).join("/")}`, status: replyThread.status };
    entry.reply = reply;
    const marker = await desktop.mark();
    const before = await desktop.state();
    await loop.stop(loopProcess);
    const context = { desktop, environment, page: desktop.page, work, reply };
    const steps = atUseSteps({ marker });
    entry.firstUse = await walk(context, steps, { tag: "at-use" });
    const after = await desktop.state();
    entry.stayedInFeature = after.timeOrigin === before.timeOrigin && after.marker === marker && !after.unavailable;
    check(entry, entry.stayedInFeature, "A first use during the outage reloaded the window or showed the unavailable page");
    for (const record of entry.firstUse) check(entry, record.timeOrigin === before.timeOrigin && !record.unavailable, `${record.id}: left the loaded document`);
    since = Date.now();
    loopProcess = await startLoop();
    entry.recovery = await automaticRecovery(entry, since, "service returned after first use", before.timeOrigin);
    await desktop.waitRetention();
    const failed = steps.filter((step) => !entry.firstUse.find((record) => record.id === step.id).ok);
    entry.notExercised = entry.firstUse.filter((record) => record.unreachable).map(({ feature, id, observed, unreachable, failures, screenshot }) => ({ feature, step: id, observed, reason: unreachable, failedRequests: failures, screenshot }));
    entry.afterReturn = await walk({ ...context, page: desktop.page }, failed.map((step) => ({ ...step, action: async (ctx) => {
      await step.recover?.(ctx).catch?.(() => {});
      await step.action(ctx);
    } })), { tag: "at-use-return" });
    entry.exceptions = entry.firstUse.filter((record) => !record.ok).map((record) => {
      const again = entry.afterReturn.find((item) => item.id === record.id);
      return { feature: record.feature, step: record.id, duringOutage: record.observed, failedRequests: record.failures, worksAfterReturn: again?.ok ?? null, afterReturn: again?.observed ?? null, recoveredBy: again?.ok ? "Desktop reloaded the window when the service returned; the feature then worked when opened again" : "not recovered", screenshot: record.screenshot };
    });
    for (const exception of entry.exceptions) check(entry, exception.worksAfterReturn, `${exception.step} did not work after the service returned: ${exception.afterReturn}`);
    return { features: entry.firstUse.length, workedDuringOutage: entry.firstUse.filter((record) => record.ok && !record.unreachable).map((record) => record.id), exceptions: entry.exceptions.map(({ step, duringOutage, worksAfterReturn }) => ({ step, duringOutage, worksAfterReturn })), notExercised: entry.notExercised.map(({ step, reason }) => ({ step, reason })) };
  });

  await part("repeated-loads", "repeated signed restarts and promotions in one profile with the code cache kept", async (entry) => {
    await ensureLoop(entry);
    entry.cycles = [];
    const work = await buildWork(desktop, "repeat");
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      for (const [kind, replacement] of [["restart", {}], ["promotion", { build: "/builds/candidate" }], ["rollback", { rollback: true }]]) {
        await desktop.waitRetention();
        const outcome = await handover(entry, { work, replacement, quick: true });
        const menu = await desktop.peekViewMenu(`repeat-${cycle}-${kind}-view-menu`).catch(() => null);
        entry.cycles.push({ cycle, kind, usableMs: outcome.load.domReadyMs, visibleMs: outcome.load.visibleMs, work: outcome.workCheck, nativeRecoveryMenu: menu, codeCache: codeCache() });
        check(entry, outcome.load.usable, `Cycle ${cycle} ${kind}: no usable window`);
      }
    }
    return entry.cycles.map(({ cycle, kind, usableMs, visibleMs }) => ({ cycle, kind, usableMs, visibleMs }));
  });

  await part("measurements", "startup time and memory over repeated cold starts: bundled, stock reference signed, Kiroshi signed", async (entry) => {
    const count = Number(options["cold-starts"]);
    entry.variants = {};
    const variants = [["kiroshi-signed", LOOP_ORIGIN, "kiroshi"], ["stock-signed", STOCK_ORIGIN, "custom"], ["bundled", null, "bundled"]];
    for (const [name, origin, kind] of variants) {
      const previous = await documentNow();
      const since = Date.now();
      if (origin) {
        await desktop.choose(origin, { shot: `measure-${name}-select` });
        await recordLoad(entry.part, `select ${name}`, since, kind, undefined, previous);
      } else {
        await desktop.viewMenu(VIEW.restoreBundled);
        await recordLoad(entry.part, "restore bundled for measurement", since, "bundled", undefined, previous);
      }
      entry.variants[name] = [];
      for (let index = 0; index < count; index += 1) {
        await desktop.quit();
        const since = await desktop.launch();
        const load = await recordLoad(entry.part, `cold start ${name} ${index + 1}`, since, kind);
        if (kind === "kiroshi") await desktop.waitRetention();
        await sleep(5000);
        const metrics = await desktop.page.context().newCDPSession(desktop.page).then(async (session) => {
          await session.send("Performance.enable");
          const { metrics: values } = await session.send("Performance.getMetrics");
          return Object.fromEntries(values.filter(({ name: key }) => ["JSHeapUsedSize", "Nodes", "Documents"].includes(key)).map(({ name: key, value }) => [key, value]));
        });
        const resources = await desktop.evaluate(() => performance.getEntriesByType("resource").length);
        // Desktop's protocol requests do not appear in resource timing; the signing service counts them.
        const host = name === "kiroshi-signed" ? [loop, loopProcess] : name === "stock-signed" ? [stockHost, stockProcess] : null;
        const signed = host ? host[0].control(host[1], "GET", "/status").signedRequests : null;
        const requests = signed === null ? null : signed - (entry.lastSigned?.[name] ?? 0);
        entry.lastSigned = { ...entry.lastSigned, [name]: signed };
        const memory = desktop.rendererMemory();
        entry.variants[name].push({ domReadyMs: load.domReadyMs, visibleMs: load.visibleMs, firstContentfulPaintMs: load.firstContentfulPaintMs, retentionMs: load.retention ? null : null, heapMb: metrics.JSHeapUsedSize / 1e6, nodes: metrics.Nodes, requests, resources, rendererPssMb: Math.max(...memory.map((process) => process.pssKb)) / 1024 });
        check(entry, load.usable, `${name} cold start ${index + 1}: no usable window`);
      }
    }
    // Leave Desktop on Kiroshi.
    const previous = await documentNow();
    const since = Date.now();
    await desktop.choose(LOOP_ORIGIN, { shot: "measure-return" });
    await recordLoad(entry.part, "return to Kiroshi", since, "kiroshi", undefined, previous);
    const median = (values) => {
      const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
      return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
    };
    entry.medians = Object.fromEntries(Object.entries(entry.variants).map(([name, samples]) => [name, Object.fromEntries(["domReadyMs", "visibleMs", "firstContentfulPaintMs", "heapMb", "nodes", "requests", "rendererPssMb"].map((key) => [key, median(samples.map((sample) => sample[key]))]))]));
    results.measurements = { coldStarts: count, medians: entry.medians, samples: entry.variants };
    return entry.medians;
  });
}

function codeCache() {
  return environment.desktopShell("d=\"$HOME/.config/t3code-v2/Code Cache\"; [ -d \"$d\" ] && echo \"$(du -sb \"$d\" | cut -f1) bytes, $(find \"$d\" -type f | wc -l) files\" || echo absent");
}

let probeTargets = 0;
const sameDocumentAs = (before, after) => before.timeOrigin === after.timeOrigin && before.marker === after.marker && !after.unavailable;

/**
 * Replaces the loopback service process under the same key through the three signed-handover
 * intervals, holding the first until the replacement has passed its startup checks and the second
 * until the probe ran. `probe` ("navigate" or "reload") runs in `interval` 1 or 2.
 */
async function handover(entry, { work, replacement, probe = null, interval = null, quick = false }) {
  const record = { replacement, probe, interval, timeline: {} };
  const t = (name) => {
    record.timeline[name] = now();
    return Date.now();
  };
  await go(desktop.page, work.route);
  await sleep(1000);
  const before = await desktop.state();
  await desktop.mark();
  const next = loop.start({ ...replacement, holdListen: true });
  await loop.ready(next, "holding");
  record.replacementReady = loop.events(next).find((event) => event.event === "ready");
  const stopped = t("old process stopped");
  await loop.stop(loopProcess);
  const probeRun = async () => {
    const start = Date.now();
    if (probe === "navigate") {
      // A settings page this document has not opened, which the stock router does not redirect.
      probeTargets += 1;
      const target = ["#/settings/tools", "#/settings/worktrees", "#/settings/diagnostics", "#/settings/keybindings"][probeTargets % 4];
      await go(desktop.page, target);
      await sleep(1500);
      const state = await desktop.state();
      const text = await desktop.page.evaluate(() => document.body.innerText);
      record.probe = { probe, interval, target, sameDocument: state.timeOrigin === before.timeOrigin, unavailable: state.unavailable, rendered: state.hash === target && !/Something went wrong/u.test(text) && text.trim().length > 0, ms: Date.now() - start, screenshot: environment.screenshot(`probe-${probe}-${interval}-${record.timeline["old process stopped"].slice(11, 19).replaceAll(":", "")}`) };
      await go(desktop.page, work.route);
    } else if (probe === "reload") {
      await desktop.viewMenu(VIEW.reload);
      const state = await waitFor(async () => {
        const current = await desktop.state();
        return current.timeOrigin !== before.timeOrigin ? current : null;
      }, "Reload made no new document", 30_000);
      record.probe = { probe, interval, unavailable: state.unavailable, title: state.title, ms: Date.now() - start, screenshot: environment.screenshot(`probe-${probe}-${interval}-${record.timeline["old process stopped"].slice(11, 19).replaceAll(":", "")}`) };
    }
  };
  if (interval === 1) await probeRun();
  else await sleep(quick ? 500 : 3000);
  loop.control(next, "POST", "/watches/hold");
  const listening = t("replacement listening");
  loop.control(next, "POST", "/listen");
  if (interval === 2) await probeRun();
  else await sleep(quick ? 500 : 3000);
  const released = t("watch released");
  loop.control(next, "POST", "/watches/release");
  const load = await desktop.waitUsable(released, { kind: "kiroshi", timeout: 120_000, after: probe === "reload" ? (await documentNow()) : before.timeOrigin });
  results.loads.push({ index: results.loads.length + 1, part: entry.part, trigger: `handover ${replacement.build ? "promotion" : replacement.rollback ? "rollback" : "restart"}${probe ? ` probe ${probe} ${interval}` : ""}`, at: now(), kind: "kiroshi", usable: load.usable, domReadyMs: load.domReadyMs ?? null, visibleMs: load.visibleMs ?? null, timeOrigin: load.state?.timeOrigin ?? null });
  const watchAccepted = loop.events(next).find((event) => event.event === "watch-open");
  record.noListenerMs = listening - stopped;
  record.secondIntervalMs = released - listening;
  record.watchAcceptedAfterReleaseMs = watchAccepted ? Date.parse(watchAccepted.at) - released : null;
  record.windowShowsBuildAfterReleaseMs = load.domReadyMs ?? null;
  record.visibleAfterReleaseMs = load.visibleMs ?? null;
  const reloads = new Set(desktop.since(stopped, "load").map((event) => event.at)).size;
  record.documentsLoaded = reloads;
  loopProcess = next;
  const workCheck = await checkWork(desktop, work, { navigate: true });
  record.workCheck = workCheck.items;
  record.load = load;
  record.passed = load.usable && workCheck.passed && (probe === "reload" || reloads === 1);
  check(entry, load.usable, `Handover ${JSON.stringify(replacement)}: the window did not show the build`);
  check(entry, workCheck.passed, `Handover ${JSON.stringify(replacement)}${probe ? ` ${probe} ${interval}` : ""}: work lost ${JSON.stringify(workCheck.items)}`);
  if (probe !== "reload") check(entry, reloads === 1, `Handover ${JSON.stringify(replacement)}: ${reloads} document loads instead of one`);
  if (probe === "navigate") check(entry, record.probe.sameDocument && record.probe.rendered && !record.probe.unavailable, `Probe navigate in interval ${interval}: ${JSON.stringify(record.probe)}`);
  record.summary = { noListenerMs: record.noListenerMs, secondIntervalMs: record.secondIntervalMs, watchAcceptedAfterReleaseMs: record.watchAcceptedAfterReleaseMs, windowShowsBuildAfterReleaseMs: record.windowShowsBuildAfterReleaseMs, documentsLoaded: reloads, probe: record.probe ? { unavailable: record.probe.unavailable, sameDocument: record.probe.sameDocument ?? null } : null, work: workCheck.passed };
  void quick;
  return record;
}

async function bridgeFacts() {
  const page = desktop.page;
  const facts = await page.evaluate(async () => {
    const bridge = window.desktopBridge ?? {};
    const methods = Object.keys(bridge).sort();
    let localServer = null;
    try {
      // The addresses the bridge gives the window for Desktop's own server, without its token.
      const bootstraps = await bridge.getLocalEnvironmentBootstraps?.();
      localServer = JSON.stringify(bootstraps, (key, value) => (/token|secret|bearer/iu.test(key) ? "(present)" : value));
    } catch (error) {
      localServer = `error ${error.message}`;
    }
    return { methods, localServer };
  });
  await go(page, "#/settings/connections");
  await sleep(2000);
  const text = await deepText(page);
  facts.environments = (/Environments[\s\S]{0,600}/u.exec(text)?.[0] ?? "").replace(/\s+/gu, " ").slice(0, 400);
  facts.kiroshiSignInAsked = /Sign in to Kiroshi|Kiroshi sign-in|Pair with Kiroshi/iu.test(await page.evaluate(() => document.body.innerText));
  facts.summary = { methods: facts.methods.length, localServer: facts.localServer, pairedEnvironment: facts.environments.includes("synthetic-remote") };
  return facts;
}

try {
  await main();
} catch (error) {
  results.notes.push(`Stopped: ${error.stack}`);
} finally {
  results.finishedAt = now();
  const summary = summarize(results);
  results.result = summary.result;
  results.summary = summary;
  save();
  writeFileSync(join(out, "report.md"), summary.markdown);
  await desktop?.disconnect();
  process.stdout.write(`${summary.result}: ${summary.passed}/${summary.total} parts\n`);
  if (!options.keep) {
    for (const name of [environment.names.loop, environment.names.lan, environment.names.desktop]) {
      try {
        run("docker", ["rm", "-f", name]);
      } catch {}
    }
    try {
      run("docker", ["network", "rm", environment.names.network]);
    } catch {}
  }
  process.exit(summary.result === "passed" ? 0 : 1);
}


