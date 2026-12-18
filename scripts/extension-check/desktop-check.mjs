#!/usr/bin/env node
// The extension sign-in Desktop check: unmodified T3 Code Desktop with the signed Kiroshi frontend,
// served by Kiroshi services on BOTH loopback (`http://127.0.0.1:3780`) and shared private HTTPS
// (`https://kiroshi.lan:8443`), both backed by a live HTTPS Dex OIDC provider (`https://dex.lan:5556/dex`).
// It proves, the way a user meets it, that:
// - stock work needs no Kiroshi sign-in or pairing on either loopback or shared HTTPS;
// - on loopback, the window at `t3code://app` signs in with explicit same-origin POST confirmation
//   (never minting on GET callback), reaches protected HTTP and WebSocket with explicit
//   `Access-Control-Allow-Origin: t3code://app` (never wildcard), pairs the remote server, and
//   receives a live paired thread event directly in the window;
// - on shared private HTTPS (`https://kiroshi.lan:8443`), after fingerprint approval, the window
//   completes real shared OIDC + PKCE + code-in-browser POST confirmation (never minting on GET),
//   reaches protected HTTP and WSS with explicit `t3code://app` CORS, enforces fail-closed pairing
//   destination authorization, pairs the configured private origin and receives a live paired
//   thread event directly in the window over WSS;
// - signing in, pairing, losing the paired server, signing out, session expiry and switching to
//   shared HTTPS all leave stock work in the window usable, with Desktop's own connections untouched.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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

const APP = "t3code://app";
const LOOP_ORIGIN = "http://127.0.0.1:3780";
const LAN_ORIGIN = "https://kiroshi.lan:8443";
const ISSUER = "https://dex.lan:5556/dex";
const REMOTE = "http://127.0.0.1:3790";
const FORWARD_LOOP = "http://127.0.0.1:3791";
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
const FORWARD_LAN = `http://${names.desktop}:3792`;
const results = { status: "failed", started: new Date().toISOString(), checks: [] };
const save = () => writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
let desktop;
let loopHost;
let lanHost;
let loopProcess;
let lanProcess;
let lanFingerprint;

function check(area, name, pass, observed, shot) {
  results.checks.push({ area, name, pass: Boolean(pass), observed, ...(shot ? { screenshot: shot } : {}) });
  process.stdout.write(`${pass ? "PASS" : "FAIL"} [${area}] ${name}${pass ? "" : ` — ${JSON.stringify(observed).slice(0, 600)}`}\n`);
  save();
}

const git = (...args) => run("git", ["-C", root, ...args]);
const mounts = (pairs) => pairs.flatMap(([from, to, mode = "ro"]) => ["-v", `${from}:${to}:${mode}`]);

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

/** Issues one synthetic CA and leaf certificates for both `kiroshi.lan` and `dex.lan`. */
function writeTls(folder) {
  mkdirSync(folder, { recursive: true });
  const ssl = (args) => run("openssl", args, { cwd: folder });
  ssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=Kiroshi Desktop check synthetic CA", "-keyout", "ca.key", "-out", "ca.pem"]);
  const issue = (name, host) => {
    ssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", `/CN=${host}`, "-keyout", `${name}.key`, "-out", `${name}.csr`]);
    writeFileSync(join(folder, `${name}.cnf`), `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n`);
    ssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", `${name}.cnf`, "-out", `${name}.pem`]);
    chmodSync(join(folder, `${name}.pem`), 0o644);
    chmodSync(join(folder, `${name}.key`), 0o644);
  };
  issue("kiroshi", "kiroshi.lan");
  issue("dex", "dex.lan");
  chmodSync(join(folder, "ca.pem"), 0o644);
  return {
    ca: join(folder, "ca.pem"),
    kiroshiCert: join(folder, "kiroshi.pem"),
    kiroshiKey: join(folder, "kiroshi.key"),
    dexCert: join(folder, "dex.pem"),
    dexKey: join(folder, "dex.key"),
  };
}

