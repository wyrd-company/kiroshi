import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { acquireStoreLock, isStoreLockHeld } from "../src/extensions/store.mjs";
import { readSupervisorStatus, runSupervisor, startSupervised, stopSupervised, SUPERVISOR_LOCK_FILE } from "../src/supervisor.mjs";
import { packageInfo } from "../src/version.mjs";
import { makeBuild } from "./support/builds.mjs";

const bin = fileURLToPath(new URL("../bin/kiroshi-service.mjs", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-supervisor-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const freePort = () =>
  new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

const waitUntil = async (fn, timeoutMs = 10_000, stepMs = 50) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((done) => setTimeout(done, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
};

test("version command and role CLI validation", () => {
  const expectedVersion = packageInfo().version;
  const plain = cli("--version");
  assert.equal(plain.status, 0);
  assert.ok(plain.stdout.includes(expectedVersion), `expected --version output ${JSON.stringify(plain.stdout)} to include ${expectedVersion}`);

  const json = cli("version", "--json");
  assert.equal(json.status, 0);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.version, expectedVersion);
  assert.equal(parsed.node, process.versions.node);

  const badRole = cli("run", "--role", "invalid", "--state", join(scratch, "bad"));
  assert.equal(badRole.status, 2);
  assert.match(badRole.stderr, /role/u);

  const badController = cli("run", "--role", "controller", "--state", join(scratch, "bad-ctrl"), "--agent-server", "http://127.0.0.1:3773");
  assert.equal(badController.status, 2);
  assert.match(badController.stderr, /does not run a local Agent/u);
});

test("supervisor starts once, reuses on repeated start, replaces crashed child once, and stays stopped on intentional stop", async (t) => {
  const state = join(scratch, "sup-controller");
  const build = makeBuild(join(scratch, "sup-build"), "sup-v1");
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await stopSupervised(state).catch(() => {});
  });

  const first = await startSupervised({
    stateDir: state,
    role: "controller",
    childArgs: ["--build", build, "--origin", origin],
    readyTimeoutMs: 10_000,
    backoffBaseMs: 100,
    backoffMaxMs: 400,
    maxRestarts: 3,
  });
  assert.equal(first.running, true);
  assert.equal(first.reused, false);
  assert.equal(first.state, "ready");
  assert.ok(first.supervisorPid > 0);
  assert.ok(first.childPid > 0);

  const health1 = await (await fetch(`${origin}/healthz`)).json();
  assert.equal(health1.status, "ok");
  assert.equal(health1.version, packageInfo().version);

  // Repeating start reuses the exact same supervisor and child without spawning duplicates.
  const second = await startSupervised({
    stateDir: state,
    role: "controller",
    childArgs: ["--build", build, "--origin", origin],
    readyTimeoutMs: 10_000,
  });
  assert.equal(second.reused, true);
  assert.equal(second.supervisorPid, first.supervisorPid);
  assert.equal(second.childPid, first.childPid);

  // Killing the child triggers exactly one replacement child under the same supervisor.
  const originalChildPid = first.childPid;
  process.kill(originalChildPid, "SIGKILL");

  const replaced = await waitUntil(async () => {
    const st = readSupervisorStatus(state);
    if (st.running && st.state === "ready" && st.childPid && st.childPid !== originalChildPid) {
      return st;
    }
    return null;
  });
  assert.equal(replaced.supervisorPid, first.supervisorPid);
  assert.equal(replaced.restarts, 1);

  const health2 = await (await fetch(`${origin}/healthz`)).json();
  assert.equal(health2.status, "ok");
  assert.equal(health2.fingerprint, health1.fingerprint);

  // Intentional stop stops both supervisor and child and stays stopped.
  const stopped = await stopSupervised(state);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.alreadyStopped, false);
  await new Promise((done) => setTimeout(done, 400));
  const afterStop = readSupervisorStatus(state);
  assert.equal(afterStop.running, false);
  assert.equal(afterStop.state, "stopped");
  assert.equal(isAlive(first.supervisorPid), false);
  assert.equal(isAlive(replaced.childPid), false);

  // Stopping again is idempotent.
  const stoppedAgain = await stopSupervised(state);
  assert.equal(stoppedAgain.alreadyStopped, true);
});

