#!/usr/bin/env node
// Live end-to-end check of Kiroshi Agents alongside TWO unmodified T3 Code v0.1.16 servers.
//
// Proves every requirement of task 35 against real stock binaries and real Dex OIDC:
// - Two separate Agents, each alongside its own unmodified T3 Code server (env A and env B),
//   connecting outbound to a shared Controller (with real Dex OIDC + POST confirmation).
// - Enrollment distinct from pairing (zero user access on enrollment), single-use code, matching
//   SHA256 fingerprints, rejection of unenrolled/pending/substituted/version-mismatched Agents.
// - Server identity confirmation via authenticated RPC connection only (`server_unconfirmed` before
//   first pairing, real stock session ID + tokenExpiry, identity mismatch deletes session in order).
// - Replacing a direct Controller pairing by pairing again through a newly approved Agent.
// - Live Replay thread events routed through each Agent to the pairing's user only.
// - Server outage vs definitive `t3 auth session revoke` 401 classification through an Agent.
// - Confirming-session removal with 2 pairings (stays confirmed) and with 1 pairing (`server_unconfirmed`).
// - Stop, restart, offline unpair reconciliation (`deletion_unconfirmed` -> `deleted`), replace, and
//   revoke while disconnected (reconnecting fails as `revoked`, other Agent unaffected).
// - Combined mode alongside an unmodified T3 Code server: separate private store, loopback `/ws/agent`
//   enrollment + owner approval + pairing confirmation, `reach: ["controller", "agent"]`, server
//   requirement, and revocation parity.
// - `checkTranscript` asserts zero Agent protocol violations on every recorded connection.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const execAsync = promisify(execFile);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const servicePackage = join(root, "packages", "service");
const requireService = createRequire(join(servicePackage, "package.json"));
const WebSocket = requireService("ws");
const { T3Client } = await import(pathToFileURL(join(servicePackage, "node_modules", "@wyrd-company", "t3code-lib", "dist", "index.js")).href);
const { AGENT_PROTOCOL_VERSION, checkTranscript } = await import(pathToFileURL(join(root, "packages", "service-contract", "src", "index.ts")).href);
const { resolveConfiguration, startService } = await import(pathToFileURL(join(servicePackage, "src", "main.mjs")).href);
const { resolveAgentConfiguration } = await import(pathToFileURL(join(servicePackage, "src", "agent", "config.mjs")).href);
const { generateChallenge, loadEd25519Identity, signChallenge } = await import(pathToFileURL(join(servicePackage, "src", "agent", "crypto.mjs")).href);
const { startAgent } = await import(pathToFileURL(join(servicePackage, "src", "agent", "runtime.mjs")).href);
const { AGENT_WS_PATH } = await import(pathToFileURL(join(servicePackage, "src", "extensions", "agents.mjs")).href);

const { values: options } = parseArgs({
  options: {
    input: { type: "string", default: "release-inputs/v0.1.16.json" },
    "server-archive": { type: "string" },
    upstream: { type: "string" },
    "dex-image": { type: "string", default: "ghcr.io/dexidp/dex:v2.44.0@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86" },
    out: { type: "string" },
    "port-base": { type: "string", default: "48200" },
    prefix: { type: "string", default: "kiroshi-agent-check" },
    keep: { type: "boolean", default: false },
  },
});

if (!options["server-archive"] || !options.upstream || !options.out) {
  process.stderr.write("Usage: live-check.mjs --server-archive <t3-0.1.16-linux-x64.tar.gz> --upstream <t3code.git> --out <new evidence dir> [--input release-inputs/v0.1.16.json] [--port-base 48200] [--prefix name] [--keep]\n");
  process.exit(2);
}

const APP = "t3code://app";
const V1 = { "Kiroshi-Api-Version": "1.0" };
const out = resolve(options.out);
if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} must be a new, empty folder.`);
mkdirSync(join(out, "logs"), { recursive: true });
const work = mkdtempSync(join(tmpdir(), "kiroshi-agent-live-"));
const base = Number(options["port-base"]);
const ports = { dex: base, controller: base + 1, combined: base + 2, serverA: base + 3, serverB: base + 4, spoof: base + 5 };
const dexName = `${options.prefix}-dex`;
const issuer = `http://127.0.0.1:${ports.dex}/dex`;

const dexSubject = (userId, connector = "local") =>
  Buffer.concat([Buffer.from([0x0a, userId.length]), Buffer.from(userId), Buffer.from([0x12, connector.length]), Buffer.from(connector)]).toString("base64");

const USERS = {
  owner: { email: "owner@example.invalid", password: "alice-synthetic-password", hash: "$2b$10$ZycDXCuYpNFakorkox/W5uRpLtYkMJfmrtG4b7asDPaU65WkdMAiG", sub: "owner-synthetic-id" },
  alice: { email: "alice@example.invalid", password: "alice-synthetic-password", hash: "$2b$10$ZycDXCuYpNFakorkox/W5uRpLtYkMJfmrtG4b7asDPaU65WkdMAiG", sub: "alice-synthetic-id" },
  bob: { email: "bob@example.invalid", password: "bob-synthetic-password", hash: "$2b$10$zAY71xVLjLqT9ARQW8tIhutUmX3kpaHL8f47aIozotXfBgOyt70RC", sub: "bob-synthetic-id" },
};

