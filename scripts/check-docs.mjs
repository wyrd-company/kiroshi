#!/usr/bin/env node
// Checks the design documents: relative links, relationship slugs, pinned GitHub line
// citations and the upstream source facts listed in scripts/upstream-claims.json.
//
//   node scripts/check-docs.mjs [--repo <t3code git dir>] [--ref <upstream tag>]
//                               [--root <dir>] [--claims <file>]
//
// --repo reads pingdotgg/t3code from a local clone or bare repository instead of GitHub.
// Tags, absences and citations are then all checked against that repository.
// --ref checks every upstream claim against another tag, ignoring line ranges, to show
// which cited facts moved or changed in that release.
// --root and --claims point the check at another document tree and claims file.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const root = resolve(option("--root") ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
const claimsFile = resolve(option("--claims") ?? join(root, "scripts", "upstream-claims.json"));
const upstreamRepo = option("--repo");
const refOverride = option("--ref");
const UPSTREAM = "pingdotgg/t3code";
const UPSTREAM_SOURCE = upstreamRepo ? `local repository ${upstreamRepo}` : `https://github.com/${UPSTREAM}.git`;

let checks = 0;
const failures = [];
const pass = (message) => {
  checks += 1;
  console.log(`PASS ${message}`);
};
const fail = (message) => {
  checks += 1;
  failures.push(message);
  console.log(`FAIL ${message}`);
};

function walk(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const documents = [join(root, "README.md"), ...walk(join(root, "docs")).filter((p) => p.endsWith(".yml"))];
const slugs = new Set(documents.filter((p) => p.endsWith(".yml")).map((p) => p.split("/").pop().slice(0, -4)));

const claims = JSON.parse(readFileSync(claimsFile, "utf8"));
const expectedCommits = new Map(claims.tags.map((tag) => [tag.name, tag.commit]));

const git = (...gitArgs) =>
  execFileSync("git", gitArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });

// Resolves an upstream ref to a commit in the source the checks read, or null when that
// source cannot resolve it. A path is reported absent only after its commit resolves.
const commitCache = new Map();
function resolveUpstreamCommit(ref) {
  if (!commitCache.has(ref)) {
    let commit = null;
    if (upstreamRepo) {
      try {
        commit = git("--git-dir", upstreamRepo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).trim() || null;
      } catch {
        commit = null;
      }
    } else if (/^[0-9a-f]{40}$/.test(ref)) {
      commit = ref;
    } else {
      const lines = git("ls-remote", `https://github.com/${UPSTREAM}.git`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`, `refs/heads/${ref}`)
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(/\s+/));
      commit = (lines.find(([, name]) => name.endsWith("^{}")) ?? lines[0])?.[0] ?? null;
    }
    commitCache.set(ref, commit);
  }
  return commitCache.get(ref);
}

function verifiedUpstreamCommit(ref) {
  const commit = resolveUpstreamCommit(ref);
  if (commit === null) return { error: `${ref} is unreadable in ${UPSTREAM_SOURCE}` };
  const expected = expectedCommits.get(ref);
  if (expected && commit !== expected) return { error: `${ref} resolves to ${commit} in ${UPSTREAM_SOURCE}, expected ${expected}` };
  return { commit };
}

async function fetchRaw(repo, ref, path) {
  const url = `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
  // GitHub rate-limits bursts of raw requests; wait as asked, then give up after six tries.
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(url);
    if (response.status === 404) return { status: "absent" };
    if (response.ok) return { status: "found", text: await response.text() };
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt === 6) return { status: "error", message: `${response.status} fetching ${repo}@${ref}:${path}` };
    const seconds = Number(response.headers.get("retry-after")) || 2 ** attempt;
    await new Promise((done) => setTimeout(done, seconds * 1000));
  }
}

// Returns { status: "found", text }, { status: "absent" } or { status: "error", message }.
const sourceCache = new Map();
async function readSource(repo, ref, path) {
  const key = `${repo}@${ref}:${path}`;
  if (!sourceCache.has(key)) {
    sourceCache.set(
      key,
      (async () => {
        if (repo !== UPSTREAM) return fetchRaw(repo, ref, path);
        const { commit, error } = verifiedUpstreamCommit(ref);
        if (error) return { status: "error", message: error };
        if (!upstreamRepo) return fetchRaw(repo, commit, path);
        try {
          if (git("--git-dir", upstreamRepo, "ls-tree", "--name-only", commit, "--", path).trim() === "") return { status: "absent" };
          return { status: "found", text: git("--git-dir", upstreamRepo, "show", `${commit}:${path}`) };
        } catch {
          return { status: "error", message: `cannot read ${path} at ${commit} in ${UPSTREAM_SOURCE}` };
        }
      })(),
    );
  }
  return sourceCache.get(key);
}

const BLOB = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/blob\/([^/]+)\/([^#]+)(?:#L(\d+)(?:-L(\d+))?)?$/;
const citedUrls = new Set();

for (const document of documents) {
  const name = relative(root, document);
  const text = readFileSync(document, "utf8");

  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (target.startsWith("https://github.com/")) {
      citedUrls.add(target);
      const match = BLOB.exec(target);
      if (!match) continue;
      const [, repo, ref, path, start, end] = match;
      const source = await readSource(repo, ref, path);
      if (source.status !== "found") {
        fail(`${name}: ${target} ${source.status === "absent" ? "does not exist" : `is unreadable: ${source.message}`}`);
        continue;
      }
      const lines = source.text.split("\n").length;
      const last = Number(end ?? start ?? 0);
      if (last > lines) fail(`${name}: ${target} cites line ${last} of ${lines}`);
      else pass(`${name}: ${target}`);
    } else if (!/^[a-z]+:/.test(target)) {
      const path = resolve(dirname(document), target.split("#")[0]);
      if (existsSync(path)) pass(`${name}: ${target}`);
      else fail(`${name}: ${target} does not resolve`);
    }
  }

  const block = /^relationships:\n((?: {2}.*\n)+)/m.exec(text);
  for (const [, slug] of (block?.[1] ?? "").matchAll(/^ {4}- ([\w-]+)$/gm)) {
    if (slugs.has(slug)) pass(`${name}: relationship ${slug}`);
    else fail(`${name}: relationship ${slug} has no document`);
  }
}

for (const tag of claims.tags) {
  const { commit, error } = verifiedUpstreamCommit(tag.name);
  if (error) fail(`tag ${error}`);
  else pass(`tag ${tag.name} resolves to ${commit} in ${UPSTREAM_SOURCE}`);
}

for (const absence of claims.absent) {
  const source = await readSource(UPSTREAM, absence.ref, absence.path);
  if (source.status === "absent") pass(`${absence.path} is absent at ${absence.ref}`);
  else if (source.status === "found") fail(`${absence.path} exists at ${absence.ref}`);
  else fail(`cannot check ${absence.path} at ${absence.ref}: ${source.message}`);
}

for (const claim of claims.citations) {
  const match = BLOB.exec(claim.url);
  if (!match) {
    fail(`claim url is not a pinned blob link: ${claim.url}`);
    continue;
  }
  if (!citedUrls.has(claim.url)) fail(`claim is not cited by any document: ${claim.url}`);
  const [, repo, linkRef, path, start, end] = match;
  const ref = repo === UPSTREAM && refOverride ? refOverride : linkRef;
  const source = await readSource(repo, ref, path);
  if (source.status !== "found") {
    fail(source.status === "absent" ? `${path} does not exist at ${ref}` : `cannot read ${path} at ${ref}: ${source.message}`);
    continue;
  }
  const lines = source.text.split("\n");
  const ranged = start && ref === linkRef;
  const excerpt = ranged ? lines.slice(Number(start) - 1, Number(end ?? start)).join("\n") : source.text;
  const where = ranged ? `${path}#L${start}${end ? `-L${end}` : ""}@${ref}` : `${path}@${ref}`;
  for (const expected of claim.contains) {
    if (excerpt.includes(expected)) pass(`${where} contains ${JSON.stringify(expected)}`);
    else fail(`${where} lacks ${JSON.stringify(expected)}`);
  }
}

if (checks === 0) {
  console.log("FAIL no checks ran");
  process.exit(1);
}
if (failures.length > 0) {
  console.log(`\n${failures.length} of ${checks} checks failed`);
  process.exit(1);
}
console.log(`\nALL ${checks} CHECKS PASSED`);
