// Starts the Kiroshi service from its runtime configuration: loads and validates layered
// YAML/env/CLI configuration, checks the origin, loads the signing identity, selects and
// verifies the build, resolves configured secrets, and then listens.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";

import { resolveAgentFromLayered, resolveCombinedAgentFromLayered } from "./agent/config.mjs";
import { AGENT_KEY_FILE } from "./agent/store.mjs";
import { selectBuild } from "./builds.mjs";
import { ConfigValidationError, createSecretProvider, loadLayeredConfig, parseDurationMs } from "./config/index.mjs";
import { resolveSignInFromLayered } from "./extensions/config.mjs";
import { loadIdentity, restrictDirectory } from "./identity.mjs";
import { asksForFingerprint, desktopOrigin, isLoopbackHost } from "./origin.mjs";
import { createFrontendServer } from "./server.mjs";
import { packageInfo } from "./version.mjs";

export const DEFAULT_ORIGIN = "http://127.0.0.1:3780";

/** An error in the configuration the operator gave. */
export class ConfigurationError extends Error {
  constructor(message, issues = null) {
    super(message);
    this.name = "ConfigurationError";
    if (issues) this.issues = issues;
  }
}

const sourceOf = (provenance, path) => provenance?.get(path) ?? "config";

const parseAddress = (value, path, provenance) => {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/u.exec(value ?? "");
  const port = Number(match?.[2]);
  if (!match || port > 65535) {
    throw new ConfigValidationError({
      path,
      source: sourceOf(provenance, path),
      message: `must be host:port, such as 127.0.0.1:3780, not ${JSON.stringify(value)}.`,
    });
  }
  return { host: match[1].replace(/^\[|\]$/gu, ""), port };
};

function wrapConfigError(error) {
  if (error instanceof ConfigurationError) return error;
  if (error instanceof ConfigValidationError) return new ConfigurationError(error.message, error.issues);
  return new ConfigurationError(error.message);
}

/**
 * The OpenBao/Vault connection for the secrets that owners enter: the top-level one, when it has a
 * login that belongs to its server. An address alone, such as an exported `BAO_ADDR`, is none.
 */
const storedSecretsVault = ({ config: { vault }, vaultMeta }) =>
  vault.auth && vaultMeta.topServer !== null && vaultMeta.topAuthBoundServer === vaultMeta.topServer ? vault : null;

/**
 * Validates and builds the Controller / combined runtime configuration from a pre-loaded
 * layered configuration object without resolving any external secrets.
 */