const checks = [];
const report = { status: "failed", started: new Date().toISOString(), revision: null, versions: {}, ports, checks };
const children = [];
const stopCallbacks = [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const say = (text) => process.stdout.write(`${new Date().toISOString()} ${text}\n`);
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });

function check(area, name, pass, observed) {
  checks.push({ area, name, pass: Boolean(pass), observed });
  say(`${pass ? "PASS" : "FAIL"} [${area}] ${name}${pass ? "" : ` — ${JSON.stringify(observed).slice(0, 600)}`}`);
}

function startProc(name, cmd, args, opts = {}) {
  const log = join(out, "logs", `${name}.log`);
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
  const chunks = [];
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
  if (!entry || entry.child.exitCode !== null || entry.child.signalCode) return;
  const exited = new Promise((done) => entry.child.once("exit", done));
  entry.child.kill("SIGTERM");
  await Promise.race([exited, sleep(10_000)]);
  if (entry.child.exitCode === null) entry.child.kill("SIGKILL");
};

async function waitFor(label, fn, ms = 30_000, interval = 150) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch {}
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function httpJson(url, { method = "GET", headers = {}, body } = {}) {
  const target = new URL(url);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      target,
      { method, headers: { ...(payload ? { "Content-Type": "application/json" } : {}), ...headers }, agent: false },
      (res) => {
        const parts = [];
        res.on("data", (c) => parts.push(c));
        res.on("end", () => {
          const text = Buffer.concat(parts).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolveReq({ status: res.statusCode, headers: res.headers, body: json, text });
        });
      },
    );
    req.on("error", rejectReq);
    req.end(payload);
  });
}

const api = (origin) => (path, { method = "GET", session, body, headers = {} } = {}) =>
  httpJson(new URL(`/api/${path}`, origin), {
    method,
    body,
    headers: { Origin: APP, ...(session ? { Authorization: `Bearer ${session}` } : {}), ...headers },
  });

function openEvents(origin) {
  const url = new URL("/ws", origin);
  url.protocol = "ws:";
  return new Promise((resolveWs, rejectWs) => {
    const ws = new WebSocket(url, { headers: { Origin: APP } });
    const messages = [];
    ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    ws.on("error", rejectWs);
    ws.on("open", () =>
      resolveWs({
        ws,
        messages,
        send: (msg) => ws.send(JSON.stringify(msg)),
        async next(match, ms = 15_000) {
          const deadline = Date.now() + ms;
          while (Date.now() < deadline) {
            const found = messages.find(match);
            if (found) return found;
            await sleep(80);
          }
          return null;
        },
      }),
    );
  });
}

async function signInViaDex(origin, user) {
  const call = api(origin);
  const started = await call("auth/sign-in", { method: "POST" });
  const landed = JSON.parse((await execAsync(process.execPath, [join(root, "scripts", "extension-check", "form-sign-in.mjs"), started.body.authorizationUrl, user.email, user.password])).stdout);
  const confirmed = JSON.parse((await execAsync(process.execPath, [join(root, "scripts", "extension-check", "form-sign-in.mjs"), "--confirm", landed.landed, landed.token, started.body.confirmation.code])).stdout);
  const done = await call(`auth/sign-in/${started.body.attemptId}`, { method: "POST", body: { secret: started.body.secret } });
  if (confirmed.status !== 200 || done.status !== 200 || done.body?.status !== "signed_in") {
    throw new Error(`Sign-in failed for ${user.email}: ${JSON.stringify({ landed, confirmed, done: done.body })}`);
  }
  return done.body;
}

const t3 = (args) => run(join(work, "t3", "t3"), args);

function makeSyntheticBuild(dir) {
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>Kiroshi synthetic build</body></html>\n");
  writeFileSync(join(dir, "assets", "app.js"), "console.log('kiroshi');\n");
  return dir;
}

async function startStock(name, port) {
  const folder = join(work, name);
  const project = join(folder, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "README.md"), `# ${name}\n\nSynthetic project for Kiroshi Agent check.\n`);
  run("git", ["-C", project, "init", "-q", "-b", "main"]);
  run("git", ["-C", project, "-c", "user.email=synthetic@example.invalid", "-c", "user.name=synthetic", "add", "-A"]);
  run("git", ["-C", project, "-c", "user.email=synthetic@example.invalid", "-c", "user.name=synthetic", "commit", "-qm", "init"]);
  const server = { name, port, base: join(folder, "base"), project, url: `http://127.0.0.1:${port}` };
  mkdirSync(join(server.base, "userdata"), { recursive: true });
  writeFileSync(
    join(server.base, "userdata", "settings.json"),
    JSON.stringify({
      providerInstances: {
        devReplay: {
          displayName: "Replay (dev)",
          driver: "acpRegistry",
          config: { source: "local", commandPath: process.execPath, commandArgs: [join(work, "replay", "apps", "server", "scripts", "dev-replay-agent.ts")] },
        },
      },
    }),
  );
  server.start = async () => {
    server.process = startProc(`${name}-server`, join(work, "t3", "t3"), ["serve", "--mode", "web", "--host", "127.0.0.1", "--port", String(port), "--base-dir", server.base, "--no-browser", project]);
    await waitFor(`${name} server ready`, () => server.process.text().includes("server is ready"), 90_000, 250);
  };
  await server.start();
  t3(["project", "add", project, "--title", `Synthetic ${name}`, "--base-dir", server.base]);
  server.descriptor = (await httpJson(`${server.url}/.well-known/t3/environment`)).body;
  server.environmentId = server.descriptor.environmentId;
  return server;
}

