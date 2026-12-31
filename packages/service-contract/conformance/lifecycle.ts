// Sessions, worker journals, job records, event delivery and connection routing: the ordered
// transitions the service roles design and its review require, as fixtures.
import type {
  ControllerModel,
  DeletionAck,
  HeldSession,
  JobRecord,
  JournalEntry,
  PairingModel,
  RecordEvent,
  ServerFailure,
  ServerFailureEffect,
  ServerObservation,
  SessionEvent,
  SessionState,
  SourceLoss,
  SubscribeAvailability,
  SubscribeConfiguration,
  SubscribePlugins,
  SubscribeThread,
  ThreadEvent,
  ThreadSubscription,
  CallerModel,
} from "../src/index.ts";
import { ana, ben, bound, pairings, withAgent } from "./world.ts";
import { threadSession as threadSessionCaller } from "./calls.ts";

// Sessions ------------------------------------------------------------------------------------

export interface FailureCase {
  readonly name: string;
  readonly failure: ServerFailure;
  readonly expect: ServerFailureEffect;
}

const authInvalid = (credentialFailureReason?: string, extra: Record<string, unknown> = {}) => ({ code: "auth_invalid", reason: "invalid_credential", traceId: "trace-1", ...(credentialFailureReason && { credentialFailureReason }), ...extra });

/** A definitive stock rejection against everything that only looks like one. */
export const failureCases: readonly FailureCase[] = [
  { name: "a revoked session is a definitive rejection", failure: { kind: "response", status: 401, body: authInvalid("session_revoked") }, expect: { effect: "session_rejected", cause: "session_revoked" } },
  { name: "an expired session is a definitive rejection", failure: { kind: "response", status: 401, body: authInvalid("session_expired") }, expect: { effect: "session_rejected", cause: "session_expired" } },
  { name: "a closed RPC connection is not a rejection, even when the server invalidated the session", failure: { kind: "closed" }, expect: { effect: "retry" } },
  { name: "a timeout is not a rejection", failure: { kind: "timeout" }, expect: { effect: "retry" } },
  { name: "a network failure is not a rejection", failure: { kind: "network" }, expect: { effect: "retry" } },
  { name: "a server error is not a rejection", failure: { kind: "response", status: 503 }, expect: { effect: "retry" } },
  { name: "a 401 that names no cause is not a rejection", failure: { kind: "response", status: 401, body: authInvalid() }, expect: { effect: "retry" } },
  { name: "a proof-of-possession failure is not a rejection", failure: { kind: "response", status: 401, body: authInvalid(undefined, { dpopFailureReason: "time_window" }) }, expect: { effect: "retry" } },
  { name: "a 403 is not a rejection", failure: { kind: "response", status: 403, body: { code: "operation_forbidden" } }, expect: { effect: "retry" } },
  { name: "an unreadable 401 body is not a rejection", failure: { kind: "response", status: 401, body: "Unauthorized" }, expect: { effect: "retry" } },
];

export interface ObservationCase {
  readonly name: string;
  readonly sessions: readonly HeldSession[];
  readonly expect: ServerObservation;
}

/** The Agent's server state from the sessions it holds, approved for `env-a`. */
export const observationCases: readonly ObservationCase[] = [
  { name: "an open connection reporting the approved identity confirms the server", sessions: [{ sessionId: "s1", connection: { open: true, environmentId: "env-a" } }], expect: { state: "confirmed", environmentId: "env-a" } },
  { name: "a closed connection leaves the server unavailable while the session is held", sessions: [{ sessionId: "s1", connection: { open: false } }], expect: { state: "unavailable" } },
  { name: "with no session held the server is unconfirmed", sessions: [], expect: { state: "unconfirmed" } },
  { name: "another identity on an open connection is a changed server", sessions: [{ sessionId: "s1", connection: { open: true, environmentId: "env-x" } }], expect: { state: "changed", environmentId: "env-x" } },
  {
    name: "another pairing's connection still confirms the server after one closes",
    sessions: [{ sessionId: "s1", connection: { open: false } }, { sessionId: "s2", connection: { open: true, environmentId: "env-a" } }],
    expect: { state: "confirmed", environmentId: "env-a" },
  },
];

