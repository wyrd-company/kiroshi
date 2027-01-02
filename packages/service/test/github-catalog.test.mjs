// The plugins of a GitHub organization, without a Controller: which address each request goes to and which
// of them gets the token, and what a package that lies, breaks or is no plugin does to the list.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createGithubCatalog } from "../src/plugins/github-catalog.mjs";
import { packTarball, sha512Integrity } from "../src/plugins/index.mjs";
import { fetchPackageSource } from "../src/plugins/sources.mjs";
import { writePlugin } from "./support/adding.mjs";
import { API, FILES, GITHUB_TOKEN, REGISTRY, startGithub } from "./support/github.mjs";

const HOUR = 60 * 60 * 1000;
const PLUGIN = { name: "@acme-robotics/kiroshi-links", keywords: ["kiroshi-plugin"], manifest: { configuration: { title: "Robot Links", description: "Opens the log of a robot.", settings: {} } } };

/** An organization on GitHub, with what lists it and a clock that a test moves. */
async function start(t) {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-github-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  // Any other address than GitHub's fails the test instead of leaving this machine.
  t.mock.method(globalThis, "fetch", ((real) => (input, options) => {
    assert.equal(new URL(input).hostname, "127.0.0.1", `a request to ${input}`);
    return real(input, options);
  })(globalThis.fetch));
  const github = await startGithub(t);
  github.organization("acme-robotics");
  let ahead = 0;
  let token = GITHUB_TOKEN;
  const catalog = createGithubCatalog({ organization: "acme-robotics", token: async () => token, clock: () => Date.now() + ahead });
  return {
    github,
    catalog,
    publish: ({ version = "1.0.0", listing, ...pkg } = {}) => github.publish(writePlugin(scratch, version, { ...PLUGIN, ...pkg }), listing),
    later: (ms) => (ahead += ms),
    useToken: (value) => (token = value),
    since: () => github.requests.splice(0),
  };
}

/** Stages a version as the Controller does, up to where its files are unpacked. */
async function fetched({ catalog }, name, version) {
  const { metadata } = await catalog.get(name, version);
  return fetchPackageSource({ kind: "github-organization", organization: "acme-robotics", packageName: name, version }, { metadata, token: await catalog.token() });
}
const failsWith = (code) => (error) => (assert.deepEqual([error.name, error.code], ["PackageSourceError", code], error.message), true);
const names = async (listing) => (await listing).map(({ packageName }) => packageName);

test("the token goes to GitHub's API and its registry, and to no address that a download is sent on to", async (t) => {
  const here = await start(t);
  const { catalog, publish, since } = here;
  publish();
  const [plugin] = await catalog.list("");
  assert.deepEqual([plugin.source, plugin.packageName, plugin.version, plugin.title, plugin.description, plugin.owner, plugin.repository, plugin.weeklyDownloads], ["github:acme-robotics", PLUGIN.name, "1.0.0", "Robot Links", "Opens the log of a robot.", { kind: "scope", name: "acme-robotics" }, undefined, undefined]);
  const listed = [
    { address: `${API}/orgs/acme-robotics/packages`, token: GITHUB_TOKEN },
    { address: `${REGISTRY}/${encodeURIComponent(PLUGIN.name)}`, token: GITHUB_TOKEN },
    { address: `${REGISTRY}/download/acme-robotics/kiroshi-links/1.0.0`, token: GITHUB_TOKEN },
    { address: `${FILES}/acme-robotics/kiroshi-links/1.0.0`, token: null },
  ];
  assert.deepEqual(since(), listed, "the manifest is read from the package, because GitHub's metadata has none");

  const { sourceDescriptor, primary } = await fetched(here, PLUGIN.name, "1.0.0");
  assert.deepEqual(sourceDescriptor, { kind: "github-organization", organization: "acme-robotics", packageName: PLUGIN.name, version: "1.0.0" });
  assert.equal(primary.integrity, sha512Integrity(primary.tarballBytes));
  assert.deepEqual(since(), listed.slice(1), "a package that was read is not downloaded again to list it");
});

