// Releasing an invocation's outcome to its caller. A result is released only when it matches
// the operation's declared result schema, and an error only when it is the plugin's own,
// qualified by its plugin ID; anything else the backend returns is `invalid_reply`, so a caller
// never receives a result shaped other than the operation declares.
import { PLUGIN_ERROR_CODE_PATTERN } from "./schema.generated.ts";
import type { ApiError, CallResult, Identifier, OperationDescriptor, ResolvedTarget } from "./schema.generated.ts";

/** What a backend returned: a result, or an error object with a code and message. */
export type BackendOutcome = { readonly result: unknown } | { readonly error: { readonly code: string; readonly message: string } };

export type Release = { readonly outcome: "result"; readonly result: CallResult } | { readonly outcome: "error"; readonly error: ApiError };

const invalidReply: ApiError = { code: "invalid_reply", message: "The backend's reply does not match the operation's declaration." };

/** Checks a backend's outcome against the operation and returns what the caller receives. */
export function releaseOutcome(
  call: { readonly callId: Identifier; readonly operation: OperationDescriptor; readonly target: ResolvedTarget },
  outcome: BackendOutcome,
  validateResult: (operation: OperationDescriptor, result: unknown) => boolean,
): Release {
  if ("error" in outcome) {
    const { code, message } = outcome.error;
    const own = PLUGIN_ERROR_CODE_PATTERN.test(code) && code.startsWith(`${call.operation.pluginId}/`);
    return own && typeof message === "string" && message.length > 0 && message.length <= 500 ? { outcome: "error", error: { code, message } } : { outcome: "error", error: invalidReply };
  }
  if (!validateResult(call.operation, outcome.result)) return { outcome: "error", error: invalidReply };
  return { outcome: "result", result: { callId: call.callId, operation: call.operation.name, target: call.target, result: outcome.result } };
}
