// Shared backend runtime conformance test suite verifying exact behavioral parity between
// the packed synthetic JavaScript package and the packed standalone Rust WebAssembly package
// across UTF-8 payloads, yield/resume, multi-step host operations, error propagation,
// foreign error rejection, undeclared host-op blocking, schema validation, and live revocation.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createPluginManager, createPluginRunner } from "../src/plugins/index.mjs";
import { createWorkerHost } from "../src/runtime/index.mjs";

const JS_FIXTURE = fileURLToPath(new URL("./fixtures/synthetic-js-plugin", import.meta.url));
const WASM_FIXTURE = fileURLToPath(new URL("./fixtures/synthetic-wasm-plugin", import.meta.url));
const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-conformance-"));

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

async function runConformanceSuiteFor(fixtureDir, expectedRuntime) {
  const dir = scratch();
  const workerHost = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  try {
    await workerHost.recover();
    const manager = createPluginManager({
      storeDir: join(dir, "plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost,
    });

    const staged = await manager.stagePackage(OWNER, { kind: "local", directory: fixtureDir });
    assert.equal(staged.manifest.backend.runtime, expectedRuntime);
    await manager.trustAndPin(OWNER, { stagedId: staged.stagedId });
    manager.grantUserAccess(USER_BEN, { userId: "ben", pluginId: "example.conformance", access: ["state.read", "state.write"] });

    const kv = new Map([["utf8-key-é", "value:café 日本語 🚀"]]);
    let revokeOnRead = false;

    const runner = createPluginRunner({
      pluginManager: manager,
      workerHost,
      getControllerModel: () => ({
        revision: 1,
        owners: ["ana"],
        controller: {
          runtime: CONTROLLER_RUNTIME,
          reach: ["controller"],
          active: [{ pluginId: "example.conformance", version: "1.0.0" }],
        },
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
          if (revokeOnRead) {
            manager.revokeUserAccess(USER_BEN, { userId: "ben", pluginId: "example.conformance", access: ["state.read"] });
          }
          if (input.key === "missing-key") {
            return { error: { code: "not_found", message: "Missing key in state store." } };
          }
          return { result: { value: kv.get(input.key) ?? "" } };
        },
        "state.write": async ({ input }) => {
          kv.set(input.key, input.value);
          return { result: { ok: true } };
        },
      },
    });

    const invoke = async (callId, input) => {
      const res = await runner.invoke({
        caller: { userId: "ben" },
        request: { callId, operation: "example.conformance/v1/echo", target: { kind: "controller" }, input },
      });
      return {
        outcome: res.outcome,
        result: res.outcome === "result" ? res.result.result : undefined,
        error: res.outcome === "error" ? res.error : undefined,
        effectStatuses: res.effects.map((e) => ({ operation: e.operation, status: e.status })),
      };
    };

    const results = {
      directUtf8: await invoke("c1", { mode: "direct", text: "café 日本語 🚀" }),
      yieldRead: await invoke("c2", { mode: "yield_read", text: "utf8-key-é" }),
      multiStep: await invoke("c3", { mode: "multi_step", text: "utf8-key-é" }),
      writtenValue: kv.get("last"),
      yieldHostError: await invoke("c4", { mode: "yield_read", text: "missing-key" }),
      pluginError: await invoke("c5", { mode: "plugin_error", text: "Record missing for café" }),
      foreignError: await invoke("c6", { mode: "foreign_error", text: "spoof" }),
      undeclaredHostOp: await invoke("c7", { mode: "undeclared_host_op", text: "x" }),
      badOutputSchema: await invoke("c8", { mode: "bad_schema", text: "x" }),
      badInputSchema: await invoke("c9", { mode: "direct", text: 12345 }),
    };

    revokeOnRead = true;
    results.revokedDuringHostOp = await invoke("c10", { mode: "yield_read", text: "utf8-key-é" });

    assert.equal(workerHost.stats().activeTotal, 0);
    assert.deepEqual(workerHost.journal.entries(), []);
    return results;
  } finally {
    await workerHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("JavaScript and standalone Rust WebAssembly packages produce identical conformance results across all common fixtures", async () => {
  const js = await runConformanceSuiteFor(JS_FIXTURE, "javascript");
  const wasm = await runConformanceSuiteFor(WASM_FIXTURE, "wasm");

  // Every single conformance case must agree identically between JS and standalone Wasm!
  assert.deepEqual(wasm, js);

  // Spot-check exact expected contract values so both cannot agree on a wrong result.
  assert.deepEqual(wasm.directUtf8.result, { text: "café 日本語 🚀", steps: 1 });
  assert.deepEqual(wasm.yieldRead.result, { text: "value:café 日本語 🚀", steps: 2 });
  assert.deepEqual(wasm.multiStep.result, { text: "value:café 日本語 🚀", steps: 3 });
  assert.equal(wasm.writtenValue, "value:café 日本語 🚀");
  assert.deepEqual(wasm.yieldHostError.error, { code: "example.conformance/host_error", message: "Missing key in state store." });
  assert.deepEqual(wasm.pluginError.error, { code: "example.conformance/not_found", message: "Record missing for café" });
  assert.equal(wasm.foreignError.error.code, "invalid_reply");
  assert.equal(wasm.undeclaredHostOp.error.code, "interrupted");
  assert.equal(wasm.undeclaredHostOp.error.reason, "access_revoked");
  assert.equal(wasm.badOutputSchema.error.code, "invalid_reply");
  assert.equal(wasm.badInputSchema.error.code, "invalid_input");
  assert.equal(wasm.badInputSchema.error.reason, "input_schema");
  assert.equal(wasm.revokedDuringHostOp.error.code, "interrupted");
  assert.equal(wasm.revokedDuringHostOp.error.reason, "access_revoked");
});
