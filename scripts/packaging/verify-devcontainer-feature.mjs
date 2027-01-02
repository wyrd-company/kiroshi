#!/usr/bin/env node
// Live Docker verification suite for the Kiroshi Dev Container Feature
// (`packaging/devcontainer-feature/src/kiroshi/`) on the s6-overlay base image it requires.
//
// Usage: verify-devcontainer-feature.mjs [install|cli|combined|agent]
//
// Without an argument the parts run at the same time, each with its own stand-in npm registry,
// network, containers and volumes:
//   - install: options, refusals and the files the installer writes; the service user's environment;
//     a changed user ID; the update command's refusals and its report of a release that cannot start.
//   - cli: the user guide's combined-mode setup, built, started and rebuilt by the Dev Container CLI.
//   - combined: OIDC sign-in, local Agent, paired stateful plugin (`example.memo@1.0.0`), crash
//     recovery, intentional stop, an update in the running container, and a rebuild.
//   - agent: an Agent-only container on a shared Controller, automatic enrollment request, a release that
//     does not start and is taken back, also without a network, an update from the Controller, updates by
//     hand of a running and a stopped service, a changed user ID, and a rebuild, with the same Agent
//     identity and plugin state throughout.
//
// Cleans up EVERY container, image, volume, network, and temp directory it creates.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { fetchAsset, openWatch } from "../../packages/service/test/support/desktop.mjs";
import { buildKiroshiImage } from "./build-image.mjs";
import { packKiroshiNpm } from "./pack-npm.mjs";
import { FEATURE_BASE_IMAGE } from "./stand-in-npm-registry.mjs";
import { writeSyntheticMemoPlugin } from "./synthetic-t3-server.mjs";

const PARTS = ["install", "cli", "combined", "agent"];
const part = process.argv[2] ?? null;
if (part === null) {
  const codes = await Promise.all(
    PARTS.map(
      (name) =>
        new Promise((done) => {
          const child = spawn(process.execPath, [fileURLToPath(import.meta.url), name], { stdio: ["ignore", "pipe", "pipe"] });
          for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
            from.on("data", (chunk) => to.write(String(chunk).replace(/^(?=.)/gmu, `[${name}] `)));
          }
          child.on("close", (code) => done(code));
        }),
    ),
  );
  const failed = PARTS.filter((_, index) => codes[index] !== 0);
  console.log(failed.length === 0 ? "ALL DEV CONTAINER FEATURE VERIFICATION CHECKS PASSED" : `FAILED: ${failed.join(", ")}`);
  process.exit(failed.length === 0 ? 0 : 1);
}
if (!PARTS.includes(part)) {
  console.error(`Unknown part ${JSON.stringify(part)}. Expected ${PARTS.join(", ")}.`);
  process.exit(2);
}

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FEATURE_SRC = join(REPO_ROOT, "packaging", "devcontainer-feature", "src", "kiroshi");
const RELEASE_INPUT = join(REPO_ROOT, "release-inputs", "v0.1.18.json");
const SYNTHETIC_T3_SCRIPT = join(REPO_ROOT, "scripts", "packaging", "synthetic-t3-server.mjs");
const runId = randomBytes(4).toString("hex");
const scratch = mkdtempSync(join(tmpdir(), `kiroshi-feature-verify-${runId}-`));

let failed = true;
const createdContainers = [];
const createdVolumes = [];
const createdNetworks = [];
const createdImages = [];

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const freePort = () =>
  new Promise((done) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

async function waitUntil(fn, label, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastErr = error;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

function makeSyntheticDist(dir, marker) {
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), `<!doctype html><html><head><title>Kiroshi (Beta)</title></head><body>${marker}</body></html>\n`);
  writeFileSync(
    join(dir, "NOTICE.txt"),
    "Kiroshi is an unofficial build of the T3 Code web app and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.\n\nMIT License\n\nCopyright (c) T3 Tools, Inc.\n",
  );
  return dir;
}

const CLIENT_HELPERS = `
async function apiCall(origin, path, { method = "GET", session = null, body = null, v1 = false, version = v1 ? "1.0" : null } = {}) {
  const headers = { Origin: "t3code://app" };
  if (session) headers.Authorization = "Bearer " + session;
  if (version) headers["Kiroshi-Api-Version"] = version;
  if (body !== null) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + "/api/" + path.replace(/^\\//, ""), {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
async function applyChange(origin, session, change) {
  const first = await apiCall(origin, "v1/changes", { method: "POST", session, v1: true, body: { change } });
  if (first.status === 200 && first.body?.outcome === "confirmation_required") {
    return apiCall(origin, "v1/changes", { method: "POST", session, v1: true, body: { change, confirm: first.body.exposure } });
  }
  return first;
}
async function oidcSignIn(origin) {
  const post = async (path, body) => (await fetch(origin + "/api/" + path, {
    method: "POST",
    headers: { Origin: "t3code://app", "Kiroshi-Api-Version": "1.2", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })).json();
  const { attemptId, secret, authorizationUrl } = await post("auth/sign-in", { client: "desktop" });
  const back = (await fetch(authorizationUrl, { redirect: "manual" })).headers.get("location");
  const returnValue = /kiroshi-signin:[^.]+[.]([^"]+)"/.exec(await (await fetch(back)).text())[1];
  const done = await post("auth/sign-in/" + attemptId, { secret, returnValue });
  if (!done.session) throw new Error("OIDC sign-in gave no session: " + JSON.stringify(done));
  return done.session;
}
`;

const DEVCONTAINER_CLI = "0.93.0";
const USER = "vscode";
const SERVICE = "/run/service/kiroshi";
// The base image has no Node.js, so the checks use the one the Feature provides.
const NODE = part === "agent" ? "/opt/kiroshi/current/node" : `/home/${USER}/.local/share/kiroshi/current/node`;
let registryProcess = null;
let registryUrl = null;

/** The devcontainers check that no user may run arbitrary commands through sudo. */
const checkSudo = (tag) => execFileAsync("bash", [join(REPO_ROOT, "scripts", "packaging", "check-sudo-no-all.sh"), tag]);

/** Builds a Dev Container image on the s6-overlay base with the Feature's own `install.sh`. */
async function buildFeatureImage({ tag, options, before = "", after = "" }) {
  const ctx = mkdtempSync(join(scratch, "devc-ctx-"));
  cpSync(FEATURE_SRC, join(ctx, "feature"), { recursive: true });
  const env = Object.entries({ _REMOTE_USER: USER, NPMREGISTRY: registryUrl, ...options })
    .map(([k, v]) => `${k}='${v}'`)
    .join(" ");
  writeFileSync(
    join(ctx, "Dockerfile"),
    `FROM ${FEATURE_BASE_IMAGE}
${before}
COPY feature/ /tmp/feature/
RUN ${env} /tmp/feature/install.sh && rm -rf /tmp/feature
${after}
`,
  );
  createdImages.push(tag);
  await execFileAsync("docker", ["build", "-q", "-t", tag, ctx], { maxBuffer: 64 * 1024 * 1024 });
  await checkSudo(tag);
}

/** Runs a command as the development user and returns its result without throwing. */
const asUser = (name, ...args) => spawnSync("docker", ["exec", "-u", USER, name, ...args], { encoding: "utf8" });
const execUser = (name, ...args) => docker("exec", "-u", USER, name, ...args);
const sudoS6 = (name, ...args) => execUser(name, "sudo", "-n", `/command/${args[0]}`, ...args.slice(1), SERVICE);
/** PID and version of the Kiroshi process that s6 runs, or null. */
function serviceProcess(name) {
  const res = asUser(name, "pgrep", "-af", "^/[^ ]*/kiroshi/versions/[^/ ]+/node [^ ]+ run( |$)");
  const lines = res.stdout.trim().split("\n").filter((line) => line && !line.includes("pgrep"));
  assert.ok(lines.length <= 1, `expected one Kiroshi service, got:\n${res.stdout}`);
  const match = /^(\d+) .*\/versions\/([^/]+)\/node /u.exec(lines[0] ?? "");
  return match ? { pid: Number(match[1]), version: match[2] } : null;
}

/** Builds and starts the user guide's combined-mode container with the Dev Container CLI, then rebuilds it. */
async function verifyCli({ version }) {
  const workspace = join(scratch, "workspace");
  mkdirSync(join(workspace, ".devcontainer"), { recursive: true });
  cpSync(FEATURE_SRC, join(workspace, ".devcontainer", "kiroshi"), { recursive: true });
  const guide = readFileSync(join(REPO_ROOT, "docs", "user", "devcontainer.md"), "utf8");
  const config = JSON.parse(/```json\n([\s\S]*?)```/u.exec(guide)[1]);
  const [options] = Object.values(config.features);
  assert.equal(options.role, "combined");
  assert.equal(options.owners, "<owner-subject>");
  config.features = {
    "./kiroshi": { ...options, version, npmRegistry: registryUrl, owners: "sample-owner, sample|two", pairingOrigins: "https://sample.lan:3773,http://[::1]:3773" },
  };
  // One of the user's own settings, on top of the options.
  config.containerEnv = { KIROSHI_SESSION_TTL: "1h" };
  writeFileSync(join(workspace, ".devcontainer", "devcontainer.json"), JSON.stringify(config));
  const up = async (...args) => {
    const { stdout } = await execFileAsync(
      "npm",
      ["exec", "--yes", "--ignore-scripts", `--package=@devcontainers/cli@${DEVCONTAINER_CLI}`, "--", "devcontainer", "up", "--workspace-folder", workspace, ...args],
      { cwd: scratch, maxBuffer: 64 * 1024 * 1024 },
    ).catch((error) => assert.fail(`devcontainer up failed:\n${error.stdout}${error.stderr}`.slice(-6000)));
    const { containerId } = JSON.parse(stdout.trim().split("\n").at(-1));
    createdContainers.push(containerId);
    const inspected = JSON.parse(docker("inspect", containerId))[0];
    // The CLI derives a second image when it changes the user's ID.
    createdImages.push(inspected.Config.Image.replace(/-uid$/u, ""), inspected.Config.Image);
    const volume = inspected.Mounts.find(({ Destination }) => Destination === "/var/lib/kiroshi");
    assert.match(volume.Name, /^kiroshi-state-/u);
    createdVolumes.push(volume.Name);
    await waitUntil(() => JSON.parse(execUser(containerId, "curl", "-fsS", "http://127.0.0.1:3780/healthz")).version === version, "Kiroshi in a container the CLI started", 60_000);
    return { containerId, image: inspected.Config.Image, volume: volume.Name };
  };
  const first = await up();
  await checkSudo(first.image);
  const shown = JSON.parse(execUser(first.containerId, "env", "KIROSHI_SESSION_TTL=1h", "kiroshi", "config", "show", "--json")).config;
  assert.deepEqual(shown.owners, ["sample-owner", "sample|two"]);
  assert.deepEqual(shown["pairing-origins"], ["https://sample.lan:3773", "http://[::1]:3773"]);
  const key = () => docker("exec", first.containerId, "sh", "-c", "cd /var/lib/kiroshi && find . -name '*.pem' -exec sha256sum {} + | sort");
  const before = key();
  assert.notEqual(before, "");
  const second = await up("--remove-existing-container");
  assert.notEqual(second.containerId, first.containerId);
  assert.equal(second.volume, first.volume);
  first.containerId = second.containerId;
  assert.equal(key(), before, "a rebuild keeps the keys");
  console.log("PASS cli: the Dev Container CLI built the guide's example, started it, and rebuilt it with the same state");
}

