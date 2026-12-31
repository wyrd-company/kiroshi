// A fake Kiroshi Controller for the client's tests. It decides every request with the contract's
// reference rules over the conformance fixtures' synthetic world, answers over real HTTP and
// WebSocket connections, and validates every value it receives or sends against the published
// JSON Schemas, so a test fails when the client or the fake leaves the contract.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { Ajv2020 } from "ajv/dist/2020.js";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

import {
  acceptsVersion,
  API_VERSION,
  API_VERSION_HEADER,
  applyChange,
  assignmentIn,
  authorizeRead,
  availability,
  callerKey,
  cancelCall,
  decideCall,
  decideSubscription,
  deliverAvailability,
  deliverThreadEvent,
  emptyLedger,
  endSubscriptions,
  finishCall,
  markSessionRevoked,
  mayReadJob,
  admitCall,
  deliverPluginsEvent,
  openAvailability,
  policyList,
  releaseOutcome,
  visibleAgents,
  visibleAssignment,
  visibleOperations,
  visibleSessions,
} from "@wyrd-company/kiroshi-service-contract";
import type {
  AgentRecord,
  ApiError,
  AvailabilitySubscription,
  BackendOutcome,
  PersonCallerModel,
  CallLedger,
  ClientMessage,
  ConfigurationEvent,
  ControllerModel,
  OperationDescriptor,
  ReadResource,
  ServerMessage,
  SessionMark,
  SourceLoss,
  ThreadEvent,
  ThreadSubscription,
  PluginsEvent,
  PluginsSubscription,
} from "@wyrd-company/kiroshi-service-contract";
import { ana, ben, bound, pairings, settle, threadSession } from "@wyrd-company/kiroshi-service-contract/conformance";

const schema = (name: string): { readonly $id: string } => JSON.parse(readFileSync(new URL(`../../../../docs/specifications/${name}.schema.v1.json`, import.meta.url), "utf8"));
const api = schema("service-contract.api");
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(schema("layered-configuration"));
ajv.addSchema(api);
ajv.addSchema(schema("service-contract.agent"));

/** The HTTP status for each error code. The body, not the status, carries the contract. */
export const STATUS: Readonly<Record<string, number>> = {
  invalid_input: 400,
  unsupported_version: 400,
  unauthenticated: 401,
  denied: 403,
  unknown_operation: 404,
  refused: 409,
  cancelled: 409,
  unavailable: 503,
  timeout: 504,
  interrupted: 502,
  backend_failed: 502,
  invalid_reply: 502,
};

/** A body that is not JSON. It fails the request schema like any other value. */
const UNREADABLE = Symbol("unreadable");

export interface FakeController {
  readonly apiUrl: string;
  readonly eventsUrl: string;
  /** Every schema violation in what the client sent or the fake answered. */
  readonly violations: string[];
  /** Every call ID the client asked to cancel, with its caller key. */
  readonly cancelled: string[];
  /** Every call whose backend ran, as `<caller key> <call ID>`. */
  readonly ran: string[];
  /** Calls the fake is holding until they are cancelled, by `<caller key> <call ID>`. */
  readonly held: ReadonlyMap<string, unknown>;
  state: ControllerModel;
  /** Sends every configuration subscription its next event. */
  changeConfiguration(event: ConfigurationEvent): void;
  /** Tells each subscriber to the installed plugins that one changed. */
  changePlugin(event: PluginsEvent): void;
  /** Delivers a thread event observed through a pairing to the subscriptions it reaches. */
  emit(pairingId: string, event: ThreadEvent): void;
  /** Sends a raw message on every event connection, to test the client's own checks. */
  raw(message: ServerMessage): void;
  /** Ends the subscriptions a lost source ends. */
  lose(loss: SourceLoss): void;
  close(): Promise<void>;
}

export interface FakeOptions {
  /** The API version the fake Controller implements. */
  readonly implements?: string;
  /** Holds every call this long before admitting it, so a cancel can arrive first. */
  readonly admitDelayMs?: number;
  /** Welcomes every caller in this version instead of the one it declared, as a nonconforming Controller would. */
  readonly welcomeVersion?: string;
}

/** Sessions the fake accepts: Ana is a service owner, Ben a user, and one thread session of Ana's approved for `inspect` on thread-1. */
export const SESSIONS: Readonly<Record<string, PersonCallerModel>> = {
  "session-ana": ana,
  "session-ben": ben,
  "session-thread": threadSession,
};

