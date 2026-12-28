// The outside services that plugins call with `connection.call`: where each one is, what it may be
// asked and with which credential. A service owner configures them, and no answer holds a credential.
import { join } from "node:path";

import { readRecord, writeRecord } from "../extensions/store.mjs";
import { DestinationError } from "../extensions/transport.mjs";

export const CONNECTIONS_FILE = "connections.json";
const CONNECTION_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export class HostOperationConfigError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "HostOperationConfigError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Creates the registry of external connections, which decides what each `connection.call` may reach. */
export function createConnections({ dir, pairingPolicy = null, log = () => {} }) {
  const connectionsFile = join(dir, CONNECTIONS_FILE);
  const connectionStore = readRecord(connectionsFile, { connections: {} });
  if (!connectionStore.connections || typeof connectionStore.connections !== "object" || Array.isArray(connectionStore.connections)) {
    connectionStore.connections = {};
  }
  const saveConnections = () => writeRecord(connectionsFile, connectionStore);
  const refusal = (message) => ({ ok: false, outcome: { error: { code: "denied", message, reason: "grant_missing" } } });

  /**
   * Validates destination URL against `pairingPolicy` when present.
   */
  const checkDestination = (url) => {
    const parsed = URL.parse(String(url ?? ""));
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      throw new HostOperationConfigError(400, "invalid_input", "Connection destination must be a valid http or https URL without embedded credentials.", { reason: "malformed_request" });
    }
    if (pairingPolicy) {
      try {
        pairingPolicy.authorizeUrl(parsed.href);
      } catch (error) {
        if (error instanceof DestinationError) {
          throw new HostOperationConfigError(403, "denied", error.message, { reason: error.reason });
        }
        throw error;
      }
    }
    return parsed.href;
  };

  /**
   * Authorizes a `connection.call` request and returns its one-shot execution authorization
   * (containing destination URL, action, payload, and credentials) or a caller-safe error.
   */
  const authorize = (input) => {
    const conn = connectionStore.connections[input.connection];
    if (!conn) {
      return refusal(`External connection \`${input.connection}\` is not configured.`);
    }
    if (!Array.isArray(conn.allowedActions) || !conn.allowedActions.includes(input.action)) {
      return refusal(`Action \`${input.action}\` is not allowed on connection \`${input.connection}\`.`);
    }
    try {
      checkDestination(conn.url);
    } catch {
      return refusal(`Destination for connection \`${input.connection}\` is not permitted by service policy.`);
    }
    return {
      ok: true,
      authorization: {
        kind: "connection.call",
        connection: conn.name,
        url: conn.url,
        action: input.action,
        payload: input.payload ?? null,
        headers: { ...(conn.headers ?? {}) },
        ...(conn.bearerToken ? { bearerToken: conn.bearerToken } : {}),
      },
    };
  };

  return {
    /** Registers or replaces a named external connection (owner-only). Credentials stay private on disk. */
    register(actor, { name, url, allowedActions, bearerToken, headers = {} } = {}) {
      if (!actor || actor.owner !== true) {
        throw new HostOperationConfigError(403, "denied", "Only a service owner can configure external connections.", { reason: "not_owner" });
      }
      if (typeof name !== "string" || !CONNECTION_NAME_PATTERN.test(name)) {
        throw new HostOperationConfigError(400, "invalid_input", "Connection `name` must be lowercase alphanumeric with . _ - (1..64 chars).", { reason: "malformed_request" });
      }
      const normalizedUrl = checkDestination(url);
      if (!Array.isArray(allowedActions) || allowedActions.length === 0 || allowedActions.some((a) => typeof a !== "string" || a.length === 0 || a.length > 128)) {
        throw new HostOperationConfigError(400, "invalid_input", "Provide a non-empty list of allowed action names.", { reason: "malformed_request" });
      }
      if (bearerToken !== undefined && typeof bearerToken !== "string") {
        throw new HostOperationConfigError(400, "invalid_input", "bearerToken must be a string when provided.", { reason: "malformed_request" });
      }
      const safeHeaders = {};
      if (headers && typeof headers === "object" && !Array.isArray(headers)) {
        for (const [k, v] of Object.entries(headers)) {
          if (typeof v === "string") safeHeaders[k] = v;
        }
      }
      connectionStore.connections[name] = {
        name,
        url: normalizedUrl,
        allowedActions: [...new Set(allowedActions)],
        ...(bearerToken !== undefined ? { bearerToken } : {}),
        headers: safeHeaders,
      };
      saveConnections();
      log("connection-configured", { owner: actor.userId, name, url: normalizedUrl, actions: connectionStore.connections[name].allowedActions.length });
      return {
        name,
        url: normalizedUrl,
        allowedActions: [...connectionStore.connections[name].allowedActions],
        hasCredentials: Boolean(bearerToken || Object.keys(safeHeaders).length > 0),
      };
    },

    /** Lists configured connections WITHOUT credentials or secret headers. */
    list() {
      return Object.values(connectionStore.connections)
        .map((conn) => ({
          name: conn.name,
          url: conn.url,
          allowedActions: [...conn.allowedActions],
          hasCredentials: Boolean(conn.bearerToken || Object.keys(conn.headers ?? {}).length > 0),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    /** Removes a configured connection (owner-only). */
    remove(actor, name) {
      if (!actor || actor.owner !== true) {
        throw new HostOperationConfigError(403, "denied", "Only a service owner can remove external connections.", { reason: "not_owner" });
      }
      if (!Object.hasOwn(connectionStore.connections, name)) {
        throw new HostOperationConfigError(404, "refused", `External connection \`${name}\` does not exist.`, { reason: "unknown_plugin", names: [name] });
      }
      delete connectionStore.connections[name];
      saveConnections();
      return { removed: name };
    },

    authorize,
  };
}
