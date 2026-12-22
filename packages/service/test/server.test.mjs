import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { resolveConfiguration, startService } from "../src/main.mjs";
import { CHALLENGE_HEADER, WATCH_PATH } from "../src/protocol.mjs";
import { packageInfo } from "../src/version.mjs";
import { fetchAsset, get, openWatch } from "./support/desktop.mjs";
import { makeBuild } from "./support/builds.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-server-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const freePort = () =>
  new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

let counter = 0;
async function start({ build, state, origin, rollback, holdListen, staging, pluginBundles, tls, port } = {}) {
  counter += 1;
  port ??= await freePort();
  const stateDir = state ?? join(scratch, `state-${counter}`);
  const options = { state: stateDir, origin: origin ?? `http://127.0.0.1:${port}`, listen: `127.0.0.1:${port}` };
  if (build) options.build = build;
  if (rollback) options.rollback = true;
  if (staging) options["staging-control"] = `127.0.0.1:${await freePort()}`;
  if (holdListen) options["staging-hold-listen"] = true;
  if (pluginBundles) options["plugin-bundles"] = pluginBundles;
  if (tls) Object.assign(options, { "tls-cert": tls.cert, "tls-key": tls.key });
  const events = [];
  const running = await startService(resolveConfiguration(options, {}), { log: (event, fields) => events.push({ event, ...fields }) });
  const control = running.control ? `http://127.0.0.1:${running.control.address().port}` : null;
  return { ...running, events, state: stateDir, port, origin: options.origin, control };
}

const post = (control, path) =>
  new Promise((done, reject) => {
    const outgoing = httpRequest(`${control}${path}`, { method: "POST" }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => done(JSON.parse(Buffer.concat(chunks).toString() || "null")));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });

const one = makeBuild(join(scratch, "one"), "one");
const two = makeBuild(join(scratch, "two"), "two");

test("Desktop accepts the watch and every asset, and the fingerprint matches the service's", async () => {
  const service = await start({ build: one });
  try {
    const watch = await openWatch(service.origin);
    assert.ok(watch, "Desktop would accept the watch");
    assert.equal(watch.fingerprint, service.identity.fingerprint);
    assert.equal(watch.identity.instance, service.service.instance);
    assert.equal(watch.contentType, "text/event-stream");
    const first = await new Promise((done) => watch.stream.once("data", (chunk) => done(chunk.toString())));
    assert.equal(first, ": connected\n\n");

    const document = await fetchAsset(service.origin, "/", watch.identity, { accept: "text/html,*/*" });
    assert.equal(document.status, 200);
    assert.equal(document.type, "text/html; charset=utf-8");
    assert.equal(document.body.toString(), readFileSync(join(one, "index.html"), "utf8"));
    const route = await fetchAsset(service.origin, "/settings/general?x=1", watch.identity, { accept: "text/html" });
    assert.equal(route.body.toString(), document.body.toString(), "an app route gets index.html, as Desktop's folder serving does");
    const script = await fetchAsset(service.origin, "/assets/entry.js", watch.identity);
    assert.equal(script.type, "text/javascript; charset=utf-8");
    assert.equal(script.body.toString(), 'globalThis.marker = "one";\n');
    const style = await fetchAsset(service.origin, "/assets/style.css?v=2", watch.identity);
    assert.equal(style.type, "text/css; charset=utf-8");
    const missing = await fetchAsset(service.origin, "/assets/missing.js", watch.identity);
    assert.equal(missing.status, 404, "a missing chunk is a verified 404, which the page sees as a failed import");
    // From <state>/builds/<id>/assets, three steps up reach <state>, which holds the private key.
    const outside = await fetchAsset(service.origin, "/assets/..%2f..%2f..%2fidentity%2fsigning-key.pem", watch.identity);
    assert.equal(outside.status, 404, "the signing key is never served");
    assert.ok(readFileSync(join(service.state, "identity", "signing-key.pem")).length > 0, "the path names the real key");
    assert.equal((await fetchAsset(service.origin, "/%00", watch.identity)).status, 400);
    watch.close();
  } finally {
    await service.stop();
  }
});

