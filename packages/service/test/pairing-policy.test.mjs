import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { generateDpopKey, memoryCredentialStore, T3Client } from "@wyrd-company/t3code-lib";
import { WebSocketServer } from "ws";

import { classify, createLibraryConnector, createPairings, PairingError } from "../src/extensions/pairings.mjs";
import { classifyIpAddress, createPairingPolicy, DestinationError, parsePairingOrigin } from "../src/extensions/pairing-policy.mjs";
import { createSafeFetch, createSafeWebSocket } from "../src/extensions/transport.mjs";
import { ConfigurationError, resolveConfiguration } from "../src/main.mjs";
import { desktopOrigin } from "../src/origin.mjs";
import { freePort, signIn, startSignedIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-pairing-policy-"));
let provider;
before(async () => {
  provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] }, "kiroshi-shared": { redirectUris: [] } } });
});
after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

const listenHttp = (handler) =>
  new Promise((done) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => done({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((end) => server.close(() => end())) }));
  });

test("IP classification rejects unspecified, metadata, link-local, multicast, broadcast and mapped equivalents", () => {
  for (const unsafe of [
    "0.0.0.0",
    "0.1.2.3",
    "169.254.169.254",
    "169.254.0.1",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::127.0.0.1",
    "::ffff:0.0.0.0",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "::ffff:224.0.0.1",
    "::ffff:255.255.255.255",
    "::ffff:0:169.254.169.254",
    "64:ff9b::169.254.169.254",
    "fe80::1",
    "fe80::1%eth0",
    "fec0::1",
    "ff02::1",
    "fd00:ec2::254",
    "2002:a9fe:a9fe::1",
    "2002:7f00:1::1",
    "2001:0:4136:e378::1",
  ]) {
    assert.equal(classifyIpAddress(unsafe)?.kind, "unsafe", `${unsafe} must be unsafe`);
  }
  for (const loop of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
    assert.equal(classifyIpAddress(loop)?.kind, "loopback", `${loop} must be loopback`);
  }
  for (const unicast of ["10.0.0.11", "172.18.0.5", "192.168.1.50", "100.64.0.10", "198.51.100.42", "fd12:3456:789a::1", "2001:db8::1", "::ffff:10.0.0.11"]) {
    assert.equal(classifyIpAddress(unicast)?.kind, "unicast", `${unicast} must be unicast`);
  }
});

test("pairing-origins configuration validation rejects invalid, unsafe and self origins", () => {
  const resolve = (options) => resolveConfiguration({ state: join(scratch, "cfg"), "oidc-issuer": provider.issuer, "oidc-client-id": "kiroshi-personal", ...options }, {});
  assert.throws(
    () => resolveConfiguration({ state: join(scratch, "cfg"), "pairing-origins": '["http://10.0.0.11:3773"]' }, {}),
    /--pairing-origins needs oidc\.issuer/u,
  );
  for (const bad of [
    "http://10.0.0.11:3773",
    '{"a":1}',
    '["http://10.0.0.11:3773/path"]',
    '["http://user:pass@10.0.0.11:3773"]',
    '["ftp://10.0.0.11:3773"]',
    '["http://10.0.0.11:0"]',
    '["http://169.254.169.254"]',
    '["http://0.0.0.0:3773"]',
    '["http://[::ffff:169.254.169.254]"]',
    '["http://[fe80::1]:3773"]',
    '["http://[fd00:ec2::254]"]',
    '["http://127.0.0.1:3780"]',
  ]) {
    assert.throws(() => resolve({ "pairing-origins": bad }), ConfigurationError, `must reject ${bad}`);
  }
  const ok = resolve({ "pairing-origins": '["http://10.0.0.11:3773","https://t3.example.com:8443/"]' });
  assert.deepEqual(ok.signIn.pairingOrigins, ["http://10.0.0.11:3773", "https://t3.example.com:8443"]);
  assert.equal(parsePairingOrigin("https://t3.example.lan:443"), "https://t3.example.lan");
});

