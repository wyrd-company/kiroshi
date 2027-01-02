// Agent protocol transcripts. Each valid transcript passes the transcript checker with no
// violations; each invalid one breaks exactly the rules it lists. An implementation replays the
// valid ones: fed one side's frames, it must produce the other side's.
import { AGENT_PROTOCOL_VERSION, DELETION_STEPS } from "../src/index.ts";
import type { Dispatch, AgentMessage, AssignedPlugin, ControllerMessage, DeletionAck, Frame, TranscriptRule } from "../src/index.ts";
import { runtime } from "./world.ts";

export interface TranscriptCase {
  readonly name: string;
  readonly frames: readonly Frame[];
  /** The transcript runs to the end of the connection. */
  readonly complete?: boolean;
  /** The Agent protocol versions the Controller supports, when not this contract's own. */
  readonly controllerVersions?: readonly string[];
  /** The rules it breaks, in order. Empty for a valid transcript. */
  readonly violates: readonly TranscriptRule[];
}

const a = (message: AgentMessage): Frame => ({ from: "agent", message });
const c = (message: ControllerMessage): Frame => ({ from: "controller", message });

const integrity = (letter: string): string => `sha512-${letter.repeat(86)}==`;
const probe: AssignedPlugin = { pluginId: "example.probe", version: "1.0.0", runtime: "wasm", reachConfirmed: true, toolSettings: {}, packages: [{ name: "example-probe", version: "1.0.0", integrity: integrity("P") }] };
const notes: AssignedPlugin = { pluginId: "example.notes", version: "1.0.0", runtime: "javascript", reachConfirmed: true, toolSettings: {}, packages: [{ name: "example-notes", version: "1.0.0", integrity: integrity("N") }] };
const notesUnconfirmed: AssignedPlugin = { ...notes, reachConfirmed: false };
/** `example.probe` re-pinned to 1.1.0: still assigned, at a new version. */
const probeRepinned: AssignedPlugin = { ...probe, version: "1.1.0", packages: [{ name: "example-probe", version: "1.1.0", integrity: integrity("Q") }] };
const deleted = (pairingId: string, sessionId: string): DeletionAck => ({ pairingId, sessionId, steps: [...DELETION_STEPS] });
const confirmed = { state: "confirmed", environmentId: "env-a" } as const;

const hello = (protocol: string): readonly Frame[] => [
  a({ type: "hello", protocol }),
  c({ type: "welcome", protocol, challenge: "Y2hhbGxlbmdlLWE" }),
];

const open: readonly Frame[] = [
  ...hello(AGENT_PROTOCOL_VERSION),
  a({ type: "authenticate", agentId: "agent-a", signature: "c2lnbmF0dXJlLWE", challenge: "Y2hhbGxlbmdlLWM" }),
  c({ type: "authenticated", signature: "c2lnbmF0dXJlLWM" }),
];

/** An Agent that restarted after a crash: it reports its journal, a termination and a deletion it owes, and reconciles before it is ready. */
const reconciled: readonly Frame[] = [
  ...open,
  a({
    type: "report",
    runtime: runtime("linux", "x64"),
    reach: ["agent"],
    server: confirmed,
    installed: [{ pluginId: "example.probe", version: "1.0.0" }],
    journal: [{ entryId: "entry-1", invocationId: "inv-0", outcome: "ended_before_restart", progress: "unknown" }],
    terminated: [{ invocationId: "inv-00", progress: "waiting_host_operation" }],
    deletions: [deleted("pair-old", "session-old")],
  }),
  c({
    type: "reconcile",
    revision: 8,
    agentId: "agent-a",
    environmentId: "env-a",
    assignment: [probe],
    pairings: [{ pairingId: "pair-ana-a", userId: "ana" }],
    endPairings: ["pair-gone"],
    acknowledged: { journal: ["entry-1"], terminated: ["inv-00"], deletions: ["pair-old"] },
  }),
  a({ type: "package_request", integrity: integrity("P") }),
  c({ type: "package_chunk", integrity: integrity("P"), offset: 0, data: "dGFyYmFsbA==", last: true }),
  a({ type: "reconciled", revision: 8, active: [{ pluginId: "example.probe", version: "1.0.0" }], server: confirmed, deletions: [deleted("pair-gone", "session-gone")] }),
  a({ type: "heartbeat", seq: 1, server: confirmed }),
  c({ type: "heartbeat", seq: 1 }),
];

/** The same Agent, run from a Dev Container Feature that the Controller can update it with. */
const updatable: readonly Frame[] = reconciled.map((frame) => (frame.from === "agent" && frame.message.type === "report" ? a({ ...frame.message, updateSupport: "devcontainer-feature" }) : frame));
const update = (attemptId: string): Frame => c({ type: "agent_update", attemptId, targetVersion: "0.8.1", deadlineAt: "2026-12-16T12:07:15Z" });
const status = (attemptId: string, phase: "staging" | "waiting_idle" | "restarting" | "cancelled" | "failed" | "succeeded"): Frame => a({ type: "agent_update_status", attemptId, phase });

const dispatch = (invocationId: string, plugin = { pluginId: "example.probe", version: "1.0.0" }, environmentId = "env-a", revision = 8, agentId = "agent-a", caller: Dispatch["caller"] = { owner: "thread", origin: "person", userId: "ana" }): Frame =>
  c({
    type: "dispatch",
    invocationId,
    agentId,
    environmentId,
    revision,
    plugin,
    operation: plugin.pluginId === "example.probe" ? "example.probe/v1/inspect" : "example.notes/v1/summarize",
    input: {},
    caller,
    thread: { environmentId: "env-a", threadId: "thread-1" },
    deadlineAt: "2026-12-16T12:00:30Z",
  });

const ownedWithoutThread: Frame = c({
  type: "dispatch",
  invocationId: "inv-1",
  agentId: "agent-a",
  environmentId: "env-a",
  revision: 8,
  plugin: { pluginId: "example.probe", version: "1.0.0" },
  operation: "example.probe/v1/inspect",
  input: {},
  caller: { owner: "thread", origin: "trigger" },
  deadlineAt: "2026-12-16T12:00:30Z",
});

/** A dispatch with another caller. */
const dispatchBy = (caller: Dispatch["caller"], invocationId: string): Frame => dispatch(invocationId, undefined, undefined, undefined, undefined, caller);
/** The only caller that a protocol before 1.6 knows: a person. */
const earlierPerson = { kind: "user", userId: "ana" } as const;

/** A running invocation waiting on a host operation it requested as `req-<n>` for `inv-<n>`. */
const hostWaiting = (invocationId: string): readonly Frame[] => [
  ...reconciled,
  dispatch(invocationId),
  a({ type: "dispatch_accepted", invocationId }),
  a({ type: "host_request", invocationId, requestId: invocationId.replace("inv", "req"), operation: "state.read", input: {} }),
];

