// Kiroshi sign-in: OpenID Connect's authorization code flow with PKCE, in the browser. The sign-in
// design describes the exchange that Desktop and the Controller's page share.
//
// A client starts an attempt and keeps its secret. The browser signs in at the provider and returns
// to GET /oauth/callback, which verifies the ID token and hands the browser one-time values for that
// attempt. The callback creates no session: only the client that presents the attempt's secret with
// one of its values gets one, once. The secret and the values are kept as digests, in memory only, so
// a restart ends the sign-ins in progress and nothing about them reaches disk or a log.
//
// Desktop 0.3.2 and earlier start without an API version and use `begin`, `confirm` and `complete`: the
// client shows a code, the person types it into the callback page, and the client polls for the session.
// An attempt belongs to one of the two exchanges and is unknown to the other.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import * as oidc from "openid-client";

import { finishSignIn, SIGN_IN_ATTEMPT_MS, SIGN_IN_VALUE_MS } from "@wyrd-company/kiroshi-service-contract";

import { CALLBACK_PATH } from "./config.mjs";
import { SIGNED_IN_PATH } from "./controller-ui.mjs";

export { CALLBACK_PATH };
export const SCOPES = "openid profile email";
export const ATTEMPT_MS = SIGN_IN_ATTEMPT_MS;
export const CONFIRM_MS = 2 * 60 * 1000;
export const MAX_CONFIRM_TRIES = 5;
export const MAX_ATTEMPTS = 256;
// The Controller's page starts by itself, and everyone behind one proxy shares its address, so several
// tabs or people start at the same moment.
export const MAX_ATTEMPTS_PER_PEER = 32;
export const RATE_WINDOW_MS = 60 * 1000;
export const MAX_STARTS_PER_PEER = 60;
const MAX_TRACKED_PEERS = 4096;
// 32 unambiguous characters (omits 0, 1, I, L, O); 8 chars = 40 bits of entropy with zero modulo bias.
const CODE_CHARS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

