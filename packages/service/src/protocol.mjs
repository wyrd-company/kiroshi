// The signed frontend protocol that unmodified T3 Code Desktop verifies, `t3code-frontend-v1`.
//
// These values and the proof layout are the ones the upstream devProxy module defines and both
// the stock Vite plugin and Desktop's FrontendServer use, in every release Kiroshi supports:
// https://github.com/pingdotgg/t3code/blob/v0.1.16/packages/shared/src/devProxy.ts
// The release routine's capability check, scripts/release-input.mjs, stops a release whose
// devProxy module no longer contains SIGNING_PROTOCOL_SOURCE, so a changed proof never reaches
// a Desktop this service signs for.
import { createHash } from "node:crypto";

export const PROTOCOL = "t3code-frontend-v1";
export const CHALLENGE_HEADER = "x-t3code-desktop-frontend";
export const KEY_HEADER = "x-t3code-frontend-key";
export const PROOF_HEADER = "x-t3code-frontend-proof";
export const WATCH_PATH = "/@t3code/desktop-frontend";
export const HEARTBEAT_MS = 15_000;
export const MAX_BYTES = 64 * 1024 * 1024;
export const KEY_TYPE = "ml-dsa-44";
// Desktop's signed proxy never forwards these paths to a frontend source, and the stock plugin
// answers them with an unsigned 404.
export const EXCLUDED_PREFIXES = ["/api", "/oauth", "/.well-known", "/ws", "/mcp"];
export const CHALLENGE = /^[a-f0-9]{32}$/u;

/**
 * The upstream source lines this module reproduces. Each must occur exactly as written in the
 * release's packages/shared/src/devProxy.ts; scripts/release-input.mjs checks them for every
 * release input before anything is built.
 */
export const SIGNING_PROTOCOL_SOURCE = [
  'export const DEV_PROXIED_PATH_PREFIXES = ["/api", "/oauth", "/.well-known", "/ws", "/mcp"] as const;',
  'export const DESKTOP_FRONTEND_HEADER = "x-t3code-desktop-frontend";',
  'export const DESKTOP_FRONTEND_KEY = "x-t3code-frontend-key";',
  'export const DESKTOP_FRONTEND_PROOF = "x-t3code-frontend-proof";',
  'export const DESKTOP_FRONTEND_WATCH_PATH = "/@t3code/desktop-frontend";',
  "export const DESKTOP_FRONTEND_HEARTBEAT_MS = 15_000;",
  "export const DESKTOP_FRONTEND_MAX_BYTES = 64 * 1024 * 1024;",
  'export const DESKTOP_FRONTEND_KEY_TYPE = "ml-dsa-44";',
  'return publicKeyDigest.slice(0, 24).replace(/.{4}(?=.)/g, "$& ");',
  'JSON.stringify(["t3code-frontend-v1", challenge, instance, url, status, type, digest]),',
];

export const isExcludedPath = (pathname) => EXCLUDED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

/** The bytes Desktop verifies: the watch proof omits everything after the instance. */
export function frontendProof(challenge, instance, url, status, type, digest) {
  return new TextEncoder().encode(JSON.stringify([PROTOCOL, challenge, instance, url, status, type, digest]));
}

/** The fingerprint Desktop shows for a public key, given as the base64url SPKI string it receives. */
export function fingerprint(publicKey) {
  return createHash("sha256").update(publicKey).digest("hex").slice(0, 24).replace(/.{4}(?=.)/gu, "$& ");
}
