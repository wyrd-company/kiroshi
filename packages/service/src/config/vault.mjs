// Native OpenBao/Vault secret client built directly on Node.js `node:http` and `node:https`.
//
// Security invariants:
// - Reads ZERO `BAO_*`, `VAULT_*`, `HTTP_PROXY`, or `HTTPS_PROXY` environment variables.
//   All transport and authentication settings come strictly from the resolved effective config.
// - Supports `unix://<path>` sockets natively with origin-form HTTP/1.1 requests (`GET /v1/...`,
//   `POST /v1/...`), completely ignoring TLS/CA/client-cert/server-name/proxy settings so a
//   missing CA file or explicit proxy never affects a socket read.
// - Never follows HTTP redirects, and never includes secret values, tokens, or raw response
//   payloads containing credentials in thrown error messages.
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import tls from "node:tls";

import { normalizeVaultServer, parseDurationMs, REDACTED } from "./schema.mjs";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_K8S_JWT_FILE = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function trimTrailingNewline(text) {
  return text.replace(/\r?\n$/u, "");
}

function readTokenFile(filePath, label) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`Failed to read Vault ${label} file ${filePath}: ${error.code ?? error.message}`);
  }
  const value = trimTrailingNewline(raw);
  if (!value) {
    throw new Error(`Vault ${label} file ${filePath} is empty.`);
  }
  return value;
}

function encodeSegmentPath(rawPath) {
  return rawPath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function buildTlsOptions(config) {
  const opts = {
    rejectUnauthorized: !config.tlsSkipVerify,
  };
  if (config.caCert) {
    opts.ca = readFileSync(config.caCert);
  }
  if (config.clientCert) {
    opts.cert = readFileSync(config.clientCert);
  }
  if (config.clientKey) {
    opts.key = readFileSync(config.clientKey);
  }
  if (config.tlsServerName) {
    opts.servername = config.tlsServerName;
  }
  return opts;
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return null;
  const decoded = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(decoded, "utf8").toString("base64")}`;
}

function readResponseBody(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    res.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_RESPONSE_BYTES) {
        res.destroy();
        reject(new Error("Vault response exceeded maximum allowed size."));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.on("error", reject);
  });
}

function openHttpConnectTunnel({ proxyUrl, targetHost, targetPort, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
    const transport = proxyUrl.protocol === "https:" ? https : http;
    const headers = { Host: `${targetHost}:${targetPort}` };
    const auth = proxyAuthHeader(proxyUrl);
    if (auth) headers["Proxy-Authorization"] = auth;
    const req = transport.request({
      hostname: proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
      agent: false,
      timeout: timeoutMs,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Vault HTTPS proxy CONNECT failed with HTTP ${res.statusCode}.`));
        return;
      }
      resolve(socket);
    });
    req.on("timeout", () => {
      req.destroy(new Error(`Vault proxy CONNECT timed out after ${timeoutMs}ms.`));
    });
    req.on("error", (error) => reject(new Error(`Vault proxy CONNECT failed: ${error.message}`)));
    req.end();
  });
}

