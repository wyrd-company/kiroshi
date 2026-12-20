// Package version, bundled frontend provenance, and license notice discovery for the Kiroshi service.
// Works both in-repository (where version is 0.0.0 and no frontend dist is bundled inside packages/service)
// and in the packaged @wyrd-company/kiroshi npm tarball (where version, frontend/dist, frontend/provenance.json,
// LICENSE, and NOTICE.txt are shipped together).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_DEV_VERSION = "0.1.0";

let cached = null;

function readJsonOrNull(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Returns metadata about the installed Kiroshi service package and any bundled frontend assets. */
export function packageInfo() {
  if (cached) return cached;
  const pkg = readJsonOrNull(join(PACKAGE_ROOT, "package.json")) ?? {};
  const rawVersion = typeof pkg.version === "string" ? pkg.version.trim() : "";
  const version = rawVersion && rawVersion !== "0.0.0" ? rawVersion : DEFAULT_DEV_VERSION;
  const distDir = join(PACKAGE_ROOT, "frontend", "dist");
  const provenanceFile = join(PACKAGE_ROOT, "frontend", "provenance.json");
  const hasDist = existsSync(join(distDir, "index.html"));
  const provenance = hasDist ? readJsonOrNull(provenanceFile) : null;
  const licenseFile = existsSync(join(PACKAGE_ROOT, "LICENSE")) ? join(PACKAGE_ROOT, "LICENSE") : null;
  const noticeFile = existsSync(join(PACKAGE_ROOT, "NOTICE.txt"))
    ? join(PACKAGE_ROOT, "NOTICE.txt")
    : hasDist && existsSync(join(distDir, "NOTICE.txt"))
      ? join(distDir, "NOTICE.txt")
      : null;

  cached = {
    name: typeof pkg.name === "string" ? pkg.name : "@wyrd-company/kiroshi",
    version,
    packageRoot: PACKAGE_ROOT,
    bundledFrontend: {
      available: hasDist,
      distDir: hasDist ? distDir : null,
      provenanceFile: hasDist && provenance ? provenanceFile : null,
      provenance,
    },
    notices: {
      licenseFile,
      noticeFile,
    },
  };
  return cached;
}

/** Returns the semantic version reported by this Kiroshi service installation. */
export function serviceVersion() {
  return packageInfo().version;
}
