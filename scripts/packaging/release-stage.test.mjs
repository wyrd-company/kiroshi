import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildId, listing } from "../../packages/service/src/builds.mjs";
import { packKiroshiNpm } from "./pack-npm.mjs";
import { assertSafeRegistryTarget, publishReleaseStage } from "./publish-stage.mjs";
import { REQUIRED_CHECKS, stageDevContainerFeature, stageRelease, verifyReleaseManifest } from "./release-stage.mjs";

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
  const checks = revision === undefined ? {} : { revision };
  for (const name of REQUIRED_CHECKS) {
    if (name === omit) continue;
    checks[name] = { status: "passed" };
  }
  writeFileSync(file, `${JSON.stringify(checks, null, 2)}\n`);
  return file;
}

function makeDerivationReport(file, { revision, inputFile, distDir, result = "passed", dirty = false }) {
  const inputBytes = readFileSync(inputFile);
  const input = JSON.parse(inputBytes.toString("utf8"));
  const distListing = listing(distDir);
  const report = {
    kind: "kiroshi-build",
    result,
    inputFile: "release-inputs/v0.1.18.json",
    inputSha256: createHash("sha256").update(inputBytes).digest("hex"),
    input: { tag: input.tag, commit: input.commit, tree: input.tree, version: input.version },
    kiroshi: { revision, dirty },
    output: {
      directory: distDir,
      files: distListing.split("\n").filter(Boolean).length,
      sha256: buildId(distListing),
    },
    identity: { problems: [] },
  };
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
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

test("stageRelease requires revision-bound checks and matching derivation report, and rejects unrelated dists", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const dist18 = makeFrontendDist(join(scratch, "dist-18"), "stage-v18");
  const dist16 = makeFrontendDist(join(scratch, "dist-16"), "stage-v16-wrong");
  const input18 = join(scratch, "v0.1.18.copy.json");
  const input16 = join(REPO_ROOT, "release-inputs", "v0.1.16.json");
  writeFileSync(input18, readFileSync(join(REPO_ROOT, "release-inputs", "v0.1.18.json")));
  const notesFile = join(scratch, "notes.md");
  writeFileSync(notesFile, "Release 0.1.0-stage.1 notes.\n");

  const checksNoRev = makeChecksFile(join(scratch, "checks-norev.json"), undefined);
  const checksOk = makeChecksFile(join(scratch, "checks-ok.json"), head);
  const checksIncomplete = makeChecksFile(join(scratch, "checks-missing.json"), head, "serviceContract");
  const report18 = makeDerivationReport(join(scratch, "report-18.json"), { revision: head, inputFile: input18, distDir: dist18 });
  const report16 = makeDerivationReport(join(scratch, "report-16.json"), { revision: head, inputFile: input16, distDir: dist16 });

  // Refuses checks without explicit revision.
  assert.throws(
    () =>
      stageRelease({
        version: "0.1.0-stage.1",
        frontendDist: dist18,
        derivationReportFile: report18,
        releaseInputFile: input18,
        checksFile: checksNoRev,
        notesFile,
        outDir: join(scratch, "out-norev"),
        allowDirty: true,
      }),
    /checks record must explicitly specify a 40-character git revision/u,
  );

  // Refuses missing derivation report.
  assert.throws(
    () =>
      stageRelease({
        version: "0.1.0-stage.1",
        frontendDist: dist18,
        derivationReportFile: null,
        releaseInputFile: input18,
        checksFile: checksOk,
        notesFile,
        outDir: join(scratch, "out-noreport"),
        allowDirty: true,
      }),
    /derivation report/u,
  );

  // Refuses relabeling a v0.1.16 dist or mismatched dist as v0.1.18.
  assert.throws(
    () =>
      stageRelease({
        version: "0.1.0-stage.1",
        frontendDist: dist16,
        derivationReportFile: report18,
        releaseInputFile: input18,
        checksFile: checksOk,
        notesFile,
        outDir: join(scratch, "out-wrong-dist"),
        allowDirty: true,
      }),
    /Frontend dist sha256 .* does not match derivation report/u,
  );
  assert.throws(
    () =>
      stageRelease({
        version: "0.1.0-stage.1",
        frontendDist: dist16,
        derivationReportFile: report16,
        releaseInputFile: input18,
        checksFile: checksOk,
        notesFile,
        outDir: join(scratch, "out-wrong-report-input"),
        allowDirty: true,
      }),
    /Derivation report inputSha256 .* does not match/u,
  );

  // Refuses incomplete checks.
  assert.throws(
    () =>
      stageRelease({
        version: "0.1.0-stage.1",
        frontendDist: dist18,
        derivationReportFile: report18,
        releaseInputFile: input18,
        checksFile: checksIncomplete,
        notesFile,
        outDir: join(scratch, "out-incomplete"),
        allowDirty: true,
      }),
    /Incomplete release: required check "serviceContract"/u,
  );
});

