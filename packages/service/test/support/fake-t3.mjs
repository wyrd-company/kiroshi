// Synthetic T3 Code servers for the service tests, behind the same connector interface the
// service uses with @wyrd-company/t3code-lib. Each server keeps single-use pairing tokens and the
// client sessions they were exchanged for, and answers as the stock server does when it is stopped,
// replaced by another environment or has revoked a session. The live check runs real servers.
import { randomUUID } from "node:crypto";

const httpError = (status, body) => Object.assign(new Error(`HTTP ${status}`), { name: "T3AuthError", status, body });
const networkError = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

export function createFakeServers() {
  const servers = new Map();
  const connections = new Set();

  const at = (serverUrl) => {
    const server = servers.get(serverUrl);
    if (!server?.up) throw networkError();
    return server;
  };

  const connector = {
    async descriptor(serverUrl) {
      const server = at(serverUrl);
      return { environmentId: server.descriptorEnvironmentId ?? server.environmentId, label: server.label, platform: { os: "linux", arch: "x64" }, serverVersion: "0.1.16" };
    },
    open({ serverUrl, store }) {
      const connection = { serverUrl, closed: false };
      connections.add(connection);
      const authorized = async () => {
        if (connection.closed) throw new Error("closed");
        const server = at(serverUrl);
        const credentials = await store.load();
        const session = server.sessions.get(credentials.accessToken);
        if (!session || !credentials.dpopKey) throw httpError(401, { code: "auth_invalid", reason: "invalid_token" });
        if (session.revoked) throw httpError(401, { code: "auth_invalid", reason: "invalid_token", credentialFailureReason: session.revoked });
        return { server, session };
      };
      return {
        async exchange(token, dpopKey) {
          const server = at(serverUrl);
          await server.exchanging;
          if (!server.tokens.delete(token)) throw httpError(401, { code: "auth_invalid", reason: "invalid_pairing_token" });
          const accessToken = `fake-${randomUUID()}`;
          const session = { sessionId: server.sessionIds.shift() ?? `session-${randomUUID()}`, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), revoked: false, proof: dpopKey.x };
          server.sessions.set(accessToken, session);
          await store.save({ accessToken, dpopKey, expiresAt: session.expiresAt, sessionMethod: "dpop-access-token" });
          return { access_token: accessToken };
        },
        environmentId: async () => (await authorized()).server.environmentId,
        session: async () => {
          const { session } = await authorized();
          return { authenticated: true, sessionId: session.sessionId, expiresAt: session.expiresAt };
        },
        authenticate: async () => {
          await authorized();
          return { ticket: "fake-ticket" };
        },
        readThread: async (threadId, signal) => {
          if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
          const { server, session } = await authorized();
          const thread = server.threads.get(threadId);
          return {
            environmentId: server.environmentId,
            threadId,
            sessionId: session.sessionId,
            ...(thread ?? { title: `Thread ${threadId}`, messages: [] }),
          };
        },
        threadCommand: async ({ threadId }, command, args, signal) => {
          if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
          const { server, session } = await authorized();
          if (args?.text === "/logout") throw Object.assign(httpError(403, { _tag: "EnvironmentAuthorizationError" }), { code: "insufficient_scope", requiredScope: "providers:manage" });
          const entry = { threadId, command, ...(args !== undefined ? { args } : {}), sessionId: session.sessionId, environmentId: server.environmentId };
          server.commands.push(entry);
          return { accepted: true, environmentId: server.environmentId, threadId, command };
        },
        async *watchThreads(signal) {
          const { server } = await authorized();
          const queue = [];
          let wake = null;
          let disconnected = false;
          const entry = {
            push(event) {
              queue.push(event);
              wake?.();
            },
            disconnect() {
              disconnected = true;
              wake?.();
            },
          };
          server.watchers.add(entry);
          yield { ready: true };
          const aborted = new Promise((done) => signal.addEventListener("abort", done, { once: true }));
          try {
            while (!signal.aborted && !connection.closed) {
              if (disconnected) throw networkError();
              if (queue.length === 0) await Promise.race([new Promise((done) => (wake = done)), aborted]);
              if (disconnected && !signal.aborted) throw networkError();
              while (queue.length > 0 && !signal.aborted) yield queue.shift();
            }
          } finally {
            server.watchers.delete(entry);
          }
        },
        async close() {
          connection.closed = true;
          connections.delete(connection);
        },
      };
    },
  };

  return {
    connector,
    /** Adds a running server. `descriptorEnvironmentId` makes its public descriptor claim another identity. */
    add(serverUrl, environmentId, { label = environmentId, descriptorEnvironmentId, sessionIds = [] } = {}) {
      servers.set(serverUrl, { environmentId, sessionIds: [...sessionIds], label, descriptorEnvironmentId, up: true, tokens: new Set(), sessions: new Map(), watchers: new Set(), threads: new Map(), commands: [] });
    },
    addThread(serverUrl, threadId, data) {
      servers.get(serverUrl).threads.set(threadId, data);
    },
    commands: (serverUrl) => [...servers.get(serverUrl).commands],
    /** Issues a single-use pairing link, as `t3 auth pairing create --base-url` prints it. */
    link(serverUrl) {
      const token = randomUUID();
      servers.get(serverUrl).tokens.add(token);
      return `${serverUrl}/pair#token=${token}`;
    },
    stop(serverUrl) {
      const server = servers.get(serverUrl);
      server.up = false;
      for (const watcher of [...server.watchers]) watcher.disconnect();
    },
    start: (serverUrl) => void (servers.get(serverUrl).up = true),
    /** Changes the environment ID a server reports, as if another server took its address. */
    replaceEnvironment(serverUrl, environmentId) {
      servers.get(serverUrl).environmentId = environmentId;
    },
    /** Revokes a session as the server's owner does with `t3 auth session revoke`, or lets it expire. */
    revoke(serverUrl, sessionId, reason = "session_revoked") {
      for (const session of servers.get(serverUrl).sessions.values()) if (session.sessionId === sessionId) session.revoked = reason;
    },
    /** Keeps the next exchanges of a pairing link waiting. Returns what lets them go on. */
    holdExchanges(serverUrl) {
      let release;
      servers.get(serverUrl).exchanging = new Promise((done) => (release = done));
      return release;
    },
    sessions: (serverUrl) => [...servers.get(serverUrl).sessions.values()],
    /** With `only`, one connection alone sees the event: the first to watch is 0. */
    emit: (serverUrl, event, { only } = {}) => [...servers.get(serverUrl).watchers].filter((_, index) => only === undefined || index === only).forEach((watcher) => watcher.push(event)),
    /** Connections the service holds open to a server. */
    open: (serverUrl) => [...connections].filter((connection) => connection.serverUrl === serverUrl).length,
  };
}
