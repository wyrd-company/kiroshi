// Kiroshi accounts and sessions. An account is an OpenID Connect issuer and subject; a session is
// a bearer credential the service issues at sign-in, separate from every stock T3 Code credential.
// The store keeps only each session's SHA-256 digest, so a copy of the store signs nobody in.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

import { signOutPerson } from "@wyrd-company/kiroshi-service-contract";

import { readRecord, writeRecord } from "./store.mjs";

export const SESSION_PREFIX = "kiroshi_";
export const THREAD_SESSION_PREFIX = "kthread_";
export const ADAPTER_PREFIX = "kadapter_";
/** How long a revoked or expired session is remembered, so a caller learns why it no longer works. */
const REMEMBER_MS = 24 * 60 * 60 * 1000;
const APPROVAL_REQUEST_TTL_MS = 5 * 60 * 1000;
/** The longest a session of the Controller's page or a thread session lasts. */
export const SHORT_SESSION_MS = 12 * 60 * 60 * 1000;
/** How exactly a person's last request is recorded: the store is written at most this often for it. */
const SEEN_MS = 60 * 1000;

const digest = (token) => createHash("sha256").update(token).digest("hex");

/**
 * - `dir` is the Controller store folder.
 * - `issuer` is the configured OpenID Connect issuer; owner grants apply only to accounts at this issuer.
 * - `owners` lists the OpenID Connect subjects, at the configured issuer, who are service owners.
 * - `ttlMs` is how long a session lasts from sign-in. One of the Controller's page and a thread session last `SHORT_SESSION_MS` at most.
 */
