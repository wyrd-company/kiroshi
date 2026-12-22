#!/usr/bin/env node
// Generates Kiroshi's published reference pages under docs/user/ directly from source definitions:
//   - docs/user/cli-and-configuration.md from `kiroshi-service --help` and runtime configuration code
//   - docs/user/contracts-and-schemas.md from `docs/specifications/*.schema.v1.json`
//   - docs/user/runtime-errors.md from `packages/service/src/runtime/{errors,limits}.mjs`
// Pass `--check` to verify committed reference pages match generated output byte-for-byte.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ERROR_HTTP_STATUS, INTERRUPTION_MESSAGES, INVALID_INPUT_MESSAGES, MAX_ERROR_MESSAGE_LENGTH } from "../packages/service/src/runtime/errors.mjs";
import { DEFAULT_LIMITS } from "../packages/service/src/runtime/limits.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USER_DOCS_DIR = join(REPO_ROOT, "docs", "user");
const SPEC_DIR = join(REPO_ROOT, "docs", "specifications");

const SCHEMA_DESCRIPTIONS = {
  "frontend-extensions.schema.v1.json": "Frontend plugin declarations, the five Desktop UI extension points, lifecycle payloads, and thread field values",
  "layered-configuration.schema.v1.json": "Team base layers, personal layers, plugin enablement entries, effective configuration provenance, and conflict diagnostics",
  "plugin-packages.schema.v1.json": "Package `kiroshi` manifests, backend runtime declarations, operation schemas, MCP tool metadata, and background job definitions",
  "service-contract.api.schema.v1.json": "Versioned `v1/` API requests and responses (`Kiroshi-Api-Version: 1.0`), `CallResult`, `ApiError`, `/ws` events, sessions, policies, assignments, and job records",
  "service-contract.agent.schema.v1.json": "Controller-to-Agent `/ws/agent` enrollment, reconciliation, package transfer, invocation dispatch, deletion acknowledgements, and worker journal reports",
};

const ERROR_DESCRIPTIONS = {
  invalid_input: "Malformed request, missing or conflicting target, input JSON Schema violation, oversized message, invalid module path, or reused `callId` within the 15-minute retention window (`duplicate_call`)",
  unsupported_version: "Unsupported API, operation major, or Agent protocol version",
  unauthenticated: "Missing, invalid, expired, or revoked credential, or disallowed page origin",
  denied: "Caller lacks permission (`plugin_disabled`, `grant_missing`, `no_pairing`, `thread_context_required`, `tool_not_approved`, `not_owner`, `outside_session_scope`)",
  unknown_operation: "No installed plugin publishes the requested operation (or the operation is not registered as an MCP tool)",
  refused: "Owner change would break an active target or leave a dangling reference (`plugin_in_policy`, `incompatible_upgrade`)",
  cancelled: "Caller cancelled before submission, while queued, while executing, or while waiting on a host operation",
  unavailable: "Target cannot run the operation now (`not_assigned`, `incompatible`, `exposure_unconfirmed`, `no_agent`, `agent_pending`, `agent_disconnected`, `agent_revoked`, `server_unavailable`, `server_unconfirmed`, `server_changed`, `reconciling`)",
  interrupted: "Running or queued invocation stopped due to lost authority or target",
  backend_failed: "JavaScript threw, WebAssembly trapped, worker exceeded memory/RSS ceiling, worker exited unexpectedly, or invocation exceeded `maxHostOperations`",
  invalid_reply: "Backend returned a Promise/thenable, invalid step tuple, non-JSON data, oversized payload, out-of-bounds Wasm pointer, invalid UTF-8, unqualified error code, or result failing its JSON Schema",
  timeout: "Authoritative Controller deadline expired or wait queue reached saturation",
};

