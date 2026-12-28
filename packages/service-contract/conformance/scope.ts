// Caller scope on the API: what each kind of caller may read, a thread session's limits,
// call IDs and cancellation per caller, results checked against their operation, and each
// caller's own availability events.
import type { BackendOutcome, CallerModel, ControllerModel, ReadResource, RecordedSession } from "../src/index.ts";
import { threadSession } from "./calls.ts";
import { ana, ben, bound, change } from "./world.ts";

export interface ReadCase {
  readonly name: string;
  readonly caller: CallerModel;
  readonly resource: ReadResource;
  /** `all`, `caller`, or the denial reason. */
  readonly expect: "all" | "caller" | "not_owner" | "outside_session_scope" | "unauthenticated";
}

export const readCases: readonly ReadCase[] = [
  { name: "a service owner reads policies", caller: ana, resource: "policies", expect: "all" },
  { name: "a user cannot read policies and bindings", caller: ben, resource: "policies", expect: "not_owner" },
  { name: "a service owner reads the published plugins", caller: ana, resource: "plugin-catalog", expect: "all" },
  { name: "a user cannot read the published plugins", caller: ben, resource: "plugin-catalog", expect: "not_owner" },
  { name: "an owner's thread session cannot read the published plugins", caller: threadSession, resource: "plugin-catalog", expect: "outside_session_scope" },
  { name: "a service owner reads who has an account", caller: ana, resource: "people", expect: "all" },
  { name: "a user cannot read who has an account", caller: ben, resource: "people", expect: "not_owner" },
  { name: "a service owner reads who has set up a plugin", caller: ana, resource: "plugin-people", expect: "all" },
  { name: "a user cannot read who has set up a plugin", caller: ben, resource: "plugin-people", expect: "not_owner" },
  { name: "a service owner reads the plugin sources", caller: ana, resource: "plugin-sources", expect: "all" },
  { name: "a user cannot read the plugin sources", caller: ben, resource: "plugin-sources", expect: "not_owner" },
  { name: "a user cannot read a plugin's connections", caller: ben, resource: "plugin-connections", expect: "not_owner" },
  { name: "a user reads only their own part of Agents", caller: ben, resource: "agents", expect: "caller" },
  { name: "a user reads only their own sessions", caller: ben, resource: "sessions", expect: "caller" },
  { name: "a user reads the assignment of the targets they can use", caller: ben, resource: "assignment", expect: "caller" },
  { name: "a thread session reads its approved tools' operations", caller: threadSession, resource: "operations", expect: "caller" },
  { name: "an owner's thread session cannot read policies", caller: threadSession, resource: "policies", expect: "outside_session_scope" },
  { name: "a thread session cannot read Agents", caller: threadSession, resource: "agents", expect: "outside_session_scope" },
  { name: "a thread session cannot read sessions", caller: threadSession, resource: "sessions", expect: "outside_session_scope" },
  { name: "a thread session cannot read the assignment", caller: threadSession, resource: "assignment", expect: "outside_session_scope" },
  { name: "a thread session cannot read availability", caller: threadSession, resource: "availability", expect: "outside_session_scope" },
  { name: "a thread session cannot read job records", caller: threadSession, resource: "job-records", expect: "outside_session_scope" },
  { name: "an unauthenticated caller reads nothing", caller: { ...ben, authentication: "expired" }, resource: "operations", expect: "unauthenticated" },
];

