// The extension API's HTTP side: sign-in, sign-out, people, pairings and the recorded sessions of ended
// pairings, below the API endpoint the signed configuration asset names, and the browser's return
// from the identity provider at /oauth/callback. Desktop never forwards /api or /oauth as
// frontend assets, so none of this meets the signed asset path.
//
// Every API request must name the origin's host and come from Desktop's app origin, the service's
// own origin or no browser page at all. The app origin gets CORS headers, because the extension
// runtime calls the API from `t3code://app`. Each route that acts for a user checks the Kiroshi
// session in `Authorization: Bearer`; stock T3 Code credentials are never read here.
import { readFileSync } from "node:fs";

import { acceptsVersion, API_VERSION, API_VERSION_HEADER, authorizeRead, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { DESKTOP_APP_ORIGIN } from "../origin.mjs";
import { apiErrorHttpStatus } from "../plugins/dispatcher.mjs";
import { HostOperationConfigError, PackageSourceError, PluginLifecycleError } from "../plugins/index.mjs";
import { signingKey } from "../signed-calls.mjs";
import { createAgentRoutes } from "./agent-routes.mjs";
import { AgentApiError } from "./agents.mjs";
import { ConfigurationRequestError } from "./configuration.mjs";
import { JobError } from "./jobs.mjs";
import { PairingError } from "./pairings.mjs";
import { createPluginRoutes } from "./plugin-routes.mjs";
import { CALLBACK_PATH } from "./config.mjs";
import { LOGO } from "./controller-ui.mjs";
import { SignInError } from "./signin.mjs";
import { StoredSecretError } from "./stored-secrets.mjs";

export const API_PREFIX = "/api/";
const MAX_BODY = 64 * 1024;
const VERSION_HEADER = API_VERSION_HEADER.toLowerCase();
/** Beside the callback, because the callback can have another origin than the page at /controller. */
const CALLBACK_SCRIPT_PATH = `${CALLBACK_PATH}.js`;
const CALLBACK_SCRIPT = readFileSync(new URL("ui/callback.js", import.meta.url));

const escapeHtml = (text) => text.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);

class RequestError extends Error {
  constructor(status, error) {
    super(error.message);
    this.status = status;
    this.error = error;
  }
}

const unauthenticated = (reason) => new RequestError(401, { code: "unauthenticated", message: { missing: "Sign in to Kiroshi first.", invalid: "This Kiroshi session is not valid. Sign in again.", expired: "This Kiroshi session expired. Sign in again.", revoked: "This Kiroshi session was signed out. Sign in again.", origin: "Requests from this page are not accepted." }[reason], reason });
const malformed = (message) => new RequestError(400, { code: "invalid_input", message, reason: "malformed_request" });

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(malformed("The request body is too large."));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

async function readJson(request) {
  const text = await readBody(request);
  try {
    return text === "" ? undefined : JSON.parse(text);
  } catch {
    throw malformed("The request body is not JSON.");
  }
}

/** The stock-shaped projection of a recorded session, as the contract's RecordedSession defines it. */
const recordedSession = ({ userId, environmentId, sessionId, state, tokenExpiry }) => ({ userId, environmentId, sessionId, state, ...(tokenExpiry ? { tokenExpiry } : {}) });

/**
 * Whether a request's Origin header may call the API or event WebSocket: no Origin header (as
 * Desktop's window sends), Desktop's app origin (`t3code://app`), or the service's own origin.
 * Explicitly rejects `null`, empty, untrusted, or duplicate Origin headers.
 */
export function allowedCaller(requestOrHeaders, origin) {
  const headers = requestOrHeaders?.headers ?? requestOrHeaders ?? {};
  const raw = requestOrHeaders?.rawHeaders;
  if (Array.isArray(raw)) {
    let originHeaders = 0;
    for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === "origin") originHeaders += 1;
    if (originHeaders > 1) return false;
  }
  if (headers.origin === undefined) return true;
  if (typeof headers.origin !== "string" || headers.origin === "" || headers.origin === "null") return false;
  return headers.origin === DESKTOP_APP_ORIGIN || headers.origin === origin.origin;
}