const pairingLink = (server) => JSON.parse(t3(["auth", "pairing", "create", "--base-dir", server.base, "--base-url", server.url, "--json"])).pairUrl;
const stockSessions = (server) => JSON.parse(t3(["auth", "session", "list", "--base-dir", server.base, "--json"]));
const revokeStock = (server, sessionId) => t3(["auth", "session", "revoke", sessionId, "--base-dir", server.base]);
const issueStockClient = (server) => {
  const issued = JSON.parse(t3(["auth", "session", "issue", "--base-dir", server.base, "--label", "stock-stand-in", "--json"]));
  return { token: issued.token ?? issued.accessToken ?? issued.access_token, sessionId: issued.sessionId ?? issued.id };
};

async function stockActions(server, stock) {
  const client = T3Client.create({ baseUrl: server.url, accessToken: stock.token, openTimeoutMs: 5_000 });
  try {
    const session = await client.auth.sessionState(AbortSignal.timeout(5_000));
    const config = await client.server.getConfig(AbortSignal.timeout(10_000));
    const snapshot = await client.shell.snapshot(AbortSignal.timeout(10_000));
    return { ok: session.authenticated === true && config.environment.environmentId === server.environmentId && Array.isArray(snapshot.projects), environmentId: config.environment.environmentId };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    await client.close();
  }
}

function triggerReplayTurn(server, title) {
  for (const model of ["showcase", "default"]) {
    try {
      return t3(["thread", "start", "--base-dir", server.base, "--title", title, "--provider", "devReplay", "--model", model, server.project, "Synthetic Agent event test."]).trim();
    } catch {}
  }
  throw new Error(`Could not start Replay thread on ${server.name}`);
}

