#!/usr/bin/env node
// The capture-sounds trial: SnapShots' two capture sounds are among the files a Kiroshi build
// fetches only at use, and SnapShots need a Wayland session, which the signed Desktop check's X11
// desktop is not. This trial runs unmodified Desktop in a disposable headless Wayland desktop with
// a screen-capture portal scoped to that session, and nothing from the host's display, capture or
// permissions. It checks that the bundled frontend reaches the sounds, then plays each sound for
// the first time in a Kiroshi document from the signing service while the service is stopped, and
// again after the service returns and Desktop reloads the window. See README.md in this folder.
//
//   node scripts/signed-check/wayland-capture.mjs --input release-inputs/v0.1.16.json \
//     --kiroshi <kiroshi build dir> --image <wayland image> --out <evidence dir> \
//     [--prefix <name>] [--cdp-port <port>]
//
// Each part ends passed, failed, blocked or pending-decision, as in the signed check, and the run
// exits 0 only when every part passed.
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadReleaseInput } from "../release-input.mjs";
import { Desktop } from "./desktop.mjs";
import { Environment, expect, now, run, ServiceHost, sleep, waitFor } from "./lib.mjs";
import { summarize } from "./summary.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const kiroshiRoot = resolve(here, "..", "..");
const { values: options } = parseArgs({
  options: {
    input: { type: "string" },
    kiroshi: { type: "string" },
    image: { type: "string" },
    out: { type: "string" },
    prefix: { type: "string" },
    "cdp-port": { type: "string", default: "19621" },
    node: { type: "string", default: dirname(dirname(process.execPath)) },
    "service-image": { type: "string", default: "node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5" },
    keep: { type: "boolean" },
  },
});
for (const name of ["input", "kiroshi", "image", "out"]) {
  if (!options[name]) {
    process.stderr.write(`wayland-capture needs --${name}. See the usage at the top of this file.\n`);
    process.exit(2);
  }
}

const SWITCHES = ["--ozone-platform=wayland"];
const LOOP_ORIGIN = "http://127.0.0.1:3780";
const SOUNDS = [
  ["Play Whoosh", /snap-shot-whoosh-[\w-]{8}\.mp3$/u],
  ["Play Click", /snap-shot-click-[\w-]{8}\.mp3$/u],
];

/** The signed check's environment, with screenshots and screen regions from the Wayland output. */
class WaylandEnvironment extends Environment {
  screenshot(name) {
    const png = execFileSync("docker", ["exec", this.names.desktop, "bash", "-c", ". /tmp/session.env; grim -t png -"], { maxBuffer: 64 * 1024 * 1024 });
    writeFileSync(join(this.evidence, "shots", `${name}.png`), png);
    return `shots/${name}.png`;
  }

  region(x, y, width, height) {
    const ppm = execFileSync("docker", ["exec", this.names.desktop, "bash", "-c", `. /tmp/session.env; grim -t ppm -g "${x},${y} ${width}x${height}" -`], { maxBuffer: 64 * 1024 * 1024 });
    // P6, width, height and maximum value, each followed by one whitespace byte, then RGB bytes.
    let offset = 0;
    for (let fields = 0; fields < 4; fields += 1) {
      while (/\s/u.test(String.fromCharCode(ppm[offset]))) offset += 1;
      while (!/\s/u.test(String.fromCharCode(ppm[offset]))) offset += 1;
    }
    return ppm.subarray(offset + 1);
  }
}

const out = resolve(options.out);
mkdirSync(join(out, "shots"), { recursive: true });
const work = join(out, "work");
mkdirSync(join(work, "state"), { recursive: true });
mkdirSync(join(work, "logs"), { recursive: true });
mkdirSync(join(work, "plugins"), { recursive: true });
const prefix = options.prefix ?? `kwc-${randomBytes(3).toString("hex")}`;
const environment = new WaylandEnvironment({ prefix, evidence: out });
const input = loadReleaseInput(resolve(options.input));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const results = { kind: "kiroshi-wayland-capture-trial", result: "failed", startedAt: now(), prefix, provenance: null, parts: [], loads: [], notes: [] };
const save = () => writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
save();

