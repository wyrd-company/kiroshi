#!/usr/bin/env node
// Checks the design documents: relative links, relationship slugs, pinned GitHub line
// citations and the upstream source facts listed in scripts/upstream-claims.json.
//
//   node scripts/check-docs.mjs [--repo <t3code git dir>] [--ref <upstream tag>]
//
// --repo reads pingdotgg/t3code from a local clone or bare repository instead of GitHub.
// --ref checks every upstream claim against another tag, ignoring line ranges, to show
// which cited facts moved or changed in that release.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const upstreamRepo = option("--repo");
const refOverride = option("--ref");
const UPSTREAM = "pingdotgg/t3code";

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

const sourceCache = new Map();
async function readSource(repo, ref, path) {
  const key = `${repo}@${ref}:${path}`;
  if (!sourceCache.has(key)) {
    sourceCache.set(
      key,
      (async () => {
        if (repo === UPSTREAM && upstreamRepo) {
          try {
            return execFileSync("git", ["--git-dir", upstreamRepo, "show", `${ref}:${path}`], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
              maxBuffer: 64 * 1024 * 1024,
            });
          } catch {
            return null;
          }
        }
        const url = `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
        // GitHub rate-limits bursts of raw requests; wait as asked, then give up after six tries.
        for (let attempt = 1; ; attempt += 1) {
          const response = await fetch(url);
          if (response.status === 404) return null;
          if (response.ok) return response.text();
          const retryable = response.status === 429 || response.status >= 500;
          if (!retryable || attempt === 6) throw new Error(`${response.status} fetching ${repo}@${ref}:${path}`);
          const seconds = Number(response.headers.get("retry-after")) || 2 ** attempt;
          await new Promise((done) => setTimeout(done, seconds * 1000));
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
      if (source === null) {
        fail(`${name}: ${target} does not exist`);
        continue;
      }
      const lines = source.split("\n").length;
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

const claims = JSON.parse(readFileSync(join(root, "scripts", "upstream-claims.json"), "utf8"));

for (const tag of claims.tags) {
  const output = execFileSync("git", ["ls-remote", "--tags", `https://github.com/${UPSTREAM}.git`, `refs/tags/${tag.name}`], {
    encoding: "utf8",
  });
  const commit = output.split(/\s/)[0];
  if (commit === tag.commit) pass(`tag ${tag.name} resolves to ${tag.commit}`);
  else fail(`tag ${tag.name} resolves to ${commit || "nothing"}, expected ${tag.commit}`);
}

for (const absence of claims.absent) {
  const source = await readSource(UPSTREAM, absence.ref, absence.path);
  if (source === null) pass(`${absence.path} is absent at ${absence.ref}`);
  else fail(`${absence.path} exists at ${absence.ref}`);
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
  if (source === null) {
    fail(`${path} does not exist at ${ref}`);
    continue;
  }
  const lines = source.split("\n");
  const ranged = start && ref === linkRef;
  const excerpt = ranged ? lines.slice(Number(start) - 1, Number(end ?? start)).join("\n") : source;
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
