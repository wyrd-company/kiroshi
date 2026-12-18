#!/usr/bin/env node
// The extension sign-in Desktop check: unmodified T3 Code Desktop with the signed Kiroshi frontend,
// served by a Kiroshi service that has sign-in configured. It shows, the way a user meets it, that
// stock work needs no Kiroshi sign-in or pairing; that the window's own origin, t3code://app,
// reaches the extension API and its WebSocket with a Kiroshi session; and that signing in, pairing,
// losing the paired server, signing out and an expired session all leave the stock work in the
// window usable, with Desktop's own connections untouched. See README.md.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { Desktop } from "../signed-check/desktop.mjs";
import { writeProject, writeReplayMath } from "../signed-check/fixtures.mjs";
import { Environment, run, ServiceHost, sleep, waitFor } from "../signed-check/lib.mjs";
import { go } from "../signed-check/walk.mjs";
import { buildWork, checkWork, terminalTakesInput } from "../signed-check/work.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const { values: options } = parseArgs({
  options: {
    input: { type: "string", default: "release-inputs/v0.1.16.json" },
    kiroshi: { type: "string" },
    image: { type: "string" },
    out: { type: "string" },
    prefix: { type: "string", default: "kiroshi-extension-desktop" },
    "cdp-port": { type: "string", default: "19731" },
    "dex-image": { type: "string", default: "ghcr.io/dexidp/dex:v2.44.0@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86" },
    "service-image": { type: "string", default: "node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5" },
    node: { type: "string", default: dirname(dirname(process.execPath)) },
    keep: { type: "boolean", default: false },
  },
});
for (const name of ["kiroshi", "image", "out"]) {
  if (!options[name]) {
    process.stderr.write("Usage: desktop-check.mjs --kiroshi <Kiroshi build> --image <signed-check image> --out <new evidence folder> [--input <release input>] [--prefix <name>] [--cdp-port 19731] [--keep]\n");
    process.exit(2);
  }
}

const LOOP_ORIGIN = "http://127.0.0.1:3780";
const ISSUER = "http://127.0.0.1:5556/dex";
const REMOTE = "http://127.0.0.1:3790";
const FORWARD = "http://127.0.0.1:3791";
const SESSION_TTL = 180;
const USER = { email: "alice@example.invalid", password: "alice-synthetic-password", hash: "$2b$10$ZycDXCuYpNFakorkox/W5uRpLtYkMJfmrtG4b7asDPaU65WkdMAiG" };
// The build inputs signed-check ties a build to; a build made at another revision counts when each is unchanged.
const BUILD_INPUTS = ["derivation", "packages/frontend-extensions", "release-inputs", "scripts/kiroshi-build.mjs", "scripts/change-set.mjs", "scripts/stock-reference.mjs", "scripts/release-input.mjs", "scripts/upstream-build.mjs", "scripts/identity.mjs", "scripts/retention.mjs", "scripts/branding.mjs", "scripts/compare-output.mjs", "packages/service/src/protocol.mjs"];

const out = resolve(options.out);
mkdirSync(join(out, "shots"), { recursive: true });
const work = join(out, "work");
mkdirSync(work, { recursive: true });
const kiroshi = resolve(options.kiroshi);
const environment = new Environment({ prefix: options.prefix, evidence: out });
const names = { ...environment.names, dex: `${options.prefix}-dex` };
const results = { status: "failed", started: new Date().toISOString(), checks: [] };
const save = () => writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
let desktop;
let host;
let serviceProcess;

function check(area, name, pass, observed, shot) {
  results.checks.push({ area, name, pass: Boolean(pass), observed, ...(shot ? { screenshot: shot } : {}) });
  process.stdout.write(`${pass ? "PASS" : "FAIL"} [${area}] ${name}${pass ? "" : ` — ${JSON.stringify(observed).slice(0, 600)}`}\n`);
  save();
}