export interface SessionCase {
  readonly name: string;
  readonly events: readonly SessionEvent[];
  /** The recorded state after each event. */
  readonly expect: readonly SessionState[];
}

const ack = (steps: DeletionAck["steps"]): SessionEvent => ({ kind: "ack", ack: { pairingId: "pair-1", sessionId: "session-1", steps } });
const ordered: DeletionAck["steps"] = ["stop_requests", "stop_renewal", "close_transports", "delete_credentials"];

/** The three states of an ended pairing's stock session. */
export const sessionCases: readonly SessionCase[] = [
  { name: "a holder that closed its transports and then deleted the credential is deleted", events: [ack(ordered)], expect: ["deleted"] },
  { name: "deleting before closing the transports is not a deletion", events: [ack(["stop_requests", "stop_renewal", "delete_credentials", "close_transports"])], expect: ["deletion_unconfirmed"] },
  { name: "a holder that skipped closing its transports is not deleted", events: [ack(["stop_requests", "stop_renewal", "delete_credentials"])], expect: ["deletion_unconfirmed"] },
  { name: "a disconnected holder is unconfirmed until it acknowledges at its next reconciliation", events: [{ kind: "no_ack", cause: "disconnected" }, ack(ordered)], expect: ["deletion_unconfirmed", "deleted"] },
  { name: "a revoked Agent's sessions stay unconfirmed", events: [{ kind: "no_ack", cause: "revoked" }], expect: ["deletion_unconfirmed"] },
  { name: "an Agent replaced after losing its state cannot acknowledge", events: [{ kind: "no_ack", cause: "replaced" }], expect: ["deletion_unconfirmed"] },
  { name: "a holder silent past the bounded wait is unconfirmed", events: [{ kind: "no_ack", cause: "timeout" }], expect: ["deletion_unconfirmed"] },
  { name: "the server owner's record is kept", events: [{ kind: "no_ack", cause: "revoked" }, { kind: "marked_revoked" }, ack(ordered)], expect: ["deletion_unconfirmed", "marked_revoked", "marked_revoked"] },
];

/** The steps a holder takes to end a pairing, in the only allowed order. */
export const endPairingOrder = ["stopRequests", "stopRenewal", "closeTransports", "deleteCredentials", "acknowledge"] as const;

// Worker journal -----------------------------------------------------------------------------

/** The steps an owner takes to start a worker, in the only allowed order. */
export const startWorkerOrder = ["createLifeline", "spawnBootstrap", "awaitArmed", "commit:starting", "commit:running", "sendModule"] as const;

export interface JournalCase {
  readonly name: string;
  readonly entries: readonly JournalEntry[];
  /** Processes running now, as `pid@startTime`. */
  readonly running: readonly string[];
  readonly expect: { readonly terminate: readonly string[]; readonly reports: readonly { readonly entryId: string; readonly outcome: string; readonly progress: string }[] };
}

const entry = (entryId: string, state: JournalEntry["state"], pid: number, startTime = "t0"): JournalEntry => ({ entryId, invocationId: `inv-${entryId}`, pid, startTime, state });

export const journalCases: readonly JournalCase[] = [
  {
    name: "an entry still starting is positive evidence that no plugin code was sent",
    entries: [entry("e1", "starting", 101)],
    running: [],
    expect: { terminate: [], reports: [{ entryId: "e1", outcome: "not_loaded", progress: "not_started" }] },
  },
  {
    name: "a running entry whose worker survived is terminated, with unknown progress",
    entries: [entry("e2", "running", 102)],
    running: ["102@t0"],
    expect: { terminate: ["102@t0"], reports: [{ entryId: "e2", outcome: "terminated_at_restart", progress: "unknown" }] },
  },
  {
    name: "a running entry whose worker is gone ended before restart, with unknown progress",
    entries: [entry("e3", "running", 103)],
    running: [],
    expect: { terminate: [], reports: [{ entryId: "e3", outcome: "ended_before_restart", progress: "unknown" }] },
  },
  {
    name: "a reused process ID is left alone",
    entries: [entry("e4", "running", 104, "t0")],
    running: ["104@t9"],
    expect: { terminate: [], reports: [{ entryId: "e4", outcome: "ended_before_restart", progress: "unknown" }] },
  },
  {
    name: "a starting bootstrap that outlived its owner is terminated and still loaded nothing",
    entries: [entry("e5", "starting", 105)],
    running: ["105@t0"],
    expect: { terminate: ["105@t0"], reports: [{ entryId: "e5", outcome: "not_loaded", progress: "not_started" }] },
  },
  { name: "an ended entry needs no report", entries: [entry("e6", "ended", 106)], running: [], expect: { terminate: [], reports: [] } },
];

