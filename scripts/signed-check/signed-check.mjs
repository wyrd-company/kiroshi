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
//     [--wayland-evidence <capture-sounds trial results.json>] [--final-acceptance]
//     [--network-image <packet filter helper image>] [--stall-origins https,loopback]
//
// Each part ends passed, failed, blocked (evidence it needs could not be had here),
// pending-decision (an outcome the operator has to judge) or deferred (evidence an operator
// decision moved to final acceptance). decisions.mjs records the decisions and settles each part
// against them. The run's result is the worst of its parts in that order. It exits 0 only when
// every part passed, 3 when the only shortfall is deferred evidence, and 1 otherwise.
// --final-acceptance applies no deferral, for the run on the exact integrated candidate.
// --wayland-evidence gives the capture-sounds trial's results for the same build, which cover the
// capture sounds this X11 desktop cannot reach. --parts runs only the matching parts after setup,
// for trying a change; such a run always fails.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { checkDownloadRecord, loadReleaseInput } from "../release-input.mjs";
import { Desktop, VIEW } from "./desktop.mjs";
import { PNG, writeCertificates, writeProject, writeReplayMath } from "./fixtures.mjs";
import { Environment, expect, now, run, ServiceHost, sleep, waitFor } from "./lib.mjs";
import { summarize } from "./summary.mjs";
import { checkedRows, validity, windowLoad } from "./timing-validity.mjs";
import { assess } from "./decisions.mjs";
import { readProxyFetches } from "./netlog.mjs";
import { atUseCoverage, atUseSteps, chooseOption, deepText, go, proxyRequestsIn, requestsSince, SETTINGS_VIEWS, viewShows, viewSteps, walk } from "./walk.mjs";
import { buildWork, checkWork, terminalTakesInput } from "./work.mjs";
import { HostLoad } from "./host-load.mjs";
import { repeatedStalls } from "./repeated-stalls.mjs";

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
    "wayland-evidence": { type: "string" },
    "final-acceptance": { type: "boolean" },
    "network-image": { type: "string" },
    "stall-origins": { type: "string", default: "https,loopback" },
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
// Bytes the first-use steps paste into the composer.
const fixtures = { png: Buffer.from(PNG, "base64"), heic: null };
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
    // Provisional: assess() settles what each part observed against the decisions at the end.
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
  entry.events = (desktop?.since(started) ?? []).filter((event) => event.kind !== "load" && event.kind !== "response").map(({ at, kind, url, status, failure, document }) => ({ at, kind, path: url?.replace("t3code://app", ""), status, failure, document }));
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
let baselineHost;
let loopProcess;
let lanProcess;
let stockProcess;
// Chromium lists system voices on Linux only with this switch. Every launch passes it, so read
// aloud has voices; setup records the voices with and without it, and results that need voices
// hold for a Desktop started with it, not for a default install.
const SPEECH_SWITCHES = ["--enable-speech-dispatcher"];
const LOOP_ORIGIN = "http://127.0.0.1:3780";
// Where the first-use part's Desktop session writes Chromium's network log, in the container.
const NET_LOG = "/tmp/netlog-at-use.json";
const LAN_ORIGIN = "https://kiroshi.lan:8443";
const STOCK_ORIGIN = "http://127.0.0.1:3785";
// The Kiroshi build with an empty retained list, the measurements' baseline for what retention costs.
const BASELINE_ORIGIN = "http://127.0.0.1:3786";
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

/**
 * Where the window is after it came back on its own, before anything navigates: the route, what
 * kind of view it is and a screenshot. A new draft is a draft other than the work's own thread.
 */
async function crashLanding(work, shot) {
  const state = await desktop.state().catch(() => null);
  const hash = state?.hash ?? null;
  const kind = hash === null ? "no window" : hash === work.route ? "the route it showed before" : /^#\/draft\//u.test(hash) ? "a new draft" : hash === "#/" ? "the root route" : `another route`;
  return { hash, kind, composer: state?.composer ?? null, screenshot: environment.screenshot(shot) };
}

/**
 * The files the Kiroshi build fetches only at use, by feature group, from its build report, with
 * two groups the report lists apart: the open-source notices and the stylesheet's fonts for other
 * scripts. The build's epub-preview.html is the mobile apps' EPUB page; Desktop shows EPUB with the
 * Office viewer and never loads it.
 */
function atUseInventory() {
  const retention = JSON.parse(readFileSync(join(builds.kiroshi, "report.json"), "utf8")).retention;
  const groups = {};
  for (const item of retention.atUse) for (const feature of item.features) (groups[feature] ??= []).push(item.file);
  groups["open-source notices"] = retention.unlisted.filter((item) => item.file === "third-party-licenses.json").map((item) => item.file);
  groups["stylesheet fonts for other scripts"] = retention.stylesheetReferences.map((item) => item.file).filter((file) => !/latin/u.test(file));
  return groups;
}

/**
 * Prepares first use in the current document: System voices for read aloud, math rendering, the
 * stock speech model through Settings → Voice, and a finished reply with a formula from the
 * synthetic Replay transcript. Notification sounds are left off: turning them on is their first use.
 */
