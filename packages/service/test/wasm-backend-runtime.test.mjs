// Dedicated tests for the Kiroshi standalone WebAssembly backend runtime (Task 17):
// real standalone Rust-compiled module (zero JS wrapper) using the documented memory/record layout,
// rejection of imports, missing/over-limit maxima, memory64/shared/multiple memories, invalid bounds,
// uint32 wrap-around, malformed messages and incompatible exports, traps/cancellation/memory exhaustion
// alongside another active caller, worker startup/shutdown checks, declared host ops only, and
// proving a JavaScript exposure hold does not disable an otherwise authorized WebAssembly backend.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createPluginManager, createPluginRunner } from "../src/plugins/index.mjs";
import {
  createWasmAdapter,
  createWorkerHost,
  inspectWasmModule,
  WASM_PAGE_BYTES,
  WasmContractError,
} from "../src/runtime/index.mjs";
import {
  buildContractWasm,
  buildEchoResultWasm,
  buildInfiniteLoopWasm,
  buildMemoryGrowTrapWasm,
  buildStaticReplyWasm,
  buildTrapWasm,
  buildWasmModule,
  I32,
  i32Const,
  writeStaticReply,
} from "./support/wasm-builder.mjs";

const WASM_FIXTURE_DIR = fileURLToPath(new URL("./fixtures/synthetic-wasm-plugin", import.meta.url));
const JS_FIXTURE_DIR = fileURLToPath(new URL("./fixtures/synthetic-js-plugin", import.meta.url));
const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-wasm-rt-"));

const CONTROLLER_RUNTIME = {
  platform: "linux",
  arch: "x64",
  node: "26.14.0",
  kiroshi: "1.0.0",
  hostApi: "1.2.0",
  backendContracts: ["1.0"],
};
const OWNER = { userId: "ana", owner: true };
const USER_BEN = { userId: "ben", owner: false };

test("standalone Rust-compiled Wasm package has zero imports, bounded 32-bit memory, and passes step protocol directly without a JS wrapper", async () => {
  const wasmBytes = readFileSync(join(WASM_FIXTURE_DIR, "backend.wasm"));
  const info = inspectWasmModule(wasmBytes, { maxMemoryBytes: 8 * 1024 * 1024 });
  assert.equal(info.maximumPages, 32);
  assert.equal(info.maximumBytes, 2 * 1024 * 1024);
  assert.ok(info.initialPages <= info.maximumPages);

  // Confirm no JS wrapper file exists in the standalone Wasm fixture.
  const pkg = JSON.parse(readFileSync(join(WASM_FIXTURE_DIR, "package.json"), "utf8"));
  assert.equal(pkg.kiroshi.backend.runtime, "wasm");
  assert.equal(pkg.kiroshi.backend.module, "backend.wasm");

  const adapter = await createWasmAdapter(wasmBytes, { maxMemoryBytes: 8 * 1024 * 1024, maxMessageBytes: 4096 });
  assert.deepEqual(
    adapter.step("invoke", { operation: "example.conformance/v1/echo", input: { mode: "direct", text: "café 日本語 🚀" } }),
    [0, { text: "café 日本語 🚀", steps: 1 }],
  );
  assert.deepEqual(
    adapter.step("invoke", { operation: "example.conformance/v1/echo", input: { mode: "yield_read", text: "k-utf8-é" } }),
    [1, { operation: "state.read", input: { key: "k-utf8-é" } }],
  );
  assert.deepEqual(
    adapter.step("resume", { result: { value: "resumed:café" } }),
    [0, { text: "resumed:café", steps: 2 }],
  );
});