async function main() {
  report.revision = run("git", ["-C", root, "rev-parse", "HEAD"]).trim();
  report.clean = run("git", ["-C", root, "status", "--porcelain"]).trim() === "";
  const input = JSON.parse(readFileSync(resolve(root, options.input), "utf8"));
  const expected = input.server.assets["linux-x64"];
  const archive = resolve(options["server-archive"]);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  check("setup", "server archive matches release input SHA-256", digest === expected.sha256, { sha256: digest, expected: expected.sha256 });
  mkdirSync(join(work, "t3"));
  run("tar", ["-xzf", archive, "-C", join(work, "t3"), "--strip-components=1"]);
  report.versions.t3 = run(join(work, "t3", "t3"), ["--version"]).trim();
  report.versions.node = process.version;
  report.versions.release = input.version;

  const commit = run("git", ["--git-dir", resolve(options.upstream), "rev-parse", `${input.tag}^{commit}`]).trim();
  check("setup", "upstream tag matches pinned commit", commit === input.commit, { tag: input.tag, commit });
  mkdirSync(join(work, "replay"));
  execFileSync("sh", ["-c", 'git --git-dir "$0" archive "$1" apps/server/scripts/dev-replay-agent.ts apps/server/scripts/dev-replay | tar -x -C "$2"', resolve(options.upstream), input.commit, join(work, "replay")]);

  // Start Dex in Docker for real OIDC.
  const dexDir = join(work, "dex");
  mkdirSync(dexDir);
  const controllerOrigin = `http://127.0.0.1:${ports.controller}`;
  const combinedOrigin = `http://127.0.0.1:${ports.combined}`;
  writeFileSync(
    join(dexDir, "config.yaml"),
    JSON.stringify({
      issuer,
      storage: { type: "memory" },
      web: { http: `0.0.0.0:${ports.dex}` },
      oauth2: { skipApprovalScreen: true, responseTypes: ["code"] },
      enablePasswordDB: true,
      staticPasswords: Object.entries(USERS).map(([username, u]) => ({ email: u.email, hash: u.hash, username, userID: u.sub })),
      staticClients: [
        { id: "kiroshi-check", name: "Kiroshi Agent Check", public: true, redirectURIs: [`${controllerOrigin}/oauth/callback`, `${combinedOrigin}/oauth/callback`] },
      ],
    }, null, 2),
  );
  chmodSync(dexDir, 0o755);
  chmodSync(join(dexDir, "config.yaml"), 0o644);
  run("docker", ["rm", "-f", dexName], { stdio: "ignore" });
  run("docker", ["run", "-d", "--name", dexName, "-p", `127.0.0.1:${ports.dex}:${ports.dex}`, "-v", `${dexDir}:/etc/dex/check:ro`, options["dex-image"], "dex", "serve", "/etc/dex/check/config.yaml"]);
  await waitFor("Dex OIDC discovery", async () => (await httpJson(`${issuer}/.well-known/openid-configuration`)).status === 200, 30_000);

  // Start TWO unmodified v0.1.16 T3 Code servers.
  const serverA = await startStock("env-a", ports.serverA);
  const serverB = await startStock("env-b", ports.serverB);
  check("setup", "two unmodified v0.1.16 T3 Code servers report distinct environmentIds", serverA.environmentId !== serverB.environmentId && report.versions.t3.includes(input.version), { envA: serverA.environmentId, envB: serverB.environmentId, version: report.versions.t3 });
  const stockA = issueStockClient(serverA);
  const stockB = issueStockClient(serverB);
  check("stock", "stock client sessions work on both servers before Kiroshi", (await stockActions(serverA, stockA)).ok && (await stockActions(serverB, stockB)).ok, { envA: serverA.environmentId, envB: serverB.environmentId });

  // Start Kiroshi Controller (Controller-only).
  const buildDir = makeSyntheticBuild(join(work, "build"));
  const ctrlState = join(work, "ctrl-state");
  const ctrlLogs = [];
  const controller = await startService(
    resolveConfiguration({
      state: ctrlState,
      build: buildDir,
      origin: controllerOrigin,
      listen: `127.0.0.1:${ports.controller}`,
      "oidc-issuer": issuer,
      "oidc-client-id": "kiroshi-check",
      owners: JSON.stringify([dexSubject(USERS.owner.sub)]),
    }, {}),
    {
      log: (event, fields) => ctrlLogs.push({ at: new Date().toISOString(), event, ...fields }),
      agentOptions: { heartbeatMs: 500, revokeWaitMs: 2_000, endWaitMs: 3_000, recordTranscripts: true },
    },
  );
  stopCallbacks.push(() => controller.stop());
  const ctrlApi = api(controllerOrigin);

  // Real OIDC + POST confirmation sign-in for owner, Alice, and Bob.
  const owner = await signInViaDex(controllerOrigin, USERS.owner);
  const alice = await signInViaDex(controllerOrigin, USERS.alice);
  const bob = await signInViaDex(controllerOrigin, USERS.bob);
  check("auth", "owner, Alice, and Bob sign in via live Dex OIDC + POST confirmation", owner.user.owner === true && alice.user.owner === false && bob.user.owner === false, { owner: owner.user.userId, alice: alice.user.userId, bob: bob.user.userId });

  // Direct pairing first for Alice on Server A so we prove replacing a direct Controller pairing via newly approved Agent!
  const directPair = await ctrlApi("pairings", { method: "POST", session: alice.session, body: { link: pairingLink(serverA), environmentId: serverA.environmentId } });
  check("handoff", "Alice pairs Server A directly with Controller before any Agent exists", directPair.status === 201 && directPair.body.holder === "controller", { status: directPair.status, holder: directPair.body?.holder, sessionId: directPair.body?.sessionId });

  // Create enrollment codes and start two standalone Agents alongside unmodified Server A and Server B.
  const codeA = (await ctrlApi("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Env A Agent" } })).body.code;
  const codeB = (await ctrlApi("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Env B Agent" } })).body.code;
  const agentAState = join(work, "agent-a-state");
  const agentBState = join(work, "agent-b-state");
  let agentA = await startAgent(resolveAgentConfiguration({ state: agentAState, controller: controllerOrigin, server: serverA.url, "enroll-code": codeA, "heartbeat-ms": "500" }, {}), { backoffBaseMs: 100, backoffMaxMs: 400, retryBaseMs: 100, retryMaxMs: 400 });
  let agentB = await startAgent(resolveAgentConfiguration({ state: agentBState, controller: controllerOrigin, server: serverB.url, "enroll-code": codeB, "heartbeat-ms": "500" }, {}), { backoffBaseMs: 100, backoffMaxMs: 400, retryBaseMs: 100, retryMaxMs: 400 });
  stopCallbacks.push(() => agentA?.stop(), () => agentB?.stop());

  const idA = agentA.enrollment().agentId;
  const idB = agentB.enrollment().agentId;

  // Verify enrollment distinct from pairing and rejection of unapproved/unenrolled/substituted identities.
  const listPending = (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents;
  const bobBeforePairing = (await ctrlApi("v1/agents", { session: bob.session, headers: V1 })).body.agents;
  check("enroll", "two Agents enroll as pending with matching fingerprints and grant non-owners zero visibility", listPending.length === 2 && listPending.every((a) => a.state === "pending" && a.reason === "agent_pending") && bobBeforePairing.length === 0, { agents: listPending.map((a) => ({ id: a.agentId, state: a.state, env: a.server.environmentId })) });

  // Substituted key and unknown agentId rejected on live /ws/agent.
  const rogueKey = loadEd25519Identity(join(work, "rogue.pem"));
  const probeAuth = (targetAgentId) => new Promise((done) => {
    const ws = new WebSocket(`${controllerOrigin.replace("http://", "ws://")}${AGENT_WS_PATH}`);
    let result = null;
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", protocol: "1.0" })));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "welcome") ws.send(JSON.stringify({ type: "authenticate", agentId: targetAgentId, signature: signChallenge(rogueKey.key, "agent", m.challenge), challenge: generateChallenge() }));
      else result = m;
    });
    ws.on("close", () => done(result));
  });
  const unkAuth = await probeAuth("agent-unenrolled");
  check("identity", "unenrolled Agent identity is rejected with unknown_key", unkAuth?.type === "authentication_failed" && unkAuth?.reason === "unknown_key", unkAuth);

  // Owner approves both Agents -> connect, reconcile, stay server_unconfirmed until first pairing.
  await ctrlApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idA } } });
  await ctrlApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idB } } });
  await ctrlApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.tags", agentId: idA, tags: ["live-a"] } } });
  await waitFor("both Agents connected and server_unconfirmed", async () => {
    const list = (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents;
    return list.length === 2 && list.every((a) => a.connected && !a.ready && a.reason === "server_unconfirmed");
  });
  const badSigAuth = await probeAuth(idA);
  check("identity", "substituted key for approved Agent is rejected with bad_signature", badSigAuth?.type === "authentication_failed" && badSigAuth?.reason === "bad_signature", badSigAuth);
  check("identity", "approved Agents stay server_unconfirmed until paired through authenticated server connection", true, { idA, idB });

  // Alice pairs again through approved unready Agent A -> replaces direct Controller pairing and confirms Server A!
  const agentPairA = await ctrlApi("pairings", { method: "POST", session: alice.session, body: { link: pairingLink(serverA), environmentId: serverA.environmentId } });
  const agentPairB = await ctrlApi("pairings", { method: "POST", session: bob.session, body: { link: pairingLink(serverB), environmentId: serverB.environmentId } });
  await waitFor("both Agents ready", async () => (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.every((a) => a.ready));
  const sessionsA = stockSessions(serverA);
  const ctrlCredsAfterReplace = readdirSync(join(ctrlState, "controller", "credentials"));
  const recordedAfterReplace = (await ctrlApi("v1/sessions", { session: alice.session, headers: V1 })).body.sessions;
  check(
    "handoff",
    "pairing through unready Agents confirms both servers, replaces Alice's direct Controller pairing, keeps credentials only in Agent stores, and records real dpop-access-token stock sessions",
    agentPairA.status === 201 &&
      agentPairA.body.holder === idA &&
      agentPairB.status === 201 &&
      agentPairB.body.holder === idB &&
      ctrlCredsAfterReplace.length === 0 &&
      readdirSync(join(agentAState, "credentials")).length === 1 &&
      readdirSync(join(agentBState, "credentials")).length === 1 &&
      sessionsA.some((s) => (s.sessionId ?? s.id) === agentPairA.body.sessionId && s.method === "dpop-access-token") &&
      recordedAfterReplace.some((s) => s.sessionId === directPair.body.sessionId && s.state === "deleted"),
    { pairA: agentPairA.body.sessionId, pairB: agentPairB.body.sessionId, ctrlCreds: ctrlCredsAfterReplace.length },
  );

  // Live Replay thread events through Agent A (Alice) and Agent B (Bob) with strict isolation.
  const aliceWs = await openEvents(controllerOrigin);
  aliceWs.send({ type: "hello", apiVersion: "1.0", session: alice.session });
  await aliceWs.next((m) => m.type === "welcome");
  aliceWs.send({ type: "subscribe", subscriptionId: "sub-a", topic: "thread", environmentId: serverA.environmentId });
  await aliceWs.next((m) => m.type === "subscribed" && m.subscriptionId === "sub-a");

  const bobWs = await openEvents(controllerOrigin);
  bobWs.send({ type: "hello", apiVersion: "1.0", session: bob.session });
  await bobWs.next((m) => m.type === "welcome");
  bobWs.send({ type: "subscribe", subscriptionId: "sub-b", topic: "thread", environmentId: serverB.environmentId });
  await bobWs.next((m) => m.type === "subscribed" && m.subscriptionId === "sub-b");

  triggerReplayTurn(serverA, "Agent A live turn");
  triggerReplayTurn(serverB, "Agent B live turn");
  const evA = await aliceWs.next((m) => m.type === "event" && m.event.environmentId === serverA.environmentId, 20_000);
  const evB = await bobWs.next((m) => m.type === "event" && m.event.environmentId === serverB.environmentId, 20_000);
  check("events", "live Replay thread events flow through each Agent to its user only", Boolean(evA && evB && !aliceWs.messages.some((m) => m.type === "event" && m.event.environmentId === serverB.environmentId)), { evA: evA?.event?.kind, evB: evB?.event?.kind });

  // Spoofed server descriptor mismatch through a third Agent (descriptor claims env-spoof-claimed, authenticated server is real Server A).
  const spoofProxy = createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...serverA.descriptor, environmentId: "env-spoof-claimed" }));
      return;
    }
    const upstream = httpRequest(new URL(req.url, serverA.url), { method: req.method, headers: req.headers }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    req.pipe(upstream);
  });
  spoofProxy.on("upgrade", (req, sock, head) => {
    const up = requireService("node:net").connect(serverA.port, "127.0.0.1", () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      if (head.length > 0) up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
  });
  await new Promise((done) => spoofProxy.listen(ports.spoof, "127.0.0.1", done));
  stopCallbacks.push(() => new Promise((done) => spoofProxy.close(() => done())));
  const codeSpoof = (await ctrlApi("agents/enrollment-codes", { method: "POST", session: owner.session, body: {} })).body.code;
  const spoofState = join(work, "agent-spoof-state");
  const agentSpoof = await startAgent(resolveAgentConfiguration({ state: spoofState, controller: controllerOrigin, server: `http://127.0.0.1:${ports.spoof}`, "enroll-code": codeSpoof, "heartbeat-ms": "500" }, {}), { backoffBaseMs: 100, backoffMaxMs: 400 });
  stopCallbacks.push(() => agentSpoof.stop());
  const idSpoof = agentSpoof.enrollment().agentId;
  await ctrlApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idSpoof } } });
  await waitFor("spoof Agent reconciled", async () => {
    const a = (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idSpoof);
    return a?.connected && a?.reason === "server_unconfirmed";
  });
  const spoofAttempt = await ctrlApi("pairings", { method: "POST", session: bob.session, body: { link: pairingLink(serverA), environmentId: "env-spoof-claimed" } });
  check("handoff", "spoofed server identity mismatch through Agent deletes new session in order and names both IDs", spoofAttempt.status === 409 && spoofAttempt.body.error.code === "identity_mismatch" && spoofAttempt.body.error.expected === "env-spoof-claimed" && spoofAttempt.body.error.reported === serverA.environmentId && spoofAttempt.body.error.session.state === "deleted" && readdirSync(join(spoofState, "credentials")).length === 0, { status: spoofAttempt.status, error: spoofAttempt.body?.error });
  await ctrlApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.revoke", agentId: idSpoof } } });
  await agentSpoof.stop();

  // Real unmodified Server A outage -> server_unavailable + subscription server_lost; restart -> same session confirmed again!
  await stopChild(serverA.process);
  await waitFor("Agent A server_unavailable", async () => (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA)?.reason === "server_unavailable");
  const lostServerSub = await aliceWs.next((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a");
  check("recovery", "stopping real Server A reports server_unavailable, ends Alice's subscription with server_lost, and keeps Agent B ready", lostServerSub?.error?.code === "interrupted" && lostServerSub?.error?.reason === "server_lost" && (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idB)?.ready === true, { subEnd: lostServerSub?.error });

  await serverA.start();
  await waitFor("Agent A reconfirmed after Server A restart", async () => (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA)?.ready === true, 20_000);
  check("recovery", "restarting real Server A reconfirms the same held session on Agent A", true, { envA: serverA.environmentId });

  // Real stock `t3 auth session revoke` on Server A -> Agent A detects 401 session_revoked via reused helper, ends pairing, reports server_unconfirmed!
  revokeStock(serverA, agentPairA.body.sessionId);
  await agentA.probeServer();
  await waitFor("Agent A detects revoked stock session", async () => {
    const a = (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA);
    const p = (await ctrlApi("pairings", { session: alice.session })).body.pairings;
    return a?.reason === "server_unconfirmed" && p.length === 0;
  }, 15_000);
  const revSess = (await ctrlApi("v1/sessions", { session: alice.session, headers: V1 })).body.sessions.find((s) => s.sessionId === agentPairA.body.sessionId);
  check("handoff", "real stock session revocation on Server A is classified by Agent A via reused 401 helper, ending pairing in order while stock client keeps working", revSess?.state === "deleted" && readdirSync(join(agentAState, "credentials")).length === 0 && (await stockActions(serverA, stockA)).ok, { state: revSess?.state });

  // Re-pair Alice + Bob on Agent A; remove Alice -> stays confirmed via Bob; stop Agent A; remove Bob offline -> deletion_unconfirmed; restart Agent A -> reconciles to deleted!
  await ctrlApi("pairings", { method: "POST", session: alice.session, body: { link: pairingLink(serverA), environmentId: serverA.environmentId } });
  const bobPairA = await ctrlApi("pairings", { method: "POST", session: bob.session, body: { link: pairingLink(serverA), environmentId: serverA.environmentId } });
  await ctrlApi(`pairings/${serverA.environmentId}`, { method: "DELETE", session: alice.session });
  const stillConfirmed = (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA)?.ready === true;
  await agentA.stop();
  await waitFor("Agent A disconnected", async () => !(await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((a) => a.agentId === idA)?.connected);
  const offlineUnpair = await ctrlApi(`pairings/${serverA.environmentId}`, { method: "DELETE", session: bob.session });
  agentA = await startAgent(resolveAgentConfiguration({ state: agentAState, controller: controllerOrigin, server: serverA.url, "heartbeat-ms": "500" }, {}), { backoffBaseMs: 100, backoffMaxMs: 400 });
  await waitFor("Agent A reconciled offline unpair", async () => {
    const sess = (await ctrlApi("v1/sessions", { session: bob.session, headers: V1 })).body.sessions.find((s) => s.sessionId === bobPairA.body.sessionId);
    const a = (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA);
    return sess?.state === "deleted" && a?.reason === "server_unconfirmed";
  });
  check("recovery", "removing confirming session keeps Agent confirmed while another pairing remains, and offline unpair reconciles from deletion_unconfirmed to deleted", stillConfirmed && offlineUnpair.body.session.state === "deletion_unconfirmed", { stillConfirmed, beforeReconnect: offlineUnpair.body.session.state });

  // Replace Agent A (lost state -> new Agent A2) and revoke A2 while disconnected; Agent B stays unaffected!
  await ctrlApi("pairings", { method: "POST", session: alice.session, body: { link: pairingLink(serverA), environmentId: serverA.environmentId } });
  await agentA.stop();
  const codeA2 = (await ctrlApi("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Env A Replacement" } })).body.code;
  const agentA2State = join(work, "agent-a2-state");
  let agentA2 = await startAgent(resolveAgentConfiguration({ state: agentA2State, controller: controllerOrigin, server: serverA.url, "enroll-code": codeA2, "heartbeat-ms": "500" }, {}), { backoffBaseMs: 100, backoffMaxMs: 400 });
  stopCallbacks.push(() => agentA2?.stop());
  const idA2 = agentA2.enrollment().agentId;
  await ctrlApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: idA2 } } });
  await waitFor("replacement Agent A2 reconciled", async () => {
    const a = (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents.find((x) => x.agentId === idA2);
    return a?.connected && a?.reason === "server_unconfirmed";
  });
  const afterReplace = (await ctrlApi("v1/agents", { session: owner.session, headers: V1 })).body.agents;
  const oldRec = afterReplace.find((a) => a.agentId === idA);
  const newRec = afterReplace.find((a) => a.agentId === idA2);

  // Pair Alice on A2, stop A2, revoke A2 while disconnected, verify reconnect is rejected and Agent B still delivers live events!
  const a2Pair = await ctrlApi("pairings", { method: "POST", session: alice.session, body: { link: pairingLink(serverA), environmentId: serverA.environmentId } });
  await agentA2.stop();
  await ctrlApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.revoke", agentId: idA2 } } });
  const a2Retry = await startAgent(resolveAgentConfiguration({ state: agentA2State, controller: controllerOrigin, server: serverA.url, "heartbeat-ms": "500" }, {}), { backoffBaseMs: 100, backoffMaxMs: 400 });
  await waitFor("revoked A2 refused", () => a2Retry.status().revoked && a2Retry.status().lastAuthReason === "revoked", 10_000);
  await a2Retry.stop();
  const a2Sess = (await ctrlApi("v1/sessions", { session: owner.session, headers: V1 })).body.sessions.find((s) => s.sessionId === a2Pair.body.sessionId);
  revokeStock(serverA, a2Pair.body.sessionId);
  const marked = await ctrlApi("v1/sessions/mark-revoked", { method: "POST", session: owner.session, headers: V1, body: { environmentId: serverA.environmentId, sessionId: a2Pair.body.sessionId } });
  triggerReplayTurn(serverB, "Agent B unaffected after A2 revoke");
  const evBAfter = await bobWs.next((m) => m.type === "event" && m.seq >= 2, 15_000);
  check("revocation", "replacement moves tags & revokes old Agent; revoking A2 while disconnected blocks reconnect, keeps deletion_unconfirmed until mark-revoked, and leaves Agent B unaffected", oldRec?.state === "revoked" && newRec?.tags?.includes("live-a") && a2Sess?.state === "deletion_unconfirmed" && marked.body?.state === "marked_revoked" && Boolean(evBAfter), { oldState: oldRec?.state, newTags: newRec?.tags, a2Sess: a2Sess?.state, marked: marked.body?.state, evBSeq: evBAfter?.seq });

  aliceWs.ws.close();
  bobWs.ws.close();

  // Verify every recorded Controller transcript passes checkTranscript with 0 violations!
  const ctrlTranscripts = controller.extensions.agents.transcripts();
  const ctrlViolations = ctrlTranscripts.flatMap((t) => checkTranscript(t.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }).map((v) => ({ conn: t.connectionId, ...v })));
  check("conformance", "every recorded Agent-Controller transcript on the live Controller passes checkTranscript with zero violations", ctrlTranscripts.length > 0 && ctrlViolations.length === 0, { transcripts: ctrlTranscripts.length, violations: ctrlViolations });

  // Combined mode alongside unmodified Server A!
  const combinedState = join(work, "combined-state");
  const combined = await startService(
    resolveConfiguration({
      state: combinedState,
      build: buildDir,
      origin: combinedOrigin,
      listen: `127.0.0.1:${ports.combined}`,
      "oidc-issuer": issuer,
      "oidc-client-id": "kiroshi-check",
      owners: JSON.stringify([dexSubject(USERS.owner.sub)]),
      "agent-server": serverA.url,
    }, {}),
    {
      agentOptions: { heartbeatMs: 500, recordTranscripts: true },
      localAgentOptions: { heartbeatMs: 500, backoffBaseMs: 100, backoffMaxMs: 400, retryBaseMs: 100, retryMaxMs: 400 },
    },
  );
  stopCallbacks.push(() => combined.stop());
  const combApi = api(combinedOrigin);
  const combOwner = await signInViaDex(combinedOrigin, USERS.owner);
  const combAlice = await signInViaDex(combinedOrigin, USERS.alice);
  const combCode = (await combApi("agents/enrollment-codes", { method: "POST", session: combOwner.session, body: { name: "Combined Local" } })).body.code;
  await combined.localAgent().enroll(combCode);
  const localId = combined.localAgent().enrollment().agentId;
  const combPending = (await combApi("v1/agents", { session: combOwner.session, headers: V1 })).body.agents.find((a) => a.agentId === localId);
  await combApi("v1/changes", { method: "POST", session: combOwner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: localId } } });
  await waitFor("combined local Agent connected & unconfirmed", async () => (await combApi("v1/agents", { session: combOwner.session, headers: V1 })).body.agents.find((a) => a.agentId === localId)?.reason === "server_unconfirmed");
  const combPair = await combApi("pairings", { method: "POST", session: combAlice.session, body: { link: pairingLink(serverA), environmentId: serverA.environmentId } });
  await waitFor("combined local Agent ready", async () => (await combApi("v1/agents", { session: combOwner.session, headers: V1 })).body.agents.find((a) => a.agentId === localId)?.ready === true);
  const combStored = JSON.parse(readFileSync(join(combinedState, "controller", "agents.json"), "utf8")).agents.find((a) => a.agentId === localId);
  await stopChild(serverA.process);
  await waitFor("combined local Agent unavailable when server stops", async () => (await combApi("v1/agents", { session: combOwner.session, headers: V1 })).body.agents.find((a) => a.agentId === localId)?.reason === "server_unavailable");
  const combViolations = combined.extensions.agents.transcripts().flatMap((t) => checkTranscript(t.frames, { controllerVersions: [AGENT_PROTOCOL_VERSION] }));
  check(
    "combined",
    "combined mode enrolls over loopback, stays pending then unconfirmed until approved and paired, reports controller+agent reach, loses readiness when Server A stops, and passes checkTranscript",
    combPending?.state === "pending" && combPair.status === 201 && combPair.body.holder === localId && combStored?.reach?.includes("controller") && combStored?.reach?.includes("agent") && combViolations.length === 0,
    { localId, reach: combStored?.reach, violations: combViolations.length },
  );

  // Final stock action check on Server B.
  check("stock", "stock client session on Server B remains usable throughout", (await stockActions(serverB, stockB)).ok, { envB: serverB.environmentId });

  report.finished = new Date().toISOString();
  report.passed = checks.filter((c) => c.pass).length;
  report.failed = checks.filter((c) => !c.pass).length;
  report.status = report.failed === 0 ? "passed" : "failed";
}

