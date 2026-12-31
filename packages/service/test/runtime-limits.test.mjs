import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import {
  createCallCoordinator,
  createWorkerHost,
  isProcessRunning,
  WASM_PAGE_BYTES,
} from "../src/runtime/index.mjs";
import {
  buildEchoResultWasm,
  buildHostOpThenLoopWasm,
  buildHostOpWasm,
  buildMemoryGrowTrapWasm,
  buildStaticReplyWasm,
  buildTrapWasm,
  buildWasmModule,
} from "./support/wasm-builder.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-limits-"));

const ECHO_OP = {
  name: "example.test/v1/echo",
  pluginId: "example.test",
  version: "1.0.0",
  input: {
    type: "object",
    properties: { text: { type: "string" } },
    required: ["text"],
    additionalProperties: false,
  },
  result: {
    type: "object",
    properties: { echoed: { type: "string" } },
    required: ["echoed"],
    additionalProperties: false,
  },
  access: ["state.read"],
  thread: "none",
};

const ANY_OP = {
  name: "example.test/v1/run",
  pluginId: "example.test",
  version: "1.0.0",
  input: { type: "object" },
  result: {},
  access: ["state.read", "connection.call:test"],
  thread: "none",
};

test("worker host refuses validation and invocation until recover() completes", async () => {
  const dir = scratch();
  try {
    const host = createWorkerHost({ role: "controller", storeDir: join(dir, "controller") });
    await assert.rejects(
      host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "1.0", module: "x.mjs" }, packageDir: dir }),
      /must run recover\(\) before/u,
    );
    await assert.rejects(
      host.invoke({ userId: "ana", pluginId: "example.test", runtime: "javascript", modulePath: join(dir, "x.mjs"), operation: ANY_OP, input: {} }),
      /must run recover\(\) before/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backend validation enforces contract, containment, Wasm memory/imports, and bounds hostile module loading", async () => {
  const dir = scratch();
  const pkg = join(dir, "pkg");
  mkdirSync(pkg, { recursive: true });
  const outside = join(dir, "outside.mjs");
  writeFileSync(outside, "export function invoke() { return [0, {}]; } export function resume() { return [0, {}]; }\n");

  const validJs = join(pkg, "valid.mjs");
  writeFileSync(validJs, "export function invoke(m) { return [0, m]; } export function resume(m) { return [0, m]; }\n");
  const asyncJs = join(pkg, "async.mjs");
  writeFileSync(asyncJs, "export async function invoke(m) { return [0, m]; } export function resume(m) { return [0, m]; }\n");
  const missingExportJs = join(pkg, "missing.mjs");
  writeFileSync(missingExportJs, "export function invoke(m) { return [0, m]; }\n");
  const loopLoadJs = join(pkg, "loop-load.mjs");
  writeFileSync(loopLoadJs, "for (;;) {}\nexport function invoke() { return [0, {}]; } export function resume() { return [0, {}]; }\n");
  const throwLoadJs = join(pkg, "throw-load.mjs");
  writeFileSync(throwLoadJs, 'throw new Error("SECRET_INTERNAL_LOAD_TOKEN_12345");\n');
  symlinkSync(outside, join(pkg, "escaped-link.mjs"));

  const validWasm = join(pkg, "valid.wasm");
  writeFileSync(validWasm, buildEchoResultWasm({ initial: 1, max: 4 }));
  const overMemWasm = join(pkg, "overmem.wasm");
  writeFileSync(overMemWasm, buildEchoResultWasm({ initial: 1, max: 32 }));
  const noMaxWasm = join(pkg, "nomax.wasm");
  writeFileSync(noMaxWasm, buildEchoResultWasm({ initial: 1, max: null }));
  const importWasm = join(pkg, "imports.wasm");
  writeFileSync(
    importWasm,
    buildWasmModule({
      types: [{ params: [], results: [] }],
      imports: [{ module: "env", name: "secret", kind: 0, index: 0 }],
      memories: [{ initial: 1, max: 2 }],
      exports: [{ name: "memory", kind: 2, index: 0 }],
    }),
  );

  const host = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "controller"),
    limits: { maxMemoryBytes: 8 * WASM_PAGE_BYTES, defaultDeadlineMs: 1500 },
  });
  try {
    await host.recover();

    // Valid JS and Wasm pass.
    const jsOk = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "1.0", module: "valid.mjs" }, packageDir: pkg });
    assert.equal(jsOk.ok, true);
    const wasmOk = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "wasm", backendContract: "1.0", module: "valid.wasm" }, packageDir: pkg });
    assert.equal(wasmOk.ok, true);
    assert.equal(wasmOk.details.maximumPages, 4);

    // Path traversal, symlink escape, bad contract version, bad runtime.
    const traversal = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "1.0", module: "../outside.mjs" }, packageDir: pkg });
    assert.equal(traversal.ok, false);
    assert.equal(traversal.error.code, "invalid_input");

    const escaped = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "1.0", module: "escaped-link.mjs" }, packageDir: pkg });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.error.code, "invalid_input");

    const badContract = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "2.0", module: "valid.mjs" }, packageDir: pkg });
    assert.equal(badContract.ok, false);
    assert.equal(badContract.error.code, "invalid_input");

    // Contract export violations.
    const asyncRes = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "1.0", module: "async.mjs" }, packageDir: pkg });
    assert.equal(asyncRes.ok, false);
    assert.equal(asyncRes.error.code, "invalid_reply");

    const missingRes = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "1.0", module: "missing.mjs" }, packageDir: pkg });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.error.code, "invalid_reply");

    // Wasm memory max, missing max, and imports rejected.
    for (const file of ["overmem.wasm", "nomax.wasm", "imports.wasm"]) {
      const res = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "wasm", backendContract: "1.0", module: file }, packageDir: pkg });
      assert.equal(res.ok, false, `Expected ${file} to fail validation`);
      assert.equal(isApiValue("ApiError", res.error), true);
    }

    // Hostile top-level loop during loading is terminated by deadline without stalling the host.
    const loopRes = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "1.0", module: "loop-load.mjs" }, packageDir: pkg, deadlineMs: 300 });
    assert.equal(loopRes.ok, false);
    assert.equal(loopRes.error.code, "timeout");

    // Hostile top-level throw maps to safe backend_failed without leaking raw exception message.
    const throwRes = await host.validateBackend({ pluginId: "example.test", backend: { runtime: "javascript", backendContract: "1.0", module: "throw-load.mjs" }, packageDir: pkg });
    assert.equal(throwRes.ok, false);
    assert.equal(throwRes.error.code, "backend_failed");
    assert.equal(throwRes.error.message.includes("SECRET_INTERNAL_LOAD_TOKEN"), false);
    assert.deepEqual(host.stats(), { activeInvocations: 0, activeTotal: 0, queuedTotal: 0, activeByShare: {}, activeByPlugin: {} });
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("JS and Wasm parity: host ops, result schema enforcement, plugin errors, traps, promises, and message limits", async () => {
  const dir = scratch();
  const jsHostOp = join(dir, "host-op.mjs");
  writeFileSync(
    jsHostOp,
    `export function invoke(msg) {
       return [1, { operation: "state.read", input: { key: msg.input.text } }];
     }
     export function resume(outcome) {
       return [0, { echoed: outcome.result.value }];
     }`,
  );
  const wasmHostOp = join(dir, "host-op.wasm");
  writeFileSync(wasmHostOp, buildHostOpWasm({ operation: "state.read", input: { key: "café" } }));

  const jsPromise = join(dir, "promise.mjs");
  writeFileSync(jsPromise, "export function invoke() { return Promise.resolve([0, { echoed: 'no' }]); } export function resume() { return [0, {}]; }\n");

  const jsThrow = join(dir, "throw.mjs");
  writeFileSync(jsThrow, 'export function invoke() { throw new Error("SENSITIVE_DB_PASSWORD_999"); } export function resume() { return [0, {}]; }\n');

  const jsPluginErr = join(dir, "plugin-err.mjs");
  writeFileSync(
    jsPluginErr,
    `export function invoke(msg) {
       return [2, { code: msg.input.code, message: msg.input.message }];
     }
     export function resume() { return [0, {}]; }`,
  );

  const jsBigReply = join(dir, "big-reply.mjs");
  writeFileSync(jsBigReply, "export function invoke() { return [0, { echoed: 'x'.repeat(20000) }]; } export function resume() { return [0, {}]; }\n");

  const jsHostFlood = join(dir, "host-flood.mjs");
  writeFileSync(
    jsHostFlood,
    `export function invoke() { return [1, { operation: "state.read", input: { i: 0 } }]; }
     export function resume() { return [1, { operation: "state.read", input: { i: 1 } }]; }`,
  );

  const wasmTrap = join(dir, "trap.wasm");
  writeFileSync(wasmTrap, buildTrapWasm());
  const wasmPluginErr = join(dir, "plugin-err.wasm");
  writeFileSync(wasmPluginErr, buildStaticReplyWasm(2, JSON.stringify({ code: "example.test/not_found", message: "Item missing." })));
  const wasmForeignErr = join(dir, "foreign-err.wasm");
  writeFileSync(wasmForeignErr, buildStaticReplyWasm(2, JSON.stringify({ code: "other.plugin/spoof", message: "Spoofed." })));
  const wasmBadSchema = join(dir, "bad-schema.wasm");
  writeFileSync(wasmBadSchema, buildStaticReplyWasm(0, JSON.stringify({ wrongField: 123 })));

  const host = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "controller"),
    limits: { maxMessageBytes: 4096, maxHostOperations: 3, defaultDeadlineMs: 3000 },
  });
  try {
    await host.recover();

    // Valid JS invocation with host op and result schema match.
    const jsRes = await host.invoke({
      userId: "ana",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsHostOp,
      operation: ECHO_OP,
      input: { text: "café" },
      hostOperation: async ({ operation, input }) => {
        assert.equal(operation, "state.read");
        return { result: { value: `got:${input.key}` } };
      },
    });
    assert.equal(jsRes.outcome, "result");
    assert.deepEqual(jsRes.result.result, { echoed: "got:café" });
    assert.equal(jsRes.effects.length, 1);
    assert.equal(jsRes.effects[0].status, "completed");

    // Valid Wasm invocation with host op.
    const wasmRes = await host.invoke({
      userId: "ana",
      pluginId: "example.test",
      runtime: "wasm",
      modulePath: wasmHostOp,
      operation: ANY_OP,
      input: { text: "café" },
      hostOperation: async ({ operation, input }) => {
        assert.equal(operation, "state.read");
        return { result: { value: `got:${input.key}` } };
      },
    });
    assert.equal(wasmRes.outcome, "result");
    assert.deepEqual(wasmRes.result.result, { result: { value: "got:café" } });

    // Input schema mismatch fails before spawning a worker.
    const badInput = await host.invoke({
      userId: "ana",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsHostOp,
      operation: ECHO_OP,
      input: { text: 42 },
    });
    assert.equal(badInput.outcome, "error");
    assert.equal(badInput.error.code, "invalid_input");
    assert.equal(badInput.error.reason, "input_schema");

    // Oversized input rejected before spawning a worker.
    const bigInput = await host.invoke({
      userId: "ana",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsHostOp,
      operation: ECHO_OP,
      input: { text: "a".repeat(8000) },
    });
    assert.equal(bigInput.outcome, "error");
    assert.equal(bigInput.error.code, "invalid_input");

    // Returned Promise -> invalid_reply.
    const promRes = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "javascript", modulePath: jsPromise, operation: ECHO_OP, input: { text: "x" } });
    assert.equal(promRes.outcome, "error");
    assert.equal(promRes.error.code, "invalid_reply");

    // Thrown exception -> safe backend_failed with secret withheld.
    const throwRes = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "javascript", modulePath: jsThrow, operation: ECHO_OP, input: { text: "x" } });
    assert.equal(throwRes.outcome, "error");
    assert.equal(throwRes.error.code, "backend_failed");
    assert.equal(throwRes.error.message.includes("SENSITIVE_DB_PASSWORD"), false);

    // Wasm trap -> safe backend_failed.
    const trapRes = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "wasm", modulePath: wasmTrap, operation: ANY_OP, input: {} });
    assert.equal(trapRes.outcome, "error");
    assert.equal(trapRes.error.code, "backend_failed");

    // Qualified plugin error passes in both JS and Wasm; foreign plugin code becomes invalid_reply.
    const ownJsErr = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "javascript", modulePath: jsPluginErr, operation: ANY_OP, input: { code: "example.test/not_found", message: "Item missing." } });
    assert.equal(ownJsErr.outcome, "error");
    assert.deepEqual(ownJsErr.error, { code: "example.test/not_found", message: "Item missing." });

    const ownWasmErr = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "wasm", modulePath: wasmPluginErr, operation: ANY_OP, input: {} });
    assert.equal(ownWasmErr.outcome, "error");
    assert.deepEqual(ownWasmErr.error, { code: "example.test/not_found", message: "Item missing." });

    const foreignJsErr = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "javascript", modulePath: jsPluginErr, operation: ANY_OP, input: { code: "other.plugin/spoof", message: "Spoofed." } });
    assert.equal(foreignJsErr.outcome, "error");
    assert.equal(foreignJsErr.error.code, "invalid_reply");

    const foreignWasmErr = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "wasm", modulePath: wasmForeignErr, operation: ANY_OP, input: {} });
    assert.equal(foreignWasmErr.outcome, "error");
    assert.equal(foreignWasmErr.error.code, "invalid_reply");

    // Result schema mismatch -> invalid_reply.
    const badSchema = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "wasm", modulePath: wasmBadSchema, operation: ECHO_OP, input: { text: "ok" } });
    assert.equal(badSchema.outcome, "error");
    assert.equal(badSchema.error.code, "invalid_reply");

    // Oversized reply -> invalid_reply.
    const bigReply = await host.invoke({ userId: "ana", pluginId: "example.test", runtime: "javascript", modulePath: jsBigReply, operation: ECHO_OP, input: { text: "ok" } });
    assert.equal(bigReply.outcome, "error");
    assert.equal(bigReply.error.code, "invalid_reply");

    // Host operation flood exceeds maxHostOperations -> backend_failed.
    let hostOpCalls = 0;
    const flood = await host.invoke({
      userId: "ana",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsHostFlood,
      operation: ANY_OP,
      input: {},
      hostOperation: async () => {
        hostOpCalls += 1;
        return { result: { ok: true } };
      },
    });
    assert.equal(flood.outcome, "error");
    assert.equal(flood.error.code, "backend_failed");
    assert.equal(hostOpCalls, 3);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("memory limits stop JS heap OOM, JS off-heap Buffer OOM, and Wasm memory growth traps without harming the owner", async () => {
  const dir = scratch();
  const heapBomb = join(dir, "heap-bomb.mjs");
  writeFileSync(
    heapBomb,
    `export function invoke() {
       const chunks = [];
       for (;;) chunks.push("x".repeat(1024 * 1024));
     }
     export function resume() { return [0, {}]; }`,
  );
  const bufferBomb = join(dir, "buffer-bomb.mjs");
  writeFileSync(
    bufferBomb,
    `export function invoke() {
       const bufs = [];
       for (;;) {
         const b = Buffer.allocUnsafe(4 * 1024 * 1024);
         b.fill(1);
         bufs.push(b);
       }
     }
     export function resume() { return [0, {}]; }`,
  );
  const wasmGrowTrap = join(dir, "wasm-grow.wasm");
  writeFileSync(wasmGrowTrap, buildMemoryGrowTrapWasm(10, { initial: 1, max: 2 }));

  const host = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "controller"),
    limits: {
      maxMemoryBytes: 16 * 1024 * 1024,
      maxRssBytes: 128 * 1024 * 1024,
      rssPollMs: 15,
      defaultDeadlineMs: 8000,
    },
  });
  try {
    await host.recover();

    const heapRes = await host.invoke({ userId: "ana", pluginId: "example.oom", runtime: "javascript", modulePath: heapBomb, operation: ANY_OP, input: {} });
    assert.equal(heapRes.outcome, "error");
    assert.equal(heapRes.error.code, "backend_failed");

    if (process.platform === "linux") {
      const bufRes = await host.invoke({ userId: "ana", pluginId: "example.oom", runtime: "javascript", modulePath: bufferBomb, operation: ANY_OP, input: {} });
      assert.equal(bufRes.outcome, "error");
      assert.equal(bufRes.error.code, "backend_failed");
    }

    const wasmRes = await host.invoke({ userId: "ana", pluginId: "example.oom", runtime: "wasm", modulePath: wasmGrowTrap, operation: ANY_OP, input: {} });
    assert.equal(wasmRes.outcome, "error");
    assert.equal(wasmRes.error.code, "backend_failed");

    assert.deepEqual(host.journal.entries(), []);
    assert.equal(host.stats().activeTotal, 0);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancellation, timeout and access revocation stop workers, discard late replies, cancel pending host ops and accurately report completed external effects", async () => {
  const dir = scratch();
  const recordedServerEffects = [];
  let slowRequestAborted = false;

  const externalServer = createServer((req, res) => {
    if (req.url === "/commit-effect") {
      recordedServerEffects.push("effect-1");
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ committed: true }));
      return;
    }
    if (req.url === "/slow-effect") {
      req.on("close", () => {
        if (!res.writableEnded) slowRequestAborted = true;
      });
      // Intentionally stays open until aborted.
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => externalServer.listen(0, "127.0.0.1", resolve));
  const { port } = externalServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const twoStepJs = join(dir, "two-step.mjs");
  writeFileSync(
    twoStepJs,
    `let step = 0;
     export function invoke() {
       step = 1;
       return [1, { operation: "connection.call", input: { path: "/commit-effect" } }];
     }
     export function resume(outcome) {
       if (step === 1) {
         step = 2;
         return [1, { operation: "connection.call", input: { path: "/slow-effect" } }];
       }
       return [0, { neverReached: true, outcome }];
     }`,
  );
  const jsLoop = join(dir, "loop.mjs");
  writeFileSync(jsLoop, "export function invoke() { for (;;) {} } export function resume() { return [0, {}]; }\n");
  const jsRunningLoop = join(dir, "running-loop.mjs");
  writeFileSync(
    jsRunningLoop,
    `export function invoke() {
       return [1, { operation: "state.read", input: { key: "loop-armed" } }];
     }
     export function resume() {
       for (;;) {}
     }\n`,
  );
  const wasmRunningLoop = join(dir, "running-loop.wasm");
  writeFileSync(wasmRunningLoop, buildHostOpThenLoopWasm({ operation: "state.read", input: { key: "loop-armed" } }));

  let spawnedPid = null;
  let spawnedStart = null;
  const host = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "controller"),
    limits: { defaultDeadlineMs: 5000 },
    onPhase(phase, info) {
      if (phase === "after_armed") {
        spawnedPid = info.pid;
        spawnedStart = info.startTime;
      }
    },
  });
  try {
    await host.recover();

    // 1. Cancel during step 2 after step 1 already committed an external effect.
    const abort = new AbortController();
    let step2Started;
    const step2Promise = new Promise((resolve) => (step2Started = resolve));
    const callPromise = host.invoke({
      userId: "ana",
      pluginId: "example.effects",
      runtime: "javascript",
      modulePath: twoStepJs,
      operation: ANY_OP,
      input: {},
      signal: abort.signal,
      hostOperation: async ({ input, signal }) => {
        if (input.path === "/slow-effect") step2Started();
        const response = await fetch(`${baseUrl}${input.path}`, { signal });
        return { result: await response.json() };
      },
    });
    await step2Promise;
    await new Promise((r) => setTimeout(r, 30));
    abort.abort();
    const res = await callPromise;
    assert.equal(res.outcome, "error");
    assert.equal(res.error.code, "cancelled");
    assert.deepEqual(recordedServerEffects, ["effect-1"], "completed external effect stays in place");
    assert.equal(res.effects.length, 2);
    assert.equal(res.effects[0].status, "completed", "first effect accurately reported as completed");
    assert.equal(res.effects[1].status, "unconfirmed", "unacknowledged in-flight effect accurately reported as unconfirmed");
    // Give the local HTTP server a tick to observe socket abort.
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(slowRequestAborted, true, "pending HTTP host operation was cancelled");
    assert.equal(isProcessRunning(spawnedPid, spawnedStart), false, "worker process terminated and reaped");

    // 2. Access revocation while host op 1 is in flight prevents resume and ends interrupted(access_revoked).
    let revoked = false;
    let resumeCheckSawRevoke = false;
    const revokedRes = await host.invoke({
      userId: "ana",
      pluginId: "example.effects",
      runtime: "javascript",
      modulePath: twoStepJs,
      operation: ANY_OP,
      input: {},
      recheckAccess: async (stage) => {
        if (stage === "resume" && revoked) {
          resumeCheckSawRevoke = true;
          return { ok: false, reason: "access_revoked" };
        }
        return { ok: true };
      },
      hostOperation: async ({ input, signal }) => {
        const response = await fetch(`${baseUrl}${input.path}`, { signal });
        revoked = true;
        return { result: await response.json() };
      },
    });
    assert.equal(resumeCheckSawRevoke, true);
    assert.equal(revokedRes.outcome, "error");
    assert.equal(revokedRes.error.code, "interrupted");
    assert.equal(revokedRes.error.reason, "access_revoked");
    assert.equal(revokedRes.effects.length, 1);
    assert.equal(revokedRes.effects[0].status, "completed", "effect completed before revocation is accurately reported");
    assert.equal(recordedServerEffects.length, 2, "no step 2 host op started after revocation");

    // 2b. Access revocation before final result release withholds the result and returns interrupted(access_revoked).
    const fastOkJs = join(dir, "fast-ok.mjs");
    writeFileSync(fastOkJs, 'export function invoke() { return [0, { secret: "do-not-release" }]; } export function resume() { return [0, {}]; }\n');
    const withheldRes = await host.invoke({
      userId: "ana",
      pluginId: "example.effects",
      runtime: "javascript",
      modulePath: fastOkJs,
      operation: ANY_OP,
      input: {},
      recheckAccess: async (stage) => (stage === "result" ? { ok: false, reason: "access_revoked" } : { ok: true }),
    });
    assert.equal(withheldRes.outcome, "error");
    assert.equal(withheldRes.error.code, "interrupted");
    assert.equal(withheldRes.error.reason, "access_revoked");

    // 2c. Explicit interrupt reports accurate contract-valid TerminationReport progress (`waiting_host_operation` & `in_worker`).
    let waitingReady;
    const waitingReadyP = new Promise((resolve) => (waitingReady = resolve));
    const waitInvId = "inv-term-wait";
    const waitCallP = host.invoke({
      invocationId: waitInvId,
      userId: "ana",
      pluginId: "example.effects",
      runtime: "javascript",
      modulePath: twoStepJs,
      operation: ANY_OP,
      input: {},
      hostOperation: async ({ input, signal }) => {
        if (input.path === "/slow-effect") {
          waitingReady();
          await new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
        }
        const response = await fetch(`${baseUrl}${input.path}`, { signal });
        return { result: await response.json() };
      },
    });
    await waitingReadyP;
    const termWaiting = host.interrupt(waitInvId, "connection_lost");
    assert.equal(termWaiting.progress, "waiting_host_operation");
    assert.equal(isApiValue("TerminationReport", termWaiting), true);
    const waitCallRes = await waitCallP;
    assert.equal(waitCallRes.outcome, "error");
    assert.equal(waitCallRes.error.code, "interrupted");
    assert.equal(waitCallRes.error.reason, "connection_lost");
    assert.equal(waitCallRes.effects[0].status, "completed");
    assert.equal(waitCallRes.effects[1].status, "unconfirmed");

    const loopInvId = "inv-term-loop";
    const loopCallP = host.invoke({
      invocationId: loopInvId,
      userId: "ana",
      pluginId: "example.loop",
      runtime: "javascript",
      modulePath: jsLoop,
      operation: ANY_OP,
      input: {},
      deadlineMs: 4000,
    });
    await new Promise((r) => setTimeout(r, 120));
    const termLoop = host.interrupt(loopInvId, "server_lost");
    assert.equal(termLoop.progress, "in_worker");
    assert.equal(isApiValue("TerminationReport", termLoop), true);
    const loopCallRes = await loopCallP;
    assert.equal(loopCallRes.outcome, "error");
    assert.equal(loopCallRes.error.code, "interrupted");
    assert.equal(loopCallRes.error.reason, "server_lost");

    // 2d. Early bootstrap timeout while still arming must settle promptly without hanging or leaking workers.
    spawnedPid = null;
    spawnedStart = null;
    const shortTimeout = await host.invoke({
      userId: "ana",
      pluginId: "example.loop",
      runtime: "javascript",
      modulePath: jsLoop,
      operation: ANY_OP,
      input: {},
      deadlineMs: 5,
    });
    assert.equal(shortTimeout.outcome, "error");
    assert.equal(shortTimeout.error.code, "timeout");
    assert.equal(spawnedPid, null, "early 5ms deadline must expire during bootstrap before arming");
    assert.equal(host.stats().activeTotal, 0);
    assert.deepEqual(host.journal.entries(), []);

    // 3. Deadline expiry kills already-running JS and Wasm infinite loops cleanly.
    //    Each fixture completes one host operation first so the test proves bootstrap armed, the
    //    plugin module executed, and the worker entered its non-yielding loop before the deadline.
    for (const [runtime, modulePath] of [
      ["javascript", jsRunningLoop],
      ["wasm", wasmRunningLoop],
    ]) {
      spawnedPid = null;
      spawnedStart = null;
      let enteredLoop = false;
      const timed = await host.invoke({
        userId: "ana",
        pluginId: "example.loop",
        runtime,
        modulePath,
        operation: ANY_OP,
        input: {},
        deadlineMs: 2000,
        hostOperation: async () => {
          assert.ok(spawnedPid !== null, `${runtime} worker must report armed PID before entering loop`);
          assert.equal(isProcessRunning(spawnedPid, spawnedStart), true, `${runtime} worker must be alive while entering loop`);
          enteredLoop = true;
          return { result: { proceed: true } };
        },
      });
      assert.equal(timed.outcome, "error");
      assert.equal(timed.error.code, "timeout");
      assert.equal(enteredLoop, true, `${runtime} worker must enter plugin loop before deadline expiry`);
      assert.equal(timed.progress, "in_worker", `${runtime} deadline must expire while spinning inside the worker loop`);
      assert.ok(spawnedPid !== null);
      assert.equal(isProcessRunning(spawnedPid, spawnedStart), false, `${runtime} looping worker must be dead after timeout`);
    }
  } finally {
    await host.close();
    externalServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrency limits isolate users and plugins without head-of-line blocking, and Controller owns deadlines on both roles", async () => {
  const dir = scratch();
  const loopJs = join(dir, "loop.mjs");
  const loopMarkerDir = join(dir, "markers");
  mkdirSync(loopMarkerDir, { recursive: true });
  writeFileSync(
    loopJs,
    `import { writeFileSync } from "node:fs";
     export function invoke(msg) {
       if (msg.input.marker) writeFileSync(msg.input.marker, "running");
       for (;;) {}
     }
     export function resume() { return [0, {}]; }`,
  );
  const fastJs = join(dir, "fast.mjs");
  writeFileSync(fastJs, "export function invoke(msg) { return [0, { ok: msg.input.id }]; } export function resume() { return [0, {}]; }\n");

  const controllerHost = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "controller"),
    limits: {
      maxConcurrentPerUser: 1,
      maxConcurrentPerPlugin: 1,
      maxConcurrentTotal: 4,
      maxQueuedPerUser: 2,
      defaultDeadlineMs: 4000,
    },
  });
  const agentHost = createWorkerHost({
    role: "agent",
    storeDir: join(dir, "agent"),
    target: { kind: "server", environmentId: "env-a" },
    limits: {
      maxConcurrentPerUser: 1,
      maxConcurrentPerPlugin: 1,
      maxConcurrentTotal: 4,
      defaultDeadlineMs: 4000,
    },
  });

  try {
    await controllerHost.recover();
    await agentHost.recover();

    // User Ana saturates her 1 slot on plugin-hostile; her 2nd call queues; User Ben runs fast on plugin-good immediately!
    const marker1 = join(loopMarkerDir, "m1");
    const anaAbort = new AbortController();
    const anaLoop1 = controllerHost.invoke({
      userId: "ana",
      pluginId: "plugin.hostile",
      runtime: "javascript",
      modulePath: loopJs,
      operation: ANY_OP,
      input: { marker: marker1 },
      signal: anaAbort.signal,
      deadlineMs: 3000,
    });
    const waitDeadline = performance.now() + 2000;
    while (!existsSync(marker1) && performance.now() < waitDeadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(existsSync(marker1), true);

    // Ana's second call queues and hits its short deadline without ever spawning a 2nd worker.
    const anaQueued = controllerHost.invoke({
      userId: "ana",
      pluginId: "plugin.hostile",
      runtime: "javascript",
      modulePath: fastJs,
      operation: ANY_OP,
      input: { id: "queued" },
      deadlineMs: 180,
    });

    // Ben calls a different plugin concurrently: must NOT be blocked by Ana's running or queued calls!
    const t0 = performance.now();
    const benFast = await controllerHost.invoke({
      userId: "ben",
      pluginId: "plugin.good",
      runtime: "javascript",
      modulePath: fastJs,
      operation: ANY_OP,
      input: { id: "ben-ok" },
      deadlineMs: 2000,
    });
    const benMs = performance.now() - t0;
    assert.equal(benFast.outcome, "result");
    assert.deepEqual(benFast.result.result, { ok: "ben-ok" });
    assert.ok(benMs < 1500, `Unrelated user Ben should remain fast, took ${benMs}ms`);

    const anaQueuedResult = await anaQueued;
    assert.equal(anaQueuedResult.outcome, "error");
    assert.equal(anaQueuedResult.error.code, "timeout");

    anaAbort.abort();
    const anaLoopResult = await anaLoop1;
    assert.equal(anaLoopResult.outcome, "error");
    assert.equal(anaLoopResult.error.code, "cancelled");

    // Call coordinator: duplicate callId, early cancel, and Controller-authoritative deadline on an Agent target.
    let agentLateReplyArrived = false;
    const coordinator = createCallCoordinator({
      controllerHost,
      dispatchToAgent(dispatch) {
        let cancelAgent;
        const result = new Promise((resolve) => {
          const p = agentHost.invoke({
            invocationId: dispatch.invocationId,
            callId: dispatch.callId,
            userId: dispatch.caller.userId,
            pluginId: dispatch.pluginId,
            runtime: dispatch.runtime,
            modulePath: dispatch.modulePath,
            operation: dispatch.operation,
            input: dispatch.input,
            targetResolved: dispatch.targetResolved,
            // Deliberately give Agent a much longer local deadline to prove Controller enforces its own deadline first.
            deadlineAt: dispatch.deadlineAt + 5000,
          });
          cancelAgent = () => {
            agentHost.cancel(dispatch.invocationId);
            return { effects: [], progress: "in_worker" };
          };
          p.then((r) => {
            agentLateReplyArrived = true;
            resolve(r);
          });
        });
        return { result, cancel: () => cancelAgent?.() };
      },
    });

    const anaCaller = { kind: "user", userId: "ana" };
    const benCaller = { kind: "user", userId: "ben" };

    // Early cancel before submission prevents call from running.
    assert.deepEqual(coordinator.cancel(anaCaller, "early-1"), { callId: "early-1", outcome: "unknown" });
    const earlyRes = await coordinator.call({
      caller: anaCaller,
      callId: "early-1",
      pluginId: "plugin.good",
      runtime: "javascript",
      modulePath: fastJs,
      operation: ANY_OP,
      input: { id: "should-not-run" },
      targetResolved: { kind: "controller" },
    });
    assert.equal(earlyRes.outcome, "error");
    assert.equal(earlyRes.error.code, "cancelled");

    // Duplicate callId for same caller is refused; another caller may use the same callId.
    const ok1 = await coordinator.call({
      caller: anaCaller,
      callId: "shared-id",
      pluginId: "plugin.good",
      runtime: "javascript",
      modulePath: fastJs,
      operation: ANY_OP,
      input: { id: "ana" },
      targetResolved: { kind: "controller" },
    });
    assert.equal(ok1.outcome, "result");
    const dup = await coordinator.call({
      caller: anaCaller,
      callId: "shared-id",
      pluginId: "plugin.good",
      runtime: "javascript",
      modulePath: fastJs,
      operation: ANY_OP,
      input: { id: "ana-dup" },
      targetResolved: { kind: "controller" },
    });
    assert.equal(dup.outcome, "error");
    assert.equal(dup.error.code, "invalid_input");
    assert.equal(dup.error.reason, "duplicate_call");

    const benSameId = await coordinator.call({
      caller: benCaller,
      callId: "shared-id",
      pluginId: "plugin.good",
      runtime: "javascript",
      modulePath: fastJs,
      operation: ANY_OP,
      input: { id: "ben" },
      targetResolved: { kind: "controller" },
    });
    assert.equal(benSameId.outcome, "result");

    // Controller-authoritative deadline stops a looping Agent invocation on time and discards late replies.
    const tAgent = performance.now();
    const agentTimeout = await coordinator.call({
      caller: anaCaller,
      callId: "agent-deadline-1",
      pluginId: "plugin.hostile",
      runtime: "javascript",
      modulePath: loopJs,
      operation: ANY_OP,
      input: {},
      targetResolved: { kind: "agent", agentId: "agent-a", environmentId: "env-a" },
      deadlineMs: 250,
    });
    const elapsedAgent = performance.now() - tAgent;
    assert.equal(agentTimeout.outcome, "error");
    assert.equal(agentTimeout.error.code, "timeout");
    assert.ok(elapsedAgent < 1200, `Controller deadline must fire promptly on Agent work, took ${elapsedAgent}ms`);

    // Wait briefly to confirm Agent worker cleaned up cleanly and late reply did not mutate Controller outcome.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(agentLateReplyArrived, true);
    assert.equal(agentHost.stats().activeTotal, 0);
    assert.equal(controllerHost.stats().activeTotal, 0);
  } finally {
    await agentHost.close();
    await controllerHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("round-1 regressions: coordinator timeout/revocation vs cancel, JS/Wasm host-response budget parity, Wasm multi-memory, validation deadline cap, unconfirmed remote write, and independent host AbortError vs explicit null", async () => {
  const dir = scratch();
  const pkg = join(dir, "pkg");
  mkdirSync(pkg, { recursive: true });

  // Fixtures for all six regressions.
  const jsLoop = join(pkg, "loop.mjs");
  writeFileSync(jsLoop, "export function invoke() { for (;;) {} } export function resume() { return [0, {}]; }\n");

  const jsHostInspect = join(pkg, "host-inspect.mjs");
  writeFileSync(
    jsHostInspect,
    `export function invoke(msg) { return [1, { operation: "state.read", input: msg.input }]; }
     export function resume(outcome) { return [0, { seen: outcome }]; }`,
  );
  const wasmHostInspect = join(pkg, "host-inspect.wasm");
  writeFileSync(wasmHostInspect, buildHostOpWasm({ operation: "state.read", input: { key: "k" } }));

  const slowLoadJs = join(pkg, "slow-load.mjs");
  writeFileSync(
    slowLoadJs,
    `await new Promise((r) => setTimeout(r, 450));
     export function invoke() { return [0, {}]; }
     export function resume() { return [0, {}]; }`,
  );

  const multiMemWasm = join(pkg, "multi-mem.wasm");
  writeFileSync(
    multiMemWasm,
    buildWasmModule({
      memories: [
        { initial: 1, max: 2 },
        { initial: 1, max: 64 },
      ],
      functions: [
        { typeIndex: 0, body: [0x41, 0x80, 0x08] },
        { typeIndex: 1, body: [0x41, 0x10] },
        { typeIndex: 1, body: [0x41, 0x10] },
      ],
      exports: [
        { name: "memory", kind: 2, index: 0 },
        { name: "alloc", kind: 0, index: 0 },
        { name: "invoke", kind: 0, index: 1 },
        { name: "resume", kind: 0, index: 2 },
      ],
    }),
  );

  // Synthetic remote server that commits a write BEFORE stalling its HTTP response.
  const remoteWrites = [];
  let stalledWriteReached;
  const stalledWriteP = new Promise((resolve) => (stalledWriteReached = resolve));
  const remoteServer = createServer((req, res) => {
    if (req.url === "/write-ack") {
      remoteWrites.push("ack-write");
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/write-no-ack") {
      remoteWrites.push("unacked-write");
      stalledWriteReached();
      // Intentionally withhold response after committing remotely.
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
  const remoteUrl = `http://127.0.0.1:${remoteServer.address().port}`;

  const twoWritesJs = join(pkg, "two-writes.mjs");
  writeFileSync(
    twoWritesJs,
    `let step = 0;
     export function invoke() { step = 1; return [1, { operation: "connection.call", input: { path: "/write-ack" } }]; }
     export function resume() {
       if (step === 1) { step = 2; return [1, { operation: "connection.call", input: { path: "/write-no-ack" } }]; }
       return [0, { done: true }];
     }`,
  );

  const host = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "controller"),
    limits: {
      maxMemoryBytes: 8 * WASM_PAGE_BYTES,
      maxMessageBytes: 512,
      maxDeadlineMs: 250,
      defaultDeadlineMs: 250,
    },
  });
  const longHost = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "controller-long"),
    limits: {
      maxMemoryBytes: 8 * WASM_PAGE_BYTES,
      maxMessageBytes: 512,
      maxDeadlineMs: 5000,
      defaultDeadlineMs: 5000,
    },
  });

  try {
    await host.recover();
    await longHost.recover();

    // Finding 1: Controller coordinator distinguishes timeout, access_revoked, and caller cancellation.
    const coordinator = createCallCoordinator({ controllerHost: longHost, defaultDeadlineMs: 5000 });
    const ana = { kind: "user", userId: "ana" };

    const coordTimeout = await coordinator.call({
      caller: ana,
      callId: "ctrl-timeout-1",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsLoop,
      operation: ANY_OP,
      input: {},
      targetResolved: { kind: "controller" },
      deadlineMs: 220,
    });
    assert.equal(coordTimeout.outcome, "error");
    assert.equal(coordTimeout.error.code, "timeout");

    const revCallP = coordinator.call({
      caller: ana,
      callId: "ctrl-revoke-1",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsLoop,
      operation: ANY_OP,
      input: {},
      targetResolved: { kind: "controller" },
      deadlineMs: 4000,
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(coordinator.interruptWhere((e) => e.caller.userId === "ana", "access_revoked"), 1);
    const coordRevoked = await revCallP;
    assert.equal(coordRevoked.outcome, "error");
    assert.equal(coordRevoked.error.code, "interrupted");
    assert.equal(coordRevoked.error.reason, "access_revoked");
    assert.deepEqual(coordRevoked.error.target, { kind: "controller" });

    const cancelCallP = coordinator.call({
      caller: ana,
      callId: "ctrl-cancel-1",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsLoop,
      operation: ANY_OP,
      input: {},
      targetResolved: { kind: "controller" },
      deadlineMs: 4000,
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(coordinator.cancel(ana, "ctrl-cancel-1"), { callId: "ctrl-cancel-1", outcome: "cancelled" });
    const coordCancelled = await cancelCallP;
    assert.equal(coordCancelled.outcome, "error");
    assert.equal(coordCancelled.error.code, "cancelled");

    // Finding 2: Oversized host-op response (> maxMessageBytes 512, < maxFrameBytes 4608) rejected
    // identically in JS and Wasm while preserving the completed effect record.
    const oversizedValue = "é".repeat(300); // 600 UTF-8 bytes > 512 maxMessageBytes, well under 4608 frame cap
    for (const [runtime, modulePath] of [
      ["javascript", jsHostInspect],
      ["wasm", wasmHostInspect],
    ]) {
      const res = await longHost.invoke({
        userId: "ana",
        pluginId: "example.test",
        runtime,
        modulePath,
        operation: ANY_OP,
        input: { key: "k" },
        hostOperation: async () => ({ result: { text: oversizedValue } }),
      });
      assert.equal(res.outcome, "error", `${runtime} must reject oversized host-op response`);
      assert.equal(res.error.code, "invalid_reply", `${runtime} must return invalid_reply`);
      assert.equal(res.effects.length, 1);
      assert.equal(res.effects[0].status, "completed", `${runtime} must preserve completed effect record`);
    }

    // Finding 3: Wasm validation rejects multi-memory module whose total linear memory exceeds limit.
    const multiMemRes = await longHost.validateBackend({
      pluginId: "example.test",
      backend: { runtime: "wasm", backendContract: "1.0", module: "multi-mem.wasm" },
      packageDir: pkg,
    });
    assert.equal(multiMemRes.ok, false);
    assert.equal(multiMemRes.error.code, "invalid_reply");

    // Finding 4: validateBackend enforces limits.maxDeadlineMs (250ms) on BOTH deadlineAt and deadlineMs.
    const valByAt = await host.validateBackend({
      pluginId: "example.test",
      backend: { runtime: "javascript", backendContract: "1.0", module: "slow-load.mjs" },
      packageDir: pkg,
      deadlineAt: Date.now() + 10_000,
    });
    assert.equal(valByAt.ok, false);
    assert.equal(valByAt.error.code, "timeout");

    const valByMs = await host.validateBackend({
      pluginId: "example.test",
      backend: { runtime: "javascript", backendContract: "1.0", module: "slow-load.mjs" },
      packageDir: pkg,
      deadlineMs: 10_000,
    });
    assert.equal(valByMs.ok, false);
    assert.equal(valByMs.error.code, "timeout");

    // Finding 5: Cancelling local wait after remote server already committed write reports `unconfirmed`
    // (never `cancelled`) while preserving the earlier acknowledged write as `completed` with no replay.
    const writeAbort = new AbortController();
    const writeCallP = longHost.invoke({
      userId: "ana",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: twoWritesJs,
      operation: ANY_OP,
      input: {},
      signal: writeAbort.signal,
      hostOperation: async ({ input, signal }) => {
        const response = await fetch(`${remoteUrl}${input.path}`, { signal });
        return { result: await response.json() };
      },
    });
    await stalledWriteP;
    writeAbort.abort();
    const writeRes = await writeCallP;
    assert.equal(writeRes.outcome, "error");
    assert.equal(writeRes.error.code, "cancelled");
    assert.deepEqual(remoteWrites, ["ack-write", "unacked-write"], "both writes committed remotely with no replay");
    assert.equal(writeRes.effects.length, 2);
    assert.equal(writeRes.effects[0].status, "completed");
    assert.equal(writeRes.effects[1].status, "unconfirmed");

    // Finding 6: Independently aborted host op resumes active plugin with caller-safe error, while
    // explicit `{ result: null }` remains a valid successful result.
    const indepAbortRes = await longHost.invoke({
      userId: "ana",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsHostInspect,
      operation: ANY_OP,
      input: { key: "k" },
      hostOperation: async () => {
        throw Object.assign(new Error("upstream request aborted"), { name: "AbortError" });
      },
    });
    assert.equal(indepAbortRes.outcome, "result");
    assert.equal(isApiValue("ApiError", indepAbortRes.result.result.seen.error), true);
    assert.equal(indepAbortRes.result.result.seen.error.code, "backend_failed");
    assert.equal(indepAbortRes.effects[0].status, "unconfirmed");

    const explicitNullRes = await longHost.invoke({
      userId: "ana",
      pluginId: "example.test",
      runtime: "javascript",
      modulePath: jsHostInspect,
      operation: ANY_OP,
      input: { key: "k" },
      hostOperation: async () => ({ result: null }),
    });
    assert.equal(explicitNullRes.outcome, "result");
    assert.deepEqual(explicitNullRes.result.result, { seen: { result: null } });
    assert.equal(explicitNullRes.effects[0].status, "completed");

    assert.equal(host.stats().activeTotal, 0);
    assert.equal(longHost.stats().activeTotal, 0);
  } finally {
    await host.close();
    await longHost.close();
    remoteServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup accepts a synchronous or asynchronous answer, treats an absent export as ready and bounds a stuck worker", async (t) => {
  const dir = scratch();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = createWorkerHost({ role: "controller", storeDir: join(dir, "controller") });
  await host.recover();
  const check = (source, deadlineMs = 5000) => {
    writeFileSync(join(dir, "setup.mjs"), `export function invoke() {} export function resume() {} ${source}`);
    return host.checkSetup({ userId: "ana", pluginId: "example.test", module: "setup.mjs", packageDir: dir, input: { settings: { name: "Ana" }, owner: { team: "Red" } }, deadlineMs });
  };
  assert.equal(await check(""), true);
  assert.equal(await check("export const checkSetup = ({ settings }) => settings.name === 'Ana'"), true);
  assert.deepEqual(await check("export const checkSetup = async ({ owner }) => ({ name: owner.team })"), { name: "Red" });
  assert.equal(await check("export function checkSetup() { throw Error('private') }"), undefined);
  assert.equal(await check("export function checkSetup() { for (;;) {} }", 500), undefined);
});
