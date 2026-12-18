#!/usr/bin/env node
// Live check of Kiroshi sign-in and pairing for extensions. It runs everything on this host with
// synthetic accounts and data: two unmodified T3 Code servers from the verified release archive,
// an independent OpenID Connect provider (Dex) in Docker, the Kiroshi service from this checkout
// with a loopback, a forwarded and a shared HTTPS callback, and Chrome for Testing as the user's
// system browser. It records every check with what it observed, and passes only when the last step
// is reached and every check held. See README.md.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { createServer as createNetServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { launchChrome, openPage } from "./cdp.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const servicePackage = join(root, "packages", "service");
const requireService = createRequire(join(servicePackage, "package.json"));
const WebSocket = requireService("ws");
// The stock client the service itself uses, from the service package's frozen install.
const { T3Client } = await import(pathToFileURL(join(servicePackage, "node_modules", "@wyrd-company", "t3code-lib", "dist", "index.js")).href);

const { values: options } = parseArgs({
  options: {
    input: { type: "string", default: "release-inputs/v0.1.16.json" },
    "server-archive": { type: "string" },
    upstream: { type: "string" },
    chrome: { type: "string" },
    "dex-image": { type: "string", default: "ghcr.io/dexidp/dex:v2.44.0@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86" },
    "node-image": { type: "string", default: "node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5" },
    out: { type: "string" },
    "port-base": { type: "string", default: "47200" },
    prefix: { type: "string", default: "kiroshi-extension-check" },
    keep: { type: "boolean", default: false },
    "chrome-no-sandbox": { type: "boolean", default: false },
  },
});
if (!options["server-archive"] || !options.upstream || !options.chrome || !options.out) {
  process.stderr.write("Usage: live-check.mjs --server-archive <t3-<version>-linux-x64.tar.gz> --upstream <git dir with the release tag> --chrome <chrome> --out <new evidence dir> [--input <release input>] [--port-base 47200] [--prefix <name>] [--chrome-no-sandbox] [--keep]\n");
  process.exit(2);
}

const APP = "t3code://app";
const FOREIGN = "https://attacker.example";
const out = resolve(options.out);
if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} must be a new, empty folder.`);
for (const folder of ["logs", "screenshots"]) mkdirSync(join(out, folder), { recursive: true });
const work = mkdtempSync(join(tmpdir(), "kiroshi-extension-check-"));
const base = Number(options["port-base"]);
const ports = { dex: base, loopback: base + 1, forwarded: base + 2, shared: base + 3, serverA: base + 4, serverB: base + 5, spoof: base + 6, cdp: base + 7, expiry: base + 8 };
const names = { dex: `${options.prefix}-dex`, forwarded: `${options.prefix}-forwarded` };
const issuer = `http://127.0.0.1:${ports.dex}/dex`;
const USERS = {
  alice: { email: "alice@example.invalid", password: "alice-synthetic-password", hash: "$2b$10$ZycDXCuYpNFakorkox/W5uRpLtYkMJfmrtG4b7asDPaU65WkdMAiG" },
  bob: { email: "bob@example.invalid", password: "bob-synthetic-password", hash: "$2b$10$zAY71xVLjLqT9ARQW8tIhutUmX3kpaHL8f47aIozotXfBgOyt70RC" },
};

