// How the worker host treats a worker process ending: a result the worker wrote before exiting is
// always reported, and a worker that ends without one fails the call promptly.
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createWorkerHost } from "../src/runtime/index.mjs";

const DEADLINE_MS = 20_000;
const operation = { name: "echo", input: { type: "object" }, result: { type: "object" } };
const ECHO = "export function invoke() { return [0, { ok: true }]; }\nexport function resume() { return [0, {}]; }\n";

async function setup(t, source, onPhase) {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-worker-exit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modulePath = join(dir, "backend.mjs");
  writeFileSync(modulePath, source);
  const host = createWorkerHost({ role: "controller", storeDir: join(dir, "worker"), onPhase });
  await host.recover();
  t.after(() => host.close());
  const invoke = () => host.invoke({ userId: "ana", pluginId: "example.exit", runtime: "javascript", modulePath, operation, input: {}, deadlineMs: DEADLINE_MS });
  return { dir, host, modulePath, invoke };
}

/** Blocks the event loop until the process has exited, so nothing it wrote can have been read yet. */
function blockUntilExited(pid) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const giveUpAt = Date.now() + 10_000;
  // The state follows the parenthesised command name; `Z` is an exited process not yet reaped.
  while (!/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) {
    assert.ok(Date.now() < giveUpAt, "worker did not exit");
    Atomics.wait(pause, 0, 0, 5);
  }
}

/**
 * Withholds what a stream delivers for a number of event loop turns, so a pause in the test process cannot
 * bring it forward. Pausing the stream would not do: Node.js resumes a child's streams when it exits.
 */
function holdEvents(stream, turns) {
  const { emit } = stream;
  const held = [];
  stream.emit = (...event) => (["data", "end"].includes(event[0]) ? held.push(event) > 0 : emit.apply(stream, event));
  const wait = () => {
    if ((turns -= 1) > 0) return void setImmediate(wait);
    stream.emit = emit;
    for (const event of held) stream.emit(...event);
  };
  setImmediate(wait);
}

/** Sets up a worker whose `exit` is emitted once it has exited, ahead of the read of its reply. */
async function setupExitSeenFirst(t, afterExit) {
  let child = null;
  const capture = (message) => {
    child = message.process;
  };
  subscribe("child_process", capture);
  t.after(() => unsubscribe("child_process", capture));
  return setup(t, ECHO, (phase) => {
    if (phase !== "after_send_module") return;
    blockUntilExited(child.pid);
    child.emit("exit", 0, null);
    afterExit(child);
  });
}

// Node.js can emit a child's `exit` before delivering what the child wrote, when several children end
// close together, and a poll of the event loop can return without reading the channel.
test("a reply written before the worker exited is reported when it is delivered after `exit`", { skip: process.platform !== "linux" }, async (t) => {
  // With the clock stopped, only event loop turns decide the order, however long the test process pauses.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, modulePath, invoke } = await setupExitSeenFirst(t, (child) => {
    holdEvents(child.stdio[4], 20);
  });

  const invoked = await invoke();
  assert.equal(invoked.outcome, "result", invoked.error?.message);
  assert.deepEqual(invoked.result.result, { ok: true });

  const validated = await host.validateBackend({ pluginId: "example.exit", backend: { runtime: "javascript", backendContract: "1.0", module: modulePath } });
  assert.equal(validated.ok, true, validated.error?.message);
});

test("a reply is read when the event loop was blocked past the wait that follows `exit`", { skip: process.platform !== "linux" }, async (t) => {
  const { invoke } = await setupExitSeenFirst(t, () => {
    // Queued behind the host's own `exit` handling, so its timer is already running.
    queueMicrotask(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500));
  });

  const invoked = await invoke();
  assert.equal(invoked.outcome, "result", invoked.error?.message);
});

for (const killAt of ["after_spawn_bootstrap", "after_send_module"]) {
  test(`a worker killed at ${killAt} fails the call without waiting for the deadline`, async (t) => {
    const { invoke } = await setup(t, "for (;;);\n", (phase, info) => {
      if (phase === killAt) process.kill(info.pid, "SIGKILL");
    });
    const result = await invoke();
    assert.equal(result.error?.code, "backend_failed");
    assert.ok(result.durationMs < DEADLINE_MS / 2, `took ${result.durationMs} ms`);
  });
}

test("a worker that exits while another process holds its pipes open fails the call without waiting for the deadline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-pipe-holder-"));
  const pidFile = join(dir, "pid");
  t.after(() => {
    try {
      process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const { invoke } = await setup(
    t,
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
export function invoke() {
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: ["ignore", "ignore", "ignore", 3, 4] });
  writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
  process.exit(3);
}
export function resume() { return [0, {}]; }
`,
  );
  const result = await invoke();
  assert.equal(result.error?.code, "backend_failed");
  assert.ok(result.durationMs < DEADLINE_MS / 2, `took ${result.durationMs} ms`);
});

test("a worker that cannot be spawned fails the call without waiting for the deadline", async (t) => {
  const { dir, invoke } = await setup(t, ECHO);
  const { execPath } = process;
  process.execPath = join(dir, "missing-node");
  t.after(() => {
    process.execPath = execPath;
  });
  const result = await invoke();
  assert.equal(result.error?.code, "backend_failed");
  assert.ok(result.durationMs < DEADLINE_MS / 2, `took ${result.durationMs} ms`);
});
