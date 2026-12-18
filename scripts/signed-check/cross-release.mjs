#!/usr/bin/env node
// The cross-release parts of the release routine's transition check, on the signed service:
// version-mismatch, cross-version-promotion and the cross-version rollback, as the frontend
// transitions design describes them. Two unmodified Desktops, one of the known-good build's
// release and one of the candidate's newer release, each in its own disposable profile with
// automatic updates off, share one isolated staging service. See README.md in this folder.
//
//   node scripts/signed-check/cross-release.mjs \
//     --known-good-input release-inputs/v0.1.16.json --known-good <Kiroshi build> \
//     --known-good-downloads <verified downloads> --known-good-image <signed-check image> \
//     --candidate-input release-inputs/v0.1.17-nightly.20261215.6275.json --candidate <Kiroshi build> \
//     --candidate-downloads <verified downloads> --candidate-image <signed-check image> \
//     --out <evidence dir> [--prefix <name>] [--cdp-ports 19640,19641] [--parts <regex>] [--keep]
//
// The older Desktop is the known-good build's release and the newer Desktop the candidate's. Each
// part ends passed, failed, blocked, pending-decision or deferred, settled by decisions.mjs as in
// signed-check.mjs. The run exits 0 only when every part passed, 3 when the only shortfall is
// deferred evidence, and 1 otherwise. --parts runs only the matching parts after setup, for trying
// a change; such a run always fails.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { checkDownloadRecord, loadReleaseInput } from "../release-input.mjs";
import { assess } from "./decisions.mjs";
import { Desktop, VIEW } from "./desktop.mjs";
import { writeCertificates, writeProject, writeReplayMath } from "./fixtures.mjs";
import { buildInputTrees, distinctColours, Environment, expect, gitIn, now, run, ServiceHost, sleep, waitFor } from "./lib.mjs";
import { summarize } from "./summary.mjs";
import { TIMELINE, trialKey } from "./cross-release-rules.mjs";
import { readProxyFetches } from "./netlog.mjs";
import { checkpointProblems, fingerprintOf, landingInOrder, MISMATCH_WORK, mismatchProblems, watchProblems, watchRequests, watchState, workItems } from "./transitions.mjs";
import { go, SETTINGS_VIEWS, viewShows } from "./walk.mjs";
import { buildWork, checkWork } from "./work.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const kiroshiRoot = resolve(here, "..", "..");
const ROLES = ["known-good", "candidate"];
const { values: options } = parseArgs({
  options: {
    ...Object.fromEntries(ROLES.flatMap((role) => [role, `${role}-input`, `${role}-downloads`, `${role}-image`].map((name) => [name, { type: "string" }]))),
    out: { type: "string" },
    prefix: { type: "string" },
    "cdp-ports": { type: "string", default: "19640,19641" },
    parts: { type: "string" },
    node: { type: "string", default: dirname(dirname(process.execPath)) },
    "service-image": { type: "string", default: "node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5" },
    keep: { type: "boolean" },
  },
});
for (const name of [...ROLES.flatMap((role) => [role, `${role}-input`, `${role}-downloads`, `${role}-image`]), "out"]) {
  if (!options[name]) {
    process.stderr.write(`cross-release needs --${name}. See the usage at the top of this file.\n`);
    process.exit(2);
  }
}

const out = resolve(options.out);
mkdirSync(join(out, "shots"), { recursive: true });
const work = join(out, "work");
mkdirSync(work, { recursive: true });
const prefix = options.prefix ?? `kscx-${randomBytes(3).toString("hex")}`;
const partFilter = options.parts ? new RegExp(options.parts, "u") : null;
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const dist = (dir) => join(dir, "source", "apps", "web", "dist");
const listingOf = (dir) => new Map(readFileSync(join(dir, "dist.sha256"), "utf8").split("\n").filter(Boolean).map((line) => [line.slice(66), line.slice(0, 64)]));
// The staging service: a private HTTPS origin on the run's own network, so both Desktops reach the
// same service and each compares its fingerprint, as users on two machines would.
const ORIGIN = "https://kiroshi.lan:8443";
const BUILD_PATHS = { "known-good": "/builds/known-good", candidate: "/builds/candidate" };
// Where each Desktop writes Chromium's network log, in its container.
const netLogOf = (side) => `/tmp/netlog-${side}.json`;
const results = { kind: "kiroshi-signed-cross-release-check", title: "Signed cross-release check", result: "failed", startedAt: now(), prefix, partsFilter: options.parts ?? null, provenance: null, parts: [], loads: [], notes: [] };
const save = () => writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
save();

/** A Desktop container's environment. Each action it logs names the Desktop that acted. */
class DesktopEnvironment extends Environment {
  constructor(side) {
    super({ prefix, evidence: out });
    this.side = side;
    this.names.desktop = `${prefix}-${side}`;
  }

  log(action, fields = {}) {
    return super.log(action, { desktop: this.side, ...fields, detail: `${this.side}: ${fields.detail ?? action}` });
  }
}

const environment = new Environment({ prefix, evidence: out });
environment.names.service = `${prefix}-service`;
const ports = options["cdp-ports"].split(",").map((port) => port.trim());
expect(ports.length === 2 && ports[0] !== ports[1], "--cdp-ports takes two different ports");
// Per Desktop: its release, its build, its image and its driver once launched.
const sides = {
  older: { side: "older", role: "known-good", environment: new DesktopEnvironment("older"), cdpPort: ports[0], desktop: null, restoredAtMs: null },
  newer: { side: "newer", role: "candidate", environment: new DesktopEnvironment("newer"), cdpPort: ports[1], desktop: null, restoredAtMs: null },
};
const release = {};
for (const role of ROLES) {
  release[role] = { input: loadReleaseInput(resolve(options[`${role}-input`])), build: resolve(options[role]), image: options[`${role}-image`] };
  release[role].version = release[role].input.version;
  release[role].indexHtml = listingOf(release[role].build).get("index.html");
}
for (const side of Object.values(sides)) Object.assign(side, { version: release[side.role].version, build: release[side.role].build, image: release[side.role].image });

let service;
let serviceProcess;
// The build the service serves now, by role. A promotion serves the candidate, a rollback the
// build it replaced and a restart the same build.
let activeRole = null;

// ---- Provenance ----

const git = (...args) => gitIn(kiroshiRoot, ...args);
const versionCore = (version) => version.split("-")[0].split(".").map(Number);
const newer = (a, b) => {
  const [x, y] = [versionCore(a), versionCore(b)];
  for (let index = 0; index < 3; index += 1) if (x[index] !== y[index]) return x[index] > y[index];
  return false;
};

function releaseProvenance(role, revision) {
  const inputFile = resolve(options[`${role}-input`]);
  const { input, build: dir } = release[role];
  const inputSha256 = sha256(readFileSync(inputFile));
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  const listing = readFileSync(join(dir, "dist.sha256"), "utf8");
  expect(report.kind === "kiroshi-build" && report.result === "passed", `${role}: the build is a ${report.kind} whose result is ${report.result}`);
  expect(report.inputSha256 === inputSha256, `${role}: the build used another release input`);
  expect(report.output?.sha256 === sha256(listing), `${role}: dist.sha256 differs from its report`);
  expect(!report.kiroshi?.dirty, `${role}: built from a checkout with changes`);
  const sameInputs = report.kiroshi.revision === revision || JSON.stringify(buildInputTrees(kiroshiRoot, report.kiroshi.revision)) === JSON.stringify(buildInputTrees(kiroshiRoot, revision));
  expect(sameInputs, `${role}: built at ${report.kiroshi.revision}, whose build inputs differ from ${revision}`);
  run("sha256sum", ["--check", "--strict", "--quiet"], { cwd: dist(dir), input: listing });
  // Upstream CI for the release commit, as the build read it. A failure the release input accepts
  // carries the reason the input records for it.
  const ci = report.upstreamCi ?? null;
  expect(ci?.status === "passed" || ci?.status === "accepted", `${role}: upstream CI for the release commit is ${ci?.status ?? "not recorded"}`);
  const accepted = (ci.accepted ?? []).map(({ name, url, conclusion, matched }) => ({ name, url, conclusion, matched, reason: input.upstreamCi?.accepted?.find((entry) => entry.url === url)?.reason ?? null }));
  expect(accepted.every((entry) => entry.matched && entry.reason), `${role}: an accepted upstream CI failure is unmatched or has no recorded reason`);
  const record = JSON.parse(readFileSync(join(resolve(options[`${role}-downloads`]), "desktop.json"), "utf8"));
  const verified = checkDownloadRecord(record, { input, revision: record.kiroshi?.revision ?? revision, platform: "linux-x64" });
  const image = JSON.parse(run("docker", ["image", "inspect", release[role].image]))[0];
  const labels = image.Config.Labels ?? {};
  expect(labels["dev.kiroshi.release.version"] === input.version, `${role}: the image is labelled for ${labels["dev.kiroshi.release.version"]}, not ${input.version}`);
  for (const kind of ["desktop", "server"]) expect(labels[`dev.kiroshi.${kind}.sha256`] === verified[kind].local.sha256, `${role}: the image did not install the verified ${kind} download`);
  return {
    desktop: role === "known-good" ? "older" : "newer",
    releaseInput: { file: options[`${role}-input`], sha256: inputSha256, tag: input.tag, commit: input.commit, version: input.version },
    build: { kind: report.kind, revision: report.kiroshi.revision, sameRevision: report.kiroshi.revision === revision, files: report.output.files, listingSha256: report.output.sha256, indexHtml: release[role].indexHtml, checks: report.checks?.map((check) => `${check.name} ${check.result}`) ?? [] },
    upstreamCi: { status: ci.status, accepted },
    downloads: Object.values(verified).map((asset) => ({ kind: asset.kind, name: asset.name, size: asset.local.size, sha256: asset.local.sha256 })),
    downloadsVerifiedAt: record.kiroshi?.revision ?? null,
    image: { name: release[role].image, id: image.Id, labels },
  };
}

