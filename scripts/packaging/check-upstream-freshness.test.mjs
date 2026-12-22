import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkUpstreamFreshness, parseStableVersion } from "./check-upstream-freshness.mjs";

function writeInput(dir, data) {
  const file = join(dir, "input.json");
  writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
  return file;
}

test("checkUpstreamFreshness passes when pinned tag matches latest stable and ignores prereleases", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-freshness-"));
  try {
    const inputFile = writeInput(dir, { upstream: "https://example.invalid/repo.git", tag: "v0.1.17" });
    const res = checkUpstreamFreshness({
      inputFile,
      listTags: () => [
        { tag: "v0.1.16", parsed: parseStableVersion("v0.1.16") },
        { tag: "v0.1.17", parsed: parseStableVersion("v0.1.17") },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal(res.latestStableTag, "v0.1.17");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkUpstreamFreshness fails closed when upstream stable moves past pinned tag", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-freshness-"));
  try {
    const inputFile = writeInput(dir, { upstream: "https://example.invalid/repo.git", tag: "v0.1.17" });
    assert.throws(
      () =>
        checkUpstreamFreshness({
          inputFile,
          listTags: () => [
            { tag: "v0.1.17", parsed: parseStableVersion("v0.1.17") },
            { tag: "v0.1.18", parsed: parseStableVersion("v0.1.18") },
          ],
        }),
      /moved past pinned v0\.1\.17 to v0\.1\.18/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkUpstreamFreshness refuses prerelease tags and upstreamCi.accepted entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiroshi-freshness-"));
  try {
    const preFile = writeInput(dir, { upstream: "https://example.invalid/repo.git", tag: "v0.1.18-preview.1" });
    assert.throws(() => checkUpstreamFreshness({ inputFile: preFile, listTags: () => [] }), /non-stable tag/u);

    const acceptedFile = writeInput(dir, {
      upstream: "https://example.invalid/repo.git",
      tag: "v0.1.17",
      upstreamCi: { accepted: [{ name: "ci", url: "https://example.invalid", conclusion: "failure", reason: "test" }] },
    });
    assert.throws(() => checkUpstreamFreshness({ inputFile: acceptedFile, listTags: () => [] }), /upstreamCi\.accepted/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