function writeDex() {
  const folder = join(work, "dex");
  mkdirSync(folder);
  const sharedSecret = randomBytes(24).toString("base64url");
  const config = {
    issuer: ISSUER,
    storage: { type: "memory" },
    web: { https: "0.0.0.0:5556", tlsCert: "/etc/dex/tls/dex.pem", tlsKey: "/etc/dex/tls/dex.key" },
    oauth2: { skipApprovalScreen: true, responseTypes: ["code"] },
    enablePasswordDB: true,
    staticPasswords: [{ email: USER.email, hash: USER.hash, username: "alice", userID: "alice-synthetic-id" }],
    staticClients: [
      { id: "kiroshi-personal", name: "Kiroshi personal", public: true, redirectURIs: [`${LOOP_ORIGIN}/oauth/callback`] },
      { id: "kiroshi-shared", name: "Kiroshi shared", secret: sharedSecret, redirectURIs: [`${LAN_ORIGIN}/oauth/callback`] },
    ],
  };
  writeFileSync(join(folder, "config.yaml"), JSON.stringify(config, null, 2));
  chmodSync(folder, 0o755);
  chmodSync(join(folder, "config.yaml"), 0o644);
  const secretFile = join(work, "shared-client-secret");
  writeFileSync(secretFile, `${sharedSecret}\n`, { mode: 0o600 });
  return { folder, secretFile };
}

