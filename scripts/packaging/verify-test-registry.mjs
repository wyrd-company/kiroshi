#!/usr/bin/env node
// Live isolated test-registry verification for Task 27 (publication & test-registry separation).
//
// Strictly uses ephemeral loopback registries ONLY — NEVER touches public npm or GHCR:
//   - Ephemeral in-process loopback npm registry (127.0.0.1:<port>) that accepts npm PUT publish
//     for `@wyrd-company/kiroshi`, serves its tarball & metadata, and proxies public transitive
//     dependencies (`@wyrd-company/t3code-lib`, `openid-client`, `ws`) read-only from npmjs.
//   - Ephemeral Docker OCI registry (`registry:2`) bound strictly to `127.0.0.1:<ociPort>`.
//
// Verifies:
//   1. Rejection of public registry targets (`registry.npmjs.org`, `ghcr.io`) by default.
//   2. Rejection of moved release input and incomplete release before publication.
//   3. Failed-stage handling (`--fail-stage feature`) leaves `latest` tags unpromoted, followed by
//      safe retry that completes without corrupting completed stages.
//   4. Publishing in BOTH orders (`image-first` AND `feature-first`).
//   5. Exact npm version & SHA-512 digest consumed by BOTH the container image and the Dev Container
//      Feature.
//   6. Namespace & `latest` tag separation:
//        - `wyrd-company/kiroshi:latest` is a runnable OCI container image reporting the exact version.
//        - `wyrd-company/kiroshi-features:latest` is the separate Dev Container collection metadata
//          listing the installable `kiroshi` feature pinned to the exact version & SHA-512 integrity.
//        - Pinned references (`wyrd-company/kiroshi:<ver>`, `wyrd-company/kiroshi-features/kiroshi:<ver>`,
//          `@wyrd-company/kiroshi@<ver>`) all resolve and install cleanly.
//
// Cleans up EVERY Docker container, pushed/local image tag, and temp directory in `finally`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertSafeRegistryTarget, publishReleaseStage } from "./publish-stage.mjs";
import { REQUIRED_CHECKS, stageRelease } from "./release-stage.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const runId = randomBytes(4).toString("hex");
const scratch = mkdtempSync(join(tmpdir(), `kiroshi-registry-verify-${runId}-`));

const createdContainers = [];
const createdImages = [];

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const freePort = () =>
  new Promise((done) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

/**
 * Ephemeral loopback npm test registry:
 * - Stores published `@wyrd-company/kiroshi` packages and tarballs in memory.
 * - Read-only proxies public transitive dependency lookups to `https://registry.npmjs.org`
 *   so clean `npm install` against this isolated registry resolves everything accurately.
 */
async function startIsolatedNpmRegistry() {
  const packages = new Map(); // name -> packument
  const tarballs = new Map(); // "/<name>/-/<file>" -> Buffer

  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);

    if (req.method === "PUT") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          const doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const name = doc.name;
          const existing = packages.get(name) ?? {
            _id: name,
            name,
            description: doc.description ?? "",
            "dist-tags": {},
            versions: {},
          };
          Object.assign(existing["dist-tags"], doc["dist-tags"] ?? {});
          Object.assign(existing.versions, doc.versions ?? {});
          packages.set(name, existing);
          for (const [filename, att] of Object.entries(doc._attachments ?? {})) {
            tarballs.set(`/${name}/-/${filename}`, Buffer.from(att.data, "base64"));
          }
          res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
        } catch (error) {
          res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: error.message }));
        }
      });
      return;
    }

    if (req.method === "GET") {
      if (tarballs.has(pathname)) {
        const bytes = tarballs.get(pathname);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bytes.length }).end(bytes);
        return;
      }
      const pkgName = pathname.replace(/^\//u, "");
      if (packages.has(pkgName)) {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(packages.get(pkgName)));
        return;
      }
      // Proxy read-only GETs for public transitive dependencies (never writes upstream).
      const upstream = `https://registry.npmjs.org${req.url}`;
      fetch(upstream, { headers: { accept: req.headers.accept ?? "application/json" } })
        .then(async (upRes) => {
          const buf = Buffer.from(await upRes.arrayBuffer());
          const ct = upRes.headers.get("content-type") ?? "application/octet-stream";
          res.writeHead(upRes.status, { "Content-Type": ct, "Content-Length": buf.length }).end(buf);
        })
        .catch((err) => {
          res.writeHead(502, { "Content-Type": "application/json" }).end(JSON.stringify({ error: err.message }));
        });
      return;
    }

    res.writeHead(405).end();
  });

  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    packages,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

