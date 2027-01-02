// Pure rules for Kiroshi plugin package manifests, dependencies, cycles, single-pin upgrades that
// only go forward, removal refusals, fresh trust on runtime changes, startup validation and host
// operation authorization. Zero external or Node.js dependencies.
import { assignedPlugins, failedRequirement, targetKey, targetsOf } from "./assignment.ts";
import { olderVersion } from "./changes.ts";
import type { ControllerModel, InstalledPlugin, PluginRelease } from "./model.ts";
import { parseOperationName } from "./names.ts";
import { parseRange, satisfiesRange } from "./ranges.ts";
import {
  API_VERSION_PATTERN,
  BACKEND_RUNTIMES,
  CAPABILITIES,
  HOST_OPERATIONS,
  PACKAGE_VERSION_PATTERN,
  PLACE_KINDS,
  PLUGIN_ID_PATTERN,
  QUALIFIED_OPERATION_NAME_PATTERN,
  OPERATION_NAME_PATTERN,
} from "./schema.generated.ts";
import type {
  AccessName,
  ApiError,
  ApiVersion,
  BackendRuntime,
  Capability,
  HostOperationName,
  Identifier,
  Integrity,
  JobScope,
  JobTargetKind,
  JsonSchemaObject,
  JsonValue,
  OperationDescriptor,
  OperationName,
  PackageRef,
  PackageVersion,
  PlaceKind,
  PluginId,
  QualifiedOperationName,
  Runtime,
  RuntimeRequirements,
  Store,
  ThreadRequirement,
  Timestamp,
  VersionRange,
} from "./schema.generated.ts";
import { earlierConfigurationSchema, pluginConfigurationSchemaProblems } from "./configuration.ts";
import type { PluginConfigurationSchema } from "./configuration.ts";
import { isApiValue } from "./validate.ts";
import { acceptsVersion, atLeastVersion, BACKEND_CONTRACT_VERSION, isNewerContractVersion } from "./versions.ts";

/** npm lifecycle scripts that Kiroshi disables during every fetch, pack and installation. */
export const LIFECYCLE_SCRIPT_NAMES = [
  "preinstall",
  "install",
  "postinstall",
  "prepare",
  "prepack",
  "postpack",
  "prepublish",
  "prepublishOnly",
  "publish",
  "postpublish",
  "preuninstall",
  "uninstall",
  "postuninstall",
] as const;

const ACCESS_NAME_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+(?::[a-z0-9][a-z0-9._-]*)?$/u;
const INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]+={0,2}$/u;
const RELATIVE_PATH_PATTERN = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\u0000\\]+$/u;
const RUNTIME_SET = new Set<string>(BACKEND_RUNTIMES);
const CAPABILITY_SET = new Set<string>(CAPABILITIES);
const PLACE_KIND_SET = new Set<string>(PLACE_KINDS);
const HOST_OP_SET = new Set<string>(HOST_OPERATIONS);
const LIFECYCLE_SET = new Set<string>(LIFECYCLE_SCRIPT_NAMES);

/** The backend contract version from which a manifest can say where its plugin is meant to run. An Agent of an earlier one rejects the member. */
const PLACES_CONTRACT_VERSION: ApiVersion = "1.3";

/** The backend contract version from which a manifest can declare connections, a check, and how each kind of setting is asked for. */
const TEAM_CONTRACT_VERSION: ApiVersion = "1.4";
/** The backend contract version from which a manifest can have a connection's calls signed and limited. */
const SIGNED_CONTRACT_VERSION: ApiVersion = "1.5";
/** The backend contract version from which a manifest lists its access as `uses` and a backend says who owns each value it keeps. */
const OWNED_CONTRACT_VERSION: ApiVersion = "1.6";
/** The members of a connection that arrived with 1.5. */
const CALL_RULES = ["signed", "personOnly", "controllerOnly"] as const;
/** What `connection.call` accepts as the name of a connection. */
const MAX_CONNECTION_NAME_LENGTH = 64;

/** Access that arrived with a later backend contract version than 1.0, and that version. */
const ACCESS_CONTRACT_VERSIONS: Readonly<Record<AccessName, ApiVersion>> = { "config.read": "1.1", "shared.read": "1.2", "shared.write": "1.2", "setup.changed": "1.6", "account.read": "1.6" };

export interface FrontendEntryPoint {
  readonly module: string;
}

export interface ManifestJob {
  readonly name: OperationName;
  readonly operation: QualifiedOperationName;
  readonly schedule: { readonly intervalMs: number };
  readonly scope: JobScope;
  readonly target: JobTargetKind;
  readonly input: JsonValue;
}

export type TriggerEvent = "thread.created";
export type TriggerTarget = "controller" | "thread-server";

export interface ManifestTrigger {
  readonly name: OperationName;
  readonly event: TriggerEvent;
  readonly operation: QualifiedOperationName;
  readonly target: TriggerTarget;
}

/** An outside service a plugin calls, kept as the connection `<plugin ID>.<name>`. */
export interface ManifestConnection {
  readonly name: OperationName;
  readonly title: string;
  /** The actions the plugin uses. The connection allows no other. */
  readonly actions: readonly string[];
  /** Whether the service needs a credential. */
  readonly credential: boolean;
  /** Whether the Controller states in each call who began it, and signs the call. */
  readonly signed?: boolean;
  /** Whether it serves only calls that a person began. */
  readonly personOnly?: boolean;
  /** Whether it serves only calls that ran on the Controller all the way. */
  readonly controllerOnly?: boolean;
}

export interface BackendEntryPoint {
  readonly runtime: BackendRuntime;
  readonly module: string;
  readonly backendContract: ApiVersion;
  readonly requires: readonly Capability[];
  readonly operations: readonly OperationDescriptor[];
  readonly jobs?: readonly ManifestJob[];
  readonly triggers?: readonly ManifestTrigger[];
  /** The operation that answers what is left to do on a target's host. The Controller alone runs it. */
  readonly check?: QualifiedOperationName;
  /** Operations that only read and answer everyone the same, so one run can answer many callers. */
  readonly sharedReads?: readonly QualifiedOperationName[];
}

export interface ParsedPluginManifest {
  readonly packageName: string;
  readonly version: PackageVersion;
  readonly pluginId: PluginId;
  readonly hostApi: VersionRange;
  readonly dependencies: Readonly<Record<PluginId, VersionRange>>;
  readonly uses: readonly AccessName[];
  readonly icon?: string;
  /** The plugin's own settings schema. A team base schema can only tighten it. */
  readonly configuration?: PluginConfigurationSchema;
  /** Where the manifest says the plugin is meant to run. `placeKinds` gives the default when it says nothing. */
  readonly places?: readonly PlaceKind[];
  readonly connections?: readonly ManifestConnection[];
  readonly frontend?: FrontendEntryPoint;
  readonly backend?: BackendEntryPoint;
  readonly requirements: RuntimeRequirements;
  readonly lifecycleScriptsDetected: readonly string[];
  readonly release: PluginRelease;
}

export interface LockedDependencyConstraint {
  readonly name: string;
  readonly version: PackageVersion;
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly scripts?: Readonly<Record<string, unknown>>;
}

export interface ManifestValidationIssue {
  readonly field: string;
  readonly message: string;
}

export type ManifestValidationResult =
  | { readonly ok: true; readonly manifest: ParsedPluginManifest }
  | {
      readonly ok: false;
      readonly issues: readonly ManifestValidationIssue[];
      readonly requiresNewerKiroshi: boolean;
      readonly pluginId?: PluginId;
    };

export type ManifestCompatibilityResult =
  | { readonly status: "compatible"; readonly manifest: ParsedPluginManifest }
  | {
      readonly status: "requires_newer_kiroshi";
      readonly pluginId: PluginId;
      readonly message: string;
      readonly manifest?: ParsedPluginManifest;
      readonly issues?: readonly ManifestValidationIssue[];
    }
  | { readonly status: "invalid"; readonly issues: readonly ManifestValidationIssue[] };

export interface TrustRecord {
  readonly pluginId: PluginId;
  readonly version: PackageVersion;
  readonly integrity: Integrity;
  readonly runtime: BackendRuntime | null;
  readonly hasFrontend: boolean;
  readonly trustedBy: Identifier;
  readonly trustedAt: Timestamp;
  readonly runtimeChanged: boolean;
  readonly revokedAt: Timestamp | null;
  readonly revokedBy: Identifier | null;
}

export interface InstalledPackageState {
  readonly pluginId: PluginId;
  readonly version: PackageVersion;
  readonly dependencies: Readonly<Record<PluginId, VersionRange>>;
  readonly manifest: ParsedPluginManifest;
  readonly integrity: Integrity;
  readonly packages: readonly PackageRef[];
  readonly trust: TrustRecord;
}

