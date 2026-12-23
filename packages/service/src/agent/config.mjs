// Configuration resolution for standalone Kiroshi Agents and combined-mode local Agents.
// Loads only configuration validation and origin checks; never reads secret files, executes
// credential helpers, or contacts OpenBao/Vault during configuration resolution.
import { join, resolve } from "node:path";

import { ConfigValidationError, loadLayeredConfig } from "../config/index.mjs";
import { desktopOrigin, isLoopbackHost } from "../origin.mjs";

export const AGENT_STORE = "agent";

const sourceOf = (provenance, path) => provenance?.get(path) ?? "config";

function validateServerUrl(value, path, provenance) {
  if (!value) {
    throw new ConfigValidationError({
      path,
      source: sourceOf(provenance, path),
      message: `set ${path} (--agent-server) to the URL of the T3 Code server this Agent runs alongside.`,
    });
  }
  const parsed = URL.parse(value);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.port === "0") {
    throw new ConfigValidationError({
      path,
      source: sourceOf(provenance, path),
      message: `must be an http or https URL without credentials, not ${JSON.stringify(value)}.`,
    });
  }
  return parsed.href.replace(/\/$/u, "");
}

function validateControllerOrigin(value, path, provenance) {
  if (!value) {
    throw new ConfigValidationError({
      path,
      source: sourceOf(provenance, path),
      message: `set ${path} (--agent-controller) to the Kiroshi Controller's origin.`,
    });
  }
  let origin;
  try {
    origin = desktopOrigin(value);
  } catch (error) {
    throw new ConfigValidationError({
      path,
      source: sourceOf(provenance, path),
      message: error.message,
    });
  }
  if (origin.protocol !== "https:" && !isLoopbackHost(origin.hostname)) {
    throw new ConfigValidationError({
      path,
      source: sourceOf(provenance, path),
      message: `${origin.origin} would carry Agent authentication and pairings over plain HTTP beyond loopback. Use an https Controller origin, or http only on loopback.`,
    });
  }
  return origin;
}

/** Resolves standalone Agent configuration from a pre-loaded layered config object. */
export function resolveAgentFromLayered(loaded, { enrollOnly = false } = {}) {
  const { config, provenance } = loaded;
  if (!config.agent?.state && !config.state && loaded.defaultAgentState) {
    // Written back so `config show` and the supervisor see the folder the Agent uses.
    config.agent = { ...config.agent, state: loaded.defaultAgentState };
    provenance?.set("agent.state", "default");
  }
  const agent = config.agent ?? {};
  const statePath = agent.state ?? config.state;
  if (!statePath) {
    throw new ConfigValidationError({
      path: "state",
      source: "config",
      message: "set state (--state / KIROSHI_STATE) or agent.state (--agent-state / KIROSHI_AGENT_STATE) to the Agent's private state folder.",
    });
  }
  const controller = validateControllerOrigin(agent.controller, "agent.controller", provenance);
  const server = validateServerUrl(agent.server, "agent.server", provenance);
  const caCertFile = agent["ca-cert"] ? resolve(agent["ca-cert"]) : null;
  return {
    state: resolve(statePath),
    // Compared by path, because the supervisor passes the default folder to its child as an explicit --state.
    defaultState: Boolean(loaded.defaultAgentState) && resolve(statePath) === resolve(loaded.defaultAgentState),
    controller,
    server,
    enrollCodeSource: agent["enroll-code"] ?? null,
    caCertFile,
    enrollOnly: Boolean(enrollOnly),
    layered: loaded,
  };
}

/** Resolves configuration for `kiroshi-service agent` from CLI options, env, and config files. */
export function resolveAgentConfiguration(options = {}, env = process.env, loadOpts = {}) {
  const { "enroll-only": enrollOnly, "retry-enroll": _retryEnroll, ...configCliOptions } = options;
  const skipDefaultDiscovery =
    loadOpts.skipDefaultDiscovery ??
    (env !== process.env && !loadOpts.systemConfigPath && !loadOpts.homeDir && !options.config && !env?.KIROSHI_CONFIG);
  const loaded = loadLayeredConfig({
    cliOptions: configCliOptions,
    env,
    skipDefaultDiscovery,
    ...loadOpts,
  });
  return resolveAgentFromLayered(loaded, { enrollOnly: Boolean(enrollOnly) });
}

/**
 * Resolves combined-mode local Agent configuration from a pre-loaded layered config object,
 * or returns null when running Controller-only mode.
 */
export function resolveCombinedAgentFromLayered(loaded, stateDir, origin, signIn) {
  const { config, provenance } = loaded;
  const agent = config.agent ?? {};
  const serverText = agent.server;
  const stateText = agent.state;
  const enrollCodeSource = agent["enroll-code"] ?? null;
  if (!serverText) {
    if (stateText || enrollCodeSource) {
      const path = stateText ? "agent.state" : "agent.enroll-code";
      throw new ConfigValidationError({
        path,
        source: sourceOf(provenance, path),
        message: "agent.state and agent.enroll-code require agent.server (--agent-server) to run combined mode.",
      });
    }
    return null;
  }
  if (!signIn) {
    throw new ConfigValidationError({
      path: "agent.server",
      source: sourceOf(provenance, "agent.server"),
      message: "agent.server (--agent-server) requires Kiroshi sign-in (oidc.issuer / --oidc-issuer) to run combined mode.",
    });
  }
  const server = validateServerUrl(serverText, "agent.server", provenance);
  if (new URL(server).origin === origin.origin) {
    throw new ConfigValidationError({
      path: "agent.server",
      source: sourceOf(provenance, "agent.server"),
      message: "agent.server (--agent-server) cannot point at this Kiroshi Controller's own origin.",
    });
  }
  const root = resolve(stateDir);
  const agentState = stateText ? resolve(stateText) : join(root, AGENT_STORE);
  if (agentState === root || agentState === join(root, "controller")) {
    throw new ConfigValidationError({
      path: "agent.state",
      source: sourceOf(provenance, "agent.state"),
      message: "agent.state (--agent-state) must be separate from the Controller state folder.",
    });
  }
  return {
    state: agentState,
    controller: origin,
    server,
    enrollCodeSource,
  };
}
