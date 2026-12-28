// GitHub on a local port, in place of its own addresses: the npm packages of organizations, listed and
// served as GitHub serves them. Its metadata leaves out what GitHub leaves out, the `kiroshi` manifest
// above all, and a download is sent on to an address that takes no token.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { packDirectoryToTarball, sha512Integrity } from "../../src/plugins/index.mjs";

const DAY = 86_400_000;
export const GITHUB_TOKEN = "made-up-github-token";
export const API = "https://api.github.com";
export const REGISTRY = "https://npm.pkg.github.com";
export const FILES = "https://pkg-npm.githubusercontent.com";
/** The fields of `package.json` that GitHub repeats in a package's metadata. */
const REPEATED = ["name", "version", "description", "keywords", "license", "author", "repository", "homepage", "bugs", "files", "dependencies", "scripts"];

/** Call it after `startNpm`, whose stand-in for `fetch` takes every other address. */
export async function startGithub(t) {
  /** What each address answers: a handler, or JSON or bytes for whoever may read them. */
  const answers = new Map();
  const organizations = new Map();
  const github = {
    /** Each request in order: its address, and the token that came with it. */
    requests: [],
    tokens: new Set([GITHUB_TOKEN]),
    isDown: false,
    /** Every answer waits for this promise. */
    until: null,
    /** An answer in place of every other one, as `[status, headers]`. */
    refusal: null,
    answer: (address, handler) => answers.set(address, handler),
    /** The organization exists from now on, and lists these names without a package behind them. */
    organization(name, ...names) {
      organizations.set(name, new Map([...(organizations.get(name) ?? []), ...names.map((short) => [short, undefined])]));
    },
    /** Publishes a package folder in the organization that its name says. `metadata` replaces parts of what GitHub says of the version. */
    publish(directory, { daysAgo = 7, metadata = {} } = {}) {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      const { name, version } = manifest;
      const [scope, short] = name.slice(1).split("/");
      github.organization(scope);
      const bytes = packDirectoryToTarball(directory);
      const file = `/${scope}/${short}/${version}`;
      const dist = { tarball: `${REGISTRY}/download${file}`, integrity: sha512Integrity(bytes) };
      const packument = organizations.get(scope).get(short) ?? { name, "dist-tags": {}, versions: {}, time: {} };
      packument["dist-tags"].latest = version;
      packument.versions[version] = { ...Object.fromEntries(REPEATED.flatMap((key) => (key in manifest ? [[key, manifest[key]]] : []))), dist, ...metadata };
      packument.time[version] = new Date(Date.now() - daysAgo * DAY).toISOString();
      organizations.get(scope).set(short, packument);
      answers.set(`${REGISTRY}/${encodeURIComponent(name)}`, packument);
      answers.set(dist.tarball, (response) => response.writeHead(302, { Location: `${FILES}${file}?signature=made-up` }).end());
      answers.set(`${FILES}${file}`, (response) => response.end(bytes));
      return { bytes, packument };
    },
  };

  const listing = (address, params) => {
    const name = /^https:\/\/api\.github\.com\/orgs\/([^/]+)\/packages$/u.exec(address)?.[1];
    const packages = organizations.get(name);
    if (!packages || params.get("package_type") !== "npm") return undefined;
    const [size, page] = [Number(params.get("per_page")), Number(params.get("page"))];
    return [...packages.keys()].map((short) => ({ name: short, package_type: "npm", visibility: "private", owner: { login: name } })).slice((page - 1) * size, page * size);
  };
  const server = createServer(async (request, response) => {
    const url = new URL(decodeURIComponent(request.url.slice(1)));
    const address = `${url.origin}${url.pathname}`;
    const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? null;
    github.requests.push({ address, token });
    await github.until;
    const say = (status, body, headers = {}) => response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
    if (github.isDown) return void say(503, {});
    if (github.refusal) return void say(github.refusal[0], {}, github.refusal[1]);
    // The address of a file holds a signature of its own.
    if (url.origin !== FILES && !github.tokens.has(token)) return void say(401, { message: "Bad credentials" });
    const answer = listing(address, url.searchParams) ?? answers.get(address);
    if (typeof answer === "function") return void answer(response);
    return void say(answer ? 200 : 404, answer ?? { message: "Not Found" });
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => server.close());
  const { fetch } = globalThis;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const url = new URL(input);
    if (![API, REGISTRY].includes(url.origin) && !url.hostname.endsWith(".githubusercontent.com")) return fetch(input, options);
    return fetch(`http://127.0.0.1:${server.address().port}/${encodeURIComponent(url.href)}`, options);
  });
  return github;
}