export interface TrustChangeAssessment {
  readonly requiresFreshTrust: boolean;
  readonly runtimeChanged: boolean;
  readonly previousRuntime: BackendRuntime | null;
  readonly nextRuntime: BackendRuntime | null;
  readonly frontendChanged: boolean;
  readonly addedUses: readonly AccessName[];
  readonly reasons: readonly string[];
}

export type StartupIssueCode =
  | "missing_tarball"
  | "integrity_mismatch"
  | "invalid_manifest"
  | "untrusted_release"
  | "trust_revoked"
  | "incompatible_host_api"
  | "incompatible_backend_contract"
  | "missing_dependency"
  | "incompatible_dependency"
  | "dependency_cycle"
  | "invalid_backend";

export interface StartupIssue {
  readonly pluginId: PluginId;
  readonly code: StartupIssueCode;
  readonly message: string;
  readonly related?: readonly string[];
}

export interface StartupValidationResult {
  readonly ok: boolean;
  readonly validatedPlugins: readonly PluginId[];
  readonly activatedTargets: readonly never[];
  readonly issues: readonly StartupIssue[];
}

export interface DependencyGraphIssue {
  readonly code: "missing_dependency" | "incompatible_dependency" | "dependency_cycle";
  readonly pluginId: PluginId;
  readonly message: string;
  readonly affected: readonly PluginId[];
}

export interface DependencyGraphResult {
  readonly ok: boolean;
  readonly issues: readonly DependencyGraphIssue[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks whether a string is a valid package-relative POSIX path with no traversal segments. */
export function isSafePackageRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return false;
  return RELATIVE_PATH_PATTERN.test(value);
}

/** Checks whether a string is a valid SHA-512 SRI integrity digest. */
export function isValidIntegrity(value: unknown): value is Integrity {
  return typeof value === "string" && value.length <= 128 && INTEGRITY_PATTERN.test(value);
}

/** Collects any npm lifecycle scripts declared on a package or its locked dependencies. */
export function detectLifecycleScripts(scripts: unknown): readonly string[] {
  if (!isRecord(scripts)) return [];
  const found: string[] = [];
  for (const key of Object.keys(scripts)) {
    if (LIFECYCLE_SET.has(key) && typeof scripts[key] === "string" && scripts[key].trim().length > 0) {
      found.push(key);
    }
  }
  return found.sort();
}

function validatePlatformArray(value: unknown, field: string, issues: ManifestValidationIssue[]): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
    issues.push({ field, message: `${field} must be an array of non-empty strings.` });
    return undefined;
  }
  return [...value];
}

/**
 * Intersects optional npm `os` or `cpu` allow/exclude lists across a package and its locked
 * dependencies. A target matches only when it matches every list.
 */
function combinePlatformLists(lists: readonly (readonly string[] | undefined)[]): readonly string[] | undefined {
  const present = lists.filter((list): list is readonly string[] => list !== undefined && list.length > 0);
  if (present.length === 0) return undefined;
  const excluded = new Set<string>();
  let allowed: Set<string> | null = null;
  for (const list of present) {
    const localIncluded: string[] = [];
    for (const item of list) {
      if (item.startsWith("!")) excluded.add(item.slice(1));
      else localIncluded.push(item);
    }
    if (localIncluded.length > 0) {
      if (allowed === null) {
        allowed = new Set<string>(localIncluded);
      } else {
        const previous: Set<string> = allowed;
        allowed = new Set<string>([...previous].filter((entry) => localIncluded.includes(entry)));
      }
    }
  }
  const combined: string[] = [];
  if (allowed !== null) {
    const remaining = [...allowed].filter((entry) => !excluded.has(entry));
    if (remaining.length === 0) return ["__unsatisfiable__"];
    combined.push(...remaining);
  }
  for (const item of [...excluded].sort()) combined.push(`!${item}`);
  return combined.length > 0 ? combined : undefined;
}