/** The views each caller receives. */
export const viewCases = {
  state: bound,
  operations: [
    { caller: ana, expect: ["example.notes/v1/summarize", "example.probe/v1/inspect"] },
    { caller: { ...ben, enabled: ["example.notes"] }, expect: ["example.notes/v1/summarize"] },
    { caller: threadSession, expect: ["example.probe/v1/inspect"] },
    { caller: { ...threadSession, enabled: [] }, expect: [] },
    { caller: { ...threadSession, grants: {} }, expect: [] },
    { caller: { ...threadSession, pairings: [] }, expect: [] },
  ],
  agents: [
    { caller: ana, expect: ["agent-a", "agent-b"] },
    { caller: ben, expect: ["agent-b"] },
  ],
  sessions: {
    records: [
      { userId: "ana", environmentId: "env-a", sessionId: "s-ana", state: "deletion_unconfirmed" },
      { userId: "ben", environmentId: "env-b", sessionId: "s-ben", state: "deleted" },
      { userId: "ben", environmentId: "env-b", sessionId: "s-ben-old", state: "marked_revoked" },
    ] satisfies readonly RecordedSession[],
    expect: [
      { caller: ana, sessions: ["s-ana", "s-ben"] },
      { caller: ben, sessions: ["s-ben"] },
    ],
  },
  jobs: [
    { caller: ana, instanceUser: "ben", expect: true },
    { caller: ben, instanceUser: "ben", expect: true },
    { caller: ben, instanceUser: "ana", expect: false },
    { caller: threadSession, instanceUser: "ana", expect: false },
  ],
} as const;

/** An owner's thread session changes nothing. */
export const sessionChangeCase = { state: bound, actor: { userId: "ana", kind: "thread-session" as const }, expect: { code: "denied", reason: "outside_session_scope" } } as const;

export interface LedgerStep {
  readonly at: number;
  readonly caller: string;
  readonly action: "submit" | "cancel" | "finish";
  readonly callId: string;
  /** For submit: `admitted`, `duplicate_call` or `cancelled`. For cancel: the `CancelResult` outcome. */
  readonly expect?: string;
}

export interface LedgerCase {
  readonly name: string;
  readonly steps: readonly LedgerStep[];
}

const minute = 60 * 1000;
const ANA = "user:ana";
const BEN = "user:ben";
const ANA_THREAD = "thread-session:tsession-1";

export const ledgerCases: readonly LedgerCase[] = [
  {
    name: "two callers using the same call ID never touch each other's call",
    steps: [
      { at: 0, caller: ANA, action: "submit", callId: "c-1", expect: "admitted" },
      { at: 1, caller: BEN, action: "submit", callId: "c-1", expect: "admitted" },
      { at: 2, caller: BEN, action: "cancel", callId: "c-1", expect: "cancelled" },
      { at: 3, caller: ANA, action: "cancel", callId: "c-1", expect: "cancelled" },
    ],
  },
  {
    name: "a thread session's calls are separate from its user's",
    steps: [
      { at: 0, caller: ANA, action: "submit", callId: "c-2", expect: "admitted" },
      { at: 1, caller: ANA_THREAD, action: "cancel", callId: "c-2", expect: "unknown" },
      { at: 2, caller: ANA, action: "cancel", callId: "c-2", expect: "cancelled" },
    ],
  },
  {
    name: "a finished call answers finished",
    steps: [
      { at: 0, caller: ANA, action: "submit", callId: "c-3", expect: "admitted" },
      { at: 1, caller: ANA, action: "finish", callId: "c-3" },
      { at: 2, caller: ANA, action: "cancel", callId: "c-3", expect: "finished" },
    ],
  },
  {
    name: "a cancel that arrives before its call keeps the call from running",
    steps: [
      { at: 0, caller: ANA, action: "cancel", callId: "c-4", expect: "unknown" },
      { at: 1, caller: ANA, action: "submit", callId: "c-4", expect: "cancelled" },
      { at: 2, caller: ANA, action: "cancel", callId: "c-4", expect: "finished" },
    ],
  },
  {
    name: "another caller's early cancel does not stop a call",
    steps: [
      { at: 0, caller: BEN, action: "cancel", callId: "c-5", expect: "unknown" },
      { at: 1, caller: ANA, action: "submit", callId: "c-5", expect: "admitted" },
    ],
  },
  {
    name: "a call ID cannot be reused while it is remembered",
    steps: [
      { at: 0, caller: ANA, action: "submit", callId: "c-6", expect: "admitted" },
      { at: 1, caller: ANA, action: "finish", callId: "c-6" },
      { at: 2, caller: ANA, action: "submit", callId: "c-6", expect: "duplicate_call" },
    ],
  },
  {
    name: "a call ID is forgotten after the retention period",
    steps: [
      { at: 0, caller: ANA, action: "submit", callId: "c-7", expect: "admitted" },
      { at: 1, caller: ANA, action: "finish", callId: "c-7" },
      { at: 16 * minute, caller: ANA, action: "cancel", callId: "c-7", expect: "unknown" },
    ],
  },
];

