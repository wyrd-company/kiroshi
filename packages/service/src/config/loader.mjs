// Layered runtime configuration loader, strict per-layer validator, server-bound Vault
// inheritance merger, effective validator, and redacted `config show` formatter.
//
// Precedence (lowest to highest):
//   1. Built-in defaults
//   2. System configuration file (/etc/kiroshi/config.yml)
//   3. User configuration file ($XDG_CONFIG_HOME/kiroshi/config.yml or ~/.config/kiroshi/config.yml)
//   4. Environment variables (KIROSHI_* + documented BAO_*/VAULT_* aliases)
//   5. CLI flags
//
// Explicit `--config` / `-c` or `KIROSHI_CONFIG` replaces layers 2 and 3 and fails immediately
// if missing or unreadable. Neither validation nor `config show` ever reads secret files,
// executes credential helpers, or contacts OpenBao/Vault.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { LineCounter, parseDocument, stringify as stringifyYaml } from "yaml";

import { parsePairingOrigin } from "../extensions/pairing-policy.mjs";
import { desktopOrigin, isLoopbackHost } from "../origin.mjs";
import {
  deriveConfigRegistry,
  expandAndResolvePath,
  loadConfigurationSchema,
  normalizeVaultServer,
  parseDurationMs,
  REDACTED,
  resolveCommandExecutable,
} from "./schema.mjs";

/** The settings of the Codex adapter, which 0.7.0 removed. An installation updated from 0.6 can still have them, and starts without them. */
const RETIRED_SECTION = "mcp-adapter";
export const RETIRED_FLAGS = ["controller", "adapter-id", "keychain", "ttl", "wait-approval"].map((name) => `${RETIRED_SECTION}-${name}`);

export const DEFAULT_SYSTEM_CONFIG_PATH = "/etc/kiroshi/config.yml";
const CALLBACK_PATH = "/oauth/callback";
const MIN_SESSION_TTL_MS = 1_000;
const MAX_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const HOST_PORT_RE = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/u;
const isLoopbackLiteral = (hostname) => hostname === "[::1]" || /^127(\.\d{1,3}){3}$/u.test(hostname);

