#!/usr/bin/env node
// Reproducible verification of Kiroshi's disposable worker runtime boundary, limits, cancellation,
// journal crash recovery (on both Controller and Agent roles), real Rust Wasm interoperability,
// external-effect reporting, and responsiveness of unrelated callers and unmodified Desktop stock UI.
//
// Usage:
//   node scripts/worker-check/verify.mjs --out <new evidence dir>
//     [--kiroshi <verified Kiroshi build dir> --image <signed-check Desktop image> [--cdp-port 19741] [--prefix <name>]]
//
// When `--kiroshi` and `--image` are passed, take `flock -x /workspace/t3code/kiroshi` around the
// invocation so Desktop trials never collide with sibling runs on the same host.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { isApiValue } from "../../packages/service-contract/src/index.ts";
import { createWorkerHost, isProcessRunning } from "../../packages/service/src/runtime/index.mjs";
import { buildEchoResultWasm, buildInfiniteLoopWasm } from "../../packages/service/test/support/wasm-builder.mjs";
import { Desktop } from "../signed-check/desktop.mjs";
import { writeProject, writeReplayMath } from "../signed-check/fixtures.mjs";
import { Environment, run, sleep, waitFor } from "../signed-check/lib.mjs";
import { buildWork, checkWork, terminalTakesInput } from "../signed-check/work.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const CRASH_DRIVER = resolve(root, "packages/service/test/support/crash-owner-driver.mjs");

const { values: options } = parseArgs({
  options: {
    out: { type: "string" },
    input: { type: "string", default: "release-inputs/v0.1.16.json" },
    kiroshi: { type: "string" },
    image: { type: "string" },
    prefix: { type: "string", default: "kiroshi-worker15" },
    "cdp-port": { type: "string", default: "19741" },
  },
});

if (!options.out) {
  process.stderr.write("Usage: verify.mjs --out <evidence dir> [--kiroshi <build dir> --image <desktop image>]\n");
  process.exit(2);
}

const out = resolve(options.out);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "kiroshi-worker-verify-"));

const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const BUILD_INPUTS = [
  "derivation",
  "packages/frontend-extensions",
  "release-inputs",
  "scripts/kiroshi-build.mjs",
  "scripts/change-set.mjs",
  "scripts/stock-reference.mjs",
  "scripts/release-input.mjs",
  "scripts/upstream-build.mjs",
  "scripts/identity.mjs",
  "scripts/retention.mjs",
  "scripts/branding.mjs",
  "scripts/compare-output.mjs",
  "packages/service/src/protocol.mjs",
];

let rustcVersion = null;
try {
  rustcVersion = execFileSync("rustc", ["--version"], { encoding: "utf8" }).trim();
} catch {}

const results = {
  status: "failed",
  startedAt: new Date().toISOString(),
  provenance: {
    revision: git("rev-parse", "HEAD"),
    clean: git("status", "--porcelain") === "",
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    rustc: rustcVersion,
    desktopRequested: Boolean(options.kiroshi && options.image),
  },
  checks: [],
};

const save = () => writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);

function check(area, name, pass, observed, screenshot = null) {
  results.checks.push({ area, name, pass: Boolean(pass), observed, ...(screenshot ? { screenshot } : {}) });
  process.stdout.write(`${pass ? "PASS" : "FAIL"} [${area}] ${name}${pass ? "" : ` — ${JSON.stringify(observed).slice(0, 400)}`}\n`);
  save();
}

const ANY_OP = {
  name: "example.verify/v1/work",
  pluginId: "example.verify",
  version: "1.0.0",
  input: { type: "object" },
  result: {},
  access: ["state.read", "connection.call:test"],
  thread: "none",
};