export interface ReleaseCase {
  readonly name: string;
  readonly operation: "example.notes/v1/summarize" | "example.probe/v1/inspect";
  readonly outcome: BackendOutcome;
  /** `result`, or the error code the caller receives. */
  readonly expect: string;
}

/** Outcomes checked against each operation's own result schema. */
export const releaseCases: readonly ReleaseCase[] = [
  { name: "a result matching summarize's schema is released", operation: "example.notes/v1/summarize", outcome: { result: { summary: "Notes." } }, expect: "result" },
  { name: "a summarize result without its summary is an invalid reply", operation: "example.notes/v1/summarize", outcome: { result: { files: 3 } }, expect: "invalid_reply" },
  { name: "a result matching inspect's schema is released", operation: "example.probe/v1/inspect", outcome: { result: { files: 3 } }, expect: "result" },
  { name: "an inspect result of the wrong type is an invalid reply", operation: "example.probe/v1/inspect", outcome: { result: { files: "three" } }, expect: "invalid_reply" },
  { name: "an empty result is an invalid reply where the schema requires members", operation: "example.probe/v1/inspect", outcome: { result: {} }, expect: "invalid_reply" },
  { name: "the plugin's own error is released", operation: "example.probe/v1/inspect", outcome: { error: { code: "example.probe/not_found", message: "No such file." } }, expect: "example.probe/not_found" },
  { name: "a backend cannot claim another plugin's error", operation: "example.probe/v1/inspect", outcome: { error: { code: "example.notes/quota", message: "Quota." } }, expect: "invalid_reply" },
  { name: "a backend cannot claim a Kiroshi error", operation: "example.probe/v1/inspect", outcome: { error: { code: "denied", message: "No." } }, expect: "invalid_reply" },
];

