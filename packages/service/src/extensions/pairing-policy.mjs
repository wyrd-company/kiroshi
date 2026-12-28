// Direct pairing destination authorization policy. Uses only Node.js built-ins so configuration
// validation runs without loading the extension component's npm dependencies.
//
// Shared Controllers fail closed: they connect only to exact operator-configured origins. Personal
// loopback Controllers allow local loopback origins by default (excluding self) plus any explicitly
// configured origins for private or remote deployments.
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

import { isLoopbackHost } from "../origin.mjs";

const BARE_ORIGIN = /^https?:\/\/[^\s\\/?#@]+\/?$/iu;

/** An error raised when a pairing destination or transport violates policy. */
export class DestinationError extends Error {
  constructor(reason, message) {
    super(message);
    this.code = "denied";
    this.reason = reason;
  }
}

const stripBrackets = (host) => host.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.+$/u, "");
const portOf = (url) => Number(url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80));

function parseIpv4Bytes(address) {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => (/^(0|[1-9]\d{0,2})$/u.test(part) ? Number(part) : -1));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

/** Parses an IPv6 literal (without brackets) into 16 bytes, or null if invalid or carrying a zone ID. */
function parseIpv6Bytes(address) {
  if (address.includes("%")) return null;
  let text = address.toLowerCase();
  const lastColon = text.lastIndexOf(":");
  if (lastColon === -1) return null;
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Bytes(tail);
    if (!v4) return null;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : halves[0].split(":");
  const right = halves.length === 2 && halves[1] !== "" ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const groups = halves.length === 1 ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/u.test(groups[i])) return null;
    const value = Number.parseInt(groups[i], 16);
    bytes[i * 2] = value >>> 8;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function classifyIpv4Bytes(b) {
  if (b[0] === 0) return { kind: "unsafe", reason: "unspecified" };
  if (b[0] === 127) return { kind: "loopback", canonical: `${b[0]}.${b[1]}.${b[2]}.${b[3]}` };
  if (b[0] === 169 && b[1] === 254) return { kind: "unsafe", reason: "link_local" };
  if (b[0] >= 224 && b[0] <= 239) return { kind: "unsafe", reason: "multicast" };
  if (b[0] >= 240) return { kind: "unsafe", reason: "broadcast_or_reserved" };
  return { kind: "unicast", canonical: `${b[0]}.${b[1]}.${b[2]}.${b[3]}` };
}

const isZeroSlice = (bytes, start, end) => {
  for (let i = start; i < end; i += 1) if (bytes[i] !== 0) return false;
  return true;
};

/**
 * Classifies an IP literal into `loopback`, `unicast`, or `unsafe` (with reason). Handles IPv4,
 * IPv6, IPv4-mapped (`::ffff:0:0/96`), IPv4-translated (`::ffff:0:0:0/96`), NAT64 (`64:ff9b::/96`),
 * 6to4 (`2002::/16`), deprecated IPv4-compatible (`::/96`), link-local, metadata, multicast,
 * broadcast, unspecified and zone-scoped literals.
 */
export function classifyIpAddress(raw) {
  const host = stripBrackets(String(raw ?? ""));
  if (host.includes("%")) return { kind: "unsafe", reason: "zone_id" };
  const family = isIP(host);
  if (family === 4) {
    const v4 = parseIpv4Bytes(host);
    return v4 ? classifyIpv4Bytes(v4) : { kind: "unsafe", reason: "invalid_ip" };
  }
  if (family !== 6) return null;
  const b = parseIpv6Bytes(host);
  if (!b) return { kind: "unsafe", reason: "invalid_ip" };

  if (isZeroSlice(b, 0, 12)) {
    if (b[12] === 0 && b[13] === 0 && b[14] === 0 && b[15] === 0) return { kind: "unsafe", reason: "unspecified" };
    if (b[12] === 0 && b[13] === 0 && b[14] === 0 && b[15] === 1) return { kind: "loopback", canonical: "::1" };
    return { kind: "unsafe", reason: "deprecated_ipv4_compatible" };
  }
  if (isZeroSlice(b, 0, 10) && b[10] === 0xff && b[11] === 0xff) {
    return classifyIpv4Bytes([b[12], b[13], b[14], b[15]]);
  }
  if (isZeroSlice(b, 0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) {
    return classifyIpv4Bytes([b[12], b[13], b[14], b[15]]);
  }
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && isZeroSlice(b, 4, 12)) {
    return classifyIpv4Bytes([b[12], b[13], b[14], b[15]]);
  }
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return { kind: "unsafe", reason: "link_local" };
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return { kind: "unsafe", reason: "site_local" };
  if (b[0] === 0xff) return { kind: "unsafe", reason: "multicast" };
  if (b[0] === 0xfd && b[1] === 0x00 && b[2] === 0x0e && b[3] === 0xc2 && isZeroSlice(b, 4, 14) && b[14] === 0x02 && b[15] === 0x54) {
    return { kind: "unsafe", reason: "metadata" };
  }
  if (b[0] === 0x20 && b[1] === 0x02) {
    const embedded = classifyIpv4Bytes([b[2], b[3], b[4], b[5]]);
    if (embedded.kind !== "unicast") return { kind: "unsafe", reason: `6to4_${embedded.reason ?? embedded.kind}` };
  }
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return { kind: "unsafe", reason: "teredo" };
  const isUla = (b[0] & 0xfe) === 0xfc;
  const isGlobal = (b[0] & 0xe0) === 0x20;
  if (!isUla && !isGlobal) return { kind: "unsafe", reason: "reserved_ipv6" };
  return { kind: "unicast", canonical: host };
}

