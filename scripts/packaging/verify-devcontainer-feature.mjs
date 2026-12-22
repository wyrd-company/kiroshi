#!/usr/bin/env node
// Live Docker verification suite for the Kiroshi Dev Container Feature
// (`packaging/devcontainer-feature/src/kiroshi/`).
//
// Verifies:
//   1. Base image without Node.js 26 (`node:24-bookworm-slim`, lacking `curl`, `xz`, and `libatomic1`):
//      Feature `install.sh` provisions Node.js `26.14.0` cleanly and wraps `kiroshi` so plain
//      `kiroshi version --json` runs on Node.js `26.14.0` while default `node` remains v24.
//   2. Real combined-mode Dev Container: clean build installing exact pinned @wyrd-company/kiroshi
//      with integrity check, non-root development user (`dev`), scoped named volume, forwarded
//      endpoint, bounded startup via `post-start.sh`, idempotent repeat start reusing one supervisor,
//      OIDC sign-in + local T3 Code server pairing + pinned stateful plugin (`example.memo@1.0.0`)
//      write, child SIGKILL single replacement, intentional stop staying stopped, and container
//      rebuild preserving signing identity, pairing, plugin, and retained state without reinstallation.
//   3. Agent-only Dev Container (`ROLE=agent`): explicitly fails `post-start.sh` (exit 2) when
//      unenrolled with a missing configured `enrollCodeFile`; once enrolled, connects to a shared
//      Controller alongside a local T3 Code server, starts NO frontend HTTP listener and NO
//      scheduler, keeps one supervised Agent, pairs and acknowledges `example.memo@1.0.0`, writes
//      durable plugin state, and across a container rebuild reconnects with its retained Ed25519
//      key, reconciles its assignments without reinstalling the plugin, and reads back retained
//      state while the shared Controller keeps serving uninterrupted.
//
// Cleans up EVERY container, image, volume, network, and temp directory it creates.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fetchAsset, openWatch } from "../../packages/service/test/support/desktop.mjs";
import { buildKiroshiImage } from "./build-image.mjs";
import { packKiroshiNpm } from "./pack-npm.mjs";
import { writeSyntheticMemoPlugin } from "./synthetic-t3-server.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FEATURE_SRC = join(REPO_ROOT, "packaging", "devcontainer-feature", "src", "kiroshi");
const RELEASE_INPUT = join(REPO_ROOT, "release-inputs", "v0.1.17.json");
const SYNTHETIC_T3_SCRIPT = join(REPO_ROOT, "scripts", "packaging", "synthetic-t3-server.mjs");
const runId = randomBytes(4).toString("hex");
const scratch = mkdtempSync(join(tmpdir(), `kiroshi-feature-verify-${runId}-`));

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