/** A crash after the first recovery and before delivery: the second recovery reports the worker it already terminated as ended before restart and keeps progress unknown. */
export const secondCrash = {
  entries: [entry("e7", "running", 107), entry("e8", "starting", 108)],
  firstRunning: ["107@t0"],
  first: [
    { entryId: "e7", outcome: "terminated_at_restart", progress: "unknown" },
    { entryId: "e8", outcome: "not_loaded", progress: "not_started" },
  ],
  second: [
    { entryId: "e7", outcome: "ended_before_restart", progress: "unknown" },
    { entryId: "e8", outcome: "not_loaded", progress: "not_started" },
  ],
  /** The recipient acknowledged only e8, so e7's report stays for the next delivery. */
  acknowledged: ["e8"],
  remaining: ["e7"],
} as const;

/**
 * Delivery across a lost acknowledgement and a second crash: the Agent reports e9 terminated at
 * restart, the Controller records it but its acknowledgement is lost, the Agent crashes and recovers
 * again, and delivers e9 as ended before restart. The Controller keeps its one record of e9,
 * acknowledges it again, and only then does the Agent delete the entry.
 */
export const redelivery = {
  entries: [entry("e9", "running", 109)],
  firstRunning: ["109@t0"],
  recordedAfterFirst: [{ entryId: "e9", outcome: "terminated_at_restart", progress: "unknown" }],
  recordedAfterSecond: [{ entryId: "e9", outcome: "terminated_at_restart", progress: "unknown" }],
  acknowledgedAfterSecond: ["e9"],
} as const;

// Job records ---------------------------------------------------------------------------------

export interface RecordCase {
  readonly name: string;
  readonly events: readonly RecordEvent[];
  /** The state after each event, or `error` where the transition must be refused. */
  readonly expect: readonly (JobRecord["state"] | "error")[];
}

const envB = { kind: "server", environmentId: "env-b" } as const;

export const pendingRecord: JobRecord = { recordId: "rec-1", instanceId: "job-1", dueAt: "2026-12-16T12:00:00Z", targetKey: "env-b", revision: 8, state: "pending" };

export const recordCases: readonly RecordCase[] = [
  { name: "a record is marked dispatching before it is sent, then runs and completes", events: [{ kind: "dispatch" }, { kind: "accepted" }, { kind: "completed" }], expect: ["dispatching", "running", "completed"] },
  { name: "a target whose pairing has gone since the due time is denied without running", events: [{ kind: "denied", reason: "no_pairing" }], expect: ["denied"] },
  { name: "a plugin disabled since the due time denies the dispatch", events: [{ kind: "denied", reason: "plugin_disabled" }, { kind: "dispatch" }], expect: ["denied", "error"] },
  { name: "an Agent that is not ready leaves the record unavailable", events: [{ kind: "unavailable", reason: "agent_disconnected", target: envB }], expect: ["unavailable"] },
  { name: "a target that refuses a sent dispatch leaves it unavailable", events: [{ kind: "dispatch" }, { kind: "unavailable", reason: "reconciling", target: envB }], expect: ["dispatching", "unavailable"] },
  { name: "a record is sent at most once", events: [{ kind: "dispatch" }, { kind: "dispatch" }], expect: ["dispatching", "error"] },
  { name: "a running record interrupted by a withdrawal", events: [{ kind: "dispatch" }, { kind: "accepted" }, { kind: "interrupted", reason: "withdrawn", target: envB }], expect: ["dispatching", "running", "interrupted"] },
  { name: "a failed run keeps its error", events: [{ kind: "dispatch" }, { kind: "accepted" }, { kind: "failed", error: { code: "timeout", message: "The deadline passed." } }], expect: ["dispatching", "running", "failed"] },
  {
    name: "a later report is added without changing the outcome",
    events: [{ kind: "dispatch" }, { kind: "accepted" }, { kind: "interrupted", reason: "connection_lost", target: envB }, { kind: "report", report: { invocationId: "inv-1", progress: "waiting_host_operation" } }],
    expect: ["dispatching", "running", "interrupted", "interrupted"],
  },
  { name: "a report cannot arrive for an open record", events: [{ kind: "report", report: { invocationId: "inv-1", progress: "in_worker" } }], expect: ["error"] },
];

