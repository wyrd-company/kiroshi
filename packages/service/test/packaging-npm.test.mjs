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

  // 3) Authenticated extension path + combined mode + separate Agent role + restart persistence.
  const combinedPort = await freePort();
  const combinedOrigin = `http://127.0.0.1:${combinedPort}`;
  const provider = await startProvider({
    clients: { "kiroshi-npm": { redirectUris: [`${combinedOrigin}/oauth/callback`] } },
  });
  t.after(() => provider.close());

  const localT3 = await startSyntheticT3DescriptorServer({ environmentId: "env-local-1", label: "Local T3" });
  const remoteT3 = await startSyntheticT3DescriptorServer({ environmentId: "env-remote-2", label: "Remote T3" });
  t.after(() => localT3.close());
  t.after(() => remoteT3.close());

  const combinedState = join(scratch, "state-combined");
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
  ]);
  t.after(() => combinedProc1.stop());
  const combinedReady1 = await combinedProc1.waitForEvent("ready");
  await combinedProc1.waitForEvent("activated");
  assert.equal(combinedReady1.combinedMode, true);

  // Sign in via browser OIDC + POST confirmation.
  const signedIn = await signInBrowser(combinedOrigin);
  assert.equal(signedIn.user.owner, true);

  // Persist a team base configuration layer.
  const baseRes = await fetch(`${combinedOrigin}/api/configuration/base`, {
    method: "POST",
    headers: {
      Origin: "t3code://app",
      Authorization: `Bearer ${signedIn.session}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      expectedRevision: 0,
      layer: {
        id: "base",
        name: "Team Base",
        plugins: { "demo.plugin": { enabled: true, settings: { greeting: "hello-npm" } } },
      },
    }),
  });
  assert.equal(baseRes.status, 201, `base config failed: ${await baseRes.clone().text()}`);

  // Create enrollment code and enroll a separate standalone Agent running from the installed npm package.
  const enrollCodeRes = await fetch(`${combinedOrigin}/api/agents/enrollment-codes`, {
    method: "POST",
    headers: {
      Origin: "t3code://app",
      Authorization: `Bearer ${signedIn.session}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "Remote Agent", ttlSeconds: 600 }),
  });
  assert.equal(enrollCodeRes.status, 201, `enroll code failed: ${await enrollCodeRes.clone().text()}`);
  const { code: agentCode } = await enrollCodeRes.json();

  const remoteAgentState = join(scratch, "state-remote-agent");
  const agentProc1 = spawnBin(binV1, [
    "run",
    "--role",
    "agent",
    "--state",
    remoteAgentState,
    "--controller",
    combinedOrigin,
    "--server",
    remoteT3.url,
    "--enroll-code",
    agentCode,
  ]);
  t.after(() => agentProc1.stop());
  const enrolledEv = await agentProc1.waitForEvent("agent-enrolled");
  await agentProc1.waitForEvent("agent-ready");

  // Approve the separate Agent on the Controller.
  const approveRes = await fetch(`${combinedOrigin}/api/v1/changes`, {
    method: "POST",
    headers: {
      Origin: "t3code://app",
      Authorization: `Bearer ${signedIn.session}`,
      "Kiroshi-Api-Version": "1.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ change: { kind: "agent.approve", agentId: enrolledEv.agentId } }),
  });
  assert.equal(approveRes.status, 200, `agent approve failed: ${await approveRes.clone().text()}`);

  // Stop both combined Controller and separate Agent, then restart both from their external state directories.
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

  // Verify session, configuration layer, and approved Agent record survived Controller restart.
  const sessionCheck = await fetch(`${combinedOrigin}/api/auth/session`, {
    headers: { Origin: "t3code://app", Authorization: `Bearer ${signedIn.session}` },
  });
  assert.equal(sessionCheck.status, 200);
  const cfgCheck = await (
    await fetch(`${combinedOrigin}/api/configuration`, {
      headers: { Origin: "t3code://app", Authorization: `Bearer ${signedIn.session}` },
    })
  ).json();
  assert.equal(cfgCheck.base.latest.revision, 1);

  // Restart separate Agent without --enroll-code -> reuses its persisted Ed25519 key & reconnects.
  const agentProc2 = spawnBin(binV1, [
    "run",
    "--role",
    "agent",
    "--state",
    remoteAgentState,
    "--controller",
    combinedOrigin,
    "--server",
    remoteT3.url,
  ]);
  t.after(() => agentProc2.stop());
  const agentReady2 = await agentProc2.waitForEvent("agent-ready");
  assert.equal(agentReady2.enrolled, true);
  assert.equal(agentReady2.agentId, enrolledEv.agentId);
  assert.equal(agentReady2.fingerprint, enrolledEv.fingerprint);
  assert.equal(agentReady2.version, "0.1.0-test.1");

  // Verify the Controller sees the reconnected Agent as connected & reporting the exact npm version!
  let agentsList;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${combinedOrigin}/api/v1/agents`, {
      headers: {
        Origin: "t3code://app",
        Authorization: `Bearer ${signedIn.session}`,
        "Kiroshi-Api-Version": "1.0",
      },
    });
    agentsList = await res.json();
    const found = agentsList.agents?.find((a) => a.agentId === enrolledEv.agentId);
    if (found?.connected && found?.runtime?.kiroshi === "0.1.0-test.1") break;
    await new Promise((done) => setTimeout(done, 100));
  }
  const reconnected = agentsList.agents.find((a) => a.agentId === enrolledEv.agentId);
  assert.equal(reconnected.connected, true);
  assert.equal(reconnected.runtime.kiroshi, "0.1.0-test.1");

  assert.equal(await agentProc2.stop(), 0);
  assert.equal(await combinedProc2.stop(), 0);
  assert.equal(existsSync(join(pkgDirV1, "identity")), false, "no state should ever be written inside the npm package");
});