/** Ana and Ben subscribe to availability on `bound`; owner changes then move plugins between targets. */
export const availabilityEventCase = {
  state: bound as ControllerModel,
  subscribers: [
    { subscriptionId: "ana-avail", caller: ana },
    { subscriptionId: "ben-avail", caller: ben },
  ],
  changes: [
    {
      name: "notes added to server-tools reaches both Agents for Ana and agent-b for Ben",
      state: change(bound, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe", "example.notes"] }),
      expect: [
        { subscriptionId: "ana-avail", seq: 1, notes: ["controller", "agent-a", "agent-b"] },
        { subscriptionId: "ben-avail", seq: 1, notes: ["controller", "agent-b"] },
      ],
    },
    {
      name: "a change only on agent-a is sent to Ana alone",
      state: change(change(bound, { kind: "policy.put", policy: "server-tools", plugins: ["example.probe", "example.notes"] }), { kind: "agent.tags", agentId: "agent-a", tags: [] }, { kind: "binding.remove", id: "server-tools:agent:agent-a" }),
      expect: [{ subscriptionId: "ana-avail", seq: 2, notes: ["controller", "agent-b"] }],
    },
  ],
} as const;

export interface MarkCase {
  readonly name: string;
  readonly actor: { readonly userId: string; readonly kind: "user" | "thread-session" };
  readonly request: { readonly environmentId: string; readonly sessionId: string };
  /** The recorded state, or the error reason. */
  readonly expect: string;
}

/** Sessions of ended pairings: Ana's on env-a and Ben's on env-b, both unconfirmed. */
export const markSessions: readonly RecordedSession[] = [
  { userId: "ana", environmentId: "env-a", sessionId: "session-ana-a", state: "deletion_unconfirmed" },
  { userId: "ben", environmentId: "env-b", sessionId: "session-ben-b", state: "deletion_unconfirmed", tokenExpiry: "2026-12-16T13:00:00Z" },
];

export const markCases: readonly MarkCase[] = [
  { name: "a service owner records any session marked revoked", actor: { userId: "ana", kind: "user" }, request: { environmentId: "env-b", sessionId: "session-ben-b" }, expect: "marked_revoked" },
  { name: "a user records their own session marked revoked", actor: { userId: "ben", kind: "user" }, request: { environmentId: "env-b", sessionId: "session-ben-b" }, expect: "marked_revoked" },
  { name: "a user cannot mark another user's session", actor: { userId: "ben", kind: "user" }, request: { environmentId: "env-a", sessionId: "session-ana-a" }, expect: "not_owner" },
  { name: "a thread session cannot mark a session", actor: { userId: "ana", kind: "thread-session" }, request: { environmentId: "env-a", sessionId: "session-ana-a" }, expect: "outside_session_scope" },
  { name: "a session no ended pairing recorded is refused", actor: { userId: "ana", kind: "user" }, request: { environmentId: "env-a", sessionId: "session-unknown" }, expect: "unknown_session" },
  { name: "a session is matched by its server as well as its ID", actor: { userId: "ana", kind: "user" }, request: { environmentId: "env-b", sessionId: "session-ana-a" }, expect: "unknown_session" },
];

export interface AdmitCase {
  readonly name: string;
  readonly caller: CallerModel;
  readonly apiVersion: string;
  readonly body: unknown;
  /** `admitted`, or the error code and reason. */
  readonly expect: string;
}

const summarizeCall = { callId: "c-admit", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: { topic: "release" } };

/** Decoded bodies, any JSON value, checked before their call ID reaches the ledger. Each runs on an empty ledger, then a valid call with the same ID must still be admitted. */
export const admitCases: readonly AdmitCase[] = [
  { name: "a JSON null body under API 1.0 is malformed", caller: ana, apiVersion: "1.0", body: null, expect: "invalid_input/malformed_request" },
  { name: "a JSON array body is malformed", caller: ana, apiVersion: "1.0", body: [summarizeCall], expect: "invalid_input/malformed_request" },
  { name: "a JSON string body is malformed", caller: ana, apiVersion: "1.0", body: "call", expect: "invalid_input/malformed_request" },
  { name: "a JSON number body is malformed", caller: ana, apiVersion: "1.0", body: 7, expect: "invalid_input/malformed_request" },
  { name: "an object without a target names the missing target", caller: ana, apiVersion: "1.0", body: { callId: "c-admit", operation: "example.notes/v1/summarize", input: {} }, expect: "invalid_input/missing_target" },
  { name: "a call ID of the wrong type is malformed", caller: ana, apiVersion: "1.0", body: { ...summarizeCall, callId: 7 }, expect: "invalid_input/malformed_request" },
  { name: "a member API 1.0 does not define is malformed under 1.0", caller: ana, apiVersion: "1.0", body: { ...summarizeCall, priority: "high" }, expect: "invalid_input/malformed_request" },
  { name: "a member named like an inherited property is malformed under 1.0", caller: ana, apiVersion: "1.0", body: JSON.parse(`{"toString":"metadata",${JSON.stringify(summarizeCall).slice(1)}`) as unknown, expect: "invalid_input/malformed_request" },
  { name: "a JSON null body under API 1.4 is refused for its version", caller: ana, apiVersion: "1.4", body: null, expect: "unsupported_version/api" },
  { name: "the version is checked before the credential", caller: { ...ana, authentication: "invalid" }, apiVersion: "1.4", body: null, expect: "unsupported_version/api" },
  { name: "the credential is checked before the body", caller: { ...ana, authentication: "invalid" }, apiVersion: "1.0", body: null, expect: "unauthenticated/invalid" },
  { name: "a valid call is admitted", caller: ana, apiVersion: "1.0", body: summarizeCall, expect: "admitted" },
];
