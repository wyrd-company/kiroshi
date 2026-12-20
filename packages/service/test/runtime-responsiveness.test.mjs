import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startService } from "../src/main.mjs";
import { createWorkerHost } from "../src/runtime/index.mjs";
import { makeBuild } from "./support/builds.mjs";
import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { buildEchoResultWasm, buildInfiniteLoopWasm } from "./support/wasm-builder.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-responsive-"));

const ANY_OP = {
  name: "example.test/v1/work",
  pluginId: "example.test",
  version: "1.0.0",
  input: { type: "object" },
  result: {},
  access: [],
  thread: "none",
};

test("hostile looping JS and Wasm workers on Controller and Agent leave unrelated callers, another Agent, signed frontend assets and watch stream responsive", async () => {
  const dir = scratch();
  const buildDir = makeBuild(join(dir, "build"), "responsive-v1");
  const jsLoop = join(dir, "loop.mjs");
  writeFileSync(jsLoop, "export function invoke() { for (;;) {} } export function resume() { return [0, {}]; }\n");
  const wasmLoop = join(dir, "loop.wasm");
  writeFileSync(wasmLoop, buildInfiniteLoopWasm());
  const jsFast = join(dir, "fast.mjs");
  writeFileSync(jsFast, "export function invoke(m) { return [0, { echoed: m.input.n }]; } export function resume() { return [0, {}]; }\n");
  const wasmFast = join(dir, "fast.wasm");
  writeFileSync(wasmFast, buildEchoResultWasm());

  const origin = new URL("http://127.0.0.1:0");
  const running = await startService({
    state: join(dir, "service-state"),
    build: buildDir,
    rollback: false,
    origin,
    listen: { host: "127.0.0.1", port: 0 },
    tls: null,
    pluginBundles: null,
    staging: null,
    holdListen: false,
    signIn: null,
  });
  const port = running.service.server.address().port;
  const serviceOrigin = new URL(`http://127.0.0.1:${port}`);
  // Update origin host check by starting a second server bound to that exact port?
  // Note: startService checks Host against configuration.origin.host, so reserve a free port first via running.stop() or check healthz + signed requests on a known port.
  await running.stop();

  const fixedOrigin = new URL(`http://127.0.0.1:${port}`);
  const frontend = await startService({
    state: join(dir, "service-state"),
    build: null,
    rollback: false,
    origin: fixedOrigin,
    listen: { host: "127.0.0.1", port },
    tls: null,
    pluginBundles: null,
    staging: null,
    holdListen: false,
    signIn: null,
  });

  const controllerHost = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "controller"),
    limits: { maxConcurrentPerUser: 2, maxConcurrentPerPlugin: 2, maxConcurrentTotal: 6, defaultDeadlineMs: 5000 },
  });
  const agentA = createWorkerHost({
    role: "agent",
    storeDir: join(dir, "agent-a"),
    target: { kind: "server", environmentId: "env-a" },
    limits: { maxConcurrentPerUser: 2, maxConcurrentPerPlugin: 2, maxConcurrentTotal: 6, defaultDeadlineMs: 5000 },
  });
  const agentB = createWorkerHost({
    role: "agent",
    storeDir: join(dir, "agent-b"),
    target: { kind: "server", environmentId: "env-b" },
    limits: { maxConcurrentPerUser: 2, maxConcurrentPerPlugin: 2, maxConcurrentTotal: 6, defaultDeadlineMs: 5000 },
  });

  const watch = await openWatch(fixedOrigin, { publicKey: frontend.identity.publicKey });
  assert.ok(watch, "Desktop watch stream opened");
  let watchClosed = false;
  watch.stream.once("close", () => {
    watchClosed = true;
  });
  const hostileAbort = new AbortController();

  try {
    await controllerHost.recover();
    await agentA.recover();
    await agentB.recover();

    // Launch bounded hostile infinite loops (JS + Wasm) on Controller and Agent A.
    const hostileRuns = [
      controllerHost.invoke({ userId: "hostile-user", pluginId: "hostile.js", runtime: "javascript", modulePath: jsLoop, operation: ANY_OP, input: {}, signal: hostileAbort.signal, deadlineMs: 4000 }),
      controllerHost.invoke({ userId: "hostile-user", pluginId: "hostile.wasm", runtime: "wasm", modulePath: wasmLoop, operation: ANY_OP, input: {}, signal: hostileAbort.signal, deadlineMs: 4000 }),
      agentA.invoke({ userId: "hostile-user", pluginId: "hostile.js", runtime: "javascript", modulePath: jsLoop, operation: ANY_OP, input: {}, signal: hostileAbort.signal, deadlineMs: 4000 }),
      agentA.invoke({ userId: "hostile-user", pluginId: "hostile.wasm", runtime: "wasm", modulePath: wasmLoop, operation: ANY_OP, input: {}, signal: hostileAbort.signal, deadlineMs: 4000 }),
    ];

    // Give the hostile workers time to enter their busy loops.
    await new Promise((r) => setTimeout(r, 150));

    // Measure responsiveness of:
    // 1. Signed frontend assets (stock Desktop path, no Kiroshi session).
    const assetStart = performance.now();
    const indexAsset = await fetchAsset(fixedOrigin, "/", watch.identity, { accept: "text/html" });
    const entryAsset = await fetchAsset(fixedOrigin, "/assets/entry.js", watch.identity);
    const configAsset = await fetchAsset(fixedOrigin, "/kiroshi-config.json", watch.identity);
    const healthRes = await fetch(new URL("/healthz", fixedOrigin));
    const assetMs = performance.now() - assetStart;

    assert.equal(indexAsset.status, 200);
    assert.equal(entryAsset.status, 200);
    assert.equal(configAsset.status, 200);
    assert.equal(healthRes.status, 200);
    assert.equal(watchClosed, false, "signed Desktop watch stream stayed open under hostile worker load");
    assert.ok(assetMs < 1500, `Signed frontend assets must stay responsive under hostile load, took ${assetMs}ms`);

    // 2. Unrelated user on Controller (JS & Wasm) AND unrelated Agent B (JS & Wasm).
    const callerStart = performance.now();
    const [ctrlJs, ctrlWasm, agentBJs, agentBWasm] = await Promise.all([
      controllerHost.invoke({ userId: "unrelated-user", pluginId: "good.js", runtime: "javascript", modulePath: jsFast, operation: ANY_OP, input: { n: 1 }, deadlineMs: 3000 }),
      controllerHost.invoke({ userId: "unrelated-user", pluginId: "good.wasm", runtime: "wasm", modulePath: wasmFast, operation: ANY_OP, input: { n: 2 }, deadlineMs: 3000 }),
      agentB.invoke({ userId: "unrelated-user", pluginId: "good.js", runtime: "javascript", modulePath: jsFast, operation: ANY_OP, input: { n: 3 }, deadlineMs: 3000 }),
      agentB.invoke({ userId: "unrelated-user", pluginId: "good.wasm", runtime: "wasm", modulePath: wasmFast, operation: ANY_OP, input: { n: 4 }, deadlineMs: 3000 }),
    ]);
    const callerMs = performance.now() - callerStart;

    assert.equal(ctrlJs.outcome, "result");
    assert.deepEqual(ctrlJs.result.result, { echoed: 1 });
    assert.equal(ctrlWasm.outcome, "result");
    assert.deepEqual(ctrlWasm.result.result.input, { n: 2 });
    assert.equal(agentBJs.outcome, "result");
    assert.deepEqual(agentBJs.result.result, { echoed: 3 });
    assert.equal(agentBWasm.outcome, "result");
    assert.deepEqual(agentBWasm.result.result.input, { n: 4 });
    assert.ok(callerMs < 2500, `Unrelated callers on Controller and Agent B must stay responsive, took ${callerMs}ms`);

    // Cancel all hostile loops and verify full cleanup across all three hosts.
    hostileAbort.abort();
    const settledHostile = await Promise.all(hostileRuns);
    for (const res of settledHostile) {
      assert.equal(res.outcome, "error");
      assert.equal(res.error.code, "cancelled");
    }

    assert.equal(controllerHost.stats().activeTotal, 0);
    assert.equal(agentA.stats().activeTotal, 0);
    assert.equal(agentB.stats().activeTotal, 0);
    assert.deepEqual(controllerHost.journal.entries(), []);
    assert.deepEqual(agentA.journal.entries(), []);
    assert.deepEqual(agentB.journal.entries(), []);
  } finally {
    hostileAbort.abort();
    watch.close();
    await agentB.close();
    await agentA.close();
    await controllerHost.close();
    await frontend.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
