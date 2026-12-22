#!/usr/bin/env node
// Builds the non-root Kiroshi container image (ghcr.io/wyrd-company/kiroshi) from either:
//   - a local npm artifact manifest (`--npm-artifact <npm-artifact.json>`), OR
//   - a pinned npm registry + version + SHA-512 integrity (`--version`, `--npm-registry`, `--integrity`).
//
// Always stages a clean temporary Docker build context outside the repository so the working tree
// is never dirtied.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONTAINER_DIR = join(REPO_ROOT, "packaging", "container");

function prepareDockerBuildContext({
  tag,
  npmArtifactFile = null,
  version = null,
  revision = null,
  npmRegistry = "https://registry.npmjs.org",
  sha256 = null,
  integrity = null,
  network = null,
  extraBuildArgs = [],
  repoRoot = REPO_ROOT,
}) {
  if (!tag) throw new Error("--tag is required.");
  const contextDir = mkdtempSync(join(tmpdir(), "kiroshi-docker-ctx-"));
  const containerSrc = join(repoRoot, "packaging", "container");
  cpSync(join(containerSrc, "Dockerfile"), join(contextDir, "Dockerfile"));
  cpSync(join(containerSrc, "entrypoint.sh"), join(contextDir, "entrypoint.sh"));
  cpSync(join(containerSrc, "healthcheck.mjs"), join(contextDir, "healthcheck.mjs"));
  cpSync(join(containerSrc, ".dockerignore"), join(contextDir, ".dockerignore"));
  mkdirSync(join(contextDir, "candidate"), { recursive: true });

  const buildArgs = [];
  let resolvedVersion = version;
  let resolvedRevision = revision;
  let resolvedSha256 = sha256;
  let resolvedIntegrity = integrity;

  if (npmArtifactFile) {
    const artifactPath = resolve(npmArtifactFile);
    const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
    const tarballPath = existsSync(artifact.tarballPath)
      ? artifact.tarballPath
      : join(dirname(artifactPath), artifact.tarball);
    if (!existsSync(tarballPath)) {
      rmSync(contextDir, { recursive: true, force: true });
      throw new Error(`Candidate npm tarball not found at ${tarballPath}.`);
    }
    const tarballName = basename(tarballPath);
    cpSync(tarballPath, join(contextDir, "candidate", tarballName));
    resolvedVersion ??= artifact.version;
    resolvedRevision ??= artifact.provenance?.kiroshiRevision ?? "";
    resolvedSha256 ??= artifact.sha256;
    resolvedIntegrity ??= artifact.integrity;
    buildArgs.push("--build-arg", `KIROSHI_TARBALL=${tarballName}`);
  } else if (!resolvedVersion) {
    rmSync(contextDir, { recursive: true, force: true });
    throw new Error("Provide either --npm-artifact or --version.");
  }

  if (resolvedVersion) buildArgs.push("--build-arg", `KIROSHI_VERSION=${resolvedVersion}`);
  if (resolvedRevision) buildArgs.push("--build-arg", `KIROSHI_REVISION=${resolvedRevision}`);
  if (resolvedSha256) buildArgs.push("--build-arg", `KIROSHI_TARBALL_SHA256=${resolvedSha256}`);
  if (resolvedIntegrity) buildArgs.push("--build-arg", `KIROSHI_PACKAGE_INTEGRITY=${resolvedIntegrity}`);
  if (npmRegistry) buildArgs.push("--build-arg", `KIROSHI_NPM_REGISTRY=${npmRegistry}`);
  if (network) buildArgs.push("--network", network);
  // Disable BuildKit's inline provenance attestation manifest so docker push writes one clean image
  // manifest without racing GHCR package creation; release-chain attests OCI provenance separately.
  buildArgs.push("--provenance=false");
  buildArgs.push(...extraBuildArgs);

  return { contextDir, buildArgs, resolvedVersion, resolvedRevision, resolvedSha256, resolvedIntegrity };
}

export function buildKiroshiImage(options) {
  const { contextDir, buildArgs, resolvedVersion, resolvedRevision, resolvedIntegrity } = prepareDockerBuildContext(options);
  try {
    const build = execFileSync("docker", ["build", ...buildArgs, "-t", options.tag, contextDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (process.env.KIROSHI_DOCKER_VERBOSE === "1" && build) {
      process.stdout.write(build);
    }
    const imageId = execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", options.tag], {
      encoding: "utf8",
    }).trim();
    return {
      tag: options.tag,
      imageId,
      version: resolvedVersion,
      revision: resolvedRevision,
      integrity: resolvedIntegrity,
    };
  } finally {
    rmSync(contextDir, { recursive: true, force: true });
  }
}

export async function buildKiroshiImageAsync(options) {
  const { contextDir, buildArgs, resolvedVersion, resolvedRevision, resolvedIntegrity } = prepareDockerBuildContext(options);
  try {
    const { stdout } = await execFileAsync("docker", ["build", ...buildArgs, "-t", options.tag, contextDir], {
      maxBuffer: 16 * 1024 * 1024,
    });
    if (process.env.KIROSHI_DOCKER_VERBOSE === "1" && stdout) {
      process.stdout.write(stdout);
    }
    const { stdout: idOut } = await execFileAsync("docker", ["image", "inspect", "--format", "{{.Id}}", options.tag]);
    return {
      tag: options.tag,
      imageId: idOut.trim(),
      version: resolvedVersion,
      revision: resolvedRevision,
      integrity: resolvedIntegrity,
    };
  } finally {
    rmSync(contextDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      tag: { type: "string" },
      "npm-artifact": { type: "string" },
      version: { type: "string" },
      revision: { type: "string" },
      "npm-registry": { type: "string" },
      sha256: { type: "string" },
      integrity: { type: "string" },
      network: { type: "string" },
    },
  });
  if (!values.tag) {
    process.stderr.write(
      "Usage: build-image.mjs --tag <image:tag> [--npm-artifact <file> | --version <semver> --npm-registry <url> --sha256 <hex> --integrity <sha512-...>]\n",
    );
    process.exit(2);
  }
  try {
    const result = buildKiroshiImage({
      tag: values.tag,
      npmArtifactFile: values["npm-artifact"] ?? null,
      version: values.version ?? null,
      revision: values.revision ?? null,
      npmRegistry: values["npm-registry"] ?? "https://registry.npmjs.org",
      sha256: values.sha256 ?? null,
      integrity: values.integrity ?? null,
      network: values.network ?? null,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`build-image: ${error.message}\n`);
    process.exit(1);
  }
}
