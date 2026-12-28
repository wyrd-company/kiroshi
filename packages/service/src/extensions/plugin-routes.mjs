// Modular HTTP route definitions for Kiroshi plugin lifecycle, user grants, thread sessions,
// configured external connections, and the service contract's `v1/*` operation & placement API.
// Keeps `api.mjs` small while routing all callers through the unified authenticated dispatcher.
import { API_VERSION_HEADER, assignmentIn, authorizeRead, availability, comparePackageVersions, definesPluginRequest, denyUnlessOwner, errorIn, hasHostOperationAccess, isApiValue, labeledAgentTarget, placeOptions, pluginConnectionIn, policyList, refusal, visibleAssignment, visibleConfigurationSchema, visibleOperations } from "@wyrd-company/kiroshi-service-contract";

import { HostOperationConfigError } from "../plugins/connections.mjs";
import { apiErrorHttpStatus } from "../plugins/dispatcher.mjs";
import { createAdapterRoutes } from "./adapter-routes.mjs";
import { createCatalogApi } from "./catalog-api.mjs";
import { filterUsableToolOperations } from "./mcp.mjs";
import { StoredSecretError } from "./stored-secrets.mjs";

const VERSION_HEADER = API_VERSION_HEADER.toLowerCase();

function callerFromSession(verified, pairings, plugins, dispatcher) {
  const userId = verified.user.userId;
  return {
    kind: verified.kind ?? "user",
    userId,
    ...(verified.sessionId ? { sessionId: verified.sessionId } : {}),
    authentication: "ok",
    enabled: dispatcher.getUserEnabled(userId, verified.baseRevision),
    grants: plugins.getUserGrantMap(userId),
    pairings: pairings.contractPairingsForUser(userId),
    ...(verified.thread ? { thread: verified.thread } : {}),
    ...(verified.tools ? { tools: verified.tools } : {}),
    baseRevision: verified.baseRevision,
  };
}

