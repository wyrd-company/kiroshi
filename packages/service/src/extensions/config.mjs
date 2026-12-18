// The sign-in settings, resolved from options and environment variables. This module loads no
// dependency, so the service starts without its extension component's packages when sign-in is
// not configured.
import { isLoopbackHost } from "../origin.mjs";
import { parsePairingOrigin } from "./pairing-policy.mjs";

/** Where the identity provider returns the browser. Desktop never forwards /oauth as a frontend asset. */
export const CALLBACK_PATH = "/oauth/callback";
export const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60;
const OIDC_OPTIONS = [
  ["oidc-issuer", "KIROSHI_OIDC_ISSUER"],
  ["oidc-client-id", "KIROSHI_OIDC_CLIENT_ID"],
  ["oidc-client-secret-file", "KIROSHI_OIDC_CLIENT_SECRET_FILE"],
  ["oidc-redirect-uri", "KIROSHI_OIDC_REDIRECT_URI"],
  ["owners", "KIROSHI_OWNERS"],
  ["pairing-origins", "KIROSHI_PAIRING_ORIGINS"],
  ["session-ttl", "KIROSHI_SESSION_TTL"],
];
export const EXTENSION_OPTIONS = OIDC_OPTIONS.map(([option]) => option);

// RFC 8252 section 7.3: a native client's plain HTTP redirect uses a loopback IP literal.
const isLoopbackLiteral = (hostname) => hostname === "[::1]" || /^127(\.\d{1,3}){3}$/u.test(hostname);

/**
 * Returns the sign-in settings, or null when no issuer is configured. `pick(option, variable)`
 * reads an option or its variable. Throws with the reason when the settings cannot work.
 */
export function resolveSignIn(pick, origin) {
  const issuerText = pick("oidc-issuer", "KIROSHI_OIDC_ISSUER");
  if (!issuerText) {
    const stray = OIDC_OPTIONS.find(([option, variable]) => pick(option, variable) !== undefined);
    if (stray) throw new Error(`--${stray[0]} needs --oidc-issuer, which turns on Kiroshi sign-in.`);
    return null;
  }
  const issuer = URL.parse(issuerText);
  if (!issuer || !(issuer.protocol === "https:" || (issuer.protocol === "http:" && isLoopbackHost(issuer.hostname)))) {
    throw new Error(`--oidc-issuer must be an https URL, or http only on a loopback host, not ${JSON.stringify(issuerText)}.`);
  }
  const clientId = pick("oidc-client-id", "KIROSHI_OIDC_CLIENT_ID");
  if (!clientId) throw new Error("Set --oidc-client-id to the client ID the identity provider registered for this service.");

  if (origin.protocol !== "https:" && !isLoopbackHost(origin.hostname)) {
    throw new Error(
      `The extension API origin ${origin.origin} would carry Kiroshi sign-in secrets and sessions over plain HTTP beyond loopback. Serve HTTPS (or terminate TLS at a proxy with an https --origin), or use a loopback --origin such as http://127.0.0.1:<port> for a forwarded personal service.`,
    );
  }

  const redirectText = pick("oidc-redirect-uri", "KIROSHI_OIDC_REDIRECT_URI") ?? new URL(CALLBACK_PATH, origin).href;
  const redirect = URL.parse(redirectText);
  if (!redirect || redirect.pathname !== CALLBACK_PATH || redirect.search || redirect.hash || redirect.username || redirect.password) {
    throw new Error(`--oidc-redirect-uri must be an http or https URL whose path is ${CALLBACK_PATH}, not ${JSON.stringify(redirectText)}.`);
  }
  if (redirect.protocol === "http:" && !isLoopbackLiteral(redirect.hostname)) {
    throw new Error(
      `The sign-in callback ${redirect.href} would carry the authorization code over plain HTTP beyond loopback. Serve HTTPS, or forward a loopback port to this service and pass --oidc-redirect-uri http://127.0.0.1:<port>${CALLBACK_PATH}.`,
    );
  }
  if (redirect.protocol !== "http:" && redirect.protocol !== "https:") throw new Error(`--oidc-redirect-uri must be http or https, not ${redirect.protocol}.`);

  let owners = [];
  const ownersText = pick("owners", "KIROSHI_OWNERS");
  if (ownersText !== undefined) {
    try {
      owners = JSON.parse(ownersText);
    } catch {
      owners = null;
    }
    if (!Array.isArray(owners) || !owners.every((owner) => typeof owner === "string" && owner !== "")) {
      throw new Error(`--owners must be a JSON array of the service owners' subjects at the issuer, such as '["user-1"]', not ${JSON.stringify(ownersText)}.`);
    }
  }
  let pairingOrigins = [];
  const pairingOriginsText = pick("pairing-origins", "KIROSHI_PAIRING_ORIGINS");
  if (pairingOriginsText !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(pairingOriginsText);
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`--pairing-origins must be a JSON array of bare http or https origins, such as '["https://t3.example.lan:3773"]', not ${JSON.stringify(pairingOriginsText)}.`);
    }
    try {
      pairingOrigins = [...new Set(parsed.map((entry) => parsePairingOrigin(entry, origin)))];
    } catch (error) {
      throw new Error(`--pairing-origins: ${error.message}`);
    }
  }
  const ttlText = pick("session-ttl", "KIROSHI_SESSION_TTL") ?? String(DEFAULT_SESSION_TTL_SECONDS);
  const ttl = Number(ttlText);
  if (!/^\d+$/u.test(ttlText) || ttl < 1 || ttl > 30 * 24 * 60 * 60) throw new Error(`--session-ttl must be a whole number of seconds from 1 to 2592000, not ${JSON.stringify(ttlText)}.`);

  const secretFile = pick("oidc-client-secret-file", "KIROSHI_OIDC_CLIENT_SECRET_FILE");
  return {
    // The issuer and redirect URI stay as given: the provider compares them as strings.
    oidc: { issuer: issuerText, clientId, clientSecretFile: secretFile ?? null, redirectUri: redirectText, insecure: issuer.protocol === "http:" },
    owners,
    pairingOrigins,
    sessionTtlMs: ttl * 1000,
  };
}
