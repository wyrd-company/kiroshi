#!/usr/bin/env node
// Smoke tests a digest-pinned candidate Dev Container Feature and collection metadata from GHCR on
// the s6-overlay base image the Feature requires. When the release also carries Kiroshi, the Feature
// installs the pre-publish npm tarball in npm-directory, served by an ephemeral stand-in registry.
// Otherwise it installs the latest published Kiroshi.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { createOciClient, parseOciReference } from "./oci-client.mjs";
import { FEATURE_BASE_IMAGE, startStandInNpmRegistry } from "./stand-in-npm-registry.mjs";

const execFileAsync = promisify(execFile);

const freePort = () =>
  new Promise((done) => {
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

/** Kiroshi's `latest` version in an npm registry. */
async function latestKiroshi(registry) {
  const res = await fetch(`${registry}/@wyrd-company%2fkiroshi`);
  assert.equal(res.status, 200, `Unable to read @wyrd-company/kiroshi from ${registry}`);
  return (await res.json())["dist-tags"].latest;
}

function stagedKiroshi(npmDirectory) {
  const npmIndex = JSON.parse(readFileSync(join(resolve(npmDirectory), "intentional-release-npm.json"), "utf8"));
  const pkg = npmIndex.packages?.find((entry) => entry.name === "@wyrd-company/kiroshi");
  assert.ok(pkg?.version && pkg.integrity, "Missing @wyrd-company/kiroshi in intentional-release-npm.json");
  return { version: pkg.version, tarballPath: join(resolve(npmDirectory), pkg.file), integrity: pkg.integrity };
}

/** `version` is the Feature's own. `publishedRegistry` serves Kiroshi when there is no `npmDirectory`. */
export async function smokeFeature({ featureRef, collectionRef, version, npmDirectory, publishedRegistry = "https://registry.npmjs.org" }) {
  const featureParsed = parseOciReference(featureRef);
  const collectionParsed = parseOciReference(collectionRef);
  const client = createOciClient({ baseUrl: featureParsed.baseUrl, host: featureParsed.host });

  const { manifest: featureManifest } = await client.pullManifest(featureParsed.repository, featureParsed.reference);
  assert.equal(featureManifest.config?.mediaType, "application/vnd.devcontainers");
  const featureLayer = featureManifest.layers?.[0];
  assert.ok(featureLayer?.digest, "Feature manifest has no layer");
  const featureTarBytes = await client.pullBlob(featureParsed.repository, featureLayer.digest);

  const { manifest: colManifest } = await client.pullManifest(collectionParsed.repository, collectionParsed.reference);
  const colLayer = colManifest.layers?.[0];
  assert.ok(colLayer?.digest, "Collection manifest has no layer");
  const collectionDoc = JSON.parse((await client.pullBlob(collectionParsed.repository, colLayer.digest)).toString("utf8"));
  const colFeature = collectionDoc.features?.find((f) => f.id === "kiroshi");
  assert.ok(colFeature, "Collection metadata missing kiroshi feature");
  assert.equal(colFeature.version, version);
  assert.equal(colFeature.options?.version?.default, "latest");
  assert.equal(colFeature.options?.packageIntegrity?.default, "", "a digest cannot go with latest");
  assert.equal(colFeature.options?.npmRegistry?.default, "https://registry.npmjs.org");

  const runId = randomBytes(4).toString("hex");
  const scratch = mkdtempSync(join(tmpdir(), `kiroshi-feature-smoke-${runId}-`));
  const containerName = `kiroshi-feature-smoke-${runId}`;
  const staged = npmDirectory ? stagedKiroshi(npmDirectory) : null;
  const npmServer = staged ? await startStandInNpmRegistry({ artifacts: [staged] }) : null;
  const npmRegistry = npmServer?.baseUrl ?? publishedRegistry;

  try {
    const kiroshiVersion = await latestKiroshi(npmRegistry);
    const port = await freePort();
    const featureTarPath = join(scratch, "feature.tgz");
    const featureDir = join(scratch, "feature");
    mkdirSync(featureDir, { recursive: true });
    writeFileSync(featureTarPath, featureTarBytes);
    execFileSync("tar", ["-xzf", featureTarPath, "-C", featureDir]);

    const meta = JSON.parse(readFileSync(join(featureDir, "devcontainer-feature.json"), "utf8"));
    assert.equal(meta.id, "kiroshi");
    assert.equal(meta.version, version);
    assert.equal(meta.options?.version?.default, "latest");
    assert.equal(meta.options?.packageIntegrity?.default, "", "a digest cannot go with latest");
    assert.equal(meta.options?.npmRegistry?.default, "https://registry.npmjs.org");

    // Installs with the published defaults, then hands PID 1 to s6-overlay as a built container does.
    // Must run asynchronously so this process's npm server stays responsive on the event loop.
    await execFileAsync("docker", [
      "run",
      "-d",
      "--name",
      containerName,
      "--network",
      "host",
      "-v",
      `${featureDir}:/feature:ro`,
      "-e",
      `VERSION=${meta.options.version.default}`,
      "-e",
      `NPMREGISTRY=${npmRegistry}`,
      "-e",
      "ROLE=controller",
      "-e",
      `PORT=${port}`,
      "-e",
      "_REMOTE_USER=vscode",
      "--entrypoint",
      "bash",
      FEATURE_BASE_IMAGE,
      "-c",
      "bash /feature/install.sh && exec /init /command/s6-pause",
    ]);

    let healthz = null;
    for (let i = 0; i < 180 && !healthz; i += 1) {
      await new Promise((done) => setTimeout(done, 1_000));
      const { stdout: running } = await execFileAsync("docker", ["inspect", "-f", "{{.State.Running}}", containerName]);
      if (running.trim() !== "true") break;
      healthz = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => (r.status === 200 ? r.json() : null), () => null);
    }
    if (!healthz) {
      const { stdout, stderr } = await execFileAsync("docker", ["logs", "--tail", "40", containerName]);
      throw new Error(`Kiroshi did not start under s6-overlay:\n${stdout}${stderr}`);
    }
    assert.equal(healthz.status, "ok");
    assert.equal(healthz.version, kiroshiVersion);

    const { stdout: versionOut } = await execFileAsync("docker", ["exec", "-u", "vscode", containerName, "kiroshi", "version", "--json"]);
    const parsedVersion = JSON.parse(versionOut);
    assert.equal(parsedVersion.version, kiroshiVersion);
    assert.equal(parsedVersion.frontend?.bundled, true);
    assert.equal(parsedVersion.notices?.license, true);
    assert.equal(parsedVersion.notices?.notice, true);

    process.stdout.write(`PASS smoke-devcontainer-feature ${featureRef} ${version} (${staged ? "staged" : "published"} @wyrd-company/kiroshi@${kiroshiVersion})\n`);
    return { version: parsedVersion, healthz };
  } finally {
    try {
      execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    } catch {}
    await npmServer?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      "feature-ref": { type: "string" },
      "collection-ref": { type: "string" },
      version: { type: "string" },
      "npm-directory": { type: "string" },
    },
  });
  smokeFeature({
    featureRef: values["feature-ref"],
    collectionRef: values["collection-ref"],
    version: values.version,
    npmDirectory: values["npm-directory"],
  }).catch((error) => {
    process.stderr.write(`smoke-devcontainer-feature: ${error.message}\n`);
    process.exit(1);
  });
}