export function resolveServiceFromLayered(loaded, { rollback = false, forbidLocalAgent = false } = {}) {
  const { config, provenance } = loaded;
  if (!config.state) {
    throw new ConfigurationError(
      "state [config]: Set state (--state or KIROSHI_STATE) to the folder that keeps the signing key and builds.",
      [{ path: "state", source: "config", message: "Set state (--state or KIROSHI_STATE) to the folder that keeps the signing key and builds." }],
    );
  }
  let origin;
  try {
    origin = desktopOrigin(config.origin ?? DEFAULT_ORIGIN);
  } catch (error) {
    throw new ConfigurationError(
      `origin [${sourceOf(provenance, "origin")}]: ${error.message}`,
      [{ path: "origin", source: sourceOf(provenance, "origin"), message: error.message }],
    );
  }
  const defaultPort = origin.port || (origin.protocol === "https:" ? "443" : "80");
  let listen;
  try {
    listen = parseAddress(config.listen ?? `${origin.hostname}:${defaultPort}`, "listen", provenance);
  } catch (error) {
    throw wrapConfigError(error);
  }

  const tlsCfg = config.tls ?? {};
  const cert = tlsCfg.cert;
  const key = tlsCfg.key;
  if (Boolean(cert) !== Boolean(key)) {
    const src = cert ? sourceOf(provenance, "tls.cert") : sourceOf(provenance, "tls.key");
    throw new ConfigurationError(
      `tls [${src}]: Pass both tls.cert (--tls-cert) and tls.key (--tls-key), or neither.`,
      [{ path: "tls", source: src, message: "Pass both tls.cert (--tls-cert) and tls.key (--tls-key), or neither." }],
    );
  }

  const stagingCfg = config.staging ?? {};
  let staging = null;
  if (stagingCfg.control) {
    try {
      staging = parseAddress(stagingCfg.control, "staging.control", provenance);
    } catch (error) {
      throw wrapConfigError(error);
    }
    if (!isLoopbackHost(staging.host)) {
      const src = sourceOf(provenance, "staging.control");
      throw new ConfigurationError(
        `staging.control [${src}]: must listen on a loopback address.`,
        [{ path: "staging.control", source: src, message: "must listen on a loopback address." }],
      );
    }
  }
  const holdListen = Boolean(stagingCfg["hold-listen"]);
  if (holdListen && !staging) {
    const src = sourceOf(provenance, "staging.hold-listen");
    throw new ConfigurationError(
      `staging.hold-listen [${src}]: needs staging.control (--staging-control), which releases it.`,
      [{ path: "staging.hold-listen", source: src, message: "needs staging.control (--staging-control), which releases it." }],
    );
  }

  let signIn;
  try {
    signIn = resolveSignInFromLayered(loaded, origin);
  } catch (error) {
    throw wrapConfigError(error);
  }

  const agentCfg = config.agent ?? {};
  if (forbidLocalAgent && (agentCfg.server || agentCfg.state)) {
    const offending = agentCfg.server ? "agent.server" : "agent.state";
    const src = sourceOf(provenance, offending);
    throw new ConfigurationError(
      `${offending} [${src}]: role "controller" does not run a local Agent. Omit agent.* settings or use role "combined".`,
      [{ path: offending, source: src, message: 'role "controller" does not run a local Agent. Omit agent.* settings or use role "combined".' }],
    );
  }

  let combinedAgent = null;
  if (!forbidLocalAgent) {
    try {
      combinedAgent = resolveCombinedAgentFromLayered(loaded, config.state, origin, signIn);
    } catch (error) {
      throw wrapConfigError(error);
    }
  }

  return {
    role: config.role ?? "combined",
    state: resolve(config.state),
    build: config.build ? resolve(config.build) : null,
    rollback: Boolean(rollback),
    origin,
    listen,
    tls: cert ? { certFile: resolve(cert), keyFile: resolve(key) } : null,
    pluginBundles: config["plugin-bundles"] ? resolve(config["plugin-bundles"]) : null,
    staging,
    holdListen,
    signIn,
    vault: storedSecretsVault(loaded),
    combinedAgent,
    layered: loaded,
  };
}

/**
 * Validates the complete effective configuration for `config validate` and `config show`
 * (matching the effective `role` without reading secrets, executing helpers, or contacting Vault).
 */
export function validateEffectiveConfiguration(loaded) {
  const role = loaded.config.role ?? "combined";
  if (role === "agent") {
    try {
      resolveAgentFromLayered(loaded);
    } catch (error) {
      throw wrapConfigError(error);
    }
  } else {
    resolveServiceFromLayered(loaded, { forbidLocalAgent: role === "controller" });
  }
  const sup = loaded.config.supervisor ?? {};
  for (const key of ["ready-timeout", "stop-timeout", "backoff-base", "backoff-max", "restart-window"]) {
    if (sup[key] !== undefined && parseDurationMs(sup[key]) === null) {
      const path = `supervisor.${key}`;
      const src = sourceOf(loaded.provenance, path);
      throw new ConfigurationError(`${path} [${src}]: invalid duration ${JSON.stringify(sup[key])}.`, [
        { path, source: src, message: `invalid duration ${JSON.stringify(sup[key])}.` },
      ]);
    }
  }
  return loaded;
}

/**
 * Resolves the runtime configuration from CLI options, environment variables, and YAML files.
 * Never reads secret files, executes credential helpers, or contacts OpenBao/Vault.
 */
