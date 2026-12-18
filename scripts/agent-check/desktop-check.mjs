#!/usr/bin/env node
// Desktop continuity check for Kiroshi Agents alongside TWO isolated unmodified T3 Code v0.1.16
// servers, with unmodified T3 Code Desktop v0.1.16 loading the signed Kiroshi frontend from one
// stable shared HTTPS Controller (`https://kiroshi.lan:8443`).
//
// Always run under `flock -x /workspace/t3code/kiroshi` when other Desktop runs share this host.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const extCheck = join(root, "scripts", "extension-check");

const { values: options } = parseArgs({
  options: {
    input: { type: "string", default: "release-inputs/v0.1.16.json" },
    kiroshi: { type: "string" },
    image: { type: "string" },
    out: { type: "string" },
    prefix: { type: "string", default: "kiroshi-agent-desktop" },
    "cdp-port": { type: "string", default: "19741" },
    "dex-image": { type: "string", default: "ghcr.io/dexidp/dex:v2.44.0@sha256:5d0656fce7d453c0e3b2706abf40c0d0ce5b371fb0b73b3cf714d05f35fa5f86" },
    "service-image": { type: "string", default: "node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5" },
    node: { type: "string", default: dirname(dirname(process.execPath)) },
    keep: { type: "boolean", default: false },
  },
});

for (const name of ["kiroshi", "image", "out"]) {
  if (!options[name]) {
    process.stderr.write("Usage: desktop-check.mjs --kiroshi <Kiroshi build> --image <signed-check image> --out <new evidence dir> [--input release-inputs/v0.1.16.json] [--prefix name] [--cdp-port 19741] [--keep]\n");
    process.exit(2);
  }
}

const LAN_ORIGIN = "https://kiroshi.lan:8443";
const ISSUER = "https://dex.lan:5556/dex";
const LOCAL_SERVER = "http://127.0.0.1:3790";
const V1 = { "Kiroshi-Api-Version": "1.0" };
const dexSubject = (userId, connector = "local") =>
  Buffer.concat([Buffer.from([0x0a, userId.length]), Buffer.from(userId), Buffer.from([0x12, connector.length]), Buffer.from(connector)]).toString("base64");
const OWNER = { email: "owner@example.invalid", password: "alice-synthetic-password", hash: "$2b$10$ZycDXCuYpNFakorkox/W5uRpLtYkMJfmrtG4b7asDPaU65WkdMAiG", sub: "owner-synthetic-id" };
const ALICE = { email: "alice@example.invalid", password: "alice-synthetic-password", hash: "$2b$10$ZycDXCuYpNFakorkox/W5uRpLtYkMJfmrtG4b7asDPaU65WkdMAiG", sub: "alice-synthetic-id" };
const BUILD_INPUTS = ["derivation", "packages/frontend-extensions", "release-inputs", "scripts/kiroshi-build.mjs", "scripts/change-set.mjs", "scripts/stock-reference.mjs", "scripts/release-input.mjs", "scripts/upstream-build.mjs", "scripts/identity.mjs", "scripts/retention.mjs", "scripts/branding.mjs", "scripts/compare-output.mjs", "packages/service/src/protocol.mjs"];

const out = resolve(options.out);
mkdirSync(join(out, "shots"), { recursive: true });
const work = join(out, "work");
mkdirSync(work, { recursive: true });
const kiroshi = resolve(options.kiroshi);
const environment = new Environment({ prefix: options.prefix, evidence: out });
const names = {
  ...environment.names,
  dex: `${options.prefix}-dex`,
  envB: `${options.prefix}-env-b`,
  agentA: `${options.prefix}-agent-a`,
  agentB: `${options.prefix}-agent-b`,
};
const results = { status: "failed", started: new Date().toISOString(), checks: [] };
const save = () => writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);

let desktop;
let lanHost;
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
  results.provenance = {
    revision,
    clean: git("status", "--porcelain") === "",
    build: { revision: report.kiroshi?.revision, result: report.result, unchangedInputs: changed.length === 0, changedInputs: changed, listing },
    image: { name: options.image, id: run("docker", ["image", "inspect", options.image, "--format", "{{.Id}}"]), labels },
  };
  check("setup", "Kiroshi v0.1.16 build and Desktop/server image match pinned release input", report.result === "passed" && report.input?.version === input.version && changed.length === 0 && listing === "ok" && labels["dev.kiroshi.desktop.sha256"] === input.desktop.assets["linux-x64"].sha256 && labels["dev.kiroshi.server.sha256"] === input.server.assets["linux-x64"].sha256, results.provenance);
}

