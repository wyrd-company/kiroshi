// Kiroshi sign-in: OpenID Connect's authorization code flow with PKCE, in the system browser.
//
// The frontend asks for a sign-in attempt and receives the provider's authorization URL and a
// single-use secret bound to that attempt. It opens the URL in the system browser, so the
// provider's scripts and forms never run in Desktop, and polls with the secret. The browser
// returns to the service's callback, which exchanges the code with the attempt's PKCE verifier
// and checks the ID token's issuer, audience and nonce. The next poll with the secret receives the
// new Kiroshi session once, and the attempt is gone. Attempts live only in memory, so a restart
// ends the sign-ins in flight and nothing about them reaches the disk.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import * as oidc from "openid-client";

import { CALLBACK_PATH } from "./config.mjs";

export { CALLBACK_PATH };
export const SCOPES = "openid profile email";
export const ATTEMPT_MS = 5 * 60 * 1000;
export const MAX_ATTEMPTS = 256;
export const MAX_ATTEMPTS_PER_PEER = 4;
export const RATE_WINDOW_MS = 60 * 1000;
export const MAX_STARTS_PER_PEER = 10;
const MAX_TRACKED_PEERS = 4096;

const digest = (value) => createHash("sha256").update(value).digest();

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
 * - `accounts` opens a session for the issuer and subject the provider confirms.
 * - `discover(oidc)` returns the provider's configuration; tests may replace it.
 */