function parseAccessList(value: unknown, field: string, issues: ManifestValidationIssue[]): readonly AccessName[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push({ field, message: `${field} must be an array of access names.` });
    return [];
  }
  const seen = new Set<string>();
  const out: AccessName[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string" || item.length > 128 || !ACCESS_NAME_PATTERN.test(item)) {
      issues.push({ field: `${field}[${i}]`, message: `Invalid access name ${JSON.stringify(item)}.` });
      continue;
    }
    if (seen.has(item)) {
      issues.push({ field: `${field}[${i}]`, message: `Duplicate access name ${JSON.stringify(item)}.` });
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * Validates a plugin package's `package.json` (and optional locked dependency platform metadata)
 * and extracts its normalized manifest, runtime requirements and `PluginRelease`.
 */
export function validatePluginManifest(
  pkgJson: unknown,
  lockedDependencies: readonly LockedDependencyConstraint[] = [],
): ManifestValidationResult {
  const issues: ManifestValidationIssue[] = [];
  let hasMalformedIssue = false;
  const pushNewer = (field: string, message: string): void => {
    issues.push({ field, message });
  };
  const pushMalformed = (field: string, message: string): void => {
    hasMalformedIssue = true;
    issues.push({ field, message });
  };
  if (!isRecord(pkgJson)) {
    return { ok: false, issues: [{ field: "package.json", message: "Package manifest must be a JSON object." }], requiresNewerKiroshi: false };
  }

  const packageName = typeof pkgJson.name === "string" && pkgJson.name.trim().length > 0 && pkgJson.name.length <= 214 ? pkgJson.name.trim() : "";
  if (!packageName) pushMalformed("name", "Package `name` must be a non-empty string.");

  const version = typeof pkgJson.version === "string" && pkgJson.version.length <= 64 && PACKAGE_VERSION_PATTERN.test(pkgJson.version) ? pkgJson.version : "";
  if (!version) pushMalformed("version", "Package `version` must be a valid semantic version.");

  let nodeRange: VersionRange | undefined;
  if (pkgJson.engines !== undefined) {
    if (!isRecord(pkgJson.engines)) {
      pushMalformed("engines", "`engines` must be an object.");
    } else if (pkgJson.engines.node !== undefined) {
      if (typeof pkgJson.engines.node !== "string" || parseRange(pkgJson.engines.node) === undefined) {
        pushMalformed("engines.node", "`engines.node` must be a supported semantic version range.");
      } else {
        nodeRange = pkgJson.engines.node;
      }
    }
  }

  const beforePlatforms = issues.length;
  const pkgOs = validatePlatformArray(pkgJson.os, "os", issues);
  const pkgCpu = validatePlatformArray(pkgJson.cpu, "cpu", issues);
  if (issues.length > beforePlatforms) hasMalformedIssue = true;

  const lifecycleScripts = new Set<string>(detectLifecycleScripts(pkgJson.scripts));
  const depOsLists: (readonly string[] | undefined)[] = [pkgOs];
  const depCpuLists: (readonly string[] | undefined)[] = [pkgCpu];
  for (const dep of lockedDependencies) {
    for (const script of detectLifecycleScripts(dep.scripts)) lifecycleScripts.add(`${dep.name}:${script}`);
    depOsLists.push(dep.os);
    depCpuLists.push(dep.cpu);
  }

  if (!isRecord(pkgJson.kiroshi)) {
    pushMalformed("kiroshi", "Package must declare a `kiroshi` manifest object.");
    return { ok: false, issues, requiresNewerKiroshi: false };
  }
  const k = pkgJson.kiroshi;
  const allowedKiroshiKeys = new Set(["pluginId", "hostApi", "dependencies", "uses", "icon", "access", "configuration", "places", "connections", "frontend", "backend"]);
  let hasUnknownKiroshiField = false;
  for (const key of Object.keys(k)) {
    if (!allowedKiroshiKeys.has(key)) {
      hasUnknownKiroshiField = true;
      pushNewer(`kiroshi.${key}`, `Unknown kiroshi manifest field \`${key}\`.`);
    }
  }
  const rawBackendContract = isRecord(k.backend) && typeof k.backend.backendContract === "string" && API_VERSION_PATTERN.test(k.backend.backendContract) ? k.backend.backendContract : "";
  const newerBackendContract = Boolean(rawBackendContract && isNewerContractVersion(BACKEND_CONTRACT_VERSION, rawBackendContract));
  const pushFutureValue = (field: string, message: string, wellFormed: boolean): void =>
    (newerBackendContract && wellFormed ? pushNewer : pushMalformed)(field, message);
  const futureIdentifier = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]*$/u.test(value);
  const futureDottedName = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u.test(value);
  const futureCredential = (value: unknown): boolean => futureIdentifier(value) || (isRecord(value) && Object.keys(value).length > 0);

  const pluginId = typeof k.pluginId === "string" && k.pluginId.length <= 64 && PLUGIN_ID_PATTERN.test(k.pluginId) ? k.pluginId : "";
  if (!pluginId) pushMalformed("kiroshi.pluginId", "`kiroshi.pluginId` must be a valid plugin ID.");

  const hostApi = typeof k.hostApi === "string" && k.hostApi.length <= 128 && parseRange(k.hostApi) !== undefined ? k.hostApi : "";
  if (!hostApi) pushMalformed("kiroshi.hostApi", "`kiroshi.hostApi` must be a supported semantic version range.");

  const dependencies: Record<PluginId, VersionRange> = {};
  if (k.dependencies !== undefined) {
    if (!isRecord(k.dependencies)) {
      pushMalformed("kiroshi.dependencies", "`kiroshi.dependencies` must be an object mapping plugin IDs to version ranges.");
    } else {
      for (const [depId, range] of Object.entries(k.dependencies)) {
        if (!PLUGIN_ID_PATTERN.test(depId) || depId.length > 64) {
          pushMalformed(`kiroshi.dependencies.${depId}`, `Invalid dependency plugin ID \`${depId}\`.`);
          continue;
        }
        if (depId === pluginId) {
          pushMalformed(`kiroshi.dependencies.${depId}`, `Plugin \`${pluginId}\` cannot depend on itself.`);
          continue;
        }
        if (typeof range !== "string" || range.length > 128 || parseRange(range) === undefined) {
          pushMalformed(`kiroshi.dependencies.${depId}`, `Invalid dependency version range for \`${depId}\`.`);
          continue;
        }
        dependencies[depId] = range;
      }
    }
  }

  let requiredAccess: readonly AccessName[] = [];
  let optionalAccess: readonly AccessName[] = [];
  if (k.access !== undefined) {
    if (!isRecord(k.access)) {
      pushMalformed("kiroshi.access", "`kiroshi.access` must be an object with `required` and/or `optional` arrays.");
    } else {
      for (const key of Object.keys(k.access)) {
        if (key !== "required" && key !== "optional") {
          pushNewer(`kiroshi.access.${key}`, `Unknown access field \`${key}\`.`);
        }
      }
      const beforeAccess = issues.length;
      requiredAccess = parseAccessList(k.access.required, "kiroshi.access.required", issues);
      optionalAccess = parseAccessList(k.access.optional, "kiroshi.access.optional", issues);
      if (issues.length > beforeAccess) hasMalformedIssue = true;
      const overlap = requiredAccess.filter((entry) => optionalAccess.includes(entry));
      if (overlap.length > 0) {
        pushMalformed("kiroshi.access", `Access entries cannot be both required and optional: ${overlap.join(", ")}.`);
      }
    }
  }
  if (k.uses !== undefined) {
    if (k.access !== undefined) pushMalformed("kiroshi.uses", "`kiroshi.uses` replaces `kiroshi.access`, so a manifest has one of them.");
    const beforeUses = issues.length;
    requiredAccess = parseAccessList(k.uses, "kiroshi.uses", issues);
    if (issues.length > beforeUses) hasMalformedIssue = true;
  }
  // Match the frontend image limits without a DOM. The browser parses the image before rendering.
  const icon = k.icon;
  if (icon !== undefined && (k.uses === undefined || typeof icon !== "string" || icon.length > 8192 || /\p{Surrogate}/u.test(icon) || !icon.includes("http://www.w3.org/2000/svg") || encodeURIComponent(icon).replace(/%../gu, ".").length > 8192)) {
    pushMalformed("kiroshi.icon", "An icon needs uses and a standalone SVG image of at most 8192 UTF-8 bytes.");
  }
  const declaredAccess = new Set<AccessName>([...requiredAccess, ...optionalAccess]);

  let configuration: PluginConfigurationSchema | undefined;
  if (k.configuration !== undefined) {
    const problems = pluginConfigurationSchemaProblems(k.configuration);
    for (const problem of problems) {
      if (problem.newerKiroshi === "field") pushNewer(`kiroshi.configuration${problem.path}`, problem.message);
      else pushFutureValue(`kiroshi.configuration${problem.path}`, problem.message, problem.newerKiroshi === "value");
    }
    if (problems.length === 0) configuration = k.configuration as unknown as PluginConfigurationSchema;
  }

  let places: readonly PlaceKind[] | undefined;
  if (k.places !== undefined) {
    if (!Array.isArray(k.places) || k.places.length === 0 || new Set(k.places).size !== k.places.length || !k.places.every((kind) => PLACE_KIND_SET.has(kind as string))) {
      const onlyFuturePlaces =
        Array.isArray(k.places) && k.places.length > 0 && new Set(k.places).size === k.places.length && k.places.every((kind) => futureIdentifier(kind));
      pushFutureValue("kiroshi.places", "`kiroshi.places` must list `controller`, `server` or both, each once.", onlyFuturePlaces);
    } else places = [...k.places] as PlaceKind[];
  }

  let connections: readonly ManifestConnection[] | undefined;
  if (k.connections !== undefined) {
    if (!Array.isArray(k.connections)) pushMalformed("kiroshi.connections", "`kiroshi.connections` must be an array.");
    else {
      connections = k.connections as ManifestConnection[];
      const names = new Set<unknown>();
      for (const [index, connection] of (k.connections as unknown[]).entries()) {
        const prefix = `kiroshi.connections[${index}]`;
        const refuse = (member: string, message: string, newer = false): void => (newer ? pushNewer : pushMalformed)(`${prefix}${member}`, message);
        if (!isRecord(connection)) {
          refuse("", "A connection must be an object.");
          continue;
        }
        const { name, title, actions, credential } = connection;
        for (const key of Object.keys(connection)) if (!["name", "title", "actions", "credential", ...CALL_RULES].includes(key)) refuse(`.${key}`, `Unknown connection field \`${key}\`.`, true);
        if (typeof name !== "string" || name.length > 48 || !OPERATION_NAME_PATTERN.test(name)) refuse(".name", "Invalid connection name.");
        else if (names.has(name)) refuse(".name", `Duplicate connection name \`${name}\`.`);
        else if (`${pluginId}.${name}`.length > MAX_CONNECTION_NAME_LENGTH) refuse(".name", `The connection's full name \`${pluginId}.${name}\` is longer than ${MAX_CONNECTION_NAME_LENGTH} characters.`);
        names.add(name);
        if (typeof title !== "string" || title.length === 0 || title.length > 100) refuse(".title", "Connection `title` must be a string of 1 to 100 characters.");
        if (!Array.isArray(actions) || actions.length === 0 || new Set(actions).size !== actions.length || actions.some((action) => typeof action !== "string" || action.length === 0 || action.length > 128)) {
          refuse(".actions", "Connection `actions` must list the actions the plugin uses, each once.");
        }
        if (typeof credential !== "boolean") pushFutureValue(`${prefix}.credential`, "Connection `credential` must say whether the service needs one, true or false.", futureCredential(credential));
        for (const rule of CALL_RULES) if (connection[rule] !== undefined && typeof connection[rule] !== "boolean") refuse(`.${rule}`, `Connection \`${rule}\` must be true or false.`);
      }
    }
  }

  if (k.frontend === undefined && k.backend === undefined) {
    pushMalformed("kiroshi", "Manifest must declare at least one entry point (`frontend` or `backend`).");
  }

  if (k.backend === undefined) {
    if (k.uses !== undefined && declaredAccess.has("agent.tools")) pushMalformed("kiroshi.backend", "`agent.tools` needs a backend to export the tools.");
    // Only a backend can use shared data, and its contract version is what says the plugin needs it.
    for (const access of ["shared.read", "shared.write"]) {
      if (declaredAccess.has(access)) pushMalformed("kiroshi.backend", `Access \`${access}\` needs a backend with \`backendContract\` ${ACCESS_CONTRACT_VERSIONS[access]} or a later minor version.`);
    }
  }

  let frontend: FrontendEntryPoint | undefined;
  if (k.frontend !== undefined) {
    if (!isRecord(k.frontend)) {
      pushMalformed("kiroshi.frontend", "`kiroshi.frontend` must be an object.");
    } else {
      for (const key of Object.keys(k.frontend)) {
        if (key !== "module") pushNewer(`kiroshi.frontend.${key}`, `Unknown frontend field \`${key}\`.`);
      }
      if (!isSafePackageRelativePath(k.frontend.module)) {
        pushMalformed("kiroshi.frontend.module", "`kiroshi.frontend.module` must be a safe package-relative path.");
      } else {
        frontend = { module: k.frontend.module };
      }
    }
  }

  let backend: BackendEntryPoint | undefined;
  if (k.backend !== undefined) {
    if (!isRecord(k.backend)) {
      pushMalformed("kiroshi.backend", "`kiroshi.backend` must be an object.");
    } else {
      const allowedBackendKeys = new Set(["runtime", "module", "backendContract", "requires", "operations", "jobs", "triggers", "check", "sharedReads"]);
      for (const key of Object.keys(k.backend)) {
        if (!allowedBackendKeys.has(key)) pushNewer(`kiroshi.backend.${key}`, `Unknown backend field \`${key}\`.`);
      }
      const runtime = typeof k.backend.runtime === "string" && RUNTIME_SET.has(k.backend.runtime) ? (k.backend.runtime as BackendRuntime) : null;
      if (!runtime) pushFutureValue("kiroshi.backend.runtime", "`kiroshi.backend.runtime` must be `javascript` or `wasm`.", futureIdentifier(k.backend.runtime));

      const modulePath = isSafePackageRelativePath(k.backend.module) ? k.backend.module : "";
      if (!modulePath) pushMalformed("kiroshi.backend.module", "`kiroshi.backend.module` must be a safe package-relative path.");

      const backendContract = rawBackendContract;
      if (!backendContract) pushMalformed("kiroshi.backend.backendContract", "`kiroshi.backend.backendContract` must be `MAJOR.MINOR`.");

      if (k.uses !== undefined && backendContract && !atLeastVersion(backendContract, OWNED_CONTRACT_VERSION)) {
        pushMalformed("kiroshi.backend.backendContract", `\`kiroshi.uses\` needs \`backendContract\` ${OWNED_CONTRACT_VERSION} or a later minor version.`);
      }
      if (places !== undefined && backendContract && !atLeastVersion(backendContract, PLACES_CONTRACT_VERSION)) {
        pushMalformed("kiroshi.backend.backendContract", `\`kiroshi.places\` needs \`backendContract\` ${PLACES_CONTRACT_VERSION} or a later minor version.`);
      }

      if (backendContract && !atLeastVersion(backendContract, TEAM_CONTRACT_VERSION)) {
        const later = [
          ...(connections !== undefined ? ["`kiroshi.connections`"] : []),
          ...(k.backend.check !== undefined ? ["`kiroshi.backend.check`"] : []),
          ...(configuration !== undefined && JSON.stringify(earlierConfigurationSchema(configuration)) !== JSON.stringify(configuration) ? ["A member of `kiroshi.configuration`"] : []),
        ];
        for (const member of later) pushMalformed("kiroshi.backend.backendContract", `${member} needs \`backendContract\` ${TEAM_CONTRACT_VERSION} or a later minor version.`);
      } else if (backendContract && !atLeastVersion(backendContract, SIGNED_CONTRACT_VERSION)) {
        const later = CALL_RULES.filter((rule) => Array.isArray(connections) && connections.some((connection) => isRecord(connection) && connection[rule] !== undefined));
        for (const rule of later) pushMalformed("kiroshi.backend.backendContract", `\`${rule}\` of a connection needs \`backendContract\` ${SIGNED_CONTRACT_VERSION} or a later minor version.`);
      }

      for (const access of declaredAccess) {
        const since = Object.hasOwn(ACCESS_CONTRACT_VERSIONS, access) ? ACCESS_CONTRACT_VERSIONS[access]! : undefined;
        if (backendContract && since !== undefined && !atLeastVersion(backendContract, since)) {
          pushMalformed("kiroshi.backend.backendContract", `Access \`${access}\` needs \`backendContract\` ${since} or a later minor version.`);
        }
      }

      const requires: Capability[] = [];
      if (k.backend.requires !== undefined) {
        if (!Array.isArray(k.backend.requires)) {
          pushMalformed("kiroshi.backend.requires", "`kiroshi.backend.requires` must be an array of capabilities.");
        } else {
          const seenCaps = new Set<string>();
          for (let i = 0; i < k.backend.requires.length; i += 1) {
            const cap = k.backend.requires[i];
            if (typeof cap !== "string" || !CAPABILITY_SET.has(cap)) {
              pushFutureValue(`kiroshi.backend.requires[${i}]`, `Unknown capability ${JSON.stringify(cap)}.`, futureIdentifier(cap));
            } else if (!seenCaps.has(cap)) {
              seenCaps.add(cap);
              requires.push(cap as Capability);
            }
          }
        }
      }

      const operations: OperationDescriptor[] = [];
      /** Each operation by its name, also one with a value that only a later contract knows, and whether Kiroshi could run it as a check. */
      const seenOps = new Map<string, { readonly checks: boolean }>();
      if (!Array.isArray(k.backend.operations)) {
        pushMalformed("kiroshi.backend.operations", "`kiroshi.backend.operations` must be an array.");
      } else {
        const seenTools = new Set<string>();
        for (let i = 0; i < k.backend.operations.length; i += 1) {
          const rawOp = k.backend.operations[i];
          const prefix = `kiroshi.backend.operations[${i}]`;
          if (!isRecord(rawOp)) {
            pushMalformed(prefix, "Operation declaration must be an object.");
            continue;
          }
          const allowedOpKeys = new Set(["name", "input", "result", "access", "thread", "tool"]);
          for (const key of Object.keys(rawOp)) {
            if (!allowedOpKeys.has(key)) pushNewer(`${prefix}.${key}`, `Unknown operation field \`${key}\`.`);
          }
          const opName = typeof rawOp.name === "string" && QUALIFIED_OPERATION_NAME_PATTERN.test(rawOp.name) ? rawOp.name : "";
          const parsedOp = opName ? parseOperationName(opName) : undefined;
          if (!opName || !parsedOp) {
            pushMalformed(`${prefix}.name`, "Operation name must match `<pluginId>/v<major>/<operation>`.");
          } else if (pluginId && parsedOp.pluginId !== pluginId) {
            pushMalformed(`${prefix}.name`, `Operation \`${opName}\` does not belong to plugin \`${pluginId}\`.`);
          } else if (seenOps.has(opName)) {
            pushMalformed(`${prefix}.name`, `Duplicate operation \`${opName}\`.`);
          } else {
            const hasAccess = Array.isArray(rawOp.access) && rawOp.access.length > 0;
            seenOps.set(opName, { checks: !hasAccess && rawOp.thread !== "required" });
          }

          if (!isRecord(rawOp.input)) pushMalformed(`${prefix}.input`, "Operation `input` must be a JSON Schema object.");
          if (!isRecord(rawOp.result)) pushMalformed(`${prefix}.result`, "Operation `result` must be a JSON Schema object.");

          const beforeOpAccess = issues.length;
          const opAccess = parseAccessList(rawOp.access, `${prefix}.access`, issues);
          if (issues.length > beforeOpAccess) hasMalformedIssue = true;
          for (const access of opAccess) {
            if (!declaredAccess.has(access)) {
              (hasUnknownKiroshiField && k.uses === undefined && k.access === undefined ? pushNewer : pushMalformed)(`${prefix}.access`, `Operation requires undeclared access \`${access}\`; declare it in \`kiroshi.uses\`.`);
            }
          }

          const thread = rawOp.thread === "required" || rawOp.thread === "none" ? (rawOp.thread as ThreadRequirement) : null;
          if (!thread) {
            pushFutureValue(`${prefix}.thread`, "Operation `thread` must be `required` or `none`.", futureIdentifier(rawOp.thread));
          }

          if (rawOp.tool !== undefined) {
            if (k.uses !== undefined) pushMalformed(`${prefix}.tool`, "A plugin with uses exports its tools from the backend.");
            if (!isRecord(rawOp.tool)) {
              pushMalformed(`${prefix}.tool`, "Operation `tool` must be an object.");
            } else {
              const tName = typeof rawOp.tool.name === "string" && OPERATION_NAME_PATTERN.test(rawOp.tool.name) ? rawOp.tool.name : "";
              const tTarget = rawOp.tool.target === "controller" || rawOp.tool.target === "thread-server" ? rawOp.tool.target : null;
              if (!tName) pushMalformed(`${prefix}.tool.name`, "Invalid tool name.");
              else if (seenTools.has(tName)) pushMalformed(`${prefix}.tool.name`, `Duplicate tool name \`${tName}\`.`);
              else seenTools.add(tName);
              places = placesWithTool(places, requires, tTarget);
              if (!tTarget) pushFutureValue(`${prefix}.tool.target`, "Tool target must be `controller` or `thread-server`.", futureIdentifier(rawOp.tool.target));
              if (!isRecord(rawOp.input) || rawOp.input.type !== "object") {
                pushMalformed(`${prefix}.input`, "MCP tool `input` schema must declare `type: \"object\"` at its root.");
              }
            }
          }

          if (opName && isRecord(rawOp.input) && isRecord(rawOp.result) && thread) {
            operations.push({
              name: opName,
              pluginId,
              version,
              input: rawOp.input as JsonSchemaObject,
              result: rawOp.result as JsonSchemaObject,
              access: opAccess,
              thread,
            });
          }
        }
      }

      const jobs: ManifestJob[] = [];
      if (k.backend.jobs !== undefined) {
        if (!Array.isArray(k.backend.jobs)) {
          pushMalformed("kiroshi.backend.jobs", "`kiroshi.backend.jobs` must be an array.");
        } else {
          const opNames = new Set(operations.map((op) => op.name));
          const seenJobs = new Set<string>();
          const allowedJobKeys = new Set(["name", "operation", "schedule", "scope", "target", "input"]);
          for (let i = 0; i < k.backend.jobs.length; i += 1) {
            const rawJob = k.backend.jobs[i];
            const prefix = `kiroshi.backend.jobs[${i}]`;
            if (!isRecord(rawJob)) {
              pushMalformed(prefix, "Job declaration must be an object.");
              continue;
            }
            for (const key of Object.keys(rawJob)) {
              if (!allowedJobKeys.has(key)) pushNewer(`${prefix}.${key}`, `Unknown job field \`${key}\`.`);
            }
            const jobName = typeof rawJob.name === "string" && OPERATION_NAME_PATTERN.test(rawJob.name) ? (rawJob.name as OperationName) : "";
            if (!jobName) pushMalformed(`${prefix}.name`, "Invalid job name.");
            else if (seenJobs.has(jobName)) pushMalformed(`${prefix}.name`, `Duplicate job name \`${jobName}\`.`);
            else seenJobs.add(jobName);

            const jobOp = typeof rawJob.operation === "string" && QUALIFIED_OPERATION_NAME_PATTERN.test(rawJob.operation) ? (rawJob.operation as QualifiedOperationName) : "";
            if (!jobOp || !seenOps.has(jobOp)) {
              pushMalformed(`${prefix}.operation`, "Job `operation` must reference a declared operation of this plugin.");
            }

            let intervalMs = 0;
            if (!isRecord(rawJob.schedule)) {
              pushMalformed(`${prefix}.schedule`, "Job `schedule` must be an object with `intervalMs`.");
            } else {
              for (const key of Object.keys(rawJob.schedule)) {
                if (key !== "intervalMs") pushNewer(`${prefix}.schedule.${key}`, `Unknown schedule field \`${key}\`.`);
              }
              const ms = rawJob.schedule.intervalMs;
              if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1_000 || ms > 86_400_000) {
                pushMalformed(`${prefix}.schedule.intervalMs`, "Job `schedule.intervalMs` must be an integer between 1000 and 86400000.");
              } else {
                intervalMs = ms;
              }
            }

            const scope = rawJob.scope === "shared" || rawJob.scope === "user" ? (rawJob.scope as JobScope) : null;
            if (!scope) {
              pushFutureValue(`${prefix}.scope`, "Job `scope` must be `shared` or `user`.", futureIdentifier(rawJob.scope));
            }

            const target = rawJob.target === "controller" || rawJob.target === "server" || rawJob.target === "assigned-agents" ? (rawJob.target as JobTargetKind) : null;
            if (!target) {
              pushFutureValue(`${prefix}.target`, "Job `target` must be `controller`, `server` or `assigned-agents`.", futureIdentifier(rawJob.target));
            }

            if (jobName && jobOp && opNames.has(jobOp) && intervalMs > 0 && scope && target) {
              jobs.push({
                name: jobName,
                operation: jobOp,
                schedule: { intervalMs },
                scope,
                target,
                input: Object.hasOwn(rawJob, "input") ? (rawJob.input as JsonValue) : {},
              });
            }
          }
        }
      }

      const triggers: ManifestTrigger[] = [];
      if (k.backend.triggers !== undefined) {
        if (!Array.isArray(k.backend.triggers)) {
          pushMalformed("kiroshi.backend.triggers", "`kiroshi.backend.triggers` must be an array.");
        } else {
          if (backendContract && !atLeastVersion(backendContract, "1.1")) {
            pushMalformed("kiroshi.backend.triggers", "Backend triggers need `backendContract` 1.1 or a later minor version.");
          }
          const opNames = new Set(operations.map((op) => op.name));
          const seenTriggers = new Set<string>();
          const allowedTriggerKeys = new Set(["name", "event", "operation", "target"]);
          for (let i = 0; i < k.backend.triggers.length; i += 1) {
            const rawTrigger = k.backend.triggers[i];
            const prefix = `kiroshi.backend.triggers[${i}]`;
            if (!isRecord(rawTrigger)) {
              pushMalformed(prefix, "Trigger declaration must be an object.");
              continue;
            }
            for (const key of Object.keys(rawTrigger)) {
              if (!allowedTriggerKeys.has(key)) pushNewer(`${prefix}.${key}`, `Unknown trigger field \`${key}\`.`);
            }
            const triggerName = typeof rawTrigger.name === "string" && OPERATION_NAME_PATTERN.test(rawTrigger.name) ? (rawTrigger.name as OperationName) : "";
            if (!triggerName) pushMalformed(`${prefix}.name`, "Invalid trigger name.");
            else if (seenTriggers.has(triggerName)) pushMalformed(`${prefix}.name`, `Duplicate trigger name \`${triggerName}\`.`);
            else seenTriggers.add(triggerName);

            const event = rawTrigger.event === "thread.created" ? ("thread.created" as TriggerEvent) : null;
            if (!event) {
              pushFutureValue(`${prefix}.event`, "Trigger `event` must be `thread.created`.", futureDottedName(rawTrigger.event));
            }

            const triggerOp = typeof rawTrigger.operation === "string" && QUALIFIED_OPERATION_NAME_PATTERN.test(rawTrigger.operation) ? (rawTrigger.operation as QualifiedOperationName) : "";
            if (!triggerOp || !seenOps.has(triggerOp)) {
              pushMalformed(`${prefix}.operation`, "Trigger `operation` must reference a declared operation of this plugin.");
            }

            const target = rawTrigger.target === "controller" || rawTrigger.target === "thread-server" ? (rawTrigger.target as TriggerTarget) : null;
            if (!target) {
              pushFutureValue(`${prefix}.target`, "Trigger `target` must be `controller` or `thread-server`.", futureIdentifier(rawTrigger.target));
            }

            if (triggerName && event && triggerOp && opNames.has(triggerOp) && target) {
              triggers.push({
                name: triggerName,
                event,
                operation: triggerOp,
                target,
              });
            }
          }
        }
      }

      let check: QualifiedOperationName | undefined;
      const { check: named } = k.backend;
      if (named !== undefined) {
        const operation = typeof named === "string" ? seenOps.get(named) : undefined;
        if (operation === undefined) {
          pushMalformed("kiroshi.backend.check", "`kiroshi.backend.check` must name a declared operation of this plugin.");
        } else {
          check = named as QualifiedOperationName;
          // The declarations themselves, because one with a value of a later contract is in no list above.
          const startsIt = (declared: unknown): boolean => Array.isArray(declared) && declared.some((entry) => isRecord(entry) && entry.operation === named);
          if (!operation.checks || startsIt(k.backend.jobs) || startsIt(k.backend.triggers)) {
            pushMalformed("kiroshi.backend.check", "The operation that checks a target must have no `access` and `thread` `none`, and no job or trigger can name it, because the Controller alone runs it.");
          }
        }
      }

      const { sharedReads } = k.backend;
      if (sharedReads !== undefined) {
        if (!Array.isArray(sharedReads) || new Set(sharedReads).size !== sharedReads.length || !sharedReads.every((name) => typeof name === "string" && seenOps.has(name))) {
          pushMalformed("kiroshi.backend.sharedReads", "`kiroshi.backend.sharedReads` must list declared operations of this plugin, each once.");
        }
        if (backendContract && !atLeastVersion(backendContract, OWNED_CONTRACT_VERSION)) {
          pushMalformed("kiroshi.backend.backendContract", `\`kiroshi.backend.sharedReads\` needs \`backendContract\` ${OWNED_CONTRACT_VERSION} or a later minor version.`);
        }
      }

      if (runtime && modulePath && backendContract) {
        backend = {
          runtime,
          module: modulePath,
          backendContract,
          requires,
          operations,
          ...(jobs.length > 0 ? { jobs } : {}),
          ...(triggers.length > 0 ? { triggers } : {}),
          ...(check !== undefined ? { check } : {}),
          ...(sharedReads !== undefined ? { sharedReads: sharedReads as readonly QualifiedOperationName[] } : {}),
        };
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues, requiresNewerKiroshi: !hasMalformedIssue, ...(pluginId ? { pluginId } : {}) };
  }

  const os = combinePlatformLists(depOsLists);
  const cpu = combinePlatformLists(depCpuLists);
  const requirements: RuntimeRequirements = {
    hostApi,
    backendContract: backend ? backend.backendContract : BACKEND_CONTRACT_VERSION,
    ...(nodeRange !== undefined ? { node: nodeRange } : {}),
    ...(os !== undefined ? { os } : {}),
    ...(cpu !== undefined ? { cpu } : {}),
    ...(backend && backend.requires.length > 0 ? { requires: backend.requires } : {}),
  };

  return {
    ok: true,
    manifest: {
      packageName,
      version,
      pluginId,
      hostApi,
      dependencies,
      uses: [...declaredAccess],
      ...(typeof icon === "string" && { icon }),
      ...(configuration ? { configuration } : {}),
      ...(places ? { places } : {}),
      ...(connections ? { connections } : {}),
      ...(frontend ? { frontend } : {}),
      ...(backend ? { backend } : {}),
      requirements,
      lifecycleScriptsDetected: [...lifecycleScripts].sort(),
      release: pluginRelease({ version, requirements, uses: [...declaredAccess], ...(places && { places }), ...(backend && { backend }) }),
    },
  };
}

