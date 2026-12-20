#!/usr/bin/env node
// kiroshi-service: serves a Kiroshi frontend build to T3 Code Desktop as signed assets.
// See ../README.md for operator instructions.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { resolveAgentConfiguration } from "../src/agent/config.mjs";
import { loadEd25519Identity } from "../src/agent/crypto.mjs";
import { AGENT_KEY_FILE } from "../src/agent/store.mjs";
import { loadIdentity } from "../src/identity.mjs";
import { ConfigurationError, resolveConfiguration, startService } from "../src/main.mjs";

const USAGE = `Usage:
  kiroshi-service serve --state <dir> [--build <dist> | --rollback] [--origin <url>]
                        [--listen <host:port>] [--tls-cert <pem> --tls-key <pem>]
                        [--plugin-bundles <dir>] [--staging-control <host:port> [--hold-listen]]
                        [--oidc-issuer <url> --oidc-client-id <id> [--oidc-client-secret-file <file>]
                         [--oidc-redirect-uri <url>] [--owners <json array>]
                         [--pairing-origins <json array>] [--session-ttl <seconds>]
                         [--agent-server <url> [--agent-state <dir>]
                          [--agent-enroll-code <code> | --agent-enroll-code-file <file>]]]
  kiroshi-service agent --state <dir> --controller <origin> --server <url>
                        [--enroll-code <code> | --enroll-code-file <file>]
                        [--ca-cert <pem>] [--enroll-only]
  kiroshi-service mcp-adapter --controller <origin> --adapter-id <id>
                              [--keychain <file>] [--request-tools <json>]
                              [--ttl-ms <ms>] [--wait-approval-ms <ms>]
                              [--renew] [--renew-only]
  kiroshi-service mcp-adapter store-registration --adapter-id <id>
                              [--keychain <file>] [--token-file <file>]
  kiroshi-service fingerprint --state <dir>
  kiroshi-service status --state <dir>

Environment: KIROSHI_STATE, KIROSHI_BUILD, KIROSHI_ORIGIN, KIROSHI_LISTEN, KIROSHI_TLS_CERT,
KIROSHI_TLS_KEY, KIROSHI_PLUGIN_BUNDLES, KIROSHI_OIDC_ISSUER, KIROSHI_OIDC_CLIENT_ID,
KIROSHI_OIDC_CLIENT_SECRET_FILE, KIROSHI_OIDC_REDIRECT_URI, KIROSHI_OWNERS,
KIROSHI_PAIRING_ORIGINS, KIROSHI_SESSION_TTL, KIROSHI_AGENT_SERVER, KIROSHI_AGENT_STATE,
KIROSHI_AGENT_ENROLL_CODE, KIROSHI_AGENT_ENROLL_CODE_FILE, KIROSHI_CONTROLLER_ORIGIN,
KIROSHI_SERVER_URL, KIROSHI_ENROLL_CODE, KIROSHI_ENROLL_CODE_FILE, KIROSHI_CA_CERT.
Options override them.
`;

const log = (event, fields = {}) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
const fail = (code, message) => {
  process.stderr.write(`kiroshi-service: ${message}\n`);
  process.exit(code);
};

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      state: { type: "string" },
      build: { type: "string" },
      rollback: { type: "boolean" },
      origin: { type: "string" },
      listen: { type: "string" },
      "tls-cert": { type: "string" },
      "tls-key": { type: "string" },
      "plugin-bundles": { type: "string" },
      "staging-control": { type: "string" },
      "hold-listen": { type: "boolean" },
      "oidc-issuer": { type: "string" },
      "oidc-client-id": { type: "string" },
      "oidc-client-secret-file": { type: "string" },
      "oidc-redirect-uri": { type: "string" },
      owners: { type: "string" },
      "pairing-origins": { type: "string" },
      "session-ttl": { type: "string" },
      "agent-server": { type: "string" },
      "agent-state": { type: "string" },
      "agent-enroll-code": { type: "string" },
      "agent-enroll-code-file": { type: "string" },
      controller: { type: "string" },
      server: { type: "string" },
      "enroll-code": { type: "string" },
      "enroll-code-file": { type: "string" },
      "ca-cert": { type: "string" },
      "enroll-only": { type: "boolean" },
      "adapter-id": { type: "string" },
      keychain: { type: "string" },
      "token-file": { type: "string" },
      "request-tools": { type: "string" },
      "ttl-ms": { type: "string" },
      "wait-approval-ms": { type: "string" },
      renew: { type: "boolean" },
      "renew-only": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
} catch (error) {
  fail(2, `${error.message}\n\n${USAGE}`);
}
const { values: options, positionals } = parsed;
const command = positionals[0];
if (options.help || !command) {
  process.stdout.write(USAGE);
  process.exit(options.help ? 0 : 2);
}

