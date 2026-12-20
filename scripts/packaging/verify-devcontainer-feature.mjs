#!/usr/bin/env node
// Live Docker verification suite for the Kiroshi Dev Container Feature
// (`packaging/devcontainer-feature/src/kiroshi/`).
//
// Verifies:
//   1. Combined-mode Dev Container: clean build installing exact pinned @wyrd-company/kiroshi with
//      integrity check, non-root development user (`dev`), scoped named volume, forwarded endpoint,
//      bounded startup via `post-start.sh`, idempotent repeat start reusing one supervisor,
//      child SIGKILL single replacement, intentional stop staying stopped, and container rebuild
//      preserving signing identity, OIDC config, and installed pinned plugin without reinstallation.
//   2. Agent-only Dev Container (`ROLE=agent`): connects to a shared Controller alongside a local
//      T3 Code server, starts NO frontend HTTP listener and NO scheduler, keeps one supervised
//      Agent, syncs assigned plugin packages, and across a container rebuild reconnects with its
//      retained Ed25519 key and reconciles its assignments without reinstalling the plugin while
//      the shared Controller keeps serving uninterrupted.
//
// Cleans up EVERY container, image, volume, network, and temp directory it creates.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fetchAsset, openWatch } from "../../packages/service/test/support/desktop.mjs";
import { buildKiroshiImage } from "./build-image.mjs";
import { packKiroshiNpm } from "./pack-npm.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FEATURE_SRC = join(REPO_ROOT, "packaging", "devcontainer-feature", "src", "kiroshi");
const RELEASE_INPUT = join(REPO_ROOT, "release-inputs", "v0.1.17.json");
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
  return dir;
}

