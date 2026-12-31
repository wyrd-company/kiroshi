// Calls by ID. A call is identified by its caller and the ID the caller chose, so callers never
// see or cancel each other's calls even when they choose the same ID. The Controller remembers
// each call for `CALL_RETENTION_MS` after its last change: a running call can be cancelled, a
// finished one answers `finished`, and a cancel that arrives before its call is kept, so the call
// is refused as `cancelled` when it arrives and never runs.
import type { ApiError, Caller, CallRequest, CancelResult, Identifier, InvocationCaller, ThreadRef } from "./schema.generated.ts";
import type { CallerModel } from "./model.ts";
import { checkCallRequest } from "./decide.ts";
import type { CallDecisionOptions } from "./decide.ts";
import { idKey } from "./names.ts";
import { acceptsVersion } from "./versions.ts";

/** How long the Controller remembers a call ID after the call's last change. */
export const CALL_RETENTION_MS = 15 * 60 * 1000;

/**
 * Who a call is about and what began it, as an Agent of protocol 1.6 receives it. A person who begins
 * work in a thread stays its initiator, and the thread owns it.
 */
export function invocationCaller({ kind, userId }: Pick<CallerModel, "kind" | "userId">, thread: ThreadRef | undefined): InvocationCaller {
  if (kind === "job") return userId === undefined ? { owner: "team", origin: "job" } : { owner: "person", origin: "job", userId };
  if (userId === undefined) return { owner: "thread", origin: kind === "trigger" ? "trigger" : "agent" };
  return { owner: thread === undefined ? "team" : "thread", origin: "person", userId };
}

/**
 * The `caller` of a dispatch to an Agent that speaks `protocol`. Before 1.6 every caller was a person,
 * so such an Agent cannot run a call without one, and the answer is undefined.
 */
export function dispatchCaller(caller: InvocationCaller, protocol: string): Caller | InvocationCaller | undefined {
  if (acceptsVersion(protocol, "1.6")) return caller;
  return "userId" in caller ? { kind: caller.origin === "job" ? "job" : "user", userId: caller.userId } : undefined;
}

/** The identity a caller's calls are kept under: its person, its own session for a thread session, and otherwise the thread or the team. */
export function callerKey(caller: Pick<CallerModel, "kind" | "userId" | "sessionId" | "thread">): string {
  if (caller.kind === "thread-session") {
    if (caller.sessionId === undefined) throw new Error("a thread session has a session ID");
    return `thread-session:${caller.sessionId}`;
  }
  if (caller.userId !== undefined) return `${caller.kind}:${caller.userId}`;
  return caller.thread === undefined ? "team" : `thread:${idKey(caller.thread.environmentId, caller.thread.threadId)}`;
}

type CallState = "running" | "finished" | "cancel_requested";

/** The calls the Controller remembers, by caller key and call ID. */
export interface CallLedger {
  readonly calls: Readonly<Record<string, { readonly state: CallState; readonly at: number }>>;
}

export const emptyLedger: CallLedger = { calls: {} };

const id = (key: string, callId: Identifier): string => `${key}\u0000${callId}`;

function current(ledger: CallLedger, key: string, callId: Identifier, now: number): CallState | undefined {
  const entry = ledger.calls[id(key, callId)];
  return entry === undefined || now - entry.at > CALL_RETENTION_MS ? undefined : entry.state;
}

function set(ledger: CallLedger, key: string, callId: Identifier, state: CallState, now: number): CallLedger {
  return { calls: { ...ledger.calls, [id(key, callId)]: { state, at: now } } };
}

export type Submission = { readonly outcome: "admitted"; readonly ledger: CallLedger } | { readonly outcome: "error"; readonly error: ApiError; readonly ledger: CallLedger };

/**
 * Admits a call before it is decided, or refuses it: a call ID the caller already used is
 * `invalid_input` (`duplicate_call`), and one the caller already cancelled is `cancelled`.
 */
export function submitCall(ledger: CallLedger, key: string, callId: Identifier, now: number): Submission {
  switch (current(ledger, key, callId, now)) {
    case "running":
    case "finished":
      return { outcome: "error", error: { code: "invalid_input", message: "This call ID was already used.", reason: "duplicate_call" }, ledger };
    case "cancel_requested":
      return { outcome: "error", error: { code: "cancelled", message: "The call was cancelled before it arrived." }, ledger: set(ledger, key, callId, "finished", now) };
    case undefined:
      return { outcome: "admitted", ledger: set(ledger, key, callId, "running", now) };
  }
}

/** Records that a call ended, whatever its outcome. */
export function finishCall(ledger: CallLedger, key: string, callId: Identifier, now: number): CallLedger {
  return set(ledger, key, callId, "finished", now);
}

/** Answers a caller's cancel. A cancel for a call that has not arrived is kept, so that call never runs. */
export function cancelCall(ledger: CallLedger, key: string, callId: Identifier, now: number): { readonly outcome: CancelResult["outcome"]; readonly ledger: CallLedger } {
  switch (current(ledger, key, callId, now)) {
    case "running":
      return { outcome: "cancelled", ledger: set(ledger, key, callId, "finished", now) };
    case "finished":
      return { outcome: "finished", ledger };
    case "cancel_requested":
      return { outcome: "unknown", ledger };
    case undefined:
      return { outcome: "unknown", ledger: set(ledger, key, callId, "cancel_requested", now) };
  }
}

export type Admission = { readonly outcome: "admitted"; readonly request: CallRequest; readonly ledger: CallLedger } | { readonly outcome: "error"; readonly error: ApiError; readonly ledger: CallLedger };

/**
 * Admits a decoded call to the ledger: its version, its credential and its whole shape first,
 * then its call ID. A request refused before its ID is admitted leaves the ledger as it was, so
 * a malformed or unsupported request can neither use up an ID nor answer a later cancel.
 */
export function admitCall(ledger: CallLedger, caller: CallerModel, decoded: unknown, options: Pick<CallDecisionOptions, "apiVersion" | "validateRequest">, now: number): Admission {
  const checked = checkCallRequest(caller, decoded, options);
  if (checked.outcome === "error") return { outcome: "error", error: checked.error, ledger };
  const submitted = submitCall(ledger, callerKey(caller), checked.request.callId, now);
  return submitted.outcome === "admitted" ? { outcome: "admitted", request: checked.request, ledger: submitted.ledger } : submitted;
}
