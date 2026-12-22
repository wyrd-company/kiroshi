import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { createSecretProvider, createVaultClient, loadLayeredConfig, resolveSecretSource } from "../src/config/index.mjs";
import { resolveConfiguration, startService } from "../src/main.mjs";
import { makeBuild } from "./support/builds.mjs";
import { freePort, signIn } from "./support/extensions.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-vault-secrets-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function makeSelfSignedCert(dir, cn = "127.0.0.1", san = "IP:127.0.0.1") {
  mkdirSync(dir, { recursive: true });
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${cn}`,
      "-addext",
      `subjectAltName=${san}`,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  return { key, cert };
}

test("Vault reads a secret over a Unix socket (relative YAML address and BAO_ADDR) with missing CA and explicit proxy set, sending origin-form requests and touching nothing at proxy", async (t) => {
  const dir = join(scratch, "unix-socket");
  mkdirSync(dir, { recursive: true });
  const sockPath = join(dir, "bao.sock");

  const socketRequests = [];
  const unixServer = http.createServer((req, res) => {
    socketRequests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
    });
    if (req.method === "GET" && req.url === "/v1/secret/data/apps/kiroshi") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { data: { "oidc-secret": "from-unix-socket-secret" } }, lease_duration: 60 }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ errors: ["not found"] }));
  });
  await new Promise((done) => unixServer.listen(sockPath, done));
  t.after(() => new Promise((done) => unixServer.close(() => done())));

  let proxyHits = 0;
  const proxyServer = http.createServer((_req, res) => {
    proxyHits += 1;
    res.writeHead(500).end("proxy must not be called");
  });
  proxyServer.on("connect", (_req, socket) => {
    proxyHits += 1;
    socket.destroy();
  });
  await new Promise((done) => proxyServer.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => proxyServer.close(() => done())));
  const proxyUrl = `http://127.0.0.1:${proxyServer.address().port}`;
  const missingCa = join(dir, "does-not-exist-ca.pem");

  // 1) Relative `address: unix://./bao.sock` in a YAML config file, with missing CA file and explicit proxy set.
  const cfgPath = join(dir, "config.yml");
  writeFileSync(
    cfgPath,
    [
      "state: ./state",
      "vault:",
      "  address: unix://./bao.sock",
      `  ca-cert: ${missingCa}`,
      `  proxy: ${proxyUrl}`,
      "  auth:",
      "    mode: none",
      "oidc:",
      "  issuer: https://idp.example.com",
      "  client-id: kiroshi",
      "  client-secret:",
      "    vault:",
      "      path: apps/kiroshi",
      "      key: oidc-secret",
    ].join("\n"),
  );
  const loadedFromFile = loadLayeredConfig({
    cliOptions: { config: cfgPath },
    env: {},
    cwd: scratch, // deliberately different from `dir` to prove relative resolution uses config file dir!
  });
  const secret1 = await resolveSecretSource(loadedFromFile.config.oidc["client-secret"], { name: "oidc.client-secret" });
  assert.equal(secret1.value, "from-unix-socket-secret");
  assert.equal(socketRequests.length, 1);
  assert.equal(socketRequests[0].url, "/v1/secret/data/apps/kiroshi", "must send origin-form request, never proxy-form");
  assert.equal(proxyHits, 0, "proxy must never be contacted for unix:// socket");

  // 2) `BAO_ADDR=unix://<sockPath>` with missing CA file and explicit proxy set.
  const loadedFromEnv = loadLayeredConfig({
    cliOptions: { state: join(dir, "state") },
    env: {
      BAO_ADDR: `unix://${sockPath}`,
      KIROSHI_VAULT_CA_CERT: missingCa,
      KIROSHI_VAULT_PROXY: proxyUrl,
      KIROSHI_VAULT_AUTH_MODE: "none",
      KIROSHI_OIDC_ISSUER: "https://idp.example.com",
      KIROSHI_OIDC_CLIENT_ID: "kiroshi",
      KIROSHI_OIDC_CLIENT_SECRET_VAULT_PATH: "apps/kiroshi",
      KIROSHI_OIDC_CLIENT_SECRET_VAULT_KEY: "oidc-secret",
    },
    skipDefaultDiscovery: true,
  });
  const secret2 = await resolveSecretSource(loadedFromEnv.config.oidc["client-secret"], { name: "oidc.client-secret" });
  assert.equal(secret2.value, "from-unix-socket-secret");
  assert.equal(socketRequests.length, 2);
  assert.equal(socketRequests[1].url, "/v1/secret/data/apps/kiroshi", "must send origin-form request over BAO_ADDR socket");
  assert.equal(proxyHits, 0, "proxy must never be contacted for BAO_ADDR unix:// socket");
});