test("the configuration asset is signed, names the endpoints and holds no credential", async () => {
  const service = await start({ build: one });
  try {
    const watch = await openWatch(service.origin);
    const asset = await fetchAsset(service.origin, "/kiroshi-config.json", watch.identity);
    assert.equal(asset.status, 200);
    const configuration = JSON.parse(asset.body);
    assert.deepEqual(configuration, {
      kind: "kiroshi-service-configuration",
      version: 1,
      origin: service.origin,
      apiUrl: `${service.origin}/api/`,
      eventsUrl: `ws://127.0.0.1:${service.port}/ws`,
    });
    assert.doesNotMatch(asset.body.toString(), /token|secret|password|bearer|cookie|BEGIN|key/iu);
    assert.ok(!asset.body.toString().includes(service.identity.publicKey));
    watch.close();
  } finally {
    await service.stop();
  }
});

test("Desktop refuses tampered bytes, a missing proof and responses from another instance", async () => {
  const service = await start({ build: one });
  try {
    const watch = await openWatch(service.origin);
    const tampered = await fetchAsset(service.origin, "/assets/entry.js", watch.identity, { tamper: (body) => Buffer.from(body.toString().replace("one", "evil")) });
    assert.deepEqual(tampered, { status: 503, reason: "proof" });
    const stranger = await fetchAsset(service.origin, "/assets/entry.js", { ...watch.identity, instance: "another-instance" });
    assert.equal(stranger.status, 503);
    // The stock plugin answers excluded paths and other methods with an unsigned 404.
    const excluded = await fetchAsset(service.origin, "/api/session", watch.identity);
    assert.equal(excluded.status, 503);
    watch.close();
  } finally {
    await service.stop();
  }
});

test("a restart keeps the key and changes the instance; Desktop adopts the replacement only through a new watch", async () => {
  const first = await start({ build: one });
  const port = first.port;
  const watch = await openWatch(first.origin);
  await first.stop();
  const second = await start({ state: first.state, port });
  try {
    assert.equal(second.identity.publicKey, first.identity.publicKey);
    assert.notEqual(second.service.instance, first.service.instance);
    assert.equal((await fetchAsset(second.origin, "/assets/entry.js", watch.identity)).status, 503, "the old instance gets 503 from the replacement");
    const reopened = await openWatch(second.origin, { publicKey: watch.selection.publicKey });
    assert.ok(reopened, "the saved key accepts the replacement");
    assert.equal((await fetchAsset(second.origin, "/assets/entry.js", reopened.identity)).status, 200);
    reopened.close();
  } finally {
    watch.close();
    await second.stop();
  }
});

test("a service with another key at the saved address is refused", async () => {
  const first = await start({ build: one });
  const port = first.port;
  const saved = (await openWatch(first.origin)).selection;
  await first.stop();
  const impostor = await start({ build: one, port });
  try {
    assert.notEqual(impostor.identity.publicKey, saved.publicKey);
    assert.equal(await openWatch(impostor.origin, { publicKey: saved.publicKey }), null);
  } finally {
    await impostor.stop();
  }
});

test("promotion serves the candidate and rollback the known-good build, under the same key", async () => {
  const first = await start({ build: one });
  const { port, state } = first;
  const key = first.identity.publicKey;
  await first.stop();
  const promoted = await start({ state, port, build: two });
  let watch = await openWatch(promoted.origin, { publicKey: key });
  assert.equal((await fetchAsset(promoted.origin, "/assets/entry.js", watch.identity)).body.toString(), 'globalThis.marker = "two";\n');
  watch.close();
  await promoted.stop();
  const rolledBack = await start({ state, port, rollback: true });
  try {
    watch = await openWatch(rolledBack.origin, { publicKey: key });
    assert.equal((await fetchAsset(rolledBack.origin, "/assets/entry.js", watch.identity)).body.toString(), 'globalThis.marker = "one";\n');
    assert.equal(rolledBack.build.change.kind, "rollback");
    watch.close();
  } finally {
    await rolledBack.stop();
  }
});