const ENV_DESCRIPTIONS = {
  KIROSHI_ROLE: { flag: "`--role`", defaultValue: "`combined`", scope: "Service role for `run` and `supervise`: `combined`, `controller`, or `agent`" },
  KIROSHI_STATE: { flag: "`--state`", defaultValue: "Required", scope: "Private directory (mode `0700`) for keys, builds, and Controller state" },
  KIROSHI_BUILD: { flag: "`--build`", defaultValue: "Bundled frontend", scope: "Frontend build folder with `index.html`; omit to serve the active or bundled build" },
  KIROSHI_ORIGIN: { flag: "`--origin`", defaultValue: "`http://127.0.0.1:3780`", scope: "External origin Desktop uses (loopback or private HTTPS host only)" },
  KIROSHI_LISTEN: { flag: "`--listen`", defaultValue: "Origin host and port", scope: "Local `host:port` listener address" },
  KIROSHI_TLS_CERT: { flag: "`--tls-cert`", defaultValue: "Unset", scope: "PEM certificate path for direct HTTPS" },
  KIROSHI_TLS_KEY: { flag: "`--tls-key`", defaultValue: "Unset", scope: "PEM private key path for direct HTTPS" },
  KIROSHI_PLUGIN_BUNDLES: { flag: "`--plugin-bundles`", defaultValue: "Unset", scope: "Folder of approved static plugin browser bundles served signed under `/plugins/`" },
  KIROSHI_OIDC_ISSUER: { flag: "`--oidc-issuer`", defaultValue: "Unset", scope: "OpenID Connect issuer URL (`https://`, or loopback `http://` for local testing)" },
  KIROSHI_OIDC_CLIENT_ID: { flag: "`--oidc-client-id`", defaultValue: "Required with issuer", scope: "Registered OpenID Connect client ID" },
  KIROSHI_OIDC_CLIENT_SECRET_FILE: { flag: "`--oidc-client-secret-file`", defaultValue: "Unset", scope: "Mode-`0600` file holding confidential OIDC client secret" },
  KIROSHI_OIDC_REDIRECT_URI: { flag: "`--oidc-redirect-uri`", defaultValue: "`<origin>/oauth/callback`", scope: "Registered OpenID Connect callback URI" },
  KIROSHI_OWNERS: { flag: "`--owners`", defaultValue: "`[]`", scope: "JSON array of service-owner OIDC subjects (`sub` claims)" },
  KIROSHI_PAIRING_ORIGINS: { flag: "`--pairing-origins`", defaultValue: "`[]` (shared)", scope: "JSON array of allowed direct-pairing server origins (`http://` or `https://`)" },
  KIROSHI_SESSION_TTL: { flag: "`--session-ttl`", defaultValue: "`43200`", scope: "Kiroshi session lifetime in seconds (12 hours default)" },
  KIROSHI_AGENT_SERVER: { flag: "`--agent-server`", defaultValue: "Unset", scope: "Local T3 Code server URL for the local Agent in combined mode" },
  KIROSHI_AGENT_STATE: { flag: "`--agent-state` / `--state`", defaultValue: "`<state>/agent` (combined)", scope: "Private state folder for the Agent key pair, identity, and pairing credentials" },
  KIROSHI_AGENT_ENROLL_CODE: { flag: "`--agent-enroll-code`", defaultValue: "Unset", scope: "Single-use enrollment code for the local Agent in combined mode" },
  KIROSHI_AGENT_ENROLL_CODE_FILE: { flag: "`--agent-enroll-code-file`", defaultValue: "Unset", scope: "Mode-`0600` file holding the single-use enrollment code in combined mode" },
  KIROSHI_CONTROLLER_ORIGIN: { flag: "`--controller`", defaultValue: "Required (agent)", scope: "Controller origin for a standalone Agent (`https://`, or loopback `http://`)" },
  KIROSHI_SERVER_URL: { flag: "`--server`", defaultValue: "Required (agent)", scope: "Local T3 Code server URL managed by a standalone Agent" },
  KIROSHI_ENROLL_CODE: { flag: "`--enroll-code`", defaultValue: "Unset", scope: "Single-use enrollment code for initial standalone Agent enrollment" },
  KIROSHI_ENROLL_CODE_FILE: { flag: "`--enroll-code-file`", defaultValue: "Unset", scope: "Mode-`0600` file holding the standalone Agent enrollment code" },
  KIROSHI_CA_CERT: { flag: "`--ca-cert`", defaultValue: "Unset", scope: "Private CA PEM bundle used by an Agent to verify a private HTTPS Controller" },
};