/** Redacts embedded URL userinfo (`user:pass@`) so credentials never appear in show output or error messages. */
export function redactUrlCredentials(rawUrl) {
  if (typeof rawUrl !== "string") return rawUrl;
  const parsed = URL.parse(rawUrl);
  if (parsed && (parsed.username || parsed.password)) {
    return `${parsed.protocol}//${REDACTED}@${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  return rawUrl.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]+@/u, `$1${REDACTED}@`);
}

export class ConfigValidationError extends Error {
  constructor(issues) {
    const list = Array.isArray(issues) ? issues : [issues];
    const formatted = list
      .map((issue) => {
        const where = issue.path ? `${issue.path}` : "<root>";
        const from = issue.source ? ` [${issue.source}]` : "";
        return `${where}${from}: ${issue.message}`;
      })
      .join("\n");
    super(formatted);
    this.name = "ConfigValidationError";
    this.issues = list;
  }
}

const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

function resolveDefaultUserConfigPath(env, homeDir) {
  const xdg = env.XDG_CONFIG_HOME;
  if (typeof xdg === "string" && xdg.length > 0 && isAbsolute(xdg)) {
    return join(xdg, "kiroshi", "config.yml");
  }
  if (!homeDir) return null;
  return join(homeDir, ".config", "kiroshi", "config.yml");
}

/** The standalone Agent's state folder when none is configured, or null without a home folder. */
function resolveDefaultAgentState(env, homeDir) {
  const xdg = env.XDG_STATE_HOME;
  if (typeof xdg === "string" && xdg.length > 0 && isAbsolute(xdg)) return join(xdg, "kiroshi", "agent");
  return homeDir ? join(homeDir, ".local", "state", "kiroshi", "agent") : null;
}

function getNested(obj, segments) {
  let cursor = obj;
  for (const seg of segments) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, seg)) return undefined;
    cursor = cursor[seg];
  }
  return cursor;
}

function setNested(obj, segments, value) {
  let cursor = obj;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!isPlainObject(cursor[seg])) cursor[seg] = {};
    cursor = cursor[seg];
  }
  cursor[segments[segments.length - 1]] = value;
}

function validateVaultAuthObject(auth, path, sourceLabel, issues, { baseDir, homeDir, resolvePaths }) {
  if (!isPlainObject(auth)) {
    issues.push({ path, source: sourceLabel, message: "must be a mapping selecting an authentication mode." });
    return null;
  }
  const allowedKeys = new Set(["mode", "token", "token-file", "mount", "role", "role-id", "secret-id", "secret-id-file", "jwt-file"]);
  for (const key of Object.keys(auth)) {
    if (!allowedKeys.has(key)) {
      issues.push({ path: `${path}.${key}`, source: sourceLabel, message: `unknown Vault auth key ${JSON.stringify(key)}.` });
    }
  }
  const mode = auth.mode;
  if (typeof mode !== "string" || !["none", "token", "approle", "kubernetes", "cert"].includes(mode)) {
    issues.push({ path: `${path}.mode`, source: sourceLabel, message: 'must be one of "none", "token", "approle", "kubernetes", or "cert".' });
    return null;
  }

  const normalized = { mode };
  const checkNonEmptyString = (key) => {
    const val = auth[key];
    if (typeof val !== "string" || val.length === 0) {
      issues.push({ path: `${path}.${key}`, source: sourceLabel, message: "must be a non-empty string." });
      return null;
    }
    return val;
  };
  const rejectExtraneous = (permitted) => {
    for (const key of Object.keys(auth)) {
      if (allowedKeys.has(key) && !permitted.has(key)) {
        issues.push({ path: `${path}.${key}`, source: sourceLabel, message: `is not valid with auth.mode "${mode}".` });
      }
    }
  };
  const resolveFileField = (key) => {
    const raw = checkNonEmptyString(key);
    if (raw === null) return null;
    if (!resolvePaths) return raw;
    try {
      return expandAndResolvePath(raw, { baseDir, homeDir });
    } catch (error) {
      issues.push({ path: `${path}.${key}`, source: sourceLabel, message: error.message });
      return null;
    }
  };

  if (mode === "none") {
    rejectExtraneous(new Set(["mode"]));
  } else if (mode === "token") {
    rejectExtraneous(new Set(["mode", "token", "token-file"]));
    const hasToken = Object.hasOwn(auth, "token");
    const hasFile = Object.hasOwn(auth, "token-file");
    if (hasToken === hasFile) {
      issues.push({ path, source: sourceLabel, message: 'auth.mode "token" requires exactly one of "token" or "token-file".' });
    } else if (hasToken) {
      const val = checkNonEmptyString("token");
      if (val !== null) normalized.token = val;
    } else {
      const val = resolveFileField("token-file");
      if (val !== null) normalized["token-file"] = val;
    }
  } else if (mode === "approle") {
    rejectExtraneous(new Set(["mode", "mount", "role-id", "secret-id", "secret-id-file"]));
    if (Object.hasOwn(auth, "mount")) {
      const val = checkNonEmptyString("mount");
      if (val !== null) normalized.mount = val;
    }
    const roleId = checkNonEmptyString("role-id");
    if (roleId !== null) normalized["role-id"] = roleId;
    const hasSecret = Object.hasOwn(auth, "secret-id");
    const hasFile = Object.hasOwn(auth, "secret-id-file");
    if (hasSecret === hasFile) {
      issues.push({ path, source: sourceLabel, message: 'auth.mode "approle" requires exactly one of "secret-id" or "secret-id-file".' });
    } else if (hasSecret) {
      const val = checkNonEmptyString("secret-id");
      if (val !== null) normalized["secret-id"] = val;
    } else {
      const val = resolveFileField("secret-id-file");
      if (val !== null) normalized["secret-id-file"] = val;
    }
  } else if (mode === "kubernetes") {
    rejectExtraneous(new Set(["mode", "mount", "role", "jwt-file"]));
    if (Object.hasOwn(auth, "mount")) {
      const val = checkNonEmptyString("mount");
      if (val !== null) normalized.mount = val;
    }
    const role = checkNonEmptyString("role");
    if (role !== null) normalized.role = role;
    if (Object.hasOwn(auth, "jwt-file")) {
      const val = resolveFileField("jwt-file");
      if (val !== null) normalized["jwt-file"] = val;
    }
  } else if (mode === "cert") {
    rejectExtraneous(new Set(["mode", "mount", "role"]));
    if (Object.hasOwn(auth, "mount")) {
      const val = checkNonEmptyString("mount");
      if (val !== null) normalized.mount = val;
    }
    if (Object.hasOwn(auth, "role")) {
      const val = checkNonEmptyString("role");
      if (val !== null) normalized.role = val;
    }
  }

  return normalized;
}

function validateVaultBlock(raw, path, sourceLabel, issues, { isSecretBlock, baseDir, homeDir, resolvePaths }) {
  if (!isPlainObject(raw)) {
    issues.push({ path, source: sourceLabel, message: "must be a YAML mapping." });
    return null;
  }
  const allowedKeys = new Set([
    "address",
    "mount",
    "kv-version",
    "namespace",
    "timeout",
    "ca-cert",
    "client-cert",
    "client-key",
    "tls-server-name",
    "tls-skip-verify",
    "proxy",
    "auth",
    ...(isSecretBlock ? ["path", "key"] : ["write-path"]),
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      issues.push({ path: `${path}.${key}`, source: sourceLabel, message: `unknown Vault configuration key ${JSON.stringify(key)}.` });
    }
  }

  const out = {};
  const requireString = (key) => {
    const val = raw[key];
    if (typeof val !== "string" || val.length === 0) {
      issues.push({ path: `${path}.${key}`, source: sourceLabel, message: "must be a non-empty string." });
      return null;
    }
    return val;
  };
  const optionalPath = (key) => {
    if (!Object.hasOwn(raw, key)) return;
    const val = requireString(key);
    if (val === null) return;
    if (!resolvePaths) {
      out[key] = val;
      return;
    }
    try {
      out[key] = expandAndResolvePath(val, { baseDir, homeDir });
    } catch (error) {
      issues.push({ path: `${path}.${key}`, source: sourceLabel, message: error.message });
    }
  };

  if (Object.hasOwn(raw, "address")) {
    const val = requireString("address");
    if (val !== null) {
      try {
        const norm = normalizeVaultServer(val, { baseDir, homeDir });
        out.address = norm.kind === "unix" ? norm.canonical : val;
      } catch (error) {
        issues.push({ path: `${path}.address`, source: sourceLabel, message: error.message });
      }
    }
  }
  for (const key of ["mount", "write-path", "namespace", "tls-server-name", "proxy"]) {
    if (Object.hasOwn(raw, key)) {
      const val = requireString(key);
      if (val !== null) {
        if (key === "proxy") {
          const parsedProxy = URL.parse(val);
          if (!parsedProxy || (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:")) {
            issues.push({
              path: `${path}.proxy`,
              source: sourceLabel,
              message: "must be a valid http:// or https:// URL.",
            });
            continue;
          }
        }
        out[key] = val;
      }
    }
  }
  if (Object.hasOwn(raw, "kv-version")) {
    if (raw["kv-version"] !== 1 && raw["kv-version"] !== 2) {
      issues.push({ path: `${path}.kv-version`, source: sourceLabel, message: "must be integer 1 or 2." });
    } else {
      out["kv-version"] = raw["kv-version"];
    }
  }
  if (Object.hasOwn(raw, "timeout")) {
    if (parseDurationMs(raw.timeout) === null) {
      issues.push({ path: `${path}.timeout`, source: sourceLabel, message: `must be a positive duration with explicit unit (such as "10s"), not ${JSON.stringify(raw.timeout)}.` });
    } else {
      out.timeout = raw.timeout;
    }
  }
  if (Object.hasOwn(raw, "tls-skip-verify")) {
    if (typeof raw["tls-skip-verify"] !== "boolean") {
      issues.push({ path: `${path}.tls-skip-verify`, source: sourceLabel, message: "must be a boolean." });
    } else {
      out["tls-skip-verify"] = raw["tls-skip-verify"];
    }
  }
  optionalPath("ca-cert");
  optionalPath("client-cert");
  optionalPath("client-key");

  if (isSecretBlock) {
    if (!Object.hasOwn(raw, "path")) {
      issues.push({ path: `${path}.path`, source: sourceLabel, message: 'per-secret Vault source requires "path" (partial Vault overrides across layers are not allowed).' });
    } else {
      const val = requireString("path");
      if (val !== null) out.path = val;
    }
    if (!Object.hasOwn(raw, "key")) {
      issues.push({ path: `${path}.key`, source: sourceLabel, message: 'per-secret Vault source requires "key" (partial Vault overrides across layers are not allowed).' });
    } else {
      const val = requireString("key");
      if (val !== null) out.key = val;
    }
  }

  if (Object.hasOwn(raw, "auth")) {
    const auth = validateVaultAuthObject(raw.auth, `${path}.auth`, sourceLabel, issues, {
      baseDir,
      homeDir,
      resolvePaths,
    });
    if (auth) out.auth = auth;
  }

  return out;
}

function validateSecretSourceObject(raw, path, sourceLabel, issues, { baseDir, homeDir, resolvePaths, allowStdin = false }) {
  if (!isPlainObject(raw)) {
    issues.push({ path, source: sourceLabel, message: "secret source must be a mapping selecting one of file, vault, command, or value." });
    return null;
  }
  const allowedKeys = new Set(["file", "vault", "command", "timeout", "value", ...(allowStdin ? ["stdin"] : [])]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      issues.push({ path: `${path}.${key}`, source: sourceLabel, message: `unknown secret-source key ${JSON.stringify(key)}.` });
    }
  }
  const selectedKinds = ["file", "vault", "command", "value", ...(allowStdin ? ["stdin"] : [])].filter((k) => Object.hasOwn(raw, k));
  if (selectedKinds.length === 0) {
    issues.push({
      path,
      source: sourceLabel,
      message: Object.hasOwn(raw, "timeout")
        ? '"timeout" is valid only with "command" in the same layer; a partial secret source cannot patch a lower layer.'
        : "secret source must select exactly one of file, vault, command, or value.",
    });
    return null;
  }
  if (selectedKinds.length > 1) {
    issues.push({
      path,
      source: sourceLabel,
      message: `conflicting secret sources in one layer (${selectedKinds.join(", ")}); specify exactly one.`,
    });
    return null;
  }

  const kind = selectedKinds[0];
  if (Object.hasOwn(raw, "timeout") && kind !== "command") {
    issues.push({ path: `${path}.timeout`, source: sourceLabel, message: '"timeout" is valid only when "command" is selected.' });
  }

  if (kind === "file") {
    if (typeof raw.file !== "string" || raw.file.length === 0) {
      issues.push({ path: `${path}.file`, source: sourceLabel, message: "must be a non-empty file path string." });
      return null;
    }
    try {
      const resolvedFile = resolvePaths ? expandAndResolvePath(raw.file, { baseDir, homeDir }) : raw.file;
      return { kind: "file", file: resolvedFile };
    } catch (error) {
      issues.push({ path: `${path}.file`, source: sourceLabel, message: error.message });
      return null;
    }
  }
  if (kind === "value") {
    if (typeof raw.value !== "string" || raw.value.length === 0) {
      issues.push({ path: `${path}.value`, source: sourceLabel, message: "must be a non-empty string." });
      return null;
    }
    return { kind: "value", value: raw.value };
  }
  if (kind === "stdin") {
    if (raw.stdin !== true) {
      issues.push({ path: `${path}.stdin`, source: sourceLabel, message: "must be true." });
      return null;
    }
    return { kind: "stdin" };
  }
  if (kind === "command") {
    if (!Array.isArray(raw.command) || raw.command.length === 0 || !raw.command.every((arg) => typeof arg === "string") || raw.command[0].length === 0) {
      issues.push({
        path: `${path}.command`,
        source: sourceLabel,
        message: 'must be a non-empty array of strings starting with the executable (for example ["my-helper", "get-token"]).',
      });
      return null;
    }
    let timeout = "10s";
    let timeoutMs = 10_000;
    if (Object.hasOwn(raw, "timeout")) {
      const parsedMs = parseDurationMs(raw.timeout);
      if (parsedMs === null) {
        issues.push({ path: `${path}.timeout`, source: sourceLabel, message: `must be a positive duration with explicit unit (such as "10s"), not ${JSON.stringify(raw.timeout)}.` });
        return null;
      }
      timeout = raw.timeout;
      timeoutMs = parsedMs;
    }
    try {
      const exec = resolvePaths ? resolveCommandExecutable(raw.command[0], { baseDir, homeDir }) : raw.command[0];
      return {
        kind: "command",
        command: [exec, ...raw.command.slice(1)],
        timeout,
        timeoutMs,
        cwd: baseDir,
      };
    } catch (error) {
      issues.push({ path: `${path}.command`, source: sourceLabel, message: error.message });
      return null;
    }
  }
  if (kind === "vault") {
    const vault = validateVaultBlock(raw.vault, `${path}.vault`, sourceLabel, issues, {
      isSecretBlock: true,
      baseDir,
      homeDir,
      resolvePaths,
    });
    return vault ? { kind: "vault", vault } : null;
  }
  return null;
}

/**
 * Validates and normalizes one configuration layer object (YAML file, env layer, or CLI layer)
 * strictly against `configuration.schema.v1.json`.
 */
export function validateLayerObject(
  raw,
  { sourceLabel, baseDir = process.cwd(), homeDir = homedir(), resolvePaths = true, allowStdin = false, schema = loadConfigurationSchema() } = {},
) {
  const issues = [];
  let hasRetired = false;
  if (raw === null || raw === undefined) return { data: {}, issues };
  if (!isPlainObject(raw)) {
    issues.push({ path: "", source: sourceLabel, message: "configuration root must be a YAML mapping." });
    return { data: {}, issues };
  }

  const out = {};
  const topProps = schema.properties ?? {};

  function validateSection(rawObj, schemaProps, prefix, targetObj) {
    for (const [key, value] of Object.entries(rawObj)) {
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      if (fieldPath === RETIRED_SECTION) {
        hasRetired = true;
        continue;
      }
      if (!Object.hasOwn(schemaProps, key)) {
        issues.push({ path: fieldPath, source: sourceLabel, message: `unknown configuration key ${JSON.stringify(key)}.` });
        continue;
      }
      const propSchema = schemaProps[key];
      if (propSchema["x-secret-source"]) {
        const secret = validateSecretSourceObject(value, fieldPath, sourceLabel, issues, {
          baseDir,
          homeDir,
          resolvePaths,
          allowStdin,
        });
        if (secret) targetObj[key] = secret;
        continue;
      }
      if (fieldPath === "vault") {
        const vault = validateVaultBlock(value, "vault", sourceLabel, issues, {
          isSecretBlock: false,
          baseDir,
          homeDir,
          resolvePaths,
        });
        if (vault) targetObj[key] = vault;
        continue;
      }
      if (propSchema.type === "object" && propSchema.properties) {
        if (!isPlainObject(value)) {
          issues.push({ path: fieldPath, source: sourceLabel, message: "must be a YAML mapping." });
          continue;
        }
        const subTarget = {};
        validateSection(value, propSchema.properties, fieldPath, subTarget);
        targetObj[key] = subTarget;
        continue;
      }
      if (propSchema.$ref === "#/$defs/positiveDuration") {
        const ms = parseDurationMs(value);
        if (ms === null) {
          issues.push({ path: fieldPath, source: sourceLabel, message: `must be a positive duration with explicit unit (such as "12h" or "30s"), not ${JSON.stringify(value)}.` });
          continue;
        }
        if (fieldPath === "session-ttl" && (ms < MIN_SESSION_TTL_MS || ms > MAX_SESSION_TTL_MS || ms % 1_000 !== 0)) {
          issues.push({
            path: fieldPath,
            source: sourceLabel,
            message: `must be a whole-second duration between 1s and 30d (such as "12h" or "3600s"), not ${JSON.stringify(value)}.`,
          });
          continue;
        }
        targetObj[key] = value;
        continue;
      }
      if (propSchema.type === "array") {
        if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.length > 0)) {
          issues.push({ path: fieldPath, source: sourceLabel, message: "must be an array of non-empty strings." });
          continue;
        }
        if (fieldPath === "pairing-origins") {
          let bad = false;
          for (const entry of value) {
            try {
              parsePairingOrigin(entry, null);
            } catch (error) {
              issues.push({ path: fieldPath, source: sourceLabel, message: error.message });
              bad = true;
            }
          }
          if (bad) continue;
        }
        targetObj[key] = [...value];
        continue;
      }
      if (propSchema.type === "boolean") {
        if (typeof value !== "boolean") {
          issues.push({ path: fieldPath, source: sourceLabel, message: `must be a boolean, not ${JSON.stringify(value)}.` });
          continue;
        }
        targetObj[key] = value;
        continue;
      }
      if (propSchema.type === "integer") {
        if (typeof value !== "number" || !Number.isInteger(value) || (propSchema.minimum !== undefined && value < propSchema.minimum)) {
          issues.push({
            path: fieldPath,
            source: sourceLabel,
            message: `must be an integer${propSchema.minimum !== undefined ? ` >= ${propSchema.minimum}` : ""}, not ${JSON.stringify(value)}.`,
          });
          continue;
        }
        targetObj[key] = value;
        continue;
      }
      if (propSchema.enum) {
        if (!propSchema.enum.includes(value)) {
          issues.push({ path: fieldPath, source: sourceLabel, message: `must be one of ${propSchema.enum.map((v) => JSON.stringify(v)).join(", ")}, not ${JSON.stringify(value)}.` });
          continue;
        }
        targetObj[key] = value;
        continue;
      }
      if (propSchema.type === "string") {
        if (typeof value !== "string" || (propSchema.minLength && value.length < propSchema.minLength)) {
          issues.push({ path: fieldPath, source: sourceLabel, message: "must be a non-empty string." });
          continue;
        }
        if (fieldPath === "origin") {
          try {
            desktopOrigin(value);
          } catch (error) {
            issues.push({ path: fieldPath, source: sourceLabel, message: error.message });
            continue;
          }
        } else if (fieldPath === "listen" || fieldPath === "staging.control") {
          const match = HOST_PORT_RE.exec(value);
          const port = Number(match?.[2]);
          if (!match || port > 65535) {
            issues.push({ path: fieldPath, source: sourceLabel, message: `must be host:port, such as 127.0.0.1:3780, not ${JSON.stringify(value)}.` });
            continue;
          }
          if (fieldPath === "staging.control" && !isLoopbackHost(match[1].replace(/^\[|\]$/gu, ""))) {
            issues.push({ path: fieldPath, source: sourceLabel, message: "must listen on a loopback address." });
            continue;
          }
        } else if (fieldPath === "oidc.issuer") {
          const parsedIssuer = URL.parse(value);
          if (!parsedIssuer || !(parsedIssuer.protocol === "https:" || (parsedIssuer.protocol === "http:" && isLoopbackHost(parsedIssuer.hostname)))) {
            issues.push({
              path: fieldPath,
              source: sourceLabel,
              message: "must be an https URL, or http only on a loopback host.",
            });
            continue;
          }
        } else if (fieldPath === "oidc.redirect-uri") {
          const parsedRedirect = URL.parse(value);
          if (!parsedRedirect || parsedRedirect.pathname !== CALLBACK_PATH || parsedRedirect.search || parsedRedirect.hash || parsedRedirect.username || parsedRedirect.password) {
            issues.push({
              path: fieldPath,
              source: sourceLabel,
              message: `must be an http:// or https:// URL without credentials whose path is ${CALLBACK_PATH}.`,
            });
            continue;
          }
          if (parsedRedirect.protocol !== "http:" && parsedRedirect.protocol !== "https:") {
            issues.push({ path: fieldPath, source: sourceLabel, message: `must be http or https, not ${parsedRedirect.protocol}.` });
            continue;
          }
          if (parsedRedirect.protocol === "http:" && !isLoopbackLiteral(parsedRedirect.hostname)) {
            issues.push({
              path: fieldPath,
              source: sourceLabel,
              message: `The sign-in callback ${parsedRedirect.href} would carry the authorization code over plain HTTP beyond loopback. Serve HTTPS, or forward a loopback port to this service and pass --oidc-redirect-uri http://127.0.0.1:<port>${CALLBACK_PATH}.`,
            });
            continue;
          }
        } else if (fieldPath === "agent.controller") {
          let ctrlOrigin;
          try {
            ctrlOrigin = desktopOrigin(value);
          } catch (error) {
            issues.push({ path: fieldPath, source: sourceLabel, message: error.message });
            continue;
          }
          if (ctrlOrigin.protocol !== "https:" && !isLoopbackHost(ctrlOrigin.hostname)) {
            issues.push({
              path: fieldPath,
              source: sourceLabel,
              message: `${ctrlOrigin.origin} would carry Agent authentication and pairings over plain HTTP beyond loopback. Use an https Controller origin, or http only on loopback.`,
            });
            continue;
          }
        } else if (fieldPath === "agent.server") {
          const parsedUrl = URL.parse(value);
          if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || parsedUrl.username || parsedUrl.password || parsedUrl.port === "0") {
            issues.push({
              path: fieldPath,
              source: sourceLabel,
              message: "must be a valid http:// or https:// URL without credentials.",
            });
            continue;
          }
        }
        if (propSchema["x-path"] && resolvePaths) {
          try {
            targetObj[key] = expandAndResolvePath(value, { baseDir, homeDir });
          } catch (error) {
            issues.push({ path: fieldPath, source: sourceLabel, message: error.message });
          }
        } else {
          targetObj[key] = value;
        }
      }
    }
  }

  validateSection(raw, topProps, "", out);
  return { data: out, issues, hasRetired };
}