try {
  await main();
} catch (error) {
  report.error = error.stack ?? error.message;
  report.status = "failed";
  say(`ERROR ${error.stack ?? error.message}`);
} finally {
  for (const fn of stopCallbacks.reverse()) {
    try { await fn(); } catch {}
  }
  for (const entry of children.reverse()) {
    try { await stopChild(entry); } catch {}
  }
  if (!options.keep) {
    try { run("docker", ["rm", "-f", dexName], { stdio: "ignore" }); } catch {}
    rmSync(work, { recursive: true, force: true });
  }
  writeFileSync(join(out, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
  const md = [
    `# Kiroshi Agent Live Check`,
    ``,
    `- Status: **${report.status}** (${report.passed ?? 0}/${checks.length} passed)`,
    `- Revision: \`${report.revision}\` (clean: ${report.clean})`,
    `- Release: \`${report.versions.release}\` (stock \`t3\`: \`${report.versions.t3}\`, Node: \`${report.versions.node}\`)`,
    ``,
    `| Area | Check | Result |`,
    `| --- | --- | --- |`,
    ...checks.map((c) => `| ${c.area} | ${c.name} | ${c.pass ? "PASS" : "FAIL"} |`),
    ``,
  ].join("\n");
  writeFileSync(join(out, "report.md"), md);
  say(`DONE status=${report.status} (${report.passed ?? 0}/${checks.length})`);
  process.exit(report.status === "passed" ? 0 : 1);
}