test("verifyReleaseManifest inspects packed npm package.json and provenance, and rejects swapped archives or version drift", async () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const dist = makeFrontendDist(join(scratch, "dist-verify"), "stage-verify");
  const inputCopy = join(scratch, "v0.1.18.verify.json");
  writeFileSync(inputCopy, readFileSync(join(REPO_ROOT, "release-inputs", "v0.1.18.json")));
  const notesFile = join(scratch, "notes-verify.md");
  writeFileSync(notesFile, "Release notes.\n");
  const checksFile = makeChecksFile(join(scratch, "checks-verify.json"), head);
  const reportFile = makeDerivationReport(join(scratch, "report-verify.json"), { revision: head, inputFile: inputCopy, distDir: dist });

  const out1 = join(scratch, "stage-r1");
  const out2 = join(scratch, "stage-r2");
  const r1 = stageRelease({
    version: "0.1.0-review.1",
    frontendDist: dist,
    derivationReportFile: reportFile,
    releaseInputFile: inputCopy,
    checksFile,
    notesFile,
    outDir: out1,
    allowDirty: true,
  });
  const r2 = stageRelease({
    version: "0.1.0-review.2",
    frontendDist: dist,
    derivationReportFile: reportFile,
    releaseInputFile: inputCopy,
    checksFile,
    notesFile,
    outDir: out2,
    allowDirty: true,
  });

  assert.equal(verifyReleaseManifest(r1.manifestPath, { allowDirty: true }).ok, true);

  // Finding 3 reproduction A: substitute r2's npm tarball (with r2's matching digests) into r1's manifest!
  const swapManifest = JSON.parse(readFileSync(r1.manifestPath, "utf8"));
  cpSync(join(out2, r2.manifest.npm.tarball), join(out1, "npm", "swapped.tgz"));
  swapManifest.npm.tarball = "npm/swapped.tgz";
  swapManifest.npm.sha256 = r2.manifest.npm.sha256;
  swapManifest.npm.integrity = r2.manifest.npm.integrity;
  const swapPath = join(out1, "manifest-swapped-npm.json");
  writeFileSync(swapPath, `${JSON.stringify(swapManifest, null, 2)}\n`);
  assert.throws(
    () => verifyReleaseManifest(swapPath, { allowDirty: true }),
    /Packed npm package\.json .* does not match release version/u,
  );

  // Finding 3 reproduction B: rewrite all npm version fields in manifest to 0.1.0-review.9 while keeping r1 tarball!
  const driftManifest = JSON.parse(readFileSync(r1.manifestPath, "utf8"));
  driftManifest.version = "0.1.0-review.9";
  driftManifest.npm.version = "0.1.0-review.9";
  driftManifest.image.tag = "0.1.0-review.9";
  driftManifest.image.npmVersion = "0.1.0-review.9";
  const driftPath = join(out1, "manifest-version-drift.json");
  writeFileSync(driftPath, `${JSON.stringify(driftManifest, null, 2)}\n`);
  assert.throws(
    () => verifyReleaseManifest(driftPath, { allowDirty: true }),
    /Packed npm package\.json .* does not match release version/u,
  );

  // Finding 6 reproduction: checkpoint bound to one registry rejects resume at another registry!
  writeFileSync(
    join(out1, "publish-state.json"),
    `${JSON.stringify({
      version: r1.manifest.version,
      kiroshiRevision: r1.manifest.kiroshiRevision,
      npmRegistry: "http://127.0.0.1:4873",
      ociRegistry: "http://127.0.0.1:5000",
      npmSha256: r1.manifest.npm.sha256,
      npmIntegrity: r1.manifest.npm.integrity,
      completed: false,
      stages: { npm: { status: "passed" } },
    }, null, 2)}\n`,
  );
  await assert.rejects(
    () =>
      publishReleaseStage({
        manifestPath: r1.manifestPath,
        npmRegistry: "http://127.0.0.1:4873",
        ociRegistry: "http://127.0.0.1:5001",
        allowDirty: true,
      }),
    /Checkpoint mismatch on ociRegistry/u,
  );
  await assert.rejects(
    () =>
      publishReleaseStage({
        manifestPath: r1.manifestPath,
        npmRegistry: "http://127.0.0.1:4874",
        ociRegistry: "http://127.0.0.1:5000",
        allowDirty: true,
      }),
    /Checkpoint mismatch on npmRegistry/u,
  );
});

