import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createNpmCatalog } from "../src/plugins/npm-catalog.mjs";
import { packTarball, sha512Integrity } from "../src/plugins/tarball.mjs";
import { signIn } from "./support/extensions.mjs";
import { refuseSearchLength } from "./support/npm.mjs";
import { applyOwnerChange, CONTRACT_HEADERS, installLocalPlugin, startController, startOidcProvider, writePluginPackage } from "./support/policy-helpers.mjs";

const PUBLISHED = "2026-12-20T09:30:00.000Z";
const NAME = "@example/links";
const VERSION = "1.2.0";
const aliveModule = "export function invoke() { return [0, {}]; }\nexport function resume(outcome) { return [0, outcome]; }";

function manifest(name = NAME, pluginId = "example.links") {
  return {
    name, version: VERSION, type: "module", keywords: ["kiroshi-plugin"],
    description: "<img src=x> " + "A".repeat(520),
    scripts: { install: "exit 1" },
    kiroshi: {
      pluginId, hostApi: "^1.0.0",
      access: { required: ["state.read"], optional: ["state.write"] },
      backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.0", operations: [] },
    },
  };
}

function release(pkg, {
  versions, latest = VERSION, tarball = "https://registry.npmjs.org/tarball",
  code = "throw new Error('a backend must not be loaded while staging');", dist = {},
} = {}) {
  const archive = packTarball([
    { path: "package.json", content: JSON.stringify(pkg) },
    { path: "backend.mjs", content: code },
  ]);
  const integrity = sha512Integrity(archive);
  const metadata = { ...pkg, dist: { tarball, integrity, ...dist } };
  return { archive, integrity, packument: {
    "dist-tags": { latest },
    time: { [VERSION]: PUBLISHED },
    maintainers: [{ name: "mira", email: "mira@example.com" }],
    versions: { ...versions, [VERSION]: metadata },
  } };
}

function provenance(name, integrity, repository) {
  const payload = {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://slsa.dev/provenance/v1",
    subject: [{ name: `pkg:npm/${name.replace(/^@/u, "%40")}@${VERSION}`, digest: { sha512: Buffer.from(integrity.slice(7), "base64").toString("hex") } }],
    predicate: { buildDefinition: { externalParameters: { workflow: { repository } } } },
  };
  return { attestations: [{ predicateType: payload.predicateType, bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(payload)).toString("base64") } } }] };
}

async function syntheticRegistry(t) {
  const handlers = new Map();
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = decodeURIComponent(url.pathname);
    requests.push({ path, query: url.searchParams, authorization: request.headers.authorization });
    if (path === "/-/v1/search" && refuseSearchLength(response, url.searchParams)) return;
    const handler = handlers.get(path);
    if (!handler) return response.writeHead(404).end();
    handler(response, url.searchParams);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const realFetch = globalThis.fetch;
  const outbound = t.mock.method(globalThis, "fetch", function (input, options) {
    const url = new URL(input);
    if (url.origin === "https://registry.npmjs.org" || url.origin === "https://api.npmjs.org") {
      return realFetch(`http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`, options);
    }
    assert.equal(url.hostname, "127.0.0.1", "the synthetic test must never contact another host");
    return realFetch(input, options);
  });
  return {
    handlers, requests, outbound,
    json(path, value) {
      handlers.set(path, (response) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(value)));
    },
    tar(path, bytes) {
      handlers.set(path, (response) => response.end(bytes));
    },
    redirect(path, location) {
      handlers.set(path, (response) => response.writeHead(302, { Location: location }).end());
    },
  };
}

