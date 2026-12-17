// The service's signing identity: one ML-DSA-44 key kept in the service's persistent state.
//
// Desktop saves the public key with the frontend source the user approved, and refuses a source
// that later answers with another key. Every process of one installation therefore signs with the
// same key, and only the per-process instance id changes across restarts. The private key is never
// served, logged or written outside the state directory.
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fingerprint, KEY_TYPE } from "./protocol.mjs";

export const KEY_FILE = join("identity", "signing-key.pem");

/** Loads the state's signing key, creating it on first start. */
export function loadIdentity(state, { create = true } = {}) {
  const file = join(state, KEY_FILE);
  if (!existsSync(file)) {
    if (!create) throw new Error(`No signing key at ${file}. Start the service once to create it.`);
    mkdirSync(join(state, "identity"), { recursive: true, mode: 0o700 });
    const { privateKey } = generateKeyPairSync(KEY_TYPE);
    // wx: never replace a key another process wrote first.
    writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { flag: "wx", mode: 0o600 });
  }
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) {
    throw new Error(`${file} is readable by other accounts (mode ${mode.toString(8)}). Run chmod 600 on it.`);
  }
  const key = createPrivateKey(readFileSync(file));
  if (key.asymmetricKeyType !== KEY_TYPE) throw new Error(`${file} holds a ${key.asymmetricKeyType} key, not ${KEY_TYPE}.`);
  const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64url");
  return { key, publicKey, fingerprint: fingerprint(publicKey), file };
}

/** Restricts a state directory to the service account. */
export function restrictDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}