const ran: readonly Frame[] = [
  ...reconciled,
  dispatch("inv-1"),
  a({ type: "dispatch_accepted", invocationId: "inv-1" }),
  a({ type: "host_request", invocationId: "inv-1", requestId: "req-1", operation: "thread.read", input: { threadId: "thread-1" } }),
  c({ type: "host_perform", invocationId: "inv-1", requestId: "req-1", authorization: { pairingId: "pair-ana-a" } }),
  a({ type: "host_outcome", invocationId: "inv-1", requestId: "req-1", outcome: { result: { files: 3 } } }),
  c({ type: "resume", invocationId: "inv-1", requestId: "req-1", outcome: { result: { files: 3 } } }),
  a({ type: "host_request", invocationId: "inv-1", requestId: "req-2", operation: "state.read", input: { key: "last" } }),
  c({ type: "resume", invocationId: "inv-1", requestId: "req-2", outcome: { result: null } }),
  a({ type: "event", pairingId: "pair-ana-a", event: { topic: "thread", environmentId: "env-a", threadId: "thread-1", kind: "thread.updated", data: { turn: 4 } } }),
  a({ type: "result", invocationId: "inv-1", outcome: { result: { files: 3 } } }),
];

const check = (invocationId: string, revision = 8): Frame =>
  c({ type: "check", invocationId, agentId: "agent-a", environmentId: "env-a", revision, plugin: { pluginId: "example.probe", version: "1.0.0" }, operation: "example.probe/v1/helper", deadlineAt: "2026-12-16T12:00:10Z" });
const ready = { state: "ready" } as const;
const stepLeft = { state: "action-needed", title: "One step left", text: "The helper is not installed.", command: "sudo example-probe install" } as const;

/** The same Agent before it was updated: it speaks protocol 1.3 and runs backend contract 1.3. */
const earlierAgent: readonly Frame[] = [
  a({ type: "hello", protocol: "1.3" }),
  c({ type: "welcome", protocol: "1.3", challenge: "Y2hhbGxlbmdlLWE" }),
  ...reconciled.slice(2).map((frame): Frame => (frame.from === "agent" && frame.message.type === "report" ? a({ ...frame.message, runtime: { ...frame.message.runtime, backendContracts: ["1.3"] } }) : frame)),
];

const cancelled: readonly Frame[] = [
  ...reconciled,
  dispatch("inv-2"),
  a({ type: "dispatch_accepted", invocationId: "inv-2" }),
  a({ type: "host_request", invocationId: "inv-2", requestId: "req-3", operation: "state.read", input: {} }),
  c({ type: "cancel", invocationId: "inv-2", reason: "cancelled" }),
  a({ type: "terminated", invocationId: "inv-2", progress: "waiting_host_operation" }),
];

const unconfirmedOpen: readonly Frame[] = [
  ...open,
  a({ type: "report", runtime: runtime("linux", "x64"), reach: ["agent"], server: { state: "unconfirmed" }, installed: [], journal: [], terminated: [], deletions: [] }),
  c({ type: "reconcile", revision: 8, agentId: "agent-a", environmentId: "env-a", assignment: [probe], pairings: [], endPairings: [], acknowledged: { journal: [], terminated: [], deletions: [] } }),
  a({ type: "reconciled", revision: 8, active: [{ pluginId: "example.probe", version: "1.0.0" }], server: { state: "unconfirmed" }, deletions: [] }),
];