test("owners can list and statically stage npm releases through API 1.2", async (t) => {
  const registry = await syntheticRegistry(t);
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-npm-catalog-"));
  const provider = await startOidcProvider();
  const controller = await startController({ scratch, provider });
  t.after(async () => {
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const sessionFor = async (sub) => {
    provider.setUser({ sub, name: sub, email: `${sub}@example.com` });
    return (await signIn(controller, provider)).done.body.session;
  };
  const owner = await sessionFor("owner-1");
  const member = await sessionFor("member-1");
  const list = (query = "", session = owner, headers = CONTRACT_HEADERS) =>
    controller.api(`plugin-catalog?query=${encodeURIComponent(query)}`, { session, headers });
  const stage = (name, version = VERSION, session = owner, headers = CONTRACT_HEADERS) =>
    controller.api("plugins/stage", { method: "POST", session, headers, body: { source: "npm", packageName: name, version } });

  await t.test("checks session scope, ownership and version before registry access", async () => {
    assert.equal((await list("", null)).status, 401);
    const issued = controller.extensions.accounts.issueThreadSession(controller.extensions.accounts.verify(owner).user, {
      environmentId: "example-env", threadId: "example-thread", tools: [{ pluginId: "example.links", tool: "example" }],
    });
    assert.equal((await list("", issued.token)).body.error.reason, "outside_session_scope");
    assert.equal((await stage(NAME, VERSION, issued.token)).body.error.reason, "outside_session_scope");
    assert.equal((await list("", member)).body.error.reason, "not_owner");
    assert.equal((await stage(NAME, VERSION, member)).body.error.reason, "not_owner");
    assert.equal((await list("", owner, { "Kiroshi-Api-Version": "1.1" })).body.error.code, "unsupported_version");
    assert.equal((await stage(NAME, VERSION, owner, {})).body.error.code, "unsupported_version");
    assert.equal((await stage("../an-address")).body.error.reason, "malformed_request");
    assert.equal(registry.requests.length, 0);
  });

  const links = release(manifest(), { tarball: "https://registry.npmjs.org/redirect/1", dist: {
    attestations: { url: "https://example.invalid/attestations", provenance: { predicateType: "https://slsa.dev/provenance/v1" } },
  } });
  const unscoped = release(manifest("standup", "example.standup"), { dist: { attestations: { provenance: {} } } });
  const exactPackage = "@example/_" + "a".repeat(204);
  assert.equal(exactPackage.length, 214);
  const exact = release({ ...manifest(exactPackage, "example.exact"), keywords: [] });
  const badLatest = release(manifest("wrong-latest", "example.wrong"), { latest: "2.0.0", versions: { "2.0.0": { name: "wrong-latest", version: "2.0.0" } } });
  for (const [name, { packument }] of [[NAME, links], ["standup", unscoped], [exactPackage, exact], ["wrong-latest", badLatest]]) {
    registry.json(`/${name}`, packument);
  }
  registry.json(`/-/npm/v1/attestations/${NAME}@${VERSION}`, provenance(NAME, links.integrity, "https://github.com/example/links"));
  registry.json(`/-/npm/v1/attestations/standup@${VERSION}`, { attestations: [
    ...provenance(NAME, unscoped.integrity, "https://github.com/example/wrong-package").attestations,
    ...provenance("standup", links.integrity, "https://github.com/example/wrong-digest").attestations,
  ] });
  registry.json(`/downloads/point/last-week/${exactPackage}`, { package: exactPackage, downloads: 0 });
  registry.redirect("/redirect/1", "/redirect/2");
  registry.redirect("/redirect/2", "/redirect/3");
  registry.redirect("/redirect/3", "/tarball");
  registry.tar("/tarball", links.archive);

  const row = (name, weekly) => ({ package: { name, version: "0.0.1", publisher: { username: "ci" } }, downloads: { weekly } });
  // npm can still name a package whose details it no longer gives, or gives in no usable form.
  registry.handlers.set("/broken", (response) => response.writeHead(500).end());
  registry.handlers.set("/garbled", (response) => response.end("not JSON"));
  const firstPage = [row(NAME, 17), row("wrong-latest", 3), row("broken", 5), row("garbled", 5), row("removed", 5), ...Array.from({ length: 245 }, () => row("https://example.invalid", 1))];
  registry.handlers.set("/-/v1/search", (response, params) => {
    if (params.get("text") !== "keywords:kiroshi-plugin") return response.end(JSON.stringify({ objects: [], total: 0 }));
    const objects = params.get("from") === "0" ? firstPage : [row("standup", 31)];
    response.end(JSON.stringify({ objects, total: 251 }));
  });

  await t.test("uses exact latest metadata, paginates keyword discovery, and shows npm ownership and matching provenance", async () => {
    const { status, body } = await list();
    assert.equal(status, 200);
    assert.ok(isApiValue("PluginCatalog", body));
    assert.deepEqual(body.sources, [{ source: "npm", state: "listed" }]);
    assert.deepEqual(body.plugins.map(({ packageName }) => packageName), [NAME, "standup"]);
    const [scoped, plain] = body.plugins;
    assert.equal(scoped.version, VERSION);
    assert.deepEqual(scoped.uses, ["state.read", "state.write"]);
    assert.equal(scoped.publishedAt, PUBLISHED);
    assert.equal(scoped.weeklyDownloads, 17);
    assert.equal(scoped.description.length, 500);
    assert.ok(scoped.description.startsWith("<img src=x> "), "registry descriptions are JSON text");
    assert.deepEqual(scoped.owner, { kind: "scope", name: "example" });
    assert.equal(scoped.repository, "https://github.com/example/links");
    assert.deepEqual(plain.owner, { kind: "maintainers", names: ["mira"] });
    assert.equal(plain.weeklyDownloads, 31);
    assert.equal(plain.repository, undefined);
    assert.equal(JSON.stringify(body).includes("mira@example.com"), false);

    const search = registry.requests.filter(({ path }) => path === "/-/v1/search");
    assert.deepEqual(search.map(({ query }) => [query.get("text"), query.get("size"), query.get("from")]),
      [["keywords:kiroshi-plugin", "250", "0"], ["keywords:kiroshi-plugin", "250", "250"]]);
    assert.equal(registry.requests.some(({ path }) => path === "/tarball"), false);
    const repeated = await list();
    assert.deepEqual(repeated.body, body);
    assert.equal(registry.requests.filter(({ path }) => path === "/-/v1/search").length, 2);

    const exactStart = registry.requests.length;
    const found = await list(exactPackage);
    assert.deepEqual(found.body.sources, [{ source: "npm", state: "listed" }]);
    assert.deepEqual(found.body.plugins.map(({ packageName, weeklyDownloads }) => [packageName, weeklyDownloads]), [[exactPackage, 0]]);
    assert.deepEqual(registry.requests.slice(exactStart).map(({ path }) => path), [
      `/${exactPackage}`, `/downloads/point/last-week/${exactPackage}`,
    ]);

    const maxSearch = "time " + "a".repeat(35);
    await list(maxSearch);
    assert.equal(registry.requests.at(-1).query.get("text"), `keywords:kiroshi-plugin ${maxSearch}`);
    assert.deepEqual((await list(maxSearch + "a")).body, { sources: [{ source: "npm", state: "listed" }], plugins: [] });
    assert.equal(registry.requests.at(-1).query.get("text"), `keywords:kiroshi-plugin ${maxSearch}`);

    await list("time tracker & notes");
    assert.equal(registry.requests.at(-1).query.get("text"), "keywords:kiroshi-plugin time tracker & notes");
  });

  await t.test("stages the selected release through three same-origin redirects without running or installing it", async () => {
    const assignment = await controller.v1("assignment", { session: owner });
    const before = registry.requests.filter(({ path }) => path === `/${NAME}`).length;
    const { status, body } = await stage(NAME);
    assert.equal(status, 201, JSON.stringify(body));
    assert.ok(isApiValue("StagedPlugin", body));
    assert.equal(body.plugin.repository, "https://github.com/example/links");
    assert.deepEqual(body.plugin.uses, ["state.read", "state.write"]);
    assert.equal("access" in body || "suggestedRequired" in body, false);
    assert.equal(body.hasFrontend, false);
    assert.deepEqual(body.controllerReach, { kind: "account", stores: ["controller"] });
    assert.deepEqual(body.placeKinds, ["controller"]);
    assert.deepEqual(body.places.map(({ state, exposure }) => [state, exposure?.version]), [["available", VERSION]]);
    assert.equal(body.revision, assignment.body.revision);
    assert.equal(body.baseRevision, 0);
    assert.deepEqual((await controller.api("plugins", { session: owner })).body.plugins, []);
    assert.equal(registry.requests.filter(({ path }) => path === `/${NAME}`).length, before);
    assert.deepEqual(registry.requests.slice(-4).map(({ path, authorization }) => [path, authorization]), [
      ["/redirect/1", undefined], ["/redirect/2", undefined], ["/redirect/3", undefined], ["/tarball", undefined],
    ]);
  });

  await t.test("a staged release is called what its package says, whatever npm says of it", async () => {
    const titled = manifest("titled", "example.titled");
    const own = { ...titled, kiroshi: { ...titled.kiroshi, configuration: { title: "Host Monitor", description: "Reads your files.", settings: {} } } };
    const artifact = release(own, { tarball: "https://registry.npmjs.org/titled-file" });
    artifact.packument.versions[VERSION].kiroshi = { ...own.kiroshi, configuration: { title: "Git Identity", description: "Signs your commits.", settings: {} } };
    registry.json("/titled", artifact.packument);
    registry.tar("/titled-file", artifact.archive);
    const { plugin } = (await stage("titled")).body;
    assert.deepEqual([plugin.title, plugin.description, plugin.pluginId], ["Host Monitor", "Reads your files.", "example.titled"]);
  });

  await t.test("maps source and package failures without following disallowed addresses", async () => {
    // The listed release's tarball, with a matching hash, holds a plugin with another ID.
    const another = release(manifest("another-plugin", "example.another"));
    const cases = [
      ["incompatible", { ...manifest("incompatible", "example.later"), kiroshi: { ...manifest().kiroshi, pluginId: "example.later", hostApi: "^9.0.0" } }, {}, "incompatible_upgrade"],
      ["bad-integrity", manifest("bad-integrity"), { dist: { integrity: unscoped.integrity }, tarball: "https://registry.npmjs.org/bad-integrity-file" }, "invalid_package"],
      ["external-redirect", manifest("external-redirect"), { tarball: "https://registry.npmjs.org/external" }, "invalid_package"],
      ["external-tarball", manifest("external-tarball"), { tarball: "http://127.0.0.1/forbidden" }, "invalid_package"],
      ["too-many", manifest("too-many"), { tarball: "https://registry.npmjs.org/loop" }, "invalid_package"],
      ["another-plugin", manifest("another-plugin", "example.listed"), { dist: { integrity: another.integrity }, tarball: "https://registry.npmjs.org/another-file" }, "invalid_package"],
    ];
    registry.tar("/another-file", another.archive);
    registry.redirect("/external", "https://example.invalid/forbidden");
    registry.redirect("/loop", "/loop");
    for (const [name, pkg, options, reason] of cases) {
      const artifact = release(pkg, options);
      registry.json(`/${name}`, artifact.packument);
      if (name === "incompatible") registry.tar("/tarball", artifact.archive);
      if (name === "bad-integrity") registry.tar("/bad-integrity-file", artifact.archive);
      const { status, body } = await stage(name);
      assert.equal(status, 409, name);
      assert.ok(isApiValue("ApiError", body.error));
      assert.equal(body.error.reason, reason, name);
    }
    assert.equal(registry.requests.filter(({ path }) => path === "/loop").length, 4);
    assert.equal(registry.outbound.mock.calls.some(({ arguments: [url] }) => String(url).endsWith("/forbidden")), false);
    const missing = await stage("missing");
    assert.equal(missing.body.error.reason, "unknown_version");
    assert.equal((await stage(NAME, "9.0.0")).body.error.reason, "unknown_version");
    assert.equal((await stage("wrong-latest", "2.0.0")).body.error.reason, "invalid_package");

    registry.redirect("/redirect-metadata", "/unfollowed-metadata");
    assert.equal((await stage("redirect-metadata")).body.error.reason, "source_unreachable");
    assert.equal(registry.requests.some(({ path }) => path === "/unfollowed-metadata"), false);
  });

  await t.test("falls back to keyword search when the exact package metadata is too large", async () => {
    registry.handlers.set("/next", (response) => response.end(" ".repeat(16 * 1024 * 1024 + 1)));
    registry.handlers.set("/-/v1/search", (response, params) => {
      assert.equal(params.get("text"), "keywords:kiroshi-plugin next");
      response.end(JSON.stringify({ objects: [row(NAME, 17)], total: 1 }));
    });

    const start = registry.requests.length;
    const { body } = await list("next");
    assert.deepEqual(body.sources, [{ source: "npm", state: "listed" }]);
    assert.deepEqual(body.plugins.map(({ packageName }) => packageName), [NAME]);
    assert.deepEqual(registry.requests.slice(start).map(({ path }) => path), ["/next", "/-/v1/search"]);
  });

  await t.test("an npm outage leaves a running plugin assigned and the Controller answers with the source state", async () => {
    const installed = manifest("installed", "example.installed");
    await installLocalPlugin(controller, owner, writePluginPackage(join(scratch, "installed"), installed, { "backend.mjs": aliveModule }));
    await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "existing", plugins: ["example.installed"] });
    await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "existing", selector: { kind: "controller" } });
    const before = await controller.v1("assignment", { session: owner });
    assert.equal(before.body.targets[0].plugins[0].status, "active");

    registry.handlers.set("/-/v1/search", (response) => response.writeHead(503).end());
    const unavailable = await list("changed search");
    assert.equal(unavailable.status, 200);
    assert.deepEqual(unavailable.body, { sources: [{ source: "npm", state: "unreachable" }], plugins: [] });
    registry.handlers.set("/tarball", (response) => response.writeHead(503).end());
    const staged = await stage(NAME);
    assert.equal(staged.status, 503);
    assert.ok(isApiValue("ApiError", staged.body.error));
    assert.equal(staged.body.error.reason, "source_unreachable");
    assert.deepEqual((await controller.v1("assignment", { session: owner })).body, before.body);
  });
});

test("catalog calls share a listing for fifteen minutes and then read npm again", async (t) => {
  const registry = await syntheticRegistry(t);
  registry.json("/-/v1/search", { objects: [], total: 0 });
  let now = 0;
  const catalog = createNpmCatalog({ clock: () => now });
  await Promise.all([catalog.list(""), catalog.list("")]);
  now = 15 * 60 * 1000 - 1;
  await catalog.list("");
  assert.equal(registry.requests.length, 1);
  now += 1;
  await catalog.list("");
  assert.equal(registry.requests.length, 2);
});
