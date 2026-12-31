import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";

import { isAgentValue, isApiValue, protocolDefinesHostOperation, validateHostOperationRequest } from "../src/index.ts";
import type { AccountRead, AccountReadResult, CheckSetup, InvocationCaller, PluginManifest, PluginTools, PluginUse, SetupStatus, StateReadResult, StateWriteResult, ToolCall, ToolDispatch, ToolResult, ToolSettings } from "../src/index.ts";
import { readSchemas } from "../tools/generate-contract.ts";

const { api, agent, layered } = readSchemas();
const packages = JSON.parse(readFileSync(new URL("../../../docs/specifications/plugin-packages.schema.v1.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: true });
ajv.addSchema([api, agent, layered, packages]);

function check(name: string, value: unknown, expected = true) {
  const schema = name === "KiroshiManifest" ? packages : ["AccountRead", "AccountReadResult", "InvocationCaller", "SetupChanged", "ToolSettings", "ToolCall", "ToolDispatch", "ToolResult"].includes(name) ? agent : api;
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${name}`);
  assert.ok(validate);
  assert.equal(validate(value), expected, `${name} ${JSON.stringify(value)}: ${ajv.errorsText(validate.errors)}`);
  if (schema !== packages) assert.equal((schema === agent ? isAgentValue : isApiValue)(name, value, "1.6"), expected);
}

const manifest = {
  pluginId: "bookmarks",
  hostApi: "^1.0.0",
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M1 0h6v8L4 6 1 8Z"/></svg>',
  uses: ["state.read", "state.write", "agent.tools"],
  places: ["server"],
  backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.6", operations: [] },
} satisfies PluginManifest;

it("publishes one set of uses, a package icon and the three offers", () => {
  check("KiroshiManifest", manifest);
  check("KiroshiManifest", { ...manifest, access: { required: [] } }, false);
  check("KiroshiManifest", { ...manifest, uses: ["state.read", "state.read"] }, false);
  check("KiroshiManifest", { ...manifest, backend: { ...manifest.backend, backendContract: "1.5" } }, false);
  check("KiroshiManifest", { ...manifest, icon: "not an image" }, false);
  const connection = { name: "tracker", title: "Issue tracker" };
  check("PluginDisclosure", { uses: manifest.uses, icon: manifest.icon });
  check("PluginDisclosure", { uses: ["connection.call"], connections: [connection] });
  check("PluginDisclosure", { uses: ["connection.call"], connections: [{ ...connection, credential: true }] }, false);
  for (const use of ["required", "on", "off"] satisfies PluginUse[]) check("PluginUse", use);
});

it("keeps an agent and a trigger independent of the person who opened the thread", () => {
  for (const caller of [
    { owner: "thread", origin: "agent" }, { owner: "thread", origin: "trigger" },
    { owner: "team", origin: "job" }, { owner: "team", origin: "person", userId: "ana" },
    { owner: "thread", origin: "person", userId: "ana" }, { owner: "person", origin: "job", userId: "ana" },
  ] satisfies InvocationCaller[]) check("InvocationCaller", caller);
  check("InvocationCaller", { owner: "thread", origin: "agent", userId: "ana" }, false);
  check("InvocationCaller", { owner: "person", origin: "person", userId: "ana" }, false);
  for (const owner of ["thread", "team", "person"]) {
    check("StateRead", { owner, key: "list" });
    check("StateWrite", { owner, key: "list", value: [] });
  }
  check("StateRead", { key: "list" }, false);
  check("StateWrite", { owner: "thread", threadId: "other", key: "list", value: [] }, false);
});

it("supports conditional creation and returns the present state after a stale write", () => {
  const write = { owner: "thread", key: "links", value: ["one"] };
  for (const expectedRevision of [null, 2]) check("StateWrite", { ...write, expectedRevision });
  check("StateWrite", { ...write, expectedRevision: -1 }, false);
  const current = { key: "links", exists: true, value: ["two"], revision: 3 } satisfies StateReadResult;
  check("StateReadResult", current);
  check("StateReadResult", { key: "links", exists: false, value: null, revision: null } satisfies StateReadResult);
  check("StateReadResult", { ...current, revision: null }, false);
  check("StateWriteResult", { written: false, current } satisfies StateWriteResult);
  check("StateWriteResult", { written: false }, false);
  check("StateWriteResult", { key: "links", written: true, revision: 4 } satisfies StateWriteResult);
});

const checkSetup: CheckSetup = async ({ settings }) => {
  if (!settings.name) return { name: "Enter your name" };
  return true;
};

it("lets a backend ask for the sign-in of whoever began the call, and names nobody else", () => {
  check("AccountRead", { operation: "account.read", input: {} } satisfies AccountRead);
  for (const input of [{ userId: "other" }, { email: "ben@example.com" }]) {
    check("AccountRead", { operation: "account.read", input }, false);
    assert.equal(validateHostOperationRequest("account.read", input, "1.6").ok, false);
  }
  for (const version of ["1.5", "1.6"]) {
    const allowed = version === "1.6";
    assert.equal(isAgentValue("HostOperationName", "account.read", version), allowed);
    assert.equal(protocolDefinesHostOperation(version, "account.read"), allowed);
    assert.equal(validateHostOperationRequest("account.read", {}, version).ok, allowed);
  }
  for (const email of ["ana@example.com", null]) check("AccountReadResult", { email } satisfies AccountReadResult);
  for (const invalid of [{}, { email: "" }, { email: "ana@example.com", name: "Ana" }]) check("AccountReadResult", invalid, false);
});

it("distinguishes missing settings, whole-form problems and an unavailable check", async () => {
  check("SetupChanged", { operation: "setup.changed", input: {} });
  for (const version of ["1.5", "1.6"]) {
    const allowed = version === "1.6";
    assert.equal(isAgentValue("HostOperationName", "setup.changed", version), allowed);
    assert.equal(protocolDefinesHostOperation(version, "setup.changed"), allowed);
    assert.equal(validateHostOperationRequest("setup.changed", {}, version).ok, allowed);
    assert.equal(validateHostOperationRequest("setup.changed", { userId: "other" }, version).ok, false);
  }
  check("SetupChanged", { operation: "setup.changed", input: { userId: "other" } }, false);
  for (const settings of [{}, { name: "Ana" }]) check("SetupAnswer", await checkSetup({ settings, owner: {} }));
  check("SetupAnswer", "Choose a signing method");
  for (const invalid of [false, "", {}, { name: "" }]) check("SetupAnswer", invalid, false);
  for (const status of [
    { ready: true }, { ready: false, problem: { name: "Enter your name" } },
    { ready: false, unavailable: true }, { ready: true, unavailable: true },
  ] satisfies SetupStatus[]) check("SetupStatus", status);
  check("SetupStatus", { ready: true, problem: "Missing name" }, false);
});

const tools = [{
  name: "add",
  description: "Bookmark a link in this thread",
  inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  async run(input, { kiroshi, fail }) {
    if (!String(input.url).startsWith("https://")) return fail("Give a link that starts with https://.");
    await kiroshi("state.write", { owner: "thread", key: "link", value: input.url });
    return "Saved";
  },
}] satisfies PluginTools;

it("validates both direct and settings-dependent JavaScript tool exports", async () => {
  const list: PluginTools = ({ settings }) => settings.enabled ? tools : [];
  for (const tool of [...tools, ...await list({ settings: { enabled: true } })]) {
    const { run, ...declaration } = tool;
    check("ExportedTool", declaration);
    assert.ok(ajv.compile(tool.inputSchema)({ url: "https://example.com" }));
    assert.equal(typeof run, "function");
  }
});

it("carries an Agent's tool call through a Controller dispatch and back without a person", () => {
  check("ToolSettings", { enabled: true } satisfies ToolSettings);
  const request = {
    type: "tool_call", requestId: "request-1",
    thread: { environmentId: "dev", threadId: "one" },
    plugin: { pluginId: manifest.pluginId, version: "1.0.0" },
    tool: tools[0]!.name, input: { url: "https://example.com" },
  } satisfies ToolCall;
  check("ToolCall", request);
  check("ToolCall", { ...request, userId: "ana" }, false);
  check("ToolCall", { ...request, thread: { threadId: "one" } }, false);
  check("ToolCall", { ...request, input: null }, false);
  const { thread, plugin, tool, input, requestId } = request;
  const dispatch = {
    type: "dispatch", invocationId: "invocation-1", agentId: "server-1", environmentId: thread.environmentId,
    revision: 1, plugin, tool, input, caller: { owner: "thread", origin: "agent" }, thread, deadlineAt: "2026-01-01T00:00:00.000Z",
  } satisfies ToolDispatch;
  check("ToolDispatch", dispatch);
  check("ToolDispatch", { ...dispatch, operation: "bookmarks/v1/add" }, false);
  check("ToolDispatch", { ...dispatch, caller: { owner: "person", origin: "person", userId: "ana" } }, false);
  const result = { type: "tool_result", requestId, outcome: { result: "Saved" } } satisfies ToolResult;
  const error = { code: "unavailable", reason: "not_assigned", message: "Plugin stopped", target: { kind: "server", environmentId: "dev" } } as const;
  check("ToolResult", result);
  check("ToolResult", { ...result, outcome: { error } } satisfies ToolResult);
  check("ToolResult", { ...result, outcome: { error, result: "Saved" } }, false);
});
