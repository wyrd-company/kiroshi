// Controller plugin package lifecycle manager and registry-free Agent package store.
//
// Enforces:
// - Owner-only staging (strictly static, executing zero plugin code before explicit owner trust),
//   trust/pinning (validating backend exports inside a disposable worker before replacing the
//   working pin), upgrade, refusal of older versions, removal and trust revocation.
// - Public registry, private registry (credentials kept on Controller only) and local directory
//   sources with lifecycle scripts permanently disabled and credential files excluded.
// - Single version pin across all targets, checked against every assigned target (connected,
//   offline or never-reported) plus dependency & cycle checks before replacing the working pin.
// - Retention of hashed backend and locked dependency tarballs (SHA-512 SRI) for offline pinning
//   and registry-free Agent installation, with full executable-tree verification/reconstruction
//   before loading any module on startup or pin switch.
// - Owner trust and revocation,
//   live runtime comparison at commit, and fresh trust confirmation on runtime changes.
// - Startup validation gate preserved across existing stores until the entire installed set passes.
// - Agent-side JS exposure hold (`reachConfirmed: false` -> `exposure_unconfirmed` without loading
//   or reusing JS, while Wasm remains usable) and full-hash cache identity checks.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";

import {
  acceptsVersion,
  assessTrustChange,
  blockedTargets,
  checkPinCompatibility,
  checkPluginRemoval,
  isSameRelease,
  describeBackendExposure,
  exposure as computeModelExposure,
  leavesTargets,
  olderVersion,
  placesWithTool,
  pluginRelease,
  satisfiesRange,
  toInstalledPluginsModel,
  validateInstalledSet,
  validatePluginManifest,
} from "@wyrd-company/kiroshi-service-contract";

import { heldRecord, privateDirectory, readRecord, savePart, writePrivateFile } from "../extensions/store.mjs";
import { SETUP_MS, supportsSetup } from "../runtime/check.mjs";
import { resolveContainedModulePath } from "../runtime/worker-host.mjs";
import { fetchPackageSource, PackageSourceError, placeOf } from "./sources.mjs";
import {
  extractTarball,
  integrityFileKey,
  readTarballEntries,
  verifyDirectoryMatchesEntries,
  verifyIntegrity,
} from "./tarball.mjs";

