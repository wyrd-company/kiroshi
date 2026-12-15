// Tests for scripts/release-input.mjs and the offline parts of scripts/stock-reference.mjs.
// They run against a synthetic upstream repository and need no network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";

import {
  canonicalJson,
  checkBuildInputs,
  checkCapabilities,
  checkDeclaredToolchain,
  checkLocalToolchain,
  checkNoEnvFiles,
  checkOriginRelative,
  checkTagRevision,
  classifyBuildInputs,
  digestTree,
  parseSha256Sums,
  parseUpdateManifest,
  PrerequisiteError,
  probeCapabilities,
  REQUIRED_CAPABILITIES,
  resolveTag,
  scanBuildInputsAtCommit,
  scanBuildVariables,
  validateReleaseInput,
  verifyAsset,
} from "./release-input.mjs";

const cli = new URL("./stock-reference.mjs", import.meta.url).pathname;
const committedInput = JSON.parse(readFileSync(new URL("../release-inputs/v0.1.16.json", import.meta.url), "utf8"));

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const LOCKFILE = "lockfileVersion: '9.0'\n";
const capabilityFiles = {
  "apps/desktop/src/app/DesktopCustomFrontend.ts": "export {};\n",
  "apps/desktop/src/electron/FrontendServer.ts": "export {};\n",
  "apps/desktop/src/window/DesktopApplicationMenu.ts": 'label: m(msg("Use Custom Frontend…")),\n',
  "apps/desktop/src/preload.ts": "restoreBundledFrontend: () => {},\n",
  "packages/shared/src/devProxy.ts": "export {};\n",
  "apps/web/vite/desktopFrontend.ts": "export {};\n",
};
const buildFiles = {
  "apps/web/vite.config.ts": 'const v = process.env.APP_VERSION?.trim();\nconst r = repoEnv.VITE_T3CODE_RELAY_URL;\nconst d = import.meta.env.DEV;\n',
  "apps/web/src/main.ts": 'export const url = import.meta.env.VITE_WS_URL;\n',
  "apps/web/src/main.test.ts": "process.env.ONLY_IN_TESTS;\n",
  "scripts/lib/public-config.ts": 'firstNonEmpty(sources, "T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL");\n',
};
const fixtureEnvironment = { APP_VERSION: "1.2.3", T3CODE_RELAY_URL: null, VITE_T3CODE_RELAY_URL: null, VITE_WS_URL: null };

let work;
let upstream;
const commits = {};

function commitFiles(files, message) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(upstream, path)), { recursive: true });
    writeFileSync(join(upstream, path), text);
  }
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", message);
  return git(upstream, "rev-parse", "HEAD");
}

function fixtureInput(overrides = {}) {
  const tag = overrides.tag ?? "v1.2.3";
  const commit = overrides.commit ?? commits[tag];
  return {
    schema: 1,
    upstream,
    tag,
    commit,
    tree: overrides.tree ?? git(upstream, "rev-parse", `${commit}^{tree}`),
    version: tag.slice(1),
    toolchain: { node: process.versions.node, packageManager: "pnpm@12.26.0" },
    lockfile: { path: "pnpm-lock.yaml", sha256: createHash("sha256").update(LOCKFILE).digest("hex") },
    desktop: {
      version: tag.slice(1),
      release: `https://github.com/example/t3code/releases/tag/${tag}`,
      assets: { "linux-x64": { name: "Desktop.AppImage", size: 3, sha256: "0".repeat(64), sha512: `${"A".repeat(86)}==`, updateManifest: "latest-linux.yml" } },
    },
    server: {
      version: tag.slice(1),
      release: `https://github.com/example/t3code/releases/tag/${tag}`,
      assets: { "linux-x64": { name: "server.tar.gz", size: 3, sha256: "0".repeat(64), checksums: "SHA256SUMS" } },
    },
    build: { workspace: "apps/web", environment: { ...fixtureEnvironment, APP_VERSION: tag.slice(1), ...overrides.environment } },
  };
}

