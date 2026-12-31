// What an owner and a plugin's author find in the log when a backend failed, and that a caller reads
// none of it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createFailureLog, linesOf } from "../src/runtime/failure-log.mjs";
import { createWorkerHost } from "../src/runtime/index.mjs";
import { buildTrapWasm } from "./support/wasm-builder.mjs";

const PLUGIN = "example.links";
const operation = { name: `${PLUGIN}/v1/read`, pluginId: PLUGIN, input: { type: "object" }, result: { type: "object" } };
const RESUME = "\nexport const resume = (outcome) => [0, outcome];\n";

async function setup(t, source, { limits, file = "backend.mjs" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-failure-log-"));
  const modulePath = join(dir, file);
  writeFileSync(modulePath, source);
  const entries = [];
  const host = createWorkerHost({ role: "agent", storeDir: join(dir, "worker"), limits, log: (event, fields) => event === "plugin-failed" && entries.push(fields) });
  await host.recover();
  t.after(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const runtime = file.endsWith(".wasm") ? "wasm" : "javascript";
  return { dir, host, entries, modulePath, invoke: (more = {}) => host.invoke({ userId: "ana", pluginId: PLUGIN, runtime, modulePath, operation, input: {}, deadlineMs: 10_000, ...more }) };
}

test("a backend that throws: the log has its operation, its error output and what it threw, and the caller has none of it", async (t) => {
  const { invoke, entries } = await setup(t, `export const invoke = () => { console.error("reading the list"); console.log("not this"); throw new TypeError("the list is missing", { cause: "no file" }); };${RESUME}`);
  const answer = await invoke();
  assert.deepEqual(answer.error, { code: "backend_failed", message: "The plugin backend failed during execution." });
  assert.doesNotMatch(JSON.stringify(answer), /list|backend\.mjs/u);
  assert.equal(entries.length, 1);
  const [{ pluginSays, ...entry }] = entries;
  assert.deepEqual(entry, { pluginId: PLUGIN, operation: operation.name, code: "backend_failed", message: "The plugin backend failed during execution." });
  assert.deepEqual(pluginSays.slice(0, 2), ["reading the list", "TypeError: the list is missing"]);
  assert.match(pluginSays[2], /at .*invoke .*backend\.mjs:1/u);
  assert.match(pluginSays.join("\n"), /no file/u);
  assert.doesNotMatch(pluginSays.join("\n"), /not this/u);
});

test("a backend that ends early: the log has the exit code and what Node.js or the plugin said last", async (t) => {
  const exits = await setup(t, `export const invoke = () => { console.error("giving up"); process.exit(3); };${RESUME}`);
  assert.equal((await exits.invoke()).error.code, "backend_failed");
  assert.deepEqual([exits.entries[0].exit, exits.entries[0].pluginSays], [3, ["giving up"]]);

  const later = await setup(t, `export const tools = [{ name: "add", description: "Adds.", inputSchema: { type: "object" }, run: () => new Promise(() => setTimeout(() => { throw new Error("too late"); }, 10)) }];`);
  await later.invoke({ operation: { name: "add", input: { type: "object" }, result: {} }, toolSettings: {} });
  assert.equal(later.entries[0].operation, "add");
  assert.equal(later.entries[0].exit, 1);
  assert.match(later.entries[0].pluginSays.join("\n"), /Error: too late/u);
});

test("a tool that throws is in the log, and one that says what the agent can correct is not", async (t) => {
  const { invoke, entries } = await setup(t, `export const tools = [{ name: "add", description: "Adds.", inputSchema: { type: "object" }, run: ({ wrong }, { fail }) => wrong ? fail("Name a link.") : undefined.link }];`);
  const tool = { name: "add", pluginId: PLUGIN, input: { type: "object" }, result: {} };
  assert.equal((await invoke({ operation: tool, toolSettings: {}, input: { wrong: true } })).error.code, `${PLUGIN}/failed`);
  assert.equal(entries.length, 0);
  assert.equal((await invoke({ operation: tool, toolSettings: {} })).error.code, "backend_failed");
  assert.match(entries[0].pluginSays[0], /TypeError: Cannot read properties of undefined/u);
});

test("a backend that writes without end is stopped, and the log has its last lines cut short", async (t) => {
  const { invoke, entries } = await setup(t, `export const invoke = () => { for (let n = 0; ; n += 1) console.error(n + " " + "x".repeat(5000)); };${RESUME}`);
  // The Controller answers others meanwhile.
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
  const answer = await invoke({ deadlineMs: 1_500 });
  clearInterval(beat);
  assert.equal(answer.error.code, "timeout");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].code, "timeout");
  assert.ok(entries[0].pluginSays.length >= 1 && entries[0].pluginSays.length <= 20);
  assert.ok(entries[0].pluginSays.every((line) => line.length <= 200));
  assert.ok(longest < 500, `nothing else ran for ${longest} ms`);
  t.diagnostic(`longest pause ${Math.round(longest)} ms, entry of ${JSON.stringify(entries[0]).length} characters`);
});

test("a backend that writes more than fits at once keeps working, and what it threw is not lost", async (t) => {
  const talks = 'for (let n = 0; n < 3000; n += 1) console.error(n + " " + "x".repeat(5000));';
  const works = await setup(t, `export const invoke = () => { ${talks} return [0, {}]; };${RESUME}`);
  assert.equal((await works.invoke()).outcome, "result");
  assert.deepEqual(works.entries, []);
  const throws = await setup(t, `export const invoke = () => { ${talks} throw new Error("the reason"); };${RESUME}`);
  await throws.invoke();
  assert.match(throws.entries[0].pluginSays.join("\n"), /^2999 x[^]*Error: the reason/mu);
});