function provenance() {
  const revision = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain", "--untracked-files=no");
  expect(dirty === "", `The Kiroshi checkout has uncommitted changes:\n${dirty}`);
  const releases = Object.fromEntries(ROLES.map((role) => [role, releaseProvenance(role, revision)]));
  expect(newer(release.candidate.version, release["known-good"].version), `The candidate's release ${release.candidate.version} is not newer than the known-good build's ${release["known-good"].version}; run the same-release parts with signed-check.mjs`);
  return {
    kiroshiRevision: revision,
    buildInputTrees: buildInputTrees(kiroshiRoot, revision),
    releases,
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
    for (const side of Object.values(sides)) {
      try {
        (entry.screenshots ??= []).push(side.environment.screenshot(`failed-${name}-${side.side}`));
      } catch {}
    }
  }
  entry.finishedAt = now();
  // Every failed request and document of both windows in the part's time.
  entry.events = Object.values(sides).flatMap((side) => (side.desktop?.since(started) ?? []).filter((event) => event.kind !== "load" && event.kind !== "response").map(({ at, kind, url, status, failure, document }) => ({ desktop: side.side, at, kind, path: url?.replace("t3code://app", ""), status, failure, document })));
  entry.unavailablePageAppeared = entry.events.some((event) => event.kind === "failed-response" && event.document && event.status === 503);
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

/** One line of a part's observed sequence, with its time. */
const step = (entry, list, desktop, observed, at = now()) => {
  const line = { at, desktop, observed };
  list.push(line);
  environment.log("sequence", { detail: `${entry.part}: ${desktop}: ${observed}` });
  return line;
};

// Screenshot names carry a run-wide number, so a later trial never replaces an earlier one's.
let shots = 0;
const shotName = (side, what) => `${String((shots += 1)).padStart(3, "0")}-${side}-${what}`;

const seconds = (ms) => (typeof ms === "number" ? `${(ms / 1000).toFixed(2)} s` : "an unrecorded time");
/** A window address as the Desktop's own load events record it: the path after Desktop's app origin. */
const pathOf = (href) => (typeof href === "string" ? href.replace("t3code://app", "") : null);

async function indexDigest(desktop) {
  return desktop.evaluate(async () => {
    const bytes = await (await fetch("/index.html", { cache: "no-store" })).arrayBuffer();
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  });
}
const roleOfDigest = (digest) => ROLES.find((role) => release[role].indexHtml === digest) ?? null;

/** What the window's Kiroshi mismatch page shows, and where on the screen its versions are. */
async function mismatchFacts(desktop) {
  return desktop.evaluate(() => {
    const page = document.querySelector("#boot-error[data-kiroshi-desktop-recovery]");
    if (!page) return null;
    const text = (selector) => page.querySelector(selector)?.textContent?.trim() ?? null;
    const actions = page.querySelector("#boot-error-actions");
    const box = (page.querySelector("dl") ?? page).getBoundingClientRect();
    const left = window.screenX + (window.outerWidth - window.innerWidth);
    const top = window.screenY + (window.outerHeight - window.innerHeight);
    const x = Math.min(1439, Math.max(0, Math.round(left + box.x)));
    const y = Math.min(899, Math.max(0, Math.round(top + box.y)));
    const action = actions && !actions.hidden ? (actions.querySelector("button")?.textContent?.trim() ?? null) : null;
    return {
      ready: Boolean(action),
      heading: text("h1"),
      reason: text("[data-reason]"),
      builtFor: text("[data-build-version]"),
      installed: text("[data-desktop-version]"),
      action,
      stockApp: Boolean(document.querySelector('[aria-label="Search"], button[aria-label="New thread"], [contenteditable=true]')),
      extensionRuntime: typeof window.__KIROSHI__ === "object",
      hash: location.hash,
      screen: { x, y, width: Math.max(1, Math.min(1440 - x, Math.round(box.width))), height: Math.max(1, Math.min(900 - y, Math.round(box.height))) },
    };
  });
}

/** Desktop's own unavailable page: its title, heading and buttons, and where its text is. */
async function unavailableFacts(desktop) {
  return desktop.evaluate(() => {
    const main = document.querySelector("main");
    if (document.title !== "Custom frontend unavailable" || !main) return null;
    const buttons = [...main.querySelectorAll("button")].filter((button) => button.getClientRects().length > 0).map((button) => button.textContent.trim());
    const box = main.getBoundingClientRect();
    const left = window.screenX + (window.outerWidth - window.innerWidth);
    const top = window.screenY + (window.outerHeight - window.innerHeight);
    const x = Math.min(1439, Math.max(0, Math.round(left + box.x)));
    const y = Math.min(899, Math.max(0, Math.round(top + box.y)));
    return { ready: buttons.length > 0 && box.height > 0, title: document.title, heading: main.querySelector("h1")?.textContent.trim() ?? null, buttons, screen: { x, y, width: Math.max(1, Math.min(1440 - x, Math.round(box.width))), height: Math.max(1, Math.min(900 - y, Math.round(box.height))) } };
  });
}

/** Desktop's welcome on its bundled frontend, as a new profile starts: its Skip for now and the content around it. */
async function welcomeFacts(desktop) {
  return desktop.evaluate(() => {
    if (location.hash !== "#/welcome" || window.desktopBridge?.isCustomFrontend?.() !== false) return null;
    const skip = [...document.querySelectorAll("button, a")].find((element) => element.textContent.trim() === "Skip for now" && element.getClientRects().length > 0);
    if (!skip) return null;
    let region = skip;
    while (region.parentElement && region.getBoundingClientRect().height < 150) region = region.parentElement;
    const box = region.getBoundingClientRect();
    const left = window.screenX + (window.outerWidth - window.innerWidth);
    const top = window.screenY + (window.outerHeight - window.innerHeight);
    const x = Math.min(1439, Math.max(0, Math.round(left + box.x)));
    const y = Math.min(899, Math.max(0, Math.round(top + box.y)));
    return { ready: true, hash: location.hash, text: region.innerText.replace(/\s+/gu, " ").slice(0, 160), screen: { x, y, width: Math.max(1, Math.min(1440 - x, Math.round(box.width))), height: Math.max(1, Math.min(900 - y, Math.round(box.height))) } };
  });
}

const PAGES = { mismatch: mismatchFacts, unavailable: unavailableFacts, welcome: welcomeFacts };

/**
 * Waits for a new document after `after` (null for a window's first document) whose page `facts`
 * reports ready, then for the screen to show its text. The DOM check time is when `facts` first
 * reported it ready; the visible time is when the page's own region of the screen first held
 * rendered text, as the signed check's sidebar check judges it. Both run from `since`.
 */
async function waitDocument(side, since, after, facts, timeout = 120_000) {
  const { desktop, environment: env } = side;
  let domAt = null;
  let state = null;
  let page = null;
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      if (!desktop.page || desktop.page.isClosed()) await desktop.connect(5000).catch(() => {});
      state = await desktop.state();
      if (after === null || state.timeOrigin !== after) {
        page = await facts(desktop);
        if (page?.ready) {
          domAt = Date.now();
          break;
        }
      }
    } catch {}
    await sleep(100);
  }
  if (domAt === null) return { usable: false, state, page, waitedMs: Date.now() - since };
  // The page's region holds rendered text once painted; the startup splash leaves it blank.
  let visibleAt = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (distinctColours(env.region(page.screen.x, page.screen.y, page.screen.width, page.screen.height)) >= 12) {
      visibleAt = Date.now();
      break;
    }
    await sleep(250);
  }
  return { usable: true, domReadyMs: domAt - since, visibleMs: visibleAt === null ? null : visibleAt - since, state, page };
}

