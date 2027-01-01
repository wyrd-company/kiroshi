// Kiroshi accounts and sessions. An account is an OpenID Connect issuer and subject; a session is
// a bearer credential the service issues at sign-in, separate from every stock T3 Code credential.
// The store keeps only each session's SHA-256 digest, so a copy of the store signs nobody in.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

import { signOutPerson } from "@wyrd-company/kiroshi-service-contract";

import { heldRecord, logFailure, readRecord } from "./store.mjs";

export const SESSION_PREFIX = "kiroshi_";
/** How long a revoked or expired session is remembered, so a caller learns why it no longer works. */
const REMEMBER_MS = 24 * 60 * 60 * 1000;
/** The longest a session of the Controller's page lasts. */
export const SHORT_SESSION_MS = 12 * 60 * 60 * 1000;
/** How exactly a person's last request is recorded: the store is written at most this often for it. */
const SEEN_MS = 60 * 1000;

const digest = (token) => createHash("sha256").update(token).digest("hex");

/**
 * - `dir` is the Controller store folder.
 * - `issuer` is the configured OpenID Connect issuer; owner grants apply only to accounts at this issuer.
 * - `owners` lists the OpenID Connect subjects, at the configured issuer, who are service owners.
 * - `ttlMs` is how long a session lasts from sign-in. Sessions of the Controller's page last `SHORT_SESSION_MS` at most.
 * - `latestBaseRevision` gives the team base revision that a request reads from its start to its end.
 */