/**
 * Classifies a package's `package.json` against an optional Controller runtime:
 * - `compatible`: valid manifest compatible with `controllerRuntime` (when supplied);
 * - `requires_newer_kiroshi`: the only incompatibility is an unknown manifest field, an unsupported
 *   `hostApi` or `backendContract` version, or a well-formed unknown value under a newer `backendContract`;
 * - `invalid`: genuinely malformed or missing required structure.
 */
export function checkManifestCompatibility(
  pkgJson: unknown,
  controllerRuntime?: Pick<Runtime, "hostApi" | "backendContracts"> | null,
  lockedDependencies: readonly LockedDependencyConstraint[] = [],
): ManifestCompatibilityResult {
  const validated = validatePluginManifest(pkgJson, lockedDependencies);
  if (!validated.ok) {
    if (validated.requiresNewerKiroshi && validated.pluginId) {
      return {
        status: "requires_newer_kiroshi",
        pluginId: validated.pluginId,
        issues: validated.issues,
        message: `Plugin \`${validated.pluginId}\` requires a newer version of Kiroshi.`,
      };
    }
    return { status: "invalid", issues: validated.issues };
  }
  const { manifest } = validated;
  if (controllerRuntime) {
    if (!satisfiesRange(controllerRuntime.hostApi, manifest.hostApi)) {
      return {
        status: "requires_newer_kiroshi",
        pluginId: manifest.pluginId,
        manifest,
        message: `Plugin \`${manifest.pluginId}\` requires host API ${manifest.hostApi}, but this Controller provides ${controllerRuntime.hostApi}.`,
      };
    }
    if (manifest.backend && !controllerRuntime.backendContracts.some((ver) => acceptsVersion(ver, manifest.backend!.backendContract))) {
      return {
        status: "requires_newer_kiroshi",
        pluginId: manifest.pluginId,
        manifest,
        message: `Plugin \`${manifest.pluginId}\` requires backend contract ${manifest.backend.backendContract}, unsupported by this Controller.`,
      };
    }
  }
  return { status: "compatible", manifest };
}

