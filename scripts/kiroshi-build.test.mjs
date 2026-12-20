// Tests for scripts/kiroshi-build.mjs and the Kiroshi change set, against a synthetic upstream.
// They need no network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";

import { planChangeSet, validateChangeSet } from "./change-set.mjs";
import { identityFiles, noticeText } from "./identity.mjs";
import changeSet from "../derivation/change-set.mjs";
import { SIGNING_PROTOCOL_SOURCE } from "../packages/service/src/protocol.mjs";

const cli = new URL("./kiroshi-build.mjs", import.meta.url).pathname;
const kiroshiRoot = new URL("..", import.meta.url).pathname;

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const LOCKFILE = "lockfileVersion: '9.0'\n";
// A devProxy module with every protocol line the Kiroshi service implements.
const SIGNED_DEV_PROXY = `${SIGNING_PROTOCOL_SOURCE.join("\n")}\n`;
const releaseFiles = {
  "package.json": JSON.stringify({ engines: { node: process.versions.node }, packageManager: "pnpm@12.26.0" }),
  "pnpm-lock.yaml": LOCKFILE,
  LICENSE: "MIT License\n\nCopyright (c) Synthetic\n",
  "apps/desktop/src/app/DesktopCustomFrontend.ts": "export {};\n",
  "apps/desktop/src/electron/FrontendServer.ts": "export {};\n",
  "apps/desktop/src/window/DesktopApplicationMenu.ts": 'label: m(msg("Use Custom Frontend…")),\n',
  "apps/desktop/src/preload.ts": "restoreBundledFrontend: () => {},\n",
  "packages/shared/src/devProxy.ts": SIGNED_DEV_PROXY,
  "apps/web/vite/desktopFrontend.ts": "export {};\n",
  "apps/web/vite.config.ts": "const v = process.env.APP_VERSION;\n",
  "apps/web/index.html": "<title>Stock</title>\n<body></body>\n",
  "apps/web/src/bootstrap.ts": 'import { a } from "./a";\n\nexport const boot = start();\n',
};

// A change set shaped like the real one: an edit, an extension point, a copied tree and the notice.
const syntheticChangeSet = (anchor = "export const boot = start();\n") => `export default {
  schema: 1,
  changes: [
    { id: "runtime/host", purpose: "runtime", reason: "test", kind: "copy-tree", from: "derivation/web/kiroshi", to: "apps/web/src/kiroshi/host" },
    { id: "runtime/start", purpose: "runtime", reason: "test", kind: "edit", file: "apps/web/src/bootstrap.ts", anchor: ${JSON.stringify(anchor)}, mode: "after", text: "startKiroshi(boot);\\n" },
    { id: "sidebar/widget", purpose: "extension-point", reason: "test", kind: "edit", file: "apps/web/index.html", anchor: "<body>", mode: "after", text: "<!-- widget -->", point: "sidebar-widget", contractVersion: "1.0" },
    { id: "identity/title", purpose: "identity", reason: "test", kind: "edit", file: "apps/web/index.html", anchor: "<title>Stock</title>", mode: "replace", text: "<title>Kiroshi</title>" },
    { id: "notice/file", purpose: "notice", reason: "test", kind: "generate", to: "apps/web/public/NOTICE.txt", generator: "notice" },
  ],
};
`;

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

function fixtureInput(tag = "v2.0.0") {
  const commit = commits[tag];
  return {
    schema: 1,
    upstream,
    tag,
    commit,
    tree: git(upstream, "rev-parse", `${commit}^{tree}`),
    version: tag.slice(1),
    toolchain: { node: process.versions.node, packageManager: "pnpm@12.26.0" },
    lockfile: { path: "pnpm-lock.yaml", sha256: createHash("sha256").update(LOCKFILE).digest("hex") },
    desktop: { version: tag.slice(1), release: `https://github.com/example/t3code/releases/tag/${tag}`, assets: { "linux-x64": { name: "Desktop.AppImage", size: 3, sha256: "0".repeat(64), sha512: `${"A".repeat(86)}==`, updateManifest: "latest-linux.yml" } } },
    server: { version: tag.slice(1), release: `https://github.com/example/t3code/releases/tag/${tag}`, assets: { "linux-x64": { name: "server.tar.gz", size: 3, sha256: "0".repeat(64), checksums: "SHA256SUMS" } } },
    build: { workspace: "apps/web", environment: { APP_VERSION: tag.slice(1) } },
  };
}

function writeTemp(name, text) {
  const file = join(work, `${Math.random().toString(36).slice(2)}-${name}`);
  writeFileSync(file, text);
  return file;
}

const reviewList = (occurrences = []) => writeTemp("branding-review.json", JSON.stringify({ reasons: {}, occurrences }));