const results = [];
const report = { status: "failed", started: new Date().toISOString(), revision: null, versions: {}, ports, checks: results };
const children = [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const say = (text) => process.stdout.write(`${new Date().toISOString()} ${text}\n`);
const run = (command, args, opts = {}) => execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

/** Records one check with what was observed; the run passes only if every check passes. */
function check(area, name, pass, observed) {
  results.push({ area, name, pass: Boolean(pass), observed });
  say(`${pass ? "PASS" : "FAIL"} [${area}] ${name}${pass ? "" : ` — ${JSON.stringify(observed)}`}`);
}

function start(name, command, args, opts = {}) {
  const log = join(out, "logs", `${name}.log`);
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
  const chunks = [];
  // The stock server prints a pairing link at startup; its token never reaches the evidence.
  const write = (chunk) => {
    chunks.push(chunk);
    writeFileSync(log, Buffer.concat(chunks).toString().replace(/token=[^\s"'&#]+/gu, "token=[redacted]"));
  };
  child.stdout.on("data", write);
  child.stderr.on("data", write);
  const entry = { name, child, log, text: () => Buffer.concat(chunks).toString() };
  children.push(entry);
  return entry;
}
const stopChild = async (entry) => {
  if (entry.child.exitCode !== null || entry.child.signalCode) return;
  const exited = new Promise((done) => entry.child.once("exit", done));
  entry.child.kill("SIGTERM");
  await Promise.race([exited, sleep(10_000)]);
  if (entry.child.exitCode === null) entry.child.kill("SIGKILL");
};
async function waitFor(what, test, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (await test()) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** One HTTP request; `address` connects there instead of resolving the host, `ca` trusts that authority. */
function request(url, { method = "GET", headers = {}, body, ca, address } = {}) {
  const target = new URL(url);
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  const lookup = address ? (_host, opts, done) => (opts?.all ? done(null, [{ address, family: 4 }]) : done(null, address, 4)) : undefined;
  const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolveRequest, reject) => {
    const outgoing = send(target, { method, headers: { ...(payload && typeof body !== "string" ? { "Content-Type": "application/json" } : {}), ...headers }, ca, lookup, agent: false }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolveRequest({ status: response.statusCode, headers: response.headers, body: json, text });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
}

// The Kiroshi API as the extension runtime calls it: from Desktop's app origin unless told otherwise.
const api = (service) => (path, { method = "GET", session, body, origin = APP, headers = {} } = {}) =>
  request(new URL(`/api/${path}`, service.origin), { method, body, ca: service.ca, address: service.address, headers: { ...(origin !== null && origin !== undefined ? { Origin: origin } : {}), ...(session ? { Authorization: `Bearer ${session}` } : {}), ...headers } });

/** Opens the event WebSocket and returns its messages and a waiter. */
function openEvents(service, { origin = APP } = {}) {
  const url = new URL("/ws", service.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const lookup = service.address ? (_host, opts, done) => (opts?.all ? done(null, [{ address: service.address, family: 4 }]) : done(null, service.address, 4)) : undefined;
  return new Promise((resolveSocket) => {
    const socket = new WebSocket(url, { headers: origin !== null && origin !== undefined ? { Origin: origin } : {}, ca: service.ca, lookup });
    const messages = [];
    let closed = null;
    socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
    socket.on("close", (code) => (closed = { code }));
    socket.on("unexpected-response", (_request, response) => resolveSocket({ refused: response.statusCode }));
    socket.on("error", () => {});
    socket.on("open", () =>
      resolveSocket({
        socket,
        messages,
        closed: () => closed,
        send: (message) => socket.send(JSON.stringify(message)),
        async next(match, ms = 10_000) {
          const deadline = Date.now() + ms;
          while (Date.now() < deadline) {
            const found = messages.find(match);
            if (found) return found;
            await sleep(100);
          }
          return null;
        },
      }),
    );
  });
}

// ---------------------------------------------------------------------------------------------
// Setup

function verifyArchive() {
  const input = JSON.parse(readFileSync(resolve(root, options.input), "utf8"));
  const expected = input.server.assets["linux-x64"];
  const archive = resolve(options["server-archive"]);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  check("setup", "the server archive is the release input's verified download", digest === expected.sha256 && archive.endsWith(expected.name), { archive, sha256: digest, expected: expected.sha256 });
  mkdirSync(join(work, "t3"));
  run("tar", ["-xzf", archive, "-C", join(work, "t3"), "--strip-components=1"]);
  report.versions.t3 = run(join(work, "t3", "t3"), ["--version"]).trim();
  report.versions.release = input.version;
  // The stock Replay agent, unchanged from the release's source, plays a recorded turn so a thread
  // changes on the server without any provider account.
  const commit = run("git", ["--git-dir", resolve(options.upstream), "rev-parse", `${input.tag}^{commit}`]).trim();
  check("setup", "the upstream tag resolves to the release input's commit", commit === input.commit, { tag: input.tag, commit });
  mkdirSync(join(work, "replay"));
  execFileSync("sh", ["-c", 'git --git-dir "$0" archive "$1" apps/server/scripts/dev-replay-agent.ts apps/server/scripts/dev-replay | tar -x -C "$2"', resolve(options.upstream), input.commit, join(work, "replay")]);
}

const t3 = (args) => run(join(work, "t3", "t3"), args);

async function startStock(name, port) {
  const folder = join(work, name);
  const project = join(folder, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "README.md"), `# ${name}\n\nSynthetic project for the Kiroshi extension check.\n`);
  run("git", ["-C", project, "init", "-q", "-b", "main"]);
  run("git", ["-C", project, "-c", "user.email=synthetic@example.invalid", "-c", "user.name=synthetic", "add", "-A"]);
  run("git", ["-C", project, "-c", "user.email=synthetic@example.invalid", "-c", "user.name=synthetic", "commit", "-qm", "Synthetic start"]);
  const server = { name, port, base: join(folder, "base"), project, url: `http://127.0.0.1:${port}` };
  mkdirSync(join(server.base, "userdata"), { recursive: true });
  writeFileSync(join(server.base, "userdata", "settings.json"), JSON.stringify({ providerInstances: { devReplay: { displayName: "Replay (dev)", driver: "acpRegistry", config: { source: "local", commandPath: process.execPath, commandArgs: [join(work, "replay", "apps", "server", "scripts", "dev-replay-agent.ts")] } } } }));
  server.start = async () => {
    server.process = start(`${name}-server`, join(work, "t3", "t3"), ["serve", "--mode", "web", "--host", "127.0.0.1", "--port", String(port), "--base-dir", server.base, "--no-browser", project]);
    await waitFor(`${name} to be ready`, () => server.process.text().includes("server is ready"), 90_000);
  };
  await server.start();
  t3(["project", "add", project, "--title", `Synthetic ${name}`, "--base-dir", server.base]);
  server.descriptor = (await request(`${server.url}/.well-known/t3/environment`)).body;
  server.environmentId = server.descriptor.environmentId;
  return server;
}

// Without a link label, the stock server labels the session with the client label Kiroshi sends.
const pairingLink = (server, baseUrl = server.url) => JSON.parse(t3(["auth", "pairing", "create", "--base-dir", server.base, "--base-url", baseUrl, "--json"])).pairUrl;
const stockSessions = (server) => JSON.parse(t3(["auth", "session", "list", "--base-dir", server.base, "--json"]));
const revokeStock = (server, sessionId) => t3(["auth", "session", "revoke", sessionId, "--base-dir", server.base]);

/** A stock client credential that exists before Kiroshi, standing in for Desktop's own connection. */
function issueStockClient(server) {
  const issued = JSON.parse(t3(["auth", "session", "issue", "--base-dir", server.base, "--label", "stock-client-stand-in", "--json"]));
  const token = issued.token ?? issued.accessToken ?? issued.access_token;
  if (!token) throw new Error(`Unexpected session issue output keys: ${Object.keys(issued)}`);
  return { token, sessionId: issued.sessionId ?? issued.id };
}

/** Stock actions with the stock credential alone: an authenticated HTTP read and an RPC call. */
async function stockActions(server, stock) {
  const client = T3Client.create({ baseUrl: server.url, accessToken: stock.token, openTimeoutMs: 5_000 });
  try {
    const session = await client.auth.sessionState(AbortSignal.timeout(5_000));
    const config = await client.server.getConfig(AbortSignal.timeout(10_000));
    const snapshot = await client.shell.snapshot(AbortSignal.timeout(10_000));
    return { ok: session.authenticated === true && config.environment.environmentId === server.environmentId && Array.isArray(snapshot.projects), authenticated: session.authenticated, environmentId: config.environment.environmentId, projects: snapshot.projects?.length };
  } catch (error) {
    return { ok: false, error: `${error.name}: ${error.message}` };
  } finally {
    await client.close();
  }
}

function writeDexConfig() {
  const sharedSecret = randomBytes(24).toString("base64url");
  const config = {
    issuer,
    storage: { type: "memory" },
    web: { http: `0.0.0.0:${ports.dex}` },
    oauth2: { skipApprovalScreen: true, responseTypes: ["code"] },
    enablePasswordDB: true,
    staticPasswords: Object.entries(USERS).map(([username, user]) => ({ email: user.email, hash: user.hash, username, userID: `${username}-synthetic-id` })),
    staticClients: [
      { id: "kiroshi-personal", name: "Kiroshi personal", public: true, redirectURIs: [`http://127.0.0.1:${ports.loopback}/oauth/callback`, `http://127.0.0.1:${ports.forwarded}/oauth/callback`, `http://127.0.0.1:${ports.expiry}/oauth/callback`] },
      { id: "kiroshi-shared", name: "Kiroshi shared", secret: sharedSecret, redirectURIs: [`https://kiroshi.lan:${ports.shared}/oauth/callback`] },
    ],
  };
  const folder = join(work, "dex");
  mkdirSync(folder);
  // Dex reads YAML; JSON is YAML.
  writeFileSync(join(folder, "config.yaml"), JSON.stringify(config, null, 2));
  chmodSync(folder, 0o755);
  chmodSync(join(folder, "config.yaml"), 0o644);
  const secretFile = join(work, "shared-client-secret");
  writeFileSync(secretFile, `${sharedSecret}\n`, { mode: 0o600 });
  return { folder, secretFile };
}

async function startDex(dex) {
  run("docker", ["rm", "-f", names.dex], { stdio: "ignore" });
  run("docker", ["run", "-d", "--name", names.dex, "-p", `127.0.0.1:${ports.dex}:${ports.dex}`, "-p", `127.0.0.1:${ports.forwarded}:3780`, "-v", `${dex.folder}:/etc/dex/check:ro`, options["dex-image"], "dex", "serve", "/etc/dex/check/config.yaml"]);
  await waitFor("Dex", async () => (await request(`${issuer}/.well-known/openid-configuration`)).status === 200);
  report.versions.dex = options["dex-image"];
}

function makeTls() {
  const folder = join(work, "tls");
  mkdirSync(folder);
  const ssl = (args) => run("openssl", args, { cwd: folder });
  ssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=Kiroshi extension check synthetic CA", "-keyout", "ca.key", "-out", "ca.pem"]);
  ssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=kiroshi.lan", "-keyout", "key.pem", "-out", "leaf.csr"]);
  writeFileSync(join(folder, "ext.cnf"), "subjectAltName=DNS:kiroshi.lan\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n");
  ssl(["x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "2", "-extfile", "ext.cnf", "-out", "cert.pem"]);
  chmodSync(join(folder, "key.pem"), 0o600);
  // Chrome trusts exactly this leaf's key, the way a synthetic authority trusted on one Desktop computer would.
  const spki = createHash("sha256").update(execFileSync("openssl", ["x509", "-in", join(folder, "cert.pem"), "-pubkey", "-noout"], { encoding: "utf8" }).replace(/-----[^-]+-----|\s/gu, ""), "base64").digest("base64");
  return { cert: join(folder, "cert.pem"), key: join(folder, "key.pem"), ca: readFileSync(join(folder, "ca.pem")), spki };
}

function makeBuild() {
  const folder = join(work, "build");
  mkdirSync(join(folder, "assets"), { recursive: true });
  writeFileSync(join(folder, "index.html"), '<!doctype html><title>synthetic</title><script type="module" src="/assets/entry.js"></script>\n');
  writeFileSync(join(folder, "assets", "entry.js"), "globalThis.synthetic = true;\n");
  return folder;
}

async function startKiroshi(name, { port, origin, listen, extra = [], ca, address, state: customState }) {
  const state = customState ?? join(work, `${name}-state`);
  const process = start(`kiroshi-${name}`, "node", [join(servicePackage, "bin", "kiroshi-service.mjs"), "serve", "--state", state, "--build", join(work, "build"), "--origin", origin, "--listen", listen ?? `127.0.0.1:${port}`, "--oidc-issuer", issuer, ...extra]);
  await waitFor(`Kiroshi ${name}`, () => process.text().includes('"event":"activated"'), 30_000);
  return { name, origin, state, process, ca, address };
}

async function startForwarded() {
  const state = join(work, "forwarded-state");
  mkdirSync(state, { mode: 0o700 });
  run("docker", ["rm", "-f", names.forwarded], { stdio: "ignore" });
  // The service runs in a container that shares the provider's network namespace and listens on
  // the container's own interfaces; only the port Docker forwards to this host's loopback reaches it.
  const uid = `${process.getuid()}:${process.getgid()}`;
  run("docker", ["run", "-d", "--name", names.forwarded, "--network", `container:${names.dex}`, "--user", uid, "-v", `${join(root, "packages")}:/work/packages:ro`, "-v", `${join(work, "build")}:/build:ro`, "-v", `${state}:/state`, options["node-image"], "node", "/work/packages/service/bin/kiroshi-service.mjs", "serve", "--state", "/state", "--build", "/build", "--origin", `http://127.0.0.1:${ports.forwarded}`, "--listen", "0.0.0.0:3780", "--oidc-issuer", issuer, "--oidc-client-id", "kiroshi-personal"]);
  await waitFor("the forwarded Kiroshi", () => run("docker", ["logs", names.forwarded], { stdio: ["ignore", "pipe", "pipe"] }).includes('"event":"activated"'), 60_000);
  return { name: "forwarded", origin: `http://127.0.0.1:${ports.forwarded}`, state, logs: () => run("docker", ["logs", names.forwarded]) };
}

/** A proxy that forwards everything to a server, but serves a public descriptor claiming another environment. */
function startSpoof(target, claimed) {
  const server = createNetServer();
  const proxy = (client) => {
    client.once("data", (first) => {
      const head = first.toString("latin1");
      if (head.startsWith("GET /.well-known/t3/environment ")) {
        request(`${target.url}/.well-known/t3/environment`).then(({ body }) => {
          const json = JSON.stringify({ ...body, environmentId: claimed });
          client.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\nConnection: close\r\n\r\n${json}`);
        });
        return;
      }
      const upstream = connect(target.port, "127.0.0.1", () => {
        upstream.write(first);
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
  };
  server.on("connection", proxy);
  return new Promise((done) => server.listen(ports.spoof, "127.0.0.1", () => done({ url: `http://127.0.0.1:${ports.spoof}`, close: () => server.close() })));
}

// ---------------------------------------------------------------------------------------------
// The user's system browser

let browser;
let page;

async function loginAtDex(user) {
  await page.waitFor("document.querySelector('#login') && document.querySelector('#password')");
  await page.evaluate(`(() => { document.querySelector('#login').value = ${JSON.stringify(user.email)}; document.querySelector('#password').value = ${JSON.stringify(user.password)}; document.querySelector('form').submit(); return true; })()`);
}

/** Signs in through the system browser with explicit same-origin POST confirmation. */
async function browserSignIn(service, user, shot) {
  const started = await api(service)("auth/sign-in", { method: "POST" });
  const authorization = new URL(started.body.authorizationUrl);
  await page.navigate(started.body.authorizationUrl);
  if (shot) await page.screenshot(join(out, "screenshots", `${shot}-provider-login.png`));
  await loginAtDex(user);
  await page.waitFor("location.pathname === '/oauth/callback' && document.readyState === 'complete' && document.querySelector('form input[name=\"code\"]')");
  const callbackUrl = await page.url();
  const getHeading = await page.evaluate("document.querySelector('h1')?.textContent");
  const getBodyText = await page.evaluate("document.body.innerText");
  const getStatus = page.documents.findLast((document) => document.url === callbackUrl)?.status;
  if (shot) await page.screenshot(join(out, "screenshots", `${shot}-confirm.png`));
  // Verify GET callback never mints or delivers a session before explicit POST confirmation.
  const beforeConfirm = await api(service)(`auth/sign-in/${started.body.attemptId}`, { method: "POST", body: { secret: started.body.secret } });
  // Submit the confirmation code in the browser over same-origin POST.
  await page.evaluate(`(() => { document.querySelector('#code').value = ${JSON.stringify(started.body.confirmation.code)}; document.querySelector('button[value="confirm"]').click(); return true; })()`);
  await page.waitFor("location.pathname === '/oauth/callback' && document.readyState === 'complete' && !document.querySelector('form') && document.querySelector('h1')?.textContent === 'Signed in to Kiroshi'");
  const heading = await page.evaluate("document.querySelector('h1')?.textContent");
  const status = page.documents.findLast((document) => document.url.split('?')[0] === `${new URL(callbackUrl).origin}/oauth/callback`)?.status;
  if (shot) await page.screenshot(join(out, "screenshots", `${shot}-callback.png`));
  const done = await api(service)(`auth/sign-in/${started.body.attemptId}`, { method: "POST", body: { secret: started.body.secret } });
  return { started: started.body, authorization, callbackUrl, getStatus, getHeading, getBodyText, beforeConfirm, heading, status, done };
}

// ---------------------------------------------------------------------------------------------
// Checks

async function signInChecks(service, { area, callback, user = USERS.alice }) {
  const before = await api(service)("auth/session");
  check(area, "without a Kiroshi session the API answers unauthenticated (missing)", before.status === 401 && before.body?.error?.reason === "missing", before.body);
  const signed = await browserSignIn(service, user, area);
  const params = signed.authorization.searchParams;
  check(area, "the authorization request uses PKCE S256, state and nonce and names this mode's callback", params.get("code_challenge_method") === "S256" && /^[\w-]{43}$/u.test(params.get("code_challenge") ?? "") && params.get("state") && params.get("nonce") && params.get("redirect_uri") === callback && !signed.authorization.href.includes(signed.started.secret) && !signed.authorization.href.includes(signed.started.confirmation.code.replace("-", "")), { redirect_uri: params.get("redirect_uri"), code_challenge_method: params.get("code_challenge_method"), scope: params.get("scope") });
  check(area, "GET callback shows the protected confirmation page (account, service, warning) without minting a session", signed.getStatus === 200 && signed.getHeading === "Confirm Kiroshi sign-in" && signed.getBodyText.includes(user.email) && signed.getBodyText.includes(service.origin) && /your own Desktop window/iu.test(signed.getBodyText) && /unsolicited/iu.test(signed.getBodyText) && signed.beforeConfirm.status === 200 && signed.beforeConfirm.body?.status === "pending", { getStatus: signed.getStatus, getHeading: signed.getHeading, beforeConfirm: signed.beforeConfirm.body });
  check(area, "explicit same-origin POST confirmation completes the sign-in in the browser", signed.status === 200 && signed.heading === "Signed in to Kiroshi" && signed.callbackUrl.startsWith(callback), { status: signed.status, heading: signed.heading, callback: signed.callbackUrl.split("?")[0] });
  check(area, "the poll with the attempt's secret received the session after POST confirmation", signed.done.status === 200 && signed.done.body.status === "signed_in" && signed.done.body.user.email === user.email && signed.done.body.user.issuer === issuer, { status: signed.done.status, user: signed.done.body?.user });
  const again = await api(service)(`auth/sign-in/${signed.started.attemptId}`, { method: "POST", body: { secret: signed.started.secret } });
  check(area, "the completion secret works once", again.status === 404 && again.body.error.code === "unknown_sign_in", { status: again.status, error: again.body?.error });
  await page.navigate(signed.callbackUrl);
  const replayStatus = page.documents.findLast((document) => document.url === signed.callbackUrl)?.status;
  const replayHeading = await page.evaluate("document.querySelector('h1')?.textContent");
  await page.screenshot(join(out, "screenshots", `${area}-callback-replay.png`));
  check(area, "replaying the callback URL in the browser is refused", replayStatus === 400 && replayHeading === "Sign-in link already used", { status: replayStatus, heading: replayHeading });

  const session = signed.done.body.session;
  const fromApp = await api(service)("auth/session", { session });
  const absentOrigin = await api(service)("auth/session", { session, origin: null });
  check(area, "the session is accepted on HTTP from t3code://app and absent Origin, both answered with explicit t3code://app CORS (never wildcard) and no cookies", fromApp.status === 200 && fromApp.headers["access-control-allow-origin"] === APP && absentOrigin.status === 200 && absentOrigin.headers["access-control-allow-origin"] === APP && !absentOrigin.headers["access-control-allow-credentials"] && !absentOrigin.headers["set-cookie"] && fromApp.body.user.userId === signed.done.body.user.userId, { fromApp: fromApp.headers["access-control-allow-origin"], absentOrigin: absentOrigin.headers["access-control-allow-origin"] });
  const badOrigins = [];
  for (const bad of [FOREIGN, "null", ""]) {
    const httpBad = await api(service)("auth/session", { session, origin: bad });
    const wsBad = await openEvents(service, { origin: bad });
    badOrigins.push({ origin: bad, http: httpBad.status, reason: httpBad.body?.error?.reason, cors: httpBad.headers["access-control-allow-origin"] ?? null, ws: wsBad.refused });
  }
  check(area, "foreign, null and empty origins are refused on HTTP and before the WebSocket upgrade", badOrigins.every((entry) => entry.http === 401 && entry.reason === "origin" && entry.cors === null && entry.ws === 403), badOrigins);
  const events = await openEvents(service);
  events.send({ type: "hello", apiVersion: "1.0", session });
  const welcome = await events.next((message) => message.type === "welcome");
  check(area, "the event WebSocket welcomes the session", welcome?.apiVersion === "1.0", welcome);
  events.socket?.close();
  return { session, user: signed.done.body.user };
}

async function pkceControls(loopback) {
  // Independent of Kiroshi: the provider binds each code to its S256 challenge. Each attempt lands
  // on the loopback service's callback with a state it never issued, which it refuses without
  // exchanging the code, so the code is still unused when the check exchanges it itself.
  const attempt = async (n) => {
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL(`${issuer}/auth`);
    for (const [key, value] of Object.entries({ client_id: "kiroshi-personal", redirect_uri: `${loopback.origin}/oauth/callback`, response_type: "code", scope: "openid email", state: `foreign-${n}-${randomUUID()}`, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })) authorize.searchParams.set(key, value);
    await page.navigate(authorize.href);
    await loginAtDex(USERS.bob);
    await page.waitFor("location.pathname === '/oauth/callback' && document.readyState === 'complete' && document.querySelector('h1')");
    const landed = new URL(await page.url());
    const heading = await page.evaluate("document.querySelector('h1').textContent");
    return { verifier, code: landed.searchParams.get("code"), heading, status: page.documents.findLast((document) => document.url === landed.href)?.status };
  };
  const exchange = (code, verifier) => request(`${issuer}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: `${loopback.origin}/oauth/callback`, client_id: "kiroshi-personal", ...(verifier === undefined ? {} : { code_verifier: verifier }) }).toString() });
  const wrong = await attempt(1);
  check("pkce", "the service refuses a callback for a state it never issued, without exchanging the code", wrong.status === 400 && wrong.heading === "Sign-in link already used" && Boolean(wrong.code), { status: wrong.status, heading: wrong.heading });
  const wrongAnswer = await exchange(wrong.code, randomBytes(32).toString("base64url"));
  check("pkce", "the provider refuses the code with another verifier", wrongAnswer.status >= 400 && wrongAnswer.body?.error === "invalid_grant", { status: wrongAnswer.status, error: wrongAnswer.body?.error, description: wrongAnswer.body?.error_description });
  const missing = await attempt(2);
  const missingAnswer = await exchange(missing.code);
  check("pkce", "the provider refuses the code without a verifier", missingAnswer.status >= 400 && Boolean(missingAnswer.body?.error), { status: missingAnswer.status, error: missingAnswer.body?.error, description: missingAnswer.body?.error_description });
  const right = await attempt(3);
  const rightAnswer = await exchange(right.code, right.verifier);
  check("pkce", "the provider accepts the code with its own verifier (positive control)", rightAnswer.status === 200 && Boolean(rightAnswer.body?.id_token), { status: rightAnswer.status, error: rightAnswer.body?.error });
}

function privateState(service, stockTokens) {
  const store = join(service.state, "controller");
  const credentials = join(store, "credentials");
  const files = readdirSync(credentials);
  const modes = Object.fromEntries([["controller", store], ["credentials", credentials], ...readdirSync(store).filter((name) => name.endsWith(".json")).map((name) => [name, join(store, name)]), ...files.map((name) => [`credentials/${name}`, join(credentials, name)])].map(([name, path]) => [name, (statSync(path).mode & 0o777).toString(8)]));
  const held = files.map((name) => JSON.parse(readFileSync(join(credentials, name), "utf8")));
  const records = ["pairings.json", "ended-sessions.json", "users.json", "sessions.json"].filter((name) => existsSync(join(store, name))).map((name) => readFileSync(join(store, name), "utf8")).join("\n");
  const everything = [records, ...held.map((entry) => JSON.stringify(entry))].join("\n");
  return {
    modes,
    privateModes: Object.entries(modes).every(([name, mode]) => mode === (name === "controller" || name === "credentials" ? "700" : "600")),
    proofBound: held.length > 0 && held.every((entry) => entry.accessToken && entry.dpopKey?.d && entry.sessionMethod === "dpop-access-token"),
    recordsHoldNoCredential: held.every((entry) => !records.includes(entry.accessToken) && !records.includes(entry.dpopKey.d)),
    noStockCredential: stockTokens.every((token) => !everything.includes(token)),
    files: files.length,
  };
}

async function pairingChecks(loopback, serverA, serverB, stock, alice, bob, spentLink) {
  const area = "pairing";
  const A = serverA.environmentId;
  const B = serverB.environmentId;
  const asAlice = (path, opts = {}) => api(loopback)(path, { session: alice.session, ...opts });
  const asBob = (path, opts = {}) => api(loopback)(path, { session: bob.session, ...opts });
  const V1 = { "Kiroshi-Api-Version": "1.0" };

  const selfDenied = await asAlice("pairings", { method: "POST", body: { link: `${loopback.origin}/pair#token=synthetic`, environmentId: A } });
  const unconfiguredDenied = await asAlice("pairings", { method: "POST", body: { link: "http://10.0.0.11:3773/pair#token=synthetic", environmentId: A } });
  check(area, "personal loopback Controller refuses pairing with self or an unconfigured private origin before any network call", selfDenied.status === 403 && selfDenied.body?.error?.reason === "destination_self" && unconfiguredDenied.status === 403 && unconfiguredDenied.body?.error?.reason === "destination_not_allowed", { self: selfDenied.body?.error, unconfigured: unconfiguredDenied.body?.error });

  const linkB = pairingLink(serverB);
  const sessionsOnB = stockSessions(serverB).length;
  const wrong = await asAlice("pairings", { method: "POST", body: { link: linkB, environmentId: A } });
  check(area, "a link to another environment than the one named is refused before any exchange", wrong.status === 409 && wrong.body.error.code === "identity_mismatch" && wrong.body.error.expected === A && wrong.body.error.reported === B && stockSessions(serverB).length === sessionsOnB, { status: wrong.status, error: wrong.body?.error, stockSessionsOnB: stockSessions(serverB).length });
  const aliceB = await asAlice("pairings", { method: "POST", body: { link: linkB, environmentId: B } });
  check(area, "the unspent link then pairs the named environment", aliceB.status === 201 && aliceB.body.environmentId === B, { status: aliceB.status, body: aliceB.body });
  const aliceA = await asAlice("pairings", { method: "POST", body: { link: pairingLink(serverA), environmentId: A } });
  const bobB = await asBob("pairings", { method: "POST", body: { link: pairingLink(serverB), environmentId: B } });
  check(area, "two users pair separate environments through the library", aliceA.status === 201 && bobB.status === 201 && aliceA.body.sessionId !== aliceB.body.sessionId && bobB.body.sessionId !== aliceB.body.sessionId, { aliceA: aliceA.status, bobB: bobB.status });

  const listedB = stockSessions(serverB);
  const labelled = (sessionId) => listedB.find((session) => (session.sessionId ?? session.id) === sessionId);
  check(area, "each pairing is its own proof-bound stock session labelled Kiroshi, beside the stock client's", [aliceB.body.sessionId, bobB.body.sessionId].every((id) => labelled(id)?.client?.label === "Kiroshi" && labelled(id)?.method === "dpop-access-token") && labelled(stock.B.sessionId) !== undefined, listedB.map((session) => ({ id: session.sessionId ?? session.id, label: session.client?.label, method: session.method, expiresAt: session.expiresAt })));
  const tokenExpiry = Date.parse(aliceB.body.tokenExpiry);
  const deadline = Date.parse(labelled(aliceB.body.sessionId)?.expiresAt);
  check(area, "the recorded token expiry is the access token's, not the server's later session deadline", tokenExpiry < deadline, { tokenExpiry: aliceB.body.tokenExpiry, stockDeadline: labelled(aliceB.body.sessionId)?.expiresAt });
  const state = privateState(loopback, [stock.A.token, stock.B.token]);
  check(area, "credentials persist privately: 700 folders, 600 files, proof key with each token, none in the records", state.privateModes && state.proofBound && state.recordsHoldNoCredential && state.files === 3, state);
  check(area, "the Kiroshi store holds no stock client credential", state.noStockCredential, { noStockCredential: state.noStockCredential });

  const crossStatus = await asBob(`pairings/${A}`);
  const crossEnd = await asBob(`pairings/${A}`, { method: "DELETE" });
  const alicesStill = await asAlice(`pairings/${A}`);
  check(area, "another account cannot use or end a user's pairing", crossStatus.status === 403 && crossStatus.body.error.reason === "no_pairing" && crossEnd.status === 403 && alicesStill.body.state === "confirmed", { status: crossStatus.body?.error, end: crossEnd.body?.error, alice: alicesStill.body?.state });
  const bobsList = await asBob("pairings");
  check(area, "each user lists only their own pairings", JSON.stringify(bobsList.body.pairings.map((pairing) => pairing.environmentId)) === JSON.stringify([B]), bobsList.body.pairings.map((pairing) => pairing.environmentId));

  const replay = await asBob("pairings", { method: "POST", body: { link: spentLink, environmentId: A } });
  check(area, "a pairing link another client already used is refused by the server, and nothing is paired", replay.status === 409 && replay.body.error.code === "exchange_rejected" && (await asBob("pairings")).body.pairings.length === 1, replay.body?.error);

  // A server whose public descriptor claims another environment: caught by the authenticated read.
  const spoof = await startSpoof(serverB, A);
  const spoofed = await asBob("pairings", { method: "POST", body: { link: pairingLink(serverB, spoof.url), environmentId: A } });
  spoof.close();
  const orphan = spoofed.body?.error?.session;
  check(area, "a spoofed descriptor is caught by the authenticated connection, and the new session is ended and recorded", spoofed.status === 409 && spoofed.body.error.code === "identity_mismatch" && spoofed.body.error.reported === B && orphan?.state === "deleted", { status: spoofed.status, error: spoofed.body?.error });
  check(area, "the ended session stays on the server until its owner revokes it", stockSessions(serverB).some((session) => (session.sessionId ?? session.id) === orphan?.sessionId), { sessionId: orphan?.sessionId });
  const bobsRecorded = await asBob("v1/sessions", { headers: V1 });
  check(area, "v1/sessions lists the ended session with its state", bobsRecorded.body.sessions.some((session) => session.sessionId === orphan?.sessionId && session.state === "deleted"), bobsRecorded.body);
  const aliceMarks = await asAlice("v1/sessions/mark-revoked", { method: "POST", headers: V1, body: { environmentId: B, sessionId: orphan?.sessionId } });
  check(area, "another user cannot record that session revoked", aliceMarks.status === 403 && aliceMarks.body.error.reason === "not_owner", aliceMarks.body?.error);
  revokeStock(serverB, orphan.sessionId);
  const bobMarks = await asBob("v1/sessions/mark-revoked", { method: "POST", headers: V1, body: { environmentId: B, sessionId: orphan.sessionId } });
  check(area, "after the server owner revokes it with the stock command, its user records it", bobMarks.status === 200 && bobMarks.body.state === "marked_revoked" && !stockSessions(serverB).some((session) => (session.sessionId ?? session.id) === orphan.sessionId), bobMarks.body);
  return { aliceA, aliceB, bobB };
}

async function eventChecks(loopback, serverA, alice, bob) {
  const area = "events";
  const aliceEvents = await openEvents(loopback);
  aliceEvents.send({ type: "hello", apiVersion: "1.0", session: alice.session });
  aliceEvents.send({ type: "subscribe", subscriptionId: "a-threads", topic: "thread", environmentId: serverA.environmentId });
  const bobEvents = await openEvents(loopback);
  bobEvents.send({ type: "hello", apiVersion: "1.0", session: bob.session });
  bobEvents.send({ type: "subscribe", subscriptionId: "b-threads", topic: "thread", environmentId: serverA.environmentId });
  const subscribed = await aliceEvents.next((message) => message.type === "subscribed");
  const denied = await bobEvents.next((message) => message.type === "subscription_ended");
  check(area, "a user subscribes to thread events through their own pairing; another user is denied", Boolean(subscribed) && denied?.error?.reason === "no_pairing", { alice: subscribed, bob: denied });
  // Until the server has asked the Replay agent for its scenarios it advertises only the default model.
  let started = "not started";
  for (let attempt = 0; attempt < 20 && !started.startsWith("started"); attempt += 1) {
    for (const model of ["showcase", "default"]) {
      try {
        started = `started ${t3(["thread", "start", "--base-dir", serverA.base, "--title", "Synthetic Kiroshi check thread", "--provider", "devReplay", "--model", model, serverA.project, "Synthetic message from the Kiroshi extension check."]).trim()}`;
        break;
      } catch (error) {
        started = `failed: ${String(error.stderr ?? error.message).slice(0, 300)}`;
      }
    }
    if (!started.startsWith("started")) await sleep(1_000);
  }
  const event = await aliceEvents.next((message) => message.type === "event", 20_000);
  check(area, "a thread change on the paired server reaches the user as a live event", event?.event?.topic === "thread" && event.event.environmentId === serverA.environmentId && event.seq === 1, { started: started.slice(0, 200), event: event && { seq: event.seq, kind: event.event.kind, threadId: event.event.threadId } });
  check(area, "the other user's socket received no event from that server", !bobEvents.messages.some((message) => message.type === "event"), bobEvents.messages.map((message) => message.type));
  aliceEvents.socket.close();
  bobEvents.socket.close();
}

async function failureChecks(loopback, serverA, serverB, stock, alice, bob, pairings) {
  const area = "failures";
  const asAlice = (path, opts = {}) => api(loopback)(path, { session: alice.session, ...opts });
  const V1 = { "Kiroshi-Api-Version": "1.0" };

  // Open established active subscriptions to BOTH real stock servers before stopping serverA.
  const aliceEvents = await openEvents(loopback);
  aliceEvents.send({ type: "hello", apiVersion: "1.0", session: alice.session });
  await aliceEvents.next((message) => message.type === "welcome");
  aliceEvents.send({ type: "subscribe", subscriptionId: "outage-a", topic: "thread", environmentId: serverA.environmentId });
  aliceEvents.send({ type: "subscribe", subscriptionId: "outage-b", topic: "thread", environmentId: serverB.environmentId });
  const subA = await aliceEvents.next((message) => message.type === "subscribed" && message.subscriptionId === "outage-a");
  const subB = await aliceEvents.next((message) => message.type === "subscribed" && message.subscriptionId === "outage-b");
  check(area, "established thread subscriptions on both paired stock servers are live before outage", Boolean(subA) && Boolean(subB), { subA, subB });

  await stopChild(serverA.process);
  const interrupted = await aliceEvents.next((message) => message.type === "subscription_ended" && message.subscriptionId === "outage-a", 10_000);
  check(area, "stopping the paired stock server ends its active subscription with interrupted/server_lost while keeping the WebSocket and other subscription live", interrupted?.error?.code === "interrupted" && interrupted?.error?.reason === "server_lost" && !aliceEvents.closed() && !aliceEvents.messages.some((message) => message.type === "subscription_ended" && message.subscriptionId === "outage-b"), { interrupted, closed: aliceEvents.closed() });

  const down = await asAlice(`pairings/${serverA.environmentId}`);
  const otherStock = await stockActions(serverB, stock.B);
  const otherPairing = await asAlice(`pairings/${serverB.environmentId}`);
  check(area, "an unreachable paired server leaves the pairing held and reports it unavailable", down.status === 200 && down.body.state === "unavailable" && down.body.reason === "server_unavailable", down.body);
  check(area, "while it is down, stock actions on the other server and the other pairing keep working", otherStock.ok && otherPairing.body.state === "confirmed", { stock: otherStock, pairing: otherPairing.body?.state });

  aliceEvents.send({ type: "subscribe", subscriptionId: "outage-a-down", topic: "thread", environmentId: serverA.environmentId });
  const downResub = await aliceEvents.next((message) => message.type === "subscription_ended" && message.subscriptionId === "outage-a-down", 10_000);
  check(area, "resubscribing while the paired stock server is down reports server_unavailable", downResub?.error?.code === "unavailable" && downResub?.error?.reason === "server_unavailable", downResub);

  await serverA.start();
  const back = await asAlice(`pairings/${serverA.environmentId}`);
  check(area, "once the server returns, the same held session is confirmed again", back.body.state === "confirmed" && back.body.sessionId === pairings.aliceA.body.sessionId, back.body);

  aliceEvents.send({ type: "subscribe", subscriptionId: "outage-a-back", topic: "thread", environmentId: serverA.environmentId });
  const resubscribed = await aliceEvents.next((message) => message.type === "subscribed" && message.subscriptionId === "outage-a-back", 15_000);
  let restartedThread = "not started";
  for (let attempt = 0; attempt < 20 && !restartedThread.startsWith("started"); attempt += 1) {
    for (const model of ["showcase", "default"]) {
      try {
        restartedThread = `started ${t3(["thread", "start", "--base-dir", serverA.base, "--title", "Synthetic post-outage thread", "--provider", "devReplay", "--model", model, serverA.project, "Post-outage message."]).trim()}`;
        break;
      } catch (error) {
        restartedThread = `failed: ${String(error.stderr ?? error.message).slice(0, 300)}`;
      }
    }
    if (!restartedThread.startsWith("started")) await sleep(1_000);
  }
  const backEvent = await aliceEvents.next((message) => message.type === "event" && message.subscriptionId === "outage-a-back", 20_000);
  check(area, "after the stock server returns, a fresh resubscription confirms the environment and delivers live events while the unrelated subscription stayed open", Boolean(resubscribed) && backEvent?.event?.topic === "thread" && backEvent.event.environmentId === serverA.environmentId && backEvent.seq === 1 && !aliceEvents.messages.some((message) => message.type === "subscription_ended" && message.subscriptionId === "outage-b"), { resubscribed, started: restartedThread.slice(0, 200), event: backEvent && { seq: backEvent.seq, kind: backEvent.event.kind, threadId: backEvent.event.threadId } });
  aliceEvents.socket.close();

  revokeStock(serverA, pairings.aliceA.body.sessionId);
  const rejected = await asAlice(`pairings/${serverA.environmentId}`);
  check(area, "a session the server owner revoked is a definitive rejection that ends the pairing", rejected.body.state === "ended" && rejected.body.reason === "session_rejected" && rejected.body.cause === "session_revoked" && rejected.body.session?.state === "deleted", rejected.body);
  const stockAfterRevoke = await stockActions(serverA, stock.A);
  check(area, "the stock client credential on that server keeps working", stockAfterRevoke.ok, stockAfterRevoke);

  const removed = await asAlice(`pairings/${serverB.environmentId}`, { method: "DELETE" });
  const credentialsLeft = readdirSync(join(loopback.state, "controller", "credentials")).length;
  check(area, "removing a pairing ends it in order, deletes its credential and records the session deleted", removed.status === 200 && removed.body.session.state === "deleted" && credentialsLeft === 1, { session: removed.body?.session, credentialsLeft });
  check(area, "Kiroshi leaves the removed session at the server for its owner", stockSessions(serverB).some((session) => (session.sessionId ?? session.id) === removed.body.session.sessionId), { sessionId: removed.body.session.sessionId });
  const recorded = await asAlice("v1/sessions", { headers: V1 });
  check(area, "the user's recorded sessions list both ended pairings", [pairings.aliceA.body.sessionId, pairings.aliceB.body.sessionId].every((id) => recorded.body.sessions.some((session) => session.sessionId === id)), recorded.body);
}

async function restartAndSignOutChecks(loopback, serverB, stock, alice, bob) {
  const area = "lifecycle";
  await stopChild(loopback.process);
  const restarted = await startKiroshi("loopback", { port: ports.loopback, origin: loopback.origin, extra: ["--oidc-client-id", "kiroshi-personal"] });
  Object.assign(loopback, { process: restarted.process });
  const bobsPairing = await api(loopback)(`pairings/${serverB.environmentId}`, { session: bob.session });
  const alicesSession = await api(loopback)("auth/session", { session: alice.session });
  check(area, "after a service restart the sessions and pairings persist and the pairing is confirmed again", bobsPairing.body?.state === "confirmed" && alicesSession.status === 200, { pairing: bobsPairing.body?.state, session: alicesSession.status });

  const events = await openEvents(loopback);
  events.send({ type: "hello", apiVersion: "1.0", session: alice.session });
  await events.next((message) => message.type === "welcome");
  const out = await api(loopback)("auth/sign-out", { method: "POST", session: alice.session });
  const told = await events.next((message) => message.type === "error");
  await sleep(300);
  const after = await api(loopback)("auth/session", { session: alice.session });
  check(area, "signing out revokes the session on HTTP and closes its WebSocket", out.status === 200 && after.status === 401 && after.body.error.reason === "revoked" && told?.error?.reason === "revoked" && events.closed()?.code === 1008, { signOut: out.status, after: after.body?.error, socket: told?.error, closed: events.closed() });
  const stockAfter = await stockActions(serverB, stock.B);
  const bobAfter = await api(loopback)(`pairings/${serverB.environmentId}`, { session: bob.session });
  check(area, "after one user signs out, stock actions and the other user's pairing keep working", stockAfter.ok && bobAfter.body.state === "confirmed", { stock: stockAfter, bob: bobAfter.body?.state });
}

async function expiryChecks(serverA, serverB, stock) {
  const area = "expiry";
  const short = await startKiroshi("expiry", { port: ports.expiry, origin: `http://127.0.0.1:${ports.expiry}`, extra: ["--oidc-client-id", "kiroshi-personal", "--session-ttl", "5"] });
  const signed = await browserSignIn(short, USERS.bob);
  const session = signed.done.body.session;
  const events = await openEvents(short);
  events.send({ type: "hello", apiVersion: "1.0", session });
  await events.next((message) => message.type === "welcome");
  const expired = await events.next((message) => message.type === "error", 15_000);
  const after = await api(short)("auth/session", { session });
  check(area, "an expired Kiroshi session is refused on HTTP and closes its WebSocket", after.status === 401 && after.body.error.reason === "expired" && expired?.error?.reason === "expired", { http: after.body?.error, socket: expired?.error });
  const stockA = await stockActions(serverA, stock.A);
  const stockB = await stockActions(serverB, stock.B);
  check(area, "stock actions keep working after the Kiroshi session expired", stockA.ok && stockB.ok, { A: stockA, B: stockB });
  await stopChild(short.process);
}

// ---------------------------------------------------------------------------------------------

async function main() {
  report.revision = run("git", ["-C", root, "rev-parse", "HEAD"]).trim();
  report.clean = run("git", ["-C", root, "status", "--porcelain"]).trim() === "";
  report.versions.node = process.version;
  verifyArchive();
  makeBuild();
  const tls = makeTls();
  const dex = writeDexConfig();
  await startDex(dex);
  const serverA = await startStock("server-a", ports.serverA);
  const serverB = await startStock("server-b", ports.serverB);
  check("setup", "two unmodified servers of the release run with distinct environments", serverA.environmentId !== serverB.environmentId && serverA.descriptor.serverVersion === report.versions.release, { A: serverA.environmentId, B: serverB.environmentId, version: serverA.descriptor.serverVersion });
  const stock = { A: issueStockClient(serverA), B: issueStockClient(serverB) };
  const stockBefore = [await stockActions(serverA, stock.A), await stockActions(serverB, stock.B)];
  check("stock", "stock actions work with the stock client credentials before Kiroshi is involved", stockBefore.every((result) => result.ok), stockBefore);

  browser = await launchChrome({ chrome: options.chrome, port: ports.cdp, profile: join(work, "chrome-profile"), args: [`--host-resolver-rules=MAP kiroshi.lan 127.0.0.1`, `--ignore-certificate-errors-spki-list=${tls.spki}`, `--no-proxy-server`, ...(options["chrome-no-sandbox"] ? ["--no-sandbox"] : [])], logFile: join(out, "logs", "chrome.log") });
  report.versions.chrome = browser.version.Browser;
  page = await openPage(ports.cdp);

  const loopback = await startKiroshi("loopback", { port: ports.loopback, origin: `http://127.0.0.1:${ports.loopback}`, extra: ["--oidc-client-id", "kiroshi-personal"] });
  const alice = await signInChecks(loopback, { area: "loopback", callback: `${loopback.origin}/oauth/callback` });
  const rebound = await request(`${loopback.origin}/api/auth/session`, { headers: { Host: "rebound.example", Authorization: `Bearer ${alice.session}` } });
  check("loopback", "a request naming another host is refused", rebound.status === 421, { status: rebound.status });

  const forwarded = await startForwarded();
  await signInChecks(forwarded, { area: "forwarded", callback: `${forwarded.origin}/oauth/callback`, user: USERS.bob });
  const forwardedLogs = forwarded.logs();
  check("forwarded", "the container's service listened on its own interface and completed the sign-in it received through the forwarded port", forwardedLogs.includes('"host":"0.0.0.0","port":3780') && forwardedLogs.includes('"event":"sign-in-completed"'), { listening: /"event":"listening"[^\n]*/u.exec(forwardedLogs)?.[0] });

  const shared = await startKiroshi("shared", { port: ports.shared, origin: `https://kiroshi.lan:${ports.shared}`, extra: ["--tls-cert", tls.cert, "--tls-key", tls.key, "--oidc-client-id", "kiroshi-shared", "--oidc-client-secret-file", dex.secretFile], ca: tls.ca, address: "127.0.0.1" });
  const sharedSigned = await signInChecks(shared, { area: "shared", callback: `https://kiroshi.lan:${ports.shared}/oauth/callback` });
  const plain = await request(`http://127.0.0.1:${ports.shared}/api/auth/session`, {}).catch((error) => ({ error: error.code ?? error.message }));
  check("shared", "the shared service answers only over HTTPS", plain.error !== undefined || plain.status >= 400, plain);
  const sharedDefaultPair = await api(shared)("pairings", { method: "POST", session: sharedSigned.session, body: { link: pairingLink(serverA), environmentId: serverA.environmentId } });
  check("shared", "shared Controller fails closed on pairing destinations by default before any network activity", sharedDefaultPair.status === 403 && sharedDefaultPair.body?.error?.reason === "destination_not_allowed", sharedDefaultPair.body?.error);
  await stopChild(shared.process);

  await pkceControls(loopback);

  const bob = (await browserSignIn(loopback, USERS.bob)).done.body;
  // A pairing link that another stock client has already used.
  const spentLink = pairingLink(serverA);
  const spender = T3Client.create({ baseUrl: serverA.url });
  await spender.auth.exchangePairingToken(new URLSearchParams(new URL(spentLink).hash.slice(1)).get("token"), { clientLabel: "another-stock-client" });
  await spender.close();
  const pairings = await pairingChecks(loopback, serverA, serverB, stock, alice, bob, spentLink);
  await eventChecks(loopback, serverA, alice, bob);
  await failureChecks(loopback, serverA, serverB, stock, alice, bob, pairings);
  await restartAndSignOutChecks(loopback, serverB, stock, alice, bob);
  await expiryChecks(serverA, serverB, stock);

  const stockAfter = [await stockActions(serverA, stock.A), await stockActions(serverB, stock.B)];
  check("stock", "stock actions still work with the stock client credentials at the end", stockAfter.every((result) => result.ok), stockAfter);
  report.completed = true;
}

/** The report a reviewer reads: the run's inputs, then every check by area with what it observed. */
function renderReport(data) {
  const cell = (value) => String(value).replace(/\|/gu, "\\|").replace(/\n/gu, " ");
  const lines = [
    `# Kiroshi extension sign-in and pairing check: ${data.status}`,
    "",
    `Revision \`${data.revision}\`${data.clean ? "" : " (with uncommitted changes)"}, ${data.passed} checks passed and ${data.failed} failed, from ${data.started} to ${data.finished}.`,
    "",
    `Unmodified T3 Code server \`${data.versions.t3}\` (release ${data.versions.release}), Dex \`${data.versions.dex}\`, ${data.versions.chrome} as the system browser${data.chromeSandbox ? "" : " without its sandbox, which this container cannot provide"}, Node.js ${data.versions.node}. Every account, project and credential is synthetic.`,
    "",
  ];
  if (data.error) lines.push("## Stopped early", "", "```", data.error, "```", "");
  for (const area of [...new Set(data.checks.map((entry) => entry.area))]) {
    lines.push(`## ${area}`, "", "| Result | Check | Observed |", "| --- | --- | --- |");
    for (const entry of data.checks.filter((candidate) => candidate.area === area)) lines.push(`| ${entry.pass ? "pass" : "**FAIL**"} | ${cell(entry.name)} | \`${cell(JSON.stringify(entry.observed)).slice(0, 600)}\` |`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

try {
  await main();
} catch (error) {
  report.error = `${error.name}: ${error.message}\n${error.stack}`;
  say(`ERROR ${error.message}`);
} finally {
  page?.close();
  browser?.stop();
  for (const name of Object.values(names)) {
    try {
      writeFileSync(join(out, "logs", `${name}.log`), run("docker", ["logs", name], { stdio: ["ignore", "pipe", "pipe"] }));
    } catch {}
    if (!options.keep) run("docker", ["rm", "-f", name], { stdio: "ignore" });
  }
  for (const entry of children) await stopChild(entry);
  // The forwarded service wrote its state as this account; everything in the scratch is disposable.
  if (!options.keep) rmSync(work, { recursive: true, force: true });
  report.chromeSandbox = !options["chrome-no-sandbox"];
  report.finished = new Date().toISOString();
  report.passed = results.filter((result) => result.pass).length;
  report.failed = results.filter((result) => !result.pass).length;
  report.status = report.completed && report.failed === 0 && results.length > 0 ? "passed" : "failed";
  writeFileSync(join(out, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, "report.md"), renderReport(report));
  say(`${report.status}: ${report.passed} passed, ${report.failed} failed; evidence in ${out}; scratch ${work}`);
  process.exitCode = report.status === "passed" ? 0 : 1;
}