before(() => {
  work = mkdtempSync(join(tmpdir(), "stock-reference-test-"));
  upstream = join(work, "upstream");
  mkdirSync(upstream);
  git(upstream, "init", "-q");
  const packageJson = JSON.stringify({ engines: { node: process.versions.node }, packageManager: "pnpm@12.26.0" });
  // A release from before custom frontends: the Desktop menu has no picker.
  commits["v1.2.2"] = commitFiles(
    { "package.json": packageJson, "pnpm-lock.yaml": LOCKFILE, "apps/desktop/src/window/DesktopApplicationMenu.ts": "label: 'Reload'\n", "apps/desktop/src/preload.ts": "\n", "packages/shared/src/devProxy.ts": "export {};\n", ...buildFiles },
    "old release",
  );
  git(upstream, "tag", "v1.2.2");
  commits["v1.2.3"] = commitFiles(capabilityFiles, "add custom frontends");
  git(upstream, "tag", "-a", "-m", "annotated release", "v1.2.3");
  // A commit with the same tree as v1.2.3, so only the commit tells them apart.
  git(upstream, "commit", "-q", "--allow-empty", "-m", "same tree as v1.2.3");
  commits.sameTree = git(upstream, "rev-parse", "HEAD");
  commits["v1.2.4"] = commitFiles({ "apps/web/src/extra.ts": "export const x = process.env.NEW_BUILD_INPUT;\n" }, "read a new variable");
  git(upstream, "tag", "v1.2.4");
  commits["v1.2.5"] = commitFiles({ ".env": "VITE_WS_URL=ws://example.invalid\n" }, "commit an env file");
  git(upstream, "tag", "v1.2.5");
});

after(() => rmSync(work, { recursive: true, force: true }));

