import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  isMissingManifestError,
  parsePushedDigest,
  pushAndVerifyCandidateImage,
  sha256Digest,
  waitForCandidateManifest,
} from "./push-candidate-image.mjs";

test("parsePushedDigest extracts the digest from docker push output", () => {
  const tag = "candidate-f8a300c06774f712364b130682d48ff98de49ab1";
  const output = [
    "The push refers to repository [ghcr.io/wyrd-company/kiroshi]",
    "620fd8e8a74b: Pushed",
    "cb513ce75b6a: Pushed",
    `${tag}: digest: sha256:5899a5940f41947bc69e448661c7395c2ffe320d9a13b4309c45e828a13bafd5 size: 2268`,
  ].join("\n");
  assert.equal(
    parsePushedDigest(output, tag),
    "sha256:5899a5940f41947bc69e448661c7395c2ffe320d9a13b4309c45e828a13bafd5",
  );
  assert.equal(parsePushedDigest("no digest line here", tag), null);
});

test("isMissingManifestError distinguishes missing tags from other registry failures", () => {
  assert.equal(
    isMissingManifestError("ERROR: ghcr.io/wyrd-company/kiroshi:candidate-abc: not found"),
    true,
  );
  assert.equal(isMissingManifestError("MANIFEST_UNKNOWN: manifest unknown"), true);
  assert.equal(isMissingManifestError("unexpected status 404 Not Found"), true);
  assert.equal(isMissingManifestError("denied: unauthorized (401)"), false);
  assert.equal(isMissingManifestError("tls: handshake failure"), false);
});

test("waitForCandidateManifest retries delayed manifest visibility with bounded backoff", async () => {
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, config: {}, layers: [] }), "utf8");
  const expectedDigest = sha256Digest(manifestBytes);
  let clockMs = 1000;
  const delays = [];
  const logs = [];
  let calls = 0;

  const result = await waitForCandidateManifest({
    ref: "ghcr.io/wyrd-company/kiroshi:candidate-deadbeef",
    expectedDigest,
    inspectManifest: async () => {
      calls += 1;
      if (calls < 4) {
        throw new Error("ERROR: ghcr.io/wyrd-company/kiroshi:candidate-deadbeef: not found");
      }
      return manifestBytes;
    },
    sleep: async (ms) => {
      delays.push(ms);
      clockMs += ms;
    },
    now: () => clockMs,
    maxAttempts: 6,
    initialDelayMs: 500,
    maxDelayMs: 1500,
    maxWaitMs: 10000,
    log: (msg) => logs.push(msg),
  });

  assert.equal(calls, 4);
  assert.deepEqual(delays, [500, 1000, 1500]);
  assert.equal(result.digest, expectedDigest);
  assert.equal(result.attempts, 4);
  assert.equal(result.elapsedMs, 3000);
  assert.equal(logs.length, 3);
});

test("waitForCandidateManifest fails with bounded backoff on persistently missing tag", async () => {
  const expectedDigest = sha256Digest(Buffer.from("{}", "utf8"));
  let clockMs = 0;
  const delays = [];
  let calls = 0;

  await assert.rejects(
    () =>
      waitForCandidateManifest({
        ref: "ghcr.io/wyrd-company/kiroshi:candidate-missing",
        expectedDigest,
        inspectManifest: async () => {
          calls += 1;
          throw new Error("ERROR: ghcr.io/wyrd-company/kiroshi:candidate-missing: not found");
        },
        sleep: async (ms) => {
          delays.push(ms);
          clockMs += ms;
        },
        now: () => clockMs,
        maxAttempts: 5,
        initialDelayMs: 1000,
        maxDelayMs: 4000,
        maxWaitMs: 5000,
        log: () => {},
      }),
    /still not visible after 4 attempts \(5000ms\)/u,
  );

  assert.equal(calls, 4);
  assert.deepEqual(delays, [1000, 2000, 2000]);
});

test("waitForCandidateManifest fails immediately on digest mismatch without retrying", async () => {
  const pushedBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, tag: "pushed" }), "utf8");
  const wrongBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, tag: "different" }), "utf8");
  const expectedDigest = sha256Digest(pushedBytes);
  const actualDigest = sha256Digest(wrongBytes);
  let calls = 0;
  let slept = false;

  await assert.rejects(
    () =>
      waitForCandidateManifest({
        ref: "ghcr.io/wyrd-company/kiroshi:candidate-mismatch",
        expectedDigest,
        inspectManifest: async () => {
          calls += 1;
          return wrongBytes;
        },
        sleep: async () => {
          slept = true;
        },
        log: () => {},
      }),
    (error) => {
      assert.match(error.message, /Digest mismatch/u);
      assert.match(error.message, new RegExp(expectedDigest, "u"));
      assert.match(error.message, new RegExp(actualDigest, "u"));
      return true;
    },
  );

  assert.equal(calls, 1);
  assert.equal(slept, false);
});

