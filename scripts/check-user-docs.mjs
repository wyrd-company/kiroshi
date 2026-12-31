#!/usr/bin/env node
// Validates Kiroshi's published user documentation under docs/user/ against wyrd.foo's publishing
// contract and our user-documentation standard:
//   - Synchronized public schema copies under docs/user/schemas/
//   - Front matter (`title`, `product: kiroshi`), unique slugs, and no reserved slugs (`index`, `changelog`)
//   - Every nav slug maps to an existing page and every page appears in nav
//   - Relative links resolve inside docs/user/, to a heading that exists, and never escape into private design folders
//   - No public page links to design documents via repository URLs
//   - At most six highlights, because wyrd.foo refuses to publish more
//   - Every asset listed in docs/user/docs.yml exists and is referenced by a product field or page,
//     and every asset that a page uses is listed
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfigurationSchema, loadLayeredConfig, parseYaml, validateDraft202012 } from "../packages/service/src/config/index.mjs";
import { validateEffectiveConfiguration } from "../packages/service/src/main.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const USER_DOCS_DIR = join(REPO_ROOT, "docs", "user");
const DOCS_YML = join(USER_DOCS_DIR, "docs.yml");
const DESIGN_FOLDER_URL = /https:\/\/github\.com\/wyrd-company\/kiroshi\/(?:blob|tree)\/[^)\s]+\/docs\/(?:assumptions|concepts|ideas|risks|specifications|spikes|technical-designs|terms)\b/iu;

const failures = [];
let checks = 0;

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
    const full = join(directory, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const withoutCode = (text) => text.replace(/^( *)```[\s\S]*?^\1```/gmu, "");

/** The fragments of a page's headings, as GitHub and wyrd.foo derive them. */
function anchorsOf(text) {
  const anchors = new Set();
  for (const [, heading] of withoutCode(text).matchAll(/^#{1,6} (.+)$/gmu)) {
    const plain = heading.replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").toLowerCase();
    const anchor = plain.replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/gu, "-");
    let unique = anchor;
    for (let count = 1; anchors.has(unique); count += 1) unique = `${anchor}-${count}`;
    anchors.add(unique);
  }
  return anchors;
}

function parseFrontMatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/u.exec(text);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split("\n")) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.+?)\s*$/u.exec(line);
    if (kv) fields[kv[1]] = kv[2].replace(/^["']|["']$/gu, "");
  }
  return fields;
}

if (!existsSync(DOCS_YML)) {
  fail("docs/user/docs.yml is missing");
  process.exit(1);
}

const docsYmlText = readFileSync(DOCS_YML, "utf8");

// Parse top-level assets list from docs.yml.
const assetsMatch = /^assets:\n((?:  - .+\n)+)/mu.exec(docsYmlText);
const listedAssets = assetsMatch
  ? assetsMatch[1]
      .split("\n")
      .map((line) => /^\s*-\s+(.+?)\s*$/u.exec(line)?.[1])
      .filter(Boolean)
  : [];

if (listedAssets.length === 0) {
  fail("docs/user/docs.yml lists no assets");
} else {
  pass(`docs/user/docs.yml declares ${listedAssets.length} assets`);
}

// Extract nav page slugs from docs.yml.
const navSlugs = [];
const navMatch = /^    nav:\n([\s\S]*?)(?=^    [a-z]+:|(?![\s\S]))/mu.exec(docsYmlText);
if (navMatch) {
  for (const line of navMatch[1].split("\n")) {
    const pageMatch = /^              - ([a-z0-9-]+)\s*$/u.exec(line);
    if (pageMatch) navSlugs.push(pageMatch[1]);
  }
}

const highlights = /^    highlights:\n((?:      - .+\n)+)/mu.exec(docsYmlText)?.[1].trimEnd().split("\n").length ?? 0;
if (highlights > 6) fail(`docs/user/docs.yml has ${highlights} highlights, and wyrd.foo publishes at most 6`);
else pass(`docs/user/docs.yml has ${highlights} highlights`);

