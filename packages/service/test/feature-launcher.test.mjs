// The Dev Container Feature's launcher with stand-in releases: a new release stays once it has started,
// and the one before runs again otherwise, whatever goes wrong and without a network. The test takes
// the part of s6, which starts `kiroshi-service` again each time it exits.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { waitFor } from "./support/policy-helpers.mjs";

const FEATURE = fileURLToPath(new URL("../../../packaging/devcontainer-feature/src/kiroshi/", import.meta.url));
const ATTEMPT = "attempt-1";

/** What a stand-in release does when it runs. Every one writes its version and PID to `ran`. */
const RUNS = {
  works: "answer();",
  exits: "process.exit(3);",
  "only runs": "setInterval(() => {}, 1000);",
  "never answers": "setInterval(() => {}, 1000); process.on('SIGTERM', () => {});",
  "stops soon": "answer(); setTimeout(() => process.exit(4), 1500);",
  "answers as another": "answer({ version: '9.9.9' });",
};

function installation(t) {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-launcher-"));
  const root = join(dir, "opt");
  mkdirSync(root);
  cpSync(join(FEATURE, "launcher.mjs"), join(dir, "launcher.mjs"));
  writeFileSync(join(dir, "config.env"), [`KIROSHI_INSTALL_ROOT=${root}`, "KIROSHI_INSTALL_ROLE=agent", "KIROSHI_FEATURE_ROLE=agent", "KIROSHI_FEATURE_CONFIG_FILE=", ""].join("\n"));
  const ran = join(dir, "ran");
  writeFileSync(ran, "");
  const release = (version, run, { handoff = true } = {}) => {
    const home = join(root, "versions", version);
    const manifest = join(home, "lib/node_modules/@wyrd-company/kiroshi");
    mkdirSync(join(home, "bin"), { recursive: true });
    mkdirSync(manifest, { recursive: true });
    writeFileSync(join(manifest, "package.json"), JSON.stringify({ version, ...(handoff && { kiroshiUpdate: { handoff: 1 } }) }));
    symlinkSync(process.execPath, join(home, "node"));
    writeFileSync(join(home, "bin", "kiroshi"), `
const { appendFileSync, rmSync } = require("node:fs");
if (process.argv[2] === "config") { console.log(JSON.stringify({ config: { role: "agent" } })); process.exit(0); }
appendFileSync(${JSON.stringify(ran)}, ${JSON.stringify(version)} + " " + process.pid + "\\n");
const answer = (more) => {
  const path = ${JSON.stringify(join(root, "agent.sock"))};
  rmSync(path, { force: true });
  require("node:net").createServer((client) => client.on("error", () => {}).on("data", (line) => {
    if (JSON.parse(line).type === "trial_committed") appendFileSync(${JSON.stringify(ran)}, "kept " + JSON.parse(line).attemptId + "\\n");
    client.end(JSON.stringify({ version: ${JSON.stringify(version)}, pid: process.pid, attemptId: process.env.KIROSHI_UPDATE_ATTEMPT, ...more }));
  })).listen(path);
};
${RUNS[run]}
`);
  };
  release("1.0.0", "works");
  symlinkSync("versions/1.0.0", join(root, "current"));

  let service = null;
  let wanted = true;
  let output = "";
  const start = () => {
    service = spawn("bash", [join(FEATURE, "kiroshi-service")], { env: { PATH: process.env.PATH, KIROSHI_FEATURE_ENV: join(dir, "config.env") }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [service.stdout, service.stderr]) stream.on("data", (chunk) => (output += chunk));
    service.on("exit", () => wanted && setTimeout(start, 50));
  };
  const stop = (signal = "SIGTERM") => {
    wanted = false;
    const ended = new Promise((done) => service.once("exit", done));
    service.kill(signal);
    return ended;
  };
  t.after(async () => {
    if (wanted && service) await stop();
    for (const line of runs()) {
      try {
        process.kill(Number(line.split(" ")[1]), "SIGKILL");
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const runs = () => readFileSync(ran, "utf8").split("\n").filter((line) => /^\d/u.test(line));
  const record = (name) => (existsSync(join(root, `${name}.json`)) ? JSON.parse(readFileSync(join(root, `${name}.json`), "utf8")) : null);
  return {
    root, release, runs, record, stop,
    start() {
      wanted = true;
      start();
    },
    queue: (targetVersion, originVersion = "1.0.0") => writeFileSync(join(root, "pending.json"), JSON.stringify({ attemptId: ATTEMPT, targetVersion, originVersion })),
    versions: () => runs().map((line) => line.split(" ")[0]),
    selected: () => readlinkSync(join(root, "current")).slice("versions/".length),
    told: () => readFileSync(ran, "utf8").includes(`kept ${ATTEMPT}`),
    output: () => output,
    outcome: () => waitFor(() => record("outcome"), { label: "the outcome", timeoutMs: 50_000 }),
  };
}

describe("the Feature's launcher", { concurrency: true }, () => {
  test("keeps a release that starts and stays, and tells it so", async (t) => {
    const it = installation(t);
    it.release("2.0.0", "works");
    it.queue("2.0.0");
    it.start();
    assert.deepEqual(await it.outcome(), { attemptId: ATTEMPT, targetVersion: "2.0.0", result: "succeeded", runningVersion: "2.0.0" });
    await waitFor(it.told, { label: "the release hears that it stays" });
    assert.equal(it.selected(), "2.0.0");
    assert.equal(readlinkSync(join(it.root, "known-good")), "versions/1.0.0");
    assert.deepEqual(it.versions(), ["2.0.0"], "keeping it starts nothing again");
    assert.deepEqual([it.record("trial"), it.record("pending")], [null, null]);
    await it.stop();
    assert.throws(() => process.kill(Number(it.runs()[0].split(" ")[1]), 0), "the release stops with the service");
  });

  for (const [run, reason] of [["exits", /exited with code 3 while it started/u], ["stops soon", /exited with code 4 while it started/u], ["answers as another", /Another process answers/u], ["never answers", /was not ready after 30 seconds/u]]) {
    test(`goes back from a release that ${run}`, async (t) => {
      const it = installation(t);
      it.release("2.0.0", run);
      it.queue("2.0.0");
      it.start();
      const outcome = await it.outcome();
      assert.deepEqual([outcome.result, outcome.runningVersion, outcome.attemptId], ["rolled_back", "1.0.0", ATTEMPT]);
      assert.match(outcome.reason, reason);
      assert.equal(it.selected(), "1.0.0");
      await waitFor(() => it.versions().length === 2, { label: "the release before" });
      assert.deepEqual(it.versions(), ["2.0.0", "1.0.0"], "the release is tried once");
      assert.equal(it.record("trial"), null);
      assert.throws(() => process.kill(Number(it.runs()[0].split(" ")[1]), 0), "nothing of the release that failed stays");
    });
  }

  test("goes back after the whole launcher was killed during the trial", async (t) => {
    const it = installation(t);
    it.release("2.0.0", "works");
    it.queue("2.0.0");
    it.start();
    await waitFor(() => it.runs().length === 1, { label: "the trial" });
    const pid = Number(it.runs()[0].split(" ")[1]);
    await it.stop("SIGKILL");
    process.kill(pid, "SIGKILL");
    assert.equal(it.record("trial").targetVersion, "2.0.0");
    it.start();
    assert.equal((await it.outcome()).result, "rolled_back");
    await waitFor(() => it.versions().at(-1) === "1.0.0", { label: "the release before" });
  });

  test("keeps a release that was selected just before the launcher was killed", async (t) => {
    const it = installation(t);
    it.release("2.0.0", "works");
    rmSync(join(it.root, "current"));
    symlinkSync("versions/2.0.0", join(it.root, "current"));
    writeFileSync(join(it.root, "trial.json"), JSON.stringify({ attemptId: ATTEMPT, targetVersion: "2.0.0", originVersion: "1.0.0" }));
    it.start();
    assert.equal((await it.outcome()).result, "succeeded");
    await waitFor(() => it.versions().at(-1) === "2.0.0", { label: "the release" });
  });

  test("counts a service that is stopped during the trial as not started, and stays stopped", async (t) => {
    const it = installation(t);
    it.release("2.0.0", "works");
    it.queue("2.0.0");
    it.start();
    await waitFor(() => it.runs().length === 1, { label: "the trial" });
    await it.stop();
    assert.match(it.record("trial").reason, /was stopped/u);
    assert.equal(it.selected(), "1.0.0");
    it.start();
    assert.equal((await it.outcome()).result, "rolled_back");
  });

  test("does not try a release that was queued for another one, or is gone", async (t) => {
    const it = installation(t);
    it.release("2.0.0", "works");
    it.queue("2.0.0", "0.9.0");
    it.start();
    const outcome = await it.outcome();
    assert.deepEqual([outcome.result, outcome.runningVersion], ["failed", "1.0.0"]);
    await waitFor(() => it.versions().includes("1.0.0"), { label: "the selected release" });
    await it.stop();
    it.queue("3.0.0");
    it.start();
    await waitFor(() => it.record("outcome").targetVersion === "3.0.0", { label: "the second outcome" });
    assert.match(it.record("outcome").reason, /not installed any more/u);
    assert.deepEqual(it.versions().includes("2.0.0"), false);
  });

  test("watches a release from before the local socket for staying alive only", async (t) => {
    const it = installation(t);
    it.release("0.7.0", "only runs", { handoff: false });
    it.queue("0.7.0");
    it.start();
    assert.equal((await it.outcome()).unverified, true);
    assert.equal(it.selected(), "0.7.0");
  });
});
