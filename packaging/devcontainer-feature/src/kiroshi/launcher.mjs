// The Feature's part of an Agent update that must work when the new release does not: it claims a
// queued release for one trial start, keeps it once it has started, and leaves the release before
// selected otherwise. It runs on the Node.js of the release that is known to work, needs no network
// and no lock, and never uses code of the release on trial.
//
//   launcher.mjs claim <root>                                     prints the version to try, if any
//   launcher.mjs trial [--process-only] <root> -- <command...>    runs it for the service
//   launcher.mjs ask <root> <json>                                asks the running Agent
//
// Records in <root>, each written whole:
//   current, known-good   links to the selected release and the one to go back to
//   staged.json           the release that the updater prepared
//   pending.json          the release to try at the next start
//   trial.json            the release whose only trial start was used
//   outcome.json          how the last attempt ended
import { spawn } from "node:child_process";
import { readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const START_MS = 30_000;
const HOLD_MS = 5_000;
const STOP_MS = 5_000;
const POLL_MS = 250;
const LOG = "See the container log.";

const [command, ...rest] = process.argv.slice(2);
const processOnly = rest[0] === "--process-only" && Boolean(rest.shift());
const [root, ...given] = rest;
if (!root) fail("usage: launcher.mjs claim|trial|ask <root>");

const say = (message) => process.stderr.write(`[kiroshi] ${message}\n`);
function fail(message) {
  process.stderr.write(`[kiroshi] ERROR: ${message}\n`);
  process.exit(1);
}

function read(name) {
  try {
    return JSON.parse(readFileSync(join(root, `${name}.json`), "utf8"));
  } catch {
    return null;
  }
}
function write(name, record) {
  const file = join(root, `${name}.json`);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(record)}\n`);
  renameSync(`${file}.tmp`, file);
}
const remove = (name) => rmSync(join(root, `${name}.json`), { force: true });
function selected() {
  try {
    return basename(readlinkSync(join(root, "current")));
  } catch {
    return null;
  }
}
function link(name, version) {
  const temporary = join(root, `.${name}.tmp`);
  rmSync(temporary, { force: true });
  symlinkSync(`versions/${version}`, temporary);
  renameSync(temporary, join(root, name));
}
const packageOf = (version) => JSON.parse(readFileSync(join(root, "versions", version, "lib/node_modules/@wyrd-company/kiroshi/package.json"), "utf8"));

/** One question to the Agent's local socket, which only the service user can open. */
function ask(question, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(join(root, "agent.sock"));
    let answer = "";
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("The Agent did not answer.")));
    socket.on("connect", () => socket.write(`${JSON.stringify(question)}\n`));
    socket.on("data", (chunk) => (answer += chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      try {
        resolve(JSON.parse(answer));
      } catch (error) {
        reject(error);
      }
    });
  });
}

/** Says how a used trial ended. Its release is selected only when the trial was passed. */
function settle(trial) {
  const { attemptId, targetVersion } = trial;
  const runningVersion = selected();
  if (runningVersion === targetVersion) {
    write("outcome", { attemptId, targetVersion, result: "succeeded", runningVersion });
  } else {
    const reason = trial.reason ?? `Kiroshi ${targetVersion} stopped before its start was confirmed.`;
    write("outcome", { attemptId, targetVersion, result: "rolled_back", reason, runningVersion });
    say(`Kiroshi ${targetVersion} did not start, so ${runningVersion} runs again. ${reason}`);
  }
  remove("trial");
}

function claim() {
  const trial = read("trial");
  if (trial) settle(trial);
  const pending = read("pending");
  if (!pending) return;
  const { attemptId, targetVersion, originVersion } = pending;
  const runningVersion = selected();
  let reason = originVersion === runningVersion ? null : `It was prepared to replace Kiroshi ${originVersion}, which is not selected any more.`;
  try {
    packageOf(targetVersion);
  } catch {
    reason ??= `Kiroshi ${targetVersion} is not installed any more.`;
  }
  if (reason) {
    write("outcome", { attemptId, targetVersion, result: "failed", reason, runningVersion });
    remove("pending");
    say(`Kiroshi ${targetVersion} was not tried. ${reason}`);
    return;
  }
  renameSync(join(root, "pending.json"), join(root, "trial.json"));
  process.stdout.write(`${targetVersion}\n`);
}

async function trial() {
  const argv = given.slice(1);
  const record = read("trial");
  if (!record || given[0] !== "--" || argv.length === 0) fail("There is no release to try.");
  const { attemptId, targetVersion, originVersion } = record;
  // A release from before the local socket can only be watched for staying alive.
  const answers = !processOnly && packageOf(targetVersion).kiroshiUpdate?.handoff === 1;
  say(`Trying Kiroshi ${targetVersion}.`);
  const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env: { ...process.env, KIROSHI_UPDATE_ATTEMPT: attemptId } });
  let ended = null;
  const exited = new Promise((resolve) => {
    child.on("error", (error) => resolve((ended = { code: 1, words: `could not be started: ${error.message}` })));
    child.on("exit", (code, signal) => resolve((ended = { code: code ?? 1, words: signal ? `was ended by ${signal}` : `exited with code ${code}` })));
  });
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) {
    process.on(signal, () => {
      stopping = true;
      child.kill(signal);
    });
  }

  /** Why the release is not kept, or undefined once it has started and stayed for as long as it must. */
  async function watch() {
    const began = Date.now();
    let since = answers ? null : began;
    while (!ended) {
      if (answers) {
        const status = await ask({ type: "status" }).catch(() => null);
        if (status) {
          const same = status.attemptId === attemptId && status.version === targetVersion && status.pid === child.pid;
          if (!same) return `Another process answers in place of Kiroshi ${targetVersion}.`;
          since ??= Date.now();
        } else if (since !== null) return `Kiroshi ${targetVersion} stopped answering right after its start.`;
        else if (Date.now() - began >= START_MS) return `Kiroshi ${targetVersion} was not ready after ${START_MS / 1000} seconds.`;
      }
      if (since !== null && Date.now() - since >= HOLD_MS) return undefined;
      await Promise.race([sleep(POLL_MS), exited]);
    }
    return stopping ? `The service was stopped while Kiroshi ${targetVersion} started.` : `Kiroshi ${targetVersion} ${ended.words} while it started.`;
  }

  let reason = await watch();
  if (reason === undefined) {
    try {
      link("known-good", originVersion);
      // This rename is the change. Everything before it is undone by the next start, and everything after it follows from it.
      link("current", targetVersion);
    } catch (error) {
      reason = `Kiroshi ${targetVersion} could not be selected: ${error.message}`;
    }
  }
  if (reason !== undefined) {
    say(`${reason} ${originVersion} starts again.`);
    try {
      write("trial", { ...record, reason: `${reason} ${LOG}` });
    } catch {
      // The next start finds the trial without a reason, which ends the same way.
    }
    if (!ended) {
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(STOP_MS)]);
      if (!ended) child.kill("SIGKILL");
      await exited;
    }
    process.exit(1);
  }
  say(`Kiroshi ${targetVersion} is selected.`);
  try {
    write("outcome", { attemptId, targetVersion, result: "succeeded", runningVersion: targetVersion, ...(!answers && { unverified: true }) });
    remove("trial");
  } catch (error) {
    say(`The outcome was not recorded; the next start does it: ${error.message}`);
  }
  if (answers) await ask({ type: "trial_committed", attemptId }).catch(() => say("The Agent did not hear that its release was kept. It reports it when it connects again."));
  await exited;
  process.exit(ended.code);
}

if (command === "claim") claim();
else if (command === "trial") await trial();
else if (command === "ask") {
  try {
    process.stdout.write(`${JSON.stringify(await ask(JSON.parse(given[0])))}\n`);
  } catch {
    process.exit(1);
  }
} else fail(`Unknown command ${command}.`);
