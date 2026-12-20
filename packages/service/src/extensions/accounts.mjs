// Kiroshi accounts and sessions. An account is an OpenID Connect issuer and subject; a session is
// a bearer credential the service issues at sign-in, separate from every stock T3 Code credential.
// The store keeps only each session's SHA-256 digest, so a copy of the store signs nobody in.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

import { readRecord, writeRecord } from "./store.mjs";

export const SESSION_PREFIX = "kiroshi_";
export const THREAD_SESSION_PREFIX = "kthread_";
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
  const threadSessionsFile = join(dir, "thread-sessions.json");
  const users = readRecord(usersFile, {});
  const sessions = readRecord(sessionsFile, {});
  const threadSessions = readRecord(threadSessionsFile, {});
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
  const saveThreadSessions = () => {
    const now = clock();
    for (const [key, session] of Object.entries(threadSessions)) {
      if (Math.max(session.expiresAt, session.revokedAt ?? 0) + REMEMBER_MS < now) delete threadSessions[key];
    }
    writeRecord(threadSessionsFile, threadSessions);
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
     * Issues an approved thread-session credential scoped to one user, one thread context and an
     * explicit list of approved tools. Only the user themselves may approve a session for their account.
     */
    issueThreadSession(actor, { environmentId, threadId, tools, ttlMs: sessionTtlMs = 15 * 60 * 1000, baseRevision } = {}) {
      if (!actor || !users[actor.userId]) {
        throw Object.assign(new Error("Sign in to Kiroshi first."), { status: 401, code: "unauthenticated", reason: "invalid" });
      }
      if (typeof environmentId !== "string" || environmentId.length === 0 || typeof threadId !== "string" || threadId.length === 0) {
        throw Object.assign(new Error("environmentId and threadId are required."), { status: 400, code: "invalid_input", reason: "malformed_request" });
      }
      if (!Array.isArray(tools) || tools.length === 0 || tools.some((t) => !t || typeof t.pluginId !== "string" || typeof t.tool !== "string")) {
        throw Object.assign(new Error("Provide at least one approved { pluginId, tool } entry."), { status: 400, code: "invalid_input", reason: "malformed_request" });
      }
      const boundedTtl = Math.min(Math.max(1_000, Number(sessionTtlMs) || 15 * 60 * 1000), ttlMs);
      const now = clock();
      const sessionId = `tsess-${randomUUID()}`;
      const token = `${THREAD_SESSION_PREFIX}${randomBytes(32).toString("base64url")}`;
      const key = digest(token);
      const normalizedTools = tools.map((t) => ({ pluginId: t.pluginId, tool: t.tool }));
      threadSessions[key] = {
        sessionId,
        userId: actor.userId,
        thread: { environmentId, threadId },
        tools: normalizedTools,
        createdAt: now,
        expiresAt: now + boundedTtl,
        ...(typeof baseRevision === "number" ? { baseRevision } : {}),
      };
      saveThreadSessions();
      return {
        sessionId,
        token,
        userId: actor.userId,
        thread: { environmentId, threadId },
        tools: normalizedTools,
        expiresAt: new Date(now + boundedTtl).toISOString(),
      };
    },

    /** Revokes an approved thread session; only its user or a service owner may revoke it. */
    revokeThreadSession(actor, sessionId) {
      const entry = Object.entries(threadSessions).find(([, session]) => session.sessionId === sessionId);
      if (!entry) return false;
      const [key, session] = entry;
      if (!actor || (!actor.owner && actor.userId !== session.userId)) {
        throw Object.assign(new Error("Only the session owner or a service owner can revoke this thread session."), { status: 403, code: "denied", reason: "not_owner" });
      }
      if (session.revokedAt !== undefined) return false;
      session.revokedAt = clock();
      saveThreadSessions();
      for (const listener of listeners) listener(key, "revoked", { kind: "thread-session", sessionId: session.sessionId, userId: session.userId });
      return true;
    },

    /** Checks whether a thread session ID is currently active (not revoked or expired). */
    isThreadSessionActive(sessionId) {
      const session = Object.values(threadSessions).find((candidate) => candidate.sessionId === sessionId);
      if (!session || !users[session.userId]) return false;
      if (session.revokedAt !== undefined) return false;
      return session.expiresAt > clock();
    },

    /** Checks whether a user session key (SHA-256 digest) is currently active (not revoked or expired). */
    isUserSessionActive(key) {
      const session = sessions[key];
      if (!session || !users[session.userId]) return false;
      if (session.revokedAt !== undefined) return false;
      return session.expiresAt > clock();
    },

    /** Returns live validity and expiry timestamp for a user session key or approved thread session ID. */
    getSessionState({ kind, sessionKey, sessionId } = {}) {
      if (kind === "thread-session" || sessionId) {
        const session = sessionId
          ? Object.values(threadSessions).find((candidate) => candidate.sessionId === sessionId)
          : sessionKey
            ? threadSessions[sessionKey]
            : null;
        if (!session || !users[session.userId]) return { active: false, reason: "invalid", expiresAtMs: null };
        if (session.revokedAt !== undefined) return { active: false, reason: "revoked", expiresAtMs: session.expiresAt };
        if (session.expiresAt <= clock()) return { active: false, reason: "expired", expiresAtMs: session.expiresAt };
        return { active: true, reason: null, expiresAtMs: session.expiresAt };
      }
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
     * Checks a bearer credential (either a Kiroshi user session or an approved thread session).
     * Returns the caller, or the contract's authentication reason: `missing`, `invalid`, `expired` or `revoked`.
     */
    verify(token) {
      if (typeof token !== "string" || token === "") return { ok: false, reason: "missing" };
      const key = digest(token);
      if (token.startsWith(THREAD_SESSION_PREFIX)) {
        const session = threadSessions[key];
        if (!session || !users[session.userId]) return { ok: false, reason: "invalid" };
        if (session.revokedAt !== undefined) return { ok: false, reason: "revoked" };
        if (session.expiresAt <= clock()) return { ok: false, reason: "expired" };
        return {
          ok: true,
          kind: "thread-session",
          key,
          sessionId: session.sessionId,
          user: publicUser(users[session.userId]),
          thread: { ...session.thread },
          tools: session.tools.map((t) => ({ ...t })),
          expiresAt: new Date(session.expiresAt).toISOString(),
          expiresAtMs: session.expiresAt,
          baseRevision: typeof session.baseRevision === "number" ? session.baseRevision : 0,
        };
      }
      const session = sessions[key];
      if (!session || !users[session.userId]) return { ok: false, reason: "invalid" };
      if (session.revokedAt !== undefined) return { ok: false, reason: "revoked" };
      if (session.expiresAt <= clock()) return { ok: false, reason: "expired" };
      return {
        ok: true,
        kind: "user",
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
      if (session && session.revokedAt === undefined) {
        session.revokedAt = clock();
        saveSessions();
        for (const listener of listeners) listener(key, "revoked", { kind: "user", userId: session.userId });
        return true;
      }
      const threadSession = threadSessions[key];
      if (threadSession && threadSession.revokedAt === undefined) {
        threadSession.revokedAt = clock();
        saveThreadSessions();
        for (const listener of listeners) listener(key, "revoked", { kind: "thread-session", sessionId: threadSession.sessionId, userId: threadSession.userId });
        return true;
      }
      return false;
    },

    /** Calls `listener(key, reason, meta)` when a session is revoked. */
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
