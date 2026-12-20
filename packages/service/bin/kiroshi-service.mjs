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
                              [--keychain <file>]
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
  const controllerOrigin = options.controller ?? process.env.KIROSHI_CONTROLLER_ORIGIN;
  const adapterId = options["adapter-id"] ?? process.env.KIROSHI_ADAPTER_ID;
  const keychainFile = options.keychain ?? process.env.KIROSHI_KEYCHAIN_FILE;
  if (!controllerOrigin || !adapterId) fail(2, "Set --controller and --adapter-id (or KIROSHI_CONTROLLER_ORIGIN and KIROSHI_ADAPTER_ID).");
  const { createCodexStdioAdapter, createFileKeychain, createOsKeychain } = await import("../src/mcp/index.mjs");
  const keychain = keychainFile ? createFileKeychain(keychainFile) : createOsKeychain();
  const adapter = createCodexStdioAdapter({
    controllerOrigin,
    adapterId,
    keychain,
    threadId: process.env.T3CODE_THREAD_ID ?? "",
  });
  await adapter.loadSession();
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
