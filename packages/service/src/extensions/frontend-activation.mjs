// Trusted frontend plugin bundle serving and per-user live activation manifest.
//
// Enforces:
// - Bundles are read strictly from SHA-512 verified pinned plugin tarballs (never arbitrary disk
//   paths, never `package.json`, never backend modules, and never untrusted or unvalidated pins).
// - Signed Desktop asset requests (`/plugins/<pluginId>/<version>/<relPath>`) are served only for
//   installed, startup-validated, trusted, pinned plugins that have an effective policy binding
//   and are active on at least one target.
// - Per-user activation manifests (`GET /api/frontend/activation`) and authenticated bundle
//   fetches (`GET /api/frontend/bundles/<pluginId>/<version>/<relPath>`) enforce effective policy
//   binding, user enablement, required permission grants, and target usability (Controller or a
//   paired ready Agent), while reporting clear suspension reasons when unavailable.
import { extname } from "node:path";

import {
  availability,
  computeAssignment,
  hasHostOperationAccess,
  visibleAssignment,
  visibleOperations,
} from "@wyrd-company/kiroshi-service-contract";

import { readTarballEntries } from "../plugins/tarball.mjs";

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

const normalizeRel = (value) => value.replace(/^\.\//u, "");

function isSafeRelativePath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0) return false;
  if (relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) return false;
  const parts = relPath.split("/");
  return parts.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isAllowedFrontendAsset(manifest, relPath) {
  if (!manifest?.frontend?.module) return false;
  const normalized = normalizeRel(relPath);
  if (!isSafeRelativePath(normalized)) return false;
  if (normalized === "package.json" || normalized.startsWith("node_modules/")) return false;
  const backendModule = manifest.backend?.module ? normalizeRel(manifest.backend.module) : null;
  if (backendModule && normalized === backendModule) return false;

  const entry = normalizeRel(manifest.frontend.module);
  if (normalized === entry) return true;
  const ext = extname(normalized).toLowerCase();
  if (!Object.hasOwn(FRONTEND_CONTENT_TYPES, ext)) return false;
  const slash = entry.lastIndexOf("/");
  if (slash !== -1) {
    const dirPrefix = entry.slice(0, slash + 1);
    return normalized.startsWith(dirPrefix);
  }
  return ext === ".js" || ext === ".mjs" || ext === ".css";
}