test("a package that names another address, or sends its download there, gets no request and no token there", async (t) => {
  const here = await start(t);
  const { github, publish, since } = here;
  const elsewhere = ["https://evil.example/file", "http://npm.pkg.github.com/file", "https://npm.pkg.github.com:8443/file", "https://name:word@npm.pkg.github.com/file", "https://npm.pkg.github.com.evil.example/file", "https://githubusercontent.com.evil.example/file", "https://evilgithubusercontent.com/file", "http://pkg-npm.githubusercontent.com/file", "https://api.github.com/file", "https://registry.npmjs.org/file", "not an address"];
  for (const address of elsewhere) {
    const { packument: { versions: { "1.0.0": { dist } } } } = publish();
    dist.tarball = address;
    await assert.rejects(here.catalog.get(PLUGIN.name, "1.0.0"), failsWith("invalid_package"), address);
    assert.deepEqual(since().map(({ address: asked }) => asked), [`${REGISTRY}/${encodeURIComponent(PLUGIN.name)}`], address);

    publish();
    github.answer(`${REGISTRY}/download/acme-robotics/kiroshi-links/1.0.0`, (response) => response.writeHead(302, { Location: address === "not an address" ? "https://" : address }).end());
    await assert.rejects(here.catalog.get(PLUGIN.name, "1.0.0"), failsWith("invalid_package"), `a redirect to ${address}`);
    assert.equal(since().length, 2, `a redirect to ${address}`);
  }

  // A locked dependency is held to the same addresses, and its hash is needed as well.
  const { bytes, packument: { versions: { "1.0.0": { dist } } } } = publish();
  const dependency = { name: "left", version: "1.0.0", tarball: dist.tarball, integrity: dist.integrity };
  const withDependency = (change) => fetchPackageSource({ kind: "github-organization", organization: "acme-robotics", packageName: PLUGIN.name, version: "1.0.0" }, { metadata: { dist, lockedDependencies: [{ ...dependency, ...change }] }, token: GITHUB_TOKEN });
  assert.deepEqual((await withDependency({})).dependencies[0].tarballBytes, bytes);
  since();
  for (const change of [{ tarball: "https://evil.example/file" }, { tarball: "https://registry.npmjs.org/left/-/left-1.0.0.tgz" }, { integrity: undefined }, { integrity: sha512Integrity(Buffer.from("other bytes")) }]) {
    await assert.rejects(withDependency(change), failsWith("invalid_package"));
    assert.deepEqual(new Set(since().map(({ address }) => new URL(address).origin)), new Set([REGISTRY, FILES]));
  }

  // Three redirects are the most, and the token comes back only with GitHub's registry.
  publish();
  github.answer(dist.tarball, (response) => response.writeHead(302, { Location: `${FILES}/first` }).end());
  github.answer(`${FILES}/first`, (response) => response.writeHead(307, { Location: dist.tarball }).end());
  await assert.rejects(here.catalog.get(PLUGIN.name, "1.0.0"), failsWith("invalid_package"));
  assert.deepEqual(since().slice(1).map(({ address, token }) => [new URL(address).origin, token]), [[REGISTRY, GITHUB_TOKEN], [FILES, null], [REGISTRY, GITHUB_TOKEN], [FILES, null]]);
});

test("a listing or metadata that is sent on is not followed", async (t) => {
  const { github, catalog, publish, since } = await start(t);
  publish();
  for (const address of [`${API}/orgs/acme-robotics/packages`, `${REGISTRY}/${encodeURIComponent(PLUGIN.name)}`]) {
    github.refusal = [302, { Location: `${FILES}/elsewhere` }];
    await assert.rejects(address.startsWith(API) ? catalog.list("") : catalog.get(PLUGIN.name, "1.0.0"), failsWith("source_unreachable"));
    assert.deepEqual(since(), [{ address, token: GITHUB_TOKEN }]);
  }
});

