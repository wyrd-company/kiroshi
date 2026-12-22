#!/usr/bin/env node
// Synchronizes published JSON Schema copies under docs/user/schemas/ (and the runtime-bundled
// configuration schema under packages/service/src/config/) from docs/specifications/ so readers
// of published wyrd.foo documentation and clean npm installations share the exact same schema.
// Pass --check to fail on any drift, missing, or extraneous schema file.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIR = join(REPO_ROOT, "docs", "specifications");
const TARGET_DIR = join(REPO_ROOT, "docs", "user", "schemas");
const SCHEMAS = [
  "configuration.schema.v1.json",
  "frontend-extensions.schema.v1.json",
  "layered-configuration.schema.v1.json",
  "plugin-packages.schema.v1.json",
  "service-contract.api.schema.v1.json",
  "service-contract.agent.schema.v1.json",
];

const EXTRA_COPIES = [
  [
    join(SOURCE_DIR, "configuration.schema.v1.json"),
    join(REPO_ROOT, "packages", "service", "src", "config", "configuration.schema.v1.json"),
    "packages/service/src/config/configuration.schema.v1.json",
  ],
];

const checkOnly = process.argv.includes("--check");
const problems = [];

if (!checkOnly) {
  mkdirSync(TARGET_DIR, { recursive: true });
}

for (const name of SCHEMAS) {
  const src = join(SOURCE_DIR, name);
  const dst = join(TARGET_DIR, name);
  if (!existsSync(src)) {
    problems.push(`missing source schema: docs/specifications/${name}`);
    continue;
  }
  if (checkOnly) {
    if (!existsSync(dst)) {
      problems.push(`missing published schema copy: docs/user/schemas/${name}`);
      continue;
    }
    const srcBytes = readFileSync(src);
    const dstBytes = readFileSync(dst);
    if (!srcBytes.equals(dstBytes)) {
      problems.push(`published schema copy out of date: docs/user/schemas/${name} (run node scripts/sync-user-schemas.mjs)`);
    }
  } else {
    copyFileSync(src, dst);
  }
}

for (const [src, dst, relLabel] of EXTRA_COPIES) {
  if (!existsSync(src)) {
    problems.push(`missing source schema for ${relLabel}`);
    continue;
  }
  if (checkOnly) {
    if (!existsSync(dst)) {
      problems.push(`missing synced schema copy: ${relLabel}`);
      continue;
    }
    if (!readFileSync(src).equals(readFileSync(dst))) {
      problems.push(`synced schema copy out of date: ${relLabel} (run node scripts/sync-user-schemas.mjs)`);
    }
  } else {
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
}

if (existsSync(TARGET_DIR)) {
  const expected = new Set(SCHEMAS);
  for (const name of readdirSync(TARGET_DIR)) {
    if (!expected.has(name)) {
      problems.push(`unexpected file in docs/user/schemas/: ${name}`);
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) {
    process.stderr.write(`FAIL ${problem}\n`);
  }
  process.exit(1);
}

process.stdout.write(
  checkOnly
    ? `PASS ${SCHEMAS.length} published schemas and ${EXTRA_COPIES.length} runtime schema copy match docs/specifications/\n`
    : `SYNCED ${SCHEMAS.length} schemas into docs/user/schemas/ and ${EXTRA_COPIES.length} runtime schema copy\n`,
);
