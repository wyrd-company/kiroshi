// The outside services that plugins call with `connection.call`: where each one is, what it may be
// asked, by whom and with which credential. A service owner configures them, for every plugin or for the
// one that declares the connection, and no answer holds a credential.
import { join } from "node:path";

import { isApiValue, PLUGIN_ID_PATTERN } from "@wyrd-company/kiroshi-service-contract";

import { readRecord, writeRecord } from "../extensions/store.mjs";
import { DestinationError } from "../extensions/transport.mjs";

export const CONNECTIONS_FILE = "connections.json";
const CONNECTION_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

/** Whether a connection signs its calls, and whose calls it serves. */
const RULES = ["signed", "personOnly", "controllerOnly"];
/** Those that hold for a connection, from the manifest that declares it or from the record of a shared one. */
const rulesIn = (connection) => Object.fromEntries(RULES.filter((rule) => connection[rule] === true).map((rule) => [rule, true]));

export class HostOperationConfigError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "HostOperationConfigError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Why Kiroshi calls an address for nobody, for the owner who enters it. */
const NEVER_CALLED = {
  destination_invalid: "This is no address of a service. Enter one such as https://issues.example.com.",
  destination_unsafe: "Kiroshi never connects to this kind of address, such as a link-local one. Enter another address.",
  destination_self: "This is the address of Kiroshi itself. Enter the address of the service.",
};

/** What a call answers when its connection failed. An owner reads from it when the address is what is wrong. */
export function connectionFailure(name, error) {
  const failed = `External connection \`${name}\` failed to answer.`;
  if (!(error instanceof DestinationError)) return failed;
  return error.reason === "redirect_not_allowed" ? `External connection \`${name}\` answered with a redirect, which Kiroshi does not follow.` : `The address of external connection \`${name}\` leads to where Kiroshi never connects.`;
}

/** Kiroshi 0.4.0 and earlier kept a connection's credential as its `bearerToken`. */
const upgraded = ({ bearerToken, ...connection }) => (bearerToken ? { ...connection, credential: { value: bearerToken } } : connection);

/**
 * Creates the registry of external connections, which decides what each `connection.call` may reach.
 * - `secrets` keeps the credentials, as createStoredSecrets makes it.
 * - `manifestOf` gives the pinned manifest of an installed plugin, or null.
 */
