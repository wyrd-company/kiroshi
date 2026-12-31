#!/usr/bin/env node
// Generates Kiroshi's published reference pages under docs/user/ directly from source definitions:
//   - docs/user/cli-and-configuration.md from `docs/specifications/configuration.schema.v1.json` and `kiroshi-service --help`
//   - docs/user/contracts-and-schemas.md from `docs/specifications/*.schema.v1.json`
//   - docs/user/runtime-errors.md from `packages/service/src/runtime/{errors,limits}.mjs`
// Pass `--check` to verify committed reference pages match generated output byte-for-byte,
// and fail on any derived env/CLI collision, reserved-name override, or literal secret CLI flag.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertSchemaRegistryValid, loadConfigurationSchema, parseYaml } from "../packages/service/src/config/index.mjs";
import { ERROR_HTTP_STATUS, INTERRUPTION_MESSAGES, INVALID_INPUT_MESSAGES, MAX_ERROR_MESSAGE_LENGTH } from "../packages/service/src/runtime/errors.mjs";
import { DEFAULT_LIMITS } from "../packages/service/src/runtime/limits.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USER_DOCS_DIR = join(REPO_ROOT, "docs", "user");
const SPEC_DIR = join(REPO_ROOT, "docs", "specifications");

const SCHEMA_DESCRIPTIONS = {
  "configuration.schema.v1.json": "Runtime YAML configuration files, derived environment variables and CLI flags, shared secret sources (`file`, `vault`, `command`, `value`), OpenBao/Vault defaults and authentication, supervisor timings, and MCP adapter settings",
  "frontend-extensions.schema.v1.json": "Frontend plugin declarations, Desktop extension points through 1.4, settings section scopes, lifecycle payloads, and thread field values",
  "layered-configuration.schema.v1.json": "Plugin settings schemas, team base layers, personal layers, plugin enablement entries, effective configuration provenance, and conflict diagnostics",
  "plugin-packages.schema.v1.json": "Package `kiroshi` manifests, settings schemas, backend runtime declarations, operation schemas, MCP tool metadata, and background job definitions",
  "service-contract.api.schema.v1.json": "Versioned API requests and responses (`Kiroshi-Api-Version: 1.6`), sign-in, published plugins, `CallResult`, `ApiError`, `/ws` events, sessions, policies, assignments, and job records",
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
  maxConcurrentPerUser: "Active workers allowed concurrently for one user. A thread, and the team, each count as a user for what runs without a person",
  maxConcurrentPerPlugin: "Active workers allowed concurrently for one plugin",
  maxConcurrentTotal: "Total active workers allowed concurrently on one Controller or Agent host, beside at most `maxConcurrentPerUser` checks of what is left to do for a plugin",
  maxQueuedPerUser: "Maximum queued invocations waiting for a slot per user",
  maxQueuedPerPlugin: "Maximum queued invocations waiting for a slot per plugin",
  maxQueuedTotal: "Total queued invocations allowed on one host",
};

function formatType(field) {
  if (field.kind === "enum" && field.enumValues) {
    return field.enumValues.map((v) => `\`${v}\``).join(" \\| ");
  }
  if (field.kind === "string-array") return "string array (JSON array in env/CLI)";
  if (field.kind === "duration") return "duration (`ms`/`s`/`m`/`h`/`d`)";
  if (field.isPath) return "path";
  if (field.isVaultAddress) return "URL or `unix://` path";
  return field.kind;
}

function formatDefault(field) {
  if (field.defaultValue === undefined) return "Unset";
  if (Array.isArray(field.defaultValue)) return `\`${JSON.stringify(field.defaultValue)}\``;
  return `\`${String(field.defaultValue)}\``;
}

function formatEnv(field) {
  if (field.envAliases.length === 0) return `\`${field.envVar}\``;
  return `\`${field.envVar}\` (aliases: ${field.envAliases.map((a) => `\`${a}\``).join(", ")})`;
}

function formatCli(field) {
  if (!field.cliFlag) return "Not exposed on CLI (secret)";
  if (field.negatedCliFlag) return `\`${field.cliFlag}\` / \`${field.negatedCliFlag}\``;
  return `\`${field.cliFlag}\``;
}

