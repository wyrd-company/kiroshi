// The version range grammar runtime requirements use, against npm's results for the same ranges.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { acceptsVersion, comparePackageVersions, isSameRelease, negotiateVersion, parseRange, satisfiesRange } from "../src/index.ts";

// [version, range, npm's answer], from `semver.satisfies` for release versions.
const CASES: readonly (readonly [string, string, boolean])[] = [
  ["26.14.0", ">=26", true],
  ["25.9.9", ">=26", false],
  ["26.14.0", "26", true],
  ["27.0.0", "26", false],
  ["26.14.0", "26.x", true],
  ["26.14.0", "^26.1.0", true],
  ["27.0.0", "^26.1.0", false],
  ["0.1.9", "^0.1.2", true],
  ["0.2.0", "^0.1.2", false],
  ["0.0.3", "^0.0.3", true],
  ["0.0.4", "^0.0.3", false],
  ["0.0.9", "^0.0", true],
  ["0.1.0", "^0.0", false],
  ["1.2.9", "~1.2.3", true],
  ["1.3.0", "~1.2.3", false],
  ["1.9.0", "~1", true],
  ["2.0.0", "~1", false],
  ["1.0.0", ">=1.0.0 <2.0.0", true],
  ["2.0.0", ">=1.0.0 <2.0.0", false],
  ["1.5.0", ">1.4", true],
  ["1.4.9", ">1.4", false],
  ["1.4.9", "<=1.4", true],
  ["1.5.0", "<=1.4", false],
  ["3.1.0", "1.x || >=3", true],
  ["2.1.0", "1.x || >=3", false],
  ["5.0.0", "*", true],
  ["5.0.0", "", true],
  ["1.2.3", "=1.2.3", true],
  ["1.2.4", "1.2.3", false],
];

describe("version ranges", () => {
  it("agree with npm on release versions", () => {
    for (const [version, range, expected] of CASES) assert.equal(satisfiesRange(version, range), expected, `${version} in ${JSON.stringify(range)}`);
  });

  it("reject forms outside the grammar instead of guessing", () => {
    for (const range of ["1.2.3 - 2.0.0", ">=1.0.0-beta", "latest", "^1.2.3.4", "1.x.3"]) assert.equal(parseRange(range), undefined, range);
    assert.throws(() => satisfiesRange("1.0.0-beta.1", ">=1"));
  });
});

describe("version order", () => {
  it("follows semantic version precedence, prereleases included", () => {
    // The order the semantic versioning specification gives, oldest first.
    const ordered = ["0.9.10", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0", "2.0.0-0", "2.0.0"];
    for (const [index, version] of ordered.entries()) {
      for (const [other, candidate] of ordered.entries()) assert.equal(Math.sign(comparePackageVersions(candidate, version)), Math.sign(other - index), `${candidate} against ${version}`);
    }
    assert.equal(comparePackageVersions("1.0.0+build.2", "1.0.0+build.1"), 0, "other build metadata does not count");
    const again = ["1.0.0", "1.0.0+2", "1.0.0+3", "1.0.0+10", "1.0.1", "1.0.1+2"];
    for (const [index, version] of again.entries()) {
      for (const [other, candidate] of again.entries()) assert.equal(Math.sign(comparePackageVersions(candidate, version)), Math.sign(other - index), `${candidate} against ${version}`);
      assert.equal(satisfiesRange(version, "^1.0.0"), true);
      assert.equal(satisfiesRange(version, "1.0.0"), index < 4);
      assert.equal(isSameRelease(version, "1.0.0"), index < 4);
    }
  });
});

describe("contract versions", () => {
  it("accept the same major version up to the implemented minor", () => {
    assert.equal(acceptsVersion("1.2", "1.0"), true);
    assert.equal(acceptsVersion("1.2", "1.2"), true);
    assert.equal(acceptsVersion("1.2", "1.3"), false);
    assert.equal(acceptsVersion("1.2", "2.0"), false);
    assert.equal(acceptsVersion("1.2", "1"), false);
  });
});

describe("version negotiation", () => {
  it("settles on the earlier minor version of a shared major version", () => {
    assert.equal(negotiateVersion(["1.1"], "1.0"), "1.0", "a newer Controller speaks an older peer's version");
    assert.equal(negotiateVersion(["1.0"], "1.3"), "1.0", "an older Controller speaks its own version to a newer peer");
    assert.equal(negotiateVersion(["1.0"], "1.0"), "1.0");
    assert.equal(negotiateVersion(["1.2", "2.1"], "2.4"), "2.1");
    assert.equal(negotiateVersion(["1.0"], "2.0"), undefined, "no shared major version");
    assert.equal(negotiateVersion(["1.0"], "one"), undefined);
  });
});