export function createAccounts({ dir, issuer, owners = [], ttlMs, clock = Date.now, latestBaseRevision = () => 0, signedIn = () => {}, log = () => {} }) {
  const shortTtlMs = Math.min(SHORT_SESSION_MS, ttlMs);
  const usersFile = join(dir, "users.json");
  const sessionsFile = join(dir, "sessions.json");
  const users = readRecord(usersFile, {});
  const sessions = readRecord(sessionsFile, {});
  const listeners = new Set();
  const ownerSubjects = new Set(owners);
  const isConfiguredOwner = (user) => Boolean(issuer && user && user.issuer === issuer && ownerSubjects.has(user.subject));

  const heldUsers = heldRecord(usersFile, users);
  const heldSessions = heldRecord(sessionsFile, sessions);
  const saveSessions = () => {
    const now = clock();
    for (const [key, session] of Object.entries(sessions)) {
      if (Math.max(session.expiresAt, session.revokedAt ?? 0) + REMEMBER_MS < now) delete sessions[key];
    }
    heldSessions.save();
  };
  const isLive = (session) => session.revokedAt === undefined && session.expiresAt > clock();
  const saw = (user) => {
    const now = clock();
    if (user.lastSeenAt !== undefined && now - Date.parse(user.lastSeenAt) < SEEN_MS) return;
    user.lastSeenAt = new Date(now).toISOString();
    try {
      heldUsers.save();
    } catch (error) {
      // Nobody is refused for it. Their next request tries again.
      logFailure(log, "last-seen-not-stored", error);
    }
  };
  const publicUser = (user) => ({ userId: user.userId, name: user.name ?? null, email: user.email ?? null, issuer: user.issuer, subject: user.subject, owner: isConfiguredOwner(user) });

  return {
    /** Finds or creates the account for an issuer and subject and opens a new session for it, for the Controller's page when `client` is "page". */
    signIn({ issuer, subject, name, sharedName = null, email, verifiedEmail = null }, { client } = {}) {
      let user = Object.values(users).find((candidate) => candidate.issuer === issuer && candidate.subject === subject);
      if (!user) {
        user = { userId: `user-${randomUUID()}`, issuer, subject, createdAt: new Date(clock()).toISOString() };
        users[user.userId] = user;
      }
      Object.assign(user, { name: name ?? user.name ?? null, sharedName, email: email ?? user.email ?? null, verifiedEmail });
      heldUsers.save();
      const token = `${SESSION_PREFIX}${randomBytes(32).toString("base64url")}`;
      const now = clock();
      const expiresAt = now + (client === "page" ? shortTtlMs : ttlMs);
      sessions[digest(token)] = { userId: user.userId, createdAt: now, expiresAt };
      saveSessions();
      signedIn(user.userId);
      return { token, expiresAt: new Date(expiresAt).toISOString(), user: publicUser(user) };
    },

    /** Checks whether a user session key (SHA-256 digest) is currently active (not revoked or expired). */
    isUserSessionActive(key) {
      const session = sessions[key];
      if (!session || !users[session.userId]) return false;
      if (session.revokedAt !== undefined) return false;
      return session.expiresAt > clock();
    },

    getSessionState({ sessionKey } = {}) {
      if (sessionKey) {
        const session = sessions[sessionKey];
        if (!session || !users[session.userId]) return { active: false, reason: "invalid", expiresAtMs: null };
        if (session.revokedAt !== undefined) return { active: false, reason: "revoked", expiresAtMs: session.expiresAt };
        if (session.expiresAt <= clock()) return { active: false, reason: "expired", expiresAtMs: session.expiresAt };
        return { active: true, reason: null, expiresAtMs: session.expiresAt };
      }
      return { active: true, reason: null, expiresAtMs: null };
    },

    /**
     * Checks a Kiroshi bearer credential.
     * Returns the caller, or the contract's authentication reason: `missing`, `invalid`, `expired` or `revoked`.
     */
    verify(token) {
      if (typeof token !== "string" || token === "") return { ok: false, reason: "missing" };
      const key = digest(token);
      const session = sessions[key];
      if (!session || !users[session.userId]) return { ok: false, reason: "invalid" };
      if (session.revokedAt !== undefined) return { ok: false, reason: "revoked" };
      if (session.expiresAt <= clock()) return { ok: false, reason: "expired" };
      saw(users[session.userId]);
      return {
        ok: true,
        kind: "user",
        key,
        user: publicUser(users[session.userId]),
        expiresAt: new Date(session.expiresAt).toISOString(),
        expiresAtMs: session.expiresAt,
        baseRevision: latestBaseRevision(),
      };
    },

    /** Revokes a session; every connection authenticated with it is told to close. */
    signOut(key) {
      const session = sessions[key];
      if (session && session.revokedAt === undefined) {
        session.revokedAt = clock();
        saveSessions();
        for (const listener of listeners) listener(key, "revoked", { kind: "user", userId: session.userId });
        return true;
      }
      return false;
    },

    /**
     * Signs a person out everywhere, for a service owner: ends every session of
     * theirs, then tells the listeners, once more for the person, whose work can run without a session.
     */
    signOutPerson(actor, userId) {
      const live = Object.entries(sessions).filter(([, session]) => isLive(session));
      const owners = Object.values(users).filter(isConfiguredOwner).map((user) => user.userId);
      const outcome = signOutPerson(owners, Object.keys(users), live.map(([key, session]) => ({ userId: session.userId, sessionId: key })), actor, userId);
      if (outcome.outcome === "error") return outcome;
      const ended = live.filter(([, session]) => session.userId === userId);
      for (const [, session] of ended) session.revokedAt = clock();
      saveSessions();
      for (const [key] of ended) {
        for (const listener of listeners) listener(key, "revoked", { kind: "user", userId });
      }
      for (const listener of listeners) listener(null, "revoked", { kind: "person", userId });
      return outcome;
    },

    /** Everyone who has an account, as the contract's PersonList names them. */
    people() {
      const signedIn = new Set(Object.values(sessions).filter(isLive).map((session) => session.userId));
      return Object.values(users).map((user) => ({ user: publicUser(user), signedIn: signedIn.has(user.userId), ...(user.lastSeenAt ? { lastSeenAt: user.lastSeenAt } : {}) }));
    },

    /** Calls `listener(key, reason, meta)` when a session is revoked, and with no key when a person was signed out everywhere. */
    onSessionEnd(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    user(userId) {
      return users[userId] ? publicUser(users[userId]) : null;
    },

    /**
     * The email that says who a person is, from their latest sign-in at the configured provider, or `null`. Only
     * people with a sign-in that still counts have one, because the provider can give an address to somebody else
     * later. An account from before this was kept has none until its person signs in again. Neither do two people
     * who sign in with the same address, because it does not tell them apart.
     */
    verifiedEmail(userId) {
      const present = new Set(Object.values(sessions).filter(isLive).map((session) => users[session.userId]));
      const known = [...present].filter((user) => issuer && user?.issuer === issuer && user.verifiedEmail);
      const email = known.find((user) => user.userId === userId)?.verifiedEmail ?? null;
      return known.some((user) => user.userId !== userId && user.verifiedEmail.toLowerCase() === email?.toLowerCase()) ? null : email;
    },

    /** The name other users may see, or `null` when the provider gave none at the user's latest sign-in. */
    sharedName(userId) {
      return users[userId]?.sharedName ?? null;
    },

    isOwner(user) {
      return isConfiguredOwner(user);
    },
  };
}