export const PLUGINS_FILE = "plugins.json";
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
  const tempDir = `${installDir}.extract-${randomUUID()}`;
  try {
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    extractTarball(primaryBytes, tempDir);
    const lockedMeta = [];
    for (const dep of dependencies) {
      const depDir = safeDepTarget(tempDir, dep.name);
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
    rmSync(installDir, { recursive: true, force: true });
    mkdirSync(resolve(installDir, ".."), { recursive: true, mode: 0o700 });
    renameSync(tempDir, installDir);
    return lockedMeta;
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function buildExpectedFilesFromTarballs(primaryBytes, depEntries) {
  const expected = readTarballEntries(primaryBytes);
  const lockedMeta = [];
  for (const dep of depEntries) {
    if (typeof dep.name !== "string" || !SAFE_NPM_NAME.test(dep.name) || dep.name.includes("..")) {
      throw new Error(`Invalid dependency package name: ${String(dep.name)}`);
    }
    const depFiles = readTarballEntries(dep.tarballBytes);
    for (const [rel, buf] of depFiles.entries()) {
      expected.set(`node_modules/${dep.name}/${rel}`, buf);
    }
    const depPkgBuf = depFiles.get("package.json");
    if (depPkgBuf) {
      const depPkg = JSON.parse(depPkgBuf.toString("utf8"));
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
  return { expected, lockedMeta };
}

/**
 * Creates the Controller's plugin package lifecycle, trust and revocation manager.
 */
export function createPluginManager({
  storeDir,
  controllerRuntime,
  workerHost,
  reach = ["controller"],
  clock = Date.now,
  log = () => {},
  onTrustRevoked = null,
  configurationConflicts = () => [],
}) {
  if (!controllerRuntime || typeof controllerRuntime.hostApi !== "string") {
    throw new Error("createPluginManager requires controllerRuntime.");
  }
  const root = privateDirectory(resolve(storeDir));
  const tarballsDir = privateDirectory(join(root, "tarballs"));
  const installedRoot = privateDirectory(join(root, "installed"));
  const stagingRoot = privateDirectory(join(root, "staging"));
  const pluginsFile = join(root, PLUGINS_FILE);
  // 0.6 kept personal permissions here. The installed manifest now decides access.
  rmSync(join(root, "grants.json"), { force: true });

  const initialPlugins = readRecord(pluginsFile, null);
  const pluginStore = {
    plugins: initialPlugins?.plugins && typeof initialPlugins.plugins === "object" && !Array.isArray(initialPlugins.plugins) ? initialPlugins.plugins : {},
  };
  // Both the store and an unfinished Add can hold releases from before uses and placement.
  function readReleases(record) {
    for (const { manifest } of Object.values(record.releases)) {
      if (manifest.access) {
        manifest.uses = [...manifest.access.required, ...manifest.access.optional];
        delete manifest.access;
      }
      // Older stores copied the operation's MCP declaration into the public descriptor. It also said where the plugin runs.
      for (const operation of manifest.backend?.operations ?? []) {
        const places = placesWithTool(manifest.places, manifest.backend.requires, operation.tool?.target);
        if (places) manifest.places = places;
        delete operation.tool;
      }
      manifest.release = pluginRelease(manifest);
    }
  }

  for (const record of Object.values(pluginStore.plugins)) readReleases(record);

  const staged = new Map();
  const trustRevokedListeners = new Set();
  const pluginChangedListeners = new Set();
  // A fresh empty store has no pre-existing installed packages to validate; any restarted store
  // with existing packages keeps the startup gate closed until `validateStartup()` succeeds.
  let startupValidated = Object.keys(pluginStore.plugins).length === 0;

  // Setup runs in its own worker and imports the backend afresh on every attempt. A failed
  // import must not erase which releases passed package verification, or open the activation gate.
  let verifiedForSetup = new WeakSet();

  const held = heldRecord(pluginsFile, pluginStore);
  /** Tells who listens that a plugin was `installed`, `updated` or `removed`. */
  const notifyChanged = (pluginId, change) => {
    for (const listener of [...pluginChangedListeners]) {
      try {
        listener(pluginId, change);
      } catch {}
    }
  };
  const nowIso = () => new Date(clock()).toISOString();
  const tarballPath = (integrity) => join(tarballsDir, `${integrityFileKey(integrity)}.tgz`);
  const releaseDir = (pluginId, version) => join(installedRoot, pluginId, version);

  const persistTarball = (integrity, bytes) => {
    if (verifyStoredTarball({ integrity }) !== "ok") writePrivateFile(tarballPath(integrity), bytes);
  };

  const verifyStoredTarball = (ref) => {
    const file = tarballPath(ref.integrity);
    if (!existsSync(file)) return "missing_tarball";
    const bytes = readFileSync(file);
    return verifyIntegrity(bytes, ref.integrity) ? "ok" : "integrity_mismatch";
  };

  const loadVerifiedReleaseTarballs = (releaseRecord) => {
    const [primaryRef, ...depRefs] = releaseRecord.packages;
    if (!primaryRef) return { ok: false, status: "missing_tarball", ref: { name: releaseRecord.manifest?.packageName ?? "unknown", version: releaseRecord.version } };
    const primaryStatus = verifyStoredTarball(primaryRef);
    if (primaryStatus !== "ok") return { ok: false, status: primaryStatus, ref: primaryRef };
    const primaryBytes = readFileSync(tarballPath(primaryRef.integrity));
    const depEntries = [];
    for (const ref of depRefs) {
      const status = verifyStoredTarball(ref);
      if (status !== "ok") return { ok: false, status, ref };
      depEntries.push({
        name: ref.name,
        version: ref.version,
        integrity: ref.integrity,
        tarballBytes: readFileSync(tarballPath(ref.integrity)),
      });
    }
    return { ok: true, primaryBytes, depEntries };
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

  const sameExposure = (a, b) => Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b);

  /**
   * The records as they are before a release is trusted. While trust in the pinned version is
   * revoked it runs nowhere, so trusting even the same version again lists each of its places.
   */
  const beforeTrust = (model, { pluginId }) => {
    const record = pluginStore.plugins[pluginId];
    if (!record || record.releases[record.version].trust.revokedAt === null) return model;
    const { release } = record.releases[record.version].manifest;
    const version = "0.0.0-revoked";
    return { ...model, plugins: model.plugins.map((plugin) => (plugin.pluginId === pluginId ? { ...plugin, version, releases: [...plugin.releases, { ...release, version, operations: [] }] } : plugin)) };
  };

  /** Computes the exact contract `ExposureItem[]` that pinning `manifest` would activate on bound targets. */
  const computeCandidatePinExposure = (controllerModel, manifest) => {
    if (!controllerModel) return [];
    const normalizedModel = {
      revision: 0,
      owners: [],
      policies: [],
      bindings: [],
      pairings: [],
      sessions: [],
      ...controllerModel,
      confirmedReach: controllerModel.confirmedReach ?? {},
      controller: {
        runtime: controllerRuntime,
        reach,
        active: [],
        ...(controllerModel.controller ?? {}),
      },
      agents: (controllerModel.agents ?? []).map((agent) => ({
        tags: [],
        reach: ["agent"],
        active: [],
        ...agent,
      })),
    };
    const beforeModel = beforeTrust(normalizedModel, manifest);
    const existingModelPlugin = beforeModel.plugins.find((candidate) => candidate.pluginId === manifest.pluginId);
    const nextPluginModel = {
      pluginId: manifest.pluginId,
      version: manifest.version,
      releases: [
        ...(existingModelPlugin?.releases ?? []).filter((rel) => rel.version !== manifest.version),
        manifest.release,
      ],
    };
    const afterPlugins = existingModelPlugin
      ? beforeModel.plugins.map((candidate) => (candidate.pluginId === manifest.pluginId ? nextPluginModel : candidate))
      : [...beforeModel.plugins, nextPluginModel];

    return [...computeModelExposure(beforeModel, { ...beforeModel, plugins: afterPlugins })];
  };

  /** Keeps the working pin when a request brings an older version, before anything else about it is checked. */
  function assertNotOlder(pluginId, version) {
    const pinned = pluginStore.plugins[pluginId]?.version;
    const error = pinned === undefined ? undefined : olderVersion(pluginId, pinned, version);
    if (error !== undefined) throw new PluginLifecycleError(409, error.code, error.message, error);
  }

  /** Whether a staged release is the installed plugin's package, from where that came from. */
  function hasSameOrigin({ manifest: { pluginId, packageName }, source }) {
    const record = pluginStore.plugins[pluginId];
    const pinned = record?.releases[record.version];
    return pinned !== undefined && pinned.manifest.packageName === packageName && placeOf(pinned.source) === placeOf(source);
  }

  /** Keeps what is installed from being replaced under its own version. Only a folder can hold other content for the same release, which gets a number of its own. */
  function assertOwnVersion({ manifest: { pluginId, version }, source, integrity }) {
    const record = pluginStore.plugins[pluginId];
    const isOther = version === record.version ? integrity !== record.releases[version].integrity : source.kind !== "local" && isSameRelease(version, record.version);
    if (!isOther) return;
    throw new PluginLifecycleError(409, "refused", `Version ${record.version} of \`${pluginId}\` is installed with other content, and only a higher version can take its place.`, { reason: "incompatible_upgrade", names: [`${pluginId}@${record.version}`] });
  }

  /** Keeps the working pin when a request brings another package, or one from elsewhere than the installed plugin. Somebody else can own the same name there. */
  function assertSameOrigin(entry) {
    const { manifest: { pluginId, packageName }, source } = entry;
    const record = pluginStore.plugins[pluginId];
    if (record === undefined) return;
    if (hasSameOrigin(entry)) return assertOwnVersion(entry);
    const pinned = record.releases[record.version];
    const said = (name, from) => `\`${name}\` from ${placeOf(from)}`;
    const [own, brought] = [said(pinned.manifest.packageName, pinned.source), said(packageName, source)];
    throw new PluginLifecycleError(409, "refused", `\`${pluginId}\` is ${own}, and takes no version of ${brought}. To change where it comes from, remove the plugin and add it again.`, { reason: "incompatible_upgrade", names: [pluginId] });
  }

  /** Refuses to remove a plugin that an owner's policy includes or another installed plugin depends on. */
  function assertRemovable({ pluginId, policies }) {
    const check = checkPluginRemoval({ pluginId, installed: installedSummaryList(), policies });
    if (!check.ok) throw new PluginLifecycleError(409, check.error.code, check.error.message, check.error);
  }

  /**
   * The version for a folder's package that is installed from a folder already with the same version: that
   * version with a number behind it, such as 1.0.0+2. An author installs again and again while they work, and
   * everything that asks whether it has a plugin asks for its version: servers, open windows and checks. The
   * number comes after the version without one wherever versions are compared, and satisfies the same ranges.
   * A folder that holds exactly what is installed keeps the installed version.
   */
  function versionAgain(packageJson, hashWith) {
    const { name, version, kiroshi } = packageJson ?? {};
    if (typeof version !== "string" || version.includes("+") || typeof kiroshi?.pluginId !== "string" || !Object.hasOwn(pluginStore.plugins, kiroshi.pluginId)) return undefined;
    const record = pluginStore.plugins[kiroshi.pluginId];
    const { source, manifest, integrity } = record.releases[record.version];
    if (source.kind !== "local" || manifest.packageName !== name || (source.version ?? record.version) !== version) return undefined;
    const same = source.version === undefined ? undefined : record.version;
    if (hashWith(same) === integrity) return same;
    // No version goes back, so one more than the installed number was never given.
    return `${version}+${Number(record.version.split("+")[1] ?? 1) + 1}`;
  }

  /** Keeps the working pin when a release's settings schema contradicts the latest team base. */
  function assertConfigurationCompatible(manifest) {
    const conflicts = configurationConflicts(manifest);
    if (conflicts.length === 0) return;
    throw new PluginLifecycleError(
      409,
      "refused",
      `The settings schema of \`${manifest.pluginId}@${manifest.version}\` conflicts with the latest team base configuration: ${conflicts[0].message} The working pin is kept.`,
      { reason: "incompatible_upgrade", names: [manifest.pluginId], conflicts },
    );
  }

  /** Keeps the working pin when a release does not fit the other plugins and the targets where this one is assigned. */
  function assertCompatible(manifest, controllerModel) {
    const compat = checkPinCompatibility({
      controllerRuntime,
      installed: installedSummaryList(),
      candidate: manifest,
      ...(controllerModel ? { controllerModel } : {}),
    });
    if (!compat.ok) throw new PluginLifecycleError(409, compat.error.code, compat.error.message, compat.error);
  }

  /** Keeps the working pin when a release does not fit what is installed, assigned and configured now, for a request that says nothing about where the plugin runs. */
  function assertPinnable(manifest, controllerModel) {
    assertCompatible(manifest, controllerModel);
    const left = controllerModel && pluginStore.plugins[manifest.pluginId] ? blockedTargets(controllerModel, manifest.pluginId, manifest.release) : [];
    if (left.length > 0) {
      const error = leavesTargets(left);
      throw new PluginLifecycleError(409, error.code, error.message, error);
    }
    assertConfigurationCompatible(manifest);
  }

  /** Loads a staged backend in a disposable worker and checks its exports. Its code runs here for the first time, so an owner has to have trusted it. */
  async function loadStagedBackend({ manifest, stageDir }, deadlineMs) {
    if (!manifest.backend) return null;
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
    return check;
  }

  /** Keeps a staged release's packages and returns its plugin's record with the release trusted and pinned, for `recordPart` to write. */
  function trustedRecord({ manifest, integrity, source, primaryBytes, dependencies, packages }, actor) {
    persistTarball(integrity, primaryBytes);
    for (const dep of dependencies) persistTarball(dep.integrity, dep.tarballBytes);
    const { pluginId, version } = manifest;
    const existing = pluginStore.plugins[pluginId];
    const trust = {
      pluginId,
      version,
      integrity,
      runtime: manifest.backend?.runtime ?? null,
      hasFrontend: Boolean(manifest.frontend),
      trustedBy: actor.userId,
      trustedAt: nowIso(),
      runtimeChanged: assessTrustChange(existing?.releases[existing.version].manifest ?? null, manifest).runtimeChanged,
      revokedAt: null,
      revokedBy: null,
    };
    // Of what was installed again and again, only the one that runs until now stays: a call can still be in it.
    const kept = Object.entries(existing?.releases ?? {}).filter(([other]) => source.kind !== "local" || other === existing.version || !isSameRelease(other, version));
    return { pluginId, version, releases: { ...Object.fromEntries(kept), [version]: { version, integrity, source, manifest, packages, trust } } };
  }

  /** Removes the files of a release that no record names any more, and its packages unless another release has them. */
  function dropFiles(pluginId, version, packages) {
    const used = new Set(Object.values(pluginStore.plugins).flatMap(({ releases }) => Object.values(releases)).flatMap((release) => release.packages.map(({ integrity }) => integrity)));
    try {
      rmSync(releaseDir(pluginId, version), { recursive: true, force: true });
      for (const { integrity } of packages) if (!used.has(integrity)) rmSync(tarballPath(integrity), { force: true });
    } catch ({ message }) {
      log("plugin-files-left", { pluginId, message });
    }
  }

  /**
   * A plugin's record as a part of a change, with the executable tree of its pinned release beside
   * the one that runs, from the kept packages and with lifecycle scripts disabled. Nothing runs it
   * before the part is written and done.
   */
  function recordPart(record) {
    readReleases(record);
    const loaded = loadVerifiedReleaseTarballs(record.releases[record.version]);
    if (!loaded.ok) throw new Error(`The kept package ${loaded.ref.name}@${loaded.ref.version} failed verification (${loaded.status}).`);
    extractPackageWithDependencies(releaseDir(record.pluginId, record.version), loaded.primaryBytes, loaded.depEntries);
    const before = pluginStore.plugins[record.pluginId];
    const change = before ? "updated" : "installed";
    const plugins = { ...pluginStore.plugins, [record.pluginId]: record };
    return {
      file: pluginsFile,
      content: { plugins },
      done() {
        pluginStore.plugins = plugins;
        held.keep();
        verifiedForSetup.add(record.releases[record.version]);
        for (const [version, { packages }] of Object.entries(before?.releases ?? {})) {
          if (!Object.hasOwn(record.releases, version)) dropFiles(record.pluginId, version, packages);
        }
        notifyChanged(record.pluginId, change);
      },
    };
  }

  /** The installed plugins without one, as a part of a change. Its files go once it is done. */
  function removalPart(pluginId) {
    const { [pluginId]: _removed, ...plugins } = pluginStore.plugins;
    return {
      file: pluginsFile,
      content: { plugins },
      done() {
        pluginStore.plugins = plugins;
        held.keep();
        notifyChanged(pluginId, "removed");
        try {
          rmSync(join(installedRoot, pluginId), { recursive: true, force: true });
        } catch ({ message }) {
          log("plugin-files-left", { pluginId, message });
        }
      },
    };
  }

  function clearStagedEntry(stagedId) {
    const entry = staged.get(stagedId);
    if (!entry) return;
    staged.delete(stagedId);
    rmSync(entry.stageDir, { recursive: true, force: true });
  }

  return {
    storeDir: root,
    isStartupValidated: () => startupValidated,
    isVerifiedForSetup: (release) => verifiedForSetup.has(release) && release.trust.revokedAt === null,

    /** Registers a listener invoked with a plugin's ID and whether it was `installed`, `updated` or `removed`. Returns an unsubscribe fn. */
    onPluginChanged(listener) {
      pluginChangedListeners.add(listener);
      return () => pluginChangedListeners.delete(listener);
    },

    /** Registers a listener invoked whenever owner trust is revoked. Returns an unsubscribe fn. */
    onTrustRevoked(listener) {
      trustRevokedListeners.add(listener);
      return () => trustRevokedListeners.delete(listener);
    },

    /**
     * Phase 1 (owner-only): strictly static inspection. Fetches or packs a package from a public
     * registry, private registry or local development directory with lifecycle scripts disabled
     * and credential files excluded, validates its manifest and module containment without running
     * ANY JavaScript or WebAssembly code, and returns the trust inspection report.
     * Nothing is executed, installed, trusted or activated yet. For a listed package, `metadata` is what
     * the list read of the version, `token` is for its source, and `published` is what the list says of
     * who stands behind it, which stays with the plugin's record.
     */
    async stagePackage(actor, source, { controllerModel = null, metadata, token, published } = {}) {
      assertOwner(actor, "stage a plugin package");
      const fetched = await fetchPackageSource(source, { metadata, token, versionFor: versionAgain });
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
          if (validated.requiresNewerKiroshi && validated.pluginId) {
            const { name: asked } = fetched.primary;
            if (asked !== null && pkgJson.name !== asked) {
              throw new PluginLifecycleError(409, "refused", `The package that came for \`${asked}\` calls itself \`${pkgJson.name}\`, so it is not the one that was asked for.`, { reason: "invalid_package", names: [asked] });
            }
            if (metadata && (pkgJson.version !== metadata.version || (metadata.kiroshi?.pluginId && validated.pluginId !== metadata.kiroshi.pluginId))) {
              throw new PackageSourceError("invalid_package", "The package does not hold the listed plugin release.");
            }
            const detail = validated.issues[0]?.message;
            throw new PluginLifecycleError(
              409,
              "refused",
              detail
                ? `Plugin \`${validated.pluginId}\` requires a newer version of Kiroshi: ${detail}`
                : `Plugin \`${validated.pluginId}\` requires a newer version of Kiroshi.`,
              { reason: "incompatible_upgrade", names: [validated.pluginId] },
            );
          }
          throw new PluginLifecycleError(422, "invalid_input", validated.issues[0]?.message ?? "Invalid kiroshi package manifest.", {
            reason: "malformed_request",
            issues: validated.issues,
          });
        }

        const { manifest } = validated;
        // A folder is asked for no name. A registry that gives another package than it was asked for would put it into this one's place.
        const { name: asked } = fetched.primary;
        if (asked !== null && manifest.packageName !== asked) {
          throw new PluginLifecycleError(409, "refused", `The package that came for \`${asked}\` calls itself \`${manifest.packageName}\`, so it is not the one that was asked for.`, { reason: "invalid_package", names: [asked] });
        }
        if (metadata && (manifest.version !== metadata.version || manifest.pluginId !== metadata.kiroshi.pluginId)) {
          throw new PackageSourceError("invalid_package", "The package does not hold the listed plugin release.");
        }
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
          const feResolved = resolveContainedModulePath(stageDir, manifest.frontend.module);
          if (!feResolved.ok) {
            throw new PluginLifecycleError(422, "invalid_input", feResolved.message, {
              reason: "malformed_request",
            });
          }
        }

        // Static containment check ONLY during staging: never import JS or instantiate Wasm before owner trust.
        if (manifest.backend) {
          const beResolved = resolveContainedModulePath(stageDir, manifest.backend.module);
          if (!beResolved.ok) {
            throw new PluginLifecycleError(422, "invalid_input", beResolved.message, {
              reason: "malformed_request",
            });
          }
        }

        const sourceRead = { ...fetched.sourceDescriptor, ...published };
        if (hasSameOrigin({ manifest, source: sourceRead })) assertOwnVersion({ manifest, source: sourceRead, integrity: fetched.primary.integrity });

        const existingRecord = pluginStore.plugins[manifest.pluginId];
        const existingManifest = existingRecord ? existingRecord.releases[existingRecord.version]?.manifest ?? null : null;
        const trustChange = assessTrustChange(existingManifest, manifest);
        const exposure = describeBackendExposure(manifest.backend?.runtime ?? null, reach);
        const targetExposure = computeCandidatePinExposure(controllerModel, manifest);
        const activatedTargets = targetExposure.map((item) => item.target);

        const packages = [
          { name: manifest.packageName, version: manifest.version, integrity: fetched.primary.integrity },
          ...fetched.dependencies.map((dep) => ({ name: dep.name, version: dep.version, integrity: dep.integrity })),
        ];

        const entry = {
          stagedId,
          stageDir,
          manifest,
          description: pkgJson.description,
          integrity: fetched.primary.integrity,
          source: sourceRead,
          primaryBytes: fetched.primary.tarballBytes,
          dependencies: fetched.dependencies,
          packages,
          exposure,
          targetExposure,
        };
        staged.set(stagedId, entry);
        log("plugin-staged", {
          owner: actor.userId,
          pluginId: manifest.pluginId,
          version: manifest.version,
          runtime: manifest.backend?.runtime ?? null,
          runtimeChanged: trustChange.runtimeChanged,
          activatedTargets: activatedTargets.length,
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
          targetExposure,
          activatedTargets,
        };
      } catch (error) {
        rmSync(stageDir, { recursive: true, force: true });
        if (metadata && (error.code === undefined || error.code.startsWith("Z_") || error.code === "ERR_BUFFER_TOO_LARGE")) {
          throw new PackageSourceError("invalid_package", "The package could not be unpacked as a plugin.");
        }
        throw error;
      }
    },

    discardStaged(stagedId) {
      clearStagedEntry(stagedId);
    },

    /** A staged package with its manifest, or undefined when there is none. */
    staged: (stagedId) => staged.get(stagedId),
    beforeTrust,
    assertCompatible,
    assertSameOrigin,
    hasSameOrigin,
    assertConfigurationCompatible,
    loadStagedBackend,
    trustedRecord,
    recordPart,
    removalPart,

    /**
     * Phase 2 (owner-only): trusts and pins a staged package release. Recomputes runtime transitions
     * against the live pin at commit, enforces fresh trust on runtime changes, checks dependencies,
     * cycles and target compatibility across all assigned targets (including offline and never-reported
     * Agents), and ONLY THEN validates backend exports inside the disposable worker before replacing
     * the working pin. Never reopens a failed/unvalidated startup gate. Installation alone activates
     * NOTHING on any target.
     */
    async trustAndPin(actor, { stagedId, confirmRuntimeChange = false, confirm = undefined, controllerModel, getControllerModel = null, deadlineMs, save = savePart } = {}) {
      assertOwner(actor, "trust and pin a plugin package");
      const entry = staged.get(stagedId);
      if (!entry) {
        throw new PluginLifecycleError(404, "refused", "No such staged plugin package.", { reason: "unknown_version", names: [String(stagedId)] });
      }

      const { manifest } = entry;
      assertSameOrigin(entry);
      assertNotOlder(manifest.pluginId, manifest.version);
      // Compare against the LIVE pin at commit (never stale staging state) and snapshot pin state
      // so any overlapping pin mutation while worker validation awaits is detected before writing.
      const initialModel = typeof getControllerModel === "function" ? getControllerModel() : controllerModel;
      const liveExisting = pluginStore.plugins[manifest.pluginId];
      const snapshotVersion = liveExisting?.version ?? null;
      const snapshotIntegrity = liveExisting ? liveExisting.releases[liveExisting.version]?.integrity ?? null : null;
      const liveManifest = liveExisting ? liveExisting.releases[liveExisting.version]?.manifest ?? null : null;
      const liveTrustChange = assessTrustChange(liveManifest, manifest);

      if (liveTrustChange.runtimeChanged && confirmRuntimeChange !== true) {
        throw new PluginLifecycleError(
          409,
          "refused",
          `Backend runtime changed from ${liveTrustChange.previousRuntime ?? "none"} to ${liveTrustChange.nextRuntime ?? "none"}; fresh trust confirmation is required.`,
          {
            reason: "stale_confirmation",
            names: [manifest.pluginId],
            runtimeChanged: true,
            previousRuntime: liveTrustChange.previousRuntime,
            nextRuntime: liveTrustChange.nextRuntime,
            exposure: entry.exposure,
          },
        );
      }

      assertPinnable(manifest, initialModel);

      const initialExposure = computeCandidatePinExposure(initialModel, manifest);
      if (initialExposure.length > 0 && !sameExposure(confirm, initialExposure)) {
        throw new PluginLifecycleError(
          409,
          "refused",
          `Activating \`${manifest.pluginId}@${manifest.version}\` on bound targets requires exact owner exposure confirmation.`,
          {
            reason: "stale_confirmation",
            names: [manifest.pluginId],
            exposure: initialExposure,
          },
        );
      }
      if (initialExposure.length === 0 && confirm !== undefined && !sameExposure(confirm, [])) {
        throw new PluginLifecycleError(
          409,
          "refused",
          "What this upgrade exposes differs from what was confirmed. Review it again.",
          {
            reason: "stale_confirmation",
            names: [manifest.pluginId],
            exposure: [],
          },
        );
      }

      // Now that the owner explicitly trusted this package (and confirmed any runtime transition),
      // validate backend exports inside the disposable worker BEFORE replacing the working pin.
      const backendValidation = await loadStagedBackend(entry, deadlineMs);

      // Re-check live pin, target exposure, and compatibility synchronously after the async worker
      // await so an overlapping re-pin, removal, stage discard, or newly added target can
      // never commit without matching confirmation.
      if (staged.get(stagedId) !== entry) {
        throw new PluginLifecycleError(409, "refused", "Staged plugin package is no longer active.", {
          reason: "stale_confirmation",
          names: [manifest.pluginId],
        });
      }
      const afterExisting = pluginStore.plugins[manifest.pluginId];
      const afterVersion = afterExisting?.version ?? null;
      const afterIntegrity = afterExisting ? afterExisting.releases[afterExisting.version]?.integrity ?? null : null;
      const afterManifest = afterExisting ? afterExisting.releases[afterExisting.version]?.manifest ?? null : null;
      const afterTrustChange = assessTrustChange(afterManifest, manifest);
      if (afterVersion !== snapshotVersion || afterIntegrity !== snapshotIntegrity) {
        throw new PluginLifecycleError(
          409,
          "refused",
          `The live pin for \`${manifest.pluginId}\` changed while validation was in flight; review and confirm the transition again.`,
          {
            reason: "stale_confirmation",
            names: [manifest.pluginId],
            runtimeChanged: afterTrustChange.runtimeChanged,
            previousRuntime: afterTrustChange.previousRuntime,
            nextRuntime: afterTrustChange.nextRuntime,
            exposure: entry.exposure,
          },
        );
      }
      const liveModel = typeof getControllerModel === "function" ? getControllerModel() : controllerModel;
      const postExposure = computeCandidatePinExposure(liveModel, manifest);
      if ((postExposure.length > 0 && !sameExposure(confirm, postExposure)) || (confirm !== undefined && !sameExposure(confirm, postExposure))) {
        throw new PluginLifecycleError(
          409,
          "refused",
          `What \`${manifest.pluginId}@${manifest.version}\` exposes changed while validation was in flight; review and confirm the updated targets again.`,
          {
            reason: "stale_confirmation",
            names: [manifest.pluginId],
            exposure: postExposure,
          },
        );
      }
      // Another plugin, a placement or the team base can change while the worker validates.
      assertPinnable(manifest, liveModel);

      const record = trustedRecord(entry, actor);
      const { trust } = record.releases[manifest.version];
      save(recordPart(record), manifest, postExposure);
      clearStagedEntry(stagedId);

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
        backendValidation,
        retainedVersions: Object.keys(record.releases).sort(),
        confirmedExposure: postExposure,
        activatedTargets: postExposure.map((item) => item.target),
      };
    },

    /**
     * Switches a plugin's single pin to a retained trusted release that is not older, without
     * registry access. Verifies retained SHA-512 tarballs, trust state, fresh
     * runtime confirmation if runtime differs, exact target exposure confirmation, dependencies,
     * cycles, and assigned targets, then ALWAYS reconstructs the executable tree from the verified
     * tarballs so unchecked on-disk edits are never reused.
     */
    pinVersion(actor, { pluginId, version, confirmRuntimeChange = false, confirm = undefined, controllerModel, getControllerModel = () => controllerModel, save = savePart } = {}) {
      assertOwner(actor, "change a plugin version pin");
      const model = getControllerModel();
      const record = pluginStore.plugins[pluginId];
      if (!record) {
        throw new PluginLifecycleError(404, "refused", `Plugin \`${pluginId}\` is not installed.`, { reason: "unknown_plugin", names: [pluginId] });
      }
      assertNotOlder(pluginId, version);
      const targetRelease = record.releases[version];
      if (!targetRelease) {
        throw new PluginLifecycleError(404, "refused", `Trusted release \`${pluginId}@${version}\` is not retained.`, {
          reason: "unknown_version",
          names: [`${pluginId}@${version}`],
        });
      }
      assertSameOrigin(targetRelease);
      if (targetRelease.trust.revokedAt !== null) {
        throw new PluginLifecycleError(409, "refused", `Trust for \`${pluginId}@${version}\` was revoked; stage and trust a replacement.`, {
          reason: "unknown_version",
          names: [`${pluginId}@${version}`],
        });
      }

      // Verify every retained tarball hash offline before switching pin.
      const loaded = loadVerifiedReleaseTarballs(targetRelease);
      if (!loaded.ok) {
        throw new PluginLifecycleError(
          409,
          "refused",
          `Retained tarball for \`${loaded.ref.name}@${loaded.ref.version}\` failed verification (${loaded.status}).`,
          { reason: "incompatible_upgrade", names: [pluginId] },
        );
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

      assertPinnable(targetRelease.manifest, model);

      const pinExposure = computeCandidatePinExposure(model, targetRelease.manifest);
      if ((pinExposure.length > 0 && !sameExposure(confirm, pinExposure)) || (confirm !== undefined && !sameExposure(confirm, pinExposure))) {
        throw new PluginLifecycleError(
          409,
          "refused",
          `Pinning \`${pluginId}@${version}\` activates it on bound targets; review and confirm the exact target exposure before committing.`,
          {
            reason: "stale_confirmation",
            names: [pluginId],
            exposure: pinExposure,
          },
        );
      }

      save(recordPart({ ...record, version }), targetRelease.manifest, pinExposure);
      log("plugin-pin-changed", { owner: actor.userId, pluginId, version });
      return {
        pluginId,
        version,
        integrity: targetRelease.integrity,
        packages: targetRelease.packages,
        confirmedExposure: pinExposure,
        activatedTargets: pinExposure.map((item) => item.target),
      };
    },

    assertRemovable,

    /**
     * Removes an installed plugin unless a policy still references it or another installed plugin
     * depends on it. On refusal, preserves the entire working set unchanged.
     */
    removePlugin(actor, { pluginId, policies = [] } = {}) {
      assertOwner(actor, "remove an installed plugin");
      assertRemovable({ pluginId, policies });
      savePart(removalPart(pluginId));
      log("plugin-removed", { owner: actor.userId, pluginId });
      return { removed: pluginId };
    },

    /**
     * Owner revokes trust in an installed plugin release.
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
      held.save();
      onTrustRevoked?.(pluginId, targetVersion);
      for (const listener of [...trustRevokedListeners]) {
        try {
          listener(pluginId, targetVersion);
        } catch {}
      }
      log("plugin-trust-revoked", { owner: actor.userId, pluginId, version: targetVersion });
      return { pluginId, version: targetVersion, trust: release.trust };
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

    /** The settings schema each installed plugin's pinned manifest declares, by plugin ID. */
    configurationSchemas() {
      const schemas = {};
      for (const record of Object.values(pluginStore.plugins)) {
        const { configuration } = record.releases[record.version].manifest;
        if (configuration) schemas[record.pluginId] = configuration;
      }
      return schemas;
    },

    /** Returns one retained release record (pinned or previous) and its directory for an in-flight call. */
    getRelease(pluginId, version) {
      const record = pluginStore.plugins[pluginId];
      if (!record) return null;
      const release = record.releases[version];
      if (!release) return null;
      return {
        pluginId: record.pluginId,
        version,
        releaseDir: releaseDir(record.pluginId, version),
        release,
      };
    },

    listInstalledPlugins() {
      return Object.keys(pluginStore.plugins)
        .sort()
        .map((pluginId) => this.getInstalledPlugin(pluginId));
    },

    /**
     * Projects installed plugins into `service-contract`'s `InstalledPlugin[]`.
     * Keeps a revoked pin represented (with zero runnable operations) so policies still naming it
     * never fail assignment/availability reads, while Controller/Agent activation keeps it stopped.
     */
    toControllerPlugins() {
      const entries = [];
      for (const record of Object.values(pluginStore.plugins)) {
        const pinned = record.releases[record.version];
        const isRevoked = pinned.trust.revokedAt !== null;
        const releases = [];
        for (const rel of Object.values(record.releases)) {
          if (rel.version === record.version) {
            releases.push(isRevoked ? { ...rel.manifest.release, operations: [], revoked: true } : rel.manifest.release);
          } else if (rel.trust.revokedAt === null) {
            releases.push(rel.manifest.release);
          }
        }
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
     * SHA-512 hashes, full bit-for-bit verification of each installed directory tree (including
     * locked dependencies) against its trusted tarballs BEFORE loading any module, trust records,
     * manifests, host API compatibility, dependency graph acyclicity, and backend exports in
     * disposable workers. Activates nothing.
     */
    async validateStartup({ validateBackends = true, deadlineMs } = {}) {
      const installedStates = [];
      const extraIssues = [];

      for (const record of Object.values(pluginStore.plugins)) {
        const pinned = record.releases[record.version];
        const pkgDir = releaseDir(record.pluginId, record.version);
        let manifestToCheck = pinned.manifest;
        let treeVerified = false;

        const loaded = loadVerifiedReleaseTarballs(pinned);
        if (loaded.ok) {
          try {
            const { expected, lockedMeta } = buildExpectedFilesFromTarballs(loaded.primaryBytes, loaded.depEntries);
            if (!verifyDirectoryMatchesEntries(pkgDir, expected)) {
              extraIssues.push({
                pluginId: record.pluginId,
                code: "integrity_mismatch",
                message: `Installed directory tree for \`${record.pluginId}@${record.version}\` does not match its trusted tarballs.`,
              });
            } else {
              treeVerified = true;
              const pkgJsonPath = join(pkgDir, "package.json");
              const diskPkg = readJsonFile(pkgJsonPath);
              const diskValidated = validatePluginManifest(diskPkg, lockedMeta);
              if (!diskValidated.ok) {
                extraIssues.push({
                  pluginId: record.pluginId,
                  code: "invalid_manifest",
                  message: `On-disk manifest for \`${record.pluginId}@${record.version}\` is invalid: ${diskValidated.issues[0]?.message ?? "malformed"}.`,
                });
              } else {
                manifestToCheck = diskValidated.manifest;
              }
            }
          } catch {
            extraIssues.push({
              pluginId: record.pluginId,
              code: "integrity_mismatch",
              message: `Failed to verify installed package tree for \`${record.pluginId}@${record.version}\` against its trusted tarballs.`,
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
          treeVerified,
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

      // Never load a module whose tarball or installed directory tree failed verification.
      const verifiedBackends = installedStates.filter((state) => state.treeVerified && validSet.has(state.pluginId) && state.manifest.backend);
      verifiedForSetup = new WeakSet(verifiedBackends.map(({ pluginId, version }) => pluginStore.plugins[pluginId].releases[version]));

      if (validateBackends && workerHost) {
        for (const state of verifiedBackends) {
          const pkgDir = releaseDir(state.pluginId, state.version);
          const res = await workerHost.validateBackend({
            pluginId: state.pluginId,
            backend: state.manifest.backend,
            packageDir: pkgDir,
            deadlineMs: deadlineMs ?? (supportsSetup(state.manifest.backend) ? SETUP_MS : undefined),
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

function assignmentFingerprint(assigned) {
  return JSON.stringify({
    pluginId: assigned.pluginId,
    version: assigned.version,
    runtime: assigned.runtime,
    packages: (assigned.packages ?? []).map((ref) => ({
      name: ref.name,
      version: ref.version,
      integrity: ref.integrity,
    })),
  });
}

/**
 * Registry-free Agent package store: installs assigned plugins solely from hashed tarballs supplied
 * by the Controller, verifying every SHA-512 integrity hash before extraction, disabling lifecycle
 * scripts, enforcing JavaScript `reachConfirmed` holds before cache reuse or validation, comparing
 * full package identities (hashes + runtime) before reusing cache, validating backends in the
 * Agent's disposable worker host, and removing withdrawn or replaced packages once no in-flight
 * invocation still uses their package directory.
 */
export function createAgentPackageStore({ storeDir, workerHost, log = () => {} }) {
  const root = privateDirectory(resolve(storeDir));
  const packagesRoot = privateDirectory(join(root, "agent-packages"));
  const installed = new Map(); // key: `${pluginId}@${version}` -> { pluginId, version, fingerprint, packageDir, manifest }
  const inUse = new Map(); // packageDir -> active invocation hold count

  const isInUse = (packageDir) => (inUse.get(packageDir) ?? 0) > 0;
  const isInstalledDir = (packageDir) => {
    for (const entry of installed.values()) {
      if (entry.packageDir === packageDir) return true;
    }
    return false;
  };
  const removeRetiredDir = (packageDir) => {
    try {
      rmSync(packageDir, { recursive: true, force: true });
      const pluginDir = resolve(packageDir, "..");
      if (pluginDir !== packagesRoot && existsSync(pluginDir) && readdirSync(pluginDir).length === 0) {
        rmdirSync(pluginDir);
      }
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTEMPTY") {
        log("agent-package-cleanup-failed", { packageDir, message: error?.message });
      }
    }
  };
  const retainPackageDir = (packageDir) => {
    inUse.set(packageDir, (inUse.get(packageDir) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (inUse.get(packageDir) ?? 0) - 1;
      if (next > 0) {
        inUse.set(packageDir, next);
        return;
      }
      inUse.delete(packageDir);
      if (!isInstalledDir(packageDir)) {
        removeRetiredDir(packageDir);
      }
    };
  };

  return {
    storeDir: root,

    async syncAssignment(assignedPlugins, fetchTarballByIntegrity, { deadlineMs } = {}) {
      const desiredKeys = new Set();
      const active = [];
      const rejected = [];

      for (const assigned of assignedPlugins) {
        const key = `${assigned.pluginId}@${assigned.version}`;

        // Enforce JavaScript exposure hold BEFORE cache reuse or worker validation.
        // WebAssembly backends act only through host operations and remain usable.
        if (assigned.runtime === "javascript" && assigned.reachConfirmed === false) {
          rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "exposure_unconfirmed" });
          continue;
        }

        const fingerprint = assignmentFingerprint(assigned);
        const existing = installed.get(key);
        if (existing && existing.fingerprint === fingerprint) {
          desiredKeys.add(key);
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
        const stageDir = `${pkgDir}.sync-${randomUUID()}`;
        try {
          const lockedMeta = extractPackageWithDependencies(stageDir, primaryBytes, deps);
          const pkgJson = readJsonFile(join(stageDir, "package.json"));
          const validated = validatePluginManifest(pkgJson, lockedMeta);
          if (!validated.ok || !validated.manifest.backend || validated.manifest.pluginId !== assigned.pluginId || validated.manifest.version !== assigned.version) {
            rmSync(stageDir, { recursive: true, force: true });
            rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "invalid_manifest" });
            continue;
          }
          if (validated.manifest.backend.runtime !== assigned.runtime) {
            rmSync(stageDir, { recursive: true, force: true });
            rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: "runtime_mismatch" });
            continue;
          }
          if (workerHost) {
            const check = await workerHost.validateBackend({
              pluginId: assigned.pluginId,
              backend: validated.manifest.backend,
              packageDir: stageDir,
              ...(deadlineMs !== undefined ? { deadlineMs } : {}),
            });
            if (!check.ok) {
              rmSync(stageDir, { recursive: true, force: true });
              rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason: check.reason ?? "invalid_backend" });
              continue;
            }
          }
          // Keep any still-draining directory at `pkgDir` intact if the same version is reinstalled.
          const targetDir = isInUse(pkgDir) ? `${pkgDir}.active-${randomUUID()}` : pkgDir;
          if (targetDir === pkgDir) rmSync(pkgDir, { recursive: true, force: true });
          mkdirSync(resolve(targetDir, ".."), { recursive: true, mode: 0o700 });
          renameSync(stageDir, targetDir);
          desiredKeys.add(key);
          installed.set(key, {
            pluginId: assigned.pluginId,
            version: assigned.version,
            fingerprint,
            packageDir: targetDir,
            manifest: validated.manifest,
          });
          active.push({ pluginId: assigned.pluginId, version: assigned.version });
        } catch (error) {
          rmSync(stageDir, { recursive: true, force: true });
          const reason = error.code === "ENOSPC" || error.code === "EDQUOT" ? "disk_full" : "extraction_failed";
          rejected.push({ pluginId: assigned.pluginId, version: assigned.version, reason });
        }
      }

      for (const key of installed.keys()) {
        if (!desiredKeys.has(key)) installed.delete(key);
      }

      const keptDirs = new Set([...installed.values()].map((entry) => entry.packageDir));

      // Reconcile the on-disk cache too, including files left by an earlier Agent process,
      // while retaining directories still pinned by running invocations until those drain.
      for (const plugin of readdirSync(packagesRoot, { withFileTypes: true })) {
        const pluginDir = join(packagesRoot, plugin.name);
        if (!plugin.isDirectory()) {
          rmSync(pluginDir, { force: true });
          continue;
        }

        let retained = false;
        for (const version of readdirSync(pluginDir, { withFileTypes: true })) {
          const versionDir = join(pluginDir, version.name);
          if (version.isDirectory() && (keptDirs.has(versionDir) || isInUse(versionDir))) {
            retained = true;
          } else {
            rmSync(versionDir, { recursive: true, force: true });
          }
        }
        if (!retained) rmdirSync(pluginDir);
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

    acquireBackend(pluginId, version) {
      const backend = this.resolveBackend(pluginId, version);
      if (!backend) return null;
      return {
        ...backend,
        release: retainPackageDir(backend.packageDir),
      };
    },

    activePlugins() {
      return [...installed.values()].map(({ pluginId, version }) => ({ pluginId, version }));
    },
  };
}