function frontendOnlyBindings(model, pluginId) {
  const targets = [];
  const boundPolicies = new Set(
    (model.policies ?? []).filter((policy) => policy.plugins.includes(pluginId)).map((policy) => policy.name),
  );
  if (boundPolicies.size === 0) return targets;

  const hasController = (model.bindings ?? []).some(
    (binding) => binding.selector.kind === "controller" && boundPolicies.has(binding.policy),
  );
  if (hasController) targets.push({ target: { kind: "controller" }, status: "active" });

  for (const agent of model.agents ?? []) {
    if (agent.state === "revoked") continue;
    const matched = (model.bindings ?? []).some(
      (binding) =>
        boundPolicies.has(binding.policy) &&
        ((binding.selector.kind === "agent" && binding.selector.agentId === agent.agentId) ||
          (binding.selector.kind === "tag" && agent.tags.includes(binding.selector.tag))),
    );
    if (!matched) continue;
    const ready = agent.state === "approved" && agent.connected && agent.reconciled && agent.serverState === "confirmed";
    targets.push({
      target: { kind: "agent", agentId: agent.agentId, environmentId: agent.server.environmentId },
      status: ready ? "active" : "inactive",
      ...(ready ? {} : { reason: !agent.connected ? "agent_disconnected" : "server_unavailable" }),
    });
  }
  return targets;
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

  function hasActiveGlobalBinding(model, installed) {
    const pluginId = installed.pluginId;
    if (!installed.pinned.manifest.release) {
      return frontendOnlyBindings(model, pluginId).some((entry) => entry.status === "active");
    }
    const assigned = computeAssignment(model);
    return assigned.targets.some((entry) =>
      entry.plugins.some((placement) => placement.pluginId === pluginId && placement.status === "active"),
    );
  }

  /**
   * Resolves a Desktop signed asset request under `/plugins/<pluginId>/<version>/<relPath>`.
   * Returns `{ status, type, body, source }` when the plugin is installed, startup-validated,
   * trusted, pinned at `<version>`, and has an active policy binding; otherwise returns null.
   */
  function resolveSignedAsset(pathname) {
    if (!plugins || !agents || !plugins.isStartupValidated()) return null;
    const trimmed = pathname.startsWith("/plugins/") ? pathname.slice("/plugins/".length) : null;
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
   * Computes the live frontend activation manifest for one authenticated user.
   */
  function getActivation(user, baseRevision) {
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
    const pairedAgentIds = new Set(
      model.agents
        .filter((agent) =>
          userPairings.some((pairing) => pairing.holder === agent.agentId && pairing.environmentId === agent.server.environmentId),
        )
        .map((agent) => agent.agentId),
    );

    const activePlugins = [];
    const suspended = [];
    const startupValidated = plugins.isStartupValidated();

    for (const installed of plugins.listInstalledPlugins()) {
      const manifest = installed.pinned.manifest;
      if (!manifest.frontend?.module) continue;
      const pluginId = installed.pluginId;
      const declaredEntry = normalizeRel(manifest.frontend.module);
      const isEnabled = enabledSet.has(pluginId);
      const configuredEntry = configView.effective.plugins?.[pluginId];
      const trustRevoked = installed.pinned.trust.revokedAt !== null;

      let visiblePlacements = [];
      let activeTargets = [];
      if (manifest.release) {
        for (const targetEntry of assign.targets) {
          const placement = targetEntry.plugins.find((candidate) => candidate.pluginId === pluginId);
          if (placement) visiblePlacements.push({ target: targetEntry.target, placement });
        }
        activeTargets = avail.plugins.find((candidate) => candidate.pluginId === pluginId)?.targets ?? [];
      } else {
        const direct = frontendOnlyBindings(model, pluginId).filter(
          (entry) => entry.target.kind === "controller" || pairedAgentIds.has(entry.target.agentId),
        );
        visiblePlacements = direct.map((entry) => ({
          target: entry.target,
          placement: { status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}) },
        }));
        activeTargets = direct.filter((entry) => entry.status === "active").map((entry) => entry.target);
      }

      const required = [...manifest.access.required];
      const optional = [...manifest.access.optional];
      const granted = plugins.getUserGrants(user.userId, pluginId).granted;
      const missingRequired = required.filter((req) => !hasHostOperationAccess(req, granted));

      if (!startupValidated || trustRevoked) {
        if (isEnabled || visiblePlacements.length > 0 || configuredEntry !== undefined) {
          suspended.push({
            pluginId,
            reason: "grant-revoked",
            detail: trustRevoked ? "trust_revoked" : "startup_unvalidated",
          });
        }
        continue;
      }

      if (!isEnabled) {
        if (visiblePlacements.length > 0 || configuredEntry?.enabled === false) {
          suspended.push({
            pluginId,
            reason: "plugin-disabled",
            detail: "plugin_disabled",
          });
        }
        continue;
      }

      if (missingRequired.length > 0) {
        suspended.push({
          pluginId,
          reason: "grant-revoked",
          detail: "missing_required_grant",
          missingRequired,
        });
        continue;
      }

      if (activeTargets.length === 0) {
        if (visiblePlacements.length > 0) {
          const firstInactive = visiblePlacements.find((entry) => entry.placement.status !== "active");
          suspended.push({
            pluginId,
            reason: "server-unreachable",
            detail: firstInactive?.placement?.reason ?? "target_unavailable",
          });
        } else {
          suspended.push({
            pluginId,
            reason: "not-installed",
            detail: "not_assigned",
          });
        }
        continue;
      }

      activePlugins.push({
        pluginId,
        version: installed.version,
        integrity: installed.pinned.integrity,
        bundlePath: `/plugins/${pluginId}/${installed.version}/${declaredEntry}`,
        apiBundlePath: `frontend/bundles/${pluginId}/${installed.version}/${declaredEntry}`,
        runtime: manifest.backend?.runtime ?? null,
        activeTargets,
        operations: ops.filter((operation) => operation.name.startsWith(`${pluginId}/`)),
        grants: {
          required,
          optional,
          granted,
          missingRequired: [],
        },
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
    };
  }

  function createRoutes({ authenticate, RequestError }) {
    return [
      [
        "GET",
        /^frontend\/activation$/u,
        (request) => {
          const { user, baseRevision } = authenticate(request);
          return [200, getActivation(user, baseRevision)];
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
