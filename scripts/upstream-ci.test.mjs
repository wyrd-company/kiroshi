// Tests for the upstream CI gate and the failed runs a release input may accept, with a fake gh
// on PATH. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { validateReleaseInput } from "./release-input.mjs";
import { acceptedSummary, upstreamCi, upstreamCiFailure } from "./upstream-build.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const stable = read("release-inputs/v0.1.18.json");
const nightly = structuredClone(stable);
nightly.tag = "v0.1.19-nightly.20261226.1";
nightly.version = nightly.desktop.version = nightly.server.version = nightly.build.environment.APP_VERSION = "0.1.19-nightly.20261226.1";
nightly.desktop.assets["linux-x64"].updateManifest = "nightly-linux.yml";
nightly.desktop.release = nightly.server.release = "https://github.com/pingdotgg/t3code/releases/tag/v0.1.19-nightly.20261226.1";

const scratch = mkdtempSync(join(tmpdir(), "upstream-ci-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const gh = join(scratch, "gh");
writeFileSync(gh, '#!/bin/sh\nif [ -n "$FAKE_GH_FAIL" ]; then echo "HTTP 502: Bad Gateway" >&2; exit 1; fi\ncat "$FAKE_GH_RUNS"\n');
chmodSync(gh, 0o755);
process.env.PATH = `${scratch}${delimiter}${process.env.PATH}`;

const feed = "https://github.com/pingdotgg/t3code/actions/runs/49561174672/job/152608047494";
const run = (name, conclusion, url, status = "completed") => ({ name, status, conclusion, url });
const passing = [run("Test Web", "success", "https://github.com/pingdotgg/t3code/actions/runs/1/job/1"), run("Finalize release", "skipped", "https://github.com/pingdotgg/t3code/actions/runs/1/job/2")];
const feedFailure = run("Check the update feed", "failure", feed);
const entry = { name: "Check the update feed", url: feed, conclusion: "failure", reason: "The feed pointer had not moved yet." };

// Reads CI through the fake gh, which prints the runs as the real command's --jq would.
function ci(runs, accepted = [], { fail = false } = {}) {
  const file = join(scratch, "runs.tsv");
  writeFileSync(file, runs.map((item) => [item.name, item.status, item.conclusion, item.url].join("\t")).join("\n") + "\n");
  process.env.FAKE_GH_RUNS = file;
  if (fail) process.env.FAKE_GH_FAIL = "1";
  else delete process.env.FAKE_GH_FAIL;
  return upstreamCi(nightly.commit, accepted);
}

test("passing runs with no accepted entries pass, as for v0.1.18", () => {
  assert.equal(stable.upstreamCi, undefined);
  assert.deepEqual(validateReleaseInput(stable), []);
  const result = ci(passing);
  assert.equal(result.status, "passed");
  assert.equal(result.accepted, undefined);
  assert.equal(upstreamCiFailure(result), null);
});

test("a failed run fails the gate when nothing accepts it", () => {
  const result = ci([...passing, feedFailure]);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.failed, [feedFailure]);
  assert.equal(upstreamCiFailure(result), "upstream CI reports failed check runs at the release commit");
});

test("an entry that matches the failed run by name, URL and conclusion accepts it and keeps the run", () => {
  const result = ci([...passing, feedFailure], [entry]);
  assert.equal(result.status, "accepted");
  assert.deepEqual(result.failed, [feedFailure]);
  assert.deepEqual(result.accepted, [{ ...entry, matched: true }]);
  assert.deepEqual(result.unmatched, []);
  assert.deepEqual(result.stale, []);
  assert.equal(upstreamCiFailure(result), null);
  assert.equal(acceptedSummary(result), `Check the update feed (failure, ${feed})`);
});

test("an entry with another name, URL or conclusion accepts nothing", () => {
  for (const changed of [{ name: "Check the update feeds" }, { url: `${feed}0` }, { conclusion: "cancelled" }]) {
    const result = ci([...passing, feedFailure], [{ ...entry, ...changed }]);
    assert.equal(result.status, "failed", JSON.stringify(changed));
    assert.deepEqual(result.unmatched, [feedFailure]);
    assert.equal(result.stale.length, 1);
    assert.match(upstreamCiFailure(result), /failed runs the release input does not accept: Check the update feed; accepted entries that match no failed run: Check the update feed/);
  }
});

test("a failure the input does not name fails the gate even when the named one matches", () => {
  const extra = run("Test Web", "failure", "https://github.com/pingdotgg/t3code/actions/runs/1/job/3");
  const result = ci([...passing, feedFailure, extra], [entry]);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.unmatched, [extra]);
  assert.match(upstreamCiFailure(result), /does not accept: Test Web$/);
});

