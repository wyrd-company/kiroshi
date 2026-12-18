// Tests for the outage check's asset server: it serves the build the way Desktop's asset path does,
// forwards the backend paths, and fails every frontend request during a simulated outage while the
// backend keeps answering. No network beyond loopback.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { startAssetServer } from "./proxy.mjs";

let scratch;
let backend;
let assets;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), "outage-proxy-test-"));
  mkdirSync(join(scratch, "assets"));
  writeFileSync(join(scratch, "index.html"), "<!doctype html><title>App</title>");
  writeFileSync(join(scratch, "assets", "chunk-a.js"), "export const a = 1;");
  backend = createServer((request, response) => response.end(`backend ${request.method} ${request.url}`));
  backend.on("upgrade", (request, socket) => socket.end(`HTTP/1.1 101 Switching Protocols\r\nx-backend-path: ${request.url}\r\n\r\n`));
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  assets = await startAssetServer({ dist: scratch, backend: `http://127.0.0.1:${backend.address().port}` });
});

after(async () => {
  await assets.close();
  await new Promise((resolve) => backend.close(resolve));
  rmSync(scratch, { recursive: true, force: true });
});

const get = (path, destination = "script") => fetch(`${assets.origin}${path}`, { headers: { "sec-fetch-dest": destination } });

test("serves files without caching and answers app routes with index.html", async () => {
  const chunk = await get("/assets/chunk-a.js");
  assert.equal(chunk.status, 200);
  assert.equal(chunk.headers.get("cache-control"), "no-store");
  assert.match(chunk.headers.get("content-type"), /^text\/javascript/u);
  assert.equal(await chunk.text(), "export const a = 1;");
  const route = await get("/settings/general", "document");
  assert.equal(route.status, 200);
  assert.equal(await route.text(), "<!doctype html><title>App</title>");
  assert.equal((await get("/assets/missing.js")).status, 404);
  assert.equal((await get("/../../etc/passwd")).status, 200, "a path outside the folder resolves inside it, to index.html");
});

test("forwards backend paths and WebSocket upgrades", async () => {
  const response = await get("/api/state?x=1", "empty");
  assert.equal(await response.text(), "backend GET /api/state?x=1");
  assert.equal(await (await get("/.well-known/t3/environment", "empty")).text(), "backend GET /.well-known/t3/environment");
});

test("fails every frontend request during an outage while the backend answers", async () => {
  assets.setOutage(true);
  try {
    const before = assets.log.length;
    assert.equal((await get("/assets/chunk-a.js")).status, 502);
    const page = await get("/settings/general", "document");
    assert.equal(page.status, 503);
    assert.match(await page.text(), /Custom frontend unavailable/u);
    assert.equal(await (await get("/api/state", "empty")).text(), "backend GET /api/state");
    const upgrade = await new Promise((resolve, reject) => {
      const socket = connect(Number(new URL(assets.origin).port), "127.0.0.1", () => socket.write("GET /ws/events HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"));
      let data = "";
      socket.on("data", (chunk) => (data += chunk));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    assert.match(upgrade, /^HTTP\/1\.1 101 Switching Protocols\r\nx-backend-path: \/ws\/events/u);
    assert.deepEqual(
      assets.log.slice(before).map((entry) => [entry.path, entry.status, entry.outage]),
      [
        ["/assets/chunk-a.js", 502, true],
        ["/settings/general", 503, true],
      ],
    );
  } finally {
    assets.setOutage(false);
  }
  assert.equal((await get("/assets/chunk-a.js")).status, 200, "the files come back with the server");
});