function writeTls(folder) {
  mkdirSync(folder, { recursive: true });
  const ssl = (args) => run("openssl", args, { cwd: folder });
  ssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=Kiroshi Agent Desktop CA", "-keyout", "ca.key", "-out", "ca.pem"]);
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
  return { ca: join(folder, "ca.pem"), kiroshiCert: join(folder, "kiroshi.pem"), kiroshiKey: join(folder, "kiroshi.key"), dexCert: join(folder, "dex.pem"), dexKey: join(folder, "dex.key") };
}

function writeDex() {
  const folder = join(work, "dex");
  mkdirSync(folder);
  const sharedSecret = randomBytes(24).toString("base64url");
  writeFileSync(
    join(folder, "config.yaml"),
    JSON.stringify({
      issuer: ISSUER,
      storage: { type: "memory" },
      web: { https: "0.0.0.0:5556", tlsCert: "/etc/dex/tls/dex.pem", tlsKey: "/etc/dex/tls/dex.key" },
      oauth2: { skipApprovalScreen: true, responseTypes: ["code"] },
      enablePasswordDB: true,
      staticPasswords: [
        { email: OWNER.email, hash: OWNER.hash, username: "owner", userID: OWNER.sub },
        { email: ALICE.email, hash: ALICE.hash, username: "alice", userID: ALICE.sub },
      ],
      staticClients: [{ id: "kiroshi-shared", name: "Kiroshi shared", secret: sharedSecret, redirectURIs: [`${LAN_ORIGIN}/oauth/callback`] }],
    }, null, 2),
  );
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
  for (const dir of ["state-lan", "logs-lan", "state-agent-a", "state-agent-a2", "state-agent-b", "logs-agent-a", "logs-agent-b", "plugins"]) {
    mkdirSync(join(work, dir), { recursive: true });
    chmodSync(join(work, dir), 0o777);
  }
  const dex = writeDex();

  run("docker", ["network", "create", names.network]);
  // 1. Desktop container (also hosts unmodified Server A on its own loopback 127.0.0.1:3790).
  run("docker", ["run", "-d", "--name", names.desktop, "--network", names.network, "--shm-size=2g", "-p", `127.0.0.1:${options["cdp-port"]}:9223`, ...mounts([[join(root, "scripts", "signed-check", "start.sh"), "/harness/start.sh"], [join(root, "scripts", "signed-check", "desktop.sh"), "/harness/desktop.sh"], [join(work, "fixtures"), "/fixtures"], [options.node, "/opt/node"], [join(kiroshi, "source"), "/work/t3code"], [tls.ca, "/ca/ca.pem"]]), options.image, "/harness/start.sh"]);
  await waitFor(() => environment.exec(names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", "Desktop container did not become ready", 60_000, 500);

  // Configure Replay agent on Desktop's Server A (`127.0.0.1:3790`).
  await waitFor(() => environment.desktopShell(`/opt/node/bin/node -e 'fetch("${LOCAL_SERVER}/.well-known/t3/environment").then((r) => r.json()).then((d) => process.exit(d.label === "synthetic-remote" ? 0 : 1), () => process.exit(1))' && echo ready || true`) === "ready", "Server A did not finish initial setup", 60_000, 500);
  await sleep(1000);
  environment.desktopShell(`mkdir -p /home/t3/remote-env/userdata && cat >/home/t3/remote-env/userdata/settings.json <<'JSON'
{"providerInstances": {"devReplay": {"displayName": "Replay (dev)", "driver": "acpRegistry", "config": {"source": "local", "commandPath": "/opt/node/bin/node", "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]}}}}
JSON
pkill -f '[t]3 serve --port 3790' || true`);
  await sleep(1000);
  run("docker", ["exec", "-d", names.desktop, "bash", "-c", "export DISPLAY=:99; . /tmp/session.env 2>/dev/null; exec /opt/t3-server/t3 serve --port 3790 --host 127.0.0.1 --base-dir /home/t3/remote-env --no-browser /home/t3/remote-sandbox >/tmp/remote-server.log 2>&1"]);
  await waitFor(() => environment.desktopShell("grep -q 'Pairing URL' /tmp/remote-server.log && echo up || true") === "up", "Server A did not restart with Replay agent", 30_000, 500);
  environment.desktopShell("/opt/t3-server/t3 environment name --base-dir /home/t3/remote-env synthetic-remote >/dev/null 2>&1; /opt/t3-server/t3 project add --base-dir /home/t3/remote-env /home/t3/remote-sandbox >/dev/null 2>&1 || true");

  // 2. Second isolated environment container (`env-b`) running its OWN loopback-only unmodified v0.1.16 Server B!
  run("docker", ["run", "-d", "--name", names.envB, "--network", names.network, ...mounts([[options.node, "/opt/node"], [join(kiroshi, "source"), "/work/t3code"]]), options.image, "sleep", "infinity"]);
  environment.exec(names.envB, `mkdir -p /tmp/env-b/userdata /tmp/env-b-proj && git -C /tmp/env-b-proj init -q -b main && echo '# env-b' >/tmp/env-b-proj/README.md && git -C /tmp/env-b-proj -c user.email=s@e.invalid -c user.name=s add -A && git -C /tmp/env-b-proj -c user.email=s@e.invalid -c user.name=s commit -qm init && cat >/tmp/env-b/userdata/settings.json <<'JSON'
{"providerInstances": {"devReplay": {"displayName": "Replay (dev)", "driver": "acpRegistry", "config": {"source": "local", "commandPath": "/opt/node/bin/node", "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]}}}}
JSON`);
  run("docker", ["exec", "-d", names.envB, "bash", "-c", "exec /opt/t3-server/t3 serve --mode web --port 3790 --host 127.0.0.1 --base-dir /tmp/env-b --no-browser /tmp/env-b-proj >/tmp/server-b.log 2>&1"]);
  await waitFor(() => environment.exec(names.envB, "grep -q 'server is ready' /tmp/server-b.log && echo up || true") === "up", "Server B did not start", 45_000, 500);
  environment.exec(names.envB, "/opt/t3-server/t3 environment name --base-dir /tmp/env-b synthetic-env-b >/dev/null 2>&1; /opt/t3-server/t3 project add --base-dir /tmp/env-b /tmp/env-b-proj >/dev/null 2>&1 || true");

  // 3. Dex + Shared HTTPS Controller (`https://kiroshi.lan:8443`).
  run("docker", ["run", "-d", "--name", names.dex, "--network", names.network, "--network-alias", "dex.lan", ...mounts([[dex.folder, "/etc/dex/check"], [tls.dexCert, "/etc/dex/tls/dex.pem"], [tls.dexKey, "/etc/dex/tls/dex.key"]]), options["dex-image"], "dex", "serve", "/etc/dex/check/config.yaml"]);
  run("docker", ["run", "-d", "--name", names.lan, "--network", names.network, "--network-alias", "kiroshi.lan", "--user", "1000:1000", "-e", "NODE_EXTRA_CA_CERTS=/tls/ca.pem", ...mounts([[join(root, "packages", "service"), "/service"], [join(root, "packages", "service-contract"), "/service-contract"], [join(kiroshi, "source", "apps", "web", "dist"), "/builds/kiroshi"], [join(work, "plugins"), "/plugins"], [extCheck, "/extension-check"], [tls.kiroshiCert, "/tls/cert.pem"], [tls.kiroshiKey, "/tls/key.pem"], [tls.ca, "/tls/ca.pem"], [dex.secretFile, "/tls/client-secret"], [join(work, "logs-lan"), "/logs", "rw"], [join(work, "state-lan"), "/state", "rw"]]), options["service-image"], "sleep", "infinity"]);

  // 4. Standalone Agent A (shares desktop's network namespace to reach loopback Server A) and Agent B (shares env-b's network namespace to reach loopback Server B).
  run("docker", ["run", "-d", "--name", names.agentA, "--network", `container:${names.desktop}`, "--user", "1000:1000", "-e", "NODE_EXTRA_CA_CERTS=/tls/ca.pem", ...mounts([[join(root, "packages", "service"), "/service"], [join(root, "packages", "service-contract"), "/service-contract"], [tls.ca, "/tls/ca.pem"], [join(work, "state-agent-a"), "/agent-state", "rw"], [join(work, "state-agent-a2"), "/agent-state-2", "rw"], [join(work, "logs-agent-a"), "/logs", "rw"]]), options["service-image"], "sleep", "infinity"]);
  run("docker", ["run", "-d", "--name", names.agentB, "--network", `container:${names.envB}`, "--user", "1000:1000", "-e", "NODE_EXTRA_CA_CERTS=/tls/ca.pem", ...mounts([[join(root, "packages", "service"), "/service"], [join(root, "packages", "service-contract"), "/service-contract"], [tls.ca, "/tls/ca.pem"], [join(work, "state-agent-b"), "/agent-state", "rw"], [join(work, "logs-agent-b"), "/logs", "rw"]]), options["service-image"], "sleep", "infinity"]);

  await waitFor(() => environment.exec(names.lan, `node -e 'fetch("${ISSUER}/.well-known/openid-configuration").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' && echo up || true`) === "up", "Dex did not start over HTTPS", 30_000, 500);
  lanHost = new ServiceHost(environment, { container: names.lan, origin: LAN_ORIGIN, listen: "0.0.0.0:8443", controlBase: 4500, label: "lan", tls: true });
  lanProcess = lanHost.start({
    build: "/builds/kiroshi",
    extra: ["--oidc-issuer", ISSUER, "--oidc-client-id", "kiroshi-shared", "--oidc-client-secret-file", "/tls/client-secret", "--owners", JSON.stringify([dexSubject(OWNER.sub)])],
  });
  const lanReady = await lanHost.ready(lanProcess, "ready");
  await lanHost.ready(lanProcess);
  lanFingerprint = lanReady.fingerprint;
  check("setup", "shared HTTPS Controller serves signed frontend on https://kiroshi.lan:8443 with live HTTPS Dex and service owner configured", lanReady.origin === LAN_ORIGIN && lanReady.signIn?.issuer === ISSUER, { origin: lanReady.origin, fingerprint: lanFingerprint });

  const { chromium } = await import(join(kiroshi, "source", "apps", "web", "node_modules", "playwright", "index.mjs"));
  desktop = new Desktop(environment, { cdp: `http://127.0.0.1:${options["cdp-port"]}`, chromium, switches: [] });
  await desktop.launch();
}

const inWindow = (fn, arg) => desktop.evaluate(fn, arg, 30_000);
const windowApi = (path, { method = "GET", session, body, headers = {} } = {}) =>
  inWindow(
    async ({ path: route, method: verb, session: credential, body: payload, headers: extra }) => {
      const config = await (await fetch("/kiroshi-config.json")).json();
      const response = await fetch(new URL(route, config.apiUrl), {
        method: verb,
        headers: {
          ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
          ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
          ...extra,
        },
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
      });
      return { origin: location.origin, apiUrl: config.apiUrl, status: response.status, body: await response.json().catch(() => null) };
    },
    { path, method, session, body, headers },
  );

const windowSocket = (session) =>
  inWindow(async (credential) => {
    const config = await (await fetch("/kiroshi-config.json")).json();
    const state = { messages: [], closed: null };
    window.__agentCheckSocket = state;
    const socket = new WebSocket(config.eventsUrl);
    window.__agentCheckSocketHandle = socket;
    socket.onmessage = (event) => state.messages.push(JSON.parse(event.data));
    socket.onclose = (event) => (state.closed = { code: event.code });
    await new Promise((done, fail) => {
      socket.onopen = done;
      socket.onerror = () => fail(new Error("WSS failed to open"));
    });
    socket.send(JSON.stringify({ type: "hello", apiVersion: "1.0", session: credential }));
    for (let i = 0; i < 50 && state.messages.length === 0; i += 1) await new Promise((done) => setTimeout(done, 100));
    return { eventsUrl: config.eventsUrl, first: state.messages[0] ?? null };
  }, session);

const windowSubscribe = (subscriptionId, environmentId) =>
  inWindow(
    async ({ subscriptionId: id, environmentId: envId }) => {
      const state = window.__agentCheckSocket;
      window.__agentCheckSocketHandle.send(JSON.stringify({ type: "subscribe", subscriptionId: id, topic: "thread", environmentId: envId }));
      for (let i = 0; i < 100; i += 1) {
        const msg = state.messages.find((m) => (m.type === "subscribed" || m.type === "subscription_ended") && m.subscriptionId === id);
        if (msg) return msg;
        await new Promise((done) => setTimeout(done, 100));
      }
      return null;
    },
    { subscriptionId, environmentId },
  );

const socketMessages = () => inWindow(() => window.__agentCheckSocket?.messages ?? []);

async function signInUser(user) {
  const started = await windowApi("auth/sign-in", { method: "POST" });
  const landed = JSON.parse(environment.exec(names.lan, `node /extension-check/form-sign-in.mjs '${started.body.authorizationUrl}' '${user.email}' '${user.password}'`));
  const confirmed = JSON.parse(environment.exec(names.lan, `node /extension-check/form-sign-in.mjs --confirm '${landed.landed}' '${landed.token}' '${started.body.confirmation.code}'`));
  const done = await windowApi(`auth/sign-in/${started.body.attemptId}`, { method: "POST", body: { secret: started.body.secret } });
  if (confirmed.status !== 200 || done.status !== 200 || done.body?.status !== "signed_in") {
    throw new Error(`Sign-in failed for ${user.email}: ${JSON.stringify({ landed, confirmed, done })}`);
  }
  return done.body;
}

function startAgentInContainer(container, { stateDir, code, logName }) {
  const codeFlag = code ? `--enroll-code '${code}'` : "";
  run("docker", [
    "exec",
    "-d",
    container,
    "sh",
    "-c",
    `echo $$ >/logs/${logName}.pid; exec node /service/bin/kiroshi-service.mjs agent --state ${stateDir} --controller ${LAN_ORIGIN} --server ${LOCAL_SERVER} ${codeFlag} --ca-cert /tls/ca.pem --heartbeat-ms 1000 >/logs/${logName}.log 2>&1`,
  ]);
}

function stopAgentInContainer(container, logName) {
  environment.exec(container, `if [ -f /logs/${logName}.pid ]; then kill $(cat /logs/${logName}.pid) 2>/dev/null || true; rm -f /logs/${logName}.pid; fi`);
}

function triggerServerA(title) {
  for (const model of ["showcase", "default"]) {
    try {
      return environment.desktopShell(`/opt/t3-server/t3 thread start --base-dir /home/t3/remote-env --title '${title}' --provider devReplay --model ${model} /home/t3/remote-sandbox 'Agent A desktop continuity check.'`);
    } catch {}
  }
  throw new Error("Could not start Replay thread on Server A");
}

function triggerServerB(title) {
  for (const model of ["showcase", "default"]) {
    try {
      return environment.exec(names.envB, `/opt/t3-server/t3 thread start --base-dir /tmp/env-b --title '${title}' --provider devReplay --model ${model} /tmp/env-b-proj 'Agent B desktop continuity check.'`);
    } catch {}
  }
  throw new Error("Could not start Replay thread on Server B");
}

async function verifyDesktopContinuity(area, label, stock, expectedTimeOrigin, expectedInstance) {
  const state = await desktop.state();
  const workResult = await checkWork(desktop, stock);
  const typed = await terminalTakesInput(desktop, stock, label);
  const ctrlStatus = lanHost.control(lanProcess, "GET", "/status");
  const shot = environment.screenshot(`${area}-${label}`);
  check(
    area,
    `Desktop keeps signed frontend from same Controller (${label}) without reload while stock work stays usable`,
    state.customFrontend === true &&
      state.timeOrigin === expectedTimeOrigin &&
      ctrlStatus.instance === expectedInstance &&
      ctrlStatus.watches.open >= 1 &&
      workResult.passed &&
      typed.ok,
    { timeOrigin: state.timeOrigin, expectedTimeOrigin, instance: ctrlStatus.instance, watchesOpen: ctrlStatus.watches.open, stockPassed: workResult.passed, terminalOk: typed.ok },
    shot,
  );
}

async function main() {
  provenance();
  await setup();

  // Set up bundled Desktop with synthetic project.
  const page = desktop.page;
  await waitFor(async () => (await desktop.state()).hash === "#/welcome", "Desktop did not open welcome route");
  await page.getByText("Skip for now").click();
  await page.getByRole("button", { name: "Start without an agent" }).click();
  await page.getByRole("button", { name: "Add project" }).first().click();
  await page.getByText("Local folder", { exact: true }).click();
  const field = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
  await field.fill("~/project/");
  await sleep(800);
  await field.press("Enter");
  await waitFor(async () => /^#\/draft\//u.test((await desktop.state()).hash), "Project did not open a draft");
  await go(page, "#/");
  await sleep(1000);

  // Switch Desktop to the shared HTTPS Controller (`https://kiroshi.lan:8443`) with fingerprint approval.
  const since = Date.now();
  const prevOrigin = (await desktop.state()).timeOrigin;
  const picker = await desktop.choose(LAN_ORIGIN, { shot: "choose-shared-controller", accept: true });
  const load = await desktop.waitUsable(since, { kind: "kiroshi", after: prevOrigin });
  const retention = await desktop.waitRetention();
  const stableTimeOrigin = load.state.timeOrigin;
  const stableInstance = lanHost.control(lanProcess, "GET", "/status").instance;
  const savedSource = desktop.savedSource();
  const savedFingerprint = savedSource?.publicKey ? createHash("sha256").update(savedSource.publicKey).digest("hex").slice(0, 24).replace(/.{4}(?=.)/gu, "$& ") : null;
  check(
    "desktop",
    "Desktop trusts shared HTTPS Controller fingerprint and loads signed Kiroshi frontend without Kiroshi sign-in",
    Boolean(picker.dialog !== null && savedFingerprint === lanFingerprint && load.usable && load.state.customFrontend && retention.state === "complete"),
    { dialogShown: picker.dialog !== null, savedFingerprint, lanFingerprint, timeOrigin: stableTimeOrigin, instance: stableInstance },
    environment.screenshot("controller-loaded"),
  );

  // Build stock work BEFORE Kiroshi sign-in or Agent enrollment.
  const stock = await buildWork(desktop, "agent");
  await verifyDesktopContinuity("stock", "before-agents", stock, stableTimeOrigin, stableInstance);

  // Sign in owner and Alice from Desktop's window via real HTTPS Dex + code-in-browser POST confirmation.
  const owner = await signInUser(OWNER);
  const alice = await signInUser(ALICE);
  check("auth", "owner and Alice sign in from Desktop window via real HTTPS Dex + POST confirmation", owner.user.owner === true && alice.user.owner === false, { owner: owner.user.email, alice: alice.user.email });

  // Read distinct environmentIds from the two isolated loopback-only v0.1.16 servers.
  const envA = environment.desktopShell(`/opt/node/bin/node -e 'fetch("${LOCAL_SERVER}/.well-known/t3/environment").then((r) => r.json()).then((d) => process.stdout.write(d.environmentId))'`);
  const envB = environment.exec(names.envB, `/opt/node/bin/node -e 'fetch("${LOCAL_SERVER}/.well-known/t3/environment").then((r) => r.json()).then((d) => process.stdout.write(d.environmentId))'`);
  check("agents", "two isolated unmodified v0.1.16 servers report distinct environmentIds", envA && envB && envA !== envB, { envA, envB });

  // Create enrollment codes and start standalone Agent A and Agent B alongside their loopback-only servers.
  const codeA = (await windowApi("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Env A Agent" } })).body.code;
  const codeB = (await windowApi("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Env B Agent" } })).body.code;
  startAgentInContainer(names.agentA, { stateDir: "/agent-state", code: codeA, logName: "agent-a-1" });
  startAgentInContainer(names.agentB, { stateDir: "/agent-state", code: codeB, logName: "agent-b-1" });

  const pendingList = await waitFor(async () => {
    const resp = await windowApi("v1/agents", { session: owner.session, headers: V1 });
    return resp.body?.agents?.length === 2 ? resp.body.agents : null;
  }, "both Agents did not enroll", 30_000, 300);
  const recA = pendingList.find((a) => a.server.environmentId === envA);
  const recB = pendingList.find((a) => a.server.environmentId === envB);
  const fpA = environment.exec(names.agentA, "node /service/bin/kiroshi-service.mjs fingerprint --state /agent-state");
  const fpB = environment.exec(names.agentB, "node /service/bin/kiroshi-service.mjs fingerprint --state /agent-state");
  check("agents", "both isolated Agents enroll over WSS with matching fingerprints and stay pending until approved", Boolean(recA && recB && recA.state === "pending" && recB.state === "pending" && fpA.includes(recA.fingerprint) && fpB.includes(recB.fingerprint)), { idA: recA?.agentId, idB: recB?.agentId });

  // Approve both Agents -> both connect, reconcile, and stay server_unconfirmed until paired!
  await windowApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: recA.agentId } } });
  await windowApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: recB.agentId } } });
  await waitFor(async () => {
    const list = (await windowApi("v1/agents", { session: owner.session, headers: V1 })).body?.agents ?? [];
    return list.length === 2 && list.every((a) => a.connected && a.reason === "server_unconfirmed");
  }, "approved Agents did not connect and reconcile", 30_000, 300);

  // Pair Alice with Server A and Server B through their unready Agents directly from the Desktop window!
  const linkA = JSON.parse(environment.desktopShell(`/opt/t3-server/t3 auth pairing create --base-dir /home/t3/remote-env --base-url ${LOCAL_SERVER} --json`)).pairUrl;
  const linkB = JSON.parse(environment.exec(names.envB, `/opt/t3-server/t3 auth pairing create --base-dir /tmp/env-b --base-url ${LOCAL_SERVER} --json`)).pairUrl;
  const pairA = await windowApi("pairings", { method: "POST", session: alice.session, body: { link: linkA, environmentId: envA } });
  const pairB = await windowApi("pairings", { method: "POST", session: alice.session, body: { link: linkB, environmentId: envB } });
  await waitFor(async () => ((await windowApi("v1/agents", { session: owner.session, headers: V1 })).body?.agents ?? []).every((a) => a.ready), "Agents did not become ready after pairing", 20_000, 300);
  check("agents", "Desktop window pairs both loopback-only servers through their Agents and both become ready", pairA.status === 201 && pairA.body.holder === recA.agentId && pairB.status === 201 && pairB.body.holder === recB.agentId, { pairA: pairA.body?.holder, pairB: pairB.body?.holder });

  // Open WSS event subscription in Desktop window for BOTH servers and verify live events via their Agents!
  const opened = await windowSocket(alice.session);
  const subA = await windowSubscribe("sub-a", envA);
  const subB = await windowSubscribe("sub-b", envB);
  triggerServerA("Desktop Agent A event");
  triggerServerB("Desktop Agent B event");
  const gotBoth = await waitFor(async () => {
    const msgs = await socketMessages();
    const hasA = msgs.some((m) => m.type === "event" && m.subscriptionId === "sub-a" && m.event?.environmentId === envA);
    const hasB = msgs.some((m) => m.type === "event" && m.subscriptionId === "sub-b" && m.event?.environmentId === envB);
    return hasA && hasB;
  }, "live events from Agent A and Agent B did not arrive in Desktop window", 25_000, 300);
  check("events", "live Replay thread events from both isolated servers reach the Desktop window over WSS via their Agents", opened.first?.type === "welcome" && subA?.type === "subscribed" && subB?.type === "subscribed" && gotBoth, { eventsUrl: opened.eventsUrl });

  // Stop Agent A while Agent B stays connected; verify Agent A disconnects, Agent B keeps streaming, Desktop stays untouched!
  stopAgentInContainer(names.agentA, "agent-a-1");
  await waitFor(async () => {
    const a = ((await windowApi("v1/agents", { session: owner.session, headers: V1 })).body?.agents ?? []).find((x) => x.agentId === recA.agentId);
    return a && !a.connected && a.reason === "agent_disconnected";
  }, "Controller did not report Agent A disconnected", 20_000, 300);
  const subAEnded = (await socketMessages()).find((m) => m.type === "subscription_ended" && m.subscriptionId === "sub-a");
  const beforeBCount = (await socketMessages()).filter((m) => m.type === "event" && m.subscriptionId === "sub-b").length;
  triggerServerB("Agent B live during Agent A outage");
  const gotBDuringOutage = await waitFor(async () => (await socketMessages()).filter((m) => m.type === "event" && m.subscriptionId === "sub-b").length > beforeBCount, "Agent B event did not arrive during Agent A outage", 20_000, 300);
  check("continuity", "stopping Agent A ends only Agent A's subscription (connection_lost) while Agent B stays ready and delivers live events", subAEnded?.error?.reason === "connection_lost" && gotBDuringOutage, { subAEnded: subAEnded?.error, gotBDuringOutage });
  await verifyDesktopContinuity("continuity", "after-agent-a-stopped", stock, stableTimeOrigin, stableInstance);

  // Restart Agent A -> reconnects and reconfirms automatically!
  startAgentInContainer(names.agentA, { stateDir: "/agent-state", logName: "agent-a-restarted" });
  await waitFor(async () => ((await windowApi("v1/agents", { session: owner.session, headers: V1 })).body?.agents ?? []).find((x) => x.agentId === recA.agentId)?.ready === true, "Restarted Agent A did not recover", 25_000, 300);
  check("continuity", "restarting Agent A recovers its connection and confirms Server A automatically", true, { agentId: recA.agentId });

  // Replace Agent A (new state, new key, approve replacement -> old Agent A revoked) and revoke replacement while disconnected!
  stopAgentInContainer(names.agentA, "agent-a-restarted");
  const codeA2 = (await windowApi("agents/enrollment-codes", { method: "POST", session: owner.session, body: { name: "Env A Replaced" } })).body.code;
  startAgentInContainer(names.agentA, { stateDir: "/agent-state-2", code: codeA2, logName: "agent-a-2" });
  const recA2 = await waitFor(async () => {
    const list = (await windowApi("v1/agents", { session: owner.session, headers: V1 })).body?.agents ?? [];
    return list.find((a) => a.state === "pending" && a.server.environmentId === envA) ?? null;
  }, "replacement Agent A2 did not enroll", 25_000, 300);
  await windowApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.approve", agentId: recA2.agentId } } });
  await waitFor(async () => ((await windowApi("v1/agents", { session: owner.session, headers: V1 })).body?.agents ?? []).find((x) => x.agentId === recA2.agentId)?.connected === true, "replacement Agent A2 did not connect", 25_000, 300);
  stopAgentInContainer(names.agentA, "agent-a-2");
  await windowApi("v1/changes", { method: "POST", session: owner.session, headers: V1, body: { change: { kind: "agent.revoke", agentId: recA2.agentId } } });
  // Restart revoked A2 and verify it stays revoked and never reconnects.
  startAgentInContainer(names.agentA, { stateDir: "/agent-state-2", logName: "agent-a-2-revoked-retry" });
  await sleep(2000);
  const finalAgents = (await windowApi("v1/agents", { session: owner.session, headers: V1 })).body.agents;
  const finalA = finalAgents.find((a) => a.agentId === recA.agentId);
  const finalA2 = finalAgents.find((a) => a.agentId === recA2.agentId);
  const finalB = finalAgents.find((a) => a.agentId === recB.agentId);
  check("continuity", "replacing and revoking Agent A while disconnected blocks reconnect and leaves Agent B ready", finalA?.state === "revoked" && finalA2?.state === "revoked" && !finalA2?.connected && finalB?.ready === true, { finalA: finalA?.state, finalA2: { state: finalA2?.state, connected: finalA2?.connected }, finalB: { state: finalB?.state, ready: finalB?.ready } });
  await verifyDesktopContinuity("continuity", "after-agent-replace-and-revoke", stock, stableTimeOrigin, stableInstance);

  results.finished = new Date().toISOString();
  results.passed = results.checks.filter((c) => c.pass).length;
  results.failed = results.checks.filter((c) => !c.pass).length;
  results.status = results.failed === 0 ? "passed" : "failed";
  save();
}