export const transcripts: readonly TranscriptCase[] = [
  {
    name: "an Agent requests enrollment and ends with a pending Agent and the Controller's proof",
    frames: [
      a({ type: "hello", protocol: AGENT_PROTOCOL_VERSION }),
      c({ type: "welcome", protocol: AGENT_PROTOCOL_VERSION, challenge: "Y2hhbGxlbmdl" }),
      a({ type: "enroll", publicKey: "cHVibGljLWtleQ", signature: "c2lnbmF0dXJl", challenge: "YWdlbnQtY2hhbGxlbmdl", server: { environmentId: "env-a", label: "Server env-a", platform: "linux" }, runtime: runtime("linux", "x64") }),
      c({ type: "enrolled", agentId: "agent-a", fingerprint: "SHA256:ZmluZ2VycHJpbnQ", controllerKey: "Y29udHJvbGxlci1rZXk", signature: "Y29udHJvbGxlci1zaWduYXR1cmU" }),
    ],
    violates: [],
  },
  {
    name: "an enrollment request is refused while too many Agents await approval",
    frames: [
      a({ type: "hello", protocol: AGENT_PROTOCOL_VERSION }),
      c({ type: "welcome", protocol: AGENT_PROTOCOL_VERSION, challenge: "Y2hhbGxlbmdl" }),
      a({ type: "enroll", publicKey: "cHVibGljLWtleQ", signature: "c2lnbmF0dXJl", challenge: "YWdlbnQtY2hhbGxlbmdl", server: { environmentId: "env-a", label: "Server env-a", platform: "linux" }, runtime: runtime("linux", "x64") }),
      c({ type: "enrollment_refused", reason: "too_many_pending" }),
    ],
    violates: [],
  },
  {
    name: "an enrollment request from a revoked Agent key is refused and closes the connection",
    frames: [
      a({ type: "hello", protocol: AGENT_PROTOCOL_VERSION }),
      c({ type: "welcome", protocol: AGENT_PROTOCOL_VERSION, challenge: "Y2hhbGxlbmdl" }),
      a({ type: "enroll", publicKey: "cHVibGljLWtleQ", signature: "c2lnbmF0dXJl", challenge: "YWdlbnQtY2hhbGxlbmdl", server: { environmentId: "env-a", label: "Server env-a", platform: "linux" }, runtime: runtime("linux", "x64") }),
      c({ type: "enrollment_refused", reason: "key_revoked" }),
    ],
    violates: [],
  },
  {
    name: "protocol 1.1 does not define an enrollment request",
    frames: [
      a({ type: "hello", protocol: "1.1" }),
      c({ type: "welcome", protocol: "1.1", challenge: "Y2hhbGxlbmdl" }),
      a({ type: "enroll", publicKey: "cHVibGljLWtleQ", signature: "c2lnbmF0dXJl", challenge: "YWdlbnQtY2hhbGxlbmdl", server: { environmentId: "env-a", label: "Server env-a", platform: "linux" }, runtime: runtime("linux", "x64") }),
      c({ type: "enrolled", agentId: "agent-a", fingerprint: "SHA256:ZmluZ2VycHJpbnQ", controllerKey: "Y29udHJvbGxlci1rZXk", signature: "Y29udHJvbGxlci1zaWduYXR1cmU" }),
    ],
    violates: ["version-defines"],
  },
  {
    name: "protocol 1.1 does not define the refusal too_many_pending",
    frames: [
      a({ type: "hello", protocol: "1.1" }),
      c({ type: "welcome", protocol: "1.1", challenge: "Y2hhbGxlbmdl" }),
      a({ type: "enroll", publicKey: "cHVibGljLWtleQ", signature: "c2lnbmF0dXJl", challenge: "YWdlbnQtY2hhbGxlbmdl", server: { environmentId: "env-a", label: "Server env-a", platform: "linux" }, runtime: runtime("linux", "x64") }),
      c({ type: "enrollment_refused", reason: "too_many_pending" }),
    ],
    violates: ["version-defines", "version-defines"],
  },
  {
    name: "protocol 1.1 does not define the refusal key_revoked",
    frames: [
      a({ type: "hello", protocol: "1.1" }),
      c({ type: "welcome", protocol: "1.1", challenge: "Y2hhbGxlbmdl" }),
      a({ type: "enroll", publicKey: "cHVibGljLWtleQ", signature: "c2lnbmF0dXJl", challenge: "YWdlbnQtY2hhbGxlbmdl", server: { environmentId: "env-a", label: "Server env-a", platform: "linux" }, runtime: runtime("linux", "x64") }),
      c({ type: "enrollment_refused", reason: "key_revoked" }),
    ],
    violates: ["version-defines", "version-defines"],
  },
  {
    name: "nothing follows an enrollment refusal",
    frames: [
      a({ type: "hello", protocol: AGENT_PROTOCOL_VERSION }),
      c({ type: "welcome", protocol: AGENT_PROTOCOL_VERSION, challenge: "Y2hhbGxlbmdl" }),
      a({ type: "enroll", publicKey: "cHVibGljLWtleQ", signature: "c2lnbmF0dXJl", challenge: "YWdlbnQtY2hhbGxlbmdl", server: { environmentId: "env-a", label: "Server env-a", platform: "linux" }, runtime: runtime("linux", "x64") }),
      c({ type: "enrollment_refused", reason: "too_many_pending" }),
      a({ type: "authenticate", agentId: "agent-a", signature: "c2lnbmF0dXJlLWE", challenge: "Y2hhbGxlbmdlLWM" }),
    ],
    violates: ["closed"],
  },
  {
    name: "a pending or substituted Agent identity is refused before reconciliation",
    frames: [...open.slice(0, 3), c({ type: "authentication_failed", reason: "pending" })],
    violates: [],
  },
  {
    name: "a substituted Agent key fails authentication and nothing follows",
    frames: [...open.slice(0, 3), c({ type: "authentication_failed", reason: "bad_signature" }), a({ type: "report", runtime: runtime("linux", "x64"), reach: ["agent"], server: { state: "unconfirmed" }, installed: [], journal: [], terminated: [], deletions: [] })],
    violates: ["closed"],
  },
  {
    name: "reconnection after server identity approval ends old pairings and reconfirms the new server via first pairing",
    frames: [
      ...open,
      a({ type: "report", runtime: runtime("linux", "x64"), reach: ["agent"], server: { state: "changed", environmentId: "env-a-new" }, installed: [], journal: [], terminated: [], deletions: [] }),
      c({ type: "reconcile", revision: 9, agentId: "agent-a", environmentId: "env-a-new", assignment: [], pairings: [], endPairings: ["pair-ana-a"], acknowledged: { journal: [], terminated: [], deletions: [] } }),
      a({ type: "reconciled", revision: 9, active: [], server: { state: "unconfirmed" }, deletions: [deleted("pair-ana-a", "session-a")] }),
      c({ type: "pair", pairingId: "pair-ana-a-new", userId: "ana", pairingToken: "pairing-token" }),
      a({ type: "paired", pairingId: "pair-ana-a-new", environmentId: "env-a-new", sessionId: "session-a-new" }),
      a({ type: "heartbeat", seq: 1, server: { state: "confirmed", environmentId: "env-a-new" } }),
    ],
    complete: true,
    violates: [],
  },
  {
    name: "a version mismatch closes the connection before anything else",
    frames: [a({ type: "hello", protocol: "2.0" }), c({ type: "version_mismatch", received: "2.0", supported: [AGENT_PROTOCOL_VERSION] })],
    violates: [],
  },
  {
    name: "a revoked Agent's key is refused",
    frames: [...open.slice(0, 3), c({ type: "authentication_failed", reason: "revoked" })],
    violates: [],
  },
  { name: "reconnection reports, reconciles and ends removed pairings before work", frames: reconciled, violates: [] },
  { name: "a dispatch with a host operation the Agent performs, one the Controller performs, an event and a result", frames: ran, violates: [] },
  { name: "cancellation terminates the worker", frames: cancelled, complete: true, violates: [] },
  {
    name: "a thread's own call names no person, and the Agent works in it without anyone's pairing",
    frames: [
      ...reconciled,
      dispatchBy({ owner: "thread", origin: "agent" }, "inv-1"),
      a({ type: "dispatch_accepted", invocationId: "inv-1" }),
      a({ type: "result", invocationId: "inv-1", outcome: { result: { files: 3 } } }),
      c({ type: "thread_perform", requestId: "op-1", operation: "thread.read", threadId: "thread-1" }),
      a({ type: "thread_outcome", requestId: "op-1", outcome: { result: { files: 3 } } }),
    ],
    violates: [],
  },
  {
    name: "a dispatch that a thread owns carries the thread",
    frames: [...reconciled, ownedWithoutThread],
    violates: ["dispatch-ready"],
  },
  {
    name: "protocol 1.5 knows only callers who are people, and only their pairings",
    frames: [
      ...hello("1.5"),
      ...reconciled.slice(2),
      dispatchBy(earlierPerson, "inv-1"),
      a({ type: "dispatch_accepted", invocationId: "inv-1" }),
      dispatchBy({ owner: "thread", origin: "agent" }, "inv-2"),
      a({ type: "dispatch_accepted", invocationId: "inv-2" }),
      c({ type: "thread_perform", requestId: "op-1", operation: "thread.read", threadId: "thread-1" }),
    ],
    violates: ["version-defines", "host-sequence"],
  },
  {
    name: "an added plugin runs once the Agent reports it active",
    frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [probe, notes] }), a({ type: "assignment_ack", revision: 9, active: [{ pluginId: "example.probe", version: "1.0.0" }, { pluginId: "example.notes", version: "1.0.0" }] }), dispatch("inv-3", { pluginId: "example.notes", version: "1.0.0" }, "env-a", 9), a({ type: "dispatch_accepted", invocationId: "inv-3" })],
    violates: [],
  },
  {
    name: "the first pairing through the Agent confirms its server",
    frames: [...unconfirmedOpen, c({ type: "pair", pairingId: "pair-ana-a", userId: "ana", pairingToken: "pairing-token" }), a({ type: "paired", pairingId: "pair-ana-a", environmentId: "env-a", sessionId: "session-a", tokenExpiry: "2026-12-16T13:00:00Z" }), a({ type: "heartbeat", seq: 1, server: confirmed }), dispatch("inv-4"), a({ type: "dispatch_accepted", invocationId: "inv-4" })],
    violates: [],
  },
  {
    name: "a pairing that reports another server fails after the new session is deleted",
    frames: [...unconfirmedOpen, c({ type: "pair", pairingId: "pair-x", userId: "ana", pairingToken: "pairing-token" }), a({ type: "pairing_failed", pairingId: "pair-x", reason: "identity_mismatch", expected: "env-a", observed: "env-x", deletion: deleted("pair-x", "session-x") })],
    violates: [],
  },
  {
    name: "a definitive rejection ends the pairing; the server is unconfirmed once no session remains",
    frames: [...reconciled, a({ type: "session_rejected", pairingId: "pair-ana-a", sessionId: "session-a", cause: "session_revoked" }), c({ type: "end_pairing", pairingId: "pair-ana-a" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") }), a({ type: "heartbeat", seq: 2, server: { state: "unconfirmed" } })],
    complete: true,
    violates: [],
  },
  {
    name: "a lost server makes the Agent terminate its workers on its own",
    frames: [...reconciled, dispatch("inv-5"), a({ type: "dispatch_accepted", invocationId: "inv-5" }), a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } }), a({ type: "terminated", invocationId: "inv-5", progress: "in_worker" })],
    complete: true,
    violates: [],
  },
  {
    name: "a revision that adds a plugin leaves the others dispatchable at the acknowledged revision",
    frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [probe, notes] }), dispatch("inv-20"), a({ type: "dispatch_accepted", invocationId: "inv-20" })],
    violates: [],
  },
  {
    name: "revocation terminates every running worker and ends every pairing",
    frames: [...reconciled, dispatch("inv-21"), a({ type: "dispatch_accepted", invocationId: "inv-21" }), c({ type: "revoke" }), a({ type: "terminated", invocationId: "inv-21", progress: "in_worker" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })],
    complete: true,
    violates: [],
  },
  {
    name: "a withdrawal cancels a running invocation of the withdrawn plugin",
    frames: [...reconciled, dispatch("inv-22"), a({ type: "dispatch_accepted", invocationId: "inv-22" }), c({ type: "assignment", revision: 9, assignment: [] }), c({ type: "cancel", invocationId: "inv-22", reason: "withdrawn" }), a({ type: "terminated", invocationId: "inv-22", progress: "in_worker" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: [],
  },
  {
    name: "a result that crosses a cancel is discarded and the worker is still reported terminated",
    frames: [...reconciled, dispatch("inv-23"), a({ type: "dispatch_accepted", invocationId: "inv-23" }), c({ type: "cancel", invocationId: "inv-23", reason: "cancelled" }), a({ type: "result", invocationId: "inv-23", outcome: { result: { files: 3 } } }), a({ type: "terminated", invocationId: "inv-23", progress: "ended" })],
    complete: true,
    violates: [],
  },
  {
    name: "a server that returns does not cancel the termination owed at its loss",
    frames: [...reconciled, dispatch("inv-24"), a({ type: "dispatch_accepted", invocationId: "inv-24" }), a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } }), a({ type: "heartbeat", seq: 3, server: confirmed }), a({ type: "terminated", invocationId: "inv-24", progress: "in_worker" })],
    complete: true,
    violates: [],
  },
  {
    name: "a host action authorized before the server was lost reports its outcome, and the worker is terminated, not resumed",
    frames: [...hostWaiting("inv-25"), c({ type: "host_perform", invocationId: "inv-25", requestId: "req-25", authorization: {} }), a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } }), a({ type: "host_outcome", invocationId: "inv-25", requestId: "req-25", outcome: { result: { files: 3 } } }), a({ type: "terminated", invocationId: "inv-25", progress: "waiting_host_operation" })],
    complete: true,
    violates: [],
  },
  {
    name: "a dispatch accepted after the revocation crossed it is reported terminated",
    frames: [...reconciled, dispatch("inv-26"), c({ type: "revoke" }), a({ type: "dispatch_accepted", invocationId: "inv-26" }), a({ type: "terminated", invocationId: "inv-26", progress: "in_worker" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })],
    complete: true,
    violates: [],
  },
  {
    name: "a dispatch refused after the revocation crossed it started no worker and owes no termination",
    frames: [...reconciled, dispatch("inv-27"), a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } }), c({ type: "revoke" }), a({ type: "dispatch_refused", invocationId: "inv-27", reason: "server_not_confirmed" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })],
    complete: true,
    violates: [],
  },
  {
    name: "a dispatch accepted after a withdrawal crossed it is cancelled as withdrawn and terminated",
    frames: [...reconciled, dispatch("inv-28"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "dispatch_accepted", invocationId: "inv-28" }), c({ type: "cancel", invocationId: "inv-28", reason: "withdrawn" }), a({ type: "terminated", invocationId: "inv-28", progress: "in_worker" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: [],
  },
  {
    name: "a result crossing a withdrawal's cancel leaves the termination reported",
    frames: [...reconciled, dispatch("inv-29"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "dispatch_accepted", invocationId: "inv-29" }), c({ type: "cancel", invocationId: "inv-29", reason: "withdrawn" }), a({ type: "result", invocationId: "inv-29", outcome: { result: { files: 3 } } }), a({ type: "terminated", invocationId: "inv-29", progress: "ended" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: [],
  },
  {
    name: "a dispatch refused after a withdrawal crossed it owes neither a cancel nor a termination",
    frames: [...reconciled, dispatch("inv-30"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "assignment_ack", revision: 9, active: [] }), a({ type: "dispatch_refused", invocationId: "inv-30", reason: "not_assigned" })],
    complete: true,
    violates: [],
  },
  {
    name: "a host operation authorized before a withdrawal still reports its outcome",
    frames: [...hostWaiting("inv-31"), c({ type: "host_perform", invocationId: "inv-31", requestId: "req-31", authorization: {} }), c({ type: "assignment", revision: 9, assignment: [] }), c({ type: "cancel", invocationId: "inv-31", reason: "withdrawn" }), a({ type: "host_outcome", invocationId: "inv-31", requestId: "req-31", outcome: { result: null } }), a({ type: "terminated", invocationId: "inv-31", progress: "waiting_host_operation" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: [],
  },
  {
    name: "a re-pin lets a running invocation finish on the version it started with",
    frames: [...reconciled, dispatch("inv-32"), a({ type: "dispatch_accepted", invocationId: "inv-32" }), c({ type: "assignment", revision: 9, assignment: [probeRepinned] }), a({ type: "result", invocationId: "inv-32", outcome: { result: { files: 3 } } }), a({ type: "assignment_ack", revision: 9, active: [{ pluginId: "example.probe", version: "1.1.0" }] })],
    complete: true,
    violates: [],
  },
  {
    name: "a re-pin lets a dispatch it crossed finish on the version it started with",
    frames: [...reconciled, dispatch("inv-33"), c({ type: "assignment", revision: 9, assignment: [probeRepinned] }), a({ type: "dispatch_accepted", invocationId: "inv-33" }), a({ type: "result", invocationId: "inv-33", outcome: { result: { files: 3 } } }), a({ type: "assignment_ack", revision: 9, active: [{ pluginId: "example.probe", version: "1.1.0" }] })],
    complete: true,
    violates: [],
  },
  {
    name: "a caller may still cancel its call during a re-pin",
    frames: [...reconciled, dispatch("inv-34"), a({ type: "dispatch_accepted", invocationId: "inv-34" }), c({ type: "assignment", revision: 9, assignment: [probeRepinned] }), c({ type: "cancel", invocationId: "inv-34", reason: "cancelled" }), a({ type: "terminated", invocationId: "inv-34", progress: "in_worker" }), a({ type: "assignment_ack", revision: 9, active: [{ pluginId: "example.probe", version: "1.1.0" }] })],
    complete: true,
    violates: [],
  },
  {
    name: "a result that arrives before a withdrawal's cancel still leaves that cancel and the termination owed",
    frames: [...reconciled, dispatch("inv-35"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "dispatch_accepted", invocationId: "inv-35" }), a({ type: "result", invocationId: "inv-35", outcome: { result: { files: 3 } } }), c({ type: "cancel", invocationId: "inv-35", reason: "withdrawn" }), a({ type: "terminated", invocationId: "inv-35", progress: "ended" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: [],
  },
  {
    name: "revocation ends every pairing the Agent holds",
    frames: [...reconciled, c({ type: "revoke" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })],
    complete: true,
    violates: [],
  },
  {
    name: "a dispatch is refused for another server",
    frames: [...reconciled, dispatch("inv-6", undefined, "env-b"), a({ type: "dispatch_refused", invocationId: "inv-6", reason: "wrong_server" })],
    violates: ["dispatch-ready"],
  },

  // Each of these breaks the rules it lists.
  {
    name: "a newer Controller speaks the older Agent's version",
    frames: [a({ type: "hello", protocol: "1.0" }), c({ type: "welcome", protocol: "1.0", challenge: "Y2hhbGxlbmdl" })],
    controllerVersions: ["1.1"],
    violates: [],
  },
  {
    name: "a newer Agent speaks the older Controller's version",
    frames: [a({ type: "hello", protocol: "1.3" }), c({ type: "welcome", protocol: "1.0", challenge: "Y2hhbGxlbmdl" })],
    controllerVersions: ["1.0"],
    violates: [],
  },
  {
    name: "a newer Controller must not answer an older Agent in its own version",
    frames: [a({ type: "hello", protocol: "1.0" }), c({ type: "welcome", protocol: "1.1", challenge: "Y2hhbGxlbmdl" })],
    controllerVersions: ["1.1"],
    violates: ["version-answer"],
  },
  { name: "a later minor version of the same major version is not a mismatch", frames: [a({ type: "hello", protocol: "1.3" }), c({ type: "version_mismatch", received: "1.3", supported: ["1.0"] })], violates: ["version-answer"] },
  { name: "the Controller welcomes an unsupported version", frames: [a({ type: "hello", protocol: "2.0" }), c({ type: "welcome", protocol: "2.0", challenge: "Y2hhbGxlbmdl" })], violates: ["version-answer"] },
  { name: "nothing follows a version mismatch", frames: [a({ type: "hello", protocol: "2.0" }), c({ type: "version_mismatch", received: "2.0", supported: ["1.0"] }), a({ type: "hello", protocol: "1.0" })], violates: ["closed"] },
  { name: "the Agent must report before anything else", frames: [...open, a({ type: "heartbeat", seq: 1, server: confirmed }), a({ type: "assignment_ack", revision: 1, active: [] })], violates: ["report-first"] },
  {
    name: "reconciled must acknowledge the revision it was sent",
    frames: [...reconciled.slice(0, 5), reconciled[5]!, a({ type: "reconciled", revision: 7, active: [], server: confirmed, deletions: [deleted("pair-gone", "session-gone")] })],
    violates: ["reconciled-ack"],
  },
  {
    name: "reconciled must first end the pairings it was told to end",
    frames: [...reconciled.slice(0, 6), a({ type: "reconciled", revision: 8, active: [], server: confirmed, deletions: [] })],
    violates: ["reconciled-ack"],
  },
  {
    name: "credentials deleted before the transports closed are not a deletion",
    frames: [...reconciled, c({ type: "end_pairing", pairingId: "pair-ana-a" }), a({ type: "pairing_ended", deletion: { pairingId: "pair-ana-a", sessionId: "session-a", steps: ["stop_requests", "stop_renewal", "delete_credentials", "close_transports"] } })],
    violates: ["end-pairing"],
  },
  {
    name: "a stopped server is not ready even when the observation names the approved identity",
    frames: [...reconciled, a({ type: "heartbeat", seq: 2, server: { state: "unavailable", environmentId: "env-a" } }), dispatch("inv-13"), a({ type: "dispatch_refused", invocationId: "inv-13", reason: "server_not_confirmed" })],
    violates: ["dispatch-ready"],
  },
  { name: "no dispatch before the server is confirmed", frames: [...unconfirmedOpen, dispatch("inv-7"), a({ type: "dispatch_refused", invocationId: "inv-7", reason: "server_not_confirmed" })], violates: ["dispatch-ready"] },
  {
    name: "no dispatch of a plugin a revision withdrew",
    frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "assignment_ack", revision: 9, active: [] }), dispatch("inv-8", undefined, "env-a", 9), a({ type: "dispatch_refused", invocationId: "inv-8", reason: "not_assigned" })],
    violates: ["dispatch-ready"],
  },
  {
    name: "no dispatch of an added plugin before the Agent reports it active",
    frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [probe, notes] }), dispatch("inv-9", { pluginId: "example.notes", version: "1.0.0" }, "env-a", 9), a({ type: "dispatch_refused", invocationId: "inv-9", reason: "not_assigned" })],
    violates: ["dispatch-ready"],
  },
  {
    name: "no dispatch of a plugin the Agent acknowledged but could not make active",
    frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [probe, notes] }), a({ type: "assignment_ack", revision: 9, active: [{ pluginId: "example.probe", version: "1.0.0" }] }), dispatch("inv-14", { pluginId: "example.notes", version: "1.0.0" }, "env-a", 9), a({ type: "dispatch_refused", invocationId: "inv-14", reason: "not_assigned" })],
    violates: ["dispatch-ready"],
  },
  {
    name: "no dispatch of a JavaScript backend whose reach is unconfirmed",
    frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [probe, notesUnconfirmed] }), a({ type: "assignment_ack", revision: 9, active: [{ pluginId: "example.probe", version: "1.0.0" }, { pluginId: "example.notes", version: "1.0.0" }] }), dispatch("inv-10", { pluginId: "example.notes", version: "1.0.0" }, "env-a", 9), a({ type: "dispatch_accepted", invocationId: "inv-10" })],
    violates: ["dispatch-ready"],
  },
  { name: "an Agent must refuse a dispatch for a plugin it has not reported active", frames: [...reconciled, dispatch("inv-11", { pluginId: "example.notes", version: "1.0.0" }), a({ type: "dispatch_accepted", invocationId: "inv-11" })], violates: ["dispatch-ready", "dispatch-answer"] },
  { name: "no resume after cancel", frames: [...cancelled.slice(0, -1), c({ type: "resume", invocationId: "inv-2", requestId: "req-3", outcome: { result: null } }), cancelled.at(-1)!], violates: ["cancel-terminated"] },
  { name: "nothing from an invocation after it terminated", frames: [...cancelled, a({ type: "result", invocationId: "inv-2", outcome: { result: {} } })], violates: ["invocation-open"] },
  { name: "a cancelled invocation must be terminated", frames: cancelled.slice(0, -1), complete: true, violates: ["cancel-terminated"] },
  { name: "the Agent performs only host operations the Controller authorized", frames: [...ran.slice(0, reconciled.length + 3), a({ type: "host_outcome", invocationId: "inv-1", requestId: "req-1", outcome: { result: {} } })], violates: ["host-sequence"] },
  { name: "events come only through a pairing the Agent holds", frames: [...reconciled, a({ type: "event", pairingId: "pair-ben-b", event: { topic: "thread", environmentId: "env-a", threadId: "thread-2", kind: "thread.updated", data: {} } })], violates: ["event-pairing"] },
  {
    name: "a pairing that reports another server must not be accepted",
    frames: [...unconfirmedOpen, c({ type: "pair", pairingId: "pair-x", userId: "ana", pairingToken: "pairing-token" }), a({ type: "paired", pairingId: "pair-x", environmentId: "env-x", sessionId: "session-x" })],
    violates: ["pairing"],
  },
  { name: "a revoked Agent must end every pairing it holds", frames: [...reconciled, c({ type: "revoke" })], complete: true, violates: ["revoked"] },
  { name: "no dispatch after revocation", frames: [...reconciled, c({ type: "revoke" }), dispatch("inv-12")], violates: ["revoked"] },
  {
    name: "no dispatch at a revision the Agent has not acknowledged",
    frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [probe] }), dispatch("inv-30", undefined, "env-a", 9), a({ type: "dispatch_accepted", invocationId: "inv-30" })],
    violates: ["dispatch-ready"],
  },
  { name: "a dispatch must name the authenticated Agent", frames: [...reconciled, dispatch("inv-31", undefined, "env-a", 8, "agent-b"), a({ type: "dispatch_refused", invocationId: "inv-31", reason: "wrong_agent" })], violates: ["dispatch-ready"] },
  { name: "an Agent must refuse a dispatch for another Agent", frames: [...reconciled, dispatch("inv-32", undefined, "env-a", 8, "agent-b"), a({ type: "dispatch_accepted", invocationId: "inv-32" })], violates: ["dispatch-ready", "dispatch-answer"] },
  {
    name: "reconcile may acknowledge only what the Agent reported",
    frames: reconciled.map((frame) => (frame.message.type === "reconcile" ? c({ ...frame.message, acknowledged: { journal: ["entry-never-reported"], terminated: ["inv-00"], deletions: ["pair-old"] } }) : frame)),
    violates: ["acknowledgement"],
  },
  { name: "a result after a cancel does not stop the worker", frames: [...reconciled, dispatch("inv-33"), a({ type: "dispatch_accepted", invocationId: "inv-33" }), c({ type: "cancel", invocationId: "inv-33", reason: "cancelled" }), a({ type: "result", invocationId: "inv-33", outcome: { result: {} } })], complete: true, violates: ["cancel-terminated"] },
  {
    name: "no host work is resumed after a result",
    frames: [
      ...ran.slice(0, ran.findIndex((frame) => frame.message.type === "resume" && frame.message.requestId === "req-2")),
      a({ type: "result", invocationId: "inv-1", outcome: { result: { files: 3 } } }),
      c({ type: "resume", invocationId: "inv-1", requestId: "req-2", outcome: { result: null } }),
    ],
    violates: ["invocation-open"],
  },
  { name: "a revoked Agent must terminate its running workers", frames: [...reconciled, dispatch("inv-34"), a({ type: "dispatch_accepted", invocationId: "inv-34" }), c({ type: "revoke" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })], complete: true, violates: ["revoked"] },
  {
    name: "a running invocation of a withdrawn plugin must be cancelled",
    frames: [...reconciled, dispatch("inv-35"), a({ type: "dispatch_accepted", invocationId: "inv-35" }), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: ["withdrawal"],
  },
  {
    name: "a withdrawal's cancel names withdrawn",
    frames: [...reconciled, dispatch("inv-36"), a({ type: "dispatch_accepted", invocationId: "inv-36" }), c({ type: "assignment", revision: 9, assignment: [] }), c({ type: "cancel", invocationId: "inv-36", reason: "cancelled" }), a({ type: "terminated", invocationId: "inv-36", progress: "in_worker" })],
    complete: true,
    violates: ["withdrawal"],
  },
  {
    name: "a lost server leaves each running worker's termination owed",
    frames: [...reconciled, dispatch("inv-37"), a({ type: "dispatch_accepted", invocationId: "inv-37" }), a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } })],
    complete: true,
    violates: ["server-loss"],
  },
  {
    name: "a server's return does not discharge the termination owed",
    frames: [...reconciled, dispatch("inv-38"), a({ type: "dispatch_accepted", invocationId: "inv-38" }), a({ type: "heartbeat", seq: 2, server: { state: "changed", environmentId: "env-x" } }), a({ type: "heartbeat", seq: 3, server: confirmed })],
    complete: true,
    violates: ["server-loss"],
  },
  {
    name: "a worker that finished before the loss owes no termination",
    frames: [...reconciled, dispatch("inv-39"), a({ type: "dispatch_accepted", invocationId: "inv-39" }), a({ type: "result", invocationId: "inv-39", outcome: { result: { files: 3 } } }), a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } })],
    complete: true,
    violates: [],
  },
  {
    name: "a worker cannot be reported terminated without a cancel, a revocation or a lost server",
    frames: [...reconciled, dispatch("inv-40"), a({ type: "dispatch_accepted", invocationId: "inv-40" }), a({ type: "terminated", invocationId: "inv-40", progress: "in_worker" })],
    violates: ["cancel-terminated"],
  },
  {
    name: "no host authorization after the server is lost",
    frames: [...hostWaiting("inv-41"), a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } }), c({ type: "host_perform", invocationId: "inv-41", requestId: "req-41", authorization: {} }), a({ type: "terminated", invocationId: "inv-41", progress: "waiting_host_operation" })],
    complete: true,
    violates: ["server-loss"],
  },
  {
    name: "no resume after the server is lost, even once it returns",
    frames: [...hostWaiting("inv-42"), a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } }), a({ type: "heartbeat", seq: 3, server: confirmed }), c({ type: "resume", invocationId: "inv-42", requestId: "req-42", outcome: { result: null } }), a({ type: "terminated", invocationId: "inv-42", progress: "waiting_host_operation" })],
    complete: true,
    violates: ["server-loss"],
  },
  {
    name: "no resume after the Agent is revoked",
    frames: [...hostWaiting("inv-43"), c({ type: "revoke" }), c({ type: "resume", invocationId: "inv-43", requestId: "req-43", outcome: { result: null } }), a({ type: "terminated", invocationId: "inv-43", progress: "waiting_host_operation" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })],
    complete: true,
    violates: ["revoked"],
  },
  {
    name: "a dispatch accepted after the revocation crossed it owes termination",
    frames: [...reconciled, dispatch("inv-44"), c({ type: "revoke" }), a({ type: "dispatch_accepted", invocationId: "inv-44" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })],
    complete: true,
    violates: ["revoked"],
  },
  {
    name: "no host work resumes for a dispatch accepted after the revocation crossed it",
    frames: [...reconciled, dispatch("inv-45"), c({ type: "revoke" }), a({ type: "dispatch_accepted", invocationId: "inv-45" }), a({ type: "host_request", invocationId: "inv-45", requestId: "req-45", operation: "state.read", input: {} }), c({ type: "resume", invocationId: "inv-45", requestId: "req-45", outcome: { result: null } }), a({ type: "terminated", invocationId: "inv-45", progress: "waiting_host_operation" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })],
    complete: true,
    violates: ["revoked"],
  },
  {
    name: "a dispatch accepted after a withdrawal crossed it must be cancelled",
    frames: [...reconciled, dispatch("inv-46"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "dispatch_accepted", invocationId: "inv-46" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: ["withdrawal"],
  },
  {
    name: "a dispatch accepted after a withdrawal crossed it is cancelled as withdrawn, not as cancelled",
    frames: [...reconciled, dispatch("inv-47"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "dispatch_accepted", invocationId: "inv-47" }), c({ type: "cancel", invocationId: "inv-47", reason: "cancelled" }), a({ type: "terminated", invocationId: "inv-47", progress: "in_worker" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: ["withdrawal"],
  },
  {
    name: "no host authorization after a withdrawal, even before its cancel",
    frames: [...hostWaiting("inv-48"), c({ type: "assignment", revision: 9, assignment: [] }), c({ type: "host_perform", invocationId: "inv-48", requestId: "req-48", authorization: {} }), c({ type: "cancel", invocationId: "inv-48", reason: "withdrawn" }), a({ type: "terminated", invocationId: "inv-48", progress: "waiting_host_operation" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: ["withdrawal"],
  },
  {
    name: "no resume after a withdrawal, even before its cancel",
    frames: [...reconciled, dispatch("inv-49"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "dispatch_accepted", invocationId: "inv-49" }), a({ type: "host_request", invocationId: "inv-49", requestId: "req-49", operation: "state.read", input: {} }), c({ type: "resume", invocationId: "inv-49", requestId: "req-49", outcome: { result: null } }), c({ type: "cancel", invocationId: "inv-49", reason: "withdrawn" }), a({ type: "terminated", invocationId: "inv-49", progress: "waiting_host_operation" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: ["withdrawal"],
  },
  {
    name: "no new dispatch of the old version once a re-pin is acknowledged",
    frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [probeRepinned] }), a({ type: "assignment_ack", revision: 9, active: [{ pluginId: "example.probe", version: "1.1.0" }] }), dispatch("inv-50", { pluginId: "example.probe", version: "1.0.0" }, "env-a", 9), a({ type: "dispatch_refused", invocationId: "inv-50", reason: "not_assigned" })],
    violates: ["dispatch-ready"],
  },
  {
    name: "a re-pin alone does not justify a withdrawn cancel",
    frames: [...reconciled, dispatch("inv-51"), a({ type: "dispatch_accepted", invocationId: "inv-51" }), c({ type: "assignment", revision: 9, assignment: [probeRepinned] }), c({ type: "cancel", invocationId: "inv-51", reason: "withdrawn" }), a({ type: "terminated", invocationId: "inv-51", progress: "in_worker" }), a({ type: "assignment_ack", revision: 9, active: [{ pluginId: "example.probe", version: "1.1.0" }] })],
    complete: true,
    violates: ["withdrawal"],
  },
  {
    name: "a result before a withdrawal's cancel does not discharge it",
    frames: [...reconciled, dispatch("inv-52"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "dispatch_accepted", invocationId: "inv-52" }), a({ type: "result", invocationId: "inv-52", outcome: { result: { files: 3 } } }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: ["withdrawal"],
  },
  {
    name: "a worker whose result crossed the cancel is reported terminated as ended",
    frames: [...reconciled, dispatch("inv-53"), a({ type: "dispatch_accepted", invocationId: "inv-53" }), c({ type: "cancel", invocationId: "inv-53", reason: "cancelled" }), a({ type: "result", invocationId: "inv-53", outcome: { result: { files: 3 } } }), a({ type: "terminated", invocationId: "inv-53", progress: "in_worker" })],
    complete: true,
    violates: ["cancel-terminated"],
  },
  {
    name: "a worker whose result arrived before a withdrawal's cancel is reported terminated as ended",
    frames: [...reconciled, dispatch("inv-54"), c({ type: "assignment", revision: 9, assignment: [] }), a({ type: "dispatch_accepted", invocationId: "inv-54" }), a({ type: "result", invocationId: "inv-54", outcome: { result: { files: 3 } } }), c({ type: "cancel", invocationId: "inv-54", reason: "withdrawn" }), a({ type: "terminated", invocationId: "inv-54", progress: "in_worker" }), a({ type: "assignment_ack", revision: 9, active: [] })],
    complete: true,
    violates: ["cancel-terminated"],
  },
  {
    name: "a duplicate withdrawal cancel after termination is rejected",
    frames: [
      ...reconciled,
      dispatch("inv-55"),
      a({ type: "dispatch_accepted", invocationId: "inv-55" }),
      c({ type: "assignment", revision: 9, assignment: [] }),
      c({ type: "cancel", invocationId: "inv-55", reason: "withdrawn" }),
      a({ type: "terminated", invocationId: "inv-55", progress: "in_worker" }),
      c({ type: "cancel", invocationId: "inv-55", reason: "withdrawn" }),
      a({ type: "assignment_ack", revision: 9, active: [] }),
    ],
    complete: true,
    violates: ["cancel-terminated"],
  },
  {
    name: "withdrawal combined with revocation discharges the withdrawal cancel and still requires one termination",
    frames: [
      ...reconciled,
      dispatch("inv-56"),
      a({ type: "dispatch_accepted", invocationId: "inv-56" }),
      c({ type: "assignment", revision: 9, assignment: [] }),
      c({ type: "revoke" }),
      a({ type: "terminated", invocationId: "inv-56", progress: "in_worker" }),
      a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") }),
    ],
    complete: true,
    violates: [],
  },
  {
    name: "withdrawal combined with server loss allows termination without a withdrawal cancel",
    frames: [
      ...reconciled,
      dispatch("inv-57"),
      a({ type: "dispatch_accepted", invocationId: "inv-57" }),
      c({ type: "assignment", revision: 9, assignment: [] }),
      a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } }),
      a({ type: "terminated", invocationId: "inv-57", progress: "in_worker" }),
      a({ type: "assignment_ack", revision: 9, active: [] }),
    ],
    complete: true,
    violates: [],
  },
  {
    name: "caller cancel reaching the Agent after server-loss termination is accepted without a second termination",
    frames: [
      ...reconciled,
      dispatch("inv-58"),
      a({ type: "dispatch_accepted", invocationId: "inv-58" }),
      a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } }),
      a({ type: "terminated", invocationId: "inv-58", progress: "in_worker" }),
      c({ type: "cancel", invocationId: "inv-58", reason: "cancelled" }),
    ],
    complete: true,
    violates: [],
  },
  {
    name: "cancel after revoke is rejected",
    frames: [
      ...reconciled,
      dispatch("inv-59"),
      a({ type: "dispatch_accepted", invocationId: "inv-59" }),
      c({ type: "assignment", revision: 9, assignment: [] }),
      c({ type: "revoke" }),
      c({ type: "cancel", invocationId: "inv-59", reason: "withdrawn" }),
      a({ type: "terminated", invocationId: "inv-59", progress: "in_worker" }),
      a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") }),
    ],
    complete: true,
    violates: ["revoked"],
  },
  {
    name: "Agent view of result crossing caller cancel still owes terminated as ended",
    frames: [
      ...reconciled,
      dispatch("inv-60"),
      a({ type: "dispatch_accepted", invocationId: "inv-60" }),
      a({ type: "result", invocationId: "inv-60", outcome: { result: { files: 3 } } }),
      c({ type: "cancel", invocationId: "inv-60", reason: "cancelled" }),
      a({ type: "terminated", invocationId: "inv-60", progress: "ended" }),
    ],
    complete: true,
    violates: [],
  },
  ...([
    { protocol: "1.0", operation: "state.read", violates: [] },
    { protocol: "1.0", operation: "config.read", violates: ["version-defines"] },
    { protocol: "1.1", operation: "config.read", violates: [] },
    { protocol: "1.2", operation: "shared.write", violates: ["version-defines"] },
    { protocol: "1.3", operation: "shared.write", violates: [] },
  ] as const).map(
    ({ protocol, operation, violates }): TranscriptCase => ({
      name: `protocol ${protocol} ${violates.length === 0 ? "defines" : "does not define"} ${operation}`,
      frames: [
        ...hello(protocol),
        ...reconciled.slice(2),
        dispatchBy(earlierPerson, "inv-61"),
        a({ type: "dispatch_accepted", invocationId: "inv-61" }),
        a({ type: "host_request", invocationId: "inv-61", requestId: "req-61", operation, input: {} }),
      ],
      violates,
    }),
  ),
  {
    name: "a check is answered beside a running invocation, and says what is left to do",
    frames: [...reconciled, dispatch("inv-62"), a({ type: "dispatch_accepted", invocationId: "inv-62" }), check("check-1"), a({ type: "check_result", invocationId: "check-1", outcome: { result: stepLeft } }), a({ type: "result", invocationId: "inv-62", outcome: { result: { files: 3 } } }), check("check-2"), a({ type: "check_result", invocationId: "check-2", outcome: { result: ready } })],
    complete: true,
    violates: [],
  },
  {
    name: "a check that hangs is answered at its deadline, and one that throws as an invocation is",
    frames: [...reconciled, check("check-3"), a({ type: "check_result", invocationId: "check-3", outcome: { error: { code: "timeout", message: "The deadline passed." } } }), check("check-4"), a({ type: "check_result", invocationId: "check-4", outcome: { error: { code: "backend_failed", message: "The backend failed." } } })],
    complete: true,
    violates: [],
  },
  { name: "a revoked Agent owes no answer to a check", frames: [...reconciled, check("check-5"), c({ type: "revoke" }), a({ type: "pairing_ended", deletion: deleted("pair-ana-a", "session-a") })], complete: true, violates: [] },
  { name: "a check that is never answered", frames: [...reconciled, check("check-6")], complete: true, violates: ["check-answer"] },
  { name: "an answer to no check, and a second answer", frames: [...reconciled, a({ type: "check_result", invocationId: "check-7", outcome: { result: ready } }), a({ type: "check_result", invocationId: "check-7", outcome: { result: ready } })], violates: ["check-answer", "check-answer"] },
  { name: "a check waits until the Agent has acknowledged the plugin", frames: [...reconciled, c({ type: "assignment", revision: 9, assignment: [probeRepinned] }), check("check-8")], violates: ["dispatch-ready"] },
  { name: "a check gets no host operation", frames: [...reconciled, check("check-9"), a({ type: "host_request", invocationId: "check-9", requestId: "req-9", operation: "state.read", input: { key: "last" } })], violates: ["invocation-open"] },
  {
    name: "an Agent of protocol 1.3 meets a Controller of 1.4, which speaks 1.3 with it and goes on dispatching",
    frames: [...earlierAgent, dispatchBy(earlierPerson, "inv-63"), a({ type: "dispatch_accepted", invocationId: "inv-63" }), a({ type: "result", invocationId: "inv-63", outcome: { result: { files: 3 } } })],
    complete: true,
    violates: [],
  },
  { name: "an Agent of protocol 1.3 is asked for no check", frames: [...earlierAgent, check("check-10")], violates: ["version-defines"] },
  {
    name: "an Agent from the Dev Container Feature stages a version, waits for its work, and restarts",
    frames: [...updatable, update("attempt-1"), status("attempt-1", "staging"), status("attempt-1", "waiting_idle"), update("attempt-1"), status("attempt-1", "waiting_idle"), status("attempt-1", "restarting")],
    complete: true,
    violates: [],
  },
  { name: "the new release says on its own connection that it stays", frames: [...updatable, a({ type: "agent_update_status", attemptId: "attempt-1", phase: "succeeded", runningVersion: "0.8.1" })], complete: true, violates: [] },
  {
    name: "an Agent gives a cancelled attempt up, and refuses a second one while it works on the first",
    frames: [
      ...updatable, update("attempt-1"), status("attempt-1", "staging"), update("attempt-2"),
      a({ type: "agent_update_status", attemptId: "attempt-2", phase: "failed", reason: "update_in_progress", activeAttemptId: "attempt-1" }),
      c({ type: "agent_update_cancel", attemptId: "attempt-1" }), status("attempt-1", "cancelled"),
    ],
    complete: true,
    violates: [],
  },
  { name: "a cancelled attempt never restarts the Agent", frames: [...updatable, update("attempt-1"), c({ type: "agent_update_cancel", attemptId: "attempt-1" }), status("attempt-1", "cancelled"), status("attempt-1", "restarting")], violates: ["agent-update"] },
  { name: "a cancelled attempt does not succeed", frames: [...updatable, update("attempt-1"), c({ type: "agent_update_cancel", attemptId: "attempt-1" }), status("attempt-1", "cancelled"), status("attempt-1", "succeeded")], violates: ["agent-update"] },
  { name: "a failed attempt does not succeed", frames: [...updatable, update("attempt-1"), status("attempt-1", "failed"), status("attempt-1", "succeeded")], violates: ["agent-update"] },
  { name: "an attempt does not succeed on the connection of the release that began it", frames: [...updatable, update("attempt-1"), status("attempt-1", "restarting"), status("attempt-1", "succeeded")], violates: ["agent-update"] },
  { name: "an Agent does not work on a second attempt beside the first", frames: [...updatable, update("attempt-1"), status("attempt-1", "staging"), update("attempt-2"), status("attempt-2", "staging"), status("attempt-2", "restarting")], violates: ["agent-update", "agent-update"] },
  { name: "an Agent does not pass over an attempt it has not answered", frames: [...updatable, update("attempt-1"), update("attempt-2"), status("attempt-2", "staging")], violates: ["agent-update"] },
  {
    name: "an Agent takes the next attempt once the one before has ended",
    frames: [...updatable, update("attempt-1"), status("attempt-1", "staging"), update("attempt-2"), status("attempt-1", "failed"), status("attempt-2", "staging"), status("attempt-2", "restarting")],
    complete: true,
    violates: [],
  },
  { name: "an Agent that cannot restore its release is not updated", frames: [...reconciled, update("attempt-1")], violates: ["agent-update"] },
  { name: "a status and a cancel need an attempt", frames: [...updatable, status("attempt-1", "staging"), c({ type: "agent_update_cancel", attemptId: "attempt-1" })], violates: ["agent-update", "agent-update"] },
  { name: "a revoked Agent is not updated", frames: [...updatable, c({ type: "revoke" }), update("attempt-1")], violates: ["revoked"] },
  { name: "an Agent of protocol 1.6 is asked for no update", frames: [...hello("1.6"), ...reconciled.slice(2), update("attempt-1")], violates: ["version-defines"] },
  { name: "heartbeats count up by one", frames: [...reconciled, a({ type: "heartbeat", seq: 3, server: confirmed })], violates: ["heartbeat"] },
];