const LIMIT_DESCRIPTIONS = {
  maxMemoryBytes: "Per-invocation V8 old space (JS) and declared WebAssembly 32-bit linear memory maximum",
  maxRssBytes: "Per-worker Linux RSS ceiling covering off-heap Buffers and ArrayBuffers",
  maxMessageBytes: "Maximum serialized UTF-8 JSON payload byte length across worker and Wasm boundaries",
  maxModuleBytes: "Maximum compiled WebAssembly module binary size read from disk",
  maxHostOperations: "Maximum host-operation round-trips allowed per invocation",
  defaultDeadlineMs: "Default Controller-authoritative deadline when caller omits a shorter one",
  maxDeadlineMs: "Upper bound on any invocation deadline",
  startupTimeoutMs: "Maximum time for worker bootstrap to arm its watchdog and report armed",
  rssPollMs: "Polling interval for the Linux RSS watchdog while a worker runs",
  maxConcurrentPerUser: "Active workers allowed concurrently for one user",
  maxConcurrentPerPlugin: "Active workers allowed concurrently for one plugin",
  maxConcurrentTotal: "Total active workers allowed concurrently on one Controller or Agent host",
  maxQueuedPerUser: "Maximum queued invocations waiting for a slot per user",
  maxQueuedPerPlugin: "Maximum queued invocations waiting for a slot per plugin",
  maxQueuedTotal: "Total queued invocations allowed on one host",
};