test("only the external origin's host and Desktop's page origin are answered; other callers get the health check alone", async () => {
  const service = await start({ build: one });
  try {
    const challenge = "0".repeat(32);
    const wrongHost = await get(service.origin, "/", { host: `attacker.example:${service.port}`, [CHALLENGE_HEADER]: challenge });
    assert.equal(wrongHost.status, 421);
    const foreign = await get(service.origin, "/kiroshi-config.json", { origin: "https://attacker.example", [CHALLENGE_HEADER]: challenge });
    assert.equal(foreign.status, 403);
    const desktopPage = await get(service.origin, "/kiroshi-config.json", { origin: "t3code://app", [CHALLENGE_HEADER]: challenge });
    assert.equal(desktopPage.status, 200);
    const unsigned = await get(service.origin, "/", {});
    assert.equal(unsigned.status, 404);
    assert.match(unsigned.body.toString(), /Use Custom Frontend/u);
    const health = await get(service.origin, "/healthz", { host: "anything:1" });
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), { status: "ok", version: packageInfo().version, fingerprint: service.identity.fingerprint, build: service.build.id, knownGood: null });
    const badChallenge = await get(service.origin, WATCH_PATH, { [CHALLENGE_HEADER]: "not-hex" });
    assert.equal(badChallenge.status, 404);
  } finally {
    await service.stop();
  }
});

test("approved plugin bundles are served signed below /plugins/ and nothing else is", async () => {
  const bundles = join(scratch, "bundles");
  mkdirSync(join(bundles, "synthetic", "1.0.0"), { recursive: true });
  writeFileSync(join(bundles, "synthetic", "1.0.0", "index.js"), "export const loaded = true;\n");
  const service = await start({ build: one, pluginBundles: bundles });
  try {
    const watch = await openWatch(service.origin);
    const bundle = await fetchAsset(service.origin, "/plugins/synthetic/1.0.0/index.js", watch.identity);
    assert.equal(bundle.status, 200);
    assert.equal(bundle.type, "text/javascript; charset=utf-8");
    assert.equal(bundle.body.toString(), "export const loaded = true;\n");
    assert.equal((await fetchAsset(service.origin, "/plugins/synthetic/1.0.0/missing.js", watch.identity)).status, 404);
    assert.equal((await fetchAsset(service.origin, "/plugins/..%2f..%2fone/index.html", watch.identity)).status, 404);
    watch.close();
  } finally {
    await service.stop();
  }
  const without = await start({ build: one });
  try {
    const watch = await openWatch(without.origin);
    assert.equal((await fetchAsset(without.origin, "/plugins/synthetic/1.0.0/index.js", watch.identity)).status, 404);
    watch.close();
  } finally {
    await without.stop();
  }
});

test("staging controls hold the listener, end, hold and stall the watch while assets keep answering", async () => {
  const service = await start({ build: one, staging: true, holdListen: true });
  try {
    assert.equal(await openWatch(service.origin), null, "nothing listens while held");
    assert.deepEqual(await post(service.control, "/listen"), { listening: true, port: service.port });
    const watch = await openWatch(service.origin);
    assert.ok(watch);
    const ended = new Promise((done) => watch.stream.once("end", done));
    watch.stream.resume();
    assert.deepEqual(await post(service.control, "/watches/end"), { ended: 1 });
    await ended;
    assert.equal((await fetchAsset(service.origin, "/assets/entry.js", watch.identity)).status, 200, "assets answer the same instance after the watch ended");

    await post(service.control, "/watches/hold");
    const pending = openWatch(service.origin);
    const outcome = await Promise.race([pending.then(() => "answered"), sleep(400).then(() => "unanswered")]);
    assert.equal(outcome, "unanswered");
    assert.equal((await fetchAsset(service.origin, "/assets/entry.js", watch.identity)).status, 200, "assets answer while the watch is held");
    assert.deepEqual(await post(service.control, "/watches/release"), { answered: 1 });
    const released = await pending;
    assert.ok(released);
    assert.deepEqual(service.service.status().watches, { open: 1, held: 0, stalled: false, holding: false });
    released.close();
  } finally {
    await service.stop();
  }
});

