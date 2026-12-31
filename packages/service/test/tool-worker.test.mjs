import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkerHost } from "../src/runtime/index.mjs";

test("tools-only backend lists and runs async exports with settings, a server, a thread and serial host requests", async (t) => {
  const storeDir = mkdtempSync(join(tmpdir(), "tools-"));
  t.after(() => rmSync(storeDir, { recursive: true, force: true }));
  const host = createWorkerHost({ role: "agent", storeDir, target: { kind: "server", environmentId: "dev" } });
  await host.recover();
  t.after(() => host.close());
  const modulePath = join(storeDir, "plugin.mjs");
  const backend = { module: modulePath, backendContract: "1.6", runtime: "javascript", operations: [] };
  const pluginId = "example.notes";
  const toolSettings = { name: "add" };
  writeFileSync(modulePath, `
    export const tools = async ({ settings }) => [{
      name: settings.name, description: "Save", inputSchema: { type: "object", required: ["url"] },
      async run({ url }, { thread, server, kiroshi }) {
        const values = await Promise.all([url, url].map(key => kiroshi("state.read", { key, owner: "thread" })));
        return { thread, server, values };
      }
    }];
  `);
  const list = () => host.validateBackend({ backend, pluginId, toolSettings });
  const check = await list();
  assert.equal(check.ok, true);
  assert.deepEqual(check.details.tools, [{ name: "add", description: "Save", inputSchema: { type: "object", required: ["url"] } }]);
  const thread = { environmentId: "dev", threadId: "one" };
  const server = { kind: "agent", environmentId: "dev", agentId: "agent" };
  const operation = { name: "add", pluginId, input: { type: "object" }, result: {} };
  const run = (input) => host.invoke({ modulePath, pluginId, toolSettings, runtime: "javascript", operation, input, thread, targetResolved: server, hostOperation: async ({ input }) => ({ result: input.key }) });
  assert.deepEqual((await run({ url: "A" })).result.result, { thread, server, values: ["A", "A"] });
  assert.equal((await run({})).outcome, "error");
  writeFileSync(modulePath, 'export const tools = [{name:"add", description:"Save", inputSchema:{type:"object"}, run: () => 1n}];');
  assert.equal((await run({})).error.code, "invalid_reply");
  writeFileSync(modulePath, 'export const tools = [];');
  assert.equal((await run({})).outcome, "error");
  writeFileSync(modulePath, 'export const tools = Array(2).fill({name:"add", description:"Save", inputSchema:{type:"object"}, run: () => 1});');
  assert.equal((await list()).ok, false);
});
