import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { asksForFingerprint, checkRequestOrigin, desktopOrigin, isPrivateNetworkHost } from "../src/origin.mjs";
import { fingerprint, frontendProof, isExcludedPath } from "../src/protocol.mjs";

test("the fingerprint is Desktop's: the first 24 hex digits of SHA-256 over the base64url key, in groups of four", () => {
  const publicKey = generateKeyPairSync("ml-dsa-44").publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const hex = createHash("sha256").update(publicKey).digest("hex");
  assert.equal(fingerprint(publicKey), `${hex.slice(0, 4)} ${hex.slice(4, 8)} ${hex.slice(8, 12)} ${hex.slice(12, 16)} ${hex.slice(16, 20)} ${hex.slice(20, 24)}`);
});

test("the proof is the JSON array devProxy encodes, with undefined fields as null for the watch", () => {
  assert.equal(new TextDecoder().decode(frontendProof("c", "i")), '["t3code-frontend-v1","c","i",null,null,null,null]');
  assert.equal(new TextDecoder().decode(frontendProof("c", "i", "/a?b", 200, "text/css", "d")), '["t3code-frontend-v1","c","i","/a?b",200,"text/css","d"]');
});

test("the excluded paths match the stock proxy's prefixes exactly", () => {
  for (const path of ["/api", "/api/x", "/ws", "/mcp/a", "/oauth", "/.well-known/t3"]) assert.ok(isExcludedPath(path), path);
  for (const path of ["/apix", "/", "/assets/api.js", "/wsx"]) assert.ok(!isExcludedPath(path), path);
});

test("Desktop's accepted origins: loopback, private network, .lan and tailnet hosts, as bare origins", () => {
  assert.equal(desktopOrigin("http://127.0.0.1:3780").origin, "http://127.0.0.1:3780");
  assert.equal(desktopOrigin("http://localhost:3780/").origin, "http://127.0.0.1:3780", "Desktop rewrites http://localhost");
  assert.equal(desktopOrigin("https://localhost:3780").origin, "https://localhost:3780");
  for (const value of ["https://kiroshi.lan:8443", "https://team.example.ts.net", "https://10.1.2.3", "https://192.168.1.4:8443", "https://kiroshi.home.arpa", "http://[fd00::1]:3780", "https://devbox"]) {
    assert.doesNotThrow(() => desktopOrigin(value), value);
  }
});

test("origins Desktop refuses stop the service with the reason", () => {
  const refusals = {
    "https://example.com": /not a loopback, private network or .lan host/u,
    "https://8.8.8.8": /not a loopback/u,
    "http://127.0.0.1:3780/kiroshi": /bare http or https origin/u,
    "http://127.0.0.1:3780?x=1": /bare/u,
    "http://user@127.0.0.1:3780": /bare/u,
    "ftp://127.0.0.1": /bare/u,
    "http://0.0.0.0:3780": /wildcard/u,
    "http://127.0.0.1:0": /port 0/u,
  };
  for (const [value, reason] of Object.entries(refusals)) assert.throws(() => desktopOrigin(value), reason, value);
});

test("Desktop asks for the fingerprint everywhere but loopback", () => {
  assert.equal(asksForFingerprint(desktopOrigin("http://127.0.0.1:3780")), false);
  assert.equal(asksForFingerprint(desktopOrigin("https://localhost:3780")), false);
  assert.equal(asksForFingerprint(desktopOrigin("https://kiroshi.lan:8443")), true);
  assert.equal(asksForFingerprint(desktopOrigin("http://10.0.0.5:3780")), true);
});

test("private network classification follows the pinned host rules", () => {
  for (const host of ["127.0.0.2", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.1", "100.64.0.1", "169.254.1.1", "198.18.0.1", "fe80::1", "fc00::1", "::ffff:10.0.0.1", "box.local", "a.localhost", "devbox"]) {
    assert.ok(isPrivateNetworkHost(host), host);
  }
  for (const host of ["172.32.0.1", "100.128.0.1", "8.8.8.8", "example.com", "2001:db8::1", "::ffff:8.8.8.8"]) assert.ok(!isPrivateNetworkHost(host), host);
});

test("requests must name the external origin's host and come from Desktop's app origin or none", () => {
  const origin = desktopOrigin("https://kiroshi.lan:8443");
  assert.equal(checkRequestOrigin({ host: "kiroshi.lan:8443" }, origin), null);
  assert.equal(checkRequestOrigin({ host: "KIROSHI.lan:8443", origin: "t3code://app" }, origin), null);
  assert.equal(checkRequestOrigin({ host: "kiroshi.lan:8443", origin: "https://kiroshi.lan:8443" }, origin), null);
  assert.equal(checkRequestOrigin({ host: "attacker.example:8443" }, origin).status, 421);
  assert.equal(checkRequestOrigin({ host: "kiroshi.lan:8443", origin: "https://attacker.example" }, origin).status, 403);
  assert.equal(checkRequestOrigin({ host: "kiroshi.lan:8443", origin: "null" }, origin).status, 403);
  assert.equal(checkRequestOrigin({ host: "other:1", origin: "t3code://app" }, origin, { anyHost: true }), null);
  assert.equal(checkRequestOrigin({ host: "443.example" }, desktopOrigin("https://kiroshi.lan")).status, 421);
  assert.equal(checkRequestOrigin({ host: "kiroshi.lan" }, desktopOrigin("https://kiroshi.lan")), null, "the default port is not part of Host");
});
