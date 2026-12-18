// The frontend origins unmodified T3 Code Desktop accepts, and the request origins and hosts the
// service answers.
//
// Desktop accepts a custom frontend URL only when it is a bare http or https origin on a loopback,
// private network or `.lan` host, and it treats `http://localhost` as `http://127.0.0.1`:
// https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/desktop/src/electron/FrontendServer.ts#L81-L88
// The host rules below reproduce isPrivateNetworkHost and isWildcardHost from
// https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/shared/src/hostClassification.ts
// (unchanged in v0.1.17-nightly.20261215.6275). The service refuses to start with an external
// origin Desktop would refuse, so an operator learns of it at startup instead of in the picker.

/** The origin Desktop presents the frontend at. Requests from any other page origin are refused. */
export const DESKTOP_APP_ORIGIN = "t3code://app";

const normalizeHostname = (host) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "");

const parseIpv4 = (host) => {
  const parts = normalizeHostname(host).split(".").map(Number);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
};

const parseIpv4MappedIpv6 = (host) => {
  const normalized = normalizeHostname(host);
  if (!normalized.startsWith("::ffff:")) return null;
  const suffix = normalized.slice("::ffff:".length);
  const dotted = parseIpv4(suffix);
  if (dotted) return dotted;
  const hextets = suffix.split(":");
  if (hextets.length !== 2 || hextets.some((part) => !/^[\da-f]{1,4}$/u.test(part))) return null;
  const high = Number.parseInt(hextets[0], 16);
  const low = Number.parseInt(hextets[1], 16);
  return [high >>> 8, high & 0xff, low >>> 8, low & 0xff];
};

const isPrivateIpv4 = (parts) =>
  parts[0] === 0 ||
  parts[0] === 10 ||
  parts[0] === 127 ||
  (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
  (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
  (parts[0] === 192 && parts[1] === 168) ||
  (parts[0] === 169 && parts[1] === 254) ||
  (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19);

export const isLoopbackHost = (host) => {
  const normalized = normalizeHostname(host);
  if (normalized === "localhost" || normalized === "::1") return true;
  return parseIpv4(normalized)?.[0] === 127;
};

export const isPrivateNetworkHost = (host) => {
  const normalized = normalizeHostname(host);
  if (
    normalized === "::" ||
    isLoopbackHost(normalized) ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized === "home.arpa" ||
    normalized.endsWith(".home.arpa") ||
    (!normalized.includes(".") && !normalized.includes(":"))
  ) {
    return true;
  }
  if (normalized.endsWith(".ts.net")) return true;
  const parts = parseIpv4(normalized) ?? parseIpv4MappedIpv6(normalized);
  if (parts) return isPrivateIpv4(parts);
  const firstToken = normalized.split(":", 1)[0] ?? "";
  if (!normalized.includes(":") || !/^[\da-f]{1,4}$/u.test(firstToken)) return false;
  const first = Number.parseInt(firstToken, 16);
  return Number.isInteger(first) && ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80);
};

const isWildcardHost = (host) => host === "0.0.0.0" || host === "::" || host === "[::]";

/**
 * Parses the service's external origin as Desktop will: returns the URL Desktop uses, or throws
 * with the reason Desktop would refuse it.
 */
export function desktopOrigin(value) {
  if (typeof value !== "string" || !/^https?:\/\/[^\s\\/?#@]+\/?$/iu.test(value)) {
    throw new Error(`${JSON.stringify(value)} is not a bare http or https origin. Desktop accepts only a scheme, host and port, with no path, query or credentials.`);
  }
  const url = URL.parse(value);
  if (!url) throw new Error(`${value} is not a valid URL.`);
  if (url.port === "0" || isWildcardHost(url.hostname)) throw new Error(`${value} names a wildcard address or port 0, which Desktop cannot connect to. Name the address Desktop reaches the service at.`);
  if (!isPrivateNetworkHost(url.hostname) && !url.hostname.endsWith(".lan")) {
    throw new Error(`${url.hostname} is not a loopback, private network or .lan host. Desktop loads custom frontends only from those hosts.`);
  }
  if (url.hostname === "localhost" && url.protocol === "http:") url.hostname = "127.0.0.1";
  return url;
}

/** Whether Desktop asks the user to compare the fingerprint before trusting this origin. */
export const asksForFingerprint = (origin) => !isLoopbackHost(origin.hostname);

/**
 * Checks a request's Host and Origin headers. Returns null when the service should answer, or
 * the status and reason it refuses with. A Host other than the external origin's is a request for
 * another name, such as a DNS rebinding attempt. A page origin other than Desktop's app origin or
 * the service's own is an unsupported caller.
 */
export function checkRequestOrigin(headers, origin, { anyHost = false } = {}) {
  if (!anyHost && (headers.host ?? "").toLowerCase() !== origin.host.toLowerCase()) {
    return { status: 421, reason: `host ${headers.host ?? "(none)"} is not ${origin.host}` };
  }
  const caller = headers.origin;
  if (caller !== undefined && caller !== DESKTOP_APP_ORIGIN && caller !== origin.origin) {
    return { status: 403, reason: `origin ${caller} is not supported` };
  }
  return null;
}