function run(command, input, ...args) {
  const review = args.includes("--branding-review") ? [] : ["--branding-review", reviewList()];
  const result = spawnSync("node", [cli, command, "--input", writeTemp("input.json", JSON.stringify(input)), ...review, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

before(() => {
  work = mkdtempSync(join(tmpdir(), "kiroshi-build-test-"));
  upstream = join(work, "upstream");
  mkdirSync(upstream);
  git(upstream, "init", "-q");
  commits["v2.0.0"] = commitFiles(releaseFiles, "release");
  git(upstream, "tag", "v2.0.0");
  // The next release moves the start call and declares the bootstrap twice.
  commits["v2.1.0"] = commitFiles({ "apps/web/src/bootstrap.ts": 'import { a } from "./a";\n\nexport const boot = begin();\nexport const boot = start();\nexport const boot = start();\n', "apps/web/index.html": "<title>Stock</title>\n<main></main>\n" }, "move things");
  git(upstream, "tag", "v2.1.0");
  // A release whose web app names T3 Code in a new place, and in a comment and a test.
  git(upstream, "checkout", "-q", "--detach", "v2.0.0");
  commits["v2.2.0"] = commitFiles({ "apps/web/src/Banner.tsx": '// T3 Code comment\nexport const banner = "Welcome to T3 Code";\n', "apps/web/src/Banner.test.tsx": 'it("says T3 Code", () => {});\n' }, "add a banner");
  git(upstream, "tag", "v2.2.0");
});

after(() => rmSync(work, { recursive: true, force: true }));

describe("kiroshi-build check", () => {
  test("passes when every location occurs once, and repeats the same source difference", () => {
    const changeSetFile = writeTemp("change-set.mjs", syntheticChangeSet());
    const first = run("check", fixtureInput(), "--change-set", changeSetFile, "--json");
    assert.equal(first.status, 0, first.stderr);
    const second = run("check", fixtureInput(), "--change-set", changeSetFile, "--json");
    const [a, b] = [JSON.parse(first.stdout), JSON.parse(second.stdout)];
    assert.equal(a.result, "passed");
    assert.deepEqual(
      a.integration.changes.map((change) => [change.id, change.result]),
      ["runtime/host", "runtime/start", "sidebar/widget", "identity/title", "notice/file"].map((id) => [id, "applied"]),
    );
    assert.equal(a.sourceDifference.tree, b.sourceDifference.tree, "the same input and change set give the same changed tree");
    assert.equal(a.sourceDifference.patchSha256, b.sourceDifference.patchSha256);
    assert.deepEqual(
      a.sourceDifference.files.filter((file) => !file.path.startsWith("apps/web/src/kiroshi/")).map((file) => [file.path, file.change]),
      [
        ["apps/web/index.html", "modified"],
        ["apps/web/public/NOTICE.txt", "added"],
        ["apps/web/src/bootstrap.ts", "modified"],
      ],
    );
  });

  test("names the change, extension point, file and reason for each failed location, and builds nothing", () => {
    const changeSetFile = writeTemp("change-set.mjs", syntheticChangeSet());
    const result = run("check", fixtureInput("v2.1.0"), "--change-set", changeSetFile);
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stdout, /FAIL change runtime\/start \(apps\/web\/src\/bootstrap\.ts\): ambiguous-anchor/);
    assert.match(result.stdout, /runtime\/start \(apps\/web\/src\/bootstrap\.ts\): ambiguous-anchor: the anchor "export const boot = start\(\);" occurs 2 times/);
    assert.match(result.stdout, /sidebar\/widget \(extension point sidebar-widget, apps\/web\/index\.html\): missing-anchor/);
    assert.match(result.stdout, /rejected: v2\.1\.0/);
  });

  test("rejects an integration edit for a contract version the runtime does not support", () => {
    const changeSetFile = writeTemp("change-set.mjs", syntheticChangeSet().replace('contractVersion: "1.0"', 'contractVersion: "2.0"'));
    const result = run("check", fixtureInput(), "--change-set", changeSetFile);
    assert.equal(result.status, 4);
    assert.match(result.stdout, /sidebar\/widget \(extension point sidebar-widget, apps\/web\/index\.html\): incompatible-contract-version/);
  });

  test("rejects an invalid change set as invalid usage", () => {
    const changeSetFile = writeTemp("change-set.mjs", syntheticChangeSet().replace('reason: "test", kind: "copy-tree"', 'kind: "copy-tree"'));
    const result = run("check", fixtureInput(), "--change-set", changeSetFile);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /runtime\/host: reason must say why the change exists/);
  });
});

describe("kiroshi-build branding review", () => {
  test("fails on a new line that names T3 Code and on a reviewed line that is gone, and passes once reviewed", () => {
    const changeSetFile = writeTemp("change-set.mjs", syntheticChangeSet());
    const fresh = run("check", fixtureInput("v2.2.0"), "--change-set", changeSetFile);
    assert.equal(fresh.status, 1, fresh.stderr);
    assert.match(fresh.stdout, /FAIL branding: 1 lines name T3 Code, 1 unreviewed, 0 stale/);
    assert.match(fresh.stdout, /unreviewed apps\/web\/src\/Banner\.tsx: export const banner = "Welcome to T3 Code";/);
    const line = { file: "apps/web/src/Banner.tsx", text: 'export const banner = "Welcome to T3 Code";', reason: "test" };
    const reviewed = run("check", fixtureInput("v2.2.0"), "--change-set", changeSetFile, "--branding-review", reviewList([line]));
    assert.equal(reviewed.status, 0, reviewed.stdout);
    assert.match(reviewed.stdout, /PASS branding: 1 lines name T3 Code, 0 unreviewed, 0 stale/);
    const stale = run("check", fixtureInput(), "--change-set", changeSetFile, "--branding-review", reviewList([line]));
    assert.equal(stale.status, 1);
    assert.match(stale.stdout, /stale apps\/web\/src\/Banner\.tsx: export const banner = "Welcome to T3 Code";/);
  });
});

describe("kiroshi-build apply", () => {
  const clone = (tag) => {
    const checkout = join(work, `checkout-${Math.random().toString(36).slice(2)}`);
    git(work, "clone", "-q", upstream, checkout);
    git(checkout, "checkout", "-q", "--detach", tag);
    return checkout;
  };

  test("applies once to a clean checkout and refuses to add to an applied one", () => {
    const checkout = clone("v2.0.0");
    const changeSetFile = writeTemp("change-set.mjs", syntheticChangeSet());
    const first = run("apply", fixtureInput(), "--checkout", checkout, "--change-set", changeSetFile);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(readFileSync(join(checkout, "apps/web/src/bootstrap.ts"), "utf8"), 'import { a } from "./a";\n\nexport const boot = start();\nstartKiroshi(boot);\n');
    assert.match(readFileSync(join(checkout, "apps/web/public/NOTICE.txt"), "utf8"), /MIT License\n\nCopyright \(c\) Synthetic/);
    const again = run("apply", fixtureInput(), "--checkout", checkout, "--change-set", changeSetFile);
    assert.equal(again.status, 3);
    assert.match(again.stderr, /has changes, so applying the change set again would add to them/);
    assert.equal(readFileSync(join(checkout, "apps/web/src/bootstrap.ts"), "utf8"), 'import { a } from "./a";\n\nexport const boot = start();\nstartKiroshi(boot);\n', "the second run wrote nothing");
  });

  test("refuses a checkout of another commit", () => {
    const result = run("apply", fixtureInput(), "--checkout", clone("v2.1.0"), "--change-set", writeTemp("change-set.mjs", syntheticChangeSet()));
    assert.equal(result.status, 3);
    assert.match(result.stderr, /is at [0-9a-f]{40}, not the release commit/);
  });

  test("writes nothing when a location fails", () => {
    const checkout = clone("v2.0.0");
    const result = run("apply", fixtureInput(), "--checkout", checkout, "--change-set", writeTemp("change-set.mjs", syntheticChangeSet("export const gone = 1;\n")));
    assert.equal(result.status, 4);
    assert.match(result.stdout, /runtime\/start \(apps\/web\/src\/bootstrap\.ts\): missing-anchor/);
    assert.equal(git(checkout, "status", "--porcelain"), "");
  });

  test("reports the write error and leaves the checkout as it was when an existing target is read-only", { skip: process.getuid?.() === 0 ? "root ignores file permissions" : false }, () => {
    const checkout = clone("v2.0.0");
    const target = join(checkout, "apps/web/src/bootstrap.ts");
    chmodSync(target, 0o444);
    let result;
    try {
      result = run("apply", fixtureInput(), "--checkout", checkout, "--change-set", writeTemp("change-set.mjs", syntheticChangeSet()));
    } finally {
      chmodSync(target, 0o644);
    }
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /failed: could not write .*apps\/web\/src\/bootstrap\.ts: EACCES/);
    assert.match(result.stderr, /Every earlier change was undone/);
    assert.equal(git(checkout, "status", "--porcelain"), "", "no tracked or untracked change remains");
  });
});

