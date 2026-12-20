// Caller-safe runtime errors and HTTP status mapping. Every error produced here conforms strictly
// to `@wyrd-company/kiroshi-service-contract`'s `ApiError` schema (`service-contract.api.schema.v1.json`)
// and withholds raw exceptions, stack traces, file paths, Wasm trap internals and credentials.
import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

export const MAX_ERROR_MESSAGE_LENGTH = 500;

/** Maps every contract `ApiError` code to the HTTP status defined by `service-contract.yml`. */
export const ERROR_HTTP_STATUS = Object.freeze({
  invalid_input: 400,
  unsupported_version: 400,
  unauthenticated: 401,
  denied: 403,
  unknown_operation: 404,
  refused: 409,
  cancelled: 409,
  unavailable: 503,
  interrupted: 502,
  backend_failed: 502,
  invalid_reply: 502,
  timeout: 504,
});

/** Safe default messages for interruption reasons. */
export const INTERRUPTION_MESSAGES = Object.freeze({
  access_revoked: "The invocation stopped because caller access was revoked.",
  withdrawn: "The invocation stopped because the plugin was withdrawn from its target.",
  agent_revoked: "The invocation stopped because the target Agent was revoked.",
  server_lost: "The invocation stopped because the target server became unavailable or changed.",
  connection_lost: "The invocation stopped because the Agent connection was lost.",
  controller_restart: "The invocation stopped because the Kiroshi Controller restarted.",
});

/** Safe default messages for runtime-originated invalid_input reasons. */
export const INVALID_INPUT_MESSAGES = Object.freeze({
  malformed_request: "The request does not match the declared API version's schema.",
  missing_target: "The call names no target.",
  thread_context_missing: "The call addresses the thread's server without a verified thread context.",
  target_conflict: "The call's server differs from the server of its thread.",
  input_schema: "The input does not match the operation's input schema.",
  duplicate_call: "This call ID was already used.",
});

/**
 * Ensures a caller-safe message fits the contract's `Message` bounds (1..500 Unicode code points)
 * and contains no ASCII control characters (except spaces).
 */
export function sanitizeMessage(message, fallback) {
  const source = typeof message === "string" ? message : "";
  const cleaned = source.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return fallback;
  const chars = [...cleaned];
  if (chars.length <= MAX_ERROR_MESSAGE_LENGTH) return cleaned;
  return `${chars.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1).join("")}…`;
}

/** Validates an error against the contract `ApiError` schema before returning it. */
export function assertApiError(error) {
  if (!isApiValue("ApiError", error)) {
    throw new Error(`Constructed error does not satisfy ApiError schema: ${JSON.stringify(error)}`);
  }
  return error;
}

export function backendFailed(message = "The plugin backend failed during execution.") {
  return assertApiError({
    code: "backend_failed",
    message: sanitizeMessage(message, "The plugin backend failed during execution."),
  });
}

export function invalidReply(message = "The backend's reply does not match the backend contract.") {
  return assertApiError({
    code: "invalid_reply",
    message: sanitizeMessage(message, "The backend's reply does not match the backend contract."),
  });
}

export function timeoutError(message = "The invocation exceeded its deadline.") {
  return assertApiError({
    code: "timeout",
    message: sanitizeMessage(message, "The invocation exceeded its deadline."),
  });
}

export function cancelledError(message = "The invocation was cancelled.") {
  return assertApiError({
    code: "cancelled",
    message: sanitizeMessage(message, "The invocation was cancelled."),
  });
}

export function interruptedError(reason, target, message) {
  const fallback = INTERRUPTION_MESSAGES[reason] ?? "The invocation stopped before completing.";
  return assertApiError({
    code: "interrupted",
    message: sanitizeMessage(message ?? fallback, fallback),
    reason,
    target,
  });
}

export function invalidInputError(reason, message) {
  const fallback = INVALID_INPUT_MESSAGES[reason] ?? "The input is not valid.";
  return assertApiError({
    code: "invalid_input",
    message: sanitizeMessage(message ?? fallback, fallback),
    reason,
  });
}

/** Returns the contract HTTP status code for any valid `ApiError` (422 for plugin-qualified errors). */
export function httpStatusForError(error) {
  if (error && typeof error.code === "string") {
    if (Object.hasOwn(ERROR_HTTP_STATUS, error.code)) return ERROR_HTTP_STATUS[error.code];
    if (error.code.includes("/")) return 422;
  }
  return 502;
}
