// The extension component: Kiroshi sign-in, sessions, pairings and the event WebSocket, which the
// service loads only when sign-in is configured. It answers the paths Desktop never forwards as
// frontend assets, so the signed frontend and its watch stream are served exactly as without it.
import { join } from "node:path";

import { availability } from "@wyrd-company/kiroshi-service-contract";

import { localRuntime } from "../agent/crypto.mjs";
import { createSecretProvider } from "../config/index.mjs";
import { createConnections, createHostOperations, createOperationDispatcher, createPluginManager } from "../plugins/index.mjs";
import { createNpmCatalog } from "../plugins/npm-catalog.mjs";
import { createWorkerHost } from "../runtime/worker-host.mjs";
import { createAccounts } from "./accounts.mjs";
import { createPluginAdding, takeBackUnfinished } from "./adding.mjs";
import { AGENT_WS_PATH, createAgents } from "./agents.mjs";
import { createApi } from "./api.mjs";
import { createPluginChecks } from "./checks.mjs";
import { createConfiguration } from "./configuration.mjs";
import { createControllerUi } from "./controller-ui.mjs";
import { createEvents, EVENTS_PATH } from "./events.mjs";
import { createFrontendActivation, placedBeside } from "./frontend-activation.mjs";
import { createJobScheduler } from "./jobs.mjs";
import { createPairingPolicy } from "./pairing-policy.mjs";
import { createPairings } from "./pairings.mjs";
import { createSetup } from "./setup.mjs";
import { createSignIn } from "./signin.mjs";
import { acquireStoreLock, privateDirectory } from "./store.mjs";
import { createPluginSources } from "./plugin-sources.mjs";
import { createStoredSecrets } from "./stored-secrets.mjs";
import { createTriggerRunner } from "./triggers.mjs";
import { createPluginUpdates } from "./updates.mjs";

/** The folder in the service state that holds the Controller's accounts, sessions and pairings. */
export const CONTROLLER_STORE = "controller";

/**
 * - `state` is the service's state folder, `identity` its signing identity and `origin` its external origin.
 * - `settings` comes from resolveSignIn.
 * - `vault` is the OpenBao/Vault connection for secrets that owners enter, or null to keep them here.
 * - `connector` and `discover` replace the T3 Code and identity provider clients in tests.
 */