test("staging lists the open watches and stalls one of them alone", async () => {
  const service = await start({ build: one, staging: true });
  try {
    const first = await openWatch(service.origin);
    const second = await openWatch(service.origin);
    const listed = await new Promise((done, reject) => httpRequest(`${service.control}/watches`, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => done(JSON.parse(Buffer.concat(chunks).toString())));
    }).on("error", reject).end());
    assert.equal(listed.length, 2);
    const ports = [first.stream.socket.localPort, second.stream.socket.localPort];
    assert.deepEqual(listed.map((watch) => watch.remotePort), ports, "each watch names the client's port");
    assert.ok(listed.every((watch) => watch.remoteAddress === "127.0.0.1" && !watch.stalled && /^watch-\d+$/u.test(watch.id)));
    assert.deepEqual(await post(service.control, `/watches/stall?watch=${listed[0].id}`), { stalled: 1 });
    assert.deepEqual(service.service.watches().map((watch) => watch.stalled), [true, false]);
    assert.equal(service.service.status().watches.stalled, false, "the other watch keeps its heartbeat");
    assert.deepEqual(await post(service.control, `/watches/resume?watch=${listed[0].id}`), { resumed: 1 });
    assert.deepEqual(service.service.watches().map((watch) => watch.stalled), [false, false]);
    first.close();
    second.close();
  } finally {
    await service.stop();
  }
});

test("a stalled watch sends no heartbeat until resumed", async () => {
  const { createFrontendServer } = await import("../src/server.mjs");
  const { loadIdentity } = await import("../src/identity.mjs");
  const { desktopOrigin } = await import("../src/origin.mjs");
  const port = await freePort();
  const origin = desktopOrigin(`http://127.0.0.1:${port}`);
  const server = createFrontendServer({ folder: one, build: "test", identity: loadIdentity(join(scratch, "stall")), origin, heartbeatMs: 50 });
  await server.listen("127.0.0.1", port);
  try {
    const watch = await openWatch(origin.href);
    const chunks = [];
    watch.stream.on("data", (chunk) => chunks.push(chunk.toString()));
    await sleep(180);
    assert.ok(chunks.filter((chunk) => chunk === ": ping\n\n").length >= 2, "heartbeats arrive");
    server.stallWatches(true);
    await sleep(20);
    const before = chunks.length;
    await sleep(200);
    assert.equal(chunks.length, before, "no heartbeat while stalled");
    server.stallWatches(false);
    await sleep(120);
    assert.ok(chunks.length > before);
    watch.close();
    // One watch alone, on two new watches: the other keeps its heartbeat.
    const [one, other] = [await openWatch(origin.href), await openWatch(origin.href)];
    const [oneChunks, otherChunks] = [[], []];
    one.stream.on("data", (chunk) => oneChunks.push(chunk.toString()));
    other.stream.on("data", (chunk) => otherChunks.push(chunk.toString()));
    server.stallWatches(true, server.watches().find((listed) => listed.remotePort === one.stream.socket.localPort).id);
    await sleep(20);
    const stalledBefore = oneChunks.length;
    const otherBefore = otherChunks.length;
    await sleep(200);
    assert.equal(oneChunks.length, stalledBefore, "no heartbeat on the stalled watch");
    assert.ok(otherChunks.length >= otherBefore + 2, "the other watch keeps its heartbeat");
    assert.throws(() => server.stallWatches(true, "watch-0"), /No open watch watch-0/u);
    one.close();
    other.close();
  } finally {
    await server.close();
  }
});