/** The kinds of target a plugin is meant to run on: what its manifest says, or what its backend needs and addresses. */
export function placeKinds({ places, backend, uses }: Pick<ParsedPluginManifest, "places" | "backend" | "uses">): readonly PlaceKind[] {
  if (places !== undefined) return places;
  if (uses.includes("agent.tools") && backend?.operations.length === 0) return ["server"];
  if (backend?.requires.includes("server-host")) return ["server"];
  const addressesServers =
    backend !== undefined &&
    (uses.includes("agent.tools") || (backend.jobs ?? []).some((job) => job.target !== "controller") || (backend.triggers ?? []).some((trigger) => trigger.target === "thread-server"));
  return addressesServers ? ["controller", "server"] : ["controller"];
}

/**
 * Where a manifest from before 1.6 has its plugin run, as `places` says it, given the target of one of its tools.
 * Agents have such a tool no longer, but the plugin's window may call the same operation beside the server.
 */
export function placesWithTool(places: readonly PlaceKind[] | undefined, requires: readonly string[], target: unknown): readonly PlaceKind[] | undefined {
  return places ?? (target === "thread-server" && !requires.includes("server-host") ? PLACE_KINDS : undefined);
}

/** A manifest as the placement and access rules read it. The operation that checks a target is none that a caller can name. */
export function pluginRelease(manifest: Pick<ParsedPluginManifest, "version" | "requirements" | "places" | "backend" | "uses">): PluginRelease {
  const { version, requirements, backend } = manifest;
  return { version, runtime: backend?.runtime ?? null, requirements, operations: (backend?.operations ?? []).filter(({ name }) => name !== backend?.check), places: placeKinds(manifest) };
}