let desktop;
let loop;
let loopProcess;
let stopAll = false;

async function part(name, caseName, body, { required = false } = {}) {
  process.stderr.write(`==> ${name}\n`);
  const entry = { part: name, case: caseName, result: "failed", startedAt: now() };
  results.parts.push(entry);
  save();
  if (stopAll) {
    entry.result = "skipped";
    entry.observed = "an earlier part that later parts depend on failed";
    save();
    return entry;
  }
  try {
    entry.observed = (await body(entry)) ?? null;
    entry.result = entry.failures?.length ? "failed" : entry.blocked?.length ? "blocked" : entry.pending?.length ? "pending-decision" : "passed";
  } catch (error) {
    entry.error = String(error.stack ?? error.message).split("\n").slice(0, 4).join("\n");
    try {
      entry.screenshot = environment.screenshot(`failed-${name}`);
    } catch {}
  }
  entry.finishedAt = now();
  save();
  if (required && entry.result !== "passed") stopAll = true;
  return entry;
}
const check = (entry, condition, message) => {
  if (!condition) {
    (entry.failures ??= []).push(message);
    process.stderr.write(`   FAIL ${message}\n`);
  }
  return condition;
};
const pending = (entry, message) => {
  (entry.pending ??= []).push(message);
  process.stderr.write(`   PENDING ${message}\n`);
};

function provenance() {
  const git = (...args) => run("git", ["-C", kiroshiRoot, ...args], { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))) });
  const dirty = git("status", "--porcelain", "--untracked-files=no");
  expect(dirty === "", `The Kiroshi checkout has uncommitted changes:\n${dirty}`);
  const report = JSON.parse(readFileSync(join(options.kiroshi, "report.json"), "utf8"));
  const listing = readFileSync(join(options.kiroshi, "dist.sha256"), "utf8");
  expect(report.result === "passed" && report.kind === "kiroshi-build", "The Kiroshi build report did not pass");
  expect(report.inputSha256 === sha256(readFileSync(resolve(options.input))), "The Kiroshi build used another release input");
  expect(report.output?.sha256 === sha256(listing), "dist.sha256 differs from the build report");
  run("sha256sum", ["--check", "--strict", "--quiet"], { cwd: join(options.kiroshi, "source", "apps", "web", "dist"), input: listing });
  const image = JSON.parse(run("docker", ["image", "inspect", options.image]))[0];
  const labels = image.Config.Labels ?? {};
  expect(labels["dev.kiroshi.release.version"] === input.version, `The image is labelled for ${labels["dev.kiroshi.release.version"]}`);
  return {
    kiroshiRevision: git("rev-parse", "HEAD"),
    releaseInput: { file: options.input, tag: input.tag, commit: input.commit, version: input.version },
    build: { revision: report.kiroshi.revision, files: report.output.files, listingSha256: report.output.sha256, soundFiles: report.retention.atUse.filter((item) => /snap-shot-/u.test(item.file)).map((item) => item.file) },
    image: { name: options.image, id: image.Id, desktopSha256: labels["dev.kiroshi.desktop.sha256"], serverSha256: labels["dev.kiroshi.server.sha256"] },
    desktopSwitches: SWITCHES,
    serviceImage: options["service-image"],
  };
}

// A script on standard input, so its text, which names Desktop's path, is not in the shell's
// command line, where pgrep and pkill would match it.
const session = (script) => run("docker", ["exec", "-i", environment.names.desktop, "bash", "-s"], { input: `. /tmp/session.env\n${script}\n` });
const desktopProcesses = () => Number(session("pgrep -c -f /opt/t3code-desktop/ || true"));