const git = (...args) => run("git", ["-C", root, ...args]);
const mounts = (pairs) => pairs.flatMap(([from, to, mode = "ro"]) => ["-v", `${from}:${to}:${mode}`]);
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function provenance() {
  const input = JSON.parse(readFileSync(resolve(root, options.input), "utf8"));
  const report = JSON.parse(readFileSync(join(kiroshi, "report.json"), "utf8"));
  const revision = git("rev-parse", "HEAD");
  const changed = BUILD_INPUTS.filter((path) => git("rev-parse", `${report.kiroshi?.revision}:${path}`) !== git("rev-parse", `HEAD:${path}`));
  const listing = run("sh", ["-c", `cd '${join(kiroshi, "source", "apps", "web", "dist")}' && sha256sum -c --quiet --strict '${join(kiroshi, "dist.sha256")}' >/dev/null && echo ok || echo mismatch`]);
  const labels = JSON.parse(run("docker", ["image", "inspect", options.image, "--format", "{{json .Config.Labels}}"]));
  results.provenance = { revision, clean: git("status", "--porcelain") === "", build: { revision: report.kiroshi?.revision, result: report.result, inputSha256: report.inputSha256, unchangedInputs: changed.length === 0, changedInputs: changed, listing }, image: { name: options.image, id: run("docker", ["image", "inspect", options.image, "--format", "{{.Id}}"]), labels }, dex: options["dex-image"], service: options["service-image"] };
  check("setup", "the Kiroshi build is a passed build of this release whose inputs match this revision, and its files match its listing", report.result === "passed" && report.input?.version === input.version && changed.length === 0 && listing === "ok", results.provenance.build);
  check("setup", "the image holds the release's verified Desktop and server", labels["dev.kiroshi.desktop.sha256"] === input.desktop.assets["linux-x64"].sha256 && labels["dev.kiroshi.server.sha256"] === input.server.assets["linux-x64"].sha256, labels);
}

function writeDex() {
  const folder = join(work, "dex");
  mkdirSync(folder);
  const config = {
    issuer: ISSUER,
    storage: { type: "memory" },
    web: { http: "127.0.0.1:5556" },
    oauth2: { skipApprovalScreen: true, responseTypes: ["code"] },
    enablePasswordDB: true,
    staticPasswords: [{ email: USER.email, hash: USER.hash, username: "alice", userID: "alice-synthetic-id" }],
    staticClients: [{ id: "kiroshi-personal", name: "Kiroshi personal", public: true, redirectURIs: [`${LOOP_ORIGIN}/oauth/callback`] }],
  };
  writeFileSync(join(folder, "config.yaml"), JSON.stringify(config, null, 2));
  chmodSync(folder, 0o755);
  chmodSync(join(folder, "config.yaml"), 0o644);
  return folder;
}

