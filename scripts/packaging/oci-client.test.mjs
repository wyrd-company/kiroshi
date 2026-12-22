import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createOciClient, parseBearerChallenge, parseOciReference, parseOciRepository, sha256Digest } from "./oci-client.mjs";

test("parseOciRepository and parseOciReference split host, repository, tag, and digest", () => {
  assert.deepEqual(parseOciRepository("ghcr.io/wyrd-company/kiroshi-features/kiroshi"), {
    baseUrl: "https://ghcr.io",
    host: "ghcr.io",
    repository: "wyrd-company/kiroshi-features/kiroshi",
  });
  assert.deepEqual(parseOciRepository("127.0.0.1:5000/wyrd-company/kiroshi"), {
    baseUrl: "http://127.0.0.1:5000",
    host: "127.0.0.1:5000",
    repository: "wyrd-company/kiroshi",
  });
  assert.deepEqual(parseOciReference("ghcr.io/wyrd-company/kiroshi@sha256:abc"), {
    baseUrl: "https://ghcr.io",
    host: "ghcr.io",
    repository: "wyrd-company/kiroshi",
    reference: "sha256:abc",
  });
  assert.deepEqual(parseOciReference("ghcr.io/wyrd-company/kiroshi:candidate-123"), {
    baseUrl: "https://ghcr.io",
    host: "ghcr.io",
    repository: "wyrd-company/kiroshi",
    reference: "candidate-123",
  });
});

test("parseBearerChallenge extracts realm, service, and scope", () => {
  assert.deepEqual(
    parseBearerChallenge('Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:wyrd-company/kiroshi:pull,push"'),
    {
      realm: "https://ghcr.io/token",
      service: "ghcr.io",
      scope: "repository:wyrd-company/kiroshi:pull,push",
    },
  );
  assert.equal(parseBearerChallenge("Basic realm=\"test\""), null);
});

test("createOciClient handles WWW-Authenticate Bearer token exchange for push and pull", async () => {
  const blobs = new Map();
  const manifests = new Map();
  let tokenCalls = 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/token") {
      tokenCalls += 1;
      assert.equal(req.headers.authorization, `Basic ${Buffer.from("actor:secret-token").toString("base64")}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: "issued-bearer-token" }));
      return;
    }
    if (req.headers.authorization !== "Bearer issued-bearer-token") {
      const addr = server.address();
      res
        .writeHead(401, {
          "www-authenticate": `Bearer realm="http://127.0.0.1:${addr.port}/token",service="test",scope="repository:org/pkg:pull,push"`,
        })
        .end("unauthorized");
      return;
    }
    if (req.method === "HEAD" && url.pathname.includes("/blobs/")) {
      const digest = url.pathname.split("/").pop();
      res.writeHead(blobs.has(digest) ? 200 : 404).end();
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/blobs/uploads/")) {
      res.writeHead(202, { location: "/v2/org/pkg/blobs/uploads/upload-1" }).end();
      return;
    }
    if (req.method === "PUT" && url.pathname === "/v2/org/pkg/blobs/uploads/upload-1") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bytes = Buffer.concat(chunks);
        const digest = url.searchParams.get("digest");
        assert.equal(digest, sha256Digest(bytes));
        blobs.set(digest, bytes);
        res.writeHead(201, { "docker-content-digest": digest }).end();
      });
      return;
    }
    if (req.method === "GET" && url.pathname.includes("/blobs/")) {
      const digest = url.pathname.split("/").pop();
      res.writeHead(200).end(blobs.get(digest));
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/manifests/")) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bytes = Buffer.concat(chunks);
        const digest = sha256Digest(bytes);
        const ref = url.pathname.split("/").pop();
        manifests.set(ref, bytes);
        manifests.set(digest, bytes);
        res.writeHead(201, { "docker-content-digest": digest }).end();
      });
      return;
    }
    if (req.method === "GET" && url.pathname.includes("/manifests/")) {
      const ref = url.pathname.split("/").pop();
      const bytes = manifests.get(ref);
      res.writeHead(200, { "docker-content-digest": sha256Digest(bytes) }).end(bytes);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address();
    const client = createOciClient({
      baseUrl: `http://127.0.0.1:${port}`,
      host: `127.0.0.1:${port}`,
      username: "actor",
      password: "secret-token",
    });
    const blob = await client.pushBlob("org/pkg", Buffer.from("{}", "utf8"));
    const manifestDigest = await client.pushManifest("org/pkg", "candidate-1", {
      schemaVersion: 2,
      config: { digest: blob.digest, size: blob.size },
      layers: [],
    });
    const pulled = await client.pullManifest("org/pkg", manifestDigest);
    assert.equal(pulled.digest, manifestDigest);
    assert.equal(pulled.manifest.config.digest, blob.digest);
    const pulledBlob = await client.pullBlob("org/pkg", blob.digest);
    assert.equal(pulledBlob.toString("utf8"), "{}");
    assert.equal(tokenCalls, 1);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