/** Parses and strictly validates a YAML configuration file from disk. */
export function parseYamlConfigFile(filePath, { sourceLabel = `file (${filePath})`, homeDir = homedir(), resolvePaths = true } = {}) {
  let rawText;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      return {
        data: {},
        issues: [{ path: "", source: sourceLabel, message: `configuration path ${filePath} is not a regular file.` }],
      };
    }
    rawText = readFileSync(filePath, "utf8");
  } catch (error) {
    return {
      data: {},
      issues: [{ path: "", source: sourceLabel, message: `cannot read configuration file ${filePath}: ${error.code ?? error.message}` }],
    };
  }

  const lineCounter = new LineCounter();
  const doc = parseDocument(rawText, { uniqueKeys: true, prettyErrors: false, lineCounter });
  if (doc.errors.length > 0) {
    return {
      data: {},
      issues: doc.errors.map((err) => {
        const offset = Array.isArray(err.pos) && typeof err.pos[0] === "number" ? err.pos[0] : 0;
        const loc = lineCounter.linePos(offset);
        const code = err.code ?? "YAML_ERROR";
        return {
          path: "",
          source: sourceLabel,
          message: `Invalid YAML syntax (${code} at line ${loc.line}, col ${loc.col}).`,
        };
      }),
    };
  }

  const parsed = doc.toJS();
  return validateLayerObject(parsed, {
    sourceLabel,
    baseDir: dirname(filePath),
    homeDir,
    resolvePaths,
  });
}

