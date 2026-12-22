#!/usr/bin/env node
// Smoke tests a digest-pinned candidate Dev Container Feature and collection metadata from GHCR
// against the pre-publish npm tarball in npm-directory (served via an ephemeral loopback registry).
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { createOciClient, parseOciReference } from "./oci-client.mjs";

const execFileAsync = promisify(execFile);

const freePort = () =>
  new Promise((done) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => done(port));
    });
  });

async function startReadOnlyNpmServer({ pkgName, version, tarballPath, integrity }) {
  const bytes = readFileSync(tarballPath);
  const shasum = createHash("sha1").update(bytes).digest("hex");
  const filename = `${pkgName.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`;
  const pkgJson = JSON.parse(execFileSync("tar", ["-xOzf", tarballPath, "package/package.json"], { encoding: "utf8" }));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, baseUrl);
    const pathname = decodeURIComponent(url.pathname);
    if (pathname === `/${pkgName}/-/${filename}`) {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes.length) }).end(bytes);
      return;
    }
    if (pathname === `/${pkgName}`) {
      const doc = {
        _id: pkgName,
        name: pkgName,
        "dist-tags": { latest: version },
        versions: {
          [version]: {
            ...pkgJson,
            _id: `${pkgName}@${version}`,
            dist: { shasum, integrity, tarball: `${baseUrl}/${pkgName}/-/${filename}` },
          },
        },
      };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(doc));
      return;
    }
    // Proxy transitive runtime dependencies (@wyrd-company/t3code-lib, openid-client, ws, etc.)
    // to public npmjs so the Feature installs cleanly with the exact pre-publish @wyrd-company/kiroshi tarball.
    if (req.method === "GET" || req.method === "HEAD") {
      try {
        const upstream = await fetch(`https://registry.npmjs.org${req.url}`, {
          method: req.method,
          headers: req.headers.accept ? { accept: req.headers.accept } : {},
        });
        const headers = {};
        const ct = upstream.headers.get("content-type");
        if (ct) headers["content-type"] = ct;
        const buf = req.method === "HEAD" ? Buffer.alloc(0) : Buffer.from(await upstream.arrayBuffer());
        headers["content-length"] = String(buf.length);
        res.writeHead(upstream.status, headers).end(buf);
        return;
      } catch (error) {
        res.writeHead(502).end(String(error.message));
        return;
      }
    }
    res.writeHead(404).end("not found");
  });
  await new Promise((done) => server.listen(port, "127.0.0.1", done));
  return { baseUrl, close: () => new Promise((done) => server.close(done)) };
}

export async function smokeFeature({ featureRef, collectionRef, version, npmDirectory }) {
  const npmIndex = JSON.parse(readFileSync(join(resolve(npmDirectory), "intentional-release-npm.json"), "utf8"));
  const pkg = npmIndex.packages?.find((entry) => entry.name === "@wyrd-company/kiroshi");
  assert.ok(pkg && pkg.version === version && pkg.integrity, `Missing @wyrd-company/kiroshi@${version} in intentional-release-npm.json`);
  const tarballPath = join(resolve(npmDirectory), pkg.file);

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
  assert.equal(colFeature.options?.version?.default, version);
  assert.equal(colFeature.options?.packageIntegrity?.default, pkg.integrity);
  assert.equal(colFeature.options?.npmRegistry?.default, "https://registry.npmjs.org");

  const runId = randomBytes(4).toString("hex");
  const scratch = mkdtempSync(join(tmpdir(), `kiroshi-feature-smoke-${runId}-`));
  const containerName = `kiroshi-feature-smoke-${runId}`;
  const npmServer = await startReadOnlyNpmServer({
    pkgName: "@wyrd-company/kiroshi",
    version,
    tarballPath,
    integrity: pkg.integrity,
  });

  try {
    const featureTarPath = join(scratch, "feature.tgz");
    const featureDir = join(scratch, "feature");
    const outDir = join(scratch, "out");
    mkdirSync(featureDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(featureTarPath, featureTarBytes);
    execFileSync("tar", ["-xzf", featureTarPath, "-C", featureDir]);

    const meta = JSON.parse(readFileSync(join(featureDir, "devcontainer-feature.json"), "utf8"));
    assert.equal(meta.id, "kiroshi");
    assert.equal(meta.version, version);
    assert.equal(meta.options?.version?.default, version);
    assert.equal(meta.options?.packageIntegrity?.default, pkg.integrity);
    assert.equal(meta.options?.npmRegistry?.default, "https://registry.npmjs.org");

    const port = await freePort();
    const script = [
      "set -euo pipefail",
      "bash /feature/install.sh",
      "kiroshi version --json > /out/version.json",
      "/usr/local/share/kiroshi/post-start.sh",
      "/usr/local/share/kiroshi/status.sh",
      `node -e 'fetch("http://127.0.0.1:${port}/healthz").then(async r=>{if(r.status!==200)process.exit(1);const b=await r.text();require("node:fs").writeFileSync("/out/healthz.json",b)}).catch(()=>process.exit(1))'`,
      "/usr/local/share/kiroshi/stop.sh",
    ].join("\n");

    // Must run asynchronously so this process's HTTP npm server stays responsive on the event loop.
    await execFileAsync(
      "docker",
      [
        "run",
        "--rm",
        "--name",
        containerName,
        "--network",
        "host",
        "-v",
        `${featureDir}:/feature:ro`,
        "-v",
        `${outDir}:/out:rw`,
        "-e",
        `VERSION=${meta.options.version.default}`,
        "-e",
        `PACKAGEINTEGRITY=${meta.options.packageIntegrity.default}`,
        "-e",
        `NPMREGISTRY=${npmServer.baseUrl}`,
        "-e",
        "ROLE=controller",
        "-e",
        `PORT=${port}`,
        "-e",
        `ORIGIN=http://127.0.0.1:${port}`,
        "-e",
        "_REMOTE_USER=node",
        "node:26.14.0-bookworm-slim",
        "bash",
        "-c",
        script,
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );

    const parsedVersion = JSON.parse(readFileSync(join(outDir, "version.json"), "utf8"));
    assert.equal(parsedVersion.version, version);
    assert.equal(parsedVersion.frontend?.bundled, true);
    assert.equal(parsedVersion.notices?.license, true);
    assert.equal(parsedVersion.notices?.notice, true);

    const healthz = JSON.parse(readFileSync(join(outDir, "healthz.json"), "utf8"));
    assert.equal(healthz.status, "ok");

    process.stdout.write(`PASS smoke-devcontainer-feature ${featureRef} (@wyrd-company/kiroshi@${version})\n`);
    return { version: parsedVersion, healthz };
  } finally {
    try {
      execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    } catch {}
    await npmServer.close();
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
