// The Kiroshi service's frontend server: serves one build as signed assets to unmodified T3 Code
// Desktop, keeps the watch stream Desktop follows, and serves the credential-free configuration
// asset the extension runtime reads.
//
// A request that carries Desktop's challenge header gets a response signed as the stock Vite
// plugin signs it, so Desktop's signed proxy accepts it:
// https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/web/vite/desktopFrontend.ts#L48-L163
// https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/desktop/src/electron/FrontendServer.ts#L157-L210
// The service never compresses or redirects, because Desktop verifies the exact bytes and refuses
// redirects. Other requests get only the health check; the frontend is for Desktop.
import { randomUUID, sign, createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { extname, join, resolve, sep } from "node:path";

import { connectionKey, readSendQueues } from "./delivery.mjs";
import { checkRequestOrigin } from "./origin.mjs";
import { CHALLENGE, CHALLENGE_HEADER, frontendProof, HEARTBEAT_MS, isExcludedPath, KEY_HEADER, MAX_BYTES, PROOF_HEADER, WATCH_PATH } from "./protocol.mjs";
import { packageInfo } from "./version.mjs";

export const CONFIG_PATH = "/kiroshi-config.json";
export const PLUGIN_PREFIX = "/plugins/";
export const MANAGED_PLUGIN_PREFIX = "/plugins/managed/";

// The types the bundled frontend gets for the same files, so module scripts, stylesheets and
// WebAssembly are accepted by the window as they are from the bundle.
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".pdf": "application/pdf",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
};

const typeOf = (path) => TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * The configuration asset: where the extension runtime reaches the service. It holds no
 * credential. `apiUrl` and `eventsUrl` are the Kiroshi client's options of the same names, the API
 * base that the service contract's paths are relative to and the event WebSocket. `signInRequired`
 * says whether people have to sign in before everything else, and is left out without sign-in.
 */
export function configurationAsset(origin, signInRequired) {
  const events = new URL(origin.href);
  events.protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  return {
    kind: "kiroshi-service-configuration",
    version: 1,
    origin: origin.origin,
    apiUrl: new URL("/api/", origin).href,
    eventsUrl: new URL("/ws", events).href,
    ...(signInRequired !== undefined && { signInRequired }),
  };
}

/** Whether Desktop's folder serving would answer this request with index.html. */
const isDocumentRequest = (headers) => (headers.accept ?? "").includes("text/html");

/**
 * Creates the server. Nothing listens until `listen()`.
 *
 * - `folder` is the verified build folder, `build` its id and `knownGood` the retained id.
 * - `identity` is the signing identity from loadIdentity.
 * - `origin` is the external origin from desktopOrigin.
 * - `pluginBundles` is an optional folder of approved browser bundles, served below /plugins/.
 * - `tls` is `{ cert, key }` for HTTPS, or null.
 * - `log(event, fields)` records an event.
 * - `heartbeatMs` is the watch heartbeat interval; Desktop drops a watch after three missed beats.
 * - `extensions` answers Kiroshi sign-in, pairings and the event WebSocket, or is null when sign-in
 *   is not configured. It gets only unsigned requests for the paths it claims, which Desktop never
 *   forwards as frontend assets, and checks their host and origin itself.
 * - `sendQueues(localPorts)` resolves to the bytes each connection on those local ports wrote and
 *   its peer has not acknowledged, by connectionKey, or null where the system does not tell.
 */
