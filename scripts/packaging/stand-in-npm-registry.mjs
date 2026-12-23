#!/usr/bin/env node
// Read-only npm registry that serves unpublished @wyrd-company/kiroshi tarballs and proxies every
// other package to registry.npmjs.org, so the Dev Container Feature installs exactly as it will
// after the release. The last artifact is `latest`.
//
// Usage: stand-in-npm-registry.mjs <host> <port> <npm-artifact.json>...
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = "@wyrd-company/kiroshi";

/** The s6-overlay base image the Feature requires. */
export const FEATURE_BASE_IMAGE = "ghcr.io/wyrd-company/devcontainers/base:noble";

export async function startStandInNpmRegistry({ artifacts, host = "127.0.0.1", port = 0 }) {
  const tarballs = new Map();
  const versions = {};
  const server = createServer(async (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, "http://registry").pathname);
    if (tarballs.has(pathname)) {
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(tarballs.get(pathname));
      return;
    }
    if (pathname === `/${PACKAGE}`) {
      const latest = artifacts.at(-1).version;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ _id: PACKAGE, name: PACKAGE, "dist-tags": { latest }, versions }));
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(404).end("not found");
      return;
    }
    try {
      const upstream = await fetch(`https://registry.npmjs.org${req.url}`, {
        method: req.method,
        headers: req.headers.accept ? { accept: req.headers.accept } : {},
      });
      const type = upstream.headers.get("content-type");
      const body = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, type ? { "content-type": type } : {}).end(body);
    } catch (error) {
      res.writeHead(502).end(String(error.message));
    }
  });
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(port, host, done);
  });
  const baseUrl = `http://${host}:${server.address().port}`;
  for (const { version, tarballPath, integrity } of artifacts) {
    const bytes = readFileSync(tarballPath);
    const path = `/${PACKAGE}/-/kiroshi-${version}.tgz`;
    tarballs.set(path, bytes);
    versions[version] = {
      ...JSON.parse(execFileSync("tar", ["-xOzf", tarballPath, "package/package.json"], { encoding: "utf8" })),
      _id: `${PACKAGE}@${version}`,
      dist: { shasum: createHash("sha1").update(bytes).digest("hex"), integrity, tarball: `${baseUrl}${path}` },
    };
  }
  return { baseUrl, close: () => new Promise((done) => server.close(done)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [host, port, ...files] = process.argv.slice(2);
  const registry = await startStandInNpmRegistry({
    host,
    port: Number(port),
    artifacts: files.map((file) => JSON.parse(readFileSync(file, "utf8"))),
  });
  process.stdout.write(`${registry.baseUrl}\n`);
}