function runOwnerUntilEvent(config, predicate, timeoutMs = 6000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CRASH_DRIVER, JSON.stringify(config)], { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    let stderr = "";
    const events = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out waiting for ${config.role} owner event: ${stderr}`));
    }, timeoutMs);
    child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
    child.stdout.on("data", (c) => {
      buf += c.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        events.push(parsed);
        if (predicate(parsed)) {
          clearTimeout(timer);
          resolvePromise({ child, event: parsed, events });
          return;
        }
      }
    });
    child.once("exit", (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`Owner exited early (${code}/${sig}): ${stderr}`));
    });
  });
}

async function waitForExit(pid, startTime, timeoutMs = 1500) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (!isProcessRunning(pid, startTime)) return true;
    await sleep(15);
  }
  return !isProcessRunning(pid, startTime);
}

async function verifyRustWasmInterop() {
  if (!rustcVersion) {
    check("rust-wasm", "rustc wasm32-unknown-unknown fixture compiled and verified", false, { reason: "rustc not installed" });
    return;
  }
  const rustDir = join(work, "rust-wasm");
  mkdirSync(rustDir, { recursive: true });
  const srcPath = join(rustDir, "fixture.rs");
  writeFileSync(
    srcPath,
    `static mut BUFFER: [u8; 4096] = [0; 4096];
static mut REPLY: [u32; 3] = [0; 3];

#[no_mangle]
pub extern "C" fn alloc(size: u32) -> *mut u8 {
    if size > 4096 { core::arch::wasm32::unreachable() }
    (&raw mut BUFFER).cast()
}

fn reply(tag: u32, offset: u32, length: u32) -> *const u32 {
    unsafe { REPLY = [tag, offset, length] }
    (&raw const REPLY).cast()
}

#[no_mangle]
pub extern "C" fn invoke(offset: u32, length: u32) -> *const u32 {
    reply(1, offset, length)
}

#[no_mangle]
pub extern "C" fn resume(offset: u32, length: u32) -> *const u32 {
    reply(0, offset, length)
}
`,
  );

  const okWasm = join(rustDir, "fixture-2m.wasm");
  const noMaxWasm = join(rustDir, "fixture-nomax.wasm");
  const overMaxWasm = join(rustDir, "fixture-128m.wasm");

  execFileSync("rustc", ["--edition=2021", "--target", "wasm32-unknown-unknown", "--crate-type=cdylib", "-O", "-C", "link-arg=--max-memory=2097152", srcPath, "-o", okWasm]);
  execFileSync("rustc", ["--edition=2021", "--target", "wasm32-unknown-unknown", "--crate-type=cdylib", "-O", srcPath, "-o", noMaxWasm]);
  execFileSync("rustc", ["--edition=2021", "--target", "wasm32-unknown-unknown", "--crate-type=cdylib", "-O", "-C", "link-arg=--max-memory=134217728", srcPath, "-o", overMaxWasm]);

  const jsParity = join(rustDir, "parity.mjs");
  writeFileSync(
    jsParity,
    `export function invoke(msg) { return [1, { operation: "state.read", input: msg.input }]; }
     export function resume(outcome) { return [0, outcome]; }`,
  );
  // Note: the Rust spike fixture echoes its invoke input `{ operation, input }` as tag 1, so we call with a valid HostOperationName.
  const hostOp = {
    ...ANY_OP,
    name: "example.verify/v1/echo",
  };
  const wasmWrap = join(rustDir, "fixture-hostop.rs");
  writeFileSync(
    wasmWrap,
    `static mut BUFFER: [u8; 4096] = [0; 4096];
static mut REPLY: [u32; 3] = [0; 3];
const REQ: &[u8] = r#"{"operation":"state.read","input":{"text":"café"}}"#.as_bytes();

#[no_mangle]
pub extern "C" fn alloc(size: u32) -> *mut u8 {
    if size > 4096 { core::arch::wasm32::unreachable() }
    (&raw mut BUFFER).cast()
}

fn reply(tag: u32, offset: u32, length: u32) -> *const u32 {
    unsafe { REPLY = [tag, offset, length] }
    (&raw const REPLY).cast()
}

#[no_mangle]
pub extern "C" fn invoke(_offset: u32, _length: u32) -> *const u32 {
    reply(1, REQ.as_ptr() as u32, REQ.len() as u32)
}

#[no_mangle]
pub extern "C" fn resume(offset: u32, length: u32) -> *const u32 {
    reply(0, offset, length)
}
`,
  );
  const okHostWasm = join(rustDir, "fixture-hostop.wasm");
  execFileSync("rustc", ["--edition=2021", "--target", "wasm32-unknown-unknown", "--crate-type=cdylib", "-O", "-C", "link-arg=--max-memory=2097152", wasmWrap, "-o", okHostWasm]);

  const host = createWorkerHost({ role: "controller", storeDir: join(rustDir, "controller"), limits: { maxMemoryBytes: 64 * 1024 * 1024 } });
  try {
    await host.recover();
    const vOk = await host.validateBackend({ pluginId: "example.verify", backend: { runtime: "wasm", backendContract: "1.0", module: "fixture-2m.wasm" }, packageDir: rustDir });
    const vNoMax = await host.validateBackend({ pluginId: "example.verify", backend: { runtime: "wasm", backendContract: "1.0", module: "fixture-nomax.wasm" }, packageDir: rustDir });
    const vOver = await host.validateBackend({ pluginId: "example.verify", backend: { runtime: "wasm", backendContract: "1.0", module: "fixture-128m.wasm" }, packageDir: rustDir });

    check(
      "rust-wasm",
      "Rust wasm32-unknown-unknown validation accepts 2 MiB max-memory and rejects missing or over-limit max-memory",
      vOk.ok === true && vOk.details.maximumBytes === 2 * 1024 * 1024 && vNoMax.ok === false && vOver.ok === false,
      { ok: vOk, noMax: vNoMax.error, overMax: vOver.error },
    );

    const jsRes = await host.invoke({
      userId: "ana",
      pluginId: "example.verify",
      runtime: "javascript",
      modulePath: jsParity,
      operation: hostOp,
      input: { text: "café" },
      hostOperation: async ({ operation, input }) => ({ result: { op: operation, echoed: input.text } }),
    });
    const wasmRes = await host.invoke({
      userId: "ana",
      pluginId: "example.verify",
      runtime: "wasm",
      modulePath: okHostWasm,
      operation: hostOp,
      input: { text: "café" },
      hostOperation: async ({ operation, input }) => ({ result: { op: operation, echoed: input.text } }),
    });
    check(
      "rust-wasm",
      "Rust-compiled Wasm backend and JavaScript backend produce identical results for Unicode host-operation calls",
      jsRes.outcome === "result" && wasmRes.outcome === "result" && JSON.stringify(jsRes.result.result) === JSON.stringify(wasmRes.result.result),
      { js: jsRes.result?.result, wasm: wasmRes.result?.result },
    );
  } finally {
    await host.close();
  }
}

async function verifyCrashPointsBothRoles() {
  for (const role of ["controller", "agent"]) {
    const dir = join(work, `crash-${role}`);
    mkdirSync(dir, { recursive: true });
    const storeDir = join(dir, role);
    const marker = join(dir, "loaded.marker");
    const mod = join(dir, "plugin.mjs");
    writeFileSync(
      mod,
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(marker)}, "loaded");
       export function invoke() { return [0, {}]; }
       export function resume() { return [0, {}]; }`,
    );

    // Between starting and running -> not_loaded / not_started
    const startingRun = await runOwnerUntilEvent(
      { role, storeDir, invocationId: `inv-${role}-starting`, runtime: "javascript", modulePath: mod, holdAtPhase: "after_commit_starting" },
      (e) => e.event === "holding" && e.phase === "after_commit_starting",
    );
    const sEntry = startingRun.event.info.entry;
    process.kill(startingRun.child.pid, "SIGKILL");
    await new Promise((r) => startingRun.child.once("exit", r));
    const sDead = await waitForExit(sEntry.pid, sEntry.startTime, 1000);
    const sHost = createWorkerHost({ role, storeDir });
    const sRec = await sHost.recover({ applyController: false });
    const sOk =
      sDead &&
      !existsSync(marker) &&
      sRec.reports.length === 1 &&
      sRec.reports[0].outcome === "not_loaded" &&
      sRec.reports[0].progress === "not_started" &&
      isApiValue("JournalReport", sRec.reports[0]);
    check(`crash-${role}`, `${role} SIGKILL between starting and running reports not_loaded/not_started with zero code loaded`, sOk, { workerExited: sDead, markerExists: existsSync(marker), report: sRec.reports[0] });
    sHost.acknowledgeJournalReports(sRec.reports.map((r) => r.entryId));
    await sHost.close();

    // After running and before module delivery -> unknown across an actual second owner process SIGKILL before acknowledgement
    const runningRun = await runOwnerUntilEvent(
      { role, storeDir, invocationId: `inv-${role}-running`, runtime: "javascript", modulePath: mod, holdAtPhase: "after_commit_running" },
      (e) => e.event === "holding" && e.phase === "after_commit_running",
    );
    const owner1Pid = runningRun.child.pid;
    const rEntry = runningRun.event.info.entry;
    process.kill(owner1Pid, "SIGKILL");
    const exit1 = await new Promise((r) => runningRun.child.once("exit", (code, signal) => r({ code, signal })));
    const rDead = await waitForExit(rEntry.pid, rEntry.startTime, 1000);

    // Second real owner OS process recovers and holds before acknowledgement, then receives real OS SIGKILL.
    const secondOwner = await runOwnerUntilEvent(
      { role, storeDir, mode: "recover_only", holdBeforeAck: true },
      (e) => e.event === "holding_before_ack",
    );
    const owner2Pid = secondOwner.child.pid;
    const firstReports = secondOwner.event.reports;
    process.kill(owner2Pid, "SIGKILL");
    const exit2 = await new Promise((r) => secondOwner.child.once("exit", (code, signal) => r({ code, signal })));

    // Third real owner OS process recovers after the second owner was SIGKILLed and acknowledges.
    const thirdOwner = await runOwnerUntilEvent(
      { role, storeDir, mode: "recover_only", holdBeforeAck: false, acknowledgeAll: true },
      (e) => e.event === "done",
    );
    await new Promise((r) => thirdOwner.child.once("exit", r));
    const owner3Pid = thirdOwner.event.ownerPid;
    const secondReports = thirdOwner.events.find((e) => e.event === "recovered")?.reports ?? [];
    const ackEvent = thirdOwner.events.find((e) => e.event === "acknowledged");

    const rOk =
      exit1.signal === "SIGKILL" &&
      exit2.signal === "SIGKILL" &&
      owner1Pid !== owner2Pid &&
      owner2Pid !== owner3Pid &&
      owner1Pid !== owner3Pid &&
      rDead &&
      !existsSync(marker) &&
      firstReports.length === 1 &&
      firstReports[0].progress === "unknown" &&
      secondReports.length === 1 &&
      secondReports[0].outcome === "ended_before_restart" &&
      secondReports[0].progress === "unknown" &&
      Array.isArray(ackEvent?.pending) &&
      ackEvent.pending.length === 0;
    check(
      `crash-${role}`,
      `${role} SIGKILL after running commit before module delivery and real second-owner SIGKILL before acknowledgement preserve progress unknown`,
      rOk,
      {
        ownerPids: [owner1Pid, owner2Pid, owner3Pid],
        ownerSignals: [exit1.signal, exit2.signal],
        workerExited: rDead,
        markerExists: existsSync(marker),
        firstReport: firstReports[0],
        secondReport: secondReports[0],
      },
    );

    // Active Wasm busy-loop SIGKILL -> watchdog kills within 1s
    const wasmLoop = join(dir, "loop.wasm");
    writeFileSync(wasmLoop, buildInfiniteLoopWasm());
    let wEntry = null;
    const loopRun = await runOwnerUntilEvent(
      { role, storeDir, invocationId: `inv-${role}-loop`, runtime: "wasm", modulePath: wasmLoop },
      (e) => {
        if (e.event === "phase" && e.phase === "after_commit_running") wEntry = e.info.entry;
        return e.event === "phase" && e.phase === "after_send_module";
      },
    );
    await sleep(100);
    const t0 = performance.now();
    process.kill(loopRun.child.pid, "SIGKILL");
    await new Promise((r) => loopRun.child.once("exit", r));
    const wDead = await waitForExit(wEntry.pid, wEntry.startTime, 1000);
    const killMs = Math.round(performance.now() - t0);
    const wHost = createWorkerHost({ role, storeDir });
    const wRec = await wHost.recover({ applyController: false });
    check(
      `crash-${role}`,
      `${role} SIGKILL during active Wasm infinite loop kills worker via watchdog within 1s and recovers progress unknown`,
      wDead && killMs < 1000 && wRec.reports.length === 1 && wRec.reports[0].progress === "unknown",
      { workerExited: wDead, killMs, report: wRec.reports[0] },
    );
    wHost.acknowledgeJournalReports(wRec.reports.map((r) => r.entryId));
    await wHost.close();
  }
}