test("shared Controller fails closed by default and allows only exact configured origins; personal loopback allows loopback excluding self", () => {
  const shared = createPairingPolicy({
    origin: new URL("https://kiroshi.lan:8443"),
    listen: { host: "0.0.0.0", port: 8443 },
    allowedOrigins: [],
  });
  for (const denied of ["http://127.0.0.1:3773", "http://10.0.0.11:3773", "https://t3.example.lan:3773", "https://kiroshi.lan:8443"]) {
    assert.throws(() => shared.authorizeUrl(denied), DestinationError, `shared default must reject ${denied}`);
  }

  const sharedConfigured = createPairingPolicy({
    origin: new URL("https://kiroshi.lan:8443"),
    listen: { host: "0.0.0.0", port: 8443 },
    allowedOrigins: ["http://10.0.0.11:3773", "https://remote.example.invalid:9443"],
  });
  assert.equal(sharedConfigured.authorizeUrl("http://10.0.0.11:3773/api/auth/session").httpUrl.origin, "http://10.0.0.11:3773");
  assert.equal(sharedConfigured.authorizeUrl("wss://remote.example.invalid:9443/ws").httpUrl.origin, "https://remote.example.invalid:9443");
  assert.throws(() => sharedConfigured.authorizeUrl("http://10.0.0.11:3774"), /not in this Controller/u, "port must match exactly");
  assert.throws(() => sharedConfigured.authorizeUrl("https://10.0.0.11:3773"), /not in this Controller/u, "scheme must match exactly");
  assert.throws(() => sharedConfigured.authorizeUrl("http://127.0.0.1:3773"), /not in this Controller/u, "loopback is not default on shared");

  const personal = createPairingPolicy({
    origin: new URL("http://127.0.0.1:43780"),
    listen: { host: "0.0.0.0", port: 3780 },
    boundAddress: () => ({ address: "0.0.0.0", port: 3780 }),
    allowedOrigins: ["http://10.0.0.11:3773"],
    getInterfaces: () => ({ eth0: [{ address: "10.0.0.5" }] }),
  });
  assert.equal(personal.authorizeUrl("http://127.0.0.1:3773").expectLoopback, true);
  assert.equal(personal.authorizeUrl("http://[::1]:3773").expectLoopback, true);
  assert.equal(personal.authorizeUrl("http://localhost:3773").expectLoopback, true);
  assert.equal(personal.authorizeUrl("http://10.0.0.11:3773").expectLoopback, false);
  // Self rejections: external origin port, bound listen port, IPv6 loopback, mapped IPv4, local interface IP on wildcard listen port
  for (const selfUrl of [
    "http://127.0.0.1:43780",
    "http://localhost:43780",
    "http://[::1]:43780",
    "http://[::ffff:127.0.0.1]:43780",
    "http://127.0.0.1:3780",
    "http://localhost:3780",
    "http://[::1]:3780",
    "http://10.0.0.5:3780",
  ]) {
    assert.throws(() => personal.authorizeUrl(selfUrl), (error) => error instanceof DestinationError && error.reason === "destination_self", `must reject self ${selfUrl}`);
  }
  assert.throws(() => personal.authorizeUrl("http://10.0.0.12:3773"), (error) => error instanceof DestinationError && error.reason === "destination_not_allowed");
});

test("an address that an owner saves in a connection gets what a listed one gets, and pairing with it stays refused", async () => {
  const shared = (allowedOrigins = []) =>
    createPairingPolicy({ origin: new URL("https://kiroshi.lan:8443"), listen: { host: "0.0.0.0", port: 8443 }, allowedOrigins, getInterfaces: () => ({ eth0: [{ address: "10.0.0.5" }] }), resolver: async (host) => [{ address: { "tracker.lan": "10.0.0.9", "rebound.example": "127.0.0.1", "metadata.example": "169.254.169.254", "kiroshi-again.example": "10.0.0.5" }[host] ?? "127.0.0.1", family: 4 }] });
  /** What becomes of an address: the ones it leads to, or why not. */
  const outcome = async (makePolicy, address) => {
    try {
      const policy = makePolicy();
      const authorized = policy.authorizeUrl(address);
      return await new Promise((done, failed) => policy.createLookup(authorized)(authorized.httpUrl.hostname, { all: true }, (error, addresses) => (error ? failed(error) : done(addresses))));
    } catch (error) {
      return error.reason ?? "refused in the list";
    }
  };
  const policy = shared();
  for (const [address, expected] of [
    ["https://tracker.lan/rpc", [{ address: "10.0.0.9", family: 4 }]],
    ["http://127.0.0.1:4000/", [{ address: "127.0.0.1", family: 4 }]],
    ["http://localhost:4000/", [{ address: "127.0.0.1", family: 4 }]],
    ["http://rebound.example:4000/", "destination_unsafe"],
    ["https://metadata.example/", "destination_unsafe"],
    ["https://kiroshi-again.example:8443/", "destination_self"],
    ["http://10.0.0.5:8443/", "destination_self"],
    ["http://localhost:8443/", "destination_self"],
  ]) {
    assert.deepEqual(await outcome(() => policy.forConnections, address), expected, address);
    assert.deepEqual(await outcome(() => shared([new URL(address).origin]), address), expected, `${address}, listed`);
    assert.throws(() => policy.authorizeUrl(address), DestinationError, `${address}, to pair with`);
  }
  // The list itself refuses these before anything asks for them.
  for (const [address, reason] of [["http://169.254.169.254/", "destination_unsafe"], ["https://kiroshi.lan:8443/api", "destination_self"]]) {
    assert.equal(await outcome(() => policy.forConnections, address), reason);
    assert.equal(await outcome(() => shared([new URL(address).origin]), address), "refused in the list");
  }
});