/**
 * Waits for the Desktop's new document after `after` to land as `kind` and records the load with
 * its DOM check and visible frame times. `kind` is kiroshi, bundled, mismatch, unavailable or
 * welcome, a bundled document at Desktop's welcome. A document whose DOM check passed but that no
 * frame showed fails the part, as every new document needs both times.
 */
async function land(entry, side, kind, since, after, trigger, documentStep) {
  const outcome = PAGES[kind] ? await waitDocument(side, since, after, PAGES[kind]) : await side.desktop.waitUsable(since, { kind, timeout: 120_000, after });
  // `documentStep` names the prescribed document this load is, as cross-release-rules.mjs lists them.
  // `path` is the window's address in the document, which its own load event also records.
  const load = { index: results.loads.length + 1, part: entry.part, desktop: side.side, step: documentStep, trigger: `${side.side}: ${trigger}`, at: now(), kind: kind === "welcome" ? "bundled" : kind, usable: outcome.usable, domReadyMs: outcome.domReadyMs ?? null, visibleMs: outcome.visibleMs ?? null, firstContentfulPaintMs: outcome.firstContentfulPaint ?? null, retention: outcome.retention?.state ?? null, timeOrigin: outcome.state?.timeOrigin ?? null, path: pathOf(outcome.state?.href), title: outcome.state?.title ?? null, unavailable: outcome.state?.unavailable ?? null };
  results.loads.push(load);
  save();
  if (outcome.usable) check(entry, typeof load.visibleMs === "number", `${load.trigger}: the DOM check passed after ${seconds(load.domReadyMs)}, but no frame showed the ${kind} page within 10 s`);
  return { ...outcome, load };
}

/** The frontend a Desktop shows, its saved source and, for a custom frontend, the build served. */
async function sideState(side) {
  const state = await side.desktop.state().catch((error) => ({ error: error.message }));
  const saved = side.desktop.savedSource();
  const frontend = state.error ? `unreadable: ${state.error}` : state.unavailable ? "unavailable page" : state.mismatch ? "mismatch page" : state.customFrontend ? (state.kiroshi ? "kiroshi" : "custom") : "bundled";
  const digest = state.customFrontend && !state.unavailable ? await indexDigest(side.desktop).catch(() => null) : null;
  return { frontend, build: digest ? (roleOfDigest(digest) ?? digest) : null, saved: saved?.server ?? null, hash: state.hash ?? null };
}

/**
 * The Desktop's version and update state through its bridge, and its main process's command line.
 * Desktop reports the T3CODE_DISABLE_AUTO_UPDATE setting itself; Chromium rewrites the process's
 * own environment block, so /proc does not show it.
 */
async function desktopFacts(side) {
  const update = await side.desktop.evaluate(async () => {
    const state = await window.desktopBridge?.getUpdateState?.();
    return state ? { currentVersion: state.currentVersion ?? null, enabled: state.enabled ?? null, status: state.status ?? null, channel: state.channel ?? null, message: state.message ?? null } : null;
  });
  const command = side.environment.desktopShell("pid=$(pgrep -o -f /opt/t3code-desktop/t3code); tr '\\0' ' ' < /proc/$pid/cmdline").trim();
  return { update, command, autoUpdate: update?.enabled === false && update.status === "disabled" && /T3CODE_DISABLE_AUTO_UPDATE/u.test(update.message ?? "") ? "off: T3CODE_DISABLE_AUTO_UPDATE=1" : `not off: ${JSON.stringify(update)}` };
}