test("Vault client is strictly isolated from BAO_* and VAULT_* environment variables (no sentinel headers, no proxy, untrusted cert still rejected)", async (t) => {
  const tlsDir = join(scratch, "vault-isolation-tls");
  const { key, cert } = makeSelfSignedCert(tlsDir);

  const receivedRequests = [];
  const vaultHttps = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    receivedRequests.push({ url: req.url, headers: { ...req.headers } });
    if (req.url === "/v1/secret/data/apps/isolated" && req.headers["x-vault-token"] === "explicit-good-token") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { data: { value: "isolated-ok" } } }));
      return;
    }
    res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ errors: ["denied"] }));
  });
  await new Promise((done) => vaultHttps.listen(0, "127.0.0.1", done));
  t.after(() => {
    vaultHttps.closeAllConnections?.();
    return new Promise((done) => vaultHttps.close(() => done()));
  });
  const vaultUrl = `https://127.0.0.1:${vaultHttps.address().port}`;

  let proxyHits = 0;
  const sentinelProxy = http.createServer((_req, res) => {
    proxyHits += 1;
    res.writeHead(500).end();
  });
  sentinelProxy.on("connect", (_req, socket) => {
    proxyHits += 1;
    socket.destroy();
  });
  await new Promise((done) => sentinelProxy.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => sentinelProxy.close(() => done())));
  const proxyUrl = `http://127.0.0.1:${sentinelProxy.address().port}`;

  // Poison process.env with every BAO_* / VAULT_* / HTTP_PROXY sentinel variable!
  const sentinels = {
    VAULT_SKIP_VERIFY: "true",
    BAO_SKIP_VERIFY: "true",
    VAULT_CACERT: join(tlsDir, "unreadable-missing-ca.pem"),
    BAO_CACERT: join(tlsDir, "unreadable-missing-ca.pem"),
    VAULT_CAPATH: join(tlsDir, "missing-capath"),
    BAO_CAPATH: join(tlsDir, "missing-capath"),
    VAULT_CLIENT_CERT: join(tlsDir, "missing-client-cert.pem"),
    VAULT_CLIENT_KEY: join(tlsDir, "missing-client-key.pem"),
    VAULT_TLS_SERVER_NAME: "wrong.sentinel.invalid",
    VAULT_PROXY_ADDR: proxyUrl,
    VAULT_HTTP_PROXY: proxyUrl,
    BAO_PROXY_ADDR: proxyUrl,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    VAULT_TOKEN: "sentinel-vault-token",
    BAO_TOKEN: "sentinel-bao-token",
    VAULT_NAMESPACE: "sentinel-namespace",
    BAO_NAMESPACE: "sentinel-bao-namespace",
    VAULT_HEADERS: JSON.stringify({ "X-Sentinel-Header": "leaked" }),
    BAO_HEADERS: JSON.stringify({ "X-Bao-Sentinel": "leaked" }),
  };
  const savedEnv = {};
  for (const [k, v] of Object.entries(sentinels)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, prev] of Object.entries(savedEnv)) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  });

  // 1) Construction succeeds despite unreadable VAULT_CACERT/VAULT_CLIENT_CERT, and untrusted server
  //    cert is STILL rejected despite VAULT_SKIP_VERIFY=true and BAO_SKIP_VERIFY=true!
  const untrustedClient = createVaultClient({
    address: vaultUrl,
    auth: { mode: "token", token: "explicit-good-token" },
  });
  await assert.rejects(
    () => untrustedClient.readSecret({ path: "apps/isolated", key: "value" }),
    /certificate|self-signed|unable to verify/iu,
  );
  assert.equal(proxyHits, 0, "nothing may reach VAULT_PROXY_ADDR / HTTPS_PROXY");

  // 2) With explicit CA cert configured, read succeeds and zero sentinel headers leak!
  const trustedClient = createVaultClient({
    address: vaultUrl,
    caCert: cert,
    auth: { mode: "token", token: "explicit-good-token" },
  });
  const result = await trustedClient.readSecret({ path: "apps/isolated", key: "value" });
  assert.equal(result.value, "isolated-ok");
  assert.equal(proxyHits, 0);
  assert.equal(receivedRequests.length, 1);
  assert.equal(receivedRequests[0].headers["x-vault-token"], "explicit-good-token");
  assert.equal(receivedRequests[0].headers["x-vault-namespace"], undefined);
  assert.equal(receivedRequests[0].headers["x-sentinel-header"], undefined);
  assert.equal(receivedRequests[0].headers["x-bao-sentinel"], undefined);
});

