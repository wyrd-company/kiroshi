// Kiroshi sign-in: OpenID Connect's authorization code flow with PKCE, in the system browser,
// gated by explicit user confirmation over same-origin POST.
//
// No GET callback may mint or deliver a session. On both personal loopback and shared Controllers,
// `begin` issues an attempt bound to the initiating client's secret and a human-enterable
// confirmation code. The browser signs in at the provider and returns to GET /oauth/callback,
// which exchanges the code with PKCE, verifies the ID token and renders a protected confirmation
// page identifying the account and service and warning the user to enter only the code shown in
// their own Desktop window and cancel unsolicited requests. Only after the user explicitly enters
// the code and submits a same-origin POST (within a short expiry and bounded retries, single use)
// may the initiating client's poll with its secret mint and receive the session once. Attempts
// live only in memory, so a restart ends sign-ins in flight and nothing about them reaches disk.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import * as oidc from "openid-client";

import { CALLBACK_PATH } from "./config.mjs";

export { CALLBACK_PATH };
export const SCOPES = "openid profile email";
export const ATTEMPT_MS = 5 * 60 * 1000;
export const CONFIRM_MS = 2 * 60 * 1000;
export const MAX_CONFIRM_TRIES = 5;
export const MAX_ATTEMPTS = 256;
export const MAX_ATTEMPTS_PER_PEER = 4;
export const RATE_WINDOW_MS = 60 * 1000;
export const MAX_STARTS_PER_PEER = 10;
const MAX_TRACKED_PEERS = 4096;
// 32 unambiguous characters (omits 0, 1, I, L, O); 8 chars = 40 bits of entropy with zero modulo bias.
const CODE_CHARS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const digest = (value) => createHash("sha256").update(value).digest();
const digestHex = (value) => createHash("sha256").update(value).digest("hex");

function generateConfirmationCode() {
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i += 1) raw += CODE_CHARS[bytes[i] & 31];
  return { raw, formatted: `${raw.slice(0, 4)}-${raw.slice(4)}` };
}

const normalizeCode = (value) => (typeof value === "string" ? value.replace(/[\s-]+/gu, "").toUpperCase() : "");

/** Normalizes a direct socket address (never a forwarded header) for per-peer accounting. */
export function normalizePeer(address) {
  if (typeof address !== "string") return "unknown";
  const trimmed = address.trim().toLowerCase();
  if (!trimmed) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(trimmed);
  return mapped ? mapped[1] : trimmed;
}

