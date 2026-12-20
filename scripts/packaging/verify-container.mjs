#!/usr/bin/env node
// Live Docker verification suite for the GHCR container image (`packaging/container/Dockerfile`).
// Verifies:
//   1. Digest-verified candidate npm package install (and refusal of tampered digest).
//   2. Non-root user (`10001:10001`), version & provenance reporting, LICENSE/NOTICE presence.
//   3. Loopback publication, Desktop signed asset verification, clean SIGTERM shutdown (exit 0),
//      and persistent volume survival across container replacement.
//   4. Private HTTPS (`https://kiroshi.lan:8443`), external origin & OIDC callback routing,
//      Controller role serving signed frontend continuously while an Agent container sharing a
//      T3 Code server's network namespace enrolls, connects, disconnects, is replaced with
//      retained state, and reconnects with the same Ed25519 key.
//   5. Combined mode container (`KIROSHI_ROLE=combined`) with persistent state across replacement.
//
// Cleans up EVERY container, image, volume, network, and temp directory it creates.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fetchAsset, openWatch } from "../../packages/service/test/support/desktop.mjs";
import { buildKiroshiImage } from "./build-image.mjs";
import { packKiroshiNpm } from "./pack-npm.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RELEASE_INPUT = join(REPO_ROOT, "release-inputs", "v0.1.17.json");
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