test("Vault supports approle, kubernetes, token-file, cert mTLS, KV v1/v2, and redacts errors", async (t) => {
  const dir = join(scratch, "vault-auth-modes");
  const serverTls = makeSelfSignedCert(join(dir, "srv"));
  const clientTls = makeSelfSignedCert(join(dir, "cli"), "kiroshi-client", "DNS:kiroshi-client");

  const secretIdFile = join(dir, "secret-id");
  const jwtFile = join(dir, "jwt");
  const tokenFile = join(dir, "token");
  writeFileSync(secretIdFile, "my-secret-id\n", { mode: 0o600 });
  writeFileSync(jwtFile, "my-k8s-jwt\n", { mode: 0o600 });
  writeFileSync(tokenFile, "my-file-token\n", { mode: 0o600 });

  const srv = https.createServer(
    {
      key: readFileSync(serverTls.key),
      cert: readFileSync(serverTls.cert),
      ca: readFileSync(clientTls.cert),
      requestCert: true,
      rejectUnauthorized: false,
    },
    (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (req.method === "POST" && req.url === "/v1/auth/approle/login") {
          if (body.role_id === "r1" && body.secret_id === "my-secret-id") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ auth: { client_token: "tok-approle", lease_duration: 120 } }));
            return;
          }
        }
        if (req.method === "POST" && req.url === "/v1/auth/kubernetes/login") {
          if (body.role === "kiroshi-k8s" && body.jwt === "my-k8s-jwt") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ auth: { client_token: "tok-k8s", lease_duration: 300 } }));
            return;
          }
        }
        if (req.method === "POST" && req.url === "/v1/auth/cert/login") {
          if (req.socket.authorized && body.name === "mtls-role") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ auth: { client_token: "tok-cert", lease_duration: 180 } }));
            return;
          }
        }
        if (req.method === "GET" && req.url === "/v1/kv1/app/one" && req.headers["x-vault-token"] === "tok-approle" && req.headers["x-vault-namespace"] === "team-a") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { k: "v1-secret" } }));
          return;
        }
        if (req.method === "GET" && req.url === "/v1/secret/data/app/two" && req.headers["x-vault-token"] === "tok-k8s") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { data: { k: "k8s-secret" } } }));
          return;
        }
        if (req.method === "GET" && req.url === "/v1/secret/data/app/three" && req.headers["x-vault-token"] === "tok-cert") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { data: { k: "cert-secret" } } }));
          return;
        }
        if (req.method === "GET" && req.url === "/v1/secret/data/app/four" && req.headers["x-vault-token"] === "my-file-token") {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { data: { k: "token-file-secret" } } }));
          return;
        }
        res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ errors: ["secret-leak-must-not-surface"] }));
      });
    },
  );
  await new Promise((done) => srv.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => srv.close(() => done())));
  const address = `https://127.0.0.1:${srv.address().port}`;

  const approleRes = await createVaultClient({
    address,
    caCert: serverTls.cert,
    mount: "kv1",
    kvVersion: 1,
    namespace: "team-a",
    auth: { mode: "approle", "role-id": "r1", "secret-id-file": secretIdFile },
  }).readSecret({ path: "app/one", key: "k" });
  assert.equal(approleRes.value, "v1-secret");
  assert.equal(approleRes.leaseDurationSeconds, 120);

  const k8sRes = await createVaultClient({
    address,
    caCert: serverTls.cert,
    auth: { mode: "kubernetes", role: "kiroshi-k8s", "jwt-file": jwtFile },
  }).readSecret({ path: "app/two", key: "k" });
  assert.equal(k8sRes.value, "k8s-secret");

  const certRes = await createVaultClient({
    address,
    caCert: serverTls.cert,
    clientCert: clientTls.cert,
    clientKey: clientTls.key,
    auth: { mode: "cert", role: "mtls-role" },
  }).readSecret({ path: "app/three", key: "k" });
  assert.equal(certRes.value, "cert-secret");

  const tokenFileRes = await createVaultClient({
    address,
    caCert: serverTls.cert,
    auth: { mode: "token", "token-file": tokenFile },
  }).readSecret({ path: "app/four", key: "k" });
  assert.equal(tokenFileRes.value, "token-file-secret");

  // Raw Vault error text is not echoed in thrown errors.
  await assert.rejects(
    () =>
      createVaultClient({
        address,
        caCert: serverTls.cert,
        auth: { mode: "token", token: "wrong" },
      }).readSecret({ path: "app/four", key: "k" }),
    (err) => /HTTP 403/u.test(err.message) && !err.message.includes("secret-leak-must-not-surface"),
  );
});