export function createFrontendServer({ folder, build, knownGood = null, identity, origin, pluginBundles = null, tls = null, log = () => {}, heartbeatMs = HEARTBEAT_MS, extensions = null, sendQueues = readSendQueues }) {
  const instance = randomUUID();
  const root = resolve(folder);
  const bundles = pluginBundles ? resolve(pluginBundles) : null;
  // Made for each request, because an owner's change is in the next one.
  const configuration = () => Buffer.from(`${JSON.stringify(configurationAsset(origin, extensions?.signInRequired()), null, 2)}\n`);
  const watches = new Set();
  const held = new Set();
  const staging = { holdWatches: false, stalled: false };
  let watchesOpened = 0;
  // The latest requests, for staging and tests, and totals since the process started, which a
  // measurement can difference between two reads however many requests came between them.
  const requests = [];
  const totals = { requests: 0, signedRequests: 0 };
  const record = (entry) => {
    requests.push({ at: new Date().toISOString(), ...entry });
    if (requests.length > 5000) requests.splice(0, requests.length - 5000);
    totals.requests += 1;
    if (entry.signed) totals.signedRequests += 1;
  };

  // Resolves a request path to a file below `base`, or null when it is outside, missing or not a file.
  const fileBelow = (base, pathname) => {
    const target = resolve(base, `.${pathname}`);
    if (target !== base && !target.startsWith(base + sep)) return null;
    try {
      return statSync(target).isFile() ? target : null;
    } catch {
      return null;
    }
  };

  async function asset(request, pathname) {
    if (pathname === CONFIG_PATH) return { status: 200, type: "application/json; charset=utf-8", body: configuration(), source: "configuration" };
    if (pathname.startsWith(MANAGED_PLUGIN_PREFIX)) {
      const resolved = extensions?.resolveFrontendAsset?.(pathname) ?? null;
      if (resolved) return resolved;
      return { status: 404, type: "text/plain; charset=utf-8", body: Buffer.from("Not found\n"), source: "plugin" };
    }
    if (pathname.startsWith(PLUGIN_PREFIX)) {
      const file = bundles ? fileBelow(bundles, pathname.slice(PLUGIN_PREFIX.length - 1)) : null;
      if (!file) return { status: 404, type: "text/plain; charset=utf-8", body: Buffer.from("Not found\n"), source: "plugin" };
      return { status: 200, type: typeOf(file), body: await readFile(file), source: "plugin" };
    }
    let file = fileBelow(root, pathname);
    if (!file && (extname(pathname) === "" || isDocumentRequest(request.headers))) file = join(root, "index.html");
    if (!file) return { status: 404, type: "text/plain; charset=utf-8", body: Buffer.from("Not found\n"), source: "build" };
    return { status: 200, type: typeOf(file), body: await readFile(file), source: file.endsWith(`${sep}index.html`) ? "document" : "build" };
  }

  // Desktop gives up a watch that delivered no byte for three heartbeat intervals and opens a new
  // one, but never closes the one it gave up: Electron cancels only the reader, so Chromium keeps
  // the request and one of the six connections it allows a host. Five such watches leave Desktop
  // no connection to load the window or open another watch. The service ends a watch Desktop gave
  // up: one through which nothing reached Desktop for more than two heartbeat intervals, because
  // the service sent nothing or the peer acknowledged none of it, once a newer watch from the same
  // address opened after those two intervals, as Desktop's own reconnect does after three. A watch
  // Desktop follows gets a byte every interval and is never ended; a silent watch with no such
  // newer one, such as one whose computer slept, is kept. Times are monotonic, as Desktop's are.
  const silentAfter = 2 * heartbeatMs;
  const clock = () => performance.now();
  let sampler = null;
  let sampling = false;

  // A watch Desktop gave up is ended with a TCP reset of its own connection, not a close. A close
  // waits behind the heartbeat bytes Desktop has not acknowledged, which after a blocked network
  // path can reach Desktop a minute later, while the connection still holds one of the six Desktop
  // allows the host. A reset reaches Desktop at once; Desktop treats it as it treats the close.
  // The connection carries only that watch: HTTP/1 and the watch's response never ends, so no
  // other request can follow on it. Serving watches over HTTP/2 would need this revisited.
  // Over HTTP the request's socket is the TCP connection. Over HTTPS it is the TLS socket, so the
  // TCP connection under it is taken from the server's 'connection' event, by its exact endpoints,
  // when the watch opens: while that request is answered, its endpoints name that connection
  // alone. The watch keeps the connection itself, so a later connection that reuses the endpoints
  // is never the one reset. An entry is removed when its own connection closes.
  const connections = new Map();
  const endpoints = (socket) => `${socket.localAddress}|${socket.localPort}|${socket.remoteAddress}|${socket.remotePort}`;
  const trackConnection = (socket) => {
    const key = endpoints(socket);
    connections.set(key, socket);
    socket.once("close", () => {
      if (connections.get(key) === socket) connections.delete(key);
    });
  };

  // Ends a given-up watch with a reset of its TCP connection; where that is not possible, closes
  // it as before and logs why. Returns how it ended.
  function resetGivenUp(watch) {
    const connection = watch.connection;
    let reason = connection ? "its connection has closed" : "no TCP connection was found for it";
    if (connection && !connection.destroyed && connection.remoteAddress === watch.remoteAddress && connection.remotePort === watch.remotePort) {
      try {
        connection.resetAndDestroy();
        return "reset";
      } catch (error) {
        reason = error.code ?? error.message;
      }
    }
    log("watch-reset-unavailable", { watch: watch.id, reason });
    watch.response.destroy();
    return "close";
  }

  function endGivenUp() {
    for (const watch of [...watches]) {
      if (watch.silentFrom === null || watch.ending) continue;
      const newer = [...watches].find((other) => other !== watch && other.remoteAddress === watch.remoteAddress && other.opened > watch.silentFrom + silentAfter);
      if (!newer) continue;
      watch.ending = true;
      const silentMs = Math.round(clock() - watch.silentFrom);
      const ended = resetGivenUp(watch);
      log("watch-given-up", { watch: watch.id, newer: newer.id, silentMs, remoteAddress: watch.remoteAddress, remotePort: watch.remotePort, ended });
    }
  }

  // Records when each watch's bytes reached Desktop: confirmed when the kernel's send queue is
  // empty after a write, or assumed at the write where the system does not tell.
  async function sample() {
    if (sampling) return;
    sampling = true;
    let queues = null;
    try {
      if ([...watches].some((watch) => watch.pending)) queues = await sendQueues(new Set([...watches].map((watch) => watch.localPort)));
    } catch {
      queues = null;
    } finally {
      sampling = false;
    }
    const now = clock();
    for (const watch of watches) {
      if (watch.pending) {
        const queued = queues?.get(connectionKey(watch.localPort, watch.remoteAddress, watch.remotePort));
        if (queued === 0) watch.deliveredBy = now;
        else if (queued === undefined) watch.deliveredBy = watch.wrote;
        if (queued === 0 || queued === undefined) watch.pending = false;
      }
      if (now - watch.deliveredBy > silentAfter) {
        watch.silentFrom ??= watch.deliveredBy;
        watch.recovered = null;
      } else if (watch.silentFrom !== null) {
        // Delivering again: it stays given up for one more interval, in which Desktop's newer
        // watch would arrive, and otherwise counts as followed again.
        watch.recovered ??= now;
        if (now - watch.recovered >= heartbeatMs) Object.assign(watch, { silentFrom: null, recovered: null });
      }
    }
    endGivenUp();
  }

  function openWatch(request, response, challenge) {
    response.writeHead(200, {
      [CHALLENGE_HEADER]: instance,
      [KEY_HEADER]: identity.publicKey,
      [PROOF_HEADER]: sign(null, frontendProof(challenge, instance), identity.key).toString("base64url"),
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-transform",
    });
    response.write(": connected\n\n");
    watchesOpened += 1;
    const { remoteAddress, remotePort, localPort } = request.socket;
    const opened = clock();
    const connection = tls ? (connections.get(endpoints(request.socket)) ?? null) : request.socket;
    const watch = { id: `watch-${watchesOpened}`, response, connection, remoteAddress, remotePort, localPort, openedAt: new Date().toISOString(), lastWriteAt: new Date().toISOString(), stalled: false, opened, wrote: opened, pending: true, deliveredBy: opened, silentFrom: null, recovered: null };
    const heartbeat = setInterval(() => {
      if (staging.stalled || watch.stalled) return;
      response.write(": ping\n\n");
      Object.assign(watch, { lastWriteAt: new Date().toISOString(), wrote: clock(), pending: true });
    }, heartbeatMs);
    watches.add(watch);
    log("watch-open", { open: watches.size, watch: watch.id, remoteAddress, remotePort });
    response.on("close", () => {
      clearInterval(heartbeat);
      watches.delete(watch);
      log("watch-close", { open: watches.size, watch: watch.id });
      if (watches.size === 0) {
        clearInterval(sampler);
        sampler = null;
      }
    });
    if (sampler === null) {
      sampler = setInterval(sample, Math.min(5000, heartbeatMs / 3));
      sampler.unref();
    }
    endGivenUp();
  }

  async function handle(request, response) {
    const url = request.url ?? "/";
    const pathname = url.split("?")[0];
    const challenge = request.headers[CHALLENGE_HEADER];
    const signed = typeof challenge === "string" && CHALLENGE.test(challenge);
    if (!signed && extensions?.handles(pathname)) {
      await extensions.handle(request, response);
      return;
    }
    // A local supervisor reaches the health check by any address; everything else must name the origin.
    const health = !signed && request.method === "GET" && pathname === "/healthz";
    const refused = checkRequestOrigin(request.headers, origin, { anyHost: health });
    if (refused) {
      log("request-refused", { method: request.method, url: request.url, ...refused });
      record({ method: request.method, url: request.url, status: refused.status, refused: refused.reason });
      response.writeHead(refused.status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(`${refused.reason}\n`);
      return;
    }
    if (!signed) {
      if (health) {
        const pkg = packageInfo();
        const body = {
          status: "ok",
          version: pkg.version,
          fingerprint: identity.fingerprint,
          build,
          knownGood,
          ...(pkg.bundledFrontend.provenance ? { provenance: pkg.bundledFrontend.provenance } : {}),
        };
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        response.end(`${JSON.stringify(body)}\n`);
        return;
      }
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      response.end("This Kiroshi service serves its frontend to T3 Code Desktop. Choose View → Use Custom Frontend… in Desktop and enter this origin.\n");
      return;
    }
    // As the stock plugin does: Desktop never asks for these, and an unsigned 404 tells it so.
    if (request.method !== "GET" || isExcludedPath(pathname)) {
      record({ method: request.method, url, status: 404, signed: false });
      response.writeHead(404).end();
      return;
    }
    if (url === WATCH_PATH) {
      if (staging.holdWatches) {
        const entry = { request, response, challenge };
        held.add(entry);
        log("watch-held", { held: held.size });
        response.on("close", () => held.delete(entry));
        return;
      }
      openWatch(request, response, challenge);
      return;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      decoded = null;
    }
    let result;
    if (decoded === null || decoded.includes("\0")) result = { status: 400, type: "text/plain; charset=utf-8", body: Buffer.from("Bad request\n"), source: "invalid" };
    else result = await asset(request, decoded);
    if (result.body.length > MAX_BYTES) result = { status: 502, type: result.type, body: Buffer.alloc(0), source: result.source };
    const digest = sha256(result.body);
    const proof = sign(null, frontendProof(challenge, instance, url, result.status, result.type, digest), identity.key).toString("base64url");
    record({ method: "GET", url, status: result.status, signed: true, source: result.source, bytes: result.body.length });
    response.writeHead(result.status, {
      "Content-Type": result.type,
      "Content-Length": result.body.length,
      "Cache-Control": "no-store",
      [CHALLENGE_HEADER]: instance,
      [PROOF_HEADER]: proof,
    });
    response.end(result.body);
  }

  const listener = (request, response) => {
    handle(request, response).catch((error) => {
      log("request-error", { url: request.url, message: error.message });
      if (!response.headersSent) response.writeHead(500).end();
      else response.destroy();
    });
  };
  const server = tls ? createHttpsServer({ cert: tls.cert, key: tls.key }, listener) : createHttpServer(listener);
  server.keepAliveTimeout = 5_000;
  if (extensions) server.on("upgrade", (request, socket, head) => extensions.upgrade(request, socket, head));
  if (tls) server.on("connection", trackConnection);

  return {
    instance,
    server,
    requests,
    /** Binds the listener. */
    listen(host, port) {
      return new Promise((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const address = server.address();
          log("listening", { host: address.address, port: address.port, instance, protocol: tls ? "https" : "http" });
          resolveListen(address);
        });
      });
    },
    /** Staging: end every open watch stream while assets keep answering. */
    endWatches() {
      const count = watches.size;
      for (const watch of [...watches]) watch.response.end();
      log("watches-ended", { count });
      return count;
    },
    /** Staging: leave new watch requests unanswered until releaseWatches. */
    holdWatches() {
      staging.holdWatches = true;
      log("watches-holding", {});
    },
    /** Staging: answer the held watch requests and every later one. */
    releaseWatches() {
      staging.holdWatches = false;
      const pending = [...held];
      held.clear();
      for (const entry of pending) if (!entry.response.destroyed) openWatch(entry.request, entry.response, entry.challenge);
      log("watches-released", { answered: pending.length });
      return pending.length;
    },
    /**
     * Staging: stop or resume heartbeats, as a stalled connection would: on every watch stream, or
     * with `id` on that one only. Returns the number of watches it applied to.
     */
    stallWatches(stalled, id = null) {
      if (id === null) {
        staging.stalled = stalled;
        if (!stalled) for (const watch of watches) watch.stalled = false;
        log(stalled ? "watches-stalled" : "watches-resumed", { open: watches.size });
        return watches.size;
      }
      const watch = [...watches].find((candidate) => candidate.id === id);
      if (!watch) throw new Error(`No open watch ${id}`);
      watch.stalled = stalled;
      log(stalled ? "watches-stalled" : "watches-resumed", { open: watches.size, watch: id });
      return 1;
    },
    /** Staging: the open watch streams, with the address each came from. */
    watches() {
      return [...watches].map(({ id, remoteAddress, remotePort, openedAt, lastWriteAt, stalled }) => ({ id, remoteAddress, remotePort, openedAt, lastWriteAt, stalled: stalled || staging.stalled }));
    },
    /** For tests: how many open TCP connections the HTTPS server tracks; each leaves when it closes. */
    trackedConnections() {
      return connections.size;
    },
    status() {
      return { instance, build, knownGood, listening: server.listening, watches: { open: watches.size, held: held.size, stalled: staging.stalled, holding: staging.holdWatches }, requests: totals.requests, signedRequests: totals.signedRequests };
    },
    /** Stops listening and ends open watches. */
    close() {
      for (const watch of [...watches]) watch.response.end();
      for (const entry of [...held]) entry.response.destroy();
      server.closeIdleConnections?.();
      return new Promise((done) => server.close(() => done()));
    },
  };
}
