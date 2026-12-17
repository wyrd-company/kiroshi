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

import { acceptsVersion, API_VERSION, API_VERSION_HEADER, applyChange, availability, decideCall, decideSubscription, deliverThreadEvent, endSubscriptions, visibleAssignment } from "@wyrd-company/kiroshi-service-contract";
import type {
  AgentRecord,
  ApiError,
  CallerModel,
  ClientMessage,
  ControllerModel,
  OperationDescriptor,
  PairingModel,
  ServerMessage,
  SourceLoss,
  ThreadEvent,
  ThreadSubscription,
} from "@wyrd-company/kiroshi-service-contract";
import { ana, ben, bound, pairings } from "@wyrd-company/kiroshi-service-contract/conformance";

const schema = (name: string): { readonly $id: string } => JSON.parse(readFileSync(new URL(`../../../../docs/specifications/service-contract.${name}.schema.v1.json`, import.meta.url), "utf8"));
const api = schema("api");
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(api);
ajv.addSchema(schema("agent"));

/** The HTTP status for each error code. The body, not the status, carries the contract. */
export const STATUS: Readonly<Record<string, number>> = {
  invalid_input: 400,
  unsupported_version: 400,
  unauthenticated: 401,
  denied: 403,
  unavailable: 503,
  unknown_operation: 404,
  refused: 409,
  cancelled: 409,
  timeout: 504,
  interrupted: 502,
  backend_failed: 502,
  invalid_reply: 502,
};

export interface FakeController {
  readonly apiUrl: string;
  readonly eventsUrl: string;
  /** Every schema violation in what the client sent or the fake answered. */
  readonly violations: string[];
  /** The call IDs the client asked to cancel. */
  readonly cancelled: string[];
  /** Calls the fake is holding until they are cancelled. */
  readonly held: ReadonlyMap<string, unknown>;
  state: ControllerModel;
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
}

/** Sessions the fake accepts: Ana is a service owner, Ben a user, and one thread session of Ana's approved for `inspect` on thread-1. */
export const SESSIONS: Readonly<Record<string, CallerModel>> = {
  "session-ana": ana,
  "session-ben": ben,
  "session-thread": { ...ana, kind: "thread-session", thread: { environmentId: "env-a", threadId: "thread-1" }, tools: ["inspect"] },
};

function agentRecords(state: ControllerModel): readonly AgentRecord[] {
  return state.agents.map((agent) => ({
    agentId: agent.agentId,
    name: agent.agentId,
    state: agent.state,
    server: agent.server,
    fingerprint: `SHA256:${agent.agentId}`,
    tags: agent.tags,
    ...(agent.runtime && { runtime: agent.runtime }),
    connected: agent.connected,
    ready: agent.connected && agent.reconciled && agent.serverState === "confirmed",
    ...(!(agent.connected && agent.reconciled && agent.serverState === "confirmed") && { reason: !agent.connected ? ("agent_disconnected" as const) : !agent.reconciled ? ("reconciling" as const) : ("server_unavailable" as const) }),
  }));
}

/** What a synthetic backend returns. `topic: "slow"` holds the call until it is cancelled. */
function run(operation: OperationDescriptor, input: unknown): unknown {
  if (operation.name === "example.notes/v1/summarize") return { summary: `Notes on ${(input as { topic: string }).topic}.` };
  return { files: 3 };
}

