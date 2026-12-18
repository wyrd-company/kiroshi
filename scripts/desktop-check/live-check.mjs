// Live check of a stock reference build, or a Kiroshi build, in unmodified T3 Code Desktop, run
// in the container that Dockerfile and start.sh in this folder describe. See release-inputs/README.md
// and derivation/README.md.
//
//   node scripts/desktop-check/live-check.mjs --input <release input> --build <build output> \
//     --desktop-record <downloads>/desktop.json --image <image> --container <name> \
//     --cdp <url> --evidence <dir> [--playwright <dir>] [--desktop-input <other release input>]
//
// It first ties the run to its inputs: the Kiroshi revision, the build report and its output
// digests, the verified Desktop and server downloads, the image built from them, the build folder
// mounted into the container and the versions Desktop and both servers report. In the bundled
// frontend it then adds a synthetic project, saves settings, pairs a second server and sets
// state in a terminal shell. It switches to the reference through View → Use Custom Frontend…,
// re-fetches the document, its entry module and the /assets/ files the window loaded and compares
// their bytes with the reference listing, then confirms that the settings carry over, that the same
// shell keeps its state, that a reload keeps and renders the requested routes, and that a
// terminal in the paired server's project runs on that server. Finally it restores the bundled
// frontend from the View menu. For a Kiroshi build it also checks, in the custom frontend, the
// window title, the empty extension registry, retention of the on-demand assets, the sidebar's
// unofficial label and the unofficial-build notice in Settings. It writes results.json and screenshots to the evidence
// directory, starts failed, and exits 0 only when every step passes. With --desktop-input from a
// different release it verifies that same build stays blocked on load and reload, then restores
// the installed Desktop’s bundled frontend with the button on the recovery page.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { checkDownloadRecord, loadReleaseInput } from "../release-input.mjs";
import { upstreamCiRecord } from "../upstream-build.mjs";

const { values: options } = parseArgs({
  options: {
    input: { type: "string" },
    build: { type: "string" },
    "desktop-record": { type: "string" },
    "desktop-input": { type: "string" },
    image: { type: "string" },
    container: { type: "string" },
    cdp: { type: "string" },
    evidence: { type: "string" },
    playwright: { type: "string" },
    "thread-panels": { type: "string" },
    platform: { type: "string", default: "linux-x64" },
    "reference-path": { type: "string", default: "/reference/dist" },
  },
});
for (const name of ["input", "build", "desktop-record", "image", "container", "cdp", "evidence"]) {
  if (!options[name]) {
    process.stderr.write(`live-check needs --${name}. See the usage at the top of this file.\n`);
    process.exit(2);
  }
}
const panelMode = options["thread-panels"];
if (panelMode !== undefined && !["empty", "synthetic", "combined"].includes(panelMode)) {
  process.stderr.write("Choose --thread-panels empty, synthetic or combined.\n");
  process.exit(2);
}
const panelChecks = panelMode ? await import("./thread-panels.mjs") : null;
let bundledPanelProof;
const kiroshiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const buildDir = resolve(options.build);
const distDir = join(buildDir, "source", "apps", "web", "dist");
const { chromium } = await import(join(options.playwright ?? join(buildDir, "source", "apps", "web", "node_modules", "playwright"), "index.mjs"));
const input = loadReleaseInput(resolve(options.input));
const desktopInput = options["desktop-input"] ? loadReleaseInput(resolve(options["desktop-input"])) : input;
const mismatch = desktopInput.version !== input.version;
const listingText = readFileSync(join(buildDir, "dist.sha256"), "utf8");
const listing = new Map(listingText.split("\n").filter(Boolean).map((line) => [`/${line.slice(66)}`, line.slice(0, 64)]));

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const results = { result: "failed", startedAt: new Date().toISOString(), provenance: null, steps: [] };
const save = () => writeFileSync(join(options.evidence, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
save();

const run = (command, args, extra = {}) => execFileSync(command, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...extra }).trim();
// Git without the caller's GIT_* variables, so the revision is read from this checkout.
const git = (...args) => run("git", ["-C", kiroshiRoot, ...args], { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))) });
const inContainer = (script, extra = {}) => run("docker", ["exec", "-i", options.container, "bash", "-c", `export DISPLAY=:99; ${script}`], extra);
const screenshot = (name) => {
  inContainer(`import -window root /evidence/${name}.png`);
  return `${name}.png`;
};
// The window is found by its class, because the custom frontend can title it.
const xdo = (args) => inContainer(`W=$(xdotool search --onlyvisible --classname "com.t3tools.t3code" | head -1); xdotool windowactivate --sync $W >/dev/null 2>&1; xdotool windowfocus --sync $W; ${args}`);
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

let browser;
let page;
async function connect() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      browser = await chromium.connectOverCDP(options.cdp);
      page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith("t3code://app"));
      if (page) return;
    } catch {}
    await sleep(1000);
  }
  throw new Error(`No T3 Code window at ${options.cdp}`);
}

