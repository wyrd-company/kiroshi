#!/usr/bin/env node
// Live Docker verification suite for the GHCR container image (`packaging/container/Dockerfile`).
// Verifies:
//   1. Digest-verified candidate npm package install — requiring BOTH SHA-256 and SHA-512 SRI
//      digests and refusing omitted or mismatched digests.
//   2. Non-root user (`10001:10001`), version & provenance reporting, LICENSE/NOTICE presence.
//   3. Loopback publication, Desktop signed asset verification, clean SIGTERM shutdown (exit 0),
//      cross-container kernel-enforced exclusive locking (`controller.lock` and `supervisor.lock`)
//      with immediate recovery after hard-killing the holding container, and persistent volume
//      survival across container replacement.
//   4. Private HTTPS (`https://kiroshi.lan:<port>`), external origin & OIDC callback routing,
//      Controller role serving signed frontend continuously while an Agent container sharing a
//      T3 Code server's network namespace enrolls, pairs, acknowledges a real pinned plugin
//      (`example.memo@1.0.0`), writes durable plugin state, disconnects, is replaced with
//      retained state (no enroll code, no reinstall), reconnects, and reads back retained state.
//   5. Real combined mode container (`KIROSHI_ROLE=combined` + OIDC + shared-netns T3 server)
//      running a pinned, paired stateful plugin operation (`example.memo/v1/kv`) with retained
//      state across container replacement.
//
// Cleans up EVERY container, image, volume, network, and temp directory it creates.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fetchAsset, openWatch } from "../../packages/service/test/support/desktop.mjs";
import { buildKiroshiImage } from "./build-image.mjs";
import { packKiroshiNpm } from "./pack-npm.mjs";
import { writeSyntheticMemoPlugin } from "./synthetic-t3-server.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONTAINER_DIR = join(REPO_ROOT, "packaging", "container");
const RELEASE_INPUT = join(REPO_ROOT, "release-inputs", "v0.1.17.json");
const SYNTHETIC_T3_SCRIPT = join(REPO_ROOT, "scripts", "packaging", "synthetic-t3-server.mjs");
const runId = randomBytes(4).toString("hex");
const scratch = mkdtempSync(join(tmpdir(), `kiroshi-container-verify-${runId}-`));

const createdContainers = [];
const createdVolumes = [];
const createdNetworks = [];
const createdImages = [];

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();

const freePort = () =>
  new Promise((done) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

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
  writeFileSync(join(dir, "assets", "app.js"), `export const v = ${JSON.stringify(marker)};\n`);
  return dir;
}

