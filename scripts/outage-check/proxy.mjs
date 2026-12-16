// The asset server for the outage check. It serves a build folder the way Desktop's signed asset
// path does for a custom frontend, with caching disabled, and forwards the backend paths to a T3
// Code server, as the stock development proxy does. During a simulated outage every frontend
// request fails while the backend keeps answering: a document gets an unavailable page with 503,
// and any other request gets 502, as Desktop answers when the signing service is not listening.
// Requests reach the backend with their own Host and Origin, so the server sees one origin, as a
// browser that loads the app from the server itself does.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { extname, join, normalize, sep } from "node:path";

// The paths the stock development proxy forwards to the backend, from
// https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/shared/src/devProxy.ts#L2-L17.
export const BACKEND_PREFIXES = ["/api", "/oauth", "/.well-known", "/ws", "/mcp"];

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".txt": "text/plain; charset=utf-8",
};

const isBackend = (pathname) => BACKEND_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

/**
 * Starts the server. `backend` is the T3 Code server's origin, such as http://127.0.0.1:3773.
 * Resolves to its origin, `setOutage(on)`, the log of frontend requests and `close()`.
 */
export async function startAssetServer({ dist, backend, port = 0, host = "127.0.0.1" }) {
  const target = new URL(backend);
  const state = { outage: false, failing: null, log: [] };
  const record = (request, status, pathname) => {
    state.log.push({ at: Date.now(), path: pathname, destination: request.headers["sec-fetch-dest"] ?? null, status, outage: state.outage });
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://asset.invalid");
    if (isBackend(url.pathname)) {
      const upstream = httpRequest({ host: target.hostname, port: target.port, method: request.method, path: request.url, headers: request.headers }, (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      });
      upstream.on("error", () => {
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      request.pipe(upstream);
      return;
    }
    if (state.outage || state.failing?.test(url.pathname)) {
      const document = request.headers["sec-fetch-dest"] === "document" || request.headers["sec-fetch-dest"] === "iframe";
      record(request, document ? 503 : 502, url.pathname);
      response.writeHead(document ? 503 : 502, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(document ? "<!doctype html><title>Custom frontend unavailable</title><h1>Custom frontend unavailable</h1>" : "");
      return;
    }
    let relative = decodeURIComponent(url.pathname).replace(/^\/+/u, "");
    let file = normalize(join(dist, relative));
    if (!file.startsWith(normalize(dist) + sep) && file !== normalize(dist)) {
      record(request, 403, url.pathname);
      response.writeHead(403).end();
      return;
    }
    if (!existsSync(file) || statSync(file).isDirectory()) {
      // Routes without a file extension are pages of the app; the stock servers answer them with
      // index.html, as Desktop's protocol handler does for the bundled frontend.
      if (extname(relative) === "") {
        relative = "index.html";
        file = join(dist, relative);
      } else {
        record(request, 404, url.pathname);
        response.writeHead(404, { "cache-control": "no-store" }).end();
        return;
      }
    }
    record(request, 200, url.pathname);
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    createReadStream(file).pipe(response);
  });

  // WebSocket upgrades to the backend pass straight through, outage or not.
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://asset.invalid");
    if (!isBackend(url.pathname)) {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    const upstream = connect(Number(target.port), target.hostname, () => {
      const headers = Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`).join("\r\n");
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on("error", close);
    socket.on("error", close);
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  return {
    origin: `http://${host}:${address.port}`,
    setOutage(on) {
      state.outage = on;
    },
    /** Fails only the frontend paths that match, as an outage does, until set to null. */
    setFailing(pattern) {
      state.failing = pattern;
    },
    get outage() {
      return state.outage;
    },
    log: state.log,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
