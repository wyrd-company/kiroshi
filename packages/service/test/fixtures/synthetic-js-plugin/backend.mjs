// Reproducible synthetic JavaScript backend implementing Kiroshi backend contract 1.0.
// Matches the exact common conformance modes implemented by `synthetic-wasm-plugin`.
let pendingMode = null;
let pendingText = "";
let stepCount = 0;

export function invoke(message) {
  const { mode, text } = message.input;
  pendingMode = mode;
  pendingText = text;
  stepCount = 1;

  if (mode === "direct") {
    return [0, { text, steps: 1 }];
  }
  if (mode === "yield_read" || mode === "multi_step") {
    return [1, { operation: "state.read", input: { key: text } }];
  }
  if (mode === "plugin_error") {
    return [2, { code: "example.conformance/not_found", message: text }];
  }
  if (mode === "foreign_error") {
    return [2, { code: "other.plugin/spoof", message: text }];
  }
  if (mode === "undeclared_host_op") {
    return [1, { operation: "thread.command", input: { command: "noop" } }];
  }
  if (mode === "bad_schema") {
    return [0, { wrongField: text }];
  }
  return [2, { code: "example.conformance/unknown_mode", message: "Unknown mode." }];
}

export function resume(outcome) {
  stepCount += 1;
  if (outcome && typeof outcome === "object" && Object.hasOwn(outcome, "error")) {
    return [2, { code: "example.conformance/host_error", message: String(outcome.error?.message ?? "Host error") }];
  }
  if (pendingMode === "multi_step" && stepCount === 2) {
    const readValue = String(outcome?.result?.value ?? pendingText);
    pendingText = readValue;
    return [1, { operation: "state.write", input: { key: "last", value: readValue } }];
  }
  if (pendingMode === "multi_step" && stepCount === 3) {
    return [0, { text: pendingText, steps: 3 }];
  }
  return [0, { text: String(outcome?.result?.value ?? ""), steps: 2 }];
}