/** Job instances the fake knows, with the user who enabled each. */
const JOBS: Readonly<Record<string, string>> = { "job-ben": "ben", "job-ana": "ana" };

/** The world the fake starts from: the walkthrough's bound state, with two recorded sessions of ended pairings. */
export const START: ControllerModel = {
  ...bound,
  sessions: [
    { userId: "ben", environmentId: "env-b", sessionId: "session-old", state: "deletion_unconfirmed", tokenExpiry: "2026-12-16T13:00:00Z" },
    { userId: "ana", environmentId: "env-a", sessionId: "session-ana-old", state: "deleted" },
  ],
};

function agentRecords(state: ControllerModel, caller: PersonCallerModel): readonly AgentRecord[] {
  return visibleAgents(state, caller).map((agent) => {
    const ready = agent.connected && agent.reconciled && agent.serverState === "confirmed";
    return {
      agentId: agent.agentId,
      name: agent.agentId,
      state: agent.state,
      server: agent.server,
      fingerprint: `SHA256:${agent.agentId}`,
      tags: agent.tags,
      ...(agent.runtime && { runtime: agent.runtime }),
      connected: agent.connected,
      ready,
      ...(!ready && { reason: !agent.connected ? ("agent_disconnected" as const) : !agent.reconciled ? ("reconciling" as const) : ("server_unavailable" as const) }),
    };
  });
}

/** What a synthetic backend returns. `topic: "slow"` holds the call until it is cancelled; `topic: "malformed"` returns a result its schema rejects. */
function run(operation: OperationDescriptor, input: unknown): BackendOutcome {
  const topic = (input as { topic?: string }).topic;
  if (operation.name === "example.notes/v1/summarize") return topic === "malformed" ? { result: { summary: 7 } } : { result: { summary: `Notes on ${topic}.` } };
  return { result: { files: 3 } };
}

