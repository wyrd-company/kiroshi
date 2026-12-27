// HTTP routes for local Codex stdio adapter registration, pending thread-session approval
// requests, and thread-session renewal (keeping registration credentials strictly separated
// from session credentials and never extending an approved session's end time).

export function createAdapterRoutes({ accounts, pairings, plugins = null, authenticate, readJson, malformed, RequestError }) {
  /** Resolves manifest-only `{ pluginId, tool, operation, target }` mappings for a session's approved tools (zero placement or availability data). */
  const approvedToolMappings = (tools) => {
    if (!plugins || !Array.isArray(tools)) return [];
    const mappings = [];
    for (const grant of tools) {
      const installed = plugins.getInstalledPlugin(grant.pluginId);
      const ops = installed?.pinned?.manifest?.backend?.operations ?? [];
      const op = ops.find((candidate) => candidate.tool?.name === grant.tool);
      if (op?.tool) {
        mappings.push({
          pluginId: grant.pluginId,
          tool: grant.tool,
          operation: op.name,
          target: op.tool.target,
        });
      }
    }
    return mappings;
  };
  const verifyAdapterBearer = (request) => {
    const header = request.headers.authorization ?? "";
    const match = /^Bearer (\S+)$/u.exec(header);
    const verified = accounts.verifyAdapter(match ? match[1] : "");
    if (!verified.ok) {
      throw new RequestError(401, {
        code: "unauthenticated",
        reason: verified.reason,
        message: "Authenticate with a registered Kiroshi adapter credential.",
      });
    }
    return verified;
  };

  const mapAccountError = (error) => {
    throw new RequestError(error.status ?? 400, {
      code: error.code ?? "invalid_input",
      ...(error.reason ? { reason: error.reason } : {}),
      ...(error.names ? { names: error.names } : {}),
      message: error.message,
    });
  };

  return [
    [
      "GET",
      /^adapters$/u,
      (request) => {
        const { user } = authenticate(request);
        return [200, { adapters: accounts.listAdapters(user) }];
      },
    ],
    [
      "POST",
      /^adapters$/u,
      async (request) => {
        const { user } = authenticate(request);
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw malformed("Send { name, environmentId }.");
        }
        const pairing = pairings.findForUser(user, body.environmentId);
        if (!pairing) {
          throw new RequestError(403, {
            code: "denied",
            reason: "no_pairing",
            message: "Pair this server before registering a local adapter for it.",
          });
        }
        try {
          return [201, accounts.registerAdapter(user, { name: body.name, environmentId: body.environmentId })];
        } catch (error) {
          mapAccountError(error);
        }
      },
    ],
    [
      "DELETE",
      /^adapters\/([A-Za-z0-9._:-]{1,128})$/u,
      (request, [adapterId]) => {
        const { user } = authenticate(request);
        try {
          return [200, { adapterId, revoked: accounts.revokeAdapter(user, adapterId) }];
        } catch (error) {
          mapAccountError(error);
        }
      },
    ],
    [
      "POST",
      /^thread-sessions\/requests$/u,
      async (request) => {
        const { adapter, user } = verifyAdapterBearer(request);
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw malformed("Send { threadId, tools?, ttlMs? }.");
        }
        const pairing = pairings.findForUser(user, adapter.environmentId);
        if (!pairing) {
          throw new RequestError(403, {
            code: "denied",
            reason: "no_pairing",
            message: "The user no longer holds a pairing with this adapter's server.",
          });
        }
        try {
          return [
            201,
            accounts.requestThreadSession(adapter, {
              threadId: body.threadId,
              environmentId: body.environmentId,
              tools: body.tools,
              ttlMs: body.ttlMs,
            }),
          ];
        } catch (error) {
          mapAccountError(error);
        }
      },
    ],
    [
      "POST",
      /^thread-sessions\/requests\/([A-Za-z0-9._:-]{1,128})\/claim$/u,
      (request, [requestId]) => {
        const { adapter } = verifyAdapterBearer(request);
        try {
          const claimed = accounts.claimThreadSessionRequest(adapter, requestId);
          if (claimed?.status === "approved") {
            return [200, { ...claimed, toolMappings: approvedToolMappings(claimed.tools) }];
          }
          return [200, claimed];
        } catch (error) {
          mapAccountError(error);
        }
      },
    ],
    [
      "GET",
      /^thread-sessions\/requests$/u,
      (request) => {
        const { user } = authenticate(request);
        return [200, { requests: accounts.listThreadSessionRequests(user) }];
      },
    ],
    [
      "POST",
      /^thread-sessions\/requests\/([A-Za-z0-9._:-]{1,128})\/approve$/u,
      async (request, [requestId]) => {
        // Checked after the body arrives, so a session that ends meanwhile approves no thread session.
        const body = (await readJson(request)) ?? {};
        const { user, baseRevision } = authenticate(request);
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw malformed("Send an optional { tools?, ttlMs? } object.");
        }
        const pending = accounts.listThreadSessionRequests(user).find((r) => r.requestId === requestId);
        if (pending) {
          const pairing = pairings.findForUser(user, pending.environmentId);
          if (!pairing) {
            throw new RequestError(403, {
              code: "denied",
              reason: "no_pairing",
              message: "Pair this server before approving a thread session on it.",
            });
          }
        }
        try {
          return [
            200,
            accounts.approveThreadSessionRequest(user, requestId, {
              tools: body.tools,
              ttlMs: body.ttlMs,
              baseRevision,
            }),
          ];
        } catch (error) {
          mapAccountError(error);
        }
      },
    ],
    [
      "POST",
      /^thread-sessions\/requests\/([A-Za-z0-9._:-]{1,128})\/deny$/u,
      (request, [requestId]) => {
        const { user } = authenticate(request);
        try {
          return [200, accounts.denyThreadSessionRequest(user, requestId)];
        } catch (error) {
          mapAccountError(error);
        }
      },
    ],
    [
      "POST",
      /^thread-sessions\/renew$/u,
      async (request) => {
        const header = request.headers.authorization ?? "";
        const match = /^Bearer (\S+)$/u.exec(header);
        const token = match ? match[1] : "";
        const body = (await readJson(request)) ?? {};
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw malformed("Send an optional { ttlMs? } object.");
        }
        const verified = accounts.verify(token);
        if (!verified.ok) {
          throw new RequestError(401, {
            code: "unauthenticated",
            reason: verified.reason,
            message: "Renewal requires an active thread session credential.",
          });
        }
        if (verified.kind !== "thread-session") {
          throw new RequestError(403, {
            code: "denied",
            reason: "outside_session_scope",
            message: "Only an approved thread session credential can be renewed.",
          });
        }
        const pairing = pairings.findForUser(verified.user, verified.thread.environmentId);
        if (!pairing) {
          throw new RequestError(403, {
            code: "denied",
            reason: "no_pairing",
            message: "The user no longer holds a pairing with this thread's server.",
          });
        }
        try {
          const renewed = accounts.renewThreadSession(token, {
            ttlMs: body.ttlMs,
            thread: body.thread,
            tools: body.tools,
          });
          return [200, { ...renewed, toolMappings: approvedToolMappings(renewed.tools) }];
        } catch (error) {
          mapAccountError(error);
        }
      },
    ],
  ];
}