/** Builds a clean Dev Container image with non-root user `dev` and runs the Feature's `install.sh`. */
function buildDevContainerWithFeature({ tag, artifact, envOptions, baseImage = "node:26.14.0-bookworm-slim" }) {
  const ctx = mkdtempSync(join(scratch, "devc-ctx-"));
  cpSync(FEATURE_SRC, join(ctx, "feature"), { recursive: true });
  const tarballName = basename(artifact.tarballPath);
  cpSync(artifact.tarballPath, join(ctx, tarballName));

  const envLines = Object.entries({
    _REMOTE_USER: "dev",
    VERSION: `/tmp/feature-pkg/${tarballName}`,
    PACKAGEINTEGRITY: artifact.integrity,
    ...envOptions,
  })
    .map(([k, v]) => `${k}=${JSON.stringify(String(v))}`)
    .join(" ");

  writeFileSync(
    join(ctx, "Dockerfile"),
    `FROM ${baseImage}
RUN useradd --uid 2000 --create-home --shell /bin/bash dev
COPY feature/ /tmp/feature/
COPY ${tarballName} /tmp/feature-pkg/${tarballName}
RUN chmod +x /tmp/feature/*.sh && env ${envLines} /tmp/feature/install.sh && rm -rf /tmp/feature /tmp/feature-pkg
USER dev
WORKDIR /home/dev
CMD ["sleep", "infinity"]
`,
  );

  execFileSync("docker", ["build", "-q", "-t", tag, ctx], { stdio: ["ignore", "pipe", "pipe"] });
  createdImages.push(tag);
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
  const version = `0.1.0-feat.${runId}`;
  const dist = makeSyntheticDist(join(scratch, "dist"), `feature-${runId}`);
  const packOut = join(scratch, "npm-out");
  const artifact = packKiroshiNpm({
    version,
    frontendDist: dist,
    releaseInputFile: RELEASE_INPUT,
    outDir: packOut,
  });

  // Prepare synthetic stateful plugin `example.memo@1.0.0` and persistent synthetic T3 session dir.
  const memoDir = writeSyntheticMemoPlugin(join(scratch, "plugin-memo"));
  execFileSync("chmod", ["0755", memoDir]);
  execFileSync("chmod", ["0644", join(memoDir, "package.json"), join(memoDir, "backend.mjs")]);
  const t3StateDir = join(scratch, "t3-state");
  mkdirSync(t3StateDir, { recursive: true });
  execFileSync("chmod", ["0777", t3StateDir]);

  // =========================================================================
  // 0. CLEAN PROVISIONING ON BASE IMAGE LACKING NODE 26 (`node:24-bookworm-slim`)
  // =========================================================================
  const node24Tag = `kiroshi-devc-node24:${runId}`;
  buildDevContainerWithFeature({
    tag: node24Tag,
    artifact,
    baseImage: "node:24-bookworm-slim",
    envOptions: {
      NODEVERSION: "26.14.0",
      ROLE: "combined",
    },
  });
  const baseNodeVer = docker("run", "--rm", node24Tag, "node", "-v");
  assert.match(baseNodeVer, /^v24\./u, `expected default node v24 on node:24-bookworm-slim, got ${baseNodeVer}`);
  const kiroshiOn24 = JSON.parse(docker("run", "--rm", node24Tag, "kiroshi", "version", "--json"));
  assert.equal(kiroshiOn24.version, version);
  assert.equal(kiroshiOn24.node, "26.14.0", "Feature wrapper must run kiroshi on provisioned Node.js 26.14.0");
  console.log(`PASS Dev Container Feature provisioned Node 26.14.0 cleanly on node:24-bookworm-slim (base node=${baseNodeVer})`);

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
    "node:26.14.0-bookworm-slim",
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
        "node:26.14.0-bookworm-slim",
        "node",
        "-e",
        `${CLIENT_HELPERS}\n(async()=>{\n${code}\n})().then(r=>console.log(JSON.stringify(r??{ok:true}))).catch(e=>{console.error(e);process.exit(1);});`,
      ),
    );

  const runInContainerJson = (containerName, code) =>
    JSON.parse(
      docker(
        "exec",
        containerName,
        "node",
        "-e",
        `${CLIENT_HELPERS}\n(async()=>{\n${code}\n})().then(r=>console.log(JSON.stringify(r??{ok:true}))).catch(e=>{console.error(e);process.exit(1);});`,
      ),
    );

  const startLocalT3InContainer = async (containerName, { envId, label, stateFile, token = null }) => {
    const args = [
      "exec",
      "-d",
      containerName,
      "node",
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
        const out = docker("exec", containerName, "node", "-e", `fetch("http://127.0.0.1:3773/.well-known/t3/environment").then(r=>r.status===200?console.log("ok"):process.exit(1))`);
        return out === "ok";
      } catch {
        return false;
      }
    }, `local synthetic T3 server inside ${containerName}`);
  };

  // =========================================================================
  // 1. REAL COMBINED-MODE DEV CONTAINER LIFECYCLE, PAIRED PLUGIN & REBUILD
  // =========================================================================
  const combinedPort = await freePort();
  const combinedOrigin = `http://127.0.0.1:${combinedPort}`;
  const combinedTag = `kiroshi-devc-combined:${runId}`;
  buildDevContainerWithFeature({
    tag: combinedTag,
    artifact,
    envOptions: {
      ROLE: "combined",
      PORT: String(combinedPort),
      ORIGIN: combinedOrigin,
      SERVERURL: "http://127.0.0.1:3773",
      READYTIMEOUTMS: "15000",
      MAXRESTARTS: "3",
    },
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

  // Check user and package version inside dev container.
  assert.equal(docker("exec", devC1, "whoami"), "dev");
  const verJson = JSON.parse(docker("exec", devC1, "kiroshi", "version", "--json"));
  assert.equal(verJson.version, version);

  // Run postStartCommand hook as dev user.
  const start1 = JSON.parse(docker("exec", devC1, "/usr/local/share/kiroshi/post-start.sh"));
  assert.equal(start1.running, true);
  assert.equal(start1.reused, false);
  assert.equal(start1.state, "ready");
  assert.equal(start1.role, "combined");

  // Repeat postStartCommand -> must reuse exact same supervisor & child!
  const start2 = JSON.parse(docker("exec", devC1, "/usr/local/share/kiroshi/post-start.sh"));
  assert.equal(start2.reused, true);
  assert.equal(start2.supervisorPid, start1.supervisorPid);
  assert.equal(start2.childPid, start1.childPid);

  // Verify forwarded endpoint serves signed frontend & healthz.
  const h1 = await (await fetch(`${combinedOrigin}/healthz`)).json();
  assert.equal(h1.version, version);
  const w1 = await openWatch(combinedOrigin);
  assert.ok(w1, "Desktop signed watch must verify Dev Container forwarded endpoint");
  const asset1 = await fetchAsset(combinedOrigin, "/kiroshi-config.json", w1.identity);
  assert.equal(JSON.parse(asset1.body.toString("utf8")).origin, combinedOrigin);
  w1.close();

  // Exercise REAL combined mode: OIDC sign-in, mint local Agent enrollment code, restart with
  // the one-time code file, approve local Agent, pair local T3 server, install/trust/grant/enable/
  // confirm-reach/bind `example.memo@1.0.0`, and write durable state!
  const { session: combSession, code: combEnrollCode } = runInContainerJson(
    devC1,
    `
      const origin = ${JSON.stringify(combinedOrigin)};
      const session = await oidcSignIn(origin);
      const en = await apiCall(origin, "agents/enrollment-codes", {
        method: "POST",
        session,
        body: { name: "DevC Combined Local Agent", ttlSeconds: 600 },
      });
      if (en.status !== 200 && en.status !== 201) throw new Error("enroll failed: " + JSON.stringify(en));
      return { session, code: en.body.code };
    `,
  );
  docker("exec", devC1, "/usr/local/share/kiroshi/stop.sh");
  docker("exec", devC1, "bash", "-c", `printf '%s' ${JSON.stringify(combEnrollCode)} > /tmp/comb-enroll.code && chmod 0600 /tmp/comb-enroll.code`);
  const startEnrolled = JSON.parse(
    docker("exec", "-e", "KIROSHI_AGENT_ENROLL_CODE_FILE=/tmp/comb-enroll.code", devC1, "/usr/local/share/kiroshi/post-start.sh"),
  );
  assert.equal(startEnrolled.running, true);
  assert.equal(startEnrolled.state, "ready");
  docker("exec", devC1, "rm", "-f", "/tmp/comb-enroll.code");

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

  // Kill service child (SIGKILL) -> supervisor creates single replacement and restores health.
  docker("exec", devC1, "node", "-e", `process.kill(${startEnrolled.childPid}, "SIGKILL")`);
  const afterCrash = await waitUntil(() => {
    const st = JSON.parse(docker("exec", devC1, "/usr/local/share/kiroshi/status.sh"));
    return st.running && st.state === "ready" && st.childPid && st.childPid !== startEnrolled.childPid ? st : null;
  }, "Dev Container supervisor child replacement");
  assert.equal(afterCrash.supervisorPid, startEnrolled.supervisorPid);
  assert.equal(afterCrash.restarts, 1);
  const hAfterCrash = await (await fetch(`${combinedOrigin}/healthz`)).json();
  assert.equal(hAfterCrash.fingerprint, h1.fingerprint);

  // Intentional stop via stop.sh -> stays stopped!
  const stopRes = JSON.parse(docker("exec", devC1, "/usr/local/share/kiroshi/stop.sh"));
  assert.equal(stopRes.stopped, true);
  await sleep(400);
  const stAfterStop = JSON.parse(docker("exec", devC1, "/usr/local/share/kiroshi/status.sh"));
  assert.equal(stAfterStop.running, false);
  assert.equal(stAfterStop.state, "stopped");
  console.log("PASS combined Dev Container: idempotent start, paired example.memo@1.0.0 write, crash recovery, and intentional stop verified");

  // Rebuild Dev Container (destroy devC1, start fresh devC2 with SAME scoped volume, NO plugin reinstall!).
  docker("rm", "-f", devC1);
  const devC2 = `kiroshi-devc-comb-2-${runId}`;
  launchCombinedDevC(devC2);
  await startLocalT3InContainer(devC2, {
    envId: "env-devc-comb-1",
    label: "DevC Combined T3",
    stateFile: "/var/lib/t3-state/comb-sessions.json",
  });
  const rebuildStart = JSON.parse(docker("exec", devC2, "/usr/local/share/kiroshi/post-start.sh"));
  assert.equal(rebuildStart.running, true);
  assert.equal(rebuildStart.state, "ready");
  const hRebuild = await (await fetch(`${combinedOrigin}/healthz`)).json();
  assert.equal(hRebuild.fingerprint, h1.fingerprint, "signing identity must persist across Dev Container rebuild");
  assert.equal(hRebuild.build, h1.build);

  // Repeat paired plugin operation after rebuild WITHOUT reinstalling plugins or re-pairing!
  const combRead = runInContainerJson(
    devC2,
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
      const r = await apiCall(origin, "v1/calls", {
        method: "POST",
        session,
        v1: true,
        body: {
          callId: "devc-comb-read-2",
          operation: "example.memo/v1/kv",
          target: { kind: "server", environmentId: "env-devc-comb-1" },
          input: { key: "devc-comb" },
        },
      });
      if (r.status !== 200) throw new Error("combined rebuild read failed: " + JSON.stringify(r));
      return r.body;
    `,
  );
  assert.equal(combRead.result.exists, true);
  assert.equal(combRead.result.value, "retained-devc-comb-v1");
  docker("exec", devC2, "/usr/local/share/kiroshi/stop.sh");
  docker("rm", "-f", devC2);
  console.log("PASS combined Dev Container rebuild preserved identity, plugin, and retained state without reinstall");

  // =========================================================================
  // 2. AGENT-ONLY DEV CONTAINER CONNECTED TO SHARED CONTROLLER + REBUILD
  // =========================================================================
  const ctrlImage = `kiroshi-feat-ctrl:${runId}`;
  createdImages.push(ctrlImage);
  buildKiroshiImage({ tag: ctrlImage, npmArtifactFile: join(packOut, "npm-artifact.json") });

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

  // Wait for shared Controller readiness, sign in, and mint enrollment code.
  await waitUntil(() => {
    try {
      const r = runOnNetJson(`const r = await fetch(${JSON.stringify(sharedOrigin)} + "/healthz"); return { ok: r.status === 200 };`);
      return r.ok;
    } catch {
      return false;
    }
  }, "shared Controller /healthz");

  const { session: ownerSession, code: enrollCode } = runOnNetJson(`
    const origin = ${JSON.stringify(sharedOrigin)};
    const session = await oidcSignIn(origin);
    const en = await apiCall(origin, "agents/enrollment-codes", {
      method: "POST",
      session,
      body: { name: "DevC Agent", ttlSeconds: 600 },
    });
    if (en.status !== 200 && en.status !== 201) throw new Error("enroll failed: " + JSON.stringify(en));
    return { session, code: en.body.code };
  `);

  // Build Agent-only Dev Container image (ROLE=agent, NO frontend port, NO scheduler).
  const agentDevcTag = `kiroshi-devc-agent:${runId}`;
  buildDevContainerWithFeature({
    tag: agentDevcTag,
    artifact,
    envOptions: {
      ROLE: "agent",
      CONTROLLERORIGIN: sharedOrigin,
      SERVERURL: "http://127.0.0.1:3773",
      CACERT: "/tls/ca-cert.pem",
      ENROLLCODEFILE: "/run/kiroshi-enroll.code",
      READYTIMEOUTMS: "15000",
      MAXRESTARTS: "3",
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

  // Finding 9: missing configured enrollCodeFile must fail post-start.sh explicitly (exit 2) without starting!
  const missingEnrollRes = spawnSync(
    "docker",
    ["exec", "-e", "KIROSHI_AGENT_ENROLL_CODE_FILE=/tmp/missing-enroll.code", agentDevc1, "/usr/local/share/kiroshi/post-start.sh"],
    { encoding: "utf8" },
  );
  assert.equal(missingEnrollRes.status, 2, `expected exit 2 for missing enrollCodeFile, got ${missingEnrollRes.status}: ${missingEnrollRes.stderr}`);
  assert.match(missingEnrollRes.stderr, /enrollCodeFile .* does not exist/u);
  const stUnenrolled = JSON.parse(docker("exec", agentDevc1, "/usr/local/share/kiroshi/status.sh"));
  assert.equal(stUnenrolled.running, false, "missing enrollCodeFile must leave no running supervisor");
  console.log("PASS Agent-only Dev Container refused missing configured enrollCodeFile with exit 2");

  // Provide runtime enrollment code file (mode 0600, owned by dev) outside image.
  docker("exec", agentDevc1, "bash", "-c", `printf '%s' ${JSON.stringify(enrollCode)} > /tmp/enroll.code && chmod 0600 /tmp/enroll.code`);
  const aStart1 = JSON.parse(
    docker("exec", "-e", "KIROSHI_AGENT_ENROLL_CODE_FILE=/tmp/enroll.code", agentDevc1, "/usr/local/share/kiroshi/post-start.sh"),
  );
  assert.equal(aStart1.running, true);
  assert.equal(aStart1.role, "agent");
  assert.equal(aStart1.state, "ready");

  // Confirm NO frontend port (3780) is listening and NO Controller/scheduler store exists!
  const noFrontend = docker("exec", agentDevc1, "node", "-e", `fetch("http://127.0.0.1:3780/healthz").then(()=>console.log("OPEN"),()=>console.log("CLOSED"))`);
  assert.equal(noFrontend, "CLOSED", "Agent-only Dev Container must NOT start a frontend HTTP server");
  assert.equal(docker("exec", agentDevc1, "bash", "-c", "test ! -e /var/lib/kiroshi/controller && test ! -e /var/lib/kiroshi/builds && echo OK"), "OK");

  // Repeat post-start.sh -> reuses single Agent supervisor.
  const aStart2 = JSON.parse(docker("exec", agentDevc1, "/usr/local/share/kiroshi/post-start.sh"));
  assert.equal(aStart2.reused, true);
  assert.equal(aStart2.supervisorPid, aStart1.supervisorPid);
  assert.equal(aStart2.childPid, aStart1.childPid);

  const queryAgents = () =>
    runOnNetJson(`return (await apiCall(${JSON.stringify(sharedOrigin)}, "v1/agents", { session: ${JSON.stringify(ownerSession)}, v1: true })).body;`);

  // Wait for Agent enrollment, then approve, pair, and bind `example.memo@1.0.0`!
  const enrolledAgent = await waitUntil(() => {
    const list = queryAgents();
    return list.agents?.find((a) => a.server?.environmentId === "env-devc-agent-1");
  }, "Agent-only Dev Container enrollment");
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
  const fpBefore = docker("exec", agentDevc1, "kiroshi", "fingerprint", "--state", "/var/lib/kiroshi");
  console.log(`PASS Agent-only Dev Container #1 (${agentId}) acknowledged example.memo@1.0.0 and wrote durable state with zero frontend/scheduler`);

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
  const aRebuild = JSON.parse(docker("exec", agentDevc2, "/usr/local/share/kiroshi/post-start.sh"));
  assert.equal(aRebuild.running, true);
  assert.equal(aRebuild.role, "agent");
  assert.equal(aRebuild.state, "ready");

  const fpAfter = docker("exec", agentDevc2, "kiroshi", "fingerprint", "--state", "/var/lib/kiroshi");
  assert.equal(fpAfter, fpBefore, "Agent Ed25519 key fingerprint must survive Dev Container rebuild");

  const reconnected = await waitUntil(() => {
    const a = queryAgents().agents?.find((x) => x.agentId === agentId);
    return a?.connected && a.acknowledged?.revision > 0 && a.acknowledged.active?.some((p) => p.pluginId === "example.memo" && p.version === "1.0.0")
      ? a
      : null;
  }, "Agent-only Dev Container #2 reconnected and reconciled example.memo@1.0.0");
  assert.equal(reconnected.runtime.kiroshi, version);

  // Repeat paired plugin operation after rebuild WITHOUT reinstalling plugins!
  const agentRead = runOnNetJson(`
    const r = await apiCall(${JSON.stringify(sharedOrigin)}, "v1/calls", {
      method: "POST",
      session: ${JSON.stringify(ownerSession)},
      v1: true,
      body: {
        callId: "devc-agent-read-2",
        operation: "example.memo/v1/kv",
        target: { kind: "server", environmentId: "env-devc-agent-1" },
        input: { key: "devc-agent" },
      },
    });
    if (r.status !== 200) throw new Error("devc agent rebuild read failed: " + JSON.stringify(r));
    return r.body;
  `);
  assert.equal(agentRead.result.exists, true);
  assert.equal(agentRead.result.value, "retained-devc-agent-v1");
  docker("exec", agentDevc2, "/usr/local/share/kiroshi/stop.sh");
  console.log("PASS Agent-only Dev Container rebuild reconnected, reconciled example.memo@1.0.0 without reinstall, and preserved state");

  console.log("ALL DEV CONTAINER FEATURE VERIFICATION CHECKS PASSED");
} finally {
  cleanup();
}