// A certificate for kiroshi.lan, made once, for the services the tests run over HTTPS.
let testTls = null;
function tlsForTests() {
  if (testTls) return testTls;
  const dir = join(scratch, "watch-tls");
  mkdirSync(dir);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=kiroshi.lan", "-addext", "subjectAltName=DNS:kiroshi.lan", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  testTls = { cert: readFileSync(join(dir, "cert.pem")), key: readFileSync(join(dir, "key.pem")) };
  return testTls;
}

async function watchServer(options = {}, { https = false } = {}) {
  const { createFrontendServer } = await import("../src/server.mjs");
  const { loadIdentity } = await import("../src/identity.mjs");
  const { desktopOrigin } = await import("../src/origin.mjs");
  const port = await freePort();
  const origin = desktopOrigin(https ? `https://kiroshi.lan:${port}` : `http://127.0.0.1:${port}`);
  const tls = https ? tlsForTests() : null;
  const events = [];
  const server = createFrontendServer({ folder: one, build: "test", identity: loadIdentity(join(scratch, "given-up")), origin, heartbeatMs: 50, log: (event, fields) => events.push({ event, ...fields }), tls, ...options });
  await server.listen("127.0.0.1", port);
  // Each watch as Desktop holds it: open while its stream has not ended. How it ended is kept: the
  // response completes when the service ends it as an HTTP response; otherwise the client's own
  // socket sees an end when the service closed the connection, and a read error ECONNRESET when it
  // reset it. The response itself reports ECONNRESET for either.
  const watch = async (from) => {
    const opened = await openWatch(origin.href, { localAddress: from, ...(https ? { ca: tls.cert, address: "127.0.0.1" } : {}) });
    const state = { ...opened, ended: false, complete: false, end: false, error: null, beats: 0 };
    opened.stream.on("data", (chunk) => {
      if (chunk.toString() === ": ping\n\n") state.beats += 1;
    });
    opened.stream.on("error", () => {});
    opened.stream.on("end", () => {
      state.complete = true;
    });
    opened.stream.socket.on("end", () => {
      state.end = true;
    });
    opened.stream.socket.on("error", (error) => {
      state.error = error.code ?? error.message;
    });
    opened.stream.on("close", () => {
      state.ended = true;
    });
    return state;
  };
  const idOf = (state) => server.watches().find((listed) => listed.remotePort === state.stream.socket.localPort)?.id;
  return { server, watch, idOf, events };
}

test("the service ends a watch Desktop gave up, once Desktop opens a newer one, and no other", async () => {
  const { server, watch, idOf, events } = await watchServer();
  try {
    const stalled = await watch();
    const other = await watch();
    server.stallWatches(true, idOf(stalled));
    await sleep(300);
    assert.equal(stalled.ended, false, "a silent watch stays open while no newer watch shows that Desktop gave it up");
    const reopened = await watch();
    await sleep(60);
    assert.equal(stalled.ended, true, "Desktop's newer watch from the same address ends the one it gave up");
    assert.ok(events.some((event) => event.event === "watch-given-up" && event.newer === idOf(reopened)));
    // A watch from the same address that opened before two silent intervals is not Desktop's
    // reconnect, which comes after three: the silent watch stays until one that is.
    server.stallWatches(true, idOf(reopened));
    const early = await watch();
    await sleep(250);
    assert.equal(reopened.ended, false, "a watch opened early in the silence does not end it");
    const late = await watch();
    await sleep(60);
    assert.equal(reopened.ended, true);
    const beats = other.beats;
    await sleep(120);
    assert.ok(other.beats > beats && !other.ended && !early.ended && !late.ended, "the watches Desktop follows keep their heartbeat and stay open");
    assert.deepEqual(server.watches().map((listed) => listed.id), [idOf(other), idOf(early), idOf(late)]);
    for (const state of [other, early, late]) state.close();
  } finally {
    await server.close();
  }
});