const state = options.state ?? process.env.KIROSHI_STATE;
if (command === "fingerprint" || command === "status") {
  if (!state) fail(2, "Set --state or KIROSHI_STATE.");
  try {
    if (command === "fingerprint" && existsSync(join(state, AGENT_KEY_FILE))) {
      const identity = loadEd25519Identity(join(state, AGENT_KEY_FILE), { create: false });
      process.stdout.write(`fingerprint: ${identity.fingerprint}\npublic key: ${identity.publicKey}\n`);
      process.exit(0);
    }
    const identity = loadIdentity(state, { create: false });
    if (command === "fingerprint") {
      process.stdout.write(`fingerprint: ${identity.fingerprint}\npublic key: ${identity.publicKey}\n`);
    } else {
      let builds = null;
      try {
        builds = JSON.parse(readFileSync(join(state, "builds", "current.json"), "utf8"));
      } catch {}
      process.stdout.write(`${JSON.stringify({ fingerprint: identity.fingerprint, builds }, null, 2)}\n`);
    }
    process.exit(0);
  } catch (error) {
    fail(3, error.message);
  }
}
if (command === "mcp-adapter") {
  const subcommand = positionals[1];
  const adapterId = options["adapter-id"] ?? process.env.KIROSHI_ADAPTER_ID;
  const keychainFile = options.keychain ?? process.env.KIROSHI_KEYCHAIN_FILE;
  const { createCodexStdioAdapter, createFileKeychain, createOsKeychain } = await import("../src/mcp/index.mjs");
  const keychain = keychainFile ? createFileKeychain(keychainFile) : createOsKeychain();

  if (subcommand === "store-registration") {
    if (!adapterId) fail(2, "Set --adapter-id or KIROSHI_ADAPTER_ID.");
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
      controllerOrigin: options.controller ?? process.env.KIROSHI_CONTROLLER_ORIGIN ?? "http://127.0.0.1:3780",
      adapterId,
      keychain,
      threadId: "",
    });
    await setupAdapter.saveRegistrationToken(rawToken);
    process.stderr.write(`${JSON.stringify({ event: "registration-stored", adapterId, keychain: keychain.kind })}\n`);
    process.exit(0);
  }

  const controllerOrigin = options.controller ?? process.env.KIROSHI_CONTROLLER_ORIGIN;
  if (!controllerOrigin || !adapterId) fail(2, "Set --controller and --adapter-id (or KIROSHI_CONTROLLER_ORIGIN and KIROSHI_ADAPTER_ID).");

  const adapter = createCodexStdioAdapter({
    controllerOrigin,
    adapterId,
    keychain,
    threadId: process.env.T3CODE_THREAD_ID ?? "",
  });

  const existing = await adapter.loadSession();
  const rawTools = options["request-tools"] ?? process.env.KIROSHI_MCP_TOOLS;
  const rawTtl = options["ttl-ms"] ?? process.env.KIROSHI_MCP_TTL_MS;
  const ttlMs = rawTtl !== undefined ? Number(rawTtl) : undefined;
  if (rawTtl !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
    fail(2, "--ttl-ms must be a positive number.");
  }

  if (!existing && rawTools !== undefined) {
    let parsedTools;
    try {
      parsedTools = JSON.parse(rawTools);
    } catch {
      fail(2, "--request-tools must be a JSON array of { pluginId, tool } entries.");
    }
    const rawWait = options["wait-approval-ms"] ?? process.env.KIROSHI_MCP_WAIT_APPROVAL_MS;
    const waitMs = rawWait !== undefined ? Number(rawWait) : 120_000;
    const approval = await adapter.ensureApprovedSession({
      tools: parsedTools,
      ttlMs,
      timeoutMs: Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 120_000,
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
  } else if (existing && (options.renew || options["renew-only"] || process.env.KIROSHI_MCP_RENEW === "1")) {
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
  let agentConfig;
  try {
    agentConfig = resolveAgentConfiguration(options);
  } catch (error) {
    fail(2, error.message);
  }
  const { startAgent } = await import("../src/agent/runtime.mjs");
  let runningAgent;
  try {
    runningAgent = await startAgent(agentConfig, { log });
  } catch (error) {
    fail(3, error.message);
  }
  if (agentConfig.enrollOnly) {
    await runningAgent.stop();
    process.exit(0);
  }
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      log("stopping", { signal });
      runningAgent.stop().then(() => {
        log("stopped");
        process.exit(0);
      });
    });
  }
} else {
if (command !== "serve") fail(2, `Unknown command ${command}.\n\n${USAGE}`);

let configuration;
try {
  configuration = resolveConfiguration(options);
} catch (error) {
  if (error instanceof ConfigurationError) fail(2, error.message);
  throw error;
}
let running;
try {
  running = await startService(configuration, { log });
} catch (error) {
  fail(3, error.message);
}
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log("stopping", { signal });
    running.stop().then(() => {
      log("stopped");
      process.exit(0);
    });
  });
}
}