export function generateCliReference({
  schemaPath = join(SPEC_DIR, "configuration.schema.v1.json"),
  specPath = join(SPEC_DIR, "configuration.yml"),
} = {}) {
  const schema = loadConfigurationSchema(schemaPath);
  const specDoc = parseYaml(readFileSync(specPath, "utf8"));
  const specCfg = specDoc?.configuration;
  if (!specCfg || !specCfg.files || !Array.isArray(specCfg.precedence) || !Array.isArray(specCfg.examples)) {
    throw new Error("docs/specifications/configuration.yml must declare structured `configuration.{files,precedence,examples}`.");
  }
  // Enforce uniqueness, reserved-name exclusions, and zero literal secret CLI flags in `task check`.
  const registry = assertSchemaRegistryValid(schema);

  const helpText = execFileSync(process.execPath, [join(REPO_ROOT, "packages", "service", "bin", "kiroshi-service.mjs"), "--help"], {
    encoding: "utf8",
  }).trim();

  const fieldRows = registry.fields.map((field) => {
    const desc = field.description.replace(/\|/gu, "\\|");
    return `| \`${field.path}\` | ${formatType(field)} | ${formatDefault(field)} | ${formatEnv(field)} | ${formatCli(field)} | ${desc} |`;
  });

  const stdinRows = registry.stdinFlags.map(
    (entry) => `| \`${entry.cliFlag}\` | \`${entry.secretPath}\` | ${entry.description.replace(/\|/gu, "\\|")} |`,
  );

  const precedenceLines = specCfg.precedence.map(
    (entry, index) => `${index + 1}. **${entry.layer}:** ${entry.source}`,
  );
  const exampleLines = specCfg.examples.map(
    (entry) => `- [${entry.title}](${entry.path})`,
  );

  return [
    "---",
    "title: CLI and configuration reference",
    "product: kiroshi",
    "order: 13",
    "---",
    "",
    "<!-- Generated by scripts/generate-user-reference.mjs from docs/specifications/configuration.yml, docs/specifications/configuration.schema.v1.json, and packages/service/bin/kiroshi-service.mjs --help. Do not edit by hand. -->",
    "",
    "# CLI and configuration reference",
    "",
    "The `@wyrd-company/kiroshi` npm package installs two identical entry points: `kiroshi` and `kiroshi-service`. Runtime configuration follows [configuration.schema.v1.json](schemas/configuration.schema.v1.json) and loads from YAML files, environment variables, and CLI flags.",
    "",
    "## Configuration sources and precedence",
    "",
    `Default file discovery checks \`${specCfg.files.system}\`, then \`${specCfg.files["user-xdg"]}\` (falling back to \`${specCfg.files["user-fallback"]}\`). Project-local dotfiles: \`${specCfg.files["project-local"]}\`; admin-enforced policy file: \`${specCfg.files["admin-policy"]}\`.`,
    "",
    "Layers apply from lowest to highest precedence:",
    "",
    ...precedenceLines,
    "",
    `Passing \`${specCfg.files["explicit-flag"]} <path>\` (\`${specCfg.files["explicit-short"]} <path>\`) or setting \`${specCfg.files["explicit-env"]}\` replaces default file discovery and fails immediately if the file is missing or unreadable. Relative paths in a configuration file resolve against that file's directory (with leading \`~/\` expanded to the home directory); relative paths from environment variables or CLI flags resolve against the current working directory; bare executable names in credential helper commands resolve strictly via \`PATH\`.`,
    "",
    "Mappings merge key by key across layers, except per-secret source mappings (`oidc.client-secret`) and OpenBao/Vault `auth` mappings (`vault.auth` and per-secret `vault.auth`), which replace as a whole unit. Lists replace whole (`[]` clears an inherited list). Per-layer validation runs before merging so typos, duplicate YAML keys, conflicting sources, and partial secret fragments fail immediately.",
    "",
    "## Secret sources and inspection commands",
    "",
    "Each secret (`oidc.client-secret`) selects exactly one source: `file` (mode-`0600`/`0400` file, trailing newline trimmed), `vault` (native HTTP/HTTPS or `unix://` OpenBao/Vault client isolated from `BAO_*`/`VAULT_*` environment variables, with top-level `vault:` defaults and server-bound `auth` inheritance), `command` (direct argument array executed without a shell, optional `timeout` defaulting to `10s`, stdout trimmed), `value` (YAML or environment only), or the one-shot CLI `--<secret>-stdin` flag.",
    "",
    "- Run `kiroshi config validate [--config <file>] [--json]` to check syntax, per-layer rules, and effective configuration without reading secret files, executing credential helpers, or contacting OpenBao/Vault.",
    "- Run `kiroshi config show [--config <file>] [--json]` to print the effective merged configuration with source provenance while redacting direct secret values and inline Vault credentials as `<redacted>`.",
    "",
    "Downloadable valid examples validated against the schema:",
    "",
    ...exampleLines,
    "",
    "## Usage (from `kiroshi --help`)",
    "",
    "```text",
    helpText,
    "```",
    "",
    "## Configuration settings",
    "",
    "| YAML path | Type | Default | Environment variable | CLI flag | Description |",
    "| --- | --- | --- | --- | --- | --- |",
    ...fieldRows,
    "",
    "## One-shot CLI secret stdin flags",
    "",
    "| CLI flag | Secret field | Description |",
    "| --- | --- | --- |",
    ...stdinRows,
    "",
    "## Exit codes",
    "",
    "| Code | Meaning |",
    "| --- | --- |",
    "| `0` | Clean shutdown (`SIGTERM`/`SIGINT`) or command succeeded |",
    "| `2` | Invalid CLI options, YAML syntax or schema error, disallowed origin, or missing required configuration |",
    "| `3` | Startup verification failed (state permissions, key, build integrity, certificate, secret retrieval, or listener bind) |",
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
    "order: 12",
    "---",
    "",
    "<!-- Generated by scripts/generate-user-reference.mjs from docs/specifications/*.schema.v1.json. Do not edit by hand. -->",
    "",
    "# Contracts and JSON Schemas",
    "",
    "Kiroshi publishes machine-readable JSON Schemas for its runtime configuration, public extension points, plugin package manifests, layered configuration documents, HTTP/WebSocket service API, and Controller-to-Agent protocol. Every schema is synchronized directly from Kiroshi's contract definitions and checked on every commit.",
    "",
    "## Published JSON Schemas",
    "",
    "| Contract | Schema file | Definitions | Covers |",
    "| --- | --- | --- | --- |",
    ...schemaRows,
    "",
    "## API versioning and authentication headers",
    "",
    "- Every `/api/v1/*` HTTP route requires `Authorization: Bearer <token>` and a `Kiroshi-Api-Version` header, except `GET /api/v1/signing-key`, which needs no token. The current version is `1.6`, and the Controller also accepts `1.5`, `1.4`, `1.3`, `1.2`, `1.1` and `1.0`.",
    "- Requests must match the Controller's configured `--origin` host and send either no `Origin` header, `t3code://app`, or the Controller's own origin. Kiroshi never sets cookies or wildcard CORS headers.",
    "- The event WebSocket at `/ws` expects an initial contract `hello` message carrying the bearer session token before subscribing to `thread` or `availability` streams, to `configuration` changes with API version `1.1` and a user session, or to `plugins`, changes of the installed plugins, with API version `1.3` and a user session.",
    "",
    "## Core API route summary",
    "",
    "| Route | Auth | Purpose |",
    "| --- | --- | --- |",
    "| `GET /healthz` | Public | Service status, signing fingerprint, active build, and known-good build |",
    "| `GET /kiroshi-config.json` | Signed frontend | Credential-free `origin`, `apiUrl`, and `eventsUrl` for the Desktop window, and `signInRequired`, whether people have to sign in before everything else |",
    "| `POST /api/auth/sign-in` | Public, API version `1.2` | Start a sign-in with `{ client }`, `desktop` or `page`, and get its secret and the identity provider's address |",
    "| `POST /api/auth/sign-in/<attemptId>` | Public, API version `1.2` | Present the secret with what the browser brought back, and get the session once |",
    "| `GET /api/auth/session` | User session | Current signed-in user identity and expiry |",
    "| `GET /api/people`, `POST /api/people/<userId>/sign-out` | Owner + API version `1.2` | List who has an account and when each was last seen; end every session, thread session and running call of one person |",
    "| `GET /api/pairings`, `POST /api/pairings` | User session | List or create T3 Code server pairings |",
    "| `GET /api/configuration`, `POST /api/configuration/base`, `PUT /api/configuration/personal` | User / Owner | Read effective settings and their sources, publish team settings or save personal layers. A refused setup returns HTTP 422 with `error.pluginId` and `error.setup`. The last saved revision stays in force |",
    "| `POST /api/configuration/preview` | User / Owner | Check proposed personal layers or a proposed base without saving them |",
    "| `GET /api/plugins` | User session | Installed plugins with their settings schema, `use`, `uses`, optional `icon`, and assigned targets. In API 1.6 each plugin reports your `setup` with `ready`, a field or form `problem` when incomplete, or `unavailable` if the check failed. Owners also read where each one can run and how many people use it |",
    "| `GET /api/plugins/<pluginId>/people` | Owner + API version `1.3` | Whether the plugin is on for each person and whether they have finished setup. Personal messages and values stay private |",
    "| `POST /api/plugins/<pluginId>/setup` | User session + API version `1.6` | Send `{}` to check your saved settings again. Returns `SetupStatus` |",
    "| `POST /api/plugins/<pluginId>/check` | Owner + API version `1.3` | Ask a plugin again what is left to do on the Controller or beside one server |",
    "| `GET /api/plugin-catalog` | Owner + API version `1.2` | List the plugins published on npm and, with API version `1.3`, in the GitHub organizations that an owner added |",
    "| `GET /api/plugin-sources`, `POST /api/plugin-sources`, `PUT /api/plugin-sources/<organization>`, `DELETE /api/plugin-sources/<organization>` | Owner + API version `1.3` | List where plugins come from; add a GitHub organization with its token, give it another token, and remove it |",
    "| `POST /api/plugins/stage` | Owner, with API version `1.2` for a listed plugin | Check a package without running it, and list where it can run |",
    "| `POST /api/plugins/add` | Owner + API version `1.2` | Trust, pin, place and turn on a staged package as one change |",
    "| `POST /api/plugins/<pluginId>/grants`, `DELETE /api/plugins/<pluginId>/grants` | User session | Retired. Both return HTTP 410 and change nothing |",
    "| `POST /api/v1/calls` | Session + API version | Invoke an authorized plugin operation |",
    "| `GET /api/v1/operations`, `GET /api/v1/availability`, `GET /api/v1/assignment` | Session + API version | Discover usable operations, target availability, and effective assignments |",
    "| `GET /api/v1/agents`, `POST /api/v1/changes` | Session / Owner + API version | Inspect Agents and apply owner changes (`agent.approve`, `agent.revoke`, `agent.tags`, `reach.confirm`, `plugin.place`, `placement.confirm`, policy bindings) |",
    "| `GET /api/v1/sessions`, `POST /api/v1/sessions/mark-revoked` | Session + API version | Track ended T3 Code server pairings and mark revoked stock sessions |",
    "| `GET /api/v1/jobs/<instanceId>/records` | Session + API version | Inspect durable background job occurrence history |",
    "| `GET /api/v1/signing-key` | Public, API version `1.4` | The public key that outside services check [signed calls](signed-calls.md) with |",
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
    "order: 14",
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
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
}