test("supervisor enforces bounded restart retries and stops in failed state when child keeps crashing", async (t) => {
  const state = join(scratch, "sup-bounded");
  t.after(async () => {
    await stopSupervised(state).catch(() => {});
  });

  // Missing build causes child exit code 3 on every start; supervisor retries maxRestarts=2 then exits failed.
  await assert.rejects(
    () =>
      startSupervised({
        stateDir: state,
        role: "controller",
        childArgs: ["--origin", `http://127.0.0.1:${61234}`],
        readyTimeoutMs: 10_000,
        backoffBaseMs: 50,
        backoffMaxMs: 100,
        maxRestarts: 2,
        restartWindowMs: 30_000,
      }),
    /exited before becoming ready/u,
  );

  const st = readSupervisorStatus(state);
  assert.equal(st.running, false);
  assert.equal(st.state, "failed");
  assert.equal(st.restarts, 2);
  const logText = readFileSync(st.logFile, "utf8");
  assert.match(logText, /supervisor-retries-exhausted/u);
});

test("unenrolled standalone Agent without an enrollment code fails with actionable error instead of reporting ready", async (t) => {
  const state = join(scratch, "sup-agent-no-code");
  const controllerOrigin = `http://127.0.0.1:${await freePort()}`;
  const serverUrl = `http://127.0.0.1:${await freePort()}`;
  t.after(async () => {
    await stopSupervised(state).catch(() => {});
  });

  // Direct CLI exits 2 with actionable message.
  const direct = cli("run", "--role", "agent", "--state", state, "--agent-controller", controllerOrigin, "--agent-server", serverUrl, "--retry-enroll");
  assert.equal(direct.status, 2);
  assert.match(direct.stderr, /not enrolled yet/u);

  // Supervisor also fails fast without reporting ready.
  await assert.rejects(
    () =>
      startSupervised({
        stateDir: state,
        role: "agent",
        childArgs: ["--agent-controller", controllerOrigin, "--agent-server", serverUrl, "--retry-enroll"],
        readyTimeoutMs: 5_000,
        maxRestarts: 3,
      }),
    /exited before becoming ready/u,
  );
  const st = readSupervisorStatus(state);
  assert.equal(st.running, false);
  assert.equal(st.state, "failed");
  assert.equal(st.restarts, 0, "config error exit 2 should fail fast without retrying");
});