const readAt = (commit) => (path) => {
  try {
    return execFileSync("git", ["show", `${commit}:${path}`], { cwd: upstream, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
};

describe("release input validation", () => {
  test("accepts the committed v0.1.16 input", () => {
    assert.deepEqual(validateReleaseInput(committedInput), []);
  });

  test("accepts a nightly release", () => {
    const nightly = structuredClone(committedInput);
    nightly.tag = "v0.1.17-nightly.20261215.6275";
    nightly.version = nightly.desktop.version = nightly.server.version = nightly.build.environment.APP_VERSION = "0.1.17-nightly.20261215.6275";
    nightly.desktop.assets["linux-x64"].updateManifest = "nightly-linux.yml";
    assert.deepEqual(validateReleaseInput(nightly), []);
  });

  test("names each invalid field", () => {
    const broken = structuredClone(committedInput);
    broken.commit = "64fe9a6";
    broken.version = "0.1.17";
    broken.build.environment.APP_VERSION = "0.1.15";
    broken.build.environment.lowercase = null;
    delete broken.server.assets["linux-x64"].sha256;
    broken.reference.canonicalSha256 = "not-a-digest";
    const problems = validateReleaseInput(broken).join("\n");
    assert.match(problems, /commit must be a full 40-character commit hash/);
    assert.match(problems, /tag v0\.1\.16 must be v followed by version 0\.1\.17/);
    assert.match(problems, /build\.environment\.APP_VERSION must be 0\.1\.17/);
    assert.match(problems, /build\.environment key lowercase/);
    assert.match(problems, /server\.assets\.linux-x64\.sha256 must be a sha256 hex digest/);
    assert.match(problems, /desktop\.version must equal version 0\.1\.17/);
    assert.match(problems, /reference\.canonicalSha256 must be a sha256 hex digest/);
  });
});

describe("tag and revision", () => {
  test("peels an annotated tag to its commit", () => {
    assert.equal(resolveTag(upstream, "v1.2.3"), commits["v1.2.3"]);
    assert.equal(resolveTag(upstream, "v9.9.9"), null);
  });

  test("rejects a tag that resolves to another commit", () => {
    const input = fixtureInput({ commit: commits["v1.2.2"] });
    assert.throws(() => checkTagRevision(input, resolveTag(upstream, "v1.2.3")), (error) => {
      assert.ok(error instanceof PrerequisiteError);
      assert.equal(error.check, "tag-revision");
      assert.match(error.message, new RegExp(`v1\\.2\\.3 resolves to ${commits["v1.2.3"]}.*expects ${commits["v1.2.2"]}`));
      return true;
    });
  });

  test("rejects a missing tag", () => {
    assert.throws(() => checkTagRevision(fixtureInput(), null), /does not exist/);
  });
});

describe("capabilities", () => {
  test("pass when every probe matches", () => {
    const results = probeCapabilities(readAt(commits["v1.2.3"]));
    assert.deepEqual(results.map((result) => result.missing), [[]]);
    checkCapabilities(fixtureInput(), results);
  });

  test("name the missing capability and each failed probe", () => {
    const input = fixtureInput({ tag: "v1.2.2" });
    const results = probeCapabilities(readAt(commits["v1.2.2"]));
    assert.throws(() => checkCapabilities(input, results), (error) => {
      assert.equal(error.check, "capabilities");
      assert.match(error.message, /v1\.2\.2 \([0-9a-f]{12}\) lacks desktop-custom-frontend/);
      assert.match(error.message, /DesktopCustomFrontend\.ts is absent/);
      assert.match(error.message, /DesktopApplicationMenu\.ts does not contain "Use Custom Frontend…"/);
      assert.match(error.message, new RegExp(`added it in ${REQUIRED_CAPABILITIES[0].introducedIn.slice(0, 10)}`));
      return true;
    });
  });
});

describe("build inputs", () => {
  test("finds each way the build reads a variable", () => {
    const text = [
      "process.env.A_ONE",
      "process.env?.A_TWO",
      'process.env["A_THREE"]',
      "import.meta.env.A_FOUR",
      "import.meta.env.MODE",
      "repoEnv.A_FIVE?.trim()",
      "baseEnv.A_SIX",
    ].join("\n");
    assert.deepEqual([...scanBuildVariables("apps/web/src/a.ts", text)].sort(), ["A_FIVE", "A_FOUR", "A_ONE", "A_SIX", "A_THREE", "A_TWO"]);
    assert.deepEqual([...scanBuildVariables("scripts/lib/public-config.ts", 'f(s, "T3CODE_X", "VITE_Y");')].sort(), ["T3CODE_X", "VITE_Y"]);
  });

  test("ignores test files and classifies every variable", () => {
    const scanned = scanBuildInputsAtCommit(join(upstream, ".git"), commits["v1.2.3"]);
    assert.deepEqual([...scanned.keys()].sort(), ["APP_VERSION", "T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL", "VITE_WS_URL"]);
    const classification = classifyBuildInputs(scanned, { ...fixtureEnvironment, NODE_ENV: null });
    assert.deepEqual(classification.set, { APP_VERSION: "1.2.3" });
    assert.deepEqual(classification.unset, ["T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL", "VITE_WS_URL"]);
    assert.deepEqual(classification.notRead, ["NODE_ENV"]);
    checkBuildInputs(fixtureInput(), classification);
  });

  test("stop on a variable the input does not classify", () => {
    const scanned = scanBuildInputsAtCommit(join(upstream, ".git"), commits["v1.2.4"]);
    const classification = classifyBuildInputs(scanned, fixtureEnvironment);
    assert.throws(() => checkBuildInputs(fixtureInput({ tag: "v1.2.4" }), classification), /NEW_BUILD_INPUT \(read in apps\/web\/src\/extra\.ts\)/);
  });

  test("stop when the release commits an env file", () => {
    assert.throws(() => checkNoEnvFiles(fixtureInput({ tag: "v1.2.5" }), readAt(commits["v1.2.5"])), /commits \.env/);
    checkNoEnvFiles(fixtureInput(), readAt(commits["v1.2.3"]));
  });
});

describe("toolchain", () => {
  test("compares the declared toolchain and lockfile", () => {
    const input = fixtureInput();
    checkDeclaredToolchain(input, { packageJson: JSON.stringify({ engines: { node: input.toolchain.node }, packageManager: "pnpm@12.26.0" }), lockfile: LOCKFILE });
    assert.throws(
      () => checkDeclaredToolchain(input, { packageJson: JSON.stringify({ engines: { node: "1.0.0" }, packageManager: "pnpm@1.0.0" }), lockfile: "changed\n" }),
      (error) => /engines\.node is 1\.0\.0/.test(error.message) && /packageManager is pnpm@1\.0\.0/.test(error.message) && /pnpm-lock\.yaml sha256 is/.test(error.message),
    );
  });

  test("compares the running toolchain", () => {
    const input = fixtureInput();
    checkLocalToolchain(input, { nodeVersion: process.version, pnpmVersion: "12.26.0" });
    assert.throws(() => checkLocalToolchain(input, { nodeVersion: "v1.0.0" }), /Node\.js is v1\.0\.0/);
    assert.throws(() => checkLocalToolchain(input, { nodeVersion: process.version, pnpmVersion: "12.29.0" }), /pnpm resolves to 12\.29\.0/);
  });
});

describe("outputs and downloads", () => {
  test("accept origin-relative asset URLs only", () => {
    assert.deepEqual(checkOriginRelative('<script src="/assets/a.js"></script><link href="/assets/a.css"><a href="#x">'), []);
    assert.equal(checkOriginRelative('<script src="assets/a.js"></script><link href="https://cdn.example/a.css">').length, 2);
  });

  test("digest a tree in sha256sum format", async () => {
    const dir = join(work, "tree");
    mkdirSync(join(dir, "b"), { recursive: true });
    writeFileSync(join(dir, "b", "x.txt"), "x");
    writeFileSync(join(dir, "a.txt"), "a");
    const tree = await digestTree(dir);
    assert.deepEqual(tree.files.map((file) => file.path), ["a.txt", "b/x.txt"]);
    assert.equal(tree.listing.split("\n")[0], `${createHash("sha256").update("a").digest("hex")}  a.txt`);
    assert.equal(tree.sha256, createHash("sha256").update(tree.listing).digest("hex"));
  });

  test("give order-unstable build manifests a canonical digest", async () => {
    const one = join(work, "manifest-one");
    const two = join(work, "manifest-two");
    for (const [dir, text] of [[one, '{"b":{"y":1,"x":2},"a":[3,{"d":4,"c":5}]}'], [two, '{"a":[3,{"c":5,"d":4}],"b":{"x":2,"y":1}}']]) {
      mkdirSync(join(dir, ".vite"), { recursive: true });
      writeFileSync(join(dir, ".vite", "manifest.json"), text);
      writeFileSync(join(dir, "index.html"), "<html></html>");
    }
    const [first, second] = [await digestTree(one), await digestTree(two)];
    assert.notEqual(first.sha256, second.sha256);
    assert.equal(first.canonicalSha256, second.canonicalSha256);
    assert.equal(canonicalJson('{"b":1,"a":[{"d":1,"c":2}]}'), '{"a":[{"c":2,"d":1}],"b":1}');
    writeFileSync(join(two, "index.html"), "<html>changed</html>");
    assert.notEqual((await digestTree(two)).canonicalSha256, first.canonicalSha256);
  });

  test("read published checksums", () => {
    const manifest = "version: 1.2.3\nfiles:\n  - url: A.AppImage\n    sha512: abc==\n    size: 12\n  - url: a.deb\n    sha512: def==\npath: A.AppImage\nsha512: abc==\nreleaseDate: '2026-12-12T11:56:38.096Z'\n";
    assert.deepEqual(parseUpdateManifest(manifest), { version: "1.2.3", files: [{ name: "A.AppImage", sha512: "abc==", size: 12 }, { name: "a.deb", sha512: "def==" }] });
    assert.equal(parseSha256Sums(`${"1".repeat(64)}  t3.tar.gz\n`).get("t3.tar.gz"), "1".repeat(64));
  });

  describe("verify a download before it is installed", () => {
    const sha256 = "1".repeat(64);
    const sha512 = `${"B".repeat(86)}==`;
    const desktopRelease = { version: "1.2.3" };
    const desktopAsset = { name: "A.AppImage", size: 3, sha256, sha512, updateManifest: "latest-linux.yml" };
    const github = { size: 3, digest: `sha256:${sha256}` };
    const manifest = { version: "1.2.3", entry: { sha512, size: 3 } };
    const actual = { size: 3, sha256, sha512 };

    test("accepts a Desktop installer every record agrees on", () => {
      verifyAsset("desktop", desktopRelease, desktopAsset, { github, manifest }, actual);
    });

    test("rejects a Desktop installer that differs from GitHub's digest", () => {
      assert.throws(
        () => verifyAsset("desktop", desktopRelease, desktopAsset, { github: { ...github, digest: `sha256:${"2".repeat(64)}` }, manifest }, actual),
        (error) => error.check === "desktop-download" && /GitHub release asset digest says 2{64}/.test(error.message) && /do not install it/.test(error.message),
      );
    });

    test("rejects a Desktop installer the update manifest does not list or lists for another version", () => {
      assert.throws(() => verifyAsset("desktop", desktopRelease, desktopAsset, { github, manifest: { version: "1.2.4", entry: null } }, actual), (error) =>
        /version is 1\.2\.4, the release says 1\.2\.3/.test(error.message) && /latest-linux\.yml does not list its sha512/.test(error.message),
      );
      assert.throws(() => verifyAsset("desktop", desktopRelease, desktopAsset, { github, manifest: { ...manifest, entry: { sha512, size: 4 } } }, actual), /size is 3, latest-linux\.yml says 4/);
    });

    test("rejects a server archive that SHA256SUMS does not confirm", () => {
      const serverAsset = { name: "t3.tar.gz", size: 3, sha256, checksums: "SHA256SUMS" };
      verifyAsset("server", { version: "1.2.3" }, serverAsset, { github, sums: sha256 }, actual);
      assert.throws(() => verifyAsset("server", { version: "1.2.3" }, serverAsset, { github, sums: undefined }, actual), /SHA256SUMS does not list its sha256/);
      assert.throws(() => verifyAsset("server", { version: "1.2.3" }, serverAsset, { github: undefined, sums: sha256 }, actual), /GitHub release asset does not list its size/);
    });
  });
});

describe("stock-reference check command", () => {
  const run = (input, ...args) => {
    const file = join(work, `input-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(input));
    const result = spawnSync("node", [cli, "check", "--input", file, ...args], { encoding: "utf8" });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  test("passes a release with every prerequisite", () => {
    const result = run(fixtureInput());
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /PASS tag-revision/);
    assert.match(result.stdout, /PASS capabilities: desktop-custom-frontend present/);
    assert.match(result.stdout, /PASS build-inputs: 4 variables read, 1 set, 3 unset/);
  });

  test("rejects a release without custom frontends before building", () => {
    const result = run(fixtureInput({ tag: "v1.2.2" }));
    assert.equal(result.status, 3);
    assert.match(result.stdout, /FAIL capabilities: v1\.2\.2 .* lacks desktop-custom-frontend/);
  });

  test("rejects a tag that names another commit", () => {
    const result = run(fixtureInput({ commit: commits.sameTree }));
    assert.equal(result.status, 3);
    assert.match(result.stdout, new RegExp(`FAIL tag-revision: Tag v1\\.2\\.3 resolves to ${commits["v1.2.3"]} .* expects ${commits.sameTree}`));
  });

  test("rejects a tree that differs from the input", () => {
    const result = run(fixtureInput({ tree: "0".repeat(40) }));
    assert.equal(result.status, 3);
    assert.match(result.stdout, /FAIL tag-revision: Commit [0-9a-f]{40} has tree/);
  });

  test("reports JSON on request", () => {
    const result = run(fixtureInput({ tag: "v1.2.4" }), "--json");
    assert.equal(result.status, 3);
    const report = JSON.parse(result.stdout);
    assert.equal(report.result, "rejected");
    assert.equal(report.prerequisites.at(-1).check, "build-inputs");
  });

  test("refuses an invalid input and unknown options with usage errors", () => {
    assert.equal(run({ ...fixtureInput(), commit: "abc" }).status, 2);
    assert.equal(run(fixtureInput(), "--bogus").status, 2);
    assert.equal(spawnSync("node", [cli, "--help"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("node", [cli], { encoding: "utf8" }).status, 2);
  });

  test("build refuses a directory that is not empty", () => {
    const out = join(work, "not-empty");
    mkdirSync(out);
    writeFileSync(join(out, "keep"), "");
    const file = join(work, "input-build.json");
    writeFileSync(file, JSON.stringify(fixtureInput()));
    const result = spawnSync("node", [cli, "build", "--input", file, "--out", out], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /is not empty/);
  });
});
