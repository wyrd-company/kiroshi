// A client that checks the service as unmodified T3 Code Desktop v0.1.16 does. Each check follows
// the pinned source line by line, so a response this client accepts is one Desktop accepts:
// - openWatch: openDevFrontend and verifyServer,
//   https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/desktop/src/electron/FrontendServer.ts#L90-L151
// - fetchAsset: proxySigned,
//   https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/desktop/src/electron/FrontendServer.ts#L157-L210
// Desktop sends `credentials: "omit"`, `redirect: "error"` and `cache: "no-store"`, a fresh
// challenge per request, and the page's accept header.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

import { CHALLENGE_HEADER, fingerprint, frontendProof, KEY_HEADER, KEY_TYPE, MAX_BYTES, PROOF_HEADER, WATCH_PATH } from "../../src/protocol.mjs";

/**
 * One GET without following redirects. Resolves to status, headers and the body as a stream or
 * bytes. `address` connects to that IP instead of resolving the origin's host name; `localAddress`
 * connects from that address, as another computer would.
 */
export function get(origin, path, headers, { ca, stream = false, address, localAddress } = {}) {
  const url = new URL(path, origin);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const lookup = address ? (_host, options, done) => (options?.all ? done(null, [{ address, family: 4 }]) : done(null, address, 4)) : undefined;
  return new Promise((resolve, reject) => {
    const outgoing = send(url, { method: "GET", headers, ca, lookup, localAddress, agent: false }, (response) => {
      if (stream) {
        resolve({ status: response.statusCode, headers: response.headers, response });
        return;
      }
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

/**
 * Opens the watch as Desktop does at start, on reconnect and in the picker. Resolves to null when
 * Desktop would refuse the source, or to the identity it would adopt, the selection it would save
 * and the open stream.
 */
export async function openWatch(origin, { publicKey, ca, address, localAddress } = {}) {
  const challenge = randomBytes(16).toString("hex");
  const answer = await get(origin, WATCH_PATH, { [CHALLENGE_HEADER]: challenge }, { ca, address, localAddress, stream: true }).catch(() => null);
  if (!answer) return null;
  const refuse = () => {
    answer.response.destroy();
    return null;
  };
  const instance = answer.headers[CHALLENGE_HEADER];
  const key = answer.headers[KEY_HEADER];
  const signature = answer.headers[PROOF_HEADER];
  if (answer.status < 200 || answer.status > 299 || !instance || !key || !signature || !/^[\w-]{1,4096}$/u.test(key)) return refuse();
  let publicKeyObject;
  try {
    publicKeyObject = createPublicKey({ key: Buffer.from(key, "base64url"), format: "der", type: "spki" });
  } catch {
    return refuse();
  }
  if (publicKeyObject.asymmetricKeyType !== KEY_TYPE || !verify(null, frontendProof(challenge, instance), publicKeyObject, Buffer.from(signature, "base64url"))) return refuse();
  if (publicKey !== undefined && publicKey !== key) return refuse();
  return {
    identity: { instance, key: publicKeyObject },
    selection: { server: new URL(origin).origin, publicKey: key },
    fingerprint: fingerprint(key),
    stream: answer.response,
    contentType: answer.headers["content-type"],
    close: () => answer.response.destroy(),
  };
}

/**
 * Fetches an asset through Desktop's signed proxy rules. Resolves to the response Desktop would
 * give the window: the verified status and bytes, or 503 or 502 without a body.
 */
export async function fetchAsset(origin, path, identity, { accept = "*/*", ca, address, tamper } = {}) {
  const challenge = randomBytes(16).toString("hex");
  const answer = await get(origin, path, { [CHALLENGE_HEADER]: challenge, accept }, { ca, address });
  const type = answer.headers["content-type"] ?? "";
  const signature = answer.headers[PROOF_HEADER];
  // redirect: "error" makes the fetch fail, which Desktop answers with 502.
  if (answer.status >= 300 && answer.status < 400) return { status: 502, reason: "redirect" };
  if (answer.headers[CHALLENGE_HEADER] !== identity.instance || !signature) return { status: 503, reason: "instance or proof missing" };
  if (answer.body.length > MAX_BYTES) return { status: 502, reason: "too large" };
  const body = tamper ? tamper(answer.body) : answer.body;
  const target = new URL(path, origin);
  const digest = createHash("sha256").update(body).digest("hex");
  const proof = frontendProof(challenge, identity.instance, target.pathname + target.search, answer.status, type, digest);
  if (!verify(null, proof, identity.key, Buffer.from(signature, "base64url"))) return { status: 503, reason: "proof" };
  return { status: answer.status, type, body };
}
