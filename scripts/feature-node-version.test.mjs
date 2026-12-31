import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the Feature defaults to a Node.js version supported by Kiroshi", () => {
  const feature = JSON.parse(read("packaging/devcontainer-feature/src/kiroshi/devcontainer-feature.json"));
  const service = JSON.parse(read("packages/service/package.json"));
  const release = JSON.parse(read("release-inputs/v0.1.18.json"));
  const version = feature.options.nodeVersion.default;
  const minimum = /^>=(\d+\.\d+\.\d+)$/.exec(service.engines.node)?.[1];
  assert.ok(minimum, `Expected a minimum Node.js engine, got ${service.engines.node}`);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const compare = (a, b) => {
    const left = a.split(".").map(Number);
    const right = b.split(".").map(Number);
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
  };
  assert.ok(compare(version, minimum) >= 0, `Feature Node.js ${version} is older than Kiroshi minimum ${minimum}`);
  assert.ok(compare(version, release.toolchain.node) >= 0, `Feature Node.js ${version} is older than the release Node.js ${release.toolchain.node}`);
  const install = read("packaging/devcontainer-feature/src/kiroshi/install.sh");
  assert.equal(/node_version="\$\{NODEVERSION:-(\d+\.\d+\.\d+)\}"/.exec(install)?.[1], version, "install fallback must match the Feature default");
  const guide = read("packaging/devcontainer-feature/src/kiroshi/README.md");
  assert.equal(/\| `nodeVersion` \| string \| `([^`]+)`/.exec(guide)?.[1], version, "guide must match the Feature default");
});
