// Tests the installer check against synthetic releases, so each refusal is proven as well as the pass.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseUpdateManifest, verifyInstaller } from "./verify-installer.mjs";

const name = "T3-Code-9.9.9-amd64.deb";
const real = Buffer.from("synthetic installer bytes\n");
const digests = (bytes) => ({
  sha256: createHash("sha256").update(bytes).digest("hex"),
  sha512: createHash("sha512").update(bytes).digest("hex"),
});

const baselineFor = (bytes, overrides = {}) => ({
  repository: "pingdotgg/t3code",
  tag: "v9.9.9",
  installer: { name, bytes: bytes.length, ...digests(bytes) },
  manifest: { name: "latest-linux.yml", version: "9.9.9" },
  ...overrides,
});

// Release records that describe `bytes` consistently, as GitHub would publish them.
const releaseFor = (bytes, { tag = "v9.9.9", assetTag = tag, manifestTag = tag, draft = false, assetName = name } = {}) => ({
  tag_name: tag,
  draft,
  html_url: `https://github.com/pingdotgg/t3code/releases/tag/${tag}`,
  assets: [
    {
      name: assetName,
      size: bytes.length,
      digest: `sha256:${digests(bytes).sha256}`,
      browser_download_url: `https://github.com/pingdotgg/t3code/releases/download/${assetTag}/${assetName}`,
    },
    {
      name: "latest-linux.yml",
      size: 1,
      digest: "sha256:0",
      browser_download_url: `https://github.com/pingdotgg/t3code/releases/download/${manifestTag}/latest-linux.yml`,
    },
    { name: "SHA256SUMS", size: 1, digest: "sha256:0" },
  ],
});

const manifestFor = (bytes, { version = "9.9.9", size = bytes.length } = {}) => `version: ${version}
files:
  - url: T3-Code-x86_64.AppImage
    sha512: AAAA
    size: 1
    blockMapSize: 2
  - url: ${name}
    sha512: ${createHash("sha512").update(bytes).digest("base64")}
    size: ${size}
path: T3-Code-x86_64.AppImage
sha512: AAAA
releaseDate: '2026-12-12T11:56:38.096Z'
`;

const check = ({ bytes = real, baseline = baselineFor(real), release = releaseFor(bytes), manifestText = manifestFor(bytes), file = `/downloads/${name}`, manifestName = "latest-linux.yml" } = {}) =>
  verifyInstaller({ baseline, release, manifestText, manifestName, file, bytes });

const refusedWith = (result, pattern) => {
  assert.equal(result.ok, false);
  assert.match(result.record.problems.join("\n"), pattern);
};

test("parses the electron-builder manifest entries", () => {
  const parsed = parseUpdateManifest(manifestFor(real));
  assert.equal(parsed.version, "9.9.9");
  assert.deepEqual(parsed.files[1], { url: name, sha512: createHash("sha512").update(real).digest("base64"), size: real.length });
});

test("passes the recorded installer when both release records of the pinned tag agree", () => {
  const { ok, record } = check();
  assert.equal(ok, true, record.problems.join("; "));
  assert.equal(record.local.sha256, digests(real).sha256);
});

test("refuses a replacement that today's records describe consistently but the baseline does not", () => {
  const replacement = Buffer.alloc(27, 1);
  const result = check({ bytes: replacement, release: releaseFor(replacement), manifestText: manifestFor(replacement) });
  refusedWith(result, /local byte count \(recorded baseline\) 27 differs/);
  refusedWith(result, /local SHA-256 \(recorded baseline\)/);
  refusedWith(result, /local SHA-512 \(recorded baseline\)/);
});

test("refuses release records from another tag", () => {
  refusedWith(check({ release: releaseFor(real, { tag: "v9.9.10" }) }), /release tag v9\.9\.10 differs from v9\.9\.9/);
});

test("refuses assets served from another tag's download path", () => {
  refusedWith(check({ release: releaseFor(real, { assetTag: "v9.9.10" }) }), /installer download URL/);
  refusedWith(check({ release: releaseFor(real, { manifestTag: "v9.9.10" }) }), /manifest download URL/);
});

test("refuses a draft release", () => {
  refusedWith(check({ release: releaseFor(real, { draft: true }) }), /is a draft/);
});

test("refuses a release asset digest or size that differs from the file", () => {
  const release = releaseFor(real);
  release.assets[0].digest = `sha256:${"0".repeat(64)}`;
  refusedWith(check({ release }), /release asset digest/);
  const sized = releaseFor(real);
  sized.assets[0].size += 1;
  refusedWith(check({ release: sized }), /release asset size/);
});

test("refuses a manifest SHA-512, size or version that differs", () => {
  const otherDigest = manifestFor(real).replace(createHash("sha512").update(real).digest("base64"), Buffer.alloc(64).toString("base64"));
  refusedWith(check({ manifestText: otherDigest }), /latest-linux\.yml SHA-512/);
  refusedWith(check({ manifestText: manifestFor(real, { size: real.length + 1 }) }), /latest-linux\.yml size/);
  refusedWith(check({ manifestText: manifestFor(real, { version: "9.9.8" }) }), /manifest version 9\.9\.8 differs from 9\.9\.9/);
});

test("refuses another file name or manifest file", () => {
  refusedWith(check({ file: "/downloads/other.deb" }), /installer file name other\.deb differs/);
  refusedWith(check({ manifestName: "nightly-linux.yml" }), /manifest file nightly-linux\.yml differs/);
});

test("refuses truncated bytes", () => {
  refusedWith(check({ bytes: real.subarray(1) }), /recorded baseline/);
});

test("the committed baseline pins v0.1.16 and its recorded installer", () => {
  const baseline = JSON.parse(readFileSync(new URL("./baseline.json", import.meta.url), "utf8"));
  assert.equal(baseline.tag, "v0.1.16");
  assert.equal(baseline.commit, "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff");
  assert.deepEqual(baseline.installer, {
    name: "T3-Code-0.1.16-amd64.deb",
    bytes: 226535544,
    sha256: "fc49ad36be5d7d101bf8ef78ef0bb34ac64593d3222f21379a828e0f43a278ba",
    sha512: "6a68d5bdbc4a21eeebb13226eabbad6beeaa5f90d071b218a1817d49ccfebb702f6a90b19d1c3b6ba8a9f811f9e19b30bc90da4595bd4de4cd7868d921cc4e4a",
  });
  assert.deepEqual(baseline.manifest, { name: "latest-linux.yml", version: "0.1.16" });
});