test("a backend that breaks the contract, or needs too much memory, is in the log", async (t) => {
  const promise = await setup(t, `export const invoke = () => Promise.resolve([0, {}]);${RESUME}`);
  await promise.invoke();
  assert.deepEqual([promise.entries[0].code, promise.entries[0].reason], ["invalid_reply", "returned_promise"]);
  const large = await setup(t, `const all = []; export const invoke = () => { for (;;) all.push(new Array(1e5).fill({})); };${RESUME}`);
  await large.invoke();
  assert.equal(large.entries.length, 1);
  assert.equal(large.entries[0].code, "backend_failed");
});

test("a backend that does not load when it is added is in the log with its mistake", async (t) => {
  const { host, entries, modulePath } = await setup(t, "export const invoke = () => [0, {}];\nundefinedName();\n");
  const check = await host.validateBackend({ pluginId: PLUGIN, backend: { runtime: "javascript", module: modulePath, backendContract: "1.0" } });
  assert.doesNotMatch(JSON.stringify(check), /undefinedName/u);
  assert.equal(entries[0].step, "load");
  assert.match(entries[0].pluginSays[0], /ReferenceError: undefinedName is not defined/u);
});

test("a trap in WebAssembly is in the log", async (t) => {
  const { invoke, entries } = await setup(t, buildTrapWasm(), { file: "backend.wasm" });
  assert.equal((await invoke()).error.code, "backend_failed");
  assert.match(entries[0].pluginSays[0], /RuntimeError: unreachable/u);
});

test("a setup check that fails is in the log without its words, which can hold what a person typed", async (t) => {
  const { host, dir, entries } = await setup(t, `export const checkSetup = (input) => { console.error(JSON.stringify(input)); throw new Error(JSON.stringify(input)); };\nexport const invoke = () => [0, {}];${RESUME}`);
  assert.equal(await host.checkSetup({ pluginId: PLUGIN, userId: "ana", packageDir: dir, module: "backend.mjs", input: { password: "typed-secret" }, deadlineMs: 5_000 }), undefined);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].step, "setup");
  assert.equal("pluginSays" in entries[0], false);
  assert.doesNotMatch(JSON.stringify(entries), /typed-secret/u);
});

test("a call that worked and an error the plugin answers itself leave no entry", async (t) => {
  const { invoke, entries } = await setup(t, `export const invoke = ({ input }) => { console.error("just talking"); return input.wrong ? [2, { code: "example.links/no_link", message: "No link." }] : [0, {}]; };${RESUME}`);
  assert.equal((await invoke()).outcome, "result");
  assert.equal((await invoke({ input: { wrong: true } })).error.code, `${PLUGIN}/no_link`);
  assert.deepEqual(entries, []);
});

test("what a plugin writes stays inside one line of the log and has no character that a terminal obeys", () => {
  const forged = '{"at":"2026-01-01T00:00:00.000Z","event":"signed-out"}';
  const lines = [];
  const write = createFailureLog((event, fields) => lines.push(`${JSON.stringify({ at: "now", event, ...fields })}\n`));
  write({ pluginId: PLUGIN, code: "backend_failed", output: (`one\r\n${forged}\n\u001b[2J\u001b[31mred\u0007\u009b1A\u2028\u202eback\u202c\n\n\tindented\n`) });
  assert.equal(lines[0].match(/\n/gu).length, 1);
  const { event, pluginSays } = JSON.parse(lines[0]);
  assert.equal(event, "plugin-failed");
  assert.deepEqual(pluginSays.slice(0, 2), ["one", forged]);
  assert.doesNotMatch(lines[0].trimEnd(), /[\p{Cc}\p{Cf}\u2028\u2029]|\\u00/u);
  assert.equal(pluginSays.at(-1), "  indented");
  assert.equal(linesOf("y".repeat(1000))[0].length, 200);
});

test("one plugin gets five entries a minute, the fifth says until when, and another plugin has its own", () => {
  let now = 0;
  const entries = [];
  const write = createFailureLog((_event, fields) => entries.push(fields), () => now);
  for (let n = 0; n < 50; n += 1) write({ pluginId: PLUGIN, code: "timeout" });
  assert.equal(entries.length, 5);
  assert.deepEqual(entries.map(({ quietUntil }) => quietUntil), [undefined, undefined, undefined, undefined, "1970-01-01T00:01:00.000Z"]);
  write({ pluginId: "example.notes", code: "timeout" });
  assert.equal(entries.length, 6);
  now = 60_000;
  write({ pluginId: PLUGIN, code: "timeout" });
  assert.equal(entries.length, 7);
});

test("one endless line does not push out the lines before it", async (t) => {
  const { invoke, entries } = await setup(t, `export const invoke = () => { console.error("first"); console.error("second"); process.stderr.write("z".repeat(3e6)); console.error("\\nlast é"); throw new Error("the reason"); };${RESUME}`);
  await invoke();
  const [first, second, long, last, thrown] = entries[0].pluginSays;
  assert.deepEqual([first, second, long.length, last, thrown], ["first", "second", 200, "last é", "Error: the reason"]);
});

test("a call that its caller cancels takes nothing from what the log says of the plugin", async (t) => {
  const { invoke, entries } = await setup(t, `export const invoke = ({ input }) => { if (input.wrong) throw new Error("a real failure"); for (;;); };${RESUME}`);
  for (let n = 0; n < 6; n += 1) assert.equal((await invoke({ signal: AbortSignal.timeout(300) })).error.code, "cancelled");
  assert.deepEqual(entries, []);
  await invoke({ input: { wrong: true } });
  assert.match(entries[0].pluginSays[0], /a real failure/u);
});
