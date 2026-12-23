#!/usr/bin/env node
// Live isolated test-registry verification for Task 27 (publication & test-registry separation).
//
// Strictly uses ephemeral loopback registries ONLY — NEVER touches public npm or GHCR:
//   - Ephemeral in-process loopback npm registry (127.0.0.1:<port>) enforcing HTTP 409 on duplicate
//     version PUTs, supporting staging dist-tags + `PUT /-/package/<pkg>/dist-tags/latest`, and
//     capable of simulating commit-then-drop-socket failures for safe retry reconciliation.
//   - Ephemeral Docker OCI registry (`registry:2`) bound strictly to `127.0.0.1:<ociPort>`.
//
// Verifies:
//   1. Public registry targets (`registry.npmjs.org`, `ghcr.io`) refused by default.
//   2. Baseline v1 published completely (`image-first`) — npm `latest`, `wyrd-company/kiroshi:latest`,
//      and `wyrd-company/kiroshi-features:latest` all point to v1.
//   3. Actual pinned Feature OCI layer fetched from the test registry and installed inside a clean
//      Docker container using its own baked-in defaults against the isolated npm test registry,
//      proving which exact npm package version & provenance it consumes.
//   4. v2 published with simulated `image` stage failure -> confirms prior v1 npm `latest`,
//      v1 `wyrd-company/kiroshi:latest`, AND v1 `wyrd-company/kiroshi-features:latest` all remain
//      untouched while v2 is only under npm `staging`.
//   5. Retrying v2 against a different OCI registry is rejected (checkpoint destination binding).
//   6. Safe retry of v2 completes in `feature-first` order -> promotes npm `latest`, image `:latest`,
//      and collection `:latest` to v2 while preserving pinned v1 & v2 installs.
//   7. Commit-then-drop-socket npm PUT failure on v3 -> retry reconciles exact matching integrity
//      (instead of failing with HTTP 409) and completes cleanly; conflicting already-published
//      version with different integrity is refused explicitly.
//
// Cleans up EVERY Docker container, pushed/local image tag, and temp directory in `finally`.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { buildId, listing } from "../../packages/service/src/builds.mjs";
import { assertSafeRegistryTarget, publishNpmTarball, publishReleaseStage } from "./publish-stage.mjs";
import { REQUIRED_CHECKS, stageRelease } from "./release-stage.mjs";
import { FEATURE_BASE_IMAGE } from "./stand-in-npm-registry.mjs";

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
 * Ephemeral loopback npm test registry with strict duplicate-version HTTP 409, separate dist-tag
 * promotion (`PUT /-/package/<name>/dist-tags/<tag>`), and fault injection for dropped PUT responses.
 */
