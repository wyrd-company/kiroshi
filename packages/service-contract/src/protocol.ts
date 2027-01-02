// The order of messages on an Agent connection, as a checker over a recorded transcript. Every
// message must also be valid against the Agent protocol schema; this checks what the schema
// cannot: which message may follow which, and what each side owes the other. A conformance
// transcript passes with no violations, and an implementation records its own connections and
// checks them the same way.
import { acceptsVersion, negotiateVersion } from "./versions.ts";
import { completeDeletion } from "./sessions.ts";
import type { AgentMessage, ApiVersion, AssignedPlugin, CallerKind, Check, ControllerMessage, Dispatch, ToolDispatch, HostOperationName, EnvironmentId, Identifier, PluginVersion, ServerObservation } from "./schema.generated.ts";

export type Frame = { readonly from: "agent"; readonly message: AgentMessage } | { readonly from: "controller"; readonly message: ControllerMessage };

/** Host operations that arrived with a later Agent protocol version than 1.0, and that version. */
const HOST_OPERATION_VERSIONS: Readonly<Partial<Record<HostOperationName, ApiVersion>>> = {
  "config.read": "1.1",
  "setup.changed": "1.6",
  "account.read": "1.6",
  "shared.list": "1.3",
  "shared.read": "1.3",
  "shared.write": "1.3",
  "shared.delete": "1.3",
};

/** Caller kinds that arrived with a later Agent protocol version than 1.0, and that version. */
const CALLER_KIND_VERSIONS: Readonly<Partial<Record<CallerKind, ApiVersion>>> = { trigger: "1.1" };

/** Whether the Agent protocol version a connection settled on defines a host operation. */
export function protocolDefinesHostOperation(protocol: string, operation: HostOperationName): boolean {
  const since = HOST_OPERATION_VERSIONS[operation];
  return since === undefined || acceptsVersion(protocol, since);
}

/** Whether the Agent protocol version a connection settled on defines a caller kind. */
export function protocolDefinesCallerKind(protocol: string, kind: CallerKind): boolean {
  const since = CALLER_KIND_VERSIONS[kind];
  return since === undefined || acceptsVersion(protocol, since);
}

/** Enrollment refusals that arrived with a later Agent protocol version than 1.0, and that version. */
const ENROLLMENT_REFUSAL_VERSIONS: Readonly<Partial<Record<string, ApiVersion>>> = { too_many_pending: "1.2", key_revoked: "1.2" };

/** Whether the Agent protocol version a connection settled on lets an Agent request enrollment. */
export function protocolDefinesEnrollmentRequest(protocol: string): boolean {
  return acceptsVersion(protocol, "1.2");
}

/** Whether the Agent protocol version a connection settled on lets the Controller ask for a check. */
export function protocolDefinesCheck(protocol: string): boolean {
  return acceptsVersion(protocol, "1.4");
}

/** Whether the Agent protocol version a connection settled on lets the Agent work at its server without a person's pairing. */
export function protocolDefinesOwnSession(protocol: string): boolean {
  return acceptsVersion(protocol, "1.6");
}

/** Whether the Agent protocol version a connection settled on lets the Controller update the Agent. */
export function protocolDefinesAgentUpdate(protocol: string): boolean {
  return acceptsVersion(protocol, "1.7");
}

export interface Violation {
  readonly index: number;
  readonly rule: string;
  readonly detail: string;
}

export interface TranscriptOptions {
  /** The Agent protocol versions the Controller supports. */
  readonly controllerVersions: readonly string[];
  /** The transcript runs to the connection's end, so every obligation must have been met by its last frame. */
  readonly complete?: boolean;
}

/** The rules a transcript can break, by name. */
export const TRANSCRIPT_RULES = [
  "hello-first",
  "version-answer",
  "version-defines",
  "closed",
  "authenticate-first",
  "auth-answer",
  "report-first",
  "reconcile-after-report",
  "reconciled-ack",
  "acknowledgement",
  "assignment-ack",
  "package",
  "dispatch-ready",
  "dispatch-answer",
  "invocation-open",
  "host-sequence",
  "cancel-terminated",
  "check-answer",
  "agent-update",
  "withdrawal",
  "server-loss",
  "event-pairing",
  "pairing",
  "end-pairing",
  "revoked",
  "heartbeat",
] as const;
export type TranscriptRule = (typeof TRANSCRIPT_RULES)[number];