function parseScalarFromString(rawText, field, sourceLabel, issues) {
  if (field.kind === "boolean") {
    if (rawText === "true" || rawText === "1") return true;
    if (rawText === "false" || rawText === "0") return false;
    issues.push({ path: field.path, source: sourceLabel, message: `must be "true", "false", "1", or "0", not ${JSON.stringify(rawText)}.` });
    return undefined;
  }
  if (field.kind === "integer") {
    if (!/^-?\d+$/u.test(rawText)) {
      issues.push({ path: field.path, source: sourceLabel, message: `must be an integer, not ${JSON.stringify(rawText)}.` });
      return undefined;
    }
    return Number(rawText);
  }
  if (field.kind === "string-array") {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      issues.push({ path: field.path, source: sourceLabel, message: `must be a valid JSON array of strings, not ${JSON.stringify(rawText)}.` });
      return undefined;
    }
    if (!Array.isArray(parsed)) {
      issues.push({ path: field.path, source: sourceLabel, message: `must be a JSON array, not ${JSON.stringify(rawText)}.` });
      return undefined;
    }
    return parsed;
  }
  if (field.kind === "enum" && field.enumValues && typeof field.enumValues[0] === "number") {
    if (!/^\d+$/u.test(rawText)) {
      issues.push({ path: field.path, source: sourceLabel, message: `must be one of ${field.enumValues.join(", ")}, not ${JSON.stringify(rawText)}.` });
      return undefined;
    }
    return Number(rawText);
  }
  return rawText;
}