for (const protocol of ["HTTP", "HTTPS"]) {
  test(`over ${protocol}, a watch Desktop gave up is ended with a reset of its own connection, and the newer watch and the followed one keep going`, async () => {
    const { server, watch, idOf, events } = await watchServer({}, { https: protocol === "HTTPS" });
    try {
      const followed = await watch();
      const stalled = await watch();
      const stalledId = idOf(stalled);
      server.stallWatches(true, stalledId);
      await sleep(300);
      const reopened = await watch();
      const reopenedId = idOf(reopened);
      await waitUntil(() => stalled.ended, 1000);
      assert.deepEqual({ error: stalled.error, end: stalled.end, complete: stalled.complete }, { error: "ECONNRESET", end: false, complete: false }, "Desktop's connection for the given-up watch is reset, not closed, which would wait behind unacknowledged bytes");
      const givenUp = events.filter((event) => event.event === "watch-given-up");
      assert.deepEqual(givenUp.map(({ watch: id, newer, ended }) => ({ id, newer, ended })), [{ id: stalledId, newer: reopenedId, ended: "reset" }], "only the given-up watch is reset");
      await waitUntil(() => events.some((event) => event.event === "watch-close" && event.watch === stalledId), 1000);
      const beats = [followed.beats, reopened.beats];
      await sleep(150);
      assert.ok(followed.beats > beats[0] && reopened.beats > beats[1], "the followed watch and the newer one keep their heartbeat");
      for (const state of [followed, reopened]) assert.deepEqual({ ended: state.ended, error: state.error }, { ended: false, error: null });
      assert.deepEqual(server.watches().map((listed) => listed.id), [idOf(followed), reopenedId]);
      assert.equal(events.filter((event) => event.event === "watch-reset-unavailable").length, 0, "no watch fell back to a close");
      followed.close();
      reopened.close();
      if (protocol === "HTTPS") await waitUntil(() => server.trackedConnections() === 0, 2000);
    } finally {
      await server.close();
    }
  });

  test(`over ${protocol}, a watch the service ends for any other reason is closed as before, never reset`, async () => {
    const { server, watch, events } = await watchServer({}, { https: protocol === "HTTPS" });
    try {
      const first = await watch();
      const second = await watch();
      assert.equal(server.endWatches(), 2);
      await waitUntil(() => first.ended && second.ended, 1000);
      for (const state of [first, second]) assert.deepEqual({ complete: state.complete, error: state.error }, { complete: true, error: null }, "the staging end completes the response");
      const third = await watch();
      await server.close();
      await waitUntil(() => third.ended, 1000);
      assert.deepEqual({ complete: third.complete, error: third.error }, { complete: true, error: null }, "stopping the service completes the response");
      assert.equal(events.filter((event) => event.event === "watch-given-up" || event.event === "watch-reset-unavailable").length, 0);
      if (protocol === "HTTPS") await waitUntil(() => server.trackedConnections() === 0, 2000);
    } finally {
      await server.close().catch(() => {});
    }
  });
}

test("a newer watch from another address does not end a silent one", { skip: process.platform !== "linux" && "binds 127.0.0.2, which Linux routes on loopback" }, async () => {
  const { server, watch, idOf } = await watchServer();
  try {
    const stalled = await watch();
    server.stallWatches(true, idOf(stalled));
    await sleep(300);
    const elsewhere = await watch("127.0.0.2");
    await sleep(60);
    assert.equal(stalled.ended, false, "another computer's watch says nothing about this one");
    assert.equal(server.watches().find((listed) => listed.id === idOf(elsewhere)).remoteAddress, "127.0.0.2");
    const reconnect = await watch();
    await sleep(60);
    assert.equal(stalled.ended, true);
    elsewhere.close();
    reconnect.close();
  } finally {
    await server.close();
  }
});

