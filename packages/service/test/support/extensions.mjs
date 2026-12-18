// Starts the service with Kiroshi sign-in against a synthetic provider, and the HTTP and
// WebSocket calls the extension runtime makes, from Desktop's app origin unless a test says otherwise.
import { createServer } from "node:http";
import { join } from "node:path";

import WebSocket from "ws";

import { resolveConfiguration, startService } from "../../src/main.mjs";
import { makeBuild } from "./builds.mjs";

export const APP = "t3code://app";

export const freePort = () =>
  new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

let counter = 0;

/** Starts a service with sign-in. `options` adds or overrides service options. */
export async function startSignedIn({ scratch, provider, options = {}, connector, port }) {
  counter += 1;
  port ??= await freePort();
  const state = options.state ?? join(scratch, `state-${counter}`);
  const build = makeBuild(join(scratch, `build-${counter}`), `build-${counter}`);
  const all = { state, build, origin: `http://127.0.0.1:${port}`, listen: `127.0.0.1:${port}`, "oidc-issuer": provider.issuer, "oidc-client-id": "kiroshi-personal", ...options };
  const events = [];
  const running = await startService(resolveConfiguration(all, {}), { log: (event, fields) => events.push({ event, ...fields }), connector });
  const api = (path, { method = "GET", body, session, origin = APP, headers = {} } = {}) =>
    fetch(new URL(`/api/${path}`, all.origin), {
      method,
      headers: { ...(origin ? { Origin: origin } : {}), ...(session ? { Authorization: `Bearer ${session}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (response) => ({ status: response.status, headers: response.headers, body: await response.json().catch(() => null) }));
  return { ...running, events, state, port, origin: all.origin, api };
}

export const extractConfirmToken = (html) => /name="token" value="([^"]+)"/u.exec(html)?.[1] ?? null;

/**
 * Signs in as the provider's current user the way the extension runtime and the system browser do:
 * start an attempt, follow the authorization URL, land on the protected confirmation page, submit
 * the confirmation code over same-origin POST, then poll with the secret.
 */
export async function signIn(service, provider, { code, action = "confirm" } = {}) {
  const started = await service.api("auth/sign-in", { method: "POST" });
  const callback = await provider.authorize(started.body.authorizationUrl);
  const landed = await fetch(callback);
  const page = await landed.text();
  const confirmToken = extractConfirmToken(page);
  let confirmed = null;
  if (landed.status === 200 && confirmToken) {
    const callbackUrl = new URL(callback);
    const response = await fetch(`${callbackUrl.origin}${callbackUrl.pathname}`, {
      method: "POST",
      headers: {
        Origin: callbackUrl.origin,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: confirmToken, code: code ?? started.body.confirmation.code, action }).toString(),
    });
    confirmed = { status: response.status, headers: response.headers, page: await response.text() };
  }
  const done = await service.api(`auth/sign-in/${started.body.attemptId}`, { method: "POST", body: { secret: started.body.secret } });
  return { started: started.body, callback, landed: { status: landed.status, headers: landed.headers, page }, confirmToken, confirmed, done };
}

/** Opens the event WebSocket and collects its messages. */
export function openEvents(service, { origin = APP, host } = {}) {
  const url = new URL("/ws", service.origin);
  url.protocol = "ws:";
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { ...(origin !== null && origin !== undefined ? { Origin: origin } : {}), ...(host ? { Host: host } : {}) } });
    const messages = [];
    const waiters = [];
    const closed = new Promise((done) => socket.on("close", (code, reason) => done({ code, reason: reason.toString() })));
    socket.on("message", (data) => {
      messages.push(JSON.parse(data.toString()));
      for (const waiter of waiters.splice(0)) waiter();
    });
    socket.on("open", () =>
      resolve({
        socket,
        messages,
        closed,
        send: (message) => socket.send(JSON.stringify(message)),
        /** Resolves once a message matches, or to null when the socket closes or five seconds pass. */
        async next(match, ms = 5_000) {
          const deadline = Date.now() + ms;
          for (;;) {
            const found = messages.find(match);
            if (found) return found;
            if (socket.readyState === socket.CLOSED || Date.now() >= deadline) return null;
            await Promise.race([new Promise((done) => waiters.push(done)), closed, new Promise((done) => setTimeout(done, deadline - Date.now()).unref())]);
          }
        },
      }),
    );
    socket.on("unexpected-response", (_request, response) => reject(Object.assign(new Error(`upgrade refused: ${response.statusCode}`), { status: response.statusCode })));
    socket.on("error", reject);
  });
}