export function createSignIn({
  oidc: settings,
  accounts,
  log = () => {},
  clock = Date.now,
  attemptMs = ATTEMPT_MS,
  maxAttempts = MAX_ATTEMPTS,
  maxAttemptsPerPeer = MAX_ATTEMPTS_PER_PEER,
  maxStartsPerPeer = MAX_STARTS_PER_PEER,
  rateWindowMs = RATE_WINDOW_MS,
  discover = discoverProvider,
}) {
  const attempts = new Map();
  const byState = new Map();
  const peerStarts = new Map();
  let provider = null;

  // Discovery waits for the first sign-in, so a provider that is down at startup costs the service
  // nothing but sign-in; a failed discovery is retried on the next attempt.
  const configuration = async () => {
    provider ??= discover(settings).catch((error) => {
      provider = null;
      throw error;
    });
    return provider;
  };

  const forget = (attempt) => {
    attempts.delete(attempt.id);
    byState.delete(attempt.state);
  };
  const prune = () => {
    const now = clock();
    for (const attempt of attempts.values()) if (attempt.expiresAt <= now) forget(attempt);
    const cutoff = now - rateWindowMs;
    for (const [peer, timestamps] of peerStarts) {
      const kept = timestamps.filter((at) => at > cutoff);
      if (kept.length === 0) peerStarts.delete(peer);
      else if (kept.length !== timestamps.length) peerStarts.set(peer, kept);
    }
  };

  return {
    /** Starts an attempt. Returns its ID, the authorization URL to open and the secret to poll with. */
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
      for (const existing of attempts.values()) {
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
      if (attempts.size >= maxAttempts) {
        const retryAfter = Math.max(1, Math.ceil((earliestGlobalExpiry - now) / 1000));
        log("sign-in-rate-limited", { reason: "global_limit", retryAfter });
        throw new SignInError(503, "sign_in_busy", "Too many sign-ins are in progress. Try again in a few minutes.", "global_limit", { retryAfter });
      }
      if (!peerStarts.has(peer) && peerStarts.size >= MAX_TRACKED_PEERS) {
        const oldestKey = peerStarts.keys().next().value;
        if (oldestKey !== undefined) peerStarts.delete(oldestKey);
      }
      peerStarts.set(peer, [...history, now]);

      let config;
      try {
        config = await configuration();
      } catch (error) {
        log("sign-in-provider-unavailable", { issuer: settings.issuer, message: error.message });
        throw new SignInError(503, "sign_in_unavailable", "The identity provider cannot be reached. Stock T3 Code work is unaffected; try signing in to Kiroshi again later.");
      }
      const verifier = oidc.randomPKCECodeVerifier();
      const secret = randomBytes(32).toString("base64url");
      const attempt = {
        id: randomUUID(),
        peer,
        secret: digest(secret),
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        verifier,
        expiresAt: clock() + attemptMs,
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
      return { attemptId: attempt.id, authorizationUrl: url.href, secret, expiresAt: new Date(attempt.expiresAt).toISOString() };
    },

    /**
     * Handles the browser's return. `search` is the callback's query string. Resolves to the page to
     * show: `{ status, title, message }`. A state is accepted once; a replayed or unknown one is
     * refused without contacting the provider.
     */
    async callback(search) {
      prune();
      const params = new URLSearchParams(search);
      const attempt = byState.get(params.get("state") ?? "");
      if (!attempt || attempt.status !== "pending") {
        log("sign-in-callback-refused", { reason: attempt ? "used" : "unknown or expired state" });
        return { status: 400, title: "Sign-in link already used", message: "This sign-in link was already used or has expired. Start signing in to Kiroshi again from T3 Code." };
      }
      byState.delete(attempt.state);
      attempt.status = "exchanging";
      if (params.has("error")) {
        const reason = params.get("error") === "access_denied" ? "access_denied" : "provider_error";
        Object.assign(attempt, { status: "failed", error: { code: "sign_in_failed", reason, message: "The identity provider did not sign you in." } });
        log("sign-in-failed", { attempt: attempt.id, reason, error: params.get("error") });
        return { status: 400, title: "Not signed in", message: "The identity provider did not sign you in. Return to T3 Code and try again." };
      }
      try {
        const config = await configuration();
        const current = new URL(settings.redirectUri);
        current.search = params.toString();
        const tokens = await oidc.authorizationCodeGrant(config, current, { pkceCodeVerifier: attempt.verifier, expectedState: attempt.state, expectedNonce: attempt.nonce, idTokenExpected: true });
        const claims = tokens.claims();
        const signedIn = accounts.signIn({ issuer: claims.iss, subject: claims.sub, name: claims.name ?? claims.preferred_username, email: claims.email });
        Object.assign(attempt, { status: "completed", result: signedIn, verifier: null });
        log("sign-in-completed", { attempt: attempt.id, user: signedIn.user.userId });
        return { status: 200, title: "Signed in to Kiroshi", message: "You can close this tab and return to T3 Code." };
      } catch (error) {
        Object.assign(attempt, { status: "failed", verifier: null, error: { code: "sign_in_failed", reason: "provider_rejected", message: "The identity provider's answer could not be verified." } });
        log("sign-in-failed", { attempt: attempt.id, reason: "provider_rejected", error: error.code ?? error.name, message: error.message });
        return { status: 400, title: "Not signed in", message: "Kiroshi could not verify the identity provider's answer. Return to T3 Code and try again." };
      }
    },

    /**
     * Answers a poll. An unknown attempt and a wrong secret get the same answer, so the attempt ID
     * alone tells nobody anything. A completed attempt hands over its session once and is removed.
     */
    complete(attemptId, secret) {
      prune();
      const attempt = attempts.get(attemptId);
      const given = typeof secret === "string" ? digest(secret) : null;
      if (!attempt || !given || !timingSafeEqual(given, attempt.secret)) throw new SignInError(404, "unknown_sign_in", "No sign-in in progress matches. Start signing in again.");
      if (attempt.status === "pending" || attempt.status === "exchanging") return { status: "pending", expiresAt: new Date(attempt.expiresAt).toISOString() };
      forget(attempt);
      if (attempt.status === "failed") throw new SignInError(400, attempt.error.code, attempt.error.message, attempt.error.reason);
      log("sign-in-delivered", { attempt: attempt.id, user: attempt.result.user.userId });
      return { status: "signed_in", session: attempt.result.token, expiresAt: attempt.result.expiresAt, user: attempt.result.user };
    },
  };
}

/** Reads the provider's discovery document. Plain HTTP is allowed only for a loopback issuer. */
export async function discoverProvider({ issuer, clientId, clientSecret, insecure }) {
  const execute = insecure ? [oidc.allowInsecureRequests] : [];
  const auth = clientSecret ? oidc.ClientSecretBasic(clientSecret) : oidc.None();
  return oidc.discovery(new URL(issuer), clientId, undefined, auth, { execute, timeout: 10 });
}