test("safeFetch and SafeWebSocket enforce no redirects, single pinned DNS lookup, and reject unsafe/rebinding resolutions", async () => {
  let redirectTargetHits = 0;
  const target = await listenHttp((_req, res) => {
    redirectTargetHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  const redirector = await listenHttp((req, res) => {
    res.writeHead(302, { Location: `${target.url}${req.url}` }).end();
  });
  const wsServer = new WebSocketServer({ noServer: true });
  let wsConnections = 0;
  wsServer.on("connection", (socket) => {
    wsConnections += 1;
    socket.send("hello");
    socket.close();
  });
  const wsRedirector = await listenHttp((_req, res) => res.writeHead(404).end());
  wsRedirector.server.on("upgrade", (req, socket) => {
    if (req.url === "/redirect") {
      socket.end(`HTTP/1.1 302 Found\r\nLocation: ws://127.0.0.1:${target.port}/ws\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wsServer.handleUpgrade(req, socket, Buffer.alloc(0), (ws) => wsServer.emit("connection", ws, req));
  });

  try {
    const policy = createPairingPolicy({
      origin: new URL("http://127.0.0.1:3780"),
      listen: { host: "127.0.0.1", port: 3780 },
      allowedOrigins: [`http://t3.example.invalid:${target.port}`],
    });
    const safeFetch = createSafeFetch(policy);

    // 1. Redirect is refused without ever contacting target
    await assert.rejects(
      safeFetch(`${redirector.url}/test`),
      (error) => error instanceof DestinationError && error.reason === "redirect_not_allowed",
    );
    assert.equal(redirectTargetHits, 0, "redirect target was never contacted");

    // 2. WebSocket redirect is never followed; unauthorized WebSocket fails cleanly without touching network
    const SafeWs = createSafeWebSocket(policy);
    const wsRedirectStatus = await new Promise((done) => {
      const ws = new SafeWs(`ws://127.0.0.1:${wsRedirector.port}/redirect`);
      ws.on("unexpected-response", (_req, res) => {
        ws.terminate();
        done(res.statusCode);
      });
      ws.on("error", () => {});
    });
    assert.equal(wsRedirectStatus, 302);
    assert.equal(redirectTargetHits, 0, "WS redirect target was never contacted");

    const deniedWsError = await new Promise((done) => {
      const ws = new SafeWs("ws://198.51.100.99:3773/ws");
      ws.on("error", (error) => done(error));
    });
    assert.ok(deniedWsError instanceof DestinationError && deniedWsError.reason === "destination_not_allowed");

    // 3. Allowed WebSocket connects cleanly
    const msg = await new Promise((done, reject) => {
      const ws = new SafeWs(`ws://127.0.0.1:${wsRedirector.port}/ws`);
      ws.on("message", (data) => done(data.toString()));
      ws.on("error", reject);
    });
    assert.equal(msg, "hello");
    assert.equal(wsConnections, 1);

    // 4. DNS lookup validation at actual connection time: single lookup, rejects unsafe/loopback/dual-record rebinding
    let lookupCalls = 0;
    let nextResolution = [{ address: "169.254.169.254", family: 4 }];
    const dnsPolicy = createPairingPolicy({
      origin: new URL("https://kiroshi.lan:8443"),
      listen: { host: "0.0.0.0", port: 8443 },
      allowedOrigins: [`http://t3.example.invalid:${target.port}`, `http://localhost:${target.port}`],
      resolver: async () => {
        lookupCalls += 1;
        return nextResolution;
      },
    });
    const dnsFetch = createSafeFetch(dnsPolicy);
    for (const bad of [
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "0.0.0.0", family: 4 }],
      [{ address: "224.0.0.1", family: 4 }],
      [{ address: "255.255.255.255", family: 4 }],
      [{ address: "fe80::1", family: 6 }],
      [{ address: "fd00:ec2::254", family: 6 }],
      [{ address: "::ffff:169.254.169.254", family: 6 }],
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "10.0.0.11", family: 4 }, { address: "169.254.169.254", family: 4 }],
    ]) {
      lookupCalls = 0;
      nextResolution = bad;
      await assert.rejects(
        dnsFetch(`http://t3.example.invalid:${target.port}/check`),
        (error) => error instanceof DestinationError && error.reason === "destination_unsafe",
        `must reject DNS resolution ${JSON.stringify(bad)}`,
      );
      assert.equal(lookupCalls, 1, "DNS resolved once per attempt");
    }
    // Loopback hostname resolving to non-loopback is also rejected
    lookupCalls = 0;
    nextResolution = [{ address: "10.0.0.11", family: 4 }];
    await assert.rejects(
      dnsFetch(`http://localhost:${target.port}/check`),
      (error) => error instanceof DestinationError && error.reason === "destination_unsafe",
    );
    assert.equal(lookupCalls, 1);

    // Valid loopback hostname resolves once and connects directly to resolved loopback IP
    lookupCalls = 0;
    nextResolution = [{ address: "127.0.0.1", family: 4 }];
    const ok = await dnsFetch(`http://localhost:${target.port}/ok`);
    assert.equal(ok.status, 200);
    assert.equal(lookupCalls, 1, "single pinned DNS lookup for actual connection");
    assert.equal(redirectTargetHits, 1);

    // SafeWebSocket also enforces single pinned DNS lookup and rejects unsafe DNS resolution
    const DnsWs = createSafeWebSocket(dnsPolicy);
    lookupCalls = 0;
    nextResolution = [{ address: "169.254.169.254", family: 4 }];
    const wsDnsErr = await new Promise((done) => {
      const ws = new DnsWs(`ws://t3.example.invalid:${target.port}/ws`);
      ws.on("error", done);
    });
    assert.ok(wsDnsErr instanceof DestinationError && wsDnsErr.reason === "destination_unsafe");
    assert.equal(lookupCalls, 1, "WS resolved DNS once and rejected unsafe IP");
  } finally {
    wsServer.close();
    await wsRedirector.close();
    await redirector.close();
    await target.close();
  }
});