test("a watch whose heartbeats the peer has not acknowledged counts as silent, and one that recovered for an interval as followed", async () => {
  const { connectionKey } = await import("../src/delivery.mjs");
  const blocked = new Set();
  let server;
  const sendQueues = async (localPorts) => new Map(server.watches().map((listed) => [connectionKey([...localPorts][0], listed.remoteAddress, listed.remotePort), blocked.has(listed.remotePort) ? 9 : 0]));
  ({ server } = await watchServer({ sendQueues }));
  server.port = server.server.address().port;
  const { watch, idOf } = { watch: async () => {
    const { openWatch: open } = await import("./support/desktop.mjs");
    const opened = await open(`http://127.0.0.1:${server.port}`);
    const state = { ...opened, ended: false };
    opened.stream.resume();
    opened.stream.on("close", () => {
      state.ended = true;
    });
    return state;
  }, idOf: null };
  try {
    const lost = await watch();
    const other = await watch();
    blocked.add(lost.stream.socket.localPort);
    await sleep(300);
    assert.equal(lost.ended, false, "kept while no newer watch arrived, as for a computer asleep");
    const reconnect = await watch();
    await sleep(60);
    assert.equal(lost.ended, true, "the newer watch ends the one whose bytes never arrived");
    // Delivery resumed just before Desktop's newer watch: still the watch it gave up.
    blocked.add(reconnect.stream.socket.localPort);
    await sleep(250);
    blocked.delete(reconnect.stream.socket.localPort);
    await sleep(20);
    const late = await watch();
    await sleep(60);
    assert.equal(reconnect.ended, true);
    // Delivery resumed and stayed for an interval with no newer watch: followed again.
    blocked.add(late.stream.socket.localPort);
    await sleep(250);
    blocked.delete(late.stream.socket.localPort);
    await sleep(150);
    const unrelated = await watch();
    await sleep(100);
    assert.equal(late.ended, false, "a watch that recovered and was not replaced counts as followed");
    assert.ok(!other.ended && !unrelated.ended);
    for (const state of [other, late, unrelated]) state.close();
  } finally {
    await server.close();
  }
});

test("the kernel's send queue shows bytes the peer has not acknowledged", { skip: process.platform !== "linux" && "the send queue is read from Linux's /proc" }, async () => {
  const { createServer: createTcpServer, connect } = await import("node:net");
  const { connectionKey, readSendQueues } = await import("../src/delivery.mjs");
  const sockets = [];
  const server = createTcpServer((socket) => sockets.push(socket));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  const reading = connect(port, "127.0.0.1");
  const stuck = connect(port, "127.0.0.1");
  await waitUntil(() => sockets.length === 2);
  try {
    stuck.pause();
    const [toReading, toStuck] = [reading, stuck].map((client) => sockets.find((socket) => socket.remotePort === client.localPort));
    toReading.write("x");
    const chunk = Buffer.alloc(1024 * 1024);
    for (let index = 0; index < 64 && toStuck.write(chunk); index += 1);
    await sleep(200);
    const queues = await readSendQueues(new Set([port]));
    assert.equal(queues.get(connectionKey(port, toReading.remoteAddress, toReading.remotePort)), 0, "a peer that reads acknowledges everything");
    assert.ok(queues.get(connectionKey(port, toStuck.remoteAddress, toStuck.remotePort)) > 0, "a peer that stopped reading leaves bytes unacknowledged");
  } finally {
    for (const socket of [...sockets, reading, stuck]) socket.destroy();
    await new Promise((done) => server.close(done));
  }
});

async function waitUntil(predicate, timeout = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("timed out");
    await sleep(10);
  }
}

