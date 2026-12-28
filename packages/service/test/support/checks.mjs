// Plugins that say what is left to do on a host, and what their checks did there.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { writePlugin } from "./adding.mjs";

export const STEP = { state: "action-needed", title: "Install the link helper", text: "Links open through a small helper.", command: "example-links install" };

/**
 * A plugin whose check runs `body`, a function's body with the `message` that the plugin gets and `helper`,
 * the file that its step makes on the target's host. Each check writes when it began and ended.
 */
export function writeChecked(scratch, pluginId, { body = `return [0, existsSync(helper) ? { state: "ready" } : ${JSON.stringify(STEP)}];`, resume = "return [0, outcome];", result = { type: "object" }, backend = {}, version = "1.0.0", ...more } = {}) {
  const operation = (name) => ({ name: `${pluginId}/v1/${name}`, input: { type: "object" }, result, access: [], thread: "none" });
  const code = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const wrote = (at, message) => appendFileSync(${JSON.stringify(join(scratch, "checks.jsonl"))}, JSON.stringify({ plugin: ${JSON.stringify(pluginId)}, on: message.target.agentId ?? "controller", at, time: Date.now() }) + "\\n");
const check = (message, helper) => { ${body} };
export function invoke(message) {
  if (!message.operation.endsWith("/left")) return [0, { state: "answered" }];
  wrote("began", message);
  const step = check(message, ${JSON.stringify(join(scratch, "helper-"))} + (message.target.agentId ?? "controller"));
  wrote("ended", message);
  return step;
}
export function resume(outcome) { ${resume} }
`;
  return writePlugin(scratch, version, { pluginId, name: `@example/kiroshi-${pluginId.split(".")[1]}`, code, backend: { backendContract: "1.4", operations: [operation("where"), operation("left")], check: `${pluginId}/v1/left`, ...backend }, ...more });
}

export const helperOn = (scratch, on) => join(scratch, `helper-${on}`);

/** What the checks wrote: `[plugin, "began" or "ended", time]` for each, on one target. */
export function checksOn(scratch, on) {
  let lines;
  try {
    lines = readFileSync(join(scratch, "checks.jsonl"), "utf8").trim().split("\n");
  } catch {
    return [];
  }
  return lines.map((line) => JSON.parse(line)).filter((entry) => entry.on === on).map(({ plugin, at, time }) => [plugin, at, time]);
}