describe("the Kiroshi change set", () => {
  test("is valid, and every file it takes from this repository exists", () => {
    validateChangeSet(changeSet, { generators: { notice: noticeText, releaseVersion: () => "" } });
    for (const change of changeSet.changes) if (change.from) assert.ok(existsSync(join(kiroshiRoot, change.from)), `${change.id}: ${change.from} is missing`);
  });

  test("replaces every stock icon and the manifest with the file scripts/identity.mjs renders", () => {
    const replaced = changeSet.changes.filter((entry) => entry.kind === "replace" && entry.file.startsWith("apps/web/public/"));
    assert.deepEqual(replaced.map((change) => change.file.split("/").at(-1)).sort(), Object.keys(identityFiles()).sort());
    for (const change of replaced) assert.equal(change.from, `derivation/identity/${change.file.split("/").at(-1)}`);
  });
});

describe("planning the real change set", () => {
  test("refuses a target upstream already uses", () => {
    const checkout = mkdtempSync(join(work, "occupied-"));
    mkdirSync(join(checkout, "apps/web/src/kiroshi/frontend-extensions"), { recursive: true });
    const plan = planChangeSet({ schema: 1, changes: [changeSet.changes[0]] }, { checkout, kiroshiRoot });
    assert.deepEqual(plan.diagnostics.map((diagnostic) => [diagnostic.change, diagnostic.code]), [["runtime/frontend-extensions", "target-exists"]]);
  });
});