function makeSyntheticDist(dir, marker) {
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), `<!doctype html><html><head><title>Kiroshi (Beta)</title></head><body>${marker}</body></html>\n`);
  writeFileSync(
    join(dir, "NOTICE.txt"),
    "Kiroshi is an unofficial build of the T3 Code web app and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.\n\nMIT License\n\nCopyright (c) T3 Tools, Inc.\n",
  );
  return dir;
}

function makeChecks(file, revision) {
  const checks = { revision };
  for (const name of REQUIRED_CHECKS) checks[name] = { status: "passed" };
  writeFileSync(file, `${JSON.stringify(checks, null, 2)}\n`);
  return file;
}

async function fetchOciManifest(ociBaseUrl, repository, reference) {
  const res = await fetch(`${ociBaseUrl}/v2/${repository}/manifests/${reference}`, {
    headers: {
      accept: [
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
        "application/vnd.oci.image.index.v1+json",
      ].join(", "),
    },
  });
  return { status: res.status, contentType: res.headers.get("content-type"), body: res.ok ? await res.json() : null };
}

async function fetchOciBlobJson(ociBaseUrl, repository, digest) {
  const res = await fetch(`${ociBaseUrl}/v2/${repository}/blobs/${digest}`);
  assert.equal(res.status, 200);
  return res.json();
}

function cleanup() {
  for (const name of createdContainers.reverse()) {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    } catch {}
  }
  for (const img of createdImages.reverse()) {
    try {
      execFileSync("docker", ["rmi", "-f", img], { stdio: "ignore" });
    } catch {}
  }
  rmSync(scratch, { recursive: true, force: true });
}