/** Controller recovery, by the state a crash left: pending was never sent; dispatching and running may have started work. */
export const recoveryCases: readonly { readonly from: JobRecord["state"]; readonly expect: JobRecord["state"]; readonly reason: string }[] = [
  { from: "pending", expect: "missed", reason: "controller_restart" },
  { from: "dispatching", expect: "interrupted", reason: "controller_restart" },
  { from: "running", expect: "interrupted", reason: "controller_restart" },
  { from: "completed", expect: "completed", reason: "" },
];

// Events --------------------------------------------------------------------------------------

export interface SubscriptionCase {
  readonly name: string;
  readonly state: ControllerModel;
  readonly caller: CallerModel;
  readonly request: SubscribeThread | SubscribeAvailability | SubscribeConfiguration | SubscribePlugins;
  /** The API version the connection declared. Defaults to the current one. */
  readonly apiVersion?: string;
  readonly expect: { readonly outcome: "subscribed" } | { readonly outcome: "error"; readonly error: Readonly<Record<string, unknown>> };
}

const subscribe = (environmentId: string): SubscribeThread => ({ type: "subscribe", subscriptionId: "sub-1", topic: "thread", environmentId });

const subscribeConfiguration: SubscribeConfiguration = { type: "subscribe", subscriptionId: "sub-c", topic: "configuration" };
const subscribePlugins: SubscribePlugins = { type: "subscribe", subscriptionId: "sub-p", topic: "plugins" };

export const subscriptionCases: readonly SubscriptionCase[] = [
  { name: "a user subscribes to a server they paired", state: bound, caller: ben, request: subscribe("env-b"), expect: { outcome: "subscribed" } },
  { name: "a user cannot subscribe to a server they have not paired", state: bound, caller: ben, request: subscribe("env-a"), expect: { outcome: "error", error: { code: "denied", reason: "no_pairing" } } },
  { name: "a disconnected holder cannot deliver events", state: withAgent(bound, "agent-b", { connected: false, reconciled: false }), caller: ben, request: subscribe("env-b"), expect: { outcome: "error", error: { code: "unavailable", reason: "agent_disconnected", target: { kind: "server", environmentId: "env-b" } } } },
  { name: "a thread session subscribes to its own thread", state: bound, caller: threadSessionCaller, request: { type: "subscribe", subscriptionId: "sub-t", topic: "thread", environmentId: "env-a", threadId: "thread-1" }, expect: { outcome: "subscribed" } },
  { name: "a thread session cannot subscribe to another thread on its server", state: bound, caller: threadSessionCaller, request: { type: "subscribe", subscriptionId: "sub-t", topic: "thread", environmentId: "env-a", threadId: "thread-2" }, expect: { outcome: "error", error: { code: "denied", reason: "outside_session_scope" } } },
  { name: "a thread session cannot subscribe to its whole server", state: bound, caller: threadSessionCaller, request: subscribe("env-a"), expect: { outcome: "error", error: { code: "denied", reason: "outside_session_scope" } } },
  { name: "a thread session cannot subscribe to availability", state: bound, caller: threadSessionCaller, request: { type: "subscribe", subscriptionId: "sub-t", topic: "availability" }, expect: { outcome: "error", error: { code: "denied", reason: "outside_session_scope" } } },
  { name: "a user subscribes to configuration changes", state: bound, caller: ana, request: subscribeConfiguration, expect: { outcome: "subscribed" } },
  { name: "an API 1.0 connection cannot subscribe to configuration changes", state: bound, caller: ana, request: subscribeConfiguration, apiVersion: "1.0", expect: { outcome: "error", error: { code: "invalid_input", reason: "malformed_request" } } },
  { name: "a thread session cannot subscribe to configuration changes", state: bound, caller: threadSessionCaller, request: subscribeConfiguration, expect: { outcome: "error", error: { code: "denied", reason: "outside_session_scope" } } },
  { name: "a user subscribes to changes of the installed plugins", state: bound, caller: ben, request: subscribePlugins, expect: { outcome: "subscribed" } },
  { name: "an API 1.2 connection cannot subscribe to changes of the installed plugins", state: bound, caller: ana, request: subscribePlugins, apiVersion: "1.2", expect: { outcome: "error", error: { code: "invalid_input", reason: "malformed_request" } } },
  { name: "a thread session cannot subscribe to changes of the installed plugins", state: bound, caller: threadSessionCaller, request: subscribePlugins, expect: { outcome: "error", error: { code: "denied", reason: "outside_session_scope" } } },
  { name: "an unauthenticated caller cannot subscribe", state: bound, caller: { ...ana, authentication: "missing" }, request: { type: "subscribe", subscriptionId: "sub-2", topic: "availability" }, expect: { outcome: "error", error: { code: "unauthenticated", reason: "missing" } } },
];

