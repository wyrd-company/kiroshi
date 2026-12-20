// Controller plugin package lifecycle manager and registry-free Agent package store.
//
// Enforces:
// - Owner-only staging, trust, pinning, upgrade, offline rollback, removal and trust revocation.
// - Public registry, private registry (credentials kept on Controller only) and local directory
//   sources with lifecycle scripts permanently disabled.
// - Single version pin across all targets, checked against every assigned target (connected,
//   offline or never-reported) plus dependency & cycle checks before replacing the working pin.
// - Retention of hashed backend and locked dependency tarballs (SHA-512 SRI) for offline rollback
//   and registry-free Agent installation.
// - Distinct owner trust vs per-user permission grants & revocation, plus fresh trust on runtime
//   changes (`javascript` <-> `wasm`).
// - Startup validation of the entire installed set before activation; installation alone activates
//   nothing on any target.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import {
  acceptsVersion,
  assessTrustChange,
  checkPinCompatibility,
  checkPluginRemoval,
  describeBackendExposure,
  satisfiesRange,
  toInstalledPluginsModel,
  validateInstalledSet,
  validatePluginManifest,
} from "@wyrd-company/kiroshi-service-contract";

import { privateDirectory, readRecord, writeRecord } from "../extensions/store.mjs";
import { fetchPackageSource } from "./sources.mjs";
import { extractTarball, integrityFileKey, verifyIntegrity } from "./tarball.mjs";

export const PLUGINS_FILE = "plugins.json";
export const GRANTS_FILE = "grants.json";
const SAFE_NPM_NAME = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/u;

export class PluginLifecycleError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "PluginLifecycleError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function assertOwner(actor, action) {
  if (!actor || actor.owner !== true) {
    throw new PluginLifecycleError(403, "denied", `Only a service owner can ${action}.`, { reason: "not_owner" });
  }
}

function safeDepTarget(packageDir, depName) {
  if (typeof depName !== "string" || !SAFE_NPM_NAME.test(depName) || depName.includes("..")) {
    throw new PluginLifecycleError(400, "invalid_input", `Invalid dependency package name: ${String(depName)}`, { reason: "malformed_request" });
  }
  const nodeModules = resolve(packageDir, "node_modules");
  const target = resolve(nodeModules, ...depName.split("/"));
  if (target !== nodeModules && !target.startsWith(nodeModules + sep)) {
    throw new PluginLifecycleError(400, "invalid_input", `Dependency package path escapes node_modules: ${depName}`, { reason: "malformed_request" });
  }
  return target;
}

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function extractPackageWithDependencies(installDir, primaryBytes, dependencies) {
  rmSync(installDir, { recursive: true, force: true });
  mkdirSync(installDir, { recursive: true, mode: 0o700 });
  extractTarball(primaryBytes, installDir);
  const lockedMeta = [];
  for (const dep of dependencies) {
    const depDir = safeDepTarget(installDir, dep.name);
    extractTarball(dep.tarballBytes, depDir);
    const depPkgPath = join(depDir, "package.json");
    if (existsSync(depPkgPath)) {
      const depPkg = readJsonFile(depPkgPath);
      lockedMeta.push({
        name: dep.name,
        version: dep.version,
        ...(Array.isArray(depPkg.os) ? { os: depPkg.os } : {}),
        ...(Array.isArray(depPkg.cpu) ? { cpu: depPkg.cpu } : {}),
        ...(depPkg.scripts && typeof depPkg.scripts === "object" ? { scripts: depPkg.scripts } : {}),
      });
    } else {
      lockedMeta.push({ name: dep.name, version: dep.version });
    }
  }
  return lockedMeta;
}

/**
 * Creates the Controller's plugin package lifecycle, trust, rollback and user-grant manager.
 */
