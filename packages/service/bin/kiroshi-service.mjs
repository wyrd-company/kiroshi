#!/usr/bin/env node
// kiroshi-service: serves a Kiroshi frontend build to T3 Code Desktop as signed assets.
// See ../README.md for operator instructions.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { loadIdentity } from "../src/identity.mjs";
import { ConfigurationError, resolveConfiguration, startService } from "../src/main.mjs";

const USAGE = `Usage:
  kiroshi-service serve --state <dir> [--build <dist> | --rollback] [--origin <url>]
                        [--listen <host:port>] [--tls-cert <pem> --tls-key <pem>]
                        [--plugin-bundles <dir>] [--staging-control <host:port> [--hold-listen]]
                        [--oidc-issuer <url> --oidc-client-id <id> [--oidc-client-secret-file <file>]
                         [--oidc-redirect-uri <url>] [--owners <json array>]
                         [--pairing-origins <json array>] [--session-ttl <seconds>]]
  kiroshi-service fingerprint --state <dir>
  kiroshi-service status --state <dir>

Environment: KIROSHI_STATE, KIROSHI_BUILD, KIROSHI_ORIGIN, KIROSHI_LISTEN, KIROSHI_TLS_CERT,
KIROSHI_TLS_KEY, KIROSHI_PLUGIN_BUNDLES, KIROSHI_OIDC_ISSUER, KIROSHI_OIDC_CLIENT_ID,
KIROSHI_OIDC_CLIENT_SECRET_FILE, KIROSHI_OIDC_REDIRECT_URI, KIROSHI_OWNERS,
KIROSHI_PAIRING_ORIGINS, KIROSHI_SESSION_TTL.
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