async function verifyEffectsAndCallers() {
  const dir = join(work, "effects");
  mkdirSync(dir, { recursive: true });
  const committed = [];
  let slowAborted = false;
  let slowReached;
  const slowReachedP = new Promise((r) => (slowReached = r));
  const extServer = createServer((req, res) => {
    if (req.url === "/write") {
      committed.push("effect-1-acked");
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/slow") {
      committed.push("effect-2-unacked");
      slowReached();
      req.on("close", () => {
        if (!res.writableEnded) slowAborted = true;
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => extServer.listen(0, "127.0.0.1", r));
  const extUrl = `http://127.0.0.1:${extServer.address().port}`;

  const twoStep = join(dir, "two-step.mjs");
  writeFileSync(
    twoStep,
    `let step = 0;
     export function invoke() { step = 1; return [1, { operation: "connection.call", input: { path: "/write" } }]; }
     export function resume() {
       if (step === 1) { step = 2; return [1, { operation: "connection.call", input: { path: "/slow" } }]; }
       return [0, { unreachable: true }];
     }`,
  );
  const jsLoop = join(dir, "loop.mjs");
  writeFileSync(jsLoop, "export function invoke() { for (;;) {} } export function resume() { return [0, {}]; }\n");
  const wasmLoop = join(dir, "loop.wasm");
  writeFileSync(wasmLoop, buildInfiniteLoopWasm());
  const jsFast = join(dir, "fast.mjs");
  writeFileSync(jsFast, "export function invoke(m) { return [0, { echoed: m.input.id }]; } export function resume() { return [0, {}]; }\n");
  const wasmFast = join(dir, "fast.wasm");
  writeFileSync(wasmFast, buildEchoResultWasm());

  const controllerHost = createWorkerHost({ role: "controller", storeDir: join(dir, "controller"), limits: { maxConcurrentPerUser: 2, maxConcurrentPerPlugin: 2, maxConcurrentTotal: 6 } });
  const agentHost = createWorkerHost({ role: "agent", storeDir: join(dir, "agent"), target: { kind: "server", environmentId: "env-b" }, limits: { maxConcurrentPerUser: 2, maxConcurrentPerPlugin: 2, maxConcurrentTotal: 6 } });

  try {
    await controllerHost.recover();
    await agentHost.recover();

    // External effects accuracy on cancel: acknowledged write stays `completed`, unacknowledged remote write reports `unconfirmed`.
    const abort = new AbortController();
    const p = controllerHost.invoke({
      userId: "ana",
      pluginId: "example.effects",
      runtime: "javascript",
      modulePath: twoStep,
      operation: ANY_OP,
      input: {},
      signal: abort.signal,
      hostOperation: async ({ input, signal }) => {
        const r = await fetch(`${extUrl}${input.path}`, { signal });
        return { result: await r.json() };
      },
    });
    await slowReachedP;
    abort.abort();
    const res = await p;
    await sleep(30);
    check(
      "effects",
      "cancellation ends local wait, preserves acknowledged external write as completed and reports unacknowledged remote write as unconfirmed without replay",
      res.outcome === "error" &&
        res.error.code === "cancelled" &&
        committed.length === 2 &&
        slowAborted === true &&
        res.effects[0]?.status === "completed" &&
        res.effects[1]?.status === "unconfirmed",
      { error: res.error, committed, slowAborted, effects: res.effects },
    );

    // Hostile loops vs unrelated callers on Controller and Agent.
    const stormAbort = new AbortController();
    const storm = [
      controllerHost.invoke({ userId: "hostile", pluginId: "hostile.js", runtime: "javascript", modulePath: jsLoop, operation: ANY_OP, input: {}, signal: stormAbort.signal, deadlineMs: 4000 }),
      controllerHost.invoke({ userId: "hostile", pluginId: "hostile.wasm", runtime: "wasm", modulePath: wasmLoop, operation: ANY_OP, input: {}, signal: stormAbort.signal, deadlineMs: 4000 }),
    ];
    await sleep(150);
    const t0 = performance.now();
    const [ctrlGood, agentGood] = await Promise.all([
      controllerHost.invoke({ userId: "ben", pluginId: "good.js", runtime: "javascript", modulePath: jsFast, operation: ANY_OP, input: { id: "ctrl" }, deadlineMs: 2000 }),
      agentHost.invoke({ userId: "ben", pluginId: "good.wasm", runtime: "wasm", modulePath: wasmFast, operation: ANY_OP, input: { id: "agent" }, deadlineMs: 2000 }),
    ]);
    const latencyMs = Math.round(performance.now() - t0);
    stormAbort.abort();
    await Promise.all(storm);
    check(
      "isolation",
      "unrelated callers on Controller and Agent finish promptly during hostile JS and Wasm loops with complete cleanup",
      ctrlGood.outcome === "result" &&
        agentGood.outcome === "result" &&
        latencyMs < 2000 &&
        controllerHost.stats().activeTotal === 0 &&
        agentHost.stats().activeTotal === 0 &&
        controllerHost.journal.entries().length === 0,
      { latencyMs, ctrlResult: ctrlGood.result?.result, agentResult: agentGood.result?.result, controllerStats: controllerHost.stats(), agentStats: agentHost.stats() },
    );
  } finally {
    await agentHost.close();
    await controllerHost.close();
    extServer.close();
  }
}

async function verifyLiveDesktopStockUi() {
  const kiroshi = resolve(options.kiroshi);
  const input = JSON.parse(readFileSync(resolve(root, options.input), "utf8"));
  const report = JSON.parse(readFileSync(join(kiroshi, "report.json"), "utf8"));
  const changed = BUILD_INPUTS.filter((p) => git("rev-parse", `${report.kiroshi?.revision}:${p}`) !== git("rev-parse", `HEAD:${p}`));
  const listing = run("sh", ["-c", `cd '${join(kiroshi, "source", "apps", "web", "dist")}' && sha256sum -c --quiet --strict '${join(kiroshi, "dist.sha256")}' >/dev/null && echo ok || echo mismatch`]);
  const labels = JSON.parse(run("docker", ["image", "inspect", options.image, "--format", "{{json .Config.Labels}}"]));
  results.provenance.desktop = {
    buildRevision: report.kiroshi?.revision,
    buildResult: report.result,
    unchangedInputs: changed.length === 0,
    listing,
    image: options.image,
    desktopSha256Match: labels["dev.kiroshi.desktop.sha256"] === input.desktop.assets["linux-x64"].sha256,
    serverSha256Match: labels["dev.kiroshi.server.sha256"] === input.server.assets["linux-x64"].sha256,
  };
  check(
    "desktop-setup",
    "Kiroshi build and Desktop image provenance match this revision and pinned release input",
    report.result === "passed" && changed.length === 0 && listing === "ok" && results.provenance.desktop.desktopSha256Match && results.provenance.desktop.serverSha256Match,
    results.provenance.desktop,
  );

  mkdirSync(join(out, "shots"), { recursive: true });
  const environment = new Environment({ prefix: options.prefix, evidence: out });
  const names = environment.names;
  const LOOP_ORIGIN = "http://127.0.0.1:3780";
  const nodeDir = dirname(dirname(process.execPath));
  const fixturesDir = join(work, "desktop-fixtures");
  const workerDir = join(work, "desktop-workers");
  const svcStateHost = join(work, "svc-container-state");
  mkdirSync(fixturesDir, { recursive: true });
  mkdirSync(workerDir, { recursive: true });
  mkdirSync(svcStateHost, { recursive: true });
  chmodSync(svcStateHost, 0o777);

  const mounts = (pairs) => pairs.flatMap(([from, to, mode = "ro"]) => ["-v", `${from}:${to}:${mode}`]);
  const svcContainer = `${options.prefix}-service`;
  const ctlPort = 3789;
  let desktop = null;

  try {
    writeProject(fixturesDir);
    writeReplayMath(fixturesDir, join(kiroshi, "source"));
    chmodSync(fixturesDir, 0o755);

    const driverScript = join(workerDir, "desktop-service-driver.mjs");
    writeFileSync(
      driverScript,
      `import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startService } from "/repo/packages/service/src/main.mjs";
import { createWorkerHost } from "/repo/packages/service/src/runtime/index.mjs";
import { buildEchoResultWasm, buildInfiniteLoopWasm } from "/repo/packages/service/test/support/wasm-builder.mjs";

const buildDir = process.argv[2];
const stateDir = process.argv[3];
const controlPort = Number(process.argv[4]);

const jsLoop = join(stateDir, "loop.mjs");
writeFileSync(jsLoop, "export function invoke() { for (;;) {} } export function resume() { return [0, {}]; }\\n");
const wasmLoop = join(stateDir, "loop.wasm");
writeFileSync(wasmLoop, buildInfiniteLoopWasm());
const jsFast = join(stateDir, "fast.mjs");
writeFileSync(jsFast, "export function invoke(m) { return [0, { echoed: m.input.n }]; } export function resume() { return [0, {}]; }\\n");
const wasmFast = join(stateDir, "fast.wasm");
writeFileSync(wasmFast, buildEchoResultWasm());

const ANY_OP = { name: "example.verify/v1/work", pluginId: "example.verify", version: "1.0.0", input: { type: "object" }, result: {}, access: [], thread: "none" };

const running = await startService({
  state: join(stateDir, "frontend"),
  build: buildDir,
  rollback: false,
  origin: new URL("http://127.0.0.1:3780"),
  listen: { host: "127.0.0.1", port: 3780 },
  tls: null,
  pluginBundles: null,
  staging: null,
  holdListen: false,
  signIn: null,
});

const host = createWorkerHost({
  role: "controller",
  storeDir: join(stateDir, "controller-workers"),
  limits: { maxConcurrentPerUser: 2, maxConcurrentPerPlugin: 2, maxConcurrentTotal: 6, defaultDeadlineMs: 15000 },
});
await host.recover();

let stormAbort = null;
let stormPromises = [];

const ctl = createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/storm/start") {
    stormAbort = new AbortController();
    stormPromises = [
      host.invoke({ userId: "hostile-user", pluginId: "hostile.js", runtime: "javascript", modulePath: jsLoop, operation: ANY_OP, input: {}, signal: stormAbort.signal, deadlineMs: 15000 }),
      host.invoke({ userId: "hostile-user", pluginId: "hostile.wasm", runtime: "wasm", modulePath: wasmLoop, operation: ANY_OP, input: {}, signal: stormAbort.signal, deadlineMs: 15000 }),
    ];
    await new Promise((r) => setTimeout(r, 150));
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ started: true, stats: host.stats() }));
    return;
  }
  if (req.method === "POST" && req.url === "/storm/probe") {
    const t0 = performance.now();
    const [a, b] = await Promise.all([
      host.invoke({ userId: "ben", pluginId: "good.js", runtime: "javascript", modulePath: jsFast, operation: ANY_OP, input: { n: 1 }, deadlineMs: 3000 }),
      host.invoke({ userId: "ben", pluginId: "good.wasm", runtime: "wasm", modulePath: wasmFast, operation: ANY_OP, input: { n: 2 }, deadlineMs: 3000 }),
    ]);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: a.outcome === "result" && b.outcome === "result", ms: Math.round(performance.now() - t0), stats: host.stats() }));
    return;
  }
  if (req.method === "POST" && req.url === "/storm/stop") {
    stormAbort?.abort();
    const settled = await Promise.all(stormPromises);
    stormPromises = [];
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ stopped: true, outcomes: settled.map((s) => s.error?.code), stats: host.stats(), openJournalEntries: host.journal.entries().length }));
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => ctl.listen(controlPort, "127.0.0.1", r));
console.log(JSON.stringify({ ready: true, fingerprint: running.identity.fingerprint }));
process.on("SIGTERM", async () => {
  stormAbort?.abort();
  await host.close();
  await running.stop();
  ctl.close();
  process.exit(0);
});
`,
    );

    run("docker", ["network", "create", names.network]);
    run("docker", [
      "run",
      "-d",
      "--name",
      names.desktop,
      "--network",
      names.network,
      "--shm-size=2g",
      "-p",
      `127.0.0.1:${options["cdp-port"]}:9223`,
      ...mounts([
        [join(root, "scripts", "signed-check", "start.sh"), "/harness/start.sh"],
        [join(root, "scripts", "signed-check", "desktop.sh"), "/harness/desktop.sh"],
        [fixturesDir, "/fixtures"],
        [nodeDir, "/opt/node"],
        [join(kiroshi, "source"), "/work/t3code"],
      ]),
      options.image,
      "/harness/start.sh",
    ]);
    await waitFor(() => environment.exec(names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", "Desktop container did not become ready", 60_000, 500);

    run("docker", [
      "run",
      "-d",
      "--name",
      svcContainer,
      "--network",
      `container:${names.desktop}`,
      "--user",
      "1000:1000",
      ...mounts([
        [root, "/repo"],
        [join(kiroshi, "source", "apps", "web", "dist"), "/builds/kiroshi"],
        [nodeDir, "/opt/node"],
        [workerDir, "/worker-driver"],
        [svcStateHost, "/state", "rw"],
      ]),
      options.image,
      "/opt/node/bin/node",
      "/worker-driver/desktop-service-driver.mjs",
      "/builds/kiroshi",
      "/state",
      String(ctlPort),
    ]);

    await waitFor(() => {
      try {
        return run("docker", ["logs", svcContainer]).includes('"ready":true');
      } catch {
        return false;
      }
    }, "Kiroshi service container did not become ready", 20_000, 200);

    const { chromium } = await import(join(kiroshi, "source", "apps", "web", "node_modules", "playwright", "index.mjs"));
    desktop = new Desktop(environment, { cdp: `http://127.0.0.1:${options["cdp-port"]}`, chromium, switches: [] });
    await desktop.launch();

    const page = desktop.page;
    await waitFor(async () => (await desktop.state()).hash === "#/welcome", "Desktop did not open welcome route");
    await page.getByText("Skip for now").click();
    await page.getByRole("button", { name: "Start without an agent" }).click();
    await page.getByRole("button", { name: "Add project" }).first().click();
    await page.getByText("Local folder", { exact: true }).click();
    const field = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
    await field.fill("~/project/");
    await sleep(800);
    await field.press("Enter");
    await waitFor(async () => /^#\/draft\//u.test((await desktop.state()).hash), "Project did not open a draft");

    // Switch to signed Kiroshi frontend on http://127.0.0.1:3780 without Kiroshi sign-in.
    const since = Date.now();
    const previous = (await desktop.state()).timeOrigin;
    const picker = await desktop.choose(LOOP_ORIGIN, { shot: "00-choose-kiroshi" });
    const load = await desktop.waitUsable(since, { kind: "kiroshi", after: previous });
    const retention = await desktop.waitRetention();
    check(
      "desktop-ui",
      "unmodified Desktop loads signed Kiroshi frontend without Kiroshi sign-in",
      picker.dialog === null && load.usable && load.state?.customFrontend === true && retention.state === "complete",
      { usable: load.usable, href: load.state?.href, retention: retention.state },
      environment.screenshot("01-kiroshi-loaded"),
    );

    const stock = await buildWork(desktop, "w15");
    const beforeCheck = await checkWork(desktop, stock);
    const beforeTerm = await terminalTakesInput(desktop, stock, "before-hostile");
    check("desktop-ui", "stock work baseline is usable before hostile workers start", beforeCheck.passed && beforeTerm.ok, { items: beforeCheck.items, terminal: beforeTerm.ok ? "pass" : beforeTerm.observed }, environment.screenshot("02-before-hostile"));

    const execInSvc = (method, path) =>
      JSON.parse(
        run("docker", [
          "exec",
          svcContainer,
          "/opt/node/bin/node",
          "-e",
          `fetch("http://127.0.0.1:${ctlPort}${path}", { method: ${JSON.stringify(method)} }).then(r => r.text()).then(t => process.stdout.write(t))`,
        ]),
      );

    // Start bounded hostile JS + Wasm infinite-loop workers on the same Controller process serving Desktop.
    const started = execInSvc("POST", "/storm/start");
    check("desktop-ui", "hostile JS and Wasm infinite-loop workers started on Controller", started.started === true && started.stats.activeTotal === 2, started);

    const probe = execInSvc("POST", "/storm/probe");
    check("desktop-ui", "unrelated caller completes JS and Wasm invocations while hostile workers spin on Controller", probe.ok === true && probe.ms < 2500, probe);

    const uiT0 = performance.now();
    const duringCheck = await checkWork(desktop, stock);
    const duringTerm = await terminalTakesInput(desktop, stock, "during-hostile");
    const uiMs = Math.round(performance.now() - uiT0);
    check(
      "desktop-ui",
      "unmodified Desktop stock UI (route, draft, turn, approval, background command and live terminal input) stays responsive during hostile workers",
      duringCheck.passed && duringTerm.ok,
      { uiCheckMs: uiMs, items: duringCheck.items, terminal: duringTerm.ok ? "pass" : duringTerm.observed },
      environment.screenshot("03-during-hostile"),
    );

    const stopped = execInSvc("POST", "/storm/stop");
    const afterCheck = await checkWork(desktop, stock);
    const afterTerm = await terminalTakesInput(desktop, stock, "after-cleanup");
    check(
      "desktop-ui",
      "hostile workers clean up completely with zero open journal entries and stock Desktop work stays intact",
      stopped.stopped === true && stopped.stats.activeTotal === 0 && stopped.openJournalEntries === 0 && afterCheck.passed && afterTerm.ok,
      { stopped, items: afterCheck.items, terminal: afterTerm.ok ? "pass" : afterTerm.observed },
      environment.screenshot("04-after-cleanup"),
    );
  } finally {
    await desktop?.disconnect?.().catch(() => {});
    try {
      run("docker", ["rm", "-f", svcContainer]);
    } catch {}
    try {
      run("docker", ["rm", "-f", names.desktop]);
    } catch {}
    try {
      run("docker", ["network", "rm", names.network]);
    } catch {}
  }
}

function writeReport() {
  const passed = results.checks.filter((c) => c.pass).length;
  const failed = results.checks.length - passed;
  const lines = [
    `# Kiroshi Worker Limits Verification Report`,
    ``,
    `- Status: **${results.status}** (${passed}/${results.checks.length} checks passed, ${failed} failed)`,
    `- Revision: \`${results.provenance.revision}\` (clean: \`${results.provenance.clean}\`)`,
    `- Runtime: Node \`${results.provenance.node}\` on \`${results.provenance.platform}\`${results.provenance.rustc ? `, \`${results.provenance.rustc}\`` : ""}`,
    `- Started: ${results.startedAt}`,
    `- Finished: ${results.finishedAt}`,
    ``,
    `| Area | Check | Pass | Observed |`,
    `| --- | --- | --- | --- |`,
    ...results.checks.map((c) => `| \`${c.area}\` | ${c.name} | ${c.pass ? "PASS" : "FAIL"} | \`${JSON.stringify(c.observed).slice(0, 180).replaceAll("|", "\\|")}\` |`),
    ``,
  ];
  writeFileSync(join(out, "report.md"), lines.join("\n"));
}

try {
  await verifyRustWasmInterop();
  await verifyCrashPointsBothRoles();
  await verifyEffectsAndCallers();
  if (options.kiroshi && options.image) {
    await verifyLiveDesktopStockUi();
  }
  const allPassed = results.checks.length > 0 && results.checks.every((c) => c.pass);
  results.status = allPassed ? "passed" : "failed";
} catch (error) {
  results.status = "failed";
  results.error = error.stack ?? error.message;
  process.stderr.write(`ERROR: ${error.stack ?? error.message}\n`);
} finally {
  results.finishedAt = new Date().toISOString();
  save();
  writeReport();
  rmSync(work, { recursive: true, force: true });
}

process.exit(results.status === "passed" ? 0 : 1);
