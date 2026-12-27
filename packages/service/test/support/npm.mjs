// npm on a local port, in place of its own address: the packages that `publish` receives, listed and served
// as npm serves them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { packDirectoryToTarball, sha512Integrity } from "../../src/plugins/index.mjs";

const DAY = 86_400_000;

/** What npm answers about the provenance of a version built from `repository`. */
function attestations({ name, version, integrity, repository }) {
  const predicateType = "https://slsa.dev/provenance/v1";
  const statement = {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: `pkg:npm/${name.replace(/^@/u, "%40")}@${version}`, digest: { sha512: Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex") } }],
    predicateType,
    predicate: { buildDefinition: { externalParameters: { workflow: { repository } } } },
  };
  return JSON.stringify({ attestations: [{ predicateType, bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } }] });
}

export async function startNpm(t) {
  const answers = new Map([["/-/v1/search", JSON.stringify({ total: 0, objects: [] })]]);
  const packages = new Map();
  let down = false;
  const server = createServer((request, response) => {
    const answer = answers.get(decodeURIComponent(request.url.split("?")[0]));
    response.writeHead(down ? 503 : answer ? 200 : 404, { "Content-Type": "application/json" }).end(down ? undefined : answer);
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  t.after(() => server.close());
  const { fetch } = globalThis;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const { origin, hostname, pathname, search } = new URL(input);
    if (origin === "https://registry.npmjs.org" || origin === "https://api.npmjs.org") return fetch(`http://127.0.0.1:${server.address().port}${pathname}${search}`, options);
    assert.equal(hostname, "127.0.0.1", "this test reaches no other host");
    return fetch(input, options);
  });
  return {
    /** Whether npm answers. */
    setDown(value) {
      down = value;
    },
    /** Publishes a package folder. `repository` is where its provenance says it was built. */
    publish(directory, { daysAgo = 7, weekly = 0, repository, maintainers } = {}) {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      const { name, version } = manifest;
      const tarball = packDirectoryToTarball(directory);
      const integrity = sha512Integrity(tarball);
      const dist = { tarball: `https://registry.npmjs.org/${name}/-/${version}.tgz`, integrity, ...(repository && { attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } }) };
      answers.set(`/${name}/-/${version}.tgz`, tarball);
      answers.set(`/${name}`, JSON.stringify({ name, "dist-tags": { latest: version }, time: { [version]: new Date(Date.now() - daysAgo * DAY).toISOString() }, ...(maintainers && { maintainers: maintainers.map((maintainer) => ({ name: maintainer })) }), versions: { [version]: { ...manifest, dist } } }));
      if (repository) answers.set(`/-/npm/v1/attestations/${name}@${version}`, attestations({ name, version, integrity, repository }));
      packages.set(name, { package: { name }, downloads: { weekly } });
      answers.set("/-/v1/search", JSON.stringify({ total: packages.size, objects: [...packages.values()] }));
    },
  };
}
