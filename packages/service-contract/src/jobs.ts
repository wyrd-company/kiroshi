// Scheduled job records. Every record of an occurrence is written `pending` before any is
// dispatched, marked `dispatching` before it is sent and sent at most once, so no crash can
// send a record twice or leave part of an occurrence unrecorded.
import type { ApiError, DenialReason, InterruptionReason, JobRecord, JobRecordState, JournalReport, NamedTarget, TerminationReport, UnavailableReason } from "./schema.generated.ts";

/** Something that happens to a record. */
export type RecordEvent =
  /** The use conditions, checked with current access just before dispatch, allow it: mark it `dispatching`, then send it. */
  | { readonly kind: "dispatch" }
  /** The use conditions now deny it: a pairing or grant has gone since the due time. It never runs. */
  | { readonly kind: "denied"; readonly reason: DenialReason }
  /** The target cannot take it: unavailable before dispatch, or refusing or unreachable once sent. */
  | { readonly kind: "unavailable"; readonly reason: UnavailableReason; readonly target: NamedTarget }
  /** The target accepted the dispatch. */
  | { readonly kind: "accepted" }
  | { readonly kind: "completed" }
  | { readonly kind: "failed"; readonly error: ApiError }
  | { readonly kind: "interrupted"; readonly reason: InterruptionReason; readonly target: NamedTarget }
  /** A later report from the target's journal or a reconnecting Agent. */
  | { readonly kind: "report"; readonly report: JournalReport | TerminationReport };

const OPEN: readonly JobRecordState[] = ["pending", "dispatching", "running"];

/** Whether a record still has no outcome. */
export const isOpen = (record: JobRecord): boolean => OPEN.includes(record.state);

/** The states each event may leave from. */
const FROM: Readonly<Record<Exclude<RecordEvent["kind"], "report">, readonly JobRecordState[]>> = {
  dispatch: ["pending"],
  denied: ["pending"],
  unavailable: ["pending", "dispatching"],
  accepted: ["dispatching"],
  completed: ["running"],
  failed: ["running"],
  interrupted: ["dispatching", "running"],
};

/** Applies an event to a record, or throws when the transition is not allowed. A report never changes the outcome. */
export function transitionRecord(record: JobRecord, event: RecordEvent): JobRecord {
  if (event.kind === "report") {
    if (isOpen(record)) throw new Error(`a report arrives only for a record with an outcome: ${record.recordId} is ${record.state}`);
    return { ...record, reports: [...(record.reports ?? []), event.report] };
  }
  if (!FROM[event.kind].includes(record.state)) throw new Error(`${record.recordId}: ${event.kind} is not allowed from ${record.state}`);
  switch (event.kind) {
    case "dispatch":
      return { ...record, state: "dispatching" };
    case "accepted":
      return { ...record, state: "running" };
    case "completed":
      return { ...record, state: "completed" };
    case "failed":
      return { ...record, state: "failed", error: event.error };
    case "denied":
      return { ...record, state: "denied", error: { code: "denied", message: "The job's user no longer has access.", reason: event.reason } };
    case "unavailable":
      return { ...record, state: "unavailable", error: { code: "unavailable", message: "The target could not take the run.", reason: event.reason, target: event.target } };
    case "interrupted":
      return { ...record, state: "interrupted", error: { code: "interrupted", message: "The run was interrupted.", reason: event.reason, target: event.target } };
  }
}

/**
 * The outcome Controller recovery gives a record left open by a crash, before it dispatches
 * anything new. A `pending` record was never sent and is `missed`. A `dispatching` or `running`
 * record may have started work and is `interrupted`. No record runs again.
 */
export function recoverRecord(record: JobRecord, target: NamedTarget): JobRecord {
  switch (record.state) {
    case "pending":
      return { ...record, state: "missed", missedReason: "controller_restart" };
    case "dispatching":
    case "running":
      return { ...record, state: "interrupted", error: { code: "interrupted", message: "The Controller restarted.", reason: "controller_restart", target } };
    default:
      return record;
  }
}