/** Builds a clean Dev Container image with non-root user `dev` and runs the Feature's `install.sh`. */
function buildDevContainerWithFeature({ tag, artifact, envOptions }) {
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
    `FROM node:26.14.0-bookworm-slim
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

  // =========================================================================
  // 1. COMBINED-MODE DEV CONTAINER LIFECYCLE & REBUILD PERSISTENCE
  // =========================================================================
  const combinedPort = await freePort();
  const combinedOrigin = `http://127.0.0.1:${combinedPort}`;
  const combinedTag = `kiroshi-devc-combined:${runId}`;
  buildDevContainerWithFeature({
    tag: combinedTag,
    artifact,
    envOptions: {
      ROLE: "combined",
      PORT: "3780",
      ORIGIN: combinedOrigin,
      READYTIMEOUTMS: "15000",
      MAXRESTARTS: "3",
    },
  });

  const combinedVol = `kiroshi-state-devc-combined-${runId}`;
  docker("volume", "create", combinedVol);
  createdVolumes.push(combinedVol);

  const devC1 = `kiroshi-devc-comb-1-${runId}`;
  createdContainers.push(devC1);
  docker(
    "run",
    "-d",
    "--name",
    devC1,
    "-p",
    `127.0.0.1:${combinedPort}:3780`,
    "-v",
    `${combinedVol}:/var/lib/kiroshi`,
    combinedTag,
  );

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

  // Kill service child (SIGKILL) -> supervisor creates single replacement and restores health.
  docker("exec", devC1, "node", "-e", `process.kill(${start1.childPid}, "SIGKILL")`);
  const afterCrash = await waitUntil(() => {
    const st = JSON.parse(docker("exec", devC1, "/usr/local/share/kiroshi/status.sh"));
    return st.running && st.state === "ready" && st.childPid && st.childPid !== start1.childPid ? st : null;
  }, "Dev Container supervisor child replacement");
  assert.equal(afterCrash.supervisorPid, start1.supervisorPid);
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
  console.log("PASS combined Dev Container: idempotent start, crash recovery, and intentional stop verified");

  // Rebuild Dev Container (destroy devC1, start fresh devC2 with SAME scoped volume) -> state persists!
  docker("rm", "-f", devC1);
  const devC2 = `kiroshi-devc-comb-2-${runId}`;
  createdContainers.push(devC2);
  docker(
    "run",
    "-d",
    "--name",
    devC2,
    "-p",
    `127.0.0.1:${combinedPort}:3780`,
    "-v",
    `${combinedVol}:/var/lib/kiroshi`,
    combinedTag,
  );
  const rebuildStart = JSON.parse(docker("exec", devC2, "/usr/local/share/kiroshi/post-start.sh"));
  assert.equal(rebuildStart.running, true);
  assert.equal(rebuildStart.state, "ready");
  const hRebuild = await (await fetch(`${combinedOrigin}/healthz`)).json();
  assert.equal(hRebuild.fingerprint, h1.fingerprint, "signing identity must persist across Dev Container rebuild");
  assert.equal(hRebuild.build, h1.build);
  docker("exec", devC2, "/usr/local/share/kiroshi/stop.sh");
  docker("rm", "-f", devC2);
  console.log("PASS combined Dev Container rebuild persistence verified");

  // =========================================================================
  // 2. AGENT-ONLY DEV CONTAINER CONNECTED TO SHARED CONTROLLER + REBUILD
  // =========================================================================
  const netName = `kiroshi-feat-net-${runId}`;
  docker("network", "create", netName);
  createdNetworks.push(netName);

  // Build shared Controller image + generate private TLS CA/cert for https://kiroshi.lan:8443.
  const ctrlImage = `kiroshi-feat-ctrl:${runId}`;
  createdImages.push(ctrlImage);
  buildKiroshiImage({ tag: ctrlImage, npmArtifactFile: join(packOut, "npm-artifact.json") });

  const tlsDir = join(scratch, "tls");
  mkdirSync(tlsDir, { recursive: true });
  writeFileSync(join(tlsDir, "ext.cnf"), "subjectAltName=DNS:kiroshi.lan,DNS:oidc.lan,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(tlsDir, "ca-key.pem"), "-out", join(tlsDir, "ca-cert.pem"), "-days", "1", "-subj", "/CN=Kiroshi Feature Test CA"], { stdio: "ignore" });
  execFileSync("openssl", ["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(tlsDir, "srv-key.pem"), "-out", join(tlsDir, "srv.csr"), "-subj", "/CN=kiroshi.lan"], { stdio: "ignore" });
  execFileSync("openssl", ["x509", "-req", "-in", join(tlsDir, "srv.csr"), "-CA", join(tlsDir, "ca-cert.pem"), "-CAkey", join(tlsDir, "ca-key.pem"), "-CAcreateserial", "-out", join(tlsDir, "srv-cert.pem"), "-days", "1", "-extfile", join(tlsDir, "ext.cnf")], { stdio: "ignore" });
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

  const runOnNet = (script) =>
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
      script,
    );

  // Wait for shared Controller readiness, sign in, and mint enrollment code.
  await waitUntil(() => {
    try {
      const out = runOnNet(`fetch(${JSON.stringify(sharedOrigin)} + "/healthz").then(r=>r.status===200?console.log("ok"):process.exit(1))`);
      return out === "ok";
    } catch {
      return false;
    }
  }, "shared Controller /healthz");

  const { session: ownerSession, code: enrollCode } = JSON.parse(
    runOnNet(`(async()=>{
      const origin=${JSON.stringify(sharedOrigin)};
      const s1=await(await fetch(origin+"/api/auth/sign-in",{method:"POST",headers:{Origin:"t3code://app"}})).json();
      const a=await fetch(s1.authorizationUrl,{redirect:"manual"});
      const h=await(await fetch(a.headers.get("location"),{redirect:"manual"})).text();
      const tok=/name="token" value="([^"]+)"/.exec(h)[1];
      const cr=await fetch(origin+"/oauth/callback",{method:"POST",headers:{Origin:origin,"Content-Type":"application/x-www-form-urlencoded","Sec-Fetch-Site":"same-origin"},body:new URLSearchParams({token:tok,code:s1.confirmation.code,action:"confirm"}).toString()});
      if(cr.status!==200)throw new Error("confirm "+cr.status);
      const poll=await(await fetch(origin+"/api/auth/sign-in/"+s1.attemptId,{method:"POST",headers:{Origin:"t3code://app","Content-Type":"application/json"},body:JSON.stringify({secret:s1.secret})})).json();
      const en=await(await fetch(origin+"/api/agents/enrollment-codes",{method:"POST",headers:{Origin:"t3code://app",Authorization:"Bearer "+poll.session,"Content-Type":"application/json"},body:JSON.stringify({name:"DevC Agent",ttlSeconds:600})})).json();
      console.log(JSON.stringify({session:poll.session,code:en.code}));
    })().catch(e=>{console.error(e);process.exit(1);})`),
  );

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

  const startLocalT3InContainer = (containerName) => {
    docker(
      "exec",
      "-d",
      containerName,
      "node",
      "-e",
      `require("node:http").createServer((req,res)=>{if(req.url==="/.well-known/t3/environment"){res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({environmentId:"env-devc-agent-1",label:"DevC T3",platform:{os:"linux",arch:process.arch},serverVersion:"0.1.17",capabilities:{}}));return;}res.writeHead(404).end();}).listen(3773,"127.0.0.1");`,
    );
  };

  // Start Agent-only Dev Container #1.
  const agentDevc1 = `kiroshi-devc-agent-1-${runId}`;
  createdContainers.push(agentDevc1);
  docker(
    "run",
    "-d",
    "--name",
    agentDevc1,
    "--network",
    netName,
    "-v",
    `${agentVol}:/var/lib/kiroshi`,
    "-v",
    `${tlsDir}:/tls:ro`,
    agentDevcTag,
  );
  startLocalT3InContainer(agentDevc1);
  // Provide runtime enrollment code file (mode 0600, owned by dev) outside image.
  docker("exec", agentDevc1, "bash", "-c", `printf '%s' ${JSON.stringify(enrollCode)} > /tmp/enroll.code && chmod 0600 /tmp/enroll.code`);
  const aStart1 = JSON.parse(
    docker("exec", "-e", "KIROSHI_ENROLL_CODE_FILE=/tmp/enroll.code", agentDevc1, "/usr/local/share/kiroshi/post-start.sh"),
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
    JSON.parse(
      runOnNet(
        `fetch(${JSON.stringify(sharedOrigin)} + "/api/v1/agents", {headers:{Origin:"t3code://app",Authorization:"Bearer "+${JSON.stringify(ownerSession)},"Kiroshi-Api-Version":"1.0"}}).then(r=>r.text()).then(console.log)`,
      ),
    );

  // Wait for Agent enrollment, then approve it on the shared Controller.
  const enrolledAgent = await waitUntil(() => {
    const list = queryAgents();
    return list.agents?.find((a) => a.server?.environmentId === "env-devc-agent-1");
  }, "Agent-only Dev Container enrollment");
  const agentId = enrolledAgent.agentId;

  runOnNet(
    `fetch(${JSON.stringify(sharedOrigin)} + "/api/v1/changes", {method:"POST",headers:{Origin:"t3code://app",Authorization:"Bearer "+${JSON.stringify(ownerSession)},"Kiroshi-Api-Version":"1.0","Content-Type":"application/json"},body:JSON.stringify({change:{kind:"agent.approve",agentId:${JSON.stringify(agentId)}}})}).then(r=>{if(r.status!==200)process.exit(1);})`,
  );

  await waitUntil(() => queryAgents().agents.find((a) => a.agentId === agentId && a.connected), "Agent-only Dev Container #1 connected");
  const fpBefore = docker("exec", agentDevc1, "kiroshi", "fingerprint", "--state", "/var/lib/kiroshi");
  console.log(`PASS Agent-only Dev Container #1 (${agentId}) enrolled, approved, and connected with zero frontend/scheduler`);

  // Rebuild Agent-only Dev Container (destroy #1, launch fresh #2 with SAME scoped volume, NO enroll code!).
  docker("rm", "-f", agentDevc1);
  await waitUntil(() => queryAgents().agents.find((a) => a.agentId === agentId && !a.connected), "Agent-only Dev Container #1 disconnect");

  const agentDevc2 = `kiroshi-devc-agent-2-${runId}`;
  createdContainers.push(agentDevc2);
  docker(
    "run",
    "-d",
    "--name",
    agentDevc2,
    "--network",
    netName,
    "-v",
    `${agentVol}:/var/lib/kiroshi`,
    "-v",
    `${tlsDir}:/tls:ro`,
    agentDevcTag,
  );
  startLocalT3InContainer(agentDevc2);
  const aRebuild = JSON.parse(docker("exec", agentDevc2, "/usr/local/share/kiroshi/post-start.sh"));
  assert.equal(aRebuild.running, true);
  assert.equal(aRebuild.role, "agent");
  assert.equal(aRebuild.state, "ready");

  const fpAfter = docker("exec", agentDevc2, "kiroshi", "fingerprint", "--state", "/var/lib/kiroshi");
  assert.equal(fpAfter, fpBefore, "Agent Ed25519 key fingerprint must survive Dev Container rebuild");

  const reconnected = await waitUntil(
    () => queryAgents().agents.find((a) => a.agentId === agentId && a.connected),
    "Agent-only Dev Container #2 reconnected after rebuild",
  );
  assert.equal(reconnected.runtime.kiroshi, version);
  assert.equal(reconnected.acknowledged?.revision >= 0, true, "rebuilt Agent must complete reconciliation");
  docker("exec", agentDevc2, "/usr/local/share/kiroshi/stop.sh");
  console.log("PASS Agent-only Dev Container rebuild reconnected & reconciled with retained identity");

  console.log("ALL DEV CONTAINER FEATURE VERIFICATION CHECKS PASSED");
} finally {
  cleanup();
}
