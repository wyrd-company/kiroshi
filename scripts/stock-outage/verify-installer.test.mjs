// Tests the installer check against a synthetic release, so a refusal is proven as well as a pass.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { parseUpdateManifest, verifyInstaller } from "./verify-installer.mjs";

const bytes = Buffer.from("synthetic installer bytes\n");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const sha512 = createHash("sha512").update(bytes).digest("base64");
const name = "T3-Code-9.9.9-amd64.deb";

const release = (overrides = {}) => ({
  tag_name: "v9.9.9",
  html_url: "https://github.com/pingdotgg/t3code/releases/tag/v9.9.9",
  assets: [
    { name, size: bytes.length, digest: `sha256:${sha256}`, ...overrides },
    { name: "latest-linux.yml", size: 1, digest: "sha256:0", browser_download_url: "https://example.invalid/latest-linux.yml" },
    { name: "SHA256SUMS", size: 1, digest: "sha256:0" },
  ],
});

const manifest = ({ version = "9.9.9", size = bytes.length, digest = sha512 } = {}) => `version: ${version}
files:
  - url: T3-Code-x86_64.AppImage
    sha512: AAAA
    size: 1
    blockMapSize: 2
  - url: ${name}
    sha512: ${digest}
    size: ${size}
path: T3-Code-x86_64.AppImage
sha512: AAAA
releaseDate: '2026-12-12T11:56:38.096Z'
`;

const check = (input = {}) =>
  verifyInstaller({
    release: release(),
    manifestText: manifest(),
    manifestName: "latest-linux.yml",
    file: `/downloads/${name}`,
    bytes,
    version: "9.9.9",
    ...input,
  });

test("parses the electron-builder manifest entries", () => {
  const parsed = parseUpdateManifest(manifest());
  assert.equal(parsed.version, "9.9.9");
  assert.deepEqual(parsed.files[1], { url: name, sha512, size: bytes.length });
});

test("passes an installer whose digests, size and manifest version all match", () => {
  const { ok, record } = check();
  assert.equal(ok, true, record.problems.join("; "));
  assert.equal(record.local.sha256, sha256);
  assert.equal(record.published.manifestSha512, Buffer.from(sha512, "base64").toString("hex"));
});

test("refuses a SHA-256 that differs from the release asset digest", () => {
  const { ok, record } = check({ release: release({ digest: `sha256:${"0".repeat(64)}` }) });
  assert.equal(ok, false);
  assert.match(record.problems.join("\n"), /release asset digest/);
});

test("refuses a SHA-512 or size that differs from the manifest entry", () => {
  assert.equal(check({ manifestText: manifest({ digest: Buffer.alloc(64).toString("base64") }) }).ok, false);
  assert.equal(check({ manifestText: manifest({ size: bytes.length + 1 }) }).ok, false);
});

test("refuses a manifest for another version", () => {
  const { ok, record } = check({ manifestText: manifest({ version: "9.9.8" }) });
  assert.equal(ok, false);
  assert.match(record.problems.join("\n"), /version 9\.9\.8 differs from 9\.9\.9/);
});

test("refuses a file that is not an asset of the release or has no manifest entry", () => {
  assert.equal(check({ file: "/downloads/other.deb" }).ok, false);
});

test("refuses truncated bytes", () => {
  assert.equal(check({ bytes: bytes.subarray(1) }).ok, false);
});
