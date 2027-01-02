// Serves the Kiroshi Controller configuration web UI from the Controller's own origin.
// Reached only on unsigned browser requests when sign-in is configured; Desktop's signed frontend
// requests never enter this handler. Enforces strict host matching and a strict Content-Security-
// Policy with no inline scripts or styles.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { serviceVersion } from "../version.mjs";

export const CONTROLLER_UI_PREFIX = "/controller";
/** Where the browser comes back to from the identity provider, with the attempt and its value in the fragment. */
export const SIGNED_IN_PATH = "/controller/signed-in";

/** The addresses of the Controller's page. Its script shows what belongs to each. */
const PAGES = /^\/controller(?:\/|\/plugins(?:\/.+)?|\/(?:servers|people|activity))?$/u;

/** Kiroshi's sign, which every page of the service shows. */
export const LOGO = `<svg class="brand-mark" viewBox="290 170 760 900" width="24" height="28" aria-hidden="true"><path fill="currentColor" d="M310 479 406 383 406 708 310 804ZM444 333 585 192 585 529 444 670ZM458 872 585 745 585 919 458 1046ZM621 703 661 663 778 663 1025 919 837 919Z"/><path fill="#fc036a" d="M310 856 806 360 1020 360 751 622 663 622 310 975Z"/></svg>`;

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), "ui");

const ASSETS = new Map([
  [CONTROLLER_UI_PREFIX, { file: "index.html", type: "text/html; charset=utf-8" }],
  [SIGNED_IN_PATH, { file: "signed-in.html", type: "text/html; charset=utf-8" }],
  ["/controller/signed-in.js", { file: "signed-in.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/sign-in.js", { file: "sign-in.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/controller/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/team-settings.js", { file: "team-settings.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/placement.js", { file: "placement.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/packages.js", { file: "packages.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/plugin-pages.js", { file: "plugin-pages.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/pieces.js", { file: "pieces.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/update-page.js", { file: "update-page.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/corrections.js", { file: "corrections.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/notes.js", { file: "notes.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/plugin-checks.js", { file: "plugin-checks.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/plugin-people.js", { file: "plugin-people.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/plugin-settings.js", { file: "plugin-settings.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/plugin-connections.js", { file: "plugin-connections.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/plugin-sources.js", { file: "plugin-sources.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/secret-entry.js", { file: "secret-entry.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/choice-label.js", { file: "choice-label.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/setting-controls.js", { file: "setting-controls.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/management-pages.js", { file: "management-pages.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/server-updates.js", { file: "server-updates.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/plugin-uses.js", { file: "plugin-uses.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/words.js", { file: "words.js", type: "text/javascript; charset=utf-8" }],
  ["/controller/dom.js", { file: "dom.js", type: "text/javascript; charset=utf-8" }],
]);

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

export function createControllerUi({ origin, version = serviceVersion(), log = () => {} }) {
  const loaded = new Map();
  for (const [route, meta] of ASSETS.entries()) {
    const file = join(UI_DIR, meta.file);
    const body = route === CONTROLLER_UI_PREFIX
      ? Buffer.from(readFileSync(file, "utf8")
        .replace("{{logo}}", LOGO)
        .replace("{{encodedVersion}}", encodeURIComponent(version))
        .replace("{{version}}", version))
      : readFileSync(file);
    loaded.set(route, { type: meta.type, body });
  }

  return {
    handles: (pathname) => pathname === CONTROLLER_UI_PREFIX || pathname.startsWith(`${CONTROLLER_UI_PREFIX}/`),

    handle(request, response) {
      const pathname = (request.url ?? "/").split("?")[0];
      const host = (request.headers.host ?? "").toLowerCase();
      if (host !== origin.host.toLowerCase()) {
        log("request-refused", { method: request.method, url: pathname, reason: `host ${request.headers.host ?? "(none)"}` });
        response.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(`host ${request.headers.host ?? "(none)"} is not ${origin.host}\n`);
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Allow: "GET, HEAD" }).end("Method not allowed\n");
        return;
      }
      const asset = loaded.get(PAGES.test(pathname) ? CONTROLLER_UI_PREFIX : pathname);
      if (!asset) {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS }).end("Not found\n");
        return;
      }
      response.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": asset.type,
        "Content-Length": asset.body.length,
      });
      if (request.method === "HEAD") response.end();
      else response.end(asset.body);
      log("controller-ui-request", { method: request.method, path: pathname, status: 200 });
    },
  };
}
