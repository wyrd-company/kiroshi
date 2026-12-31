// JavaScript backend contract 1.0 adapter and shared step-reply classifier.
//
// Enforces the plugin host design's `runtime-adapters` and `failures` rules:
// - Requires synchronous `invoke(message)` and `resume(outcome)` function exports; rejects
//   missing, non-function, async, generator, and async-generator exports before activation.
// - Rejects returned Promises or thenables (top-level or nested), malformed tuples, unknown
//   tags, non-JSON values (undefined, BigInt, circular structures, functions, symbols), and
//   serialized UTF-8 replies exceeding `maxMessageBytes` as `invalid_reply`.
// - Maps thrown exceptions to `backend_failed`, with the error for the log and never for the caller.
import { pathToFileURL } from "node:url";

import { HOST_OPERATIONS } from "@wyrd-company/kiroshi-service-contract";

const HOST_OPS = new Set(HOST_OPERATIONS);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;
const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor;

export class JsContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "JsContractError";
    this.code = code;
  }
}

function isThenable(value) {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containsInvalidJsValue(value, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string" || type === "boolean") return null;
  if (type === "number") return Number.isFinite(value) ? null : "non_json_payload";
  if (type === "undefined" || type === "bigint" || type === "symbol") return "non_json_payload";
  if (type === "function") return isThenable(value) ? "returned_promise" : "non_json_payload";
  if (isThenable(value)) return "returned_promise";
  if (seen.has(value)) return "non_json_payload";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const bad = containsInvalidJsValue(value[i], seen);
        if (bad) return bad;
      }
      return null;
    }
    for (const key of Object.keys(value)) {
      const bad = containsInvalidJsValue(value[key], seen);
      if (bad) return bad;
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

/** Validates a JavaScript backend step's synchronous return value against backend contract 1.0. */
export function normalizeJsStepReply(reply, maxMessageBytes) {
  if (isThenable(reply)) return { kind: "invalid", reason: "returned_promise" };
  if (!Array.isArray(reply) || reply.length !== 2) return { kind: "invalid", reason: "invalid_tuple" };
  const [tag, rawPayload] = reply;
  if (tag !== 0 && tag !== 1 && tag !== 2) return { kind: "invalid", reason: "invalid_tag" };
  let badValue;
  try {
    badValue = containsInvalidJsValue(rawPayload);
  } catch (error) {
    return { kind: "failed", error };
  }
  if (badValue) return { kind: "invalid", reason: badValue };

  let serialized;
  try {
    serialized = JSON.stringify(rawPayload);
  } catch {
    return { kind: "invalid", reason: "non_json_payload" };
  }
  if (typeof serialized !== "string") return { kind: "invalid", reason: "non_json_payload" };
  if (Buffer.byteLength(serialized, "utf8") > maxMessageBytes) return { kind: "invalid", reason: "message_too_large" };
  return { kind: "ok", tag, payload: JSON.parse(serialized) };
}

/** Validates the semantic shape of a normalized `[tag, payload]` step reply for both JS and Wasm. */
export function classifyStepReply(tag, payload) {
  if (tag === 0) return { type: "result", value: payload };
  if (tag === 1) {
    if (!isPlainObject(payload) || !Object.hasOwn(payload, "operation") || !Object.hasOwn(payload, "input")) {
      return { type: "invalid", reason: "invalid_host_request" };
    }
    const keys = Object.keys(payload);
    if (keys.length !== 2 || typeof payload.operation !== "string" || !HOST_OPS.has(payload.operation)) {
      return { type: "invalid", reason: "invalid_host_operation" };
    }
    return { type: "host_request", operation: payload.operation, input: payload.input };
  }
  if (tag === 2) {
    if (!isPlainObject(payload) || typeof payload.code !== "string" || typeof payload.message !== "string") {
      return { type: "invalid", reason: "invalid_error_payload" };
    }
    const keys = Object.keys(payload);
    if (keys.length !== 2) return { type: "invalid", reason: "invalid_error_payload" };
    return { type: "plugin_error", error: { code: payload.code, message: payload.message } };
  }
  return { type: "invalid", reason: "invalid_tag" };
}

/** Loads a JavaScript backend module and checks that `invoke` and `resume` are synchronous functions. */
export async function loadJsBackend(modulePath) {
  const mod = await import(pathToFileURL(modulePath).href);
  if (typeof mod.invoke !== "function" || typeof mod.resume !== "function") {
    return { ok: false, code: "missing_export", message: "JavaScript backend must export `invoke` and `resume` functions." };
  }
  if (
    mod.invoke instanceof AsyncFunction ||
    mod.resume instanceof AsyncFunction ||
    mod.invoke instanceof GeneratorFunction ||
    mod.resume instanceof GeneratorFunction ||
    mod.invoke instanceof AsyncGeneratorFunction ||
    mod.resume instanceof AsyncGeneratorFunction
  ) {
    return { ok: false, code: "async_export", message: "JavaScript backend exports `invoke` and `resume` must be synchronous functions." };
  }
  return { ok: true, mod };
}

/**
 * Loads a JavaScript backend module and returns `{ details, step }` matching the Wasm adapter's
 * step contract.
 */
export async function createJsAdapter(modulePath, { maxMessageBytes }) {
  const loaded = await loadJsBackend(modulePath);
  if (!loaded.ok) {
    throw new JsContractError(loaded.code, loaded.message);
  }
  const { mod } = loaded;
  return {
    details: { runtime: "javascript", exports: ["invoke", "resume"] },
    step(stepName, message) {
      if (stepName !== "invoke" && stepName !== "resume") {
        throw new JsContractError("invalid_reply", `Unknown step \`${stepName}\`.`);
      }
      let raw;
      try {
        raw = mod[stepName](message);
      } catch (error) {
        return { kind: "failed", error };
      }
      return normalizeJsStepReply(raw, maxMessageBytes);
    },
  };
}
