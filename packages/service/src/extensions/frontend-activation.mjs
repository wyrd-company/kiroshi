// Trusted frontend plugin bundle serving and per-user live activation manifest.
//
// Enforces:
// - Bundles are read strictly from SHA-512 verified pinned plugin tarballs (never arbitrary disk
//   paths, never undeclared files or helper modules, and never untrusted or unvalidated pins).
// - Signed Desktop asset requests under the reserved `/plugins/managed/<pluginId>/<version>/<entry>`
//   URL space are served exclusively by this verified resolver and never fall through to static
//   `--plugin-bundles` directories.
// - Per-user activation manifests (`GET /api/frontend/activation`) and authenticated bundle
//   fetches (`GET /api/frontend/bundles/<pluginId>/<version>/<entry>`) enforce effective policy
//   binding, user enablement, required permission grants, target usability, and transitive
//   required plugin dependencies (`kiroshi.dependencies`), reporting clear suspension reasons.
import { extname } from "node:path";

import {
  agentReadiness,
  agentTarget,
  assignedPlugins,
  availability,
  computeAssignment,
  hasHostOperationAccess,
  pinnedRelease,
  placementStatus,
  visibleAssignment,
  visibleOperations,
} from "@wyrd-company/kiroshi-service-contract";

import { readTarballEntries } from "../plugins/tarball.mjs";

export const MANAGED_PLUGIN_PREFIX = "/plugins/managed/";

const PLUGIN_ID_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u;
const VERSION_RE = /^[A-Za-z0-9._+-]{1,128}$/u;
const MAX_CACHED_TARBALLS = 128;

const FRONTEND_CONTENT_TYPES = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

/** The plugins placed beside an Agent's server. One that waits for approval has those it gets with it. */
export const placedBeside = (model, agent) => assignedPlugins(model, { ...agent, state: "approved" });

const normalizeRel = (value) => value.replace(/^\.\//u, "");

function isSafeRelativePath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) return false;
  if (relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) return false;
  const parts = relPath.split("/");
  return parts.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * Serves strictly the declared `kiroshi.frontend.module` entry from the verified package tarball.
 * Undeclared files (such as backend helpers or other package modules) are never exposed.
 */
function isAllowedFrontendAsset(manifest, relPath) {
  if (!manifest?.frontend?.module) return false;
  const normalized = normalizeRel(relPath);
  if (!isSafeRelativePath(normalized)) return false;
  const entry = normalizeRel(manifest.frontend.module);
  return normalized === entry;
}