test("credential helper command runs directly without a shell, uses config file dir as cwd, enforces timeout, and never leaks stdout on error", async () => {
  const dir = join(scratch, "helpers");
  mkdirSync(dir, { recursive: true });

  // Helper prints its CWD + literal argument to prove shell metacharacters are NOT interpreted.
  const goodHelper = join(dir, "good-helper.mjs");
  writeFileSync(
    goodHelper,
    `#!/usr/bin/env node\nprocess.stdout.write(process.cwd() + "::" + process.argv[2] + "\\n");\n`,
    { mode: 0o755 },
  );
  const res = await resolveSecretSource({
    kind: "command",
    command: [process.execPath, goodHelper, "arg; echo INJECTED"],
    cwd: dir,
    timeoutMs: 5_000,
  });
  assert.equal(res.value, `${dir}::arg; echo INJECTED`);

  // Failing helper must not leak stdout into error message.
  const failHelper = join(dir, "fail-helper.mjs");
  writeFileSync(
    failHelper,
    `#!/usr/bin/env node\nprocess.stdout.write("partial-secret-leak");\nprocess.exit(7);\n`,
    { mode: 0o755 },
  );
  await assert.rejects(
    () =>
      resolveSecretSource({
        kind: "command",
        command: [process.execPath, failHelper],
        cwd: dir,
        timeoutMs: 5_000,
      }),
    (err) => /exit code 7/u.test(err.message) && !err.message.includes("partial-secret-leak"),
  );

  // Slow helper times out cleanly.
  const slowHelper = join(dir, "slow-helper.mjs");
  writeFileSync(slowHelper, `#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n`, { mode: 0o755 });
  await assert.rejects(
    () =>
      resolveSecretSource({
        kind: "command",
        command: [process.execPath, slowHelper],
        cwd: dir,
        timeoutMs: 150,
      }),
    /timed out/iu,
  );
});