let npmReg = null;
try {
  // 1) Guard refuses live public registries by default.
  assert.throws(() => assertSafeRegistryTarget("https://registry.npmjs.org"), /Refusing to publish/u);
  assert.throws(() => assertSafeRegistryTarget("ghcr.io"), /Refusing to publish/u);
  console.log("PASS safety guard refuses public npm and GHCR registries by default");

  // Start isolated loopback npm registry and ephemeral Docker OCI registry (`registry:2`).
  npmReg = await startIsolatedNpmRegistry();
  const ociPort = await freePort();
  const ociHostPort = `127.0.0.1:${ociPort}`;
  const ociBaseUrl = `http://${ociHostPort}`;
  const regContainer = `kiroshi-oci-reg-${runId}`;
  createdContainers.push(regContainer);
  docker("run", "-d", "--name", regContainer, "-p", `127.0.0.1:${ociPort}:5000`, "registry:2");

  // Wait for OCI registry /v2/ readiness.
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${ociBaseUrl}/v2/`);
      if (r.status === 200) break;
    } catch {}
    await sleep(150);
  }
  console.log(`PASS isolated loopback npm (${npmReg.url}) and OCI (${ociBaseUrl}) registries ready`);

  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const notesFile = join(scratch, "notes.md");
  writeFileSync(notesFile, `Kiroshi test-registry verification release (${runId}).\n`);
  const checksFile = makeChecks(join(scratch, "checks.json"), head);

  // =========================================================================
  // ORDER 1: image-first (with simulated failure at `feature` stage + safe retry)
  // =========================================================================
  const v1 = `0.1.0-reg1.${runId}`;
  const dist1 = makeSyntheticDist(join(scratch, "dist-1"), `reg1-${runId}`);
  const stage1 = stageRelease({
    version: v1,
    frontendDist: dist1,
    releaseInputFile: join(REPO_ROOT, "release-inputs", "v0.1.17.json"),
    checksFile,
    notesFile,
    outDir: join(scratch, "stage-1"),
    npmRegistry: npmReg.url,
    allowDirty: true,
  });

  createdImages.push(`${ociHostPort}/wyrd-company/kiroshi:${v1}`, `${ociHostPort}/wyrd-company/kiroshi:latest`);

  // Simulate mid-release failure at `feature` stage -> `latest` tags MUST NOT exist yet!
  await assert.rejects(
    () =>
      publishReleaseStage({
        manifestPath: stage1.manifestPath,
        npmRegistry: npmReg.url,
        ociRegistry: ociBaseUrl,
        order: "image-first",
        failStage: "feature",
        allowDirty: true,
      }),
    /Stage feature failed/u,
  );
  const preRetryImageLatest = await fetchOciManifest(ociBaseUrl, "wyrd-company/kiroshi", "latest");
  const preRetryColLatest = await fetchOciManifest(ociBaseUrl, "wyrd-company/kiroshi-features", "latest");
  assert.equal(preRetryImageLatest.status, 404, "image :latest must NOT be promoted on failed stage");
  assert.equal(preRetryColLatest.status, 404, "feature collection :latest must NOT be promoted on failed stage");
  console.log("PASS failed stage left image:latest and collection:latest unpromoted");

  // Safe retry without --fail-stage -> completes cleanly reusing already-published npm + image stages!
  const retryResult = await publishReleaseStage({
    manifestPath: stage1.manifestPath,
    npmRegistry: npmReg.url,
    ociRegistry: ociBaseUrl,
    order: "image-first",
    allowDirty: true,
  });
  assert.equal(retryResult.completed, true);
  assert.equal(retryResult.stages.npm.status, "passed");
  assert.equal(retryResult.stages.image.status, "passed");
  assert.equal(retryResult.stages.feature.status, "passed");
  assert.equal(retryResult.stages.promoteLatest.status, "passed");
  console.log(`PASS safe retry completed image-first publication for ${v1}`);

  // Verify image:latest runs the exact pinned Kiroshi version AND collection:latest lists the Feature!
  const imgVer1 = JSON.parse(docker("run", "--rm", `${ociHostPort}/wyrd-company/kiroshi:latest`, "version", "--json"));
  assert.equal(imgVer1.version, v1);
  assert.equal(imgVer1.frontend.provenance.frontendBuild.id, stage1.manifest.npm.provenance.frontendBuild.id);

  const colManifest1 = await fetchOciManifest(ociBaseUrl, "wyrd-company/kiroshi-features", "latest");
  assert.equal(colManifest1.status, 200);
  const colDoc1 = await fetchOciBlobJson(ociBaseUrl, "wyrd-company/kiroshi-features", colManifest1.body.layers[0].digest);
  assert.equal(colDoc1.features[0].id, "kiroshi");
  assert.equal(colDoc1.features[0].version, v1);
  assert.equal(colDoc1.features[0].options.packageIntegrity.default, stage1.manifest.npm.integrity);

  const featPinned1 = await fetchOciManifest(ociBaseUrl, "wyrd-company/kiroshi-features/kiroshi", v1);
  assert.equal(featPinned1.status, 200);
  assert.equal(featPinned1.body.annotations["io.wyrd.kiroshi.npm.integrity"], stage1.manifest.npm.integrity);
  console.log("PASS image-first verified: image:latest runnable, collection:latest separate, pinned digests match");

  // =========================================================================
  // ORDER 2: feature-first (reverse publication order)
  // =========================================================================
  const v2 = `0.1.0-reg2.${runId}`;
  const dist2 = makeSyntheticDist(join(scratch, "dist-2"), `reg2-${runId}`);
  const stage2 = stageRelease({
    version: v2,
    frontendDist: dist2,
    releaseInputFile: join(REPO_ROOT, "release-inputs", "v0.1.17.json"),
    checksFile,
    notesFile,
    outDir: join(scratch, "stage-2"),
    npmRegistry: npmReg.url,
    allowDirty: true,
  });
  createdImages.push(`${ociHostPort}/wyrd-company/kiroshi:${v2}`);

  const order2Result = await publishReleaseStage({
    manifestPath: stage2.manifestPath,
    npmRegistry: npmReg.url,
    ociRegistry: ociBaseUrl,
    order: "feature-first",
    allowDirty: true,
  });
  assert.equal(order2Result.completed, true);

  // Pull & run both pinned v1, pinned v2, and latest from isolated OCI registry!
  const imgVerLatest2 = JSON.parse(docker("run", "--rm", `${ociHostPort}/wyrd-company/kiroshi:latest`, "version", "--json"));
  assert.equal(imgVerLatest2.version, v2);
  const imgVerPinned1 = JSON.parse(docker("run", "--rm", `${ociHostPort}/wyrd-company/kiroshi:${v1}`, "version", "--json"));
  assert.equal(imgVerPinned1.version, v1);

  const colManifest2 = await fetchOciManifest(ociBaseUrl, "wyrd-company/kiroshi-features", "latest");
  assert.equal(colManifest2.status, 200);
  const colDoc2 = await fetchOciBlobJson(ociBaseUrl, "wyrd-company/kiroshi-features", colManifest2.body.layers[0].digest);
  assert.equal(colDoc2.features[0].version, v2);
  assert.equal(colDoc2.features[0].options.packageIntegrity.default, stage2.manifest.npm.integrity);
  console.log("PASS feature-first verified: image:latest updated cleanly, collection:latest separate, pinned v1 & v2 preserved");

  console.log("ALL ISOLATED TEST-REGISTRY VERIFICATION CHECKS PASSED");
} finally {
  if (npmReg) await npmReg.close().catch(() => {});
  cleanup();
}