/**
 * - `origin` is the service's external origin, `identity` its signing identity and `callbackHost` the host of the configured redirect URI.
 * - `accounts`, `signIn` and `pairings` are the extension components.
 */
export function createApi({ origin, identity, callbackHost, accounts, signIn, pairings, agents = null, configuration = null, plugins = null, sources = null, updates = null, checks = null, setup = null, adding = null, dispatcher = null, connections = null, jobs = null, frontendActivation = null, log = () => {} }) {
  const verifyBearer = (request) => {
    const header = request.headers.authorization ?? "";
    const match = /^Bearer (\S+)$/u.exec(header);
    const verified = accounts.verify(match ? match[1] : "");
    if (!verified.ok) throw unauthenticated(verified.reason);
    return verified;
  };

  const authenticate = verifyBearer;

  /** Refuses a request that declares no API version this service speaks, or one from before `since`, which defined the request. */
  const requireVersion = (request, since) => {
    const declared = request.headers[VERSION_HEADER];
    if (typeof declared !== "string" || !acceptsVersion(API_VERSION, declared) || !acceptsVersion(declared, since)) {
      throw new RequestError(400, { code: "unsupported_version", message: `This service speaks Kiroshi API ${API_VERSION}.`, reason: "api", supported: [API_VERSION] });
    }
  };

  /** The version whose rules hold for what a caller sends and gets, once `requireVersion` accepted it. */
  const versionOf = (request) => request.headers[VERSION_HEADER];

  const contractCaller = (request, since = "1.0") => {
    requireVersion(request, since);
    return verifyBearer(request);
  };

  /** A window that was open while the Controller was updated signs in as it did before, without a version. It shows this message. */
  const requireSignInVersion = (request) => {
    if (request.headers[VERSION_HEADER] === undefined) throw new RequestError(400, { code: "unsupported_version", message: "Kiroshi was updated. Reload this window, then sign in again.", reason: "api", supported: [API_VERSION] });
    requireVersion(request, "1.2");
  };

  /** The environment ID in a path. What T3 Code calls a server can hold any character. */
  const environmentIn = (encoded) => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      throw malformed("The environment ID in the path is not encoded as part of an address.");
    }
  };

  /** The environment ID that a request carries in its body. */
  const namedServer = async (request) => {
    const body = await readJson(request);
    if (typeof body?.environmentId !== "string") throw malformed("Send { environmentId }.");
    return body.environmentId;
  };

  const routes = [
    // Identify callers strictly by direct peer socket address; never trust forwarded headers.
    ["POST", /^auth\/sign-in$/u, async (request) => {
      requireSignInVersion(request);
      const body = await readJson(request);
      if (!isApiValue("SignInStart", body)) throw malformed("Send a SignInStart: { client }.");
      return [201, await signIn.start(request.socket?.remoteAddress, body.client)];
    }],
    ["POST", /^auth\/sign-in\/([A-Za-z0-9-]{1,64})$/u, async (request, [attemptId]) => {
      requireSignInVersion(request);
      const body = await readJson(request);
      if (!isApiValue("SignInFinish", body)) throw malformed("Send a SignInFinish: { secret } with a returnValue, a typedCode or neither.");
      return [200, signIn.finish(attemptId, body)];
    }],
    ["GET", /^auth\/session$/u, (request) => {
      const { user, expiresAt } = authenticate(request);
      return [200, { user, expiresAt }];
    }],
    ["POST", /^auth\/sign-out$/u, (request) => {
      const { key, user } = authenticate(request);
      accounts.signOut(key);
      log("signed-out", { user: user.userId });
      return [200, { signedOut: true }];
    }],
    ["GET", /^people$/u, (request) => {
      const { kind, user } = contractCaller(request, "1.2");
      const decision = authorizeRead({ owners: user.owner ? [user.userId] : [] }, { authentication: "ok", kind, userId: user.userId }, "people");
      if (decision.outcome === "error") throw new RequestError(apiErrorHttpStatus(decision.error), decision.error);
      return [200, { people: accounts.people() }];
    }],
    ["POST", /^people\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/sign-out$/u, async (request, [userId]) => {
      // Checked after the body arrives, so an owner whose session ends meanwhile signs nobody out.
      await readJson(request);
      const { kind, user } = contractCaller(request, "1.2");
      const outcome = accounts.signOutPerson({ kind, userId: user.userId }, userId);
      if (outcome.outcome === "error") throw new RequestError(apiErrorHttpStatus(outcome.error), outcome.error);
      agents?.recordPersonSignOut(user, accounts.user(userId));
      log("person-signed-out", { user: userId, by: user.userId, ended: outcome.result.ended });
      return [200, outcome.result];
    }],
    ["GET", /^pairings$/u, (request) => [200, { pairings: pairings.list(authenticate(request).user) }]],
    ["POST", /^pairings$/u, async (request) => {
      const { user } = authenticate(request);
      const body = await readJson(request);
      if (typeof body !== "object" || body === null) throw malformed("Send { link, environmentId }.");
      return [201, await pairings.pair(user, body)];
    }],
    ["GET", /^pairings\/([^/]+)$/u, async (request, [encoded]) => [200, await pairings.status(authenticate(request).user, environmentIn(encoded))]],
    ["DELETE", /^pairings\/([^/]+)$/u, async (request, [encoded]) => [200, { session: recordedSession(await pairings.unpair(authenticate(request).user, environmentIn(encoded))) }]],
    // An address cannot hold every ID: it drops `.` and `..`, also encoded, and has an end.
    ["POST", /^pairings\/status$/u, async (request) => [200, await pairings.status(authenticate(request).user, await namedServer(request))]],
    ["POST", /^pairings\/end$/u, async (request) => [200, { session: recordedSession(await pairings.unpair(authenticate(request).user, await namedServer(request))) }]],
    ...(configuration
      ? [
          ["GET", /^configuration$/u, (request) => {
            const { user, baseRevision } = authenticate(request);
            return [200, configuration.get(user, baseRevision)];
          }],
          ["GET", /^controller\/team-settings\/(\d+)$/u, (request, [revision]) => [200, configuration.publication(authenticate(request).user, Number(revision))]],
          ["POST", /^configuration\/base$/u, async (request) => {
            const { user } = authenticate(request);
            const body = await readJson(request);
            return [201, configuration.publishBase(user, body)];
          }],
          ["PUT", /^configuration\/personal$/u, async (request) => {
            const { user } = authenticate(request);
            const body = await readJson(request);
            return [200, await configuration.updatePersonal(user, body, setup, () => authenticate(request))];
          }],
          ["POST", /^configuration\/preview$/u, async (request) => {
            const { user, baseRevision } = authenticate(request);
            const body = await readJson(request);
            return [200, configuration.preview(user, baseRevision, body)];
          }],
        ]
      : []),
    // The service contract's routes: the API version first, then the credential, then the request.
    ["GET", /^v1\/sessions$/u, (request) => {
      const verified = contractCaller(request);
      const { user } = verified;
      // A session whose IDs the declared version cannot name is left out, as an event is.
      const isKnown = (session) => isApiValue("RecordedSession", session, versionOf(request));
      return [200, { sessions: pairings.sessions(user, user.owner).map(recordedSession).filter(isKnown) }];
    }],
    ["POST", /^v1\/sessions\/mark-revoked$/u, async (request) => {
      const verified = contractCaller(request);
      const { user } = verified;
      const body = await readJson(request);
      if (!isApiValue("SessionMark", body, versionOf(request))) throw malformed("Send a SessionMark: { environmentId, sessionId }.");
      const marking = pairings.markRevoked(user, user.owner, body);
      if (marking.outcome === "error") throw new RequestError(marking.error.code === "denied" ? 403 : 409, marking.error);
      return [200, recordedSession(marking.session)];
    }],
    // Outside services read it to check the calls that this Controller signs, so it needs no credential.
    ["GET", /^v1\/signing-key$/u, (request) => {
      requireVersion(request, "1.4");
      return [200, signingKey(identity)];
    }],
    ...createAgentRoutes({ agents, authenticate, contractCaller, readJson, malformed }),
    ...createPluginRoutes({ accounts, pairings, agents, plugins, sources, updates, checks, setup, adding, configuration, dispatcher, connections, jobs, authenticate, contractCaller, readJson, malformed, RequestError }),
    ...(frontendActivation ? frontendActivation.createRoutes({ authenticate, readJson, malformed, RequestError }) : []),
  ];

  // Every API answer is logged with its route, status and the caller's Origin header, never a body.
  const send = (response, status, body, cors, request, extraHeaders = {}) => {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors, ...extraHeaders });
    response.end(`${JSON.stringify(body)}\n`);
    if (request) log("api-request", { method: request.method, path: request.url.split("?")[0], origin: request.headers.origin ?? null, status });
  };

  const callbackHeaders = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    // The callback URL carries the authorization code and the page the attempt's one-time values, so no
    // other page may read or embed them and only the Controller's own script runs.
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
  };

  // The callback can have another origin than the Controller's pages, so it brings their look along.
  const callbackStyle = `:root{color-scheme:light dark;--canvas:#faf8f6;--surface:#fff;--line:#e6dfd8;--text:#121324;--muted:#625c69;--accent:#d1004f;--on-accent:#fff}@media(prefers-color-scheme:dark){:root{--canvas:#010108;--surface:#0c0c14;--line:#262632;--text:#f7f3ef;--muted:#a8a3ac;--accent:#fc036a;--on-accent:#010108}}*{box-sizing:border-box}body{margin:0;padding:24px;background:var(--canvas);color:var(--text);font:14px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}header{display:flex;align-items:center;gap:12px;margin-bottom:24px;font-size:17px;font-weight:700}body>*{max-width:34rem;margin-inline:auto}main{padding:20px;border:1px solid var(--line);border-radius:11px;background:var(--surface)}h1,h2{margin:0 0 8px;font-size:24px;font-weight:600;line-height:1.25}h2{margin-top:24px;font-size:16px}p{margin:0 0 12px}p:last-of-type{margin-bottom:0}code{font-size:24px;letter-spacing:.08em}.muted{color:var(--muted)}.open{display:inline-flex;align-items:center;min-height:34px;padding:4px 14px;border-radius:8px;background:var(--accent);color:var(--on-accent);font-weight:600;text-decoration:none}:focus-visible{outline:3px solid var(--text);outline-offset:2px}`;
  const htmlPage = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${callbackStyle}</style><header>${LOGO}Kiroshi</header><main><h1>${escapeHtml(title)}</h1>${body}</main></html>\n`;

  function renderCallbackPage(page) {
    if (page.kind === "desktop") {
      const account = [page.account.name, page.account.email].filter(Boolean).join(", ") || page.account.subject;
      return htmlPage(
        "Go back to T3 Code",
        `<p>You signed in as <strong>${escapeHtml(account)}</strong>.</p>` +
          `<p><a class="open" id="open-t3-code" href="${escapeHtml(page.link)}">Open T3 Code</a></p>` +
          "<h2>T3 Code does not open?</h2>" +
          "<p>In the T3 Code window that waits for you, choose <strong>Enter the code from the browser</strong> and type this. It also works when T3 Code runs on another computer.</p>" +
          `<p><code>${escapeHtml(page.code)}</code></p>` +
          "<p class=\"muted\">Type it only where you started signing in yourself. If someone else asks you for it, close this page.</p>" +
          `<script src="${CALLBACK_SCRIPT_PATH}"></script>`,
      );
    }
    return htmlPage(page.title, `<p>${escapeHtml(page.message)}</p>`);
  }

  async function callback(response, search) {
    const page = await signIn.callback(search);
    if (page.kind === "redirect") response.writeHead(page.status, { ...callbackHeaders, Location: page.location }).end();
    else response.writeHead(page.status, callbackHeaders).end(renderCallbackPage(page));
  }

  return {
    /** Whether this component answers the path. */
    handles: (pathname) => pathname === CALLBACK_PATH || pathname === CALLBACK_SCRIPT_PATH || pathname.startsWith(API_PREFIX),

    async handle(request, response) {
      const url = new URL(request.url ?? "/", "http://service");
      const host = (request.headers.host ?? "").toLowerCase();
      if (url.pathname === CALLBACK_PATH || url.pathname === CALLBACK_SCRIPT_PATH) {
        if (host !== callbackHost.toLowerCase() && host !== origin.host.toLowerCase()) {
          response.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Not here\n");
          return;
        }
        if (request.method !== "GET") {
          response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Allow: "GET" }).end("Method not allowed\n");
          return;
        }
        if (url.pathname === CALLBACK_PATH) await callback(response, url.search);
        else response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).end(CALLBACK_SCRIPT);
        return;
      }
      if (host !== origin.host.toLowerCase()) {
        log("request-refused", { method: request.method, url: url.pathname, reason: `host ${request.headers.host ?? "(none)"}` });
        response.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(`host ${request.headers.host ?? "(none)"} is not ${origin.host}\n`);
        return;
      }
      if (!allowedCaller(request, origin)) {
        log("request-refused", { method: request.method, url: url.pathname, reason: `origin ${request.headers.origin}` });
        send(response, 401, { error: unauthenticated("origin").error }, {}, request);
        return;
      }
      // Desktop's window calls from t3code://app and its requests can carry that origin or omit the
      // Origin header. Answer absent Origin explicitly with t3code://app rather than a wildcard,
      // keep bearer authorization only, and never send cookies or Access-Control-Allow-Credentials.
      const cors = { "Access-Control-Allow-Origin": request.headers.origin ?? DESKTOP_APP_ORIGIN, Vary: "Origin" };
      if (request.method === "OPTIONS") {
        const privateNetwork = request.headers["access-control-request-private-network"] === "true" ? { "Access-Control-Allow-Private-Network": "true" } : {};
        response.writeHead(204, { ...cors, ...privateNetwork, "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE", "Access-Control-Allow-Headers": `Authorization, Content-Type, ${API_VERSION_HEADER}`, "Access-Control-Max-Age": "600", "Cache-Control": "no-store" }).end();
        log("api-request", { method: "OPTIONS", path: url.pathname, origin: request.headers.origin ?? null, status: 204 });
        return;
      }
      const path = url.pathname.slice(API_PREFIX.length);
      for (const [method, pattern, route] of routes) {
        const match = pattern.exec(path);
        if (!match || method !== request.method) continue;
        try {
          const [status, body, meta] = await route(request, match.slice(1));
          if (meta?.raw) {
            const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
            response.writeHead(status, {
              "Content-Type": meta.contentType ?? "application/octet-stream",
              "Content-Length": payload.length,
              "Cache-Control": "no-store",
              ...cors,
              ...(meta.headers ?? {}),
            });
            response.end(payload);
            log("api-request", { method: request.method, path: url.pathname, origin: request.headers.origin ?? null, status });
          } else {
            send(response, status, body, cors, request);
          }
        } catch (error) {
          if (error instanceof RequestError || error instanceof AgentApiError) send(response, error.status, { error: error.error }, cors, request);
          else if (error instanceof SignInError) {
            const extra = error.retryAfter !== undefined ? { "Retry-After": String(error.retryAfter), "Access-Control-Expose-Headers": "Retry-After" } : {};
            send(response, error.status, { error: { code: error.code, message: error.message, ...(error.reason ? { reason: error.reason } : {}), ...(error.target ? { target: error.target } : {}) } }, cors, request, extra);
          } else if (error instanceof PairingError) send(response, error.status, { error: { code: error.code, message: error.message, ...error.details } }, cors, request);
          else if (error instanceof ConfigurationRequestError) send(response, error.status, { error: { code: error.code, message: error.message, ...error.details } }, cors, request);
          else if (error instanceof JobError) send(response, error.status, { error: { code: error.code, message: error.message, ...error.details } }, cors, request);
          else if (error instanceof PluginLifecycleError || error instanceof PackageSourceError || error instanceof HostOperationConfigError || error instanceof StoredSecretError) {
            send(response, error.status ?? 400, { error: { code: error.code ?? "invalid_input", message: error.message, ...(error.details ?? {}) } }, cors, request);
          } else {
            log("request-error", { url: url.pathname, message: error.message });
            send(response, 500, { error: { code: "internal", message: "The Kiroshi service failed to answer. Stock T3 Code work is unaffected." } }, cors, request);
          }
        }
        return;
      }
      send(response, 404, { error: { code: "not_found", message: "This Kiroshi service has no such route." } }, cors, request);
    },
  };
}
