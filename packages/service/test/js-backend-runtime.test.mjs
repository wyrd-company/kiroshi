// Unit and integration tests for the Kiroshi JavaScript backend runtime adapter (Task 16):
// synchronous step protocol, yield/resume for async host actions, input/output validation,
// safe handling of exceptions, promises/thenables and malformed responses, worker startup/shutdown
// checks during module initialization, cancelling looping load & execution, and limit exhaustion
// alongside another active caller.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createPluginManager, createPluginRunner } from "../src/plugins/index.mjs";
import {
  classifyStepReply,
  createJsAdapter,
  createWorkerHost,
  JsContractError,
  loadJsBackend,
  normalizeJsStepReply,
} from "../src/runtime/index.mjs";

const FIXTURE_DIR = fileURLToPath(new URL("./fixtures/synthetic-js-plugin", import.meta.url));
const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-js-rt-"));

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

test("JS adapter rejects missing, async, generator exports, promises, nested thenables, non-JSON and malformed replies", async () => {
  const dir = scratch();
  try {
    const cases = [
      ["missing.mjs", "export function invoke() { return [0, {}]; }\n", "missing_export"],
      ["nonfn.mjs", "export const invoke = 123; export const resume = () => [0, {}];\n", "missing_export"],
      ["async.mjs", "export async function invoke() { return [0, {}]; } export function resume() { return [0, {}]; }\n", "async_export"],
      ["gen.mjs", "export function* invoke() { yield [0, {}]; } export function resume() { return [0, {}]; }\n", "async_export"],
    ];
    for (const [file, code, expectedCode] of cases) {
      const p = join(dir, file);
      writeFileSync(p, code);
      const loaded = await loadJsBackend(p);
      assert.equal(loaded.ok, false);
      assert.equal(loaded.code, expectedCode);
      await assert.rejects(
        createJsAdapter(p, { maxMessageBytes: 4096 }),
        (err) => err instanceof JsContractError && err.code === expectedCode,
      );
    }

    // Direct reply normalization edge cases.
    assert.deepEqual(normalizeJsStepReply(Promise.resolve([0, {}]), 1024), { kind: "invalid", reason: "returned_promise" });
    assert.deepEqual(normalizeJsStepReply({ then() {} }, 1024), { kind: "invalid", reason: "returned_promise" });
    assert.deepEqual(normalizeJsStepReply([0, { nested: Promise.resolve(1) }], 1024), { kind: "invalid", reason: "returned_promise" });
    assert.deepEqual(normalizeJsStepReply([0], 1024), { kind: "invalid", reason: "invalid_tuple" });
    assert.deepEqual(normalizeJsStepReply([3, {}], 1024), { kind: "invalid", reason: "invalid_tag" });
    assert.deepEqual(normalizeJsStepReply([0, undefined], 1024), { kind: "invalid", reason: "non_json_payload" });
    assert.deepEqual(normalizeJsStepReply([0, 42n], 1024), { kind: "invalid", reason: "non_json_payload" });
    assert.deepEqual(normalizeJsStepReply([0, Number.NaN], 1024), { kind: "invalid", reason: "non_json_payload" });
    const cyclic = {};
    cyclic.self = cyclic;
    assert.deepEqual(normalizeJsStepReply([0, cyclic], 1024), { kind: "invalid", reason: "non_json_payload" });
    assert.deepEqual(normalizeJsStepReply([0, { s: "x".repeat(200) }], 64), { kind: "invalid", reason: "message_too_large" });

    assert.equal(classifyStepReply(1, { operation: "unknown.op", input: {} }).type, "invalid");
    assert.equal(classifyStepReply(1, { operation: "state.read", input: {}, extra: 1 }).type, "invalid");
    assert.equal(classifyStepReply(2, { code: "a/b" }).type, "invalid");
    assert.equal(classifyStepReply(0, { ok: true }).type, "result");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approved packed JS backend runs synchronous steps, multi-step yield/resume, error resume, schema checks and host-op gating", async () => {
  const dir = scratch();
  const workerHost = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  try {
    await workerHost.recover();
    const manager = createPluginManager({
      storeDir: join(dir, "plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost,
    });

    const staged = await manager.stagePackage(OWNER, { kind: "local", directory: FIXTURE_DIR });
    await manager.trustAndPin(OWNER, { stagedId: staged.stagedId });
    manager.grantUserAccess(USER_BEN, { userId: "ben", pluginId: "example.conformance", access: ["state.read", "state.write"] });

    const kv = new Map([["café-key", "stored:café 🚀"]]);
    const runner = createPluginRunner({
      pluginManager: manager,
      workerHost,
      getControllerModel: () => ({
        revision: 1,
        owners: ["ana"],
        controller: { runtime: CONTROLLER_RUNTIME, reach: ["controller"], active: [{ pluginId: "example.conformance", version: "1.0.0" }] },
        confirmedReach: {},
        plugins: manager.toControllerPlugins(),
        policies: [{ name: "team", plugins: ["example.conformance"] }],
        bindings: [{ id: "team:controller", policy: "team", selector: { kind: "controller" } }],
        agents: [],
        pairings: [],
        sessions: [],
      }),
      getUserEnabled: () => ["example.conformance"],
      hostHandlers: {
        "state.read": async ({ input }) => {
          if (input.key === "missing-key") return { error: { code: "not_found", message: "Key not found." } };
          return { result: { value: kv.get(input.key) ?? "" } };
        },
        "state.write": async ({ input }) => {
          kv.set(input.key, input.value);
          return { result: { ok: true } };
        },
      },
    });

    // Direct UTF-8 call.
    const direct = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "js-1", operation: "example.conformance/v1/echo", target: { kind: "controller" }, input: { mode: "direct", text: "café 日本語 🚀" } },
    });
    assert.equal(direct.outcome, "result");
    assert.deepEqual(direct.result.result, { text: "café 日本語 🚀", steps: 1 });

    // Yield for async state.read and resume with result.
    const yieldRes = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "js-2", operation: "example.conformance/v1/echo", target: { kind: "controller" }, input: { mode: "yield_read", text: "café-key" } },
    });
    assert.equal(yieldRes.outcome, "result");
    assert.deepEqual(yieldRes.result.result, { text: "stored:café 🚀", steps: 2 });

    // Multi-step yield (state.read -> state.write -> result).
    const multi = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "js-3", operation: "example.conformance/v1/echo", target: { kind: "controller" }, input: { mode: "multi_step", text: "café-key" } },
    });
    assert.equal(multi.outcome, "result");
    assert.deepEqual(multi.result.result, { text: "stored:café 🚀", steps: 3 });
    assert.equal(kv.get("last"), "stored:café 🚀");

    // Yield resumed with host error -> plugin returns qualified error.
    const hostErr = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "js-4", operation: "example.conformance/v1/echo", target: { kind: "controller" }, input: { mode: "yield_read", text: "missing-key" } },
    });
    assert.equal(hostErr.outcome, "error");
    assert.deepEqual(hostErr.error, { code: "example.conformance/host_error", message: "Key not found." });

    // Undeclared host operation (`thread.command`) is blocked before execution.
    const undeclared = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "js-5", operation: "example.conformance/v1/echo", target: { kind: "controller" }, input: { mode: "undeclared_host_op", text: "x" } },
    });
    assert.equal(undeclared.outcome, "error");
    assert.equal(undeclared.error.code, "interrupted");
    assert.equal(undeclared.error.reason, "access_revoked");

    // Bad input schema rejected before spawning a worker.
    const badIn = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "js-6", operation: "example.conformance/v1/echo", target: { kind: "controller" }, input: { mode: "direct", text: 42 } },
    });
    assert.equal(badIn.outcome, "error");
    assert.equal(badIn.error.code, "invalid_input");
    assert.equal(badIn.error.reason, "input_schema");

    // Bad result schema rejected as invalid_reply.
    const badOut = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "js-7", operation: "example.conformance/v1/echo", target: { kind: "controller" }, input: { mode: "bad_schema", text: "x" } },
    });
    assert.equal(badOut.outcome, "error");
    assert.equal(badOut.error.code, "invalid_reply");
  } finally {
    await workerHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker startup/shutdown checks bound JS module initialization (loops, top-level await, throws, process.exit) and cancellation while another caller continues", async () => {
  const dir = scratch();
  const pkgDir = join(dir, "hostile-js");
  mkdirSync(pkgDir, { recursive: true });

  writeFileSync(join(pkgDir, "init-loop.mjs"), "for (;;) {}\nexport function invoke() { return [0, {}]; } export function resume() { return [0, {}]; }\n");
  writeFileSync(join(pkgDir, "init-hang-await.mjs"), "await new Promise(() => {});\nexport function invoke() { return [0, {}]; } export function resume() { return [0, {}]; }\n");
  writeFileSync(join(pkgDir, "init-throw.mjs"), 'throw new Error("TOP_LEVEL_SECRET_KEY_XYZ");\n');
  writeFileSync(join(pkgDir, "init-exit.mjs"), "process.exit(0);\nexport function invoke() { return [0, {}]; } export function resume() { return [0, {}]; }\n");
  writeFileSync(join(pkgDir, "resume-promise.mjs"), `export function invoke() { return [1, { operation: "state.read", input: { key: "k" } }]; }\nexport function resume() { return Promise.resolve([0, {}]); }\n`);
  writeFileSync(join(pkgDir, "resume-throw.mjs"), `export function invoke() { return [1, { operation: "state.read", input: { key: "k" } }]; }\nexport function resume() { throw new Error("RESUME_SECRET_STACK"); }\n`);
  writeFileSync(join(pkgDir, "fast.mjs"), "export function invoke(m) { return [0, { ok: m.input.n }]; } export function resume() { return [0, {}]; }\n");

  const host = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "worker"),
    limits: { maxConcurrentPerUser: 1, maxConcurrentPerPlugin: 1, maxConcurrentTotal: 4, defaultDeadlineMs: 3000 },
  });
  const ANY_OP = { name: "ex.test/v1/run", pluginId: "ex.test", version: "1.0.0", input: { type: "object" }, result: {}, access: [], thread: "none" };

  try {
    await host.recover();

    // Cancel a looping module load via AbortController while another caller runs fast in parallel!
    const loadAbort = new AbortController();
    const loopingLoad = host.validateBackend({
      pluginId: "ex.loop-load",
      backend: { runtime: "javascript", backendContract: "1.0", module: "init-loop.mjs" },
      packageDir: pkgDir,
      signal: loadAbort.signal,
      deadlineMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 80));

    // Another active caller on a different plugin finishes cleanly while looping load is running.
    const otherCaller = await host.invoke({
      userId: "ben",
      pluginId: "ex.fast",
      runtime: "javascript",
      packageDir: pkgDir,
      modulePath: "fast.mjs",
      operation: ANY_OP,
      input: { n: 7 },
    });
    assert.equal(otherCaller.outcome, "result");
    assert.deepEqual(otherCaller.result.result, { ok: 7 });

    loadAbort.abort();
    const cancelledLoad = await loopingLoad;
    assert.equal(cancelledLoad.ok, false);
    assert.equal(cancelledLoad.error.code, "cancelled");

    // Top-level hanging await hits deadline cleanly.
    const awaitHang = await host.validateBackend({
      pluginId: "ex.hang",
      backend: { runtime: "javascript", backendContract: "1.0", module: "init-hang-await.mjs" },
      packageDir: pkgDir,
      deadlineMs: 250,
    });
    assert.equal(awaitHang.ok, false);
    assert.equal(awaitHang.error.code, "timeout");

    // Top-level throw withholds secret.
    const initThrow = await host.validateBackend({
      pluginId: "ex.throw",
      backend: { runtime: "javascript", backendContract: "1.0", module: "init-throw.mjs" },
      packageDir: pkgDir,
    });
    assert.equal(initThrow.ok, false);
    assert.equal(initThrow.error.code, "backend_failed");
    assert.equal(initThrow.error.message.includes("TOP_LEVEL_SECRET_KEY"), false);

    // Top-level process.exit(0) maps to backend_failed, never false pass.
    const initExit = await host.validateBackend({
      pluginId: "ex.exit",
      backend: { runtime: "javascript", backendContract: "1.0", module: "init-exit.mjs" },
      packageDir: pkgDir,
    });
    assert.equal(initExit.ok, false);
    assert.equal(initExit.error.code, "backend_failed");

    // Promise returned on resume -> invalid_reply; exception thrown on resume -> safe backend_failed.
    const promResume = await host.invoke({
      userId: "ana",
      pluginId: "ex.test",
      runtime: "javascript",
      packageDir: pkgDir,
      modulePath: "resume-promise.mjs",
      operation: ANY_OP,
      input: {},
      hostOperation: async () => ({ result: { ok: true } }),
    });
    assert.equal(promResume.outcome, "error");
    assert.equal(promResume.error.code, "invalid_reply");

    const throwResume = await host.invoke({
      userId: "ana",
      pluginId: "ex.test",
      runtime: "javascript",
      packageDir: pkgDir,
      modulePath: "resume-throw.mjs",
      operation: ANY_OP,
      input: {},
      hostOperation: async () => ({ result: { ok: true } }),
    });
    assert.equal(throwResume.outcome, "error");
    assert.equal(throwResume.error.code, "backend_failed");
    assert.equal(throwResume.error.message.includes("RESUME_SECRET_STACK"), false);

    assert.equal(host.stats().activeTotal, 0);
    assert.deepEqual(host.journal.entries(), []);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