async function setup() {
  writeProject(join(work, "fixtures"));
  writeReplayMath(join(work, "fixtures"), join(kiroshi, "source"));
  chmodSync(join(work, "fixtures"), 0o755);
  const tls = writeTls(join(work, "tls"));
  for (const dir of ["state", "state-lan", "logs", "logs-lan", "plugins"]) mkdirSync(join(work, dir), { recursive: true });

  const dex = writeDex();
  run("docker", ["network", "create", names.network]);
  run("docker", ["run", "-d", "--name", names.desktop, "--network", names.network, "--shm-size=2g", "-p", `127.0.0.1:${options["cdp-port"]}:9223`, ...mounts([[join(root, "scripts", "signed-check", "start.sh"), "/harness/start.sh"], [join(root, "scripts", "signed-check", "desktop.sh"), "/harness/desktop.sh"], [join(work, "fixtures"), "/fixtures"], [options.node, "/opt/node"], [join(kiroshi, "source"), "/work/t3code"], [tls.ca, "/ca/ca.pem"]]), options.image, "/harness/start.sh"]);
  await waitFor(() => environment.exec(names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", "The Desktop container did not become ready", 60_000, 500);

  // Register the stock Replay agent on the remote server so we can trigger real thread events on it.
  await waitFor(() => environment.desktopShell(`/opt/node/bin/node -e 'fetch("${REMOTE}/.well-known/t3/environment").then((r) => r.json()).then((d) => process.exit(d.label === "synthetic-remote" ? 0 : 1), () => process.exit(1))' && echo ready || true`) === "ready", "Remote server did not finish initial setup", 60_000, 500);
  await sleep(1500);
  environment.desktopShell(`mkdir -p /home/t3/remote-env/userdata && cat >/home/t3/remote-env/userdata/settings.json <<'JSON'
{"providerInstances": {"devReplay": {"displayName": "Replay (dev)", "driver": "acpRegistry", "config": {"source": "local", "commandPath": "/opt/node/bin/node", "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]}}}}
JSON
pkill -f '[t]3 serve --port 3790' || true`);
  await sleep(1000);
  run("docker", ["exec", "-d", names.desktop, "bash", "-c", "export DISPLAY=:99; . /tmp/session.env 2>/dev/null; exec /opt/t3-server/t3 serve --port 3790 --host 127.0.0.1 --base-dir /home/t3/remote-env --no-browser /home/t3/remote-sandbox >/tmp/remote-server.log 2>&1"]);
  await waitFor(() => environment.desktopShell("grep -q 'Pairing URL' /tmp/remote-server.log && echo up || true") === "up", "Remote server did not restart with Replay agent", 30_000, 500);
  environment.desktopShell("/opt/t3-server/t3 environment name --base-dir /home/t3/remote-env synthetic-remote >/dev/null 2>&1; /opt/t3-server/t3 project add --base-dir /home/t3/remote-env /home/t3/remote-sandbox >/dev/null 2>&1 || true");

  // Dex runs on the shared network as `dex.lan` over HTTPS so both the loopback service and the
  // shared HTTPS service authenticate against the same live OIDC provider.
  run("docker", ["run", "-d", "--name", names.dex, "--network", names.network, "--network-alias", "dex.lan", ...mounts([[dex.folder, "/etc/dex/check"], [tls.dexCert, "/etc/dex/tls/dex.pem"], [tls.dexKey, "/etc/dex/tls/dex.key"]]), options["dex-image"], "dex", "serve", "/etc/dex/check/config.yaml"]);
  run("docker", ["run", "-d", "--name", names.loop, "--network", `container:${names.desktop}`, "--user", "1000:1000", "-e", "NODE_EXTRA_CA_CERTS=/tls/ca.pem", ...mounts([[join(root, "packages", "service"), "/service"], [join(root, "packages", "service-contract"), "/service-contract"], [join(kiroshi, "source", "apps", "web", "dist"), "/builds/kiroshi"], [join(work, "plugins"), "/plugins"], [here, "/extension-check"], [tls.ca, "/tls/ca.pem"], [join(work, "logs"), "/logs", "rw"], [join(work, "state"), "/state", "rw"]]), options["service-image"], "sleep", "infinity"]);
  run("docker", ["run", "-d", "--name", names.lan, "--network", names.network, "--network-alias", "kiroshi.lan", "--user", "1000:1000", "-e", "NODE_EXTRA_CA_CERTS=/tls/ca.pem", ...mounts([[join(root, "packages", "service"), "/service"], [join(root, "packages", "service-contract"), "/service-contract"], [join(kiroshi, "source", "apps", "web", "dist"), "/builds/kiroshi"], [join(work, "plugins"), "/plugins"], [here, "/extension-check"], [tls.kiroshiCert, "/tls/cert.pem"], [tls.kiroshiKey, "/tls/key.pem"], [tls.ca, "/tls/ca.pem"], [dex.secretFile, "/tls/client-secret"], [join(work, "logs-lan"), "/logs", "rw"], [join(work, "state-lan"), "/state", "rw"]]), options["service-image"], "sleep", "infinity"]);

  await waitFor(() => environment.exec(names.loop, `node -e 'fetch("${ISSUER}/.well-known/openid-configuration").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' && echo up || true`) === "up", "Dex did not start over HTTPS", 30_000, 500);
  loopHost = new ServiceHost(environment, { container: names.loop, origin: LOOP_ORIGIN, listen: "127.0.0.1:3780", controlBase: 4100, label: "loop" });
  loopProcess = loopHost.start({ build: "/builds/kiroshi", extra: ["--oidc-issuer", ISSUER, "--oidc-client-id", "kiroshi-personal", "--session-ttl", String(SESSION_TTL)] });
  const ready = await loopHost.ready(loopProcess, "ready");
  await loopHost.ready(loopProcess);
  check("setup", "the loopback service serves the signed frontend with Kiroshi sign-in configured", ready.signIn?.issuer === ISSUER && ready.signIn?.redirectUri === `${LOOP_ORIGIN}/oauth/callback`, { signIn: ready.signIn, fingerprint: ready.fingerprint });

  lanHost = new ServiceHost(environment, { container: names.lan, origin: LAN_ORIGIN, listen: "0.0.0.0:8443", controlBase: 4500, label: "lan", tls: true });
  lanProcess = lanHost.start({
    build: "/builds/kiroshi",
    extra: ["--oidc-issuer", ISSUER, "--oidc-client-id", "kiroshi-shared", "--oidc-client-secret-file", "/tls/client-secret", "--pairing-origins", JSON.stringify([FORWARD_LAN])],
  });
  const lanReady = await lanHost.ready(lanProcess, "ready");
  await lanHost.ready(lanProcess);
  lanFingerprint = lanReady.fingerprint;
  check("setup", "the shared private HTTPS service serves the signed frontend on https://kiroshi.lan:8443 with confidential OIDC client and explicit pairing allowlist", lanReady.origin === LAN_ORIGIN && lanReady.signIn?.issuer === ISSUER && lanReady.signIn?.redirectUri === `${LAN_ORIGIN}/oauth/callback`, { origin: lanReady.origin, signIn: lanReady.signIn, fingerprint: lanReady.fingerprint });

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
    window.__extensionCheckSocketHandle = socket;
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

const windowSubscribeThread = (subscriptionId, environmentId) =>
  inWindow(
    async ({ subscriptionId: id, environmentId: envId }) => {
      const state = window.__extensionCheckSocket;
      const socket = window.__extensionCheckSocketHandle;
      socket.send(JSON.stringify({ type: "subscribe", subscriptionId: id, topic: "thread", environmentId: envId }));
      for (let wait = 0; wait < 100; wait += 1) {
        const subscribed = state.messages.find((m) => (m.type === "subscribed" || m.type === "subscription_ended") && m.subscriptionId === id);
        if (subscribed) return subscribed;
        await new Promise((done) => setTimeout(done, 100));
      }
      return null;
    },
    { subscriptionId, environmentId },
  );

const socketState = () => inWindow(() => window.__extensionCheckSocket ?? null);

function triggerRemoteThread(title) {
  let started = "not started";
  for (let attempt = 0; attempt < 15 && !started.startsWith("started"); attempt += 1) {
    for (const model of ["showcase", "default"]) {
      try {
        const outText = environment.desktopShell(`/opt/t3-server/t3 thread start --base-dir /home/t3/remote-env --title '${title}' --provider devReplay --model ${model} /home/t3/remote-sandbox 'Synthetic live event check.'`);
        started = `started ${outText.trim()}`;
        break;
      } catch (error) {
        started = `failed: ${String(error.message).slice(0, 200)}`;
      }
    }
    if (!started.startsWith("started")) execFileSync("sleep", ["1"]);
  }
  return started;
}

/** Checks explicit t3code://app CORS for absent Origin and strict rejection of null/empty/foreign origins. */
function checkOriginHeaders(container, originUrl, { ca } = {}) {
  const script = `
    const http = require("${originUrl.startsWith("https:") ? "node:https" : "node:http"}");
    const fs = require("node:fs");
    const ca = ${ca ? `fs.readFileSync("${ca}")` : "undefined"};
    const req = (headers) => new Promise((resolve, reject) => {
      const r = http.request("${originUrl}/api/auth/session", { method: "GET", headers, ca, agent: false }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, acao: res.headers["access-control-allow-origin"] ?? null, acac: res.headers["access-control-allow-credentials"] ?? null, cookie: res.headers["set-cookie"] ?? null }));
      });
      r.on("error", reject);
      r.end();
    });
    Promise.all([req({}), req({ Origin: "t3code://app" }), req({ Origin: "null" }), req({ Origin: "" }), req({ Origin: "https://attacker.example" })])
      .then(([absent, app, nul, empty, foreign]) => process.stdout.write(JSON.stringify({ absent, app, nul, empty, foreign })));
  `;
  return JSON.parse(run("docker", ["exec", container, "node", "-e", script]));
}

/**
 * Signs in via real OIDC + PKCE + code-in-browser POST confirmation:
 * 1. Window starts sign-in and receives the confirmation code.
 * 2. Stand-in browser logs in at Dex over HTTPS and lands on GET /oauth/callback (confirmation page).
 * 3. Window polls BEFORE POST confirmation and verifies status stays `pending` (GET mints nothing).
 * 4. Stand-in browser submits the code over same-origin POST.
 * 5. Window polls again and receives the Kiroshi session once.
 */
async function signIn(tag, { area = "sign-in", container = names.loop, expectedOrigin = LOOP_ORIGIN } = {}) {
  const started = await windowApi("auth/sign-in", { method: "POST" });
  const landed = JSON.parse(environment.exec(container, `node /extension-check/form-sign-in.mjs '${started.body.authorizationUrl}' '${USER.email}' '${USER.password}'`));
  const beforeConfirm = await windowApi(`auth/sign-in/${started.body.attemptId}`, { method: "POST", body: { secret: started.body.secret } });
  const confirmed = JSON.parse(environment.exec(container, `node /extension-check/form-sign-in.mjs --confirm '${landed.landed}' '${landed.token}' '${started.body.confirmation.code}'`));
  const done = await windowApi(`auth/sign-in/${started.body.attemptId}`, { method: "POST", body: { secret: started.body.secret } });
  check(
    area,
    `${tag}: window starts sign-in, GET callback shows account/service/warning and leaves poll pending, same-origin POST confirms with Desktop's code, and window receives session`,
    started.status === 201 &&
      landed.sawLoginForm &&
      landed.landed === `${expectedOrigin}/oauth/callback` &&
      landed.getStatus === 200 &&
      landed.getHeading === "Confirm Kiroshi sign-in" &&
      landed.sawConfirmationForm &&
      landed.hasAccount &&
      landed.hasService &&
      landed.hasWarning &&
      beforeConfirm.status === 200 &&
      beforeConfirm.body?.status === "pending" &&
      confirmed.status === 200 &&
      confirmed.heading === "Signed in to Kiroshi" &&
      done.status === 200 &&
      done.body?.status === "signed_in",
    {
      origin: started.origin,
      start: started.status,
      landed: { landed: landed.landed, getStatus: landed.getStatus, getHeading: landed.getHeading, sawLoginForm: landed.sawLoginForm, sawConfirmationForm: landed.sawConfirmationForm, hasAccount: landed.hasAccount, hasService: landed.hasService, hasWarning: landed.hasWarning },
      beforeConfirm: beforeConfirm.body?.status,
      confirmed,
      poll: { status: done.status, state: done.body?.status, user: done.body?.user?.email },
    },
  );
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

  // Switch to the signed Kiroshi frontend on loopback; no Kiroshi sign-in, no pairing.
  let since = Date.now();
  let previous = (await desktop.state()).timeOrigin;
  const picker = await desktop.choose(LOOP_ORIGIN, { shot: "choose-kiroshi" });
  const load = await desktop.waitUsable(since, { kind: "kiroshi", after: previous });
  const retention = await desktop.waitRetention();
  check("stock", "the Kiroshi frontend loads from the loopback service in Desktop without any Kiroshi sign-in", picker.dialog === null && load.usable && load.state.customFrontend === true && retention.state === "complete", { usable: load.usable, href: load.state?.href, kiroshi: load.state?.kiroshi, retention: retention.state }, environment.screenshot("kiroshi-loaded"));
  const stock = await buildWork(desktop, "ext");
  await stockWork("stock", "without-kiroshi-sign-in", stock);
  const controller = readdirSync(join(work, "state", "controller"));
  check("stock", "the stock work used no Kiroshi session: the service has issued none", !controller.includes("sessions.json"), { controllerStore: controller });

  // Verify explicit t3code://app CORS for absent Origin and strict rejection of null/empty/foreign origins on loopback.
  const loopCors = checkOriginHeaders(names.loop, LOOP_ORIGIN);
  check("loopback", "loopback service answers absent Origin with explicit t3code://app (never wildcard), no cookies/credentials, and rejects null, empty and foreign origins", loopCors.absent.acao === APP && loopCors.absent.acac === null && loopCors.absent.cookie === null && loopCors.app.acao === APP && loopCors.nul.status === 401 && loopCors.nul.acao === null && loopCors.empty.status === 401 && loopCors.empty.acao === null && loopCors.foreign.status === 401 && loopCors.foreign.acao === null, loopCors);

  // The window's own origin reaches the extension API, which refuses it without a session.
  const anonymous = await windowApi("auth/session");
  check("window", "the window at t3code://app reaches the loopback extension API with explicit t3code://app CORS", anonymous.origin === APP && anonymous.apiUrl === `${LOOP_ORIGIN}/api/` && anonymous.status === 401 && anonymous.body?.error?.reason === "missing", anonymous);

  const session = await signIn("loopback first sign-in");
  const me = await windowApi("auth/session", { session });
  check("window", "with the session, the window's HTTP request on loopback is answered for that user", me.status === 200 && me.body?.user?.email === USER.email, { status: me.status, user: me.body?.user?.email });
  const opened = await windowSocket(session);
  check("window", "the window's event WebSocket on loopback is welcomed with the session", opened.first?.type === "welcome" && opened.eventsUrl === "ws://127.0.0.1:3780/ws", opened);

  // Pair the remote environment for extensions, through a loopback port only the service uses.
  run("docker", ["exec", "-d", names.loop, "sh", "-c", `echo $$ > /logs/forward.pid; exec node -e 'const net = require("node:net"); net.createServer((c) => { const u = net.connect(3790, "127.0.0.1"); c.pipe(u).pipe(c); u.on("error", () => c.destroy()); c.on("error", () => u.destroy()); }).listen(3791, "127.0.0.1")'`]);
  await sleep(500);
  const environmentId = environment.desktopShell(`/opt/node/bin/node -e 'fetch("${REMOTE}/.well-known/t3/environment").then((r) => r.json()).then((d) => process.stdout.write(d.environmentId))'`);
  const link = JSON.parse(environment.desktopShell(`/opt/t3-server/t3 auth pairing create --base-dir /home/t3/remote-env --base-url ${FORWARD_LOOP} --json`)).pairUrl;
  const paired = await windowApi("pairings", { method: "POST", session, body: { link, environmentId } });
  const confirmed = await windowApi(`pairings/${environmentId}`, { session });
  check("pairing", "the window pairs the remote environment for extensions through the loopback service", paired.status === 201 && confirmed.body?.state === "confirmed", { status: paired.status, pairing: paired.body && { environmentId: paired.body.environmentId, holder: paired.body.holder, sessionId: paired.body.sessionId }, state: confirmed.body?.state });
  const afterPairing = remoteSessions();
  const added = afterPairing.filter((entry) => !desktopSessions.some((before) => before.id === entry.id));
  check("pairing", "Desktop's own sessions on that server are unchanged; Kiroshi's pairing is one more, proof-bound session", desktopSessions.every((before) => afterPairing.some((entry) => entry.id === before.id)) && added.length === 1 && added[0].id === paired.body?.sessionId && added[0].method === "dpop-access-token", { desktop: desktopSessions, added });

  // Live paired thread event directly inside the Desktop window on loopback!
  const loopSub = await windowSubscribeThread("loop-threads", environmentId);
  const loopStarted = triggerRemoteThread("Loopback Desktop live event");
  const loopEvent = await waitFor(async () => (await socketState())?.messages?.find((m) => m.type === "event" && m.subscriptionId === "loop-threads") ?? null, "No live thread event reached the Desktop window on loopback", 25_000, 300);
  check("loopback-events", "a live paired thread event reaches the Desktop window over the loopback WebSocket", loopSub?.type === "subscribed" && loopEvent?.event?.topic === "thread" && loopEvent.event.environmentId === environmentId && loopEvent.seq >= 1, { subscribed: loopSub, started: loopStarted.slice(0, 160), event: loopEvent && { seq: loopEvent.seq, kind: loopEvent.event.kind, threadId: loopEvent.event.threadId } });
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

  const second = await signIn("loopback second sign-in");
  const reopened = await windowSocket(second);
  const expiredSocket = await waitFor(async () => {
    const state = await socketState();
    return state?.closed ? state : null;
  }, "The WebSocket did not close at the session's expiry", (SESSION_TTL + 30) * 1000, 2000);
  const expired = await windowApi("auth/session", { session: second });
  check("expiry", "a session past its lifetime is refused on HTTP and its WebSocket closes", reopened.first?.type === "welcome" && expired.status === 401 && expired.body?.error?.reason === "expired" && expiredSocket.messages.some((message) => message.error?.reason === "expired"), { http: expired.body?.error, socket: expiredSocket });
  await stockWork("expiry", "after-the-kiroshi-session-expired", stock);

  // ---- Shared private HTTPS (`https://kiroshi.lan:8443`) in real Desktop v0.1.16 ----
  // Expose the remote server over the Docker private network to the shared Controller container.
  run("docker", ["exec", "-d", names.desktop, "bash", "-c", `echo $$ > /tmp/lan-forward.pid; exec /opt/node/bin/node -e 'const net = require("node:net"); net.createServer((c) => { const u = net.connect(3790, "127.0.0.1"); c.pipe(u).pipe(c); u.on("error", () => c.destroy()); c.on("error", () => u.destroy()); }).listen(3792, "0.0.0.0")'`]);
  await sleep(500);

  const lanCors = checkOriginHeaders(names.lan, LAN_ORIGIN, { ca: "/tls/ca.pem" });
  check("shared-https", "shared HTTPS service answers absent Origin with explicit t3code://app (never wildcard), no cookies/credentials, and rejects null, empty and foreign origins", lanCors.absent.acao === APP && lanCors.absent.acac === null && lanCors.absent.cookie === null && lanCors.app.acao === APP && lanCors.nul.status === 401 && lanCors.nul.acao === null && lanCors.empty.status === 401 && lanCors.empty.acao === null && lanCors.foreign.status === 401 && lanCors.foreign.acao === null, lanCors);

  since = Date.now();
  previous = (await desktop.state()).timeOrigin;
  const lanPicker = await desktop.choose(LAN_ORIGIN, { shot: "choose-lan" });
  const lanLoad = await desktop.waitUsable(since, { kind: "kiroshi", after: previous });
  const lanRetention = await desktop.waitRetention();
  const savedSource = desktop.savedSource();
  const savedFingerprint = savedSource?.publicKey ? createHash("sha256").update(savedSource.publicKey).digest("hex").slice(0, 24).replace(/.{4}(?=.)/gu, "$& ") : null;
  check("shared-https", "Desktop approves the shared private HTTPS service's fingerprint and loads the signed Kiroshi frontend without signing in", lanPicker.dialog !== null && lanLoad.usable && lanLoad.state.customFrontend === true && lanRetention.state === "complete" && savedFingerprint === lanFingerprint && !readdirSync(join(work, "state-lan", "controller")).includes("sessions.json"), { origin: savedSource?.server, fingerprint: savedFingerprint, expected: lanFingerprint, retention: lanRetention.state }, environment.screenshot("shared-https-loaded"));

  const lanAnon = await windowApi("auth/session");
  check("shared-https", "from the Desktop window on shared HTTPS, absent-Origin requests succeed with explicit t3code://app CORS and require a session", lanAnon.origin === APP && lanAnon.apiUrl === `${LAN_ORIGIN}/api/` && lanAnon.status === 401 && lanAnon.body?.error?.reason === "missing", lanAnon);

  // Real shared HTTPS sign-in: Desktop starts, browser signs in at Dex over HTTPS and enters Desktop's code on the HTTPS confirmation page, Desktop finishes automatically.
  const lanSession = await signIn("shared HTTPS sign-in", { area: "shared-https", container: names.lan, expectedOrigin: LAN_ORIGIN });

  const lanMe = await windowApi("auth/session", { session: lanSession });
  check("shared-https", "with the confirmed shared session, the Desktop window's protected HTTP request over shared private HTTPS succeeds", lanMe.status === 200 && lanMe.body?.user?.email === USER.email, { status: lanMe.status, user: lanMe.body?.user?.email });

  const lanDeniedPair = await windowApi("pairings", { method: "POST", session: lanSession, body: { link: `${REMOTE}/pair#token=synthetic`, environmentId } });
  const lanLink = JSON.parse(environment.desktopShell(`/opt/t3-server/t3 auth pairing create --base-dir /home/t3/remote-env --base-url ${FORWARD_LAN} --json`)).pairUrl;
  const lanPaired = await windowApi("pairings", { method: "POST", session: lanSession, body: { link: lanLink, environmentId } });
  const lanConfirmed = await windowApi(`pairings/${environmentId}`, { session: lanSession });
  check("shared-https", "shared HTTPS service refuses an unconfigured destination and pairs the explicitly configured private origin from the Desktop window", lanDeniedPair.status === 403 && lanDeniedPair.body?.error?.reason === "destination_not_allowed" && lanPaired.status === 201 && lanConfirmed.body?.state === "confirmed", { denied: lanDeniedPair.body?.error, paired: lanPaired.status, confirmed: lanConfirmed.body?.state });

  const lanSocket = await windowSocket(lanSession);
  const lanSub = await windowSubscribeThread("lan-threads", environmentId);
  const lanStarted = triggerRemoteThread("Shared HTTPS Desktop live event");
  const lanEvent = await waitFor(async () => (await socketState())?.messages?.find((m) => m.type === "event" && m.subscriptionId === "lan-threads") ?? null, "No live thread event reached the Desktop window over shared private HTTPS WSS", 25_000, 300);
  check("shared-https", "the Desktop window's WSS event WebSocket on shared private HTTPS is welcomed and receives a live paired thread event", lanSocket.eventsUrl === "wss://kiroshi.lan:8443/ws" && lanSocket.first?.type === "welcome" && lanSub?.type === "subscribed" && lanEvent?.event?.topic === "thread" && lanEvent.event.environmentId === environmentId && lanEvent.seq >= 1, { eventsUrl: lanSocket.eventsUrl, welcome: lanSocket.first, subscribed: lanSub, started: lanStarted.slice(0, 160), event: lanEvent && { seq: lanEvent.seq, kind: lanEvent.event.kind, threadId: lanEvent.event.threadId } }, environment.screenshot("shared-https-live-event"));

  const final = remoteSessions();
  const heldLoop = readdirSync(join(work, "state", "controller", "credentials"));
  const heldLan = readdirSync(join(work, "state-lan", "controller", "credentials"));
  check("separation", "at the end Desktop's own sessions remain untouched, and each service holds only its own pairing credential", desktopSessions.every((before) => final.some((entry) => entry.id === before.id)) && heldLoop.length === 1 && heldLan.length === 1, { desktop: desktopSessions.map((entry) => entry.id), finalCount: final.length, heldLoop: heldLoop.length, heldLan: heldLan.length });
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
    if (loopProcess) writeFileSync(join(out, "service.log"), loopHost.logOf(loopProcess));
    if (lanProcess) writeFileSync(join(out, "service-lan.log"), lanHost.logOf(lanProcess));
    writeFileSync(join(out, "dex.log"), execFileSync("docker", ["logs", names.dex], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch {}
  await desktop?.disconnect().catch(() => {});
  if (!options.keep) {
    for (const name of [names.dex, names.loop, names.lan, names.desktop]) execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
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
  const lines = [`# Kiroshi extension sign-in Desktop check: ${results.status}`, "", `Revision \`${results.provenance?.revision}\`${results.provenance?.clean ? "" : " (with uncommitted changes)"}; Kiroshi build at \`${results.provenance?.build?.revision}\`; image \`${options.image}\` (${results.provenance?.image?.id}); ${results.passed} checks passed and ${results.failed} failed, from ${results.started} to ${results.finished}. Every account, project and credential is synthetic; both loopback and shared private HTTPS sign in through the live HTTPS OIDC provider and explicit code-in-browser POST confirmation.`, ""];
  if (results.error) lines.push("## Stopped early", "", "```", results.error, "```", "");
  lines.push("| Result | Area | Check | Observed | Screenshot |", "| --- | --- | --- | --- | --- |");
  for (const entry of results.checks) lines.push(`| ${entry.pass ? "pass" : "**FAIL**"} | ${entry.area} | ${cell(entry.name)} | \`${cell(JSON.stringify(entry.observed)).slice(0, 500)}\` | ${entry.screenshot ? `[${entry.screenshot}](${entry.screenshot})` : ""} |`);
  return `${lines.join("\n")}\n`;
}
