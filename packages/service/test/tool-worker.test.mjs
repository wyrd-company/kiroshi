import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorkerHost } from "../src/runtime/index.mjs";
import { explainJsonSchema } from "../src/runtime/json-schema.mjs";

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
  for (const [given, said] of [['"In my words."', "In my words."], ["null", "The tool failed."], ["{}", "The tool failed."]]) {
    writeFileSync(modulePath, `export const tools = [{name:"add", description:"Save", inputSchema:{type:"object"}, run: (_, { fail }) => fail(${given})}];`);
    assert.deepEqual((await run({})).error, { code: `${pluginId}/failed`, message: said });
  }
  writeFileSync(modulePath, 'export const tools = [];');
  assert.equal((await run({})).outcome, "error");
  writeFileSync(modulePath, 'export const tools = Array(2).fill({name:"add", description:"Save", inputSchema:{type:"object"}, run: () => 1});');
  assert.equal((await list()).ok, false);
});

test("wrong arguments are explained by place and rule, without the values", () => {
  const link = { type: "object", required: ["url"], properties: { url: { type: "string" }, tags: { type: "array", items: { enum: ["read", "later"] } } }, additionalProperties: false };
  const schema = { type: "object", required: ["links"], properties: { links: { type: "array", minItems: 1, items: { $ref: "#/$defs/link" } } }, $defs: { link } };
  assert.deepEqual(explainJsonSchema(schema, { links: [{ url: "a", tags: ["read"] }] }), []);
  assert.deepEqual(explainJsonSchema(schema, {}), ["`links` is missing"]);
  assert.deepEqual(explainJsonSchema(schema, { links: [{ tags: ["secret"], title: "secret" }] }), ["`links[0].url` is missing", '`links[0].tags[0]` must match {"enum":["read","later"]}', "`links[0].title` is unknown"]);
  assert.deepEqual(explainJsonSchema({ type: "object", minProperties: 1 }, {}), ['the whole must match {"type":"object","minProperties":1}']);
});