/**
 * Validates that every required plugin dependency in a set is installed, satisfies its declared
 * version range, and forms a cycle-free directed graph.
 */
export function validateDependencyGraph(
  plugins: readonly { readonly pluginId: PluginId; readonly version: PackageVersion; readonly dependencies: Readonly<Record<PluginId, VersionRange>> }[],
): DependencyGraphResult {
  const issues: DependencyGraphIssue[] = [];
  const byId = new Map(plugins.map((plugin) => [plugin.pluginId, plugin]));

  for (const plugin of plugins) {
    for (const [depId, range] of Object.entries(plugin.dependencies)) {
      const target = byId.get(depId);
      if (target === undefined) {
        issues.push({
          code: "missing_dependency",
          pluginId: plugin.pluginId,
          message: `Plugin \`${plugin.pluginId}\` requires missing plugin \`${depId}\` (${range}).`,
          affected: [plugin.pluginId, depId],
        });
        continue;
      }
      if (parseRange(range) === undefined || !satisfiesRange(target.version, range)) {
        issues.push({
          code: "incompatible_dependency",
          pluginId: plugin.pluginId,
          message: `Plugin \`${plugin.pluginId}\` requires \`${depId}\` ${range}, but pinned version is ${target.version}.`,
          affected: [plugin.pluginId, depId],
        });
      }
    }
  }

  // Deterministic 3-color DFS cycle detection.
  const state = new Map<PluginId, "visiting" | "visited">();
  const stack: PluginId[] = [];
  const reportedCycles = new Set<string>();

  const visit = (id: PluginId): void => {
    state.set(id, "visiting");
    stack.push(id);
    const node = byId.get(id);
    if (node) {
      for (const depId of Object.keys(node.dependencies).sort()) {
        if (!byId.has(depId)) continue;
        const depState = state.get(depId);
        if (depState === "visiting") {
          const startIdx = stack.indexOf(depId);
          const cycle = [...stack.slice(startIdx), depId];
          const canonical = [...new Set(cycle)].sort().join(",");
          if (!reportedCycles.has(canonical)) {
            reportedCycles.add(canonical);
            issues.push({
              code: "dependency_cycle",
              pluginId: cycle[0]!,
              message: `Plugin dependency cycle detected: ${cycle.join(" -> ")}.`,
              affected: [...new Set(cycle)],
            });
          }
        } else if (depState === undefined) {
          visit(depId);
        }
      }
    }
    stack.pop();
    state.set(id, "visited");
  };

  for (const id of [...byId.keys()].sort()) {
    if (!state.has(id)) visit(id);
  }

  return { ok: issues.length === 0, issues };
}

/**
 * Evaluates whether moving from `previous` (if any) to `next` requires a fresh owner trust
 * decision, explicitly flagging runtime changes (`javascript` <-> `wasm`), frontend entry-point
 * additions, and newly declared uses.
 */
export function assessTrustChange(previous: ParsedPluginManifest | null, next: ParsedPluginManifest): TrustChangeAssessment {
  const previousRuntime = previous?.backend?.runtime ?? null;
  const nextRuntime = next.backend?.runtime ?? null;
  const runtimeChanged = previous !== null && previousRuntime !== nextRuntime;
  const frontendChanged = previous !== null && Boolean(previous.frontend) !== Boolean(next.frontend);
  const addedUses = next.uses.filter((entry) => !previous?.uses.includes(entry));

  const reasons: string[] = [];
  if (previous === null) reasons.push("New plugin package requires owner review and trust.");
  else if (previous.version !== next.version) reasons.push(`Version change from ${previous.version} to ${next.version} requires owner trust.`);
  if (runtimeChanged) {
    reasons.push(`Backend runtime changed from ${previousRuntime ?? "none"} to ${nextRuntime ?? "none"}; fresh trust confirmation is required.`);
  }
  if (frontendChanged) {
    reasons.push(next.frontend ? "Package added a frontend browser bundle running in the Desktop app origin." : "Package removed its frontend browser bundle.");
  }
  if (addedUses.length > 0) reasons.push(`Package uses new access: ${addedUses.join(", ")}.`);

  return {
    requiresFreshTrust: previous === null || previous.version !== next.version || runtimeChanged || frontendChanged || addedUses.length > 0,
    runtimeChanged,
    previousRuntime,
    nextRuntime,
    frontendChanged,
    addedUses,
    reasons,
  };
}

