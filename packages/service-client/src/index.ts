// The independent TypeScript client for the Kiroshi service API. It speaks only the published
// service contract: the API version, request and response shapes, error codes and event
// messages all come from `@wyrd-company/kiroshi-service-contract`, and it needs nothing from the
// stock T3 Code web app. It runs wherever `fetch` and `WebSocket` exist: a browser, Desktop's
// renderer or Node.js.
import { API_VERSION, API_VERSION_HEADER, isApiValue } from "@wyrd-company/kiroshi-service-contract";
import type {
  AgentList,
  ApiError,
  AssignmentView,
  Availability,
  CallRequest,
  CallResult,
  CancelResult,
  ChangeRequest,
  ChangeResult,
  ClientMessage,
  Event,
  EnvironmentId,
  Identifier,
  JobHistory,
  OperationList,
  PolicyList,
  QualifiedOperationName,
  RecordedSession,
  ServerMessage,
  SessionMark,
  SessionList,
  Target,
  ThreadId,
  ThreadRef,
} from "@wyrd-company/kiroshi-service-contract";

export type { ApiError, Event } from "@wyrd-company/kiroshi-service-contract";

/** The parts of a WebSocket the client uses, so any standard implementation fits. */
export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
}

export interface ClientOptions {
  /** The absolute HTTP base of the Controller's API, ending in `/`, as the signed configuration asset gives it. */
  readonly apiUrl: string;
  /** The absolute WebSocket URL of the Controller's event endpoint. */
  readonly eventsUrl: string;
  /** Returns the caller's Kiroshi session credential for each request. */
  readonly session: () => string | Promise<string>;
  readonly fetch?: typeof fetch;
  readonly webSocket?: (url: string) => WebSocketLike;
  /** Makes call and subscription IDs. Defaults to `crypto.randomUUID`. */
  readonly id?: () => Identifier;
}

/** A failed request: the contract's error, as the Controller answered it. */
export class KiroshiError extends Error {
  readonly error: ApiError;
  /** The HTTP status, or 0 for an error the event connection reported. */
  readonly status: number;

  constructor(error: ApiError, status: number) {
    super(error.message);
    this.name = "KiroshiError";
    this.error = error;
    this.status = status;
  }

  get code(): string {
    return this.error.code;
  }

  /** The error's reason, when its code has one. */
  get reason(): string | undefined {
    return "reason" in this.error ? this.error.reason : undefined;
  }
}

export interface CallOptions {
  readonly target: Target;
  readonly input: unknown;
  /** The active thread, for a frontend caller. */
  readonly thread?: ThreadRef;
  readonly deadlineMs?: number;
  /**
   * Aborting asks the Controller to cancel the call, and the call then ends with the Controller's
   * answer. A signal already aborted sends nothing. An abort while the call is being sent still
   * stops it: the Controller keeps a cancel that arrives first and refuses the call when it arrives.
   */
  readonly signal?: AbortSignal;
  readonly callId?: Identifier;
}

export type SubscriptionEnd =
  | { readonly kind: "unsubscribed" }
  /** The Controller refused the subscription or ended it, with why. */
  | { readonly kind: "error"; readonly error: ApiError }
  /** An event was missing: its sequence number skipped. The client unsubscribed. */
  | { readonly kind: "gap"; readonly expected: number; readonly received: number }
  /** The event connection closed. */
  | { readonly kind: "closed" };

export interface SubscriptionHandlers {
  readonly event: (event: Event, seq: number) => void;
  readonly ended?: (end: SubscriptionEnd) => void;
}

export interface Subscription {
  readonly subscriptionId: Identifier;
  /** Settles once the Controller accepts the subscription, or with how it ended. */
  readonly ready: Promise<void>;
  /** Settles with how the subscription ended. */
  readonly ended: Promise<SubscriptionEnd>;
  unsubscribe(): void;
}

export type SubscriptionRequest = { readonly topic: "thread"; readonly environmentId: EnvironmentId; readonly threadId?: ThreadId } | { readonly topic: "availability" } | { readonly topic: "configuration" } | { readonly topic: "plugins" } | { readonly topic: "data" } | { readonly topic: "servers" };

