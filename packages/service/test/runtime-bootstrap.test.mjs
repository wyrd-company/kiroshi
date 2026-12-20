import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createFrameReader, writeFrame } from "../src/runtime/framing.mjs";
import { isProcessRunning } from "../src/runtime/process-identity.mjs";
import { buildHostOpWasm, buildInfiniteLoopWasm } from "./support/wasm-builder.mjs";

const BOOTSTRAP = fileURLToPath(new URL("../src/runtime/worker-bootstrap.mjs", import.meta.url));
const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-bootstrap-"));

function spawnWorker() {
  const child = spawn(process.execPath, [BOOTSTRAP, String(64 * 1024)], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const messages = [];
  let waiter = null;
  const reader = createFrameReader(child.stdio[4], {
    maxBytes: 64 * 1024 + 4096,
    onMessage(msg) {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(msg);
      } else {
        messages.push(msg);
      }
    },
  });
  const nextMessage = () => (messages.length > 0 ? Promise.resolve(messages.shift()) : new Promise((resolve) => (waiter = resolve)));
  const send = (msg) => writeFrame(child.stdio[4], msg, 64 * 1024 + 4096);
  const exit = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  return { child, reader, nextMessage, send, exit };
}

test("inert bootstrap arms watchdog, reports pid and startTime, and exits cleanly without loading plugin code if closed before command", async () => {
  const worker = spawnWorker();
  try {
    const armed = await worker.nextMessage();
    assert.equal(armed.type, "armed");
    assert.equal(armed.pid, worker.child.pid);
    assert.equal(isProcessRunning(armed.pid, armed.startTime), true);

    worker.child.stdio[4].end();
    const ended = await worker.exit;
    assert.equal(ended.code, 0);
    assert.equal(isProcessRunning(armed.pid, armed.startTime), false);
  } finally {
    worker.reader.stop();
    worker.child.stdio[3]?.destroy();
    worker.child.kill("SIGKILL");
  }
});

test("lifeline closed before the watchdog finishes starting still terminates the inert worker immediately", async () => {
  const child = spawn(process.execPath, [BOOTSTRAP, String(64 * 1024)], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  try {
    // Close the lifeline immediately after spawn, before armed arrives.
    child.stdio[3].destroy();
    const ended = await new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    assert.equal(ended.signal, "SIGKILL");
  } finally {
    child.kill("SIGKILL");
  }
});

test("watchdog thread kills a worker stuck in an unyielding JavaScript infinite loop when the lifeline closes", async () => {
  const dir = scratch();
  const worker = spawnWorker();
  try {
    const marker = join(dir, "loop-started.txt");
    const modPath = join(dir, "loop.mjs");
    writeFileSync(
      modPath,
      `import { writeFileSync } from "node:fs";
       export function invoke() {
         writeFileSync(${JSON.stringify(marker)}, "started");
         for (;;) {}
       }
       export function resume() { return [0, null]; }`,
    );

    const armed = await worker.nextMessage();
    assert.equal(armed.type, "armed");
    await worker.send({ type: "invoke", runtime: "javascript", modulePath: modPath, operation: "spin", input: {}, maxMessageBytes: 65536, maxMemoryBytes: 32 * 1024 * 1024 });

    // Wait for the busy loop to begin.
    const deadline = performance.now() + 2000;
    while (!existsSync(marker) && performance.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(existsSync(marker), true, "JS loop entered");

    // Destroy ONLY the lifeline pipe (fd 3); watchdog thread must SIGKILL the unyielding worker promptly.
    const t0 = performance.now();
    worker.child.stdio[3].destroy();
    const ended = await worker.exit;
    const elapsedMs = performance.now() - t0;
    assert.equal(ended.signal, "SIGKILL");
    assert.ok(elapsedMs < 1000, `Expected watchdog kill within 1s, took ${elapsedMs}ms`);
  } finally {
    worker.reader.stop();
    worker.child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("watchdog thread kills a worker stuck in an unyielding WebAssembly infinite loop when the lifeline closes", async () => {
  const dir = scratch();
  const worker = spawnWorker();
  try {
    const wasmPath = join(dir, "loop.wasm");
    writeFileSync(wasmPath, buildInfiniteLoopWasm());

    const armed = await worker.nextMessage();
    assert.equal(armed.type, "armed");
    await worker.send({ type: "invoke", runtime: "wasm", modulePath: wasmPath, operation: "spin", input: {}, maxMessageBytes: 65536, maxMemoryBytes: 8 * 1024 * 1024 });

    // Give the Wasm infinite loop a moment to enter.
    await new Promise((r) => setTimeout(r, 100));
    const t0 = performance.now();
    worker.child.stdio[3].destroy();
    const ended = await worker.exit;
    const elapsedMs = performance.now() - t0;
    assert.equal(ended.signal, "SIGKILL");
    assert.ok(elapsedMs < 1000, `Expected watchdog kill within 1s, took ${elapsedMs}ms`);
  } finally {
    worker.reader.stop();
    worker.child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap handles JavaScript stdout noise without corrupting control framing and achieves JS/Wasm host-op parity", async () => {
  const dir = scratch();
  try {
    const jsPath = join(dir, "echo.mjs");
    writeFileSync(
      jsPath,
      `export function invoke(msg) {
         console.log("noisy stdout that must not break framing");
         console.error("noisy stderr");
         return [1, { operation: "state.read", input: { key: msg.input.key } }];
       }
       export function resume(outcome) {
         return [0, outcome];
       }`,
    );
    const wasmPath = join(dir, "echo.wasm");
    writeFileSync(wasmPath, buildHostOpWasm({ operation: "state.read", input: { key: "café" } }));

    for (const [runtime, modulePath] of [
      ["javascript", jsPath],
      ["wasm", wasmPath],
    ]) {
      const worker = spawnWorker();
      try {
        const armed = await worker.nextMessage();
        assert.equal(armed.type, "armed");
        await worker.send({ type: "invoke", runtime, modulePath, operation: "echo", input: { key: "café" }, maxMessageBytes: 65536, maxMemoryBytes: 32 * 1024 * 1024 });
        const hostReq = await worker.nextMessage();
        assert.deepEqual(hostReq, { type: "step_host", operation: "state.read", input: { key: "café" } });
        await worker.send({ type: "resume", outcome: { result: { value: "café" } } });
        const finalMsg = await worker.nextMessage();
        assert.deepEqual(finalMsg, { type: "step_result", value: { result: { value: "café" } } });
        const ended = await worker.exit;
        assert.equal(ended.code, 0);
      } finally {
        worker.reader.stop();
        worker.child.stdio[3]?.destroy();
        worker.child.kill("SIGKILL");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