/**
 * Validates one operator-configured pairing origin. Must be a bare http or https origin with no
 * path, query, hash, credentials, port 0, unsafe IP literal or self origin.
 */
export function parsePairingOrigin(value, selfOrigin) {
  if (typeof value !== "string" || !BARE_ORIGIN.test(value)) {
    throw new Error(`${JSON.stringify(value)} is not a bare http or https origin (such as "https://t3.example.lan:3773").`);
  }
  const url = URL.parse(value);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.port === "0") {
    throw new Error(`${JSON.stringify(value)} is not a valid pairing origin.`);
  }
  const host = stripBrackets(url.hostname);
  if (!host || host.includes("%")) throw new Error(`${JSON.stringify(value)} has an invalid host.`);
  const ip = classifyIpAddress(host);
  if (ip?.kind === "unsafe") throw new Error(`${JSON.stringify(value)} names an unsafe address (${ip.reason}).`);
  if (selfOrigin && url.origin === selfOrigin.origin) {
    throw new Error(`${JSON.stringify(value)} names this Kiroshi service itself and cannot be a pairing destination.`);
  }
  return url.origin;
}

const isWildcardAddress = (host) => {
  const normalized = stripBrackets(host ?? "");
  return normalized === "0.0.0.0" || normalized === "::";
};

function localInterfaceAddresses(getInterfaces = networkInterfaces) {
  const addresses = new Set(["127.0.0.1", "::1"]);
  try {
    for (const entries of Object.values(getInterfaces())) {
      for (const entry of entries ?? []) {
        const classified = classifyIpAddress(entry.address);
        if (classified?.canonical) addresses.add(classified.canonical);
      }
    }
  } catch {}
  return addresses;
}

/**
 * Builds the pairing destination policy for this Controller.
 *
 * - `origin`: the Controller's external URL.
 * - `listen`: configured `{ host, port }`, or null.
 * - `boundAddress`: optional `() => ({ address, port } | null)` returning the live bound socket.
 * - `allowedOrigins`: exact normalized origins from `--pairing-origins`.
 * - `resolver`: optional async `(hostname) => Array<{ address, family }>` for deterministic tests.
 */
