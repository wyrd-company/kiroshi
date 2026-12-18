// Kiroshi accounts and sessions. An account is an OpenID Connect issuer and subject; a session is
// a bearer credential the service issues at sign-in, separate from every stock T3 Code credential.
// The store keeps only each session's SHA-256 digest, so a copy of the store signs nobody in.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

import { readRecord, writeRecord } from "./store.mjs";

export const SESSION_PREFIX = "kiroshi_";
/** How long a revoked or expired session is remembered, so a caller learns why it no longer works. */
const REMEMBER_MS = 24 * 60 * 60 * 1000;

const digest = (token) => createHash("sha256").update(token).digest("hex");

/**
 * - `dir` is the Controller store folder.
 * - `issuer` is the configured OpenID Connect issuer; owner grants apply only to accounts at this issuer.
 * - `owners` lists the OpenID Connect subjects, at the configured issuer, who are service owners.
 * - `ttlMs` is how long a session lasts from sign-in.
 */
export function createAccounts({ dir, issuer, owners = [], ttlMs, clock = Date.now, onSessionCreate = () => ({}) }) {
  const usersFile = join(dir, "users.json");
  const sessionsFile = join(dir, "sessions.json");
  const users = readRecord(usersFile, {});
  const sessions = readRecord(sessionsFile, {});
  const listeners = new Set();
  const ownerSubjects = new Set(owners);
  const isConfiguredOwner = (user) => Boolean(issuer && user && user.issuer === issuer && ownerSubjects.has(user.subject));

  const saveSessions = () => {
    const now = clock();
    for (const [key, session] of Object.entries(sessions)) {
      if (Math.max(session.expiresAt, session.revokedAt ?? 0) + REMEMBER_MS < now) delete sessions[key];
    }
    writeRecord(sessionsFile, sessions);
  };
  const publicUser = (user) => ({ userId: user.userId, name: user.name ?? null, email: user.email ?? null, issuer: user.issuer, subject: user.subject, owner: isConfiguredOwner(user) });

  return {
    /** Finds or creates the account for an issuer and subject and opens a new session for it. */
    signIn({ issuer, subject, name, email }) {
      let user = Object.values(users).find((candidate) => candidate.issuer === issuer && candidate.subject === subject);
      if (!user) {
        user = { userId: `user-${randomUUID()}`, issuer, subject, createdAt: new Date(clock()).toISOString() };
        users[user.userId] = user;
      }
      Object.assign(user, { name: name ?? user.name ?? null, email: email ?? user.email ?? null });
      writeRecord(usersFile, users);
      const token = `${SESSION_PREFIX}${randomBytes(32).toString("base64url")}`;
      const now = clock();
      const extra = onSessionCreate({ user: publicUser(user), createdAt: now }) ?? {};
      sessions[digest(token)] = {
        userId: user.userId,
        createdAt: now,
        expiresAt: now + ttlMs,
        ...(typeof extra.baseRevision === "number" ? { baseRevision: extra.baseRevision } : {}),
      };
      saveSessions();
      return { token, expiresAt: new Date(now + ttlMs).toISOString(), user: publicUser(user) };
    },

    /**
     * Checks a bearer credential. Returns the caller, or the contract's authentication reason:
     * `missing`, `invalid`, `expired` or `revoked`.
     */
    verify(token) {
      if (typeof token !== "string" || token === "") return { ok: false, reason: "missing" };
      const key = digest(token);
      const session = sessions[key];
      if (!session || !users[session.userId]) return { ok: false, reason: "invalid" };
      if (session.revokedAt !== undefined) return { ok: false, reason: "revoked" };
      if (session.expiresAt <= clock()) return { ok: false, reason: "expired" };
      return {
        ok: true,
        key,
        user: publicUser(users[session.userId]),
        expiresAt: new Date(session.expiresAt).toISOString(),
        expiresAtMs: session.expiresAt,
        baseRevision: typeof session.baseRevision === "number" ? session.baseRevision : 0,
      };
    },

    /** Revokes a session; every connection authenticated with it is told to close. */
    signOut(key) {
      const session = sessions[key];
      if (!session || session.revokedAt !== undefined) return false;
      session.revokedAt = clock();
      saveSessions();
      for (const listener of listeners) listener(key, "revoked");
      return true;
    },

    /** Calls `listener(key, reason)` when a session is revoked. */
    onSessionEnd(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    user(userId) {
      return users[userId] ? publicUser(users[userId]) : null;
    },

    isOwner(user) {
      return isConfiguredOwner(user);
    },
  };
}
