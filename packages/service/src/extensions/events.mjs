// The event WebSocket. A caller opens it at the `eventsUrl` the signed configuration asset names,
// sends `hello` with its API version and Kiroshi session, and gets `welcome`, or an `error` and a
// closed socket. The session is checked again when it ends: signing out or reaching its expiry
// closes every socket it authenticated. Thread subscriptions observe the server through the
// caller's own pairing, so a user receives events only from servers they paired.
import { acceptsVersion, API_VERSION, decideSubscription, deliverDataEvent, deliverPluginsEvent, isApiValue } from "@wyrd-company/kiroshi-service-contract";
import { WebSocketServer } from "ws";

import { allowedCaller } from "./api.mjs";

export const EVENTS_PATH = "/ws";
/** Node.js clamps setTimeout delays above 2^31 - 1 ms (~24.85 days) to 1 ms. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const HELLO_MS = 10_000;
/** Writes to the same data this close together are one change. */
const DATA_CHANGE_MS = 50;
const CONTROLLER = { kind: "controller" };

/**
 * Schedules `onExpire` at `deadlineMs` using bounded `setTimeout` steps so configured session
 * lifetimes up to 30 days never overflow Node's 32-bit timer limit.
 */
export function scheduleExpiry(deadlineMs, onExpire, { clock = Date.now, maxDelayMs = MAX_TIMEOUT_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer = null;
  let cancelled = false;
  const arm = () => {
    if (cancelled) return;
    const remaining = deadlineMs - clock();
    if (remaining <= 0) {
      timer = null;
      onExpire();
      return;
    }
    const delay = Math.min(remaining, maxDelayMs);
    timer = setTimer(() => {
      timer = null;
      arm();
    }, delay);
    timer?.unref?.();
  };
  arm();
  return {
    cancel() {
      cancelled = true;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
  };
}

const refuseUpgrade = (socket, status, reason) => {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

export function createEvents({ origin, accounts, pairings, agents = null, log = () => {} }) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const sessions = new Map();
  const agentSubs = new Set();
  const availabilitySubs = new Set();
  const configurationSubs = new Set();
  const pluginsSubs = new Set();
  const serversSubs = new Set();
  const dataSubs = new Set();
  const dataChanges = new Map();
  let dataReader = null;
  const threadEventListeners = new Set();
  let availabilityProvider = null;
  let configurationProvider = null;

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
      if (subscription.agentSub) agentSubs.delete(subscription.agentSub);
      if (subscription.availabilitySub) availabilitySubs.delete(subscription.availabilitySub);
      if (subscription.configurationSub) configurationSubs.delete(subscription.configurationSub);
      if (subscription.pluginsSub) pluginsSubs.delete(subscription.pluginsSub);
      if (subscription.serversSub) serversSubs.delete(subscription.serversSub);
      if (subscription.dataSub) dataSubs.delete(subscription.dataSub);
      subscription.abort.abort();
      send({ type: "subscription_ended", subscriptionId: id, ...(error ? { error } : {}) });
    };

    async function subscribeThread(message) {
      const { subscriptionId: id, environmentId, threadId } = message;
      const record = pairings.findForUser?.(entry.user, environmentId);
      if (record && (record.holder ?? "controller") !== "controller" && agents) {
        const readinessReason = agents.readiness(record.holder);
        if (readinessReason !== null) {
          endSubscription(id, {
            code: "unavailable",
            message: "The server's Kiroshi Agent is not ready.",
            reason: readinessReason,
            target: { kind: "server", environmentId },
          });
          return;
        }
        if (threadId !== undefined && !agents.supportsThreadId(record.holder, threadId)) {
          endSubscription(id, {
            code: "unavailable",
            message: "The server's Kiroshi Agent does not support this thread ID.",
            reason: "incompatible",
            target: { kind: "server", environmentId },
          });
          return;
        }
        const subscription = subscriptions.get(id);
        if (!subscription) return;
        const agentSub = {
          id,
          userId: entry.user.userId,
          environmentId,
          pairingId: record.pairingId,
          threadId,
          deliver(threadEvent) {
            if (!subscriptions.has(id)) return;
            if (threadId !== undefined && threadEvent.threadId !== threadId) return;
            const outbound = { type: "event", subscriptionId: id, seq: subscription.seq + 1, event: threadEvent };
            if (!isApiValue("EventMessage", outbound, entry.apiVersion)) return;
            subscription.seq = outbound.seq;
            send(outbound);
          },
          end(error) {
            endSubscription(id, error);
          },
        };
        subscription.agentSub = agentSub;
        agentSubs.add(agentSub);
        send({ type: "subscribed", subscriptionId: id });
        return;
      }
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
      let ready = false;
      let endCode = "interrupted";
      let endReason = "server_lost";
      let endMessage = "The paired server disconnected.";
      try {
        for await (const event of pairings.watch(entry.user, environmentId, subscription.abort.signal)) {
          // Subscribed only once the server's own stream is live, so no event falls between.
          if (event.ready) {
            ready = true;
            send({ type: "subscribed", subscriptionId: id });
            continue;
          }
          if (threadId !== undefined && event.threadId !== threadId) continue;
          const message = { type: "event", subscriptionId: id, seq: subscription.seq + 1, event: { topic: "thread", environmentId, threadId: event.threadId, kind: event.kind, data: event.data } };
          // An item whose IDs the contract cannot carry is left out before it takes a number.
          if (!isApiValue("EventMessage", message, entry.apiVersion)) continue;
          subscription.seq = message.seq;
          send(message);
        }
      } catch (error) {
        if (!subscription.abort.signal.aborted) {
          const reason = error?.details?.reason;
          if (reason === "access_revoked") {
            endCode = "interrupted";
            endReason = "access_revoked";
            endMessage = "The pairing ended.";
          } else if (!ready) {
            endCode = "unavailable";
            endReason = "server_unavailable";
            endMessage = "The paired server cannot be reached.";
          } else {
            endCode = "interrupted";
            endReason = "server_lost";
            endMessage = "The paired server disconnected.";
          }
          log("events-watch-ended", { environmentId, reason: endReason, message: error.message });
        }
      }
      if (subscriptions.has(id)) {
        if (!ready && endCode === "interrupted" && endReason === "server_lost") {
          endCode = "unavailable";
          endReason = "server_unavailable";
          endMessage = "The paired server cannot be reached.";
        }
        endSubscription(id, { code: endCode, message: endMessage, reason: endReason, target: CONTROLLER });
      }
    }

    function onMessage(message) {
      if (message.type === "unsubscribe") return endSubscription(message.subscriptionId);
      if (subscriptions.has(message.subscriptionId)) return fail(socket, { code: "invalid_input", message: "That subscription ID is in use.", reason: "malformed_request" });
      if (message.topic === "configuration" || message.topic === "plugins" || message.topic === "data" || message.topic === "servers") {
        const model = agents?.getControllerModel?.(entry.user.userId) ?? {
          revision: 0,
          owners: [],
          controller: { runtime: undefined, reach: ["controller"], active: [] },
          confirmedReach: {},
          plugins: [],
          policies: [],
          bindings: [],
          agents: [],
          pairings: [],
          sessions: [],
        };
        const decision = decideSubscription(
          model,
          {
            kind: entry.kind,
            userId: entry.user.userId,
            authentication: "ok",
            enabled: [],
            pairings: pairings.contractPairingsForUser(entry.user.userId),
          },
          message,
          { apiVersion: entry.apiVersion },
        );
        if (decision.outcome === "error") {
          send({ type: "subscription_ended", subscriptionId: message.subscriptionId, error: decision.error });
          return;
        }
      }
      const sub = { abort: new AbortController(), seq: 0 };
      subscriptions.set(message.subscriptionId, sub);
      if (message.topic === "availability") {
        const currentView = availabilityProvider ? availabilityProvider(entry.user) : null;
        const availSub = {
          id: message.subscriptionId,
          user: entry.user,
          lastSerialized: currentView ? JSON.stringify(currentView.plugins) : null,
          push(view, force = false) {
            if (!subscriptions.has(message.subscriptionId)) return;
            const serialized = JSON.stringify(view.plugins);
            // A service owner's page shows every Agent, also those whose plugins the owner cannot use.
            if (!force && !entry.user.owner && serialized === availSub.lastSerialized) return;
            availSub.lastSerialized = serialized;
            const outbound = {
              type: "event",
              subscriptionId: message.subscriptionId,
              seq: sub.seq + 1,
              event: { topic: "availability", revision: view.revision, plugins: view.plugins },
            };
            if (!isApiValue("EventMessage", outbound, entry.apiVersion)) return;
            sub.seq = outbound.seq;
            send(outbound);
          },
        };
        sub.availabilitySub = availSub;
        availabilitySubs.add(availSub);
        return send({ type: "subscribed", subscriptionId: message.subscriptionId });
      }
      if (message.topic === "configuration") {
        const configSub = {
          user: entry.user,
          push(revisions) {
            const outbound = { type: "event", subscriptionId: message.subscriptionId, seq: sub.seq + 1, event: { topic: "configuration", ...revisions } };
            if (!isApiValue("EventMessage", outbound, entry.apiVersion)) return;
            sub.seq = outbound.seq;
            send(outbound);
          },
        };
        sub.configurationSub = configSub;
        configurationSubs.add(configSub);
        return send({ type: "subscribed", subscriptionId: message.subscriptionId });
      }
      if (message.topic === "plugins") {
        sub.pluginsSub = {
          user: entry.user,
          push(event) {
            // A newer version is for service owners alone, so another person's window gets nothing to number.
            const [outbound] = deliverPluginsEvent([{ subscriptionId: message.subscriptionId, owner: entry.user.owner, seq: sub.seq }], event).messages;
            if (outbound === undefined) return;
            sub.seq = outbound.seq;
            send(outbound);
          },
        };
        pluginsSubs.add(sub.pluginsSub);
        return send({ type: "subscribed", subscriptionId: message.subscriptionId });
      }
      if (message.topic === "data") {
        sub.dataSub = {
          user: entry.user,
          push(reader, pluginId, scope) {
            const [outbound] = deliverDataEvent([{ subscriptionId: message.subscriptionId, userId: entry.user.userId, ...reader, seq: sub.seq }], pluginId, scope).messages;
            if (outbound === undefined) return;
            sub.seq = outbound.seq;
            send(outbound);
          },
        };
        dataSubs.add(sub.dataSub);
        return send({ type: "subscribed", subscriptionId: message.subscriptionId });
      }
      if (message.topic === "servers") {
        sub.serversSub = {
          push(event) {
            const outbound = { type: "event", subscriptionId: message.subscriptionId, seq: sub.seq + 1, event: { topic: "servers", ...event } };
            if (!isApiValue("EventMessage", outbound, entry.apiVersion)) return;
            sub.seq = outbound.seq;
            send(outbound);
          },
        };
        serversSubs.add(sub.serversSub);
        return send({ type: "subscribed", subscriptionId: message.subscriptionId });
      }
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
        entry = {
          kind: verified.kind ?? "user",
          key: verified.key,
          apiVersion: message.apiVersion,
          user: verified.user,
          expiry: scheduleExpiry(verified.expiresAtMs, () => fail(socket, { code: "unauthenticated", message: "This Kiroshi session expired.", reason: "expired" })),
        };
        sessions.set(socket, entry);
        log("events-open", { user: verified.user.userId, open: sessions.size });
        return send({ type: "welcome", apiVersion: message.apiVersion });
      }
      if (!isApiValue("ClientMessage", message, entry.apiVersion) || message.type === "hello") return fail(socket, { code: "invalid_input", message: "That message is not one the event WebSocket accepts.", reason: "malformed_request" });
      onMessage(message);
    });

    socket.on("close", () => {
      clearTimeout(helloTimer);
      if (entry) entry.expiry.cancel();
      for (const subscription of subscriptions.values()) {
        if (subscription.agentSub) agentSubs.delete(subscription.agentSub);
        if (subscription.availabilitySub) availabilitySubs.delete(subscription.availabilitySub);
        if (subscription.configurationSub) configurationSubs.delete(subscription.configurationSub);
        if (subscription.pluginsSub) pluginsSubs.delete(subscription.pluginsSub);
        if (subscription.serversSub) serversSubs.delete(subscription.serversSub);
        if (subscription.dataSub) dataSubs.delete(subscription.dataSub);
        subscription.abort.abort();
      }
      if (sessions.delete(socket)) log("events-close", { open: sessions.size });
    });
  }

  return {
    handles: (pathname) => pathname === EVENTS_PATH,

    /** One person may have several windows connected to the Controller. */
    connectedUsers: () => new Set(Array.from(sessions.values(), ({ user }) => user.userId)),

    /** Registers a callback computing each user's current availability view. */
    attachAvailabilityProvider(provider) {
      availabilityProvider = provider;
    },

    /** Registers a callback returning the revisions a `configuration` event carries for a user. */
    attachConfigurationProvider(provider) {
      configurationProvider = provider;
    },

    /** Tells one user's configuration subscribers, or everyone's when `userId` is omitted, to reload their configuration. */
    notifyConfigurationChanged(userId = null) {
      if (!configurationProvider) return;
      for (const sub of [...configurationSubs]) {
        if (userId !== null && sub.user.userId !== userId) continue;
        sub.push(configurationProvider(sub.user));
      }
    },

    /** Tells everyone who watches the installed plugins that one of them changed, or service owners alone when that is for them. */
    notifyPluginChanged(pluginId, change, userId) {
      for (const sub of [...pluginsSubs]) {
        if (userId === undefined || sub.user.userId === userId || sub.user.owner) sub.push({ topic: "plugins", pluginId, change });
      }
    },

    /** Tells the service owners who watch the servers that one of them, or the update of all of them, went on. */
    notifyServersChanged(event) {
      for (const sub of [...serversSubs]) sub.push(event);
    },

    /** Registers a callback returning a user's pairings and `isOn(pluginId)`, which decide whose data their windows hear of. */
    attachDataReader(reader) {
      dataReader = reader;
    },

    /** Tells the windows of everyone who may read it that a plugin's data changed. It starts no worker, stores nothing, and asks nothing about people it cannot concern. */
    notifyDataChanged(pluginId, scope) {
      // A window that subscribes from now on reads once it is subscribed.
      if (!dataReader || dataSubs.size === 0) return;
      const key = JSON.stringify([pluginId, scope]);
      if (dataChanges.has(key)) return;
      const timer = setTimeout(() => {
        dataChanges.delete(key);
        const readers = new Map();
        for (const sub of [...dataSubs]) {
          const { userId } = sub.user;
          if (scope.userId !== undefined && scope.userId !== userId) continue;
          if (!readers.has(userId)) readers.set(userId, dataReader(sub.user));
          sub.push(readers.get(userId), pluginId, scope);
        }
      }, DATA_CHANGE_MS);
      dataChanges.set(key, timer);
    },

    /** Notifies affected availability subscribers (or all when `userId` is omitted) whose visible active targets changed. */
    notifyAvailabilityChanged(userId = null, { force = false } = {}) {
      if (!availabilityProvider) return;
      for (const sub of [...availabilitySubs]) {
        if (userId !== null && sub.user.userId !== userId) continue;
        const view = availabilityProvider(sub.user);
        if (view) sub.push(view, force);
      }
    },

    /** Registers an internal listener for Agent-forwarded thread events (used by server-side triggers). */
    onThreadEvent(listener) {
      threadEventListeners.add(listener);
      return () => threadEventListeners.delete(listener);
    },

    /** A server event can start a trigger without any pairings. Each subscriber still needs their own live pairing. */
    deliverAgentThreadEvent(pairingId, threadEvent, agentId) {
      const { environmentId } = threadEvent;
      if (pairingId !== undefined && pairings.getById?.(pairingId)?.environmentId !== environmentId) return;
      for (const sub of [...agentSubs]) {
        if (sub.environmentId !== environmentId || (pairingId !== undefined && sub.pairingId !== pairingId)) continue;
        const pairing = pairings.getById?.(sub.pairingId);
        if (pairing?.holder === agentId && pairing.userId === sub.userId && pairing.environmentId === environmentId) sub.deliver(threadEvent);
      }
      for (const listener of [...threadEventListeners]) {
        try {
          listener({ environmentId, pairingId, event: threadEvent });
        } catch {}
      }
    },

    /** Ends active Agent thread subscriptions when their Agent or server is lost. */
    notifyHolderLost(environmentId, reason) {
      for (const sub of [...agentSubs]) {
        if (sub.environmentId === environmentId) {
          sub.end({ code: "interrupted", message: "The server's events stopped.", reason, target: { kind: "server", environmentId } });
        }
      }
    },

    /** Ends active Agent thread subscriptions when a user's pairing ends. */
    notifyPairingEnded(pairingId) {
      for (const sub of [...agentSubs]) {
        if (sub.pairingId === pairingId) {
          sub.end({ code: "interrupted", message: "Your access to this server's events ended.", reason: "access_revoked", target: { kind: "server", environmentId: sub.environmentId } });
        }
      }
    },

    /** Answers an HTTP upgrade to the event WebSocket, after the same host and origin checks as the API. */
    upgrade(request, socket, head) {
      const host = (request.headers.host ?? "").toLowerCase();
      if (host !== origin.host.toLowerCase()) return refuseUpgrade(socket, 421, "Misdirected Request");
      if (!allowedCaller(request, origin)) {
        log("request-refused", { url: request.url, reason: `origin ${request.headers.origin}` });
        return refuseUpgrade(socket, 403, "Forbidden");
      }
      server.handleUpgrade(request, socket, head, run);
    },

    close() {
      for (const timer of dataChanges.values()) clearTimeout(timer);
      for (const socket of sessions.keys()) socket.terminate();
      for (const client of server.clients) client.terminate();
      return new Promise((done) => server.close(() => done()));
    },
  };
}