export async function startFakeController(options: FakeOptions = {}): Promise<FakeController> {
  const implemented = options.implements ?? API_VERSION;
  const violations: string[] = [];
  const cancelled: string[] = [];
  const ran: string[] = [];
  const held = new Map<string, () => void>();
  const sockets = new Set<WebSocket>();
  let ledger: CallLedger = emptyLedger;
  let threads: ThreadSubscription[] = [];
  let availabilities: AvailabilitySubscription[] = [];
  let plugins: PluginsSubscription[] = [];
  const configurations = new Map<string, number>();
  const owners = new Map<string, WebSocket>();

  const check = (definition: string, value: unknown, side: string): void => {
    const validate = ajv.getSchema(`${api.$id}#/$defs/${definition}`)!;
    if (!validate(value)) violations.push(`${side} ${definition}: ${JSON.stringify(validate.errors)} in ${JSON.stringify(value)}`);
  };
  const reply = (response: ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const fail = (response: ServerResponse, error: ApiError): void => {
    check("ErrorResponse", { error }, "fake sent");
    reply(response, STATUS[error.code] ?? 422, { error });
  };

  function send(socket: WebSocket | undefined, message: ServerMessage): void {
    check("ServerMessage", message, "fake sent");
    socket?.send(JSON.stringify(message));
  }

  const fake: FakeController = {
    apiUrl: "",
    eventsUrl: "",
    violations,
    cancelled,
    ran,
    held,
    state: START,
    changeConfiguration(event) {
      for (const [subscriptionId, seq] of configurations) {
        configurations.set(subscriptionId, seq + 1);
        send(owners.get(subscriptionId), { type: "event", subscriptionId, seq: seq + 1, event });
      }
    },
    changePlugin(event) {
      const result = deliverPluginsEvent(plugins, event);
      plugins = [...result.subscriptions];
      for (const message of result.messages) send(owners.get(message.subscriptionId), message);
    },
    emit(pairingId, event) {
      const pairing = pairings.find((candidate) => candidate.pairingId === pairingId)!;
      const result = deliverThreadEvent(threads, pairing, event);
      threads = [...result.subscriptions];
      for (const message of result.messages) send(owners.get(message.subscriptionId), message);
    },
    raw(message) {
      for (const socket of sockets) socket.send(JSON.stringify(message));
    },
    lose(loss) {
      const result = endSubscriptions(threads, pairings, loss);
      threads = [...result.subscriptions];
      for (const message of result.ended) send(owners.get(message.subscriptionId), message);
    },
    async close() {
      for (const socket of sockets) socket.terminate();
      events.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  /** The decoded body: any JSON value, `undefined` when empty, or `unreadable` when it is not JSON. */
  async function body(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    if (chunks.length === 0) return undefined;
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      return UNREADABLE;
    }
  }

  /** Answers a read the caller may make, with the caller's own view of it. */
  function read(response: ServerResponse, caller: PersonCallerModel, resource: ReadResource, definition: string, view: () => unknown): void {
    const decision = authorizeRead(fake.state, caller, resource);
    if (decision.outcome === "error") return fail(response, decision.error);
    const value = view();
    check(definition, value, "fake sent");
    reply(response, 200, value);
  }

  async function call(request: IncomingMessage, response: ServerResponse, caller: PersonCallerModel, declared: string): Promise<void> {
    const decoded = await body(request);
    if (options.admitDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.admitDelayMs));
    // The version was checked before the body was read. The whole decoded body is checked before
    // any member is read or its call ID reaches the ledger, with the contract's own checker.
    const admission = admitCall(ledger, caller, decoded === UNREADABLE ? undefined : decoded, { apiVersion: declared }, Date.now());
    ledger = admission.ledger;
    if (admission.outcome === "error") return fail(response, admission.error);
    const input = admission.request;
    const key = callerKey(caller);
    const state = fake.state;
    const decision = decideCall(state, caller, input, { apiVersion: declared, validateInput: (operation, value) => ajv.validate(operation.input, value) });
    if (decision.outcome === "error") {
      ledger = finishCall(ledger, key, input.callId, Date.now());
      return fail(response, decision.error);
    }
    if ((input.input as { topic?: string }).topic === "slow") {
      held.set(`${key} ${input.callId}`, () => fail(response, { code: "cancelled", message: "The call was cancelled." }));
      return;
    }
    ran.push(`${key} ${input.callId}`);
    const release = releaseOutcome({ callId: input.callId, operation: decision.operation, target: decision.target }, run(decision.operation, input.input), (operation, value) => ajv.validate(operation.result, value));
    ledger = finishCall(ledger, key, input.callId, Date.now());
    if (release.outcome === "error") return fail(response, release.error);
    check("CallResult", release.result, "fake sent");
    reply(response, 200, release.result);
  }

  const server = createServer(async (request, response) => {
    const declared = request.headers[API_VERSION_HEADER.toLowerCase()];
    if (typeof declared !== "string" || !acceptsVersion(implemented, declared)) {
      return fail(response, { code: "unsupported_version", message: "Unsupported API version.", reason: "api", supported: [implemented] });
    }
    const caller = SESSIONS[(request.headers.authorization ?? "").replace(/^Bearer /, "")];
    if (caller === undefined) return fail(response, { code: "unauthenticated", message: "Sign in to Kiroshi.", reason: "invalid" });
    const path = new URL(request.url ?? "/", "http://fake").pathname;
    const state = fake.state;

    if (request.method === "POST" && path === "/api/v1/calls") return call(request, response, caller, declared);
    const cancel = /^\/api\/v1\/calls\/([^/]+)\/cancel$/.exec(path);
    if (request.method === "POST" && cancel) {
      await body(request);
      const callId = decodeURIComponent(cancel[1]!);
      const key = callerKey(caller);
      cancelled.push(`${key} ${callId}`);
      const result = cancelCall(ledger, key, callId, Date.now());
      ledger = result.ledger;
      const finish = held.get(`${key} ${callId}`);
      if (result.outcome === "cancelled" && finish !== undefined) {
        held.delete(`${key} ${callId}`);
        finish();
      }
      const outcome = { callId, outcome: result.outcome };
      check("CancelResult", outcome, "fake sent");
      return reply(response, 200, outcome);
    }
    if (request.method === "POST" && path === "/api/v1/changes") {
      const change = await body(request);
      check("ChangeRequest", change, "client sent");
      const outcome = applyChange(state, { userId: caller.userId, kind: caller.kind }, change as never, { apiVersion: declared });
      if (outcome.outcome === "error") return fail(response, outcome.error);
      // Connected targets reconcile at once here, so a change's effect on availability is immediate.
      fake.state = settle(outcome.state);
      if (outcome.result.outcome === "applied") {
        const delivered = deliverAvailability(fake.state, availabilities);
        availabilities = [...delivered.subscriptions];
        for (const message of delivered.messages) send(owners.get(message.subscriptionId), message);
      }
      check("ChangeResult", outcome.result, "fake sent");
      return reply(response, 200, outcome.result);
    }
    if (request.method === "POST" && path === "/api/v1/sessions/mark-revoked") {
      const mark = await body(request);
      check("SessionMark", mark, "client sent");
      const marking = markSessionRevoked(state.sessions, state.owners, caller, mark as SessionMark);
      if (marking.outcome === "error") return fail(response, marking.error);
      fake.state = { ...state, sessions: marking.sessions };
      check("RecordedSession", marking.session, "fake sent");
      return reply(response, 200, marking.session);
    }
    if (request.method === "GET") {
      switch (path) {
        case "/api/v1/operations":
          return read(response, caller, "operations", "OperationList", () => ({ revision: state.revision, operations: visibleOperations(state, caller) }));
        case "/api/v1/availability":
          return read(response, caller, "availability", "Availability", () => availability(state, caller.enabled, caller.pairings));
        case "/api/v1/assignment":
          return read(response, caller, "assignment", "AssignmentView", () => assignmentIn(visibleAssignment(state, caller.userId, caller.pairings), declared));
        case "/api/v1/policies":
          return read(response, caller, "policies", "PolicyList", () => policyList(state, declared));
        case "/api/v1/agents":
          return read(response, caller, "agents", "AgentList", () => ({ revision: state.revision, agents: agentRecords(state, caller) }));
        case "/api/v1/sessions":
          return read(response, caller, "sessions", "SessionList", () => ({ sessions: visibleSessions(state, caller, state.sessions) }));
      }
      const job = /^\/api\/v1\/jobs\/([^/]+)\/records$/.exec(path);
      const instanceUser = job ? JOBS[decodeURIComponent(job[1]!)] : undefined;
      if (job && instanceUser !== undefined) {
        const decision = authorizeRead(state, caller, "job-records");
        if (decision.outcome === "error") return fail(response, decision.error);
        if (!mayReadJob(state, caller, instanceUser)) return fail(response, { code: "denied", message: "Only its user or a service owner reads a job's records.", reason: "not_owner" });
        return read(response, caller, "job-records", "JobHistory", () => ({ records: [] }));
      }
    }
    return fail(response, { code: "invalid_input", message: "No such endpoint.", reason: "malformed_request" });
  });

  const events = new WebSocketServer({ server, path: "/events" });
  events.on("connection", (socket) => {
    sockets.add(socket);
    let caller: PersonCallerModel | undefined;
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as ClientMessage;
      check("ClientMessage", message, "client sent");
      if (message.type === "hello") {
        if (!acceptsVersion(implemented, message.apiVersion)) {
          send(socket, { type: "error", error: { code: "unsupported_version", message: "Unsupported API version.", reason: "api", supported: [implemented] } });
          socket.close();
          return;
        }
        caller = SESSIONS[message.session];
        if (caller === undefined) {
          send(socket, { type: "error", error: { code: "unauthenticated", message: "Sign in to Kiroshi.", reason: "invalid" } });
          socket.close();
          return;
        }
        send(socket, { type: "welcome", apiVersion: options.welcomeVersion ?? message.apiVersion });
        return;
      }
      if (caller === undefined) return socket.close();
      if (message.type === "subscribe") {
        const decision = decideSubscription(fake.state, caller, message);
        if (decision.outcome === "error") return send(socket, { type: "subscription_ended", subscriptionId: message.subscriptionId, error: decision.error });
        owners.set(message.subscriptionId, socket);
        if (message.topic === "thread") {
          threads.push({ subscriptionId: message.subscriptionId, userId: caller.userId, environmentId: message.environmentId, ...(message.threadId !== undefined && { threadId: message.threadId }), seq: 0 });
        } else if (message.topic === "configuration") {
          configurations.set(message.subscriptionId, 0);
        } else if (message.topic === "plugins") {
          plugins.push({ subscriptionId: message.subscriptionId, owner: fake.state.owners.includes(caller.userId), seq: 0 });
        } else {
          availabilities.push(openAvailability(fake.state, message.subscriptionId, caller.enabled, caller.pairings));
        }
        return send(socket, { type: "subscribed", subscriptionId: message.subscriptionId });
      }
      if (message.type === "unsubscribe") {
        configurations.delete(message.subscriptionId);
        plugins = plugins.filter((subscription) => subscription.subscriptionId !== message.subscriptionId);
        threads = threads.filter((subscription) => subscription.subscriptionId !== message.subscriptionId);
        availabilities = availabilities.filter((subscription) => subscription.subscriptionId !== message.subscriptionId);
        return send(socket, { type: "subscription_ended", subscriptionId: message.subscriptionId });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return Object.assign(fake, { apiUrl: `http://127.0.0.1:${port}/api/`, eventsUrl: `ws://127.0.0.1:${port}/events` });
}