export function createPairingPolicy({ origin, listen = null, boundAddress = () => null, allowedOrigins = [], resolver = null, getInterfaces = networkInterfaces }) {
  const personalLoopback = isLoopbackHost(origin.hostname);
  const allowed = new Set(allowedOrigins.map((entry) => parsePairingOrigin(entry, origin)));
  const selfOriginPort = portOf(origin);

  const selfBindings = () => {
    const bindings = [];
    if (listen) bindings.push({ host: stripBrackets(listen.host), port: listen.port });
    const bound = boundAddress();
    if (bound && typeof bound.port === "number" && bound.port > 0) {
      bindings.push({ host: stripBrackets(bound.address ?? ""), port: bound.port });
    }
    return bindings;
  };

  const isSelfUrl = (url) => {
    if (url.origin === origin.origin) return true;
    const host = stripBrackets(url.hostname);
    const port = portOf(url);
    const ip = classifyIpAddress(host);
    const hostIsLoopback = host === "localhost" || ip?.kind === "loopback";
    if (personalLoopback && hostIsLoopback && port === selfOriginPort) return true;
    for (const binding of selfBindings()) {
      if (binding.port !== port) continue;
      if (isWildcardAddress(binding.host)) {
        if (hostIsLoopback) return true;
        if (ip?.canonical && localInterfaceAddresses(getInterfaces).has(ip.canonical)) return true;
      } else {
        const bindIp = classifyIpAddress(binding.host);
        if (hostIsLoopback && (binding.host === "localhost" || bindIp?.kind === "loopback")) return true;
        if (ip?.canonical && bindIp?.canonical && ip.canonical === bindIp.canonical) return true;
      }
    }
    return false;
  };

  const isSelfResolved = (classified, port) => {
    if (personalLoopback && classified.kind === "loopback" && port === selfOriginPort) return true;
    for (const binding of selfBindings()) {
      if (binding.port !== port) continue;
      if (isWildcardAddress(binding.host)) {
        if (classified.kind === "loopback") return true;
        if (classified.canonical && localInterfaceAddresses(getInterfaces).has(classified.canonical)) return true;
      } else {
        const bindIp = classifyIpAddress(binding.host);
        if (classified.kind === "loopback" && (binding.host === "localhost" || bindIp?.kind === "loopback")) return true;
        if (classified.canonical && bindIp?.canonical && classified.canonical === bindIp.canonical) return true;
      }
    }
    return false;
  };

  /**
   * Authorizes a target HTTP/HTTPS/WS/WSS URL before any DNS lookup or socket connection. `isListed` says
   * that its origin is allowed as one of `allowedOrigins` is.
   * Returns `{ url, httpUrl, expectLoopback, port }` or throws `DestinationError`.
   */
  function authorize(rawUrl, isListed) {
    const url = rawUrl instanceof URL ? new URL(rawUrl.href) : URL.parse(String(rawUrl ?? ""));
    if (!url || !["http:", "https:", "ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.port === "0") {
      throw new DestinationError("destination_invalid", "The pairing destination URL is not valid.");
    }
    const httpUrl = new URL(url.href);
    if (httpUrl.protocol === "ws:") httpUrl.protocol = "http:";
    if (httpUrl.protocol === "wss:") httpUrl.protocol = "https:";

    const host = stripBrackets(httpUrl.hostname);
    if (!host || host.includes("%")) throw new DestinationError("destination_invalid", "The pairing destination host is not valid.");

    const ip = classifyIpAddress(host);
    if (ip?.kind === "unsafe") {
      throw new DestinationError("destination_unsafe", `The pairing destination ${httpUrl.origin} uses a disallowed address (${ip.reason}).`);
    }
    if (isSelfUrl(httpUrl)) {
      throw new DestinationError("destination_self", "A Kiroshi service cannot pair with itself.");
    }

    const hostIsLoopback = host === "localhost" || ip?.kind === "loopback";
    if (!isListed && !allowed.has(httpUrl.origin) && !(personalLoopback && hostIsLoopback)) {
      throw new DestinationError(
        "destination_not_allowed",
        personalLoopback
          ? `The pairing destination ${httpUrl.origin} is not allowed. Personal loopback Controllers allow loopback servers by default; configure --pairing-origins to permit other origins.`
          : `The pairing destination ${httpUrl.origin} is not in this Controller's configured --pairing-origins.`,
      );
    }

    return { url, httpUrl, expectLoopback: hostIsLoopback, port: portOf(httpUrl) };
  }

  /** Validates one resolved IP address for an authorized target. */
  function validateResolvedAddress(address, { expectLoopback, port, httpUrl }) {
    const classified = classifyIpAddress(address);
    if (!classified || classified.kind === "unsafe") {
      throw new DestinationError("destination_unsafe", `The pairing destination ${httpUrl.origin} resolved to a disallowed address.`);
    }
    if (expectLoopback && classified.kind !== "loopback") {
      throw new DestinationError("destination_unsafe", `The loopback pairing destination ${httpUrl.origin} resolved to a non-loopback address.`);
    }
    if (!expectLoopback && classified.kind === "loopback") {
      throw new DestinationError("destination_unsafe", `The non-loopback pairing destination ${httpUrl.origin} resolved to a loopback address.`);
    }
    if (isSelfResolved(classified, port)) {
      throw new DestinationError("destination_self", `The pairing destination ${httpUrl.origin} resolved to this Kiroshi service itself.`);
    }
    return classified;
  }

  /**
   * Custom `lookup` function for `http.request`, `https.request`, `net.connect` and `ws`.
   * Resolves DNS once, validates every returned address against policy and self-bindings, and
   * returns the exact validated addresses to the socket so there is no second lookup race.
   */
  function createLookup(authorized) {
    return (hostname, options, callback) => {
      const done = typeof options === "function" ? options : callback;
      const opts = typeof options === "function" ? {} : (options ?? {});
      const resolveHost = () => {
        if (resolver) return Promise.resolve(resolver(hostname, opts));
        return new Promise((resolve, reject) => {
          dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
            if (error) reject(error);
            else resolve(addresses);
          });
        });
      };
      resolveHost().then(
        (entries) => {
          if (!Array.isArray(entries) || entries.length === 0) {
            done(new DestinationError("destination_invalid", `Could not resolve ${hostname}.`));
            return;
          }
          const validated = [];
          try {
            for (const entry of entries) {
              const address = typeof entry === "string" ? entry : entry.address;
              const family = typeof entry === "string" ? isIP(entry) : (entry.family || isIP(entry.address));
              validateResolvedAddress(address, authorized);
              if (!opts.family || opts.family === family) validated.push({ address, family });
            }
          } catch (error) {
            done(error);
            return;
          }
          if (validated.length === 0) {
            done(new DestinationError("destination_invalid", `No matching address family resolved for ${hostname}.`));
            return;
          }
          if (opts.all) done(null, validated);
          else done(null, validated[0].address, validated[0].family);
        },
        (error) => done(error),
      );
    };
  }

  return {
    personalLoopback,
    allowedOrigins: [...allowed],
    authorizeUrl: (rawUrl) => authorize(rawUrl, false),
    validateResolvedAddress,
    createLookup,
    /** The same policy for the address of a connection. The owner who saved it allowed it, for the calls of that connection alone. */
    forConnections: { authorizeUrl: (rawUrl) => authorize(rawUrl, true), createLookup },
  };
}
