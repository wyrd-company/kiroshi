// Configuration resolution for standalone Kiroshi Agents and combined-mode local Agents.
// Loads only Node.js built-ins and local origin validation so configuration errors are reported
// cleanly before any network activity or store mutation.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { checkPrivate } from "../extensions/store.mjs";
import { desktopOrigin, isLoopbackHost } from "../origin.mjs";

export const AGENT_STORE = "agent";
const DEFAULT_HEARTBEAT_MS = 15_000;

function readEnrollCode(codeOption, fileOption) {
  if (codeOption && fileOption) throw new Error("Pass either --enroll-code or --enroll-code-file, not both.");
  if (fileOption) {
    const file = resolve(fileOption);
    checkPrivate(file);
    const code = readFileSync(file, "utf8").trim();
    if (!code) throw new Error(`${file} is empty.`);
    return code;
  }
  return codeOption ?? null;
}

function parseServerUrl(value, flagName) {
  if (!value) throw new Error(`Set ${flagName} to the URL of the T3 Code server this Agent runs alongside.`);
  const parsed = URL.parse(value);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.port === "0") {
    throw new Error(`${flagName} must be an http or https URL without credentials, not ${JSON.stringify(value)}.`);
  }
  return parsed.href.replace(/\/$/u, "");
}

function parseControllerOrigin(value) {
  if (!value) throw new Error("Set --controller or KIROSHI_CONTROLLER_ORIGIN to the Kiroshi Controller's origin.");
  const origin = desktopOrigin(value);
  if (origin.protocol !== "https:" && !isLoopbackHost(origin.hostname)) {
    throw new Error(`--controller ${origin.origin} would carry Agent authentication and pairings over plain HTTP beyond loopback. Use an https Controller origin, or http only on loopback.`);
  }
  return origin;
}

function parseHeartbeatMs(value) {
  if (value === undefined) return DEFAULT_HEARTBEAT_MS;
  const parsed = Number(value);
  if (!/^\d+$/u.test(String(value)) || parsed < 50 || parsed > 300_000) {
    throw new Error(`--heartbeat-ms must be an integer from 50 to 300000, not ${JSON.stringify(value)}.`);
  }
  return parsed;
}

/** Resolves configuration for `kiroshi-service agent`. */
export function resolveAgentConfiguration(options, env = process.env) {
  const pick = (name, variable) => options[name] ?? env[variable];
  const state = pick("state", "KIROSHI_AGENT_STATE") ?? env.KIROSHI_STATE;
  if (!state) throw new Error("Set --state or KIROSHI_AGENT_STATE to the Agent's private state folder.");
  const controller = parseControllerOrigin(pick("controller", "KIROSHI_CONTROLLER_ORIGIN"));
  const server = parseServerUrl(pick("server", "KIROSHI_SERVER_URL"), "--server");
  const enrollCode = readEnrollCode(pick("enroll-code", "KIROSHI_ENROLL_CODE"), pick("enroll-code-file", "KIROSHI_ENROLL_CODE_FILE"));
  const caCert = pick("ca-cert", "KIROSHI_CA_CERT");
  const heartbeatMs = parseHeartbeatMs(pick("heartbeat-ms", "KIROSHI_AGENT_HEARTBEAT_MS"));
  return {
    state: resolve(state),
    controller,
    server,
    enrollCode,
    caCertFile: caCert ? resolve(caCert) : null,
    heartbeatMs,
    enrollOnly: Boolean(options["enroll-only"]),
  };
}

/**
 * Resolves combined-mode local Agent configuration for `kiroshi-service serve`, or returns null
 * when running Controller-only mode.
 */
export function resolveCombinedAgent(pick, stateDir, origin, signIn) {
  const serverText = pick("agent-server", "KIROSHI_AGENT_SERVER");
  const stateText = pick("agent-state", "KIROSHI_AGENT_STATE");
  const enrollCodeText = pick("agent-enroll-code", "KIROSHI_AGENT_ENROLL_CODE");
  const enrollFileText = pick("agent-enroll-code-file", "KIROSHI_AGENT_ENROLL_CODE_FILE");
  if (!serverText) {
    if (stateText || enrollCodeText || enrollFileText) {
      throw new Error("--agent-state and --agent-enroll-code require --agent-server to run combined mode.");
    }
    return null;
  }
  if (!signIn) {
    throw new Error("--agent-server requires Kiroshi sign-in (--oidc-issuer) to run combined mode.");
  }
  const server = parseServerUrl(serverText, "--agent-server");
  if (new URL(server).origin === origin.origin) {
    throw new Error("--agent-server cannot point at this Kiroshi Controller's own origin.");
  }
  const root = resolve(stateDir);
  const agentState = stateText ? resolve(stateText) : join(root, AGENT_STORE);
  if (agentState === root || agentState === join(root, "controller")) {
    throw new Error("--agent-state must be separate from the Controller state folder.");
  }
  const enrollCode = readEnrollCode(enrollCodeText, enrollFileText);
  return {
    state: agentState,
    controller: origin,
    server,
    enrollCode,
  };
}