export function resolveConfiguration(options = {}, env = process.env, loadOpts = {}) {
  const { rollback, ...configCliOptions } = options;
  const skipDefaultDiscovery =
    loadOpts.skipDefaultDiscovery ??
    (env !== process.env && !loadOpts.systemConfigPath && !loadOpts.homeDir && !options.config && !env?.KIROSHI_CONFIG);
  let loaded;
  try {
    loaded = loadLayeredConfig({
      cliOptions: configCliOptions,
      env,
      skipDefaultDiscovery,
      ...loadOpts,
    });
  } catch (error) {
    throw wrapConfigError(error);
  }
  return resolveServiceFromLayered(loaded, {
    rollback: Boolean(rollback),
    forbidLocalAgent: Boolean(loadOpts.forbidLocalAgent),
  });
}

const readBody = (request) =>
  new Promise((done) => {
    request.resume();
    request.on("end", done);
  });

function startControl(service, address, release, log) {
  // `watch` names one open watch stream from GET /watches; without it a stall applies to all.
  const routes = {
    "GET /status": () => service.status(),
    "GET /requests": () => service.requests,
    "GET /watches": () => service.watches(),
    "POST /listen": () => release(),
    "POST /watches/end": () => ({ ended: service.endWatches() }),
    "POST /watches/hold": () => service.holdWatches(),
    "POST /watches/release": () => ({ answered: service.releaseWatches() }),
    "POST /watches/stall": (query) => ({ stalled: service.stallWatches(true, query.get("watch")) }),
    "POST /watches/resume": (query) => ({ resumed: service.stallWatches(false, query.get("watch")) }),
  };
  const control = createServer(async (request, response) => {
    await readBody(request);
    const url = new URL(request.url, "http://control");
    const route = routes[`${request.method} ${url.pathname}`];
    if (!route) {
      response.writeHead(404).end();
      return;
    }
    try {
      const value = (await route(url.searchParams)) ?? { ok: true };
      response.writeHead(200, { "Content-Type": "application/json" }).end(`${JSON.stringify(value)}\n`);
    } catch (error) {
      response.writeHead(409, { "Content-Type": "application/json" }).end(`${JSON.stringify({ error: error.message })}\n`);
    }
  });
  return new Promise((done, reject) => {
    control.once("error", reject);
    control.listen(address.port, address.host, () => {
      log("staging-control", { host: address.host, port: control.address().port });
      done(control);
    });
  });
}

/**
 * Starts the service. Resolves once it listens, or once the staging control listens when
 * `holdListen` is set. Returns the running service, its identity and a `stop()` function.
 * `connector` and `discover` replace the extension component's T3 Code and identity provider
 * clients in tests.
 */