export async function startFakeController(options: FakeOptions = {}): Promise<FakeController> {
  const implemented = options.implements ?? API_VERSION;
  const violations: string[] = [];
  const cancelled: string[] = [];
  const held = new Map<string, (body: unknown, status: number) => void>();
  const sockets = new Set<WebSocket>();
  let subscriptions: ThreadSubscription[] = [];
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

  const fake: FakeController = {
    apiUrl: "",
    eventsUrl: "",
    violations,
    cancelled,
    held,
    state: bound,
    emit(pairingId, event) {
      const pairing = pairings.find((candidate) => candidate.pairingId === pairingId)!;
      const result = deliverThreadEvent(subscriptions, pairing, event);
      subscriptions = [...result.subscriptions];
      for (const message of result.messages) send(owners.get(message.subscriptionId), message);
    },
    raw(message) {
      for (const socket of sockets) socket.send(JSON.stringify(message));
    },
    lose(loss) {
      const result = endSubscriptions(subscriptions, pairings, loss);
      subscriptions = [...result.subscriptions];
      for (const message of result.ended) send(owners.get(message.subscriptionId), message);
    },
    async close() {
      for (const socket of sockets) socket.terminate();
      events.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  function send(socket: WebSocket | undefined, message: ServerMessage): void {
    check("ServerMessage", message, "fake sent");
    socket?.send(JSON.stringify(message));
  }

  async function body(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  const server = createServer(async (request, response) => {
    const declared = request.headers[API_VERSION_HEADER.toLowerCase()];
    if (typeof declared !== "string" || !acceptsVersion(implemented, declared)) {
      return fail(response, { code: "unsupported_version", message: "Unsupported API version.", reason: "api", supported: [implemented] });
    }
    const caller = SESSIONS[(request.headers.authorization ?? "").replace(/^Bearer /, "")];
    if (caller === undefined) return fail(response, { code: "unauthenticated", message: "Sign in to Kiroshi.", reason: "invalid" });
    const url = new URL(request.url ?? "/", "http://fake");
    const path = url.pathname;
    const state = fake.state;
    const userPairings: readonly PairingModel[] = caller.pairings;

    if (request.method === "POST" && path === "/api/v1/calls") {
      const call = await body(request);
      check("CallRequest", call, "client sent");
      const input = call as { callId: string; input: unknown };
      const decision = decideCall(state, caller, call as never, {
        apiVersion: declared,
        validateInput: (operation, value) => ajv.compile(operation.input)(value),
      });
      if (decision.outcome === "error") return fail(response, decision.error);
      const result = { callId: input.callId, operation: decision.operation.name, target: decision.target, result: run(decision.operation, input.input) };
      if ((input.input as { topic?: string }).topic === "slow") {
        held.set(input.callId, (payload, status) => reply(response, status, payload));
        return;
      }
      check("CallResult", result, "fake sent");
      return reply(response, 200, result);
    }
    const cancel = /^\/api\/v1\/calls\/([^/]+)\/cancel$/.exec(path);
    if (request.method === "POST" && cancel) {
      await body(request);
      const callId = decodeURIComponent(cancel[1]!);
      cancelled.push(callId);
      const finish = held.get(callId);
      held.delete(callId);
      finish?.({ error: { code: "cancelled", message: "The call was cancelled." } }, STATUS.cancelled!);
      const outcome = { callId, outcome: finish ? "cancelled" : "unknown" };
      check("CancelResult", outcome, "fake sent");
      return reply(response, 200, outcome);
    }
    if (request.method === "POST" && path === "/api/v1/changes") {
      const change = await body(request);
      check("ChangeRequest", change, "client sent");
      const outcome = applyChange(state, { userId: caller.userId }, change as never);
      if (outcome.outcome === "error") return fail(response, outcome.error);
      fake.state = outcome.state;
      check("ChangeResult", outcome.result, "fake sent");
      return reply(response, 200, outcome.result);
    }
    const reads: Readonly<Record<string, readonly [string, () => unknown]>> = {
      "/api/v1/operations": ["OperationList", () => ({ revision: state.revision, operations: state.plugins.flatMap((plugin) => plugin.releases.find((release) => release.version === plugin.version)!.operations) })],
      "/api/v1/availability": ["Availability", () => availability(state, caller.enabled, userPairings)],
      "/api/v1/assignment": ["AssignmentView", () => visibleAssignment(state, caller.userId, userPairings)],
      "/api/v1/policies": ["PolicyList", () => ({ revision: state.revision, policies: state.policies, bindings: state.bindings })],
      "/api/v1/agents": ["AgentList", () => ({ revision: state.revision, agents: agentRecords(state) })],
      "/api/v1/sessions": ["SessionList", () => ({ sessions: [{ userId: "ben", environmentId: "env-b", sessionId: "session-old", state: "deletion_unconfirmed", tokenExpiry: "2026-12-16T13:00:00Z" }] })],
    };
    const read = request.method === "GET" ? reads[path] : undefined;
    if (read !== undefined) {
      const value = read[1]();
      check(read[0], value, "fake sent");
      return reply(response, 200, value);
    }
    return fail(response, { code: "invalid_input", message: "No such endpoint.", reason: "malformed_request" });
  });

  const events = new WebSocketServer({ server, path: "/events" });
  events.on("connection", (socket) => {
    sockets.add(socket);
    let caller: CallerModel | undefined;
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (data) => {
      const message = JSON.parse(String(data)) as ClientMessage;
      check("ClientMessage", message, "client sent");
      if (message.type === "hello") {
        const hello = message;
        if (!acceptsVersion(implemented, hello.apiVersion)) {
          send(socket, { type: "error", error: { code: "unsupported_version", message: "Unsupported API version.", reason: "api", supported: [implemented] } });
          socket.close();
          return;
        }
        caller = SESSIONS[hello.session];
        if (caller === undefined) {
          send(socket, { type: "error", error: { code: "unauthenticated", message: "Sign in to Kiroshi.", reason: "invalid" } });
          socket.close();
          return;
        }
        send(socket, { type: "welcome", apiVersion: implemented });
        return;
      }
      if (caller === undefined) return socket.close();
      if (message.type === "subscribe") {
        const subscribe = message;
        const decision = decideSubscription(fake.state, caller, message);
        if (decision.outcome === "error") return send(socket, { type: "subscription_ended", subscriptionId: subscribe.subscriptionId, error: decision.error });
        owners.set(subscribe.subscriptionId, socket);
        if (subscribe.topic === "thread") {
          subscriptions.push({ subscriptionId: subscribe.subscriptionId, userId: caller.userId, environmentId: subscribe.environmentId, ...(subscribe.threadId !== undefined && { threadId: subscribe.threadId }), seq: 0 });
        }
        return send(socket, { type: "subscribed", subscriptionId: subscribe.subscriptionId });
      }
      if (message.type === "unsubscribe") {
        const { subscriptionId } = message;
        subscriptions = subscriptions.filter((subscription) => subscription.subscriptionId !== subscriptionId);
        return send(socket, { type: "subscription_ended", subscriptionId });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return Object.assign(fake, { apiUrl: `http://127.0.0.1:${port}/api/`, eventsUrl: `ws://127.0.0.1:${port}/events` });
}