export function createExtensions({
  state,
  identity,
  origin,
  listen = null,
  boundAddress = () => null,
  settings,
  clientSecretProvider = null,
  vault = null,
  combined = false,
  localAgentKeyFile = null,
  agentOptions = {},
  jobOptions = {},
  workerLimits = {},
  connectionExecutor = null,
  clock = Date.now,
  log = () => {},
  connector,
  discover,
  resolver,
}) {
  const dir = privateDirectory(join(state, CONTROLLER_STORE));
  const storeLock = acquireStoreLock(dir);
  try {
  // Before anything reads the records.
  takeBackUnfinished(dir);
  const secretSource = settings.oidc.clientSecretSource ?? (settings.oidc.clientSecretFile ? { kind: "file", file: settings.oidc.clientSecretFile } : null);
  const resolvedSecretProvider = clientSecretProvider ?? (secretSource ? createSecretProvider(secretSource, { name: "oidc.client-secret", clock }) : null);
  // The plugin manager starts after configuration, which reads its schemas only when it answers a request.
  let plugins;
  const configuration = createConfiguration({ dir, log, manifestSchemas: () => plugins.configurationSchemas(), installed: () => plugins.listInstalledPlugins().map(({ pluginId }) => pluginId) });
  const accounts = createAccounts({
    dir,
    issuer: settings.oidc.issuer,
    owners: settings.owners,
    ttlMs: settings.sessionTtlMs,
    clock,
    latestBaseRevision: () => configuration.latestBaseRevision(),
    signedIn: (userId) => setup.signedIn(userId),
    log,
  });
  const signIn = createSignIn({
    oidc: { ...settings.oidc, clientSecretProvider: resolvedSecretProvider },
    origin,
    accounts,
    log,
    ...(discover ? { discover } : {}),
  });
  const pairingPolicy = createPairingPolicy({ origin, listen, boundAddress, allowedOrigins: settings.pairingOrigins ?? [], ...(resolver ? { resolver } : {}) });
  const agents = createAgents({ state, dir, origin, accounts, configuration, combined, localAgentKeyFile, removePlugin: (user, placement) => adding.remove(user, placement), saveVersion: (placement, part) => adding.saveVersion(placement, part), log, ...agentOptions });
  const pairings = createPairings({ dir, policy: pairingPolicy, agents, log, ...(connector ? { connector } : {}) });
  const events = createEvents({ origin, accounts, pairings, agents, log });
  const controllerWorkerHost = createWorkerHost({
    role: "controller",
    storeDir: join(dir, "worker-host"),
    target: { kind: "controller" },
    limits: workerLimits,
    log,
  });
  const controllerRuntime = localRuntime();
  plugins = createPluginManager({
    storeDir: join(dir, "plugins"),
    controllerRuntime,
    workerHost: controllerWorkerHost,
    reach: combined ? ["controller", "agent"] : ["controller"],
    configurationConflicts: (manifest) => configuration.pinConflicts(manifest),
    log,
  });
  const setup = createSetup({ plugins, configuration, workerHost: controllerWorkerHost, events, log });
  const secrets = createStoredSecrets({ vault, log });
  const connections = createConnections({
    dir,
    secrets,
    manifestOf: (pluginId) => plugins.getInstalledPlugin(pluginId)?.pinned.manifest ?? null,
    pairingPolicy,
    log,
  });
  const hostOperations = createHostOperations({
    dir,
    pairings,
    connections,
    pairingPolicy,
    connectionExecutor,
    setupChanged: setup.refresh,
    dataChanged: events.notifyDataChanged,
    readSettings: ({ userId, pluginId, baseRevision }) => configuration.effectiveSettings(userId === undefined ? null : accounts.user(userId), baseRevision, pluginId),
    sharedUserName: accounts.sharedName,
    identity,
    accountOf: accounts.user,
    verifiedEmail: accounts.verifiedEmail,
    clock,
    log,
  });
  const dispatcher = createOperationDispatcher({
    accounts,
    configuration,
    pairings,
    agents,
    pluginManager: plugins,
    controllerWorkerHost,
    hostOperations,
    clock,
    log,
  });
  const jobs = createJobScheduler({
    dir,
    accounts,
    pairings,
    agents,
    plugins,
    dispatcher,
    clock,
    tickIntervalMs: jobOptions.tickIntervalMs ?? 1_000,
    storeLockHeld: true,
    log,
  });
  const triggers = createTriggerRunner({
    dir,
    accounts,
    pairings,
    agents,
    events,
    plugins,
    dispatcher,
    clock,
    log,
  });
  pairings.attachEvents(events);
  agents.attach({ pairings, events, plugins, dispatcher });
  const adding = createPluginAdding({ dir, plugins, agents, configuration, clock, log });
  adding.recover();
  const unsubConfigAvailability = configuration.onPersonalChange((userId, { plugins: now }, { plugins: before }, checked) => {
    const turnedOn = Object.keys(now).filter((pluginId) => now[pluginId].enabled && before[pluginId]?.enabled !== true);
    for (const id of turnedOn) if (!checked.includes(id)) setup.refreshPerson(id, userId);
    const model = agents.getControllerModel();
    for (const agent of model.agents.filter(({ state }) => state !== "revoked")) {
      const placed = placedBeside(model, agent);
      if (turnedOn.some((pluginId) => placed.has(pluginId))) pairings.allowAgain(userId, agent.server.environmentId);
    }
    events.notifyAvailabilityChanged(userId);
    events.notifyConfigurationChanged(userId);
  });
  const unsubBasePublish = configuration.onBasePublish((base, previous) => {
    setup.teamChanged(base, previous);
    // An add or update commits placement after its base. Compare settings once both are in place.
    queueMicrotask(() => agents.syncToolSettings());
    events.notifyConfigurationChanged();
    events.notifyAvailabilityChanged();
  });
  const sources = createPluginSources({ dir, npm: createNpmCatalog({ clock, controllerRuntime }), secrets, controllerRuntime, clock, log });
  const updates = createPluginUpdates({ plugins, catalogOf: sources.catalogOf, changed: (pluginId) => events.notifyPluginChanged(pluginId, "update_changed"), clock, log });
  const checks = createPluginChecks({ plugins, agents, workerHost: controllerWorkerHost, changed: (pluginId) => events.notifyPluginChanged(pluginId, "check_changed"), log });
  const unsubPlugins = plugins.onPluginChanged((pluginId, change) => {
    setup.refresh(pluginId);
    events.notifyPluginChanged(pluginId, change);
  });
  const unsubTrustAvailability = plugins.onTrustRevoked?.((pluginId, version) => {
    if (plugins.getInstalledPlugin(pluginId)?.version === version) setup.refresh(pluginId);
    events.notifyAvailabilityChanged(null, { force: true });
  });
  const frontendActivation = createFrontendActivation({
    plugins,
    agents,
    pairings,
    configuration,
    dispatcher,
  });
  events.attachAvailabilityProvider((user) => {
    const model = agents.getControllerModel(user.userId);
    const enabled = dispatcher.getUserEnabled(user.userId);
    const userPairings = pairings.contractPairingsForUser(user.userId);
    return availability(model, enabled, userPairings);
  });
  events.attachDataReader(({ userId }) => {
    let on;
    return { pairings: pairings.contractPairingsForUser(userId), isOn: (pluginId) => (on ??= configuration.isEnabledFor(userId))(pluginId) };
  });
  events.attachConfigurationProvider((user) => {
    const { effective, session, personal } = configuration.get(user, configuration.latestBaseRevision());
    return { baseRevision: effective.baseRevision, latestBaseRevision: session.latestBaseRevision, personalRevision: personal.revision };
  });
  const api = createApi({
    origin,
    identity,
    callbackHost: new URL(settings.oidc.redirectUri).host,
    accounts,
    signIn,
    pairings,
    agents,
    configuration,
    plugins,
    sources,
    updates,
    checks,
    setup,
    adding,
    dispatcher,
    connections,
    jobs,
    frontendActivation,
    log,
  });
  const controllerUi = createControllerUi({ origin, version: agentOptions.version, log });
  let initPromise = null;

  return {
    accounts,
    agents,
    pairings,
    pairingPolicy,
    configuration,
    plugins,
    controllerWorkerHost,
    hostOperations,
    dispatcher,
    jobs,
    triggers,
    frontendActivation,
    /** Whether the signed configuration tells a window that people have to sign in before everything else. */
    signInRequired: () => true,
    resolveFrontendAsset: (pathname) => frontendActivation.resolveSignedAsset(pathname),
    /** Recovers the Controller worker journal, resolves configured secrets, validates installed plugins, and recovers background jobs before accepting calls. */
    initialize() {
      initPromise ??= (async () => {
        if (resolvedSecretProvider) {
          await resolvedSecretProvider.get();
        }
        const recovery = await controllerWorkerHost.recover();
        const startup = await plugins.validateStartup();
        agents.syncAfterPluginMutation(null, "startup", "");
        jobs.recover(clock(), recovery?.reports ?? []);
        triggers.reconcile();
        updates.start();
        return startup;
      })();
      return initPromise;
    },
    handles: (pathname) => api.handles(pathname) || controllerUi.handles(pathname) || events.handles(pathname) || agents.handles(pathname),
    handle(request, response) {
      const pathname = (request.url ?? "/").split("?")[0];
      if (events.handles(pathname)) {
        response.writeHead(426, { Upgrade: "websocket", Connection: "Upgrade", "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Open the event WebSocket here.\n");
        return Promise.resolve();
      }
      if (agents.handles(pathname)) {
        response.writeHead(426, { Upgrade: "websocket", Connection: "Upgrade", "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Open the Agent WebSocket here.\n");
        return Promise.resolve();
      }
      if (controllerUi.handles(pathname)) {
        controllerUi.handle(request, response);
        return Promise.resolve();
      }
      return api.handle(request, response);
    },
    upgrade(request, socket, head) {
      const pathname = (request.url ?? "/").split("?")[0];
      if (events.handles(pathname)) events.upgrade(request, socket, head);
      else if (agents.handles(pathname)) agents.upgrade(request, socket, head);
      else socket.destroy();
    },
    async close() {
      agents.closeUpdates();
      unsubConfigAvailability?.();
      unsubBasePublish();
      unsubTrustAvailability?.();
      unsubPlugins();
      updates.close();
      setup.close();
      checks.close();
      triggers.close();
      jobs.close();
      dispatcher.close();
      await agents.close();
      await events.close();
      await pairings.close();
      storeLock.release();
    },
  };
  } catch (error) {
    storeLock.release();
    throw error;
  }
}

export { AGENT_WS_PATH, EVENTS_PATH };