export function createConnections({ dir, secrets, manifestOf = () => null, pairingPolicy = null, log = () => {} }) {
  const file = join(dir, CONNECTIONS_FILE);
  // A map, because a plugin names the connection it calls and can name one an object inherits.
  let connections = new Map(Object.entries(readRecord(file, {}).connections ?? {}).map(([name, connection]) => [name, upgraded(connection)]));

  /** Saves a connection, or removes it when it is undefined. It counts once it is on disk. */
  function save(name, connection) {
    const next = new Map(connections);
    if (connection === undefined) next.delete(name);
    else next.set(name, connection);
    writeRecord(file, { connections: Object.fromEntries(next) });
    connections = next;
  }

  let turn = Promise.resolve();
  /** One change at a time, because each reads what OpenBao holds before it writes there. */
  function inTurn(change) {
    const done = turn.then(change);
    turn = done.catch(() => {});
    return done;
  }

  const taken = (name, message) => new HostOperationConfigError(409, "refused", message, { reason: "connection_exists", names: [name] });

  /** The connection of a plugin, or the shared one when `pluginId` is undefined, or an error when the name belongs to the other kind. */
  function ownedBy(pluginId, name) {
    const connection = connections.get(name);
    if (connection === undefined || connection.pluginId === pluginId) return connection;
    if (connection.pluginId === undefined) throw taken(name, `The name \`${name}\` belongs to a connection that every plugin can call. An owner has to remove that one first.`);
    throw taken(name, `The connection \`${name}\` belongs to the plugin \`${connection.pluginId}\`. Remove that one first, or choose another name.`);
  }

  /** Saves a connection with another credential, with none when `entry` is null, or with the one it has. */
  const put = (next, entry) =>
    inTurn(async () => {
      const before = ownedBy(next.pluginId, next.name);
      let credential = before?.credential;
      if (entry === null) {
        await secrets.remove("connections", next.name, credential);
        credential = undefined;
      } else if (entry !== undefined) {
        const saveRecord = (record) => save(next.name, record === undefined ? before : { ...(before ?? { ...next, url: null }), credential: record });
        credential = await secrets.keep("connections", next.name, entry, credential, saveRecord);
      }
      save(next.name, { ...next, ...(credential && { credential }) });
      if (credential?.unused) save(next.name, { ...next, credential: await secrets.retire("connections", next.name, credential) });
    });

  const drop = (pluginId, name) =>
    inTurn(async () => {
      await secrets.remove("connections", name, ownedBy(pluginId, name)?.credential);
      save(name, undefined);
    });

  const refusal = (message) => ({ ok: false, outcome: { error: { code: "denied", message, reason: "grant_missing" } } });
  const malformed = (message) => new HostOperationConfigError(400, "invalid_input", message, { reason: "malformed_request" });
  const unknown = (reason, name, message) => new HostOperationConfigError(409, "refused", message, { reason, names: [name] });

  /** The connections that the pinned version of a plugin declares, by their full names. */
  const declaredBy = (pluginId) => new Map((manifestOf(pluginId)?.connections ?? []).map((declared) => [`${pluginId}.${declared.name}`, declared]));

  /** A connection a plugin declares, by its own name for it. */
  function declaration(pluginId, name) {
    if (manifestOf(pluginId) === null) throw unknown("unknown_plugin", pluginId, `Plugin \`${pluginId}\` is not installed.`);
    const fullName = `${pluginId}.${name}`;
    const declared = declaredBy(pluginId).get(fullName);
    if (declared === undefined) throw unknown("unknown_connection", fullName, `Plugin \`${pluginId}\` declares no connection \`${name}\`.`);
    return { fullName, declared };
  }

  /** A plugin's connection as the contract's `PluginConnection`. A shared one of the same name is none of it. */
  function shown(pluginId, fullName, declared) {
    const { name, title, actions, credential: needsCredential } = declared;
    const kept = connections.get(fullName);
    const connection = kept?.pluginId === pluginId ? kept : undefined;
    return { name, title, actions, needsCredential, url: connection?.url ?? null, credential: secrets.describe(connection?.credential), keepsCredential: secrets.destination("connections", fullName), ...rulesIn(declared) };
  }

  const actionsOf = ({ name, pluginId, allowedActions }) => (pluginId === undefined ? allowedActions : (declaredBy(pluginId).get(name)?.actions ?? []));
  const rulesOf = (connection) => rulesIn(connection.pluginId === undefined ? connection : (declaredBy(connection.pluginId).get(connection.name) ?? {}));
  /**
   * Whether calls on a connection carry its credential. A plugin's pinned version says so for its own
   * connections. A credential that is kept for one that declares none stays kept, and is neither read nor sent.
   */
  const takesCredential = (connection) => connection.pluginId === undefined || declaredBy(connection.pluginId).get(connection.name)?.credential === true;

  /** Why a connection does not serve a call as everything is now, or undefined when it does. */
  function unserved(connection, pluginId, action, { origin, place, hasPerson }) {
    const { signed, personOnly, controllerOnly } = rulesOf(connection);
    const named = `External connection \`${connection.name}\``;
    if (connection.pluginId !== undefined && connection.pluginId !== pluginId) return `${named} belongs to another plugin.`;
    if (!actionsOf(connection).includes(action)) return `Action \`${action}\` is not allowed on connection \`${connection.name}\`.`;
    if (connection.onlyPlugin !== undefined && connection.onlyPlugin !== pluginId) return `${named} serves only the plugin \`${connection.onlyPlugin}\`.`;
    if ((signed || personOnly) && origin() === null) return `${named} has to know who began this call. Kiroshi says so only when each plugin on the way asked for the next one by its name, as \`plugin.invoke:<plugin ID>\`, and the person allowed it.`;
    if (signed && !hasPerson) return `${named} is told whose call each one is, and no person began this one.`;
    if (personOnly && origin() !== "person") return `${named} serves only calls that a person began.`;
    if (controllerOnly && place !== "controller") return `${named} serves only calls that run on the Controller all the way.`;
    return undefined;
  }

  /**
   * Checks a connection's address and returns it as it is saved. An owner's own choice allows any that
   * `pairingPolicy` does not refuse in every case.
   */
  const checkDestination = (url) => {
    const parsed = URL.parse(String(url ?? ""));
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      throw malformed("Enter an address that starts with http:// or https:// and has no name or password in it.");
    }
    if (pairingPolicy) {
      try {
        pairingPolicy.forConnections.authorizeUrl(parsed.href);
      } catch (error) {
        if (error instanceof DestinationError) {
          throw new HostOperationConfigError(403, "denied", NEVER_CALLED[error.reason], { reason: error.reason });
        }
        throw error;
      }
    }
    return parsed.href;
  };

  /**
   * Authorizes a `connection.call` of a plugin and returns its one-shot execution authorization
   * (containing destination URL, action, payload, and credentials) or a caller-safe error. `begun` says
   * who began the call, as `origin()` finds it at this moment, whether it is a person's, and the `place` where it runs.
   */
  async function authorize(pluginId, input, begun = { origin: () => null, place: "server", hasPerson: false }) {
    const conn = connections.get(input.connection);
    if (!conn || conn.url === null) {
      return refusal(`External connection \`${input.connection}\` is not configured.`);
    }
    const reason = unserved(conn, pluginId, input.action, begun);
    if (reason !== undefined) return refusal(reason);
    try {
      checkDestination(conn.url);
    } catch {
      return refusal(`Destination for connection \`${input.connection}\` is not permitted by service policy.`);
    }
    let bearerToken;
    if (takesCredential(conn) && secrets.describe(conn.credential) !== null) {
      const read = await secrets.read("connections", conn.name, conn.credential).then((value) => ({ value }), (error) => ({ error }));
      // While OpenBao answered, an owner may have changed the address along with the credential.
      if (connections.get(input.connection) !== conn) return authorize(pluginId, input, begun);
      // An update of the plugin may have changed what its connection serves, and the person what they allow.
      const since = unserved(conn, pluginId, input.action, begun);
      if (since !== undefined) return refusal(since);
      // The update may also have dropped the credential, and then neither it nor a failed read counts.
      if (takesCredential(conn)) {
        if (read.error) {
          log("connection-credential-unreadable", { name: conn.name, message: read.error.message });
          return { ok: false, outcome: { error: { code: "backend_failed", message: `Kiroshi cannot read the credential of external connection \`${conn.name}\`.` } } };
        }
        bearerToken = read.value;
      }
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
        ...(bearerToken !== undefined ? { bearerToken } : {}),
        ...(rulesOf(conn).signed && { signed: true }),
      },
    };
  }

  /** Whether a connection belongs to a plugin that was removed, or whose version no longer declares it. */
  const isLeft = ({ name, pluginId }) => pluginId !== undefined && !declaredBy(pluginId).has(name);

  /** A configured connection without its credential and its headers. */
  const listed = (connection) => ({
    name: connection.name,
    ...(connection.pluginId !== undefined && { pluginId: connection.pluginId }),
    url: connection.url,
    allowedActions: [...actionsOf(connection)],
    hasCredentials: secrets.describe(connection.credential) !== null || Object.keys(connection.headers ?? {}).length > 0,
    ...rulesOf(connection),
    ...(connection.onlyPlugin !== undefined && { onlyPlugin: connection.onlyPlugin }),
  });

  return {
    /**
     * Registers or replaces a named external connection that every plugin can call (owner-only). Its
     * credential is a `bearerToken`, or a `credential` as the contract's `SecretEntry`. `onlyPlugin`
     * limits it to one plugin, `personOnly` to calls that a person began and `controllerOnly` to calls
     * that run on the Controller, and with `signed` the Controller states in each call who began it.
     */
    async register(actor, { name, url, allowedActions, bearerToken, credential = bearerToken ? { value: bearerToken } : null, headers = {}, onlyPlugin, ...more } = {}) {
      if (!actor || actor.owner !== true) {
        throw new HostOperationConfigError(403, "denied", "Only a service owner can configure external connections.", { reason: "not_owner" });
      }
      if (typeof name !== "string" || !CONNECTION_NAME_PATTERN.test(name)) {
        throw malformed("Connection `name` must be lowercase alphanumeric with . _ - (1..64 chars).");
      }
      const normalizedUrl = checkDestination(url);
      if (!Array.isArray(allowedActions) || allowedActions.length === 0 || allowedActions.some((a) => typeof a !== "string" || a.length === 0 || a.length > 128)) {
        throw malformed("Provide a non-empty list of allowed action names.");
      }
      if (bearerToken !== undefined && typeof bearerToken !== "string") {
        throw malformed("bearerToken must be a string when provided.");
      }
      if (credential !== null && !isApiValue("SecretEntry", credential)) {
        throw malformed("credential must be { value }, or { path, key } with an optional mount.");
      }
      for (const rule of RULES) if (more[rule] !== undefined && typeof more[rule] !== "boolean") throw malformed(`${rule} must be true or false when provided.`);
      if (onlyPlugin !== undefined && (typeof onlyPlugin !== "string" || onlyPlugin.length > 64 || !PLUGIN_ID_PATTERN.test(onlyPlugin))) throw malformed("onlyPlugin must be a plugin ID when provided.");
      const safeHeaders = {};
      if (headers && typeof headers === "object" && !Array.isArray(headers)) {
        for (const [k, v] of Object.entries(headers)) {
          if (typeof v === "string") safeHeaders[k] = v;
        }
      }
      await put({ name, url: normalizedUrl, allowedActions: [...new Set(allowedActions)], headers: safeHeaders, ...rulesIn(more), ...(onlyPlugin !== undefined && { onlyPlugin }) }, credential);
      log("connection-configured", { owner: actor.userId, name, url: normalizedUrl, actions: connections.get(name).allowedActions.length });
      return listed(connections.get(name));
    },

    /** Lists the connections that every plugin can call and, for an owner, those that a plugin left behind, WITHOUT credentials or secret headers. */
    list(actor) {
      return [...connections.values()]
        .filter((connection) => connection.url !== null && (connection.pluginId === undefined || (actor.owner === true && isLeft(connection))))
        .map(listed)
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    /** Removes a connection that every plugin can call, or one that a plugin left behind (owner-only). */
    async remove(actor, name) {
      if (!actor || actor.owner !== true) {
        throw new HostOperationConfigError(403, "denied", "Only a service owner can remove external connections.", { reason: "not_owner" });
      }
      const connection = connections.get(name);
      if (connection === undefined) {
        throw new HostOperationConfigError(404, "refused", `External connection \`${name}\` does not exist.`, { reason: "unknown_plugin", names: [name] });
      }
      await drop(isLeft(connection) ? connection.pluginId : undefined, name);
      log("connection-removed", { owner: actor.userId, name });
      return { removed: name };
    },

    /** What a plugin connects to, as the contract's `PluginConnectionList`. */
    ofPlugin(pluginId) {
      if (manifestOf(pluginId) === null) throw unknown("unknown_plugin", pluginId, `Plugin \`${pluginId}\` is not installed.`);
      return { pluginId, connections: [...declaredBy(pluginId)].map(([fullName, declared]) => shown(pluginId, fullName, declared)) };
    },

    /** Enters the address of a plugin's connection and, unless it stays as it is, its credential. The caller has checked for an owner. */
    async setOfPlugin(actor, pluginId, name, { url, credential }) {
      const { fullName, declared } = declaration(pluginId, name);
      const normalizedUrl = checkDestination(url);
      await put({ name: fullName, pluginId, url: normalizedUrl }, credential);
      log("connection-configured", { owner: actor.userId, name: fullName, url: normalizedUrl, actions: declared.actions.length });
      return shown(pluginId, fullName, declared);
    },

    /** Removes the address and the credential of a plugin's connection. The caller has checked for an owner. */
    async removeOfPlugin(actor, pluginId, name) {
      const { fullName, declared } = declaration(pluginId, name);
      await drop(pluginId, fullName);
      log("connection-removed", { owner: actor.userId, name: fullName });
      return shown(pluginId, fullName, declared);
    },

    authorize,
  };
}