/** An error a sign-in route answers with: its status, a stable code and a caller-safe message. */
export class SignInError extends Error {
  constructor(status, code, message, reason, { retryAfter } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.reason = reason;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

/**
 * - `oidc` is `{ issuer, clientId, clientSecret, redirectUri }` from the resolved configuration.
 * - `origin` is the Controller's external URL.
 * - `accounts` opens a session for the issuer and subject the provider confirms.
 * - `discover(oidc)` returns the provider's configuration; tests may replace it.
 */
export function createSignIn({
  oidc: settings,
  origin = new URL(settings.redirectUri),
  accounts,
  log = () => {},
  clock = Date.now,
  attemptMs = ATTEMPT_MS,
  confirmMs = CONFIRM_MS,
  maxConfirmTries = MAX_CONFIRM_TRIES,
  maxAttempts = MAX_ATTEMPTS,
  maxAttemptsPerPeer = MAX_ATTEMPTS_PER_PEER,
  maxStartsPerPeer = MAX_STARTS_PER_PEER,
  rateWindowMs = RATE_WINDOW_MS,
  discover = discoverProvider,
}) {
  const serviceOrigin = origin instanceof URL ? origin : new URL(origin);
  const attempts = new Map();
  const reservations = new Map();
  const byState = new Map();
  const byConfirmToken = new Map();
  let provider = null;
  let providerSecret = undefined;
  const peerStarts = new Map();

  const resolveSecret = async ({ forceRefresh = false } = {}) => {
    if (settings.clientSecretProvider) {
      return settings.clientSecretProvider.get({ forceRefresh });
    }
    return settings.clientSecret;
  };

  // Discovery waits for the first sign-in, so a provider that is down at startup costs the service
  // nothing but sign-in; a failed discovery is retried on the next attempt. Re-fetches the client
  // secret automatically when its Vault lease expires or when `forceRefresh` is requested after an
  // authentication failure.
  const configuration = async ({ forceRefresh = false } = {}) => {
    const currentSecret = await resolveSecret({ forceRefresh });
    if (forceRefresh || !provider || currentSecret !== providerSecret) {
      providerSecret = currentSecret;
      provider = discover({ ...settings, clientSecret: currentSecret }).catch((error) => {
        provider = null;
        throw error;
      });
    }
    return provider;
  };

  const forget = (attempt) => {
    attempts.delete(attempt.id);
    byState.delete(attempt.state);
    if (attempt.confirmTokenDigest) byConfirmToken.delete(attempt.confirmTokenDigest);
  };
  const prune = () => {
    const now = clock();
    for (const attempt of attempts.values()) {
      if (attempt.expiresAt <= now) {
        forget(attempt);
      } else if (attempt.status === "awaiting_confirmation" && attempt.confirmExpiresAt <= now) {
        if (attempt.confirmTokenDigest) byConfirmToken.delete(attempt.confirmTokenDigest);
        Object.assign(attempt, {
          status: "failed",
          confirmTokenDigest: null,
          verifiedIdentity: null,
          codeDigest: null,
          error: { code: "sign_in_failed", reason: "confirmation_expired", message: "Sign-in confirmation expired. Start signing in again." },
        });
      }
    }
    const cutoff = now - rateWindowMs;
    for (const [peer, timestamps] of peerStarts) {
      const kept = timestamps.filter((at) => at > cutoff);
      if (kept.length === 0) peerStarts.delete(peer);
      else if (kept.length !== timestamps.length) peerStarts.set(peer, kept);
    }
  };

  const issueConfirmToken = (attempt) => {
    if (attempt.confirmTokenDigest) byConfirmToken.delete(attempt.confirmTokenDigest);
    const token = randomBytes(32).toString("base64url");
    const tokenDigest = digestHex(token);
    attempt.confirmTokenDigest = tokenDigest;
    byConfirmToken.set(tokenDigest, attempt);
    return token;
  };

  const confirmationPage = (attempt, confirmToken, { status = 200, error = null } = {}) => ({
    status,
    kind: "confirm",
    title: "Confirm Kiroshi sign-in",
    confirmToken,
    account: {
      name: attempt.verifiedIdentity.name,
      email: attempt.verifiedIdentity.email,
      subject: attempt.verifiedIdentity.subject,
      issuer: attempt.verifiedIdentity.issuer,
    },
    serviceOrigin: serviceOrigin.origin,
    remainingTries: Math.max(0, maxConfirmTries - attempt.confirmTries),
    expiresAt: new Date(attempt.confirmExpiresAt).toISOString(),
    ...(error ? { error } : {}),
  });

  return {
    /** Starts an attempt. Returns its ID, authorization URL, poll secret and confirmation code. */
    async begin(remoteAddress) {
      prune();
      const now = clock();
      const peer = normalizePeer(remoteAddress);
      const history = peerStarts.get(peer) ?? [];
      if (history.length >= maxStartsPerPeer) {
        const retryAfter = Math.max(1, Math.ceil((history[0] + rateWindowMs - now) / 1000));
        log("sign-in-rate-limited", { reason: "rate_limited", retryAfter });
        throw new SignInError(429, "sign_in_rate_limited", "Too many sign-in attempts from this address. Wait before trying again.", "rate_limited", { retryAfter });
      }
      let peerCount = 0;
      let earliestPeerExpiry = Infinity;
      let earliestGlobalExpiry = Infinity;
      for (const existing of [...attempts.values(), ...reservations.values()]) {
        if (existing.expiresAt < earliestGlobalExpiry) earliestGlobalExpiry = existing.expiresAt;
        if (existing.peer === peer) {
          peerCount += 1;
          if (existing.expiresAt < earliestPeerExpiry) earliestPeerExpiry = existing.expiresAt;
        }
      }
      if (peerCount >= maxAttemptsPerPeer) {
        const retryAfter = Math.max(1, Math.ceil((earliestPeerExpiry - now) / 1000));
        log("sign-in-rate-limited", { reason: "peer_limit", retryAfter });
        throw new SignInError(429, "sign_in_rate_limited", "Too many sign-ins are already in progress from this address. Finish or wait for one to expire.", "peer_limit", { retryAfter });
      }
      if (attempts.size + reservations.size >= maxAttempts) {
        const retryAfter = Math.max(1, Math.ceil((earliestGlobalExpiry - now) / 1000));
        log("sign-in-rate-limited", { reason: "global_limit", retryAfter });
        throw new SignInError(503, "sign_in_busy", "Too many sign-ins are in progress. Try again in a few minutes.", "global_limit", { retryAfter });
      }
      if (!peerStarts.has(peer) && peerStarts.size >= MAX_TRACKED_PEERS) {
        const oldestKey = peerStarts.keys().next().value;
        if (oldestKey !== undefined) peerStarts.delete(oldestKey);
      }
      peerStarts.set(peer, [...history, now]);
      // Reserve both per-peer and global capacity synchronously before any async work; release on error.
      const reservationId = randomUUID();
      reservations.set(reservationId, { id: reservationId, peer, expiresAt: now + attemptMs });

      try {
        let config;
        try {
          config = await configuration();
        } catch (error) {
          log("sign-in-provider-unavailable", { issuer: settings.issuer, message: error.message });
          throw new SignInError(503, "sign_in_unavailable", "The identity provider cannot be reached. Stock T3 Code work is unaffected; try signing in to Kiroshi again later.");
        }
        const verifier = oidc.randomPKCECodeVerifier();
        const secret = randomBytes(32).toString("base64url");
        const code = generateConfirmationCode();
        const attempt = {
          id: randomUUID(),
          peer,
          secret: digest(secret),
          codeDigest: digest(code.raw),
          state: oidc.randomState(),
          nonce: oidc.randomNonce(),
          verifier,
          expiresAt: clock() + attemptMs,
          confirmExpiresAt: 0,
          confirmTokenDigest: null,
          confirmTries: 0,
          verifiedIdentity: null,
          status: "pending",
        };
        const url = oidc.buildAuthorizationUrl(config, {
          redirect_uri: settings.redirectUri,
          scope: SCOPES,
          response_type: "code",
          code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
          code_challenge_method: "S256",
          state: attempt.state,
          nonce: attempt.nonce,
        });
        attempts.set(attempt.id, attempt);
        byState.set(attempt.state, attempt);
        log("sign-in-started", { attempt: attempt.id });
        return {
          attemptId: attempt.id,
          authorizationUrl: url.href,
          secret,
          confirmation: { mode: "enter_code_in_browser", code: code.formatted },
          expiresAt: new Date(attempt.expiresAt).toISOString(),
        };
      } finally {
        reservations.delete(reservationId);
      }
    },

    /**
     * Handles the browser's GET return from the provider. Exchanges the OIDC code with PKCE and
     * verifies the ID token, but NEVER mints or delivers a session. Returns either a confirmation
     * page descriptor (`kind: "confirm"`) or a terminal status page.
     */
    async callback(search) {
      prune();
      const params = new URLSearchParams(search);
      const attempt = byState.get(params.get("state") ?? "");
      if (!attempt || attempt.status !== "pending") {
        log("sign-in-callback-refused", { reason: attempt ? "used" : "unknown or expired state" });
        return { status: 400, kind: "message", title: "Sign-in link already used", message: "This sign-in link was already used or has expired. Start signing in to Kiroshi again from T3 Code." };
      }
      byState.delete(attempt.state);
      attempt.status = "exchanging";
      if (params.has("error")) {
        const reason = params.get("error") === "access_denied" ? "access_denied" : "provider_error";
        Object.assign(attempt, { status: "failed", verifier: null, codeDigest: null, error: { code: "sign_in_failed", reason, message: "The identity provider did not sign you in." } });
        log("sign-in-failed", { attempt: attempt.id, reason, error: params.get("error") });
        return { status: 400, kind: "message", title: "Not signed in", message: "The identity provider did not sign you in. Return to T3 Code and try again." };
      }
      try {
        let config = await configuration();
        const current = new URL(settings.redirectUri);
        current.search = params.toString();
        let tokens;
        try {
          tokens = await oidc.authorizationCodeGrant(config, current, {
            pkceCodeVerifier: attempt.verifier,
            expectedState: attempt.state,
            expectedNonce: attempt.nonce,
            idTokenExpected: true,
          });
        } catch (grantError) {
          const isClientAuthError =
            Boolean(settings.clientSecretProvider) &&
            (grantError?.error === "invalid_client" ||
              grantError?.status === 401 ||
              grantError?.cause?.status === 401 ||
              /invalid_client/iu.test(grantError?.message ?? ""));
          if (!isClientAuthError) throw grantError;
          // Re-fetch rotatable client secret once and retry token exchange without requiring restart.
          config = await configuration({ forceRefresh: true });
          tokens = await oidc.authorizationCodeGrant(config, current, {
            pkceCodeVerifier: attempt.verifier,
            expectedState: attempt.state,
            expectedNonce: attempt.nonce,
            idTokenExpected: true,
          });
        }
        const claims = tokens.claims();
        const now = clock();
        if (attempt.expiresAt <= now) {
          forget(attempt);
          return { status: 400, kind: "message", title: "Sign-in expired", message: "This sign-in expired before confirmation. Start signing in again from T3 Code." };
        }
        attempt.verifier = null;
        attempt.verifiedIdentity = {
          issuer: claims.iss,
          subject: claims.sub,
          name: claims.name ?? claims.preferred_username ?? null,
          // What other users may see. A username is often an email address, and some providers send the
          // email address as the name, so neither stands in for a name here.
          sharedName: claims.name && claims.name !== claims.email ? claims.name : null,
          email: claims.email ?? null,
        };
        attempt.confirmExpiresAt = Math.min(attempt.expiresAt, now + confirmMs);
        attempt.status = "awaiting_confirmation";
        const confirmToken = issueConfirmToken(attempt);
        log("sign-in-awaiting-confirmation", { attempt: attempt.id });
        return confirmationPage(attempt, confirmToken, { status: 200 });
      } catch (error) {
        Object.assign(attempt, { status: "failed", verifier: null, codeDigest: null, error: { code: "sign_in_failed", reason: "provider_rejected", message: "The identity provider's answer could not be verified." } });
        log("sign-in-failed", { attempt: attempt.id, reason: "provider_rejected", error: error.code ?? error.name, message: error.message });
        return { status: 400, kind: "message", title: "Not signed in", message: "Kiroshi could not verify the identity provider's answer. Return to T3 Code and try again." };
      }
    },

    /**
     * Handles the user's explicit same-origin POST confirmation on the browser page. Single-use
     * token per render, short expiry, bounded retries. Confirms the attempt so the initiating
     * client's poll can mint and receive the session once.
     */
    confirm({ token, code, action = "confirm" }) {
      prune();
      const tokenDigest = typeof token === "string" && token.length > 0 ? digestHex(token) : null;
      const attempt = tokenDigest ? byConfirmToken.get(tokenDigest) : null;
      if (!attempt || attempt.status !== "awaiting_confirmation") {
        log("sign-in-confirmation-refused", { reason: "unknown_or_expired_token" });
        return { status: 400, kind: "message", title: "Sign-in confirmation expired or already used", message: "This sign-in confirmation was already used or has expired. Start signing in again from T3 Code." };
      }
      // Consume this render's confirmation token immediately (single-use).
      byConfirmToken.delete(tokenDigest);
      attempt.confirmTokenDigest = null;

      if (action === "cancel") {
        Object.assign(attempt, {
          status: "failed",
          verifiedIdentity: null,
          codeDigest: null,
          error: { code: "sign_in_failed", reason: "cancelled", message: "Sign-in was cancelled." },
        });
        log("sign-in-cancelled", { attempt: attempt.id });
        return { status: 200, kind: "message", title: "Sign-in cancelled", message: "No session was issued. You can close this tab and return to T3 Code." };
      }

      const normalized = normalizeCode(code);
      const matches = normalized.length === 8 && attempt.codeDigest && timingSafeEqual(digest(normalized), attempt.codeDigest);
      if (!matches) {
        attempt.confirmTries += 1;
        if (attempt.confirmTries >= maxConfirmTries) {
          Object.assign(attempt, {
            status: "failed",
            verifiedIdentity: null,
            codeDigest: null,
            error: { code: "sign_in_failed", reason: "confirmation_failed", message: "Too many incorrect confirmation codes. Start signing in again." },
          });
          log("sign-in-confirmation-failed", { attempt: attempt.id, reason: "too_many_tries" });
          return { status: 400, kind: "message", title: "Sign-in not confirmed", message: "Too many incorrect confirmation codes. Start signing in again from T3 Code." };
        }
        const nextToken = issueConfirmToken(attempt);
        const remaining = maxConfirmTries - attempt.confirmTries;
        log("sign-in-confirmation-retry", { attempt: attempt.id, remaining });
        return confirmationPage(attempt, nextToken, {
          status: 400,
          error: `That confirmation code did not match. ${remaining} ${remaining === 1 ? "try" : "tries"} remaining.`,
        });
      }

      attempt.status = "confirmed";
      attempt.codeDigest = null;
      log("sign-in-confirmed", { attempt: attempt.id });
      return { status: 200, kind: "message", title: "Signed in to Kiroshi", message: "Sign-in confirmed. You can close this tab and return to T3 Code." };
    },

    /**
     * Answers the initiating client's poll. An unknown attempt and a wrong secret get the same
     * answer. Only a confirmed attempt mints and delivers its session once, and is then removed.
     */
    complete(attemptId, secret) {
      prune();
      const attempt = attempts.get(attemptId);
      const given = typeof secret === "string" ? digest(secret) : null;
      if (!attempt || !given || !timingSafeEqual(given, attempt.secret)) throw new SignInError(404, "unknown_sign_in", "No sign-in in progress matches. Start signing in again.");
      if (attempt.status === "pending" || attempt.status === "exchanging" || attempt.status === "awaiting_confirmation") {
        return { status: "pending", expiresAt: new Date(attempt.expiresAt).toISOString() };
      }
      forget(attempt);
      if (attempt.status === "failed") throw new SignInError(400, attempt.error.code, attempt.error.message, attempt.error.reason);
      const signedIn = accounts.signIn(attempt.verifiedIdentity);
      log("sign-in-completed", { attempt: attempt.id, user: signedIn.user.userId });
      log("sign-in-delivered", { attempt: attempt.id, user: signedIn.user.userId });
      return { status: "signed_in", session: signedIn.token, expiresAt: signedIn.expiresAt, user: signedIn.user };
    },
  };
}

/** Reads the provider's discovery document. Plain HTTP is allowed only for a loopback issuer. */
export async function discoverProvider({ issuer, clientId, clientSecret, insecure }) {
  const execute = insecure ? [oidc.allowInsecureRequests] : [];
  const auth = clientSecret ? oidc.ClientSecretBasic(clientSecret) : oidc.None();
  return oidc.discovery(new URL(issuer), clientId, undefined, auth, { execute, timeout: 10 });
}