test("runs still queued or running fail the gate", () => {
  for (const status of ["queued", "in_progress"]) {
    const pending = run("Publish CLI to npm", "", "https://github.com/pingdotgg/t3code/actions/runs/1/job/4", status);
    const result = ci([...passing, feedFailure, pending], [entry]);
    assert.equal(result.status, "failed");
    assert.match(upstreamCiFailure(result), /runs not finished: Publish CLI to npm/);
  }
});

test("an accepted entry whose run passed is stale and fails the gate", () => {
  const result = ci([...passing, run("Check the update feed", "success", feed)], [entry]);
  assert.equal(result.status, "failed");
  assert.deepEqual(result.stale, [entry]);
  assert.match(upstreamCiFailure(result), /accepted entries that match no failed run: Check the update feed/);
});

test("unreadable CI is unavailable alone and fails the gate when entries wait for it", () => {
  assert.equal(ci([], [], { fail: true }).status, "unavailable");
  const result = ci([], [entry], { fail: true });
  assert.equal(result.status, "failed");
  assert.deepEqual(result.accepted, [{ ...entry, matched: false }]);
  assert.match(upstreamCiFailure(result), /HTTP 502: Bad Gateway, so the accepted failures cannot be matched/);
  assert.equal(ci([], [entry]).status, "failed");
});

test("a prerelease input may accept an authorized failed run", () => {
  const withAccepted = { ...nightly, upstreamCi: { accepted: [entry] } };
  assert.deepEqual(validateReleaseInput(withAccepted), []);
  assert.equal(ci([...passing, feedFailure], withAccepted.upstreamCi.accepted).status, "accepted");
});

test("validation rejects entries in a stable input and malformed entries", () => {
  assert.deepEqual(validateReleaseInput({ ...stable, upstreamCi: { accepted: [entry] } }), [
    "upstreamCi.accepted is allowed only in a prerelease input; 0.1.18 is a stable release, which must pass upstream CI",
  ]);
  const problems = (accepted) => validateReleaseInput({ ...nightly, upstreamCi: { accepted } });
  assert.deepEqual(problems([entry]), []);
  assert.equal(problems([]).length, 1);
  assert.equal(problems([{ name: entry.name, url: entry.url, conclusion: entry.conclusion }]).length, 1);
  assert.equal(problems([{ ...entry, reason: " " }]).length, 1);
  assert.equal(problems([{ ...entry, extra: "x" }]).length, 1);
  assert.equal(problems([{ ...entry, conclusion: "success" }]).length, 1);
  for (const url of ["https://github.com/pingdotgg/t3codex/actions/runs/1/job/2", "https://github.com/other/t3code/actions/runs/1/job/2", "https://github.com/pingdotgg/t3code/actions/runs/1", "https://github.com/pingdotgg/t3code/pull/1"]) {
    assert.equal(problems([{ ...entry, url }]).length, 1, url);
  }
  assert.equal(validateReleaseInput({ ...nightly, upstreamCi: { accepted: [entry], other: true } }).length, 1);
});

test("the build commands refuse a stable input that accepts a failure with exit code 2", () => {
  const file = join(scratch, "stable-with-entry.json");
  writeFileSync(file, JSON.stringify({ ...stable, upstreamCi: { accepted: [entry] } }));
  for (const script of ["scripts/stock-reference.mjs", "scripts/kiroshi-build.mjs"]) {
    const result = spawnSync(process.execPath, [script, "check", "--input", file], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 2, `${script}: ${result.stdout}${result.stderr}`);
    assert.match(`${result.stdout}${result.stderr}`, /upstreamCi\.accepted is allowed only in a prerelease input/);
  }
});
