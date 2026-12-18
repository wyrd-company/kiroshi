// Hardened HTTP and WebSocket transports for direct pairing destinations. Every outbound HTTP
// request, renewal, WebSocket upgrade and 401 refusal check runs through the pairing policy with
// redirects disabled and DNS resolved once inside the actual socket lookup.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Socket } from "node:net";

import WebSocket from "ws";

import { DestinationError } from "./pairing-policy.mjs";

export { classifyIpAddress, createPairingPolicy, DestinationError, parsePairingOrigin } from "./pairing-policy.mjs";

const MAX_REFUSAL_BYTES = 16 * 1024;
const DEFINITIVE_REASONS = new Set(["session_expired", "session_revoked"]);

async function serializeBody(body, headers) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    return Buffer.from(body.toString(), "utf8");
  }
  const encoded = new Response(body);
  const contentType = encoded.headers.get("content-type");
  if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
  return Buffer.from(await encoded.arrayBuffer());
}

/**
 * Builds a restricted `fetch`-compatible transport backed by `node:http` and `node:https`.
 * Authorizes every URL before any network activity, pins DNS via the policy's `lookup` callback,
 * disables connection pooling so policy/DNS checks apply to every connection, and refuses redirects.
 */
export function createSafeFetch(policy, { maxResponseBytes = 10 * 1024 * 1024, defaultTimeoutMs = null } = {}) {
  return async function safeFetch(input, init = {}) {
    const rawUrl = typeof input === "string" || input instanceof URL ? input : input.url;
    const authorized = policy.authorizeUrl(rawUrl);
    if (authorized.url.protocol !== "http:" && authorized.url.protocol !== "https:") {
      throw new DestinationError("destination_invalid", "HTTP requests require an http or https URL.");
    }
    let effectiveSignal = init.signal ?? null;
    if (!effectiveSignal && typeof defaultTimeoutMs === "number" && defaultTimeoutMs > 0) {
      effectiveSignal = AbortSignal.timeout(defaultTimeoutMs);
    }
    if (effectiveSignal?.aborted) {
      throw effectiveSignal.reason ?? Object.assign(new Error("The request was aborted."), { name: "AbortError" });
    }
    const method = (init.method ?? (typeof input === "object" && "method" in input ? input.method : undefined) ?? "GET").toUpperCase();
    const headers = new Headers(init.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined));
    const payload = await serializeBody(init.body, headers);
    const outgoingHeaders = Object.fromEntries(headers.entries());
    if (payload !== undefined && outgoingHeaders["content-length"] === undefined) {
      outgoingHeaders["content-length"] = String(payload.byteLength);
    }
    const send = authorized.url.protocol === "https:" ? httpsRequest : httpRequest;
    const lookup = policy.createLookup(authorized);

    return new Promise((resolve, reject) => {
      let settled = false;
      let activeResponse = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        effectiveSignal?.removeEventListener("abort", onAbort);
        fn(value);
      };
      const onAbort = () => {
        const reason = effectiveSignal?.reason ?? Object.assign(new Error("The request was aborted."), { name: "AbortError" });
        activeResponse?.destroy(reason);
        request.destroy(reason);
        finish(reject, reason);
      };
      const request = send(
        authorized.url,
        {
          method,
          headers: outgoingHeaders,
          lookup,
          agent: false,
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
        },
        (response) => {
          activeResponse = response;
          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            response.resume();
            finish(reject, new DestinationError("redirect_not_allowed", `Redirects are not allowed for pairing destinations (HTTP ${status}).`));
            return;
          }
          const chunks = [];
          let total = 0;
          response.on("data", (chunk) => {
            total += chunk.length;
            if (total > maxResponseBytes) {
              response.destroy();
              finish(reject, new Error(`Response exceeded ${maxResponseBytes} bytes.`));
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () => {
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(response.headers)) {
              if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
              else if (value !== undefined) responseHeaders.set(key, value);
            }
            const noBody = status === 204 || status === 205 || status === 304 || method === "HEAD";
            finish(resolve, new Response(noBody ? null : Buffer.concat(chunks), { status, statusText: response.statusMessage ?? "", headers: responseHeaders }));
          });
          response.on("error", (error) => finish(reject, error));
        },
      );
      effectiveSignal?.addEventListener("abort", onAbort, { once: true });
      request.on("error", (error) => finish(reject, error));
      if (payload !== undefined) request.end(payload);
      else request.end();
    });
  };
}

/**
 * Builds a `ws.WebSocket` subclass that enforces the exact same destination policy, pinned lookup,
 * and `followRedirects: false` on every WebSocket upgrade. Authorization failures fail the socket
 * asynchronously so `@wyrd-company/t3code-lib`'s `SocketTransport` observes them cleanly without
 * an unhandled synchronous throw.
 */
export function createSafeWebSocket(policy) {
  return class SafeWebSocket extends WebSocket {
    constructor(address, protocols, options) {
      let opts;
      let proto;
      if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
        opts = { ...protocols };
        proto = undefined;
      } else {
        proto = protocols;
        opts = { ...(options ?? {}) };
      }
      let authorized = null;
      let refusal = null;
      try {
        authorized = policy.authorizeUrl(address);
      } catch (error) {
        refusal = error;
      }
      const safeOpts = {
        ...opts,
        followRedirects: false,
        // Leave `agent` unset so Node's http.request honors `createConnection` (ws's own
        // netConnect/tlsConnect with our `lookup`, or our immediate refusal socket).
        agent: undefined,
        ...(refusal
          ? {
              createConnection() {
                const socket = new Socket();
                process.nextTick(() => socket.destroy(refusal));
                return socket;
              },
            }
          : { createConnection: undefined, lookup: policy.createLookup(authorized) }),
      };
      if (proto === undefined) super(address, safeOpts);
      else super(address, proto, safeOpts);
    }
  };
}

/**
 * Extracts only the safe enumerated 401 session-rejection fields (`code` and
 * `credentialFailureReason`) from a bounded response body, keeping no raw body.
 */
export async function readSafe401Classification(response) {
  if (response.status !== 401) return null;
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_REFUSAL_BYTES) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  if (parsed.code !== "auth_invalid" || !DEFINITIVE_REASONS.has(parsed.credentialFailureReason)) return null;
  return { code: "auth_invalid", credentialFailureReason: parsed.credentialFailureReason };
}