test("file secret source trims trailing newline, enforces mode 0600, and stdin reads once", async () => {
  const dir = join(scratch, "file-stdin");
  mkdirSync(dir, { recursive: true });

  const privateFile = join(dir, "secret.txt");
  writeFileSync(privateFile, "my-file-secret\n", { mode: 0o600 });
  const r1 = await resolveSecretSource({ kind: "file", file: privateFile });
  assert.equal(r1.value, "my-file-secret");

  chmodSync(privateFile, 0o644);
  await assert.rejects(() => resolveSecretSource({ kind: "file", file: privateFile }), /readable by other accounts/u);

  let reads = 0;
  const provider = createSecretProvider(
    { kind: "stdin" },
    {
      readStdin: async () => {
        reads += 1;
        return "stdin-secret-value\r\n";
      },
    },
  );
  assert.equal(await provider.get(), "stdin-secret-value");
  assert.equal(await provider.get(), "stdin-secret-value");
  assert.equal(reads, 1, "stdin is consumed only once");
});

test("end-to-end confidential OIDC Controller uses Vault Unix socket secret and rotates secret without restart on provider auth failure", async (t) => {
  const dir = join(scratch, "e2e-oidc-vault");
  mkdirSync(dir, { recursive: true });
  const sockPath = join(dir, "openbao.sock");

  let currentVaultSecret = "secret-v1";
  let vaultReadCount = 0;
  const vaultSock = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/secret/data/kiroshi/oidc") {
      vaultReadCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { data: { client_secret: currentVaultSecret } }, lease_duration: 3600 }));
      return;
    }
    res.writeHead(404).end("{}");
  });
  await new Promise((done) => vaultSock.listen(sockPath, done));
  t.after(() => new Promise((done) => vaultSock.close(() => done())));

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const provider = await startProvider({
    clients: {
      "kiroshi-vault": { redirectUris: [`${origin}/oauth/callback`], secret: "secret-v1" },
    },
  });
  t.after(() => provider.close());

  const cfgPath = join(dir, "config.yml");
  const stateDir = join(dir, "state");
  const buildDir = makeBuild(join(dir, "build"), "vault-e2e");
  writeFileSync(
    cfgPath,
    [
      "role: controller",
      `state: ${stateDir}`,
      `build: ${buildDir}`,
      `origin: ${origin}`,
      `listen: 127.0.0.1:${port}`,
      "vault:",
      "  address: unix://./openbao.sock",
      "  auth:",
      "    mode: none",
      "oidc:",
      `  issuer: ${provider.issuer}`,
      "  client-id: kiroshi-vault",
      "  client-secret:",
      "    vault:",
      "      path: kiroshi/oidc",
      "      key: client_secret",
    ].join("\n"),
  );

  const cfg = resolveConfiguration({ config: cfgPath }, {});
  const running = await startService(cfg);
  t.after(() => running.stop());

  const api = (path, { method = "GET", body, session, originHeader = "t3code://app" } = {}) =>
    fetch(new URL(`/api/${path}`, origin), {
      method,
      headers: {
        Origin: originHeader,
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }).then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json().catch(() => null) }));

  // First sign-in succeeds with secret-v1 from Vault Unix socket.
  const first = await signIn({ api }, provider);
  assert.equal(first.done.status, 200);
  assert.equal(first.done.body.status, "signed_in");
  assert.equal(provider.state.tokenRequests.at(-1).authenticated, true);
  const readsAfterFirst = vaultReadCount;

  // Rotate secret at BOTH provider and Vault WITHOUT restarting Kiroshi!
  provider.clients["kiroshi-vault"].secret = "secret-v2";
  currentVaultSecret = "secret-v2";

  const second = await signIn({ api }, provider);
  assert.equal(second.done.status, 200);
  assert.equal(second.done.body.status, "signed_in");
  assert.ok(vaultReadCount > readsAfterFirst, "Kiroshi re-fetched rotated secret from Vault without restarting");
});

