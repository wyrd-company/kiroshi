import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { assertSafeRegistryTarget } from "./publish-stage.mjs";
import { REQUIRED_CHECKS, stageRelease, verifyReleaseManifest } from "./release-stage.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-release-stage-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function makeFrontendDist(dir, marker) {
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), `<!doctype html><html><head><title>Kiroshi (Beta)</title></head><body>${marker}</body></html>\n`);
  writeFileSync(
    join(dir, "NOTICE.txt"),
    "Kiroshi is an unofficial build of the T3 Code web app and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.\n\nMIT License\n\nCopyright (c) T3 Tools, Inc.\n",
  );
  return dir;
}

function makeChecksFile(file, revision, omit = null) {
  const checks = { revision };
  for (const name of REQUIRED_CHECKS) {
    if (name === omit) continue;
    checks[name] = { status: "passed" };
  }
  writeFileSync(file, `${JSON.stringify(checks, null, 2)}\n`);
  return file;
}

test("assertSafeRegistryTarget refuses public registries and non-loopback hosts by default", () => {
  assert.throws(() => assertSafeRegistryTarget("https://registry.npmjs.org"), /Refusing to publish to non-loopback/u);
  assert.throws(() => assertSafeRegistryTarget("ghcr.io"), /Refusing to publish to non-loopback/u);
  assert.throws(() => assertSafeRegistryTarget("https://registry.example.com"), /Refusing to publish to non-loopback/u);

  assert.equal(assertSafeRegistryTarget("http://127.0.0.1:4873"), "127.0.0.1");
  assert.equal(assertSafeRegistryTarget("127.0.0.1:5000"), "127.0.0.1");
  assert.equal(assertSafeRegistryTarget("localhost:5000"), "localhost");
  assert.equal(assertSafeRegistryTarget("https://registry.npmjs.org", { allowLiveRegistry: true }), "registry.npmjs.org");
});

test("stageRelease binds one revision across npm, image, and Feature, and verifyReleaseManifest rejects moved inputs and incomplete releases", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const dist = makeFrontendDist(join(scratch, "dist"), "stage-v1");
  const inputCopy = join(scratch, "v0.1.17.copy.json");
  writeFileSync(inputCopy, readFileSync(join(REPO_ROOT, "release-inputs", "v0.1.17.json")));
  const notesFile = join(scratch, "notes.md");
  writeFileSync(notesFile, "Release 0.1.0-stage.1 notes.\n");
  const completeChecks = makeChecksFile(join(scratch, "checks-ok.json"), head);
  const incompleteChecks = makeChecksFile(join(scratch, "checks-missing.json"), head, "serviceContract");

  // 1) Refuses incomplete release at stage time.
  assert.throws(
    () =>
      stageRelease({
        version: "0.1.0-stage.1",
        frontendDist: dist,
        releaseInputFile: inputCopy,
        checksFile: incompleteChecks,
        notesFile,
        outDir: join(scratch, "out-incomplete"),
        allowDirty: true,
      }),
    /Incomplete release: required check "serviceContract"/u,
  );

  // 2) Stages complete release and verifies cleanly.
  const outDir = join(scratch, "out-ok");
  const { manifestPath, manifest } = stageRelease({
    version: "0.1.0-stage.1",
    frontendDist: dist,
    releaseInputFile: inputCopy,
    checksFile: completeChecks,
    notesFile,
    outDir,
    allowDirty: true,
  });

  assert.equal(manifest.version, "0.1.0-stage.1");
  assert.equal(manifest.kiroshiRevision, head);
  assert.equal(manifest.image.npmVersion, manifest.npm.version);
  assert.equal(manifest.image.npmIntegrity, manifest.npm.integrity);
  assert.equal(manifest.feature.npmVersion, manifest.npm.version);
  assert.equal(manifest.feature.npmIntegrity, manifest.npm.integrity);
  assert.notEqual(manifest.image.repository, manifest.feature.collectionRepository);

  const verified = verifyReleaseManifest(manifestPath, { allowDirty: true });
  assert.equal(verified.ok, true);

  // 3) Refuses moved release input (mutated input file after staging).
  const originalInput = readFileSync(inputCopy, "utf8");
  writeFileSync(inputCopy, `${originalInput}\n`);
  assert.throws(() => verifyReleaseManifest(manifestPath, { allowDirty: true }), /Moved release input/u);
  writeFileSync(inputCopy, originalInput);

  // 4) Refuses tampered Feature integrity drift.
  const tamperedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  tamperedManifest.feature.npmIntegrity = "sha512-WRONG";
  const tamperedPath = join(outDir, "release-manifest-tampered.json");
  writeFileSync(tamperedPath, `${JSON.stringify(tamperedManifest, null, 2)}\n`);
  assert.throws(() => verifyReleaseManifest(tamperedPath, { allowDirty: true }), /Cross-format mismatch/u);

  // 5) Refuses moved git revision.
  const wrongRevManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  wrongRevManifest.kiroshiRevision = "0".repeat(40);
  const wrongRevPath = join(outDir, "release-manifest-wrong-rev.json");
  writeFileSync(wrongRevPath, `${JSON.stringify(wrongRevManifest, null, 2)}\n`);
  assert.throws(() => verifyReleaseManifest(wrongRevPath, { allowDirty: true }), /Moved revision/u);
});