try {
  await main();
} catch (error) {
  results.error = error.stack ?? error.message;
  results.status = "failed";
  save();
  process.stderr.write(`ERROR: ${error.stack ?? error.message}\n`);
} finally {
  try { await desktop?.close(); } catch {}
  try { lanHost?.stop(lanProcess); } catch {}
  if (!options.keep) {
    for (const name of [names.agentA, names.agentB, names.envB, names.dex, names.lan, names.loop, names.desktop]) {
      try { execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" }); } catch {}
    }
    try { execFileSync("docker", ["network", "rm", names.network], { stdio: "ignore" }); } catch {}
  }
  const md = [
    `# Kiroshi Agent Desktop Continuity Check`,
    ``,
    `- Status: **${results.status}** (${results.passed ?? 0}/${results.checks.length} passed)`,
    `- Revision: \`${results.provenance?.revision ?? "unknown"}\` (clean: ${results.provenance?.clean})`,
    `- Controller origin: \`${LAN_ORIGIN}\``,
    ``,
    `| Area | Check | Result |`,
    `| --- | --- | --- |`,
    ...results.checks.map((c) => `| ${c.area} | ${c.name} | ${c.pass ? "PASS" : "FAIL"} |`),
    ``,
  ].join("\n");
  writeFileSync(join(out, "report.md"), md);
  process.stdout.write(`DONE status=${results.status} (${results.passed ?? 0}/${results.checks.length})\n`);
  process.exit(results.status === "passed" ? 0 : 1);
}