type Invocation = {
  agentId: Identifier;
  plugin: PluginVersion;
  environmentId: EnvironmentId;
  answered: "none" | "accepted" | "refused";
  /** Host requests by ID: requested, authorized for the Agent, performed by it, or resumed. */
  requests: Map<string, "requested" | "authorized" | "performed" | "resumed">;
  result: boolean;
  cancelled: boolean;
  terminated: boolean;
  /** A revision removed this plugin ID before a subsequent message. */
  withdrawn: boolean;
  /** A withdrawal left the Controller owing a `cancel` with reason `withdrawn`, until sent or superseded. */
  cancelOwed: boolean;
  /** The Agent was revoked while the invocation ran or awaited its answer. */
  revoked: boolean;
  /** The Agent's server was lost while the invocation ran. */
  serverLost: boolean;
  /** The Agent owes one `terminated` for this accepted invocation. */
  terminationOwed: boolean;
};

const key = (plugin: PluginVersion): string => `${plugin.pluginId}@${plugin.version}`;

/** Checks a transcript and returns every violation, in order. An empty list is a pass. */
export function checkTranscript(frames: readonly Frame[], options: TranscriptOptions): readonly Violation[] {
  const violations: Violation[] = [];
  const violate = (index: number, rule: TranscriptRule, detail: string): void => {
    violations.push({ index, rule, detail });
  };

  let phase: "start" | "versioned" | "welcomed" | "enrolling" | "authenticating" | "authenticated" | "reported" | "reconciling" | "reconciled" | "closed" = "start";
  let closedBy = "";
  let agentId: Identifier | undefined;
  let environmentId: EnvironmentId | undefined;
  // The latest assignment the Controller sent, and the latest one the Agent acknowledged with what it reported active.
  let revision = -1;
  let assignment: readonly AssignedPlugin[] = [];
  const sent = new Map<number, readonly AssignedPlugin[]>();
  let acknowledged = { revision: -1, assignment: [] as readonly AssignedPlugin[] };
  let active = new Set<string>();
  // What the Agent's report listed, which the Controller may acknowledge.
  let reported = { journal: new Set<string>(), terminated: new Set<string>(), deletions: new Set<string>() };
  let server: ServerObservation = { state: "unconfirmed" };
  let pendingEnd = new Set<string>();
  let revoked = false;
  const held = new Set<string>();
  const pairing = new Map<string, "requested">();
  const ending = new Set<string>();
  const packages = new Set<string>();
  const invocations = new Map<string, Invocation>();
  const checks = new Map<string, "requested" | "answered">();
  const tools = new Map<string, "requested" | "answered">();
  const threadOps = new Map<string, "requested" | "answered">();
  let updatable = false;
  const updates = new Map<string, "requested" | "over">();
  const heartbeats = { agent: 0, controller: 0 };
  let hello = "";
  let protocol = "";

  const ready = (): boolean => phase === "reconciled" && server.state === "confirmed" && server.environmentId === environmentId && !revoked;

  /**
   * Holds a dispatch or a check to the plugin's gate. The plugin's pinned version must be assigned in
   * the latest revision sent, assigned in the revision the Agent acknowledged, and reported active; the
   * frame carries that acknowledged revision. A revision that changes other plugins, or no plugin of
   * this Agent, leaves it dispatchable.
   */
  const gate = (index: number, message: Dispatch | ToolDispatch | Check): void => {
    const { type } = message;
    const current = assignment.find((plugin) => key(plugin) === key(message.plugin));
    const acked = acknowledged.assignment.some((plugin) => key(plugin) === key(message.plugin));
    if (revoked) violate(index, "revoked", `${type} after revoke`);
    else if (!ready()) violate(index, "dispatch-ready", `${type} to an Agent that is not ready`);
    else if (message.agentId !== agentId) violate(index, "dispatch-ready", `${type} names ${message.agentId}, not the authenticated ${agentId ?? "Agent"}`);
    else if (message.environmentId !== environmentId) violate(index, "dispatch-ready", `${type} for ${message.environmentId}, not the approved server`);
    else if (message.revision !== acknowledged.revision) violate(index, "dispatch-ready", `${type} at revision ${message.revision}; the Agent acknowledged ${acknowledged.revision}`);
    else if (current === undefined || !acked) violate(index, "dispatch-ready", `${type} of ${key(message.plugin)}, which is not assigned in both the latest and the acknowledged revision`);
    else if (!current.reachConfirmed) violate(index, "dispatch-ready", `${type} of ${key(message.plugin)} while its reach is unconfirmed`);
    else if (!active.has(key(message.plugin))) violate(index, "dispatch-ready", `${type} of ${key(message.plugin)} before the Agent reported it active`);
  };

  frames.forEach((frame, index) => {
    const { message } = frame;
    if (phase === "closed") {
      violate(index, "closed", `${frame.from} sent ${message.type} after ${closedBy} closed the connection`);
      return;
    }
    if (message.type === "protocol_error") {
      phase = "closed";
      closedBy = message.type;
      return;
    }
    if (message.type === "heartbeat") {
      if (phase !== "authenticated" && phase !== "reported" && phase !== "reconciling" && phase !== "reconciled") violate(index, "heartbeat", "heartbeat before authentication");
      if (message.seq !== heartbeats[frame.from] + 1) violate(index, "heartbeat", `${frame.from} heartbeat ${message.seq} after ${heartbeats[frame.from]}`);
      heartbeats[frame.from] = message.seq;
      if (frame.from === "agent" && frame.message.type === "heartbeat") {
        const next = frame.message.server;
        const confirmed = (observation: ServerObservation): boolean => observation.state === "confirmed" && observation.environmentId === environmentId;
        // Losing the server obliges the Agent to report the termination of every worker running then,
        // and supersedes any withdrawal cancel obligation the Controller had not yet sent.
        if (confirmed(server) && !confirmed(next)) {
          for (const invocation of invocations.values()) {
            if (invocation.answered === "accepted" && !invocation.result && !invocation.terminated) {
              invocation.serverLost = true;
              invocation.cancelOwed = false;
              invocation.terminationOwed = true;
            }
          }
        }
        server = next;
      }
      return;
    }

    if (phase === "start") {
      if (frame.from !== "agent" || message.type !== "hello") violate(index, "hello-first", `the first message is ${frame.from} ${message.type}`);
      else phase = "versioned";
      if (message.type === "hello") hello = message.protocol;
      return;
    }
    if (phase === "versioned") {
      const agreed = negotiateVersion(options.controllerVersions, hello);
      if (frame.from !== "controller" || (message.type !== "welcome" && message.type !== "version_mismatch")) {
        violate(index, "version-answer", `${frame.from} ${message.type} before the Controller answered hello`);
      } else if (message.type === "welcome") {
        if (agreed === undefined) violate(index, "version-answer", `welcome for ${hello}, which shares no version with ${options.controllerVersions.join(", ")}`);
        else if (message.protocol !== agreed) violate(index, "version-answer", `welcome names ${message.protocol}; the versions both sides speak settle on ${agreed}`);
        protocol = message.protocol;
        phase = "welcomed";
      } else {
        if (agreed !== undefined) violate(index, "version-answer", `version_mismatch although both sides speak ${agreed}`);
        if (message.received !== hello) violate(index, "version-answer", `version_mismatch names ${message.received}, not ${hello}`);
        phase = "closed";
        closedBy = "version_mismatch";
      }
      return;
    }
    if (phase === "welcomed") {
      if (frame.from === "agent" && message.type === "enroll") {
        phase = "enrolling";
        if (!protocolDefinesEnrollmentRequest(protocol)) violate(index, "version-defines", `enrollment request, which protocol ${protocol} does not define`);
      }
      else if (frame.from === "agent" && message.type === "authenticate") {
        phase = "authenticating";
        agentId = message.agentId;
      }
      else violate(index, "authenticate-first", `${frame.from} ${message.type} before enroll or authenticate`);
      return;
    }
    if (phase === "enrolling" || phase === "authenticating") {
      const answers = phase === "enrolling" ? ["enrolled", "enrollment_refused"] : ["authenticated", "authentication_failed"];
      if (frame.from !== "controller" || !answers.includes(message.type)) {
        violate(index, "auth-answer", `${frame.from} ${message.type} before ${answers.join(" or ")}`);
        return;
      }
      if (message.type === "enrollment_refused") {
        const since = ENROLLMENT_REFUSAL_VERSIONS[message.reason];
        if (since !== undefined && !acceptsVersion(protocol, since)) violate(index, "version-defines", `enrollment refusal ${message.reason}, which protocol ${protocol} does not define`);
      }
      if (message.type === "authenticated") phase = "authenticated";
      else {
        phase = "closed";
        closedBy = message.type;
      }
      return;
    }
    if (phase === "authenticated") {
      if (frame.from === "agent" && message.type === "report") {
        phase = "reported";
        server = message.server;
        updatable = message.updateSupport === "devcontainer-feature";
        reported = {
          journal: new Set(message.journal.map((report) => report.entryId)),
          terminated: new Set(message.terminated.map((report) => report.invocationId)),
          deletions: new Set(message.deletions.map((ack) => ack.pairingId)),
        };
      } else violate(index, frame.from === "agent" ? "report-first" : "reconcile-after-report", `${frame.from} ${message.type} before the Agent's report`);
      return;
    }
    if (phase === "reported") {
      if (frame.from === "controller" && message.type === "reconcile") {
        phase = "reconciling";
        if (message.agentId !== agentId) violate(index, "reconcile-after-report", `reconcile names ${message.agentId}, not the authenticated ${agentId ?? "Agent"}`);
        // Each acknowledgement must name something the Agent reported: the Agent deletes what is acknowledged.
        for (const [kind, ids] of [["journal", message.acknowledged.journal], ["terminated", message.acknowledged.terminated], ["deletions", message.acknowledged.deletions]] as const) {
          for (const id of ids) if (!reported[kind].has(id)) violate(index, "acknowledgement", `reconcile acknowledges ${kind} ${id}, which the report did not list`);
        }
        revision = message.revision;
        environmentId = message.environmentId;
        assignment = message.assignment;
        sent.set(message.revision, message.assignment);
        pendingEnd = new Set(message.endPairings);
        for (const grant of message.pairings) held.add(grant.pairingId);
        for (const pairingId of message.endPairings) held.add(pairingId);
      } else violate(index, frame.from === "controller" ? "reconcile-after-report" : "reconciled-ack", `${frame.from} ${message.type} before reconcile`);
      return;
    }
    if (phase === "reconciling" && frame.from === "agent" && message.type !== "reconciled" && message.type !== "package_request") {
      violate(index, "reconciled-ack", `agent ${message.type} before reconciled`);
      return;
    }
    if (phase === "reconciling" && frame.from === "controller" && message.type !== "package_chunk") {
      violate(index, "reconciled-ack", `controller ${message.type} before reconciled`);
      return;
    }

    switch (message.type) {
      case "reconciled": {
        if (phase !== "reconciling") violate(index, "reconciled-ack", "reconciled without reconcile");
        if (message.revision !== revision) violate(index, "reconciled-ack", `reconciled ${message.revision} for reconcile ${revision}`);
        for (const ack of message.deletions) {
          if (!completeDeletion(ack)) violate(index, "end-pairing", `${ack.pairingId}: deletion steps out of order or incomplete`);
          pendingEnd.delete(ack.pairingId);
          held.delete(ack.pairingId);
        }
        if (pendingEnd.size > 0) violate(index, "reconciled-ack", `reconciled without ending ${[...pendingEnd].join(", ")}`);
        active = new Set(message.active.map(key));
        acknowledged = { revision: message.revision, assignment: sent.get(message.revision) ?? [] };
        server = message.server;
        phase = "reconciled";
        return;
      }
      case "assignment":
        if (revoked) violate(index, "revoked", "assignment after revoke");
        revision = message.revision;
        assignment = message.assignment;
        sent.set(message.revision, message.assignment);
        // A revision that removes a plugin ID marks invocations of it withdrawn. An accepted or
        // pending-answer invocation not already finished, cancelled, revoked or interrupted by server
        // loss owes a `cancel` with reason `withdrawn`; a refusal, revocation or server loss clears
        // that obligation. A new pinned version keeps the plugin assigned, so work already started
        // finishes on the version it started with.
        for (const invocation of invocations.values()) {
          if (message.assignment.some((plugin) => plugin.pluginId === invocation.plugin.pluginId)) continue;
          const stillOpen = !invocation.result && !invocation.terminated && !invocation.cancelled && !invocation.revoked && !invocation.serverLost;
          const outstanding = invocation.answered === "none" || invocation.answered === "accepted";
          if (outstanding) {
            invocation.withdrawn = true;
            if (stillOpen) invocation.cancelOwed = true;
          }
        }
        return;
      case "assignment_ack":
        if (message.revision !== revision) violate(index, "assignment-ack", `assignment_ack ${message.revision} for assignment ${revision}`);
        active = new Set(message.active.map(key));
        acknowledged = { revision: message.revision, assignment: sent.get(message.revision) ?? [] };
        return;
      case "package_request":
        if (!assignment.some((plugin) => plugin.packages.some((ref) => ref.integrity === message.integrity))) violate(index, "package", "package_request for a tarball outside the assignment");
        packages.add(message.integrity);
        return;
      case "package_chunk":
        if (!packages.has(message.integrity)) violate(index, "package", "package_chunk without a request");
        if (message.last) packages.delete(message.integrity);
        return;
      case "tool_call":
        if (!protocolDefinesOwnSession(protocol)) violate(index, "version-defines", "tool_call before protocol 1.6");
        if (!ready() || message.thread.environmentId !== environmentId || !active.has(key(message.plugin))) violate(index, "dispatch-ready", "tool_call outside the confirmed server or active assignment");
        if (tools.has(message.requestId)) violate(index, "host-sequence", "duplicate tool request");
        tools.set(message.requestId, "requested");
        return;
      case "tool_cancel":
        if (!tools.has(message.requestId)) violate(index, "host-sequence", "tool_cancel without a tool request");
        return;
      case "tool_result":
        if (tools.get(message.requestId) !== "requested") violate(index, "host-sequence", "tool_result without an open tool request");
        tools.set(message.requestId, "answered");
        return;
      case "dispatch": {
        if ("tool" in message && (!protocolDefinesOwnSession(protocol) || message.thread.environmentId !== environmentId)) violate(index, "dispatch-ready", "tool dispatch outside the confirmed server");
        const { caller } = message;
        const isDefined = protocol === undefined || ("kind" in caller ? !acceptsVersion(protocol, "1.6") && protocolDefinesCallerKind(protocol, caller.kind) : acceptsVersion(protocol, "1.6"));
        if (!isDefined) violate(index, "version-defines", `Agent protocol ${protocol} does not define the caller ${JSON.stringify(caller)}`);
        if ("owner" in caller && caller.owner === "thread" && message.thread === undefined) violate(index, "dispatch-ready", "a call that a thread owns names no thread");
        gate(index, message);
        invocations.set(message.invocationId, { agentId: message.agentId, plugin: message.plugin, environmentId: message.environmentId, answered: "none", requests: new Map(), result: false, cancelled: false, terminated: false, withdrawn: false, cancelOwed: false, revoked: false, serverLost: false, terminationOwed: false });
        return;
      }
      case "dispatch_accepted":
      case "dispatch_refused": {
        const invocation = invocations.get(message.invocationId);
        if (invocation === undefined || invocation.answered !== "none") {
          violate(index, "dispatch-answer", `${message.type} for ${message.invocationId}, which awaits no answer`);
          return;
        }
        const due =
          invocation.agentId !== agentId
            ? "wrong_agent"
            : invocation.environmentId !== environmentId
              ? "wrong_server"
              : !active.has(key(invocation.plugin))
                ? "not_assigned"
                : server.state !== "confirmed" || server.environmentId !== invocation.environmentId
                  ? "server_not_confirmed"
                  : undefined;
        if (message.type === "dispatch_accepted" && due !== undefined) violate(index, "dispatch-answer", `accepted a dispatch it had to refuse as ${due}`);
        if (message.type === "dispatch_refused" && message.reason !== due) violate(index, "dispatch-answer", `refused as ${message.reason}, expected ${due ?? "acceptance"}`);
        invocation.answered = message.type === "dispatch_accepted" ? "accepted" : "refused";
        if (invocation.answered === "accepted") {
          if ((invocation.cancelled || invocation.revoked) && !invocation.terminated) invocation.terminationOwed = true;
        } else {
          invocation.cancelOwed = false;
          invocation.terminationOwed = false;
        }
        return;
      }
      case "host_request":
      case "host_outcome":
      case "result":
      case "terminated":
      case "host_perform":
      case "resume":
      case "cancel": {
        const invocation = invocations.get(message.invocationId);
        if (invocation === undefined) {
          violate(index, "invocation-open", `${message.type} for unknown invocation ${message.invocationId}`);
          return;
        }
        if (message.type === "host_request" && !protocolDefinesHostOperation(protocol, message.operation)) {
          violate(index, "version-defines", `host_request for ${message.operation}, which protocol ${protocol} does not define`);
        }
        invocationStep(index, invocation, message, revoked, violate);
        return;
      }
      case "check":
        if (!protocolDefinesCheck(protocol)) violate(index, "version-defines", `check, which protocol ${protocol} does not define`);
        if (checks.has(message.invocationId) || invocations.has(message.invocationId)) violate(index, "check-answer", `check ${message.invocationId} repeats an ID`);
        gate(index, message);
        checks.set(message.invocationId, "requested");
        return;
      case "agent_update":
        if (!protocolDefinesAgentUpdate(protocol)) violate(index, "version-defines", `agent_update, which protocol ${protocol} does not define`);
        else if (revoked) violate(index, "revoked", "agent_update after revoke");
        else if (!updatable) violate(index, "agent-update", "agent_update to an Agent that did not report that it can be updated");
        if (!updates.has(message.attemptId)) updates.set(message.attemptId, "requested");
        return;
      case "agent_update_cancel":
        if (!updates.has(message.attemptId)) violate(index, "agent-update", `agent_update_cancel for ${message.attemptId}, which was not requested`);
        return;
      case "agent_update_status": {
        // The new release says on its own connection that it stays. Every other phase answers a request on this one.
        const attempt = updates.get(message.attemptId);
        if (message.phase === "succeeded") {
          if (!protocolDefinesAgentUpdate(protocol)) violate(index, "version-defines", `agent_update_status, which protocol ${protocol} does not define`);
          else if (attempt !== undefined) violate(index, "agent-update", `${message.attemptId} succeeded on the connection that requested it`);
          return;
        }
        const isOver = message.phase === "deferred" || message.phase === "cancelled" || message.phase === "failed";
        if (attempt === undefined) violate(index, "agent-update", `agent_update_status for ${message.attemptId}, which was not requested`);
        else if (attempt === "over" && !isOver) violate(index, "agent-update", `${message.attemptId} is ${message.phase} after it ended`);
        else if (attempt === "requested" && message.phase !== "failed") {
          // An Agent works on one attempt at a time, in the order they were requested, and refuses another as failed.
          const [active] = [...updates].find(([, state]) => state === "requested") ?? [];
          if (active !== message.attemptId) violate(index, "agent-update", `${message.attemptId} is ${message.phase} while ${active} goes on`);
        }
        if (attempt !== undefined && isOver) updates.set(message.attemptId, "over");
        return;
      }
      case "check_result":
        if (checks.get(message.invocationId) !== "requested") violate(index, "check-answer", `check_result for ${message.invocationId}, which awaits no answer`);
        checks.set(message.invocationId, "answered");
        return;
      case "event":
        if (message.pairingId === undefined) {
          if (!protocolDefinesOwnSession(protocol) || !ready() || !server.ownSession || message.event.environmentId !== environmentId) violate(index, "event-pairing", "event without a confirmed Agent session");
        } else if (!held.has(message.pairingId)) violate(index, "event-pairing", `event through ${message.pairingId}, which the Agent does not hold`);
        else if (message.event.environmentId !== environmentId) violate(index, "event-pairing", "event from another server");
        return;
      case "thread_perform":
        if (revoked) violate(index, "revoked", "thread_perform after revoke");
        else if (message.pairingId === undefined ? !protocol || !protocolDefinesOwnSession(protocol) : !held.has(message.pairingId)) violate(index, "host-sequence", message.pairingId === undefined ? `thread_perform without a pairing on protocol ${protocol}` : `thread_perform through ${message.pairingId}, which the Agent does not hold`);
        else if (threadOps.has(message.requestId)) violate(index, "host-sequence", `thread_perform ${message.requestId} repeated`);
        threadOps.set(message.requestId, "requested");
        return;
      case "thread_outcome":
        if (threadOps.get(message.requestId) !== "requested") violate(index, "host-sequence", `thread_outcome for ${message.requestId}, which the Controller did not request`);
        else threadOps.set(message.requestId, "answered");
        return;
      case "pair":
        if (revoked) violate(index, "revoked", "pair after revoke");
        pairing.set(message.pairingId, "requested");
        return;
      case "paired":
        if (pairing.get(message.pairingId) !== "requested") violate(index, "pairing", `paired ${message.pairingId} without pair`);
        else if (message.environmentId !== environmentId) violate(index, "pairing", `paired ${message.pairingId} with ${message.environmentId}; the Agent had to fail it as identity_mismatch`);
        pairing.delete(message.pairingId);
        held.add(message.pairingId);
        return;
      case "pairing_failed":
        if (pairing.get(message.pairingId) !== "requested") violate(index, "pairing", `pairing_failed ${message.pairingId} without pair`);
        if (message.reason === "identity_mismatch" && (message.deletion === undefined || !completeDeletion(message.deletion))) {
          violate(index, "pairing", `identity_mismatch for ${message.pairingId} without deleting the new session`);
        }
        pairing.delete(message.pairingId);
        return;
      case "end_pairing":
        if (!held.has(message.pairingId)) violate(index, "end-pairing", `end_pairing ${message.pairingId}, which the Agent does not hold`);
        ending.add(message.pairingId);
        return;
      case "pairing_ended":
        if (!ending.has(message.deletion.pairingId) && !revoked) violate(index, "end-pairing", `pairing_ended ${message.deletion.pairingId} without end_pairing or revoke`);
        if (!completeDeletion(message.deletion)) violate(index, "end-pairing", `${message.deletion.pairingId}: deletion steps out of order or incomplete`);
        ending.delete(message.deletion.pairingId);
        held.delete(message.deletion.pairingId);
        return;
      case "session_rejected":
        if (!held.has(message.pairingId)) violate(index, "pairing", `session_rejected for ${message.pairingId}, which the Agent does not hold`);
        return;
      case "revoke":
        revoked = true;
        // Every worker still running must stop: the Agent owes a `terminated` for each, and revocation
        // discharges any outstanding withdrawal cancel obligation. A dispatch still awaiting its answer
        // is settled by that answer, which can cross the revocation: an acceptance started a worker
        // that owes a `terminated`, and a refusal started none.
        for (const invocation of invocations.values()) {
          invocation.cancelOwed = false;
          if (invocation.answered === "none" || (invocation.answered === "accepted" && !invocation.result && !invocation.terminated)) {
            invocation.revoked = true;
            if (invocation.answered === "accepted") invocation.terminationOwed = true;
          }
        }
        return;
      default:
        violate(index, "closed", `${frame.from} ${message.type} after authentication`);
    }
  });
  // The callback above assigns `phase`, which control flow analysis cannot see.
  const finalPhase = phase as string;
  if (options.complete === true && finalPhase !== "closed") {
    const end = frames.length;
    for (const [invocationId, invocation] of invocations) {
      if (invocation.answered === "none") violate(end, "dispatch-answer", `${invocationId} was never answered`);
      // A result that crossed the cancel does not stop the worker; only `terminated` does.
      if (invocation.cancelOwed && invocation.answered === "accepted") violate(end, "withdrawal", `${invocationId} kept running after a revision withdrew its plugin`);
      if (invocation.terminationOwed && invocation.answered === "accepted") {
        if (invocation.cancelled) violate(end, "cancel-terminated", `${invocationId} was cancelled and never terminated`);
        else if (invocation.revoked) violate(end, "revoked", `${invocationId} kept running after the Agent was revoked`);
        else if (invocation.serverLost) violate(end, "server-loss", `${invocationId} was running when the server was lost and was never reported terminated`);
      }
    }
    for (const [id, state] of tools) if (state === "requested" && !revoked) violate(end, "host-sequence", `tool request ${id} was never answered`);
    // A revoked Agent stops a check's worker with every other and owes nothing for it.
    for (const [invocationId, state] of checks) if (state === "requested" && !revoked) violate(end, "check-answer", `check ${invocationId} was never answered`);
    if (revoked && held.size > 0) violate(end, "revoked", `revoked with ${[...held].join(", ")} still held`);
    for (const pairingId of ending) violate(end, "end-pairing", `${pairingId} was never ended`);
  }
  return violations;
}

