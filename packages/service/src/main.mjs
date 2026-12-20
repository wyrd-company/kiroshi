// Starts the Kiroshi service from its runtime configuration: checks the origin, loads the signing
// identity, selects and verifies the build, and then listens. With staging controls it also
// answers a loopback control listener that the release routine's transition check uses to hold
// each start and interval open.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";

import { resolveCombinedAgent } from "./agent/config.mjs";
import { selectBuild } from "./builds.mjs";
import { resolveSignIn } from "./extensions/config.mjs";
import { loadIdentity, restrictDirectory } from "./identity.mjs";
import { asksForFingerprint, desktopOrigin, isLoopbackHost } from "./origin.mjs";
import { createFrontendServer } from "./server.mjs";
import { packageInfo } from "./version.mjs";

export const DEFAULT_ORIGIN = "http://127.0.0.1:3780";

/** An error in the configuration the operator gave. */
export class ConfigurationError extends Error {}

const parseAddress = (value, name) => {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/u.exec(value ?? "");
  const port = Number(match?.[2]);
  if (!match || port > 65535) throw new ConfigurationError(`${name} must be host:port, such as 127.0.0.1:3780, not ${JSON.stringify(value)}.`);
  return { host: match[1].replace(/^\[|\]$/gu, ""), port };
};

/**
 * Resolves the runtime configuration from options and environment variables. Every value is a
 * path, address or flag; the service reads no secret from its configuration.
 */
export function resolveConfiguration(options, env = process.env) {
  const pick = (name, variable) => options[name] ?? env[variable];
  const state = pick("state", "KIROSHI_STATE");
  if (!state) throw new ConfigurationError("Set --state or KIROSHI_STATE to the folder that keeps the signing key and builds.");
  let origin;
  try {
    origin = desktopOrigin(pick("origin", "KIROSHI_ORIGIN") ?? DEFAULT_ORIGIN);
  } catch (error) {
    throw new ConfigurationError(`--origin: ${error.message}`);
  }
  const defaultPort = origin.port || (origin.protocol === "https:" ? "443" : "80");
  const listen = parseAddress(pick("listen", "KIROSHI_LISTEN") ?? `${origin.hostname}:${defaultPort}`, "--listen");
  const cert = pick("tls-cert", "KIROSHI_TLS_CERT");
  const key = pick("tls-key", "KIROSHI_TLS_KEY");
  if (Boolean(cert) !== Boolean(key)) throw new ConfigurationError("Pass both --tls-cert and --tls-key, or neither.");
  const staging = options["staging-control"] ? parseAddress(options["staging-control"], "--staging-control") : null;
  if (staging && !isLoopbackHost(staging.host)) throw new ConfigurationError("--staging-control must listen on a loopback address.");
  if (options["hold-listen"] && !staging) throw new ConfigurationError("--hold-listen needs --staging-control, which releases it.");
  let signIn;
  try {
    signIn = resolveSignIn(pick, origin);
  } catch (error) {
    throw new ConfigurationError(error.message);
  }
  let combinedAgent;
  try {
    combinedAgent = resolveCombinedAgent(pick, state, origin, signIn);
  } catch (error) {
    throw new ConfigurationError(error.message);
  }
  return {
    state: resolve(state),
    build: pick("build", "KIROSHI_BUILD") ? resolve(pick("build", "KIROSHI_BUILD")) : null,
    rollback: Boolean(options.rollback),
    origin,
    listen,
    tls: cert ? { certFile: resolve(cert), keyFile: resolve(key) } : null,
    pluginBundles: pick("plugin-bundles", "KIROSHI_PLUGIN_BUNDLES") ? resolve(pick("plugin-bundles", "KIROSHI_PLUGIN_BUNDLES")) : null,
    staging,
    holdListen: Boolean(options["hold-listen"]),
    signIn,
    combinedAgent,
  };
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
export async function startService(configuration, { log = () => {}, connector, discover, resolver, agentOptions = {}, localAgentOptions = {}, jobOptions = {}, workerLimits = {}, connectionExecutor = null, clock = Date.now } = {}) {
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
    const { createExtensions } = await import("./extensions/index.mjs");
    extensions = createExtensions({
      state: configuration.state,
      origin: configuration.origin,
      listen: configuration.listen,
      boundAddress: () => service?.server?.address?.() ?? null,
      settings: configuration.signIn,
      combined: Boolean(configuration.combinedAgent),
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
  service = createFrontendServer({ folder: selected.folder, build: selected.id, knownGood: selected.knownGood, identity, origin: configuration.origin, pluginBundles: configuration.pluginBundles, tls, log, extensions });
  log("ready", {
    version: pkg.version,
    ...(pkg.bundledFrontend.provenance ? { provenance: pkg.bundledFrontend.provenance } : {}),
    origin: configuration.origin.origin,
    fingerprint: identity.fingerprint,
    approval: asksForFingerprint(configuration.origin) ? "Desktop asks the user to compare this fingerprint" : "loopback: Desktop trusts the origin without a fingerprint prompt",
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