export function createAccounts({ dir, issuer, owners = [], ttlMs, clock = Date.now, onSessionCreate = () => ({}) }) {
  const shortTtlMs = Math.min(SHORT_SESSION_MS, ttlMs);
  const usersFile = join(dir, "users.json");
  const sessionsFile = join(dir, "sessions.json");
  const threadSessionsFile = join(dir, "thread-sessions.json");
  const adaptersFile = join(dir, "adapters.json");
  const users = readRecord(usersFile, {});
  const sessions = readRecord(sessionsFile, {});
  const threadSessions = readRecord(threadSessionsFile, {});
  const adapters = readRecord(adaptersFile, {});
  const pendingRequests = new Map(); // requestId -> pending approval request (in memory only)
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
  const saveAdapters = () => writeRecord(adaptersFile, adapters);
  const isLive = (session) => session.revokedAt === undefined && session.expiresAt > clock();
  const saw = (user) => {
    const now = clock();
    if (user.lastSeenAt !== undefined && now - Date.parse(user.lastSeenAt) < SEEN_MS) return;
    user.lastSeenAt = new Date(now).toISOString();
    writeRecord(usersFile, users);
  };
  const publicUser = (user) => ({ userId: user.userId, name: user.name ?? null, email: user.email ?? null, issuer: user.issuer, subject: user.subject, owner: isConfiguredOwner(user) });
  const findActiveThreadEntries = (sessionId) =>
    Object.entries(threadSessions).filter(([, session]) => session.sessionId === sessionId);
  const latestThreadEntry = (sessionId) => {
    const entries = findActiveThreadEntries(sessionId);
    if (entries.length === 0) return null;
    entries.sort((a, b) => {
      const aRevoked = a[1].revokedAt !== undefined ? 1 : 0;
      const bRevoked = b[1].revokedAt !== undefined ? 1 : 0;
      if (aRevoked !== bRevoked) return aRevoked - bRevoked;
      return (b[1].createdAt ?? 0) - (a[1].createdAt ?? 0);
    });
    return entries[0];
  };

  return {
    /** Finds or creates the account for an issuer and subject and opens a new session for it, for the Controller's page when `client` is "page". */
    signIn({ issuer, subject, name, sharedName = null, email }, { client } = {}) {
      let user = Object.values(users).find((candidate) => candidate.issuer === issuer && candidate.subject === subject);
      if (!user) {
        user = { userId: `user-${randomUUID()}`, issuer, subject, createdAt: new Date(clock()).toISOString() };
        users[user.userId] = user;
      }
      Object.assign(user, { name: name ?? user.name ?? null, sharedName, email: email ?? user.email ?? null });
      writeRecord(usersFile, users);
      const token = `${SESSION_PREFIX}${randomBytes(32).toString("base64url")}`;
      const now = clock();
      const expiresAt = now + (client === "page" ? shortTtlMs : ttlMs);
      const extra = onSessionCreate({ user: publicUser(user), createdAt: now }) ?? {};
      sessions[digest(token)] = {
        userId: user.userId,
        createdAt: now,
        expiresAt,
        ...(typeof extra.baseRevision === "number" ? { baseRevision: extra.baseRevision } : {}),
      };
      saveSessions();
      return { token, expiresAt: new Date(expiresAt).toISOString(), user: publicUser(user) };
    },

    /**
     * Issues an approved thread-session credential scoped to one user, one thread context and an
     * explicit list of approved tools. Only the user themselves may approve a session for their account.
     */
    issueThreadSession(actor, { environmentId, threadId, tools, ttlMs: sessionTtlMs = 15 * 60 * 1000, expiresAtMs = null, baseRevision } = {}) {
      if (!actor || !users[actor.userId]) {
        throw Object.assign(new Error("Sign in to Kiroshi first."), { status: 401, code: "unauthenticated", reason: "invalid" });
      }
      if (typeof environmentId !== "string" || environmentId.length === 0 || typeof threadId !== "string" || threadId.length === 0) {
        throw Object.assign(new Error("environmentId and threadId are required."), { status: 400, code: "invalid_input", reason: "malformed_request" });
      }
      if (!Array.isArray(tools) || tools.length === 0 || tools.some((t) => !t || typeof t.pluginId !== "string" || typeof t.tool !== "string")) {
        throw Object.assign(new Error("Provide at least one approved { pluginId, tool } entry."), { status: 400, code: "invalid_input", reason: "malformed_request" });
      }
      const now = clock();
      let approvedExpiresAt;
      if (typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs)) {
        if (expiresAtMs <= now) {
          throw Object.assign(new Error("The approved session expiry has already elapsed; request fresh approval."), {
            status: 409,
            code: "refused",
            reason: "stale_confirmation",
            names: [threadId],
          });
        }
        approvedExpiresAt = Math.min(expiresAtMs, now + shortTtlMs);
      } else {
        const boundedTtl = Math.min(Math.max(1_000, Number(sessionTtlMs) || 15 * 60 * 1000), shortTtlMs);
        approvedExpiresAt = now + boundedTtl;
      }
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
        expiresAt: approvedExpiresAt,
        approvedExpiresAt,
        ...(typeof baseRevision === "number" ? { baseRevision } : {}),
      };
      saveThreadSessions();
      return {
        sessionId,
        token,
        userId: actor.userId,
        thread: { environmentId, threadId },
        tools: normalizedTools,
        expiresAt: new Date(approvedExpiresAt).toISOString(),
        approvedExpiresAt: new Date(approvedExpiresAt).toISOString(),
      };
    },

    /**
     * Exchanges a still-valid `kthread_` session token for a fresh token with the EXACT same
     * `(userId, environmentId, threadId, tools)` scope. Renewal can NEVER extend `approvedExpiresAt`
     * and registration credentials (`kadapter_`) are rejected.
     */
    renewThreadSession(token, { ttlMs: requestedTtlMs, thread, tools } = {}) {
      if (typeof token !== "string" || !token.startsWith(THREAD_SESSION_PREFIX)) {
        throw Object.assign(new Error("Only an active thread session credential can renew a thread session."), {
          status: 401,
          code: "unauthenticated",
          reason: token ? "invalid" : "missing",
        });
      }
      const oldKey = digest(token);
      const session = threadSessions[oldKey];
      if (!session || !users[session.userId]) {
        throw Object.assign(new Error("This thread session is not valid."), { status: 401, code: "unauthenticated", reason: "invalid" });
      }
      if (session.revokedAt !== undefined) {
        throw Object.assign(new Error("This thread session was revoked. Request fresh approval."), { status: 401, code: "unauthenticated", reason: "revoked" });
      }
      const now = clock();
      const approvedExpiresAt = session.approvedExpiresAt ?? session.expiresAt;
      if (session.expiresAt <= now || approvedExpiresAt <= now) {
        throw Object.assign(new Error("This thread session expired. Request fresh approval."), { status: 401, code: "unauthenticated", reason: "expired" });
      }
      if (thread !== undefined) {
        if (
          typeof thread !== "object" ||
          thread === null ||
          thread.environmentId !== session.thread.environmentId ||
          thread.threadId !== session.thread.threadId
        ) {
          throw Object.assign(new Error("Renewal cannot change the approved environment or thread; request fresh approval."), {
            status: 400,
            code: "invalid_input",
            reason: "target_conflict",
          });
        }
      }
      if (tools !== undefined) {
        const sameTools =
          Array.isArray(tools) &&
          tools.length === session.tools.length &&
          tools.every((t, i) => t && t.pluginId === session.tools[i].pluginId && t.tool === session.tools[i].tool);
        if (!sameTools) {
          throw Object.assign(new Error("Renewal cannot expand or change approved tools; request fresh approval."), {
            status: 403,
            code: "denied",
            reason: "outside_session_scope",
          });
        }
      }

      const desiredMs = typeof requestedTtlMs === "number" && Number.isFinite(requestedTtlMs) && requestedTtlMs > 0 ? requestedTtlMs : approvedExpiresAt - now;
      const nextExpiresAt = Math.min(now + Math.max(1_000, desiredMs), approvedExpiresAt);
      const newToken = `${THREAD_SESSION_PREFIX}${randomBytes(32).toString("base64url")}`;
      const newKey = digest(newToken);
      session.revokedAt = now;
      threadSessions[newKey] = {
        sessionId: session.sessionId,
        userId: session.userId,
        thread: { ...session.thread },
        tools: session.tools.map((t) => ({ ...t })),
        createdAt: now,
        expiresAt: nextExpiresAt,
        approvedExpiresAt,
        ...(typeof session.baseRevision === "number" ? { baseRevision: session.baseRevision } : {}),
      };
      saveThreadSessions();
      return {
        sessionId: session.sessionId,
        token: newToken,
        userId: session.userId,
        thread: { ...session.thread },
        tools: session.tools.map((t) => ({ ...t })),
        expiresAt: new Date(nextExpiresAt).toISOString(),
        approvedExpiresAt: new Date(approvedExpiresAt).toISOString(),
      };
    },

    /** Registers a local stdio adapter bound strictly to one `(userId, environmentId)`. */
    registerAdapter(actor, { name, environmentId } = {}) {
      if (!actor || !users[actor.userId]) {
        throw Object.assign(new Error("Sign in to Kiroshi first."), { status: 401, code: "unauthenticated", reason: "invalid" });
      }
      if (typeof name !== "string" || name.trim().length === 0 || name.length > 64) {
        throw Object.assign(new Error("Provide an adapter name (1..64 characters)."), { status: 400, code: "invalid_input", reason: "malformed_request" });
      }
      if (typeof environmentId !== "string" || environmentId.length === 0 || environmentId.length > 128) {
        throw Object.assign(new Error("environmentId is required."), { status: 400, code: "invalid_input", reason: "malformed_request" });
      }
      const adapterId = `adapter-${randomUUID()}`;
      const token = `${ADAPTER_PREFIX}${randomBytes(32).toString("base64url")}`;
      const key = digest(token);
      const now = clock();
      adapters[key] = {
        adapterId,
        userId: actor.userId,
        environmentId,
        name: name.trim(),
        createdAt: new Date(now).toISOString(),
        revokedAt: null,
      };
      saveAdapters();
      return {
        adapterId,
        name: name.trim(),
        userId: actor.userId,
        environmentId,
        token,
        createdAt: adapters[key].createdAt,
      };
    },

    /** Lists adapter registrations belonging to `actor` (without tokens). */
    listAdapters(actor) {
      return Object.values(adapters)
        .filter((entry) => entry.revokedAt === null && (actor.owner || entry.userId === actor.userId))
        .map(({ adapterId, userId, environmentId, name, createdAt }) => ({ adapterId, userId, environmentId, name, createdAt }));
    },

    /** Revokes an adapter registration (only its owning user or a service owner). */
    revokeAdapter(actor, adapterId) {
      const found = Object.values(adapters).find((entry) => entry.adapterId === adapterId);
      if (!found) return false;
      if (!actor || (!actor.owner && actor.userId !== found.userId)) {
        throw Object.assign(new Error("Only the adapter owner or a service owner can revoke this adapter."), {
          status: 403,
          code: "denied",
          reason: "not_owner",
        });
      }
      if (found.revokedAt !== null) return false;
      found.revokedAt = new Date(clock()).toISOString();
      saveAdapters();
      return true;
    },

    /** Verifies a `kadapter_` registration credential (permitted ONLY to request/claim thread sessions). */
    verifyAdapter(token) {
      if (typeof token !== "string" || token === "") return { ok: false, reason: "missing" };
      if (!token.startsWith(ADAPTER_PREFIX)) return { ok: false, reason: "invalid" };
      const entry = adapters[digest(token)];
      if (!entry || !users[entry.userId]) return { ok: false, reason: "invalid" };
      if (entry.revokedAt !== null) return { ok: false, reason: "revoked" };
      return {
        ok: true,
        adapter: {
          adapterId: entry.adapterId,
          userId: entry.userId,
          environmentId: entry.environmentId,
          name: entry.name,
        },
        user: publicUser(users[entry.userId]),
      };
    },

    /** Creates a pending thread-session approval request from a registered adapter. */
    requestThreadSession(adapter, { threadId, environmentId, tools = [], ttlMs: requestedTtlMs = 15 * 60 * 1000 } = {}) {
      if (typeof threadId !== "string" || threadId.trim().length === 0 || threadId.length > 128) {
        throw Object.assign(new Error("threadId is required."), { status: 400, code: "invalid_input", reason: "malformed_request" });
      }
      // Adapter environment comes strictly from its registration; any conflicting input is rejected.
      if (environmentId !== undefined && environmentId !== adapter.environmentId) {
        throw Object.assign(new Error("Requested environment differs from the adapter's registered environment."), {
          status: 400,
          code: "invalid_input",
          reason: "target_conflict",
        });
      }
      if (!Array.isArray(tools) || tools.some((t) => !t || typeof t.pluginId !== "string" || typeof t.tool !== "string")) {
        throw Object.assign(new Error("tools must be an array of { pluginId, tool } objects."), {
          status: 400,
          code: "invalid_input",
          reason: "malformed_request",
        });
      }
      const now = clock();
      const boundedTtl = Math.min(Math.max(1_000, Number(requestedTtlMs) || 15 * 60 * 1000), shortTtlMs);
      const proposedExpiresAtMs = now + boundedTtl;
      const requestId = `treq-${randomUUID()}`;
      const record = {
        requestId,
        adapterId: adapter.adapterId,
        adapterName: adapter.name,
        userId: adapter.userId,
        environmentId: adapter.environmentId,
        threadId: threadId.trim(),
        requestedTools: tools.map((t) => ({ pluginId: t.pluginId, tool: t.tool })),
        requestedTtlMs: boundedTtl,
        proposedExpiresAtMs,
        proposedExpiresAt: new Date(proposedExpiresAtMs).toISOString(),
        requestExpiresAt: Math.min(now + APPROVAL_REQUEST_TTL_MS, proposedExpiresAtMs),
        status: "pending", // pending | approved | denied | claimed | expired
        createdAt: new Date(now).toISOString(),
        issued: null,
      };
      pendingRequests.set(requestId, record);
      return {
        requestId: record.requestId,
        adapterId: record.adapterId,
        adapterName: record.adapterName,
        environmentId: record.environmentId,
        threadId: record.threadId,
        requestedTools: record.requestedTools,
        proposedExpiresAt: record.proposedExpiresAt,
        status: record.status,
      };
    },

    /** Lists pending/recent thread-session approval requests for the signed-in user. */
    listThreadSessionRequests(actor) {
      const now = clock();
      const out = [];
      for (const record of pendingRequests.values()) {
        if (record.status === "pending" && record.requestExpiresAt <= now) {
          record.status = "expired";
        }
        if (record.userId !== actor.userId) continue;
        out.push({
          requestId: record.requestId,
          adapterId: record.adapterId,
          adapterName: record.adapterName,
          environmentId: record.environmentId,
          threadId: record.threadId,
          requestedTools: record.requestedTools,
          proposedExpiresAt: record.proposedExpiresAt,
          status: record.status,
          createdAt: record.createdAt,
        });
      }
      return out;
    },

    /** Approves a pending thread-session request for its exact paired environment, thread, tools and expiry. */
    approveThreadSessionRequest(actor, requestId, { tools, ttlMs: overrideTtlMs, baseRevision } = {}) {
      const record = pendingRequests.get(requestId);
      if (!record) {
        throw Object.assign(new Error("Unknown thread session request."), { status: 404, code: "unknown_operation" });
      }
      if (!actor || actor.userId !== record.userId) {
        throw Object.assign(new Error("Only the user who owns this adapter can approve its thread session."), {
          status: 403,
          code: "denied",
          reason: "not_owner",
        });
      }
      const now = clock();
      if (record.status === "pending" && (record.requestExpiresAt <= now || (overrideTtlMs === undefined && record.proposedExpiresAtMs <= now))) {
        record.status = "expired";
      }
      if (record.status !== "pending") {
        throw Object.assign(new Error(`Thread session request is already ${record.status}.`), {
          status: 409,
          code: "refused",
          reason: "stale_confirmation",
          names: [requestId],
        });
      }
      const approvedTools = tools !== undefined ? tools : record.requestedTools;
      const issued = this.issueThreadSession(actor, {
        environmentId: record.environmentId,
        threadId: record.threadId,
        tools: approvedTools,
        ...(overrideTtlMs !== undefined ? { ttlMs: overrideTtlMs } : { expiresAtMs: record.proposedExpiresAtMs }),
        baseRevision,
      });
      record.status = "approved";
      record.issued = issued;
      return {
        requestId: record.requestId,
        status: "approved",
        sessionId: issued.sessionId,
        thread: issued.thread,
        tools: issued.tools,
        expiresAt: issued.expiresAt,
        approvedExpiresAt: issued.approvedExpiresAt,
      };
    },

    /** Denies a pending thread-session request so no credential is minted. */
    denyThreadSessionRequest(actor, requestId) {
      const record = pendingRequests.get(requestId);
      if (!record) {
        throw Object.assign(new Error("Unknown thread session request."), { status: 404, code: "unknown_operation" });
      }
      if (!actor || actor.userId !== record.userId) {
        throw Object.assign(new Error("Only the user who owns this adapter can deny its thread session."), {
          status: 403,
          code: "denied",
          reason: "not_owner",
        });
      }
      if (record.status !== "pending") {
        return { requestId: record.requestId, status: record.status };
      }
      record.status = "denied";
      record.issued = null;
      return { requestId: record.requestId, status: "denied" };
    },

    /** Claims the approved thread session credential once, authenticated by the requesting adapter. */
    claimThreadSessionRequest(adapter, requestId) {
      const record = pendingRequests.get(requestId);
      if (!record || record.adapterId !== adapter.adapterId) {
        throw Object.assign(new Error("Unknown thread session request."), { status: 404, code: "unknown_operation" });
      }
      if (record.status === "pending" && record.requestExpiresAt <= clock()) {
        record.status = "expired";
      }
      if (record.status === "pending" || record.status === "denied" || record.status === "expired") {
        return { requestId: record.requestId, status: record.status };
      }
      if (record.status === "claimed" || !record.issued) {
        throw Object.assign(new Error("Thread session request was already claimed."), {
          status: 409,
          code: "refused",
          reason: "stale_confirmation",
          names: [requestId],
        });
      }
      const issued = record.issued;
      record.issued = null;
      record.status = "claimed";
      return {
        requestId: record.requestId,
        status: "approved",
        ...issued,
      };
    },

    /** Revokes an approved thread session (and any rotated tokens); only its user or a service owner may revoke it. */
    revokeThreadSession(actor, sessionId) {
      const entries = findActiveThreadEntries(sessionId);
      if (entries.length === 0) return false;
      const ownerUserId = entries[0][1].userId;
      if (!actor || (!actor.owner && actor.userId !== ownerUserId)) {
        throw Object.assign(new Error("Only the session owner or a service owner can revoke this thread session."), { status: 403, code: "denied", reason: "not_owner" });
      }
      let anyRevoked = false;
      const now = clock();
      for (const [key, session] of entries) {
        if (session.revokedAt === undefined) {
          session.revokedAt = now;
          anyRevoked = true;
          for (const listener of listeners) listener(key, "revoked", { kind: "thread-session", sessionId: session.sessionId, userId: session.userId });
        }
      }
      if (anyRevoked) saveThreadSessions();
      return anyRevoked;
    },

    /** Checks whether a thread session ID is currently active (not revoked or expired). */
    isThreadSessionActive(sessionId) {
      const latest = latestThreadEntry(sessionId);
      if (!latest) return false;
      const [, session] = latest;
      if (!users[session.userId]) return false;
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
          ? latestThreadEntry(sessionId)?.[1]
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
        saw(users[session.userId]);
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
      saw(users[session.userId]);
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

    /**
     * Signs a person out everywhere, for a service owner: ends every session and thread session of
     * theirs, then tells the listeners, once more for the person, whose work can run without a session.
     */
    signOutPerson(actor, userId) {
      const live = [sessions, threadSessions].flatMap((record) => Object.entries(record).filter(([, session]) => isLive(session)));
      const owners = Object.values(users).filter(isConfiguredOwner).map((user) => user.userId);
      const outcome = signOutPerson(owners, Object.keys(users), live.map(([key, session]) => ({ userId: session.userId, sessionId: key })), actor, userId);
      if (outcome.outcome === "error") return outcome;
      const ended = live.filter(([, session]) => session.userId === userId);
      for (const [, session] of ended) session.revokedAt = clock();
      saveSessions();
      saveThreadSessions();
      for (const [key, { sessionId }] of ended) {
        for (const listener of listeners) listener(key, "revoked", sessionId ? { kind: "thread-session", sessionId, userId } : { kind: "user", userId });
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

    /** The name other users may see, or `null` when the provider gave none at the user's latest sign-in. */
    sharedName(userId) {
      return users[userId]?.sharedName ?? null;
    },

    isOwner(user) {
      return isConfiguredOwner(user);
    },
  };
}