async function startIsolatedNpmRegistry() {
  const packages = new Map(); // name -> packument
  const tarballs = new Map(); // "/<name>/-/<file>" -> Buffer
  const faults = { dropNextPutAfterCommit: false };

  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);

    // Promote dist-tag: PUT /-/package/@wyrd-company%2fkiroshi/dist-tags/latest
    const distTagMatch = /^\/-\/package\/(.+)\/dist-tags\/([^/]+)$/u.exec(pathname);
    if (req.method === "PUT" && distTagMatch) {
      const pkgName = distTagMatch[1];
      const tag = distTagMatch[2];
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const version = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const existing = packages.get(pkgName);
        if (!existing || !existing.versions?.[version]) {
          res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "version_not_found" }));
          return;
        }
        existing["dist-tags"][tag] = version;
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, [tag]: version }));
      });
      return;
    }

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
          for (const ver of Object.keys(doc.versions ?? {})) {
            if (existing.versions[ver]) {
              res.writeHead(409, { "Content-Type": "application/json" }).end(
                JSON.stringify({ error: `cannot publish over existing version ${name}@${ver}` }),
              );
              return;
            }
          }
          Object.assign(existing["dist-tags"], doc["dist-tags"] ?? {});
          Object.assign(existing.versions, doc.versions ?? {});
          packages.set(name, existing);
          for (const [filename, att] of Object.entries(doc._attachments ?? {})) {
            tarballs.set(`/${name}/-/${filename}`, Buffer.from(att.data, "base64"));
          }
          if (faults.dropNextPutAfterCommit) {
            faults.dropNextPutAfterCommit = false;
            req.socket.destroy();
            return;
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
    faults,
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

function makeDerivationReport(file, { revision, inputFile, distDir }) {
  const inputBytes = readFileSync(inputFile);
  const input = JSON.parse(inputBytes.toString("utf8"));
  const distListing = listing(distDir);
  writeFileSync(
    file,
    `${JSON.stringify({
      kind: "kiroshi-build",
      result: "passed",
      inputFile: "release-inputs/v0.1.17.json",
      inputSha256: createHash("sha256").update(inputBytes).digest("hex"),
      input: { tag: input.tag, commit: input.commit, tree: input.tree, version: input.version },
      kiroshi: { revision, dirty: false },
      output: { directory: distDir, files: distListing.split("\n").filter(Boolean).length, sha256: buildId(distListing) },
      identity: { problems: [] },
    }, null, 2)}\n`,
  );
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

async function fetchOciBlobBytes(ociBaseUrl, repository, digest) {
  const res = await fetch(`${ociBaseUrl}/v2/${repository}/blobs/${digest}`);
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Fetches the actual published Feature OCI layer blob from the isolated OCI registry, extracts it,
 * and runs its `install.sh` inside a clean Docker container using the Feature's own baked-in
 * `devcontainer-feature.json` defaults (`version`, `npmRegistry`), proving
 * which exact npm package the published Feature installs!
 */
async function installPublishedFeatureLayerAndVerify({ ociBaseUrl, version, expectedBuildId }) {
  const manifestRes = await fetchOciManifest(ociBaseUrl, "wyrd-company/kiroshi-features/kiroshi", version);
  assert.equal(manifestRes.status, 200);
  const layerBytes = await fetchOciBlobBytes(
    ociBaseUrl,
    "wyrd-company/kiroshi-features/kiroshi",
    manifestRes.body.layers[0].digest,
  );
  const extractDir = mkdtempSync(join(scratch, "feat-oci-install-"));
  const tgzPath = join(extractDir, "feature.tgz");
  const featDir = join(extractDir, "feature");
  mkdirSync(featDir, { recursive: true });
  writeFileSync(tgzPath, layerBytes);
  execFileSync("tar", ["-xzf", tgzPath, "-C", featDir]);

  const meta = JSON.parse(readFileSync(join(featDir, "devcontainer-feature.json"), "utf8"));
  assert.equal(meta.version, version);
  const envArgs = [
    `_REMOTE_USER=vscode`,
    `VERSION=${meta.options.version.default}`,
    `NPMREGISTRY=${meta.options.npmRegistry.default}`,
    `ROLE=controller`,
  ]
    .map((kv) => JSON.stringify(kv))
    .join(" ");

  writeFileSync(
    join(extractDir, "Dockerfile"),
    `FROM ${FEATURE_BASE_IMAGE}
COPY feature/ /tmp/feature/
RUN chmod +x /tmp/feature/*.sh && env ${envArgs} /tmp/feature/install.sh && rm -rf /tmp/feature
`,
  );
  const tag = `kiroshi-feat-layer-verify:${version}`;
  createdImages.push(tag);
  await execFileAsync("docker", ["build", "--network", "host", "-q", "-t", tag, extractDir], { maxBuffer: 16 * 1024 * 1024 });
  await execFileAsync("bash", [join(REPO_ROOT, "scripts", "packaging", "check-sudo-no-all.sh"), tag]);
  const { stdout: verOut } = await execFileAsync("docker", ["run", "--rm", "--user", "vscode", "--entrypoint", "kiroshi", tag, "version", "--json"]);
  const verJson = JSON.parse(verOut.trim());
  assert.equal(verJson.version, version);
  assert.equal(verJson.frontend.provenance.frontendBuild.id, expectedBuildId);
  return verJson;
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

  npmReg = await startIsolatedNpmRegistry();
  const ociPort = await freePort();
  const ociHostPort = `127.0.0.1:${ociPort}`;
  const ociBaseUrl = `http://${ociHostPort}`;
  const regContainer = `kiroshi-oci-reg-${runId}`;
  createdContainers.push(regContainer);
  docker("run", "-d", "--name", regContainer, "-p", `127.0.0.1:${ociPort}:5000`, "registry:2");

  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${ociBaseUrl}/v2/`);
      if (r.status === 200) break;
    } catch {}
    await sleep(150);
  }
  console.log(`PASS isolated loopback npm (${npmReg.url}) and OCI (${ociBaseUrl}) registries ready`);

  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const inputFile = join(REPO_ROOT, "release-inputs", "v0.1.17.json");
  const notesFile = join(scratch, "notes.md");
  writeFileSync(notesFile, `Kiroshi test-registry verification release (${runId}).\n`);
  const checksFile = makeChecks(join(scratch, "checks.json"), head);

  // =========================================================================
  // 1) Baseline v1 (image-first) + real Feature OCI layer install against test registry
  // =========================================================================
  const v1 = `0.1.0-reg1.${runId}`;
  const dist1 = makeSyntheticDist(join(scratch, "dist-1"), `reg1-${runId}`);
  const report1 = makeDerivationReport(join(scratch, "report-1.json"), { revision: head, inputFile, distDir: dist1 });
  const stage1 = stageRelease({
    version: v1,
    frontendDist: dist1,
    derivationReportFile: report1,
    releaseInputFile: inputFile,
    checksFile,
    notesFile,
    outDir: join(scratch, "stage-1"),
    npmRegistry: npmReg.url,
    allowDirty: true,
  });
  createdImages.push(`${ociHostPort}/wyrd-company/kiroshi:${v1}`, `${ociHostPort}/wyrd-company/kiroshi:latest`);

  const pub1 = await publishReleaseStage({
    manifestPath: stage1.manifestPath,
    npmRegistry: npmReg.url,
    ociRegistry: ociBaseUrl,
    order: "image-first",
    allowDirty: true,
  });
  assert.equal(pub1.completed, true);
  assert.equal(npmReg.packages.get("@wyrd-company/kiroshi")["dist-tags"].latest, v1);

  const imgVer1 = JSON.parse(docker("run", "--rm", `${ociHostPort}/wyrd-company/kiroshi:latest`, "version", "--json"));
  assert.equal(imgVer1.version, v1);

  // Actually download and install the published Feature OCI layer from the test registry!
  await installPublishedFeatureLayerAndVerify({
    ociBaseUrl,
    version: v1,
    expectedBuildId: stage1.manifest.derivationReport.outputSha256,
  });
  console.log(`PASS v1 image-first verified + fetched & installed pinned Feature OCI layer against test registry`);

  // =========================================================================
  // 2) v2 failure at `image` stage -> prior v1 npm latest + both OCI :latest stay untouched!
  //    Then retry against wrong OCI registry is refused; safe retry (feature-first) succeeds!
  // =========================================================================
  const v2 = `0.1.0-reg2.${runId}`;
  const dist2 = makeSyntheticDist(join(scratch, "dist-2"), `reg2-${runId}`);
  const report2 = makeDerivationReport(join(scratch, "report-2.json"), { revision: head, inputFile, distDir: dist2 });
  const stage2 = stageRelease({
    version: v2,
    frontendDist: dist2,
    derivationReportFile: report2,
    releaseInputFile: inputFile,
    checksFile,
    notesFile,
    outDir: join(scratch, "stage-2"),
    npmRegistry: npmReg.url,
    allowDirty: true,
  });
  createdImages.push(`${ociHostPort}/wyrd-company/kiroshi:${v2}`);

  await assert.rejects(
    () =>
      publishReleaseStage({
        manifestPath: stage2.manifestPath,
        npmRegistry: npmReg.url,
        ociRegistry: ociBaseUrl,
        order: "feature-first",
        failStage: "image",
        allowDirty: true,
      }),
    /Stage image failed/u,
  );

  // Confirm prior v1 npm `latest`, image `:latest`, AND collection `:latest` are ALL STILL v1!
  assert.equal(npmReg.packages.get("@wyrd-company/kiroshi")["dist-tags"].latest, v1, "npm latest MUST remain v1 after failed v2 stage");
  assert.equal(npmReg.packages.get("@wyrd-company/kiroshi")["dist-tags"].staging, v2, "v2 should only be on staging tag before promotion");
  const imgStillV1 = JSON.parse(docker("run", "--rm", `${ociHostPort}/wyrd-company/kiroshi:latest`, "version", "--json"));
  assert.equal(imgStillV1.version, v1, "image:latest MUST remain v1 after failed v2 stage");
  const colStillV1Manifest = await fetchOciManifest(ociBaseUrl, "wyrd-company/kiroshi-features", "latest");
  const colStillV1 = JSON.parse(
    (await fetchOciBlobBytes(ociBaseUrl, "wyrd-company/kiroshi-features", colStillV1Manifest.body.layers[0].digest)).toString("utf8"),
  );
  assert.equal(colStillV1.features[0].version, v1, "collection:latest MUST remain v1 after failed v2 stage");
  console.log("PASS failed v2 stage preserved prior v1 npm latest, image:latest, and collection:latest");

  // Checkpoint rejects mismatched OCI registry destination on resume!
  await assert.rejects(
    () =>
      publishReleaseStage({
        manifestPath: stage2.manifestPath,
        npmRegistry: npmReg.url,
        ociRegistry: `http://127.0.0.1:${ociPort + 1}`,
        order: "feature-first",
        allowDirty: true,
      }),
    /Checkpoint mismatch on ociRegistry/u,
  );
  console.log("PASS checkpoint rejected mismatched OCI registry on retry");

  // Safe retry of v2 completes in feature-first order and promotes all three `latest` tags to v2!
  const pub2 = await publishReleaseStage({
    manifestPath: stage2.manifestPath,
    npmRegistry: npmReg.url,
    ociRegistry: ociBaseUrl,
    order: "feature-first",
    allowDirty: true,
  });
  assert.equal(pub2.completed, true);
  assert.equal(npmReg.packages.get("@wyrd-company/kiroshi")["dist-tags"].latest, v2);
  const imgNowV2 = JSON.parse(docker("run", "--rm", `${ociHostPort}/wyrd-company/kiroshi:latest`, "version", "--json"));
  assert.equal(imgNowV2.version, v2);
  const imgPinnedV1 = JSON.parse(docker("run", "--rm", `${ociHostPort}/wyrd-company/kiroshi:${v1}`, "version", "--json"));
  assert.equal(imgPinnedV1.version, v1);
  const colNowV2Manifest = await fetchOciManifest(ociBaseUrl, "wyrd-company/kiroshi-features", "latest");
  const colNowV2 = JSON.parse(
    (await fetchOciBlobBytes(ociBaseUrl, "wyrd-company/kiroshi-features", colNowV2Manifest.body.layers[0].digest)).toString("utf8"),
  );
  assert.equal(colNowV2.features[0].version, v2);
  console.log("PASS v2 safe retry (feature-first) promoted npm latest, image:latest, and collection:latest while preserving pinned v1");

  // =========================================================================
  // 3) Lost-response npm PUT reconciliation (no HTTP 409) + conflicting version refusal!
  // =========================================================================
  const v3 = `0.1.0-reg3.${runId}`;
  const dist3 = makeSyntheticDist(join(scratch, "dist-3"), `reg3-${runId}`);
  const report3 = makeDerivationReport(join(scratch, "report-3.json"), { revision: head, inputFile, distDir: dist3 });
  const stage3 = stageRelease({
    version: v3,
    frontendDist: dist3,
    derivationReportFile: report3,
    releaseInputFile: inputFile,
    checksFile,
    notesFile,
    outDir: join(scratch, "stage-3"),
    npmRegistry: npmReg.url,
    allowDirty: true,
  });

  // Drop socket right after committing v3 on the first PUT!
  npmReg.faults.dropNextPutAfterCommit = true;
  await assert.rejects(
    () => publishNpmTarball({ npmRegistry: npmReg.url, manifest: stage3.manifest, stageRoot: dirname(stage3.manifestPath) }),
    /fetch failed|terminated|other side closed/u,
  );
  // Retrying the exact same stage3 reconciles matching integrity cleanly instead of failing with HTTP 409!
  const reconciled = await publishNpmTarball({
    npmRegistry: npmReg.url,
    manifest: stage3.manifest,
    stageRoot: dirname(stage3.manifestPath),
  });
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.integrity, stage3.manifest.npm.integrity);

  // Staging a DIFFERENT dist under the ALREADY-PUBLISHED version v3 MUST be refused as conflicting!
  const dist3Conflict = makeSyntheticDist(join(scratch, "dist-3-conflict"), `reg3-conflict-${runId}`);
  const report3Conflict = makeDerivationReport(join(scratch, "report-3-conflict.json"), {
    revision: head,
    inputFile,
    distDir: dist3Conflict,
  });
  const stage3Conflict = stageRelease({
    version: v3,
    frontendDist: dist3Conflict,
    derivationReportFile: report3Conflict,
    releaseInputFile: inputFile,
    checksFile,
    notesFile,
    outDir: join(scratch, "stage-3-conflict"),
    npmRegistry: npmReg.url,
    allowDirty: true,
  });
  await assert.rejects(
    () =>
      publishNpmTarball({
        npmRegistry: npmReg.url,
        manifest: stage3Conflict.manifest,
        stageRoot: dirname(stage3Conflict.manifestPath),
      }),
    /Conflicting npm version/u,
  );
  console.log("PASS lost-response npm PUT reconciled cleanly on exact match and refused conflicting integrity");

  console.log("ALL ISOLATED TEST-REGISTRY VERIFICATION CHECKS PASSED");
} finally {
  if (npmReg) await npmReg.close().catch(() => {});
  cleanup();
}