/** Starts Desktop on the Wayland session, as desktop.sh does on X11, and attaches to its window. */
async function launch(label) {
  expect(desktopProcesses() === 0, "Desktop is already running");
  const since = Date.now();
  session(`cd /home/t3; T3CODE_DISABLE_AUTO_UPDATE=1 nohup /opt/t3code-desktop/AppRun --remote-debugging-port=9222 ${SWITCHES.join(" ")} >>/tmp/desktop.log 2>&1 &`);
  environment.log("desktop-launch", { detail: `${label}: ${SWITCHES.join(" ")}` });
  await desktop.connect(60_000);
  return since;
}

/** Ends Desktop with SIGTERM, as the session ending does; this session has no window controls to click. */
async function quit() {
  await desktop.disconnect();
  session("pkill -TERM -f /opt/t3code-desktop/ || true");
  await waitFor(() => desktopProcesses() === 0, "Desktop did not end", 30_000, 250);
  environment.log("desktop-quit", { detail: "SIGTERM" });
}

const settingsRegion = () => desktop.page.locator('[role="dialog"][aria-label="Settings"] [role="region"]:visible').first();

async function openSnapShots() {
  // From the root route, so the Settings view opens even when the window already shows its route.
  for (const hash of ["#/", "#/settings/snap-shot"]) {
    await desktop.page.evaluate((target) => {
      location.hash = target;
    }, hash);
    await sleep(1000);
  }
  await waitFor(async () => /SnapShots/u.test(await settingsRegion().innerText().catch(() => "")), "Settings → SnapShots did not open", 15_000);
}

/**
 * Opens the Snapshot sound menu and plays each sound, recording for each the requests for its file,
 * the media player's events and the PulseAudio streams while it played.
 */
async function playSounds(tag) {
  const page = desktop.page;
  const session = await page.context().newCDPSession(page);
  const players = [];
  session.on("Media.playerEventsAdded", (event) => players.push(...event.events.map((item) => ({ at: Date.now(), value: item.value }))));
  session.on("Media.playerErrorsRaised", (event) => players.push(...event.errors.map((item) => ({ at: Date.now(), error: `${item.errorType} ${item.code}` }))));
  await session.send("Media.enable");
  await openSnapShots();
  await settingsRegion().locator('[aria-label^="Snapshot sound"]').click({ timeout: 10_000 });
  await sleep(800);
  const played = [];
  for (const [name, file] of SOUNDS) {
    const since = Date.now();
    await page.getByRole("menuitem", { name, exact: true }).click({ timeout: 10_000 });
    let streams = 0;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await sleep(250);
      streams = Math.max(streams, Number(environment.desktopShell("pactl list short sink-inputs | wc -l")));
    }
    await sleep(1200);
    const requests = desktop.since(since).filter((event) => ["response", "failed-response", "failed-request"].includes(event.kind) && file.test(event.url ?? "")).map(({ kind, url, status, failure }) => ({ path: url.replace("t3code://app", ""), answered: kind === "response", status: status ?? null, failure: failure ?? null }));
    const events = players.filter((event) => event.at >= since);
    const play = events.some((event) => /"kPlay"/u.test(event.value ?? ""));
    const errors = events.filter((event) => event.error || /error/iu.test(event.value ?? "")).map((event) => event.error ?? event.value);
    played.push({ sound: name, requests, answered: requests.some((request) => request.answered), playEvent: play, pulseAudioStreams: streams, errors: errors.slice(0, 4) });
  }
  await page.keyboard.press("Escape").catch(() => {});
  await session.detach().catch(() => {});
  return { played, screenshot: environment.screenshot(tag) };
}