/** Desktop's welcome as a new user meets it: skip sign-in and agents, and add the synthetic project. */
async function completeWelcome(side) {
  const { desktop } = side;
  const page = desktop.page;
  await waitFor(async () => (await desktop.state()).hash === "#/welcome", `${side.side}: Desktop did not open the welcome route`, 60_000);
  await page.getByText("Skip for now").click();
  await page.getByRole("button", { name: "Start without an agent" }).click();
  await page.getByRole("button", { name: "Add project" }).first().click();
  await page.getByText("Local folder", { exact: true }).click();
  const field = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
  await field.fill("~/project/");
  await sleep(800);
  await field.press("Enter");
  await waitFor(async () => /^#\/draft\//u.test((await desktop.state()).hash), `${side.side}: the project did not open a draft`);
}

/**
 * The user chooses the service in View → Use Custom Frontend…, compares the fingerprint Desktop
 * shows and trusts it. Records where the window lands, the saved key and, with `work`, that the
 * route, draft, turn, approval and terminal command continued.
 */
async function chooseService(entry, side, work, trigger, sequence, { others = {}, documentStep } = {}) {
  const { desktop } = side;
  const servedVersion = release[activeRole].version;
  const kind = servedVersion === side.version ? "kiroshi" : "mismatch";
  const before = await desktop.state();
  const since = Date.now();
  const picker = await desktop.choose(ORIGIN, { shot: shotName(side.side, `${entry.part}-choose`) });
  const landing = await land(entry, side, kind, since, before.timeOrigin, trigger, documentStep);
  const saved = desktop.savedSource();
  const fingerprint = saved?.publicKey ? fingerprintOf(createHash, saved.publicKey) : null;
  const serviceFingerprint = service.events(serviceProcess).find((event) => event.event === "ready").fingerprint;
  const retention = kind === "kiroshi" && landing.usable ? await desktop.waitRetention().catch(() => null) : null;
  const digest = landing.usable ? await indexDigest(desktop).catch(() => null) : null;
  const workCheck = work ? await checkWork(desktop, work, { navigate: kind === "kiroshi" }) : null;
  const kept = workCheck ? workItems(workCheck.items, kind === "mismatch" ? MISMATCH_WORK : undefined) : null;
  const record = { trigger, kind, served: activeRole, picker, fingerprintPrompt: picker.dialog !== null, savedFingerprint: fingerprint, savedServer: saved?.server ?? null, serviceFingerprint, load: landing.load, page: landing.page ?? null, retention: retention?.state ?? null, servedBuild: roleOfDigest(digest) ?? digest, workRoute: work?.route ?? null, work: workCheck?.items ?? null, screenshot: side.environment.screenshot(shotName(side.side, `${entry.part}-chosen`)) };
  const label = `${side.side}: ${trigger}`;
  const gates = {
    fingerprintPrompt: check(entry, record.fingerprintPrompt, `${label}: Desktop did not ask to compare the service's fingerprint`),
    fingerprint: check(entry, fingerprint === serviceFingerprint && saved?.server === ORIGIN, `${label}: Desktop saved ${JSON.stringify(saved?.server)} with fingerprint ${fingerprint}; the service has ${serviceFingerprint}`),
    landed: check(entry, landing.usable, `${label}: the window did not show ${kind === "kiroshi" ? "the build" : "the mismatch page"}`),
    servedBuild: check(entry, record.servedBuild === activeRole, `${label}: the window shows ${record.servedBuild}, not the ${activeRole} build`),
  };
  if (kind === "kiroshi") gates.retention = check(entry, record.retention === "complete", `${label}: retention did not complete`);
  if (kind === "mismatch") {
    const problems = mismatchProblems(landing.page, { builtFor: servedVersion, installed: side.version });
    gates.mismatchPage = check(entry, problems.length === 0, `${label}: the mismatch page ${problems.join("; ")}`);
  }
  if (kept) gates.work = check(entry, kept.passed, `${label}: work ${JSON.stringify(kept.items)}`);
  record.gates = gates;
  record.passed = Object.values(gates).every(Boolean);
  // This Desktop's own new watch must come before its document; `others` gives the watches the other
  // Desktop is expected to keep. Filled from the network logs when the run ends.
  const status = service.control(serviceProcess, "GET", "/status").watches;
  const settled = Date.now();
  record.watchEvidence = {
    fromMs: since,
    toMs: settled,
    service: { accepted: service.events(serviceProcess).filter((event) => event.event === "watch-open" && Date.parse(event.at) >= since && Date.parse(event.at) <= settled).length, open: status.open },
    desktops: Object.fromEntries(Object.keys(sides).map((name) => [name, { follows: name === side.side, documentMs: name === side.side ? landing.load.timeOrigin : null, expectedHeld: name === side.side ? 1 : (others[name] ?? 0), restoredAtMs: sides[name].restoredAtMs, accepted: null, requested: null, held: null, lingering: null }])),
  };
  step(entry, sequence, side.side, `${trigger}: View → Use Custom Frontend… ${ORIGIN}${record.fingerprintPrompt ? `, Desktop asked to compare fingerprint ${serviceFingerprint}, trusted` : ", no fingerprint prompt"}; ${kind === "kiroshi" ? `the ${activeRole} build started` : `the ${activeRole} build showed its mismatch page (built for ${landing.page?.builtFor}, installed ${landing.page?.installed})`}, DOM check ${seconds(landing.load.domReadyMs)}, visible ${seconds(landing.load.visibleMs)}${retention ? `, retention ${retention.state}` : ""}${kept ? `; work ${kept.passed ? "intact" : JSON.stringify(kept.items)}` : ""}`);
  return record;
}

/** The user presses the mismatch page's Restore Bundled Frontend. */
async function restoreFromMismatch(entry, side, work, trigger, sequence, { expected, documentStep }) {
  const { desktop } = side;
  const before = await desktop.state();
  const page = await mismatchFacts(desktop);
  const since = Date.now();
  side.restoredAtMs = since;
  await desktop.page.getByRole("button", { name: "Restore Bundled Frontend" }).click();
  const landing = await land(entry, side, "bundled", since, before.timeOrigin, trigger, documentStep);
  const saved = desktop.savedSource()?.server ?? null;
  const state = await desktop.state();
  const workCheck = work ? await checkWork(desktop, work, { navigate: true }) : null;
  const record = { trigger, pageBefore: page, load: landing.load, saved, customFrontend: state.customFrontend, workRoute: work?.route ?? null, work: workCheck?.items ?? null, screenshot: side.environment.screenshot(shotName(side.side, `${entry.part}-restored`)) };
  const label = `${side.side}: ${trigger}`;
  record.gates = {
    bundled: check(entry, landing.usable && state.customFrontend === false, `${label}: the window did not reach the bundled frontend`),
    sourceCleared: check(entry, saved === null, `${label}: the saved source was not cleared: ${JSON.stringify(saved)}`),
  };
  if (workCheck) record.gates.work = check(entry, workCheck.passed, `${label}: work ${JSON.stringify(workCheck.items)}`);
  record.passed = Object.values(record.gates).every(Boolean);
  // The watches each Desktop holds after the restore: none on this one. Filled from the logs at the end.
  record.checkpoint = { label: `after ${side.side}'s Restore Bundled Frontend`, side: side.side, fromMs: since, atMs: Date.now(), expected, restoredAtMs: Object.fromEntries(Object.values(sides).map((item) => [item.side, item.restoredAtMs])), held: null, lingering: null, requested: null, serviceOpen: service.control(serviceProcess, "GET", "/status").watches.open };
  step(entry, sequence, side.side, `${trigger}: Restore Bundled Frontend on the mismatch page; the bundled frontend in ${seconds(landing.load.domReadyMs)}, saved source ${saved === null ? "cleared" : JSON.stringify(saved)}${workCheck ? `; work ${workCheck.passed ? "intact" : JSON.stringify(workCheck.items)}` : ""}`);
  return record;
}

let probeTargets = 0;
// The newer Desktop's work from the variant trial, which the final restart checks again.
let carriedNewerWork = null;

/**
 * Replaces the staging service process under the same key through the three signed-handover
 * intervals, as handover() in signed-check.mjs does, with both Desktops on the service.
 * `watching` names the Desktops whose watcher follows the service; each must land on the build the
 * replacement serves, which starts in a Desktop of its release and shows the mismatch page in
 * another. `idle` names Desktops with no watcher, whose document must not change. `probe`
 * ("navigate" or "reload") runs in the first watching Desktop in `interval` 1 or 2.
 */
async function crossHandover(entry, { label, replacement, watching = [], idle = [], probe = null, interval = null, sequence, steps = {} }) {
  const servedRole = replacement.build ? ROLES.find((role) => BUILD_PATHS[role] === replacement.build) : replacement.rollback ? ROLES.find((role) => role !== activeRole) : activeRole;
  const record = { label, replacement, served: servedRole, probe: null, interval, timeline: {}, timelineMs: {}, desktops: {} };
  // Each moment once, as a time and in host milliseconds: the intervals' boundaries.
  const t = (key) => {
    const ms = Date.now();
    record.timeline[TIMELINE[key]] = new Date(ms).toISOString();
    record.timelineMs[key] = ms;
    return ms;
  };
  const before = {};
  // Each Desktop's document and route as the handover starts, observed before anything navigates:
  // a lost route is recorded, never repaired.
  for (const { side } of [...watching, ...idle]) {
    const { desktop } = sides[side];
    const marker = await desktop.mark();
    before[side] = { ...(await desktop.state()), marker };
  }
  const workOf = Object.fromEntries([...watching, ...idle].map(({ side, work }) => [side, work ?? null]));
  const next = service.start({ ...replacement, holdListen: true });
  await service.ready(next, "holding");
  record.replacementReady = service.events(next).find((event) => event.event === "ready");
  const stopped = t("stopped");
  await service.stop(serviceProcess);
  t("ended");
  const prober = watching[0] ? sides[watching[0].side] : null;
  const probeRun = async () => {
    const { desktop } = prober;
    const start = Date.now();
    const shot = shotName(prober.side, `probe-${probe}-${interval}`);
    if (probe === "navigate") {
      // A settings view this document has not opened, checked as the outage walk checks it.
      probeTargets += 1;
      const name = ["tools", "worktrees", "diagnostics", "keybindings"][probeTargets % 4];
      const target = `#/settings/${name}`;
      await go(desktop.page, target);
      const view = await viewShows(target, SETTINGS_VIEWS[name])({ page: desktop.page });
      const state = await desktop.state();
      record.probe = { probe, interval, desktop: prober.side, action: `in-app navigation to ${target}`, target, startedMs: start, endedMs: null, before: { timeOrigin: before[prober.side].timeOrigin, marker: before[prober.side].marker }, after: { timeOrigin: state.timeOrigin, marker: state.marker, unavailable: state.unavailable }, sameDocument: state.timeOrigin === before[prober.side].timeOrigin && state.marker === before[prober.side].marker, unavailable: state.unavailable, view, ms: Date.now() - start, screenshot: prober.environment.screenshot(shot) };
      await go(desktop.page, watching[0].work.route);
    } else {
      await desktop.viewMenu(VIEW.reload);
      // The new document is Desktop's unavailable page: timed like every other document.
      const shown = await land(entry, prober, "unavailable", start, before[prober.side].timeOrigin, `${label}: native Reload in interval ${interval}`, steps.probe);
      record.probe = { probe, interval, desktop: prober.side, action: "View → Reload", startedMs: start, endedMs: null, intermediate: { unavailable: shown.usable ? (shown.state?.unavailable ?? null) : null, title: shown.state?.title ?? null, timeOrigin: shown.load.timeOrigin, heading: shown.page?.heading ?? null, buttons: shown.page?.buttons ?? null, error: shown.usable ? null : "Desktop's unavailable page did not appear within 120 s", load: shown.load }, ms: Date.now() - start, screenshot: prober.environment.screenshot(shot) };
    }
    record.probe.endedMs = Date.now();
  };
  if (probe && interval === 1) await probeRun();
  else await sleep(3000);
  service.control(next, "POST", "/watches/hold");
  const listening = t("listening");
  service.control(next, "POST", "/listen");
  t("answering");
  if (probe && interval === 2) await probeRun();
  else await sleep(3000);
  record.heldAtRelease = service.control(next, "GET", "/status").watches.held;
  const released = t("released");
  service.control(next, "POST", "/watches/release");
  serviceProcess = next;
  activeRole = servedRole;
  for (const { side } of watching) {
    const s = sides[side];
    const reloadProbe = probe === "reload" && side === prober.side;
    const after = reloadProbe ? (record.probe.intermediate.timeOrigin ?? before[side].timeOrigin) : before[side].timeOrigin;
    const kind = release[servedRole].version === s.version ? "kiroshi" : "mismatch";
    const outcome = await land(entry, s, kind, released, after, `${label}, after the release`, steps[side]);
    record.desktops[side] = { landing: kind, reloadProbe, workRoute: workOf[side]?.route ?? null, routeBefore: before[side].hash ?? null, load: outcome.load, page: outcome.page ?? null, screenshot: s.environment.screenshot(shotName(side, `${entry.part}-${label.split(" ")[0]}-landed`)) };
  }
  // A Desktop without a watcher gets nothing: give the release as long to reach it as a reload takes.
  if (idle.length || !watching.length) await sleep(watching.length ? 3000 : 8000);
  const watchOpens = service.events(next).filter((event) => event.event === "watch-open");
  const watchAccepted = watchOpens[0] ?? null;
  const watchAcceptedMs = watchAccepted ? Date.parse(watchAccepted.at) : null;
  record.noListenerMs = listening - stopped;
  record.secondIntervalMs = released - listening;
  record.watchAcceptedAfterReleaseMs = watchAccepted ? watchAcceptedMs - released : null;
  record.watchesAccepted = watchOpens.length;
  for (const { side, work } of watching) {
    const s = sides[side];
    const desk = record.desktops[side];
    const loads = s.desktop.since(stopped, "load");
    desk.documentsLoaded = new Set(loads.map((event) => event.at)).size;
    desk.documentsBeforeRelease = new Set(loads.filter((event) => event.ms < released).map((event) => event.at)).size;
    desk.expectedDocuments = desk.reloadProbe ? 2 : 1;
    desk.inOrder = landingInOrder({ releasedMs: released, watchAcceptedMs, documentMs: desk.load.timeOrigin, documentsBeforeRelease: desk.documentsBeforeRelease, reloadProbe: desk.reloadProbe });
    desk.servedBuild = desk.load.usable ? (roleOfDigest(await indexDigest(s.desktop).catch(() => null)) ?? "another build") : null;
    desk.pageProblems = desk.landing === "mismatch" ? mismatchProblems(desk.page, { builtFor: release[servedRole].version, installed: s.version }) : [];
    const workCheck = work ? await checkWork(s.desktop, work, { navigate: desk.landing === "kiroshi" }) : null;
    desk.work = workCheck?.items ?? null;
    desk.workKept = workCheck ? workItems(workCheck.items, desk.landing === "mismatch" ? MISMATCH_WORK : undefined) : { items: {}, passed: true };
  }
  for (const { side, work } of idle) {
    const s = sides[side];
    const state = await s.desktop.state();
    const documents = new Set(s.desktop.since(stopped, "load").map((event) => event.at)).size;
    const workCheck = work ? await checkWork(s.desktop, work, { navigate: true }) : null;
    record.desktops[side] = { landing: "none: no watcher", workRoute: work?.route ?? null, routeBefore: before[side].hash ?? null, before: { timeOrigin: before[side].timeOrigin, marker: before[side].marker }, after: { timeOrigin: state.timeOrigin, marker: state.marker, unavailable: state.unavailable }, untouched: state.timeOrigin === before[side].timeOrigin && state.marker === before[side].marker && !state.unavailable, customFrontend: state.customFrontend, documentsLoaded: documents, saved: s.desktop.savedSource()?.server ?? null, work: workCheck?.items ?? null, workKept: workCheck ? workItems(workCheck.items) : { items: {}, passed: true } };
  }
  record.statusAfter = service.control(next, "GET", "/status").watches;
  const settled = Date.now();
  // Each Desktop's own watch, filled from its network log when the run ends.
  record.watchEvidence = {
    fromMs: released,
    toMs: settled,
    service: { accepted: service.events(next).filter((event) => event.event === "watch-open" && Date.parse(event.at) <= settled).length, open: record.statusAfter.open },
    desktops: Object.fromEntries(Object.keys(sides).map((side) => {
      const follows = watching.some((item) => item.side === side);
      return [side, { follows, documentMs: follows ? record.desktops[side].load.timeOrigin : null, expectedHeld: follows ? 1 : 0, restoredAtMs: sides[side].restoredAtMs, accepted: null, requested: null, held: null, lingering: null }];
    })),
  };
  record.chronology = {
    releasedAt: new Date(released).toISOString(),
    watchAcceptedAt: watchAccepted?.at ?? null,
    documents: Object.fromEntries(watching.map(({ side }) => [side, { documentAt: record.desktops[side].load.timeOrigin === null ? null : new Date(record.desktops[side].load.timeOrigin).toISOString(), documentsBeforeRelease: record.desktops[side].documentsBeforeRelease, inOrder: record.desktops[side].inOrder }])),
    // With no Desktop following the service there is no order to show.
    inOrder: watching.length ? watching.every(({ side }) => record.desktops[side].inOrder) : null,
  };
  const gates = {};
  const each = (sides_, test) => sides_.every(({ side }) => test(record.desktops[side]));
  const show = (sides_, pick) => JSON.stringify(Object.fromEntries(sides_.map(({ side }) => [side, pick(record.desktops[side])])));
  if (watching.length) {
    gates.watchAccepted = check(entry, watchAccepted !== null, `${label}: the replacement never accepted a watch after its release`);
    gates.order = check(entry, record.chronology.inOrder, `${label}: release, watch acceptance and the replacement's document were out of order: ${JSON.stringify(record.chronology)}`);
    gates.landed = check(entry, each(watching, (desk) => desk.load.usable && desk.servedBuild === servedRole && desk.pageProblems.length === 0), `${label}: ${show(watching, (desk) => ({ landing: desk.landing, shown: desk.load.usable, build: desk.servedBuild, page: desk.pageProblems }))}`);
    gates.documents = check(entry, each(watching, (desk) => desk.documentsLoaded === desk.expectedDocuments), `${label}: document loads ${show(watching, (desk) => `${desk.documentsLoaded} of ${desk.expectedDocuments}`)}`);
    gates.work = check(entry, each(watching, (desk) => desk.workKept.passed), `${label}: work ${show(watching, (desk) => desk.workKept.items)}`);
  } else {
    gates.noWatch = check(entry, watchOpens.length === 0, `${label}: the replacement accepted ${watchOpens.length} watches, though no Desktop should follow the service`);
  }
  if (idle.length) {
    gates.idleUntouched = check(entry, each(idle, (desk) => desk.untouched && desk.documentsLoaded === 0 && desk.customFrontend === false && desk.saved === null), `${label}: a Desktop without a watcher changed: ${show(idle, ({ untouched, documentsLoaded, customFrontend, saved }) => ({ untouched, documentsLoaded, customFrontend, saved }))}`);
    gates.idleWork = check(entry, each(idle, (desk) => desk.workKept.passed), `${label}: work on a Desktop without a watcher ${show(idle, (desk) => desk.workKept.items)}`);
  }
  if (probe === "navigate") gates.probe = check(entry, record.probe.sameDocument && !record.probe.unavailable && record.probe.view.ok, `${label}: ${JSON.stringify({ sameDocument: record.probe.sameDocument, unavailable: record.probe.unavailable, view: record.probe.view })}`);
  // A Reload with no listener falls under the operator's 2026-12-15 ruling, and one while the
  // replacement answers but before Desktop accepts it under their 2026-12-17 decision, both only
  // with this sequence held; decisions.mjs records which applies.
  if (probe === "reload") gates.probe = check(entry, record.probe.intermediate.unavailable === true, `${label}: the document between the old process and the replacement was ${JSON.stringify(record.probe.intermediate)}, not Desktop's unavailable page`);
  record.gates = gates;
  record.passed = Object.values(gates).every(Boolean);
  const first = watching[0] ? record.desktops[watching[0].side] : null;
  record.windowShowsBuildAfterReleaseMs = first?.load.domReadyMs ?? null;
  record.visibleAfterReleaseMs = first?.load.visibleMs ?? null;
  record.documentsLoaded = first?.documentsLoaded ?? 0;
  record.workCheck = first?.workKept.items ?? null;
  record.summary = { noListenerMs: record.noListenerMs, secondIntervalMs: record.secondIntervalMs, watchAcceptedAfterReleaseMs: record.watchAcceptedAfterReleaseMs, windowShowsBuildAfterReleaseMs: record.windowShowsBuildAfterReleaseMs, documentsLoaded: record.documentsLoaded, expectedDocuments: first?.expectedDocuments ?? 0, probe: record.probe ? { probe: record.probe.probe, interval: record.probe.interval, unavailable: record.probe.unavailable ?? record.probe.intermediate?.unavailable ?? null, sameDocument: record.probe.sameDocument ?? null, view: record.probe.view?.observed ?? null } : null, gates, chronology: record.chronology, work: Object.values(record.desktops).every((desk) => desk.workKept?.passed !== false), desktops: Object.fromEntries(Object.entries(record.desktops).map(([side, desk]) => [side, desk.landing.startsWith("none") ? { landing: desk.landing, untouched: desk.untouched } : { landing: desk.landing, domReadyMs: desk.load.domReadyMs, visibleMs: desk.load.visibleMs, documents: desk.documentsLoaded, inOrder: desk.inOrder }])) };
  const probeText = record.probe ? `; ${probe} probe in interval ${interval}: ${probe === "reload" ? (record.probe.intermediate.unavailable ? "Desktop's unavailable page" : JSON.stringify(record.probe.intermediate)) : record.probe.view.ok && record.probe.sameDocument ? `${record.probe.target} shown in the same document` : record.probe.view.observed}` : "";
  step(entry, sequence, "service", `${label}: the ${servedRole} build's process replaced the old one under the same key; no listener for ${seconds(record.noListenerMs)}, its watch path held ${seconds(record.secondIntervalMs)}${probeText}; released, ${watchAccepted ? `first watch accepted ${seconds(record.watchAcceptedAfterReleaseMs)} later, ${watchOpens.length} accepted in all` : "no watch accepted"}`, record.timeline["watch released"]);
  for (const { side } of watching) {
    const desk = record.desktops[side];
    step(entry, sequence, side, `${label}: ${desk.documentsLoaded} new document${desk.documentsLoaded === 1 ? "" : "s"}; ${desk.landing === "kiroshi" ? `the ${servedRole} build started` : `the ${servedRole} build's mismatch page (built for ${desk.page?.builtFor}, installed ${desk.page?.installed})`}, DOM check ${seconds(desk.load.domReadyMs)} and visible ${seconds(desk.load.visibleMs)} after the release; ${desk.inOrder ? "in order" : "out of order"}; work ${desk.workKept.passed ? `intact (${Object.keys(desk.workKept.items).join(", ")})` : JSON.stringify(desk.workKept.items)}`, desk.load.at);
  }
  for (const { side } of idle) {
    const desk = record.desktops[side];
    step(entry, sequence, side, `${label}: no watcher; ${desk.untouched && desk.documentsLoaded === 0 ? "the same document throughout" : `changed: ${desk.documentsLoaded} documents`}, saved source ${desk.saved === null ? "none" : JSON.stringify(desk.saved)}${desk.work ? `; work ${desk.workKept.passed ? "intact" : JSON.stringify(desk.workKept.items)}` : ""}`);
  }
  return record;
}

async function main() {
  await part("provenance", "setup", async () => {
    results.provenance = provenance();
    return results.provenance;
  }, { required: true });

  await part("setup", "setup: two Desktops of different releases and one isolated staging service", async (entry) => {
    for (const side of Object.values(sides)) {
      const fixtures = join(work, `fixtures-${side.side}`);
      writeProject(fixtures);
      // The Replay agent's transcripts come from each Desktop's own release.
      writeReplayMath(fixtures, join(side.build, "source"));
      chmodSync(fixtures, 0o755);
      side.fixtures = fixtures;
    }
    const tls = writeCertificates(join(work, "tls"), "kiroshi.lan");
    for (const dir of ["state", "logs", "plugins"]) mkdirSync(join(work, dir), { recursive: true });
    expect(readdirSync(join(work, "state")).length === 0, "The staging service's state folder is not new");
    run("docker", ["network", "create", environment.names.network]);
    const mounts = (pairs) => pairs.flatMap(([from, to, mode = "ro"]) => ["-v", `${from}:${to}:${mode}`]);
    for (const side of Object.values(sides)) {
      run("docker", ["run", "-d", "--name", side.environment.names.desktop, "--network", environment.names.network, "--shm-size=2g", "-p", `127.0.0.1:${side.cdpPort}:9223`, ...mounts([[join(here, "start.sh"), "/harness/start.sh"], [join(here, "desktop.sh"), "/harness/desktop.sh"], [side.fixtures, "/fixtures"], [options.node, "/opt/node"], [join(side.build, "source"), "/work/t3code"], [tls.ca, "/ca/ca.pem"]]), side.image, "/harness/start.sh"]);
    }
    for (const side of Object.values(sides)) await waitFor(() => side.environment.exec(side.environment.names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", `The ${side.side} Desktop container did not become ready`, 60_000, 500);
    run("docker", ["run", "-d", "--name", environment.names.service, "--network", environment.names.network, "--network-alias", "kiroshi.lan", "--user", "1000:1000", ...mounts([[join(kiroshiRoot, "packages", "service"), "/service"], [dist(release["known-good"].build), BUILD_PATHS["known-good"]], [dist(release.candidate.build), BUILD_PATHS.candidate], [join(work, "plugins"), "/plugins"], [join(work, "logs"), "/logs", "rw"], [join(work, "state"), "/state", "rw"], [tls.cert, "/tls/cert.pem"], [tls.key, "/tls/key.pem"]]), options["service-image"], "sleep", "infinity"]);
    service = new ServiceHost(environment, { container: environment.names.service, origin: ORIGIN, listen: "0.0.0.0:8443", controlBase: 4700, label: "staging", tls: true });
    serviceProcess = service.start({ build: BUILD_PATHS["known-good"] });
    await service.ready(serviceProcess);
    activeRole = "known-good";
    const ready = service.events(serviceProcess).find((event) => event.event === "ready");
    // Isolation, read from the run itself: the staging service publishes no port, is on the run's
    // network only and keeps its key and builds in this run's new state folder.
    const inspected = JSON.parse(run("docker", ["inspect", environment.names.service]))[0];
    entry.staging = { origin: ORIGIN, fingerprint: ready.fingerprint, build: ready.build, publishedPorts: inspected.HostConfig.PortBindings ?? {}, networks: Object.keys(inspected.NetworkSettings.Networks ?? {}), state: "work/state, new for this run", builds: BUILD_PATHS };
    expect(Object.keys(entry.staging.publishedPorts).length === 0, `The staging service publishes ports: ${JSON.stringify(entry.staging.publishedPorts)}`);
    expect(JSON.stringify(entry.staging.networks) === JSON.stringify([environment.names.network]), `The staging service is on ${entry.staging.networks.join(", ")}`);
    results.provenance.staging = entry.staging;
    const { chromium } = await import(join(release["known-good"].build, "source", "apps", "web", "node_modules", "playwright", "index.mjs"));
    entry.desktops = {};
    for (const side of Object.values(sides)) {
      // Chromium's network log of Desktop's own fetches, which names each Desktop's own watches.
      side.desktop = new Desktop(side.environment, { cdp: `http://127.0.0.1:${side.cdpPort}`, chromium, switches: [`--log-net-log=${netLogOf(side.side)}`] });
      const launched = await side.desktop.launch();
      await land(entry, side, "welcome", launched, null, "Desktop start on its bundled frontend, at its welcome", "start");
      const welcomeScreenshot = side.environment.screenshot(shotName(side.side, "bundled-welcome"));
      await completeWelcome(side);
      const facts = await desktopFacts(side);
      entry.desktops[side.side] = { container: side.environment.names.desktop, image: side.image, release: side.version, ...facts, welcomeScreenshot, screenshot: side.environment.screenshot(shotName(side.side, "bundled-onboarded")) };
      expect(facts.update?.currentVersion === side.version, `The ${side.side} Desktop reports ${facts.update?.currentVersion}, not ${side.version}`);
      expect(facts.autoUpdate.startsWith("off"), `The ${side.side} Desktop's automatic updates are ${facts.autoUpdate}`);
    }
    results.provenance.desktops = entry.desktops;
    return { staging: entry.staging, desktops: Object.fromEntries(Object.entries(entry.desktops).map(([side, facts]) => [side, { release: facts.release, update: facts.update, autoUpdate: facts.autoUpdate }])) };
  }, { required: true });

  await part("version-mismatch", "version-mismatch: the newer Desktop chooses a service that serves the older release's build", async (entry) => {
    const side = sides.newer;
    entry.sequence = [];
    entry.start = { newer: await sideState(side), older: await sideState(sides.older), served: activeRole };
    check(entry, entry.start.newer.frontend === "bundled" && entry.start.newer.saved === null && activeRole === "known-good", `The start is not the case's: ${JSON.stringify(entry.start)}`);
    const work = await buildWork(side.desktop, "mismatch");
    entry.work = work;
    step(entry, entry.sequence, "newer", `start: the bundled frontend with no saved source, holding a pending approval, a running turn, an unsent draft and a terminal command on ${work.route}; the service serves the ${activeRole} build (${release[activeRole].version})`);
    entry.selection = await chooseService(entry, side, work, "first selection of a service serving another release", entry.sequence, { others: { older: 0 }, documentStep: "selection" });
    entry.restore = await restoreFromMismatch(entry, side, work, "restore from the mismatch page", entry.sequence, { expected: { older: 0, newer: 0 }, documentStep: "restore" });
    // The end: no saved source and no watcher. A restart of the service under the same key reaches
    // no Desktop, as neither follows it.
    entry.handover = await crossHandover(entry, { label: "restart to show no Desktop follows the service", replacement: {}, watching: [], idle: [{ side: "newer", work }, { side: "older" }], sequence: entry.sequence });
    entry.endState = { newer: await sideState(side), older: await sideState(sides.older), watchers: entry.handover.watchesAccepted };
    check(entry, entry.endState.newer.frontend === "bundled" && entry.endState.newer.saved === null, `The newer Desktop ended on ${JSON.stringify(entry.endState.newer)}`);
    entry.manualReturn = "returning to Kiroshi once a matching build is served takes first-selection; cross-version-promotion records it on this Desktop";
    return { selection: { fingerprintPrompt: entry.selection.fingerprintPrompt, page: entry.selection.page, domReadyMs: entry.selection.load.domReadyMs, visibleMs: entry.selection.load.visibleMs }, restore: { saved: entry.restore.saved, domReadyMs: entry.restore.load.domReadyMs }, endState: entry.endState };
  });

  await part("cross-version-promotion", "cross-version-promotion with both handover probes in both intervals on the older Desktop, each followed by the cross-version rollback, then the rollback's variant start", async (entry) => {
    const { older, newer: newerSide } = sides;
    entry.trials = [];
    entry.selections = [];
    const plan = [["navigate", 1], ["navigate", 2], ["reload", 1], ["reload", 2], [null, null]];
    for (const [index, [probe, interval]] of plan.entries()) {
      const variant = probe === null;
      // The trial's key and each document's step, as cross-release-rules.mjs prescribes them.
      const key = trialKey({ probe, interval, variant });
      const trial = { probe, interval, variant, label: variant ? "variant: the older Desktop stays on the mismatch page" : `${probe} in interval ${interval}`, sequence: [] };
      entry.trials.push(trial);
      // The case's start: the service serves the known-good build, the older Desktop runs it with
      // a watcher and retention finished, and the newer Desktop runs its bundled frontend with no
      // saved source and no watcher.
      expect(activeRole === "known-good", `Trial ${trial.label}: the service serves the ${activeRole} build`);
      if ((await sideState(newerSide)).frontend !== "bundled" || newerSide.desktop.savedSource() !== null) throw new Error(`Trial ${trial.label}: the newer Desktop is not on its bundled frontend with no saved source`);
      const olderState = await sideState(older);
      if (olderState.frontend !== "kiroshi" || olderState.build !== "known-good" || olderState.saved !== ORIGIN) {
        trial.olderSelection = await chooseService(entry, older, null, "first selection of the service serving the known-good build", trial.sequence, { others: { newer: 0 }, documentStep: "first selection" });
        entry.selections.push(trial.olderSelection);
      }
      await older.desktop.waitRetention();
      const olderWork = await buildWork(older.desktop, `cvp${index + 1}-older`);
      const newerWork = await buildWork(newerSide.desktop, `cvp${index + 1}-newer`);
      // The variant's newer work stays on that Desktop through its Restore and the final restart.
      if (variant) carriedNewerWork = newerWork;
      trial.work = { older: olderWork.route, newer: newerWork.route };
      trial.start = { older: await sideState(older), newer: await sideState(newerSide), served: activeRole };
      step(entry, trial.sequence, "start", `the service serves the known-good build; the older Desktop runs it (${trial.start.older.frontend}, saved ${trial.start.older.saved}), the newer Desktop its bundled frontend (saved ${trial.start.newer.saved}); each holds its own pending approval, running turn, unsent draft and terminal command`);
      trial.promotion = await crossHandover(entry, { label: "promotion", replacement: { build: BUILD_PATHS.candidate }, watching: [{ side: "older", work: olderWork }], idle: [{ side: "newer", work: newerWork }], probe, interval, sequence: trial.sequence, steps: { older: `${key}: promotion`, probe: `${key}: reload probe` } });
      if (!variant) trial.olderRestore = await restoreFromMismatch(entry, older, olderWork, "the older Desktop's user restores the bundled frontend", trial.sequence, { expected: { older: 0, newer: 0 }, documentStep: `${key}: older restores` });
      // In the variant the older Desktop still watches from its mismatch page.
      trial.newerReturn = await chooseService(entry, newerSide, newerWork, "the newer Desktop's user chooses the service again", trial.sequence, { others: { older: variant ? 1 : 0 }, documentStep: `${key}: newer chooses` });
      trial.endState = { older: await sideState(older), newer: await sideState(newerSide) };
      const olderEnd = variant ? trial.endState.older.frontend === "mismatch page" && trial.endState.older.saved === ORIGIN : trial.endState.older.frontend === "bundled" && trial.endState.older.saved === null;
      check(entry, olderEnd && trial.endState.newer.frontend === "kiroshi" && trial.endState.newer.build === "candidate" && trial.endState.newer.saved === ORIGIN, `Promotion ${trial.label}: the end state is ${JSON.stringify(trial.endState)}`);
      step(entry, trial.sequence, "end", `promotion ${trial.label}: the older Desktop on ${trial.endState.older.frontend} (saved ${trial.endState.older.saved}), the newer Desktop on the ${trial.endState.newer.build} build (saved ${trial.endState.newer.saved}); the rollback below shows which Desktop watches`);
      // The cross-version rollback from that end. In the variant the older Desktop still watches
      // from its mismatch page and starts the known-good build by itself.
      trial.rollback = await crossHandover(entry, { label: "rollback", replacement: { rollback: true }, watching: variant ? [{ side: "newer", work: newerWork }, { side: "older", work: olderWork }] : [{ side: "newer", work: newerWork }], idle: variant ? [] : [{ side: "older", work: olderWork }], sequence: trial.sequence, steps: { newer: `${key}: rollback`, older: `${key}: rollback` } });
      trial.newerRestore = await restoreFromMismatch(entry, newerSide, newerWork, "the newer Desktop's user restores the bundled frontend", trial.sequence, { expected: { older: variant ? 1 : 0, newer: 0 }, documentStep: `${key}: newer restores` });
      if (!variant) trial.olderReturn = await chooseService(entry, older, olderWork, "the older Desktop's user chooses the service again", trial.sequence, { others: { newer: 0 }, documentStep: `${key}: older chooses` });
      trial.rollbackEndState = { older: await sideState(older), newer: await sideState(newerSide) };
      check(entry, trial.rollbackEndState.newer.frontend === "bundled" && trial.rollbackEndState.newer.saved === null && trial.rollbackEndState.older.frontend === "kiroshi" && trial.rollbackEndState.older.build === "known-good" && trial.rollbackEndState.older.saved === ORIGIN, `Rollback after ${trial.label}: the end state is ${JSON.stringify(trial.rollbackEndState)}`);
      step(entry, trial.sequence, "end", `rollback after ${trial.label}: the newer Desktop on ${trial.rollbackEndState.newer.frontend} (saved ${trial.rollbackEndState.newer.saved}), the older Desktop on the ${trial.rollbackEndState.older.build} build (saved ${trial.rollbackEndState.older.saved})`);
      save();
    }
    return entry.trials.map(({ label, promotion, rollback }) => ({ trial: label, promotion: promotion.summary, rollback: rollback.summary }));
  });

  await part("cross-version-rollback", "rollback (cross-version): the rollbacks recorded in cross-version-promotion, then the end state confirmed", async (entry) => {
    const promotion = results.parts.find((candidate) => candidate.part === "cross-version-promotion");
    expect(promotion?.trials?.length === 5 && promotion.trials.every((trial) => trial.rollback && trial.newerRestore), "cross-version-promotion did not run its five trials and their rollbacks");
    entry.trials = promotion.trials.map(({ probe, interval, variant, label, rollback, newerRestore, olderReturn, rollbackEndState }) => ({ probe, interval, variant, label, rollback, newerRestore, olderReturn: olderReturn ?? null, endState: rollbackEndState }));
    for (const trial of entry.trials) check(entry, trial.rollback.passed && trial.newerRestore.passed && (trial.variant || trial.olderReturn?.passed), `Rollback after ${trial.label}: ${JSON.stringify({ rollback: trial.rollback.gates, restore: trial.newerRestore.gates, olderReturn: trial.olderReturn?.gates ?? null })}`);
    // The end state, shown directly: a restart under the same key, which the older Desktop follows
    // and the newer Desktop does not see.
    entry.sequence = [];
    // The older Desktop gets new work; the newer Desktop keeps the variant's, checked as it stands.
    const work = await buildWork(sides.older.desktop, "rollback-end");
    expect(carriedNewerWork !== null, "cross-version-promotion did not leave the variant's newer work");
    entry.work = { older: work.route, newer: carriedNewerWork.route };
    entry.handover = await crossHandover(entry, { label: "restart to show which Desktop follows the service", replacement: {}, watching: [{ side: "older", work }], idle: [{ side: "newer", work: carriedNewerWork }], sequence: entry.sequence, steps: { older: "end restart" } });
    entry.endState = { older: await sideState(sides.older), newer: await sideState(sides.newer) };
    check(entry, entry.endState.older.frontend === "kiroshi" && entry.endState.older.build === "known-good" && entry.endState.newer.frontend === "bundled" && entry.endState.newer.saved === null, `The end state is ${JSON.stringify(entry.endState)}`);
    return { rollbacks: entry.trials.map(({ label, rollback }) => ({ trial: label, ...rollback.summary })), endState: entry.endState };
  });
}

// ---- Each Desktop's own watches, after the run ----

/**
 * Quits each Desktop, which completes its network log, and reads its watch requests from it. The
 * raw logs stay in work/ and are not published; results.json keeps the watch requests.
 */
async function readWatchLogs() {
  // Each Desktop's own record of the documents its window loaded, which the rules recount.
  results.documentEvents = Object.fromEntries(Object.values(sides).map((side) => [side.side, (side.desktop?.events ?? []).filter((event) => event.kind === "load").map(({ at, ms, url }) => ({ at, ms, path: url?.replace("t3code://app", "") ?? null }))]));
  results.watchRequests = {};
  for (const side of Object.values(sides)) {
    side.watches = null;
    if (!side.desktop) continue;
    try {
      await side.desktop.quit();
    } catch (error) {
      results.notes.push(`The ${side.side} Desktop did not quit cleanly, so its network log is read as far as it was written: ${error.message}`);
    }
    try {
      const file = join(work, `netlog-${side.side}.json`);
      run("docker", ["cp", `${side.environment.names.desktop}:${netLogOf(side.side)}`, file]);
      side.watches = watchRequests(readProxyFetches(file, ORIGIN));
    } catch (error) {
      results.notes.push(`The ${side.side} Desktop's network log could not be read: ${error.message}`);
    }
    results.watchRequests[side.side] = side.watches;
  }
}

/**
 * Fills every recorded choice, handover and restore with each Desktop's own watches, checks them
 * with the rules decisions.mjs applies again on reassessment, fails the part on any problem and
 * adds what each Desktop's log showed to the part's observed sequence.
 */
function attributeWatches() {
  const filled = new Set();
  const stateOf = (name, window) => (sides[name].watches ? watchState(sides[name].watches, window) : { accepted: null, requested: null, held: null, lingering: null });
  const holds = (held, lingering) => `holds ${held ?? "?"}${lingering ? `, ${lingering} of them left open at its restore and followed by nothing` : ""}`;
  const describe = (record) => {
    if (record.watchEvidence) {
      const evidence = record.watchEvidence;
      if (!filled.has(record)) for (const [name, desk] of Object.entries(evidence.desktops)) Object.assign(desk, stateOf(name, { fromMs: evidence.fromMs, toMs: evidence.toMs, restoredAtMs: desk.restoredAtMs ?? null }));
      const problems = watchProblems(evidence);
      const sidesText = Object.entries(evidence.desktops).map(([name, desk]) => {
        const own = desk.accepted?.[0];
        const accepted = desk.accepted === null ? "its log was not read" : own ? `accepted its own watch ${seconds(own.headersMs - evidence.fromMs)} after the start${typeof desk.documentMs === "number" ? `, and its document began ${seconds(desk.documentMs - own.headersMs)} after that` : ""}` : `asked for ${desk.requested} and accepted no watch`;
        return `${name} ${accepted}, ${holds(desk.held, desk.lingering)}`;
      }).join("; ");
      return { at: evidence.toMs, problems, text: `each Desktop's own network log: ${sidesText}; the service accepted ${evidence.service.accepted} and holds ${evidence.service.open}`, gate: "ownWatch" };
    }
    const checkpoint = record.checkpoint;
    if (!filled.has(record)) {
      const states = Object.fromEntries(Object.keys(checkpoint.expected).map((name) => [name, stateOf(name, { fromMs: checkpoint.fromMs, toMs: checkpoint.atMs, restoredAtMs: checkpoint.restoredAtMs?.[name] ?? null })]));
      for (const key of ["held", "lingering", "requested"]) checkpoint[key] = Object.fromEntries(Object.entries(states).map(([name, state]) => [name, state[key]]));
    }
    return { at: checkpoint.atMs, problems: checkpointProblems(checkpoint), text: `${checkpoint.label}: ${Object.keys(checkpoint.expected).map((name) => `${name} asked for ${checkpoint.requested[name] ?? "?"} since, ${holds(checkpoint.held[name], checkpoint.lingering[name])}`).join("; ")}; the service holds ${checkpoint.serviceOpen}; ${checkpoint.side} asked for ${checkpoint.quiet?.requested ?? "?"} watches in the ${seconds(checkpoint.quiet?.untilMs - checkpoint.fromMs)} until its user chose the service again or the run ended`, gate: "watchesAfter" };
  };
  // Each restored Desktop must ask for no watch until its user chooses the service again, or the run
  // ends: the choices of the service each Desktop made, by start time.
  const records = results.parts.flatMap((part) => [part.selection, part.restore, ...(part.selections ?? []), ...(part.trials ?? []).flatMap((trial) => [trial.olderSelection, trial.olderRestore, trial.newerReturn, trial.newerRestore, trial.olderReturn])]).filter(Boolean);
  const choices = records.filter((record) => record.watchEvidence && record.trigger).map((record) => ({ side: Object.entries(record.watchEvidence.desktops).find(([, desk]) => desk.follows)?.[0], fromMs: record.watchEvidence.fromMs }));
  const endMs = Date.parse(results.finishedAt ?? now());
  for (const record of new Set(records.filter((item) => item.checkpoint))) {
    const checkpoint = record.checkpoint;
    const untilMs = Math.min(endMs, ...choices.filter((choice) => choice.side === checkpoint.side && choice.fromMs > checkpoint.fromMs).map((choice) => choice.fromMs));
    const watches = sides[checkpoint.side]?.watches;
    checkpoint.quiet = { untilMs, requested: watches ? watches.filter((watch) => watch.startMs >= checkpoint.fromMs && watch.startMs < untilMs).length : null };
  }
  const settle = (part, record, sequence) => {
    if (!record || (!record.watchEvidence && !record.checkpoint)) return;
    const label = record.label ?? record.trigger ?? "transition";
    const found = describe(record);
    filled.add(record);
    if (record.gates) {
      record.gates[found.gate] = found.problems.length === 0;
      record.passed = Object.values(record.gates).every(Boolean);
    }
    if (found.problems.length) fail(part, `${label}: ${found.problems.join("; ")}`);
    if (sequence && !sequence.some((line) => line.watchOf === label && line.at === new Date(found.at).toISOString())) {
      const line = { at: new Date(found.at).toISOString(), desktop: "watches", observed: `${label}: ${found.text}${found.problems.length ? `; FAILED: ${found.problems.join("; ")}` : ""}`, watchOf: label };
      const index = sequence.findIndex((item) => item.at > line.at);
      sequence.splice(index === -1 ? sequence.length : index, 0, line);
    }
  };
  for (const part of results.parts) {
    if (part.part === "version-mismatch") for (const record of [part.selection, part.restore, part.handover]) settle(part, record, part.sequence);
    if (part.part === "cross-version-promotion") for (const trial of part.trials ?? []) for (const record of [trial.olderSelection, trial.promotion, trial.olderRestore, trial.newerReturn, trial.rollback, trial.newerRestore, trial.olderReturn]) settle(part, record, trial.sequence);
    if (part.part === "cross-version-rollback") {
      for (const trial of part.trials ?? []) for (const record of [trial.rollback, trial.newerRestore, trial.olderReturn]) settle(part, record, null);
      settle(part, part.handover, part.sequence);
    }
  }
}

/**
 * Counts each Desktop's new documents in each part, from its window's load events, against the
 * loads recorded with their times: every new document must be recorded.
 */
function countDocuments() {
  for (const part of results.parts) {
    if (!["version-mismatch", "cross-version-promotion", "cross-version-rollback"].includes(part.part) || !part.finishedAt) continue;
    const from = Date.parse(part.startedAt);
    const to = Date.parse(part.finishedAt);
    part.documentCounts = Object.fromEntries(Object.values(sides).map((side) => [side.side, { loaded: new Set((side.desktop?.events ?? []).filter((event) => event.kind === "load" && event.ms >= from && event.ms <= to).map((event) => event.at)).size, recorded: results.loads.filter((load) => load.part === part.part && load.desktop === side.side).length }]));
    for (const [name, count] of Object.entries(part.documentCounts)) if (count.loaded !== count.recorded) fail(part, `the ${name} Desktop loaded ${count.loaded} new documents in this part and ${count.recorded} were recorded with their times`);
  }
}

try {
  await main();
} catch (error) {
  results.notes.push(`Stopped: ${error.stack}`);
} finally {
  results.finishedAt = now();
  for (const side of Object.values(sides)) {
    if (side.desktop?.releasedKeys?.length) {
      (results.inputDriver ??= {})[side.side] = { releasedKeys: side.desktop.releasedKeys };
      for (const released of side.desktop.releasedKeys) results.notes.push(`The input driver released ${released.keys.join(" ")} in the ${side.side} Desktop, left held after ${released.after} at ${released.at}.`);
    }
  }
  try {
    countDocuments();
    await readWatchLogs();
    attributeWatches();
  } catch (error) {
    results.notes.push(`Each Desktop's own watches could not be checked: ${error.stack}`);
  }
  assess(results, {});
  const summary = summarize(results);
  results.result = summary.result;
  results.summary = summary;
  save();
  writeFileSync(join(out, "report.md"), summary.markdown);
  for (const side of Object.values(sides)) await side.desktop?.disconnect();
  process.stdout.write(`${summary.result}: ${summary.passed}/${summary.total} parts\n`);
  if (!options.keep) {
    for (const name of [environment.names.service, sides.older.environment.names.desktop, sides.newer.environment.names.desktop]) {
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