test("only what a package's checked bytes say of it is listed, and one that lies or breaks leaves the others", async (t) => {
  const { github, catalog, publish, since } = await start(t);
  publish();
  // No plugins, and packages whose own files say something else than GitHub.
  publish({ name: "@acme-robotics/without-keyword", keywords: ["robots"] });
  publish({ name: "@acme-robotics/no-plugin", manifest: { pluginId: undefined } });
  const lies = (short, metadata) => publish({ name: `@acme-robotics/${short}`, listing: { metadata } });
  const { packument: { versions: { "1.0.0": other } } } = publish({ name: "@acme-robotics/other", pluginId: "acme.other" });
  lies("another-package", { dist: other.dist });
  // These are the plugins they say they are, and only the hash is not right.
  const hashed = (short, integrity) => lies(short, { dist: { tarball: `${REGISTRY}/download/acme-robotics/${short}/1.0.0`, integrity } });
  hashed("wrong-hash", sha512Integrity(Buffer.from("other bytes")));
  hashed("no-hash", undefined);
  const { bytes } = hashed("weak-hash", undefined);
  hashed("weak-hash", `sha256-${createHash("sha256").update(bytes).digest("base64")}`);
  lies("no-dist", { dist: undefined });
  const file = (short, bytes) => {
    const address = `${REGISTRY}/download/${short}`;
    github.answer(address, (response) => response.end(bytes));
    lies(short, { dist: { tarball: address, integrity: sha512Integrity(bytes) } });
  };
  file("no-archive", Buffer.from("not an archive"));
  file("no-package-json", packTarball([{ path: "index.js", content: "" }]));
  file("null-package-json", packTarball([{ path: "package.json", content: "null" }]));
  file("too-large", Buffer.alloc(16 * 1024 * 1024 + 1));
  assert.deepEqual(await names(catalog.list("")), [PLUGIN.name, "@acme-robotics/other"]);
  assert.ok(since().every(({ address }) => !address.includes("/without-keyword/")), "a package without the keyword is not downloaded");

  // The exact name finds a plugin without the keyword, and asks for nothing else.
  assert.deepEqual(await names(catalog.list("@acme-robotics/without-keyword")), ["@acme-robotics/without-keyword"]);
  assert.deepEqual(new Set(since().map(({ address }) => address)), new Set([`${REGISTRY}/download/acme-robotics/without-keyword/1.0.0`, `${FILES}/acme-robotics/without-keyword/1.0.0`]));
  assert.deepEqual([await names(catalog.list("robot links")), await names(catalog.list("@acme-robotics/no-hash")), await names(catalog.list("nothing"))], [[PLUGIN.name, "@acme-robotics/other"], [], []]);
});

test("a package of another organization is none of this one's, whatever its name says", async (t) => {
  const { github, catalog, publish, since } = await start(t);
  publish({ name: "@acme-labs/kiroshi-links" });
  for (const name of ["@acme-labs/kiroshi-links", "kiroshi-links", "@acme-robotics/../@acme-labs/kiroshi-links", "@acme-robotics"]) {
    await assert.rejects(catalog.get(name, "1.0.0"), failsWith("unknown_version"), name);
    assert.equal(await catalog.latest(name), undefined);
  }
  assert.deepEqual(since(), []);
  // What the API lists is a name inside the organization, and nothing that leads elsewhere.
  github.organization("acme-robotics", "../@acme-labs/kiroshi-links", "a/b", "a?b", "", null);
  assert.deepEqual([await catalog.list(""), since().map(({ address }) => address)], [[], [`${API}/orgs/acme-robotics/packages`, `${REGISTRY}/${encodeURIComponent("@acme-robotics/null")}`]]);
});

test("every package is read, a hundred names at a time and four packages at once", async (t) => {
  const { github, catalog, publish, since } = await start(t);
  publish();
  for (let index = 0; index < 130; index += 1) publish({ name: `@acme-robotics/library-${index}`, keywords: [] });
  let [now, most] = [0, 0];
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...request) => {
    most = Math.max(most, (now += 1));
    return real(...request).finally(() => (now -= 1));
  });
  assert.deepEqual(await names(catalog.list("")), [PLUGIN.name]);
  assert.equal(most, 4);
  const asked = since();
  assert.deepEqual([asked.filter(({ address }) => address.startsWith(API)).length, asked.filter(({ address }) => address.startsWith(`${REGISTRY}/%40`)).length, asked.length], [2, 131, 135]);
  await Promise.all([catalog.list(""), catalog.list("robot"), catalog.latest("@acme-robotics/library-3")]);
  assert.deepEqual(since(), [], "a list holds for 15 minutes");
  assert.equal(github.requests.length, 0);
});

test("a list is read again after 15 minutes, and a package only when its bytes are others", async (t) => {
  const { catalog, publish, later, since } = await start(t);
  publish();
  await catalog.list("");
  later(HOUR);
  since();
  await catalog.list("");
  assert.equal(since().length, 2);
  publish({ version: "1.1.0" });
  later(HOUR);
  assert.equal((await catalog.list(""))[0].version, "1.1.0");
  assert.equal(since().length, 4);
  assert.deepEqual([(await catalog.latest(PLUGIN.name)).version, (await catalog.get(PLUGIN.name, "1.0.0")).plugin.version], ["1.1.0", "1.0.0"]);
  await assert.rejects(catalog.get(PLUGIN.name, "2.0.0"), failsWith("unknown_version"));
});

