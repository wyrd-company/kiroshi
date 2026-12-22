// Minimal OCI Distribution v2 client supporting both unauthenticated loopback registries
// and authenticated registries such as ghcr.io via WWW-Authenticate: Bearer token exchange.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function sha256Digest(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Splits an OCI reference such as `ghcr.io/owner/repo` into `{ baseUrl, host, repository }`. */
export function parseOciRepository(ref) {
  const cleaned = ref.replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
  const slash = cleaned.indexOf("/");
  if (slash <= 0 || slash === cleaned.length - 1) {
    throw new Error(`Invalid OCI repository reference: ${ref}`);
  }
  const host = cleaned.slice(0, slash);
  const repository = cleaned.slice(slash + 1);
  const scheme = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(host) ? "http" : "https";
  return { baseUrl: `${scheme}://${host}`, host, repository };
}

/** Splits `ghcr.io/owner/repo@sha256:...` or `ghcr.io/owner/repo:tag` into repository + reference. */
export function parseOciReference(fullRef) {
  const at = fullRef.indexOf("@");
  if (at > 0) {
    const { baseUrl, host, repository } = parseOciRepository(fullRef.slice(0, at));
    return { baseUrl, host, repository, reference: fullRef.slice(at + 1) };
  }
  const lastSlash = fullRef.lastIndexOf("/");
  const lastColon = fullRef.lastIndexOf(":");
  if (lastColon > lastSlash) {
    const { baseUrl, host, repository } = parseOciRepository(fullRef.slice(0, lastColon));
    return { baseUrl, host, repository, reference: fullRef.slice(lastColon + 1) };
  }
  throw new Error(`OCI reference must include a @digest or :tag: ${fullRef}`);
}

/** Parses `Bearer realm="...",service="...",scope="..."` headers. */
export function parseBearerChallenge(header) {
  if (!header || !/^Bearer\s+/iu.test(header)) return null;
  const params = {};
  for (const match of header.slice(header.indexOf(" ") + 1).matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/gu)) {
    params[match[1].toLowerCase()] = match[2];
  }
  return params.realm ? params : null;
}

/** Resolves Basic credentials for an OCI host from explicit options, env vars, or Docker config. */
export function resolveOciCredentials(host, { username = null, password = null } = {}) {
  const explicitUser = username ?? process.env.OCI_USERNAME ?? process.env.GITHUB_ACTOR ?? null;
  const explicitPass = password ?? process.env.OCI_TOKEN ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? null;
  if (explicitPass) {
    return { username: explicitUser || "oauth2", password: explicitPass };
  }
  const dockerConfigDir = process.env.DOCKER_CONFIG || join(homedir(), ".docker");
  const configFile = join(dockerConfigDir, "config.json");
  if (existsSync(configFile)) {
    try {
      const cfg = JSON.parse(readFileSync(configFile, "utf8"));
      const entry = cfg?.auths?.[host] ?? cfg?.auths?.[`https://${host}`];
      if (entry?.auth) {
        const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon > 0) {
          return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
        }
      }
    } catch {
      // Ignore unreadable Docker config and proceed anonymously.
    }
  }
  return null;
}

/** Creates an OCI Distribution v2 client bound to one registry base URL with per-scope token caching. */
export function createOciClient({ baseUrl, host, username = null, password = null }) {
  const tokenCache = new Map();
  const credentials = resolveOciCredentials(host, { username, password });

  async function exchangeBearerToken(challenge) {
    const cacheKey = `${challenge.realm}|${challenge.service ?? ""}|${challenge.scope ?? ""}`;
    if (tokenCache.has(cacheKey)) return tokenCache.get(cacheKey);
    const url = new URL(challenge.realm);
    if (challenge.service) url.searchParams.set("service", challenge.service);
    if (challenge.scope) url.searchParams.set("scope", challenge.scope);
    const headers = { accept: "application/json" };
    if (credentials) {
      const basic = Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64");
      headers.authorization = `Basic ${basic}`;
    }
    const res = await fetch(url, { method: "GET", headers });
    if (!res.ok) {
      throw new Error(`OCI token exchange failed at ${url.origin}${url.pathname}: HTTP ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    const token = data.token || data.access_token;
    if (!token) throw new Error(`OCI token exchange response at ${url.origin}${url.pathname} contained no token.`);
    tokenCache.set(cacheKey, token);
    return token;
  }

  async function ociFetch(url, options = {}) {
    const firstHeaders = new Headers(options.headers ?? {});
    const res = await fetch(url, { ...options, headers: firstHeaders });
    if (res.status !== 401) return res;
    const challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
    if (!challenge) return res;
    const token = await exchangeBearerToken(challenge);
    const retryHeaders = new Headers(options.headers ?? {});
    retryHeaders.set("authorization", `Bearer ${token}`);
    return fetch(url, { ...options, headers: retryHeaders });
  }

  async function pushBlob(repository, bytes) {
    const digest = sha256Digest(bytes);
    const head = await ociFetch(`${baseUrl}/v2/${repository}/blobs/${digest}`, { method: "HEAD" });
    if (head.status === 200) return { digest, size: bytes.length };

    const init = await ociFetch(`${baseUrl}/v2/${repository}/blobs/uploads/`, { method: "POST" });
    if (init.status !== 202) {
      throw new Error(`OCI blob upload init failed for ${repository}: HTTP ${init.status} ${await init.text()}`);
    }
    const location = init.headers.get("location");
    if (!location) throw new Error(`OCI blob upload init for ${repository} returned no Location header.`);
    const uploadUrl = new URL(location, baseUrl);
    uploadUrl.searchParams.set("digest", digest);

    const put = await ociFetch(uploadUrl, {
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
      },
      body: bytes,
    });
    if (put.status !== 201) {
      throw new Error(`OCI blob upload PUT failed for ${repository}: HTTP ${put.status} ${await put.text()}`);
    }
    return { digest, size: bytes.length };
  }

  async function pushManifest(repository, reference, manifestObj) {
    const body = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
    const res = await ociFetch(`${baseUrl}/v2/${repository}/manifests/${reference}`, {
      method: "PUT",
      headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
      body,
    });
    if (res.status !== 201) {
      throw new Error(`OCI manifest PUT failed for ${repository}:${reference}: HTTP ${res.status} ${await res.text()}`);
    }
    return res.headers.get("docker-content-digest") ?? sha256Digest(body);
  }

  async function pullManifest(repository, reference) {
    const res = await ociFetch(`${baseUrl}/v2/${repository}/manifests/${reference}`, {
      method: "GET",
      headers: {
        accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
      },
    });
    if (!res.ok) {
      throw new Error(`OCI manifest GET failed for ${repository}@${reference}: HTTP ${res.status} ${await res.text()}`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    return {
      digest: res.headers.get("docker-content-digest") ?? sha256Digest(bytes),
      manifest: JSON.parse(bytes.toString("utf8")),
    };
  }

  async function pullBlob(repository, digest) {
    const res = await ociFetch(`${baseUrl}/v2/${repository}/blobs/${digest}`, { method: "GET" });
    if (!res.ok) {
      throw new Error(`OCI blob GET failed for ${repository}@${digest}: HTTP ${res.status} ${await res.text()}`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const actual = sha256Digest(bytes);
    if (actual !== digest) {
      throw new Error(`OCI blob digest mismatch for ${repository}: expected ${digest}, got ${actual}`);
    }
    return bytes;
  }

  return { pushBlob, pushManifest, pullManifest, pullBlob };
}
