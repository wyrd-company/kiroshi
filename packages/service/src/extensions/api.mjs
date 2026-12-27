// The extension API's HTTP side: sign-in, sign-out, people, pairings and the recorded sessions of ended
// pairings, below the API endpoint the signed configuration asset names, and the browser's return
// from the identity provider at /oauth/callback. Desktop never forwards /api or /oauth as
// frontend assets, so none of this meets the signed asset path.
//
// Every API request must name the origin's host and come from Desktop's app origin, the service's
// own origin or no browser page at all. The app origin gets CORS headers, because the extension
// runtime calls the API from `t3code://app`. Each route that acts for a user checks the Kiroshi
// session in `Authorization: Bearer`; stock T3 Code credentials are never read here.
import { acceptsVersion, API_VERSION, API_VERSION_HEADER, authorizeRead, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { DESKTOP_APP_ORIGIN } from "../origin.mjs";
import { apiErrorHttpStatus } from "../plugins/dispatcher.mjs";
import { HostOperationConfigError, PackageSourceError, PluginLifecycleError } from "../plugins/index.mjs";
import { createAgentRoutes } from "./agent-routes.mjs";
import { AgentApiError } from "./agents.mjs";
import { ConfigurationRequestError } from "./configuration.mjs";
import { JobError } from "./jobs.mjs";
import { PairingError } from "./pairings.mjs";
import { createPluginRoutes } from "./plugin-routes.mjs";
import { CALLBACK_PATH } from "./config.mjs";
import { SignInError } from "./signin.mjs";

export const API_PREFIX = "/api/";
const MAX_BODY = 64 * 1024;
const VERSION_HEADER = API_VERSION_HEADER.toLowerCase();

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
 * - `origin` is the service's external origin, `callbackHost` the host of the configured redirect URI.
 * - `accounts`, `signIn` and `pairings` are the extension components.
 */
export function createApi({ origin, callbackOrigin = origin.origin, callbackHost, accounts, signIn, pairings, agents = null, configuration = null, plugins = null, adding = null, dispatcher = null, hostOperations = null, jobs = null, frontendActivation = null, log = () => {} }) {
  const verifyBearer = (request) => {
    const header = request.headers.authorization ?? "";
    const match = /^Bearer (\S+)$/u.exec(header);
    const verified = accounts.verify(match ? match[1] : "");
    if (!verified.ok) throw unauthenticated(verified.reason);
    return verified;
  };

  // Standard user-session routes reject thread-session credentials (`outside_session_scope`).
  const authenticate = (request) => {
    const verified = verifyBearer(request);
    if (verified.kind === "thread-session") {
      throw new RequestError(403, {
        code: "denied",
        reason: "outside_session_scope",
        message: "A thread session reaches only its approved tools and its own thread's events.",
      });
    }
    return verified;
  };

  /** Refuses a request that declares no API version this service speaks, or one from before `since`, which defined the request. */
  const requireVersion = (request, since) => {
    const declared = request.headers[VERSION_HEADER];
    if (typeof declared !== "string" || !acceptsVersion(API_VERSION, declared) || !acceptsVersion(declared, since)) {
      throw new RequestError(400, { code: "unsupported_version", message: `This service speaks Kiroshi API ${API_VERSION}.`, reason: "api", supported: [API_VERSION] });
    }
  };

  const contractCaller = (request, since = "1.0") => {
    requireVersion(request, since);
    return verifyBearer(request);
  };

  const routes = [
    // Identify callers strictly by direct peer socket address; never trust forwarded headers. Desktop
    // 0.3.2 and earlier declare no API version here, and sign in with a code typed into the browser.
    ["POST", /^auth\/sign-in$/u, async (request) => {
      if (request.headers[VERSION_HEADER] === undefined) return [201, await signIn.begin(request.socket?.remoteAddress)];
      requireVersion(request, "1.2");
      const body = await readJson(request);
      if (!isApiValue("SignInStart", body)) throw malformed("Send a SignInStart: { client }.");
      return [201, await signIn.start(request.socket?.remoteAddress, body.client)];
    }],
    ["POST", /^auth\/sign-in\/([A-Za-z0-9-]{1,64})$/u, async (request, [attemptId]) => {
      const body = await readJson(request);
      if (request.headers[VERSION_HEADER] === undefined) return [200, signIn.complete(attemptId, body?.secret)];
      requireVersion(request, "1.2");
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
    ["GET", /^pairings\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/u, async (request, [environmentId]) => [200, await pairings.status(authenticate(request).user, environmentId)]],
    ["DELETE", /^pairings\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/u, async (request, [environmentId]) => [200, { session: recordedSession(await pairings.unpair(authenticate(request).user, environmentId)) }]],
    ...(configuration
      ? [
          ["GET", /^configuration$/u, (request) => {
            const { user, baseRevision } = authenticate(request);
            return [200, configuration.get(user, baseRevision)];
          }],
          ["POST", /^configuration\/base$/u, async (request) => {
            const { user, baseRevision } = authenticate(request);
            const body = await readJson(request);
            return [201, configuration.publishBase(user, baseRevision, body)];
          }],
          ["PUT", /^configuration\/personal$/u, async (request) => {
            const { user, baseRevision } = authenticate(request);
            const body = await readJson(request);
            return [200, configuration.updatePersonal(user, baseRevision, body)];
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
      if (verified.kind === "thread-session") {
        throw new RequestError(403, { code: "denied", reason: "outside_session_scope", message: "A thread session reads only its approved tools." });
      }
      const { user } = verified;
      return [200, { sessions: pairings.sessions(user, user.owner).map(recordedSession) }];
    }],
    ["POST", /^v1\/sessions\/mark-revoked$/u, async (request) => {
      const verified = contractCaller(request);
      if (verified.kind === "thread-session") {
        throw new RequestError(403, { code: "denied", reason: "outside_session_scope", message: "A thread session reaches only its approved tools and its own thread's events." });
      }
      const { user } = verified;
      const body = await readJson(request);
      if (!isApiValue("SessionMark", body)) throw malformed("Send a SessionMark: { environmentId, sessionId }.");
      const marking = pairings.markRevoked(user, user.owner, body);
      if (marking.outcome === "error") throw new RequestError(marking.error.code === "denied" ? 403 : 409, marking.error);
      return [200, recordedSession(marking.session)];
    }],
    ...createAgentRoutes({ agents, authenticate, contractCaller, readJson, malformed }),
    ...createPluginRoutes({ accounts, pairings, agents, configuration, plugins, adding, dispatcher, hostOperations, jobs, authenticate, contractCaller, readJson, malformed, RequestError }),
    ...(frontendActivation ? frontendActivation.createRoutes({ authenticate, RequestError }) : []),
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
    // The callback URL carries the authorization code; no other page may read or embed it, and the
    // confirmation form submits only to this origin.
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
  };

  const htmlPage = (title, body) => `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;line-height:1.5"><h1>${escapeHtml(title)}</h1>${body}</body>\n`;

  function renderCallbackPage(page) {
    if (page.kind === "desktop") {
      const account = [page.account.name, page.account.email].filter(Boolean).join(", ") || page.account.subject;
      return htmlPage("Go back to T3 Code", `<p>You signed in as <strong>${escapeHtml(account)}</strong>.</p><p><a href="${escapeHtml(page.link)}">Open T3 Code</a></p><p>If T3 Code does not open, or runs on another computer, type this code in the T3 Code window that waits for it:</p><p><code style="font-size:1.4rem;letter-spacing:0.08em">${escapeHtml(page.code)}</code></p><p>Type it only where you started signing in yourself. If someone else asks you for it, close this page.</p>`);
    }
    if (page.kind === "confirm") {
      const accountSummary = [page.account.name, page.account.email].filter(Boolean).join(" — ") || page.account.subject;
      const errorHtml = page.error ? `<p role="alert" style="color:#b00020;font-weight:600">${escapeHtml(page.error)}</p>` : "";
      return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(page.title)}</title><body style="font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;line-height:1.5"><h1>${escapeHtml(page.title)}</h1><p><strong>Account:</strong> ${escapeHtml(accountSummary)}<br><strong>Subject:</strong> <code>${escapeHtml(page.account.subject)}</code><br><strong>Issuer:</strong> <code>${escapeHtml(page.account.issuer)}</code><br><strong>Service:</strong> <code>${escapeHtml(page.serviceOrigin)}</code></p><p style="background:#fff4e5;border:1px solid #d9822b;padding:0.75rem 1rem"><strong>Warning:</strong> Only confirm if you started signing in from T3 Code Desktop yourself. Enter only the code shown in your own Desktop window — never a code someone else sent you. Close this tab or choose Cancel if this sign-in link or code was unsolicited.</p>${errorHtml}<form method="POST" action="${CALLBACK_PATH}"><input type="hidden" name="token" value="${escapeHtml(page.confirmToken)}"><label for="code" style="display:block;font-weight:600;margin-top:1rem">Confirmation code shown in your T3 Code Desktop window</label><input id="code" name="code" type="text" autocomplete="off" spellcheck="false" required style="font-size:1.1rem;padding:0.4rem 0.6rem;margin-top:0.25rem;width:14rem;letter-spacing:0.08em"><div style="margin-top:1rem;display:flex;gap:0.75rem"><button type="submit" name="action" value="confirm" style="padding:0.5rem 1rem">Confirm sign-in</button><button type="submit" name="action" value="cancel" formnovalidate style="padding:0.5rem 1rem">Cancel</button></div></form></body>\n`;
    }
    return htmlPage(page.title, `<p>${escapeHtml(page.message)}</p>`);
  }

  async function callback(request, response, search, expectedOrigin) {
    if (request.method === "GET") {
      const page = await signIn.callback(search);
      if (page.kind === "redirect") {
        response.writeHead(page.status, { ...callbackHeaders, Location: page.location }).end();
        return;
      }
      response.writeHead(page.status, callbackHeaders);
      response.end(renderCallbackPage(page));
      return;
    }
    // Safe same-origin POST only: require either matching Origin (with Sec-Fetch-Site absent or
    // "same-origin") or Origin "null" ONLY with Sec-Fetch-Site: same-origin (which Chromium sends
    // on a same-origin form POST from a Referrer-Policy: no-referrer document), plus
    // application/x-www-form-urlencoded body.
    const requestOrigin = request.headers.origin;
    const fetchSite = request.headers["sec-fetch-site"];
    const sameOriginPost =
      (requestOrigin === expectedOrigin && (fetchSite === undefined || fetchSite === "same-origin")) ||
      (requestOrigin === "null" && fetchSite === "same-origin");
    if (!sameOriginPost) {
      log("sign-in-confirmation-refused", { reason: "cross_origin_post" });
      response.writeHead(403, callbackHeaders);
      response.end(renderCallbackPage({ kind: "message", title: "Confirmation refused", message: "Sign-in confirmation requires a same-origin form submission." }));
      return;
    }
    const contentType = (request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/x-www-form-urlencoded") {
      response.writeHead(415, callbackHeaders);
      response.end(renderCallbackPage({ kind: "message", title: "Confirmation refused", message: "Submit the sign-in confirmation form directly." }));
      return;
    }
    let text;
    try {
      text = await readBody(request);
    } catch {
      response.writeHead(400, callbackHeaders);
      response.end(renderCallbackPage({ kind: "message", title: "Confirmation refused", message: "The confirmation request was invalid." }));
      return;
    }
    const form = new URLSearchParams(text);
    const page = signIn.confirm({ token: form.get("token"), code: form.get("code"), action: form.get("action") ?? "confirm" });
    response.writeHead(page.status, callbackHeaders);
    response.end(renderCallbackPage(page));
  }

  return {
    /** Whether this component answers the path. */
    handles: (pathname) => pathname === CALLBACK_PATH || pathname.startsWith(API_PREFIX),

    async handle(request, response) {
      const url = new URL(request.url ?? "/", "http://service");
      const host = (request.headers.host ?? "").toLowerCase();
      if (url.pathname === CALLBACK_PATH) {
        const expectedOrigin = host === callbackHost.toLowerCase() ? callbackOrigin : host === origin.host.toLowerCase() ? origin.origin : null;
        if (!expectedOrigin) {
          response.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Not here\n");
          return;
        }
        if (request.method !== "GET" && request.method !== "POST") {
          response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Allow: "GET, POST" }).end("Method not allowed\n");
          return;
        }
        await callback(request, response, url.search, expectedOrigin);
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
          else if (error instanceof PluginLifecycleError || error instanceof PackageSourceError || error instanceof HostOperationConfigError) {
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
