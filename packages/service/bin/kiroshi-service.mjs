#!/usr/bin/env node
// kiroshi / kiroshi-service: serves a Kiroshi frontend build to T3 Code Desktop as signed
// assets, runs Kiroshi Controller / Agent / combined roles, provides the Codex MCP stdio
// adapter, supervises single-instance installations, and validates/inspects runtime config.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { resolveAgentFromLayered } from "../src/agent/config.mjs";
import { loadEd25519Identity } from "../src/agent/crypto.mjs";
import { AGENT_KEY_FILE } from "../src/agent/store.mjs";
import {
  buildConfigCliOptionDefs,
  ConfigValidationError,
  formatConfigShowJson,
  formatConfigShowYaml,
  loadLayeredConfig,
  parseDurationMs,
} from "../src/config/index.mjs";
import { loadIdentity } from "../src/identity.mjs";
import {
  ConfigurationError,
  resolveServiceFromLayered,
  startService,
  validateEffectiveConfiguration,
} from "../src/main.mjs";
import { readSupervisorStatus, runSupervisor, startSupervised, stopSupervised } from "../src/supervisor.mjs";
import { packageInfo } from "../src/version.mjs";

const USAGE = `Usage:
  kiroshi run [--config <file>] [--role combined|controller|agent] [--state <dir>] [options...]
  kiroshi serve [--config <file>] [--state <dir>] [--build <dist> | --rollback] [--origin <url>]
                [--listen <host:port>] [--tls-cert <pem> --tls-key <pem>] [--plugin-bundles <dir>]
                [--oidc-issuer <url> --oidc-client-id <id> [--oidc-client-secret-file <file> |
                 --oidc-client-secret-command <json> | --oidc-client-secret-vault-path <path>
                 --oidc-client-secret-vault-key <key> | --oidc-client-secret-stdin]
                 [--oidc-redirect-uri <url>] [--owners <json array>]
                 [--pairing-origins <json array>] [--session-ttl <duration>]
                 [--agent-server <url> [--agent-state <dir>] [--agent-enroll-code-* ...]]]
  kiroshi agent [--config <file>] [--state <dir>] [--agent-controller <origin>]
                [--agent-server <url>] [--agent-ca-cert <pem>]
                [--agent-enroll-code-file <file> | --agent-enroll-code-command <json> |
                 --agent-enroll-code-vault-path <path> --agent-enroll-code-vault-key <key> |
                 --agent-enroll-code-stdin] [--enroll-only] [--retry-enroll]
  kiroshi config validate [--config <file>] [options...] [--json]
  kiroshi config show [--config <file>] [options...] [--json]
  kiroshi supervise start|run|stop|status [--config <file>] [--state <dir>]
                [--role combined|controller|agent] [--supervisor-ready-timeout <duration>]
                [--supervisor-stop-timeout <duration>] [--supervisor-backoff-base <duration>]
                [--supervisor-backoff-max <duration>] [--supervisor-max-restarts <n>]
                [--supervisor-restart-window <duration>] [-- <service args...>]
  kiroshi mcp-adapter [--config <file>] [--mcp-adapter-controller <origin>]
                [--mcp-adapter-adapter-id <id>] [--mcp-adapter-keychain <file>]
                [--request-tools <json>] [--mcp-adapter-ttl <duration>]
                [--mcp-adapter-wait-approval <duration>] [--renew] [--renew-only]
  kiroshi mcp-adapter store-registration [--config <file>] [--mcp-adapter-adapter-id <id>]
                [--mcp-adapter-keychain <file>] [--token-file <file>]
  kiroshi fingerprint [--config <file>] [--state <dir>]
  kiroshi status [--config <file>] [--state <dir>]
  kiroshi version [--json]

Configuration precedence (lowest to highest):
  1. Built-in defaults
  2. System file (/etc/kiroshi/config.yml)
  3. User file ($XDG_CONFIG_HOME/kiroshi/config.yml or ~/.config/kiroshi/config.yml)
  4. Environment variables (KIROSHI_*; aliases BAO_ADDR/VAULT_ADDR, BAO_TOKEN/VAULT_TOKEN)
  5. CLI flags

Pass --config <file> (-c <file>) or set KIROSHI_CONFIG to replace default file discovery.
Literal secrets are never accepted as CLI flags; use file, vault, command, or --<secret>-stdin.
`;