export function createFrontendActivation({ plugins, agents, pairings, configuration, dispatcher }) {
  const tarballCache = new Map();

  function getVerifiedEntries(pinned) {
    const primaryRef = pinned?.packages?.[0];
    if (!primaryRef?.integrity) return null;
    const cached = tarballCache.get(primaryRef.integrity);
    if (cached) return cached;
    let bytes;
    try {
      bytes = plugins.getTarballBytes(primaryRef.integrity);
    } catch {
      return null;
    }
    if (!bytes) return null;
    const entries = readTarballEntries(bytes);
    if (tarballCache.size >= MAX_CACHED_TARBALLS) {
      const oldest = tarballCache.keys().next().value;
      if (oldest !== undefined) tarballCache.delete(oldest);
    }
    tarballCache.set(primaryRef.integrity, entries);
    return entries;
  }

  function readVerifiedFrontendFile(installed, relPath) {
    const manifest = installed?.pinned?.manifest;
    if (!isAllowedFrontendAsset(manifest, relPath)) return null;
    const entries = getVerifiedEntries(installed.pinned);
    if (!entries) return null;
    const normalized = normalizeRel(relPath);
    const body = entries.get(normalized);
    if (!body) return null;
    const ext = extname(normalized).toLowerCase();
    return {
      type: FRONTEND_CONTENT_TYPES[ext] ?? "text/javascript; charset=utf-8",
      body,
    };
  }

  function hasActiveGlobalBinding(model, { pluginId }) {
    const assigned = computeAssignment(model);
    return assigned.targets.some((entry) =>
      entry.plugins.some((placement) => placement.pluginId === pluginId && placement.status === "active"),
    );
  }

  /**
   * Resolves a Desktop signed asset request under `/plugins/managed/<pluginId>/<version>/<relPath>`.
   * Returns `{ status, type, body, source }` when the plugin is installed, startup-validated,
   * trusted, pinned at `<version>`, and has an active policy binding; otherwise returns null.
   */
  function resolveSignedAsset(pathname) {
    if (!plugins || !agents || !plugins.isStartupValidated()) return null;
    const trimmed = pathname.startsWith(MANAGED_PLUGIN_PREFIX) ? pathname.slice(MANAGED_PLUGIN_PREFIX.length) : null;
    if (!trimmed) return null;
    const firstSlash = trimmed.indexOf("/");
    if (firstSlash <= 0) return null;
    const pluginId = trimmed.slice(0, firstSlash);
    const rest = trimmed.slice(firstSlash + 1);
    const secondSlash = rest.indexOf("/");
    if (secondSlash <= 0) return null;
    const version = rest.slice(0, secondSlash);
    const relPath = rest.slice(secondSlash + 1);
    if (!PLUGIN_ID_RE.test(pluginId) || !VERSION_RE.test(version) || !isSafeRelativePath(relPath)) return null;

    const installed = plugins.getInstalledPlugin(pluginId);
    if (!installed || installed.version !== version) return null;
    if (installed.pinned.trust.revokedAt !== null) return null;
    if (!installed.pinned.manifest.frontend?.module) return null;

    const model = agents.getControllerModel();
    if (!hasActiveGlobalBinding(model, installed)) return null;

    const file = readVerifiedFrontendFile(installed, relPath);
    if (!file) return null;
    return { status: 200, type: file.type, body: file.body, source: "plugin" };
  }

  /**
   * Computes the live frontend activation manifest for one authenticated user, evaluating
   * enablement, trust, required grants, usable active targets, and transitive required plugin
   * dependencies per user.
   */
  function getActivation(user, baseRevision, servers = []) {
    const model = agents.getControllerModel(user.userId);
    const configView = configuration.get(user, baseRevision);
    const enabledList = dispatcher.getUserEnabled(user.userId, baseRevision);
    const enabledSet = new Set(enabledList);
    const userPairings = pairings.contractPairingsForUser(user.userId);
    const avail = availability(model, enabledList, userPairings);
    const assign = visibleAssignment(model, user.userId, userPairings);
    const ops = visibleOperations(model, {
      kind: "user",
      userId: user.userId,
      authentication: "ok",
      enabled: enabledList,
      grants: {},
      pairings: userPairings,
    });
    const startupValidated = plugins.isStartupValidated();
    const installedList = plugins.listInstalledPlugins();

    // Pass 1: evaluate every installed plugin (including backend-only dependencies) for this user.
    const evaluationByPlugin = new Map();
    for (const installed of installedList) {
      const manifest = installed.pinned.manifest;
      const pluginId = installed.pluginId;
      const isEnabled = enabledSet.has(pluginId);
      const configuredEntry = configView.effective.plugins?.[pluginId];
      const trustRevoked = installed.pinned.trust.revokedAt !== null;

      const visiblePlacements = assign.targets.flatMap(({ plugins: placed }) => placed.filter((candidate) => candidate.pluginId === pluginId));
      const activeTargets = avail.plugins.find((candidate) => candidate.pluginId === pluginId)?.targets ?? [];

      const required = [...manifest.access.required];
      const optional = [...manifest.access.optional];
      const granted = plugins.getUserGrants(user.userId, pluginId).granted;
      const missingRequired = required.filter((req) => !hasHostOperationAccess(req, granted));

      let status;
      if (!startupValidated || trustRevoked) {
        const relevant = isEnabled || visiblePlacements.length > 0 || configuredEntry !== undefined;
        status = {
          active: false,
          relevant,
          reason: "grant-revoked",
          detail: trustRevoked ? "trust_revoked" : "startup_unvalidated",
        };
      } else if (!isEnabled) {
        const relevant = visiblePlacements.length > 0 || configuredEntry?.enabled === false;
        status = {
          active: false,
          relevant,
          reason: "plugin-disabled",
          detail: "plugin_disabled",
        };
      } else if (missingRequired.length > 0) {
        status = {
          active: false,
          relevant: true,
          reason: "grant-revoked",
          detail: "missing_required_grant",
          missingRequired,
        };
      } else if (activeTargets.length === 0) {
        if (visiblePlacements.length > 0) {
          const firstInactive = visiblePlacements.find((placement) => placement.status !== "active");
          status = {
            active: false,
            relevant: true,
            reason: "server-unreachable",
            detail: firstInactive?.reason ?? "target_unavailable",
          };
        } else {
          status = {
            active: false,
            relevant: true,
            reason: "not-installed",
            detail: "not_assigned",
          };
        }
      } else {
        status = {
          active: true,
          relevant: true,
          activeTargets,
          grants: { required, optional, granted, missingRequired: [] },
        };
      }

      evaluationByPlugin.set(pluginId, { installed, manifest, status });
    }

    // Pass 2: propagate required dependency unavailability transitively across the dependency graph.
    let changed = true;
    let passes = 0;
    while (changed && passes <= installedList.length) {
      changed = false;
      passes += 1;
      for (const [pluginId, record] of evaluationByPlugin) {
        if (!record.status.active) continue;
        const deps = Object.keys(record.manifest.dependencies ?? {}).sort();
        for (const depId of deps) {
          const depRecord = evaluationByPlugin.get(depId);
          if (!depRecord) {
            record.status = {
              active: false,
              relevant: true,
              reason: "not-installed",
              detail: `dependency_missing:${depId}`,
              dependency: depId,
            };
            changed = true;
            break;
          }
          if (!depRecord.status.active) {
            record.status = {
              active: false,
              relevant: true,
              reason: depRecord.status.reason,
              detail: `dependency_${depRecord.status.detail}`,
              dependency: depId,
            };
            changed = true;
            break;
          }
        }
        evaluationByPlugin.set(pluginId, record);
      }
    }

    // Pass 3: build active and suspended lists for frontend-bearing plugins.
    const activePlugins = [];
    const suspended = [];
    for (const installed of installedList) {
      const manifest = installed.pinned.manifest;
      if (!manifest.frontend?.module) continue;
      const pluginId = installed.pluginId;
      const declaredEntry = normalizeRel(manifest.frontend.module);
      const { status } = evaluationByPlugin.get(pluginId);

      if (!status.active) {
        if (status.relevant) {
          suspended.push({
            pluginId,
            reason: status.reason,
            detail: status.detail,
            ...(status.missingRequired ? { missingRequired: status.missingRequired } : {}),
            ...(status.dependency ? { dependency: status.dependency } : {}),
          });
        }
        continue;
      }

      activePlugins.push({
        pluginId,
        version: installed.version,
        integrity: installed.pinned.integrity,
        ...(manifest.icon && { icon: manifest.icon }),
        bundlePath: `${MANAGED_PLUGIN_PREFIX}${pluginId}/${installed.version}/${declaredEntry}`,
        apiBundlePath: `frontend/bundles/${pluginId}/${installed.version}/${declaredEntry}`,
        runtime: manifest.backend?.runtime ?? null,
        activeTargets: status.activeTargets,
        operations: ops.filter((operation) => operation.name.startsWith(`${pluginId}/`)),
        grants: status.grants,
      });
    }

    return {
      revision: model.revision,
      user: {
        userId: user.userId,
        name: user.name ?? null,
        email: user.email ?? null,
        owner: user.owner === true,
      },
      plugins: activePlugins,
      suspended,
      waitingServers: waitingServers(model, user, enabledList, userPairings, servers),
    };
  }

  /**
   * The servers among `named`, those of the caller's T3 Code window, that wait to be connected for this person:
   * a plugin that is on for them runs beside the server, or will once an owner approves its Agent. A server
   * that the request does not name is never mentioned, and one that no such plugin uses is left out like one
   * that Kiroshi does not know.
   */
  function waitingServers(model, user, enabled, userPairings, named) {
    return [...new Set(named)].flatMap((environmentId) => {
      const agents = model.agents.filter(({ server, state }) => server.environmentId === environmentId && state !== "revoked");
      const agent = agents.find(({ state }) => state === "approved") ?? agents[0];
      if (agent === undefined || userPairings.some((pairing) => pairing.holder === agent.agentId && pairing.environmentId === environmentId)) return [];
      const placed = placedBeside(model, agent);
      const waiting = model.plugins.filter((plugin) => {
        if (!enabled.includes(plugin.pluginId) || !placed.has(plugin.pluginId) || pinnedRelease(plugin).revoked) return false;
        const { reason } = placementStatus(model, plugin, agentTarget(agent), { ...agent, state: "approved" });
        // Approving an Agent also confirms what runs beside its server.
        return reason !== "incompatible" && (reason !== "exposure_unconfirmed" || agent.state === "pending");
      });
      if (waiting.length === 0) return [];
      const readiness = agentReadiness(agent);
      const reason = pairings.staysEnded(user.userId, environmentId) ? "ended" : readiness === "server_unconfirmed" ? undefined : readiness;
      return [{ environmentId, plugins: waiting.map(({ pluginId }) => pluginId), ...(reason && { reason }) }];
    });
  }

  function createRoutes({ authenticate, readJson, malformed, RequestError }) {
    return [
      [
        "GET",
        /^frontend\/activation$/u,
        (request) => {
          const { user, baseRevision } = authenticate(request);
          return [200, getActivation(user, baseRevision, new URL(request.url, "http://service").searchParams.getAll("server"))];
        },
      ],
      [
        // The window's own way, whose servers do not have to fit into an address.
        "POST",
        /^frontend\/activation$/u,
        async (request) => {
          const { user, baseRevision } = authenticate(request);
          const body = await readJson(request);
          if (!Array.isArray(body?.servers)) throw malformed("Send { servers }, with the environment IDs of the window's servers.");
          return [200, getActivation(user, baseRevision, body.servers)];
        },
      ],
      [
        "GET",
        /^frontend\/bundles\/([a-z0-9]+(?:[.-][a-z0-9]+)*)\/([A-Za-z0-9._+-]{1,128})\/(.+)$/u,
        (request, [pluginId, version, rawRelPath]) => {
          const { user, baseRevision } = authenticate(request);
          let relPath;
          try {
            relPath = decodeURIComponent(rawRelPath);
          } catch {
            throw new RequestError(400, { code: "invalid_input", reason: "malformed_request", message: "Invalid plugin bundle path." });
          }
          if (!isSafeRelativePath(relPath)) {
            throw new RequestError(400, { code: "invalid_input", reason: "malformed_request", message: "Invalid plugin bundle path." });
          }
          const activation = getActivation(user, baseRevision);
          const active = activation.plugins.find((entry) => entry.pluginId === pluginId && entry.version === version);
          if (!active) {
            const suspended = activation.suspended.find((entry) => entry.pluginId === pluginId);
            if (suspended) {
              throw new RequestError(403, {
                code: "denied",
                reason: suspended.detail,
                message: `Frontend bundle for ${pluginId} is not active for this user (${suspended.reason}).`,
              });
            }
            throw new RequestError(404, { code: "not_found", message: `Frontend bundle ${pluginId}@${version} is not available.` });
          }
          const installed = plugins.getInstalledPlugin(pluginId);
          if (!installed || installed.version !== version) {
            throw new RequestError(404, { code: "not_found", message: `Frontend bundle ${pluginId}@${version} is not installed.` });
          }
          const file = readVerifiedFrontendFile(installed, relPath);
          if (!file) {
            throw new RequestError(404, { code: "not_found", message: `Frontend asset ${relPath} was not found in ${pluginId}@${version}.` });
          }
          return [
            200,
            file.body,
            {
              raw: true,
              contentType: file.type,
              headers: { "X-Content-Type-Options": "nosniff" },
            },
          ];
        },
      ],
    ];
  }

  return {
    resolveSignedAsset,
    getActivation,
    createRoutes,
  };
}