function buildEnvLayer(env, { registry, cwd, homeDir }) {
  const rawObj = {};
  const fieldSources = new Map();
  const issues = [];

  // Process all derived KIROSHI_* variables first.
  for (const field of registry.fields) {
    if (!Object.hasOwn(env, field.envVar) || env[field.envVar] === undefined) continue;
    const rawText = env[field.envVar];
    const sourceLabel = `env (${field.envVar})`;
    const parsed = parseScalarFromString(rawText, field, sourceLabel, issues);
    if (parsed !== undefined) {
      setNested(rawObj, field.segments, parsed);
      fieldSources.set(field.path, sourceLabel);
    }
  }

  // Handle documented cross-tool aliases (`BAO_ADDR`/`VAULT_ADDR`, `BAO_TOKEN`/`VAULT_TOKEN`).
  // Derived KIROSHI_* variables win over aliases; BAO_* wins over VAULT_*.
  if (!fieldSources.has("vault.address")) {
    for (const alias of ["BAO_ADDR", "VAULT_ADDR"]) {
      const val = env[alias];
      if (typeof val === "string" && val.length > 0) {
        setNested(rawObj, ["vault", "address"], val);
        fieldSources.set("vault.address", `env (${alias})`);
        break;
      }
    }
  }

  // For top-level `vault.auth`, if no derived KIROSHI_VAULT_AUTH_* was set (or mode is explicitly
  // "token" with no derived token/token-file), honor BAO_TOKEN > VAULT_TOKEN.
  const hasDerivedVaultAuth = [...fieldSources.keys()].some((k) => k.startsWith("vault.auth."));
  const derivedVaultAuthMode = getNested(rawObj, ["vault", "auth", "mode"]);
  if (
    !hasDerivedVaultAuth ||
    (derivedVaultAuthMode === "token" && !fieldSources.has("vault.auth.token") && !fieldSources.has("vault.auth.token-file"))
  ) {
    for (const alias of ["BAO_TOKEN", "VAULT_TOKEN"]) {
      const val = env[alias];
      if (typeof val === "string" && val.length > 0) {
        setNested(rawObj, ["vault", "auth", "mode"], "token");
        setNested(rawObj, ["vault", "auth", "token"], val);
        fieldSources.set("vault.auth", `env (${alias})`);
        fieldSources.set("vault.auth.mode", `env (${alias})`);
        fieldSources.set("vault.auth.token", `env (${alias})`);
        break;
      }
    }
  }

  // If any vault.auth block set only token / token-file without explicit mode, default mode to "token".
  for (const authRoot of registry.vaultAuthRoots) {
    const segments = authRoot.split(".");
    const authObj = getNested(rawObj, segments);
    if (isPlainObject(authObj) && !Object.hasOwn(authObj, "mode")) {
      const keys = Object.keys(authObj);
      if (keys.length === 1 && (keys[0] === "token" || keys[0] === "token-file")) {
        authObj.mode = "token";
      }
    }
  }

  const validated = validateLayerObject(rawObj, {
    sourceLabel: "env",
    baseDir: cwd,
    homeDir,
    resolvePaths: true,
    schema: registry.schema,
  });
  // Attach specific env variable names to per-field validation issues when known.
  for (const issue of validated.issues) {
    const specific = fieldSources.get(issue.path);
    issues.push(specific ? { ...issue, source: specific } : issue);
  }
  return { data: validated.data, fieldSources, issues };
}

function buildCliLayer(cliOptions, { registry, cwd, homeDir }) {
  const rawObj = {};
  const fieldSources = new Map();
  const issues = [];
  if (!cliOptions || typeof cliOptions !== "object") {
    return { data: {}, fieldSources, issues };
  }

  for (const field of registry.fields) {
    if (field.cliFlag) {
      const name = field.cliFlag.slice(2);
      const negName = field.negatedCliFlag ? field.negatedCliFlag.slice(2) : null;
      const hasPos = Object.hasOwn(cliOptions, name) && cliOptions[name] !== undefined;
      const hasNeg = negName !== null && Object.hasOwn(cliOptions, negName) && cliOptions[negName] !== undefined;

      if (hasPos && hasNeg) {
        issues.push({
          path: field.path,
          source: `cli (${field.cliFlag} / ${field.negatedCliFlag})`,
          message: `cannot pass both ${field.cliFlag} and ${field.negatedCliFlag}.`,
        });
        continue;
      }
      if (hasNeg) {
        setNested(rawObj, field.segments, false);
        fieldSources.set(field.path, `cli (${field.negatedCliFlag})`);
        continue;
      }
      if (hasPos) {
        const rawVal = cliOptions[name];
        const sourceLabel = `cli (${field.cliFlag})`;
        if (field.kind === "boolean") {
          setNested(rawObj, field.segments, Boolean(rawVal));
          fieldSources.set(field.path, sourceLabel);
        } else {
          const parsed = typeof rawVal === "string" ? parseScalarFromString(rawVal, field, sourceLabel, issues) : rawVal;
          if (parsed !== undefined) {
            setNested(rawObj, field.segments, parsed);
            fieldSources.set(field.path, sourceLabel);
          }
        }
      }
    }
  }

  // Support CLI one-shot `--<secret>-stdin` flags.
  const usedStdinFlags = [];
  for (const entry of registry.stdinFlags) {
    const name = entry.cliFlag.slice(2);
    if (cliOptions[name]) {
      usedStdinFlags.push(entry);
      const segments = [...entry.secretPath.split("."), "stdin"];
      setNested(rawObj, segments, true);
      fieldSources.set(entry.secretPath, `cli (${entry.cliFlag})`);
    }
  }
  if (usedStdinFlags.length > 1) {
    issues.push({
      path: usedStdinFlags.map((e) => e.secretPath).join(", "),
      source: `cli (${usedStdinFlags.map((e) => e.cliFlag).join(", ")})`,
      message: "cannot read more than one secret from standard input in the same invocation.",
    });
  }

  // If a CLI vault.auth block set only token-file without explicit mode, default mode to "token".
  for (const authRoot of registry.vaultAuthRoots) {
    const segments = authRoot.split(".");
    const authObj = getNested(rawObj, segments);
    if (isPlainObject(authObj) && !Object.hasOwn(authObj, "mode")) {
      const keys = Object.keys(authObj);
      if (keys.length === 1 && keys[0] === "token-file") {
        authObj.mode = "token";
      }
    }
  }

  const validated = validateLayerObject(rawObj, {
    sourceLabel: "cli",
    baseDir: cwd,
    homeDir,
    resolvePaths: true,
    allowStdin: true,
    schema: registry.schema,
  });
  for (const issue of validated.issues) {
    const specific = fieldSources.get(issue.path);
    issues.push(specific ? { ...issue, source: specific } : issue);
  }
  return { data: validated.data, fieldSources, issues };
}