const CONFIG_USAGE = `Usage:
  kiroshi config validate [--config <file>] [options...] [--json]
  kiroshi config show [--config <file>] [options...] [--json]

Commands:
  validate  Validate configuration files, environment variables, CLI flags, and effective rules
            without executing credential helpers, reading secret files, or contacting OpenBao/Vault.
  show      Print the effective merged configuration with source layers and redact direct secret
            values and inline Vault credentials as <redacted>.

Examples:
  kiroshi config validate --config /etc/kiroshi/config.yml
  kiroshi config show --config /etc/kiroshi/config.yml --json
`;

const log = (event, fields = {}) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
const fail = (code, message) => {
  process.stderr.write(`kiroshi: ${message}\n`);
  process.exit(code);
};

// Split pass-through child arguments after `--` before parseArgs for `supervise`.
const rawArgs = process.argv.slice(2);
const dashDashIndex = rawArgs.indexOf("--");
const cliArgs = dashDashIndex === -1 ? rawArgs : rawArgs.slice(0, dashDashIndex);
const passthroughArgs = dashDashIndex === -1 ? [] : rawArgs.slice(dashDashIndex + 1);

const configOptionDefs = buildConfigCliOptionDefs();

let parsed;
try {
  parsed = parseArgs({
    args: cliArgs,
    allowPositionals: true,
    options: {
      ...configOptionDefs,
      // Meta-options
      config: { type: "string", short: "c" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      json: { type: "boolean" },
      "no-color": { type: "boolean" },
      // Per-invocation command action flags
      rollback: { type: "boolean" },
      "enroll-only": { type: "boolean" },
      "retry-enroll": { type: "boolean" },
      "token-file": { type: "string" },
      "request-tools": { type: "string" },
      renew: { type: "boolean" },
      "renew-only": { type: "boolean" },
    },
  });
} catch (error) {
  fail(2, `${error.message}\n\n${USAGE}`);
}
const { values: options, positionals } = parsed;
const command = positionals[0];

if (options.version || command === "version") {
  const info = packageInfo();
  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      name: info.name,
      version: info.version,
      node: process.versions.node,
      frontend: info.bundledFrontend.available ? { bundled: true, provenance: info.bundledFrontend.provenance } : { bundled: false },
      notices: {
        license: Boolean(info.notices.licenseFile),
        notice: Boolean(info.notices.noticeFile),
      },
    }, null, 2)}\n`);
  } else {
    process.stdout.write(`${info.name} ${info.version}\n`);
  }
  process.exit(0);
}

if (command === "config" && options.help) {
  process.stdout.write(CONFIG_USAGE);
  process.exit(0);
}

if (options.help || !command) {
  process.stdout.write(USAGE);
  process.exit(options.help ? 0 : 2);
}

function loadCliConfig(env = process.env) {
  return loadLayeredConfig({
    cliOptions: options,
    env,
    skipDefaultDiscovery: false,
  });
}

async function runAgentCommand(loaded, env = process.env) {
  let agentConfig;
  try {
    agentConfig = resolveAgentFromLayered(loaded, { enrollOnly: Boolean(options["enroll-only"]) });
  } catch (error) {
    fail(2, error.message);
  }
  const { startAgent } = await import("../src/agent/runtime.mjs");
  const retryInitialEnroll = Boolean(options["retry-enroll"] || env.KIROSHI_SUPERVISED === "1");
  let runningAgent = null;
  let keepAlive = null;
  let stopping = false;
  let pendingSignal = null;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    if (keepAlive) clearInterval(keepAlive);
    log("stopping", { signal });
    Promise.resolve(runningAgent?.stop()).then(() => {
      log("stopped");
      process.exit(0);
    });
  };
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      if (runningAgent) shutdown(signal);
      else pendingSignal = signal;
    });
  }
  try {
    runningAgent = await startAgent(agentConfig, { log, retryInitialEnroll });
  } catch (error) {
    fail(3, error.message);
  }
  if (pendingSignal) {
    shutdown(pendingSignal);
    return;
  }
  if (agentConfig.enrollOnly) {
    await runningAgent.stop();
    process.exit(0);
  }
  keepAlive = setInterval(() => {}, 60_000);
}

async function runServeCommand(loaded, { forbidLocalAgent = false } = {}) {
  let configuration;
  try {
    configuration = resolveServiceFromLayered(loaded, {
      rollback: Boolean(options.rollback),
      forbidLocalAgent,
    });
  } catch (error) {
    if (error instanceof ConfigurationError || error instanceof ConfigValidationError) fail(2, error.message);
    throw error;
  }
  let running = null;
  let stopping = false;
  let pendingSignal = null;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    log("stopping", { signal });
    Promise.resolve(running?.stop()).then(() => {
      log("stopped");
      process.exit(0);
    });
  };
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      if (running) shutdown(signal);
      else pendingSignal = signal;
    });
  }
  try {
    running = await startService(configuration, { log });
  } catch (error) {
    fail(3, error.message);
  }
  if (pendingSignal) {
    shutdown(pendingSignal);
  }
}

if (command === "config") {
  const subcommand = positionals[1];
  if (!subcommand || !["validate", "show"].includes(subcommand)) {
    fail(2, `Unknown config subcommand ${JSON.stringify(subcommand ?? "")}.\n\n${CONFIG_USAGE}`);
  }
  let loaded;
  try {
    loaded = loadCliConfig(process.env);
    validateEffectiveConfiguration(loaded);
  } catch (error) {
    const issues = error?.issues ?? [{ path: "", source: "config", message: error.message }];
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ valid: false, errors: issues }, null, 2)}\n`);
      process.exit(2);
    }
    fail(2, error.message);
  }
  if (subcommand === "validate") {
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ valid: true, role: loaded.config.role, files: loaded.files }, null, 2)}\n`);
    } else {
      const loadedPaths = loaded.files.filter((f) => f.loaded).map((f) => f.path);
      const sourceNote = loadedPaths.length > 0 ? ` (${loadedPaths.join(", ")})` : "";
      process.stdout.write(`Configuration is valid (role=${loaded.config.role})${sourceNote}.\n`);
    }
    process.exit(0);
  }
  if (subcommand === "show") {
    if (options.json) {
      process.stdout.write(`${formatConfigShowJson(loaded)}\n`);
    } else {
      process.stdout.write(formatConfigShowYaml(loaded));
    }
    process.exit(0);
  }
}

let loaded;
try {
  loaded = loadCliConfig(process.env);
} catch (error) {
  fail(2, error.message);
}

const effectiveState =
  loaded.config.role === "agent"
    ? (loaded.config.agent?.state ?? loaded.config.state ?? loaded.defaultAgentState)
    : (loaded.config.state ??
      loaded.config.agent?.state ??
      // `kiroshi agent` needs no role setting, so its fingerprint is found without one too.
      (command === "fingerprint" && existsSync(join(loaded.defaultAgentState ?? "", AGENT_KEY_FILE)) ? loaded.defaultAgentState : undefined));

if (command === "fingerprint" || command === "status") {
  if (!effectiveState) fail(2, "Set state (--state, KIROSHI_STATE, or config.yml).");
  try {
    if (command === "fingerprint" && existsSync(join(effectiveState, AGENT_KEY_FILE))) {
      const identity = loadEd25519Identity(join(effectiveState, AGENT_KEY_FILE), { create: false });
      process.stdout.write(`fingerprint: ${identity.fingerprint}\npublic key: ${identity.publicKey}\n`);
      process.exit(0);
    }
    const info = packageInfo();
    const identity = loadIdentity(effectiveState, { create: false });
    if (command === "fingerprint") {
      process.stdout.write(`fingerprint: ${identity.fingerprint}\npublic key: ${identity.publicKey}\n`);
    } else {
      let builds = null;
      try {
        builds = JSON.parse(readFileSync(join(effectiveState, "builds", "current.json"), "utf8"));
      } catch {}
      process.stdout.write(`${JSON.stringify({
        version: info.version,
        fingerprint: identity.fingerprint,
        builds,
        ...(info.bundledFrontend.provenance ? { provenance: info.bundledFrontend.provenance } : {}),
      }, null, 2)}\n`);
    }
    process.exit(0);
  } catch (error) {
    fail(3, error.message);
  }
} else if (command === "supervise") {
  const subcommand = positionals[1];
  if (!subcommand || !["start", "run", "stop", "status"].includes(subcommand)) {
    fail(2, "Usage: kiroshi supervise <start|run|stop|status> [--config <file>] [--state <dir>] ...");
  }
  if (!effectiveState) fail(2, "Set state (--state, KIROSHI_STATE, or config.yml).");
  const role = loaded.config.role ?? "combined";
  const sup = loaded.config.supervisor ?? {};
  const readyTimeoutMs = parseDurationMs(sup["ready-timeout"] ?? "30s") ?? 30_000;
  const stopTimeoutMs = parseDurationMs(sup["stop-timeout"] ?? "5s") ?? 5_000;
  const backoffBaseMs = parseDurationMs(sup["backoff-base"] ?? "250ms") ?? 250;
  const backoffMaxMs = parseDurationMs(sup["backoff-max"] ?? "5s") ?? 5_000;
  const maxRestarts = sup["max-restarts"] ?? 5;
  const restartWindowMs = parseDurationMs(sup["restart-window"] ?? "60s") ?? 60_000;
  const explicitFile = loaded.files.find((f) => f.kind === "explicit" && f.loaded)?.path ?? null;

  if (subcommand === "status") {
    process.stdout.write(`${JSON.stringify(readSupervisorStatus(effectiveState), null, 2)}\n`);
    process.exit(0);
  }
  if (subcommand === "stop") {
    try {
      const result = await stopSupervised(effectiveState, { timeoutMs: stopTimeoutMs + 2_000 });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exit(0);
    } catch (error) {
      fail(3, error.message);
    }
  }
  if (subcommand === "start") {
    try {
      const status = await startSupervised({
        stateDir: effectiveState,
        role,
        configFile: explicitFile,
        childArgs: passthroughArgs,
        readyTimeoutMs,
        stopTimeoutMs,
        backoffBaseMs,
        backoffMaxMs,
        maxRestarts,
        restartWindowMs,
      });
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      process.exit(0);
    } catch (error) {
      fail(3, error.message);
    }
  }
  if (subcommand === "run") {
    try {
      const code = await runSupervisor({
        stateDir: effectiveState,
        role,
        configFile: explicitFile,
        childArgs: passthroughArgs,
        readyTimeoutMs,
        stopTimeoutMs,
        backoffBaseMs,
        backoffMaxMs,
        maxRestarts,
        restartWindowMs,
        log,
      });
      process.exit(code);
    } catch (error) {
      fail(3, error.message);
    }
  }
} else if (command === "run") {
  const role = loaded.config.role ?? "combined";
  if (role === "agent") {
    await runAgentCommand(loaded, process.env);
  } else if (role === "controller") {
    await runServeCommand(loaded, { forbidLocalAgent: true });
  } else {
    await runServeCommand(loaded, { forbidLocalAgent: false });
  }
} else if (command === "mcp-adapter") {
  const subcommand = positionals[1];
  const mcpCfg = loaded.config["mcp-adapter"] ?? {};
  const adapterId = mcpCfg["adapter-id"];
  const keychainFile = mcpCfg.keychain;
  const { createCodexStdioAdapter, createFileKeychain, createOsKeychain } = await import("../src/mcp/index.mjs");
  const keychain = keychainFile ? createFileKeychain(keychainFile) : createOsKeychain();

  if (subcommand === "store-registration") {
    if (!adapterId) fail(2, "Set mcp-adapter.adapter-id (--mcp-adapter-adapter-id or KIROSHI_MCP_ADAPTER_ADAPTER_ID).");
    const tokenFile = options["token-file"];
    let rawToken = "";
    if (tokenFile) {
      rawToken = readFileSync(tokenFile, "utf8").trim();
    } else {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      rawToken = Buffer.concat(chunks).toString("utf8").trim();
    }
    if (!rawToken) fail(2, "Provide the adapter registration token via --token-file or stdin (never argv).");
    const setupAdapter = createCodexStdioAdapter({
      controllerOrigin: mcpCfg.controller ?? "http://127.0.0.1:3780",
      adapterId,
      keychain,
      threadId: "",
    });
    await setupAdapter.saveRegistrationToken(rawToken);
    process.stderr.write(`${JSON.stringify({ event: "registration-stored", adapterId, keychain: keychain.kind })}\n`);
    process.exit(0);
  }

  const controllerOrigin = mcpCfg.controller;
  if (!controllerOrigin || !adapterId) {
    fail(2, "Set mcp-adapter.controller and mcp-adapter.adapter-id (--mcp-adapter-controller and --mcp-adapter-adapter-id).");
  }

  const adapter = createCodexStdioAdapter({
    controllerOrigin,
    adapterId,
    keychain,
    threadId: process.env.T3CODE_THREAD_ID ?? "",
  });

  const existing = await adapter.loadSession();
  const rawTools = options["request-tools"];
  const ttlMs = mcpCfg.ttl ? parseDurationMs(mcpCfg.ttl) : undefined;
  const waitMs = parseDurationMs(mcpCfg["wait-approval"] ?? "2m") ?? 120_000;

  if (!existing && rawTools !== undefined) {
    let parsedTools;
    try {
      parsedTools = JSON.parse(rawTools);
    } catch {
      fail(2, "--request-tools must be a JSON array of { pluginId, tool } entries.");
    }
    const approval = await adapter.ensureApprovedSession({
      tools: parsedTools,
      ttlMs,
      timeoutMs: waitMs,
      onPending(request) {
        process.stderr.write(
          `${JSON.stringify({
            event: "approval-requested",
            requestId: request.requestId,
            environmentId: request.environmentId,
            threadId: request.threadId,
            proposedExpiresAt: request.proposedExpiresAt,
          })}\n`,
        );
      },
    });
    if (approval.status === "approved") {
      process.stderr.write(
        `${JSON.stringify({
          event: "session-approved",
          sessionId: approval.session.sessionId,
          expiresAt: approval.session.expiresAt,
          approvedExpiresAt: approval.session.approvedExpiresAt,
        })}\n`,
      );
    } else if (approval.status === "denied" || approval.status === "expired" || approval.status === "timeout") {
      fail(3, `Thread session approval ${approval.status}.`);
    } else {
      fail(3, `Thread session approval failed: ${approval.response?.body?.error?.message ?? "unknown error"}`);
    }
  } else if (existing && (options.renew || options["renew-only"])) {
    const renewed = await adapter.renewSession({ ttlMs });
    if (renewed.status !== 200) {
      fail(3, `Thread session renewal failed: ${renewed.body?.error?.message ?? renewed.status}`);
    }
    process.stderr.write(
      `${JSON.stringify({
        event: "session-renewed",
        sessionId: renewed.body.sessionId,
        expiresAt: renewed.body.expiresAt,
        approvedExpiresAt: renewed.body.approvedExpiresAt,
      })}\n`,
    );
    if (options["renew-only"]) process.exit(0);
  } else if (options["renew-only"]) {
    fail(3, "No active thread session found in keychain to renew.");
  }

  const handle = adapter.attachStdio(process.stdin, process.stdout);
  process.stdin.on("end", () => {
    handle.close();
    process.exit(0);
  });
} else if (command === "agent") {
  await runAgentCommand(loaded, process.env);
} else if (command === "serve") {
  await runServeCommand(loaded, { forbidLocalAgent: false });
} else {
  fail(2, `Unknown command ${command}.\n\n${USAGE}`);
}
