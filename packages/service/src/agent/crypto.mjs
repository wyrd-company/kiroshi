// Cryptographic identity and protocol framing helpers shared by the Kiroshi Controller and
// Kiroshi Agents. Keys are Ed25519; raw public keys and signatures use unpadded base64url,
// fingerprints are `SHA256:<base64url(sha256(rawPublicKey))>`, and mutual challenge-response
// signatures sign the UTF-8 bytes of `kiroshi-agent-protocol/1\n<role>\n<challenge>`.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { BACKEND_CONTRACT_VERSION } from "@wyrd-company/kiroshi-service-contract";

import { checkPrivate } from "../extensions/store.mjs";
import { serviceVersion } from "../version.mjs";

export const AGENT_KEY_TYPE = "ed25519";
export const AGENT_SIGNATURE_PREFIX = "kiroshi-agent-protocol/1";
export const KIROSHI_HOST_API_VERSION = "1.0.0";
export const KIROSHI_SERVICE_VERSION = serviceVersion();
export const KIROSHI_BACKEND_CONTRACTS = [BACKEND_CONTRACT_VERSION];

/** Exports the raw 32-byte Ed25519 public key as unpadded base64url. */
export function rawPublicKeyBase64Url(privateOrPublicKey) {
  const pub = privateOrPublicKey.type === "private" ? createPublicKey(privateOrPublicKey) : privateOrPublicKey;
  if (pub.asymmetricKeyType !== AGENT_KEY_TYPE) {
    throw new Error(`Expected an ${AGENT_KEY_TYPE} key, got ${pub.asymmetricKeyType}.`);
  }
  const jwk = pub.export({ format: "jwk" });
  if (typeof jwk.x !== "string" || Buffer.from(jwk.x, "base64url").length !== 32) {
    throw new Error("Could not export raw 32-byte Ed25519 public key.");
  }
  return jwk.x;
}

/** Imports an unpadded base64url raw 32-byte Ed25519 public key, or returns null if invalid. */
export function importRawPublicKey(base64Url) {
  if (typeof base64Url !== "string" || !/^[A-Za-z0-9_-]+$/u.test(base64Url)) return null;
  const raw = Buffer.from(base64Url, "base64url");
  if (raw.length !== 32 || raw.toString("base64url") !== base64Url) return null;
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: base64Url }, format: "jwk" });
  } catch {
    return null;
  }
}

/** Computes the contract fingerprint `SHA256:<base64url(sha256(rawPublicKey))>`. */
export function agentKeyFingerprint(rawPublicKeyB64Url) {
  const raw = Buffer.from(rawPublicKeyB64Url, "base64url");
  if (raw.length !== 32) throw new Error("Ed25519 public key must be 32 raw bytes.");
  return `SHA256:${createHash("sha256").update(raw).digest("base64url")}`;
}

/** Generates a random 32-byte unpadded base64url challenge. */
export function generateChallenge() {
  return randomBytes(32).toString("base64url");
}

/** Builds the exact UTF-8 bytes signed by either side in the Agent protocol. */
export function signaturePayload(role, challenge) {
  if (role !== "agent" && role !== "controller") throw new Error(`Invalid signing role: ${role}`);
  return Buffer.from(`${AGENT_SIGNATURE_PREFIX}\n${role}\n${challenge}`, "utf8");
}

/** Signs a peer challenge with an Ed25519 private key, returning unpadded base64url. */
export function signChallenge(privateKey, role, challenge) {
  return sign(null, signaturePayload(role, challenge), privateKey).toString("base64url");
}

/** Verifies a peer's Ed25519 signature over a challenge. */
export function verifyChallenge(rawPublicKeyB64Url, role, challenge, signatureB64Url) {
  if (typeof signatureB64Url !== "string" || !/^[A-Za-z0-9_-]+$/u.test(signatureB64Url)) return false;
  const pub = importRawPublicKey(rawPublicKeyB64Url);
  if (!pub) return false;
  const sig = Buffer.from(signatureB64Url, "base64url");
  if (sig.length !== 64 || sig.toString("base64url") !== signatureB64Url) return false;
  try {
    return verify(null, signaturePayload(role, challenge), pub, sig);
  } catch {
    return false;
  }
}

/**
 * Loads an Ed25519 private key from `file`, creating it atomically (`wx`, mode 0600) on first use
 * when `create` is true. Refuses any key readable by other accounts.
 */
export function loadEd25519Identity(file, { create = true } = {}) {
  if (!existsSync(file)) {
    if (!create) throw new Error(`No Ed25519 identity key at ${file}.`);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const { privateKey } = generateKeyPairSync(AGENT_KEY_TYPE);
    writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { flag: "wx", mode: 0o600 });
  }
  checkPrivate(file);
  const key = createPrivateKey(readFileSync(file));
  if (key.asymmetricKeyType !== AGENT_KEY_TYPE) {
    throw new Error(`${file} holds a ${key.asymmetricKeyType} key, not ${AGENT_KEY_TYPE}.`);
  }
  const publicKey = rawPublicKeyBase64Url(key);
  return { key, publicKey, fingerprint: agentKeyFingerprint(publicKey), file };
}

/** Describes this Node.js process as a contract `Runtime` object. */
export function localRuntime() {
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    kiroshi: KIROSHI_SERVICE_VERSION,
    hostApi: KIROSHI_HOST_API_VERSION,
    backendContracts: [...KIROSHI_BACKEND_CONTRACTS],
  };
}