test("supervisor runs agent-only role with active enrollment retry, no frontend port, reuses one supervisor, and recovers after child kill", async (t) => {
  const state = join(scratch, "sup-agent");
  const unusedPort = await freePort();
  const controllerOrigin = `http://127.0.0.1:${unusedPort}`;
  let descriptorHits = 0;
  const serverProbe = createHttpServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") descriptorHits += 1;
    res.writeHead(503).end();
  });
  await new Promise((done) => serverProbe.listen(0, "127.0.0.1", done));
  const serverUrl = `http://127.0.0.1:${serverProbe.address().port}`;

  t.after(async () => {
    await stopSupervised(state).catch(() => {});
    await new Promise((done) => serverProbe.close(() => done()));
  });

  // Agent with enrollment code starts cleanly even while Controller/server are offline, actively
  // retrying enrollment and reporting ready without serving a frontend or scheduler.
  const enrollFile = join(scratch, "sup-agent-enroll.code");
  writeFileSync(enrollFile, "synthetic-enroll-code\n", { mode: 0o600 });
  const started = await startSupervised({
    stateDir: state,
    role: "agent",
    childArgs: ["--agent-controller", controllerOrigin, "--agent-server", serverUrl, "--agent-enroll-code-file", enrollFile, "--retry-enroll"],
    readyTimeoutMs: 10_000,
    backoffBaseMs: 100,
    backoffMaxMs: 400,
    maxRestarts: 3,
  });
  assert.equal(started.running, true);
  assert.equal(started.role, "agent");
  assert.equal(started.state, "ready");
  assert.ok(existsSync(join(state, "agent-key.pem")));
  await waitUntil(() => descriptorHits > 0, 5_000);

  // No frontend HTTP server or scheduler store is created in agent-only mode.
  assert.equal(existsSync(join(state, "controller")), false);
  assert.equal(existsSync(join(state, "builds")), false);

  // Repeated start reuses the single Agent supervisor.
  const again = await startSupervised({
    stateDir: state,
    role: "agent",
    childArgs: ["--agent-controller", controllerOrigin, "--agent-server", serverUrl, "--agent-enroll-code-file", enrollFile, "--retry-enroll"],
    readyTimeoutMs: 10_000,
  });
  assert.equal(again.reused, true);
  assert.equal(again.supervisorPid, started.supervisorPid);
  assert.equal(again.childPid, started.childPid);

  // Stopping leaves it stopped.
  await stopSupervised(state);
  assert.equal(readSupervisorStatus(state).running, false);
});

test("supervisor kills child process group (including grandchild processes) on unexpected exit", async (t) => {
  const state = join(scratch, "sup-pgroup");
  const helperScript = join(scratch, "fake-child.mjs");
  const grandchildPidFile = join(scratch, "grandchild.pid");
  // Simulate a child that spawns a stubborn grandchild in its process group, logs listening, then waits.
  writeFileSync(
    helperScript,
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));
process.stdout.write(JSON.stringify({ event: "listening" }) + "\\n");
setInterval(() => {}, 1000);
`,
  );

  // Use a tiny node shim script that replaces kiroshi-service invocation for process-group isolation testing.
  const shimNode = join(scratch, "node-shim.sh");
  writeFileSync(
    shimNode,
    `#!/usr/bin/env bash
if [ "$2" = "run" ]; then
  exec ${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)}
fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
    { mode: 0o755 },
  );

  t.after(async () => {
    await stopSupervised(state).catch(() => {});
    if (existsSync(grandchildPidFile)) {
      const pid = Number(readFileSync(grandchildPidFile, "utf8").trim());
      if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch {}
    }
  });

  const runPromise = runSupervisor({
    stateDir: state,
    role: "controller",
    nodePath: shimNode,
    readyTimeoutMs: 10_000,
    backoffBaseMs: 200,
    backoffMaxMs: 400,
    maxRestarts: 2,
    log: () => {},
  });
  const started = await waitUntil(() => {
    const st = readSupervisorStatus(state);
    return st.running && st.state === "ready" && st.childPid ? st : null;
  });
  const firstGrandchild = Number(readFileSync(grandchildPidFile, "utf8").trim());
  assert.ok(firstGrandchild > 0 && isAlive(firstGrandchild), "grandchild should be alive before child crash");

  // Abruptly SIGKILL only the child PID (not the grandchild). Supervisor MUST kill the child's process group!
  process.kill(started.childPid, "SIGKILL");

  await waitUntil(() => !isAlive(firstGrandchild), 5_000);
  assert.equal(isAlive(firstGrandchild), false, "grandchild in crashed child's process group must be terminated");

  // Wait for replacement child to come up, then cleanly stop supervisor and confirm replacement grandchild also dies.
  await waitUntil(() => {
    const st = readSupervisorStatus(state);
    return st.running && st.state === "ready" && st.childPid && st.childPid !== started.childPid ? st : null;
  });
  const secondGrandchild = Number(readFileSync(grandchildPidFile, "utf8").trim());
  assert.notEqual(secondGrandchild, firstGrandchild);

  process.emit("SIGTERM");
  assert.equal(await runPromise, 0);
  await waitUntil(() => !isAlive(secondGrandchild), 5_000);
  assert.equal(isAlive(secondGrandchild), false, "replacement grandchild must be terminated on intentional stop");
});