async function prepareFirstUse() {
  const page = desktop.page;
  await go(page, "#/settings/appearance");
  const math = page.locator('[role=switch][aria-label="Render math"]').first();
  await math.waitFor({ timeout: 15_000 });
  if ((await math.getAttribute("aria-checked")) !== "true") await math.click();
  await go(page, "#/settings/voice");
  await chooseOption(page, page.locator('[aria-label="Read-aloud provider"]').first(), "System voices");
  // The stock speech model downloads on the server, with no account, licence prompt or key.
  const model = page.locator('[role="dialog"][aria-label="Settings"] [role="region"]:visible').first();
  const started = Date.now();
  const download = page.getByRole("button", { name: "Download", exact: true });
  if (await download.count()) await download.first().click();
  const ready = await waitFor(async () => /Parakeet[^\n]*·\s*Ready/u.exec(await model.innerText())?.[0] ?? null, "The speech model did not finish downloading within 20 minutes", 20 * 60_000, 2000);
  const speechModel = { shown: ready.replace(/\s+/gu, " "), downloadMs: Date.now() - started, file: environment.desktopShell("ls -l /home/t3/.t3/userdata/speech/models/ | tail -n +2") };
  await page.keyboard.press("Escape").catch(() => {});
  // The reply read aloud reads: made through the backend, as a user's earlier turn would be.
  // The copy of the Replay agent with the synthetic transcript, registered now rather than at the
  // container's start: Desktop's first run counts every ready agent other than the stock Replay
  // instance, and would start differently with it. The server picks up its settings file live.
  environment.desktopShell(`cat >/tmp/add-replay-math.mjs <<'SCRIPT'
import { readFileSync, renameSync, writeFileSync } from "node:fs";
const file = "/home/t3/.t3/userdata/settings.json";
const settings = JSON.parse(readFileSync(file, "utf8"));
settings.providerInstances.devReplayMath = { displayName: "Replay math (synthetic)", driver: "acpRegistry", config: { source: "local", commandPath: "/opt/node/bin/node", commandArgs: ["/home/t3/replay-math/dev-replay-agent.ts"] } };
writeFileSync(\`\${file}.next\`, JSON.stringify(settings, null, 2));
renameSync(\`\${file}.next\`, file);
SCRIPT
/opt/node/bin/node /tmp/add-replay-math.mjs`);
  await sleep(3000);
  // The server lists a provider's models only once it has run the agent; until then it offers
  // "default", which the agent plays as its first scenario, the showcase.
  environment.desktopShell("for model in showcase default showcase; do timeout 300 /opt/t3-server/t3 thread start /home/t3/project 'Synthetic math reply' --title 'Synthetic math reply' --provider devReplayMath --model $model --wait >/tmp/math-reply.log 2>&1 && break; sleep 3; done; true");
  const replyThread = environment.backendThreads().find((thread) => thread.title === "Synthetic math reply");
  expect(replyThread, "The reply with a formula was not made");
  const reply = { route: `#/${new URL(replyThread.link).pathname.split("/").slice(-2).join("/")}`, status: replyThread.status };
  return { readAloud: "System voices", renderMath: true, speechModel, reply };
}

/**
 * Writes a copy of the Kiroshi build whose index.html holds an empty retained list, and returns
 * how it differs from the build: only index.html, whose digests it records.
 */
