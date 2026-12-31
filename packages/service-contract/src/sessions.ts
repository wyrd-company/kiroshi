// Pairing sessions at the holder: how a holder tells a definitive stock rejection from a lost
// connection, what its server's state is, how it ends a pairing, and the state the Controller
// records for an ended pairing's stock session.
import { DELETION_STEPS } from "./schema.generated.ts";
import type { ApiError, AuthSessionId, CallerKind, DeletionAck, EnvironmentId, Identifier, RecordedSession, ServerObservation, SessionMark, SessionState } from "./schema.generated.ts";

/** What happened to a request or connection the holder made with a pairing's session. */
export type ServerFailure =
  | { readonly kind: "closed" }
  | { readonly kind: "timeout" }
  | { readonly kind: "network" }
  | { readonly kind: "response"; readonly status: number; readonly body?: unknown };

export type ServerFailureEffect =
  /** The session may still be valid. Keep it, report `unavailable` while no other connection confirms the server, and retry. */
  | { readonly effect: "retry" }
  /** The server definitively rejected the session. End the pairing. */
  | { readonly effect: "session_rejected"; readonly cause: "session_expired" | "session_revoked" };

/**
 * Classifies a failed request or connection. Only a completed 401 response whose body is the
 * stock `auth_invalid` error naming `session_expired` or `session_revoked` is definitive. The
 * stock server closes an RPC connection when it invalidates its session without saying why,
 * so a closed connection is never a rejection on its own: the holder learns the cause from its
 * next authenticated request. Every other failure, including a 401 that names no cause or a
 * proof-of-possession failure, leaves the session in place.
 */
export function classifyServerFailure(failure: ServerFailure): ServerFailureEffect {
  if (failure.kind !== "response" || failure.status !== 401) return { effect: "retry" };
  const body = failure.body;
  if (typeof body !== "object" || body === null) return { effect: "retry" };
  const { code, credentialFailureReason } = body as { readonly code?: unknown; readonly credentialFailureReason?: unknown };
  if (code === "auth_invalid" && (credentialFailureReason === "session_expired" || credentialFailureReason === "session_revoked")) {
    return { effect: "session_rejected", cause: credentialFailureReason };
  }
  return { effect: "retry" };
}

/** One session an Agent holds, as its server confirmation sees it. */
export interface HeldSession {
  readonly sessionId: AuthSessionId;
  /** Whether an authenticated connection with this session is open, and the identity it reported. */
  readonly connection: { readonly open: false } | { readonly open: true; readonly environmentId: EnvironmentId };
}

/**
 * The Agent's server observation, from the sessions it still holds. Confirmed while an open
 * connection reports the approved identity; changed when one reports another; unconfirmed when
 * the Agent holds no session; otherwise unavailable.
 */
export function observeServer(approved: Identifier, sessions: readonly HeldSession[]): ServerObservation {
  if (sessions.length === 0) return { state: "unconfirmed" };
  const open = sessions.flatMap((session) => (session.connection.open ? [session.connection.environmentId] : []));
  const other = open.find((environmentId) => environmentId !== approved);
  if (other !== undefined) return { state: "changed", environmentId: other };
  if (open.length > 0) return { state: "confirmed", environmentId: approved };
  return { state: "unavailable" };
}

/** What a holder does to end a pairing. Each step must finish before the next starts. */
export interface PairingHolder {
  /** Refuse new requests with the session and wait for those in flight. */
  stopRequests(): Promise<void>;
  /** Stop renewing the session. */
  stopRenewal(): Promise<void>;
  /** Close every connection authenticated with the session, including the RPC connection, and wait until each has closed. */
  closeTransports(): Promise<void>;
  /** Delete the token, renewal material and proof key from the holder's store. */
  deleteCredentials(): Promise<void>;
}

/**
 * Ends a pairing at its holder in the only allowed order and returns the acknowledgement. The
 * transports close before the credentials are deleted, and the acknowledgement exists only
 * after both, so `deleted` is never recorded for a session a live connection still uses. A
 * failed step throws, and no acknowledgement is sent.
 */
export async function endPairing(holder: PairingHolder, pairingId: Identifier, sessionId: AuthSessionId): Promise<DeletionAck> {
  await holder.stopRequests();
  await holder.stopRenewal();
  await holder.closeTransports();
  await holder.deleteCredentials();
  return { pairingId, sessionId, steps: [...DELETION_STEPS] };
}

/** Whether an acknowledgement lists the four deletion steps in their order. */
export function completeDeletion(ack: DeletionAck): boolean {
  return ack.steps.length === DELETION_STEPS.length && ack.steps.every((step, index) => step === DELETION_STEPS[index]);
}

/** Something the Controller learns about an ended pairing's session. */
export type SessionEvent =
  /** The holder acknowledged ending it. */
  | { readonly kind: "ack"; readonly ack: DeletionAck }
  /** The holder could not acknowledge: disconnected, revoked, replaced after losing its state, failed, or silent past the bounded wait. */
  | { readonly kind: "no_ack"; readonly cause: "disconnected" | "revoked" | "replaced" | "failed" | "timeout" }
  /** The server's owner recorded revoking the session or finding it gone from the stock list. */
  | { readonly kind: "marked_revoked" };

/**
 * The state the Controller records for an ended pairing's session. An incomplete or
 * out-of-order acknowledgement is not a deletion. A later acknowledgement, such as one a
 * disconnected Agent delivers at its next reconciliation, moves `deletion_unconfirmed` to
 * `deleted`. `marked_revoked` is the owner's record and stays.
 */
export function recordSession(current: SessionState | undefined, event: SessionEvent): SessionState {
  if (current === "marked_revoked") return current;
  switch (event.kind) {
    case "marked_revoked":
      return "marked_revoked";
    case "ack":
      return completeDeletion(event.ack) ? "deleted" : (current ?? "deletion_unconfirmed");
    case "no_ack":
      return current === "deleted" ? "deleted" : "deletion_unconfirmed";
  }
}

export type SessionMarking = { readonly outcome: "recorded"; readonly session: RecordedSession; readonly sessions: readonly RecordedSession[] } | { readonly outcome: "error"; readonly error: ApiError };

/**
 * Records that a server's owner revoked a recorded session or found it gone from the stock list.
 * A service owner, or the user whose session it was, records it; a thread session cannot.
 */
export function markSessionRevoked(
  sessions: readonly RecordedSession[],
  owners: readonly Identifier[],
  actor: { readonly userId: Identifier; readonly kind: CallerKind },
  request: SessionMark,
): SessionMarking {
  if (actor.kind === "thread-session") return { outcome: "error", error: { code: "denied", message: "A thread session reaches only its approved tools and its own thread's events.", reason: "outside_session_scope" } };
  const session = sessions.find((candidate) => candidate.environmentId === request.environmentId && candidate.sessionId === request.sessionId);
  if (session === undefined) return { outcome: "error", error: { code: "refused", message: "No ended pairing recorded that session.", reason: "unknown_session", names: [request.sessionId] } };
  if (!owners.includes(actor.userId) && session.userId !== actor.userId) return { outcome: "error", error: { code: "denied", message: "Only a service owner or the session's user records it.", reason: "not_owner" } };
  const marked: RecordedSession = { ...session, state: recordSession(session.state, { kind: "marked_revoked" }) };
  return { outcome: "recorded", session: marked, sessions: sessions.map((candidate) => (candidate === session ? marked : candidate)) };
}
