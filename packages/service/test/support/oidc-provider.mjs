// A synthetic OpenID Connect provider for the service tests, on loopback. It implements the parts
// of the authorization code flow with PKCE that Kiroshi sign-in uses: discovery, the authorization
// endpoint (which signs in whichever synthetic user the test chose, in place of a login form), a
// token endpoint that accepts each code once and only with the verifier of its S256 challenge, and
// an ES256 key set. The live check runs against an independent provider instead.
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const base64url = (value) => Buffer.from(value).toString("base64url");

export async function startProvider({ clients }) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "synthetic", alg: "ES256", use: "sig" };
  const codes = new Map();
  const state = { user: { sub: "alice-subject", name: "Alice Example", email: "alice@example.invalid" }, deny: false, outage: null, tamper: null, tokenRequests: [], authorizations: [] };
  let issuer;

  const sign = (claims) => {
    const header = base64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid: "synthetic" }));
    const payload = base64url(JSON.stringify(claims));
    const signature = createSign("SHA256").update(`${header}.${payload}`).sign({ key: privateKey, dsaEncoding: "ieee-p1363" });
    return `${header}.${payload}.${base64url(signature)}`;
  };

  const server = createServer((request, response) => {
    // While the provider is away, it drops the connection ("down") or never answers ("silent").
    if (state.outage === "down") return request.socket.destroy();
    if (state.outage === "silent") return undefined;
    const url = new URL(request.url, issuer);
    const json = (status, body) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
      });
    }
    if (url.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (url.pathname === "/authorize") {
      const query = Object.fromEntries(url.searchParams);
      state.authorizations.push(query);
      const client = clients[query.client_id];
      if (!client || !client.redirectUris.includes(query.redirect_uri)) return json(400, { error: "invalid_request", error_description: "unregistered client or redirect" });
      const back = new URL(query.redirect_uri);
      back.searchParams.set("state", query.state ?? "");
      if (state.deny) back.searchParams.set("error", "access_denied");
      else if (query.code_challenge_method !== "S256" || !query.code_challenge) back.searchParams.set("error", "invalid_request");
      else {
        const code = randomBytes(16).toString("base64url");
        codes.set(code, { clientId: query.client_id, redirectUri: query.redirect_uri, challenge: query.code_challenge, nonce: query.nonce, user: state.user, used: false });
        back.searchParams.set("code", code);
      }
      return response.writeHead(302, { Location: back.href }).end();
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
        const basic = /^Basic (.+)$/u.exec(request.headers.authorization ?? "");
        const [basicId, basicSecret] = basic ? Buffer.from(basic[1], "base64").toString().split(":").map(decodeURIComponent) : [];
        const clientId = basicId ?? form.client_id;
        state.tokenRequests.push({ ...form, clientId, authenticated: Boolean(basic) });
        const client = clients[clientId];
        if (!client || (client.secret && client.secret !== basicSecret)) return json(401, { error: "invalid_client" });
        const entry = codes.get(form.code);
        if (!entry || entry.used || entry.clientId !== clientId || entry.redirectUri !== form.redirect_uri) return json(400, { error: "invalid_grant" });
        entry.used = true;
        const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
        if (challenge !== entry.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE verification failed" });
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: issuer, sub: entry.user.sub, aud: clientId, iat: now, exp: now + 300, nonce: entry.nonce, name: entry.user.name, email: entry.user.email, ...state.tamper };
        return json(200, { access_token: randomBytes(16).toString("base64url"), token_type: "Bearer", expires_in: 300, id_token: sign(claims) });
      });
      return undefined;
    }
    return json(404, { error: "not_found" });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  issuer = `http://127.0.0.1:${server.address().port}`;
  return {
    issuer,
    state,
    clients,
    /** Follows the authorization URL as a browser would, returning the callback URL it lands on. */
    async authorize(authorizationUrl) {
      const response = await fetch(authorizationUrl, { redirect: "manual" });
      return response.headers.get("location");
    },
    close: () => new Promise((done) => server.close(() => done())),
  };
}
