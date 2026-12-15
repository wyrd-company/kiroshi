#!/usr/bin/env node
// Checks the contract's dependency boundary:
//   - the package declares no runtime, peer, optional or bundled dependencies;
//   - every module in src/ imports only modules in src/, by relative path;
//   - no src/ name or string literal is named for a credential;
//   - every fixture plugin has no runtime import once its types are stripped, and refers only to
//     the contract entry, so it depends on no upstream module or credential.
// Imports are found by syntax, including `import("…")` type expressions, wherever they sit on a line.
//
//   node tools/check-boundaries.ts [--root <package dir>]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { moduleReferences, namesAndText } from "./imports.ts";

const args = process.argv.slice(2);
const rootOption = args.indexOf("--root");
const root = resolve(rootOption === -1 ? join(dirname(fileURLToPath(import.meta.url)), "..") : (args[rootOption + 1] ?? "."));
const CONTRACT_ENTRY = "../src/index.ts";
const CREDENTIAL = /token|secret|password|passphrase|credential|cookie|session|bearer|authori[sz]ation|api[-_]?key|private[-_]?key|clerk|dpop|proof/i;

let checks = 0;
const failures: string[] = [];
const pass = (message: string): void => {
  checks += 1;
  console.log(`PASS ${message}`);
};
const fail = (message: string): void => {
  checks += 1;
  failures.push(message);
  console.log(`FAIL ${message}`);
};

function walk(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const typescriptFiles = (directory: string): string[] => walk(join(root, directory)).filter((path) => path.endsWith(".ts"));
const name = (path: string): string => relative(root, path).split(sep).join("/");

function upstreamHint(specifier: string): string {
  return specifier.startsWith("@t3tools/") || specifier.startsWith("~/") || specifier.includes("apps/web") ? " (a private upstream module)" : "";
}

// The manifest

const manifestPath = join(root, "package.json");
if (!existsSync(manifestPath)) {
  fail("package.json is missing");
} else {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "bundleDependencies", "bundledDependencies"]) {
    const value = manifest[field];
    const names = typeof value === "object" && value !== null ? Object.keys(value) : [];
    if (names.length === 0) pass(`package.json declares no ${field}`);
    else fail(`package.json declares ${field}: ${names.join(", ")}`);
  }
}

// The contract modules

const sourceFiles = typescriptFiles("src");
if (sourceFiles.length === 0) fail("src/ has no TypeScript modules");
for (const path of sourceFiles) {
  const source = readFileSync(path, "utf8");
  for (const { specifier } of moduleReferences(source)) {
    if (specifier === null) {
      fail(`${name(path)} imports a computed module specifier, which the check cannot keep inside src/`);
      continue;
    }
    const target = resolve(dirname(path), specifier);
    const inside = specifier.startsWith("./") && target.startsWith(join(root, "src") + sep) && existsSync(target);
    if (inside) pass(`${name(path)} imports ${specifier}`);
    else fail(`${name(path)} imports ${specifier}, outside src/${upstreamHint(specifier)}`);
  }
  const names = new Set(namesAndText(source));
  const credentialNames = [...names].filter((candidate) => CREDENTIAL.test(candidate));
  if (credentialNames.length === 0) pass(`${name(path)} names no credential`);
  else fail(`${name(path)} names a credential: ${credentialNames.join(", ")}`);
}

// The fixture plugins

const fixtureFiles = typescriptFiles("fixtures");
if (fixtureFiles.length === 0) fail("fixtures/ has no plugin fixtures");
for (const path of fixtureFiles) {
  const source = readFileSync(path, "utf8");
  let javascript: string;
  try {
    javascript = stripTypeScriptTypes(source);
  } catch (error) {
    fail(`${name(path)} is not erasable TypeScript: ${(error as Error).message}`);
    continue;
  }
  const runtime = moduleReferences(javascript);
  if (runtime.length === 0) pass(`${name(path)} has no runtime import`);
  for (const { specifier } of runtime) {
    fail(specifier === null ? `${name(path)} imports a computed module specifier at runtime` : `${name(path)} imports ${specifier} at runtime${upstreamHint(specifier)}`);
  }
  const runtimeSpecifiers = new Set(runtime.map((reference) => reference.specifier));
  for (const { specifier, kind } of moduleReferences(source)) {
    // A computed specifier only works at runtime, so the runtime scan above reports it.
    if (specifier === null) continue;
    if (specifier === CONTRACT_ENTRY) {
      if (kind === "type-import" || kind === "import-call") pass(`${name(path)} imports types from the contract`);
      continue;
    }
    // A runtime import is reported above; a type reference vanishes when types are stripped.
    if (runtimeSpecifiers.has(specifier)) continue;
    fail(`${name(path)} imports types from ${specifier}, not ${CONTRACT_ENTRY}${upstreamHint(specifier)}`);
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
