// Fixture tests for scripts/check-docs.mjs. They run offline against a synthetic upstream.
//
//   node --test scripts/
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

const checker = new URL("./check-docs.mjs", import.meta.url).pathname;
let work;
let fullRepo;
let newOnlyRepo;
let oldCommit;
let newCommit;

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

before(() => {
  work = mkdtempSync(join(tmpdir(), "check-docs-"));
  const upstream = join(work, "upstream");
  mkdirSync(upstream);
  git(upstream, "init", "-q");
  writeFileSync(join(upstream, "old.txt"), "present only in the old release\n");
  git(upstream, "add", "old.txt");
  git(upstream, "commit", "-q", "-m", "old release");
  git(upstream, "tag", "old");
  git(upstream, "rm", "-q", "old.txt");
  writeFileSync(join(upstream, "new.txt"), "present only in the new release\n");
  git(upstream, "add", "new.txt");
  git(upstream, "commit", "-q", "-m", "new release");
  git(upstream, "tag", "new");
  oldCommit = git(upstream, "rev-parse", "old^{commit}");
  newCommit = git(upstream, "rev-parse", "new^{commit}");
  fullRepo = join(upstream, ".git");
  newOnlyRepo = join(work, "new-only.git");
  git(work, "init", "-q", "--bare", newOnlyRepo);
  git(work, "--git-dir", newOnlyRepo, "fetch", "-q", "--no-tags", fullRepo, "refs/tags/new:refs/tags/new");

  const documents = join(work, "documents");
  mkdirSync(join(documents, "docs"), { recursive: true });
  writeFileSync(join(documents, "README.md"), "# Fixture\n");
  writeFileSync(join(documents, "docs", "fixture.yml"), "$schema: https://refinery.systems/ontology/term\ntitle: Fixture\n");
});

after(() => rmSync(work, { recursive: true, force: true }));

function check(repo, claims) {
  const claimsFile = join(work, `claims-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(claimsFile, JSON.stringify({ tags: [], absent: [], citations: [], ...claims }));
  const run = spawnSync("node", [checker, "--root", join(work, "documents"), "--claims", claimsFile, "--repo", repo], {
    encoding: "utf8",
  });
  return { status: run.status, output: run.stdout + run.stderr };
}

test("an absence passes only after its ref resolves in the checked repository", () => {
  const run = check(fullRepo, { tags: [{ name: "new", commit: newCommit }], absent: [{ ref: "new", path: "old.txt" }] });
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /PASS old\.txt is absent at new/);
  assert.match(run.output, /ALL \d+ CHECKS PASSED/);
});

test("a path present at the ref fails the absence", () => {
  const run = check(fullRepo, { absent: [{ ref: "old", path: "old.txt" }] });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /FAIL old\.txt exists at old/);
});

test("a ref the checked repository cannot resolve fails instead of passing as absent", () => {
  const run = check(newOnlyRepo, { tags: [{ name: "old", commit: oldCommit }], absent: [{ ref: "old", path: "new.txt" }] });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /FAIL tag old is unreadable in local repository/);
  assert.match(run.output, /FAIL cannot check new\.txt at old: old is unreadable in local repository/);
  assert.doesNotMatch(run.output, /PASS new\.txt is absent/);
});

test("a tag resolving to another commit fails its tag check and its absences", () => {
  const run = check(fullRepo, { tags: [{ name: "new", commit: oldCommit }], absent: [{ ref: "new", path: "old.txt" }] });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, new RegExp(`FAIL tag new resolves to ${newCommit} in local repository .*, expected ${oldCommit}`));
  assert.match(run.output, /FAIL cannot check old\.txt at new/);
});