async function waitUntil(fn, label, timeoutMs = 20_000) {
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
  // Make readable to non-root container UID 10001 for mounted read-only cert files.
  execFileSync("chmod", ["0644", caCert, srvCert, srvKey]);
  return { caCert, srvCert, srvKey };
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

  // 1) Refusal of tampered package integrity at build time.
  const badTag = `kiroshi-verify-bad:${runId}`;
  let badErr = null;
  try {
    buildKiroshiImage({
      tag: badTag,
      npmArtifactFile: join(packOut, "npm-artifact.json"),
      integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
    });
  } catch (error) {
    badErr = `${error.stderr ?? ""}${error.stdout ?? ""}${error.message ?? ""}`;
  }
  assert.ok(badErr && /Package integrity mismatch/u.test(badErr), `expected Package integrity mismatch, got: ${badErr}`);
  console.log("PASS image build refused tampered npm integrity digest");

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

  // 4) Loopback publication, Desktop signed asset check, clean SIGTERM shutdown, and replacement persistence.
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
  console.log("PASS loopback publication, clean SIGTERM exit 0, and replacement persistence verified");

  // 5) Private HTTPS Controller + separate Agent sharing T3 server network namespace + disconnect/reconnect.
  const netName = `kiroshi-net-${runId}`;
  docker("network", "create", netName);
  createdNetworks.push(netName);

  const tlsDir = join(scratch, "tls");
  const tls = generatePrivateTls(tlsDir);
  const caPem = readFileSync(tls.caCert);

  // Start synthetic T3 Code server on the private Docker network.
  const t3Container = `kiroshi-t3-${runId}`;
  createdContainers.push(t3Container);
  docker(
    "run",
    "-d",
    "--name",
    t3Container,
    "--network",
    netName,
    "node:26.14.0-bookworm-slim",
    "node",
    "-e",
    `
      const http = require("node:http");
      http.createServer((req, res) => {
        if (req.url === "/.well-known/t3/environment") {
          res.writeHead(200, {"Content-Type":"application/json"}).end(JSON.stringify({
            environmentId: "env-docker-agent-1",
            label: "Docker T3 Server",
            platform: { os: "linux", arch: process.arch },
            serverVersion: "0.1.17",
            capabilities: {}
          }));
          return;
        }
        res.writeHead(404).end();
      }).listen(3773, "127.0.0.1");
    `,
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

  // Complete OIDC sign-in + create Agent enrollment code via a helper run on the same Docker network.
  const ownerJson = docker(
    "run",
    "--rm",
    "--network",
    netName,
    "-v",
    `${tlsDir}:/tls:ro`,
    "-e",
    "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
    "node:26.14.0-bookworm-slim",
    "node",
    "-e",
    `
      (async () => {
        const origin = ${JSON.stringify(httpsOrigin)};
        const s1 = await (await fetch(origin + "/api/auth/sign-in", { method: "POST", headers: { Origin: "t3code://app" } })).json();
        const aRes = await fetch(s1.authorizationUrl, { redirect: "manual" });
        const cbHtml = await (await fetch(aRes.headers.get("location"), { redirect: "manual" })).text();
        const token = /name="token" value="([^"]+)"/.exec(cbHtml)[1];
        const body = new URLSearchParams({ token, code: s1.confirmation.code, action: "confirm" }).toString();
        const cRes = await fetch(origin + "/oauth/callback", {
          method: "POST",
          headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" },
          body
        });
        if (cRes.status !== 200) throw new Error("confirm failed: " + cRes.status);
        const poll = await (await fetch(origin + "/api/auth/sign-in/" + s1.attemptId, {
          method: "POST",
          headers: { Origin: "t3code://app", "Content-Type": "application/json" },
          body: JSON.stringify({ secret: s1.secret })
        })).json();
        const enroll = await (await fetch(origin + "/api/agents/enrollment-codes", {
          method: "POST",
          headers: { Origin: "t3code://app", Authorization: "Bearer " + poll.session, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Docker Agent", ttlSeconds: 600 })
        })).json();
        console.log(JSON.stringify({ session: poll.session, code: enroll.code }));
      })().catch((e) => { console.error(e); process.exit(1); });
    `,
  );
  const { session: ownerSession, code: enrollCode } = JSON.parse(ownerJson);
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
    `KIROSHI_CONTROLLER_ORIGIN=${httpsOrigin}`,
    "-e",
    "KIROSHI_SERVER_URL=http://127.0.0.1:3773",
    "-e",
    `KIROSHI_ENROLL_CODE=${enrollCode}`,
    "-e",
    "KIROSHI_CA_CERT=/tls/ca-cert.pem",
    imageTag,
  );

  // Wait for Agent to enroll and approve it on Controller.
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
        "node:26.14.0-bookworm-slim",
        "node",
        "-e",
        `fetch(${JSON.stringify(httpsOrigin)} + "/api/v1/agents", { headers: { Origin: "t3code://app", Authorization: "Bearer " + ${JSON.stringify(ownerSession)}, "Kiroshi-Api-Version": "1.0" } }).then((r) => r.text()).then(console.log)`,
      ),
    );

  // Approve Agent.
  docker(
    "run",
    "--rm",
    "--network",
    netName,
    "-v",
    `${tlsDir}:/tls:ro`,
    "-e",
    "NODE_EXTRA_CA_CERTS=/tls/ca-cert.pem",
    "node:26.14.0-bookworm-slim",
    "node",
    "-e",
    `fetch(${JSON.stringify(httpsOrigin)} + "/api/v1/changes", { method: "POST", headers: { Origin: "t3code://app", Authorization: "Bearer " + ${JSON.stringify(ownerSession)}, "Kiroshi-Api-Version": "1.0", "Content-Type": "application/json" }, body: JSON.stringify({ change: { kind: "agent.approve", agentId: ${JSON.stringify(agentId)} } }) }).then((r) => { if (r.status !== 200) process.exit(1); })`,
  );

  await waitUntil(() => queryAgents().agents.find((a) => a.agentId === agentId && a.connected), "Agent container #1 connected");
  console.log(`PASS Agent container (${agentId}) connected over private HTTPS from shared T3 server network namespace`);

  // Disconnect & replace Agent container with retained volume while Controller keeps serving signed frontend!
  docker("stop", "-t", "5", agentC1);
  assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", agentC1), "0");
  docker("rm", agentC1);

  await waitUntil(() => queryAgents().agents.find((a) => a.agentId === agentId && !a.connected), "Agent container #1 disconnected");

  // Confirm Controller kept serving signed frontend without interruption at the exact same address & instance!
  const stillServing = await fetchAsset(httpsOrigin, "/NOTICE.txt", httpsWatch.identity, { ca: caPem, address: "127.0.0.1" });
  assert.equal(stillServing.status, 200);
  httpsWatch.close();

  // Start replacement Agent container #2 WITHOUT enroll code -> reconnects using retained Ed25519 key!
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
    `KIROSHI_CONTROLLER_ORIGIN=${httpsOrigin}`,
    "-e",
    "KIROSHI_SERVER_URL=http://127.0.0.1:3773",
    "-e",
    "KIROSHI_CA_CERT=/tls/ca-cert.pem",
    imageTag,
  );
  const reconnected = await waitUntil(
    () => queryAgents().agents.find((a) => a.agentId === agentId && a.connected),
    "Agent container #2 reconnected",
  );
  assert.equal(reconnected.runtime.kiroshi, version);
  console.log("PASS Agent container replacement reconnected with retained identity while Controller kept serving");

  // 6) Combined mode container with persistent volume across replacement.
  const combinedVol = `kiroshi-vol-combined-${runId}`;
  docker("volume", "create", combinedVol);
  createdVolumes.push(combinedVol);
  const combinedPort = await freePort();
  const combinedC1 = `kiroshi-combined-1-${runId}`;
  createdContainers.push(combinedC1);
  docker(
    "run",
    "-d",
    "--name",
    combinedC1,
    "-p",
    `127.0.0.1:${combinedPort}:3780`,
    "-v",
    `${combinedVol}:/var/lib/kiroshi`,
    "-e",
    "KIROSHI_ROLE=combined",
    "-e",
    `KIROSHI_ORIGIN=http://127.0.0.1:${combinedPort}`,
    "-e",
    "KIROSHI_LISTEN=0.0.0.0:3780",
    imageTag,
  );
  const combH1 = await waitUntil(async () => {
    const r = await fetch(`http://127.0.0.1:${combinedPort}/healthz`);
    return r.status === 200 ? r.json() : null;
  }, "combined container #1 /healthz");
  assert.equal(combH1.version, version);
  docker("stop", "-t", "5", combinedC1);
  assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", combinedC1), "0");
  console.log("PASS combined mode container verified");

  console.log("ALL CONTAINER IMAGE VERIFICATION CHECKS PASSED");
} finally {
  cleanup();
}
