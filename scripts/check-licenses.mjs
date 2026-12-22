#!/usr/bin/env node
// Offline dependency license policy check across Kiroshi's standalone packages.
// Reads installed package manifests from each package's `node_modules/.pnpm` store
// (no network access) and rejects missing or non-permissive licenses that are
// incompatible with Kiroshi's Apache-2.0 license.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const STANDALONE_PACKAGES = [
  "packages/service",
  "packages/frontend-extensions",
  "packages/service-contract",
  "packages/service-client",
];

// Permissive licenses compatible with Apache-2.0.
export const ALLOWED_LICENSES = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC0-1.0",
  "ISC",
  "MIT",
  "Python-2.0",
  "Unlicense",
]);

function normalizeLicenseField(raw) {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object" && typeof raw.type === "string") return raw.type.trim();
  return "";
}

// Evaluates simple SPDX identifiers and `OR` / `AND` combinations (with optional parentheses).
export function isLicenseAllowed(expression, allowed = ALLOWED_LICENSES) {
  const cleaned = expression.trim();
  if (!cleaned) return false;
  const stripped = cleaned.startsWith("(") && cleaned.endsWith(")") ? cleaned.slice(1, -1).trim() : cleaned;
  if (/\s+OR\s+/u.test(stripped)) {
    return stripped.split(/\s+OR\s+/u).some((branch) => isLicenseAllowed(branch, allowed));
  }
  if (/\s+AND\s+/u.test(stripped)) {
    return stripped.split(/\s+AND\s+/u).every((branch) => isLicenseAllowed(branch, allowed));
  }
  return allowed.has(stripped);
}

function collectInstalledPackages(packageDir) {
  const virtualStore = join(packageDir, "node_modules", ".pnpm");
  if (!existsSync(virtualStore)) {
    throw new Error(`Missing ${virtualStore}; run pnpm install --frozen-lockfile first.`);
  }
  const found = [];
  for (const storeEntry of readdirSync(virtualStore)) {
    if (storeEntry === "node_modules" || storeEntry.startsWith(".")) continue;
    const nestedModules = join(virtualStore, storeEntry, "node_modules");
    if (!existsSync(nestedModules)) continue;
    for (const entry of readdirSync(nestedModules)) {
      const fullPath = join(nestedModules, entry);
      if (entry.startsWith("@")) {
        if (!lstatSync(fullPath).isDirectory()) continue;
        for (const scoped of readdirSync(fullPath)) {
          const pkgPath = join(fullPath, scoped);
          if (lstatSync(pkgPath).isSymbolicLink()) continue;
          const manifestPath = join(pkgPath, "package.json");
          if (existsSync(manifestPath)) found.push(manifestPath);
        }
      } else {
        if (lstatSync(fullPath).isSymbolicLink()) continue;
        const manifestPath = join(fullPath, "package.json");
        if (existsSync(manifestPath)) found.push(manifestPath);
      }
    }
  }
  return found;
}

export function checkPackagesLicenses(root = REPO_ROOT, packages = STANDALONE_PACKAGES) {
  const violations = [];
  let checked = 0;
  for (const relPkg of packages) {
    const pkgDir = join(root, relPkg);
    const manifests = collectInstalledPackages(pkgDir);
    if (manifests.length === 0) {
      violations.push(`${relPkg}: no installed dependencies found under node_modules/.pnpm`);
      continue;
    }
    for (const manifestPath of manifests) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const name = manifest.name ?? manifestPath;
      const version = manifest.version ?? "unknown";
      const license = normalizeLicenseField(manifest.license);
      checked += 1;
      if (!isLicenseAllowed(license)) {
        violations.push(`${relPkg}: ${name}@${version} has disallowed or missing license ${JSON.stringify(license || "(missing)")}`);
      }
    }
  }
  return { checked, violations };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checked, violations } = checkPackagesLicenses();
  if (violations.length > 0) {
    for (const violation of violations) console.error(`FAIL ${violation}`);
    process.exit(1);
  }
  console.log(`PASS ${checked} installed dependency manifests use allowed Apache-2.0-compatible licenses`);
}