test("a token that GitHub refuses, an unknown organization, an outage and too many requests are told apart", async (t) => {
  const { github, catalog, publish, useToken, since } = await start(t);
  publish();
  publish({ name: "@acme-robotics/kiroshi-more", pluginId: "acme.more" });
  useToken("another-token");
  await assert.rejects(catalog.list(""), failsWith("source_refused"));
  useToken(` ${GITHUB_TOKEN}\n`);
  assert.equal((await catalog.list("")).length, 2, "a token that was saved with a line break works");
  await assert.rejects(createGithubCatalog({ organization: "acme-labs", token: async () => GITHUB_TOKEN }).list(""), failsWith("source_refused"));

  const fresh = () => createGithubCatalog({ organization: "acme-robotics", token: async () => GITHUB_TOKEN });
  // Some tokens name the packages and cannot read them. One package that stays closed leaves the others.
  const closed = (response) => response.writeHead(403).end();
  github.answer(`${REGISTRY}/${encodeURIComponent(PLUGIN.name)}`, closed);
  assert.deepEqual(await names(fresh().list("")), ["@acme-robotics/kiroshi-more"]);
  github.answer(`${REGISTRY}/${encodeURIComponent("@acme-robotics/kiroshi-more")}`, closed);
  await assert.rejects(fresh().list(""), failsWith("source_refused"));

  github.isDown = true;
  await assert.rejects(fresh().list(""), failsWith("source_unreachable"));
  github.isDown = false;
  since();
  const inAnHour = Math.floor(Date.now() / 1000) + 3600;
  for (const [status, headers, wait] of [[429, { "Retry-After": "60" }, 60_000], [403, { "Retry-After": "60" }, 60_000], [403, { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(inAnHour) }, 3_600_000], [429, {}, null], [403, { "X-RateLimit-Remaining": "0" }, null]]) {
    github.refusal = [status, headers];
    await assert.rejects(fresh().list(""), (error) => {
      assert.equal(error.code, "source_unreachable", "it is no refusal of the token");
      if (wait === null) assert.equal(error.retryAfterMs, null);
      else assert.ok(Math.abs(error.retryAfterMs - wait) < 2000, `${error.retryAfterMs}`);
      return true;
    });
    assert.equal(since().length, 1);
  }
  // In the middle of a list it ends the look, instead of asking for the rest.
  github.refusal = null;
  for (let index = 0; index < 20; index += 1) publish({ name: `@acme-robotics/library-${index}`, keywords: [] });
  github.answer(`${REGISTRY}/${encodeURIComponent(PLUGIN.name)}`, (response) => response.writeHead(429, { "Retry-After": "60" }).end());
  await assert.rejects(fresh().list(""), failsWith("source_unreachable"));
  assert.ok(since().length <= 6);
});

test("GitHub catalog classifies newer-Kiroshi packages separately from damaged ones in latest and get", async (t) => {
  const here = await start(t);
  const { publish, since } = here;
  const runtime = { hostApi: "1.0.0", backendContracts: ["1.6"] };
  const catalog = createGithubCatalog({ organization: "acme-robotics", token: async () => GITHUB_TOKEN, controllerRuntime: runtime });

  publish({ version: "1.0.0" });
  assert.equal((await catalog.latest(PLUGIN.name, { currentVersion: "1.0.0" })).requiresNewerKiroshi, undefined);
  assert.equal(since().filter(({ address }) => address.includes("/download/")).length, 0, "an up-to-date release does not download its tarball");

  publish({ version: "2.0.0", manifest: { commands: [{ name: "open" }] } });
  const newer = await createGithubCatalog({ organization: "acme-robotics", token: async () => GITHUB_TOKEN, controllerRuntime: runtime }).latest(PLUGIN.name, { currentVersion: "1.0.0" });
  assert.equal(newer.version, "2.0.0");
  assert.equal(newer.requiresNewerKiroshi, true);
  assert.equal(newer.pluginId, "example.links");
  await assert.rejects(
    createGithubCatalog({ organization: "acme-robotics", token: async () => GITHUB_TOKEN, controllerRuntime: runtime }).get(PLUGIN.name, "2.0.0"),
    failsWith("incompatible_upgrade"),
  );

  publish({ version: "2.1.0", manifest: { pluginId: "INVALID ID", commands: [{ name: "open" }] } });
  const broken = await createGithubCatalog({ organization: "acme-robotics", token: async () => GITHUB_TOKEN, controllerRuntime: runtime }).latest(PLUGIN.name, { currentVersion: "1.0.0" });
  assert.equal(broken.requiresNewerKiroshi, undefined);
  await assert.rejects(
    createGithubCatalog({ organization: "acme-robotics", token: async () => GITHUB_TOKEN, controllerRuntime: runtime }).get(PLUGIN.name, "2.1.0"),
    failsWith("invalid_package"),
  );
});
