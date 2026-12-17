// The order of messages on an Agent connection, as a checker over a recorded transcript. Every
// message must also be valid against the Agent protocol schema; this checks what the schema
// cannot: which message may follow which, and what each side owes the other. A conformance
// transcript passes with no violations, and an implementation records its own connections and
// checks them the same way.
import { acceptsVersion } from "./versions.ts";
import { completeDeletion } from "./sessions.ts";
import type { AgentMessage, AssignedPlugin, ControllerMessage, Identifier, PluginVersion, ServerObservation } from "./schema.generated.ts";

export type Frame = { readonly from: "agent"; readonly message: AgentMessage } | { readonly from: "controller"; readonly message: ControllerMessage };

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
  "closed",
  "authenticate-first",
  "auth-answer",
  "report-first",
  "reconcile-after-report",
  "reconciled-ack",
  "assignment-ack",
  "package",
  "dispatch-ready",
  "dispatch-answer",
  "invocation-open",
  "host-sequence",
  "cancel-terminated",
  "event-pairing",
  "pairing",
  "end-pairing",
  "revoked",
  "heartbeat",
] as const;
export type TranscriptRule = (typeof TRANSCRIPT_RULES)[number];

type Invocation = {
  plugin: PluginVersion;
  environmentId: Identifier;
  answered: "none" | "accepted" | "refused";
  /** Host requests by ID: requested, authorized for the Agent, performed by it, or resumed. */
  requests: Map<string, "requested" | "authorized" | "performed" | "resumed">;
  result: boolean;
  cancelled: boolean;
  terminated: boolean;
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
  let environmentId: Identifier | undefined;
  let revision = -1;
  let assignment: readonly AssignedPlugin[] = [];
  let active = new Set<string>();
  let server: ServerObservation = { state: "unconfirmed" };
  let pendingEnd = new Set<string>();
  let revoked = false;
  const held = new Set<string>();
  const pairing = new Map<string, "requested">();
  const ending = new Set<string>();
  const packages = new Set<string>();
  const invocations = new Map<string, Invocation>();
  const heartbeats = { agent: 0, controller: 0 };
  let hello = "";

  const ready = (): boolean => phase === "reconciled" && server.state === "confirmed" && server.environmentId === environmentId && !revoked;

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
      if (frame.from === "agent" && message.server !== undefined) server = message.server;
      return;
    }

    if (phase === "start") {
      if (frame.from !== "agent" || message.type !== "hello") violate(index, "hello-first", `the first message is ${frame.from} ${message.type}`);
      else phase = "versioned";
      if (message.type === "hello") hello = message.protocol;
      return;
    }
    if (phase === "versioned") {
      const supported = options.controllerVersions.some((version) => acceptsVersion(version, hello));
      if (frame.from !== "controller" || (message.type !== "welcome" && message.type !== "version_mismatch")) {
        violate(index, "version-answer", `${frame.from} ${message.type} before the Controller answered hello`);
      } else if (message.type === "welcome") {
        if (!supported) violate(index, "version-answer", `welcome for unsupported version ${hello}`);
        phase = "welcomed";
      } else {
        if (supported) violate(index, "version-answer", `version_mismatch for supported version ${hello}`);
        if (message.received !== hello) violate(index, "version-answer", `version_mismatch names ${message.received}, not ${hello}`);
        phase = "closed";
        closedBy = "version_mismatch";
      }
      return;
    }
    if (phase === "welcomed") {
      if (frame.from === "agent" && message.type === "enroll") phase = "enrolling";
      else if (frame.from === "agent" && message.type === "authenticate") phase = "authenticating";
      else violate(index, "authenticate-first", `${frame.from} ${message.type} before enroll or authenticate`);
      return;
    }
    if (phase === "enrolling" || phase === "authenticating") {
      const answers = phase === "enrolling" ? ["enrolled", "enrollment_refused"] : ["authenticated", "authentication_failed"];
      if (frame.from !== "controller" || !answers.includes(message.type)) {
        violate(index, "auth-answer", `${frame.from} ${message.type} before ${answers.join(" or ")}`);
        return;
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
      } else violate(index, frame.from === "agent" ? "report-first" : "reconcile-after-report", `${frame.from} ${message.type} before the Agent's report`);
      return;
    }
    if (phase === "reported") {
      if (frame.from === "controller" && message.type === "reconcile") {
        phase = "reconciling";
        revision = message.revision;
        environmentId = message.environmentId;
        assignment = message.assignment;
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
        server = message.server;
        phase = "reconciled";
        return;
      }
      case "assignment":
        if (revoked) violate(index, "revoked", "assignment after revoke");
        revision = message.revision;
        assignment = message.assignment;
        return;
      case "assignment_ack":
        if (message.revision !== revision) violate(index, "assignment-ack", `assignment_ack ${message.revision} for assignment ${revision}`);
        active = new Set(message.active.map(key));
        return;
      case "package_request":
        if (!assignment.some((plugin) => plugin.packages.some((ref) => ref.integrity === message.integrity))) violate(index, "package", "package_request for a tarball outside the assignment");
        packages.add(message.integrity);
        return;
      case "package_chunk":
        if (!packages.has(message.integrity)) violate(index, "package", "package_chunk without a request");
        if (message.last) packages.delete(message.integrity);
        return;
      case "dispatch": {
        const assigned = assignment.find((plugin) => key(plugin) === key(message.plugin));
        if (revoked) violate(index, "revoked", "dispatch after revoke");
        else if (!ready()) violate(index, "dispatch-ready", "dispatch to an Agent that is not ready");
        else if (message.environmentId !== environmentId) violate(index, "dispatch-ready", `dispatch for ${message.environmentId}, not the approved server`);
        else if (assigned === undefined || message.revision !== revision) violate(index, "dispatch-ready", `dispatch of ${key(message.plugin)} outside the current revision`);
        else if (!assigned.reachConfirmed) violate(index, "dispatch-ready", `dispatch of ${key(message.plugin)} while its reach is unconfirmed`);
        else if (!active.has(key(message.plugin))) violate(index, "dispatch-ready", `dispatch of ${key(message.plugin)} before the Agent reported it active`);
        invocations.set(message.invocationId, { plugin: message.plugin, environmentId: message.environmentId, answered: "none", requests: new Map(), result: false, cancelled: false, terminated: false });
        return;
      }
      case "dispatch_accepted":
      case "dispatch_refused": {
        const invocation = invocations.get(message.invocationId);
        if (invocation === undefined || invocation.answered !== "none") {
          violate(index, "dispatch-answer", `${message.type} for ${message.invocationId}, which awaits no answer`);
          return;
        }
        const due = invocation.environmentId !== environmentId ? "wrong_server" : !active.has(key(invocation.plugin)) ? "not_assigned" : server.state !== "confirmed" ? "server_not_confirmed" : undefined;
        if (message.type === "dispatch_accepted" && due !== undefined) violate(index, "dispatch-answer", `accepted a dispatch it had to refuse as ${due}`);
        if (message.type === "dispatch_refused" && message.reason !== due) violate(index, "dispatch-answer", `refused as ${message.reason}, expected ${due ?? "acceptance"}`);
        invocation.answered = message.type === "dispatch_accepted" ? "accepted" : "refused";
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
        invocationStep(index, invocation, message, server.state === "confirmed", violate);
        return;
      }
      case "event":
        if (!held.has(message.pairingId)) violate(index, "event-pairing", `event through ${message.pairingId}, which the Agent does not hold`);
        else if (message.event.environmentId !== environmentId) violate(index, "event-pairing", "event from another server");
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
      if (invocation.cancelled && !invocation.terminated && !invocation.result) violate(end, "cancel-terminated", `${invocationId} was cancelled and never terminated`);
    }
    if (revoked && held.size > 0) violate(end, "revoked", `revoked with ${[...held].join(", ")} still held`);
    for (const pairingId of ending) violate(end, "end-pairing", `${pairingId} was never ended`);
  }
  return violations;
}