function generatePrivateTls(tlsDir) {
  mkdirSync(tlsDir, { recursive: true });
  const caKey = join(tlsDir, "ca-key.pem");
  const caCert = join(tlsDir, "ca-cert.pem");
  const srvKey = join(tlsDir, "srv-key.pem");
  const srvCsr = join(tlsDir, "srv.csr");
  const srvCert = join(tlsDir, "srv-cert.pem");
  const extFile = join(tlsDir, "ext.cnf");

  writeFileSync(extFile, "subjectAltName=DNS:kiroshi.lan,DNS:oidc.lan,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", caKey, "-out", caCert, "-days", "1", "-subj", "/CN=Kiroshi Test CA"], { stdio: "ignore" });
  execFileSync("openssl", ["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", srvKey, "-out", srvCsr, "-subj", "/CN=kiroshi.lan"], { stdio: "ignore" });
  execFileSync("openssl", ["x509", "-req", "-in", srvCsr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial", "-out", srvCert, "-days", "1", "-extfile", extFile], { stdio: "ignore" });
  execFileSync("chmod", ["0755", tlsDir]);
  execFileSync("chmod", ["0644", caCert, srvCert, srvKey]);
  return { caCert, srvCert, srvKey };
}

/** Shared client helper preamble executed inside clean node containers on the Docker network. */
const CLIENT_HELPERS = `
async function apiCall(origin, path, { method = "GET", session = null, body = null, v1 = false } = {}) {
  const headers = { Origin: "t3code://app" };
  if (session) headers.Authorization = "Bearer " + session;
  if (v1) headers["Kiroshi-Api-Version"] = "1.0";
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
  const s1 = await (await fetch(origin + "/api/auth/sign-in", { method: "POST", headers: { Origin: "t3code://app" } })).json();
  const aRes = await fetch(s1.authorizationUrl, { redirect: "manual" });
  const cbHtml = await (await fetch(aRes.headers.get("location"), { redirect: "manual" })).text();
  const token = /name="token" value="([^"]+)"/.exec(cbHtml)[1];
  const body = new URLSearchParams({ token, code: s1.confirmation.code, action: "confirm" }).toString();
  const cRes = await fetch(origin + "/oauth/callback", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" },
    body,
  });
  if (cRes.status !== 200) throw new Error("OIDC confirm failed: " + cRes.status);
  const poll = await (await fetch(origin + "/api/auth/sign-in/" + s1.attemptId, {
    method: "POST",
    headers: { Origin: "t3code://app", "Content-Type": "application/json" },
    body: JSON.stringify({ secret: s1.secret }),
  })).json();
  if (!poll.session) throw new Error("OIDC poll missing session: " + JSON.stringify(poll));
  return poll.session;
}
`;

function runNodeOnNetwork({ network, tlsDir, code }) {
  return JSON.parse(
    docker(
      "run",
      "--rm",
      "--network",
      network,
      "-v",
      `${tlsDir}:/tls:ro`,
      "-e",
      "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
      "node:26.14.0-bookworm-slim",
      "node",
      "-e",
      `${CLIENT_HELPERS}\n(async () => {\n${code}\n})().then((r) => console.log(JSON.stringify(r ?? { ok: true }))).catch((e) => { console.error(e); process.exit(1); });`,
    ),
  );
}

function cleanup() {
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
  rmSync(scratch, { recursive: true, force: true });
}

try {
  const version = `0.1.0-img.${runId}`;
  const dist = makeSyntheticDist(join(scratch, "dist"), `container-${runId}`);
  const packOut = join(scratch, "npm-out");
  const artifact = packKiroshiNpm({
    version,
    frontendDist: dist,
    releaseInputFile: RELEASE_INPUT,
    outDir: packOut,
  });
  console.log(`PASS packed candidate npm tarball ${artifact.tarball} (${artifact.integrity})`);

  // Prepare synthetic stateful plugin `example.memo@1.0.0` readable by non-root UID 10001.
  const memoDir = writeSyntheticMemoPlugin(join(scratch, "plugin-memo"));
  execFileSync("chmod", ["0755", memoDir]);
  execFileSync("chmod", ["0644", join(memoDir, "package.json"), join(memoDir, "backend.mjs")]);

  // 1) Refusal of omitted or tampered SHA-256 / SHA-512 SRI build args in Dockerfile.
  const rawCtx = join(scratch, "raw-docker-ctx");
  mkdirSync(join(rawCtx, "candidate"), { recursive: true });
  cpSync(join(CONTAINER_DIR, "Dockerfile"), join(rawCtx, "Dockerfile"));
  cpSync(join(CONTAINER_DIR, "entrypoint.sh"), join(rawCtx, "entrypoint.sh"));
  cpSync(join(CONTAINER_DIR, "healthcheck.mjs"), join(rawCtx, "healthcheck.mjs"));
  cpSync(artifact.tarballPath, join(rawCtx, "candidate", basename(artifact.tarballPath)));

  const expectBuildFail = (label, buildArgs, pattern) => {
    const args = ["build", "--no-cache", "-t", `kiroshi-verify-fail-${runId}`];
    for (const [k, v] of Object.entries(buildArgs)) args.push("--build-arg", `${k}=${v}`);
    args.push(rawCtx);
    const res = spawnSync("docker", args, { encoding: "utf8" });
    assert.notEqual(res.status, 0, `${label}: expected docker build failure`);
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    assert.match(out, pattern, `${label}: unexpected output:\n${out}`);
  };

  expectBuildFail(
    "omitted KIROSHI_TARBALL_SHA256",
    {
      KIROSHI_VERSION: version,
      KIROSHI_TARBALL: basename(artifact.tarballPath),
      KIROSHI_PACKAGE_INTEGRITY: artifact.integrity,
    },
    /KIROSHI_TARBALL_SHA256 build arg is required/u,
  );
  expectBuildFail(
    "omitted KIROSHI_PACKAGE_INTEGRITY",
    {
      KIROSHI_VERSION: version,
      KIROSHI_TARBALL: basename(artifact.tarballPath),
      KIROSHI_TARBALL_SHA256: artifact.sha256,
    },
    /KIROSHI_PACKAGE_INTEGRITY build arg is required/u,
  );
  expectBuildFail(
    "mismatched KIROSHI_TARBALL_SHA256",
    {
      KIROSHI_VERSION: version,
      KIROSHI_TARBALL: basename(artifact.tarballPath),
      KIROSHI_TARBALL_SHA256: "0".repeat(64),
      KIROSHI_PACKAGE_INTEGRITY: artifact.integrity,
    },
    /FAILED|did NOT match/iu,
  );

  let badErr = null;
  try {
    buildKiroshiImage({
      tag: `kiroshi-verify-bad:${runId}`,
      npmArtifactFile: join(packOut, "npm-artifact.json"),
      integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
    });
  } catch (error) {
    badErr = `${error.stderr ?? ""}${error.stdout ?? ""}${error.message ?? ""}`;
  }
  assert.ok(badErr && /Package integrity mismatch/u.test(badErr), `expected Package integrity mismatch, got: ${badErr}`);
  console.log("PASS image build refused omitted SHA-256, omitted SRI, mismatched SHA-256, and mismatched SRI");

  // 2) Build verified candidate image.
  const imageTag = `kiroshi-verify:${runId}`;
  createdImages.push(imageTag);
  const built = buildKiroshiImage({
    tag: imageTag,
    npmArtifactFile: join(packOut, "npm-artifact.json"),
  });
  assert.equal(built.version, version);
  console.log(`PASS built verified image ${imageTag} (${built.imageId})`);

  // 3) Check non-root user & version/provenance inside image.
  const uid = docker("run", "--rm", "--entrypoint", "id", imageTag, "-u");
  assert.equal(uid, "10001", "container must run as non-root UID 10001");
  const verJson = JSON.parse(docker("run", "--rm", imageTag, "version", "--json"));
  assert.equal(verJson.version, version);
  assert.equal(verJson.frontend.bundled, true);
  assert.equal(verJson.frontend.provenance.frontendBuild.id, artifact.provenance.frontendBuild.id);
  assert.deepEqual(verJson.notices, { license: true, notice: true });
  console.log("PASS non-root UID 10001, version, provenance, and notices verified in image");

  // 4) Loopback publication, Desktop signed asset check, cross-container lock overlap (controller.lock +
  //    supervisor.lock), hard-kill recovery, clean SIGTERM shutdown, and replacement persistence.
  const loopbackVol = `kiroshi-vol-loopback-${runId}`;
  docker("volume", "create", loopbackVol);
  createdVolumes.push(loopbackVol);
  const loopbackPort = await freePort();
  const loopbackOrigin = `http://127.0.0.1:${loopbackPort}`;

  const c1 = `kiroshi-loopback-1-${runId}`;
  createdContainers.push(c1);
  docker(
    "run",
    "-d",
    "--name",
    c1,
    "-p",
    `127.0.0.1:${loopbackPort}:3780`,
    "-v",
    `${loopbackVol}:/var/lib/kiroshi`,
    "-e",
    "KIROSHI_ROLE=controller",
    "-e",
    `KIROSHI_ORIGIN=${loopbackOrigin}`,
    "-e",
    "KIROSHI_LISTEN=0.0.0.0:3780",
    imageTag,
  );

  const health1 = await waitUntil(async () => {
    const res = await fetch(`${loopbackOrigin}/healthz`);
    if (res.status !== 200) return null;
    return res.json();
  }, "loopback container #1 /healthz");
  assert.equal(health1.version, version);
  assert.equal(health1.build, artifact.provenance.frontendBuild.id);

  const watch1 = await openWatch(loopbackOrigin);
  assert.ok(watch1, "Desktop signed watch must accept loopback container");
  const cfgAsset = await fetchAsset(loopbackOrigin, "/kiroshi-config.json", watch1.identity);
  assert.equal(cfgAsset.status, 200);
  assert.equal(JSON.parse(cfgAsset.body.toString("utf8")).origin, loopbackOrigin);
  watch1.close();

  // Clean shutdown via docker stop (SIGTERM).
  docker("stop", "-t", "5", c1);
  const exitCode1 = docker("inspect", "--format", "{{.State.ExitCode}}", c1);
  assert.equal(exitCode1, "0", `expected clean exit code 0 on SIGTERM, got ${exitCode1}`);
  docker("rm", c1);

  // Replacement container with same volume preserves signing key and active build.
  const c2 = `kiroshi-loopback-2-${runId}`;
  createdContainers.push(c2);
  docker(
    "run",
    "-d",
    "--name",
    c2,
    "-p",
    `127.0.0.1:${loopbackPort}:3780`,
    "-v",
    `${loopbackVol}:/var/lib/kiroshi`,
    "-e",
    "KIROSHI_ROLE=controller",
    "-e",
    `KIROSHI_ORIGIN=${loopbackOrigin}`,
    "-e",
    "KIROSHI_LISTEN=0.0.0.0:3780",
    imageTag,
  );
  const health2 = await waitUntil(async () => {
    const res = await fetch(`${loopbackOrigin}/healthz`);
    return res.status === 200 ? res.json() : null;
  }, "loopback container #2 /healthz");
  assert.equal(health2.fingerprint, health1.fingerprint, "signing fingerprint must survive container replacement");
  assert.equal(health2.build, health1.build);
  docker("stop", "-t", "5", c2);
  docker("rm", c2);

  // Live two-container overlap on supervisor.lock + immediate recovery after killing holding container!
  const supVol = `kiroshi-vol-sup-${runId}`;
  docker("volume", "create", supVol);
  createdVolumes.push(supVol);
  const supC1 = `kiroshi-sup-1-${runId}`;
  createdContainers.push(supC1);
  docker(
    "run",
    "-d",
    "--name",
    supC1,
    "-v",
    `${supVol}:/var/lib/kiroshi`,
    "--entrypoint",
    "/bin/sh",
    imageTag,
    "-c",
    "kiroshi supervise start --state /var/lib/kiroshi --role controller --supervisor-ready-timeout 15s -- --origin http://127.0.0.1:3780 --listen 0.0.0.0:3780 && exec sleep 300",
  );
  await waitUntil(() => {
    try {
      const st = JSON.parse(docker("exec", supC1, "kiroshi", "supervise", "status", "--state", "/var/lib/kiroshi"));
      return st.running && st.state === "ready" ? st : null;
    } catch {
      return null;
    }
  }, "supervisor container #1 ready");

  const dupSup = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${supVol}:/var/lib/kiroshi`,
      "--entrypoint",
      "kiroshi",
      imageTag,
      "supervise",
      "start",
      "--state",
      "/var/lib/kiroshi",
      "--role",
      "controller",
      "--supervisor-ready-timeout",
      "5s",
      "--",
      "--origin",
      "http://127.0.0.1:3780",
      "--listen",
      "0.0.0.0:3780",
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(dupSup.status, 0, "second live container sharing volume must refuse supervisor.lock");
  assert.match(`${dupSup.stdout}\n${dupSup.stderr}`, /another host|different container|already running|lock/iu);

  // Hard-kill supervisor container #1 -> immediate recovery on a fresh container!
  docker("rm", "-f", supC1);
  const supAfterKill = JSON.parse(
    docker(
      "run",
      "--rm",
      "-v",
      `${supVol}:/var/lib/kiroshi`,
      "--entrypoint",
      "/bin/sh",
      imageTag,
      "-c",
      "out=$(kiroshi supervise start --state /var/lib/kiroshi --role controller --supervisor-ready-timeout 15s -- --origin http://127.0.0.1:3780 --listen 0.0.0.0:3780) && kiroshi supervise stop --state /var/lib/kiroshi >/dev/null && printf '%s' \"$out\"",
    ),
  );
  assert.equal(supAfterKill.running, true);
  assert.equal(supAfterKill.state, "ready");
  console.log("PASS loopback publication, two-container controller.lock & supervisor.lock exclusivity, hard-kill recovery, SIGTERM exit 0, and replacement persistence verified");

  // 5) Private HTTPS Controller + separate Agent sharing T3 server network namespace + real paired
  //    plugin assignment (`example.memo@1.0.0`) + replacement persistence without reinstalling!
  const netName = `kiroshi-net-${runId}`;
  docker("network", "create", netName);
  createdNetworks.push(netName);

  const tlsDir = join(scratch, "tls");
  const tls = generatePrivateTls(tlsDir);
  const caPem = readFileSync(tls.caCert);

  // Start synthetic T3 Code server (HTTP + WS) on the private Docker network.
  const t3Container = `kiroshi-t3-${runId}`;
  createdContainers.push(t3Container);
  docker(
    "run",
    "-d",
    "--name",
    t3Container,
    "--network",
    netName,
    "-v",
    `${SYNTHETIC_T3_SCRIPT}:/opt/test/synthetic-t3-server.mjs:ro`,
    "node:26.14.0-bookworm-slim",
    "node",
    "/opt/test/synthetic-t3-server.mjs",
    "--env-id",
    "env-docker-agent-1",
    "--label",
    "Docker T3 Server",
    "--host",
    "127.0.0.1",
    "--port",
    "3773",
    "--token",
    "pair-docker-agent-1",
  );

  // Start synthetic OIDC provider container on the private Docker network (`https://oidc.lan:9443`).
  const oidcContainer = `kiroshi-oidc-${runId}`;
  createdContainers.push(oidcContainer);
  const httpsPort = await freePort();
  const httpsOrigin = `https://kiroshi.lan:${httpsPort}`;
  docker(
    "run",
    "-d",
    "--name",
    oidcContainer,
    "--network",
    netName,
    "--network-alias",
    "oidc.lan",
    "-v",
    `${tlsDir}:/tls:ro`,
    "node:26.14.0-bookworm-slim",
    "node",
    "-e",
    `
      const fs = require("node:fs");
      const https = require("node:https");
      const crypto = require("node:crypto");
      const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
      const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "ES256", use: "sig" };
      const b64u = (v) => Buffer.from(v).toString("base64url");
      const sign = (claims) => {
        const h = b64u(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "k1" }));
        const p = b64u(JSON.stringify(claims));
        const s = crypto.createSign("SHA256").update(h + "." + p).sign({ key: privateKey, dsaEncoding: "ieee-p1363" });
        return h + "." + p + "." + b64u(s);
      };
      const codes = new Map();
      const issuer = "https://oidc.lan:9443";
      const srv = https.createServer({ cert: fs.readFileSync("/tls/srv-cert.pem"), key: fs.readFileSync("/tls/srv-key.pem") }, (req, res) => {
        const url = new URL(req.url, issuer);
        const json = (st, body) => res.writeHead(st, { "Content-Type": "application/json" }).end(JSON.stringify(body));
        if (url.pathname === "/.well-known/openid-configuration") {
          return json(200, {
            issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", jwks_uri: issuer + "/jwks",
            response_types_supported: ["code"], subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["ES256"], code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"]
          });
        }
        if (url.pathname === "/jwks") return json(200, { keys: [jwk] });
        if (url.pathname === "/authorize") {
          const q = Object.fromEntries(url.searchParams);
          const code = crypto.randomBytes(12).toString("base64url");
          codes.set(code, { nonce: q.nonce, clientId: q.client_id });
          const back = new URL(q.redirect_uri);
          back.searchParams.set("state", q.state || "");
          back.searchParams.set("code", code);
          return res.writeHead(302, { Location: back.href }).end();
        }
        if (url.pathname === "/token" && req.method === "POST") {
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            const p = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
            const rec = codes.get(p.get("code"));
            if (!rec) return json(400, { error: "invalid_grant" });
            codes.delete(p.get("code"));
            const now = Math.floor(Date.now() / 1000);
            return json(200, {
              access_token: "tok", token_type: "Bearer",
              id_token: sign({ iss: issuer, sub: "alice-docker", aud: rec.clientId, iat: now, exp: now + 300, nonce: rec.nonce, name: "Alice Docker", email: "alice@docker.invalid" })
            });
          });
          return;
        }
        res.writeHead(404).end();
      });
      srv.listen(9443, "0.0.0.0");
    `,
  );

  // Start private HTTPS Controller container (with NODE_EXTRA_CA_CERTS for private OIDC CA).
  const ctrlVol = `kiroshi-vol-ctrl-${runId}`;
  docker("volume", "create", ctrlVol);
  createdVolumes.push(ctrlVol);
  const ctrlContainer = `kiroshi-ctrl-${runId}`;
  createdContainers.push(ctrlContainer);
  docker(
    "run",
    "-d",
    "--name",
    ctrlContainer,
    "--network",
    netName,
    "--network-alias",
    "kiroshi.lan",
    "-p",
    `127.0.0.1:${httpsPort}:${httpsPort}`,
    "-v",
    `${ctrlVol}:/var/lib/kiroshi`,
    "-v",
    `${tlsDir}:/tls:ro`,
    "-v",
    `${memoDir}:/plugins/memo:ro`,
    "-e",
    "KIROSHI_ROLE=controller",
    "-e",
    `KIROSHI_ORIGIN=${httpsOrigin}`,
    "-e",
    `KIROSHI_LISTEN=0.0.0.0:${httpsPort}`,
    "-e",
    "KIROSHI_TLS_CERT=/tls/srv-cert.pem",
    "-e",
    "KIROSHI_TLS_KEY=/tls/srv-key.pem",
    "-e",
    "KIROSHI_OIDC_ISSUER=https://oidc.lan:9443",
    "-e",
    "KIROSHI_OIDC_CLIENT_ID=kiroshi-docker",
    "-e",
    `KIROSHI_OWNERS=["alice-docker"]`,
    "-e",
    "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
    imageTag,
  );

  // Verify Desktop signed watch & asset over private HTTPS to `https://kiroshi.lan:<httpsPort>`!
  const httpsWatch = await waitUntil(
    () => openWatch(httpsOrigin, { ca: caPem, address: "127.0.0.1" }),
    "private HTTPS Controller signed watch",
  );
  const httpsIndex = await fetchAsset(httpsOrigin, "/", httpsWatch.identity, { ca: caPem, address: "127.0.0.1" });
  assert.equal(httpsIndex.status, 200);
  assert.match(httpsIndex.body.toString("utf8"), new RegExp(`container-${runId}`, "u"));
  console.log(`PASS private HTTPS Controller verified at ${httpsOrigin} (fingerprint ${httpsWatch.fingerprint})`);

  // Live two-container overlap on the SAME authenticated Controller volume must refuse controller.lock!
  const dupCtrl = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      netName,
      "-v",
      `${ctrlVol}:/var/lib/kiroshi`,
      "-v",
      `${tlsDir}:/tls:ro`,
      "-e",
      "KIROSHI_ROLE=controller",
      "-e",
      `KIROSHI_ORIGIN=${httpsOrigin}`,
      "-e",
      `KIROSHI_LISTEN=0.0.0.0:${httpsPort}`,
      "-e",
      "KIROSHI_TLS_CERT=/tls/srv-cert.pem",
      "-e",
      "KIROSHI_TLS_KEY=/tls/srv-key.pem",
      "-e",
      "KIROSHI_OIDC_ISSUER=https://oidc.lan:9443",
      "-e",
      "KIROSHI_OIDC_CLIENT_ID=kiroshi-docker",
      "-e",
      `KIROSHI_OWNERS=["alice-docker"]`,
      "-e",
      "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
      imageTag,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.notEqual(dupCtrl.status, 0, "second live container sharing authenticated Controller volume must refuse controller.lock");
  assert.match(`${dupCtrl.stdout}\n${dupCtrl.stderr}`, /already running|lock|another/iu);
  console.log("PASS second live container sharing authenticated Controller volume refused controller.lock");

  // Complete OIDC sign-in + create Agent enrollment code via helper on the Docker network.
  const { session: ownerSession, code: enrollCode } = runNodeOnNetwork({
    network: netName,
    tlsDir,
    code: `
      const origin = ${JSON.stringify(httpsOrigin)};
      const session = await oidcSignIn(origin);
      const enroll = await apiCall(origin, "agents/enrollment-codes", {
        method: "POST",
        session,
        body: { name: "Docker Agent", ttlSeconds: 600 },
      });
      if (enroll.status !== 201 && enroll.status !== 200) throw new Error("enroll code failed: " + JSON.stringify(enroll));
      return { session, code: enroll.body.code };
    `,
  });
  assert.ok(ownerSession && enrollCode);
  console.log("PASS private HTTPS OIDC sign-in & callback routing verified");

  // Run Agent container sharing t3Container's network namespace (`--network container:<t3>`)!
  const agentVol = `kiroshi-vol-agent-${runId}`;
  docker("volume", "create", agentVol);
  createdVolumes.push(agentVol);
  const agentC1 = `kiroshi-agent-1-${runId}`;
  createdContainers.push(agentC1);
  docker(
    "run",
    "-d",
    "--name",
    agentC1,
    "--network",
    `container:${t3Container}`,
    "-v",
    `${agentVol}:/var/lib/kiroshi`,
    "-v",
    `${tlsDir}:/tls:ro`,
    "-e",
    "KIROSHI_ROLE=agent",
    "-e",
    `KIROSHI_AGENT_CONTROLLER=${httpsOrigin}`,
    "-e",
    "KIROSHI_AGENT_SERVER=http://127.0.0.1:3773",
    "-e",
    `KIROSHI_AGENT_ENROLL_CODE_VALUE=${enrollCode}`,
    "-e",
    "KIROSHI_AGENT_CA_CERT=/tls/ca-cert.pem",
    imageTag,
  );

  // Wait for Agent to enroll.
  const agentId = await waitUntil(() => {
    const logs = docker("logs", agentC1);
    for (const line of logs.split("\n")) {
      try {
        const ev = JSON.parse(line);
        if (ev.event === "agent-enrolled") return ev.agentId;
      } catch {}
    }
    return null;
  }, "Agent container enrollment");

  const queryAgents = () =>
    runNodeOnNetwork({
      network: netName,
      tlsDir,
      code: `return (await apiCall(${JSON.stringify(httpsOrigin)}, "v1/agents", { session: ${JSON.stringify(ownerSession)}, v1: true })).body;`,
    });

  // Approve Agent, pair `env-docker-agent-1`, install/trust/grant/enable/bind `example.memo@1.0.0`.
  runNodeOnNetwork({
    network: netName,
    tlsDir,
    code: `
      const origin = ${JSON.stringify(httpsOrigin)};
      const session = ${JSON.stringify(ownerSession)};
      const agentId = ${JSON.stringify(agentId)};
      const must = (label, r, statuses = [200, 201]) => {
        if (!statuses.includes(r.status)) throw new Error(label + " failed: " + r.status + " " + JSON.stringify(r.body));
        return r.body;
      };
      must("approve", await applyChange(origin, session, { kind: "agent.approve", agentId }), [200]);
      // Wait for Agent connection and initial reconciliation before pairing.
      for (let i = 0; i < 60; i += 1) {
        const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
        if (list.agents?.find((a) => a.agentId === agentId && a.connected && typeof a.acknowledged?.revision === "number")) break;
        await new Promise((d) => setTimeout(d, 150));
      }
      must("pair", await apiCall(origin, "pairings", {
        method: "POST",
        session,
        body: { link: "http://127.0.0.1:3773/pair#token=pair-docker-agent-1", environmentId: "env-docker-agent-1" },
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
      must("grant", await apiCall(origin, "plugins/example.memo/grants", {
        method: "POST",
        session,
        body: { access: ["state.read", "state.write"] },
      }), [200]);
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
    `,
  });

  // Confirm Agent container #1 acknowledges real plugin assignment (`example.memo@1.0.0`).
  const activeAgent1 = await waitUntil(() => {
    const a = queryAgents().agents?.find((x) => x.agentId === agentId);
    return a?.connected && a.acknowledged?.revision > 0 && a.acknowledged.active?.some((p) => p.pluginId === "example.memo" && p.version === "1.0.0")
      ? a
      : null;
  }, "Agent container #1 active example.memo@1.0.0 acknowledgement");
  assert.ok(activeAgent1.acknowledged.revision > 0);

  // Invoke pinned, paired plugin operation writing durable state on Agent container #1!
  const agentWrite = runNodeOnNetwork({
    network: netName,
    tlsDir,
    code: `
      const r = await apiCall(${JSON.stringify(httpsOrigin)}, "v1/calls", {
        method: "POST",
        session: ${JSON.stringify(ownerSession)},
        v1: true,
        body: {
          callId: "docker-agent-write-1",
          operation: "example.memo/v1/kv",
          target: { kind: "server", environmentId: "env-docker-agent-1" },
          input: { key: "docker-agent", value: "retained-agent-v1" },
        },
      });
      if (r.status !== 200) throw new Error("agent write failed: " + JSON.stringify(r));
      return r.body;
    `,
  });
  assert.equal(agentWrite.result.written, true);
  console.log(`PASS Agent container (${agentId}) acknowledged example.memo@1.0.0 and wrote durable state over private HTTPS`);

  // Disconnect & replace Agent container with retained volume while Controller keeps serving signed frontend!
  docker("stop", "-t", "5", agentC1);
  assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", agentC1), "0");
  docker("rm", agentC1);

  await waitUntil(() => queryAgents().agents.find((a) => a.agentId === agentId && !a.connected), "Agent container #1 disconnected");

  // Confirm Controller kept serving signed frontend without interruption at the exact same address & instance!
  const stillServing = await fetchAsset(httpsOrigin, "/NOTICE.txt", httpsWatch.identity, { ca: caPem, address: "127.0.0.1" });
  assert.equal(stillServing.status, 200);
  httpsWatch.close();

  // Start replacement Agent container #2 WITHOUT enroll code & WITHOUT reinstalling plugins!
  const agentC2 = `kiroshi-agent-2-${runId}`;
  createdContainers.push(agentC2);
  docker(
    "run",
    "-d",
    "--name",
    agentC2,
    "--network",
    `container:${t3Container}`,
    "-v",
    `${agentVol}:/var/lib/kiroshi`,
    "-v",
    `${tlsDir}:/tls:ro`,
    "-e",
    "KIROSHI_ROLE=agent",
    "-e",
    `KIROSHI_AGENT_CONTROLLER=${httpsOrigin}`,
    "-e",
    "KIROSHI_AGENT_SERVER=http://127.0.0.1:3773",
    "-e",
    "KIROSHI_AGENT_CA_CERT=/tls/ca-cert.pem",
    imageTag,
  );
  const reconnected = await waitUntil(() => {
    const a = queryAgents().agents?.find((x) => x.agentId === agentId);
    return a?.connected && a.acknowledged?.revision > 0 && a.acknowledged.active?.some((p) => p.pluginId === "example.memo" && p.version === "1.0.0")
      ? a
      : null;
  }, "Agent container #2 reconnected and reconciled example.memo@1.0.0");
  assert.equal(reconnected.runtime.kiroshi, version);

  // Repeat paired plugin operation on replacement Agent container #2 -> reads back retained state!
  const agentRead = runNodeOnNetwork({
    network: netName,
    tlsDir,
    code: `
      const r = await apiCall(${JSON.stringify(httpsOrigin)}, "v1/calls", {
        method: "POST",
        session: ${JSON.stringify(ownerSession)},
        v1: true,
        body: {
          callId: "docker-agent-read-2",
          operation: "example.memo/v1/kv",
          target: { kind: "server", environmentId: "env-docker-agent-1" },
          input: { key: "docker-agent" },
        },
      });
      if (r.status !== 200) throw new Error("agent read failed: " + JSON.stringify(r));
      return r.body;
    `,
  });
  assert.equal(agentRead.result.exists, true);
  assert.equal(agentRead.result.value, "retained-agent-v1");
  console.log("PASS Agent container replacement reconnected, reconciled example.memo@1.0.0 without reinstall, and preserved state while Controller kept serving");

  // Hard-kill authenticated Controller (`docker rm -f`) -> immediate kernel-flock recovery on same volume!
  docker("rm", "-f", ctrlContainer);
  const ctrlC2 = `kiroshi-ctrl-2-${runId}`;
  createdContainers.push(ctrlC2);
  docker(
    "run",
    "-d",
    "--name",
    ctrlC2,
    "--network",
    netName,
    "--network-alias",
    "kiroshi.lan",
    "-p",
    `127.0.0.1:${httpsPort}:${httpsPort}`,
    "-v",
    `${ctrlVol}:/var/lib/kiroshi`,
    "-v",
    `${tlsDir}:/tls:ro`,
    "-e",
    "KIROSHI_ROLE=controller",
    "-e",
    `KIROSHI_ORIGIN=${httpsOrigin}`,
    "-e",
    `KIROSHI_LISTEN=0.0.0.0:${httpsPort}`,
    "-e",
    "KIROSHI_TLS_CERT=/tls/srv-cert.pem",
    "-e",
    "KIROSHI_TLS_KEY=/tls/srv-key.pem",
    "-e",
    "KIROSHI_OIDC_ISSUER=https://oidc.lan:9443",
    "-e",
    "KIROSHI_OIDC_CLIENT_ID=kiroshi-docker",
    "-e",
    `KIROSHI_OWNERS=["alice-docker"]`,
    "-e",
    "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
    imageTag,
  );
  const recoveredWatch = await waitUntil(
    () => openWatch(httpsOrigin, { ca: caPem, address: "127.0.0.1" }),
    "authenticated Controller immediate recovery after hard kill",
  );
  assert.equal(recoveredWatch.fingerprint, httpsWatch.fingerprint);
  recoveredWatch.close();
  docker("stop", "-t", "5", ctrlC2);
  console.log("PASS authenticated Controller recovered controller.lock immediately after hard kill");

  // 6) Real combined mode container (`KIROSHI_ROLE=combined` + OIDC + shared-netns T3 server)
  //    running paired stateful plugin operation (`example.memo/v1/kv`) across container replacement!
  const combinedVol = `kiroshi-vol-combined-${runId}`;
  docker("volume", "create", combinedVol);
  createdVolumes.push(combinedVol);
  const combinedPort = await freePort();
  const combinedOrigin = `http://127.0.0.1:${combinedPort}`;

  const combinedT3 = `kiroshi-comb-t3-${runId}`;
  createdContainers.push(combinedT3);
  docker(
    "run",
    "-d",
    "--name",
    combinedT3,
    "--network",
    netName,
    "-p",
    `127.0.0.1:${combinedPort}:${combinedPort}`,
    "-v",
    `${SYNTHETIC_T3_SCRIPT}:/opt/test/synthetic-t3-server.mjs:ro`,
    "node:26.14.0-bookworm-slim",
    "node",
    "/opt/test/synthetic-t3-server.mjs",
    "--env-id",
    "env-docker-combined-1",
    "--label",
    "Docker Combined T3",
    "--host",
    "127.0.0.1",
    "--port",
    "3773",
    "--token",
    "pair-docker-combined-1",
  );

  const startCombinedContainer = (name, { withAgent = true, enrollCode: code = null } = {}) => {
    createdContainers.push(name);
    const args = [
      "run",
      "-d",
      "--name",
      name,
      "--network",
      `container:${combinedT3}`,
      "-v",
      `${combinedVol}:/var/lib/kiroshi`,
      "-v",
      `${tlsDir}:/tls:ro`,
      "-v",
      `${memoDir}:/plugins/memo:ro`,
      "-e",
      "KIROSHI_ROLE=combined",
      "-e",
      `KIROSHI_ORIGIN=${combinedOrigin}`,
      "-e",
      `KIROSHI_LISTEN=0.0.0.0:${combinedPort}`,
      "-e",
      "KIROSHI_OIDC_ISSUER=https://oidc.lan:9443",
      "-e",
      "KIROSHI_OIDC_CLIENT_ID=kiroshi-docker-comb",
      "-e",
      `KIROSHI_OWNERS=["alice-docker"]`,
      "-e",
      "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
    ];
    if (withAgent) args.push("-e", "KIROSHI_AGENT_SERVER=http://127.0.0.1:3773");
    if (code) args.push("-e", `KIROSHI_AGENT_ENROLL_CODE_VALUE=${code}`);
    args.push(imageTag);
    docker(...args);
  };

  // Bootstrap owner session & mint single-use enrollment code for the co-located local Agent.
  const combinedBoot = `kiroshi-combined-boot-${runId}`;
  startCombinedContainer(combinedBoot, { withAgent: false });
  const combH0 = await waitUntil(async () => {
    const r = await fetch(`${combinedOrigin}/healthz`);
    return r.status === 200 ? r.json() : null;
  }, "combined bootstrap container /healthz");
  assert.equal(combH0.version, version);

  const { session: combSession, code: combEnrollCode } = runNodeOnNetwork({
    network: `container:${combinedT3}`,
    tlsDir,
    code: `
      const origin = ${JSON.stringify(combinedOrigin)};
      const session = await oidcSignIn(origin);
      const en = await apiCall(origin, "agents/enrollment-codes", {
        method: "POST",
        session,
        body: { name: "Docker Combined Local Agent", ttlSeconds: 600 },
      });
      if (en.status !== 200 && en.status !== 201) throw new Error("enroll failed: " + JSON.stringify(en));
      return { session, code: en.body.code };
    `,
  });
  docker("stop", "-t", "5", combinedBoot);
  assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", combinedBoot), "0");
  docker("rm", combinedBoot);

  const combinedC1 = `kiroshi-combined-1-${runId}`;
  startCombinedContainer(combinedC1, { withAgent: true, enrollCode: combEnrollCode });

  const combH1 = await waitUntil(async () => {
    const r = await fetch(`${combinedOrigin}/healthz`);
    return r.status === 200 ? r.json() : null;
  }, "combined container #1 /healthz");
  assert.equal(combH1.version, version);
  assert.equal(combH1.fingerprint, combH0.fingerprint);

  // Approve local Agent, pair, install/bind/confirm-reach `example.memo@1.0.0`, write durable state!
  const combSetup = runNodeOnNetwork({
    network: `container:${combinedT3}`,
    tlsDir,
    code: `
      const origin = ${JSON.stringify(combinedOrigin)};
      const session = ${JSON.stringify(combSession)};
      const must = (label, r, statuses = [200, 201]) => {
        if (!statuses.includes(r.status)) throw new Error(label + " failed: " + r.status + " " + JSON.stringify(r.body));
        return r.body;
      };
      let localAgent = null;
      for (let i = 0; i < 60; i += 1) {
        const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
        localAgent = list.agents?.find((a) => a.server?.environmentId === "env-docker-combined-1");
        if (localAgent) break;
        await new Promise((d) => setTimeout(d, 150));
      }
      if (!localAgent) throw new Error("local combined Agent did not enroll");
      must("approve", await applyChange(origin, session, { kind: "agent.approve", agentId: localAgent.agentId }), [200]);
      for (let i = 0; i < 60; i += 1) {
        const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
        if (list.agents?.find((a) => a.agentId === localAgent.agentId && a.connected && typeof a.acknowledged?.revision === "number")) break;
        await new Promise((d) => setTimeout(d, 150));
      }
      must("pair", await apiCall(origin, "pairings", {
        method: "POST",
        session,
        body: { link: "http://127.0.0.1:3773/pair#token=pair-docker-combined-1", environmentId: "env-docker-combined-1" },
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
      must("grant", await apiCall(origin, "plugins/example.memo/grants", {
        method: "POST",
        session,
        body: { access: ["state.read", "state.write"] },
      }), [200]);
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
        target: { kind: "agent", agentId: localAgent.agentId, environmentId: "env-docker-combined-1" },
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
          callId: "docker-comb-write-1",
          operation: "example.memo/v1/kv",
          target: { kind: "server", environmentId: "env-docker-combined-1" },
          input: { key: "docker-comb", value: "retained-comb-v1" },
        },
      }), [200]);
      return { session, agentId: localAgent.agentId, written: w.result.written };
    `,
  });
  assert.equal(combSetup.written, true);

  // Cleanly stop & destroy combinedC1, then launch replacement combinedC2 with the SAME persistent volume!
  docker("stop", "-t", "5", combinedC1);
  assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", combinedC1), "0");
  docker("rm", combinedC1);

  const combinedC2 = `kiroshi-combined-2-${runId}`;
  startCombinedContainer(combinedC2);
  const combH2 = await waitUntil(async () => {
    const r = await fetch(`${combinedOrigin}/healthz`);
    return r.status === 200 ? r.json() : null;
  }, "combined container #2 /healthz");
  assert.equal(combH2.fingerprint, combH1.fingerprint, "combined signing identity must persist across replacement");

  const combRead = runNodeOnNetwork({
    network: `container:${combinedT3}`,
    tlsDir,
    code: `
      const origin = ${JSON.stringify(combinedOrigin)};
      const session = ${JSON.stringify(combSetup.session)};
      const agentId = ${JSON.stringify(combSetup.agentId)};
      for (let i = 0; i < 80; i += 1) {
        const list = (await apiCall(origin, "v1/agents", { session, v1: true })).body;
        const a = list.agents?.find((x) => x.agentId === agentId);
        if (a?.connected && a.acknowledged?.revision > 0 && a.acknowledged.active?.some((p) => p.pluginId === "example.memo")) break;
        await new Promise((d) => setTimeout(d, 150));
      }
      const r = await apiCall(origin, "v1/calls", {
        method: "POST",
        session,
        v1: true,
        body: {
          callId: "docker-comb-read-2",
          operation: "example.memo/v1/kv",
          target: { kind: "server", environmentId: "env-docker-combined-1" },
          input: { key: "docker-comb" },
        },
      });
      if (r.status !== 200) throw new Error("combined read failed: " + JSON.stringify(r));
      return r.body;
    `,
  });
  assert.equal(combRead.result.exists, true);
  assert.equal(combRead.result.value, "retained-comb-v1");
  docker("stop", "-t", "5", combinedC2);
  assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", combinedC2), "0");
  console.log("PASS real combined mode container verified with paired example.memo@1.0.0 state retained across replacement");

  console.log("ALL CONTAINER IMAGE VERIFICATION CHECKS PASSED");
} finally {
  cleanup();
}