const digest = (value) => createHash("sha256").update(value).digest();
const digestHex = (value) => createHash("sha256").update(value).digest("hex");
/** Whether a presented value has the kept digest. */
const matches = (value, kept) => kept !== undefined && timingSafeEqual(digest(value), kept);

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
  constructor(status, code, message, reason, { retryAfter, target } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.reason = reason;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
    if (target !== undefined) this.target = target;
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
      // An expired attempt is remembered as long again, so its client learns that it expired.
      if (attempt.expiresAt + (attempt.client ? attemptMs : 0) <= now) {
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

  // A person signed out everywhere: what the provider said about them before that starts no session.
  accounts.onSessionEnd?.((_key, _reason, meta) => {
    if (meta?.kind !== "person") return;
    const { issuer, subject } = accounts.user(meta.userId);
    for (const attempt of attempts.values()) {
      if (attempt.verifiedIdentity?.issuer === issuer && attempt.verifiedIdentity.subject === subject) forget(attempt);
    }
  });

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

  /** Opens an attempt within the limits. Returns it with its secret and the provider's address. */
  async function open(remoteAddress, client) {
    prune();
    const now = clock();
    const peer = normalizePeer(remoteAddress);
    const history = peerStarts.get(peer) ?? [];
    if (history.length >= maxStartsPerPeer) {
      const retryAfter = Math.max(1, Math.ceil((history[0] + rateWindowMs - now) / 1000));
      log("sign-in-rate-limited", { reason: "rate_limited", retryAfter });
      throw new SignInError(429, "sign_in_rate_limited", "Too many sign-in attempts from this address. Wait before trying again.", "rate_limited", { retryAfter });
    }
    const pending = [...attempts.values(), ...reservations.values()].filter((existing) => existing.expiresAt > now);
    const ofPeer = pending.filter((existing) => existing.peer === peer);
    const firstEnds = (list) => Math.max(1, Math.ceil((Math.min(...list.map((existing) => existing.expiresAt)) - now) / 1000));
    if (ofPeer.length >= maxAttemptsPerPeer) {
      const retryAfter = firstEnds(ofPeer);
      log("sign-in-rate-limited", { reason: "peer_limit", retryAfter });
      throw new SignInError(429, "sign_in_rate_limited", "Too many sign-ins are already in progress from this address. Finish or wait for one to expire.", "peer_limit", { retryAfter });
    }
    if (pending.length >= maxAttempts) {
      const retryAfter = firstEnds(pending);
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
      const startedAt = clock();
      const attempt = {
        id: randomUUID(),
        client,
        peer,
        secret: digest(secret),
        state: oidc.randomState(),
        nonce: oidc.randomNonce(),
        verifier,
        expiresAt: startedAt + attemptMs,
        standing: { startedAt, wrongValues: 0 },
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
      log("sign-in-started", { attempt: attempt.id, ...(client ? { client } : {}) });
      return { attempt, started: { attemptId: attempt.id, authorizationUrl: url.href, secret, expiresAt: new Date(attempt.expiresAt).toISOString() } };
    } finally {
      reservations.delete(reservationId);
    }
  }

  /** Why the provider's return signed nobody in, for the client to collect, and what the browser gets. */
  function returnedWithout(attempt, failure) {
    attempt.verifier = null;
    if (failure !== undefined) attempt.standing = { ...attempt.standing, failure };
    if (attempt.client === "page") return { status: 302, kind: "redirect", location: `${serviceOrigin.origin}${SIGNED_IN_PATH}#${attempt.id}` };
    return { status: 400, kind: "message", title: "Not signed in", message: "You were not signed in to Kiroshi. Go back to T3 Code to see why and try again." };
  }

  /** Makes the attempt's one-time values, keeps their digests, and hands them to the browser. */
  function returnedWith(attempt, now) {
    const returnValue = randomBytes(32).toString("base64url");
    const typedCode = generateConfirmationCode();
    Object.assign(attempt, {
      returnValue: digest(returnValue),
      typedCode: digest(typedCode.raw),
      expiresAt: Math.min(attempt.expiresAt, now + SIGN_IN_VALUE_MS),
      standing: { ...attempt.standing, returnedAt: now },
    });
    log("sign-in-returned", { attempt: attempt.id });
    if (attempt.client === "page") return { status: 302, kind: "redirect", location: `${serviceOrigin.origin}${SIGNED_IN_PATH}#${attempt.id}.${returnValue}` };
    const { name, email, subject } = attempt.verifiedIdentity;
    return { status: 200, kind: "desktop", account: { name, email, subject }, link: `t3code://pair?pairingUrl=kiroshi-signin:${attempt.id}.${returnValue}`, code: typedCode.formatted };
  }

  return {
    /** Starts a sign-in for `client`, "desktop" or "page", as the contract's SignInStarted. */
    async start(remoteAddress, client) {
      try {
        return (await open(remoteAddress, client)).started;
      } catch (error) {
        if (!(error instanceof SignInError)) throw error;
        const reason = error.code === "sign_in_unavailable" ? "identity_provider_unreachable" : "too_many_sign_ins";
        throw new SignInError(503, "unavailable", error.message, reason, { retryAfter: error.retryAfter, target: { kind: "controller" } });
      }
    },

    /** Answers a client that presents its attempt's secret, alone or with a value, as the contract's SignInResult. */
    finish(attemptId, { secret, returnValue, typedCode }) {
      prune();
      const found = attempts.get(attemptId);
      const attempt = found?.client ? found : undefined;
      const proof = { secret: matches(secret, attempt?.secret) };
      if (returnValue !== undefined) proof.value = matches(returnValue, attempt?.returnValue);
      else if (typedCode !== undefined) proof.value = matches(normalizeCode(typedCode), attempt?.typedCode);
      const step = finishSignIn(attempt?.standing, proof, clock());
      if (step.outcome === "error") throw new SignInError(401, step.error.code, step.error.message, step.error.reason);
      if (step.outcome === "answer") {
        if (step.attempt) attempt.standing = step.attempt;
        else forget(attempt);
        return step.result;
      }
      forget(attempt);
      const { token, expiresAt, user } = accounts.signIn(attempt.verifiedIdentity, { client: attempt.client });
      log("sign-in-completed", { attempt: attempt.id, user: user.userId });
      return { status: "signed_in", session: token, expiresAt, user };
    },

    /** Starts an attempt that a typed code confirms. Returns its ID, authorization URL, poll secret and confirmation code. */
    async begin(remoteAddress) {
      const { attempt, started } = await open(remoteAddress);
      const code = generateConfirmationCode();
      Object.assign(attempt, { codeDigest: digest(code.raw), confirmExpiresAt: 0, confirmTokenDigest: null, confirmTries: 0 });
      const { expiresAt, ...rest } = started;
      return { ...rest, confirmation: { mode: "enter_code_in_browser", code: code.formatted }, expiresAt };
    },

    /**
     * Handles the browser's GET return from the provider. Exchanges the OIDC code with PKCE and
     * verifies the ID token, but NEVER mints or delivers a session. Returns what the browser gets: a
     * redirect to the Controller's page (`redirect`), the page that hands the values to Desktop
     * (`desktop`), the typed code's confirmation page (`confirm`) or a `message`.
     */
    async callback(search) {
      prune();
      const params = new URLSearchParams(search);
      const attempt = byState.get(params.get("state") ?? "");
      if (!attempt || attempt.status !== "pending" || attempt.expiresAt <= clock()) {
        log("sign-in-callback-refused", { reason: "unknown, used or expired state" });
        return { status: 400, kind: "message", title: "Sign-in link already used", message: "This sign-in link was already used or has expired. Start signing in to Kiroshi again where you started." };
      }
      byState.delete(attempt.state);
      attempt.status = "exchanging";
      if (params.has("error")) {
        const reason = params.get("error") === "access_denied" ? "access_denied" : "provider_error";
        if (attempt.client) {
          log("sign-in-failed", { attempt: attempt.id, reason, error: params.get("error"), message: params.get("error_description") });
          return returnedWithout(attempt, reason === "access_denied" ? "cancelled" : "provider_refused");
        }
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
          if (attempt.client) return returnedWithout(attempt);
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
        if (attempt.client) return returnedWith(attempt, now);
        attempt.confirmExpiresAt = Math.min(attempt.expiresAt, now + confirmMs);
        attempt.status = "awaiting_confirmation";
        const confirmToken = issueConfirmToken(attempt);
        log("sign-in-awaiting-confirmation", { attempt: attempt.id });
        return confirmationPage(attempt, confirmToken, { status: 200 });
      } catch (error) {
        if (attempt.client) {
          log("sign-in-failed", { attempt: attempt.id, reason: "provider_rejected", error: error.code ?? error.name, message: error.message });
          return returnedWithout(attempt, "provider_refused");
        }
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
      if (!attempt || attempt.client || !given || !timingSafeEqual(given, attempt.secret)) throw new SignInError(404, "unknown_sign_in", "No sign-in in progress matches. Start signing in again.");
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