function writeBaselineBuild(folder) {
  cpSync(dist(builds.kiroshi), folder, { recursive: true });
  const index = join(folder, "index.html");
  const html = readFileSync(index, "utf8");
  const pattern = /(<script type="application\/json" id="kiroshi-build">)([\s\S]*?)(<\/script>)/u;
  const data = JSON.parse(pattern.exec(html)[2]);
  const retained = { js: data.retain.js.length, css: data.retain.css.length };
  data.retain = { js: [], css: [] };
  writeFileSync(index, html.replace(pattern, (_, open, _json, close) => `${open}${JSON.stringify(data).replaceAll("<", "\\u003c")}${close}`));
  const original = listingOf(builds.kiroshi);
  const changed = [...original].filter(([file, digest]) => sha256(readFileSync(join(folder, file))) !== digest).map(([file]) => file);
  expect(JSON.stringify(changed) === JSON.stringify(["index.html"]), `The baseline build differs in ${changed.join(", ")}`);
  return { from: "the Kiroshi build", changed, retainedInKiroshi: retained, retainedInBaseline: { js: 0, css: 0 }, indexHtml: { kiroshi: original.get("index.html"), baseline: sha256(readFileSync(index)) } };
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
    // Read aloud's math speech needs a reply with a formula: an unchanged copy of the stock Replay
    // agent plays a synthetic transcript. The HEIC photo pasted at first use is the stock release's
    // own test image.
    results.provenance.replayMath = writeReplayMath(join(work, "fixtures"), join(builds.kiroshi, "source"));
    const heicPath = join(builds.kiroshi, "source", "apps", "web", "test", "fixtures", "images", "photo.heic");
    fixtures.heic = readFileSync(heicPath);
    results.provenance.pastedImages = { png: { sha256: sha256(fixtures.png), source: "synthetic, in fixtures.mjs" }, heic: { sha256: sha256(fixtures.heic), source: "apps/web/test/fixtures/images/photo.heic in the release source" } };
    const tls = writeCertificates(join(work, "tls"), "kiroshi.lan");
    mkdirSync(join(work, "plugins", "synthetic", "1.0.0"), { recursive: true });
    writeFileSync(join(work, "plugins", "synthetic", "1.0.0", "index.js"), 'globalThis.__kiroshiSyntheticPlugin = "loaded";\nexport const loaded = true;\n');
    for (const dir of ["state-loop", "state-lan", "state-lan-other", "state-stock", "state-baseline", "logs-loop", "logs-lan"]) mkdirSync(join(work, dir), { recursive: true });
    results.provenance.baselineBuild = writeBaselineBuild(join(work, "baseline"));
    chmodSync(join(work, "fixtures"), 0o755);
    run("docker", ["network", "create", environment.names.network]);
    const mounts = (pairs) => pairs.flatMap(([from, to, mode = "ro"]) => ["-v", `${from}:${to}:${mode}`]);
    run("docker", ["run", "-d", "--name", environment.names.desktop, "--network", environment.names.network, "--shm-size=2g", "-p", `127.0.0.1:${options["cdp-port"]}:9223`, ...mounts([[join(here, "start.sh"), "/harness/start.sh"], [join(here, "desktop.sh"), "/harness/desktop.sh"], [join(work, "fixtures"), "/fixtures"], [options.node, "/opt/node"], [join(builds.kiroshi, "source"), "/work/t3code"], [tls.ca, "/ca/ca.pem"]]), options.image, "/harness/start.sh"]);
    await waitFor(() => environment.exec(environment.names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", "The Desktop container did not become ready", 60_000, 500);
    const serviceMounts = (logs, state) => mounts([[join(kiroshiRoot, "packages", "service"), "/service"], [dist(builds.kiroshi), "/builds/kiroshi"], [dist(builds.stock), "/builds/stock"], [dist(builds.candidate), "/builds/candidate"], [join(work, "plugins"), "/plugins"], [join(work, logs), "/logs", "rw"], [join(work, state), "/state", "rw"]]);
    run("docker", ["run", "-d", "--name", environment.names.loop, "--network", `container:${environment.names.desktop}`, "--user", "1000:1000", ...serviceMounts("logs-loop", "state-loop"), ...mounts([[join(work, "state-stock"), "/state-stock", "rw"], [join(work, "state-baseline"), "/state-baseline", "rw"], [join(work, "baseline"), "/builds/baseline"], [join(here, "tamper.mjs"), "/tamper.mjs"]]), options["service-image"], "sleep", "infinity"]);
    run("docker", ["run", "-d", "--name", environment.names.lan, "--network", environment.names.network, "--network-alias", "kiroshi.lan", "--user", "1000:1000", ...serviceMounts("logs-lan", "state-lan"), ...mounts([[join(work, "state-lan-other"), "/state-other", "rw"], [tls.cert, "/tls/cert.pem"], [tls.key, "/tls/key.pem"]]), options["service-image"], "sleep", "infinity"]);
    loop = new ServiceHost(environment, { container: environment.names.loop, origin: LOOP_ORIGIN, listen: "127.0.0.1:3780", controlBase: 4100, label: "loop" });
    stockHost = new ServiceHost(environment, { container: environment.names.loop, origin: STOCK_ORIGIN, listen: "127.0.0.1:3785", controlBase: 4300, label: "stock" });
    baselineHost = new ServiceHost(environment, { container: environment.names.loop, origin: BASELINE_ORIGIN, listen: "127.0.0.1:3786", controlBase: 4400, label: "baseline" });
    lan = new ServiceHost(environment, { container: environment.names.lan, origin: LAN_ORIGIN, listen: "0.0.0.0:8443", controlBase: 4500, label: "lan", tls: true });
    loopProcess = await startLoop();
    lanProcess = lan.start({ build: "/builds/kiroshi" });
    await lan.ready(lanProcess);
    stockProcess = stockHost.start({ state: "/state-stock", build: "/builds/stock" });
    await stockHost.ready(stockProcess);
    const { chromium } = await import(join(builds.kiroshi, "source", "apps", "web", "node_modules", "playwright", "index.mjs"));
    desktop = new Desktop(environment, { cdp: `http://127.0.0.1:${options["cdp-port"]}`, chromium, switches: SPEECH_SWITCHES });
    // The voices Chromium lists without the speech switch, as a default install has, then with it.
    const voices = async () => {
      let count = 0;
      for (let attempt = 0; attempt < 20 && count === 0; attempt += 1) {
        count = await desktop.evaluate(() => speechSynthesis.getVoices().length).catch(() => 0);
        if (count === 0) await sleep(500);
      }
      return count;
    };
    await desktop.launch([]);
    const withoutSwitch = await voices();
    await desktop.quit();
    await desktop.launch();
    const withSwitch = await voices();
    results.provenance.speech = { switches: SPEECH_SWITCHES, voicesWithoutSwitches: withoutSwitch, voicesWithSwitches: withSwitch, speechService: environment.desktopShell("speech-dispatcher --version 2>/dev/null | head -1; espeak-ng --version 2>/dev/null | head -1").split("\n"), scope: "Every Desktop launch in this run passes these switches. Read aloud with system voices needs them on Linux; its results do not describe a default install." };
    expect(withSwitch > 0, `Chromium listed no system voices with ${SPEECH_SWITCHES.join(" ")}`);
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
  let bundledSignIn;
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
    // The stock sign-in as far as it goes without an account, for comparison with Kiroshi.
    bundledSignIn = await signInOffer("bundled");
    entry.signInOffer = bundledSignIn;
    check(entry, bundledSignIn.modal !== null, "The bundled frontend did not open its sign-in");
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

  await part("sign-in", "the stock T3 Connect sign-in through Kiroshi, as far as it goes without an account", async (entry) => {
    await ensureLoop(entry);
    entry.welcome = { bundled: "the bundled welcome offered Sign in with GitHub and Skip for now; see bundled-start" };
    entry.kiroshi = await signInOffer("kiroshi");
    entry.bundled = bundledSignIn;
    const same = (key) => JSON.stringify(entry.kiroshi.modal?.[key]) === JSON.stringify(bundledSignIn?.modal?.[key]);
    check(entry, entry.kiroshi.modal !== null, "Kiroshi did not open the stock sign-in");
    for (const key of ["heading", "providers", "fields"]) check(entry, same(key), `The sign-in ${key} differ: Kiroshi ${JSON.stringify(entry.kiroshi.modal?.[key])}, bundled ${JSON.stringify(bundledSignIn?.modal?.[key])}`);
    check(entry, entry.kiroshi.origin === bundledSignIn?.origin, `The sign-in opened from ${entry.kiroshi.origin}, bundled from ${bundledSignIn?.origin}`);
    // Nothing is submitted. Completing sign-in needs a T3 Connect account; decisions.mjs reports
    // it as missing evidence, which the operator moved to final acceptance.
    return { kiroshi: entry.kiroshi.modal, bundled: bundledSignIn?.modal, origin: entry.kiroshi.origin };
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
      // Where the window landed on its own, recorded before anything navigates. A reload keeps
      // the current URL; Desktop recovers a crashed renderer by loading the app's start URL, and
      // bundled-recovery compares this landing with the bundled frontend's after the same crash.
      const landing = await crashLanding(work, `fresh-${entry.trials.length + 1}-landing`);
      if (!crash) check(entry, landing.hash === work.route, `${trial}: the window came back on ${landing.hash}, not on ${work.route}`);
      const workCheck = await checkWork(desktop, work, { navigate: true });
      const terminal = crash ? await terminalTakesInput(desktop, work, "crash") : null;
      entry.trials.push({ trial, newDocument: shown.timeOrigin ?? null, unavailablePage: shown.unavailable ?? null, unavailable: page, stayedOnUnavailablePageFor5s: stillThere?.unavailable ?? null, nativeMenu: menu, recovery: { automatic: recovery.usable, ms: recovery.domReadyMs, visibleMs: recovery.visibleMs }, landing, workCheck: workCheck.items, terminalAfterReturn: terminal, error: shown.error ?? null });
      check(entry, shown.unavailable === true, `${trial}: Desktop did not show its unavailable page for the fresh document`);
      const items = Object.entries(workCheck.items).filter(([item]) => !(crash && item === "route"));
      check(entry, items.every(([, value]) => value === "pass"), `${trial}: work lost ${JSON.stringify(workCheck.items)}`);
      if (crash) {
        check(entry, terminal.ok, `${trial}: the terminal opened before the crash did not take input: ${terminal.observed}`);
        entry.crashLanding = landing;
      }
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
    // The same renderer crash in the bundled frontend, with the service still stopped, as in
    // fresh-loads: both crash on the work's route and come back without any input.
    await go(desktop.page, work.route);
    await sleep(1500);
    const crashBefore = await desktop.state();
    await desktop.page.context().newCDPSession(desktop.page).then((session) => session.send("Page.crash").catch(() => {}));
    const crashed = await recordLoad(entry.part, "renderer crash in the bundled frontend", Date.now(), "bundled", 60_000, crashBefore.timeOrigin);
    check(entry, crashed.usable, "The bundled frontend did not come back after a renderer crash");
    const bundledLanding = await crashLanding(work, "bundled-crash-landing");
    const crashWork = await checkWork(desktop, work, { navigate: true });
    const crashTerminal = await terminalTakesInput(desktop, work, "bundled-crash");
    entry.bundledCrash = { routeBefore: work.route, usable: crashed.usable, landing: bundledLanding, workCheck: crashWork.items, terminalAfterReturn: crashTerminal };
    const kiroshiLanding = results.parts.find((candidate) => candidate.part === "fresh-loads")?.crashLanding ?? null;
    entry.crashParity = { kiroshi: kiroshiLanding, bundled: bundledLanding, sameLanding: kiroshiLanding?.kind === bundledLanding.kind };
    check(entry, kiroshiLanding !== null, "fresh-loads recorded no landing after the renderer crash, so it cannot be compared");
    if (kiroshiLanding) check(entry, kiroshiLanding.kind === bundledLanding.kind, `After a renderer crash Kiroshi landed on ${kiroshiLanding.kind} (${kiroshiLanding.hash}) and bundled on ${bundledLanding.kind} (${bundledLanding.hash})`);
    const bundledItems = Object.entries(crashWork.items).filter(([item]) => item !== "route");
    check(entry, bundledItems.every(([, value]) => value === "pass") && crashTerminal.ok, `After the bundled crash: ${JSON.stringify(crashWork.items)}; terminal ${crashTerminal.observed}`);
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

  await part("failed-promotion", "a promotion that cannot listen, then a restart and rollbacks of the same state", async (entry) => {
    await ensureLoop(entry);
    await desktop.waitRetention();
    const known = listingOf(builds.kiroshi).get("index.html");
    const candidate = listingOf(builds.candidate).get("index.html");
    const work = await buildWork(desktop, "failed-promotion");
    entry.work = work;
    await go(desktop.page, work.route);
    await sleep(1000);
    const marker = await desktop.mark();
    const before = await desktop.state();
    const stateBefore = loop.stateOf();
    const statusBefore = loop.control(loopProcess, "GET", "/status");
    // An operator starts a new build while the running service still holds the address, as the
    // replacement-before-stop procedure does when the old process has not stopped: the stock
    // reference build, which this state has never served.
    entry.attempt = loop.serveOnce({ build: "/builds/stock" });
    const stateAfter = loop.stateOf();
    const statusAfter = loop.control(loopProcess, "GET", "/status");
    await sleep(3000);
    const during = await desktop.state();
    entry.digestDuring = await indexDigest();
    entry.states = { before: stateBefore, after: stateAfter, running: { before: { build: statusBefore.build, knownGood: statusBefore.knownGood, instance: statusBefore.instance }, after: { build: statusAfter.build, knownGood: statusAfter.knownGood, instance: statusAfter.instance } } };
    check(entry, entry.attempt.exit === 3 && /EADDRINUSE|address already in use/iu.test(entry.attempt.output), `The start that could not listen exited ${entry.attempt.exit}: ${entry.attempt.output.slice(-300)}`);
    check(entry, JSON.stringify(stateAfter.current) === JSON.stringify(stateBefore.current), `The failed start changed the recorded builds: ${JSON.stringify(stateBefore.current)} → ${JSON.stringify(stateAfter.current)}`);
    check(entry, [stateBefore.current.active, stateBefore.current.knownGood].every((id) => stateAfter.folders.includes(id)), `The failed start removed a build folder: ${JSON.stringify(stateAfter.folders)}`);
    check(entry, statusAfter.instance === statusBefore.instance && statusAfter.build === statusBefore.build, "The running service changed during the failed start");
    check(entry, sameDocumentAs({ ...before, marker }, during) && entry.digestDuring === known, "The window left its document or its build during the failed start");
    // A plain restart serves the active build; a rollback serves the known-good build from before
    // the failed start, and a second rollback the active one again.
    entry.trials = [];
    for (const [name, replacement, expected] of [["restart", {}, known], ["rollback", { rollback: true }, candidate], ["rollback again", { rollback: true }, known]]) {
      await desktop.waitRetention();
      const outcome = await handover(entry, { work, replacement });
      const digest = await indexDigest();
      entry.trials.push({ name, state: loop.stateOf().current, shows: digest === known ? "known-good build" : digest === candidate ? "candidate build" : digest, summary: outcome.summary });
      check(entry, digest === expected, `${name} after the failed start: the window shows ${entry.trials.at(-1).shows}`);
    }
    entry.endState = { frontend: "kiroshi", build: "known-good", watcher: "running on the replacement instance" };
    return { attempt: { exit: entry.attempt.exit }, recordedBuildsKept: JSON.stringify(stateAfter.current) === JSON.stringify(stateBefore.current), trials: entry.trials.map(({ name, shows }) => ({ name, shows })) };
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
      ...atUseSteps({ marker, fixtures }).filter((step) => /^licenses/u.test(step.id)),
    ], { tag: "lan-blocked" });
    run("docker", ["network", "connect", "--alias", "kiroshi.lan", environment.names.network, environment.names.lan]);
    environment.log("path-restored", { detail: "kiroshi.lan reconnected" });
    entry.blockedMs = Date.now() - since;
    const retry = await walk({ desktop, environment, page: desktop.page, work }, atUseSteps({ marker, fixtures }).filter((step) => /^licenses/u.test(step.id)).map((step) => ({ ...step, action: async (context) => {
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

  await part("repeated-stalls", "repeated watch stalls: twelve in one session on each origin, with a second session following the same service", async (entry) =>
    repeatedStalls({
      environment, desktop, chromium: desktop.chromium, switches: SPEECH_SWITCHES, here, work, builds, node: options.node, image: options.image, networkImage: options["network-image"], cdpPort: Number(options["cdp-port"]),
      origins: options["stall-origins"].split(",").map((origin) => origin.trim()),
      targets: {
        loopback: { host: loop, origin: LOOP_ORIGIN, get process() { return loopProcess; }, set process(value) { loopProcess = value; } },
        https: { host: lan, origin: LAN_ORIGIN, get process() { return lanProcess; }, set process(value) { lanProcess = value; } },
      },
      buildWork, checkWork, fail, save,
      loads: results.loads,
      addLoad: (row) => {
        results.loads.push({ index: results.loads.length + 1, at: now(), ...row });
        save();
        return results.loads.length;
      },
    }, entry));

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
    const page = () => desktop.page;
    // Before the document the steps run in: the settings the features need, the speech model and
    // a finished reply with a formula. None of these uses a feature's at-use files.
    entry.preparation = await prepareFirstUse();
    // A fresh Desktop session, and so a document in which no feature has been used yet, with
    // Chromium's network log: Desktop fetches each asset from the service itself, so the log shows
    // every first use's fetch during the outage, also those the window's DevTools never see.
    await desktop.quit();
    let since = await desktop.launch([...SPEECH_SWITCHES, `--log-net-log=${NET_LOG}`]);
    await recordLoad(entry.part, "Desktop start with the network log, for first use", since, "kiroshi");
    await desktop.waitRetention();
    const work = { route: (await desktop.state()).hash };
    const reply = entry.preparation.reply;
    const marker = await desktop.mark();
    const before = await desktop.state();
    await loop.stop(loopProcess);
    const outageStarted = Date.now();
    const context = { desktop, environment, page: page(), work, reply };
    const steps = atUseSteps({ marker, fixtures });
    entry.firstUse = await walk(context, steps, { tag: "at-use" });
    const after = await desktop.state();
    entry.stayedInDocument = after.timeOrigin === before.timeOrigin && after.marker === marker && !after.unavailable;
    check(entry, entry.stayedInDocument, "A first use during the outage reloaded the window or showed the unavailable page");
    for (const record of entry.firstUse) check(entry, record.timeOrigin === before.timeOrigin && !record.unavailable, `${record.id}: left the loaded document`);
    since = Date.now();
    loopProcess = await startLoop();
    entry.recovery = await automaticRecovery(entry, since, "service returned after first use", before.timeOrigin);
    await desktop.waitRetention();
    const walkStarted = Date.now();
    // Every step again, in the document Desktop loaded when the service returned: each feature
    // must work and load its files from the service.
    entry.afterReturn = await walk({ ...context, page: page() }, steps.map((step) => ({ ...step, action: async (ctx) => {
      await step.recover?.(ctx)?.catch?.(() => {});
      await step.action(ctx);
    } })), { tag: "at-use-return" });
    // The service's own log of what it answered, for fetches the window's DevTools do not show.
    const served = loop.control(loopProcess, "GET", "/requests").filter((request) => request.signed).map((request) => ({ ms: Date.parse(request.at), path: request.url.replace(/[?#].*$/u, ""), status: request.status, failure: null, answered: request.status < 400 }));
    const servedBetween = (from, to) => served.filter((request) => request.ms >= from && request.ms <= to).map(({ ms: _ms, ...request }) => request);
    for (const record of entry.afterReturn) record.serviceRequests = servedBetween(record.startedMs, record.endedMs);
    // Ending the session completes the network log; Desktop then starts again without it.
    await desktop.quit();
    // `work` here is the part's route; the evidence folder's work/ is under `out`.
    const netLog = join(out, "work", "netlog-at-use.json");
    run("docker", ["cp", `${environment.names.desktop}:${NET_LOG}`, netLog]);
    const fetches = readProxyFetches(netLog, LOOP_ORIGIN);
    for (const record of [...entry.firstUse, ...entry.afterReturn]) record.proxyRequests = proxyRequestsIn(fetches, record.startedMs, record.endedMs);
    entry.networkLog = { switch: `--log-net-log=${NET_LOG}`, fetches: fetches.length, refusedDuringOutage: fetches.filter((fetch) => fetch.netError && fetch.startMs >= outageStarted && fetch.startMs < since).length, note: "the raw log stays in work/ and is not published; the steps' records hold the fetches in their time" };
    const restarted = await desktop.launch();
    await recordLoad(entry.part, "Desktop start after first use, without the network log", restarted, "kiroshi");
    entry.afterReturnLoad = [...requestsSince(desktop, since, walkStarted), ...servedBetween(since, walkStarted), ...proxyRequestsIn(fetches, since, walkStarted)];
    entry.coverage = atUseCoverage({ inventory: atUseInventory(), steps, outage: entry.firstUse, afterReturn: entry.afterReturn, afterReturnLoad: entry.afterReturnLoad });
    // A blocked group, and each exception below that worked after the return, is settled at the
    // end by decisions.mjs.
    for (const group of entry.coverage) if (group.status === "failed") fail(entry, `${group.group}: ${group.problems.join("; ")}`);
    // A feature that failed while the service was stopped and worked after it returned is an
    // exception the operator decides on.
    entry.exceptions = entry.firstUse.filter((record) => !record.ok && !record.blocked).map((record) => {
      const again = entry.afterReturn.find((item) => item.id === record.id);
      return { step: record.id, duringOutage: record.observed, failedRequests: record.failures, worksAfterReturn: again?.ok ?? null, afterReturn: again?.observed ?? null, recoveredBy: again?.ok ? "Desktop reloaded the window when the service returned; the feature then worked when used again" : "not recovered", screenshot: record.screenshot };
    });
    for (const exception of entry.exceptions) if (!exception.worksAfterReturn) fail(entry, `${exception.step} did not work after the service returned: ${exception.afterReturn}`);
    for (const record of entry.afterReturn.filter((item) => !item.blocked)) check(entry, record.ok, `${record.id} after the service returned: ${record.observed}`);
    return { groups: entry.coverage.map(({ group, status }) => ({ group, status })), workedDuringOutage: entry.firstUse.filter((record) => record.ok && !record.blocked).map((record) => record.id), exceptions: entry.exceptions.map(({ step, duringOutage, worksAfterReturn }) => ({ step, duringOutage, worksAfterReturn })), blocked: entry.firstUse.filter((record) => record.blocked).map(({ id, blocked }) => ({ step: id, reason: blocked })) };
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
        entry.cycles.push({ cycle, kind, usableMs: outcome.load.domReadyMs, visibleMs: outcome.load.visibleMs, work: outcome.workCheck, summary: outcome.summary, nativeRecoveryMenu: menu, codeCache: codeCache() });
        check(entry, outcome.load.usable, `Cycle ${cycle} ${kind}: no usable window`);
      }
    }
    return entry.cycles.map(({ cycle, kind, usableMs, visibleMs }) => ({ cycle, kind, usableMs, visibleMs }));
  });

  await part("measurements", "startup time, memory and requests over repeated cold starts: bundled, stock reference signed, Kiroshi signed with and without retention", async (entry) => {
    const count = Number(options["cold-starts"]);
    entry.variants = {};
    // Diagnostic only: the host's load around each cold start, as timing-validity.mjs judges a
    // timed measurement. No limit applies to the figures here.
    const hostLoad = new HostLoad({ file: join(work, "cpu-host-measurements.jsonl"), prefix: environment.prefix }).start();
    const baselineProcess = baselineHost.start({ state: "/state-baseline", build: "/builds/baseline" });
    await baselineHost.ready(baselineProcess);
    // Each variant's service, whose signed request total is read just before each launch and
    // after the window settled; the difference is that start's requests.
    const variants = [
      ["kiroshi-signed", LOOP_ORIGIN, "kiroshi", () => [loop, loopProcess]],
      ["kiroshi-signed-without-retention", BASELINE_ORIGIN, "kiroshi", () => [baselineHost, baselineProcess]],
      ["stock-signed", STOCK_ORIGIN, "custom", () => [stockHost, stockProcess]],
      ["bundled", null, "bundled", () => null],
    ];
    for (const [name, origin, kind, hostOf] of variants) {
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
        const host = hostOf();
        const signedBefore = host ? host[0].control(host[1], "GET", "/status").signedRequests : null;
        const since = await desktop.launch();
        const load = await recordLoad(entry.part, `cold start ${name} ${index + 1}`, since, kind);
        const retention = kind === "kiroshi" ? await desktop.waitRetention().catch(() => null) : null;
        await sleep(5000);
        const window = windowLoad(checkedRows(hostLoad.record()), since, since + Math.max(load.domReadyMs ?? 0, load.visibleMs ?? 0));
        const metrics = await desktop.page.context().newCDPSession(desktop.page).then(async (session) => {
          await session.send("Performance.enable");
          const { metrics: values } = await session.send("Performance.getMetrics");
          return Object.fromEntries(values.filter(({ name: key }) => ["JSHeapUsedSize", "Nodes", "Documents"].includes(key)).map(({ name: key, value }) => [key, value]));
        });
        const resources = await desktop.evaluate(() => performance.getEntriesByType("resource").length);
        // Desktop's protocol requests do not appear in resource timing; the signing service counts them.
        const signedAfter = host ? host[0].control(host[1], "GET", "/status").signedRequests : null;
        const memory = desktop.rendererMemory();
        entry.variants[name].push({ domReadyMs: load.domReadyMs, visibleMs: load.visibleMs, firstContentfulPaintMs: load.firstContentfulPaintMs, retained: retention ? { js: retention.js.retained, css: retention.css.retained, state: retention.state } : null, heapMb: metrics.JSHeapUsedSize / 1e6, nodes: metrics.Nodes, requests: host ? signedAfter - signedBefore : null, resources, rendererPssMiB: Math.max(...memory.map((process) => process.pssKb)) / 1024, hostLoad: { validity: validity(window), meanOutsidePct: window.meanOutsidePct ?? null, peakOutsidePct: window.peakOutsidePct ?? null, hostBusyPct: window.hostBusyPct ?? null, startedAt: new Date(since).toISOString() } });
        check(entry, load.usable, `${name} cold start ${index + 1}: no usable window`);
      }
    }
    entry.hostLoad = hostLoad.stop();
    // Leave Desktop on Kiroshi.
    const previous = await documentNow();
    const since = Date.now();
    await desktop.choose(LOOP_ORIGIN, { shot: "measure-return" });
    await recordLoad(entry.part, "return to Kiroshi", since, "kiroshi", undefined, previous);
    await baselineHost.stop(baselineProcess);
    const median = (values) => {
      const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
      return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
    };
    entry.medians = Object.fromEntries(Object.entries(entry.variants).map(([name, samples]) => [name, Object.fromEntries(["domReadyMs", "visibleMs", "firstContentfulPaintMs", "heapMb", "nodes", "requests", "rendererPssMiB"].map((key) => [key, median(samples.map((sample) => sample[key]))]))]));
    // The same startup medians over the cold starts measured without load outside the check.
    entry.validMedians = Object.fromEntries(Object.entries(entry.variants).map(([name, samples]) => {
      const valid = samples.filter((sample) => sample.hostLoad?.validity === "valid");
      return [name, { samples: valid.length, domReadyMs: median(valid.map((sample) => sample.domReadyMs)), visibleMs: median(valid.map((sample) => sample.visibleMs)) }];
    }));
    const retained = entry.medians["kiroshi-signed"];
    const without = entry.medians["kiroshi-signed-without-retention"];
    entry.retentionCost = { heapMb: retained.heapMb - without.heapMb, rendererPssMiB: retained.rendererPssMiB - without.rendererPssMiB, requests: retained.requests - without.requests, note: "Kiroshi with its retained list minus the same build with an empty list, served the same way; only index.html differs between them" };
    results.measurements = { coldStarts: count, medians: entry.medians, validMedians: entry.validMedians, retentionCost: entry.retentionCost, samples: entry.variants, hostLoad: entry.hostLoad };
    return { medians: entry.medians, retentionCost: entry.retentionCost };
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
  const marker = await desktop.mark();
  const before = await desktop.state();
  const next = loop.start({ ...replacement, holdListen: true });
  await loop.ready(next, "holding");
  record.replacementReady = loop.events(next).find((event) => event.event === "ready");
  const stopped = t("old process stopped");
  await loop.stop(loopProcess);
  const probeRun = async () => {
    const start = Date.now();
    const shot = `probe-${probe}-${interval}-${record.timeline["old process stopped"].slice(11, 19).replaceAll(":", "")}`;
    if (probe === "navigate") {
      // A settings view this document has not opened, which the stock router does not redirect,
      // checked as the outage walk checks it: title, own text and a control's result.
      probeTargets += 1;
      const name = ["tools", "worktrees", "diagnostics", "keybindings"][probeTargets % 4];
      const target = `#/settings/${name}`;
      await go(desktop.page, target);
      const view = await viewShows(target, SETTINGS_VIEWS[name])({ page: desktop.page });
      const state = await desktop.state();
      record.probe = { probe, interval, target, sameDocument: state.timeOrigin === before.timeOrigin && state.marker === marker, unavailable: state.unavailable, view, ms: Date.now() - start, screenshot: environment.screenshot(shot) };
      await go(desktop.page, work.route);
    } else if (probe === "reload") {
      await desktop.viewMenu(VIEW.reload);
      const state = await waitFor(async () => {
        const current = await desktop.state();
        return current.timeOrigin !== before.timeOrigin ? current : null;
      }, "Reload made no new document", 45_000).catch((error) => ({ error: error.message }));
      record.probe = { probe, interval, intermediate: { unavailable: state.unavailable ?? null, title: state.title ?? null, timeOrigin: state.timeOrigin ?? null, error: state.error ?? null }, ms: Date.now() - start, screenshot: environment.screenshot(shot) };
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
  // The prescribed order: the replacement is released, then accepts Desktop's watch, then Desktop
  // loads the replacement's document. Before the release only a Reload probe's unavailable page
  // may load. The document's start and the service's log share the host's clock; 1 ms covers the
  // log's whole milliseconds.
  const watchAcceptedAt = watchAccepted ? Date.parse(watchAccepted.at) : null;
  const replacementDocumentAt = load.state?.timeOrigin ?? null;
  const documentsBeforeRelease = new Set(desktop.since(stopped, "load").filter((event) => event.ms < released).map((event) => event.at)).size;
  record.chronology = {
    releasedAt: new Date(released).toISOString(),
    watchAcceptedAt: watchAccepted?.at ?? null,
    replacementDocumentAt: replacementDocumentAt === null ? null : new Date(replacementDocumentAt).toISOString(),
    documentsBeforeRelease,
    inOrder: watchAcceptedAt !== null && watchAcceptedAt >= released && replacementDocumentAt !== null && replacementDocumentAt >= watchAcceptedAt - 1 && documentsBeforeRelease === (probe === "reload" ? 1 : 0),
  };
  loopProcess = next;
  const workCheck = await checkWork(desktop, work, { navigate: true });
  record.workCheck = workCheck.items;
  record.load = load;
  // The recorded sequence each trial must show. Without a probe, or with navigation, the window
  // keeps its document until Desktop adopts the replacement and then loads one new document. A
  // Reload probe makes Desktop's unavailable page first, then the replacement's document: two.
  const label = `Handover ${replacement.build ? "promotion" : replacement.rollback ? "rollback" : "restart"}${probe ? ` with ${probe} in interval ${interval}` : ""}`;
  const expectedDocuments = probe === "reload" ? 2 : 1;
  const gates = {
    watchAccepted: check(entry, record.watchAcceptedAfterReleaseMs !== null, `${label}: the replacement never accepted Desktop's watch after its release`),
    order: check(entry, record.chronology.inOrder, `${label}: release, watch acceptance and the replacement's document were out of order: ${JSON.stringify(record.chronology)}`),
    windowShowsBuild: check(entry, load.usable, `${label}: the window did not show the build`),
    documents: check(entry, reloads === expectedDocuments, `${label}: ${reloads} document loads instead of ${expectedDocuments}`),
    work: check(entry, workCheck.passed, `${label}: work lost ${JSON.stringify(workCheck.items)}`),
  };
  if (probe === "navigate") gates.probe = check(entry, record.probe.sameDocument && !record.probe.unavailable && record.probe.view.ok, `${label}: ${JSON.stringify({ sameDocument: record.probe.sameDocument, unavailable: record.probe.unavailable, view: record.probe.view })}`);
  if (probe === "reload") {
    gates.probe = check(entry, record.probe.intermediate.unavailable === true, `${label}: the document between the old and the replacement was ${JSON.stringify(record.probe.intermediate)}, not Desktop's unavailable page`);
    // A Reload with no listener falls under the operator's 2026-12-15 ruling, and one while the
    // replacement answers but before Desktop accepts it under their 2026-12-17 decision, both only
    // with this sequence held; decisions.mjs records which applies.
  }
  record.gates = gates;
  record.passed = Object.values(gates).every(Boolean);
  record.summary = { noListenerMs: record.noListenerMs, secondIntervalMs: record.secondIntervalMs, watchAcceptedAfterReleaseMs: record.watchAcceptedAfterReleaseMs, windowShowsBuildAfterReleaseMs: record.windowShowsBuildAfterReleaseMs, documentsLoaded: reloads, expectedDocuments, probe: record.probe ? { unavailable: record.probe.unavailable ?? record.probe.intermediate?.unavailable ?? null, sameDocument: record.probe.sameDocument ?? null, view: record.probe.view?.observed ?? null } : null, gates, chronology: record.chronology, work: workCheck.passed };
  void quick;
  return record;
}

/**
 * Opens the stock T3 Connect sign-in from Settings → Sharing & access and records the step it
 * shows, without entering or submitting anything, then closes it.
 */
async function signInOffer(tag) {
  const page = desktop.page;
  const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
  // Through the root route, so a Settings view an earlier Escape is still closing cannot swallow it.
  await waitFor(async () => {
    if (await signIn.isVisible().catch(() => false)) return true;
    await go(page, "#/");
    await sleep(800);
    await go(page, "#/settings/access");
    await sleep(1500);
    return signIn.isVisible().catch(() => false);
  }, "Settings → Sharing & access did not show Sign in", 30_000, 500);
  await signIn.click({ timeout: 10_000 });
  const modal = await waitFor(
    () =>
      page.evaluate(() => {
        const root = document.querySelector(".cl-modalContent");
        if (!root || !/Sign in to/u.test(root.innerText)) return null;
        const shown = (element) => element.getClientRects().length > 0;
        return {
          heading: [...root.querySelectorAll("h1, .cl-headerTitle")].filter(shown).map((element) => element.innerText.trim()),
          providers: [...root.querySelectorAll("button")].filter(shown).map((button) => button.getAttribute("aria-label") ?? button.innerText.trim()).filter((name) => /^Continue with /u.test(name)),
          fields: [...root.querySelectorAll("input")].filter(shown).map((input) => `${input.type}:${input.name}`).filter((field) => !field.endsWith(":")),
        };
      }),
    "no sign-in",
    30_000,
    500,
  ).catch(() => null);
  const origin = await page.evaluate(() => location.origin);
  const screenshot = environment.screenshot(`${tag}-sign-in`);
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(800);
  await page.keyboard.press("Escape").catch(() => {});
  return { modal, origin, screenshot };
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
  // Keys the driver's own native input left held, which it released; none is expected.
  if (desktop?.releasedKeys?.length) {
    results.inputDriver = { releasedKeys: desktop.releasedKeys };
    for (const release of desktop.releasedKeys) results.notes.push(`The input driver released ${release.keys.join(" ")}, left held after ${release.after} at ${release.at}.`);
  }
  // Settle each part against the recorded decisions, with the capture-sounds trial when given.
  let wayland = null;
  if (options["wayland-evidence"]) {
    try {
      wayland = JSON.parse(readFileSync(resolve(options["wayland-evidence"]), "utf8"));
    } catch (error) {
      results.notes.push(`The capture-sounds trial's results could not be read: ${error.message}`);
    }
  }
  assess(results, { finalAcceptance: Boolean(options["final-acceptance"]), wayland });
  const summary = summarize(results);
  results.result = summary.result;
  results.summary = summary;
  save();
  writeFileSync(join(out, "report.md"), summary.markdown);
  await desktop?.disconnect();
  process.stdout.write(`${summary.result}: ${summary.passed}/${summary.total} parts\n`);
  if (!options.keep) {
    for (const name of [environment.names.loop, environment.names.lan, environment.names.desktop, environment.names.desktop2, environment.names.netctl].filter(Boolean)) {
      try {
        run("docker", ["rm", "-f", name]);
      } catch {}
    }
    try {
      run("docker", ["network", "rm", environment.names.network]);
    } catch {}
  }
  process.exit(summary.result === "passed" ? 0 : summary.result === "deferred" ? 3 : 1);
}