function buildDefaults(schema) {
  return {
    role: schema.properties.role.default,
    origin: schema.properties.origin.default,
    owners: [...schema.properties.owners.default],
    "pairing-origins": [...schema.properties["pairing-origins"].default],
    "session-ttl": schema.properties["session-ttl"].default,
    vault: {
      mount: schema.$defs.vaultDefaults.properties.mount.default,
      "kv-version": schema.$defs.vaultDefaults.properties["kv-version"].default,
      "write-path": schema.$defs.vaultDefaults.properties["write-path"].default,
      timeout: schema.$defs.vaultDefaults.properties.timeout.default,
      "tls-skip-verify": schema.$defs.vaultDefaults.properties["tls-skip-verify"].default,
    },
    supervisor: {
      "ready-timeout": schema.properties.supervisor.properties["ready-timeout"].default,
      "stop-timeout": schema.properties.supervisor.properties["stop-timeout"].default,
      "backoff-base": schema.properties.supervisor.properties["backoff-base"].default,
      "backoff-max": schema.properties.supervisor.properties["backoff-max"].default,
      "max-restarts": schema.properties.supervisor.properties["max-restarts"].default,
      "restart-window": schema.properties.supervisor.properties["restart-window"].default,
    },
    staging: {
      "hold-listen": schema.properties.staging.properties["hold-listen"].default,
    },
  };
}

function seedDefaultProvenance(obj, provenance, prefix = "") {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value)) {
      seedDefaultProvenance(value, provenance, path);
    } else {
      provenance.set(path, "default");
    }
  }
}

/**
 * Loads, validates per layer, merges across the precedence ladder, binds Vault auth to servers,
 * and returns `{ config, provenance, files, explicitFields, vaultMeta }`.
 * Throws `ConfigValidationError` on any syntax, discovery, per-layer, or Vault-binding error.
 */