test("stageDevContainerFeature gives the archive and the collection the Feature's version, and pins no Kiroshi version", () => {
  const outDir = join(scratch, "feature");
  mkdirSync(outDir);
  const staged = stageDevContainerFeature({ version: "9.8.7", outDir });
  const archived = JSON.parse(execFileSync("tar", ["-xOzf", staged.tarballPath, "./devcontainer-feature.json"], { encoding: "utf8" }));
  const [listed] = JSON.parse(readFileSync(staged.collectionPath, "utf8")).features;
  for (const feature of [archived, listed]) {
    assert.equal(feature.id, "kiroshi");
    assert.equal(feature.version, "9.8.7");
    assert.equal(feature.options.version.default, "latest");
  }
});

test("the release chain publishes the Feature only with its own release unit", () => {
  const targets = (...units) =>
    JSON.parse(
      execFileSync("jq", [
        "-L", join(REPO_ROOT, ".github", "actions", "intentional-release"), "-c",
        "--argjson", "units", JSON.stringify(units.map((id) => ({ id, version: "1.2.3", tag: `${id}@1.2.3` }))),
        'include "release-targets"; release_targets($units) | keys', join(REPO_ROOT, ".github", "intentional", "plan.json"),
      ], { encoding: "utf8" }),
    );
  assert.deepEqual(targets("kiroshi-feature"), ["devcontainer-feature"]);
  assert.deepEqual(targets("kiroshi", "kiroshi-docs"), ["ghcr", "github-release", "npm"]);
});

test("packKiroshiNpm rejects frontend/dist containing source map files", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const distWithMap = makeFrontendDist(join(scratch, "dist-with-map"), "stage-map");
  writeFileSync(join(distWithMap, "assets", "index-12345678.js"), "console.log('ok');\n");
  writeFileSync(join(distWithMap, "assets", "index-12345678.js.map"), '{"version":3}\n');
  const input18 = join(REPO_ROOT, "release-inputs", "v0.1.18.json");

  assert.throws(
    () =>
      packKiroshiNpm({
        version: "0.1.2-test.1",
        frontendDist: distWithMap,
        releaseInputFile: input18,
        outDir: join(scratch, "out-with-map"),
        revision: head,
      }),
    /Packed npm tarball contains forbidden source maps in frontend\/dist\/: frontend\/dist\/assets\/index-12345678\.js\.map/u,
  );
});
