import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";

import { isAgentValue, isApiValue } from "../src/index.ts";
import type { CheckSetup, InvocationCaller, PluginManifest, PluginTools, PluginUse, SetupStatus } from "../src/index.ts";
import { readSchemas } from "../tools/generate-contract.ts";

const { api, agent, layered } = readSchemas();
const packages = JSON.parse(readFileSync(new URL("../../../docs/specifications/plugin-packages.schema.v1.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: true });
ajv.addSchema([api, agent, layered, packages]);

function check(name: string, value: unknown, expected = true) {
  const schema = name === "KiroshiManifest" ? packages : name === "InvocationCaller" || name === "SetupChanged" ? agent : api;
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${name}`);
  assert.ok(validate);
  assert.equal(validate(value), expected, `${name} ${JSON.stringify(value)}: ${ajv.errorsText(validate.errors)}`);
  if (schema !== packages) assert.equal((schema === agent ? isAgentValue : isApiValue)(name, value, "1.6"), expected);
}

const manifest = {
  pluginId: "bookmarks",
  hostApi: "^1.0.0",
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M1 0h6v8L4 6 1 8Z"/></svg>',
  uses: ["state.read", "state.write"],
  places: ["server"],
  backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.6", operations: [] },
} satisfies PluginManifest;

it("publishes one set of uses, a package icon and the three offers", () => {
  check("KiroshiManifest", manifest);
  check("KiroshiManifest", { ...manifest, access: { required: [] } }, false);
  check("KiroshiManifest", { ...manifest, uses: ["state.read", "state.read"] }, false);
  check("KiroshiManifest", { ...manifest, backend: { ...manifest.backend, backendContract: "1.5" } }, false);
  check("KiroshiManifest", { ...manifest, icon: "not an image" }, false);
  check("PluginDisclosure", { uses: manifest.uses, icon: manifest.icon });
  for (const use of ["required", "on", "off"] satisfies PluginUse[]) check("PluginUse", use);
});

it("keeps an agent and a trigger independent of the person who opened the thread", () => {
  for (const caller of [
    { owner: "thread", origin: "agent" }, { owner: "thread", origin: "trigger" },
    { owner: "team", origin: "job" }, { owner: "person", origin: "person", userId: "ana" },
    { owner: "thread", origin: "person", userId: "ana" }, { owner: "person", origin: "job", userId: "ana" },
  ] satisfies InvocationCaller[]) check("InvocationCaller", caller);
  check("InvocationCaller", { owner: "thread", origin: "agent", userId: "ana" }, false);
  for (const owner of ["thread", "team", "person"]) {
    check("StateRead", { owner, key: "list" });
    check("StateWrite", { owner, key: "list", value: [] });
  }
  check("StateRead", { key: "list" }, false);
  check("StateWrite", { owner: "thread", threadId: "other", key: "list", value: [] }, false);
});

const checkSetup: CheckSetup = async ({ settings }) => {
  if (!settings.name) return { name: "Enter your name" };
  return true;
};

it("distinguishes missing settings, whole-form problems and an unavailable check", async () => {
  check("SetupChanged", { operation: "setup.changed", input: {} });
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
  async run(input, { kiroshi }) {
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