let switched = false;
let stop = false;
async function step(name, body, { needsReference = false } = {}) {
  process.stderr.write(`==> ${name}\n`);
  if (stop || (needsReference && !switched)) {
    results.steps.push({ step: name, result: "skipped", observed: stop ? "An earlier step that later steps depend on failed" : "The window never switched to the reference" });
    save();
    return false;
  }
  try {
    const observed = await body();
    results.steps.push({ step: name, result: "passed", observed });
    save();
    return true;
  } catch (error) {
    let shot;
    try {
      shot = screenshot(`failed-${results.steps.length}`);
    } catch {}
    results.steps.push({ step: name, result: "failed", observed: error.message, screenshot: shot });
    save();
    return false;
  }
}

const state = () =>
  page.evaluate(() => ({
    href: location.href,
    hash: location.hash,
    customFrontend: window.desktopBridge?.isCustomFrontend?.() ?? null,
    entryScript: document.querySelector('script[type="module"][src]')?.getAttribute("src") ?? null,
    colorScheme: document.documentElement.classList.contains("dark") ? "dark" : "light",
    themeId: document.documentElement.dataset.themeId ?? null,
  }));
const text = () => page.evaluate(() => document.body.innerText);

async function waitFor(predicate, message, timeout = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      if (await predicate()) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(message);
}

