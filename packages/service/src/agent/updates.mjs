// How an Agent from the Dev Container Feature is updated. The Feature's own programs stage a release
// beside the running one and supervise its first start. This is the part only the running Agent can do:
// say whether work runs on it, stop when none does, and report to the Controller.
import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";

import { isAgentValue } from "@wyrd-company/kiroshi-service-contract";

import { logFailure } from "../extensions/store.mjs";
import { packageInfo } from "../version.mjs";

const FEATURE_ENV = "/usr/local/lib/kiroshi/config.env";
const UPDATER = "/usr/local/bin/kiroshi-update";
const IDLE_WAIT_MS = 120_000;
const IDLE_CHECK_MS = 2_000;
const MAX_REASON = 500;

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/**
 * The Dev Container Feature's installation that this process runs from, or null when it runs from no
 * other, so that nothing outside can restart it on another release. `role` is the one in effect.
 */
export function readInstallation({ role, env = process.env, featureEnv = FEATURE_ENV, updater = UPDATER, packageRoot = packageInfo().packageRoot }) {
  if (role !== "agent" || env.KIROSHI_FEATURE_SERVICE !== "1") return null;
  try {
    const settings = new Map(readFileSync(featureEnv, "utf8").split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    const capabilities = (settings.get("KIROSHI_UPDATER_CAPABILITIES") ?? "").split(",");
    const root = settings.get("KIROSHI_INSTALL_ROOT");
    if (!["handoff-v1", "remote-update-v1"].every((name) => capabilities.includes(name))) return null;
    if (settings.get("KIROSHI_INSTALL_ROLE") !== "agent" || !root) return null;
    accessSync(updater, constants.X_OK);
    accessSync(root, constants.W_OK);
    if (!realpathSync(packageRoot).startsWith(realpathSync(join(root, "versions")) + sep)) return null;
    return { root, updater };
  } catch {
    return null;
  }
}

/**
 * - `installation` comes from `readInstallation`.
 * - `busy` says in a sentence what runs on this Agent now, or answers null. It runs in the turn of the
 *   event loop that also closes admission, so no call can start in between.
 * - `closeAdmission` makes the Agent take no more work, and `restart` stops the process.
 * - `send` sends a status to the Controller, when one is connected.
 * - `trialAttemptId` is the attempt whose trial start this process is.
 */
export function createAgentUpdates({ installation, version, busy, closeAdmission, restart, send, trialAttemptId = null, idleWaitMs = IDLE_WAIT_MS, idleCheckMs = IDLE_CHECK_MS, log = () => {} }) {
  const file = (name) => join(installation.root, `${name}.json`);
  /** The attempt that the Controller asked for and that is still before its restart. */
  let active = null;
  /** The last status of the last attempt, which answers the same request again. */
  let last = null;
  let handedOver = false;
  let committed = false;

  const report = (attemptId, phase, more = {}) => {
    last = { type: "agent_update_status", attemptId, phase, ...more };
    send(last);
  };
  const brief = (text) => (text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text);

  function end(attempt) {
    if (active !== attempt) return false;
    active = null;
    clearTimeout(attempt.expiry);
    clearTimeout(attempt.recheck);
    // The updater and npm below it are a process group of their own.
    if (attempt.child?.exitCode === null && attempt.child.signalCode === null) {
      try {
        process.kill(-attempt.child.pid, "SIGTERM");
      } catch {}
    }
    if (!handedOver && readJson(file("staged"))?.attemptId === attempt.attemptId) rmSync(file("staged"), { force: true });
    return true;
  }
  const finish = (attempt, phase, reason) => {
    if (!end(attempt)) return;
    log("agent-update-ended", { attemptId: attempt.attemptId, phase, reason });
    report(attempt.attemptId, phase, reason ? { reason: brief(reason) } : {});
  };

  /** Hands over to the staged release, in one turn of the event loop. Answers why not, or null. */
  function handOver(attemptId) {
    const staged = readJson(file("staged"));
    if (staged?.attemptId !== attemptId) return "No release is staged for this attempt.";
    // The next start tries what this names, whatever becomes of this process.
    renameSync(file("staged"), file("pending"));
    handedOver = true;
    closeAdmission();
    log("agent-update-restarting", { attemptId, targetVersion: staged.targetVersion });
    return null;
  }

  function whenIdle(attempt) {
    if (active !== attempt) return;
    const work = busy();
    if (work !== null) {
      if (attempt.waitUntil === null) {
        attempt.waitUntil = Date.now() + idleWaitMs;
        report(attempt.attemptId, "waiting_idle");
      }
      if (Date.now() >= attempt.waitUntil) return finish(attempt, "deferred", "busy");
      attempt.recheck = setTimeout(() => whenIdle(attempt), idleCheckMs);
      return;
    }
    if (Date.now() >= attempt.deadlineAt) return finish(attempt, "cancelled", "deadline");
    let refusal;
    try {
      refusal = handOver(attempt.attemptId);
    } catch (error) {
      refusal = `The release could not be queued: ${error.message}`;
    }
    if (refusal !== null) return finish(attempt, "failed", refusal);
    end(attempt);
    report(attempt.attemptId, "restarting");
    restart();
  }

  return {
    support: installation ? "devcontainer-feature" : "none",

    /** The Controller asks for a release. */
    request({ attemptId, targetVersion, deadlineAt }) {
      if (last?.attemptId === attemptId) return send(last);
      if (!installation) return send({ type: "agent_update_status", attemptId, phase: "failed", reason: "This Agent cannot be updated from the Controller." });
      if (active || handedOver) {
        // An update that somebody began on the server itself is no attempt that the Controller knows.
        return send({ type: "agent_update_status", attemptId, phase: "failed", reason: "update_in_progress", ...(active && { activeAttemptId: active.attemptId }) });
      }
      const attempt = { attemptId, deadlineAt: Date.parse(deadlineAt), waitUntil: null };
      active = attempt;
      attempt.expiry = setTimeout(() => finish(attempt, "cancelled", "deadline"), Math.max(0, attempt.deadlineAt - Date.now()));
      log("agent-update-requested", { attemptId, targetVersion });
      report(attemptId, "staging");
      let problem = "";
      attempt.child = spawn(installation.updater, ["--attempt-id", attemptId, "--stage-only", targetVersion], { stdio: ["ignore", "ignore", "pipe"], detached: true });
      attempt.child.on("error", (error) => finish(attempt, "failed", `The update command did not start: ${error.message}`));
      createInterface({ input: attempt.child.stderr }).on("line", (line) => {
        const said = /^\[kiroshi-update\] ERROR: (.+)$/u.exec(line)?.[1];
        if (said) problem = said;
      });
      attempt.child.on("close", (code) => {
        if (code === 0) whenIdle(attempt);
        else finish(attempt, "failed", problem || `The update command ended with code ${code}.`);
      });
    },

    /** The Controller gives an attempt up. It is too late once the Agent restarts. */
    cancel(attemptId) {
      if (active?.attemptId === attemptId) finish(active, "cancelled");
    },

    /** Without the Controller nobody knows of an attempt any more, so it never restarts this Agent later. */
    disconnected() {
      if (!active) return;
      log("agent-update-ended", { attemptId: active.attemptId, phase: "cancelled", reason: "disconnected" });
      last = { type: "agent_update_status", attemptId: active.attemptId, phase: "cancelled", reason: "disconnected" };
      end(active);
    },

    /** How the last attempt ended, for the Agent's report. A trial that is not over has no outcome yet. */
    lastOutcome() {
      const outcome = installation && readJson(file("outcome"));
      if (!outcome) return undefined;
      const { attemptId, targetVersion, result, reason, runningVersion } = outcome;
      const wire = { attemptId, targetVersion, result, ...(reason && { reason: brief(reason) }), runningVersion };
      return isAgentValue("AgentUpdateOutcome", wire) ? wire : undefined;
    },

    /** Tells the Controller that this release stays, as soon as the launcher kept it and a Controller is there to hear it. */
    reconciled() {
      if (committed) send({ type: "agent_update_status", attemptId: trialAttemptId, phase: "succeeded", runningVersion: version });
    },

    /**
     * Opens the socket in the installation that the launcher and `kiroshi-update` ask. That it opens says
     * that this process has started. `status` adds what the Agent knows of its connection.
     */
    async listen({ status, onKept = () => {} }) {
      const path = join(installation.root, "agent.sock");
      const answers = {
        status: () => ({ version, pid: process.pid, ...(trialAttemptId && { attemptId: trialAttemptId }), ...status() }),
        handoff({ attemptId }) {
          if (active || handedOver) return { accepted: false, reason: "Another update is under way." };
          const work = busy();
          if (work !== null) return { accepted: false, reason: work };
          const refusal = handOver(attemptId);
          if (refusal !== null) return { accepted: false, reason: refusal };
          setImmediate(restart);
          return { accepted: true };
        },
        trial_committed: ({ attemptId }) => {
          if (attemptId !== trialAttemptId) return { accepted: false };
          committed = true;
          onKept();
          this.reconciled();
          return { accepted: true };
        },
      };
      const server = createServer((client) => {
        client.on("error", () => client.destroy());
        client.setTimeout(5_000, () => client.destroy());
        createInterface({ input: client }).on("error", () => {}).once("line", (line) => {
          let answer;
          try {
            const question = JSON.parse(line);
            answer = Object.hasOwn(answers, question?.type) ? answers[question.type](question) : { error: "unknown_question" };
          } catch (error) {
            logFailure(log, "agent-local-question-failed", error);
            answer = { error: "failed", accepted: false, reason: "The Agent could not answer." };
          }
          client.end(`${JSON.stringify(answer)}\n`);
        });
      });
      // A process that was killed leaves its socket behind. s6 never runs two.
      rmSync(path, { force: true });
      const mask = process.umask(0o177);
      try {
        await new Promise((done, reject) => {
          server.once("error", reject);
          server.listen(path, done);
          // The socket exists once `listen` returns. Only the service user may open it.
          process.umask(mask);
        });
      } finally {
        process.umask(mask);
      }
      return server;
    },

    close() {
      if (active) end(active);
    },
  };
}