function generateCliReference() {
  const helpText = execFileSync(process.execPath, [join(REPO_ROOT, "packages", "service", "bin", "kiroshi-service.mjs"), "--help"], {
    encoding: "utf8",
  }).trim();

  const envBlockMatch = /Environment:\s*([\s\S]*?)\nOptions override them\./u.exec(helpText);
  if (!envBlockMatch) {
    throw new Error("Could not parse Environment list from kiroshi-service --help output.");
  }
  const envVars = envBlockMatch[1]
    .replace(/\s+/gu, " ")
    .replace(/\.$/u, "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

  const envRows = envVars.map((name) => {
    const meta = ENV_DESCRIPTIONS[name];
    if (!meta) {
      throw new Error(`Unmapped environment variable in kiroshi-service --help: ${name}. Add it to scripts/generate-user-reference.mjs.`);
    }
    return `| \`${name}\` | ${meta.flag} | ${meta.defaultValue} | ${meta.scope} |`;
  });

  return [
    "---",
    "title: CLI and configuration reference",
    "product: kiroshi",
    "order: 11",
    "---",
    "",
    "<!-- Generated by scripts/generate-user-reference.mjs from packages/service/bin/kiroshi-service.mjs --help. Do not edit by hand. -->",
    "",
    "# CLI and configuration reference",
    "",
    "The `@wyrd-company/kiroshi` npm package installs two identical entry points: `kiroshi` and `kiroshi-service`. Configuration loads from CLI flags and environment variables; CLI flags always override environment variables, and no flag or environment variable carries a raw OIDC client secret (use a mode-`0600` secret file).",
    "",
    "## Usage (from `kiroshi-service --help`)",
    "",
    "```text",
    helpText,
    "```",
    "",
    "## Environment variables and CLI flags",
    "",
    "| Environment variable | CLI flag | Default | Description |",
    "| --- | --- | --- | --- |",
    ...envRows,
    "",
    "## Exit codes",
    "",
    "| Code | Meaning |",
    "| --- | --- |",
    "| `0` | Clean shutdown (`SIGTERM`/`SIGINT`) or command succeeded |",
    "| `2` | Invalid CLI options, disallowed origin, or missing required configuration |",
    "| `3` | Startup verification failed (state permissions, key, build integrity, certificate, or listener bind) |",
    "",
  ].join("\n");
}

function generateContractsReference() {
  const schemaRows = Object.entries(SCHEMA_DESCRIPTIONS).map(([filename, summary]) => {
    const schema = JSON.parse(readFileSync(join(SPEC_DIR, filename), "utf8"));
    const defsCount = Object.keys(schema.$defs ?? schema.definitions ?? {}).length;
    const title = schema.title ?? filename;
    return `| ${title} | [${filename}](schemas/${filename}) | ${defsCount} | ${summary} |`;
  });

  return [
    "---",
    "title: Contracts and JSON Schemas",
    "product: kiroshi",
    "order: 10",
    "---",
    "",
    "<!-- Generated by scripts/generate-user-reference.mjs from docs/specifications/*.schema.v1.json. Do not edit by hand. -->",
    "",
    "# Contracts and JSON Schemas",
    "",
    "Kiroshi publishes machine-readable JSON Schemas for its public extension points, plugin package manifests, layered configuration documents, HTTP/WebSocket service API, and Controller-to-Agent protocol. Every schema is synchronized directly from Kiroshi's contract definitions and checked on every commit.",
    "",
    "## Published JSON Schemas",
    "",
    "| Contract | Schema file | Definitions | Covers |",
    "| --- | --- | --- | --- |",
    ...schemaRows,
    "",
    "## API versioning and authentication headers",
    "",
    "- Every `/api/v1/*` HTTP route requires `Kiroshi-Api-Version: 1.0` and `Authorization: Bearer <token>`.",
    "- Requests must match the Controller's configured `--origin` host and send either no `Origin` header, `t3code://app`, or the Controller's own origin. Kiroshi never sets cookies or wildcard CORS headers.",
    "- The event WebSocket at `/ws` expects an initial contract `hello` message carrying the bearer session token before subscribing to `thread` or `availability` streams.",
    "",
    "## Core API route summary",
    "",
    "| Route | Auth | Purpose |",
    "| --- | --- | --- |",
    "| `GET /healthz` | Public | Service status, signing fingerprint, active build, and known-good build |",
    "| `GET /kiroshi-config.json` | Signed frontend | Credential-free `origin`, `apiUrl`, and `eventsUrl` for the Desktop window |",
    "| `POST /api/auth/sign-in` | Public | Start a PKCE browser sign-in attempt with confirmation code |",
    "| `GET /api/auth/session` | User session | Current signed-in user identity and expiry |",
    "| `GET /api/pairings`, `POST /api/pairings` | User session | List or create T3 Code server pairings |",
    "| `GET /api/configuration`, `POST /api/configuration/base`, `PUT /api/configuration/personal` | User / Owner | Read effective configuration and provenance; publish base or personal layers |",
    "| `POST /api/v1/calls` | Session + `1.0` | Invoke an authorized plugin operation |",
    "| `GET /api/v1/operations`, `GET /api/v1/availability`, `GET /api/v1/assignment` | Session + `1.0` | Discover usable operations, target availability, and effective assignments |",
    "| `GET /api/v1/agents`, `POST /api/v1/changes` | Session / Owner + `1.0` | Inspect Agents and apply owner changes (`agent.approve`, `agent.revoke`, `agent.tags`, `reach.confirm`, policy bindings) |",
    "| `GET /api/v1/sessions`, `POST /api/v1/sessions/mark-revoked` | Session + `1.0` | Track ended T3 Code server pairings and mark revoked stock sessions |",
    "| `GET /api/v1/jobs/<instanceId>/records` | Session + `1.0` | Inspect durable background job occurrence history |",
    "| `POST /mcp` | User or thread session | Streamable HTTP MCP JSON-RPC 2.0 endpoint (`tools/list`, `tools/call`) |",
    "",
  ].join("\n");
}

function generateRuntimeErrorsReference() {
  const errorRows = Object.entries(ERROR_HTTP_STATUS).map(([code, status]) => {
    const desc = ERROR_DESCRIPTIONS[code];
    if (!desc) throw new Error(`Unmapped error code in ERROR_HTTP_STATUS: ${code}`);
    return `| \`${code}\` | \`${status}\` | ${desc} |`;
  });
  errorRows.push("| `<pluginId>/<code>` | `422` | Caller-safe domain error returned by the plugin via step tag `2` |");

  const invalidRows = Object.entries(INVALID_INPUT_MESSAGES).map(([reason, msg]) => `| \`${reason}\` | ${msg} |`);
  const interruptRows = Object.entries(INTERRUPTION_MESSAGES).map(([reason, msg]) => `| \`${reason}\` | ${msg} |`);
  const limitRows = Object.entries(DEFAULT_LIMITS).map(([key, value]) => {
    const desc = LIMIT_DESCRIPTIONS[key];
    if (!desc) throw new Error(`Unmapped limit in DEFAULT_LIMITS: ${key}`);
    return `| \`${key}\` | \`${value}\` | ${desc} |`;
  });

  return [
    "---",
    "title: Runtime error reference",
    "product: kiroshi",
    "order: 12",
    "---",
    "",
    "<!-- Generated by scripts/generate-user-reference.mjs from packages/service/src/runtime/{errors,limits}.mjs. Do not edit by hand. -->",
    "",
    "# Runtime error reference",
    "",
    `Every error returned across Kiroshi's Controller and Agent runtime boundary conforms to \`ApiError\` in [service-contract.api.schema.v1.json](schemas/service-contract.api.schema.v1.json) with a sanitized message of at most ${MAX_ERROR_MESSAGE_LENGTH} Unicode code points. Raw JavaScript exception messages, stack traces, host filesystem paths, WebAssembly trap details, and credentials are always withheld from callers.`,
    "",
    "## Error codes and HTTP statuses",
    "",
    "| Code | HTTP status | Produced when |",
    "| --- | --- | --- |",
    ...errorRows,
    "",
    "## Invalid input reasons",
    "",
    "| Reason | Default message |",
    "| --- | --- |",
    ...invalidRows,
    "",
    "## Interruption reasons",
    "",
    "| Reason | Default message |",
    "| --- | --- |",
    ...interruptRows,
    "",
    "## External effects and crash recovery",
    "",
    "Stopping a worker on `cancelled`, `timeout`, or `interrupted` kills the worker process immediately (`SIGKILL`), aborts pending host operations where possible, and discards late replies without rolling back completed external effects. Each result carries an `effects` list recording every started host operation as `completed`, `failed`, or `unconfirmed`.",
    "",
    "After an abrupt Controller or Agent crash, startup recovery inspects `worker-journal.json` before accepting new work, kills any surviving worker whose `(pid, startTime)` matches an open journal entry, and records `not_loaded`, `terminated_at_restart`, or `ended_before_restart` without replaying possible side effects.",
    "",
    "## Default worker limits",
    "",
    "| Limit | Default | Scope |",
    "| --- | --- | --- |",
    ...limitRows,
    "",
  ].join("\n");
}

const outputs = [
  ["docs/user/cli-and-configuration.md", generateCliReference()],
  ["docs/user/contracts-and-schemas.md", generateContractsReference()],
  ["docs/user/runtime-errors.md", generateRuntimeErrorsReference()],
];

const checkOnly = process.argv.includes("--check");
const problems = [];

for (const [relPath, expected] of outputs) {
  const fullPath = join(REPO_ROOT, relPath);
  if (checkOnly) {
    if (!existsSync(fullPath)) {
      problems.push(`missing generated reference page: ${relPath}`);
      continue;
    }
    const actual = readFileSync(fullPath, "utf8");
    if (actual !== expected) {
      problems.push(`generated reference page is out of date: ${relPath} (run node scripts/generate-user-reference.mjs)`);
    }
  } else {
    writeFileSync(fullPath, expected, "utf8");
  }
}

if (problems.length > 0) {
  for (const p of problems) process.stderr.write(`FAIL ${p}\n`);
  process.exit(1);
}

process.stdout.write(checkOnly ? `PASS ${outputs.length} generated user reference pages match source definitions\n` : `GENERATED ${outputs.length} user reference pages\n`);