export function loadLayeredConfig({
  cliOptions = {},
  env = process.env,
  cwd = process.cwd(),
  homeDir = homedir(),
  systemConfigPath = DEFAULT_SYSTEM_CONFIG_PATH,
  explicitConfig = undefined,
  skipDefaultDiscovery = false,
  schema = loadConfigurationSchema(),
} = {}) {
  const registry = deriveConfigRegistry(schema);
  const issues = [];
  const loadedFiles = [];
  const layers = [];
  const retired = [
    ...Object.keys(env).filter((name) => name.startsWith("KIROSHI_MCP_ADAPTER_")),
    ...RETIRED_FLAGS.filter((name) => cliOptions[name] !== undefined).map((name) => `--${name}`),
  ];

  // 1. Determine config file path(s): explicit `--config` / `-c` / `KIROSHI_CONFIG` replaces discovery.
  const cliConfigRaw = explicitConfig !== undefined ? explicitConfig : cliOptions.config;
  const envConfigRaw = Object.hasOwn(env, "KIROSHI_CONFIG") ? env.KIROSHI_CONFIG : undefined;
  const hasExplicit = cliConfigRaw !== undefined || envConfigRaw !== undefined;

  if (hasExplicit) {
    const rawPath = cliConfigRaw !== undefined ? cliConfigRaw : envConfigRaw;
    const source = cliConfigRaw !== undefined ? "cli (--config)" : "env (KIROSHI_CONFIG)";
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      issues.push({ path: "config", source, message: "explicit configuration file path must not be empty." });
    } else {
      let resolvedPath;
      try {
        resolvedPath = expandAndResolvePath(rawPath, { baseDir: cwd, homeDir });
      } catch (error) {
        issues.push({ path: "config", source, message: error.message });
      }
      if (resolvedPath) {
        const fileLabel = `file (${resolvedPath})`;
        const parsed = parseYamlConfigFile(resolvedPath, { sourceLabel: fileLabel, homeDir, resolvePaths: true });
        loadedFiles.push({ kind: "explicit", path: resolvedPath, loaded: parsed.issues.length === 0 });
        issues.push(...parsed.issues);
        if (parsed.hasRetired) retired.push(`${RETIRED_SECTION} in ${resolvedPath}`);
        layers.push({ kind: "file", label: fileLabel, data: parsed.data, fieldSources: null, baseDir: dirname(resolvedPath) });
      }
    }
  } else if (!skipDefaultDiscovery) {
    const candidates = [];
    if (systemConfigPath) candidates.push({ kind: "system-file", path: systemConfigPath });
    const userPath = resolveDefaultUserConfigPath(env, homeDir);
    if (userPath && userPath !== systemConfigPath) candidates.push({ kind: "user-file", path: userPath });

    for (const candidate of candidates) {
      let exists = false;
      try {
        statSync(candidate.path);
        exists = true;
      } catch (error) {
        if (error?.code === "ENOENT") {
          loadedFiles.push({ kind: candidate.kind, path: candidate.path, loaded: false });
          continue;
        }
        // Permission denied or broken path must fail immediately, not be silently skipped.
        issues.push({
          path: "",
          source: `${candidate.kind} (${candidate.path})`,
          message: `cannot inspect configuration file ${candidate.path}: ${error.code ?? error.message}`,
        });
        continue;
      }
      if (exists) {
        const label = `${candidate.kind} (${candidate.path})`;
        const parsed = parseYamlConfigFile(candidate.path, { sourceLabel: label, homeDir, resolvePaths: true });
        loadedFiles.push({ kind: candidate.kind, path: candidate.path, loaded: parsed.issues.length === 0 });
        issues.push(...parsed.issues);
        if (parsed.hasRetired) retired.push(`${RETIRED_SECTION} in ${candidate.path}`);
        layers.push({ kind: candidate.kind, label, data: parsed.data, fieldSources: null, baseDir: dirname(candidate.path) });
      }
    }
  }

  // 2. Parse and strictly validate env and CLI layers BEFORE merging (even if a lower layer had errors).
  const envLayer = buildEnvLayer(env, { registry, cwd, homeDir });
  issues.push(...envLayer.issues);
  layers.push({ kind: "env", label: "env", data: envLayer.data, fieldSources: envLayer.fieldSources, baseDir: cwd });

  const cliLayer = buildCliLayer(cliOptions, { registry, cwd, homeDir });
  issues.push(...cliLayer.issues);
  layers.push({ kind: "cli", label: "cli", data: cliLayer.data, fieldSources: cliLayer.fieldSources, baseDir: cwd });

  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }

  // 3. Merge layers in precedence order while tracking provenance and Vault server bindings.
  const effective = buildDefaults(schema);
  const provenance = new Map();
  seedDefaultProvenance(effective, provenance);
  const explicitFields = new Set();

  let currentTopVaultServer = null; // canonical server string of top-level vault.address up to current layer
  let topVaultAuthBinding = null; // { auth, boundServer, source }
  const secretAuthBindings = new Map(); // secretPath -> { auth, boundServer, source }

  const layerSourceFor = (layer, path) => layer.fieldSources?.get(path) ?? layer.label;

  function mergeNormalSection(sourceObj, targetObj, prefix, layer) {
    for (const [key, value] of Object.entries(sourceObj)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (registry.secretRoots.includes(path)) {
        // Whole-unit replacement for per-secret source mappings.
        const copy = clone(value);
        targetObj[key] = copy;
        explicitFields.add(path);
        const secretSource = layerSourceFor(layer, path);
        provenance.set(path, secretSource);
        // Clear any lower-layer sub-provenance under this secret.
        for (const existingKey of [...provenance.keys()]) {
          if (existingKey.startsWith(`${path}.`)) provenance.delete(existingKey);
        }
        if (copy.kind === "vault") {
          for (const vKey of Object.keys(copy.vault)) {
            provenance.set(`${path}.vault.${vKey}`, layerSourceFor(layer, `${path}.vault.${vKey}`));
          }
          if (copy.vault.auth) {
            const ownServer = copy.vault.address
              ? normalizeVaultServer(copy.vault.address, { baseDir: layer.baseDir, homeDir }).canonical
              : null;
            const boundServer = ownServer ?? currentTopVaultServer;
            secretAuthBindings.set(path, {
              auth: clone(copy.vault.auth),
              boundServer,
              source: layerSourceFor(layer, `${path}.vault.auth`),
            });
          } else {
            secretAuthBindings.delete(path);
          }
        } else {
          secretAuthBindings.delete(path);
        }
        continue;
      }

      if (path === "vault") {
        if (!isPlainObject(targetObj.vault)) targetObj.vault = {};
        // Apply `vault.address` first so `vault.auth` declared in the same layer binds to it!
        if (Object.hasOwn(value, "address")) {
          targetObj.vault.address = value.address;
          explicitFields.add("vault.address");
          provenance.set("vault.address", layerSourceFor(layer, "vault.address"));
          currentTopVaultServer = normalizeVaultServer(value.address, { baseDir: layer.baseDir, homeDir }).canonical;
        }
        for (const [vKey, vVal] of Object.entries(value)) {
          if (vKey === "address") continue;
          const vPath = `vault.${vKey}`;
          if (vKey === "auth") {
            // Whole-unit replacement for top-level vault.auth, bound to currentTopVaultServer!
            targetObj.vault.auth = clone(vVal);
            explicitFields.add("vault.auth");
            const authSource = layerSourceFor(layer, "vault.auth");
            provenance.set("vault.auth", authSource);
            for (const existingKey of [...provenance.keys()]) {
              if (existingKey.startsWith("vault.auth.")) provenance.delete(existingKey);
            }
            for (const aKey of Object.keys(vVal)) {
              provenance.set(`vault.auth.${aKey}`, layerSourceFor(layer, `vault.auth.${aKey}`));
            }
            topVaultAuthBinding = {
              auth: clone(vVal),
              boundServer: currentTopVaultServer,
              source: authSource,
            };
          } else {
            targetObj.vault[vKey] = clone(vVal);
            explicitFields.add(vPath);
            provenance.set(vPath, layerSourceFor(layer, vPath));
          }
        }
        continue;
      }

      if (isPlainObject(value)) {
        if (!isPlainObject(targetObj[key])) targetObj[key] = {};
        mergeNormalSection(value, targetObj[key], path, layer);
        continue;
      }

      // Scalar or array: lists replace whole.
      targetObj[key] = clone(value);
      explicitFields.add(path);
      provenance.set(path, layerSourceFor(layer, path));
    }
  }

  for (const layer of layers) {
    // Apply top-level `vault` before secrets in the same layer so a per-secret `vault.auth`
    // declared in the same file/env/cli sees that layer's top-level `vault.address`!
    if (Object.hasOwn(layer.data, "vault")) {
      mergeNormalSection({ vault: layer.data.vault }, effective, "", layer);
    }
    const rest = {};
    for (const [key, val] of Object.entries(layer.data)) {
      if (key !== "vault") rest[key] = val;
    }
    mergeNormalSection(rest, effective, "", layer);
  }

  // 4. Resolve top-level vault defaults & server-bound auth inheritance for every active Vault secret.
  const effectiveIssues = [];
  const vaultConnectionKeys = [
    "address",
    "mount",
    "kv-version",
    "namespace",
    "timeout",
    "ca-cert",
    "client-cert",
    "client-key",
    "tls-server-name",
    "tls-skip-verify",
    "proxy",
  ];

  for (const secretPath of registry.secretRoots) {
    const segments = secretPath.split(".");
    const secret = getNested(effective, segments);
    if (!secret || secret.kind !== "vault") continue;

    const mergedVault = { ...secret.vault };
    for (const key of vaultConnectionKeys) {
      if (!Object.hasOwn(mergedVault, key) && effective.vault && Object.hasOwn(effective.vault, key)) {
        mergedVault[key] = clone(effective.vault[key]);
        provenance.set(`${secretPath}.vault.${key}`, provenance.get(`vault.${key}`) ?? "default");
      }
    }

    if (!mergedVault.address) {
      effectiveIssues.push({
        path: `${secretPath}.vault.address`,
        source: provenance.get(secretPath),
        message: "Vault secret source requires an address (set on the secret's vault block, top-level vault.address, or BAO_ADDR / VAULT_ADDR).",
      });
      continue;
    }

    const effectiveServer = normalizeVaultServer(mergedVault.address, { baseDir: cwd, homeDir });

    // Inherit auth whole from top-level vault.auth ONLY when the per-secret block has no auth of its own.
    const ownBinding = secretAuthBindings.get(secretPath);
    const candidateBinding = ownBinding ?? topVaultAuthBinding;

    if (!candidateBinding) {
      effectiveIssues.push({
        path: `${secretPath}.vault.auth`,
        source: provenance.get(secretPath),
        message: 'Vault secret source requires an effective auth mapping (set vault.auth or per-secret auth, including { mode: "none" } for peer-authenticated sockets).',
      });
      continue;
    }

    if (candidateBinding.boundServer === null) {
      delete mergedVault.auth;
      effectiveIssues.push({
        path: `${secretPath}.vault.auth`,
        source: candidateBinding.source,
        message: `Vault auth from ${candidateBinding.source} was declared with no server in effect and cannot be used for ${effectiveServer.canonical}; declare the server in the same or an earlier layer, or supply per-secret auth.`,
      });
      continue;
    }

    if (candidateBinding.boundServer !== effectiveServer.canonical) {
      delete mergedVault.auth;
      effectiveIssues.push({
        path: `${secretPath}.vault.auth`,
        source: candidateBinding.source,
        message: `Vault auth from ${candidateBinding.source} is bound to ${candidateBinding.boundServer} and cannot be used for effective server ${effectiveServer.canonical}; supply an auth mapping bound to ${effectiveServer.canonical}.`,
      });
      continue;
    }

    mergedVault.auth = clone(candidateBinding.auth);
    if (!ownBinding) {
      provenance.set(`${secretPath}.vault.auth`, candidateBinding.source);
    }

    if (effectiveServer.kind === "unix" && mergedVault.auth.mode === "cert") {
      effectiveIssues.push({
        path: `${secretPath}.vault.auth.mode`,
        source: candidateBinding.source,
        message: 'Vault auth mode "cert" requires TLS client certificates and is invalid on a unix:// socket.',
      });
    }
    if (effectiveServer.kind === "http") {
      const hasCert = Boolean(mergedVault["client-cert"]);
      const hasKey = Boolean(mergedVault["client-key"]);
      if (hasCert !== hasKey) {
        effectiveIssues.push({
          path: `${secretPath}.vault`,
          source: provenance.get(`${secretPath}.vault.client-cert`) ?? provenance.get(`${secretPath}.vault.client-key`),
          message: "Vault mutual TLS requires both client-cert and client-key, or neither.",
        });
      }
      if (mergedVault.auth.mode === "cert" && (!hasCert || !hasKey)) {
        effectiveIssues.push({
          path: `${secretPath}.vault.auth`,
          source: candidateBinding.source,
          message: 'Vault auth mode "cert" requires both client-cert and client-key on the effective Vault configuration.',
        });
      }
    }

    secret.vault = {
      ...mergedVault,
      kvVersion: mergedVault["kv-version"] ?? 2,
      timeoutMs: parseDurationMs(mergedVault.timeout ?? "10s") ?? 10_000,
      caCert: mergedVault["ca-cert"] ?? null,
      clientCert: mergedVault["client-cert"] ?? null,
      clientKey: mergedVault["client-key"] ?? null,
      tlsServerName: mergedVault["tls-server-name"] ?? null,
      tlsSkipVerify: Boolean(mergedVault["tls-skip-verify"]),
      canonicalServer: effectiveServer.canonical,
    };
  }

  if (effectiveIssues.length > 0) {
    throw new ConfigValidationError(effectiveIssues);
  }

  return {
    defaultAgentState: resolveDefaultAgentState(env, homeDir),
    config: effective,
    provenance,
    files: loadedFiles,
    retired,
    explicitFields,
    vaultMeta: {
      topServer: currentTopVaultServer,
      topAuthBoundServer: topVaultAuthBinding?.boundServer ?? null,
    },
  };
}