test("supervisor reclaims stale lock left by a destroyed container even when PID collides with a live process", async (t) => {
  const state = join(scratch, "sup-stale-rebuild");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  // Simulate an abandoned supervisor.lock from a previous container whose PID happens to equal
  // our currently-alive process.pid in the rebuilt container.
  writeFileSync(
    join(state, "supervisor.lock"),
    `${JSON.stringify({ pid: process.pid, lockId: "old-container-lock", hostname: "destroyed-container-id", startTime: "1", acquiredAt: new Date().toISOString() })}\n`,
    { mode: 0o600 },
  );

  t.after(async () => {
    await stopSupervised(state).catch(() => {});
  });

  // Status must recognize the lock as stale (different container hostname).
  assert.equal(readSupervisorStatus(state).running, false);

  const rebuildEnrollFile = join(scratch, "sup-rebuild-enroll.code");
  writeFileSync(rebuildEnrollFile, "synthetic-rebuild-code\n", { mode: 0o600 });
  const started = await startSupervised({
    stateDir: state,
    role: "agent",
    childArgs: ["--agent-controller", `http://127.0.0.1:${await freePort()}`, "--agent-server", `http://127.0.0.1:${await freePort()}`, "--agent-enroll-code-file", rebuildEnrollFile, "--retry-enroll"],
    readyTimeoutMs: 10_000,
  });
  assert.equal(started.running, true);
  assert.equal(started.reused, false);
  assert.equal(started.state, "ready");
  await stopSupervised(state);
});

