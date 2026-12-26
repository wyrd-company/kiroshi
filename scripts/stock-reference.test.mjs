// Tests for scripts/release-input.mjs and the offline parts of scripts/stock-reference.mjs.
// They run against a synthetic upstream repository and need no network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";

import {
  canonicalJson,
  checkBuildInputs,
  checkCapabilities,
  checkDownloadRecord,
  checkDeclaredToolchain,
  checkLocalToolchain,
  checkNoEnvFiles,
  checkReleaseMetadata,
  checkOriginRelative,
  checkTagRevision,
  classifyBuildInputs,
  digestTree,
  findEnvFiles,
  gitEnvironment,
  parseSha256Sums,
  parseUpdateManifest,
  PrerequisiteError,
  probeCapabilities,
  REQUIRED_CAPABILITIES,
  resolveTag,
  runnerEnvironment,
  scanBuildInputsAtCommit,
  scanBuildVariables,
  scanEnvUses,
  validateReleaseInput,
  verifyAsset,
} from "./release-input.mjs";
import { SIGNING_PROTOCOL_SOURCE } from "../packages/service/src/protocol.mjs";

// A devProxy module with every protocol line the Kiroshi service implements.
const SIGNED_DEV_PROXY = `${SIGNING_PROTOCOL_SOURCE.join("\n")}\n`;
const cli = new URL("./stock-reference.mjs", import.meta.url).pathname;
const committedInput = JSON.parse(readFileSync(new URL("../release-inputs/v0.1.18.json", import.meta.url), "utf8"));
const previousInput = JSON.parse(readFileSync(new URL("../release-inputs/v0.1.17.json", import.meta.url), "utf8"));
const legacyInput = JSON.parse(readFileSync(new URL("../release-inputs/v0.1.16.json", import.meta.url), "utf8"));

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
  "packages/shared/src/devProxy.ts": SIGNED_DEV_PROXY,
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
    { "package.json": packageJson, "pnpm-lock.yaml": LOCKFILE, "apps/desktop/src/window/DesktopApplicationMenu.ts": "label: 'Reload'\n", "apps/desktop/src/preload.ts": "\n", "packages/shared/src/devProxy.ts": SIGNED_DEV_PROXY, ...buildFiles },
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
  // Each of these releases starts again from v1.2.3 and adds one thing.
  const fromCleanRelease = (tag, files, message) => {
    git(upstream, "checkout", "-q", "--detach", "v1.2.3");
    commits[tag] = commitFiles(files, message);
    git(upstream, "tag", tag);
  };
  fromCleanRelease("v1.2.6", { "apps/web/.env.production": "VITE_WS_URL=ws://synthetic.example.invalid\n", "apps/web/.env.example": "VITE_WS_URL=\n" }, "commit a workspace env file");
  fromCleanRelease("v1.2.7", { "apps/web/src/alias.ts": "const { VITE_UNCLASSIFIED } = import.meta.env;\nexport { VITE_UNCLASSIFIED };\n" }, "destructure an env read");
  fromCleanRelease("v1.2.8", { "apps/web/src/spread.ts": "export const all = { ...import.meta.env };\n" }, "copy the whole environment");
  fromCleanRelease("v1.2.9", { "apps/web/vite.config.ts": `${buildFiles["apps/web/vite.config.ts"]}export default { envDir: "../.." };\n` }, "move envDir");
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
  test("accepts the committed v0.1.18, v0.1.17 and v0.1.16 inputs", () => {
    assert.deepEqual(validateReleaseInput(committedInput), []);
    assert.deepEqual(validateReleaseInput(previousInput), []);
    assert.deepEqual(validateReleaseInput(legacyInput), []);
  });

  test("accepts a nightly release", () => {
    const nightly = structuredClone(committedInput);
    nightly.tag = "v0.1.17-nightly.20261215.6275";
    nightly.version = nightly.desktop.version = nightly.server.version = nightly.build.environment.APP_VERSION = "0.1.17-nightly.20261215.6275";
    nightly.desktop.assets["linux-x64"].updateManifest = "nightly-linux.yml";
    nightly.desktop.release = nightly.server.release = "https://github.com/pingdotgg/t3code/releases/tag/v0.1.17-nightly.20261215.6275";
    assert.deepEqual(validateReleaseInput(nightly), []);
  });

  test("rejects Desktop and server records from another release", () => {
    const mixed = structuredClone(committedInput);
    mixed.server.release = "https://github.com/pingdotgg/t3code/releases/tag/v0.1.15";
    const problems = validateReleaseInput(mixed).join("\n");
    assert.match(problems, /server\.release must be https:\/\/github\.com\/pingdotgg\/t3code\/releases\/tag\/v0\.1\.18/);
    assert.match(problems, /desktop\.release and server\.release must be the same release page/);
    const fork = structuredClone(committedInput);
    fork.desktop.release = fork.server.release = "https://github.com/example/t3code/releases/tag/v0.1.18";
    assert.match(validateReleaseInput(fork).join("\n"), /desktop\.release must be https:\/\/github\.com\/pingdotgg\/t3code\/releases\/tag\/v0\.1\.18/);
  });

  test("leaves PATH and HOME to the build runner", () => {
    for (const name of ["PATH", "HOME"]) {
      const override = structuredClone(committedInput);
      override.build.environment[name] = "/opt/other";
      assert.match(validateReleaseInput(override).join("\n"), new RegExp(`build\\.environment\\.${name} is set by the build runner`));
      override.build.environment[name] = null;
      assert.match(validateReleaseInput(override).join("\n"), new RegExp(`build\\.environment\\.${name} is set by the build runner`));
    }
    assert.deepEqual(runnerEnvironment({ path: "/runner/bin", home: "/runner/home" }, { PATH: "/other/bin", HOME: "/other", APP_VERSION: "1.2.3" }), {
      APP_VERSION: "1.2.3",
      PATH: "/runner/bin",
      HOME: "/runner/home",
    });
  });

  test("names each invalid field", () => {
    const broken = structuredClone(committedInput);
    broken.commit = "54edf6a";
    broken.version = "0.1.19";
    broken.build.environment.APP_VERSION = "0.1.16";
    broken.build.environment.lowercase = null;
    delete broken.server.assets["linux-x64"].sha256;
    broken.reference = { files: 1, canonicalSha256: "not-a-digest" };
    const problems = validateReleaseInput(broken).join("\n");
    assert.match(problems, /commit must be a full 40-character commit hash/);
    assert.match(problems, /tag v0\.1\.18 must be v followed by version 0\.1\.19/);
    assert.match(problems, /build\.environment\.APP_VERSION must be 0\.1\.19/);
    assert.match(problems, /build\.environment key lowercase/);
    assert.match(problems, /server\.assets\.linux-x64\.sha256 must be a sha256 hex digest/);
    assert.match(problems, /desktop\.version must equal version 0\.1\.19/);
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
    assert.deepEqual(results.map((result) => [result.id, result.missing]), [["desktop-custom-frontend", []], ["signed-frontend-protocol", []]]);
    checkCapabilities(fixtureInput(), results);
  });

  test("name the protocol line a release changed, so a changed proof stops the routine", () => {
    const read = readAt(commits["v1.2.3"]);
    const changed = (path) => (path === "packages/shared/src/devProxy.ts" ? SIGNED_DEV_PROXY.replace('"t3code-frontend-v1"', '"t3code-frontend-v2"').replace("15_000", "5_000") : read(path));
    const results = probeCapabilities(changed);
    assert.deepEqual(results[0].missing, []);
    assert.deepEqual(results[1].missing, [
      'packages/shared/src/devProxy.ts does not contain "export const DESKTOP_FRONTEND_HEARTBEAT_MS = 15_000;"',
      'packages/shared/src/devProxy.ts does not contain "JSON.stringify(["t3code-frontend-v1", challenge, instance, url, status, type, digest]),"',
    ]);
    assert.throws(() => checkCapabilities(fixtureInput(), results), (error) => {
      assert.equal(error.check, "capabilities");
      assert.match(error.message, /v1\.2\.3 \([0-9a-f]{12}\) lacks signed-frontend-protocol: Desktop verifies signed frontend responses with the t3code-frontend-v1 proof/u);
      assert.match(error.message, /packages\/service\/src\/protocol\.mjs/u);
      assert.doesNotMatch(error.message, /desktop-custom-frontend/u);
      return true;
    });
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
    assert.deepEqual([...scanned.variables.keys()].sort(), ["APP_VERSION", "T3CODE_RELAY_URL", "VITE_T3CODE_RELAY_URL", "VITE_WS_URL"]);
    assert.deepEqual(scanned.unrecognized, []);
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
    const gitDir = join(upstream, ".git");
    const envCheck = (tag) => checkNoEnvFiles(fixtureInput({ tag }), { present: findEnvFiles(gitDir, commits[tag], "apps/web"), viteConfig: readAt(commits[tag])("apps/web/vite.config.ts") });
    assert.throws(() => envCheck("v1.2.5"), /\.env is committed/);
    envCheck("v1.2.3");
  });

  test("find the dotenv files Vite loads from the build workspace", () => {
    const gitDir = join(upstream, ".git");
    assert.deepEqual(findEnvFiles(gitDir, commits["v1.2.6"], "apps/web"), ["apps/web/.env.production"]);
    assert.deepEqual(findEnvFiles(gitDir, commits["v1.2.3"], "apps/web"), []);
    assert.throws(
      () => checkNoEnvFiles(fixtureInput({ tag: "v1.2.6" }), { present: findEnvFiles(gitDir, commits["v1.2.6"], "apps/web"), viteConfig: "" }),
      (error) => error.check === "env-files" && /apps\/web\/\.env\.production is committed/.test(error.message),
    );
    assert.throws(() => checkNoEnvFiles(fixtureInput({ tag: "v1.2.9" }), { present: [], viteConfig: 'export default { envDir: "../.." };' }), /sets envDir/);
  });

  test("read destructured names and flag uses the scan cannot list", () => {
    const scan = scanEnvUses(
      "apps/web/src/a.ts",
      [
        'const { VITE_A, VITE_B: renamed, "VITE_C": quoted, VITE_D = "x" } = import.meta.env;',
        "let env = process.env;",
        "env.VITE_E;",
        "Object.assign(process.env, overrides);",
        "const { ...rest } = import.meta.env;",
        "const key = 'VITE_F'; import.meta.env[key];",
        "send(process.env);",
        "forward(env);",
      ].join("\n"),
    );
    assert.deepEqual([...scan.names].sort(), ["VITE_A", "VITE_B", "VITE_C", "VITE_D", "VITE_E"]);
    assert.deepEqual(scan.unrecognized.map((use) => use.line), [5, 6, 7, 8]);
  });

  test("stop on a destructured variable the input does not classify", () => {
    const scanned = scanBuildInputsAtCommit(join(upstream, ".git"), commits["v1.2.7"]);
    assert.throws(() => checkBuildInputs(fixtureInput({ tag: "v1.2.7" }), classifyBuildInputs(scanned, fixtureEnvironment)), /VITE_UNCLASSIFIED \(read in apps\/web\/src\/alias\.ts\)/);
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

  test("reject a GitHub release record for another tag", () => {
    const input = { tag: "v1.2.3" };
    const page = "https://github.com/example/t3code/releases/tag/v1.2.3";
    const asset = (name, tag = "v1.2.3") => ({ name, browser_download_url: `https://github.com/example/t3code/releases/download/${tag}/${name}` });
    checkReleaseMetadata(input, page, { tag_name: "v1.2.3", assets: [asset("a.tar.gz"), asset("SHA256SUMS")] }, ["a.tar.gz", "SHA256SUMS"]);
    assert.throws(() => checkReleaseMetadata(input, page, { tag_name: "v1.2.2", assets: [asset("a.tar.gz")] }, ["a.tar.gz"]), (error) => error.check === "release-record" && /returned release v1\.2\.2/.test(error.message));
    assert.throws(() => checkReleaseMetadata(input, page, { tag_name: "v1.2.3", assets: [asset("a.tar.gz", "v1.2.2")] }, ["a.tar.gz"]), /served from .*\/v1\.2\.2\/a\.tar\.gz/);
    assert.throws(() => checkReleaseMetadata(input, page, { tag_name: "v1.2.3", assets: [] }, ["SHA256SUMS"]), /has no asset SHA256SUMS/);
  });

  test("trust a download record only from a clean checkout at the revision", () => {
    const record = {
      result: "verified",
      tag: committedInput.tag,
      platform: "linux-x64",
      kiroshi: { revision: "a".repeat(40), dirty: false },
      assets: ["desktop", "server"].map((kind) => ({ kind, result: "verified", name: committedInput[kind].assets["linux-x64"].name, local: { sha256: committedInput[kind].assets["linux-x64"].sha256 } })),
    };
    const context = { input: committedInput, revision: "a".repeat(40), platform: "linux-x64" };
    assert.deepEqual(Object.keys(checkDownloadRecord(record, context)).sort(), ["desktop", "server"]);
    const dirty = structuredClone(record);
    dirty.kiroshi.dirty = true;
    assert.throws(() => checkDownloadRecord(dirty, context), (error) => error.check === "download-record" && /checkout with uncommitted changes \(dirty: true\)/.test(error.message));
    const unknown = structuredClone(record);
    delete unknown.kiroshi.dirty;
    assert.throws(() => checkDownloadRecord(unknown, context), /dirty: undefined/);
    assert.throws(() => checkDownloadRecord(record, { ...context, revision: "b".repeat(40) }), /verified at a{40}, not at b{40}/);
    const swapped = structuredClone(record);
    swapped.assets[1].local.sha256 = "0".repeat(64);
    assert.throws(() => checkDownloadRecord(swapped, context), /verified server download is not t3-0\.1\.18-linux-x64\.tar\.gz/);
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

  test("rejects a release that commits a dotenv file the web build loads", () => {
    const result = run(fixtureInput({ tag: "v1.2.6" }));
    assert.equal(result.status, 3);
    assert.match(result.stdout, /FAIL env-files: v1\.2\.6 gives the build values outside the release input/);
    assert.match(result.stderr, /apps\/web\/\.env\.production is committed/);
  });

  test("rejects a destructured variable the input does not classify", () => {
    const result = run(fixtureInput({ tag: "v1.2.7" }));
    assert.equal(result.status, 3);
    assert.match(result.stderr, /VITE_UNCLASSIFIED \(read in apps\/web\/src\/alias\.ts\) has no classification/);
  });

  test("rejects a use of the environment the scan cannot list", () => {
    const result = run(fixtureInput({ tag: "v1.2.8" }));
    assert.equal(result.status, 3);
    assert.match(result.stderr, /apps\/web\/src\/spread\.ts:1 uses the environment in a way the scan cannot list/);
  });

  test("ignores the caller's Git repository variables", () => {
    const decoy = join(work, "decoy");
    mkdirSync(decoy, { recursive: true });
    git(decoy, "init", "-q");
    writeFileSync(join(decoy, "kept.txt"), "kept\n");
    git(decoy, "add", "kept.txt");
    git(decoy, "commit", "-q", "-m", "decoy");
    const before = git(decoy, "for-each-ref");
    const file = join(work, "input-git-env.json");
    writeFileSync(file, JSON.stringify(fixtureInput()));
    const result = spawnSync("node", [cli, "check", "--input", file], {
      encoding: "utf8",
      env: { ...process.env, GIT_DIR: join(decoy, ".git"), GIT_WORK_TREE: decoy, GIT_INDEX_FILE: join(decoy, ".git", "index") },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(decoy, "for-each-ref"), before);
    assert.equal(gitEnvironment({ GIT_DIR: "x", GIT_WORK_TREE: "y", HOME: "h" }).GIT_DIR, undefined);
  });

  test("refuses an input that sets PATH or HOME for the build", () => {
    const withPath = fixtureInput({ environment: { PATH: "/opt/node-24/bin:/usr/bin:/bin" } });
    const checked = run(withPath);
    assert.equal(checked.status, 2);
    assert.match(checked.stderr, /build\.environment\.PATH is set by the build runner and cannot be set by the release input/);
    const file = join(work, "input-home.json");
    const out = join(work, "home-override-out");
    writeFileSync(file, JSON.stringify(fixtureInput({ environment: { HOME: "/tmp/elsewhere" } })));
    const built = spawnSync("node", [cli, "build", "--input", file, "--out", out], { encoding: "utf8" });
    assert.equal(built.status, 2);
    assert.match(built.stderr, /build\.environment\.HOME is set by the build runner/);
    assert.equal(existsSync(out), false);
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

describe("stock-reference desktop command", () => {
  // Serves a synthetic release from a fake fetch, so the command runs offline. RELEASE_MODE
  // makes GitHub's record name another tag or serve the server files from another tag.
  const contents = { desktop: "synthetic desktop 1.2.3", server: "synthetic server 1.2.3" };
  const digest = (text, algorithm = "sha256", encoding = "hex") => createHash(algorithm).update(text).digest(encoding);
  const desktopAsset = { name: "Desktop.AppImage", size: contents.desktop.length, sha256: digest(contents.desktop), sha512: digest(contents.desktop, "sha512", "base64"), updateManifest: "latest-linux.yml" };
  const serverAsset = { name: "server.tar.gz", size: contents.server.length, sha256: digest(contents.server), checksums: "SHA256SUMS" };
  const page = (tag) => `https://github.com/example/t3code/releases/tag/${tag}`;
  const input = (overrides = {}) => ({
    ...fixtureInput(),
    upstream: "https://github.com/example/t3code.git",
    desktop: { version: "1.2.3", release: page("v1.2.3"), assets: { "linux-x64": desktopAsset } },
    server: { version: "1.2.3", release: page("v1.2.3"), assets: { "linux-x64": serverAsset } },
    ...overrides,
  });
  let fake;
  before(() => {
    fake = join(work, "fake-release.mjs");
    writeFileSync(
      fake,
      `const files = ${JSON.stringify({
        "Desktop.AppImage": contents.desktop,
        "latest-linux.yml": `version: 1.2.3\nfiles:\n  - url: Desktop.AppImage\n    sha512: ${desktopAsset.sha512}\n    size: ${desktopAsset.size}\n`,
        "server.tar.gz": contents.server,
        SHA256SUMS: `${serverAsset.sha256}  server.tar.gz\n`,
      })};
import { createHash } from "node:crypto";
const mode = process.env.RELEASE_MODE ?? "good";
globalThis.fetch = async (url) => {
  const address = new URL(url);
  const parts = address.pathname.split("/");
  if (address.hostname === "api.github.com") {
    const tag = parts.at(-1);
    const servedFrom = (name) => (mode === "foreign-url" && !name.startsWith("Desktop") && !name.startsWith("latest") ? "v1.2.2" : tag);
    return Response.json({
      tag_name: mode === "wrong-tag" ? "v1.2.2" : tag,
      assets: Object.entries(files).map(([name, text]) => ({
        name,
        size: Buffer.byteLength(text),
        digest: "sha256:" + createHash("sha256").update(text).digest("hex"),
        browser_download_url: "https://github.com/example/t3code/releases/download/" + servedFrom(name) + "/" + name,
      })),
    });
  }
  globalThis.downloads = (globalThis.downloads ?? 0) + 1;
  return new Response(files[parts.at(-1)] ?? null, { status: files[parts.at(-1)] ? 200 : 404 });
};
`,
    );
  });

  const runDesktop = (releaseInput, mode) => {
    const file = join(work, `desktop-input-${Math.random().toString(36).slice(2)}.json`);
    const out = join(work, `desktop-out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(file, JSON.stringify(releaseInput));
    // PATH holds only Node.js, so the command reads GitHub through the fake fetch, not gh.
    const result = spawnSync(process.execPath, ["--import", fake, cli, "desktop", "--input", file, "--out", out, "--json"], {
      encoding: "utf8",
      env: { PATH: dirname(process.execPath), HOME: work, RELEASE_MODE: mode },
    });
    return { ...result, out, downloaded: existsSync(out) ? readdirSync(out).filter((name) => name !== "desktop.json") : [] };
  };

  test("verifies a release whose records agree", () => {
    const result = runDesktop(input(), "good");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).assets.map((asset) => asset.result), ["verified", "verified"]);
  });

  test("refuses an input that pairs Desktop and server from different releases", () => {
    const mixed = input();
    mixed.server = { ...mixed.server, release: page("v1.2.2") };
    const result = runDesktop(mixed, "good");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /server\.release must be https:\/\/github\.com\/example\/t3code\/releases\/tag\/v1\.2\.3, the release page of v1\.2\.3/);
    assert.match(result.stderr, /desktop\.release and server\.release must be the same release page/);
    assert.deepEqual(result.downloaded, []);
  });

  test("stops before downloading when GitHub's record names another tag", () => {
    const result = runDesktop(input(), "wrong-tag");
    assert.equal(result.status, 3);
    assert.match(result.stderr, /GitHub returned release v1\.2\.2/);
    assert.deepEqual(result.downloaded, []);
  });

  test("stops before downloading server files served from another tag", () => {
    const result = runDesktop(input(), "foreign-url");
    assert.equal(result.status, 3);
    assert.match(result.stderr, /asset server\.tar\.gz is served from https:\/\/github\.com\/example\/t3code\/releases\/download\/v1\.2\.2\/server\.tar\.gz/);
    assert.deepEqual(JSON.parse(result.stdout).assets.map((asset) => asset.kind), ["desktop"]);
    assert.ok(!result.downloaded.includes("server.tar.gz"));
  });
});