export interface KiroshiClient {
  /** Calls an operation by its published name on the target the options name. */
  call<Result = unknown>(operation: QualifiedOperationName, options: CallOptions): Promise<CallResult & { readonly result: Result }>;
  cancel(callId: Identifier): Promise<CancelResult>;
  operations(): Promise<OperationList>;
  availability(): Promise<Availability>;
  assignment(): Promise<AssignmentView>;
  policies(): Promise<PolicyList>;
  agents(): Promise<AgentList>;
  sessions(): Promise<SessionList>;
  jobRecords(instanceId: Identifier): Promise<JobHistory>;
  /** Records that the server's owner revoked an ended pairing's session, or found it gone. */
  markSessionRevoked(request: SessionMark): Promise<RecordedSession>;
  /** Makes an owner change. A change that places a backend answers `confirmation_required`; send it again with `confirm`. */
  change(request: ChangeRequest): Promise<ChangeResult>;
  subscribe(request: SubscriptionRequest, handlers: SubscriptionHandlers): Subscription;
  /** Closes the event connection, ending every subscription. */
  close(): void;
}

export function createClient(options: ClientOptions): KiroshiClient {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const openSocket = options.webSocket ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
  const id = options.id ?? (() => crypto.randomUUID());

  /**
   * Sends one request and returns its answer only when the answer matches the published schema of
   * the version this client declared: `definition` on success, `ErrorResponse` on failure.
   * Anything else, including a member that version does not define, is `invalid_reply`.
   */
  async function request<T>(method: "GET" | "POST", path: string, definition: string, body?: unknown): Promise<T> {
    const response = await doFetch(new URL(path, options.apiUrl), {
      method,
      headers: {
        [API_VERSION_HEADER]: API_VERSION,
        authorization: `Bearer ${await options.session()}`,
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
    if (response.ok && isApiValue(definition, payload)) return payload as T;
    if (!response.ok && isApiValue("ErrorResponse", payload)) throw new KiroshiError((payload as { readonly error: ApiError }).error, response.status);
    throw new KiroshiError({ code: "invalid_reply", message: `The Controller's ${response.status} answer does not match API ${API_VERSION}.` }, response.status);
  }

  let socket: { readonly ws: WebSocketLike; readonly welcomed: Promise<void> } | undefined;
  const live = new Map<string, { seq: number; handlers: SubscriptionHandlers; accept: () => void; finish: (end: SubscriptionEnd) => void }>();

  function end(subscriptionId: string, how: SubscriptionEnd): void {
    const entry = live.get(subscriptionId);
    if (entry === undefined) return;
    live.delete(subscriptionId);
    entry.finish(how);
  }

  function connect(): { readonly ws: WebSocketLike; readonly welcomed: Promise<void> } {
    if (socket !== undefined) return socket;
    const ws = openSocket(options.eventsUrl);
    let welcome: () => void = () => {};
    let refuse: () => void = () => {};
    // Settles once the Controller accepts the hello; rejects when it refuses it or the connection closes first.
    const welcomed = new Promise<void>((resolve, reject) => {
      welcome = resolve;
      refuse = () => reject(new Error("the event connection was not accepted"));
    });
    welcomed.catch(() => {});
    const send = (message: ClientMessage): void => ws.send(JSON.stringify(message));
    ws.addEventListener("open", () => {
      void Promise.resolve(options.session()).then((session) => send({ type: "hello", apiVersion: API_VERSION, session }));
    });
    ws.addEventListener("message", ({ data }) => {
      let decoded: unknown;
      try {
        decoded = JSON.parse(String(data));
      } catch {
        decoded = undefined;
      }
      // A message outside the declared version's schema ends the connection: nothing in it is read.
      if (!isApiValue("ServerMessage", decoded)) {
        const error: ApiError = { code: "invalid_reply", message: `The Controller sent a message that does not match API ${API_VERSION}.` };
        refuse();
        for (const subscriptionId of [...live.keys()]) end(subscriptionId, { kind: "error", error });
        ws.close(1002, "invalid message");
        return;
      }
      const message = decoded as ServerMessage;
      switch (message.type) {
        case "welcome":
          // The Controller answers in the version this client declared, or the connection is not usable.
          if (message.apiVersion !== API_VERSION) {
            const error: ApiError = { code: "unsupported_version", message: `The Controller answered in API version ${message.apiVersion}.`, reason: "api", supported: [message.apiVersion] };
            refuse();
            for (const subscriptionId of [...live.keys()]) end(subscriptionId, { kind: "error", error });
            ws.close(1002, "unsupported version");
            return;
          }
          welcome();
          return;
        case "error":
          refuse();
          for (const subscriptionId of [...live.keys()]) end(subscriptionId, { kind: "error", error: message.error });
          return;
        case "subscribed":
          live.get(message.subscriptionId)?.accept();
          return;
        case "event": {
          const entry = live.get(message.subscriptionId);
          if (entry === undefined) return;
          if (message.seq !== entry.seq + 1) {
            send({ type: "unsubscribe", subscriptionId: message.subscriptionId });
            end(message.subscriptionId, { kind: "gap", expected: entry.seq + 1, received: message.seq });
            return;
          }
          entry.seq = message.seq;
          entry.handlers.event(message.event, message.seq);
          return;
        }
        case "subscription_ended":
          end(message.subscriptionId, message.error === undefined ? { kind: "unsubscribed" } : { kind: "error", error: message.error });
          return;
      }
    });
    ws.addEventListener("close", () => {
      socket = undefined;
      refuse();
      for (const subscriptionId of [...live.keys()]) end(subscriptionId, { kind: "closed" });
    });
    socket = { ws, welcomed };
    return socket;
  }

  const client: KiroshiClient = {
    async call<Result>(operation: QualifiedOperationName, call: CallOptions) {
      if (call.signal?.aborted === true) throw new KiroshiError({ code: "cancelled", message: "The call was cancelled before it was sent." }, 0);
      const callId = call.callId ?? id();
      const body: CallRequest = {
        callId,
        operation,
        target: call.target,
        input: call.input,
        ...(call.thread !== undefined && { thread: call.thread }),
        ...(call.deadlineMs !== undefined && { deadlineMs: call.deadlineMs }),
      };
      const onAbort = (): void => {
        void client.cancel(callId).catch(() => {});
      };
      call.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await request<CallResult & { readonly result: Result }>("POST", "v1/calls", "CallResult", body);
      } finally {
        call.signal?.removeEventListener("abort", onAbort);
      }
    },
    cancel: (callId) => request<CancelResult>("POST", `v1/calls/${encodeURIComponent(callId)}/cancel`, "CancelResult", {}),
    operations: () => request<OperationList>("GET", "v1/operations", "OperationList"),
    availability: () => request<Availability>("GET", "v1/availability", "Availability"),
    assignment: () => request<AssignmentView>("GET", "v1/assignment", "AssignmentView"),
    policies: () => request<PolicyList>("GET", "v1/policies", "PolicyList"),
    agents: () => request<AgentList>("GET", "v1/agents", "AgentList"),
    sessions: () => request<SessionList>("GET", "v1/sessions", "SessionList"),
    jobRecords: (instanceId) => request<JobHistory>("GET", `v1/jobs/${encodeURIComponent(instanceId)}/records`, "JobHistory"),
    markSessionRevoked: (body) => request<RecordedSession>("POST", "v1/sessions/mark-revoked", "RecordedSession", body),
    change: (body) => request<ChangeResult>("POST", "v1/changes", "ChangeResult", body),

    subscribe(subscription, handlers) {
      const subscriptionId = id();
      let accept: () => void = () => {};
      let refuse: (end: SubscriptionEnd) => void = () => {};
      const ready = new Promise<void>((resolve, reject) => {
        accept = resolve;
        refuse = (how) => reject(how);
      });
      ready.catch(() => {});
      let finish: (end: SubscriptionEnd) => void = () => {};
      const ended = new Promise<SubscriptionEnd>((resolve) => {
        finish = (how) => {
          refuse(how);
          handlers.ended?.(how);
          resolve(how);
        };
      });
      live.set(subscriptionId, { seq: 0, handlers, accept, finish });
      const { ws, welcomed } = connect();
      welcomed.then(
        () => ws.send(JSON.stringify({ type: "subscribe", subscriptionId, ...subscription } satisfies ClientMessage)),
        () => {},
      );
      return {
        subscriptionId,
        ready,
        ended,
        unsubscribe() {
          if (!live.has(subscriptionId)) return;
          void welcomed.then(() => ws.send(JSON.stringify({ type: "unsubscribe", subscriptionId } satisfies ClientMessage)), () => {});
        },
      };
    },

    close() {
      socket?.ws.close(1000, "client closed");
    },
  };
  return client;
}
