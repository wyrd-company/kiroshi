import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { auditNpmTarball, packKiroshiNpm } from "../../../scripts/packaging/pack-npm.mjs";
import { startSyntheticT3Server, writeSyntheticMemoPlugin } from "../../../scripts/packaging/synthetic-t3-server.mjs";
import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RELEASE_INPUT = join(REPO_ROOT, "release-inputs", "v0.1.17.json");
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-npm-pack-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const freePort = () =>
  new Promise((done) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

function makeSyntheticFrontendDist(dir, marker) {
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html lang="en"><head><title>Kiroshi (Beta)</title></head><body><div id="root">${marker}</div></body></html>\n`,
  );
  writeFileSync(
    join(dir, "NOTICE.txt"),
    [
      "Kiroshi is an unofficial build of the T3 Code web app and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.",
      "",
      "Upstream license:",
      "MIT License",
      "",
      "Copyright (c) T3 Tools, Inc.",
      "",
    ].join("\n"),
  );
  writeFileSync(join(dir, "manifest.webmanifest"), JSON.stringify({ name: "Kiroshi", short_name: "Kiroshi" }));
  writeFileSync(join(dir, "assets", "app.js"), `export const marker = ${JSON.stringify(marker)};\n`);
  return dir;
}

/** Starts a minimal synthetic T3 Code HTTP server that serves `/.well-known/t3/environment`. */
async function startSyntheticT3DescriptorServer({ environmentId, label }) {
  const server = createHttpServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          environmentId,
          label,
          platform: { os: process.platform, arch: process.arch },
          serverVersion: "0.1.17",
          capabilities: {},
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

/** Completes browser PKCE + POST confirmation OIDC sign-in against a running Kiroshi Controller. */
async function signInBrowser(origin) {
  const startRes = await fetch(`${origin}/api/auth/sign-in`, {
    method: "POST",
    headers: { Origin: "t3code://app" },
  });
  assert.equal(startRes.status, 201, `sign-in start failed: ${await startRes.clone().text()}`);
  const startBody = await startRes.json();
  const authRes = await fetch(startBody.authorizationUrl, { redirect: "manual" });
  assert.equal(authRes.status, 302);
  const callbackUrl = authRes.headers.get("location");
  const cbRes = await fetch(callbackUrl, { redirect: "manual" });
  assert.equal(cbRes.status, 200);
  const html = await cbRes.text();
  const tokenMatch = /name="token" value="([^"]+)"/u.exec(html);
  assert.ok(tokenMatch, "confirmation form token must be present");

  const form = new URLSearchParams({
    token: tokenMatch[1],
    code: startBody.confirmation.code,
    action: "confirm",
  });
  const confirmRes = await fetch(new URL("/oauth/callback", origin), {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/x-www-form-urlencoded",
      "Sec-Fetch-Site": "same-origin",
    },
    body: form.toString(),
  });
  assert.equal(confirmRes.status, 200);

  const pollRes = await fetch(`${origin}/api/auth/sign-in/${startBody.attemptId}`, {
    method: "POST",
    headers: { Origin: "t3code://app", "Content-Type": "application/json" },
    body: JSON.stringify({ secret: startBody.secret }),
  });
  assert.equal(pollRes.status, 200);
  const pollBody = await pollRes.json();
  assert.equal(pollBody.status, "signed_in");
  return pollBody;
}

function spawnBin(binPath, args, { env = {} } = {}) {
  const child = spawn(process.execPath, [binPath, ...args], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

  const waitForEvent = (eventName, timeoutMs = 15_000) =>
    new Promise((resolveWait, rejectWait) => {
      const check = () => {
        for (const line of stdout.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.event === eventName) return parsed;
          } catch {}
        }
        return null;
      };
      const immediate = check();
      if (immediate) return resolveWait(immediate);
      const timer = setTimeout(() => {
        cleanup();
        rejectWait(new Error(`Timed out waiting for event ${eventName}.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      const onData = () => {
        const hit = check();
        if (hit) {
          cleanup();
          resolveWait(hit);
        }
      };
      const onExit = (code) => {
        cleanup();
        rejectWait(new Error(`Process exited (${code}) before event ${eventName}.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("exit", onExit);
      };
      child.stdout.on("data", onData);
      child.on("exit", onExit);
    });

  const stop = async () => {
    if (child.exitCode !== null) return child.exitCode;
    const exited = new Promise((done) => child.once("exit", done));
    child.kill("SIGTERM");
    const code = await Promise.race([
      exited,
      new Promise((done) =>
        setTimeout(() => {
          child.kill("SIGKILL");
          done(-1);
        }, 5_000),
      ),
    ]);
    return code;
  };

  return { child, waitForEvent, stop, stdout: () => stdout, stderr: () => stderr };
}

function installTarballIntoCleanPrefix(tarballPath, prefixDir) {
  mkdirSync(prefixDir, { recursive: true });
  writeFileSync(join(prefixDir, "package.json"), JSON.stringify({ name: "clean-consumer", private: true }) + "\n");
  const res = spawnSync(
    "npm",
    ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", tarballPath],
    {
      cwd: prefixDir,
      encoding: "utf8",
      env: { ...process.env, npm_config_loglevel: "error" },
    },
  );
  assert.equal(res.status, 0, `npm install failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  const binPath = join(prefixDir, "node_modules", ".bin", "kiroshi");
  const pkgDir = join(prefixDir, "node_modules", "@wyrd-company", "kiroshi");
  assert.ok(existsSync(binPath), "installed kiroshi bin must exist");
  assert.ok(existsSync(join(prefixDir, "node_modules", ".bin", "kiroshi-service")), "installed kiroshi-service bin must exist");
  return { binPath, pkgDir };
}

test("pack-npm refuses missing NOTICE.txt and symlinks in frontend dist", () => {
  const noNotice = join(scratch, "bad-no-notice");
  mkdirSync(noNotice, { recursive: true });
  writeFileSync(join(noNotice, "index.html"), "<html></html>");
  assert.throws(
    () =>
      packKiroshiNpm({
        version: "0.1.0-bad.1",
        frontendDist: noNotice,
        releaseInputFile: RELEASE_INPUT,
        outDir: join(scratch, "out-bad-1"),
      }),
    /missing required NOTICE\.txt/u,
  );

  const withLink = makeSyntheticFrontendDist(join(scratch, "bad-symlink"), "link");
  symlinkSync(join(withLink, "index.html"), join(withLink, "escape.html"));
  assert.throws(
    () =>
      packKiroshiNpm({
        version: "0.1.0-bad.2",
        frontendDist: withLink,
        releaseInputFile: RELEASE_INPUT,
        outDir: join(scratch, "out-bad-2"),
      }),
    /symbolic link/u,
  );
});

test("packed @wyrd-company/kiroshi installs cleanly outside checkout, runs signed-out, authenticated, combined/controller/agent roles, upgrade & rollback", async (t) => {
  const distV1 = makeSyntheticFrontendDist(join(scratch, "dist-v1"), "kiroshi-v1");
  const distV2 = makeSyntheticFrontendDist(join(scratch, "dist-v2"), "kiroshi-v2");
  const outV1 = join(scratch, "pack-v1");
  const outV2 = join(scratch, "pack-v2");

  const artV1 = packKiroshiNpm({
    version: "0.1.0-test.1",
    frontendDist: distV1,
    releaseInputFile: RELEASE_INPUT,
    outDir: outV1,
  });
  const artV2 = packKiroshiNpm({
    version: "0.1.0-test.2",
    frontendDist: distV2,
    releaseInputFile: RELEASE_INPUT,
    outDir: outV2,
  });

  // Verify artifact integrity and clean tarball audit.
  const actualSha = createHash("sha256").update(readFileSync(artV1.tarballPath)).digest("hex");
  assert.equal(artV1.sha256, actualSha);
  assert.match(artV1.integrity, /^sha512-/u);
  const audit = auditNpmTarball(artV1.tarballPath);
  assert.equal(audit.packageJson.name, "@wyrd-company/kiroshi");
  assert.equal(audit.packageJson.version, "0.1.0-test.1");
  assert.ok(!audit.entries.some((e) => e.includes("test/") || e.endsWith(".pem")));

  // Install v1 into a completely clean prefix outside the repo checkout.
  const prefixV1 = join(scratch, "clean-install-v1");
  const { binPath: binV1, pkgDir: pkgDirV1 } = installTarballIntoCleanPrefix(artV1.tarballPath, prefixV1);

  // Verify installed package notices, version, and frontend provenance.
  assert.ok(existsSync(join(pkgDirV1, "LICENSE")));
  assert.ok(existsSync(join(pkgDirV1, "NOTICE.txt")));
  assert.match(readFileSync(join(pkgDirV1, "NOTICE.txt"), "utf8"), /unofficial build of the T3 Code web app/u);
  assert.match(readFileSync(join(pkgDirV1, "LICENSE"), "utf8"), /Apache License/u);

  const verRes = spawnSync(process.execPath, [binV1, "version", "--json"], { encoding: "utf8" });
  assert.equal(verRes.status, 0, verRes.stderr);
  const verJson = JSON.parse(verRes.stdout);
  assert.equal(verJson.name, "@wyrd-company/kiroshi");
  assert.equal(verJson.version, "0.1.0-test.1");
  assert.equal(verJson.frontend.bundled, true);
  assert.equal(verJson.frontend.provenance.releaseInput.tag, "v0.1.17");
  assert.equal(verJson.frontend.provenance.frontendBuild.id, artV1.provenance.frontendBuild.id);
  assert.deepEqual(verJson.notices, { license: true, notice: true });

  // 1) Signed-out stock path using bundled frontend (no --build flag required!), plus restart persistence.
  const stockState = join(scratch, "state-stock");
  const stockPort = await freePort();
  const stockOrigin = `http://127.0.0.1:${stockPort}`;
  const stockProc1 = spawnBin(binV1, ["run", "--role", "controller", "--state", stockState, "--origin", stockOrigin]);
  t.after(() => stockProc1.stop());
  const stockReady1 = await stockProc1.waitForEvent("ready");
  await stockProc1.waitForEvent("activated");
  assert.equal(stockReady1.version, "0.1.0-test.1");
  assert.equal(stockReady1.build, artV1.provenance.frontendBuild.id);

  const watch1 = await openWatch(stockOrigin);
  assert.ok(watch1, "Desktop signed watch must verify installed npm service");
  const indexAsset = await fetchAsset(stockOrigin, "/", watch1.identity);
  assert.equal(indexAsset.status, 200);
  assert.match(indexAsset.body.toString("utf8"), /kiroshi-v1/u);
  const noticeAsset = await fetchAsset(stockOrigin, "/NOTICE.txt", watch1.identity);
  assert.equal(noticeAsset.status, 200);
  assert.match(noticeAsset.body.toString("utf8"), /MIT License/u);
  const configAsset = await fetchAsset(stockOrigin, "/kiroshi-config.json", watch1.identity);
  assert.equal(configAsset.status, 200);
  assert.equal(JSON.parse(configAsset.body.toString("utf8")).origin, stockOrigin);
  watch1.close();

  const health1 = await (await fetch(`${stockOrigin}/healthz`)).json();
  assert.equal(health1.version, "0.1.0-test.1");
  assert.equal(health1.provenance.frontendBuild.id, artV1.provenance.frontendBuild.id);
  assert.equal(await stockProc1.stop(), 0);

  // Restart v1 against external state -> same signing identity & build persist.
  const stockProc2 = spawnBin(binV1, ["run", "--role", "controller", "--state", stockState, "--origin", stockOrigin]);
  t.after(() => stockProc2.stop());
  const stockReady2 = await stockProc2.waitForEvent("ready");
  await stockProc2.waitForEvent("activated");
  assert.equal(stockReady2.fingerprint, stockReady1.fingerprint);
  assert.equal(stockReady2.build, stockReady1.build);
  assert.equal(await stockProc2.stop(), 0);

  // 2) Upgrade to v2 and rollback to v1 against the same external state directory.
  const prefixV2 = join(scratch, "clean-install-v2");
  const { binPath: binV2 } = installTarballIntoCleanPrefix(artV2.tarballPath, prefixV2);
  const stockProcV2 = spawnBin(binV2, ["run", "--role", "controller", "--state", stockState, "--origin", stockOrigin]);
  t.after(() => stockProcV2.stop());
  const readyV2 = await stockProcV2.waitForEvent("ready");
  await stockProcV2.waitForEvent("activated");
  assert.equal(readyV2.version, "0.1.0-test.2");
  assert.equal(readyV2.fingerprint, stockReady1.fingerprint);
  assert.equal(readyV2.build, artV2.provenance.frontendBuild.id);
  assert.equal(readyV2.knownGood, artV1.provenance.frontendBuild.id);
  const watchV2 = await openWatch(stockOrigin, { publicKey: watch1.selection.publicKey });
  assert.ok(watchV2);
  const indexV2 = await fetchAsset(stockOrigin, "/", watchV2.identity);
  assert.match(indexV2.body.toString("utf8"), /kiroshi-v2/u);
  watchV2.close();
  assert.equal(await stockProcV2.stop(), 0);

  // Rollback restores v1 build under the same signing key.
  const rollbackProc = spawnBin(binV2, ["serve", "--rollback", "--state", stockState, "--origin", stockOrigin]);
  t.after(() => rollbackProc.stop());
  const readyRb = await rollbackProc.waitForEvent("ready");
  await rollbackProc.waitForEvent("activated");
  assert.equal(readyRb.fingerprint, stockReady1.fingerprint);
  assert.equal(readyRb.build, artV1.provenance.frontendBuild.id);
  assert.equal(await rollbackProc.stop(), 0);

  // 3) Authenticated extension path + real combined mode + separate Agent role + paired plugin
  //    execution & retained state across restart without reinstalling plugins.
  const combinedPort = await freePort();
  const combinedOrigin = `http://127.0.0.1:${combinedPort}`;
  const provider = await startProvider({
    clients: { "kiroshi-npm": { redirectUris: [`${combinedOrigin}/oauth/callback`] } },
  });
  t.after(() => provider.close());

  const localT3 = await startSyntheticT3Server({ environmentId: "env-local-1", label: "Local T3" });
  const remoteT3 = await startSyntheticT3Server({ environmentId: "env-remote-2", label: "Remote T3" });
  t.after(() => localT3.close());
  t.after(() => remoteT3.close());

  const apiCall = async (origin, path, { method = "GET", session, body, v1 = false } = {}) => {
    const res = await fetch(`${origin}/api/${path}`, {
      method,
      headers: {
        Origin: "t3code://app",
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
        ...(v1 ? { "Kiroshi-Api-Version": "1.0" } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const applyChangeWithConfirm = async (origin, session, change) => {
    const first = await apiCall(origin, "v1/changes", { method: "POST", session, v1: true, body: { change } });
    if (first.status === 200 && first.body?.outcome === "confirmation_required") {
      return apiCall(origin, "v1/changes", {
        method: "POST",
        session,
        v1: true,
        body: { change, confirm: first.body.exposure },
      });
    }
    return first;
  };

  const waitAgent = async (origin, session, predicate, label) => {
    const deadline = Date.now() + 15_000;
    let last = null;
    while (Date.now() < deadline) {
      const res = await apiCall(origin, "v1/agents", { session, v1: true });
      last = res.body;
      const hit = res.body?.agents?.find(predicate);
      if (hit) return hit;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
  };

  const combinedState = join(scratch, "state-combined");
  // First start combined Controller to mint enrollment codes for both local and remote Agents.
  const combinedBoot = spawnBin(binV1, [
    "run",
    "--role",
    "controller",
    "--state",
    combinedState,
    "--origin",
    combinedOrigin,
    "--oidc-issuer",
    provider.issuer,
    "--oidc-client-id",
    "kiroshi-npm",
    "--owners",
    JSON.stringify(["alice-subject"]),
  ]);
  t.after(() => combinedBoot.stop());
  const combinedReady0 = await combinedBoot.waitForEvent("ready");
  await combinedBoot.waitForEvent("activated");

  const signedIn = await signInBrowser(combinedOrigin);
  assert.equal(signedIn.user.owner, true);

  const localEnrollCode = (
    await apiCall(combinedOrigin, "agents/enrollment-codes", {
      method: "POST",
      session: signedIn.session,
      body: { name: "Local Combined Agent", ttlSeconds: 600 },
    })
  ).body.code;
  const remoteEnrollCode = (
    await apiCall(combinedOrigin, "agents/enrollment-codes", {
      method: "POST",
      session: signedIn.session,
      body: { name: "Remote Agent", ttlSeconds: 600 },
    })
  ).body.code;
  assert.equal(await combinedBoot.stop(), 0);

  // Start REAL combined mode (Controller + local Agent alongside localT3).
  const localEnrollFile = join(scratch, "local-enroll.code");
  writeFileSync(localEnrollFile, `${localEnrollCode}\n`, { mode: 0o600 });
  const combinedProc1 = spawnBin(binV1, [
    "run",
    "--role",
    "combined",
    "--state",
    combinedState,
    "--origin",
    combinedOrigin,
    "--oidc-issuer",
    provider.issuer,
    "--oidc-client-id",
    "kiroshi-npm",
    "--owners",
    JSON.stringify(["alice-subject"]),
    "--agent-server",
    localT3.url,
    "--agent-enroll-code-file",
    localEnrollFile,
  ]);
  t.after(() => combinedProc1.stop());
  const combinedReady1 = await combinedProc1.waitForEvent("ready");
  await combinedProc1.waitForEvent("activated");
  assert.equal(combinedReady1.combinedMode, true);
  assert.equal(combinedReady1.fingerprint, combinedReady0.fingerprint);

  // Approve local combined Agent and pair localT3 through it.
  const localPending = await waitAgent(
    combinedOrigin,
    signedIn.session,
    (a) => a.server?.environmentId === "env-local-1",
    "local combined Agent enrollment",
  );
  const approveLocal = await applyChangeWithConfirm(combinedOrigin, signedIn.session, {
    kind: "agent.approve",
    agentId: localPending.agentId,
  });
  assert.equal(approveLocal.status, 200, JSON.stringify(approveLocal.body));
  await waitAgent(
    combinedOrigin,
    signedIn.session,
    (a) => a.agentId === localPending.agentId && a.connected && typeof a.acknowledged?.revision === "number",
    "local Agent connected and reconciled",
  );

  const pairLocal = await apiCall(combinedOrigin, "pairings", {
    method: "POST",
    session: signedIn.session,
    body: { link: localT3.mintPairingLink(), environmentId: "env-local-1" },
  });
  assert.equal(pairLocal.status, 201, `local pairing failed: ${JSON.stringify(pairLocal.body)}`);

  // Enroll & approve separate standalone Agent alongside remoteT3, then pair remoteT3 through it.
  const remoteAgentState = join(scratch, "state-remote-agent");
  const remoteEnrollFile = join(scratch, "remote-enroll.code");
  writeFileSync(remoteEnrollFile, `${remoteEnrollCode}\n`, { mode: 0o600 });
  const agentProc1 = spawnBin(binV1, [
    "run",
    "--role",
    "agent",
    "--state",
    remoteAgentState,
    "--agent-controller",
    combinedOrigin,
    "--agent-server",
    remoteT3.url,
    "--agent-enroll-code-file",
    remoteEnrollFile,
  ]);
  t.after(() => agentProc1.stop());
  const enrolledEv = await agentProc1.waitForEvent("agent-enrolled");
  await agentProc1.waitForEvent("agent-ready");

  const approveRemote = await applyChangeWithConfirm(combinedOrigin, signedIn.session, {
    kind: "agent.approve",
    agentId: enrolledEv.agentId,
  });
  assert.equal(approveRemote.status, 200, JSON.stringify(approveRemote.body));
  await waitAgent(
    combinedOrigin,
    signedIn.session,
    (a) => a.agentId === enrolledEv.agentId && a.connected && typeof a.acknowledged?.revision === "number",
    "remote Agent connected and reconciled",
  );

  const pairRemote = await apiCall(combinedOrigin, "pairings", {
    method: "POST",
    session: signedIn.session,
    body: { link: remoteT3.mintPairingLink(), environmentId: "env-remote-2" },
  });
  assert.equal(pairRemote.status, 201, `remote pairing failed: ${JSON.stringify(pairRemote.body)}`);

  // Install, trust, pin, grant, enable, and bind stateful plugin `example.memo@1.0.0` to BOTH Agents!
  const memoDir = writeSyntheticMemoPlugin(join(scratch, "plugin-memo"));
  const stagedPlugin = await apiCall(combinedOrigin, "plugins/stage", {
    method: "POST",
    session: signedIn.session,
    body: { kind: "local", directory: memoDir },
  });
  assert.equal(stagedPlugin.status, 201, JSON.stringify(stagedPlugin.body));
  const trustedPlugin = await apiCall(combinedOrigin, "plugins/trust", {
    method: "POST",
    session: signedIn.session,
    body: { stagedId: stagedPlugin.body.stagedId },
  });
  assert.equal(trustedPlugin.status, 201, JSON.stringify(trustedPlugin.body));

  const granted = await apiCall(combinedOrigin, "plugins/example.memo/grants", {
    method: "POST",
    session: signedIn.session,
    body: { access: ["state.read", "state.write"] },
  });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));

  const baseRes = await apiCall(combinedOrigin, "configuration/base", {
    method: "POST",
    session: signedIn.session,
    body: {
      expectedRevision: 0,
      layer: {
        id: "base",
        name: "Team Base",
        plugins: { "example.memo": { enabled: true, settings: {} } },
      },
    },
  });
  assert.equal(baseRes.status, 201, JSON.stringify(baseRes.body));
  const personalRes = await apiCall(combinedOrigin, "configuration/personal", {
    method: "PUT",
    session: signedIn.session,
    body: {
      expectedRevision: 0,
      layers: [{ id: "enable-memo", name: "Enable Memo", plugins: { "example.memo": { enabled: true, settings: {} } } }],
    },
  });
  assert.equal(personalRes.status, 200, JSON.stringify(personalRes.body));

  assert.equal(
    (
      await applyChangeWithConfirm(combinedOrigin, signedIn.session, {
        kind: "policy.put",
        policy: "policy-memo",
        plugins: ["example.memo"],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await applyChangeWithConfirm(combinedOrigin, signedIn.session, {
        kind: "reach.confirm",
        target: { kind: "agent", agentId: localPending.agentId, environmentId: "env-local-1" },
        stores: ["controller"],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await applyChangeWithConfirm(combinedOrigin, signedIn.session, {
        kind: "binding.create",
        policy: "policy-memo",
        selector: { kind: "agent", agentId: localPending.agentId },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await applyChangeWithConfirm(combinedOrigin, signedIn.session, {
        kind: "binding.create",
        policy: "policy-memo",
        selector: { kind: "agent", agentId: enrolledEv.agentId },
      })
    ).status,
    200,
  );

  // Confirm BOTH Agents acknowledge the real plugin assignment (`example.memo@1.0.0`).
  const hasMemoActive = (a) =>
    a.connected &&
    a.acknowledged?.revision > 0 &&
    a.acknowledged.active?.some((p) => p.pluginId === "example.memo" && p.version === "1.0.0");
  await waitAgent(combinedOrigin, signedIn.session, (a) => a.agentId === localPending.agentId && hasMemoActive(a), "local Agent active plugin");
  await waitAgent(combinedOrigin, signedIn.session, (a) => a.agentId === enrolledEv.agentId && hasMemoActive(a), "remote Agent active plugin");

  // Invoke pinned, paired plugin operation writing durable state on BOTH local combined Agent and remote Agent.
  const writeLocal = await apiCall(combinedOrigin, "v1/calls", {
    method: "POST",
    session: signedIn.session,
    v1: true,
    body: {
      callId: "call-local-write",
      operation: "example.memo/v1/kv",
      target: { kind: "server", environmentId: "env-local-1" },
      input: { key: "npm-local", value: "retained-local-v1" },
    },
  });
  assert.equal(writeLocal.status, 200, JSON.stringify(writeLocal.body));
  assert.equal(writeLocal.body.result.written, true);

  const writeRemote = await apiCall(combinedOrigin, "v1/calls", {
    method: "POST",
    session: signedIn.session,
    v1: true,
    body: {
      callId: "call-remote-write",
      operation: "example.memo/v1/kv",
      target: { kind: "server", environmentId: "env-remote-2" },
      input: { key: "npm-remote", value: "retained-remote-v1" },
    },
  });
  assert.equal(writeRemote.status, 200, JSON.stringify(writeRemote.body));
  assert.equal(writeRemote.body.result.written, true);

  // Stop BOTH combined Controller and separate Agent, then restart both from their external state
  // WITHOUT enroll codes, WITHOUT re-pairing, and WITHOUT reinstalling the plugin!
  assert.equal(await agentProc1.stop(), 0);
  assert.equal(await combinedProc1.stop(), 0);

  const combinedProc2 = spawnBin(binV1, [
    "run",
    "--role",
    "combined",
    "--state",
    combinedState,
    "--origin",
    combinedOrigin,
    "--oidc-issuer",
    provider.issuer,
    "--oidc-client-id",
    "kiroshi-npm",
    "--owners",
    JSON.stringify(["alice-subject"]),
    "--agent-server",
    localT3.url,
  ]);
  t.after(() => combinedProc2.stop());
  const combinedReady2 = await combinedProc2.waitForEvent("ready");
  await combinedProc2.waitForEvent("activated");
  assert.equal(combinedReady2.fingerprint, combinedReady1.fingerprint);

  const agentProc2 = spawnBin(binV1, [
    "run",
    "--role",
    "agent",
    "--state",
    remoteAgentState,
    "--agent-controller",
    combinedOrigin,
    "--agent-server",
    remoteT3.url,
  ]);
  t.after(() => agentProc2.stop());
  const agentReady2 = await agentProc2.waitForEvent("agent-ready");
  assert.equal(agentReady2.enrolled, true);
  assert.equal(agentReady2.agentId, enrolledEv.agentId);
  assert.equal(agentReady2.fingerprint, enrolledEv.fingerprint);
  assert.equal(agentReady2.version, "0.1.0-test.1");

  // Wait for BOTH Agents to reconnect, confirm their paired servers (`ready: true`), and reconcile `example.memo@1.0.0`.
  const reconnectedLocal = await waitAgent(
    combinedOrigin,
    signedIn.session,
    (a) => a.agentId === localPending.agentId && hasMemoActive(a) && a.ready === true,
    "restarted local Agent reconciled & ready",
  );
  const reconnectedRemote = await waitAgent(
    combinedOrigin,
    signedIn.session,
    (a) => a.agentId === enrolledEv.agentId && hasMemoActive(a) && a.ready === true,
    "restarted remote Agent reconciled & ready",
  );
  assert.equal(reconnectedLocal.runtime.kiroshi, "0.1.0-test.1");
  assert.equal(reconnectedRemote.runtime.kiroshi, "0.1.0-test.1");

  // Repeat plugin operations after restart WITHOUT reinstalling -> retained data survives!
  const readLocal = await apiCall(combinedOrigin, "v1/calls", {
    method: "POST",
    session: signedIn.session,
    v1: true,
    body: {
      callId: "call-local-read",
      operation: "example.memo/v1/kv",
      target: { kind: "server", environmentId: "env-local-1" },
      input: { key: "npm-local" },
    },
  });
  assert.equal(readLocal.status, 200, JSON.stringify(readLocal.body));
  assert.equal(readLocal.body.result.value, "retained-local-v1");

  const readRemote = await apiCall(combinedOrigin, "v1/calls", {
    method: "POST",
    session: signedIn.session,
    v1: true,
    body: {
      callId: "call-remote-read",
      operation: "example.memo/v1/kv",
      target: { kind: "server", environmentId: "env-remote-2" },
      input: { key: "npm-remote" },
    },
  });
  assert.equal(readRemote.status, 200, JSON.stringify(readRemote.body));
  assert.equal(readRemote.body.result.value, "retained-remote-v1");

  assert.equal(await agentProc2.stop(), 0);
  assert.equal(await combinedProc2.stop(), 0);
  assert.equal(existsSync(join(pkgDirV1, "identity")), false, "no state should ever be written inside the npm package");
});