test("real T3Client uses restricted fetch for renewals and 401 workaround stays bounded to 401 with safe enumerated fields only", async () => {
  let requests = [];
  let mode = "ok";
  const server = await listenHttp((req, res) => {
    requests.push({ method: req.method, url: req.url });
    if (mode === "redirect") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" }).end();
      return;
    }
    if (mode === "503") {
      res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "unavailable", secret: "nope" }));
      return;
    }
    if (mode === "401-revoked") {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "auth_invalid", credentialFailureReason: "session_revoked", leakedSecret: "do-not-keep", rawExtra: 123 }));
      return;
    }
    if (mode === "401-other") {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "auth_invalid", credentialFailureReason: "dpop_invalid", leakedSecret: "do-not-keep" }));
      return;
    }
    if (mode === "401-then-503") {
      if (requests.length === 1) res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "auth_invalid", credentialFailureReason: "session_revoked" }));
      else res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "unavailable" }));
      return;
    }
    if (mode === "401-oversized") {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ code: "auth_invalid", credentialFailureReason: "session_revoked", pad: "x".repeat(32 * 1024) }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ticket: "ok-ticket" }));
  });

  try {
    const policy = createPairingPolicy({ origin: new URL("http://127.0.0.1:3780"), listen: { host: "127.0.0.1", port: 3780 } });
    const dpopKey = generateDpopKey();
    const store = memoryCredentialStore({
      accessToken: "synthetic-token",
      dpopKey,
      sessionMethod: "dpop-access-token",
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    const connector = createLibraryConnector(policy);
    const conn = connector.open({ serverUrl: server.url, store, label: "Kiroshi" });

    // 1. Non-401 (503) does NOT trigger the 401 workaround probe
    requests = [];
    mode = "503";
    let err503;
    try {
      await conn.authenticate(AbortSignal.timeout(5_000));
    } catch (error) {
      err503 = error;
    }
    assert.equal(requests.length, 1, "503 must not trigger a second 401 classification request");
    assert.deepEqual(classify(err503), { effect: "retry" });

    // 2. 401 with session_revoked keeps ONLY safe enumerated fields and NO raw body
    requests = [];
    mode = "401-revoked";
    let errRevoked;
    try {
      await conn.authenticate(AbortSignal.timeout(5_000));
    } catch (error) {
      errRevoked = error;
    }
    assert.equal(requests.length, 2, "401 triggers the single bounded classification check");
    assert.deepEqual(errRevoked.body, { code: "auth_invalid", credentialFailureReason: "session_revoked" }, "no raw body fields kept");
    assert.equal(JSON.stringify(errRevoked.body).includes("do-not-keep"), false);
    assert.deepEqual(classify(errRevoked), { effect: "session_rejected", cause: "session_revoked" });

    // 3. 401 with non-definitive reason keeps transient retry handling and no raw body
    requests = [];
    mode = "401-other";
    let errOther;
    try {
      await conn.authenticate(AbortSignal.timeout(5_000));
    } catch (error) {
      errOther = error;
    }
    assert.deepEqual(classify(errOther), { effect: "retry" });

    // 4. 401 followed by transient 503 on probe preserves retry handling
    requests = [];
    mode = "401-then-503";
    let errTransient;
    try {
      await conn.authenticate(AbortSignal.timeout(5_000));
    } catch (error) {
      errTransient = error;
    }
    assert.deepEqual(classify(errTransient), { effect: "retry" });

    // 5. 401 with oversized body (>16 KiB) is rejected by bounded fetch and preserves retry handling
    requests = [];
    mode = "401-oversized";
    let errOversized;
    try {
      await conn.authenticate(AbortSignal.timeout(5_000));
    } catch (error) {
      errOversized = error;
    }
    assert.deepEqual(classify(errOversized), { effect: "retry" });

    // 6. Token renewal path through real T3Client refuses redirects via the same restricted fetch
    const renewableToken = `${Buffer.from(JSON.stringify({ kind: "session", rnw: 1 })).toString("base64url")}.synthetic-sig`;
    const expiredStore = memoryCredentialStore({
      accessToken: renewableToken,
      dpopKey,
      sessionMethod: "dpop-access-token",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const renewing = T3Client.create({
      baseUrl: server.url,
      credentials: expiredStore,
      renewPairingSessions: true,
      fetch: createSafeFetch(policy),
      webSocket: createSafeWebSocket(policy),
    });
    requests = [];
    mode = "redirect";
    await assert.rejects(renewing.auth.websocketTicket(AbortSignal.timeout(5_000)), (error) => {
      assert.equal(requests.some((r) => r.url === "/oauth/token"), true, "renewal hit /oauth/token");
      return error.cause instanceof DestinationError && error.cause.reason === "redirect_not_allowed";
    });
    await renewing.close();
    await conn.close();
  } finally {
    await server.close();
  }
});

test("service authorizes destinations before any connector call and enforces narrowed allowlists across restarts", async () => {
  const fake = createFakeServers();
  const SERVER = "http://10.0.0.11:3773";
  let descriptorCalls = 0;
  const countedConnector = {
    async descriptor(serverUrl, signal) {
      descriptorCalls += 1;
      return fake.connector.descriptor(serverUrl, signal);
    },
    open: fake.connector.open,
  };
  fake.add(SERVER, "env-1");

  const port1 = await freePort();
  provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port1}/oauth/callback`);
  const state = join(scratch, "narrow-state");
  // Start personal loopback Controller WITHOUT SERVER in --pairing-origins
  let service = await startSignedIn({ scratch, provider, port: port1, connector: countedConnector, options: { state } });
  const alice = (await signIn(service, provider)).done.body;
  const blocked = await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER), environmentId: "env-1" } });
  assert.deepEqual([blocked.status, blocked.body.error.code, blocked.body.error.reason], [403, "denied", "destination_not_allowed"]);
  assert.equal(descriptorCalls, 0, "unauthorized destination was blocked before any network/connector call");
  const selfBlocked = await service.api("pairings", { method: "POST", session: alice.session, body: { link: `${service.origin}/pair#token=abc`, environmentId: "env-1" } });
  assert.deepEqual([selfBlocked.status, selfBlocked.body.error.reason], [403, "destination_self"]);
  assert.equal(descriptorCalls, 0);
  await service.stop();

  // Restart with SERVER allowed, pair it
  const port2 = await freePort();
  provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port2}/oauth/callback`);
  service = await startSignedIn({ scratch, provider, port: port2, connector: countedConnector, options: { state, "pairing-origins": JSON.stringify([SERVER]) } });
  const paired = await service.api("pairings", { method: "POST", session: alice.session, body: { link: fake.link(SERVER), environmentId: "env-1" } });
  assert.equal(paired.status, 201);
  await service.stop();

  // Restart WITHOUT SERVER in --pairing-origins: status refuses without contacting server, DELETE still cleans up locally
  const port3 = await freePort();
  provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port3}/oauth/callback`);
  service = await startSignedIn({ scratch, provider, port: port3, connector: countedConnector, options: { state } });
  try {
    const statusDenied = await service.api("pairings/env-1", { session: alice.session });
    assert.deepEqual([statusDenied.status, statusDenied.body.error.code, statusDenied.body.error.reason], [403, "denied", "destination_not_allowed"]);
    assert.equal(fake.open(SERVER), 0, "no connection was opened to the newly disallowed server");
    const removed = await service.api("pairings/env-1", { method: "DELETE", session: alice.session });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.session.state, "deleted");
  } finally {
    await service.stop();
  }
});

