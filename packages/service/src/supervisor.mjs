// Single-instance process supervisor bundled with Kiroshi.
//
// Manages exactly one Kiroshi child process per state directory (in combined, controller, or agent role):
// - Holds an atomic per-installation process lock (<state>/supervisor.lock) so repeated starts reuse
//   the running supervisor instead of spawning duplicates.
// - Spawns the service child in its own POSIX process group (`detached: true`).
// - On unexpected child exit, immediately terminates the child's entire process group so no worker
//   started by the child survives across startup or runtime crashes, then restarts with capped
//   exponential backoff up to a bounded retry budget.
// - On intentional stop (SIGTERM/SIGINT or `stopSupervisor`), stops the child cleanly, cancels all
//   retries, releases the lock, and stays stopped.
// - Waits for role-specific readiness within a bounded deadline (`readyTimeoutMs`):
//   - `combined` / `controller`: child logs `listening` + `activated` (HTTP listener bound).
//   - `agent`: child logs `agent-ready` (state loaded, journal recovered, outbound connection started;
//     no frontend server or scheduler started).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { acquireStoreLock, isLockHolderAlive, isProcessAlive, isStoreLockHeld } from "./extensions/store.mjs";
import { restrictDirectory } from "./identity.mjs";
import { serviceVersion } from "./version.mjs";

export const SUPERVISOR_LOCK_FILE = "supervisor.lock";
export const SUPERVISOR_STATE_FILE = "supervisor.json";
export const SUPERVISOR_LOG_FILE = "supervisor.log";

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_BACKOFF_BASE_MS = 250;
const DEFAULT_BACKOFF_MAX_MS = 5_000;
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_RESTART_WINDOW_MS = 60_000;
const POLL_MS = 100;

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "kiroshi-service.mjs");

const isAlive = isProcessAlive;

function killProcessGroup(pgid, signal) {
  if (!Number.isInteger(pgid) || pgid <= 0) return;
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try {
        process.kill(pgid, signal);
      } catch {}
    }
  }
}