test("Vault HTTPS proxy uses verified TLS over the HTTP CONNECT tunnel (rejecting untrusted certs and succeeding with configured CA)", async (t) => {
  const tlsDir = join(scratch, "vault-https-proxy-tls");
  const { key, cert } = makeSelfSignedCert(tlsDir);

  let vaultRequests = 0;
  const vaultHttps = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    vaultRequests += 1;
    if (req.url === "/v1/secret/data/apps/proxied" && req.headers["x-vault-token"] === "proxy-vault-token") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { data: { secret: "through-https-connect-proxy" } } }));
      return;
    }
    res.writeHead(403).end("{}");
  });
  await new Promise((done) => vaultHttps.listen(0, "127.0.0.1", done));
  t.after(() => {
    vaultHttps.closeAllConnections?.();
    return new Promise((done) => vaultHttps.close(() => done()));
  });
  const vaultPort = vaultHttps.address().port;
  const vaultUrl = `https://127.0.0.1:${vaultPort}`;

  const connectEvents = [];
  const proxySockets = new Set();
  const connectProxy = http.createServer((_req, res) => {
    res.writeHead(405).end();
  });
  connectProxy.on("connect", (req, clientSocket, head) => {
    connectEvents.push({ url: req.url, proxyAuth: req.headers["proxy-authorization"] ?? null });
    proxySockets.add(clientSocket);
    const [host, portStr] = req.url.split(":");
    const upstream = net.connect(Number(portStr), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    proxySockets.add(upstream);
    const teardown = () => {
      proxySockets.delete(clientSocket);
      proxySockets.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on("error", teardown);
    upstream.on("close", teardown);
    clientSocket.on("error", teardown);
    clientSocket.on("close", teardown);
  });
  await new Promise((done) => connectProxy.listen(0, "127.0.0.1", done));
  t.after(() => {
    for (const sock of proxySockets) sock.destroy();
    proxySockets.clear();
    connectProxy.closeAllConnections?.();
    return new Promise((done) => connectProxy.close(() => done()));
  });
  const proxyUrl = `http://puser:ppass@127.0.0.1:${connectProxy.address().port}`;

  // 1) Without configured CA, TLS verification through the CONNECT tunnel MUST reject the self-signed cert.
  const untrusted = createVaultClient({
    address: vaultUrl,
    proxy: proxyUrl,
    auth: { mode: "token", token: "proxy-vault-token" },
  });
  await assert.rejects(
    () => untrusted.readSecret({ path: "apps/proxied", key: "secret" }),
    /certificate|self-signed|unable to verify/iu,
  );
  assert.equal(vaultRequests, 0, "untrusted TLS handshake through proxy must abort before sending HTTP request");

  // 2) With configured CA, CONNECT tunnel + verified TLS succeeds and sends Proxy-Authorization.
  const trusted = createVaultClient({
    address: vaultUrl,
    caCert: cert,
    proxy: proxyUrl,
    auth: { mode: "token", token: "proxy-vault-token" },
  });
  const res = await trusted.readSecret({ path: "apps/proxied", key: "secret" });
  assert.equal(res.value, "through-https-connect-proxy");
  assert.equal(vaultRequests, 1);
  assert.ok(connectEvents.length >= 2);
  assert.equal(connectEvents.at(-1).url, `127.0.0.1:${vaultPort}`);
  assert.equal(
    connectEvents.at(-1).proxyAuth,
    `Basic ${Buffer.from("puser:ppass").toString("base64")}`,
  );
});