async function verifyInstall({ version, nextVersion, brokenVersion, artifact }) {
  const tag = (name) => `kiroshi-devc-${name}:${runId}`;
  const inImage = (image, script) => docker("run", "--rm", "--user", USER, "--entrypoint", "bash", image, "-c", script);

  // Refusals: each installer run must fail with its own message, before it changes anything.
  const refusals = [
    [{ ROLE: "server" }, /Invalid role/u],
    [{ PORT: "70000" }, /port must be/u],
    [{ HOST: "::1" }, /host must be/u],
    [{ PORT: "3773" }, /serverUrl must name the T3 Code server, not Kiroshi itself/u],
    [{ ORIGIN: "https://sample.lan", SERVERURL: "https://sample.lan:443/" }, /Kiroshi refuses these options: .*own origin/u],
    [{ VERSION: "newest" }, /not 'latest' or an exact version/u],
    [{ PACKAGEINTEGRITY: artifact.integrity }, /requires an exact version/u],
    [{ VERSION: version, PACKAGEINTEGRITY: "sha512-AAAA" }, /packageIntegrity must be a SHA-512 digest/u],
    [{ VERSION: version, PACKAGEINTEGRITY: `sha512-${"A".repeat(86)}==` }, /does not match packageIntegrity/u],
    [{ SERVICEUSER: "nobody-here" }, /does not exist/u],
    [{ ROLE: "agent", CACERT: "/tls/{x}" }, /must not contain/u],
    [{ CONFIGFILE: "/etc/$(id).yml" }, /must not contain/u],
    [{ OWNERS: '["sample-owner",]' }, /OWNERS must be a comma-separated list/u],
    [{ OWNERS: '[""]' }, /OWNERS must be a comma-separated list/u],
    [{ PAIRINGORIGINS: '["https://sample.lan"' }, /PAIRINGORIGINS must be a comma-separated list/u],
    [{ PAIRINGORIGINS: '["sample.lan"]' }, /PAIRINGORIGINS must list http or https origins/u],
    [{ PAIRINGORIGINS: '["https://sample.lan:port"]' }, /PAIRINGORIGINS must list http or https origins/u],
    ...["NPMREGISTRY", "ORIGIN", "SERVERURL", "OIDCISSUER", "OIDCREDIRECTURI"].map((option) => [{ [option]: "sample.lan" }, new RegExp(`${option} must be an http or https`, "u")]),
    [{ ROLE: "agent", CONTROLLERORIGIN: "https://sample.lan/settings" }, /CONTROLLERORIGIN must be an http or https origin/u],
    [{ ORIGIN: "https://sample.lan/settings" }, /ORIGIN must be an http or https origin/u],
    [{ OIDCREDIRECTURI: "https://sample.lan/callback" }, /OIDCREDIRECTURI must be/u],
    [{ NPMREGISTRY: "https://sample.lan:abc" }, /NPMREGISTRY must be/u],
    [{ NPMREGISTRY: "https://sample:token@sample.lan" }, /without credentials/u],
    // Only Kiroshi knows these rules, so it judges them once it is installed.
    [{ ROLE: "controller", ORIGIN: "https://kiroshi.example.test" }, /Kiroshi refuses these options: .*not a loopback, private network or \.lan host/u],
    [{ SERVERURL: "http://10.20.30.256:3773" }, /Kiroshi refuses these options: .*agent\.server/u],
    [{ ROLE: "agent", CONTROLLERORIGIN: "http://sample.lan" }, /Kiroshi refuses these options: .*plain HTTP beyond loopback/u],
    [{ ROLE: "agent", DNSNAME: "kiroshi.example.lan" }, /dnsName requires the combined or controller role/u],
    [{ DNSNAME: "kiroshi.example.lan" }, /requires the Caddy Feature/u],
  ];
  // Kiroshi refuses to serve public names such as example.test, so these tests use a .lan name.
  const caddyDirs = "RUN mkdir -p /etc/caddy/conf.d /etc/caddy/required-hosts.d";
  // Stands in for the Ansible Feature's oneshot: slow, then succeeds or fails as the container asks.
  const ansible = `RUN cd /etc/s6-overlay && mkdir -p s6-rc.d/ansible-setup && echo oneshot > s6-rc.d/ansible-setup/type \\
 && echo "/command/with-contenv sh /usr/local/lib/sample-setup" > s6-rc.d/ansible-setup/up && touch user-bundles.d/user/contents.d/ansible-setup \\
 && echo 'sleep 3; cut -d" " -f1 /proc/uptime > /run/sample-setup-done; exit "$SAMPLE_SETUP_STATUS"' > /usr/local/lib/sample-setup`;
  const unsupported = await execFileAsync("docker", [
    "run", "--rm", "-v", `${FEATURE_SRC}:/feature:ro`, "node:26.15.1-bookworm-slim", "bash", "/feature/install.sh",
  ]).then(() => null, (error) => error);
  assert.match(unsupported?.stderr ?? "", /requires an s6-overlay 3 image/u);
  // A registry whose metadata carries the pinned digest, but which hands npm another package.
  const swapping = createServer(async (req, res) => {
    const upstream = await fetch(registryUrl + req.url);
    let body = Buffer.from(await upstream.arrayBuffer());
    if (/kiroshi$/u.test(decodeURIComponent(req.url)) && req.headers.accept !== "*/*") {
      const metadata = JSON.parse(body);
      metadata.versions[version].dist = metadata.versions[nextVersion].dist;
      body = JSON.stringify(metadata);
    }
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" }).end(body);
  });
  await new Promise((done) => swapping.listen(0, new URL(registryUrl).hostname, done));
  refusals.push([
    { VERSION: version, PACKAGEINTEGRITY: artifact.integrity, NPMREGISTRY: `http://${new URL(registryUrl).hostname}:${swapping.address().port}` },
    /does not match packageIntegrity/u,
  ]);
  const wrongOrigin = await execFileAsync("docker", [
    "run", "--rm", "-e", `_REMOTE_USER=${USER}`, "-e", "DNSNAME=kiroshi.example.lan", "-e", "ORIGIN=http://127.0.0.1:3780",
    "-v", `${FEATURE_SRC}:/feature:ro`, "--entrypoint", "bash", FEATURE_BASE_IMAGE, "-c",
    "mkdir -p /etc/caddy/conf.d /etc/caddy/required-hosts.d && bash /feature/install.sh",
  ]).then(() => null, (error) => error);
  assert.match(wrongOrigin?.stderr ?? "", /With dnsName, origin must be https:\/\/kiroshi\.example\.lan/u);
  await Promise.all([
    ...refusals.map(async ([options, message]) => {
      const env = Object.entries({ _REMOTE_USER: USER, NPMREGISTRY: registryUrl, ...options }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
      const error = await execFileAsync("docker", [
        "run", "--rm", ...env, "-v", `${FEATURE_SRC}:/feature:ro`, "--entrypoint", "bash", FEATURE_BASE_IMAGE, "/feature/install.sh",
      ]).then(() => null, (e) => e);
      assert.match(error?.stderr ?? "", message, `expected ${JSON.stringify(options)} to be refused`);
      // Only a digest and Kiroshi's own rules need the package first.
      if (!/match packageIntegrity|Kiroshi refuses/u.test(message.source)) assert.equal(error.stdout, "", `${JSON.stringify(options)} must be refused before apt runs`);
    }),
    // Commands that the user planted first on the container's PATH, which root must not run.
    buildFeatureImage({
      tag: tag("plain"),
      options: { VERSION: version, PACKAGEINTEGRITY: artifact.integrity, ROLE: "controller" },
      after: `RUN d=/home/${USER}/planted; mkdir $d; for c in bash id stat find chown env; do printf '#!/bin/sh\\n[ "$(/usr/bin/id -u)" != 0 ] || echo %s >> /run/planted-ran-as-root\\nexec /usr/bin/%s "$@"\\n' $c $c > $d/$c; done; printf '[ "$(/usr/bin/id -u)" != 0 ] || echo BASH_ENV >> /run/planted-ran-as-root\\n' > $d/bash-env; chmod -R 0755 $d`,
    }),
    // Plain HTTP beyond loopback is valid as long as nobody signs in.
    // No sudo in the image, a service user the base image grants nothing, and ~/.local kept elsewhere.
    buildFeatureImage({
      tag: tag("no-sudo"),
      options: { VERSION: version, ROLE: "controller", SERVICEUSER: "sample", ORIGIN: "http://sample.lan:3780" },
      before: "RUN SUDO_FORCE_REMOVE=yes apt-get purge -y sudo && ! command -v sudo && useradd --create-home sample && install -d -o sample /srv/sample-local && ln -s /srv/sample-local /home/sample/.local",
    }),
    // Lists as JSON; the cli part passes them comma-separated. Options of other roles are ignored.
    buildFeatureImage({ tag: tag("lists"), options: { VERSION: version, ROLE: "controller", _REMOTE_USER: "1000", SERVERURL: "unused", PAIRINGORIGINS: '["HTTPS:\\/\\/sample.lan:3773", "http://[::1]:3773/"]', OWNERS: '[ "-sample-owner", "sample two" ]' } }),
    // A recent enough Node.js without npm, such as a copied binary, cannot install packages.
    buildFeatureImage({
      tag: tag("node-only"),
      options: { VERSION: version, ROLE: "controller" },
      before: "COPY --from=node:26.15.1-bookworm-slim /usr/local/bin/node /usr/local/bin/node\nRUN node --version && ! command -v npm",
    }),
    // Sign-in may come from the user's own configuration, so these alone must build.
    buildFeatureImage({ tag: tag("localhost-name"), options: { VERSION: version, ORIGIN: "http://localhost.lan:3780" } }),
    buildFeatureImage({ tag: tag("pairing-only"), options: { VERSION: version, PAIRINGORIGINS: "https://sample.lan:3773" } }),
    buildFeatureImage({ tag: tag("agent-options"), options: { VERSION: version, ROLE: "agent", CONTROLLERORIGIN: "https://sample.lan", HOST: "::1", PORT: "unused", ORIGIN: "unused", OWNERS: "[", OIDCISSUER: "unused" } }),
    // The Dev Container CLI changes the user's ID after the Features are installed.
    buildFeatureImage({
      tag: tag("integrated"),
      options: { ROLE: "controller", DNSNAME: "kiroshi.example.lan" },
      before: `${caddyDirs} && apt-get update -qq && apt-get install -y --no-install-recommends caddy\n${ansible}`,
      after: `RUN usermod --uid 1500 ${USER} && chown -R 1500 /home/${USER}`,
    }),
  ]).finally(() => swapping.close());
  console.log(`PASS install: refused an image without s6-overlay and ${refusals.length} invalid option sets`);

  const edge = "/etc/s6-overlay/s6-rc.d/kiroshi/dependencies.d/ansible-setup";
  assert.equal(inImage(tag("plain"), `test ! -e ${edge} && test ! -e /etc/caddy && echo ok`), "ok");
  assert.equal(inImage(tag("integrated"), "find /etc/s6-overlay/s6-rc.d -path '*/dependencies.d/ansible-setup'"), edge, "only Kiroshi waits for ansible-setup");
  assert.deepEqual(JSON.parse(inImage(tag("lists"), "jq -c .owners /etc/kiroshi/config.yml")), ["-sample-owner", "sample two"]);
  assert.deepEqual(JSON.parse(inImage(tag("lists"), 'jq -c \'."pairing-origins"\' /etc/kiroshi/config.yml')), ["HTTPS://sample.lan:3773", "http://[::1]:3773/"]);
  const { installsAfter } = JSON.parse(readFileSync(join(FEATURE_SRC, "devcontainer-feature.json"), "utf8"));
  assert.ok(installsAfter.includes("ghcr.io/wyrd-company/devcontainers/ansible"));
  assert.match(inImage(tag("integrated"), "cat /etc/caddy/conf.d/kiroshi.caddy"), /^kiroshi\.example\.lan \{\n\s+reverse_proxy 127\.0\.0\.1:3780\n\}$/u);
  assert.equal(inImage(tag("integrated"), "cat /etc/caddy/required-hosts.d/kiroshi.host"), "kiroshi.example.lan");
  assert.equal(inImage(tag("integrated"), "jq -r .origin /etc/kiroshi/config.yml"), "https://kiroshi.example.lan");
  assert.equal(inImage(tag("integrated"), "kiroshi version"), `@wyrd-company/kiroshi ${nextVersion}`, "the default version is latest");
  console.log("PASS install: latest by default, Ansible dependency and Caddy site only when those Features are present");

  assert.match(inImage(tag("node-only"), 'readlink "$HOME/.local/share/kiroshi/current/node"'), /\/share\/kiroshi\/node\/26\.15\.1\/bin\/node$/u);
  assert.equal(inImage(tag("node-only"), "kiroshi-update --no-restart >&2 && kiroshi version"), `@wyrd-company/kiroshi ${nextVersion}`);
  console.log("PASS install: installs and updates beside a Node.js that has no npm");

  const name = `kiroshi-devc-install-${runId}`;
  createdContainers.push(name);
  docker("run", "-d", "--name", name, "-e", "SAMPLE_RUNTIME_VALUE=sample", "-e", `PATH=/home/${USER}/planted:/command:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    "-e", `BASH_ENV=/home/${USER}/planted/bash-env`, tag("plain"));
  const health = () => {
    const res = asUser(name, "curl", "-fsS", "http://127.0.0.1:3780/healthz");
    return res.status === 0 ? JSON.parse(res.stdout) : null;
  };
  await waitUntil(health, "Controller under s6");
  const { pid } = serviceProcess(name);
  const env = execUser(name, "cat", `/proc/${pid}/environ`).split("\0");
  for (const entry of [`HOME=/home/${USER}`, `USER=${USER}`, "SAMPLE_RUNTIME_VALUE=sample"]) assert.ok(env.includes(entry), `service environment lacks ${entry}`);
  assert.equal(docker("exec", name, "/usr/bin/stat", "-c", "%U", `/proc/${pid}`), USER);
  assert.match(docker("exec", name, "ss", "-ltnH", "sport = :3780"), /127\.0\.0\.1:3780/u);
  assert.ok(env.some((entry) => entry.startsWith(`PATH=/home/${USER}/planted:`)), "the service keeps the container's PATH");
  assert.equal(docker("exec", name, "/bin/sh", "-c", "cat /run/planted-ran-as-root 2>/dev/null || true"), "", "root ran a command that the user planted");
  assert.equal(asUser(name, "sudo", "-n", "/bin/true").status !== 0, true, "the Feature must not widen sudo");
  console.log("PASS install: runs as the development user with its environment, on loopback, without wider sudo");

  // A volume kept from another user ID is handed to the service user.
  const remapped = `kiroshi-devc-remap-${runId}`;
  createdContainers.push(remapped);
  docker("run", "-d", "--name", remapped, "--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined", "-e", "SAMPLE_SETUP_STATUS=0", "-e", "KIROSHI_LISTEN=:4000", "-e", "KIROSHI_ORIGIN=http://127.0.0.1:3780", "--entrypoint", "bash", tag("integrated"), "-c",
    "mkdir /var/lib/kiroshi/dir; touch /var/lib/kiroshi/dir/old; ln -s /etc/passwd /var/lib/kiroshi/dir/link; chown -hR 1234:1234 /var/lib/kiroshi; exec /init /command/s6-pause");
  const blocked = `kiroshi-devc-blocked-${runId}`;
  createdContainers.push(blocked);
  docker("run", "-d", "--name", blocked, "-e", "SAMPLE_SETUP_STATUS=1", tag("integrated"));
  const s6Log = (container) => {
    const { stdout, stderr } = spawnSync("docker", ["logs", container], { encoding: "utf8" });
    return `${stdout}${stderr}`;
  };
  await waitUntil(() => asUser(remapped, "curl", "-fsS", "http://127.0.0.1:3780/healthz").status === 0, "health under a changed user ID");
  assert.equal(docker("exec", remapped, "stat", "-c", "%u %a", "/var/lib/kiroshi"), "1500 700");
  assert.equal(docker("exec", remapped, "stat", "-c", "%u", "/var/lib/kiroshi/dir", "/var/lib/kiroshi/dir/old", "/var/lib/kiroshi/dir/link", "/etc/passwd"), "1500\n1500\n1500\n0");
  // Once the directory is the user's, root must not walk it again, because the user could swap paths meanwhile.
  docker("exec", remapped, "touch", "/var/lib/kiroshi/dir/root-owned");
  const remappedPid = serviceProcess(remapped).pid;
  docker("exec", remapped, "/command/s6-svc", "-r", SERVICE);
  await waitUntil(() => ![null, remappedPid].includes(serviceProcess(remapped)?.pid ?? null), "a restart");
  assert.equal(docker("exec", remapped, "stat", "-c", "%u", "/var/lib/kiroshi/dir/root-owned"), "0");
  // The same user with another group: the user still owns the directory, but root takes it for the repair.
  docker("exec", remapped, "chgrp", "-hR", "1234", "/var/lib/kiroshi");
  const failing = "/var/lib/kiroshi/dir/immutable";
  docker("exec", remapped, "mkdir", failing);
  docker("exec", remapped, "mount", "--bind", "-o", "ro", failing, failing);
  docker("exec", remapped, "/command/s6-svc", "-r", SERVICE);
  await waitUntil(() => s6Log(remapped).includes("Unable to give /var/lib/kiroshi to"), "the report of an incomplete repair");
  assert.equal(docker("exec", remapped, "stat", "-c", "%u:%g %a", "/var/lib/kiroshi"), "0:0 700", "an incomplete repair keeps the directory closed");
  docker("exec", remapped, "umount", failing);
  await waitUntil(() => serviceProcess(remapped), "service after the repair was repeated", 40_000);
  const group = docker("exec", remapped, "id", "-g", USER);
  assert.equal(docker("exec", remapped, "find", "/var/lib/kiroshi", "(", "!", "-uid", "1500", "-o", "!", "-gid", group, ")"), "", "everything is handed over");
  await waitUntil(() => asUser(remapped, "curl", "-fsS", "http://127.0.0.1:3780/healthz").status === 0, "health after the repeated repair");
  console.log("PASS install: state follows a changed user or group ID, and an incomplete repair is repeated");
  // A real Caddy serves the generated site; its own CA replaces the certificate the Caddy Feature provides.
  docker("exec", "-d", remapped, "sh", "-c",
    "printf '{\\n local_certs\\n skip_install_trust\\n}\\nimport /etc/caddy/conf.d/*.caddy\\n' > /tmp/Caddyfile && exec caddy run --adapter caddyfile --config /tmp/Caddyfile");
  await waitUntil(() => JSON.parse(execUser(remapped, "curl", "-fsSk", "--resolve", "kiroshi.example.lan:443:127.0.0.1", "https://kiroshi.example.lan/healthz")).version === nextVersion, "health through Caddy");
  // Only the origin's own host is answered beyond the health check, so 421 would mean the wrong origin.
  const status = (...args) => execUser(remapped, "curl", "-sk", "-o", "/dev/null", "-w", "%{http_code}", ...args);
  const direct = status("-H", "Host: kiroshi.example.lan", "http://127.0.0.1:3780/");
  assert.ok(Number(direct) < 500 && direct !== "421" && direct !== "000", `Kiroshi answered its own host with ${direct}`);
  assert.equal(status("--resolve", "kiroshi.example.lan:443:127.0.0.1", "https://kiroshi.example.lan/"), direct, "Caddy must pass Kiroshi's answer on");
  assert.equal(status("-H", "Host: other.example.lan", "http://127.0.0.1:3780/"), "421");
  console.log("PASS install: serves dnsName through Caddy");
  // Both times count from the host's boot. s6-rc's log cannot show the order: it announces a dependent
  // service before it reports that the one it waited for succeeded.
  const setupFinished = Number(await waitUntil(() => docker("exec", remapped, "cat", "/run/sample-setup-done"), "ansible-setup"));
  const stat = docker("exec", remapped, "cat", `/proc/${serviceProcess(remapped).pid}/stat`);
  const started = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) / Number(docker("exec", remapped, "getconf", "CLK_TCK"));
  assert.ok(setupFinished > 0 && started >= setupFinished, `Kiroshi started at ${started}s, before ansible-setup finished at ${setupFinished}s`);
  await waitUntil(() => s6Log(blocked).includes("unable to start service ansible-setup"), "the failing ansible-setup");
  await sleep(5_000);
  assert.ok(!s6Log(blocked).includes("service kiroshi: starting"));
  assert.equal(serviceProcess(blocked), null, "the service must not start after ansible-setup fails");
  console.log("PASS install: waits for ansible-setup, and stays down when it fails");

  const minimal = `kiroshi-devc-no-sudo-${runId}`;
  createdContainers.push(minimal);
  docker("run", "-d", "--name", minimal, tag("no-sudo"));
  await waitUntil(() => serviceProcess(minimal)?.version === version, "service on an image that had no sudo");
  const shownStatus = docker("exec", "-u", "sample", minimal, "kiroshi-update", "--status");
  assert.match(shownStatus, new RegExp(`running version: ${version}\n`, "u"));
  const updated = spawnSync("docker", ["exec", "-u", "sample", minimal, "kiroshi-update", nextVersion], { encoding: "utf8" });
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(serviceProcess(minimal).version, nextVersion);
  assert.notEqual(spawnSync("docker", ["exec", "-u", "sample", minimal, "sudo", "-n", "/command/s6-svc", "-d", SERVICE]).status, 0, "stopping the service is not granted");
  console.log("PASS install: updates as another service user on an image that had no sudo, with ~/.local behind a link");

  // The first update happens while the service is stopped, so nothing has shown yet that the original works.
  const first = `kiroshi-devc-first-update-${runId}`;
  createdContainers.push(first);
  docker("run", "-d", "--name", first, tag("lists"), "/command/s6-pause");
  await waitUntil(() => docker("exec", first, "sh", "-c", `test -d ${SERVICE} && echo ok`) === "ok", "s6");
  docker("exec", first, "/command/s6-svc", "-wD", "-d", SERVICE);
  assert.equal(asUser(first, "kiroshi-update", brokenVersion).status, 0);
  docker("exec", first, "/command/s6-svc", "-u", SERVICE);
  assert.match(asUser(first, "kiroshi-update", brokenVersion).stderr, new RegExp(`To go back, run: kiroshi-update ${version}\\n`, "u"));
  assert.equal(asUser(first, "kiroshi-update", "--no-restart", nextVersion).status, 0);
  assert.ok(execUser(first, "ls", `/home/${USER}/.local/share/kiroshi/versions`).split("\n").includes(version), "the original stays installed");
  console.log("PASS install: a first update while stopped keeps the way back");

  // An empty mount over the home leaves no Kiroshi: the service says so, and kiroshi-update installs one.
  const mounted = `kiroshi-devc-mounted-home-${runId}`;
  createdContainers.push(mounted);
  docker("run", "-d", "--name", mounted, "--tmpfs", `/home/${USER}:exec,uid=1000,gid=1000,mode=0755`, tag("plain"));
  await waitUntil(() => /No Kiroshi in .*run kiroshi-update/u.test(s6Log(mounted)), "the report of a hidden installation");
  const nothingToGoBackTo = asUser(mounted, "kiroshi-update", brokenVersion);
  assert.match(nothingToGoBackTo.stderr, /does not stay running; see the container log\.\n$/u);
  const repaired = asUser(mounted, "kiroshi-update", version);
  assert.equal(repaired.status, 0, repaired.stderr);
  await waitUntil(() => serviceProcess(mounted)?.version === version, "service from a mounted home");
  // An installation that lost its Node.js is installed again.
  execUser(mounted, "sh", "-c", "rm $(readlink -f ~/.local/share/kiroshi/current/node)");
  const beforeRepair = serviceProcess(mounted).pid;
  // The old process stops slowly, which must not be taken for the new one.
  docker("exec", "-d", "-u", USER, mounted, "sh", "-c", `kill -STOP ${beforeRepair}; sleep 30; kill -CONT ${beforeRepair}`);
  assert.equal(asUser(mounted, "kiroshi-update", version).status, 0);
  assert.match(execUser(mounted, "kiroshi", "version"), /kiroshi/u);
  assert.notEqual(serviceProcess(mounted).pid, beforeRepair, "the service must move to the new Node.js");
  console.log("PASS install: reports an installation that a mounted home hides, and installs one there");

  const refused = [
    [["9.9.9"], /not published/u],
    [["../evil"], /not 'latest' or an exact version/u],
    [["--unknown"], /usage/u],
  ];
  for (const [args, message] of refused) {
    const res = asUser(name, "kiroshi-update", ...args);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, message);
  }
  const asRoot = spawnSync("docker", ["exec", "-u", "root", name, "kiroshi-update"], { encoding: "utf8" });
  assert.match(asRoot.stderr, /without sudo/u);
  assert.equal(serviceProcess(name).pid, pid, "a refused update must not touch the running service");

  // Queue without restarting, then report a release that installs but cannot run.
  assert.equal(asUser(name, "kiroshi-update", "--no-restart", nextVersion).status, 0);
  assert.equal(serviceProcess(name).pid, pid);
  assert.match(execUser(name, "kiroshi-update", "--status"), new RegExp(`selected version: ${nextVersion}\nrunning version: ${version}`, "u"));
  assert.equal(asUser(name, "kiroshi-update", version).status, 0);
  // Staged first, then retried while it keeps exiting: the way back is always the version that worked.
  assert.equal(asUser(name, "kiroshi-update", "--no-restart", brokenVersion).status, 0);
  const broken = asUser(name, "kiroshi-update", brokenVersion);
  assert.equal(broken.status, 1, broken.stdout);
  assert.match(broken.stderr, new RegExp(`does not stay running.*kiroshi-update ${version}\n`, "u"));
  assert.equal(asUser(name, "kiroshi-update", "--no-restart", brokenVersion).status, 0);
  // A further release installed meanwhile must not push out the version that worked.
  assert.equal(asUser(name, "kiroshi-update", "--no-restart", nextVersion).status, 0);
  assert.ok(execUser(name, "ls", `/home/${USER}/.local/share/kiroshi/versions`).split("\n").includes(version));
  assert.equal(execUser(name, "readlink", `/home/${USER}/.local/share/kiroshi/known-good`), `versions/${version}`);
  // Going back while the launcher has already chosen the other version, but Kiroshi does not run yet.
  docker("exec", "-d", "-u", "root", name, "sh", "-c",
    `/command/s6-svc -r ${SERVICE}; until pgrep -u ${USER} -f "bin/kiroshi config show" >/dev/null; do :; done
     p=$(pgrep -o -u ${USER} -f "^[^ ]*bash /usr/local/bin/kiroshi-service"); kill -STOP $p; touch /tmp/paused; sleep 4; kill -CONT $p`);
  await waitUntil(() => asUser(name, "test", "-e", "/tmp/paused").status === 0, "a launch in progress");
  // The registry is out of reach, which must not stop the way back.
  const offline = asUser(name, "bash", "-c",
    `sed 's|^KIROSHI_NPM_REGISTRY=.*|KIROSHI_NPM_REGISTRY=http://127.0.0.1:9|' /usr/local/lib/kiroshi/config.env > /tmp/offline.env && KIROSHI_FEATURE_ENV=/tmp/offline.env kiroshi-update ${version}`);
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(serviceProcess(name)?.version, version, "a successful update runs the requested version");
  await waitUntil(() => health()?.version === version, "health after going back");
  const installed = execUser(name, "ls", `/home/${USER}/.local/share/kiroshi/versions`).split("\n");
  assert.deepEqual(installed.sort(), [version, brokenVersion, nextVersion].sort());
  console.log("PASS install: refused bad updates, queued one, reported a release that cannot run, and went back");
}

function cleanup() {
  if (process.exitCode || failed) {
    for (const name of createdContainers) {
      const logs = spawnSync("docker", ["logs", "--tail", "25", name], { encoding: "utf8" });
      if (logs.status === 0) console.error(`--- ${name}\n${logs.stdout}${logs.stderr}`);
    }
  }
  for (const name of createdContainers.reverse()) {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    } catch {}
  }
  for (const vol of createdVolumes.reverse()) {
    try {
      execFileSync("docker", ["volume", "rm", "-f", vol], { stdio: "ignore" });
    } catch {}
  }
  for (const net of createdNetworks.reverse()) {
    try {
      execFileSync("docker", ["network", "rm", net], { stdio: "ignore" });
    } catch {}
  }
  for (const img of createdImages.reverse()) {
    try {
      execFileSync("docker", ["rmi", "-f", img], { stdio: "ignore" });
    } catch {}
  }
  registryProcess?.kill();
  rmSync(scratch, { recursive: true, force: true });
}

try {
  // nextVersion is `latest`. brokenVersion installs, but its service exits as a broken release would.
  const version = `0.3.0-feat.${runId}`;
  const nextVersion = `0.4.0-feat.${runId}`;
  const brokenVersion = `0.3.5-feat.${runId}`;
  const dist = makeSyntheticDist(join(scratch, "dist"), `feature-${runId}`);
  const packOut = join(scratch, "npm-out");
  const pack = (v) => packKiroshiNpm({ version: v, frontendDist: dist, releaseInputFile: RELEASE_INPUT, outDir: join(packOut, v) });
  const artifact = pack(version);
  const artifacts = [artifact];
  if (part === "install" || part === "agent") {
    const broken = pack(brokenVersion);
    const dir = join(scratch, "broken");
    mkdirSync(dir);
    execFileSync("tar", ["-xzf", broken.tarballPath, "-C", dir]);
    const bin = join(dir, "package", "bin", "kiroshi-service.mjs");
    writeFileSync(bin, readFileSync(bin, "utf8").replace("\n", '\nif (process.argv[2] === "run") process.exit(3);\n'));
    execFileSync("tar", ["-czf", broken.tarballPath, "-C", dir, "package"]);
    broken.integrity = `sha512-${createHash("sha512").update(readFileSync(broken.tarballPath)).digest("base64")}`;
    writeFileSync(join(packOut, brokenVersion, "npm-artifact.json"), JSON.stringify(broken));
    artifacts.push(broken);
  }
  artifacts.push(pack(nextVersion));

  // A separate process, because this one blocks on Docker. The bridge gateway is reachable from image
  // builds and from containers on any network of this Docker engine.
  const gateway = docker("network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}");
  registryProcess = spawn(
    process.execPath,
    [join(REPO_ROOT, "scripts", "packaging", "stand-in-npm-registry.mjs"), gateway, "0", ...artifacts.map((a) => join(packOut, a.version, "npm-artifact.json"))],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  registryUrl = await new Promise((done, reject) => {
    registryProcess.stdout.once("data", (chunk) => done(String(chunk).trim()));
    registryProcess.once("exit", (code) => reject(new Error(`stand-in npm registry exited (${code})`)));
  });

  if (part === "install") {
    await verifyInstall({ version, nextVersion, brokenVersion, artifact });
    failed = false;
  } else if (part === "cli") {
    await verifyCli({ version });
    failed = false;
  } else {
  // Prepare synthetic stateful plugin `example.memo@1.0.0` and persistent synthetic T3 session dir.
  const memoDir = writeSyntheticMemoPlugin(join(scratch, "plugin-memo"));
  execFileSync("chmod", ["0755", memoDir]);
  execFileSync("chmod", ["0644", join(memoDir, "package.json"), join(memoDir, "backend.mjs")]);
  const t3StateDir = join(scratch, "t3-state");
  mkdirSync(t3StateDir, { recursive: true });
  execFileSync("chmod", ["0777", t3StateDir]);

  // =========================================================================
  // Shared Docker network, private TLS CA, and synthetic OIDC provider
  // =========================================================================
  const netName = `kiroshi-feat-net-${runId}`;
  docker("network", "create", netName);
  createdNetworks.push(netName);

  const tlsDir = join(scratch, "tls");
  mkdirSync(tlsDir, { recursive: true });
  writeFileSync(join(tlsDir, "ext.cnf"), "subjectAltName=DNS:kiroshi.lan,DNS:oidc.lan,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(tlsDir, "ca-key.pem"), "-out", join(tlsDir, "ca-cert.pem"), "-days", "1", "-subj", "/CN=Kiroshi Feature Test CA"], { stdio: "ignore" });
  execFileSync("openssl", ["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(tlsDir, "srv-key.pem"), "-out", join(tlsDir, "srv.csr"), "-subj", "/CN=kiroshi.lan"], { stdio: "ignore" });
  execFileSync("openssl", ["x509", "-req", "-in", join(tlsDir, "srv.csr"), "-CA", join(tlsDir, "ca-cert.pem"), "-CAkey", join(tlsDir, "ca-key.pem"), "-CAcreateserial", "-out", join(tlsDir, "srv-cert.pem"), "-days", "1", "-extfile", join(tlsDir, "ext.cnf")], { stdio: "ignore" });
  execFileSync("chmod", ["0755", tlsDir]);
  execFileSync("chmod", ["0644", join(tlsDir, "ca-cert.pem"), join(tlsDir, "srv-cert.pem"), join(tlsDir, "srv-key.pem")]);

  const oidcC = `kiroshi-feat-oidc-${runId}`;
  createdContainers.push(oidcC);
  docker(
    "run",
    "-d",
    "--name",
    oidcC,
    "--network",
    netName,
    "--network-alias",
    "oidc.lan",
    "-v",
    `${tlsDir}:/tls:ro`,
    "node:26.15.1-bookworm-slim",
    "node",
    "-e",
    `
      const fs=require("node:fs"),https=require("node:https"),crypto=require("node:crypto");
      const {privateKey,publicKey}=crypto.generateKeyPairSync("ec",{namedCurve:"P-256"});
      const jwk={...publicKey.export({format:"jwk"}),kid:"k1",alg:"ES256",use:"sig"};
      const b64u=v=>Buffer.from(v).toString("base64url");
      const sign=c=>{const h=b64u(JSON.stringify({alg:"ES256",typ:"JWT",kid:"k1"})),p=b64u(JSON.stringify(c));return h+"."+p+"."+b64u(crypto.createSign("SHA256").update(h+"."+p).sign({key:privateKey,dsaEncoding:"ieee-p1363"}));};
      const codes=new Map(),issuer="https://oidc.lan:9443";
      https.createServer({cert:fs.readFileSync("/tls/srv-cert.pem"),key:fs.readFileSync("/tls/srv-key.pem")},(req,res)=>{
        const u=new URL(req.url,issuer),j=(s,b)=>res.writeHead(s,{"Content-Type":"application/json"}).end(JSON.stringify(b));
        if(u.pathname==="/.well-known/openid-configuration")return j(200,{issuer,authorization_endpoint:issuer+"/authorize",token_endpoint:issuer+"/token",jwks_uri:issuer+"/jwks",response_types_supported:["code"],subject_types_supported:["public"],id_token_signing_alg_values_supported:["ES256"],code_challenge_methods_supported:["S256"],token_endpoint_auth_methods_supported:["none"]});
        if(u.pathname==="/jwks")return j(200,{keys:[jwk]});
        if(u.pathname==="/authorize"){const q=Object.fromEntries(u.searchParams),c=crypto.randomBytes(12).toString("base64url");codes.set(c,{nonce:q.nonce,clientId:q.client_id});const b=new URL(q.redirect_uri);b.searchParams.set("state",q.state||"");b.searchParams.set("code",c);return res.writeHead(302,{Location:b.href}).end();}
        if(u.pathname==="/token"&&req.method==="POST"){const ch=[];req.on("data",d=>ch.push(d));req.on("end",()=>{const p=new URLSearchParams(Buffer.concat(ch).toString("utf8")),r=codes.get(p.get("code"));if(!r)return j(400,{error:"invalid_grant"});codes.delete(p.get("code"));const n=Math.floor(Date.now()/1000);return j(200,{access_token:"tok",token_type:"Bearer",id_token:sign({iss:issuer,sub:"alice-feat",aud:r.clientId,iat:n,exp:n+300,nonce:r.nonce,name:"Alice Feat",email:"alice@feat.invalid"})});});return;}
        res.writeHead(404).end();
      }).listen(9443,"0.0.0.0");
    `,
  );

  const runOnNetJson = (code) =>
    JSON.parse(
      docker(
        "run",
        "--rm",
        "--network",
        netName,
        "-v",
        `${tlsDir}:/tls:ro`,
        "-e",
        "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
        "node:26.15.1-bookworm-slim",
        "node",
        "-e",
        `${CLIENT_HELPERS}\n(async()=>{\n${code}\n})().then(r=>console.log(JSON.stringify(r??{ok:true}))).catch(e=>{console.error(e);process.exit(1);});`,
      ),
    );

  const runInContainerJson = (containerName, code) =>
    JSON.parse(
      docker(
        "exec",
        "-u",
        USER,
        containerName,
        NODE,
        "-e",
        `${CLIENT_HELPERS}\n(async()=>{\n${code}\n})().then(r=>console.log(JSON.stringify(r??{ok:true}))).catch(e=>{console.error(e);process.exit(1);});`,
      ),
    );

  const startLocalT3InContainer = async (containerName, { envId, label, stateFile, token = null }) => {
    const args = [
      "exec",
      "-d",
      "-u",
      USER,
      containerName,
      NODE,
      "/opt/test/synthetic-t3-server.mjs",
      "--env-id",
      envId,
      "--label",
      label,
      "--host",
      "127.0.0.1",
      "--port",
      "3773",
      "--state-file",
      stateFile,
    ];
    if (token) args.push("--token", token);
    docker(...args);
    await waitUntil(() => {
      try {
        const out = execUser(containerName, NODE, "-e", `fetch("http://127.0.0.1:3773/.well-known/t3/environment").then(r=>r.status===200?console.log("ok"):process.exit(1))`);
        return out === "ok";
      } catch {
        return false;
      }
    }, `local synthetic T3 server inside ${containerName}`);
  };

  if (part === "combined") {
  // =========================================================================
  // 1. REAL COMBINED-MODE DEV CONTAINER LIFECYCLE, PAIRED PLUGIN & REBUILD
  // =========================================================================
  const combinedPort = await freePort();
  const combinedOrigin = `http://127.0.0.1:${combinedPort}`;
  const combinedTag = `kiroshi-devc-combined:${runId}`;
  // OIDC arrives from the container environment, so serverUrl is applied at startup.
  await buildFeatureImage({
    tag: combinedTag,
    options: { VERSION: version, PACKAGEINTEGRITY: artifact.integrity, ROLE: "combined", HOST: "0.0.0.0", PORT: combinedPort },
  });

  const combinedVol = `kiroshi-state-devc-combined-${runId}`;
  docker("volume", "create", combinedVol);
  createdVolumes.push(combinedVol);

  const launchCombinedDevC = (name) => {
    createdContainers.push(name);
    docker(
      "run",
      "-d",
      "--name",
      name,
      "--network",
      netName,
      "-p",
      `127.0.0.1:${combinedPort}:${combinedPort}`,
      "-v",
      `${combinedVol}:/var/lib/kiroshi`,
      "-v",
      `${tlsDir}:/tls:ro`,
      "-v",
      `${SYNTHETIC_T3_SCRIPT}:/opt/test/synthetic-t3-server.mjs:ro`,
      "-v",
      `${memoDir}:/plugins/memo:ro`,
      "-v",
      `${t3StateDir}:/var/lib/t3-state`,
      "-e",
      "KIROSHI_OIDC_ISSUER=https://oidc.lan:9443",
      "-e",
      "KIROSHI_OIDC_CLIENT_ID=kiroshi-devc-comb",
      "-e",
      `KIROSHI_OWNERS=["alice-feat"]`,
      "-e",
      "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
      combinedTag,
    );
  };

  const devC1 = `kiroshi-devc-comb-1-${runId}`;
  launchCombinedDevC(devC1);
  await startLocalT3InContainer(devC1, {
    envId: "env-devc-comb-1",
    label: "DevC Combined T3",
    stateFile: "/var/lib/t3-state/comb-sessions.json",
    token: "pair-devc-comb-1",
  });

  const healthz = async () => (await fetch(`${combinedOrigin}/healthz`)).json();
  await waitUntil(healthz, "combined service under s6");
  const first = serviceProcess(devC1);
  assert.equal(first.version, version);

  // Verify forwarded endpoint serves signed frontend & healthz.
  const h1 = await healthz();
  assert.equal(h1.version, version);
  const w1 = await openWatch(combinedOrigin);
  assert.ok(w1, "Desktop signed watch must verify Dev Container forwarded endpoint");
  const asset1 = await fetchAsset(combinedOrigin, "/kiroshi-config.json", w1.identity);
  assert.equal(JSON.parse(asset1.body.toString("utf8")).origin, combinedOrigin);
  w1.close();

  // Exercise REAL combined mode: OIDC sign-in, approve the local
  // Agent that requested enrollment, pair local T3 server, install/trust/enable/
  // confirm-reach/bind `example.memo@1.0.0`, and write durable state!
  const { session: combSession } = runInContainerJson(devC1, `return { session: await oidcSignIn(${JSON.stringify(combinedOrigin)}) };`);

  const combSetup = runInContainerJson(
    devC1,
    `
      const origin = ${JSON.stringify(combinedOrigin)};
      const session = ${JSON.stringify(combSession)};
      const must = (label, r, statuses = [200, 201]) => {
        if (!statuses.includes(r.status)) throw new Error(label + " failed: " + r.status + " " + JSON.stringify(r.body));
        return r.body;
      };
      let localAgent = null;
      for (let i = 0; i < 60; i += 1) {
        const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
        localAgent = list.agents?.find((a) => a.server?.environmentId === "env-devc-comb-1");
        if (localAgent) break;
        await new Promise((d) => setTimeout(d, 150));
      }
      if (!localAgent) throw new Error("combined DevC local Agent did not enroll");
      must("approve", await applyChange(origin, session, { kind: "agent.approve", agentId: localAgent.agentId }), [200]);
      for (let i = 0; i < 60; i += 1) {
        const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
        if (list.agents?.find((a) => a.agentId === localAgent.agentId && a.connected && typeof a.acknowledged?.revision === "number")) break;
        await new Promise((d) => setTimeout(d, 150));
      }
      must("pair", await apiCall(origin, "pairings", {
        method: "POST",
        session,
        body: { link: "http://127.0.0.1:3773/pair#token=pair-devc-comb-1", environmentId: "env-devc-comb-1" },
      }), [201]);
      const staged = must("stage", await apiCall(origin, "plugins/stage", {
        method: "POST",
        session,
        body: { kind: "local", directory: "/plugins/memo" },
      }), [201]);
      must("trust", await apiCall(origin, "plugins/trust", {
        method: "POST",
        session,
        body: { stagedId: staged.stagedId },
      }), [201]);
      must("base", await apiCall(origin, "configuration/base", {
        method: "POST",
        session,
        body: { expectedRevision: 0, layer: { id: "base", name: "Base", plugins: { "example.memo": { enabled: true, settings: {} } } } },
      }), [201]);
      must("personal", await apiCall(origin, "configuration/personal", {
        method: "PUT",
        session,
        body: { expectedRevision: 0, layers: [{ id: "p1", name: "Enable Memo", plugins: { "example.memo": { enabled: true, settings: {} } } }] },
      }), [200]);
      must("policy", await applyChange(origin, session, { kind: "policy.put", policy: "policy-memo", plugins: ["example.memo"] }), [200]);
      must("reach.confirm", await applyChange(origin, session, {
        kind: "reach.confirm",
        target: { kind: "agent", agentId: localAgent.agentId, environmentId: "env-devc-comb-1" },
        stores: ["controller"],
      }), [200]);
      must("binding", await applyChange(origin, session, {
        kind: "binding.create",
        policy: "policy-memo",
        selector: { kind: "agent", agentId: localAgent.agentId },
      }), [200]);
      for (let i = 0; i < 60; i += 1) {
        const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
        const a = list.agents?.find((x) => x.agentId === localAgent.agentId);
        if (a?.connected && a.acknowledged?.revision > 0 && a.acknowledged.active?.some((p) => p.pluginId === "example.memo")) break;
        await new Promise((d) => setTimeout(d, 150));
      }
      const w = must("write", await apiCall(origin, "v1/calls", {
        method: "POST",
        session,
        v1: true,
        body: {
          callId: "devc-comb-write-1",
          operation: "example.memo/v1/kv",
          target: { kind: "server", environmentId: "env-devc-comb-1" },
          input: { key: "devc-comb", value: "retained-devc-comb-v1" },
        },
      }), [200]);
      return { session, agentId: localAgent.agentId, written: w.result.written };
    `,
  );
  assert.equal(combSetup.written, true);
  const readCombinedMemo = (container, callId) =>
    runInContainerJson(
    container,
    `
      const origin = ${JSON.stringify(combinedOrigin)};
      const session = ${JSON.stringify(combSetup.session)};
      const agentId = ${JSON.stringify(combSetup.agentId)};
      for (let i = 0; i < 80; i += 1) {
        const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
        const a = list.agents?.find((x) => x.agentId === agentId);
        if (a?.connected && a.acknowledged?.revision > 0 && a.acknowledged.active?.some((p) => p.pluginId === "example.memo")) break;
        await new Promise((d) => setTimeout(d, 150));
      }
      let r;
      // The Agent can be connected and still reconciling, which refuses calls for a moment.
      for (let i = 0; i < 80; i += 1) {
        r = await apiCall(origin, "v1/calls", {
          method: "POST",
          session,
          v1: true,
          body: {
            callId: ${JSON.stringify(callId)} + "-" + i,
            operation: "example.memo/v1/kv",
            target: { kind: "server", environmentId: "env-devc-comb-1" },
            input: { key: "devc-comb" },
          },
        });
        if (r.body?.error?.reason !== "reconciling") break;
        await new Promise((d) => setTimeout(d, 150));
      }
      if (r.status !== 200) throw new Error("combined rebuild read failed: " + JSON.stringify(r));
      return r.body;
    `,
  );

  // A killed service comes back once, with the same identity.
  execUser(devC1, "kill", "-KILL", String(first.pid));
  const afterCrash = await waitUntil(() => {
    const now = serviceProcess(devC1);
    return now && now.pid !== first.pid ? now : null;
  }, "s6 to restart the killed service");
  assert.equal(afterCrash.version, version);
  assert.equal((await waitUntil(healthz, "health after the crash")).fingerprint, h1.fingerprint);

  // An intentional stop stays stopped.
  sudoS6(devC1, "s6-svc", "-wD", "-d");
  await sleep(2_500);
  assert.equal(serviceProcess(devC1), null, "a stopped service must stay stopped");
  const whileStopped = asUser(devC1, "kiroshi-update", version);
  assert.equal(whileStopped.status, 0, whileStopped.stderr);
  assert.match(whileStopped.stdout, /The service is stopped/u);
  await sleep(2_000);
  assert.equal(serviceProcess(devC1), null, "an update must not start a stopped service");
  sudoS6(devC1, "s6-svc", "-u");
  await waitUntil(healthz, "health after starting again");
  console.log("PASS combined: starts under s6, paired example.memo@1.0.0 write, crash recovery, and intentional stop");

  // Update in the running container: same container, new version, same identity and plugin state.
  const update = asUser(devC1, "kiroshi-update");
  assert.equal(update.status, 0, update.stdout + update.stderr);
  const hUpdated = await waitUntil(async () => {
    const h = await healthz();
    return h.version === nextVersion ? h : null;
  }, "updated version");
  assert.equal(hUpdated.fingerprint, h1.fingerprint, "signing identity must survive an update");
  assert.equal(serviceProcess(devC1).version, nextVersion);
  assert.equal(readCombinedMemo(devC1, "devc-comb-read-updated").result.value, "retained-devc-comb-v1");
  console.log("PASS combined: kiroshi-update replaced the running version without a rebuild and kept identity and plugin state");

  // Rebuild Dev Container (destroy devC1, start fresh devC2 with SAME scoped volume, NO plugin reinstall!).
  docker("rm", "-f", devC1);
  const devC2 = `kiroshi-devc-comb-2-${runId}`;
  launchCombinedDevC(devC2);
  await startLocalT3InContainer(devC2, {
    envId: "env-devc-comb-1",
    label: "DevC Combined T3",
    stateFile: "/var/lib/t3-state/comb-sessions.json",
  });
  const hRebuild = await waitUntil(healthz, "rebuilt combined service");
  assert.equal(hRebuild.version, version, "a rebuild installs the configured version");
  assert.equal(hRebuild.fingerprint, h1.fingerprint, "signing identity must persist across Dev Container rebuild");
  assert.equal(hRebuild.build, h1.build);

  // Repeat paired plugin operation after rebuild WITHOUT reinstalling plugins or re-pairing!
  const combRead = readCombinedMemo(devC2, "devc-comb-read-2");
  assert.equal(combRead.result.exists, true);
  assert.equal(combRead.result.value, "retained-devc-comb-v1");
  console.log("PASS combined: a rebuild preserved identity, plugin, and retained state without reinstall");
  } else {

  // =========================================================================
  // 2. AGENT-ONLY DEV CONTAINER CONNECTED TO SHARED CONTROLLER + REBUILD
  // =========================================================================
  const ctrlImage = `kiroshi-feat-ctrl:${runId}`;
  createdImages.push(ctrlImage);
  // The Controller is updated first, so it runs the newer release.
  buildKiroshiImage({ tag: ctrlImage, npmArtifactFile: join(packOut, nextVersion, "npm-artifact.json") });
  await checkSudo(ctrlImage);

  const sharedOrigin = "https://kiroshi.lan:8443";
  const ctrlVol = `kiroshi-feat-ctrl-vol-${runId}`;
  docker("volume", "create", ctrlVol);
  createdVolumes.push(ctrlVol);
  const ctrlC = `kiroshi-feat-ctrl-${runId}`;
  createdContainers.push(ctrlC);
  docker(
    "run",
    "-d",
    "--name",
    ctrlC,
    "--network",
    netName,
    "--network-alias",
    "kiroshi.lan",
    "-v",
    `${ctrlVol}:/var/lib/kiroshi`,
    "-v",
    `${tlsDir}:/tls:ro`,
    "-v",
    `${memoDir}:/plugins/memo:ro`,
    "-e",
    "KIROSHI_ROLE=controller",
    "-e",
    `KIROSHI_ORIGIN=${sharedOrigin}`,
    "-e",
    "KIROSHI_LISTEN=0.0.0.0:8443",
    "-e",
    "KIROSHI_TLS_CERT=/tls/srv-cert.pem",
    "-e",
    "KIROSHI_TLS_KEY=/tls/srv-key.pem",
    "-e",
    "KIROSHI_OIDC_ISSUER=https://oidc.lan:9443",
    "-e",
    "KIROSHI_OIDC_CLIENT_ID=kiroshi-feat",
    "-e",
    `KIROSHI_OWNERS=["alice-feat"]`,
    "-e",
    "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
    ctrlImage,
  );

  // Wait for shared Controller readiness and sign in as owner.
  await waitUntil(() => {
    try {
      const r = runOnNetJson(`const r = await fetch(${JSON.stringify(sharedOrigin)} + "/healthz"); return { ok: r.status === 200 };`);
      return r.ok;
    } catch {
      return false;
    }
  }, "shared Controller /healthz");

  const { session: ownerSession } = runOnNetJson(`
    const origin = ${JSON.stringify(sharedOrigin)};
    const session = await oidcSignIn(origin);
    return { session };
  `);

  // Build Agent-only Dev Container image (ROLE=agent, NO frontend port, NO scheduler).
  const agentDevcTag = `kiroshi-devc-agent:${runId}`;
  await buildFeatureImage({
    tag: agentDevcTag,
    options: {
      VERSION: version,
      ROLE: "agent",
      CONTROLLERORIGIN: sharedOrigin,
      SERVERURL: "http://127.0.0.1:3773",
      CACERT: "/tls/ca-cert.pem",
    },
  });

  const agentVol = `kiroshi-state-devc-agent-${runId}`;
  docker("volume", "create", agentVol);
  createdVolumes.push(agentVol);

  const launchAgentDevC = (name) => {
    createdContainers.push(name);
    docker(
      "run",
      "-d",
      "--name",
      name,
      "--network",
      netName,
      "-v",
      `${agentVol}:/var/lib/kiroshi`,
      "-v",
      `${tlsDir}:/tls:ro`,
      "-v",
      `${SYNTHETIC_T3_SCRIPT}:/opt/test/synthetic-t3-server.mjs:ro`,
      "-v",
      `${t3StateDir}:/var/lib/t3-state`,
      agentDevcTag,
    );
  };

  // Start Agent-only Dev Container #1.
  const agentDevc1 = `kiroshi-devc-agent-1-${runId}`;
  launchAgentDevC(agentDevc1);
  await startLocalT3InContainer(agentDevc1, {
    envId: "env-devc-agent-1",
    label: "DevC Agent T3",
    stateFile: "/var/lib/t3-state/agent-sessions.json",
    token: "pair-devc-agent-1",
  });

  const queryAgents = () =>
    runOnNetJson(`return (await apiCall(${JSON.stringify(sharedOrigin)}, "v1/agents", { session: ${JSON.stringify(ownerSession)}, version: "1.7" })).body;`);
  const thisAgent = () => queryAgents().agents?.find((a) => a.server?.environmentId === "env-devc-agent-1");

  // Once the local T3 Code server is reachable, the Agent requests enrollment automatically.
  const enrolledAgent = await waitUntil(thisAgent, "Agent-only Dev Container enrollment", 60_000);
  assert.equal(serviceProcess(agentDevc1).version, version);

  // Confirm NO frontend port (3780) is listening and NO Controller/scheduler store exists!
  const noFrontend = execUser(agentDevc1, NODE, "-e", `fetch("http://127.0.0.1:3780/healthz").then(()=>console.log("OPEN"),()=>console.log("CLOSED"))`);
  assert.equal(noFrontend, "CLOSED", "Agent-only Dev Container must NOT start a frontend HTTP server");
  assert.equal(docker("exec", agentDevc1, "bash", "-c", "test ! -e /var/lib/kiroshi/controller && test ! -e /var/lib/kiroshi/builds && echo OK"), "OK");

  const agentId = enrolledAgent.agentId;

  runOnNetJson(`
    const origin = ${JSON.stringify(sharedOrigin)};
    const session = ${JSON.stringify(ownerSession)};
    const agentId = ${JSON.stringify(agentId)};
    const must = (label, r, statuses = [200, 201]) => {
      if (!statuses.includes(r.status)) throw new Error(label + " failed: " + r.status + " " + JSON.stringify(r.body));
      return r.body;
    };
    must("approve", await applyChange(origin, session, { kind: "agent.approve", agentId }), [200]);
    for (let i = 0; i < 60; i += 1) {
      const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
      if (list.agents?.find((a) => a.agentId === agentId && a.connected && typeof a.acknowledged?.revision === "number")) break;
      await new Promise((d) => setTimeout(d, 150));
    }
    must("pair", await apiCall(origin, "pairings", {
      method: "POST",
      session,
      body: { link: "http://127.0.0.1:3773/pair#token=pair-devc-agent-1", environmentId: "env-devc-agent-1" },
    }), [201]);
    const staged = must("stage", await apiCall(origin, "plugins/stage", {
      method: "POST",
      session,
      body: { kind: "local", directory: "/plugins/memo" },
    }), [201]);
    must("trust", await apiCall(origin, "plugins/trust", {
      method: "POST",
      session,
      body: { stagedId: staged.stagedId },
    }), [201]);
    must("base", await apiCall(origin, "configuration/base", {
      method: "POST",
      session,
      body: { expectedRevision: 0, layer: { id: "base", name: "Base", plugins: { "example.memo": { enabled: true, settings: {} } } } },
    }), [201]);
    must("personal", await apiCall(origin, "configuration/personal", {
      method: "PUT",
      session,
      body: { expectedRevision: 0, layers: [{ id: "p1", name: "Enable Memo", plugins: { "example.memo": { enabled: true, settings: {} } } }] },
    }), [200]);
    must("policy", await applyChange(origin, session, { kind: "policy.put", policy: "policy-memo", plugins: ["example.memo"] }), [200]);
    must("binding", await applyChange(origin, session, { kind: "binding.create", policy: "policy-memo", selector: { kind: "agent", agentId } }), [200]);
  `);

  // Verify Agent-only Dev Container #1 acknowledges `example.memo@1.0.0`!
  await waitUntil(() => {
    const a = queryAgents().agents?.find((x) => x.agentId === agentId);
    return a?.connected && a.acknowledged?.revision > 0 && a.acknowledged.active?.some((p) => p.pluginId === "example.memo" && p.version === "1.0.0")
      ? a
      : null;
  }, "Agent-only Dev Container #1 active example.memo@1.0.0");

  // Invoke pinned, paired plugin operation writing durable state on Agent-only Dev Container #1!
  const agentWrite = runOnNetJson(`
    const r = await apiCall(${JSON.stringify(sharedOrigin)}, "v1/calls", {
      method: "POST",
      session: ${JSON.stringify(ownerSession)},
      v1: true,
      body: {
        callId: "devc-agent-write-1",
        operation: "example.memo/v1/kv",
        target: { kind: "server", environmentId: "env-devc-agent-1" },
        input: { key: "devc-agent", value: "retained-devc-agent-v1" },
      },
    });
    if (r.status !== 200) throw new Error("devc agent write failed: " + JSON.stringify(r));
    return r.body;
  `);
  assert.equal(agentWrite.result.written, true);
  const fpBefore = execUser(agentDevc1, "kiroshi", "fingerprint", "--state", "/var/lib/kiroshi");
  console.log(`PASS Agent-only Dev Container #1 (${agentId}) acknowledged example.memo@1.0.0 and wrote durable state with zero frontend/scheduler`);

  const readAgentMemo = (callId) =>
    runOnNetJson(`
    const r = await apiCall(${JSON.stringify(sharedOrigin)}, "v1/calls", {
      method: "POST",
      session: ${JSON.stringify(ownerSession)},
      v1: true,
      body: {
        callId: ${JSON.stringify(callId)},
        operation: "example.memo/v1/kv",
        target: { kind: "server", environmentId: "env-devc-agent-1" },
        input: { key: "devc-agent" },
      },
    });
    if (r.status !== 200) throw new Error("devc agent rebuild read failed: " + JSON.stringify(r));
    return r.body;
  `);

  const t3Pid = () => execUser(agentDevc1, "pgrep", "-f", "synthetic-t3-server.mjs");
  const t3Before = t3Pid();
  const reconnected = (wanted) =>
    waitUntil(() => {
      const a = thisAgent();
      return a?.connected && a.runtime.kiroshi === wanted && a.acknowledged?.active?.some((p) => p.pluginId === "example.memo") ? a : null;
    }, `the Agent on ${wanted}`, 60_000);
  const sameAgent = (callId) => {
    assert.equal(execUser(agentDevc1, "kiroshi", "fingerprint", "--state", "/var/lib/kiroshi"), fpBefore);
    assert.equal(readAgentMemo(callId).result.value, "retained-devc-agent-v1");
    assert.equal(t3Pid(), t3Before, "the T3 Code server keeps running");
  };
  assert.equal((await reconnected(version)).updateSupport, "devcontainer-feature");
  assert.equal(docker("exec", agentDevc1, "stat", "-c", "%U %a", "/opt/kiroshi", "/opt/kiroshi/agent.sock"), `${USER} 755\n${USER} 600`);

  // A release that does not start: the one before runs again by itself.
  const broken = asUser(agentDevc1, "kiroshi-update", brokenVersion);
  assert.equal(broken.status, 1, broken.stdout + broken.stderr);
  assert.match(broken.stderr, new RegExp(`${brokenVersion} exited with code 3 while it started\\..*Kiroshi ${version} runs again`, "u"));
  assert.equal(serviceProcess(agentDevc1).version, version);
  await reconnected(version);
  sameAgent("devc-agent-read-rolled-back");
  const shown = execUser(agentDevc1, "kiroshi-update", "--status");
  for (const line of [`image version: ${version}`, `selected version: ${version}`, `running version: ${version}`, "queued version: none", "agent: ready", `last update: ${brokenVersion} rolled back`]) assert.ok(shown.includes(line), `${line} in\n${shown}`);

  // The same while the container reaches nothing: neither the registry nor the Controller is needed.
  assert.equal(asUser(agentDevc1, "kiroshi-update", "--no-restart", brokenVersion).status, 0);
  assert.equal(serviceProcess(agentDevc1).version, version, "a queued release does not run yet");
  docker("network", "disconnect", netName, agentDevc1);
  const offlineBefore = serviceProcess(agentDevc1).pid;
  sudoS6(agentDevc1, "s6-svc", "-r");
  await waitUntil(() => {
    const now = serviceProcess(agentDevc1);
    return now?.version === version && now.pid !== offlineBefore && execUser(agentDevc1, "kiroshi-update", "--status").includes("queued version: none");
  }, "the release before, without a network", 60_000);
  docker("network", "connect", netName, agentDevc1);
  await reconnected(version);
  console.log("PASS agent: a release that does not start was taken back, also without a network");

  // An owner presses the button on the Controller.
  const ownerPost = (path) => runOnNetJson(`return apiCall(${JSON.stringify(sharedOrigin)}, ${JSON.stringify(path)}, { method: "POST", session: ${JSON.stringify(ownerSession)}, version: "1.7", body: {} });`);
  const started = ownerPost("controller/update-servers");
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.targetVersion, nextVersion);
  const finished = await waitUntil(() => {
    const { rollout } = queryAgents();
    return ["running", "cancelling"].includes(rollout.phase) ? null : rollout;
  }, "the update from the Controller", 180_000);
  assert.equal(finished.phase, "completed", JSON.stringify(finished));
  assert.equal(serviceProcess(agentDevc1).version, nextVersion);
  await reconnected(nextVersion);
  sameAgent("devc-agent-read-updated");
  assert.equal(ownerPost("controller/update-servers").body.error.reason, "no_servers_to_update");
  console.log("PASS agent: the Controller updated the running Agent; same identity, approval, plugin state and T3 Code server");

  // A stopped service stays stopped, and tries the release when it next starts. No registry is needed to go back.
  sudoS6(agentDevc1, "s6-svc", "-wD", "-d");
  const queued = asUser(agentDevc1, "kiroshi-update", version);
  assert.equal(queued.status, 0, queued.stderr);
  assert.match(queued.stdout, /The service is stopped/u);
  await sleep(2_500);
  assert.equal(serviceProcess(agentDevc1), null, "an update must not start a stopped service");
  sudoS6(agentDevc1, "s6-svc", "-u");
  await waitUntil(() => execUser(agentDevc1, "readlink", "/opt/kiroshi/current") === `versions/${version}`, "the queued release to be selected", 60_000);
  await reconnected(version);
  const byHand = asUser(agentDevc1, "kiroshi-update");
  assert.equal(byHand.status, 0, byHand.stdout + byHand.stderr);
  assert.match(byHand.stdout, new RegExp(`runs Kiroshi ${nextVersion}, and its Agent is ready`, "u"));
  await reconnected(nextVersion);
  sameAgent("devc-agent-read-by-hand");
  console.log("PASS agent: a stopped service stayed stopped, and kiroshi-update waited until the Agent was ready");

  // The Dev Container CLI changes the user's ID and hands over the home alone.
  const remappedTag = `kiroshi-devc-agent-remapped:${runId}`;
  const remapDir = mkdtempSync(join(scratch, "remap-"));
  writeFileSync(join(remapDir, "Dockerfile"), `FROM ${agentDevcTag}\nRUN usermod --uid 1500 ${USER}\n`);
  createdImages.push(remappedTag);
  await execFileAsync("docker", ["build", "-q", "-t", remappedTag, remapDir]);
  const remappedAgent = `kiroshi-devc-agent-remapped-${runId}`;
  createdContainers.push(remappedAgent);
  docker("run", "-d", "--name", remappedAgent, remappedTag);
  await waitUntil(() => serviceProcess(remappedAgent)?.version === version, "an Agent under a changed user ID", 60_000);
  assert.equal(docker("exec", remappedAgent, "find", "/opt/kiroshi", "!", "-uid", "1500"), "", "the whole installation follows the user ID");
  assert.equal(docker("exec", remappedAgent, "stat", "-c", "%a", "/opt/kiroshi"), "755");
  console.log("PASS agent: the installation follows a changed user ID");

  // Rebuild Agent-only Dev Container (destroy #1, launch fresh #2 with SAME scoped volume, NO enroll code, NO plugin reinstall!).
  docker("rm", "-f", agentDevc1);
  await waitUntil(() => queryAgents().agents.find((a) => a.agentId === agentId && !a.connected), "Agent-only Dev Container #1 disconnect");

  const agentDevc2 = `kiroshi-devc-agent-2-${runId}`;
  launchAgentDevC(agentDevc2);
  await startLocalT3InContainer(agentDevc2, {
    envId: "env-devc-agent-1",
    label: "DevC Agent T3",
    stateFile: "/var/lib/t3-state/agent-sessions.json",
  });

  const fpAfter = execUser(agentDevc2, "kiroshi", "fingerprint", "--state", "/var/lib/kiroshi");
  assert.equal(fpAfter, fpBefore, "Agent Ed25519 key fingerprint must survive Dev Container rebuild");

  await waitUntil(() => {
    const a = queryAgents().agents?.find((x) => x.agentId === agentId);
    // The Controller shows the last known version until the Agent sends its own.
    return a?.connected && a.runtime.kiroshi === version && a.acknowledged?.revision > 0 && a.acknowledged.active?.some((p) => p.pluginId === "example.memo" && p.version === "1.0.0")
      ? a
      : null;
  }, "Agent-only Dev Container #2 reconnected and reconciled example.memo@1.0.0");

  const moved = spawnSync("docker", ["logs", agentDevc2], { encoding: "utf8" });
  assert.match(moved.stdout + moved.stderr, new RegExp(`"agent-version-changed","from":"${nextVersion}","to":"${version}"`, "u"), "the log says that the image brought another release");

  const agentRead = readAgentMemo("devc-agent-read-2");
  assert.equal(agentRead.result.exists, true);
  assert.equal(agentRead.result.value, "retained-devc-agent-v1");
  console.log("PASS agent: a rebuild reconnected, reconciled example.memo@1.0.0 without reinstall, and preserved state");
  }
  failed = false;
  }
} finally {
  cleanup();
}
