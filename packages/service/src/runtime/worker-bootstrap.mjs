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
//    and never sends raw exceptions or stack traces over the control channel. What the plugin threw goes
//    to the error output, whose end the owner of the machine finds in the log.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Socket } from "node:net";
import { inspect } from "node:util";
import { Worker } from "node:worker_threads";

import { linesOf } from "./failure-log.mjs";
import { createFrameReader, FrameError, writeFrame } from "./framing.mjs";
import { classifyStepReply, createJsAdapter, JsContractError, loadJsBackend } from "./javascript.mjs";
import { readProcessStartTime } from "./process-identity.mjs";
import { readTools, runTool } from "./tools.mjs";
import { createWasmAdapter, inspectWasmModule, WasmContractError } from "./wasm.mjs";

const LIFELINE_FD = 3;
const CONTROL_FD = 4;
const CONTROL_OVERHEAD_BYTES = 4096;

const maxMessageArg = Number.parseInt(process.argv[2] ?? "", 10);
const INITIAL_MAX_FRAME_BYTES = Number.isInteger(maxMessageArg) && maxMessageArg > 0 ? maxMessageArg + CONTROL_OVERHEAD_BYTES : 256 * 1024 + CONTROL_OVERHEAD_BYTES;

async function loadWasmBytes(modulePath, maxModuleBytes) {
  const bytes = await readFile(modulePath);
  if (bytes.byteLength > maxModuleBytes) {
    throw new WasmContractError("module_too_large", "WebAssembly module exceeds the maximum module byte limit.");
  }
  return bytes;
}

/** Writes what the plugin threw below what it wrote itself. */
function tell(thrown) {
  try {
    process.stderr.write(`\n${linesOf(inspect(thrown).slice(0, 20_000)).slice(0, 10).join("\n")}\n`);
  } catch {
    // It threw something that cannot be shown.
  }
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

  // Node.js queues what does not fit into a pipe in the process's memory, and sends it when the event loop runs.
  // `invoke` is synchronous, so a plugin that writes much would run into its memory limit, and `process.exit`
  // would drop what it threw. A blocking write waits for the owner, who reads all the time and can end the
  // process while it waits. Node.js documents no way to ask for it. Without it, only the last words can be lost.
  process.stderr._handle?.setBlocking?.(true);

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

  if (command.type === "setup") {
    try {
      const loaded = await loadJsBackend(command.modulePath);
      if (!loaded.ok) throw new Error();
      const answer = Object.hasOwn(loaded.mod, "checkSetup") ? await loaded.mod.checkSetup(command.input) : true;
      await finish({ type: "setup", answer });
    } catch {
      // Neither a plugin exception nor the proposed values belong in a diagnostic.
      await finish({ type: "setup", failed: true });
    }
    return;
  }

  if (command.type === "validate") {
    try {
      if (command.runtime === "javascript") {
        const details = { exports: [] };
        if (command.operationsRequired === false) {
          await import(pathToFileURL(command.modulePath).href);
        } else {
          const loaded = await loadJsBackend(command.modulePath);
          if (!loaded.ok) {
            await finish({ type: "validated", ok: false, reason: loaded.code, message: loaded.message });
            return;
          }
          details.exports.push("invoke", "resume");
        }
        if (command.toolSettings !== undefined) {
          const tools = await readTools(command.modulePath, command.toolSettings);
          details.tools = [...tools.values()].map(({ declaration }) => declaration);
        }
        await finish({ type: "validated", ok: true, runtime: "javascript", details });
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
      tell(error);
      await finish({ type: "validated", ok: false, reason: "load_failed", message: "The backend module failed to load." });
    }
    return;
  }

  if (command.type === "invoke") {
    let runStep;
    try {
      if (command.runtime === "javascript") {
        if (command.toolSettings !== undefined) {
          await finish(await runTool(command, send, nextMessage));
          return;
        }
        const adapter = await createJsAdapter(command.modulePath, { maxMessageBytes });
        runStep = (stepName, payload) => adapter.step(stepName, payload);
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
            return { kind: "failed", error: error.cause ?? error };
          }
        };
      } else {
        await finish({ type: "step_invalid", reason: "unsupported_runtime" });
        return;
      }
    } catch (error) {
      if (error instanceof JsContractError) {
        await finish({ type: "step_invalid", reason: error.code });
        return;
      }
      if (error instanceof WasmContractError && error.code !== "backend_failed") {
        await finish({ type: "step_invalid", reason: error.code });
        return;
      }
      tell(error.cause && error instanceof WasmContractError ? error.cause : error);
      await finish({ type: "step_failed" });
      return;
    }

    let stepName = "invoke";
    let stepInput = {
      operation: command.operation,
      input: command.input,
      ...(command.target !== undefined ? { target: command.target } : {}),
      ...(command.thread !== undefined ? { thread: command.thread } : {}),
    };

    for (;;) {
      const outcome = runStep(stepName, stepInput);
      if (outcome.kind === "failed") {
        tell(outcome.error);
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