export function createPluginRoutes({
  accounts,
  pairings,
  agents,
  plugins,
  sources,
  updates,
  checks,
  adding,
  configuration,
  dispatcher,
  connections,
  jobs = null,
  authenticate,
  contractCaller,
  readJson,
  malformed,
  RequestError,
}) {
  if (!plugins || !dispatcher || !agents) return [];
  /** Everyone who has an account, with whether a plugin is on for them and what they approved. */
  const people = () => accounts.people().map(({ user: { userId } }) => ({ userId, isOn: configuration.isEnabledFor(userId), grants: plugins.getUserGrantMap(userId) }));
  // A person uses a plugin that is on for them once they allow what it requires.
  const uses = ({ pluginId, pinned }) => ({ isOn, grants }) => {
    const granted = grants[pluginId] ?? [];
    return isOn(pluginId) && pinned.manifest.access.required.every((access) => hasHostOperationAccess(access, granted));
  };
  const catalog = createCatalogApi({ sources, adding, plugins, peopleUsing: (entry) => people().filter(uses(entry)), authenticate, malformed, RequestError });

  const enforceRead = (verified, resource) => {
    const model = agents.getControllerModel(verified.user.userId);
    const caller = callerFromSession(verified, pairings, plugins, dispatcher);
    const decision = authorizeRead(model, caller, resource);
    if (decision.outcome === "error") {
      throw new RequestError(apiErrorHttpStatus(decision.error), decision.error);
    }
    return { model, caller, scope: decision.scope };
  };

  /** The signed-in user of a request that only a service owner makes. */
  const ownerOf = ({ kind, user }) => {
    const denied = denyUnlessOwner(user.owner ? [user.userId] : [], { kind, userId: user.userId });
    if (denied) throw new RequestError(apiErrorHttpStatus(denied), denied);
    return user;
  };

  /** Changes a connection that every plugin can call. The request came before API 1.3 and names no version it needs, so its caller reads a refusal in the version it declares, or in the first. */
  const changeShared = async (request, change) => {
    try {
      return await change();
    } catch (error) {
      if (!(error instanceof HostOperationConfigError || error instanceof StoredSecretError)) throw error;
      const { status, code, message, details } = error;
      throw new RequestError(status, errorIn({ code, message, ...details }, request.headers[VERSION_HEADER] ?? "1.0"));
    }
  };

  /** The installed plugin that a request names. */
  const installedPlugin = (pluginId) => {
    const entry = plugins.getInstalledPlugin(pluginId);
    if (entry !== null) return entry;
    const error = refusal("unknown_plugin", [pluginId], "This plugin is not installed.");
    throw new RequestError(apiErrorHttpStatus(error), error);
  };

  /** How far a person is with an installed plugin. */
  const setupOf = (userId, { pluginId, pinned: { manifest } }) => {
    const access = manifest.access.required;
    const { granted } = plugins.getUserGrants(userId, pluginId);
    return configuration.setup(userId, { pluginId, access, granted: access.filter((name) => hasHostOperationAccess(name, granted)) });
  };
  /** The caller's own part of a required plugin, or nothing for another one. */
  const ownSetup = (userId, entry) => {
    const required = configuration.requirement(entry.pluginId);
    if (required === undefined) return {};
    const { finished, missing } = setupOf(userId, entry);
    return { setup: { first: required.first, finished, missing } };
  };

  return [
    // --- Service Contract v1/* endpoints ---
    [
      "POST",
      /^v1\/calls$/u,
      async (request) => {
        const verified = contractCaller(request);
        const apiVersion = request.headers[VERSION_HEADER];
        const body = await readJson(request);
        const caller = {
          kind: verified.kind ?? "user",
          ...(verified.kind === "user" && { origin: "person" }),
          userId: verified.user.userId,
          sessionKey: verified.key,
          sessionExpiresAtMs: verified.expiresAtMs,
          ...(verified.sessionId ? { sessionId: verified.sessionId } : {}),
          ...(verified.thread ? { thread: verified.thread } : {}),
          ...(verified.tools ? { tools: verified.tools } : {}),
          baseRevision: verified.baseRevision,
        };
        const outcome = await dispatcher.dispatchCall({ caller, request: body, apiVersion });
        if (outcome.outcome === "error") {
          throw new RequestError(apiErrorHttpStatus(outcome.error), outcome.error);
        }
        return [200, outcome.result];
      },
    ],
    [
      "POST",
      /^v1\/calls\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/cancel$/u,
      async (request, [callId]) => {
        const verified = contractCaller(request);
        await readJson(request);
        const caller = {
          kind: verified.kind ?? "user",
          userId: verified.user.userId,
          ...(verified.sessionId ? { sessionId: verified.sessionId } : {}),
          baseRevision: verified.baseRevision,
        };
        return [200, dispatcher.cancelCallerCall(caller, callId)];
      },
    ],
    [
      "GET",
      /^v1\/operations$/u,
      (request) => {
        const verified = contractCaller(request);
        const { model, caller } = enforceRead(verified, "operations");
        const ops = visibleOperations(model, caller);
        const operations =
          caller.kind === "thread-session"
            ? filterUsableToolOperations({ plugins, model, callerModel: caller, operations: ops })
            : ops;
        return [200, { revision: model.revision, operations }];
      },
    ],
    [
      "GET",
      /^v1\/availability$/u,
      (request) => {
        const verified = contractCaller(request);
        const { model, caller } = enforceRead(verified, "availability");
        return [200, availability(model, caller.enabled, caller.pairings)];
      },
    ],
    [
      "GET",
      /^v1\/assignment$/u,
      (request) => {
        const verified = contractCaller(request);
        const { model, caller } = enforceRead(verified, "assignment");
        return [200, assignmentIn(visibleAssignment(model, caller.userId, caller.pairings), request.headers[VERSION_HEADER])];
      },
    ],
    [
      "GET",
      /^v1\/policies$/u,
      (request) => {
        const verified = contractCaller(request);
        const { model } = enforceRead(verified, "policies");
        return [200, policyList(model, request.headers[VERSION_HEADER])];
      },
    ],
    [
      "GET",
      /^v1\/jobs\/([^/]+)\/records$/u,
      (request, [rawInstanceId]) => {
        const verified = contractCaller(request);
        const { caller } = enforceRead(verified, "job-records");
        let instanceId;
        try {
          instanceId = decodeURIComponent(rawInstanceId);
        } catch {
          throw malformed("Invalid job instanceId.");
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(instanceId)) {
          throw malformed("Invalid job instanceId.");
        }
        if (!jobs) return [200, { records: [] }];
        return [200, jobs.getRecords(caller, instanceId)];
      },
    ],

    // --- Controller web UI & management routes (user session only, never thread-session) ---
    [
      "GET",
      /^plugins$/u,
      (request) => {
        const { user } = authenticate(request);
        if (user.owner) updates.ownerReads();
        const model = agents.getControllerModel(user.userId);
        const userPairings = pairings.contractPairingsForUser(user.userId);
        const assignment = visibleAssignment(model, user.userId, userPairings);
        // A service owner sees every Agent, including those whose server they have not paired and cannot call.
        const paired = (target) =>
          target.kind === "controller" || userPairings.some((pairing) => pairing.holder === target.agentId && pairing.environmentId === target.environmentId);
        const everyone = user.owner ? people() : [];
        const installed = plugins.listInstalledPlugins().map((entry) => {
          const manifest = entry.pinned.manifest;
          const assignedTargets = assignment.targets.flatMap(({ target, plugins: placed }) => {
            const placement = placed.find((p) => p.pluginId === entry.pluginId);
            if (!placement) return [];
            const { status, reason, bindings } = placement;
            return [{ target, status, ...(reason ? { reason } : {}), bindings, paired: paired(target) }];
          });
          return {
            pluginId: entry.pluginId,
            version: entry.version,
            retainedVersions: entry.retainedVersions,
            packageName: manifest.packageName,
            hostApi: manifest.hostApi,
            runtime: manifest.backend?.runtime ?? null,
            hasFrontend: Boolean(manifest.frontend),
            requirements: manifest.requirements,
            access: manifest.access,
            configuration: manifest.configuration ? visibleConfigurationSchema(manifest.configuration, user.owner === true) : null,
            operations: manifest.backend?.operations ?? [],
            trust: entry.pinned.trust,
            userGrants: plugins.getUserGrants(user.userId, entry.pluginId).granted,
            assignedTargets,
            ...ownSetup(user.userId, entry),
            // What is left to do where it is active, a newer version, the kept ones it can still move to, where an owner can place it with `plugin.place`, where its package came from and how many people use it.
            ...(user.owner
              ? {
                  ...(checks.declaresCheck(entry.pluginId) && {
                    checks: assignedTargets.filter(({ status }) => status === "active").map(({ target }) => ({ target, result: checks.resultFor(target, entry.pluginId, entry.version) })),
                  }),
                  update: updates.updateOf(entry),
                  newerVersions: entry.retainedVersions.filter((version) => comparePackageVersions(version, entry.version) > 0),
                  placeKinds: manifest.release.places,
                  places: placeOptions(model, entry.pluginId, manifest.release),
                  source: entry.pinned.source,
                  people: { using: everyone.filter(uses(entry)).length, total: everyone.length },
                }
              : {}),
          };
        });
        const targetReach = assignment.targets.map((entry) => {
          const isController = entry.target.kind === "controller";
          const key = isController ? "controller" : entry.target.agentId;
          const ownStore = isController ? "controller" : "agent";
          const reach = isController
            ? [...model.controller.reach]
            : [...(model.agents.find((candidate) => candidate.agentId === entry.target.agentId)?.reach ?? ["agent"])];
          const confirmedStores = [...(model.confirmedReach?.[key] ?? [])];
          const additionalStores = reach.filter((store) => store !== ownStore);
          return {
            key,
            target: entry.target,
            ownStore,
            reach,
            additionalStores,
            confirmedStores,
          };
        });
        return [200, { revision: model.revision, startupValidated: plugins.isStartupValidated(), plugins: installed, targetReach }];
      },
    ],
    [
      "GET",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/people$/u,
      (request, [pluginId]) => {
        enforceRead(contractCaller(request, "1.3"), "plugin-people");
        const entry = installedPlugin(pluginId);
        const people = accounts.people().map(({ user, lastSeenAt }) => ({
          user,
          ...(lastSeenAt && { lastSeenAt }),
          enabled: configuration.isEnabledFor(user.userId)(pluginId),
          ...setupOf(user.userId, entry),
        }));
        return [200, { pluginId, people }];
      },
    ],
    [
      "POST",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/check$/u,
      async (request, [pluginId]) => {
        const body = await readJson(request);
        ownerOf(contractCaller(request, "1.3"));
        if (!isApiValue("PluginCheckRequest", body)) throw malformed("Send a PluginCheckRequest: { target }.");
        installedPlugin(pluginId);
        const { target } = body;
        const { error, result } = await checks.check(target, pluginId);
        if (error) throw new RequestError(apiErrorHttpStatus(error), error);
        const agent = agents.getControllerModel().agents.find(({ agentId }) => agentId === target.agentId);
        return [200, { target: agent ? labeledAgentTarget(agent) : target, result }];
      },
    ],
    ["GET", /^plugin-catalog$/u, catalog.list],
    [
      "GET",
      /^plugin-sources$/u,
      (request) => {
        enforceRead(contractCaller(request, "1.3"), "plugin-sources");
        return [200, sources.describe()];
      },
    ],
    [
      "POST",
      /^plugin-sources$/u,
      async (request) => {
        const body = await readJson(request);
        return [201, await catalog.addSource(ownerOf(contractCaller(request, "1.3")), body)];
      },
    ],
    [
      "PUT",
      /^plugin-sources\/([A-Za-z0-9-]{1,64})$/u,
      async (request, [organization]) => {
        const body = await readJson(request);
        return [200, await catalog.setSourceToken(ownerOf(contractCaller(request, "1.3")), organization.toLowerCase(), body)];
      },
    ],
    [
      "DELETE",
      /^plugin-sources\/([A-Za-z0-9-]{1,64})$/u,
      async (request, [organization]) => [200, await catalog.removeSource(ownerOf(contractCaller(request, "1.3")), organization.toLowerCase())],
    ],
    [
      "POST",
      /^plugins\/stage$/u,
      async (request) => {
        const { user } = authenticate(request);
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw malformed("Send a plugin source object, such as { kind: 'local', directory } or { kind: 'public-registry', packageName, version, registryUrl }.");
        }
        if (Object.hasOwn(body, "source")) return catalog.stage(request, user, body);
        if (Object.hasOwn(body, "pluginId")) return catalog.stageUpdate(request, user, body);
        const report = await plugins.stagePackage(user, body, { controllerModel: agents.getControllerModel(user.userId) });
        return [201, { ...report, ...adding.review(user, report.stagedId) }];
      },
    ],
    [
      "POST",
      /^plugins\/add$/u,
      async (request) => {
        const { user, kind } = contractCaller(request, "1.2");
        const body = await readJson(request);
        if (!isApiValue("PluginAddRequest", body)) {
          throw malformed("Send a PluginAddRequest: { requestId, stagedId, places, use, confirm, expectedRevision, expectedBaseRevision }.");
        }
        if (!definesPluginRequest(request.headers[VERSION_HEADER], body)) throw malformed("Adding a plugin as `required` needs Kiroshi API 1.3.");
        return [201, await adding.add(user, body, kind, request.headers[VERSION_HEADER])];
      },
    ],
    [
      "POST",
      /^plugins\/update$/u,
      async (request) => {
        const { user, kind } = contractCaller(request, "1.3");
        const body = await readJson(request);
        if (!isApiValue("PluginUpdateRequest", body)) {
          throw malformed("Send a PluginUpdateRequest: { requestId, stagedId, places?, base?, confirm, expectedRevision, expectedBaseRevision }.");
        }
        return [200, await adding.update(user, body, kind)];
      },
    ],
    [
      "POST",
      /^plugins\/trust$/u,
      async (request) => {
        const { user } = authenticate(request);
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || typeof body.stagedId !== "string") {
          throw malformed("Send { stagedId, confirmRuntimeChange?, confirm? }.");
        }
        const result = await plugins.trustAndPin(user, {
          stagedId: body.stagedId,
          confirmRuntimeChange: body.confirmRuntimeChange === true,
          ...(body.confirm !== undefined ? { confirm: body.confirm } : {}),
          getControllerModel: () => agents.getControllerModel(user.userId),
        });
        agents.syncAfterPluginMutation(user, "plugin.trust", result.pluginId, result.confirmedExposure);
        return [201, result];
      },
    ],
    [
      "POST",
      /^plugins\/pin$/u,
      async (request) => {
        const { user } = authenticate(request);
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || typeof body.pluginId !== "string" || typeof body.version !== "string") {
          throw malformed("Send { pluginId, version, confirmRuntimeChange?, confirm? }.");
        }
        const result = plugins.pinVersion(user, {
          pluginId: body.pluginId,
          version: body.version,
          confirmRuntimeChange: body.confirmRuntimeChange === true,
          ...(body.confirm !== undefined ? { confirm: body.confirm } : {}),
          getControllerModel: () => agents.getControllerModel(user.userId),
        });
        agents.syncAfterPluginMutation(user, "plugin.pin", result.pluginId, result.confirmedExposure);
        return [200, result];
      },
    ],
    [
      "DELETE",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)$/u,
      async (request, [pluginId]) => {
        const { user } = authenticate(request);
        await agents.applyOwnerChange(user, { change: { kind: "plugin.remove", pluginId } });
        return [200, { removed: pluginId }];
      },
    ],
    [
      "POST",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/revoke-trust$/u,
      async (request, [pluginId]) => {
        const { user } = authenticate(request);
        const body = (await readJson(request)) ?? {};
        const result = plugins.revokeTrust(user, { pluginId, ...(typeof body?.version === "string" ? { version: body.version } : {}) });
        agents.syncAfterPluginMutation(user, "plugin.revoke_trust", pluginId);
        return [200, result];
      },
    ],
    [
      "POST",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/grants$/u,
      async (request, [pluginId]) => {
        const { user } = authenticate(request);
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || !Array.isArray(body.access)) {
          throw malformed("Send { access: [...] }.");
        }
        // Strictly self-consented: userId always comes from the authenticated session, never body.
        if (body.userId !== undefined && body.userId !== user.userId) {
          throw new RequestError(403, { code: "denied", reason: "outside_session_scope", message: "Each user must approve their own permission grants." });
        }
        return [200, plugins.grantUserAccess(user, { userId: user.userId, pluginId, access: body.access })];
      },
    ],
    [
      "DELETE",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/grants$/u,
      async (request, [pluginId]) => {
        const { user } = authenticate(request);
        const body = (await readJson(request)) ?? {};
        const targetUserId = typeof body?.userId === "string" ? body.userId : user.userId;
        return [200, plugins.revokeUserAccess(user, { userId: targetUserId, pluginId, ...(Array.isArray(body?.access) ? { access: body.access } : {}) })];
      },
    ],
    [
      "GET",
      /^controller\/history$/u,
      (request) => {
        const { user } = authenticate(request);
        return [200, agents.getChangeHistory(user)];
      },
    ],
    [
      "POST",
      /^thread-sessions$/u,
      async (request) => {
        // Checked after the body arrives, so a session that ends meanwhile starts no thread session.
        const body = await readJson(request);
        const { user } = authenticate(request);
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw malformed("Send { environmentId, threadId, tools, ttlMs? }.");
        }
        // Verify the user holds a pairing with the thread's server before approving a thread session.
        const pairing = pairings.findForUser(user, body.environmentId);
        if (!pairing) {
          throw new RequestError(403, { code: "denied", reason: "no_pairing", message: "Pair this server before approving a thread session on it." });
        }
        try {
          return [
            201,
            accounts.issueThreadSession(user, {
              environmentId: body.environmentId,
              threadId: body.threadId,
              tools: body.tools,
              ttlMs: body.ttlMs,
            }),
          ];
        } catch (error) {
          throw new RequestError(error.status ?? 400, { code: error.code ?? "invalid_input", reason: error.reason ?? "malformed_request", message: error.message });
        }
      },
    ],
    [
      "DELETE",
      /^thread-sessions\/([A-Za-z0-9._:-]{1,128})$/u,
      (request, [sessionId]) => {
        const { user } = authenticate(request);
        try {
          const revoked = accounts.revokeThreadSession(user, sessionId);
          return [200, { sessionId, revoked }];
        } catch (error) {
          throw new RequestError(error.status ?? 403, { code: error.code ?? "denied", reason: error.reason ?? "not_owner", message: error.message });
        }
      },
    ],
    [
      "GET",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/connections$/u,
      (request, [pluginId]) => {
        enforceRead(contractCaller(request, "1.3"), "plugin-connections");
        const listed = connections.ofPlugin(pluginId);
        return [200, { ...listed, connections: listed.connections.map((connection) => pluginConnectionIn(connection, request.headers[VERSION_HEADER])) }];
      },
    ],
    [
      "PUT",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/connections\/([a-z0-9-]{1,48})$/u,
      async (request, [pluginId, name]) => {
        const body = await readJson(request);
        const user = ownerOf(contractCaller(request, "1.3"));
        if (!isApiValue("PluginConnectionSet", body)) throw malformed("Send a PluginConnectionSet: { url, credential? }.");
        return [200, pluginConnectionIn(await connections.setOfPlugin(user, pluginId, name, body), request.headers[VERSION_HEADER])];
      },
    ],
    [
      "DELETE",
      /^plugins\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/connections\/([a-z0-9-]{1,48})$/u,
      async (request, [pluginId, name]) => [200, pluginConnectionIn(await connections.removeOfPlugin(ownerOf(contractCaller(request, "1.3")), pluginId, name), request.headers[VERSION_HEADER])],
    ],
    [
      "GET",
      /^connections$/u,
      (request) => {
        const { user } = authenticate(request);
        return [200, { connections: connections.list(user) }];
      },
    ],
    [
      "POST",
      /^connections$/u,
      async (request) => {
        const { user } = authenticate(request);
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw malformed("Send { name, url, allowedActions, bearerToken? or credential?, headers?, onlyPlugin?, personOnly?, controllerOnly?, signed? }.");
        }
        return [201, await changeShared(request, () => connections.register(user, body))];
      },
    ],
    [
      "DELETE",
      /^connections\/([a-z0-9][a-z0-9._-]{0,63})$/u,
      async (request, [name]) => {
        const { user } = authenticate(request);
        return [200, await changeShared(request, () => connections.remove(user, name))];
      },
    ],
    ...(jobs
      ? [
          [
            "GET",
            /^jobs$/u,
            (request) => {
              const { user } = authenticate(request);
              return [200, { jobs: jobs.listJobs(user) }];
            },
          ],
          [
            "POST",
            /^jobs$/u,
            async (request) => {
              const { user } = authenticate(request);
              const body = await readJson(request);
              if (typeof body !== "object" || body === null || Array.isArray(body)) {
                throw malformed("Send { pluginId, job, environmentId?, input?, intervalMs?, startAt? }.");
              }
              return [201, jobs.enableJob(user, body)];
            },
          ],
          [
            "DELETE",
            /^jobs\/([^/]+)$/u,
            (request, [rawInstanceId]) => {
              const { user } = authenticate(request);
              let instanceId;
              try {
                instanceId = decodeURIComponent(rawInstanceId);
              } catch {
                throw malformed("Invalid job instanceId.");
              }
              return [200, jobs.disableJob(user, instanceId)];
            },
          ],
          [
            "POST",
            /^jobs\/tick$/u,
            async (request) => {
              const { user } = authenticate(request);
              if (!user.owner) {
                throw new RequestError(403, { code: "denied", reason: "not_owner", message: "Only a service owner can trigger a scheduler tick." });
              }
              const body = (await readJson(request)) ?? {};
              const records = await jobs.tick(typeof body?.now === "number" ? body.now : undefined);
              return [200, { dispatched: records.length }];
            },
          ],
        ]
      : []),
    ...createAdapterRoutes({ accounts, pairings, plugins, authenticate, readJson, malformed, RequestError }),
  ];
}