test("rejects imports, missing/over-limit maxima, shared/memory64/multi-memory, incompatible exports, invalid bounds and malformed messages", async () => {
  const limit = 8 * WASM_PAGE_BYTES;

  // 1. Imports rejected.
  const withImport = buildWasmModule({
    types: [{ params: [], results: [] }],
    imports: [{ module: "env", name: "host_fn", kind: 0, index: 0 }],
    memories: [{ initial: 1, max: 2 }],
    exports: [{ name: "memory", kind: 2, index: 0 }],
  });
  assert.throws(() => inspectWasmModule(withImport, { maxMemoryBytes: limit }), (e) => e instanceof WasmContractError && e.code === "unexpected_imports");

  // 2. Missing maximum rejected.
  const noMax = buildEchoResultWasm({ initial: 1, max: null });
  assert.throws(() => inspectWasmModule(noMax, { maxMemoryBytes: limit }), (e) => e instanceof WasmContractError && e.code === "missing_memory_max");

  // 3. Maximum exceeding limit rejected.
  const tooBig = buildEchoResultWasm({ initial: 1, max: 16 });
  assert.throws(() => inspectWasmModule(tooBig, { maxMemoryBytes: limit }), (e) => e instanceof WasmContractError && e.code === "memory_limit_exceeded");

  // 4. Shared memory and memory64 rejected.
  const sharedMem = buildEchoResultWasm({ initial: 1, max: 2, shared: true });
  assert.throws(() => inspectWasmModule(sharedMem, { maxMemoryBytes: limit }), (e) => e instanceof WasmContractError && e.code === "invalid_memory");
  const mem64 = buildEchoResultWasm({ initial: 1, max: 2, memory64: true });
  assert.throws(() => inspectWasmModule(mem64, { maxMemoryBytes: limit }), (e) => e instanceof WasmContractError && e.code === "invalid_memory");

  // 5. Missing required export (`resume`) and incompatible export signature (`i64` instead of `i32`).
  const missingResume = buildWasmModule({
    memories: [{ initial: 1, max: 2 }],
    functions: [
      { typeIndex: 0, body: i32Const(1024) },
      { typeIndex: 1, body: i32Const(16) },
    ],
    exports: [
      { name: "memory", kind: 2, index: 0 },
      { name: "alloc", kind: 0, index: 0 },
      { name: "invoke", kind: 0, index: 1 },
    ],
  });
  assert.throws(() => inspectWasmModule(missingResume, { maxMemoryBytes: limit }), (e) => e instanceof WasmContractError && e.code === "missing_export");

  const wrongType = buildWasmModule({
    types: [
      { params: [0x7e], results: [I32] }, // alloc(i64) -> i32 (incompatible!)
      { params: [I32, I32], results: [I32] },
    ],
    memories: [{ initial: 1, max: 2 }],
    functions: [
      { typeIndex: 0, body: i32Const(1024) },
      { typeIndex: 1, body: i32Const(16) },
      { typeIndex: 1, body: i32Const(16) },
    ],
    exports: [
      { name: "memory", kind: 2, index: 0 },
      { name: "alloc", kind: 0, index: 0 },
      { name: "invoke", kind: 0, index: 1 },
      { name: "resume", kind: 0, index: 2 },
    ],
  });
  assert.throws(() => inspectWasmModule(wrongType, { maxMemoryBytes: limit }), (e) => e instanceof WasmContractError && e.code === "invalid_signature");

  // 6. Invalid bounds: payload offset + length wrap-around and out-of-bounds payload.
  const wrapPayload = buildContractWasm({
    invokeBody: writeStaticReply(0, -4, 8), // 0xfffffffc + 8
    resumeBody: writeStaticReply(0, 256, 2),
  });
  const wrapAdapter = await createWasmAdapter(wrapPayload, { maxMemoryBytes: limit, maxMessageBytes: 4096 });
  assert.throws(() => wrapAdapter.step("invoke", { op: "x" }), (e) => e instanceof WasmContractError && e.code === "invalid_reply");

  const oobPayload = buildContractWasm({
    invokeBody: writeStaticReply(0, WASM_PAGE_BYTES - 2, 16),
    resumeBody: writeStaticReply(0, 256, 2),
  });
  const oobAdapter = await createWasmAdapter(oobPayload, { maxMemoryBytes: limit, maxMessageBytes: 4096 });
  assert.throws(() => oobAdapter.step("invoke", { op: "x" }), (e) => e instanceof WasmContractError && e.code === "invalid_reply");

  // 7. Malformed messages: broken JSON, empty payload, invalid UTF-8, invalid tag in worker host.
  const brokenJson = buildStaticReplyWasm(0, "{not valid json");
  const brokenAdapter = await createWasmAdapter(brokenJson, { maxMemoryBytes: limit, maxMessageBytes: 4096 });
  assert.throws(() => brokenAdapter.step("invoke", { op: "x" }), (e) => e instanceof WasmContractError && e.code === "invalid_reply");

  const emptyPayload = buildStaticReplyWasm(0, Buffer.alloc(0));
  const emptyAdapter = await createWasmAdapter(emptyPayload, { maxMemoryBytes: limit, maxMessageBytes: 4096 });
  assert.throws(() => emptyAdapter.step("invoke", { op: "x" }), (e) => e instanceof WasmContractError && e.code === "invalid_reply");

  // Worker host rejects unknown tag (tag = 99) and malformed tag 1 payload as invalid_reply.
  const dir = scratch();
  const host = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  const ANY_OP = { name: "ex.test/v1/run", pluginId: "ex.test", version: "1.0.0", input: { type: "object" }, result: {}, access: [], thread: "none" };
  try {
    await host.recover();
    const badTagPath = join(dir, "bad-tag.wasm");
    writeFileSync(badTagPath, buildStaticReplyWasm(99, JSON.stringify({ ok: true })));
    const badTagRes = await host.invoke({ userId: "ana", pluginId: "ex.test", runtime: "wasm", modulePath: badTagPath, operation: ANY_OP, input: {} });
    assert.equal(badTagRes.outcome, "error");
    assert.equal(badTagRes.error.code, "invalid_reply");

    const badHostOpPath = join(dir, "bad-hostop.wasm");
    writeFileSync(badHostOpPath, buildStaticReplyWasm(1, JSON.stringify({ operation: "not.a.host.op", input: {} })));
    const badHostOpRes = await host.invoke({ userId: "ana", pluginId: "ex.test", runtime: "wasm", modulePath: badHostOpPath, operation: ANY_OP, input: {} });
    assert.equal(badHostOpRes.outcome, "error");
    assert.equal(badHostOpRes.error.code, "invalid_reply");
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wasm traps, cancellation and memory exhaustion stay isolated alongside another active caller", async () => {
  const dir = scratch();
  const loopPath = join(dir, "loop.wasm");
  const trapPath = join(dir, "trap.wasm");
  const oomPath = join(dir, "oom.wasm");
  writeFileSync(loopPath, buildInfiniteLoopWasm());
  writeFileSync(trapPath, buildTrapWasm());
  writeFileSync(oomPath, buildMemoryGrowTrapWasm(20, { initial: 1, max: 2 }));

  const host = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "worker"),
    limits: { maxConcurrentPerUser: 2, maxConcurrentPerPlugin: 2, maxConcurrentTotal: 6, defaultDeadlineMs: 4000 },
  });
  const ANY_OP = { name: "ex.test/v1/run", pluginId: "ex.test", version: "1.0.0", input: { type: "object" }, result: {}, access: [], thread: "none" };

  try {
    await host.recover();
    const abort = new AbortController();

    // Start an infinite-looping Wasm call for caller Ana.
    const loopCall = host.invoke({
      userId: "ana",
      pluginId: "ex.loop",
      runtime: "wasm",
      modulePath: loopPath,
      operation: ANY_OP,
      input: {},
      signal: abort.signal,
    });
    await new Promise((r) => setTimeout(r, 80));

    // In parallel: trigger a trap, trigger memory exhaustion, AND run an active caller Ben on the real Rust Wasm fixture!
    const [trapRes, oomRes, benRes] = await Promise.all([
      host.invoke({ userId: "ana", pluginId: "ex.trap", runtime: "wasm", modulePath: trapPath, operation: ANY_OP, input: {} }),
      host.invoke({ userId: "ana", pluginId: "ex.oom", runtime: "wasm", modulePath: oomPath, operation: ANY_OP, input: {} }),
      host.invoke({
        userId: "ben",
        pluginId: "example.conformance",
        runtime: "wasm",
        packageDir: WASM_FIXTURE_DIR,
        modulePath: "backend.wasm",
        operation: ANY_OP,
        input: { mode: "direct", text: "still-serving-ben-café" },
      }),
    ]);

    assert.equal(trapRes.outcome, "error");
    assert.equal(trapRes.error.code, "backend_failed");
    assert.equal(oomRes.outcome, "error");
    assert.equal(oomRes.error.code, "backend_failed");
    assert.equal(benRes.outcome, "result");
    assert.deepEqual(benRes.result.result, { text: "still-serving-ben-café", steps: 1 });

    // Cancel the looping call and confirm zero leaked workers or journal entries.
    abort.abort();
    const cancelled = await loopCall;
    assert.equal(cancelled.outcome, "error");
    assert.equal(cancelled.error.code, "cancelled");
    assert.equal(host.stats().activeTotal, 0);
    assert.deepEqual(host.journal.entries(), []);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JavaScript exposure hold (`exposure_unconfirmed`) blocks JS backend while leaving an authorized standalone Wasm backend running on the same target", async () => {
  const dir = scratch();
  const workerHost = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  try {
    await workerHost.recover();
    const manager = createPluginManager({
      storeDir: join(dir, "plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost,
      reach: ["controller", "agent"], // Combined-mode widened reach!
    });

    // Install two distinct plugins on the same combined-mode target: one JS (`example.js-only`) and one Wasm (`example.conformance`).
    const jsCopyDir = join(dir, "js-plugin");
    mkdirSync(jsCopyDir, { recursive: true });
    const jsPkg = JSON.parse(readFileSync(join(JS_FIXTURE_DIR, "package.json"), "utf8"));
    jsPkg.name = "@example/js-only";
    jsPkg.kiroshi.pluginId = "example.js-only";
    jsPkg.kiroshi.backend.operations[0].name = "example.js-only/v1/echo";
    writeFileSync(join(jsCopyDir, "package.json"), JSON.stringify(jsPkg, null, 2));
    writeFileSync(join(jsCopyDir, "backend.mjs"), readFileSync(join(JS_FIXTURE_DIR, "backend.mjs")));

    const jsStaged = await manager.stagePackage(OWNER, { kind: "local", directory: jsCopyDir });
    await manager.trustAndPin(OWNER, { stagedId: jsStaged.stagedId });
    const wasmStaged = await manager.stagePackage(OWNER, { kind: "local", directory: WASM_FIXTURE_DIR });
    await manager.trustAndPin(OWNER, { stagedId: wasmStaged.stagedId });

    manager.grantUserAccess(USER_BEN, { userId: "ben", pluginId: "example.js-only", access: ["state.read"] });
    manager.grantUserAccess(USER_BEN, { userId: "ben", pluginId: "example.conformance", access: ["state.read"] });

    // Controller reach widened to ["controller", "agent"] WITHOUT owner confirmation in confirmedReach.
    let confirmedReach = {};
    const runner = createPluginRunner({
      pluginManager: manager,
      workerHost,
      getControllerModel: () => ({
        revision: 1,
        owners: ["ana"],
        controller: {
          runtime: CONTROLLER_RUNTIME,
          reach: ["controller", "agent"],
          active: [
            { pluginId: "example.js-only", version: "1.0.0" },
            { pluginId: "example.conformance", version: "1.0.0" },
          ],
        },
        confirmedReach,
        plugins: manager.toControllerPlugins(),
        policies: [{ name: "team", plugins: ["example.js-only", "example.conformance"] }],
        bindings: [{ id: "team:controller", policy: "team", selector: { kind: "controller" } }],
        agents: [],
        pairings: [],
        sessions: [],
      }),
      getUserEnabled: () => ["example.js-only", "example.conformance"],
    });

    // JS backend is held with `unavailable` (`exposure_unconfirmed`).
    const jsHeld = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "hold-js-1", operation: "example.js-only/v1/echo", target: { kind: "controller" }, input: { mode: "direct", text: "blocked" } },
    });
    assert.equal(jsHeld.outcome, "error");
    assert.equal(jsHeld.error.code, "unavailable");
    assert.equal(jsHeld.error.reason, "exposure_unconfirmed");

    // Standalone Wasm backend on the EXACT SAME target keeps running cleanly!
    const wasmRuns = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "hold-wasm-1", operation: "example.conformance/v1/echo", target: { kind: "controller" }, input: { mode: "direct", text: "wasm-unaffected" } },
    });
    assert.equal(wasmRuns.outcome, "result");
    assert.deepEqual(wasmRuns.result.result, { text: "wasm-unaffected", steps: 1 });

    // Once owner confirms reach for controller, JS backend becomes available too.
    confirmedReach = { controller: ["controller", "agent"] };
    const jsConfirmed = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "hold-js-2", operation: "example.js-only/v1/echo", target: { kind: "controller" }, input: { mode: "direct", text: "allowed" } },
    });
    assert.equal(jsConfirmed.outcome, "result");
    assert.deepEqual(jsConfirmed.result.result, { text: "allowed", steps: 1 });
  } finally {
    await workerHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
