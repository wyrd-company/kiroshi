// Inert disposable worker bootstrap process.
//
// Startup invariants (matching `service-roles.yml` `worker-lifetime` and `service-contract.yml`):
// 1. Loads ZERO plugin code on startup.
// 2. Immediately launches the watchdog thread reading the lifeline pipe (fd 3).
// 3. Reports `{ type: "armed", pid, startTime }` on the control channel (fd 4) only after the
//    watchdog thread signals it is armed.
// 4. Waits inertly for the owner's command (`validate` or `invoke`) on fd 4; exits cleanly without
//    loading any plugin code if fd 4 closes before a command arrives.
// 5. Runs exactly one validation or invocation under backend contract 1.0 (JavaScript or Wasm)
//    and never leaks raw exceptions or stack traces to the owner.
import { readFile } from "node:fs/promises";
import { Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { HOST_OPERATIONS } from "@wyrd-company/kiroshi-service-contract";

import { createFrameReader, FrameError, writeFrame } from "./framing.mjs";
import { readProcessStartTime } from "./process-identity.mjs";
import { createWasmAdapter, inspectWasmModule, WasmContractError } from "./wasm.mjs";

const LIFELINE_FD = 3;
const CONTROL_FD = 4;
const CONTROL_OVERHEAD_BYTES = 4096;
const HOST_OPS = new Set(HOST_OPERATIONS);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const maxMessageArg = Number.parseInt(process.argv[2] ?? "", 10);
const INITIAL_MAX_FRAME_BYTES = Number.isInteger(maxMessageArg) && maxMessageArg > 0 ? maxMessageArg + CONTROL_OVERHEAD_BYTES : 256 * 1024 + CONTROL_OVERHEAD_BYTES;

function isThenable(value) {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a JavaScript backend step's synchronous return value against backend contract 1.0. */
function normalizeJsStepReply(reply, maxMessageBytes) {
  if (isThenable(reply)) return { kind: "invalid", reason: "returned_promise" };
  if (!Array.isArray(reply) || reply.length !== 2) return { kind: "invalid", reason: "invalid_tuple" };
  const [tag, rawPayload] = reply;
  if (tag !== 0 && tag !== 1 && tag !== 2) return { kind: "invalid", reason: "invalid_tag" };
  if (isThenable(rawPayload)) return { kind: "invalid", reason: "returned_promise" };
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

/** Validates the semantic shape of a normalized `[tag, payload]` step reply. */
function classifyStepReply(tag, payload) {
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

async function loadJsModule(modulePath) {
  const mod = await import(pathToFileURL(modulePath).href);
  if (typeof mod.invoke !== "function" || typeof mod.resume !== "function") {
    return { ok: false, code: "missing_export", message: "JavaScript backend must export `invoke` and `resume` functions." };
  }
  if (mod.invoke instanceof AsyncFunction || mod.resume instanceof AsyncFunction) {
    return { ok: false, code: "async_export", message: "JavaScript backend exports `invoke` and `resume` must be synchronous." };
  }
  return { ok: true, mod };
}

async function loadWasmBytes(modulePath, maxModuleBytes) {
  const bytes = await readFile(modulePath);
  if (bytes.byteLength > maxModuleBytes) {
    throw new WasmContractError("module_too_large", "WebAssembly module exceeds the maximum module byte limit.");
  }
  return bytes;
}

function armWatchdog() {
  return new Promise((resolve, reject) => {
    const watchdog = new Worker(new URL("./watchdog-thread.mjs", import.meta.url), {
      workerData: { fd: LIFELINE_FD },
    });
    watchdog.once("message", (msg) => {
      if (msg === "armed") {
        watchdog.unref();
        resolve(watchdog);
      }
    });
    watchdog.once("error", reject);
    watchdog.once("exit", (code) => {
      reject(new Error(`Watchdog exited unexpectedly with code ${code}.`));
    });
  });
}

async function main() {
  const control = new Socket({ fd: CONTROL_FD, readable: true, writable: true });
  control.on("error", () => process.exit(1));

  // Queue incoming control frames so `invoke` can await `resume` cleanly.
  const queue = [];
  let waiting = null;
  let streamEnded = false;
  let maxFrameBytes = INITIAL_MAX_FRAME_BYTES;

  const reader = createFrameReader(control, {
    maxBytes: maxFrameBytes,
    onMessage(message) {
      if (waiting) {
        const { resolve } = waiting;
        waiting = null;
        resolve(message);
      } else {
        queue.push(message);
      }
    },
    onError() {
      streamEnded = true;
      if (waiting) {
        const { reject } = waiting;
        waiting = null;
        reject(new FrameError("control_error", "Control channel framing error."));
      }
    },
    onEnd() {
      streamEnded = true;
      if (waiting) {
        const { resolve } = waiting;
        waiting = null;
        resolve(null);
      }
    },
  });

  const nextMessage = () => {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    if (streamEnded) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      waiting = { resolve, reject };
    });
  };

  const send = async (message) => {
    await writeFrame(control, message, maxFrameBytes);
  };

  let watchdog = null;
  const finish = async (message, exitCode = 0) => {
    try {
      if (message) await send(message);
    } catch {
      // Owner already closed the channel.
    }
    try {
      watchdog?.postMessage("disarm");
    } catch {
      // Ignore if watchdog already stopped.
    }
    reader.stop();
    control.end();
    process.exit(exitCode);
  };

  // Step 1: Arm watchdog thread on fd 3 BEFORE reporting armed or loading any plugin code.
  watchdog = await armWatchdog();
  const startTime = readProcessStartTime(process.pid);
  if (!startTime) {
    process.exit(1);
  }
  await send({ type: "armed", pid: process.pid, startTime });

  // Step 2: Wait inertly for the owner's single command (`validate` or `invoke`).
  const command = await nextMessage();
  if (!command || typeof command !== "object") {
    await finish(null, 0);
    return;
  }

  const maxMessageBytes = typeof command.maxMessageBytes === "number" ? command.maxMessageBytes : 256 * 1024;
  const maxMemoryBytes = typeof command.maxMemoryBytes === "number" ? command.maxMemoryBytes : 64 * 1024 * 1024;
  const maxModuleBytes = typeof command.maxModuleBytes === "number" ? command.maxModuleBytes : 16 * 1024 * 1024;
  maxFrameBytes = maxMessageBytes + CONTROL_OVERHEAD_BYTES;

  if (command.type === "validate") {
    try {
      if (command.runtime === "javascript") {
        const loaded = await loadJsModule(command.modulePath);
        if (!loaded.ok) {
          await finish({ type: "validated", ok: false, reason: loaded.code, message: loaded.message });
          return;
        }
        await finish({ type: "validated", ok: true, runtime: "javascript", details: { exports: ["invoke", "resume"] } });
        return;
      }
      if (command.runtime === "wasm") {
        const bytes = await loadWasmBytes(command.modulePath, maxModuleBytes);
        const details = inspectWasmModule(bytes, { maxMemoryBytes });
        const compiled = await WebAssembly.compile(bytes);
        if (WebAssembly.Module.imports(compiled).length !== 0) {
          await finish({ type: "validated", ok: false, reason: "unexpected_imports", message: "WebAssembly backends must not declare imports." });
          return;
        }
        await WebAssembly.instantiate(compiled, {});
        await finish({ type: "validated", ok: true, runtime: "wasm", details });
        return;
      }
      await finish({ type: "validated", ok: false, reason: "unsupported_runtime", message: "Unsupported backend runtime." });
    } catch (error) {
      if (error instanceof WasmContractError) {
        await finish({ type: "validated", ok: false, reason: error.code, message: error.message });
        return;
      }
      await finish({ type: "validated", ok: false, reason: "load_failed", message: "The backend module failed to load." });
    }
    return;
  }

  if (command.type === "invoke") {
    let runStep;
    try {
      if (command.runtime === "javascript") {
        const loaded = await loadJsModule(command.modulePath);
        if (!loaded.ok) {
          await finish({ type: "step_invalid", reason: loaded.code });
          return;
        }
        const mod = loaded.mod;
        runStep = (stepName, payload) => {
          let raw;
          try {
            raw = mod[stepName](payload);
          } catch {
            return { kind: "failed" };
          }
          return normalizeJsStepReply(raw, maxMessageBytes);
        };
      } else if (command.runtime === "wasm") {
        const bytes = await loadWasmBytes(command.modulePath, maxModuleBytes);
        const adapter = await createWasmAdapter(bytes, { maxMemoryBytes, maxMessageBytes });
        runStep = (stepName, payload) => {
          try {
            const [tag, value] = adapter.step(stepName, payload);
            return { kind: "ok", tag, payload: value };
          } catch (error) {
            if (error instanceof WasmContractError && error.code === "invalid_reply") {
              return { kind: "invalid", reason: "wasm_invalid_reply" };
            }
            return { kind: "failed" };
          }
        };
      } else {
        await finish({ type: "step_invalid", reason: "unsupported_runtime" });
        return;
      }
    } catch (error) {
      if (error instanceof WasmContractError && error.code !== "backend_failed") {
        await finish({ type: "step_invalid", reason: error.code });
        return;
      }
      await finish({ type: "step_failed" });
      return;
    }

    let stepName = "invoke";
    let stepInput = { operation: command.operation, input: command.input };

    for (;;) {
      const outcome = runStep(stepName, stepInput);
      if (outcome.kind === "failed") {
        await finish({ type: "step_failed" });
        return;
      }
      if (outcome.kind === "invalid") {
        await finish({ type: "step_invalid", reason: outcome.reason });
        return;
      }
      const classified = classifyStepReply(outcome.tag, outcome.payload);
      if (classified.type === "result") {
        await finish({ type: "step_result", value: classified.value });
        return;
      }
      if (classified.type === "plugin_error") {
        await finish({ type: "step_error", error: classified.error });
        return;
      }
      if (classified.type === "invalid") {
        await finish({ type: "step_invalid", reason: classified.reason });
        return;
      }
      // Host operation request (tag 1): forward to owner and wait for `resume`.
      await send({ type: "step_host", operation: classified.operation, input: classified.input });
      const next = await nextMessage();
      if (!next || next.type !== "resume") {
        await finish(null, 0);
        return;
      }
      stepName = "resume";
      stepInput = next.outcome;
    }
  }

  await finish({ type: "step_invalid", reason: "unknown_command" }, 1);
}

main().catch(() => {
  process.exit(1);
});
