// Runs only in the disposable worker. Discovery and each call evaluate the same export afresh.
import { pathToFileURL } from "node:url";
import { isApiValue } from "@wyrd-company/kiroshi-service-contract";
import { sanitizeMessage } from "./errors.mjs";
import { normalizeJsStepReply } from "./javascript.mjs";
import { compileJsonSchema } from "./json-schema.mjs";

/** What `fail` throws: the only error whose words reach the agent. */
class ToolFailure extends Error {}

export async function readTools(modulePath, settings) {
  const { tools } = await import(pathToFileURL(modulePath).href);
  const entries = typeof tools === "function" ? await tools({ settings }) : tools;
  if (!Array.isArray(entries)) throw new Error("Expected an array of tools.");
  const exports = new Map();
  for (const { name, description, inputSchema, run } of entries) {
    const declaration = { name, description, inputSchema };
    if (!isApiValue("ExportedTool", declaration) || inputSchema.type !== "object" || typeof run !== "function" || exports.has(name)) {
      throw new Error("Invalid or duplicate tool.");
    }
    exports.set(name, { declaration, run, accepts: compileJsonSchema(inputSchema) });
  }
  return exports;
}

export async function runTool(command, send, nextMessage) {
  const { modulePath, toolSettings, operation, input, thread, target, maxMessageBytes } = command;
  const tools = await readTools(modulePath, toolSettings);
  const tool = tools.get(operation);
  if (!tool?.accepts(input)) return { type: "step_invalid", reason: "invalid_tool_call" };

  // The worker protocol has one outstanding host request. Serialize even concurrent calls from a plugin.
  let tail = Promise.resolve();
  const kiroshi = (operation, input) => {
    const request = tail.then(async () => {
      await send({ type: "step_host", operation, input });
      const resume = await nextMessage();
      if (resume?.type !== "resume") throw new Error("Host disconnected.");
      if (resume.outcome.error) throw Object.assign(new Error(resume.outcome.error.message), resume.outcome.error);
      return resume.outcome.result;
    });
    tail = request.catch(() => {});
    return request;
  };
  const fail = (message) => {
    throw new ToolFailure(typeof message === "string" ? message : "");
  };
  let value;
  try {
    value = await tool.run(input, { thread, server: target, kiroshi, fail });
  } catch (error) {
    if (!(error instanceof ToolFailure)) throw error;
    await tail;
    return { type: "step_error", error: { code: "failed", message: sanitizeMessage(error.message, "The tool failed.") } };
  }
  await tail;
  const reply = normalizeJsStepReply([0, value ?? null], maxMessageBytes);
  return reply.kind === "ok" ? { type: "step_result", value: reply.payload } : { type: "step_invalid", reason: "invalid_tool_result" };
}