export function createPluginManager({
  storeDir,
  controllerRuntime,
  workerHost,
  reach = ["controller"],
  clock = Date.now,
  log = () => {},
  onAccessRevoked = null,
  onTrustRevoked = null,
}) {
  if (!controllerRuntime || typeof controllerRuntime.hostApi !== "string") {
    throw new Error("createPluginManager requires controllerRuntime.");
  }
  const root = privateDirectory(resolve(storeDir));
  const tarballsDir = privateDirectory(join(root, "tarballs"));
  const installedRoot = privateDirectory(join(root, "installed"));
  const stagingRoot = privateDirectory(join(root, "staging"));
  const pluginsFile = join(root, PLUGINS_FILE);
  const grantsFile = join(root, GRANTS_FILE);

  const initialPlugins = readRecord(pluginsFile, null);
  const pluginStore = {
    plugins: initialPlugins?.plugins && typeof initialPlugins.plugins === "object" && !Array.isArray(initialPlugins.plugins) ? initialPlugins.plugins : {},
  };
  const initialGrants = readRecord(grantsFile, null);
  const grantStore = {
    users: initialGrants?.users && typeof initialGrants.users === "object" && !Array.isArray(initialGrants.users) ? initialGrants.users : {},
  };

  const staged = new Map();
  let startupValidated = false;

  const savePlugins = () => writeRecord(pluginsFile, pluginStore);
  const saveGrants = () => writeRecord(grantsFile, grantStore);
  const nowIso = () => new Date(clock()).toISOString();
  const tarballPath = (integrity) => join(tarballsDir, `${integrityFileKey(integrity)}.tgz`);
  const releaseDir = (pluginId, version) => join(installedRoot, pluginId, version);

  const persistTarball = (integrity, bytes) => {
    const file = tarballPath(integrity);
    if (!existsSync(file)) {
      writeFileSync(file, bytes, { mode: 0o600 });
    }
  };

  const verifyStoredTarball = (ref) => {
    const file = tarballPath(ref.integrity);
    if (!existsSync(file)) return "missing_tarball";
    const bytes = readFileSync(file);
    return verifyIntegrity(bytes, ref.integrity) ? "ok" : "integrity_mismatch";
  };

  const installedSummaryList = () =>
    Object.values(pluginStore.plugins).map((record) => {
      const pinned = record.releases[record.version];
      return {
        pluginId: record.pluginId,
        version: record.version,
        dependencies: pinned.manifest.dependencies,
      };
    });

  function clearStagedEntry(stagedId) {
    const entry = staged.get(stagedId);
    if (!entry) return;
    staged.delete(stagedId);
    rmSync(entry.stageDir, { recursive: true, force: true });
  }

  return {
    storeDir: root,
    isStartupValidated: () => startupValidated,

    /**
     * Phase 1 (owner-only): fetches or packs a package from a public registry, private registry or
     * local development directory with lifecycle scripts disabled, validates its manifest and
     * backend exports inside a disposable worker, and returns the trust inspection report.
     * Nothing is installed, trusted or activated yet.
     */
    async stagePackage(actor, source, { deadlineMs } = {}) {
      assertOwner(actor, "stage a plugin package");
      const fetched = await fetchPackageSource(source);
      const stagedId = `stage-${randomUUID()}`;
      const stageDir = join(stagingRoot, stagedId);

      try {
        const lockedMeta = extractPackageWithDependencies(stageDir, fetched.primary.tarballBytes, fetched.dependencies);
        const pkgJsonPath = join(stageDir, "package.json");
        if (!existsSync(pkgJsonPath)) {
          throw new PluginLifecycleError(400, "invalid_input", "Package tarball does not contain a package.json.", { reason: "malformed_request" });
        }
        const pkgJson = readJsonFile(pkgJsonPath);
        const validated = validatePluginManifest(pkgJson, lockedMeta);
        if (!validated.ok) {
          throw new PluginLifecycleError(422, "invalid_input", validated.issues[0]?.message ?? "Invalid kiroshi package manifest.", {
            reason: "malformed_request",
            issues: validated.issues,
          });
        }

        const { manifest } = validated;
        if (!satisfiesRange(controllerRuntime.hostApi, manifest.hostApi)) {
          throw new PluginLifecycleError(
            409,
            "refused",
            `Plugin \`${manifest.pluginId}\` requires host API ${manifest.hostApi}, but this Controller provides ${controllerRuntime.hostApi}.`,
            { reason: "incompatible_upgrade", names: [manifest.pluginId] },
          );
        }
        if (manifest.backend && !controllerRuntime.backendContracts.some((v) => acceptsVersion(v, manifest.backend.backendContract))) {
          throw new PluginLifecycleError(
            409,
            "refused",
            `Plugin \`${manifest.pluginId}\` requires backend contract ${manifest.backend.backendContract}, unsupported by this Controller.`,
            { reason: "incompatible_upgrade", names: [manifest.pluginId] },
          );
        }

        if (manifest.frontend) {
          const fePath = resolve(stageDir, manifest.frontend.module);
          if (!existsSync(fePath)) {
            throw new PluginLifecycleError(422, "invalid_input", `Frontend module \`${manifest.frontend.module}\` is missing from package.`, {
              reason: "malformed_request",
            });
          }
        }

        // Validate backend exports inside the disposable worker host BEFORE trust or activation.
        let backendValidation = null;
        if (manifest.backend) {
          if (!workerHost) {
            throw new Error("workerHost is required to validate backend plugin packages.");
          }
          const check = await workerHost.validateBackend({
            pluginId: manifest.pluginId,
            backend: manifest.backend,
            packageDir: stageDir,
            ...(deadlineMs !== undefined ? { deadlineMs } : {}),
          });
          if (!check.ok) {
            throw new PluginLifecycleError(422, check.error?.code ?? "invalid_reply", check.error?.message ?? "Backend module failed validation.", {
              reason: check.reason,
              backendError: check.error,
            });
          }
          backendValidation = check;
        }

        const existingRecord = pluginStore.plugins[manifest.pluginId];
        const existingManifest = existingRecord ? existingRecord.releases[existingRecord.version]?.manifest ?? null : null;
        const trustChange = assessTrustChange(existingManifest, manifest);
        const exposure = describeBackendExposure(manifest.backend?.runtime ?? null, reach);

        const packages = [
          { name: manifest.packageName, version: manifest.version, integrity: fetched.primary.integrity },
          ...fetched.dependencies.map((dep) => ({ name: dep.name, version: dep.version, integrity: dep.integrity })),
        ];

        const entry = {
          stagedId,
          stageDir,
          manifest,
          integrity: fetched.primary.integrity,
          source: fetched.sourceDescriptor,
          primaryBytes: fetched.primary.tarballBytes,
          dependencies: fetched.dependencies,
          packages,
          trustChange,
          exposure,
          backendValidation,
        };
        staged.set(stagedId, entry);
        log("plugin-staged", {
          owner: actor.userId,
          pluginId: manifest.pluginId,
          version: manifest.version,
          runtime: manifest.backend?.runtime ?? null,
          runtimeChanged: trustChange.runtimeChanged,
        });

        return {
          stagedId,
          pluginId: manifest.pluginId,
          version: manifest.version,
          integrity: fetched.primary.integrity,
          source: fetched.sourceDescriptor,
          manifest,
          packages,
          lifecycleScriptsDisabled: true,
          lifecycleScriptsDetected: manifest.lifecycleScriptsDetected,
          trustChange,
          exposure,
          backendValidation,
          activatedTargets: [],
        };
      } catch (error) {
        rmSync(stageDir, { recursive: true, force: true });
        throw error;
      }
    },

    discardStaged(stagedId) {
      clearStagedEntry(stagedId);
    },

    /**
     * Phase 2 (owner-only): trusts and pins a staged package release. Enforces fresh trust on
     * runtime changes, dependency & cycle validation, and target compatibility across all assigned
     * targets (including offline and never-reported Agents). Retains previous tarballs for offline
     * rollback. Installation alone activates NOTHING on any target.
     */
    trustAndPin(actor, { stagedId, confirmRuntimeChange = false, controllerModel } = {}) {
      assertOwner(actor, "trust and pin a plugin package");
      const entry = staged.get(stagedId);
      if (!entry) {
        throw new PluginLifecycleError(404, "refused", "No such staged plugin package.", { reason: "unknown_version", names: [String(stagedId)] });
      }

      const { manifest, trustChange } = entry;
      if (trustChange.runtimeChanged && confirmRuntimeChange !== true) {
        throw new PluginLifecycleError(
          409,
          "refused",
          `Backend runtime changed from ${trustChange.previousRuntime ?? "none"} to ${trustChange.nextRuntime ?? "none"}; fresh trust confirmation is required.`,
          {
            reason: "stale_confirmation",
            names: [manifest.pluginId],
            runtimeChanged: true,
            previousRuntime: trustChange.previousRuntime,
            nextRuntime: trustChange.nextRuntime,
            exposure: entry.exposure,
          },
        );
      }

      const compat = checkPinCompatibility({
        controllerRuntime,
        installed: installedSummaryList(),
        candidate: manifest,
        ...(controllerModel ? { controllerModel } : {}),
      });
      if (!compat.ok) {
        throw new PluginLifecycleError(409, compat.error.code, compat.error.message, compat.error);
      }

      // Persist hashed primary + locked dependency tarballs (retaining prior versions for rollback).
      persistTarball(entry.integrity, entry.primaryBytes);
      for (const dep of entry.dependencies) {
        persistTarball(dep.integrity, dep.tarballBytes);
      }

      // Extract immutable versioned release directory with lifecycle scripts disabled.
      const destDir = releaseDir(manifest.pluginId, manifest.version);
      extractPackageWithDependencies(destDir, entry.primaryBytes, entry.dependencies);

      const trust = {
        pluginId: manifest.pluginId,
        version: manifest.version,
        integrity: entry.integrity,
        runtime: manifest.backend?.runtime ?? null,
        hasFrontend: Boolean(manifest.frontend),
        trustedBy: actor.userId,
        trustedAt: nowIso(),
        runtimeChanged: trustChange.runtimeChanged,
        revokedAt: null,
        revokedBy: null,
      };

      const existing = pluginStore.plugins[manifest.pluginId];
      const nextReleases = {
        ...(existing?.releases ?? {}),
        [manifest.version]: {
          version: manifest.version,
          integrity: entry.integrity,
          source: entry.source,
          manifest,
          packages: entry.packages,
          trust,
        },
      };

      pluginStore.plugins[manifest.pluginId] = {
        pluginId: manifest.pluginId,
        version: manifest.version,
        releases: nextReleases,
      };
      savePlugins();
      clearStagedEntry(stagedId);
      startupValidated = true;

      log("plugin-trusted-and-pinned", {
        owner: actor.userId,
        pluginId: manifest.pluginId,
        version: manifest.version,
        runtime: trust.runtime,
        runtimeChanged: trust.runtimeChanged,
      });

      return {
        pluginId: manifest.pluginId,
        version: manifest.version,
        integrity: entry.integrity,
        trust,
        packages: entry.packages,
        retainedVersions: Object.keys(nextReleases).sort(),
        activatedTargets: [],
      };
    },

    /**
     * Switches a plugin's single pin to a previously trusted retained release (offline rollback or
     * re-pin without registry access). Verifies retained SHA-512 tarballs, trust state, fresh
     * runtime confirmation if runtime differs, dependencies, cycles, and assigned targets.
     */
    pinVersion(actor, { pluginId, version, confirmRuntimeChange = false, controllerModel } = {}) {
      assertOwner(actor, "change a plugin version pin");
      const record = pluginStore.plugins[pluginId];
      if (!record) {
        throw new PluginLifecycleError(404, "refused", `Plugin \`${pluginId}\` is not installed.`, { reason: "unknown_plugin", names: [pluginId] });
      }
      const targetRelease = record.releases[version];
      if (!targetRelease) {
        throw new PluginLifecycleError(404, "refused", `Trusted release \`${pluginId}@${version}\` is not retained.`, {
          reason: "unknown_version",
          names: [`${pluginId}@${version}`],
        });
      }
      if (targetRelease.trust.revokedAt !== null) {
        throw new PluginLifecycleError(409, "refused", `Trust for \`${pluginId}@${version}\` was revoked; stage and trust a replacement.`, {
          reason: "unknown_version",
          names: [`${pluginId}@${version}`],
        });
      }

      // Verify every retained tarball hash offline before switching pin.
      for (const ref of targetRelease.packages) {
        const status = verifyStoredTarball(ref);
        if (status !== "ok") {
          throw new PluginLifecycleError(409, "refused", `Retained tarball for \`${ref.name}@${ref.version}\` failed verification (${status}).`, {
            reason: "incompatible_upgrade",
            names: [pluginId],
          });
        }
      }

      const currentRelease = record.releases[record.version];
      const trustChange = assessTrustChange(currentRelease?.manifest ?? null, targetRelease.manifest);
      if (trustChange.runtimeChanged && confirmRuntimeChange !== true) {
        throw new PluginLifecycleError(
          409,
          "refused",
          `Switching pin changes backend runtime from ${trustChange.previousRuntime ?? "none"} to ${trustChange.nextRuntime ?? "none"}; fresh trust confirmation is required.`,
          {
            reason: "stale_confirmation",
            names: [pluginId],
            runtimeChanged: true,
            previousRuntime: trustChange.previousRuntime,
            nextRuntime: trustChange.nextRuntime,
          },
        );
      }

      const compat = checkPinCompatibility({
        controllerRuntime,
        installed: installedSummaryList(),
        candidate: targetRelease.manifest,
        ...(controllerModel ? { controllerModel } : {}),
      });
      if (!compat.ok) {
        throw new PluginLifecycleError(409, compat.error.code, compat.error.message, compat.error);
      }

      // Re-extract if directory was missing (using retained local tarballs only; no registry).
      const destDir = releaseDir(pluginId, version);
      if (!existsSync(join(destDir, "package.json"))) {
        const primaryBytes = readFileSync(tarballPath(targetRelease.integrity));
        const depEntries = targetRelease.packages.slice(1).map((ref) => ({
          name: ref.name,
          version: ref.version,
          tarballBytes: readFileSync(tarballPath(ref.integrity)),
        }));
        extractPackageWithDependencies(destDir, primaryBytes, depEntries);
      }

      record.version = version;
      savePlugins();
      log("plugin-pin-changed", { owner: actor.userId, pluginId, version });
      return {
        pluginId,
        version,
        integrity: targetRelease.integrity,
        packages: targetRelease.packages,
        offlineRollback: true,
      };
    },

    /**
     * Removes an installed plugin unless a policy still references it or another installed plugin
     * depends on it. On refusal, preserves the entire working set unchanged.
     */
    removePlugin(actor, { pluginId, policies = [] } = {}) {
      assertOwner(actor, "remove an installed plugin");
      const check = checkPluginRemoval({
        pluginId,
        installed: installedSummaryList(),
        policies,
      });
      if (!check.ok) {
        throw new PluginLifecycleError(409, check.error.code, check.error.message, check.error);
      }
      delete pluginStore.plugins[pluginId];
      savePlugins();
      rmSync(join(installedRoot, pluginId), { recursive: true, force: true });
      log("plugin-removed", { owner: actor.userId, pluginId });
      return { removed: pluginId };
    },

    /**
     * Owner revokes trust in an installed plugin release (distinct from user grants).
     * Stops running invocations of that plugin immediately.
     */
    revokeTrust(actor, { pluginId, version } = {}) {
      assertOwner(actor, "revoke trust in a plugin package");
      const record = pluginStore.plugins[pluginId];
      if (!record) {
        throw new PluginLifecycleError(404, "refused", `Plugin \`${pluginId}\` is not installed.`, { reason: "unknown_plugin", names: [pluginId] });
      }
      const targetVersion = version ?? record.version;
      const release = record.releases[targetVersion];
      if (!release) {
        throw new PluginLifecycleError(404, "refused", `Release \`${pluginId}@${targetVersion}\` is not installed.`, {
          reason: "unknown_version",
          names: [`${pluginId}@${targetVersion}`],
        });
      }
      release.trust = {
        ...release.trust,
        revokedAt: nowIso(),
        revokedBy: actor.userId,
      };
      savePlugins();
      onTrustRevoked?.(pluginId, targetVersion);
      log("plugin-trust-revoked", { owner: actor.userId, pluginId, version: targetVersion });
      return { pluginId, version: targetVersion, trust: release.trust };
    },

    /**
     * Grants declared required or optional permissions for one user on one installed plugin.
     * Distinct from owner trust and configuration enablement.
     */
    grantUserAccess(actor, { userId, pluginId, access } = {}) {
      if (!actor || (!actor.owner && actor.userId !== userId)) {
        throw new PluginLifecycleError(403, "denied", "Users can manage only their own permission grants.", { reason: "not_owner" });
      }
      const record = pluginStore.plugins[pluginId];
      if (!record) {
        throw new PluginLifecycleError(404, "refused", `Plugin \`${pluginId}\` is not installed.`, { reason: "unknown_plugin", names: [pluginId] });
      }
      const pinned = record.releases[record.version];
      if (pinned.trust.revokedAt !== null) {
        throw new PluginLifecycleError(409, "refused", `Plugin \`${pluginId}\` is not currently trusted.`, { reason: "unknown_plugin", names: [pluginId] });
      }
      if (!Array.isArray(access) || access.length === 0 || access.some((item) => typeof item !== "string")) {
        throw new PluginLifecycleError(400, "invalid_input", "Provide a non-empty list of access names to grant.", { reason: "malformed_request" });
      }
      const declared = new Set([...pinned.manifest.access.required, ...pinned.manifest.access.optional]);
      const undeclared = access.filter((item) => !declared.has(item));
      if (undeclared.length > 0) {
        throw new PluginLifecycleError(400, "invalid_input", `Access not declared by \`${pluginId}\`: ${undeclared.join(", ")}.`, {
          reason: "malformed_request",
        });
      }

      const userBucket = grantStore.users[userId] ?? {};
      const current = new Set(userBucket[pluginId]?.granted ?? []);
      for (const item of access) current.add(item);
      const updated = {
        userId,
        pluginId,
        granted: [...current].sort(),
        updatedAt: nowIso(),
      };
      grantStore.users[userId] = { ...userBucket, [pluginId]: updated };
      saveGrants();
      log("plugin-user-grant-updated", { actor: actor.userId, userId, pluginId, granted: updated.granted });
      return updated;
    },

    /**
     * Revokes specific or all permission grants for one user on one plugin.
     * Leaves owner trust and other users' grants untouched, and immediately triggers
     * `onAccessRevoked` so running invocations stop as `interrupted` (`access_revoked`).
     */
    revokeUserAccess(actor, { userId, pluginId, access } = {}) {
      if (!actor || (!actor.owner && actor.userId !== userId)) {
        throw new PluginLifecycleError(403, "denied", "Users can revoke only their own permission grants.", { reason: "not_owner" });
      }
      const userBucket = grantStore.users[userId] ?? {};
      const existing = userBucket[pluginId]?.granted ?? [];
      const toRevoke = access === undefined ? [...existing] : existing.filter((item) => access.includes(item));
      const remaining = existing.filter((item) => !toRevoke.includes(item));
      const updated = {
        userId,
        pluginId,
        granted: remaining,
        updatedAt: nowIso(),
      };
      grantStore.users[userId] = { ...userBucket, [pluginId]: updated };
      saveGrants();
      if (toRevoke.length > 0) {
        onAccessRevoked?.(userId, pluginId, toRevoke);
      }
      log("plugin-user-grant-revoked", { actor: actor.userId, userId, pluginId, revoked: toRevoke });
      return updated;
    },

    getUserGrants(userId, pluginId) {
      const entry = grantStore.users[userId]?.[pluginId];
      return entry
        ? { ...entry, granted: [...entry.granted] }
        : { userId, pluginId, granted: [], updatedAt: nowIso() };
    },

    getUserGrantMap(userId) {
      const bucket = grantStore.users[userId] ?? {};
      const map = {};
      for (const [pluginId, record] of Object.entries(bucket)) {
        map[pluginId] = [...record.granted];
      }
      return map;
    },

    /** Reads and SHA-512 verifies a retained tarball by integrity hash for registry-free Agent delivery. */
    getTarballBytes(integrity) {
      const file = tarballPath(integrity);
      if (!existsSync(file)) return null;
      const bytes = readFileSync(file);
      if (!verifyIntegrity(bytes, integrity)) {
        throw new PluginLifecycleError(500, "internal", `Stored tarball ${integrity} failed integrity verification.`);
      }
      return bytes;
    },

    getInstalledPlugin(pluginId) {
      const record = pluginStore.plugins[pluginId];
      if (!record) return null;
      const pinned = record.releases[record.version];
      return {
        pluginId: record.pluginId,
        version: record.version,
        releaseDir: releaseDir(record.pluginId, record.version),
        pinned,
        retainedVersions: Object.keys(record.releases).sort(),
      };
    },

    listInstalledPlugins() {
      return Object.keys(pluginStore.plugins)
        .sort()
        .map((pluginId) => this.getInstalledPlugin(pluginId));
    },

    /** Projects installed, currently trusted backend plugins into `service-contract`'s `InstalledPlugin[]`. */
    toControllerPlugins() {
      const entries = [];
      for (const record of Object.values(pluginStore.plugins)) {
        const pinned = record.releases[record.version];
        if (!pinned || pinned.trust.revokedAt !== null || !pinned.manifest.release) continue;
        const releases = Object.values(record.releases)
          .filter((rel) => rel.trust.revokedAt === null && rel.manifest.release !== null)
          .map((rel) => rel.manifest.release);
        entries.push({
          pluginId: record.pluginId,
          version: record.version,
          releases,
        });
      }
      return toInstalledPluginsModel(entries);
    },

    /** Builds the `AssignedPlugin` tarball payload for an Agent without exposing any registry URLs or credentials. */
    buildAgentAssignmentEntry(pluginId, { reachConfirmed = true } = {}) {
      const record = pluginStore.plugins[pluginId];
      if (!record) return null;
      const pinned = record.releases[record.version];
      if (!pinned || pinned.trust.revokedAt !== null || !pinned.manifest.backend) return null;
      return {
        pluginId: record.pluginId,
        version: record.version,
        runtime: pinned.manifest.backend.runtime,
        reachConfirmed: pinned.manifest.backend.runtime === "wasm" ? true : reachConfirmed,
        packages: pinned.packages.map((ref) => ({ ...ref })),
      };
    },

    /**
     * Validates the entire installed set at startup BEFORE activation: checks retained tarballs,
     * SHA-512 hashes, trust records, on-disk manifests, host API compatibility, dependency graph
     * acyclicity, and backend module exports in disposable workers. Activates nothing.
     */
    async validateStartup({ validateBackends = true, deadlineMs } = {}) {
      const installedStates = [];
      const extraIssues = [];

      for (const record of Object.values(pluginStore.plugins)) {
        const pinned = record.releases[record.version];
        const pkgDir = releaseDir(record.pluginId, record.version);
        const pkgJsonPath = join(pkgDir, "package.json");
        let manifestToCheck = pinned.manifest;

        if (!existsSync(pkgJsonPath)) {
          extraIssues.push({
            pluginId: record.pluginId,
            code: "invalid_manifest",
            message: `Installed package directory for \`${record.pluginId}@${record.version}\` is missing package.json.`,
          });
        } else {
          try {
            const diskPkg = readJsonFile(pkgJsonPath);
            const diskValidated = validatePluginManifest(diskPkg);
            if (!diskValidated.ok) {
              extraIssues.push({
                pluginId: record.pluginId,
                code: "invalid_manifest",
                message: `On-disk manifest for \`${record.pluginId}@${record.version}\` is invalid: ${diskValidated.issues[0]?.message ?? "malformed"}.`,
              });
            } else {
              manifestToCheck = diskValidated.manifest;
            }
          } catch {
            extraIssues.push({
              pluginId: record.pluginId,
              code: "invalid_manifest",
              message: `On-disk package.json for \`${record.pluginId}@${record.version}\` is unreadable JSON.`,
            });
          }
        }

        installedStates.push({
          pluginId: record.pluginId,
          version: record.version,
          dependencies: manifestToCheck.dependencies,
          manifest: manifestToCheck,
          integrity: pinned.integrity,
          packages: pinned.packages,
          trust: pinned.trust,
        });
      }

      const base = validateInstalledSet({
        installed: installedStates,
        controllerRuntime,
        verifyPackageRef: verifyStoredTarball,
      });

      const issues = [...base.issues, ...extraIssues];
      const validSet = new Set(base.validatedPlugins);
      for (const issue of extraIssues) validSet.delete(issue.pluginId);

      if (validateBackends && workerHost) {
        for (const state of installedStates) {
          if (!validSet.has(state.pluginId) || !state.manifest.backend) continue;
          const pkgDir = releaseDir(state.pluginId, state.version);
          const res = await workerHost.validateBackend({
            pluginId: state.pluginId,
            backend: state.manifest.backend,
            packageDir: pkgDir,
            ...(deadlineMs !== undefined ? { deadlineMs } : {}),
          });
          if (!res.ok) {
            issues.push({
              pluginId: state.pluginId,
              code: "invalid_backend",
              message: res.error?.message ?? `Backend module for \`${state.pluginId}@${state.version}\` failed startup validation.`,
            });
            validSet.delete(state.pluginId);
          }
        }
      }

      const result = {
        ok: issues.length === 0,
        validatedPlugins: [...validSet].sort(),
        activatedTargets: [],
        issues,
      };
      startupValidated = result.ok;
      log("plugin-startup-validated", { ok: result.ok, validated: result.validatedPlugins.length, issues: result.issues.length });
      return result;
    },
  };
}

