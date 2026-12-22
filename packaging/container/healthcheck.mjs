#!/usr/bin/env node
// Container HEALTHCHECK helper for ghcr.io/wyrd-company/kiroshi.
// Reads PID 1's actual CLI arguments from /proc/1/cmdline so health checks evaluate the exact
// same `--config` / `-c` / CLI / env configuration stack as the running service (including custom
// listener ports, TLS, or Agent role).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SUBCOMMANDS = new Set(["run", "serve", "agent"]);
const SKIP_BOOLEAN_FLAGS = new Set([
  "--rollback",
  "--enroll-only",
  "--retry-enroll",
  "--oidc-client-secret-stdin",
  "--agent-enroll-code-stdin",
]);

/**
 * Extracts configuration CLI arguments passed to the running `kiroshi-service` process from a
 * `/proc/1/cmdline` argv array, returning `{ subcommand, configArgs }`.
 */
export function extractConfigArgsFromCmdline(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { subcommand: "run", configArgs: [] };
  }
  let subIdx = -1;
  for (let i = 1; i < argv.length; i += 1) {
    if (SUBCOMMANDS.has(argv[i])) {
      subIdx = i;
      break;
    }
  }
  if (subIdx === -1) {
    return { subcommand: "run", configArgs: [] };
  }
  const subcommand = argv[subIdx];
  const rawTail = argv.slice(subIdx + 1);
  const configArgs = [];
  for (const arg of rawTail) {
    if (arg === "--") break;
    if (SKIP_BOOLEAN_FLAGS.has(arg)) continue;
    configArgs.push(arg);
  }
  return { subcommand, configArgs };
}

function readProcCmdline(cmdlinePath) {
  try {
    const raw = readFileSync(cmdlinePath, "utf8");
    return raw.split("\0").filter((entry) => entry.length > 0);
  } catch {
    return [];
  }
}

function defaultExecConfigShow(configArgs, env) {
  const out = execFileSync("kiroshi-service", ["config", "show", "--json", ...configArgs], {
    encoding: "utf8",
    env,
  });
  return JSON.parse(out).config;
}

function defaultProbeHttp(url) {
  const mod = url.startsWith("https:") ? https : http;
  return new Promise((done) => {
    const req = mod.get(url, { rejectUnauthorized: false, timeout: 4_000 }, (res) => {
      res.resume();
      done(res.statusCode === 200);
    });
    req.on("timeout", () => {
      req.destroy();
      done(false);
    });
    req.on("error", () => done(false));
  });
}

/** Evaluates container health against PID 1's effective runtime configuration. Returns true if healthy. */
export async function runHealthcheck({
  cmdlinePath = "/proc/1/cmdline",
  env = process.env,
  execConfigShow = defaultExecConfigShow,
  probeHttp = defaultProbeHttp,
  fileExists = existsSync,
} = {}) {
  const argv = readProcCmdline(cmdlinePath);
  const { subcommand, configArgs } = extractConfigArgsFromCmdline(argv);
  const hasExplicitRole = configArgs.some((arg) => arg === "--role" || arg.startsWith("--role="));
  const effectiveArgs = subcommand === "agent" && !hasExplicitRole ? ["--role", "agent", ...configArgs] : configArgs;
  let cfg;
  try {
    cfg = execConfigShow(effectiveArgs, env);
  } catch {
    return false;
  }
  const role = subcommand === "agent" ? "agent" : (cfg.role || "combined");
  if (role === "agent") {
    const stateDir = cfg.agent?.state || cfg.state || "/var/lib/kiroshi";
    return Boolean(fileExists(join(stateDir, "agent-key.pem")));
  }
  let host = "127.0.0.1";
  let port = "3780";
  if (typeof cfg.listen === "string" && cfg.listen.includes(":")) {
    const colon = cfg.listen.lastIndexOf(":");
    const rawHost = cfg.listen.slice(0, colon);
    port = cfg.listen.slice(colon + 1);
    if (rawHost === "[::1]" || rawHost === "::1") host = "[::1]";
  } else if (typeof cfg.origin === "string") {
    const parsed = URL.parse(cfg.origin);
    if (parsed) {
      port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    }
  }
  const protocol = cfg.tls?.cert ? "https" : "http";
  return probeHttp(`${protocol}://${host}:${port}/healthz`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runHealthcheck()
    .then((ok) => process.exit(ok ? 0 : 1))
    .catch(() => process.exit(1));
}