// Fetches again, inside the window, the document, its entry module and every /assets/ path the
// window's resource timing lists, and compares the bytes served now with the reference build's
// listing. Other paths the window loaded, such as icons at the root, are not compared here; the
// provenance step checks the whole mounted folder against the listing.
async function servedFiles() {
  const served = await page.evaluate(async () => {
    const digest = async (path) => {
      const bytes = await (await fetch(path, { cache: "no-store" })).arrayBuffer();
      return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    const paths = new Set(["/index.html"]);
    const entry = document.querySelector('script[type="module"][src]')?.getAttribute("src");
    if (entry) paths.add(entry);
    for (const resource of performance.getEntriesByType("resource")) {
      const url = new URL(resource.name);
      if (url.origin === location.origin && url.pathname.startsWith("/assets/")) paths.add(url.pathname);
    }
    return Promise.all([...paths].map(async (path) => [path, await digest(path)]));
  });
  const mismatched = served.filter(([path, digest]) => listing.get(path) !== digest).map(([path]) => path);
  return { checked: served.length, mismatched, entryScript: served.find(([path]) => path !== "/index.html")?.[0] ?? null };
}

async function expectReference() {
  const current = await state();
  expect(current.customFrontend === true, "Desktop does not report a custom frontend");
  const files = await servedFiles();
  expect(files.checked > 1 && files.mismatched.length === 0, `The window served ${files.mismatched.length} of ${files.checked} files that differ from the reference build: ${files.mismatched.slice(0, 5).join(", ")}`);
  return { ...current, filesMatchingReference: files.checked };
}

// Opens View in the Desktop application menu and clicks the item at the given row.
// Rows: 0 Reload, 1 Force Reload, 2 Toggle Developer Tools, 3 Use Custom Frontend…, then the
// saved source (disabled) and Restore Bundled Frontend when a custom frontend is saved.
async function viewMenu(row, shot) {
  xdo("xdotool key alt");
  await sleep(800);
  inContainer("xdotool mousemove 36 127 click 1");
  await sleep(800);
  const evidence = shot ? screenshot(shot) : undefined;
  inContainer(`xdotool mousemove 229 ${127 + row * 29} click 1`);
  await sleep(1000);
  return evidence;
}

async function go(hash, ready, message) {
  await page.evaluate((target) => {
    location.hash = target;
  }, hash);
  await waitFor(ready, message);
}

async function switches() {
  await go("#/settings/general", async () => (await page.locator('[role=switch][aria-label="Confirm thread archiving"]').count()) > 0, "General settings did not render");
  return page.evaluate(() =>
    Object.fromEntries(["In-app notifications", "Confirm thread archiving"].map((label) => [label, document.querySelector(`[role=switch][aria-label="${label}"]`)?.getAttribute("aria-checked")])),
  );
}

async function environments() {
  const summary = /\d+ machines?, [^\n]+/;
  await go("#/settings/connections", async () => summary.test(await text()), "Settings → Environments did not render");
  await sleep(1500);
  const body = await text();
  const start = body.indexOf("Environments\nMap");
  const end = body.search(summary);
  return body.slice(start, end + body.slice(end).match(summary)[0].length).trim();
}

async function projectList() {
  await go("#/settings/projects", async () => (await text()).includes("Your projects"), "Settings → Projects did not render");
  await sleep(1500);
  const body = await text();
  const start = body.indexOf("Your projects");
  return body.slice(start, body.indexOf("Default actions", start)).trim();
}

// Types a command into the open thread's terminal, opening the drawer if needed, and waits for
// the file the command writes in the container.
async function runInTerminal(command, file) {
  if ((await page.locator('textarea[aria-label="Terminal input"]').count()) === 0) {
    await page.getByRole("button", { name: "Toggle terminal drawer" }).click();
  }
  const terminal = page.locator('textarea[aria-label="Terminal input"]').first();
  await terminal.waitFor({ timeout: 15000 });
  await terminal.focus();
  await sleep(1500);
  inContainer(`rm -f ${file}`);
  await page.keyboard.type(command, { delay: 15 });
  await page.keyboard.press("Enter");
  await waitFor(() => inContainer(`cat ${file} 2>/dev/null || true`).length > 0, `The terminal did not run: ${command}`, 20000);
  return inContainer(`cat ${file}`);
}

// Lists a process and its ancestors in the container, from the process up.
const ancestry = (pid) =>
  inContainer(`p=${Number(pid)}; while [ "$p" -gt 1 ]; do printf '%s %s\\n' "$p" "$(tr '\\0' ' ' < /proc/$p/cmdline)"; p=$(awk '{print $4}' /proc/$p/stat); done`).split("\n");

// Whether any element with this text is visible; the app keeps hidden copies of some views.
async function visibleText(value, exact = true) {
  const matches = page.getByText(value, { exact });
  for (let index = 0; index < (await matches.count()); index += 1) if (await matches.nth(index).isVisible()) return true;
  return false;
}

const rendered = {
  "#/settings/appearance": async () => (await visibleText("Color scheme")) && (await visibleText("Ocean")),
  thread: async () => (await visibleText("What should we build", false)) && /What should we build[^\n]*\nsynthetic-notes/.test(await text()),
};

// Opens the exact route, waits until it renders, reloads with Ctrl+R and checks that the same
// route renders again from the currently loaded frontend.
async function reloadKeepsRoute(route, isRendered, shot, { customFrontend = true } = {}) {
  await go(route, async () => (await state()).hash === route && (await isRendered()), `${route} did not open and render`);
  const before = await state();
  expect(before.hash === route, `The window moved from ${route} to ${before.hash} before the reload`);
  expect(before.customFrontend === customFrontend, "The wrong frontend was loaded before reload");
  const marker = await page.evaluate(() => {
    window.__liveCheckMarker = Math.random().toString(36).slice(2);
    return window.__liveCheckMarker;
  });
  xdo("xdotool key ctrl+r");
  await waitFor(async () => (await page.evaluate(() => window.__liveCheckMarker ?? null)) !== marker, "Ctrl+R did not reload the document", 20000);
  await page.waitForLoadState("load");
  await waitFor(isRendered, `${route} did not render after the reload`, 30000);
  const after = await state();
  expect(after.hash === route, `The reload moved the window from ${route} to ${after.hash}`);
  expect(after.customFrontend === customFrontend, "Reload did not keep the selected frontend");
  return {
    route, before: before.href, after: after.href, rendered: true,
    reference: customFrontend ? await expectReference() : null,
    screenshot: screenshot(shot),
  };
}

// Ties the run to its inputs before Desktop is touched.
function provenance() {
  const revision = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain", "--untracked-files=no");
  expect(dirty === "", `The Kiroshi checkout has uncommitted changes:\n${dirty}`);
  const inputSha256 = sha256(readFileSync(options.input));
  const report = JSON.parse(readFileSync(join(buildDir, "report.json"), "utf8"));
  expect(report.result === "passed", `The build report's result is ${report.result}`);
  expect(report.kind === "stock-reference" || report.kind === "kiroshi-build", `The build report is a ${report.kind}, not a stock reference or Kiroshi build`);
  expect(report.kiroshi?.revision === revision && report.kiroshi?.dirty === false, `The build ran at ${report.kiroshi?.revision}${report.kiroshi?.dirty ? " with changes" : ""}, not at ${revision}`);
  expect(report.inputSha256 === inputSha256, "The build used a different release input");
  expect(report.output?.sha256 === sha256(listingText), "dist.sha256 differs from the listing the build report records");
  // A stock reference must reproduce the recorded reference; a Kiroshi build is checked against
  // its own report and dist.sha256 instead.
  if (report.kind === "stock-reference") expect(report.output?.canonicalSha256 === input.reference.canonicalSha256 && report.output?.files === input.reference.files, "The build output differs from the reference the release input records");
  expect(listing.size === report.output.files, "dist.sha256 does not list every output file");

  const record = JSON.parse(readFileSync(options["desktop-record"], "utf8"));
  expect(!mismatch || report.kind === "kiroshi-build", "The mismatch path requires a Kiroshi build");
  const verified = checkDownloadRecord(record, { input: desktopInput, revision, platform: options.platform });

  const image = JSON.parse(run("docker", ["image", "inspect", options.image]))[0];
  const labels = image.Config.Labels ?? {};
  expect(labels["dev.kiroshi.release.version"] === desktopInput.version, `The image is labelled for ${labels["dev.kiroshi.release.version"]}`);
  for (const kind of ["desktop", "server"]) {
    expect(labels[`dev.kiroshi.${kind}.asset`] === verified[kind].name && labels[`dev.kiroshi.${kind}.sha256`] === verified[kind].local.sha256, `The image did not install the verified ${kind} download`);
  }
  const container = JSON.parse(run("docker", ["container", "inspect", options.container]))[0];
  expect(container.Image === image.Id, `The container runs ${container.Image}, not ${image.Id}`);
  const mount = container.Mounts.find((entry) => entry.Destination === options["reference-path"]);
  expect(mount && realpathSync(mount.Source) === realpathSync(distDir) && mount.RW === false, `${options["reference-path"]} is not the build folder mounted read-only`);
  inContainer(`cd ${options["reference-path"]} && sha256sum --check --strict --quiet`, { input: listingText });
  const mountedFiles = Number(inContainer(`find ${options["reference-path"]} -type f | wc -l`));
  expect(mountedFiles === listing.size, `The mounted folder holds ${mountedFiles} files, the build ${listing.size}`);

  const environment = (port) => JSON.parse(inContainer(`curl -s -m 10 http://127.0.0.1:${port}/.well-known/t3/environment`));
  const marker = "~/.t3/userdata/desktop-last-started-version";
  const markerExists = inContainer(`if [ -e ${marker} ]; then printf present; fi`) === "present";
  // Desktop v0.1.16 records the version it last started in this file; later releases dropped it.
  const writesMarker = inContainer("grep -a -c desktop-last-started-version /opt/t3code-desktop/resources/app.asar || true") !== "0";
  const versions = {
    desktopApp: null,
    desktopBridge: null,
    desktopStarted: markerExists ? inContainer(`cat ${marker}`) : null,
    bundledServer: environment(3773).serverVersion,
    pairedServer: environment(3790).serverVersion,
    pairedServerBinary: inContainer("/opt/t3-server/t3 --version"),
  };
  return { revision, inputSha256, report, record, verified, image, container, versions, writesMarker };
}

await connect();
// The application menu opens at the window's top-left corner; place the window there.
xdo("xdotool windowmove $W 0 0 windowsize $W 1440 900");
await sleep(1000);
const shellMark = randomBytes(6).toString("hex");
let threadRoute;

await step("tie the run to its revision, build, downloads, image and runtime", async () => {
  const facts = provenance();
  facts.versions.desktopApp = (await page.evaluate(() => navigator.userAgent)).match(/ T3Code[A-Za-z]*\/(\S+) /)?.[1] ?? null;
  facts.versions.desktopBridge = await page.evaluate(async () => (await window.desktopBridge.getUpdateState()).currentVersion);
  for (const [name, version] of Object.entries(facts.versions)) {
    if (name === "desktopStarted") {
      if (!facts.writesMarker) {
        expect(version === null, `This Desktop release does not write desktop-last-started-version, but the fresh profile holds ${version}`);
        continue;
      }
      if (mismatch && version === null) continue;
      expect(version !== null, "Missing desktop-last-started-version in matching Desktop");
      expect(version !== "", "Empty desktop-last-started-version");
      expect(version === desktopInput.version, `desktopStarted reports ${version}, not ${desktopInput.version}`);
      continue;
    }
    expect(version === desktopInput.version || version === `t3 v${desktopInput.version}`, `${name} reports ${version}, not ${desktopInput.version}`);
  }
  results.provenance = {
    kiroshiRevision: facts.revision,
    releaseInput: { file: options.input, sha256: facts.inputSha256, tag: input.tag, commit: input.commit },
    desktopInput: { tag: desktopInput.tag, commit: desktopInput.commit, version: desktopInput.version },
    build: {
      kind: facts.report.kind,
      kiroshiRevision: facts.report.kiroshi.revision,
      startedAt: facts.report.startedAt,
      upstreamCommit: facts.report.upstream.commit,
      files: facts.report.output.files,
      listingSha256: facts.report.output.sha256,
      canonicalSha256: facts.report.output.canonicalSha256,
      checks: facts.report.checks.map((check) => `${check.name} ${check.result}`),
      upstreamCi: upstreamCiRecord(facts.report.upstreamCi),
    },
    downloads: {
      verifiedAt: facts.record.verifiedAt,
      kiroshiRevision: facts.record.kiroshi.revision,
      assets: Object.values(facts.verified).map((asset) => ({ kind: asset.kind, name: asset.name, size: asset.local.size, sha256: asset.local.sha256, published: asset.published, links: asset.links })),
    },
    image: { id: facts.image.Id, created: facts.image.Created, labels: facts.image.Config.Labels },
    container: { name: options.container, image: facts.container.Image, referenceMount: { destination: options["reference-path"], readOnly: true, filesVerified: listing.size } },
    runtimeVersions: facts.versions,
    desktopStartedMarker: facts.writesMarker ? "written by this Desktop release" : "not written by this Desktop release",
  };
  return results.provenance;
});
if (results.steps.at(-1).result !== "passed") stop = true;

let bundledDocument;
await step("bundled frontend starts", async () => {
  await waitFor(async () => (await state()).hash === "#/welcome", "Desktop did not open the welcome route");
  const current = await state();
  expect(current.customFrontend === false, "Desktop reports a custom frontend at first start");
  const files = await servedFiles();
  expect(files.mismatched.length > 0, "The bundled frontend serves the reference's files; the check could not tell them apart");
  if (mismatch) bundledDocument = await documentDigest();
  return { ...current, ...(mismatch ? { documentSha256: bundledDocument } : {}), screenshot: screenshot("01-bundled-welcome") };
});

async function switchToReference() {
  const menu = await viewMenu(3, "06-view-menu");
  await waitFor(() => inContainer('xdotool search --onlyvisible --name "Custom frontend" || true').length > 0, "The custom frontend picker did not open", 10000);
  const picker = screenshot("07-picker");
  inContainer(`xdotool type --delay 20 "${options["reference-path"]}"`);
  const typed = screenshot("08-picker-filled");
  inContainer("xdotool key Return");
  await waitFor(async () => (await state()).customFrontend === true, "Desktop did not switch to the custom frontend");
  await page.waitForLoadState("load");
  await sleep(4000);
  const reference = await expectReference();
  const savedSource = inContainer("cat ~/.t3/userdata/desktop-settings.json");
  expect(JSON.parse(savedSource).customFrontend?.directory === options["reference-path"], `Desktop did not save the reference folder: ${savedSource}`);
  switched = true;
  return { ...reference, savedSource, menu, picker, typed, screenshot: screenshot("09-reference-loaded") };
}

async function documentDigest() {
  return page.evaluate(async () => {
    const response = await fetch("/index.html", { cache: "no-store" });
    if (!response.ok) throw new Error(`index.html returned ${response.status}`);
    const bytes = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  });
}

async function expectMismatch(shot) {
  const manifest = JSON.parse(readFileSync(join(distDir, ".vite", "manifest.json"), "utf8"));
  const modules = ["src/bootstrap.ts", "src/main.tsx"].map((entry) => {
    expect(manifest[entry]?.file, `The build does not list ${entry}`);
    return `/${manifest[entry].file}`;
  });
  const recovery = page.locator("#boot-error[data-kiroshi-desktop-recovery]");
  await recovery.getByRole("heading", { name: "Kiroshi failed to start" }).waitFor();
  const buildVersion = await recovery.locator("[data-build-version]").innerText();
  const installedVersion = await recovery.locator("[data-desktop-version]").innerText();
  expect(buildVersion === input.version && installedVersion === desktopInput.version, `Recovery shows build ${buildVersion} and Desktop ${installedVersion}`);
  const reason = await recovery.locator("[data-reason]").innerText();
  expect(reason === "This Kiroshi build needs the Desktop release shown below. Restore the bundled frontend to continue.", `Recovery gives the reason "${reason}"`);
  expect(await recovery.getByText("Kiroshi is an unofficial build", { exact: false }).isVisible(), "The unofficial-build notice is missing");
  const stage = await page.evaluate(() => window.desktopBridge.getAppBranding()?.stageLabel ?? null);
  const title = await page.title();
  const windowTitle = xdo("xdotool getwindowname $W");
  const expectedTitle = stage && stage.trim().toLowerCase() !== "latest" ? `Kiroshi (${stage})` : "Kiroshi";
  expect(title === expectedTitle && windowTitle === expectedTitle, `Recovery title is "${title}" and window title is "${windowTitle}", expected "${expectedTitle}"`);
  const execution = await page.evaluate((modules) => ({
    timeOrigin: performance.timeOrigin,
    stockModulesLoaded: performance.getEntriesByType("resource").map(({ name }) => new URL(name).pathname).filter((path) => modules.includes(path)),
    extensionRuntimePresent: typeof window.__KIROSHI__ !== "undefined",
    stockAppRendered: Boolean(document.querySelector('[aria-label="Projects"], a[aria-label="Kiroshi home"]')),
  }), modules);
  expect(execution.stockModulesLoaded.length === 0 && !execution.extensionRuntimePresent && !execution.stockAppRendered, "Stock or the extension runtime started in mismatched Desktop");
  return { buildVersion, installedVersion, reason, title, windowTitle, ...execution, reference: await expectReference(), screenshot: screenshot(shot) };
}

function finish() {
  results.finishedAt = new Date().toISOString();
  results.result = results.steps.length > 0 && results.steps.every((item) => item.result === "passed") ? "passed" : "failed";
  save();
  process.stdout.write(`${results.result}: ${results.steps.filter((item) => item.result === "passed").length}/${results.steps.length} steps\n`);
  process.exit(results.result === "passed" ? 0 : 1);
}

if (mismatch) {
  if (results.steps.at(-1).result !== "passed") stop = true;
  await step("switch to the Kiroshi folder through View → Use Custom Frontend…", switchToReference);
  let mismatchOnLoad;
  await step("show both releases and start neither stock nor extensions", async () => {
    mismatchOnLoad = await expectMismatch("version-mismatch");
    return mismatchOnLoad;
  }, { needsReference: true });
  if (results.steps.at(-1).result !== "passed") stop = true;
  await step("apply the release check on document reload", async () => {
    await page.reload();
    const reloaded = await expectMismatch("version-mismatch-reloaded");
    expect(reloaded.timeOrigin !== mismatchOnLoad.timeOrigin, "Reload did not create a new document");
    return reloaded;
  }, { needsReference: true });
  await step("restore the bundled frontend using the recovery page", async () => {
    await page.getByRole("button", { name: "Restore Bundled Frontend" }).click();
    await waitFor(async () => (await state()).customFrontend === false, "Desktop still reports a custom frontend");
    await waitFor(async () => (await state()).hash === "#/welcome" && await visibleText("Skip for now"), "The bundled welcome page did not render");
    const settings = () => JSON.parse(inContainer("cat ~/.t3/userdata/desktop-settings.json"));
    await waitFor(() => settings().customFrontend === undefined, "Desktop still saves a custom frontend");
    const restoredDocument = await documentDigest();
    expect(restoredDocument === bundledDocument, "The restored index.html differs from the bundled index.html before selection");
    return { ...await state(), documentSha256: restoredDocument, savedCustomSource: false, screenshot: screenshot("version-mismatch-bundled-restored") };
  }, { needsReference: true });
  finish();
}

await step("add a synthetic project in the bundled frontend", async () => {
  panelChecks?.preparePanelProject(inContainer);
  await page.getByText("Skip for now").click();
  await page.getByRole("button", { name: "Start without an agent" }).click();
  await page.getByRole("button", { name: "Add project" }).first().click();
  await page.getByText("Local folder", { exact: true }).click();
  const field = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
  await field.fill("~/projects/synthetic-notes/");
  await sleep(800);
  await field.press("Enter");
  await waitFor(async () => (await text()).includes("synthetic-notes"), "The project did not appear");
  return { href: (await state()).href, screenshot: screenshot("02-bundled-project") };
});

await step("save settings in the bundled frontend", async () => {
  await go("#/settings/appearance", async () => (await text()).includes("Color scheme"), "Appearance settings did not render");
  await page.getByText("Dark", { exact: true }).first().click();
  await page.getByText("Ocean", { exact: true }).first().click();
  await switches();
  for (const label of ["In-app notifications", "Confirm thread archiving"]) {
    await page.locator(`[role=switch][aria-label="${label}"]`).click();
  }
  await sleep(1000);
  const saved = await switches();
  const current = await state();
  expect(current.colorScheme === "dark" && current.themeId === "ocean", `Appearance is ${current.colorScheme}/${current.themeId}`);
  expect(saved["In-app notifications"] === "true" && saved["Confirm thread archiving"] === "true", `Switches are ${JSON.stringify(saved)}`);
  return { appearance: `${current.colorScheme}/${current.themeId}`, switches: saved, screenshot: screenshot("03-bundled-settings") };
});

await step("pair a second v0.1.16 server in the bundled frontend", async () => {
  const pairingUrl = inContainer("grep -o 'Pairing URL: [^ ]*' /tmp/remote-server.log | tail -1 | cut -d' ' -f3");
  expect(pairingUrl.startsWith("http://127.0.0.1:3790/pair#token="), "The second server printed no pairing URL");
  await environments();
  await page.getByText("Add environment", { exact: true }).first().click();
  await page.getByPlaceholder("backend.example.com").fill(pairingUrl);
  await sleep(800);
  await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
  await waitFor(async () => (await text()).includes("synthetic-remote"), "The second server did not appear among the environments", 20000).catch(async (error) => {
    throw new Error(`${error.message}: ${(await text()).match(/Could not[^\n]*/)?.[0] ?? "no error shown"}`);
  });
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(2000);
  const listed = await environments();
  const shot = screenshot("04-bundled-environments");
  const projects = await projectList();
  expect(listed.includes("synthetic-remote"), "The second server is missing from the environments");
  expect(projects.includes("remote-sandbox") && projects.includes("synthetic-notes"), `Projects are ${projects}`);
  return { environments: listed, projects, screenshot: shot };
});

await step("set state in a bundled terminal shell", async () => {
  await go("#/", async () => /^#\/draft\/[0-9a-f-]{36}$/.test((await state()).hash) && (await text()).includes("What should we build in"), "The project did not open a thread");
  threadRoute = (await state()).hash;
  const output = await runInTerminal(`export KIROSHI_SHELL_MARK=${shellMark}; echo "$KIROSHI_SHELL_MARK $$ $(pwd)" > /tmp/bundled-shell.txt`, "/tmp/bundled-shell.txt");
  const [mark, pid, cwd] = output.split(" ");
  expect(mark === shellMark && /^\d+$/.test(pid) && cwd === "/home/t3/projects/synthetic-notes", `Unexpected shell output: ${output}`);
  return { route: threadRoute, shell: { mark, pid: Number(pid), cwd, ancestry: ancestry(pid) }, screenshot: screenshot("05-bundled-terminal") };
});
if (results.steps.at(-1).result !== "passed") stop = true;

function threadPanelContext(name) {
  return {
    page, go, xdo, expect, waitFor, inContainer, screenshot, name,
    route: threadRoute,
    isRendered: rendered.thread,
    reload: (route, rendered, shot) => reloadKeepsRoute(route, rendered, shot, { customFrontend: name !== "panels-bundled" }),
  };
}

if (panelChecks) {
  await step("stock right panel keyboard, resize, restore and focus", async () => {
    bundledPanelProof = await panelChecks.capturePanelParity(threadPanelContext("panels-bundled"));
    return bundledPanelProof;
  });
}

await step("switch to the reference through View → Use Custom Frontend…", switchToReference);

await step("saved settings carry over to the reference", async () => {
  const saved = await switches();
  const current = await state();
  expect(current.colorScheme === "dark" && current.themeId === "ocean", `Appearance is ${current.colorScheme}/${current.themeId}`);
  expect(saved["In-app notifications"] === "true" && saved["Confirm thread archiving"] === "true", `Switches are ${JSON.stringify(saved)}`);
  return { appearance: `${current.colorScheme}/${current.themeId}`, switches: saved, screenshot: screenshot("10-reference-settings") };
}, { needsReference: true });

await step("the same terminal shell continues in the reference", async () => {
  await go(threadRoute, async () => (await state()).hash === threadRoute && (await rendered.thread()), `${threadRoute} did not open and render`);
  const bundled = inContainer("cat /tmp/bundled-shell.txt");
  const output = await runInTerminal('echo "${KIROSHI_SHELL_MARK:-unset} $$ $(pwd)" > /tmp/reference-shell.txt', "/tmp/reference-shell.txt");
  expect(output === bundled, `The reference shell reports "${output}", the bundled shell "${bundled}"; it is not the same shell`);
  const [mark, pid, cwd] = output.split(" ");
  return { route: threadRoute, bundledShell: bundled, referenceShell: output, sameShell: { mark, pid: Number(pid), cwd }, screenshot: screenshot("11-reference-shell") };
}, { needsReference: true });

await step("reload keeps and renders the settings route in the reference", () => reloadKeepsRoute("#/settings/appearance", rendered["#/settings/appearance"], "12-reference-reload-settings"), { needsReference: true });

await step("reload keeps and renders the thread route in the reference", () => reloadKeepsRoute(threadRoute, rendered.thread, "13-reference-reload-thread"), { needsReference: true });

if (results.provenance?.build.kind === "kiroshi-build") {
  await step("Kiroshi's title, empty extension registry, retention and notice in the custom frontend", async () => {
    await waitFor(async () => ["complete", "incomplete", "unavailable"].includes(await page.evaluate(() => window.__KIROSHI__?.retention().state)), "Retention of the on-demand assets did not finish", 180000);
    await go("#/settings/about", async () => (await text()).includes("unofficial build of the T3 Code web app"), "Settings did not show the unofficial-build notice");
    await sleep(1000);
    const kiroshi = await page.evaluate(() => ({
      title: document.title,
      contractVersion: window.__KIROSHI__.contractVersion,
      contributions: window.__KIROSHI__.contributions(),
      retention: window.__KIROSHI__.retention(),
      sidebarHome: document.querySelector('a[aria-label="Kiroshi home"]')?.innerText ?? null,
      sidebarDescription: document.querySelector('a[aria-label="Kiroshi home"]')?.getAttribute("title") ?? null,
      sidebarUnofficial: Boolean(document.querySelector("[data-kiroshi-unofficial]")?.getClientRects().length),
      notice: document.getElementById("kiroshi-notice")?.innerText ?? null,
    }));
    const windowTitle = xdo("xdotool getwindowname $W");
    const points = Object.entries(kiroshi.contributions);
    expect(kiroshi.title.startsWith("Kiroshi") && windowTitle.startsWith("Kiroshi"), `The window is titled "${windowTitle}" and the document "${kiroshi.title}"`);
    expect(points.length === 5 && points.every(([, count]) => count === 0), `The extension registry is not empty: ${JSON.stringify(kiroshi.contributions)}`);
    const { retention } = kiroshi;
    expect(retention.state === "complete" && retention.js.retained === retention.js.total && retention.css.retained === retention.css.total, `Retention is ${retention.state}: ${retention.js.retained}/${retention.js.total} scripts, ${retention.css.retained}/${retention.css.total} stylesheets, failed ${[...retention.js.failed, ...retention.css.failed].join(", ") || "none"}`);
    expect(kiroshi.sidebarHome?.includes("Kiroshi") && kiroshi.sidebarUnofficial, `The sidebar's home link reads ${JSON.stringify(kiroshi.sidebarHome)}`);
    expect(kiroshi.sidebarDescription?.includes("unofficial build of the T3 Code web app"), `The sidebar's home link is described as ${JSON.stringify(kiroshi.sidebarDescription)}`);
    return { ...kiroshi, windowTitle, reference: await expectReference(), screenshot: screenshot("kiroshi-notice") };
  }, { needsReference: true });
}

await step("the paired server answers in the reference", async () => {
  const listed = await environments();
  expect(listed.includes("synthetic-remote"), "The second server is missing from the environments");
  const map = screenshot("14-reference-environments");
  await go("#/", async () => visibleText("What should we build", false), "No thread opened");
  await page.locator('[aria-label="Projects"]').first().click();
  await page.getByText("remote-sandbox", { exact: true }).last().click();
  await page.locator('[aria-label="New thread"]').first().click();
  await waitFor(async () => (await text()).includes("What should we build in\nremote-sandbox"), "No thread opened in the second server's project");
  // v0.1.16 names the machine and workspace in one control; the nightly gives each its own, and
  // a locked machine row is not a button.
  const context = await page.evaluate(() => [...document.querySelectorAll("[aria-label^='Run context:']")].map((control) => control.getAttribute("aria-label")));
  expect(context.some((label) => label.includes("synthetic-remote")), `The thread runs in ${context.join(", ")}`);
  const output = await runInTerminal('echo "remote-terminal $$ $(pwd)" > /tmp/remote-terminal.txt', "/tmp/remote-terminal.txt");
  const [, pid, cwd] = output.split(" ");
  const chain = ancestry(pid);
  const server = chain.find((line) => line.includes("t3 serve --port 3790") && line.includes("--base-dir /home/t3/remote-env"));
  expect(cwd === "/home/t3/projects/remote-sandbox" && server, `The terminal did not run on the paired server: ${output}\n${chain.join("\n")}`);
  return { route: (await state()).hash, runContext: context, output, shellAncestry: chain, mapScreenshot: map, reference: await expectReference(), screenshot: screenshot("15-reference-paired-terminal") };
}, { needsReference: true });

if (panelChecks) {
  await step("thread-details-widget/empty and right-panel-tab/empty", async () => {
    expect(bundledPanelProof, "The bundled panel baseline did not pass");
    return panelChecks.checkEmptyPanels(threadPanelContext("panels-empty"), bundledPanelProof, panelMode);
  }, { needsReference: true });
  if (panelMode !== "empty") {
    let syntheticPanels;
    await step("thread-details-widget/synthetic and right-panel-tab/synthetic", async () => {
      syntheticPanels = await panelChecks.checkSyntheticPanels(threadPanelContext("panels-synthetic"));
      return syntheticPanels;
    }, { needsReference: true });
    if (panelMode === "combined") {
      await step("sidebar and thread panel fixtures unload independently", async () => {
        expect(syntheticPanels, "The synthetic panel checks did not pass");
        return panelChecks.checkCombinedPanels(threadPanelContext("panels-combined"), syntheticPanels.serverThreads[0]);
      }, { needsReference: true });
    }
  }
}

await step("restore the bundled frontend from the View menu", async () => {
  const menu = await viewMenu(5, "16-view-menu-restore");
  await waitFor(async () => (await state()).customFrontend === false, "Desktop did not restore the bundled frontend");
  await page.waitForLoadState("load");
  await sleep(4000);
  const current = await state();
  const files = await servedFiles();
  expect(files.mismatched.length > 0, "The bundled frontend still serves the reference's files");
  const saved = await switches();
  expect(current.colorScheme === "dark" && current.themeId === "ocean", `Appearance is ${current.colorScheme}/${current.themeId}`);
  expect(saved["In-app notifications"] === "true" && saved["Confirm thread archiving"] === "true", `Switches are ${JSON.stringify(saved)}`);
  const savedSource = inContainer("cat ~/.t3/userdata/desktop-settings.json");
  expect(JSON.parse(savedSource).customFrontend === undefined, `Desktop still saves a custom frontend: ${savedSource}`);
  return { ...current, switches: saved, savedSource, menu, screenshot: screenshot("17-bundled-restored") };
}, { needsReference: true });

finish();
