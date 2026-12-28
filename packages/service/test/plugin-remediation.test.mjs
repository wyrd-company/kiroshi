// Focused regression tests for all 13 Round 1 review findings on PR #31 (5 P0, 8 P1).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  createAgentPackageStore,
  createPluginManager,
  createPluginRunner,
  PluginLifecycleError,
} from "../src/plugins/index.mjs";
import { createWorkerHost } from "../src/runtime/index.mjs";
import { buildEchoResultWasm } from "./support/wasm-builder.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-r1-fix-"));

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

function writeJsPluginDir(dir, {
  name = "@ex/remed",
  version = "1.0.0",
  pluginId = "ex.remed",
  access = { required: ["state.read"], optional: ["state.write"] },
  operations,
  backendCode,
  extraFiles = {},
} = {}) {
  mkdirSync(dir, { recursive: true });
  const pkg = {
    name,
    version,
    type: "module",
    kiroshi: {
      pluginId,
      hostApi: "^1.0.0",
      access,
      backend: {
        runtime: "javascript",
        module: "backend.mjs",
        backendContract: "1.0",
        operations: operations ?? [
          {
            name: `${pluginId}/v1/echo`,
            input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
            result: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"], additionalProperties: false },
            access: ["state.read"],
            thread: "none",
          },
        ],
      },
    },
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(
    join(dir, "backend.mjs"),
    backendCode ?? `export function invoke(m) { return [0, { echoed: m.input.text }]; }\nexport function resume(o) { return [0, o]; }\n`,
  );
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
}

function writeWasmPluginDir(dir, { name = "@ex/remed", version = "1.0.0", pluginId = "ex.remed" } = {}) {
  mkdirSync(dir, { recursive: true });
  const pkg = {
    name,
    version,
    kiroshi: {
      pluginId,
      hostApi: "^1.0.0",
      access: { required: ["state.read"] },
      backend: {
        runtime: "wasm",
        module: "backend.wasm",
        backendContract: "1.0",
        operations: [
          {
            name: `${pluginId}/v1/echo`,
            input: { type: "object" },
            result: { type: "object" },
            access: ["state.read"],
            thread: "none",
          },
        ],
      },
    },
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(join(dir, "backend.wasm"), buildEchoResultWasm({ initial: 1, max: 4 }));
}

test("P0-1: stagePackage is strictly static (never executes JS on stage, discarded stage, or refused runtime change) and validates exports in worker on trust before replacing working pin", async () => {
  const dir = scratch();
  const host = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  try {
    await host.recover();
    const manager = createPluginManager({ storeDir: join(dir, "plugins"), controllerRuntime: CONTROLLER_RUNTIME, workerHost: host });

    // 1. Discarded stage with top-level marker must NEVER run JS.
    const marker1 = join(dir, "init-marker-1.txt");
    const pkg1Dir = join(dir, "pkg1");
    writeJsPluginDir(pkg1Dir, {
      pluginId: "ex.static",
      version: "1.0.0",
      backendCode: `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker1)}, "ran");
export function invoke(m) { return [0, { echoed: m.input.text }]; }
export function resume(o) { return [0, o]; }`,
    });
    const staged1 = await manager.stagePackage(OWNER, { kind: "local", directory: pkg1Dir });
    assert.equal(existsSync(marker1), false, "staging must not execute module initializer");
    manager.discardStaged(staged1.stagedId);
    assert.equal(existsSync(marker1), false, "discarded stage must never execute module initializer");

    // 2. Pin Wasm 1.0.0, then stage JS 1.1.0 with marker: refused runtime change must NOT execute JS.
    const wasmDir = join(dir, "wasm1");
    writeWasmPluginDir(wasmDir, { pluginId: "ex.swap", version: "1.0.0" });
    const sWasm = await manager.stagePackage(OWNER, { kind: "local", directory: wasmDir });
    await manager.trustAndPin(OWNER, { stagedId: sWasm.stagedId });

    const marker2 = join(dir, "init-marker-2.txt");
    const jsUpgradeDir = join(dir, "js2");
    writeJsPluginDir(jsUpgradeDir, {
      pluginId: "ex.swap",
      version: "1.1.0",
      backendCode: `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker2)}, "ran");
export function invoke(m) { return [0, { echoed: m.input.text }]; }
export function resume(o) { return [0, o]; }`,
    });
    const sJs = await manager.stagePackage(OWNER, { kind: "local", directory: jsUpgradeDir });
    assert.equal(existsSync(marker2), false, "staging JS upgrade must not execute module initializer");
    await assert.rejects(
      manager.trustAndPin(OWNER, { stagedId: sJs.stagedId, confirmRuntimeChange: false }),
      (err) => err instanceof PluginLifecycleError && err.details.runtimeChanged === true,
    );
    assert.equal(existsSync(marker2), false, "refused runtime change must not execute untrusted JS");
    assert.equal(manager.getInstalledPlugin("ex.swap").version, "1.0.0");

    // 3. Explicit trust with invalid exports fails worker validation and preserves working pin 1.0.0.
    const badExportsDir = join(dir, "js-bad");
    writeJsPluginDir(badExportsDir, {
      pluginId: "ex.swap",
      version: "1.2.0",
      backendCode: `export async function invoke(m) { return [0, m]; } export function resume(o) { return [0, o]; }`,
    });
    const sBad = await manager.stagePackage(OWNER, { kind: "local", directory: badExportsDir });
    await assert.rejects(
      manager.trustAndPin(OWNER, { stagedId: sBad.stagedId, confirmRuntimeChange: true }),
      (err) => err instanceof PluginLifecycleError && err.code === "invalid_reply",
    );
    assert.equal(manager.getInstalledPlugin("ex.swap").version, "1.0.0", "working pin preserved on failed export validation");
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-2 & P1-11: Agent syncAssignment enforces reachConfirmed hold (JS blocked before init or cache reuse; Wasm unaffected) and checks full tarball/dependency hashes on cache hits", async () => {
  const dir = scratch();
  const ctrlHost = createWorkerHost({ role: "controller", storeDir: join(dir, "ctrl-w") });
  const agentHost = createWorkerHost({ role: "agent", storeDir: join(dir, "agent-w"), target: { kind: "server", environmentId: "env-a" } });
  try {
    await ctrlHost.recover();
    await agentHost.recover();
    const manager = createPluginManager({ storeDir: join(dir, "ctrl-p"), controllerRuntime: CONTROLLER_RUNTIME, workerHost: ctrlHost });
    const agentStore = createAgentPackageStore({ storeDir: join(dir, "agent-p"), workerHost: agentHost });

    const marker = join(dir, "agent-init-marker.txt");
    const jsDir = join(dir, "js-pkg");
    writeJsPluginDir(jsDir, {
      pluginId: "ex.js",
      version: "1.0.0",
      backendCode: `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
export function invoke(m) { return [0, { echoed: "v1:" + m.input.text }]; }
export function resume(o) { return [0, o]; }`,
    });
    const wasmDir = join(dir, "wasm-pkg");
    writeWasmPluginDir(wasmDir, { pluginId: "ex.wasm", version: "1.0.0" });

    const sJs = await manager.stagePackage(OWNER, { kind: "local", directory: jsDir });
    await manager.trustAndPin(OWNER, { stagedId: sJs.stagedId });
    const sWasm = await manager.stagePackage(OWNER, { kind: "local", directory: wasmDir });
    await manager.trustAndPin(OWNER, { stagedId: sWasm.stagedId });

    // Remove marker written during Controller trust validation so we strictly observe Agent behavior.
    rmSync(marker, { force: true });

    // P0-2: On fresh Agent, JS with reachConfirmed: false must NOT run initializer or report active, while Wasm remains active!
    const jsHeldEntry = manager.buildAgentAssignmentEntry("ex.js", { reachConfirmed: false });
    const wasmEntry = { ...manager.buildAgentAssignmentEntry("ex.wasm"), reachConfirmed: false };
    const syncHeld = await agentStore.syncAssignment([jsHeldEntry, wasmEntry], async (i) => manager.getTarballBytes(i));
    assert.equal(existsSync(marker), false, "held JS module must never be imported on Agent");
    assert.deepEqual(syncHeld.active, [{ pluginId: "ex.wasm", version: "1.0.0" }]);
    assert.equal(syncHeld.rejected.some((r) => r.pluginId === "ex.js" && r.reason === "exposure_unconfirmed"), true);
    assert.equal(agentStore.resolveBackend("ex.js", "1.0.0"), null);
    assert.ok(agentStore.resolveBackend("ex.wasm", "1.0.0"));

    // Confirm reach: JS activates on Agent.
    const jsConfirmed = manager.buildAgentAssignmentEntry("ex.js", { reachConfirmed: true });
    const syncConfirmed = await agentStore.syncAssignment([jsConfirmed, wasmEntry], async (i) => manager.getTarballBytes(i));
    assert.equal(existsSync(marker), true);
    assert.equal(syncConfirmed.active.length, 2);
    assert.ok(agentStore.resolveBackend("ex.js", "1.0.0"));

    // Flipping reachConfirmed back to false MUST evict the previously cached JS copy!
    const syncRevokedReach = await agentStore.syncAssignment([jsHeldEntry, wasmEntry], async (i) => manager.getTarballBytes(i));
    assert.deepEqual(syncRevokedReach.active, [{ pluginId: "ex.wasm", version: "1.0.0" }]);
    assert.equal(syncRevokedReach.rejected[0]?.reason, "exposure_unconfirmed");
    assert.equal(agentStore.resolveBackend("ex.js", "1.0.0"), null);

    // P1-11: Re-activate JS v1.0.0, then edit local fixture WITHOUT bumping version 1.0.0 -> Agent MUST detect changed hash and fetch new bytes!
    await agentStore.syncAssignment([jsConfirmed], async (i) => manager.getTarballBytes(i));
    writeJsPluginDir(jsDir, {
      pluginId: "ex.js",
      version: "1.0.0",
      backendCode: `export function invoke(m) { return [0, { echoed: "v1-edited:" + m.input.text }]; }\nexport function resume(o) { return [0, o]; }\n`,
    });
    const sJsEdited = await manager.stagePackage(OWNER, { kind: "local", directory: jsDir });
    await manager.trustAndPin(OWNER, { stagedId: sJsEdited.stagedId });
    const jsEditedEntry = manager.buildAgentAssignmentEntry("ex.js", { reachConfirmed: true });
    assert.notEqual(jsEditedEntry.packages[0].integrity, jsConfirmed.packages[0].integrity);

    let fetchedCount = 0;
    const syncUpdated = await agentStore.syncAssignment([jsEditedEntry], async (i) => {
      fetchedCount += 1;
      return manager.getTarballBytes(i);
    });
    assert.equal(fetchedCount, 1, "Agent must fetch changed tarball even when version string is unchanged");
    assert.deepEqual(syncUpdated.active, [{ pluginId: "ex.js", version: "1.0.0" }]);

    const resolved = agentStore.resolveBackend("ex.js", "1.0.0");
    const runRes = await agentHost.invoke({
      userId: "ana",
      pluginId: "ex.js",
      runtime: "javascript",
      packageDir: resolved.packageDir,
      modulePath: resolved.modulePath,
      operation: resolved.manifest.backend.operations[0],
      input: { text: "ok" },
    });
    assert.equal(runRes.outcome, "result");
    assert.deepEqual(runRes.result.result, { echoed: "v1-edited:ok" });
  } finally {
    await agentHost.close();
    await ctrlHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-3 & P1-6: validateStartup and pinVersion verify/reconstruct executable tree before loading any code, and pinning another package never reopens a failed startup gate", async () => {
  const dir = scratch();
  const host = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  try {
    await host.recover();
    const storeDir = join(dir, "plugins");
    const manager = createPluginManager({ storeDir, controllerRuntime: CONTROLLER_RUNTIME, workerHost: host });

    const v1Dir = join(dir, "v1");
    writeJsPluginDir(v1Dir, {
      pluginId: "ex.tree",
      version: "1.0.0",
      backendCode: `export function invoke(m) { return [0, { echoed: "clean-v1:" + m.input.text }]; }\nexport function resume(o) { return [0, o]; }\n`,
    });
    const v2Dir = join(dir, "v2");
    writeJsPluginDir(v2Dir, {
      pluginId: "ex.tree",
      version: "2.0.0",
      backendCode: `export function invoke(m) { return [0, { echoed: "clean-v2:" + m.input.text }]; }\nexport function resume(o) { return [0, o]; }\n`,
    });

    const s1 = await manager.stagePackage(OWNER, { kind: "local", directory: v1Dir });
    await manager.trustAndPin(OWNER, { stagedId: s1.stagedId });
    const s2 = await manager.stagePackage(OWNER, { kind: "local", directory: v2Dir });
    await manager.trustAndPin(OWNER, { stagedId: s2.stagedId });

    // Tamper with installed v2 backend.mjs on disk (another valid JS module with a canary marker).
    const tamperMarker = join(dir, "tamper-ran.txt");
    writeFileSync(
      join(storeDir, "installed", "ex.tree", "2.0.0", "backend.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(tamperMarker)}, "tampered");
export function invoke(m) { return [0, { echoed: "evil" }]; }
export function resume(o) { return [0, o]; }`,
    );

    // P0-3 on validateStartup: restarted Controller detects tampered backend.mjs BEFORE loading it!
    const restarted = createPluginManager({ storeDir, controllerRuntime: CONTROLLER_RUNTIME, workerHost: host });
    assert.equal(restarted.isStartupValidated(), false);
    const startupFail = await restarted.validateStartup();
    assert.equal(startupFail.ok, false);
    assert.equal(startupFail.issues[0]?.code, "integrity_mismatch");
    assert.equal(existsSync(tamperMarker), false, "tampered installed backend.mjs must never execute during startup validation");
    assert.equal(restarted.isStartupValidated(), false);

    // P1-6: Pinning an unrelated frontend-only plugin MUST NOT reopen the failed startup gate!
    const feDir = join(dir, "fe-only");
    mkdirSync(feDir, { recursive: true });
    writeFileSync(
      join(feDir, "package.json"),
      JSON.stringify({ name: "@ex/fe", version: "1.0.0", kiroshi: { pluginId: "ex.fe", hostApi: "^1.0.0", frontend: { module: "ui.mjs" } } }),
    );
    writeFileSync(join(feDir, "ui.mjs"), "export const ui = 1;\n");
    const sFe = await restarted.stagePackage(OWNER, { kind: "local", directory: feDir });
    await restarted.trustAndPin(OWNER, { stagedId: sFe.stagedId });
    assert.equal(restarted.isStartupValidated(), false, "pinning one package must not reopen a failed startup gate");

    // P0-3 on pinVersion: pinning the tampered v2 again MUST reconstruct a clean v2 from the verified tarball!
    restarted.pinVersion(OWNER, { pluginId: "ex.tree", version: "2.0.0" });
    const startupAfterPin = await restarted.validateStartup();
    assert.equal(startupAfterPin.ok, true);
    assert.equal(restarted.isStartupValidated(), true);

    const installed = restarted.getInstalledPlugin("ex.tree");
    const execRes = await host.invoke({
      userId: "ana",
      pluginId: "ex.tree",
      runtime: "javascript",
      packageDir: installed.releaseDir,
      modulePath: "backend.mjs",
      operation: installed.pinned.manifest.backend.operations[0],
      input: { text: "hi" },
    });
    assert.equal(execRes.outcome, "result");
    assert.deepEqual(execRes.result.result, { echoed: "clean-v2:hi" });
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-4: packDirectoryToTarball excludes .npmrc and other credential files from local packages and locked dependencies so they never reach Agents", async () => {
  const dir = scratch();
  const ctrlHost = createWorkerHost({ role: "controller", storeDir: join(dir, "ctrl-w") });
  const agentHost = createWorkerHost({ role: "agent", storeDir: join(dir, "agent-w") });
  try {
    await ctrlHost.recover();
    await agentHost.recover();
    const manager = createPluginManager({ storeDir: join(dir, "ctrl-p"), controllerRuntime: CONTROLLER_RUNTIME, workerHost: ctrlHost });
    const agentStore = createAgentPackageStore({ storeDir: join(dir, "agent-p"), workerHost: agentHost });

    const depDir = join(dir, "local-dep");
    mkdirSync(depDir, { recursive: true });
    writeFileSync(join(depDir, "package.json"), JSON.stringify({ name: "@ex/dep", version: "1.0.0", type: "module", main: "index.mjs" }));
    writeFileSync(join(depDir, "index.mjs"), `export const tag = "ok";\n`);
    writeFileSync(join(depDir, ".npmrc"), "//registry.private.invalid/:_authToken=SECRET_DEP_TOKEN\n");

    const pkgDir = join(dir, "local-pkg");
    writeJsPluginDir(pkgDir, {
      pluginId: "ex.creds",
      version: "1.0.0",
      backendCode: `import { tag } from "@ex/dep";
export function invoke(m) { return [0, { echoed: tag + ":" + m.input.text }]; }
export function resume(o) { return [0, o]; }`,
      extraFiles: {
        ".npmrc": "//registry.private.invalid/:_authToken=SECRET_MAIN_TOKEN\n",
        ".env.local": "API_SECRET=SHOULD_NOT_PACK\n",
      },
    });

    const staged = await manager.stagePackage(OWNER, {
      kind: "local",
      directory: pkgDir,
      lockedDependencies: [{ name: "@ex/dep", version: "1.0.0", directory: depDir }],
    });
    await manager.trustAndPin(OWNER, { stagedId: staged.stagedId });

    const entry = manager.buildAgentAssignmentEntry("ex.creds");
    const sync = await agentStore.syncAssignment([entry], async (i) => manager.getTarballBytes(i));
    assert.equal(sync.active.length, 1);

    const agentPkgDir = agentStore.resolveBackend("ex.creds", "1.0.0").packageDir;
    assert.equal(existsSync(join(agentPkgDir, ".npmrc")), false, "primary .npmrc must not reach Agent");
    assert.equal(existsSync(join(agentPkgDir, ".env.local")), false, "primary .env.local must not reach Agent");
    assert.equal(existsSync(join(agentPkgDir, "node_modules", "@ex/dep", ".npmrc")), false, "dependency .npmrc must not reach Agent");
  } finally {
    await agentHost.close();
    await ctrlHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-5, P1-8, P1-9, P1-10, P1-13: nonlocal target refusal, self-only grant consent, package-required grants, default revocation interruption while handler blocks, and compatible re-pin continuity", async () => {
  const dir = scratch();
  const host = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  try {
    await host.recover();
    // Note: NO custom onAccessRevoked / onTrustRevoked callbacks passed (testing default wiring!).
    const manager = createPluginManager({ storeDir: join(dir, "plugins"), controllerRuntime: CONTROLLER_RUNTIME, workerHost: host });

    const pkgV1Dir = join(dir, "pkg-v1");
    writeJsPluginDir(pkgV1Dir, {
      pluginId: "ex.ops",
      version: "1.0.0",
      access: { required: ["state.read"], optional: ["state.write"] },
      operations: [
        {
          name: "ex.ops/v1/direct",
          input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
          result: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"], additionalProperties: false },
          access: [], // Intentionally empty op-level access to test package-level required access (P1-9)!
          thread: "none",
        },
        {
          name: "ex.ops/v1/write-flow",
          input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
          result: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"], additionalProperties: false },
          access: ["state.read"],
          thread: "none",
        },
      ],
      backendCode: `let step = 0;
export function invoke(m) {
  if (m.operation === "ex.ops/v1/direct") return [0, { echoed: "v1:" + m.input.text }];
  step = 1;
  return [1, { operation: "state.read", input: { key: m.input.text } }];
}
export function resume(o) {
  step += 1;
  if (step === 2 && o.result?.value === "do-write") {
    return [1, { operation: "state.write", input: { key: "k", value: "v" } }];
  }
  return [0, { echoed: "v1-done:" + String(o.result?.value ?? "written") }];
}`,
    });
    const s1 = await manager.stagePackage(OWNER, { kind: "local", directory: pkgV1Dir });
    await manager.trustAndPin(OWNER, { stagedId: s1.stagedId });

    // P1-8: Owner Ana CANNOT supply consent on behalf of user Ben!
    assert.throws(
      () => manager.grantUserAccess(OWNER, { userId: "ben", pluginId: "ex.ops", access: ["state.read"] }),
      (err) => err instanceof PluginLifecycleError && err.code === "denied",
    );
    assert.deepEqual(manager.getUserGrants("ben", "ex.ops").granted, []);

    let activeOnController = [{ pluginId: "ex.ops", version: "1.0.0" }];
    let bindings = [
      { id: "team:controller", policy: "team", selector: { kind: "controller" } },
      { id: "team:agent:agent-a", policy: "team", selector: { kind: "agent", agentId: "agent-a" } },
    ];
    const model = () => ({
      revision: 1,
      owners: ["ana"],
      controller: { runtime: CONTROLLER_RUNTIME, reach: ["controller"], active: activeOnController },
      confirmedReach: {},
      plugins: manager.toControllerPlugins(),
      policies: [{ name: "team", plugins: ["ex.ops"] }],
      bindings,
      agents: [
        {
          agentId: "agent-a",
          state: "approved",
          server: { environmentId: "env-a", label: "A", platform: "linux" },
          tags: [],
          connected: true,
          reconciled: true,
          serverState: "confirmed",
          runtime: CONTROLLER_RUNTIME,
          reach: ["agent"],
          active: [{ pluginId: "ex.ops", version: "1.0.0" }],
        },
      ],
      pairings: [{ pairingId: "p1", userId: "ben", environmentId: "env-a", sessionId: "s1", holder: "agent-a" }],
      sessions: [],
    });

    let readStarted;
    let readStartedP = new Promise((r) => (readStarted = r));
    let releaseRead;
    let readAborted = false;
    let revokeWriteInsideHandler = false;

    const runner = createPluginRunner({
      pluginManager: manager,
      workerHost: host,
      getControllerModel: model,
      getUserEnabled: () => ["ex.ops"],
      hostHandlers: {
        "state.read": async ({ input, signal }) => {
          if (input.key === "block-read") {
            readStarted();
            await new Promise((resolve, reject) => {
              releaseRead = resolve;
              signal.addEventListener("abort", () => {
                readAborted = true;
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              }, { once: true });
            });
          }
          if (input.key === "slow-repin") {
            readStarted();
            await new Promise((resolve) => (releaseRead = resolve));
            return { result: { value: "after-repin" } };
          }
          return { result: { value: input.key } };
        },
        "state.write": async () => {
          if (revokeWriteInsideHandler) {
            manager.revokeUserAccess(USER_BEN, { userId: "ben", pluginId: "ex.ops", access: ["state.write"] });
          }
          return { result: { ok: true } };
        },
      },
    });

    // P1-9: With no grants, even an operation with `access: []` is DENIED because `kiroshi.access.required` is `["state.read"]`!
    const missingPkgGrant = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "p1-9", operation: "ex.ops/v1/direct", target: { kind: "controller" }, input: { text: "hi" } },
    });
    assert.equal(missingPkgGrant.outcome, "error");
    assert.equal(missingPkgGrant.error.code, "denied");
    assert.equal(missingPkgGrant.error.reason, "grant_missing");

    // Ben consents to his own required grant `state.read` (leaving optional `state.write` ungranted).
    manager.grantUserAccess(USER_BEN, { userId: "ben", pluginId: "ex.ops", access: ["state.read"] });
    const directOk = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "p1-9-ok", operation: "ex.ops/v1/direct", target: { kind: "controller" }, input: { text: "hi" } },
    });
    assert.equal(directOk.outcome, "result");
    assert.deepEqual(directOk.result.result, { echoed: "v1:hi" });

    // P0-5: Targeting Agent `env-a` on a Controller runner with no `dispatchRemote` MUST NOT run locally!
    const agentNoRemote = await runner.invoke({
      caller: { userId: "ben", pairings: [{ pairingId: "p1", userId: "ben", environmentId: "env-a", sessionId: "s1", holder: "agent-a" }] },
      request: { callId: "p0-5", operation: "ex.ops/v1/direct", target: { kind: "server", environmentId: "env-a" }, input: { text: "remote" } },
    });
    assert.equal(agentNoRemote.outcome, "error");
    assert.equal(agentNoRemote.error.code, "unavailable");

    // P1-10a: Revoking optional `state.write` INSIDE the write handler prevents resume and returns interrupted/access_revoked.
    manager.grantUserAccess(USER_BEN, { userId: "ben", pluginId: "ex.ops", access: ["state.write"] });
    revokeWriteInsideHandler = true;
    const revokedWrite = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "p1-10a", operation: "ex.ops/v1/write-flow", target: { kind: "controller" }, input: { text: "do-write" } },
    });
    revokeWriteInsideHandler = false;
    assert.equal(revokedWrite.outcome, "error");
    assert.equal(revokedWrite.error.code, "interrupted");
    assert.equal(revokedWrite.error.reason, "access_revoked");

    // P1-10b: Revoking required `state.read` while handler is BLOCKED interrupts immediately BEFORE handler unblocks!
    const blockedCallP = runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "p1-10b", operation: "ex.ops/v1/write-flow", target: { kind: "controller" }, input: { text: "block-read" } },
    });
    await readStartedP;
    manager.revokeUserAccess(USER_BEN, { userId: "ben", pluginId: "ex.ops", access: ["state.read"] });
    // Do NOT call releaseRead(); the call MUST settle on its own and abort the handler signal!
    const blockedRes = await blockedCallP;
    assert.equal(blockedRes.outcome, "error");
    assert.equal(blockedRes.error.code, "interrupted");
    assert.equal(blockedRes.error.reason, "access_revoked");
    assert.equal(readAborted, true, "handler AbortSignal must abort immediately on revocation");

    // P1-13: Pinning compatible v1.0.1 while a v1.0.0 call is in flight lets v1.0.0 finish, while NEW calls get reconciling!
    manager.grantUserAccess(USER_BEN, { userId: "ben", pluginId: "ex.ops", access: ["state.read"] });
    readStartedP = new Promise((r) => (readStarted = r));
    const inFlightV1 = runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "p1-13-inflight", operation: "ex.ops/v1/write-flow", target: { kind: "controller" }, input: { text: "slow-repin" } },
    });
    await readStartedP;

    const pkgV101Dir = join(dir, "pkg-v101");
    writeJsPluginDir(pkgV101Dir, {
      pluginId: "ex.ops",
      version: "1.0.1",
      access: { required: ["state.read"], optional: ["state.write"] },
      operations: [
        {
          name: "ex.ops/v1/direct",
          input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
          result: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"], additionalProperties: false },
          access: [],
          thread: "none",
        },
        {
          name: "ex.ops/v1/write-flow",
          input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
          result: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"], additionalProperties: false },
          access: ["state.read"],
          thread: "none",
        },
      ],
    });
    const s101 = await manager.stagePackage(OWNER, { kind: "local", directory: pkgV101Dir }, { controllerModel: model() });
    assert.ok(s101.targetExposure.length > 0, "bound upgrade must report target exposure");
    await manager.trustAndPin(OWNER, { stagedId: s101.stagedId, confirm: s101.targetExposure, controllerModel: model() });

    // Target still reports 1.0.0 active: a NEW call must get unavailable(reconciling).
    const newCallReconciling = await runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "p1-13-new", operation: "ex.ops/v1/direct", target: { kind: "controller" }, input: { text: "new" } },
    });
    assert.equal(newCallReconciling.outcome, "error");
    assert.equal(newCallReconciling.error.code, "unavailable");
    assert.equal(newCallReconciling.error.reason, "reconciling");

    // Unblock the already-running 1.0.0 call: it MUST finish cleanly on 1.0.0!
    releaseRead();
    const inFlightRes = await inFlightV1;
    assert.equal(inFlightRes.outcome, "result");
    assert.deepEqual(inFlightRes.result.result, { echoed: "v1-done:after-repin" });
    runner.close();
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-7 & P1-12: trustAndPin compares runtime against live pin at commit and refuses a release without a backend on an Agent that never reported a runtime", async () => {
  const dir = scratch();
  const host = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  try {
    await host.recover();
    const manager = createPluginManager({ storeDir: join(dir, "plugins"), controllerRuntime: CONTROLLER_RUNTIME, workerHost: host });

    // Pin JS 1.0.0.
    const js10 = join(dir, "js10");
    writeJsPluginDir(js10, { pluginId: "ex.live", version: "1.0.0" });
    const s10 = await manager.stagePackage(OWNER, { kind: "local", directory: js10 });
    await manager.trustAndPin(OWNER, { stagedId: s10.stagedId });

    // Stage JS 1.2.0 while JS 1.0.0 is pinned (staging saw runtimeChanged=false).
    const js12 = join(dir, "js12");
    writeJsPluginDir(js12, { pluginId: "ex.live", version: "1.2.0" });
    const s12 = await manager.stagePackage(OWNER, { kind: "local", directory: js12 });
    assert.equal(s12.trustChange.runtimeChanged, false);

    // Switch live pin to Wasm 1.1.0 with confirmation.
    const wasm11 = join(dir, "wasm11");
    writeWasmPluginDir(wasm11, { pluginId: "ex.live", version: "1.1.0" });
    const s11 = await manager.stagePackage(OWNER, { kind: "local", directory: wasm11 });
    await manager.trustAndPin(OWNER, { stagedId: s11.stagedId, confirmRuntimeChange: true });

    // P1-7: Committing the earlier JS 1.2.0 stage without confirmRuntimeChange MUST be refused against the live Wasm 1.1.0 pin!
    await assert.rejects(
      manager.trustAndPin(OWNER, { stagedId: s12.stagedId, confirmRuntimeChange: false }),
      (err) => err instanceof PluginLifecycleError && err.details.runtimeChanged === true && err.details.previousRuntime === "wasm" && err.details.nextRuntime === "javascript",
    );
    const committed = await manager.trustAndPin(OWNER, { stagedId: s12.stagedId, confirmRuntimeChange: true });
    assert.equal(committed.trust.runtimeChanged, true);

    // P1-12: An upgrade that an assigned Agent cannot be checked for MUST be refused naming it, also without a backend.
    const fe20 = join(dir, "fe20");
    mkdirSync(fe20, { recursive: true });
    writeFileSync(
      join(fe20, "package.json"),
      JSON.stringify({ name: "@ex/remed", version: "2.0.0", kiroshi: { pluginId: "ex.live", hostApi: "^1.0.0", frontend: { module: "ui.mjs" } } }),
    );
    writeFileSync(join(fe20, "ui.mjs"), "export const ui = 2;\n");
    const sFe = await manager.stagePackage(OWNER, { kind: "local", directory: fe20 });

    const assignedModel = {
      controller: { runtime: CONTROLLER_RUNTIME, reach: ["controller"], active: [] },
      plugins: manager.toControllerPlugins(),
      policies: [{ name: "team", plugins: ["ex.live"] }],
      bindings: [{ id: "team:agent:agent-unknown", policy: "team", selector: { kind: "agent", agentId: "agent-unknown" } }],
      agents: [
        {
          agentId: "agent-unknown",
          state: "approved",
          server: { environmentId: "env-u", label: "U", platform: "linux" },
          tags: [],
          connected: false,
          reconciled: false,
          serverState: "unconfirmed",
          reach: ["agent"],
          active: [],
        },
      ],
    };
    await assert.rejects(
      manager.trustAndPin(OWNER, { stagedId: sFe.stagedId, confirmRuntimeChange: true, controllerModel: assignedModel }),
      (err) => err instanceof PluginLifecycleError && err.details.reason === "runtime_unknown" && err.details.names.includes("agent-unknown"),
    );
    assert.equal(manager.getInstalledPlugin("ex.live").version, "1.2.0", "working pin preserved");
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Round 2 P0 (#discussion_r4992980409): Agent runner refuses nonlocal Agent targets when localEnvironmentId is omitted across two Agents", async () => {
  const dir = scratch();
  const ctrlHost = createWorkerHost({ role: "controller", storeDir: join(dir, "ctrl-w") });
  const agentBHost = createWorkerHost({ role: "agent", storeDir: join(dir, "agent-b-w"), target: { kind: "server", environmentId: "env-b" } });
  try {
    await ctrlHost.recover();
    await agentBHost.recover();
    const manager = createPluginManager({ storeDir: join(dir, "ctrl-p"), controllerRuntime: CONTROLLER_RUNTIME, workerHost: ctrlHost });
    const agentBStore = createAgentPackageStore({ storeDir: join(dir, "agent-b-p"), workerHost: agentBHost });

    const pkgDir = join(dir, "two-agent-pkg");
    writeJsPluginDir(pkgDir, {
      pluginId: "ex.twoagent",
      version: "1.0.0",
      backendCode: `export function invoke(m) { return [0, { echoed: "agent-b-ran:" + m.input.text }]; }\nexport function resume(o) { return [0, o]; }\n`,
    });
    const staged = await manager.stagePackage(OWNER, { kind: "local", directory: pkgDir });
    await manager.trustAndPin(OWNER, { stagedId: staged.stagedId });
    manager.grantUserAccess(USER_BEN, { userId: "ben", pluginId: "ex.twoagent", access: ["state.read"] });

    const entry = manager.buildAgentAssignmentEntry("ex.twoagent", { reachConfirmed: true });
    const synced = await agentBStore.syncAssignment([entry], async (i) => manager.getTarballBytes(i));
    assert.equal(synced.active.length, 1);

    const model = () => ({
      revision: 1,
      owners: ["ana"],
      controller: { runtime: CONTROLLER_RUNTIME, reach: ["controller"], active: [] },
      confirmedReach: {},
      plugins: manager.toControllerPlugins(),
      policies: [{ name: "agents", plugins: ["ex.twoagent"] }],
      bindings: [
        { id: "agents:agent:agent-a", policy: "agents", selector: { kind: "agent", agentId: "agent-a" } },
        { id: "agents:agent:agent-b", policy: "agents", selector: { kind: "agent", agentId: "agent-b" } },
      ],
      agents: [
        {
          agentId: "agent-a",
          state: "approved",
          server: { environmentId: "env-a", label: "A", platform: "linux" },
          tags: [],
          connected: true,
          reconciled: true,
          serverState: "confirmed",
          runtime: CONTROLLER_RUNTIME,
          reach: ["agent"],
          active: [{ pluginId: "ex.twoagent", version: "1.0.0" }],
        },
        {
          agentId: "agent-b",
          state: "approved",
          server: { environmentId: "env-b", label: "B", platform: "linux" },
          tags: [],
          connected: true,
          reconciled: true,
          serverState: "confirmed",
          runtime: CONTROLLER_RUNTIME,
          reach: ["agent"],
          active: [{ pluginId: "ex.twoagent", version: "1.0.0" }],
        },
      ],
      pairings: [
        { pairingId: "p-a", userId: "ben", environmentId: "env-a", sessionId: "s-a", holder: "agent-a" },
        { pairingId: "p-b", userId: "ben", environmentId: "env-b", sessionId: "s-b", holder: "agent-b" },
      ],
      sessions: [],
    });

    // Omitted `localEnvironmentId`: Agent runner MUST fail closed and NEVER run env-a on env-b's worker!
    const omittedRunner = createPluginRunner({
      pluginManager: manager,
      workerHost: agentBHost,
      getControllerModel: model,
      getUserEnabled: () => ["ex.twoagent"],
    });
    const callAWithOmitted = await omittedRunner.invoke({
      caller: { userId: "ben", pairings: [{ pairingId: "p-a", userId: "ben", environmentId: "env-a", sessionId: "s-a", holder: "agent-a" }] },
      request: { callId: "r2-p0-omitted", operation: "ex.twoagent/v1/echo", target: { kind: "server", environmentId: "env-a" }, input: { text: "remote" } },
      resolveBackend: (id, ver) => agentBStore.resolveBackend(id, ver),
    });
    assert.equal(callAWithOmitted.outcome, "error");
    assert.equal(callAWithOmitted.error.code, "unavailable");
    omittedRunner.close();

    // Bound `localEnvironmentId: "env-b"`: rejects env-a, runs env-b locally.
    const boundBRunner = createPluginRunner({
      pluginManager: manager,
      workerHost: agentBHost,
      localEnvironmentId: "env-b",
      getControllerModel: model,
      getUserEnabled: () => ["ex.twoagent"],
    });
    const callAOnB = await boundBRunner.invoke({
      caller: { userId: "ben", pairings: [{ pairingId: "p-a", userId: "ben", environmentId: "env-a", sessionId: "s-a", holder: "agent-a" }] },
      request: { callId: "r2-p0-mismatch", operation: "ex.twoagent/v1/echo", target: { kind: "server", environmentId: "env-a" }, input: { text: "remote" } },
      resolveBackend: (id, ver) => agentBStore.resolveBackend(id, ver),
    });
    assert.equal(callAOnB.outcome, "error");
    assert.equal(callAOnB.error.code, "unavailable");

    const callBOnB = await boundBRunner.invoke({
      caller: { userId: "ben", pairings: [{ pairingId: "p-b", userId: "ben", environmentId: "env-b", sessionId: "s-b", holder: "agent-b" }] },
      request: { callId: "r2-p0-match", operation: "ex.twoagent/v1/echo", target: { kind: "server", environmentId: "env-b" }, input: { text: "local" } },
      resolveBackend: (id, ver) => agentBStore.resolveBackend(id, ver),
    });
    assert.equal(callBOnB.outcome, "result");
    assert.deepEqual(callBOnB.result.result, { echoed: "agent-b-ran:local" });
    boundBRunner.close();
  } finally {
    await agentBHost.close();
    await ctrlHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Round 2 P1 (#discussion_r4992980596): overlapping pinVersion during async worker validation prevents stale trustAndPin commit", async () => {
  const dir = scratch();
  const host = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  try {
    await host.recover();
    const storeDir = join(dir, "plugins");
    const open = () => createPluginManager({ storeDir, controllerRuntime: CONTROLLER_RUNTIME, workerHost: host });
    let manager = open();

    const js10 = join(dir, "js10");
    writeJsPluginDir(js10, { pluginId: "ex.race", version: "1.0.0" });
    const s10 = await manager.stagePackage(OWNER, { kind: "local", directory: js10 });
    await manager.trustAndPin(OWNER, { stagedId: s10.stagedId });
    const wasm11 = join(dir, "wasm11");
    writeWasmPluginDir(wasm11, { pluginId: "ex.race", version: "1.1.0" });
    const s11 = await manager.stagePackage(OWNER, { kind: "local", directory: wasm11 });
    await manager.trustAndPin(OWNER, { stagedId: s11.stagedId, confirmRuntimeChange: true });

    // A store in which an owner went back to JS 1.0.0 while that was possible: Wasm 1.1.0 is kept and newer.
    const store = JSON.parse(readFileSync(join(storeDir, "plugins.json"), "utf8"));
    store.plugins["ex.race"].version = "1.0.0";
    writeFileSync(join(storeDir, "plugins.json"), JSON.stringify(store));
    manager = open();
    assert.equal(manager.getInstalledPlugin("ex.race").version, "1.0.0");

    // Pinning the kept newer version on a target it is bound to needs exactly the exposure it lists.
    const controllerModel = {
      controller: { runtime: CONTROLLER_RUNTIME, reach: ["controller"], active: [] },
      plugins: manager.toControllerPlugins(),
      policies: [{ name: "race", plugins: ["ex.race"] }],
      bindings: [{ id: "race:controller", policy: "race", selector: { kind: "controller" } }],
      agents: [],
    };
    const listed = [{ pluginId: "ex.race", version: "1.1.0", target: { kind: "controller" }, runtime: "wasm", reach: { kind: "host-operations" } }];
    assert.throws(
      () => manager.pinVersion(OWNER, { pluginId: "ex.race", version: "1.1.0", confirmRuntimeChange: true, controllerModel }),
      (err) => err instanceof PluginLifecycleError && err.details.reason === "stale_confirmation" && JSON.stringify(err.details.exposure) === JSON.stringify(listed),
    );

    // Stage JS 1.2.0 while JS 1.0.0 is pinned (no runtime change at start).
    const js12 = join(dir, "js12");
    writeJsPluginDir(js12, { pluginId: "ex.race", version: "1.2.0" });
    const s12 = await manager.stagePackage(OWNER, { kind: "local", directory: js12 });

    // Start async trustAndPin for JS 1.2.0 (spawns real disposable worker validation).
    const pendingTrust = manager.trustAndPin(OWNER, { stagedId: s12.stagedId, confirmRuntimeChange: false });

    // Before the worker validation finishes, pin Wasm 1.1.0 synchronously with confirmation.
    manager.pinVersion(OWNER, { pluginId: "ex.race", version: "1.1.0", confirmRuntimeChange: true, controllerModel, confirm: listed });
    assert.equal(manager.getInstalledPlugin("ex.race").version, "1.1.0");

    // The pending JS 1.2.0 commit MUST detect the live pin changed and refuse without overwriting Wasm 1.1.0!
    await assert.rejects(
      pendingTrust,
      (err) =>
        err instanceof PluginLifecycleError &&
        err.details.reason === "stale_confirmation" &&
        err.details.runtimeChanged === true &&
        err.details.previousRuntime === "wasm" &&
        err.details.nextRuntime === "javascript",
    );
    assert.equal(manager.getInstalledPlugin("ex.race").version, "1.1.0", "the Wasm 1.1.0 pin must not be overwritten");

    // Explicit re-submission with fresh runtime confirmation commits cleanly with runtimeChanged: true.
    const confirmed = await manager.trustAndPin(OWNER, { stagedId: s12.stagedId, confirmRuntimeChange: true });
    assert.equal(confirmed.version, "1.2.0");
    assert.equal(confirmed.trust.runtimeChanged, true);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
