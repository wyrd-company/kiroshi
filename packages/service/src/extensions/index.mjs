// The extension component: Kiroshi sign-in, sessions, pairings and the event WebSocket, which the
// service loads only when sign-in is configured. It answers the paths Desktop never forwards as
// frontend assets, so the signed frontend and its watch stream are served exactly as without it.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { createAccounts } from "./accounts.mjs";
import { AGENT_WS_PATH, createAgents } from "./agents.mjs";
import { createApi } from "./api.mjs";
import { createConfiguration } from "./configuration.mjs";
import { createControllerUi } from "./controller-ui.mjs";
import { createEvents, EVENTS_PATH } from "./events.mjs";
import { createPairingPolicy } from "./pairing-policy.mjs";
import { createPairings } from "./pairings.mjs";
import { createSignIn } from "./signin.mjs";
import { checkPrivate, privateDirectory } from "./store.mjs";

/** The folder in the service state that holds the Controller's accounts, sessions and pairings. */
export const CONTROLLER_STORE = "controller";

/** Reads the client secret from a file only the service account can read. */
function readSecret(file) {
  const path = resolve(file);
  checkPrivate(path);
  const secret = readFileSync(path, "utf8").trim();
  if (!secret) throw new Error(`${path} is empty.`);
  return secret;
}

/**
 * - `state` is the service's state folder and `origin` its external origin.
 * - `settings` comes from resolveSignIn.
 * - `connector` and `discover` replace the T3 Code and identity provider clients in tests.
 */
export function createExtensions({ state, origin, listen = null, boundAddress = () => null, settings, combined = false, agentOptions = {}, log = () => {}, connector, discover, resolver }) {
  const dir = privateDirectory(join(state, CONTROLLER_STORE));
  const clientSecret = settings.oidc.clientSecretFile ? readSecret(settings.oidc.clientSecretFile) : undefined;
  const configuration = createConfiguration({ dir, log });
  const accounts = createAccounts({
    dir,
    issuer: settings.oidc.issuer,
    owners: settings.owners,
    ttlMs: settings.sessionTtlMs,
    onSessionCreate: () => ({ baseRevision: configuration.latestBaseRevision() }),
  });
  const signIn = createSignIn({ oidc: { ...settings.oidc, clientSecret }, origin, accounts, log, ...(discover ? { discover } : {}) });
  const pairingPolicy = createPairingPolicy({ origin, listen, boundAddress, allowedOrigins: settings.pairingOrigins ?? [], ...(resolver ? { resolver } : {}) });
  const agents = createAgents({ state, dir, origin, accounts, combined, log, ...agentOptions });
  const pairings = createPairings({ dir, policy: pairingPolicy, agents, log, ...(connector ? { connector } : {}) });
  const events = createEvents({ origin, accounts, pairings, agents, log });
  pairings.attachEvents(events);
  agents.attach({ pairings, events });
  const api = createApi({ origin, callbackOrigin: new URL(settings.oidc.redirectUri).origin, callbackHost: new URL(settings.oidc.redirectUri).host, accounts, signIn, pairings, agents, configuration, log });
  const controllerUi = createControllerUi({ origin, log });

  return {
    accounts,
    agents,
    pairings,
    pairingPolicy,
    configuration,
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
      await agents.close();
      await events.close();
      await pairings.close();
    },
  };
}

export { AGENT_WS_PATH, EVENTS_PATH };