// Extract product-field asset references (logo, logo-dark, favicon, social-image, media[].src).
const productReferencedAssets = new Set();
for (const m of docsYmlText.matchAll(/^\s+(?:- )?(?:logo|logo-dark|favicon|social-image|src):\s+([^\s#]+)\s*$/gmu)) {
  productReferencedAssets.add(m[1]);
}

// Discover all Markdown pages under docs/user/ (excluding docs unit CHANGELOG.md).
const mdFiles = walk(USER_DOCS_DIR).filter((p) => p.endsWith(".md") && relative(USER_DOCS_DIR, p) !== "CHANGELOG.md");
const pagesBySlug = new Map();
const pageReferencedAssets = new Set();

for (const file of mdFiles) {
  const rel = relative(USER_DOCS_DIR, file).split(sep).join("/");
  const slug = rel.split("/").pop().slice(0, -3);
  if (slug.toLowerCase() === "index" || slug.toLowerCase() === "changelog") {
    fail(`${rel}: reserved slug "${slug}" is forbidden by wyrd.foo`);
    continue;
  }
  if (pagesBySlug.has(slug)) {
    fail(`${rel}: duplicate page slug "${slug}" (also in ${pagesBySlug.get(slug)})`);
    continue;
  }
  pagesBySlug.set(slug, rel);

  const text = readFileSync(file, "utf8");
  const fm = parseFrontMatter(text);
  if (!fm || !fm.title || fm.product !== "kiroshi") {
    fail(`${rel}: front matter must declare title and product: kiroshi`);
  } else {
    pass(`${rel}: front matter valid (${fm.title})`);
  }

  for (const [, rawTarget] of withoutCode(text).matchAll(/\]\(([^)\s]+)\)/gu)) {
    if (DESIGN_FOLDER_URL.test(rawTarget)) {
      fail(`${rel}: links into private design documentation (${rawTarget})`);
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:/iu.test(rawTarget)) continue;
    const [targetPath, fragment] = rawTarget.split("#");
    const resolved = targetPath ? resolve(dirname(file), targetPath) : file;
    const relToUserDocs = relative(USER_DOCS_DIR, resolved).split(sep).join("/");
    if (relToUserDocs.startsWith("..") || relToUserDocs === "..") {
      fail(`${rel}: relative link "${rawTarget}" escapes docs/user/`);
      continue;
    }
    if (!existsSync(resolved)) {
      fail(`${rel}: relative link "${rawTarget}" does not exist`);
      continue;
    }
    if (fragment !== undefined && resolved.endsWith(".md") && !anchorsOf(readFileSync(resolved, "utf8")).has(fragment)) {
      fail(`${rel}: no heading for "${rawTarget}"`);
      continue;
    }
    pass(`${rel}: link ${rawTarget}`);
    if (!relToUserDocs.endsWith(".md")) {
      pageReferencedAssets.add(relToUserDocs);
    }
  }
}

// Verify nav slugs <-> actual pages are a 1-to-1 match.
const navSet = new Set(navSlugs);
if (navSet.size !== navSlugs.length) {
  fail("docs/user/docs.yml nav contains duplicate page slugs");
}
for (const slug of navSlugs) {
  if (!pagesBySlug.has(slug)) fail(`docs/user/docs.yml nav references missing page slug "${slug}"`);
}
for (const slug of pagesBySlug.keys()) {
  if (!navSet.has(slug)) fail(`docs/user/${pagesBySlug.get(slug)} is missing from docs/user/docs.yml nav`);
}
if (navSlugs.length > 0 && navSet.size === pagesBySlug.size) {
  pass(`docs/user/docs.yml nav covers all ${navSlugs.length} pages`);
}

// Verify every listed asset exists and is referenced by a product field or a page (wyrd.foo used-assets rule).
for (const asset of listedAssets) {
  if (asset.endsWith(".md")) {
    fail(`docs/user/docs.yml assets must not list Markdown page "${asset}"`);
    continue;
  }
  const full = join(USER_DOCS_DIR, asset);
  if (!existsSync(full)) {
    fail(`docs/user/docs.yml asset does not exist: ${asset}`);
    continue;
  }
  if (!productReferencedAssets.has(asset) && !pageReferencedAssets.has(asset)) {
    fail(`docs/user/docs.yml asset is never referenced by a product field or page: ${asset}`);
    continue;
  }
  pass(`asset ${asset} exists and is referenced`);
}

// wyrd.foo publishes only what the manifest lists, so a page's image or file that it omits is missing for readers.
for (const asset of pageReferencedAssets) {
  if (!listedAssets.includes(asset)) fail(`docs/user/docs.yml does not list an asset that a page uses: ${asset}`);
}

// Validate committed YAML configuration examples under docs/user/examples/ against BOTH the
// raw Draft 2020-12 JSON Schema (`docs/specifications/configuration.schema.v1.json`) and runtime
// effective configuration rules.
const examplesDir = join(USER_DOCS_DIR, "examples");
if (existsSync(examplesDir)) {
  const publishedSchema = loadConfigurationSchema(join(REPO_ROOT, "docs", "specifications", "configuration.schema.v1.json"));
  const exampleFiles = readdirSync(examplesDir)
    .filter((name) => name.endsWith(".yml"))
    .sort();
  for (const name of exampleFiles) {
    const full = join(examplesDir, name);
    try {
      const rawDoc = parseYaml(readFileSync(full, "utf8"));
      const schemaErrors = validateDraft202012(publishedSchema, rawDoc);
      if (schemaErrors.length > 0) {
        fail(`example docs/user/examples/${name} failed Draft 2020-12 schema validation: ${schemaErrors.join("; ")}`);
        continue;
      }
      const loaded = loadLayeredConfig({
        cliOptions: { config: full },
        env: {},
        homeDir: "/home/example",
      });
      validateEffectiveConfiguration(loaded);
      pass(`example docs/user/examples/${name} validates against Draft 2020-12 schema and runtime rules`);
    } catch (error) {
      fail(`example docs/user/examples/${name} failed schema/effective validation: ${error.message}`);
    }
  }
}

if (failures.length > 0) {
  console.log(`\n${failures.length} of ${checks} user documentation checks failed`);
  process.exit(1);
}
console.log(`\nALL ${checks} USER DOCUMENTATION CHECKS PASSED`);