async function setup() {
  writeProject(join(work, "fixtures"));
  writeReplayMath(join(work, "fixtures"), join(kiroshi, "source"));
  chmodSync(join(work, "fixtures"), 0o755);
  for (const dir of ["state", "logs", "plugins"]) mkdirSync(join(work, dir), { recursive: true });
  const dex = writeDex();
  run("docker", ["network", "create", names.network]);
  run("docker", ["run", "-d", "--name", names.desktop, "--network", names.network, "--shm-size=2g", "-p", `127.0.0.1:${options["cdp-port"]}:9223`, ...mounts([[join(root, "scripts", "signed-check", "start.sh"), "/harness/start.sh"], [join(root, "scripts", "signed-check", "desktop.sh"), "/harness/desktop.sh"], [join(work, "fixtures"), "/fixtures"], [options.node, "/opt/node"], [join(kiroshi, "source"), "/work/t3code"]]), options.image, "/harness/start.sh"]);
  await waitFor(() => environment.exec(names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", "The Desktop container did not become ready", 60_000, 500);
  // The provider and the service share Desktop's network namespace, as a personal service on the
  // same computer does: the callback and the API are on Desktop's loopback.
  run("docker", ["run", "-d", "--name", names.dex, "--network", `container:${names.desktop}`, ...mounts([[dex, "/etc/dex/check"]]), options["dex-image"], "dex", "serve", "/etc/dex/check/config.yaml"]);
  run("docker", ["run", "-d", "--name", names.loop, "--network", `container:${names.desktop}`, "--user", "1000:1000", ...mounts([[join(root, "packages", "service"), "/service"], [join(root, "packages", "service-contract"), "/service-contract"], [join(kiroshi, "source", "apps", "web", "dist"), "/builds/kiroshi"], [join(work, "plugins"), "/plugins"], [here, "/extension-check"], [join(work, "logs"), "/logs", "rw"], [join(work, "state"), "/state", "rw"]]), options["service-image"], "sleep", "infinity"]);
  await waitFor(() => environment.exec(names.loop, `node -e 'fetch("${ISSUER}/.well-known/openid-configuration").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' && echo up || true`) === "up", "Dex did not start", 30_000, 500);
  host = new ServiceHost(environment, { container: names.loop, origin: LOOP_ORIGIN, listen: "127.0.0.1:3780", controlBase: 4100, label: "loop" });
  serviceProcess = host.start({ build: "/builds/kiroshi", extra: ["--oidc-issuer", ISSUER, "--oidc-client-id", "kiroshi-personal", "--session-ttl", String(SESSION_TTL)] });
  const ready = await host.ready(serviceProcess, "ready");
  await host.ready(serviceProcess);
  check("setup", "the service serves the signed frontend with Kiroshi sign-in configured", ready.signIn?.issuer === ISSUER && ready.signIn?.redirectUri === `${LOOP_ORIGIN}/oauth/callback`, { signIn: ready.signIn, fingerprint: ready.fingerprint });
  const { chromium } = await import(join(kiroshi, "source", "apps", "web", "node_modules", "playwright", "index.mjs"));
  desktop = new Desktop(environment, { cdp: `http://127.0.0.1:${options["cdp-port"]}`, chromium, switches: [] });
  await desktop.launch();
}

// ---- The window's own calls, from t3code://app, as the extension runtime will make them ----

const inWindow = (fn, arg) => desktop.evaluate(fn, arg, 30_000);
const windowApi = (path, { method = "GET", session, body } = {}) =>
  inWindow(
    async ({ path: route, method: verb, session: credential, body: payload }) => {
      const config = await (await fetch("/kiroshi-config.json")).json();
      try {
        const response = await fetch(new URL(route, config.apiUrl), { method: verb, headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(payload ? { "Content-Type": "application/json" } : {}) }, body: payload ? JSON.stringify(payload) : undefined });
        return { origin: location.origin, apiUrl: config.apiUrl, status: response.status, body: await response.json().catch(() => null) };
      } catch (error) {
        return { origin: location.origin, apiUrl: config.apiUrl, error: String(error) };
      }
    },
    { path, method, session, body },
  );

/** Opens the event WebSocket from the window and returns its first message; the socket stays open. */
const windowSocket = (session) =>
  inWindow(async (credential) => {
    const config = await (await fetch("/kiroshi-config.json")).json();
    const state = { messages: [], closed: null };
    window.__extensionCheckSocket = state;
    const socket = new WebSocket(config.eventsUrl);
    socket.onmessage = (event) => state.messages.push(JSON.parse(event.data));
    socket.onclose = (event) => (state.closed = { code: event.code });
    await new Promise((done, fail) => {
      socket.onopen = done;
      socket.onerror = () => fail(new Error("WebSocket failed to open"));
    });
    socket.send(JSON.stringify({ type: "hello", apiVersion: "1.0", session: credential }));
    for (let wait = 0; wait < 50 && state.messages.length === 0; wait += 1) await new Promise((done) => setTimeout(done, 100));
    return { eventsUrl: config.eventsUrl, first: state.messages[0] ?? null };
  }, session);
const socketState = () => inWindow(() => window.__extensionCheckSocket ?? null);

/** Signs in: the window starts it, the stand-in browser signs in at the provider, the window polls. */
async function signIn(tag) {
  const started = await windowApi("auth/sign-in", { method: "POST" });
  const browser = JSON.parse(environment.exec(names.loop, `node /extension-check/form-sign-in.mjs '${started.body.authorizationUrl}' '${USER.email}' '${USER.password}'`));
  const done = await windowApi(`auth/sign-in/${started.body.attemptId}`, { method: "POST", body: { secret: started.body.secret } });
  check("sign-in", `${tag}: the window starts sign-in, the browser signs in at the provider and lands on the callback, and the window's poll receives the session`, started.status === 201 && browser.sawLoginForm && browser.landed === `${LOOP_ORIGIN}/oauth/callback` && browser.status === 200 && browser.heading === "Signed in to Kiroshi" && done.status === 200 && done.body?.status === "signed_in", { origin: started.origin, start: started.status, browser, poll: { status: done.status, state: done.body?.status, user: done.body?.user?.email } });
  return done.body?.session;
}

const remoteSessions = () => JSON.parse(environment.desktopShell("/opt/t3-server/t3 auth session list --base-dir /home/t3/remote-env --json")).map((session) => ({ id: session.sessionId ?? session.id, label: session.client?.label ?? null, method: session.method }));

/** The stock work in the window, read from the window, the backend and the terminal's file. */
async function stockWork(area, label, stock) {
  const result = await checkWork(desktop, stock);
  const typed = await terminalTakesInput(desktop, stock, label);
  const shot = environment.screenshot(`${area}-${label}`);
  check(area, `stock work in the Kiroshi window stays usable ${label.replaceAll("-", " ")}: route, unsent draft, running turn, pending approval, background command and new terminal input`, result.passed && typed.ok, { items: result.items, terminal: typed.ok ? "pass" : typed.observed }, shot);
}

async function main() {
  results.started = new Date().toISOString();
  provenance();
  await setup();

  // Bundled Desktop as a user leaves it: a project, a paired remote environment.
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
  const pairingUrl = environment.desktopShell("grep -o 'Pairing URL: [^ ]*' /tmp/remote-server.log | tail -1 | cut -d' ' -f3");
  await go(page, "#/settings/connections");
  await waitFor(async () => /\d+ machines?/u.test(await page.evaluate(() => document.body.innerText)), "Settings → Connections did not render");
  await page.getByText("Add environment", { exact: true }).first().click();
  await page.getByPlaceholder("backend.example.com").fill(pairingUrl);
  await sleep(600);
  await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
  await waitFor(async () => (await page.evaluate(() => document.body.innerText)).includes("synthetic-remote"), "The second server was not paired", 30_000);
  await page.keyboard.press("Escape").catch(() => {});
  const desktopSessions = remoteSessions();
  check("stock", "bundled Desktop has a project and a paired remote environment", desktopSessions.length > 0, { remoteSessions: desktopSessions }, environment.screenshot("bundled-connections"));
  await go(page, "#/");
  await sleep(1500);

  // Switch to the signed Kiroshi frontend; no Kiroshi sign-in, no pairing.
  const since = Date.now();
  const previous = (await desktop.state()).timeOrigin;
  const picker = await desktop.choose(LOOP_ORIGIN, { shot: "choose-kiroshi" });
  const load = await desktop.waitUsable(since, { kind: "kiroshi", after: previous });
  const retention = await desktop.waitRetention();
  check("stock", "the Kiroshi frontend loads from the service in Desktop without any Kiroshi sign-in", picker.dialog === null && load.usable && load.state.customFrontend === true && retention.state === "complete", { usable: load.usable, href: load.state?.href, kiroshi: load.state?.kiroshi, retention: retention.state }, environment.screenshot("kiroshi-loaded"));
  const stock = await buildWork(desktop, "ext");
  await stockWork("stock", "without-kiroshi-sign-in", stock);
  const controller = readdirSync(join(work, "state", "controller"));
  check("stock", "the stock work used no Kiroshi session: the service has issued none", !controller.includes("sessions.json"), { controllerStore: controller });

  // The window's own origin reaches the extension API, which refuses it without a session.
  const anonymous = await windowApi("auth/session");
  check("window", "the window at t3code://app reaches the extension API, which asks for a Kiroshi session", anonymous.origin === "t3code://app" && anonymous.apiUrl === `${LOOP_ORIGIN}/api/` && anonymous.status === 401 && anonymous.body?.error?.reason === "missing", anonymous);

  const session = await signIn("first sign-in");
  const me = await windowApi("auth/session", { session });
  check("window", "with the session, the window's HTTP request is answered for that user", me.status === 200 && me.body?.user?.email === USER.email, { status: me.status, user: me.body?.user?.email });
  const opened = await windowSocket(session);
  check("window", "the window's event WebSocket is welcomed with the session", opened.first?.type === "welcome" && opened.eventsUrl === "ws://127.0.0.1:3780/ws", opened);

  // Pair the remote environment for extensions, through a port only the service uses, so the
  // server can become unreachable for Kiroshi while Desktop keeps its own connection.
  run("docker", ["exec", "-d", names.loop, "sh", "-c", `echo $$ > /logs/forward.pid; exec node -e 'const net = require("node:net"); net.createServer((c) => { const u = net.connect(3790, "127.0.0.1"); c.pipe(u).pipe(c); u.on("error", () => c.destroy()); c.on("error", () => u.destroy()); }).listen(3791, "127.0.0.1")'`]);
  await sleep(500);
  const environmentId = environment.desktopShell(`/opt/node/bin/node -e 'fetch("${REMOTE}/.well-known/t3/environment").then((r) => r.json()).then((d) => process.stdout.write(d.environmentId))'`);
  const link = JSON.parse(environment.desktopShell(`/opt/t3-server/t3 auth pairing create --base-dir /home/t3/remote-env --base-url ${FORWARD} --json`)).pairUrl;
  const paired = await windowApi("pairings", { method: "POST", session, body: { link, environmentId } });
  const confirmed = await windowApi(`pairings/${environmentId}`, { session });
  check("pairing", "the window pairs the remote environment for extensions through the service", paired.status === 201 && confirmed.body?.state === "confirmed", { status: paired.status, pairing: paired.body && { environmentId: paired.body.environmentId, holder: paired.body.holder, sessionId: paired.body.sessionId }, state: confirmed.body?.state });
  const afterPairing = remoteSessions();
  const added = afterPairing.filter((entry) => !desktopSessions.some((before) => before.id === entry.id));
  check("pairing", "Desktop's own sessions on that server are unchanged; Kiroshi's pairing is one more, proof-bound session", desktopSessions.every((before) => afterPairing.some((entry) => entry.id === before.id)) && added.length === 1 && added[0].id === paired.body?.sessionId && added[0].method === "dpop-access-token", { desktop: desktopSessions, added });
  await stockWork("pairing", "after-sign-in-and-pairing", stock);

  environment.exec(names.loop, "kill $(cat /logs/forward.pid)");
  await sleep(500);
  const unreachable = await windowApi(`pairings/${environmentId}`, { session });
  check("unreachable", "with the paired server unreachable from the service, the pairing is held and reported unavailable", unreachable.body?.state === "unavailable" && unreachable.body?.reason === "server_unavailable", unreachable.body);
  await stockWork("unreachable", "with-the-paired-server-unreachable", stock);

  const signedOut = await windowApi("auth/sign-out", { method: "POST", session });
  await sleep(500);
  const socket = await socketState();
  const after = await windowApi("auth/session", { session });
  check("sign-out", "signing out from the window revokes the session on HTTP and closes the window's WebSocket", signedOut.status === 200 && after.status === 401 && after.body?.error?.reason === "revoked" && socket?.messages?.some((message) => message.type === "error" && message.error?.reason === "revoked") && socket?.closed?.code === 1008, { signOut: signedOut.status, after: after.body?.error, socket });
  await stockWork("sign-out", "after-sign-out", stock);

  const second = await signIn("second sign-in");
  const reopened = await windowSocket(second);
  const expiredSocket = await waitFor(async () => {
    const state = await socketState();
    return state?.closed ? state : null;
  }, "The WebSocket did not close at the session's expiry", (SESSION_TTL + 30) * 1000, 2000);
  const expired = await windowApi("auth/session", { session: second });
  check("expiry", "a session past its lifetime is refused on HTTP and its WebSocket closes", reopened.first?.type === "welcome" && expired.status === 401 && expired.body?.error?.reason === "expired" && expiredSocket.messages.some((message) => message.error?.reason === "expired"), { http: expired.body?.error, socket: expiredSocket });
  await stockWork("expiry", "after-the-kiroshi-session-expired", stock);

  const final = remoteSessions();
  const held = readdirSync(join(work, "state", "controller", "credentials"));
  check("separation", "at the end Desktop's own sessions remain, and the service holds one credential, its own pairing's", desktopSessions.every((before) => final.some((entry) => entry.id === before.id)) && held.length === 1 && JSON.parse(readFileSync(join(work, "state", "controller", "pairings.json"), "utf8"))[held[0].replace(/\.json$/u, "")]?.sessionId === paired.body?.sessionId, { desktop: desktopSessions.map((entry) => entry.id), final, held: held.length });
  results.completed = true;
}

try {
  await main();
} catch (error) {
  results.error = `${error.name}: ${error.message}\n${error.stack}`;
  process.stdout.write(`ERROR ${error.message}\n`);
  try {
    environment.screenshot("error");
  } catch {}
} finally {
  try {
    if (serviceProcess) writeFileSync(join(out, "service.log"), host.logOf(serviceProcess));
    writeFileSync(join(out, "dex.log"), execFileSync("docker", ["logs", names.dex], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch {}
  await desktop?.disconnect().catch(() => {});
  if (!options.keep) {
    for (const name of [names.dex, names.loop, names.desktop]) execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    try {
      execFileSync("docker", ["network", "rm", names.network], { stdio: "ignore" });
    } catch {}
  }
  results.finished = new Date().toISOString();
  results.passed = results.checks.filter((entry) => entry.pass).length;
  results.failed = results.checks.filter((entry) => !entry.pass).length;
  results.status = results.completed && results.failed === 0 ? "passed" : "failed";
  save();
  writeFileSync(join(out, "report.md"), report());
  process.stdout.write(`${results.status}: ${results.passed} passed, ${results.failed} failed; evidence in ${out}\n`);
  process.exitCode = results.status === "passed" ? 0 : 1;
}

function report() {
  const cell = (value) => String(value).replace(/\|/gu, "\\|").replace(/\n/gu, " ");
  const lines = [`# Kiroshi extension sign-in Desktop check: ${results.status}`, "", `Revision \`${results.provenance?.revision}\`${results.provenance?.clean ? "" : " (with uncommitted changes)"}; Kiroshi build at \`${results.provenance?.build?.revision}\`; image \`${options.image}\` (${results.provenance?.image?.id}); ${results.passed} checks passed and ${results.failed} failed, from ${results.started} to ${results.finished}. Every account, project and credential is synthetic.`, ""];
  if (results.error) lines.push("## Stopped early", "", "```", results.error, "```", "");
  lines.push("| Result | Area | Check | Observed | Screenshot |", "| --- | --- | --- | --- | --- |");
  for (const entry of results.checks) lines.push(`| ${entry.pass ? "pass" : "**FAIL**"} | ${entry.area} | ${cell(entry.name)} | \`${cell(JSON.stringify(entry.observed)).slice(0, 500)}\` | ${entry.screenshot ? `[${entry.screenshot}](${entry.screenshot})` : ""} |`);
  return `${lines.join("\n")}\n`;
}