/** Plain-language exposure description for a backend runtime on a set of readable role stores. */
export function describeBackendExposure(runtime: BackendRuntime | null, stores: readonly Store[]): {
  readonly kind: "none" | "host-operations" | "account";
  readonly stores: readonly Store[];
  readonly summary: string;
} {
  if (runtime === null) {
    return { kind: "none", stores: [], summary: "No backend runtime." };
  }
  if (runtime === "wasm") {
    return {
      kind: "host-operations",
      stores: [],
      summary: "Standalone WebAssembly backend with zero imports; acts only through Controller-authorized host operations.",
    };
  }
  const uniqueStores = [...new Set(stores)];
  return {
    kind: "account",
    stores: uniqueStores,
    summary: `JavaScript backend runs in a worker under the target operating system account and can read everything that account can read, including stores: ${uniqueStores.join(", ") || "none"}.`,
  };
}

export type PinCompatibilityOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ApiError };

/**
 * Checks whether `candidate` can be pinned. A version older than the pinned one is refused before
 * anything else is checked. Otherwise it must be compatible with:
 * 1. The Controller's own `hostApi` and supported `backendContracts`.
 * 2. Every target where the plugin is currently assigned (connected, offline or never-reported).
 * 3. Required dependencies, reverse dependents, and dependency graph acyclicity.
 */
export function checkPinCompatibility(options: {
  readonly controllerRuntime: Runtime;
  readonly installed: readonly { readonly pluginId: PluginId; readonly version: PackageVersion; readonly dependencies: Readonly<Record<PluginId, VersionRange>> }[];
  readonly candidate: ParsedPluginManifest;
  readonly controllerModel?: Pick<ControllerModel, "controller" | "agents" | "policies" | "bindings" | "plugins">;
}): PinCompatibilityOutcome {
  const { controllerRuntime, installed, candidate, controllerModel } = options;

  const pinned = installed.find((entry) => entry.pluginId === candidate.pluginId);
  const older = pinned && olderVersion(candidate.pluginId, pinned.version, candidate.version);
  if (older !== undefined) return { ok: false, error: older };

  if (!satisfiesRange(controllerRuntime.hostApi, candidate.hostApi)) {
    return {
      ok: false,
      error: {
        code: "refused",
        reason: "incompatible_upgrade",
        names: [candidate.pluginId],
        message: `Plugin \`${candidate.pluginId}\` requires host API ${candidate.hostApi}, but this Controller provides ${controllerRuntime.hostApi}.`,
      },
    };
  }
  if (candidate.backend && !controllerRuntime.backendContracts.some((ver) => acceptsVersion(ver, candidate.backend!.backendContract))) {
    return {
      ok: false,
      error: {
        code: "refused",
        reason: "incompatible_upgrade",
        names: [candidate.pluginId],
        message: `Plugin \`${candidate.pluginId}\` requires backend contract ${candidate.backend.backendContract}, unsupported by this Controller.`,
      },
    };
  }

  // Check dependency graph with candidate replacing any existing pin for candidate.pluginId.
  const nextSet = [
    ...installed.filter((entry) => entry.pluginId !== candidate.pluginId),
    { pluginId: candidate.pluginId, version: candidate.version, dependencies: candidate.dependencies },
  ];
  const graph = validateDependencyGraph(nextSet);
  if (!graph.ok) {
    const first = graph.issues[0]!;
    const names = [...new Set(graph.issues.flatMap((issue) => issue.affected))];
    return {
      ok: false,
      error: {
        code: "refused",
        reason: "incompatible_upgrade",
        names,
        message: first.message,
      },
    };
  }

  // If the plugin is assigned to any target in controllerModel, check every assigned target.
  if (controllerModel) {
    const model = controllerModel as ControllerModel;
    const assignedTargets: { readonly targetKeyName: string; readonly runtime: Runtime | undefined; readonly isAgent: boolean }[] = [];
    for (const { target, agent } of targetsOf(model)) {
      if (!assignedPlugins(model, agent).has(candidate.pluginId)) continue;
      assignedTargets.push({
        targetKeyName: targetKey(target),
        runtime: agent === undefined ? model.controller.runtime : agent.runtime,
        isAgent: agent !== undefined,
      });
    }
    const unknown: string[] = [];
    const failing: string[] = [];
    for (const item of assignedTargets) {
      if (item.runtime === undefined) unknown.push(item.targetKeyName);
      else if (failedRequirement(candidate.release, item.runtime, item.isAgent) !== undefined) failing.push(item.targetKeyName);
    }
    if (unknown.length > 0) {
      return {
        ok: false,
        error: {
          code: "refused",
          reason: "runtime_unknown",
          names: unknown,
          message: "These assigned Agents have never reported a runtime, so the upgrade cannot be checked. The working pin is kept.",
        },
      };
    }
    if (failing.length > 0) {
      return {
        ok: false,
        error: {
          code: "refused",
          reason: "incompatible_upgrade",
          names: failing,
          message: "The new version would be incompatible with these assigned targets. The working pin is kept.",
        },
      };
    }
  }

  return { ok: true };
}

/**
 * Checks whether removing `pluginId` is allowed. Refuses when any policy still references the
 * plugin (`plugin_in_policy`), other than the one the Controller manages for it, or when another installed plugin depends on it (`incompatible_upgrade`
 * naming the affected dependents), keeping the working set intact.
 */
export function checkPluginRemoval(options: {
  readonly pluginId: PluginId;
  readonly installed: readonly { readonly pluginId: PluginId; readonly version: PackageVersion; readonly dependencies: Readonly<Record<PluginId, VersionRange>> }[];
  readonly policies?: readonly { readonly name: string; readonly plugins: readonly PluginId[]; readonly managedFor?: PluginId }[];
}): PinCompatibilityOutcome {
  const { pluginId, installed, policies = [] } = options;
  if (!installed.some((entry) => entry.pluginId === pluginId)) {
    return {
      ok: false,
      error: {
        code: "refused",
        reason: "unknown_plugin",
        names: [pluginId],
        message: `Plugin \`${pluginId}\` is not installed.`,
      },
    };
  }
  const referencingPolicies = policies.filter((policy) => policy.plugins.includes(pluginId) && policy.managedFor !== pluginId).map((policy) => policy.name);
  if (referencingPolicies.length > 0) {
    return {
      ok: false,
      error: {
        code: "refused",
        reason: "plugin_in_policy",
        names: referencingPolicies,
        message: `Remove plugin \`${pluginId}\` from these policies first: ${referencingPolicies.join(", ")}.`,
      },
    };
  }
  const dependents = installed
    .filter((entry) => entry.pluginId !== pluginId && Object.hasOwn(entry.dependencies, pluginId))
    .map((entry) => entry.pluginId)
    .sort();
  if (dependents.length > 0) {
    return {
      ok: false,
      error: {
        code: "refused",
        reason: "incompatible_upgrade",
        names: dependents,
        message: `Cannot remove plugin \`${pluginId}\`; required by installed plugins: ${dependents.join(", ")}.`,
      },
    };
  }
  return { ok: true };
}

/**
 * Validates the entire installed package set at startup BEFORE any plugin activates.
 * Installation alone activates nothing (`activatedTargets` is always empty).
 */
