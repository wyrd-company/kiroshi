import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { makeBuild } from "./support/builds.mjs";
import { isolatedCliEnv } from "./support/cli-env.mjs";

const bin = fileURLToPath(new URL("../bin/kiroshi-service.mjs", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-cli-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const freePort = () =>
  new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
const env = isolatedCliEnv(scratch);
const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env });

test("usage and configuration errors exit 2 with the reason", () => {
  assert.equal(cli().status, 2);
  assert.equal(cli("--help").status, 0);
  const origin = cli("serve", "--state", join(scratch, "s"), "--origin", "https://example.com");
  assert.equal(origin.status, 2);
  assert.match(origin.stderr, /example.com is not a loopback, private network or .lan host/u);
  assert.equal(cli("serve").status, 2);
  assert.equal(cli("unknown", "--state", "x").status, 2);
});

test("startup failures exit 3 before anything listens", () => {
  const missing = cli("serve", "--state", join(scratch, "empty"));
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /No build has been installed/u);
  const noKey = cli("fingerprint", "--state", join(scratch, "none"));
  assert.equal(noKey.status, 3);
});

test("serve logs the fingerprint and build, fingerprint and status read the same state, and SIGTERM stops cleanly", async () => {
  const state = join(scratch, "state");
  const build = makeBuild(join(scratch, "build"), "cli");
  const origin = `http://127.0.0.1:${await freePort()}`;
  const child = spawn(process.execPath, [bin, "serve", "--state", state, "--build", build, "--origin", origin], { env });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`no listening event: ${output}`)), 10000);
    child.stdout.on("data", () => {
      if (output.includes('"event":"listening"')) {
        clearTimeout(timer);
        done();
      }
    });
  });
  const ready = JSON.parse(output.split("\n").find((line) => line.includes('"event":"ready"')));
  assert.match(ready.fingerprint, /^([0-9a-f]{4} ){5}[0-9a-f]{4}$/u);
  assert.equal(ready.origin, origin);
  assert.match(ready.approval, /^loopback/u);
  const fingerprint = cli("fingerprint", "--state", state);
  assert.equal(fingerprint.status, 0);
  assert.match(fingerprint.stdout, new RegExp(`fingerprint: ${ready.fingerprint}`, "u"));
  const status = JSON.parse(cli("status", "--state", state).stdout);
  assert.equal(status.builds.active, ready.build);
  assert.doesNotMatch(output + fingerprint.stdout, /BEGIN PRIVATE KEY/u);
  const exit = new Promise((done) => child.on("exit", (code) => done(code)));
  child.kill("SIGTERM");
  assert.equal(await exit, 0);
  assert.match(output, /"event":"stopped"/u);
});

test("a promotion that fails to listen changes nothing a restart or rollback serves", async (t) => {
  const state = join(scratch, "promotion-state");
  const builds = ["a", "b", "c"].map((name) => makeBuild(join(scratch, `promotion-${name}`), name));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  // Every process this test starts is stopped at its end, even when an assertion fails first.
  const children = new Set();
  t.after(() => {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  });
  const serve = (...args) =>
    new Promise((done) => {
      const child = spawn(process.execPath, [bin, "serve", "--state", state, "--origin", origin, ...args], { env });
      children.add(child);
      let output = "";
      let error = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (error += chunk));
      const finish = (code) => done({ code, output, error, child });
      child.on("exit", finish);
      child.stdout.on("data", () => {
        if (output.includes('"event":"activated"')) {
          child.removeListener("exit", finish);
          done({ code: null, output, error, child });
        }
      });
    });
  const stop = (child) => new Promise((done) => (child.once("exit", done), child.kill("SIGTERM")));
  const served = async () => (await (await fetch(`${origin}/healthz`)).json()).build;
  const status = () => JSON.parse(cli("status", "--state", state).stdout).builds;

  await stop((await serve("--build", builds[0])).child);
  const b = await serve("--build", builds[1]);
  const before = status();
  const bId = await served();
  // The replacement starts while the current process still holds the port, as a promotion does.
  const failed = await serve("--build", builds[2]);
  assert.equal(failed.code, 3);
  assert.match(failed.error, /EADDRINUSE/u);
  assert.deepEqual({ active: status().active, knownGood: status().knownGood }, { active: before.active, knownGood: before.knownGood }, "the failed start recorded nothing");
  assert.equal(await served(), bId, "the running process kept serving");
  await stop(b.child);
  const restart = await serve();
  assert.equal(await served(), bId, "a plain restart serves the build that was active");
  await stop(restart.child);
  const rollback = await serve("--rollback");
  assert.equal(await served(), before.knownGood, "rollback reaches the build that was known-good");
  assert.match(rollback.output, /"event":"activated"/u);
  await stop(rollback.child);
});