/**
 * One message of an invocation. The Agent terminates a worker when the Controller cancels it,
 * when the Agent is revoked, and on its own when its server is lost, and each of these leaves a
 * `terminated` owed; `terminated` without one of them is a violation. Once an invocation has a
 * result, has terminated, or was interrupted by a cancel, a revocation, a withdrawal or a lost
 * server, the Controller authorizes and resumes nothing more for it, even after the server returns.
 * A host operation it authorized before the interruption may still report its outcome.
 */
function invocationStep(
  index: number,
  invocation: Invocation,
  message: Extract<AgentMessage | ControllerMessage, { readonly invocationId: string }>,
  connectionRevoked: boolean,
  violate: (index: number, rule: TranscriptRule, detail: string) => void,
): void {
  const ended = invocation.result || invocation.terminated;
  switch (message.type) {
    case "host_request":
      if (invocation.answered !== "accepted" || ended) violate(index, "invocation-open", `host_request for ${message.invocationId}, which is not running`);
      else if (invocation.requests.has(message.requestId)) violate(index, "host-sequence", `host_request ${message.requestId} repeated`);
      invocation.requests.set(message.requestId, "requested");
      return;
    case "host_perform":
      if (ended) violate(index, "invocation-open", `host_perform for ${message.invocationId}, which has ended`);
      if (invocation.cancelled) violate(index, "cancel-terminated", `host_perform after cancel of ${message.invocationId}`);
      if (invocation.serverLost) violate(index, "server-loss", `host_perform for ${message.invocationId} after its server was lost`);
      if (invocation.revoked || connectionRevoked) violate(index, "revoked", `host_perform for ${message.invocationId} after the Agent was revoked`);
      if (invocation.withdrawn) violate(index, "withdrawal", `host_perform for ${message.invocationId} after a revision withdrew its plugin`);
      if (invocation.requests.get(message.requestId) !== "requested") violate(index, "host-sequence", `host_perform for ${message.requestId}, which is not an open request`);
      invocation.requests.set(message.requestId, "authorized");
      return;
    case "host_outcome":
      if (invocation.requests.get(message.requestId) !== "authorized") violate(index, "host-sequence", `host_outcome for ${message.requestId}, which the Controller did not authorize`);
      invocation.requests.set(message.requestId, "performed");
      return;
    case "resume": {
      const state = invocation.requests.get(message.requestId);
      if (ended) violate(index, "invocation-open", `resume for ${message.invocationId}, which has ended`);
      if (invocation.cancelled) violate(index, "cancel-terminated", `resume after cancel of ${message.invocationId}`);
      if (invocation.serverLost) violate(index, "server-loss", `resume of ${message.invocationId} after its server was lost, even if it returned`);
      if (invocation.revoked || connectionRevoked) violate(index, "revoked", `resume of ${message.invocationId} after the Agent was revoked`);
      if (invocation.withdrawn) violate(index, "withdrawal", `resume of ${message.invocationId} after a revision withdrew its plugin`);
      if (state !== "requested" && state !== "performed") violate(index, "host-sequence", `resume for ${message.requestId}, which is ${state ?? "unknown"}`);
      invocation.requests.set(message.requestId, "resumed");
      return;
    }
    case "result":
      // A result may cross a cancel; the Controller discards it, and the Agent still owes `terminated`.
      if (invocation.answered !== "accepted" || ended) violate(index, "invocation-open", `result for ${message.invocationId}, which is not running`);
      invocation.result = true;
      return;
    case "cancel": {
      // At most one `cancel` per invocation, and never after `revoke`. A single `cancel` may cross
      // `result`, `dispatch_refused`, or a server-loss `terminated` in flight. When `assignment`
      // withdrew the plugin before `cancel`, the reason must be `withdrawn`; otherwise it must not be.
      if (connectionRevoked || invocation.revoked) {
        violate(index, "revoked", `cancel for ${message.invocationId} after revoke`);
        return;
      }
      if (invocation.cancelled) {
        violate(index, "cancel-terminated", `cancel for ${message.invocationId} sent more than once`);
        return;
      }
      if (invocation.terminated && !invocation.serverLost) {
        violate(index, "invocation-open", `cancel for ${message.invocationId}, which already terminated`);
        return;
      }
      if ((message.reason === "withdrawn") !== invocation.withdrawn) {
        violate(index, "withdrawal", invocation.withdrawn ? `cancel of ${message.invocationId} as ${message.reason}; a revision withdrew its plugin` : `cancel of ${message.invocationId} as withdrawn; no revision removed its plugin`);
      }
      invocation.cancelled = true;
      invocation.cancelOwed = false;
      if (invocation.answered === "accepted" && !invocation.terminated) {
        invocation.terminationOwed = true;
      }
      return;
    }
    case "terminated":
      if (invocation.answered !== "accepted") violate(index, "cancel-terminated", `terminated ${message.invocationId} without dispatch_accepted`);
      else if (!invocation.cancelled && !invocation.revoked && !invocation.serverLost) violate(index, "cancel-terminated", `terminated ${message.invocationId} without cancel, revocation or a lost server`);
      if (invocation.terminated) violate(index, "cancel-terminated", `terminated ${message.invocationId} twice`);
      // A result already recorded means the worker had ended when the cancel reached it.
      if (invocation.cancelled && invocation.result && message.progress !== "ended") violate(index, "cancel-terminated", `terminated ${message.invocationId} as ${message.progress} after its result; the progress is ended`);
      invocation.terminated = true;
      invocation.terminationOwed = false;
      return;
    default:
      violate(index, "invocation-open", `${message.type} is not an invocation message`);
  }
}