test("waitForCandidateManifest fails immediately on non-missing errors and empty manifests", async () => {
  const expectedDigest = sha256Digest(Buffer.from("{}", "utf8"));
  let authCalls = 0;
  await assert.rejects(
    () =>
      waitForCandidateManifest({
        ref: "ghcr.io/wyrd-company/kiroshi:candidate-auth",
        expectedDigest,
        inspectManifest: async () => {
          authCalls += 1;
          throw new Error("denied: unauthorized (401)");
        },
        sleep: async () => {
          throw new Error("should not sleep on auth error");
        },
        log: () => {},
      }),
    /unauthorized/u,
  );
  assert.equal(authCalls, 1);

  await assert.rejects(
    () =>
      waitForCandidateManifest({
        ref: "ghcr.io/wyrd-company/kiroshi:candidate-empty",
        expectedDigest,
        inspectManifest: async () => Buffer.alloc(0),
        log: () => {},
      }),
    /empty response/u,
  );
});

test("waitForCandidateManifest bounds each single lookup timeout to the remaining wait budget", async () => {
  const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, ok: true }), "utf8");
  const expectedDigest = sha256Digest(manifestBytes);
  let clockMs = 0;
  const observedTimeouts = [];

  await waitForCandidateManifest({
    ref: "ghcr.io/wyrd-company/kiroshi:candidate-timeout-bound",
    expectedDigest,
    inspectManifest: async (_ref, options) => {
      observedTimeouts.push(options.timeoutMs);
      if (observedTimeouts.length === 1) {
        clockMs += 2000;
        throw new Error("docker buildx imagetools inspect timed out after 3000ms");
      }
      return manifestBytes;
    },
    sleep: async (ms) => {
      clockMs += ms;
    },
    now: () => clockMs,
    maxAttempts: 4,
    initialDelayMs: 1000,
    maxDelayMs: 2000,
    maxWaitMs: 4500,
    requestTimeoutMs: 3000,
    log: () => {},
  });

  assert.deepEqual(observedTimeouts, [3000, 1500]);
});

test("pushAndVerifyCandidateImage writes digest file only after verified visibility and rejects non-candidate tags", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-push-candidate-"));
  const digestFile = join(scratch, "digest.txt");
  const mismatchFile = join(scratch, "mismatch.txt");
  try {
    const manifestBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, ok: true }), "utf8");
    const expectedDigest = sha256Digest(manifestBytes);
    let inspectCalls = 0;

    const verified = await pushAndVerifyCandidateImage({
      image: "ghcr.io/wyrd-company/kiroshi",
      tag: "candidate-1234567890",
      digestFile,
      pushImage: async () => expectedDigest,
      inspectManifest: async () => {
        inspectCalls += 1;
        if (inspectCalls === 1) {
          throw new Error("MANIFEST_UNKNOWN");
        }
        return manifestBytes;
      },
      sleep: async () => {},
      log: () => {},
    });

    assert.equal(verified.digest, expectedDigest);
    assert.equal(verified.attempts, 2);
    assert.equal(readFileSync(digestFile, "utf8"), `${expectedDigest}\n`);

    await assert.rejects(
      () =>
        pushAndVerifyCandidateImage({
          image: "ghcr.io/wyrd-company/kiroshi",
          tag: "latest",
          digestFile: mismatchFile,
          pushImage: async () => expectedDigest,
          inspectManifest: async () => manifestBytes,
        }),
      /Refusing to push non-candidate tag/u,
    );
    assert.equal(existsSync(mismatchFile), false);

    await assert.rejects(
      () =>
        pushAndVerifyCandidateImage({
          image: "ghcr.io/wyrd-company/kiroshi",
          tag: "candidate-9999999999",
          digestFile: mismatchFile,
          pushImage: async () => expectedDigest,
          inspectManifest: async () => Buffer.from("{\"wrong\":true}", "utf8"),
          log: () => {},
        }),
      /Digest mismatch/u,
    );
    assert.equal(existsSync(mismatchFile), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
