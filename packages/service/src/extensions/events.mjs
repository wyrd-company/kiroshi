// The event WebSocket. A caller opens it at the `eventsUrl` the signed configuration asset names,
// sends `hello` with its API version and Kiroshi session, and gets `welcome`, or an `error` and a
// closed socket. The session is checked again when it ends: signing out or reaching its expiry
// closes every socket it authenticated. Thread subscriptions observe the server through the
// caller's own pairing, so a user receives events only from servers they paired.
import { acceptsVersion, API_VERSION, isApiValue } from "@wyrd-company/kiroshi-service-contract";
import { WebSocketServer } from "ws";

import { allowedCaller } from "./api.mjs";

export const EVENTS_PATH = "/ws";
const HELLO_MS = 10_000;
const CONTROLLER = { kind: "controller" };

const refuseUpgrade = (socket, status, reason) => {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

export function createEvents({ origin, accounts, pairings, log = () => {} }) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const sessions = new Map();

  const fail = (socket, error) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: "error", error }));
    socket.close(1008, error.code);
  };

  accounts.onSessionEnd((key, reason) => {
    for (const [socket, entry] of sessions) {
      if (entry.key === key) fail(socket, { code: "unauthenticated", message: "This Kiroshi session was signed out.", reason });
    }
  });

  function run(socket) {
    const subscriptions = new Map();
    let entry = null;
    const helloTimer = setTimeout(() => fail(socket, { code: "unauthenticated", message: "Send hello with a Kiroshi session first.", reason: "missing" }), HELLO_MS);
    const send = (message) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(message));

    const endSubscription = (id, error) => {
      const subscription = subscriptions.get(id);
      if (!subscription) return;
      subscriptions.delete(id);
      subscription.abort.abort();
      send({ type: "subscription_ended", subscriptionId: id, ...(error ? { error } : {}) });
    };

    async function subscribeThread(message) {
      const { subscriptionId: id, environmentId, threadId } = message;
      let status;
      try {
        status = await pairings.status(entry.user, environmentId);
      } catch (error) {
        endSubscription(id, error.code === "denied" ? { code: "denied", message: error.message, reason: "no_pairing" } : { code: "unavailable", message: "The paired server cannot be reached.", reason: "server_unavailable", target: CONTROLLER });
        return;
      }
      if (status.state !== "confirmed") {
        const reason = status.state === "changed" ? "server_changed" : "server_unavailable";
        endSubscription(id, status.state === "ended" ? { code: "interrupted", message: "The pairing ended.", reason: "access_revoked", target: CONTROLLER } : { code: "unavailable", message: "The paired server is not confirmed.", reason, target: CONTROLLER });
        return;
      }
      const subscription = subscriptions.get(id);
      if (!subscription) return;
      try {
        for await (const event of pairings.watch(entry.user, environmentId, subscription.abort.signal)) {
          // Subscribed only once the server's own stream is live, so no event falls between.
          if (event.ready) {
            send({ type: "subscribed", subscriptionId: id });
            continue;
          }
          if (threadId !== undefined && event.threadId !== threadId) continue;
          const message = { type: "event", subscriptionId: id, seq: subscription.seq + 1, event: { topic: "thread", environmentId, threadId: event.threadId, kind: event.kind, data: event.data } };
          // An item whose IDs the contract cannot carry is left out before it takes a number.
          if (!isApiValue("EventMessage", message)) continue;
          subscription.seq = message.seq;
          send(message);
        }
      } catch (error) {
        if (!subscription.abort.signal.aborted) log("events-watch-ended", { environmentId, message: error.message });
      }
      if (subscriptions.has(id)) endSubscription(id, { code: "interrupted", message: "The pairing ended or its server was lost.", reason: "access_revoked", target: CONTROLLER });
    }

    function onMessage(message) {
      if (message.type === "unsubscribe") return endSubscription(message.subscriptionId);
      if (subscriptions.has(message.subscriptionId)) return fail(socket, { code: "invalid_input", message: "That subscription ID is in use.", reason: "malformed_request" });
      subscriptions.set(message.subscriptionId, { abort: new AbortController(), seq: 0 });
      // No plugin is installed before the plugin work lands, so where plugins are active never
      // changes and an availability subscription receives no event until it does.
      if (message.topic === "availability") return send({ type: "subscribed", subscriptionId: message.subscriptionId });
      void subscribeThread(message);
    }

    socket.on("message", (data, binary) => {
      let message;
      try {
        message = binary ? undefined : JSON.parse(data.toString("utf8"));
      } catch {}
      if (!entry) {
        clearTimeout(helloTimer);
        if (!isApiValue("ClientHello", message)) return fail(socket, { code: "invalid_input", message: "The first message must be hello.", reason: "malformed_request" });
        if (!acceptsVersion(API_VERSION, message.apiVersion)) return fail(socket, { code: "unsupported_version", message: `This service speaks Kiroshi API ${API_VERSION}.`, reason: "api", supported: [API_VERSION] });
        const verified = accounts.verify(message.session);
        if (!verified.ok) return fail(socket, { code: "unauthenticated", message: "The Kiroshi session is not valid.", reason: verified.reason });
        entry = { key: verified.key, user: verified.user, timer: setTimeout(() => fail(socket, { code: "unauthenticated", message: "This Kiroshi session expired.", reason: "expired" }), Math.max(0, verified.expiresAtMs - Date.now())) };
        sessions.set(socket, entry);
        log("events-open", { user: verified.user.userId, open: sessions.size });
        return send({ type: "welcome", apiVersion: message.apiVersion });
      }
      if (!isApiValue("ClientMessage", message) || message.type === "hello") return fail(socket, { code: "invalid_input", message: "That message is not one the event WebSocket accepts.", reason: "malformed_request" });
      onMessage(message);
    });

    socket.on("close", () => {
      clearTimeout(helloTimer);
      if (entry) clearTimeout(entry.timer);
      for (const subscription of subscriptions.values()) subscription.abort.abort();
      if (sessions.delete(socket)) log("events-close", { open: sessions.size });
    });
  }

  return {
    handles: (pathname) => pathname === EVENTS_PATH,

    /** Answers an HTTP upgrade to the event WebSocket, after the same host and origin checks as the API. */
    upgrade(request, socket, head) {
      const host = (request.headers.host ?? "").toLowerCase();
      if (host !== origin.host.toLowerCase()) return refuseUpgrade(socket, 421, "Misdirected Request");
      if (!allowedCaller(request.headers, origin)) {
        log("request-refused", { url: request.url, reason: `origin ${request.headers.origin}` });
        return refuseUpgrade(socket, 403, "Forbidden");
      }
      server.handleUpgrade(request, socket, head, run);
    },

    close() {
      for (const socket of sessions.keys()) socket.terminate();
      for (const client of server.clients) client.terminate();
      return new Promise((done) => server.close(() => done()));
    },
  };
}