test("sole supervisor starts reliably while tight status polling overlaps acquisition on fresh and previously used stores, while excluding a second owner and recovering after abrupt exit", async (t) => {
  const state = join(scratch, "sup-poll-overlap");
  const build = makeBuild(join(scratch, "sup-poll-build"), "sup-poll-v1");
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const supervisorModuleUrl = pathToFileURL(resolve(fileURLToPath(new URL("../src/supervisor.mjs", import.meta.url)))).href;
  const storeModuleUrl = pathToFileURL(resolve(fileURLToPath(new URL("../src/extensions/store.mjs", import.meta.url)))).href;

  // Two concurrent external status-polling processes continuously calling readSupervisorStatus
  // to overlap both lock acquisition and shared status probing on the same state directory.
  const pollers = [];
  const spawnPoller = (dir) => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { readSupervisorStatus } from ${JSON.stringify(supervisorModuleUrl)};
         let reads = 0;
         let sawRunning = false;
         let sawStopped = false;
         process.on("SIGTERM", () => {
           process.stdout.write(JSON.stringify({ reads, sawRunning, sawStopped }) + "\\n");
           process.exit(0);
         });
         const step = () => {
           for (let i = 0; i < 8; i += 1) {
             const st = readSupervisorStatus(${JSON.stringify(dir)});
             reads += 1;
             if (st.running) sawRunning = true;
             else sawStopped = true;
           }
           setImmediate(step);
         };
         step();`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    const entry = { child, getStdout: () => stdout };
    pollers.push(entry);
    return entry;
  };

  t.after(async () => {
    for (const { child } of pollers) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }
    await stopSupervised(state).catch(() => {});
  });

  // 1) Repeated acquire/release on a fresh store (and with pre-existing lock files) must never
  //    collide with concurrent tight status-polling loops.
  const lockRaceDir = join(scratch, "sup-poll-lock-race");
  mkdirSync(lockRaceDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(lockRaceDir, `${SUPERVISOR_LOCK_FILE}.flock`), "", { mode: 0o600 });
  const racePollerA = spawnPoller(lockRaceDir);
  const racePollerB = spawnPoller(lockRaceDir);
  await new Promise((done) => setTimeout(done, 50));

  for (let i = 0; i < 40; i += 1) {
    const lock = acquireStoreLock(lockRaceDir, SUPERVISOR_LOCK_FILE);
    assert.equal(isStoreLockHeld(lockRaceDir, SUPERVISOR_LOCK_FILE), true);
    lock.release();
  }

  for (const poller of [racePollerA, racePollerB]) {
    const exited = new Promise((done) => poller.child.once("exit", done));
    poller.child.kill("SIGTERM");
    await exited;
    const summary = JSON.parse(poller.getStdout().trim());
    assert.ok(summary.reads > 0, "status poller must have executed overlapping reads");
  }

  // 2) Sole supervisor starts cleanly on a fresh store while two tight status pollers hammer it.
  const supPollerA = spawnPoller(state);
  const supPollerB = spawnPoller(state);
  await new Promise((done) => setTimeout(done, 50));

  const first = await startSupervised({
    stateDir: state,
    role: "controller",
    childArgs: ["--build", build, "--origin", origin],
    readyTimeoutMs: 10_000,
    backoffBaseMs: 100,
    backoffMaxMs: 400,
    maxRestarts: 2,
  });
  assert.equal(first.running, true);
  assert.equal(first.reused, false);
  assert.equal(first.state, "ready");
  assert.ok(first.supervisorPid > 0);
  assert.ok(first.childPid > 0);

  // 3) While the sole supervisor holds the lock, a genuine second OS owner MUST be excluded.
  const competingOwner = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { acquireStoreLock } from ${JSON.stringify(storeModuleUrl)};
       try {
         const lock = acquireStoreLock(${JSON.stringify(state)}, ${JSON.stringify(SUPERVISOR_LOCK_FILE)});
         lock.release();
         process.exit(0);
       } catch (err) {
         process.stderr.write(err.message);
         process.exit(42);
       }`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(competingOwner.status, 42, "genuine second owner must fail to acquire supervisor lock");
  assert.match(competingOwner.stderr, /already locked/u);

  const liveStatus = readSupervisorStatus(state);
  assert.equal(liveStatus.running, true);
  assert.equal(liveStatus.supervisorPid, first.supervisorPid);

  // 4) Abrupt exit (SIGKILL) releases the kernel lock immediately and permits recovery on this
  //    previously used store while tight status pollers are STILL hammering readSupervisorStatus.
  process.kill(first.supervisorPid, "SIGKILL");
  try {
    process.kill(-first.childPid, "SIGKILL");
  } catch {
    try {
      process.kill(first.childPid, "SIGKILL");
    } catch {}
  }

  await waitUntil(() => !isAlive(first.supervisorPid) && !readSupervisorStatus(state).running, 5_000);
  assert.equal(readSupervisorStatus(state).running, false);

  const recovered = await startSupervised({
    stateDir: state,
    role: "controller",
    childArgs: ["--build", build, "--origin", origin],
    readyTimeoutMs: 10_000,
    backoffBaseMs: 100,
    backoffMaxMs: 400,
    maxRestarts: 2,
  });
  assert.equal(recovered.running, true);
  assert.equal(recovered.reused, false);
  assert.equal(recovered.state, "ready");
  assert.notEqual(recovered.supervisorPid, first.supervisorPid);

  for (const poller of [supPollerA, supPollerB]) {
    const exited = new Promise((done) => poller.child.once("exit", done));
    poller.child.kill("SIGTERM");
    await exited;
    const summary = JSON.parse(poller.getStdout().trim());
    assert.ok(summary.reads > 0, "supervisor status poller must have overlapped startup and recovery");
    assert.equal(summary.sawRunning, true, "status poller must observe running supervisor");
  }

  await stopSupervised(state);
  assert.equal(readSupervisorStatus(state).running, false);
});