test("stalled stock OAuth pairing exchange aborts at its deadline and releases the in-progress pairing for safe retry", async () => {
  const openSockets = new Set();
  let mode = "stall-headers";
  let exchangeHits = 0;
  const fixture = createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          environmentId: "env-stalled",
          label: "Stalled",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.1.16",
          capabilities: { repositoryIdentity: false },
        }),
      );
      return;
    }
    if (req.url === "/oauth/token") {
      exchangeHits += 1;
      if (mode === "stall-headers") return;
      if (mode === "stall-body") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write("{");
        return;
      }
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "auth_invalid", reason: "invalid_pairing_token" }));
      return;
    }
    res.writeHead(404).end();
  });
  fixture.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });
  await new Promise((done) => fixture.listen(0, "127.0.0.1", done));
  const { port } = fixture.address();
  const serverUrl = `http://127.0.0.1:${port}`;
  const dir = join(scratch, "stalled-exchange-store");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const policy = createPairingPolicy({ origin: desktopOrigin("http://127.0.0.1:3780"), allowedOrigins: [serverUrl] });
    const pairings = createPairings({ dir, policy, probeMs: 350 });
    const user = { userId: "user-stalled" };

    // 1. Stalled headers abort promptly near probeMs (never hanging) and clear in-progress state.
    const startHeaders = Date.now();
    await assert.rejects(
      pairings.pair(user, { link: `${serverUrl}/pair#token=tok-1`, environmentId: "env-stalled" }),
      (error) => error instanceof PairingError && error.status === 503 && error.code === "server_unreachable",
    );
    assert.equal(exchangeHits, 1, "reached /oauth/token before timing out");
    assert.ok(Date.now() - startHeaders < 2000, "stalled headers aborted promptly at the exchange deadline");

    // 2. Stalled response body also aborts promptly and leaves no lingering credential files.
    mode = "stall-body";
    const startBody = Date.now();
    await assert.rejects(
      pairings.pair(user, { link: `${serverUrl}/pair#token=tok-2`, environmentId: "env-stalled" }),
      (error) => error instanceof PairingError && error.status === 503 && error.code === "server_unreachable",
    );
    assert.equal(exchangeHits, 2, "retry after stalled headers was not stuck on already_paired");
    assert.ok(Date.now() - startBody < 2000, "stalled body aborted promptly at the exchange deadline");

    // 3. Immediate safe retry once the server answers reaches /oauth/token cleanly (409 exchange_rejected, never 409 already_paired).
    mode = "reject";
    await assert.rejects(
      pairings.pair(user, { link: `${serverUrl}/pair#token=tok-3`, environmentId: "env-stalled" }),
      (error) => error instanceof PairingError && error.status === 409 && error.code === "exchange_rejected",
    );
    assert.equal(exchangeHits, 3);
    assert.deepEqual(pairings.list(user), []);
  } finally {
    for (const socket of openSockets) socket.destroy();
    await new Promise((done) => fixture.close(done));
  }
});
