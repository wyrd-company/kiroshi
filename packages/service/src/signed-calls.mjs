// The calls to outside services that the Controller signs, so that a service can check who began one
// without a secret that both know. The service contract's `SignedCall` and `SigningKey` define them.
import { sign } from "node:crypto";

import { KEY_TYPE } from "./protocol.mjs";

/**
 * What stands before the body in the signed bytes. The key also signs Desktop's assets, over a
 * challenge that whoever asks for one chooses, and no such proof begins like this.
 */
const PURPOSE = "kiroshi-connection-call-v1\n";

/** The body and the headers of a signed call. The body has to reach the service byte for byte. */
export function signedRequest(identity, call) {
  const body = JSON.stringify(call);
  const signature = sign(null, Buffer.from(PURPOSE + body), identity.key).toString("base64url");
  return { body, headers: { "kiroshi-signing-key": identity.fingerprint, "kiroshi-signature": signature } };
}

/** The public half of the key, as services read it. */
export const signingKey = ({ fingerprint, publicKey }) => ({ algorithm: KEY_TYPE, fingerprint, publicKey });