export function validateInstalledSet(options: {
  readonly installed: readonly InstalledPackageState[];
  readonly controllerRuntime: Runtime;
  readonly verifyPackageRef?: (ref: PackageRef) => "ok" | "missing_tarball" | "integrity_mismatch";
}): StartupValidationResult {
  const { installed, controllerRuntime, verifyPackageRef } = options;
  const issues: StartupIssue[] = [];
  const validPlugins = new Set<PluginId>(installed.map((entry) => entry.pluginId));

  for (const entry of installed) {
    const markInvalid = (issue: StartupIssue): void => {
      issues.push(issue);
      validPlugins.delete(entry.pluginId);
    };

    if (entry.trust.revokedAt !== null) {
      markInvalid({ pluginId: entry.pluginId, code: "trust_revoked", message: `Owner trust for \`${entry.pluginId}@${entry.version}\` was revoked.` });
    } else if (
      entry.trust.pluginId !== entry.pluginId ||
      entry.trust.version !== entry.version ||
      entry.trust.integrity !== entry.integrity ||
      entry.trust.runtime !== (entry.manifest.backend?.runtime ?? null)
    ) {
      markInvalid({ pluginId: entry.pluginId, code: "untrusted_release", message: `Trust record for \`${entry.pluginId}@${entry.version}\` does not match the pinned package.` });
    }

    if (!satisfiesRange(controllerRuntime.hostApi, entry.manifest.hostApi)) {
      markInvalid({
        pluginId: entry.pluginId,
        code: "incompatible_host_api",
        message: `Plugin \`${entry.pluginId}\` requires host API ${entry.manifest.hostApi}, incompatible with ${controllerRuntime.hostApi}.`,
      });
    }

    if (entry.manifest.backend && !controllerRuntime.backendContracts.some((v) => acceptsVersion(v, entry.manifest.backend!.backendContract))) {
      markInvalid({
        pluginId: entry.pluginId,
        code: "incompatible_backend_contract",
        message: `Plugin \`${entry.pluginId}\` requires backend contract ${entry.manifest.backend.backendContract}.`,
      });
    }

    if (verifyPackageRef) {
      for (const ref of entry.packages) {
        const status = verifyPackageRef(ref);
        if (status !== "ok") {
          markInvalid({
            pluginId: entry.pluginId,
            code: status,
            message: status === "missing_tarball" ? `Retained tarball for \`${ref.name}@${ref.version}\` is missing.` : `SHA-512 integrity check failed for \`${ref.name}@${ref.version}\`.`,
            related: [`${ref.name}@${ref.version}`],
          });
        }
      }
    }
  }

  const graph = validateDependencyGraph(installed);
  for (const issue of graph.issues) {
    issues.push({
      pluginId: issue.pluginId,
      code: issue.code,
      message: issue.message,
      related: issue.affected,
    });
    for (const id of issue.affected) validPlugins.delete(id);
  }

  return {
    ok: issues.length === 0,
    validatedPlugins: [...validPlugins].sort(),
    activatedTargets: [],
    issues,
  };
}

const isStateKey = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;
const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

// Resolve access even for malformed input. An undeclared operation is refused before checking its arguments.
function hostOperationAccess(operation: HostOperationName, input: unknown): AccessName {
  if (operation === "shared.list") return "shared.read";
  if (operation === "shared.delete") return "shared.write";
  if (isRecord(input)) {
    if (operation === "connection.call" && typeof input.connection === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(input.connection)) return `connection.call:${input.connection}`;
    if (operation === "plugin.invoke" && typeof input.operation === "string") {
      const target = parseOperationName(input.operation);
      if (target) return `plugin.invoke:${target.pluginId}`;
    }
  }
  return operation;
}

export function declaresHostOperation(operation: string, input: unknown, uses: readonly AccessName[]): boolean {
  if (!HOST_OP_SET.has(operation)) return false;
  const required = hostOperationAccess(operation as HostOperationName, input);
  // A missing or malformed target can only reach input validation. A valid one must match the declaration.
  if (required === "connection.call" || required === "plugin.invoke") {
    return uses.some((name) => name === required || name.startsWith(`${required}:`));
  }
  return hasHostOperationAccess(required, uses);
}

/**
 * Validates the input object of one Kiroshi host operation, as the backend contract version that the
 * plugin declares defines it, and returns the required access name.
 */
export function validateHostOperationRequest(
  operation: string,
  input: unknown,
  backendContract: ApiVersion,
): { readonly ok: true; readonly operation: HostOperationName; readonly requiredAccess: AccessName } | { readonly ok: false; readonly message: string } {
  if (!HOST_OP_SET.has(operation)) {
    return { ok: false, message: `Unknown host operation \`${operation}\`.` };
  }
  if (!isRecord(input)) {
    return { ok: false, message: `Host operation \`${operation}\` input must be a JSON object.` };
  }
  const op = operation as HostOperationName;
  const requiredAccess = hostOperationAccess(op, input);
  if ((op === "state.read" || op === "state.write") && acceptsVersion(backendContract, OWNED_CONTRACT_VERSION)) {
    if (isApiValue(op === "state.read" ? "StateRead" : "StateWrite", input, "1.6")) return { ok: true, operation: op, requiredAccess };
    return { ok: false, message: `\`${op}\` requires an \`owner\` (\`thread\`, \`team\` or \`person\`), a string \`key\` (1..128 chars)${op === "state.write" ? ", a `value` and at most an `expectedRevision`" : ""}, and nothing else.` };
  }
  switch (op) {
    case "account.read":
    case "setup.changed": {
      if (!acceptsVersion(backendContract, "1.6") || Object.keys(input).length > 0) return { ok: false, message: `\`${op}\` takes an empty object and needs backend contract 1.6.` };
      return { ok: true, operation: op, requiredAccess: op };
    }
    case "config.read": {
      if (Object.keys(input).length > 0) return { ok: false, message: "`config.read` takes an empty object." };
      return { ok: true, operation: op, requiredAccess };
    }
    case "state.read": {
      if (typeof input.key !== "string" || input.key.length === 0 || input.key.length > 128) {
        return { ok: false, message: "`state.read` requires a non-empty string `key` (1..128 chars)." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
    case "state.write": {
      if (typeof input.key !== "string" || input.key.length === 0 || input.key.length > 128 || !Object.hasOwn(input, "value")) {
        return { ok: false, message: "`state.write` requires a non-empty string `key` and a `value`." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
    case "shared.list": {
      if (input.prefix !== undefined && (typeof input.prefix !== "string" || input.prefix.length > 128)) {
        return { ok: false, message: "`shared.list` takes a string `prefix` of at most 128 chars." };
      }
      if (input.after !== undefined && !isStateKey(input.after)) {
        return { ok: false, message: "`shared.list` takes the `next` of an earlier page as `after`." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
    case "shared.read": {
      if (!isStateKey(input.key)) return { ok: false, message: "`shared.read` requires a non-empty string `key` (1..128 chars)." };
      return { ok: true, operation: op, requiredAccess };
    }
    case "shared.write": {
      if (!isStateKey(input.key) || !Object.hasOwn(input, "value")) {
        return { ok: false, message: "`shared.write` requires a non-empty string `key` (1..128 chars) and a `value`." };
      }
      if (input.expectedRevision !== null && !isRevision(input.expectedRevision)) {
        return { ok: false, message: "`shared.write` requires `expectedRevision`: the revision last read, or null for a new key." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
    case "shared.delete": {
      if (!isStateKey(input.key) || !isRevision(input.expectedRevision)) {
        return { ok: false, message: "`shared.delete` requires a non-empty string `key` (1..128 chars) and the `expectedRevision` last read." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
    case "thread.read": {
      if (acceptsVersion(backendContract, OWNED_CONTRACT_VERSION) && !isApiValue("ThreadRead", input, "1.6")) {
        return { ok: false, message: "`thread.read` takes `thread` as `only`, or no `only`." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
    case "thread.command": {
      if (typeof input.command !== "string" || input.command.length === 0 || input.command.length > 128) {
        return { ok: false, message: "`thread.command` requires a non-empty string `command`." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
    case "connection.call": {
      if (requiredAccess === "connection.call") {
        return { ok: false, message: "`connection.call` requires a valid `connection` identifier." };
      }
      if (typeof input.action !== "string" || input.action.length === 0 || input.action.length > 128) {
        return { ok: false, message: "`connection.call` requires a non-empty string `action`." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
    case "plugin.invoke": {
      if (requiredAccess === "plugin.invoke") {
        return { ok: false, message: "`plugin.invoke` requires a qualified `operation` name." };
      }
      return { ok: true, operation: op, requiredAccess };
    }
  }
}

/** A manifest can declare one named target (connection.call:issues) or the whole operation (connection.call). */
export function hasHostOperationAccess(requiredAccess: AccessName, accessList: readonly AccessName[]): boolean {
  if (accessList.includes(requiredAccess)) return true;
  const colon = requiredAccess.indexOf(":");
  if (colon !== -1) {
    const base = requiredAccess.slice(0, colon);
    if (accessList.includes(base)) return true;
  }
  return false;
}

/** Projects installed package states into `service-contract`'s `InstalledPlugin[]` model for `decideCall` and `computeAssignment`. */
export function toInstalledPluginsModel(
  entries: readonly { readonly pluginId: PluginId; readonly version: PackageVersion; readonly releases: readonly PluginRelease[] }[],
): readonly InstalledPlugin[] {
  return entries.map((entry) => ({
    pluginId: entry.pluginId,
    version: entry.version,
    releases: [...entry.releases],
  }));
}