function redactVaultAuth(auth) {
  if (!isPlainObject(auth)) return auth;
  const copy = { ...auth };
  if (Object.hasOwn(copy, "token")) copy.token = REDACTED;
  if (Object.hasOwn(copy, "secret-id")) copy["secret-id"] = REDACTED;
  return copy;
}

function redactVaultBlock(vault) {
  if (!isPlainObject(vault)) return vault;
  const clean = {};
  const displayKeys = [
    "address",
    "mount",
    "kv-version",
    "write-path",
    "path",
    "key",
    "namespace",
    "timeout",
    "ca-cert",
    "client-cert",
    "client-key",
    "tls-server-name",
    "tls-skip-verify",
    "proxy",
    "auth",
  ];
  for (const key of displayKeys) {
    if (!Object.hasOwn(vault, key) || vault[key] === undefined || vault[key] === null) continue;
    if (key === "auth") clean[key] = redactVaultAuth(vault.auth);
    else if (key === "proxy") clean[key] = redactUrlCredentials(vault.proxy);
    else clean[key] = clone(vault[key]);
  }
  return clean;
}

function redactSecretSource(secret) {
  if (!isPlainObject(secret)) return secret;
  if (secret.kind === "file") return { file: secret.file };
  if (secret.kind === "value") return { value: REDACTED };
  if (secret.kind === "stdin") return { stdin: true };
  if (secret.kind === "command") return { command: [...secret.command], timeout: secret.timeout ?? "10s" };
  if (secret.kind === "vault") return { vault: redactVaultBlock(secret.vault) };
  return secret;
}

/**
 * Produces a clean, schema-shaped, fully redacted copy of the effective configuration suitable
 * for `kiroshi config show` (both YAML and `--json`).
 */
export function redactEffectiveConfig(config) {
  const out = {};
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue;
    if (key === "vault") {
      out.vault = redactVaultBlock(value);
    } else if (key === "oidc" && isPlainObject(value)) {
      out.oidc = {};
      for (const [k, v] of Object.entries(value)) {
        out.oidc[k] = k === "client-secret" ? redactSecretSource(v) : clone(v);
      }
    } else {
      out[key] = clone(value);
    }
  }
  return out;
}

/** Formats `kiroshi config show --json` output. */
export function formatConfigShowJson(loaded) {
  const provenanceObj = {};
  for (const [key, source] of [...loaded.provenance.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    provenanceObj[key] = source;
  }
  return JSON.stringify(
    {
      files: loaded.files,
      config: redactEffectiveConfig(loaded.config),
      provenance: provenanceObj,
    },
    null,
    2,
  );
}

/** Formats `kiroshi config show` output as readable YAML with source provenance comments. */
export function formatConfigShowYaml(loaded) {
  const redacted = redactEffectiveConfig(loaded.config);
  const lines = ["# Effective Kiroshi configuration (secrets redacted)"];
  for (const file of loaded.files) {
    lines.push(`# config file (${file.kind}): ${file.path} [${file.loaded ? "loaded" : "absent"}]`);
  }
  lines.push("");
  lines.push(stringifyYaml(redacted).trimEnd());
  lines.push("");
  lines.push("# Field sources:");
  for (const [key, source] of [...loaded.provenance.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`#   ${key}: ${source}`);
  }
  return `${lines.join("\n")}\n`;
}