test("HTTPS on a private host: Desktop accepts the watch and assets over TLS", async () => {
  // openssl is part of the CI runner image and the workspace; the live check also covers HTTPS.
  const dir = join(scratch, "tls");
  mkdirSync(dir);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=kiroshi.lan", "-addext", "subjectAltName=DNS:kiroshi.lan", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
  const port = await freePort();
  const service = await start({ build: one, port, origin: `https://kiroshi.lan:${port}`, tls: { cert: join(dir, "cert.pem"), key: join(dir, "key.pem") } });
  try {
    const ca = readFileSync(join(dir, "cert.pem"));
    const address = "127.0.0.1";
    const watch = await openWatch(service.origin, { ca, address });
    assert.ok(watch);
    assert.equal(watch.fingerprint, service.identity.fingerprint);
    assert.equal((await fetchAsset(service.origin, "/assets/entry.js", watch.identity, { ca, address })).status, 200);
    const configuration = JSON.parse((await fetchAsset(service.origin, "/kiroshi-config.json", watch.identity, { ca, address })).body);
    assert.equal(configuration.apiUrl, `https://kiroshi.lan:${port}/api/`);
    assert.equal(configuration.eventsUrl, `wss://kiroshi.lan:${port}/ws`);
    assert.equal(new URL("v1/calls", configuration.apiUrl).href, `https://kiroshi.lan:${port}/api/v1/calls`, "contract paths resolve below the API base");
    assert.equal(await openWatch(service.origin, { address }), null, "an untrusted certificate fails the connection");
    assert.equal(await openWatch(`https://127.0.0.1:${port}`, { ca }), null, "a certificate for another name fails the connection");
    watch.close();
  } finally {
    await service.stop();
  }
});

test("the configuration is resolved from options and environment, and refuses what Desktop cannot use", () => {
  const env = { KIROSHI_STATE: "/s", KIROSHI_ORIGIN: "https://kiroshi.lan:8443", KIROSHI_LISTEN: "0.0.0.0:8443", KIROSHI_BUILD: "/b" };
  const resolved = resolveConfiguration({}, env);
  assert.equal(resolved.origin.origin, "https://kiroshi.lan:8443");
  assert.deepEqual(resolved.listen, { host: "0.0.0.0", port: 8443 });
  assert.equal(resolved.build, "/b");
  assert.deepEqual(resolveConfiguration({ state: "/s" }, {}).listen, { host: "127.0.0.1", port: 3780 });
  assert.equal(resolveConfiguration({ state: "/s", origin: "https://kiroshi.lan" }, {}).listen.port, 443);
  assert.throws(() => resolveConfiguration({}, {}), /--state/u);
  assert.throws(() => resolveConfiguration({ state: "/s", origin: "https://example.com" }, {}), /example.com is not a loopback/u);
  assert.throws(() => resolveConfiguration({ state: "/s", "tls-cert": "/c" }, {}), /both tls\.cert .* and tls\.key/u);
  assert.throws(() => resolveConfiguration({ state: "/s", "staging-control": "0.0.0.0:1" }, {}), /loopback/u);
  assert.throws(() => resolveConfiguration({ state: "/s", "staging-hold-listen": true }, {}), /needs staging\.control/u);
  assert.throws(() => resolveConfiguration({ state: "/s", listen: "nope" }, {}), /host:port/u);
});

test("the signed request total keeps counting past the recent requests the service keeps", async () => {
  const service = await start({ build: one });
  try {
    const watch = await openWatch(service.origin);
    const before = service.service.status();
    for (let batch = 0; batch < 51; batch += 1) await Promise.all(Array.from({ length: 100 }, () => fetchAsset(service.origin, "/assets/missing.js", watch.identity)));
    const after = service.service.status();
    assert.equal(service.service.requests.length, 5000, "the service keeps only the latest requests");
    assert.equal(after.signedRequests - before.signedRequests, 5100);
    assert.equal(after.requests - before.requests, 5100);
    watch.close();
  } finally {
    await service.stop();
  }
});
