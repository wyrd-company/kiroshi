// Effective sign-in configuration validation from layered configuration.
// Loads no external dependency so the service starts without its extension component's
// packages when sign-in is not configured, and never resolves secret sources eagerly.
import { ConfigValidationError, parseDurationMs } from "../config/index.mjs";
import { isLoopbackHost } from "../origin.mjs";
import { parsePairingOrigin } from "./pairing-policy.mjs";

/** Where the identity provider returns the browser. Desktop never forwards /oauth as a frontend asset. */
export const CALLBACK_PATH = "/oauth/callback";
export const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60;
const MIN_SESSION_TTL_MS = 1_000;
const MAX_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

// RFC 8252 section 7.3: a native client's plain HTTP redirect uses a loopback IP literal.
const isLoopbackLiteral = (hostname) => hostname === "[::1]" || /^127(\.\d{1,3}){3}$/u.test(hostname);

const sourceOf = (provenance, path) => provenance?.get(path) ?? "config";

/**
 * Validates effective OIDC sign-in settings from a merged layered configuration.
 * Returns null when `oidc.issuer` is unset (after rejecting stray sign-in settings).
 */
export function resolveSignInFromLayered(loaded, origin) {
  const { config, provenance, explicitFields } = loaded;
  const oidc = config.oidc ?? {};
  const issuerText = oidc.issuer;

  if (!issuerText) {
    const strayChecks = [
      ["oidc.client-id", oidc["client-id"] !== undefined, "--oidc-client-id"],
      ["oidc.client-secret", oidc["client-secret"] !== undefined, "--oidc-client-secret-*"],
      ["oidc.redirect-uri", oidc["redirect-uri"] !== undefined, "--oidc-redirect-uri"],
      ["owners", explicitFields.has("owners"), "--owners"],
      ["pairing-origins", explicitFields.has("pairing-origins"), "--pairing-origins"],
      ["session-ttl", explicitFields.has("session-ttl"), "--session-ttl"],
    ];
    for (const [path, present, flagLabel] of strayChecks) {
      if (present) {
        throw new ConfigValidationError({
          path,
          source: sourceOf(provenance, path),
          message: `${flagLabel} needs oidc.issuer (--oidc-issuer), which turns on Kiroshi sign-in.`,
        });
      }
    }
    return null;
  }

  const issues = [];
  const issuer = URL.parse(issuerText);
  if (!issuer || !(issuer.protocol === "https:" || (issuer.protocol === "http:" && isLoopbackHost(issuer.hostname)))) {
    issues.push({
      path: "oidc.issuer",
      source: sourceOf(provenance, "oidc.issuer"),
      message: `must be an https URL, or http only on a loopback host, not ${JSON.stringify(issuerText)}.`,
    });
  }

  const clientId = oidc["client-id"];
  if (!clientId) {
    issues.push({
      path: "oidc.client-id",
      source: sourceOf(provenance, "oidc.issuer"),
      message: "set oidc.client-id (--oidc-client-id) to the client ID the identity provider registered for this service.",
    });
  }

  if (origin.protocol !== "https:" && !isLoopbackHost(origin.hostname)) {
    issues.push({
      path: "origin",
      source: sourceOf(provenance, "origin"),
      message: `The extension API origin ${origin.origin} would carry Kiroshi sign-in secrets and sessions over plain HTTP beyond loopback. Serve HTTPS (or terminate TLS at a proxy with an https --origin), or use a loopback --origin such as http://127.0.0.1:<port> for a forwarded personal service.`,
    });
  }

  const redirectText = oidc["redirect-uri"] ?? new URL(CALLBACK_PATH, origin).href;
  const redirect = URL.parse(redirectText);
  const redirectSource = oidc["redirect-uri"] ? sourceOf(provenance, "oidc.redirect-uri") : sourceOf(provenance, "origin");
  if (!redirect || redirect.pathname !== CALLBACK_PATH || redirect.search || redirect.hash || redirect.username || redirect.password) {
    issues.push({
      path: "oidc.redirect-uri",
      source: redirectSource,
      message: `must be an http or https URL whose path is ${CALLBACK_PATH}, not ${JSON.stringify(redirectText)}.`,
    });
  } else if (redirect.protocol === "http:" && !isLoopbackLiteral(redirect.hostname)) {
    issues.push({
      path: "oidc.redirect-uri",
      source: redirectSource,
      message: `The sign-in callback ${redirect.href} would carry the authorization code over plain HTTP beyond loopback. Serve HTTPS, or forward a loopback port to this service and pass --oidc-redirect-uri http://127.0.0.1:<port>${CALLBACK_PATH}.`,
    });
  } else if (redirect.protocol !== "http:" && redirect.protocol !== "https:") {
    issues.push({
      path: "oidc.redirect-uri",
      source: redirectSource,
      message: `must be http or https, not ${redirect.protocol}.`,
    });
  }

  const owners = Array.isArray(config.owners) ? [...config.owners] : [];
  let pairingOrigins = [];
  if (Array.isArray(config["pairing-origins"]) && config["pairing-origins"].length > 0) {
    try {
      pairingOrigins = [...new Set(config["pairing-origins"].map((entry) => parsePairingOrigin(entry, origin)))];
    } catch (error) {
      issues.push({
        path: "pairing-origins",
        source: sourceOf(provenance, "pairing-origins"),
        message: error.message,
      });
    }
  }

  const ttlText = config["session-ttl"] ?? "12h";
  const sessionTtlMs = parseDurationMs(ttlText);
  if (sessionTtlMs === null || sessionTtlMs < MIN_SESSION_TTL_MS || sessionTtlMs > MAX_SESSION_TTL_MS || sessionTtlMs % 1_000 !== 0) {
    issues.push({
      path: "session-ttl",
      source: sourceOf(provenance, "session-ttl"),
      message: `must be a whole-second duration between 1s and 30d (such as "12h" or "3600s"), not ${JSON.stringify(ttlText)}.`,
    });
  }

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

  const clientSecretSource = oidc["client-secret"] ?? null;
  return {
    // The issuer and redirect URI stay as given: the provider compares them as strings.
    oidc: {
      issuer: issuerText,
      clientId,
      clientSecretSource,
      clientSecretFile: clientSecretSource?.kind === "file" ? clientSecretSource.file : null,
      redirectUri: redirectText,
      insecure: issuer.protocol === "http:",
    },
    owners,
    pairingOrigins,
    sessionTtlMs,
  };
}