export const subscriptions: readonly ThreadSubscription[] = [
  { subscriptionId: "ana-b", userId: "ana", environmentId: "env-b", seq: 0 },
  { subscriptionId: "ben-b", userId: "ben", environmentId: "env-b", seq: 4 },
  { subscriptionId: "ben-b-t9", userId: "ben", environmentId: "env-b", threadId: "thread-9", seq: 0 },
  { subscriptionId: "ben-b-t8", userId: "ben", environmentId: "env-b", threadId: "thread-8", seq: 0 },
];

const benPairing = pairings.find((pairing) => pairing.pairingId === "pair-ben-b") as PairingModel;
export const threadEvent: ThreadEvent = { topic: "thread", environmentId: "env-b", threadId: "thread-9", kind: "thread.updated", data: { turn: 2 } };

/** An event Ben's pairing observed reaches only Ben's matching subscriptions, each with its next sequence number. */
export const delivery = {
  pairing: benPairing,
  event: threadEvent,
  expect: [
    { subscriptionId: "ben-b", seq: 5 },
    { subscriptionId: "ben-b-t9", seq: 1 },
  ],
} as const;

export interface EndingCase {
  readonly name: string;
  readonly loss: SourceLoss;
  readonly expect: readonly { readonly subscriptionId: string; readonly reason: string }[];
}

export const endingCases: readonly EndingCase[] = [
  {
    name: "ending Ben's pairing ends only Ben's subscriptions",
    loss: { kind: "pairing_ended", pairingId: "pair-ben-b" },
    expect: [
      { subscriptionId: "ben-b", reason: "access_revoked" },
      { subscriptionId: "ben-b-t9", reason: "access_revoked" },
      { subscriptionId: "ben-b-t8", reason: "access_revoked" },
    ],
  },
  {
    name: "a lost Agent connection ends every subscription to its server",
    loss: { kind: "holder_lost", environmentId: "env-b", reason: "connection_lost" },
    expect: [
      { subscriptionId: "ana-b", reason: "connection_lost" },
      { subscriptionId: "ben-b", reason: "connection_lost" },
      { subscriptionId: "ben-b-t9", reason: "connection_lost" },
      { subscriptionId: "ben-b-t8", reason: "connection_lost" },
    ],
  },
  { name: "another server's loss ends nothing here", loss: { kind: "holder_lost", environmentId: "env-a", reason: "server_lost" }, expect: [] },
];

// Routing -------------------------------------------------------------------------------------

/** One Agent, two connections: dispatch, a stale connection's messages and replacement. */
export const routing = {
  agentId: "agent-a",
  first: "conn-1",
  second: "conn-2",
  invocationId: "inv-1",
} as const;