export async function startService(
  configuration,
  {
    log = () => {},
    connector,
    discover,
    resolver,
    agentOptions = {},
    localAgentOptions = {},
    jobOptions = {},
    workerLimits = {},
    connectionExecutor = null,
    readStdin,
    vaultClientFactory,
    clock = Date.now,
  } = {},
) {
  restrictDirectory(configuration.state);
  const identity = loadIdentity(configuration.state);
  const pkg = packageInfo();
  const bundledBuild = pkg.bundledFrontend.available
    ? { distDir: pkg.bundledFrontend.distDir, version: pkg.version, provenance: pkg.bundledFrontend.provenance }
    : null;
  const selected = selectBuild(configuration.state, { build: configuration.build, rollback: configuration.rollback, bundledBuild });
  const tls = configuration.tls ? { cert: readFileSync(configuration.tls.certFile), key: readFileSync(configuration.tls.keyFile) } : null;
  // The extension component and its packages load only when sign-in is configured.
  let service = null;
  let extensions = null;
  let localAgent = null;
  if (configuration.signIn) {
    const clientSecretProvider = configuration.signIn.oidc.clientSecretSource
      ? createSecretProvider(configuration.signIn.oidc.clientSecretSource, {
          name: "oidc.client-secret",
          clock,
          ...(readStdin ? { readStdin } : {}),
          ...(vaultClientFactory ? { vaultClientFactory } : {}),
        })
      : null;
    const { createExtensions } = await import("./extensions/index.mjs");
    extensions = createExtensions({
      state: configuration.state,
      identity,
      origin: configuration.origin,
      listen: configuration.listen,
      boundAddress: () => service?.server?.address?.() ?? null,
      settings: configuration.signIn,
      clientSecretProvider,
      vault: configuration.vault,
      combined: Boolean(configuration.combinedAgent),
      localAgentKeyFile: configuration.combinedAgent ? join(configuration.combinedAgent.state, AGENT_KEY_FILE) : null,
      agentOptions,
      jobOptions,
      workerLimits,
      connectionExecutor,
      clock,
      log,
      connector,
      discover,
      resolver,
    });
    try {
      await extensions.initialize();
    } catch (error) {
      await extensions.close().catch(() => {});
      throw error;
    }
  }
  service = createFrontendServer({
    folder: selected.folder,
    build: selected.id,
    knownGood: selected.knownGood,
    identity,
    origin: configuration.origin,
    pluginBundles: configuration.pluginBundles,
    tls,
    log,
    extensions,
  });
  log("ready", {
    version: pkg.version,
    ...(pkg.bundledFrontend.provenance ? { provenance: pkg.bundledFrontend.provenance } : {}),
    origin: configuration.origin.origin,
    fingerprint: identity.fingerprint,
    approval: asksForFingerprint(configuration.origin)
      ? "Desktop asks the user to compare this fingerprint"
      : "loopback: Desktop trusts the origin without a fingerprint prompt",
    build: selected.id,
    files: selected.files,
    knownGood: selected.knownGood,
    change: selected.change,
    instance: service.instance,
    signIn: configuration.signIn ? { issuer: configuration.signIn.oidc.issuer, redirectUri: configuration.signIn.oidc.redirectUri } : "off",
    combinedMode: Boolean(configuration.combinedAgent),
  });
  let control = null;
  let listening = null;
  const startCombinedAgent = async (address) => {
    if (!configuration.combinedAgent || localAgent) return;
    const { startAgent } = await import("./agent/runtime.mjs");
    const host = address.address === "::" ? "[::1]" : "127.0.0.1";
    const scheme = tls ? "wss" : "ws";
    try {
      localAgent = await startAgent(configuration.combinedAgent, {
        reach: ["controller", "agent"],
        connectUrl: `${scheme}://${host}:${address.port}/ws/agent`,
        hostHeader: configuration.origin.host,
        tlsOptions: tls ? { ca: tls.cert, servername: configuration.origin.hostname } : {},
        connector,
        listen: configuration.listen,
        boundAddress: () => service?.server?.address?.() ?? null,
        resolver,
        retryInitialEnroll: true,
        workerLimits,
        connectionExecutor,
        ...(readStdin ? { readStdin } : {}),
        ...(vaultClientFactory ? { vaultClientFactory } : {}),
        log,
        ...localAgentOptions,
      });
    } catch (error) {
      // Keep the Controller serving its signed frontend if local Agent startup fails unexpectedly.
      log("combined-agent-start-failed", { message: error.message });
    }
  };
  // The state records the new build only once the listener is bound, so a start that fails leaves
  // the builds a restart or rollback serves as they were.
  const listen = () => {
    listening ??= service.listen(configuration.listen.host, configuration.listen.port).then(async (address) => {
      const recorded = selected.activate();
      log("activated", { build: recorded.active, knownGood: recorded.knownGood, change: selected.change });
      await startCombinedAgent(address);
      return address;
    });
    return listening.then((address) => ({ listening: true, port: address.port }));
  };
  try {
    if (configuration.staging) control = await startControl(service, configuration.staging, listen, log);
    if (configuration.holdListen) log("holding", { reason: "waiting for POST /listen on the staging control" });
    else await listen();
  } catch (error) {
    await localAgent?.stop().catch(() => {});
    await extensions?.close().catch(() => {});
    await service.close().catch(() => {});
    if (control) await new Promise((done) => control.close(() => done()));
    throw error;
  }
  return {
    service,
    identity,
    build: selected,
    control,
    listening: () => listening,
    extensions,
    localAgent: () => localAgent,
    async stop() {
      await localAgent?.stop();
      await extensions?.close();
      await service.close();
      if (control) await new Promise((done) => control.close(() => done()));
    },
  };
}