function readJsonSafe(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Reads the current status of a supervised Kiroshi installation at `stateDir`. */
export function readSupervisorStatus(stateDir) {
  const dir = resolve(stateDir);
  let lock = readJsonSafe(join(dir, SUPERVISOR_LOCK_FILE));
  let record = readJsonSafe(join(dir, SUPERVISOR_STATE_FILE));
  const lockHeld = isStoreLockHeld(dir, SUPERVISOR_LOCK_FILE);
  let localHolder = Boolean(lock && isLockHolderAlive(lock));
  if (lockHeld && !localHolder) {
    // Re-read metadata once in case the sole local supervisor acquired the kernel lock and wrote
    // its lock payload right after the initial read.
    lock = readJsonSafe(join(dir, SUPERVISOR_LOCK_FILE));
    record = readJsonSafe(join(dir, SUPERVISOR_STATE_FILE));
    localHolder = Boolean(lock && isLockHolderAlive(lock));
  }
  const running = lockHeld;
  const supervisorPid = running && localHolder ? lock.pid : null;
  const childPid = running && localHolder && record?.supervisorPid === supervisorPid ? (record?.childPid ?? null) : null;
  const childRunning = Boolean(running && childPid && isAlive(childPid));
  return {
    running,
    supervisorPid,
    childPid: childRunning ? childPid : null,
    remoteHolder: Boolean(running && !localHolder),
    role: record?.role ?? null,
    state: running ? (record?.state ?? "starting") : (record?.state === "failed" ? "failed" : "stopped"),
    restarts: record?.restarts ?? 0,
    maxRestarts: record?.maxRestarts ?? DEFAULT_MAX_RESTARTS,
    version: record?.version ?? serviceVersion(),
    startedAt: record?.startedAt ?? null,
    readyAt: record?.readyAt ?? null,
    lastExit: record?.lastExit ?? null,
    logFile: join(dir, SUPERVISOR_LOG_FILE),
  };
}

/** Builds child CLI arguments for `kiroshi-service run` from supervisor options. */
export function buildChildArgs({ role, stateDir, configFile = null, childArgs = [] }) {
  return [
    BIN_PATH,
    "run",
    ...(configFile ? ["--config", resolve(configFile)] : []),
    "--role",
    role,
    "--state",
    resolve(stateDir),
    ...childArgs,
  ];
}

function isReadyEvent(role, parsed) {
  if (!parsed || typeof parsed !== "object") return false;
  if (role === "agent") return parsed.event === "agent-ready";
  return parsed.event === "activated" || parsed.event === "listening";
}

/**
 * Runs the supervisor loop in the current process (used by `kiroshi-service supervise run`).
 * Acquires the exclusive per-installation lock, supervises one child process group, restarts on
 * unexpected crashes up to `maxRestarts` within `restartWindowMs`, and exits cleanly on SIGTERM/SIGINT.
 */
export async function runSupervisor({
  stateDir,
  role = "combined",
  configFile = null,
  childArgs = [],
  env = process.env,
  nodePath = process.execPath,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
  backoffMaxMs = DEFAULT_BACKOFF_MAX_MS,
  maxRestarts = DEFAULT_MAX_RESTARTS,
  restartWindowMs = DEFAULT_RESTART_WINDOW_MS,
  log = (event, fields = {}) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`),
}) {
  if (!["combined", "controller", "agent"].includes(role)) {
    throw new Error(`Invalid role ${JSON.stringify(role)}. Expected combined, controller, or agent.`);
  }
  const dir = resolve(stateDir);
  restrictDirectory(dir);
  const lock = acquireStoreLock(dir, SUPERVISOR_LOCK_FILE);
  const stateFile = join(dir, SUPERVISOR_STATE_FILE);
  const logFile = join(dir, SUPERVISOR_LOG_FILE);
  // A line that a full disk does not take is lost. A stream would end the supervisor, and with it the service.
  const append = (text) => {
    try {
      appendFileSync(logFile, text, { mode: 0o600 });
    } catch {}
  };

  const emit = (event, fields = {}) => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`;
    append(line);
    log(event, fields);
  };

  let intentionalStop = false;
  let currentChild = null;
  let restartTimer = null;
  let backoffMs = backoffBaseMs;
  let totalRestarts = 0;
  let recentFailures = [];
  let state = {
    supervisorPid: process.pid,
    childPid: null,
    childPgid: null,
    role,
    state: "starting",
    restarts: 0,
    maxRestarts,
    version: serviceVersion(),
    startedAt: new Date().toISOString(),
    readyAt: null,
    lastExit: null,
  };
  const persistState = (patch = {}) => {
    state = { ...state, ...patch };
    try {
      writeJsonAtomic(stateFile, state);
    } catch (error) {
      emit("supervisor-state-not-stored", { message: error.message });
    }
  };
  persistState();

  let resolveExit;
  const donePromise = new Promise((res) => {
    resolveExit = res;
  });

  async function terminateChildGroup(child, graceful = true) {
    if (!child || !child.pid) return;
    const pgid = child.pid;
    if (graceful && child.exitCode === null && child.signalCode === null) {
      killProcessGroup(pgid, "SIGTERM");
      const deadline = Date.now() + stopTimeoutMs;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        await sleep(50);
      }
    }
    // Always SIGKILL the entire child process group so no orphaned worker survives.
    killProcessGroup(pgid, "SIGKILL");
  }

  let stoppingPromise = null;
  function requestStop(signal) {
    if (intentionalStop) return stoppingPromise;
    intentionalStop = true;
    emit("supervisor-stopping", { signal, role, childPid: currentChild?.pid ?? null });
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    stoppingPromise = (async () => {
      const child = currentChild;
      if (child) {
        await terminateChildGroup(child, true);
      }
      persistState({ state: "stopped", childPid: null, childPgid: null });
      emit("supervisor-stopped", { role });
      resolveExit(0);
    })();
    return stoppingPromise;
  }

  const onSigTerm = () => {
    void requestStop("SIGTERM");
  };
  const onSigInt = () => {
    void requestStop("SIGINT");
  };
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  function spawnChild() {
    if (intentionalStop) return;
    const args = buildChildArgs({ role, stateDir: dir, configFile, childArgs });
    const child = spawn(nodePath, args, {
      env: { ...env, KIROSHI_SUPERVISED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    currentChild = child;
    let childReady = false;
    let stdoutBuf = "";

    persistState({
      state: totalRestarts > 0 ? "restarting" : "starting",
      childPid: child.pid ?? null,
      childPgid: child.pid ?? null,
    });
    emit("supervisor-child-spawned", { role, childPid: child.pid, attempt: totalRestarts + 1 });

    const readyTimer = setTimeout(() => {
      if (!childReady && !intentionalStop && currentChild === child) {
        emit("supervisor-child-ready-timeout", { role, childPid: child.pid, readyTimeoutMs });
        killProcessGroup(child.pid, "SIGKILL");
      }
    }, readyTimeoutMs);
    readyTimer.unref?.();

    const handleLine = (line) => {
      if (!line) return;
      append(`${line}\n`);
      try {
        const parsed = JSON.parse(line);
        if (!childReady && isReadyEvent(role, parsed)) {
          childReady = true;
          clearTimeout(readyTimer);
          backoffMs = backoffBaseMs;
          persistState({
            state: "ready",
            readyAt: new Date().toISOString(),
            childPid: child.pid,
            childPgid: child.pid,
          });
          emit("supervisor-child-ready", { role, childPid: child.pid, event: parsed.event });
        }
      } catch {}
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        handleLine(stdoutBuf.slice(0, nl).trim());
        stdoutBuf = stdoutBuf.slice(nl + 1);
      }
    });
    child.stderr.on("data", (chunk) => {
      append(chunk);
    });

    child.once("exit", (code, signal) => {
      clearTimeout(readyTimer);
      if (stdoutBuf.trim()) handleLine(stdoutBuf.trim());
      // Terminate the entire process group immediately on abrupt exit so no worker survives.
      if (child.pid) killProcessGroup(child.pid, "SIGKILL");
      if (currentChild === child) currentChild = null;
      const exitInfo = { code, signal, at: new Date().toISOString(), wasReady: childReady };
      emit("supervisor-child-exit", { role, childPid: child.pid, ...exitInfo });

      if (intentionalStop) {
        return;
      }

      if (!childReady && code === 2) {
        persistState({
          state: "failed",
          childPid: null,
          childPgid: null,
          lastExit: exitInfo,
        });
        emit("supervisor-config-error", { role, code });
        resolveExit(2);
        return;
      }

      const now = Date.now();
      recentFailures = recentFailures.filter((ts) => now - ts <= restartWindowMs);
      recentFailures.push(now);

      if (recentFailures.length > maxRestarts) {
        persistState({
          state: "failed",
          childPid: null,
          childPgid: null,
          lastExit: exitInfo,
        });
        emit("supervisor-retries-exhausted", {
          role,
          restarts: totalRestarts,
          maxRestarts,
          recentFailures: recentFailures.length,
        });
        resolveExit(1);
        return;
      }

      totalRestarts += 1;
      const delay = backoffMs;
      backoffMs = Math.min(backoffMs * 2, backoffMaxMs);
      persistState({
        state: "restarting",
        childPid: null,
        childPgid: null,
        restarts: totalRestarts,
        lastExit: exitInfo,
      });
      emit("supervisor-child-restart-scheduled", { role, restart: totalRestarts, delayMs: delay });
      restartTimer = setTimeout(() => {
        restartTimer = null;
        spawnChild();
      }, delay);
    });
  }

  spawnChild();

  let exitCode = 0;
  try {
    exitCode = await donePromise;
  } finally {
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
    if (restartTimer) clearTimeout(restartTimer);
    if (currentChild && currentChild.pid) {
      killProcessGroup(currentChild.pid, "SIGKILL");
    }
    lock.release();
  }
  return exitCode;
}

/**
 * Idempotently starts the background Kiroshi supervisor for `stateDir` and waits for readiness up to
 * `readyTimeoutMs`. If a live supervisor is already running for `stateDir`, reuses it without
 * spawning a second supervisor or child.
 */
export async function startSupervised({
  stateDir,
  role = "combined",
  configFile = null,
  childArgs = [],
  env = process.env,
  nodePath = process.execPath,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
  backoffMaxMs = DEFAULT_BACKOFF_MAX_MS,
  maxRestarts = DEFAULT_MAX_RESTARTS,
  restartWindowMs = DEFAULT_RESTART_WINDOW_MS,
}) {
  const dir = resolve(stateDir);
  restrictDirectory(dir);

  const existing = readSupervisorStatus(dir);
  let reused = false;
  let spawnedPid = null;

  if (existing.running) {
    if (existing.remoteHolder) {
      throw new Error(`A Kiroshi supervisor is already running for ${dir} in another container or host. Stop it before starting a replacement.`);
    }
    if (existing.role && existing.role !== role) {
      throw new Error(`A Kiroshi supervisor is already running for ${dir} in role ${existing.role}, not ${role}. Stop it first.`);
    }
    reused = true;
  } else {
    const logFd = openSync(join(dir, SUPERVISOR_LOG_FILE), "a", 0o600);
    const runnerArgs = [
      BIN_PATH,
      "supervise",
      "run",
      ...(configFile ? ["--config", resolve(configFile)] : []),
      "--state",
      dir,
      "--role",
      role,
      "--supervisor-ready-timeout",
      `${readyTimeoutMs}ms`,
      "--supervisor-stop-timeout",
      `${stopTimeoutMs}ms`,
      "--supervisor-backoff-base",
      `${backoffBaseMs}ms`,
      "--supervisor-backoff-max",
      `${backoffMaxMs}ms`,
      "--supervisor-max-restarts",
      String(maxRestarts),
      "--supervisor-restart-window",
      `${restartWindowMs}ms`,
      "--",
      ...childArgs,
    ];
    try {
      const daemon = spawn(nodePath, runnerArgs, {
        env,
        stdio: ["ignore", logFd, logFd],
        detached: true,
      });
      spawnedPid = daemon.pid;
      daemon.unref();
    } finally {
      closeSync(logFd);
    }
  }

  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline) {
    const status = readSupervisorStatus(dir);
    if (status.running && status.state === "ready" && status.childPid) {
      return { ...status, reused };
    }
    if (!reused && spawnedPid && !isAlive(spawnedPid)) {
      const latest = readSupervisorStatus(dir);
      if (latest.running && latest.state === "ready") {
        // Another concurrent start won the lock and became ready; reuse it cleanly.
        return { ...latest, reused: true };
      }
      throw new Error(`Kiroshi supervisor exited before becoming ready (state=${latest.state}, log=${latest.logFile}).`);
    }
    await sleep(POLL_MS);
  }
  const latest = readSupervisorStatus(dir);
  throw new Error(`Timed out after ${readyTimeoutMs}ms waiting for Kiroshi supervisor readiness (state=${latest.state}, log=${latest.logFile}).`);
}

/** Intentionally stops a running Kiroshi supervisor for `stateDir` and waits for it to exit. */
export async function stopSupervised(stateDir, { timeoutMs = DEFAULT_STOP_TIMEOUT_MS + 2_000 } = {}) {
  const dir = resolve(stateDir);
  const initial = readSupervisorStatus(dir);
  if (!initial.running || !initial.supervisorPid) {
    return { stopped: true, alreadyStopped: true };
  }
  const pid = initial.supervisorPid;
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (error?.code === "ESRCH") {
      rmSync(join(dir, SUPERVISOR_LOCK_FILE), { force: true });
      return { stopped: true, alreadyStopped: true };
    }
    throw error;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isStoreLockHeld(dir, SUPERVISOR_LOCK_FILE) && !isAlive(pid)) {
      return { stopped: true, alreadyStopped: false, supervisorPid: pid };
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for Kiroshi supervisor PID ${pid} to stop.`);
}