async function sendVaultRequest(server, config, { method, apiPath, headers = {}, body = null }) {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const payload = body === null ? null : Buffer.from(JSON.stringify(body), "utf8");
  const reqHeaders = {
    Accept: "application/json",
    ...headers,
    ...(payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : {}),
  };

  if (server.kind === "unix") {
    // Unix socket: origin-form HTTP/1.1 request; ignore TLS, CA, client certs, servername, and proxy.
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: server.socketPath,
          method,
          path: apiPath,
          headers: { Host: "localhost", ...reqHeaders },
          agent: false,
          timeout: timeoutMs,
        },
        async (res) => {
          try {
            const text = await readResponseBody(res);
            resolve({ status: res.statusCode ?? 0, text });
          } catch (error) {
            reject(error);
          }
        },
      );
      req.on("timeout", () => req.destroy(new Error(`Vault socket request timed out after ${timeoutMs}ms.`)));
      req.on("error", (error) => reject(new Error(`Vault socket request failed: ${error.message}`)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  // TCP HTTP(S) connection constructed strictly from effective configuration.
  const fullPath = `${server.basePath}${apiPath}`;
  const targetUrl = server.url;
  const targetPort = Number(targetUrl.port) || (targetUrl.protocol === "https:" ? 443 : 80);
  const isHttps = targetUrl.protocol === "https:";
  const proxyUrl = config.proxy ? URL.parse(config.proxy) : null;

  if (proxyUrl && !isHttps) {
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
    const transport = proxyUrl.protocol === "https:" ? https : http;
    const absoluteTarget = `${targetUrl.protocol}//${targetUrl.host}${fullPath}`;
    const proxyHeaders = { Host: targetUrl.host, ...reqHeaders };
    const auth = proxyAuthHeader(proxyUrl);
    if (auth) proxyHeaders["Proxy-Authorization"] = auth;
    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          hostname: proxyUrl.hostname,
          port: proxyPort,
          method,
          path: absoluteTarget,
          headers: proxyHeaders,
          agent: false,
          timeout: timeoutMs,
        },
        async (res) => {
          try {
            const text = await readResponseBody(res);
            resolve({ status: res.statusCode ?? 0, text });
          } catch (error) {
            reject(error);
          }
        },
      );
      req.on("timeout", () => req.destroy(new Error(`Vault proxied request timed out after ${timeoutMs}ms.`)));
      req.on("error", (error) => reject(new Error(`Vault proxied request failed: ${error.message}`)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  let tlsOpts = null;
  if (isHttps) {
    tlsOpts = buildTlsOptions(config);
  }

  if (proxyUrl && isHttps) {
    const tunnelSocket = await openHttpConnectTunnel({
      proxyUrl,
      targetHost: targetUrl.hostname,
      targetPort,
      timeoutMs,
    });
    const bareHost = targetUrl.hostname.replace(/^\[|\]$/gu, "");
    const sniHost = tlsOpts.servername ?? (isIP(bareHost) ? undefined : bareHost);
    const tunnelAgent = new https.Agent({ keepAlive: false, ...tlsOpts });
    let socketConsumed = false;
    tunnelAgent.createConnection = () => {
      if (socketConsumed) {
        throw new Error("Vault HTTPS proxy tunnel socket cannot be reused.");
      }
      socketConsumed = true;
      return tls.connect({
        socket: tunnelSocket,
        host: bareHost,
        ...(sniHost ? { servername: sniHost } : {}),
        ca: tlsOpts.ca,
        cert: tlsOpts.cert,
        key: tlsOpts.key,
        rejectUnauthorized: tlsOpts.rejectUnauthorized,
      });
    };
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: targetUrl.hostname,
          port: targetPort,
          method,
          path: fullPath,
          headers: { Host: targetUrl.host, ...reqHeaders },
          agent: tunnelAgent,
          timeout: timeoutMs,
        },
        async (res) => {
          try {
            const text = await readResponseBody(res);
            resolve({ status: res.statusCode ?? 0, text });
          } catch (error) {
            reject(error);
          } finally {
            tunnelAgent.destroy();
            tunnelSocket.destroy();
          }
        },
      );
      req.on("timeout", () => {
        tunnelAgent.destroy();
        tunnelSocket.destroy();
        req.destroy(new Error(`Vault HTTPS proxied request timed out after ${timeoutMs}ms.`));
      });
      req.on("error", (error) => {
        tunnelAgent.destroy();
        tunnelSocket.destroy();
        reject(new Error(`Vault HTTPS proxied request failed: ${error.message}`));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  const transport = isHttps ? https : http;
  const agent = isHttps
    ? new https.Agent({ keepAlive: false, ...tlsOpts })
    : new http.Agent({ keepAlive: false });

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        hostname: targetUrl.hostname,
        port: targetPort,
        method,
        path: fullPath,
        headers: { Host: targetUrl.host, ...reqHeaders },
        agent,
        timeout: timeoutMs,
      },
      async (res) => {
        try {
          const text = await readResponseBody(res);
          resolve({ status: res.statusCode ?? 0, text });
        } catch (error) {
          reject(error);
        } finally {
          agent.destroy();
        }
      },
    );
    req.on("timeout", () => {
      agent.destroy();
      req.destroy(new Error(`Vault request timed out after ${timeoutMs}ms.`));
    });
    req.on("error", (error) => {
      agent.destroy();
      reject(new Error(`Vault request failed: ${error.message}`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function parseVaultJson(response, context) {
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Vault ${context} received unexpected redirect HTTP ${response.status}; redirects are refused.`);
  }
  let parsed = null;
  try {
    parsed = response.text ? JSON.parse(response.text) : null;
  } catch {
    parsed = null;
  }
  if (response.status < 200 || response.status >= 300) {
    const detail = Array.isArray(parsed?.errors) && parsed.errors.length > 0 ? ` (${parsed.errors.length} error(s))` : "";
    throw new Error(`Vault ${context} failed with HTTP ${response.status}${detail}.`);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Vault ${context} returned a non-JSON response.`);
  }
  return parsed;
}

/**
 * Creates an isolated OpenBao/Vault client strictly from an effective Vault configuration object.
 * Never reads `process.env`.
 */
export function createVaultClient(rawConfig, { baseDir = process.cwd(), homeDir = null } = {}) {
  if (!rawConfig || typeof rawConfig !== "object") {
    throw new Error("Vault configuration object is required.");
  }
  const server = normalizeVaultServer(rawConfig.address, { baseDir, homeDir });
  const auth = rawConfig.auth;
  if (!auth || typeof auth !== "object" || typeof auth.mode !== "string") {
    throw new Error("Vault configuration requires an effective auth mapping.");
  }
  if (server.kind === "unix" && auth.mode === "cert") {
    throw new Error('Vault auth mode "cert" requires TLS client certificates and cannot be used over a unix:// socket.');
  }
  const timeoutMs =
    typeof rawConfig.timeoutMs === "number"
      ? rawConfig.timeoutMs
      : rawConfig.timeout
        ? (parseDurationMs(rawConfig.timeout) ?? DEFAULT_TIMEOUT_MS)
        : DEFAULT_TIMEOUT_MS;

  const config = {
    server,
    mount: rawConfig.mount ?? "secret",
    kvVersion: rawConfig.kvVersion ?? rawConfig["kv-version"] ?? 2,
    namespace: rawConfig.namespace ?? null,
    timeoutMs,
    caCert: rawConfig.caCert ?? rawConfig["ca-cert"] ?? null,
    clientCert: rawConfig.clientCert ?? rawConfig["client-cert"] ?? null,
    clientKey: rawConfig.clientKey ?? rawConfig["client-key"] ?? null,
    tlsServerName: rawConfig.tlsServerName ?? rawConfig["tls-server-name"] ?? null,
    tlsSkipVerify: Boolean(rawConfig.tlsSkipVerify ?? rawConfig["tls-skip-verify"] ?? false),
    proxy: rawConfig.proxy ?? null,
    auth,
  };

  const baseHeaders = () => (config.namespace ? { "X-Vault-Namespace": config.namespace } : {});

  async function authenticate() {
    switch (config.auth.mode) {
      case "none":
        return { token: null, leaseDurationSeconds: 0 };
      case "token": {
        const token = config.auth.token ?? readTokenFile(config.auth["token-file"] ?? config.auth.tokenFile, "token");
        return { token, leaseDurationSeconds: 0 };
      }
      case "approle": {
        const mount = encodeSegmentPath(config.auth.mount ?? "approle");
        const roleId = config.auth["role-id"] ?? config.auth.roleId;
        const secretId =
          config.auth["secret-id"] ??
          config.auth.secretId ??
          readTokenFile(config.auth["secret-id-file"] ?? config.auth.secretIdFile, "secret-id");
        const res = await sendVaultRequest(server, config, {
          method: "POST",
          apiPath: `/v1/auth/${mount}/login`,
          headers: baseHeaders(),
          body: { role_id: roleId, secret_id: secretId },
        });
        const parsed = parseVaultJson(res, "AppRole login");
        const token = parsed.auth?.client_token;
        if (typeof token !== "string" || !token) {
          throw new Error("Vault AppRole login response did not include client_token.");
        }
        return { token, leaseDurationSeconds: Number(parsed.auth?.lease_duration) || 0 };
      }
      case "kubernetes": {
        const mount = encodeSegmentPath(config.auth.mount ?? "kubernetes");
        const jwtFile = config.auth["jwt-file"] ?? config.auth.jwtFile ?? DEFAULT_K8S_JWT_FILE;
        const jwt = readTokenFile(jwtFile, "Kubernetes JWT");
        const res = await sendVaultRequest(server, config, {
          method: "POST",
          apiPath: `/v1/auth/${mount}/login`,
          headers: baseHeaders(),
          body: { role: config.auth.role, jwt },
        });
        const parsed = parseVaultJson(res, "Kubernetes login");
        const token = parsed.auth?.client_token;
        if (typeof token !== "string" || !token) {
          throw new Error("Vault Kubernetes login response did not include client_token.");
        }
        return { token, leaseDurationSeconds: Number(parsed.auth?.lease_duration) || 0 };
      }
      case "cert": {
        const mount = encodeSegmentPath(config.auth.mount ?? "cert");
        const res = await sendVaultRequest(server, config, {
          method: "POST",
          apiPath: `/v1/auth/${mount}/login`,
          headers: baseHeaders(),
          body: config.auth.role ? { name: config.auth.role } : {},
        });
        const parsed = parseVaultJson(res, "TLS cert login");
        const token = parsed.auth?.client_token;
        if (typeof token !== "string" || !token) {
          throw new Error("Vault TLS cert login response did not include client_token.");
        }
        return { token, leaseDurationSeconds: Number(parsed.auth?.lease_duration) || 0 };
      }
      default:
        throw new Error(`Unsupported Vault auth mode ${JSON.stringify(config.auth.mode)}.`);
    }
  }

  return {
    server,
    /** Reads `{ mount, path, key }` and returns `{ value, leaseDurationSeconds }`. */
    async readSecret({ mount = config.mount, kvVersion = config.kvVersion, path, key }) {
      if (!path || !key) {
        throw new Error("Vault secret read requires both path and key.");
      }
      const { token, leaseDurationSeconds: authLease } = await authenticate();
      const encodedMount = encodeSegmentPath(mount);
      const encodedPath = encodeSegmentPath(path);
      const apiPath = kvVersion === 1 ? `/v1/${encodedMount}/${encodedPath}` : `/v1/${encodedMount}/data/${encodedPath}`;
      const headers = {
        ...baseHeaders(),
        ...(token ? { "X-Vault-Token": token } : {}),
      };
      const res = await sendVaultRequest(server, config, { method: "GET", apiPath, headers });
      const parsed = parseVaultJson(res, `secret read (${mount}/${path})`);
      const dataMap = kvVersion === 1 ? parsed.data : parsed.data?.data;
      if (!dataMap || typeof dataMap !== "object" || !Object.hasOwn(dataMap, key)) {
        throw new Error(`Vault secret at ${mount}/${path} does not contain key ${JSON.stringify(key)}.`);
      }
      const secretValue = dataMap[key];
      if (typeof secretValue !== "string" || secretValue.length === 0) {
        throw new Error(`Vault secret key ${JSON.stringify(key)} at ${mount}/${path} must be a non-empty string (got ${REDACTED}).`);
      }
      const secretLease = Number(parsed.lease_duration) || 0;
      const effectiveLease =
        authLease > 0 && secretLease > 0 ? Math.min(authLease, secretLease) : Math.max(authLease, secretLease);
      return { value: secretValue, leaseDurationSeconds: effectiveLease };
    },
  };
}
