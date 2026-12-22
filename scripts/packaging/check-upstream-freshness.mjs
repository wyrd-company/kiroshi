#!/usr/bin/env node
// Pre-publication upstream freshness gate: resolves the latest stable vX.Y.Z tag on the pinned
// upstream repository and refuses to build or publish if upstream has moved past the pinned
// release input or if a stable release input carries upstreamCi.accepted entries.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/u;

export function parseStableVersion(tag) {
  const match = STABLE_TAG.exec(tag ?? "");
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function listUpstreamStableTags(repository) {
  const raw = execFileSync("git", ["ls-remote", "--tags", "--refs", repository], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tags = [];
  for (const line of raw.split("\n")) {
    const ref = line.trim().split(/\s+/u)[1];
    if (!ref || !ref.startsWith("refs/tags/")) continue;
    const tag = ref.slice("refs/tags/".length);
    const parsed = parseStableVersion(tag);
    if (parsed) tags.push({ tag, parsed });
  }
  tags.sort((left, right) => compareVersions(left.parsed, right.parsed));
  return tags;
}

export function checkUpstreamFreshness({ inputFile, repositoryOverride = null, listTags = listUpstreamStableTags }) {
  const input = JSON.parse(readFileSync(resolve(inputFile), "utf8"));
  const pinnedParsed = parseStableVersion(input.tag);
  if (!pinnedParsed) {
    throw new Error(`Release input ${inputFile} pins non-stable tag ${JSON.stringify(input.tag)}; production releases require a stable vX.Y.Z tag.`);
  }
  if (Array.isArray(input.upstreamCi?.accepted) && input.upstreamCi.accepted.length > 0) {
    throw new Error(`Stable release input ${inputFile} carries upstreamCi.accepted entries; production releases require clean passed upstream CI.`);
  }
  const repository = repositoryOverride ?? input.upstream;
  const stableTags = listTags(repository);
  if (stableTags.length === 0) {
    throw new Error(`No stable vX.Y.Z tags found in upstream repository ${repository}.`);
  }
  const latest = stableTags[stableTags.length - 1];
  if (compareVersions(latest.parsed, pinnedParsed) > 0) {
    throw new Error(
      `Upstream stable release has moved past pinned ${input.tag} to ${latest.tag} (${repository}). Regenerate release-inputs/${latest.tag}.json and repeat acceptance before publishing.`,
    );
  }
  return {
    ok: true,
    pinnedTag: input.tag,
    latestStableTag: latest.tag,
    repository,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      repo: { type: "string" },
    },
  });
  if (!values.input) {
    process.stderr.write("Usage: check-upstream-freshness.mjs --input <release-inputs/vX.Y.Z.json> [--repo <url-or-dir>]\n");
    process.exit(2);
  }
  try {
    const result = checkUpstreamFreshness({
      inputFile: values.input,
      repositoryOverride: values.repo ?? null,
    });
    process.stdout.write(`PASS upstream stable ${result.latestStableTag} matches pinned ${result.pinnedTag}\n`);
  } catch (error) {
    process.stderr.write(`FAIL ${error.message}\n`);
    process.exit(1);
  }
}