/**
 * One message of an invocation. The Agent terminates a worker when the Controller cancels it,
 * and on its own when its server is lost, so `terminated` without a cancel is allowed only
 * while the Agent's server is not confirmed.
 */
function invocationStep(
  index: number,
  invocation: Invocation,
  message: Extract<AgentMessage | ControllerMessage, { readonly invocationId: string }>,
  serverConfirmed: boolean,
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
      if (invocation.cancelled) violate(index, "cancel-terminated", `host_perform after cancel of ${message.invocationId}`);
      if (invocation.requests.get(message.requestId) !== "requested") violate(index, "host-sequence", `host_perform for ${message.requestId}, which is not an open request`);
      invocation.requests.set(message.requestId, "authorized");
      return;
    case "host_outcome":
      if (invocation.requests.get(message.requestId) !== "authorized") violate(index, "host-sequence", `host_outcome for ${message.requestId}, which the Controller did not authorize`);
      invocation.requests.set(message.requestId, "performed");
      return;
    case "resume": {
      const state = invocation.requests.get(message.requestId);
      if (invocation.cancelled) violate(index, "cancel-terminated", `resume after cancel of ${message.invocationId}`);
      if (state !== "requested" && state !== "performed") violate(index, "host-sequence", `resume for ${message.requestId}, which is ${state ?? "unknown"}`);
      invocation.requests.set(message.requestId, "resumed");
      return;
    }
    case "result":
      if (invocation.answered !== "accepted" || ended) violate(index, "invocation-open", `result for ${message.invocationId}, which is not running`);
      invocation.result = true;
      return;
    case "cancel":
      if (invocation.answered === "refused" || ended) violate(index, "invocation-open", `cancel for ${message.invocationId}, which is not running`);
      invocation.cancelled = true;
      return;
    case "terminated":
      if (!invocation.cancelled && serverConfirmed) violate(index, "cancel-terminated", `terminated ${message.invocationId} without cancel while its server is confirmed`);
      if (invocation.terminated) violate(index, "cancel-terminated", `terminated ${message.invocationId} twice`);
      invocation.terminated = true;
      return;
    default:
      violate(index, "invocation-open", `${message.type} is not an invocation message`);
  }
}