async function main() {
  await part("provenance", "setup", async () => {
    results.provenance = provenance();
    return results.provenance;
  }, { required: true });

  await part("setup", "a disposable headless Wayland desktop and a loopback signing service", async () => {
    const mounts = (pairs) => pairs.flatMap(([from, to, mode = "ro"]) => ["-v", `${from}:${to}:${mode}`]);
    run("docker", ["run", "-d", "--name", environment.names.desktop, "--shm-size=2g", "-p", `127.0.0.1:${options["cdp-port"]}:9223`, ...mounts([[join(here, "wayland", "start.sh"), "/harness/start.sh"], [options.node, "/opt/node"], [join(options.kiroshi, "source"), "/work/t3code"]]), options.image, "/harness/start.sh"]);
    await waitFor(() => environment.exec(environment.names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", "The Wayland container did not become ready", 60_000, 500);
    run("docker", ["run", "-d", "--name", environment.names.loop, "--network", `container:${environment.names.desktop}`, "--user", "1000:1000", ...mounts([[join(kiroshiRoot, "packages", "service"), "/service"], [join(options.kiroshi, "source", "apps", "web", "dist"), "/builds/kiroshi"], [join(work, "plugins"), "/plugins"], [join(work, "logs"), "/logs", "rw"], [join(work, "state"), "/state", "rw"]]), options["service-image"], "sleep", "infinity"]);
    loop = new ServiceHost(environment, { container: environment.names.loop, origin: LOOP_ORIGIN, listen: "127.0.0.1:3780", controlBase: 4100, label: "loop" });
    loopProcess = loop.start({ build: "/builds/kiroshi" });
    await loop.ready(loopProcess);
    const { chromium } = await import(join(options.kiroshi, "source", "apps", "web", "node_modules", "playwright", "index.mjs"));
    desktop = new Desktop(environment, { cdp: `http://127.0.0.1:${options["cdp-port"]}`, chromium });
    await launch("first start");
    const session = environment.desktopShell(". /tmp/session.env; env | grep -E '^(WAYLAND_DISPLAY|XDG_SESSION_TYPE|XDG_CURRENT_DESKTOP)=' | sort").split("\n");
    const portals = environment.desktopShell(`. /tmp/session.env; for i in Screenshot ScreenCast; do printf '%s ' $i; dbus-send --session --print-reply --dest=org.freedesktop.portal.Desktop /org/freedesktop/portal/desktop org.freedesktop.DBus.Properties.Get string:org.freedesktop.portal.$i string:version 2>&1 | grep -o 'uint32 [0-9]*' || echo missing; done`).split("\n");
    const software = environment.desktopShell("dpkg-query -W -f '${Package} ${Version}\\n' sway xdg-desktop-portal xdg-desktop-portal-wlr xdg-desktop-portal-gtk pipewire wireplumber").split("\n");
    results.provenance.session = { environment: session, portals, software, scope: "a compositor with one headless output and no input devices, and portals, PipeWire and PulseAudio on this container's own session bus; nothing from the host's display, capture or permissions" };
    return results.provenance.session;
  }, { required: true });

  await part("bundled-reachability", "the bundled frontend reaches the capture sounds on Wayland", async (entry) => {
    const page = desktop.page;
    await waitFor(async () => (await desktop.state()).hash === "#/welcome", "Desktop did not open the welcome route");
    await page.getByText("Skip for now").click();
    await page.getByRole("button", { name: "Start without an agent" }).click();
    await page.getByRole("button", { name: "Add project" }).first().click();
    await page.getByText("Local folder", { exact: true }).click();
    const field = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
    await field.fill("~/project/");
    await sleep(800);
    await field.press("Enter");
    await waitFor(async () => /^#\/draft\//u.test((await desktop.state()).hash), "The project did not open a draft");
    entry.state = await page.evaluate(() => window.desktopBridge.getSnapShotState());
    check(entry, entry.state.mode === "portal" && !entry.state.message, `Desktop's capture state on this session: ${JSON.stringify(entry.state)}`);
    await openSnapShots();
    entry.before = (await settingsRegion().innerText()).replace(/\s+/gu, " ").slice(0, 300);
    check(entry, !/require a Wayland session/u.test(entry.before), `SnapShots still asks for Wayland: ${entry.before}`);
    // Turning SnapShots on saves the setting and opens the stock setup. Its shortcut step needs the
    // GlobalShortcuts portal, which this wlroots session lacks, so the setup cannot finish; it is
    // left open, which keeps the setting, and Desktop restarts, as quitting mid-setup does.
    await settingsRegion().locator('[role=switch][aria-label="Enable snapshots"]').click();
    await sleep(2500);
    const setup = page.locator('[role=dialog]:not([aria-label="Settings"])').last();
    entry.setup = { access: (await setup.innerText()).replace(/\s+/gu, " ").slice(0, 300) };
    await setup.getByRole("button", { name: "Continue", exact: true }).click({ timeout: 10_000 }).catch(() => {});
    await sleep(2000);
    entry.setup.shortcut = (await setup.innerText()).replace(/\s+/gu, " ").slice(0, 300);
    entry.setup.doneEnabled = !(await setup.getByRole("button", { name: "Done", exact: true }).isDisabled().catch(() => true));
    entry.setup.screenshot = environment.screenshot("bundled-setup-shortcut");
    await quit();
    await launch("restart with SnapShots on");
    await desktop.waitUsable(Date.now() - 1, { kind: "bundled", timeout: 60_000 });
    const sounds = await playSounds("bundled-sounds");
    entry.sounds = sounds;
    for (const sound of sounds.played) check(entry, sound.answered && sound.playEvent && sound.pulseAudioStreams > 0, `${sound.sound} in the bundled frontend: ${JSON.stringify(sound)}`);
    return { state: entry.state.linuxBackend, sounds: sounds.played.map(({ sound, answered, playEvent, pulseAudioStreams }) => ({ sound, answered, playEvent, pulseAudioStreams })) };
  }, { required: true });

  await part("signed-first-use", "first play of each capture sound in Kiroshi while the signing service is stopped", async (entry) => {
    // The saved source Desktop writes when a user chooses the service, written here because this
    // session has no native menu input; Desktop's own start then checks it against the service.
    await quit();
    const key = /public key: (\S+)/u.exec(environment.exec(environment.names.loop, "node /service/bin/kiroshi-service.mjs fingerprint --state /state"))[1];
    environment.desktopShell(`cd /home/t3/.t3/userdata && /opt/node/bin/node -e 'const fs = require("node:fs"); const file = "desktop-settings.json"; const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}; settings.customFrontend = { server: "${LOOP_ORIGIN}", publicKey: "${key}" }; fs.writeFileSync(file, JSON.stringify(settings));'`);
    const since = await launch("start on the saved Kiroshi source");
    const load = await desktop.waitUsable(since, { kind: "kiroshi", timeout: 90_000 });
    results.loads.push({ index: results.loads.length + 1, part: entry.part, trigger: "Desktop start with the service saved", at: now(), kind: "kiroshi", usable: load.usable, domReadyMs: load.domReadyMs ?? null, visibleMs: load.visibleMs ?? null });
    check(entry, load.usable, "Desktop did not start on Kiroshi from the service");
    entry.retention = await desktop.waitRetention();
    const marker = await desktop.mark();
    const before = await desktop.state();
    await loop.stop(loopProcess);
    const sounds = await playSounds("kiroshi-outage-sounds");
    const after = await desktop.state();
    entry.sounds = sounds;
    entry.sameDocument = after.timeOrigin === before.timeOrigin && after.marker === marker && !after.unavailable;
    check(entry, entry.sameDocument, "Playing a sound during the outage reloaded the window or showed the unavailable page");
    for (const sound of sounds.played) {
      check(entry, sound.requests.length > 0, `${sound.sound} requested no file during the outage`);
      if (sound.answered && sound.playEvent) continue;
      pending(entry, `${sound.sound} during the outage: ${sound.requests.map((request) => `${request.path.split("/").pop()} ${request.status ?? request.failure}`).join(", ") || "no request"}; ${sound.playEvent ? "played" : "no sound played"}`);
    }
    return { sameDocument: entry.sameDocument, sounds: sounds.played.map(({ sound, requests, playEvent }) => ({ sound, requests: requests.map((request) => request.status ?? request.failure), playEvent })) };
  });

  await part("signed-recovery", "each capture sound after the service returns", async (entry) => {
    const before = await desktop.state();
    const since = Date.now();
    loopProcess = loop.start({ build: "/builds/kiroshi" });
    await loop.ready(loopProcess);
    const load = await desktop.waitUsable(since, { kind: "kiroshi", timeout: 120_000, after: before.timeOrigin });
    results.loads.push({ index: results.loads.length + 1, part: entry.part, trigger: "service returned", at: now(), kind: "kiroshi", usable: load.usable, domReadyMs: load.domReadyMs ?? null, visibleMs: load.visibleMs ?? null });
    check(entry, load.usable, "Desktop did not return the window to Kiroshi by itself");
    // The window is settled once its document has not changed for five seconds.
    let settled = null;
    await waitFor(async () => {
      const first = (await desktop.state().catch(() => null))?.timeOrigin ?? null;
      await sleep(5000);
      const second = await desktop.state().catch(() => null);
      settled = second;
      return first !== null && second?.timeOrigin === first && second.kiroshi !== null && !second.unavailable;
    }, "The window did not settle on Kiroshi after the service returned", 90_000, 0);
    entry.documentsSinceReturn = new Set(desktop.since(since, "load").map((event) => event.at)).size;
    entry.settledOn = { hash: settled?.hash ?? null, timeOrigin: settled?.timeOrigin ?? null };
    await desktop.waitRetention();
    const sounds = await playSounds("kiroshi-recovered-sounds");
    entry.sounds = sounds;
    for (const sound of sounds.played) check(entry, sound.answered && sound.playEvent && sound.pulseAudioStreams > 0, `${sound.sound} after the service returned: ${JSON.stringify(sound)}`);
    return { documentsSinceReturn: entry.documentsSinceReturn, sounds: sounds.played.map(({ sound, answered, playEvent, pulseAudioStreams }) => ({ sound, answered, playEvent, pulseAudioStreams })) };
  });
}

try {
  await main();
} catch (error) {
  results.notes.push(`Stopped: ${error.stack}`);
} finally {
  results.finishedAt = now();
  // The signed check's summary, without its provenance block, which names that check's builds.
  const summary = summarize({ ...results, provenance: null });
  results.result = summary.result;
  results.summary = summary;
  save();
  const head = results.provenance ? [`- Kiroshi revision: \`${results.provenance.kiroshiRevision}\`; build at \`${results.provenance.build.revision}\`, listing \`${results.provenance.build.listingSha256}\``, `- Image: ${results.provenance.image.name} \`${results.provenance.image.id}\`; Desktop sha256 \`${results.provenance.image.desktopSha256}\`; switches \`${results.provenance.desktopSwitches.join(" ")}\``, ...(results.provenance.session ? [`- Session: ${results.provenance.session.environment.join(", ")}; portal versions ${results.provenance.session.portals.join(", ")}; ${results.provenance.session.software.join(", ")}`, `- Scope: ${results.provenance.session.scope}`] : []), ""].join("\n") : "";
  writeFileSync(join(out, "report.md"), summary.markdown.replace(/^# Signed Desktop check: (\S+)\n\n/u, (_, result) => `# Capture-sounds trial on Wayland: ${result}\n\n${head}\n`));
  await desktop?.disconnect();
  process.stdout.write(`${summary.result}: ${summary.passed}/${summary.total} parts\n`);
  if (!options.keep) {
    for (const name of [environment.names.loop, environment.names.desktop]) {
      try {
        run("docker", ["rm", "-f", name]);
      } catch {}
    }
  }
  process.exit(summary.result === "passed" ? 0 : 1);
}