/**
 * Registry-free Agent package store: installs assigned plugins solely from hashed tarballs supplied
 * by the Controller, verifying every SHA-512 integrity hash before extraction, disabling lifecycle
 * scripts, validating backends in the Agent's disposable worker host, and removing withdrawn plugins.
 */
export function createAgentPackageStore({ storeDir, workerHost, log = () => {} }) {
  const root = privateDirectory(resolve(storeDir));
  const packagesRoot = privateDirectory(join(root, "agent-packages"));
  const installed = new Map(); // key: `${pluginId}@${version}` -> { pluginId, version, packageDir, manifest }

  return {
    storeDir: root,

    async syncAssignment(assignedPlugins, fetchTarballByIntegrity, { deadlineMs } = {}) {
      const desiredKeys = new Set();
      const active = [];
      const rejected = [];

      for (const assigned of assignedPlugins) {
        const key = `${assigned.pluginId}@${assigned.version}`;
        desiredKeys.add(key);

        if (installed.has(key)) {
          active.push({ pluginId: assigned.pluginId, version: assigned.version });
          continue;
        }

        const [primaryRef, ...depRefs] = assigned.packages;
        if (!primaryRef) {
          rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "missing_package_ref" });
          continue;
        }

        const primaryBytes = await fetchTarballByIntegrity(primaryRef.integrity);
        if (!primaryBytes || !verifyIntegrity(primaryBytes, primaryRef.integrity)) {
          rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "integrity_mismatch" });
          continue;
        }

        let depFailed = false;
        const deps = [];
        for (const depRef of depRefs) {
          const depBytes = await fetchTarballByIntegrity(depRef.integrity);
          if (!depBytes || !verifyIntegrity(depBytes, depRef.integrity)) {
            depFailed = true;
            break;
          }
          deps.push({ name: depRef.name, version: depRef.version, tarballBytes: depBytes });
        }
        if (depFailed) {
          rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "dependency_integrity_mismatch" });
          continue;
        }

        const pkgDir = join(packagesRoot, assigned.pluginId, assigned.version);
        try {
          const lockedMeta = extractPackageWithDependencies(pkgDir, primaryBytes, deps);
          const pkgJson = readJsonFile(join(pkgDir, "package.json"));
          const validated = validatePluginManifest(pkgJson, lockedMeta);
          if (!validated.ok || !validated.manifest.backend || validated.manifest.pluginId !== assigned.pluginId || validated.manifest.version !== assigned.version) {
            rmSync(pkgDir, { recursive: true, force: true });
            rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "invalid_manifest" });
            continue;
          }
          if (validated.manifest.backend.runtime !== assigned.runtime) {
            rmSync(pkgDir, { recursive: true, force: true });
            rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "runtime_mismatch" });
            continue;
          }
          if (workerHost) {
            const check = await workerHost.validateBackend({
              pluginId: assigned.pluginId,
              backend: validated.manifest.backend,
              packageDir: pkgDir,
              ...(deadlineMs !== undefined ? { deadlineMs } : {}),
            });
            if (!check.ok) {
              rmSync(pkgDir, { recursive: true, force: true });
              rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: check.reason ?? "invalid_backend" });
              continue;
            }
          }
          installed.set(key, {
            pluginId: assigned.pluginId,
            version: assigned.version,
            packageDir: pkgDir,
            manifest: validated.manifest,
          });
          active.push({ pluginId: assigned.pluginId, version: assigned.version });
        } catch {
          rmSync(pkgDir, { recursive: true, force: true });
          rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "extraction_failed" });
        }
      }

      // Remove any previously installed plugin versions no longer in the assignment.
      for (const [key, entry] of [...installed.entries()]) {
        if (!desiredKeys.has(key)) {
          installed.delete(key);
          rmSync(entry.packageDir, { recursive: true, force: true });
        }
      }

      log("agent-assignment-synced", { active: active.length, rejected: rejected.length });
      return { active, rejected };
    },

    resolveBackend(pluginId, version) {
      const entry = installed.get(`${pluginId}@${version}`);
      if (!entry || !entry.manifest.backend) return null;
      return {
        packageDir: entry.packageDir,
        modulePath: entry.manifest.backend.module,
        runtime: entry.manifest.backend.runtime,
        manifest: entry.manifest,
      };
    },

    activePlugins() {
      return [...installed.values()].map(({ pluginId, version }) => ({ pluginId, version }));
    },
  };
}
