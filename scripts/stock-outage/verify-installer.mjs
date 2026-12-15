#!/usr/bin/env node
// Checks a downloaded Desktop installer against its GitHub release before anything installs it.
//
//   node verify-installer.mjs --release <release.json> --manifest <latest-linux.yml> \
//                             --file <installer> --version <x.y.z>
//
// release.json is the GitHub API response for the release tag. The installer must be a release
// asset with that exact name, its local SHA-256 must equal the asset's published digest, and its
// local SHA-512 and byte count must equal the file's entry in the platform update manifest, whose
// version must equal --version. SHA256SUMS is not used: it lists only the t3-* server archives.
// This is release-file integrity, not a publisher signature. Exits 1 on any missing or differing
// evidence and prints a JSON record of what it compared.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

// The electron-builder update manifest: a top-level version and a files list of url, sha512, size.
export function parseUpdateManifest(text) {
  const version = /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(text)?.[1];
  const files = [];
  let entry;
  for (const line of text.split("\n")) {
    const url = /^\s+- url:\s*(\S+)\s*$/.exec(line);
    if (url) {
      entry = { url: url[1] };
      files.push(entry);
      continue;
    }
    const field = /^\s{4}(sha512|size):\s*(\S+)\s*$/.exec(line);
    if (field && entry) entry[field[1]] = field[1] === "size" ? Number(field[2]) : field[2];
    else if (/^\S/.test(line)) entry = undefined;
  }
  return { version, files };
}

export function verifyInstaller({ release, manifestText, manifestName, file, bytes, version }) {
  const name = basename(file);
  const problems = [];
  const asset = (release.assets ?? []).find((candidate) => candidate.name === name);
  const manifest = parseUpdateManifest(manifestText);
  const listed = manifest.files.find((candidate) => candidate.url === name);
  const local = {
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: createHash("sha512").update(bytes).digest("hex"),
  };
  const published = {
    assetSize: asset?.size ?? null,
    assetDigest: asset?.digest ?? null,
    manifestVersion: manifest.version ?? null,
    manifestSize: listed?.size ?? null,
    manifestSha512: listed?.sha512 ? Buffer.from(listed.sha512, "base64").toString("hex") : null,
  };
  if (!asset) problems.push(`${name} is not an asset of release ${release.tag_name}`);
  if (!(release.assets ?? []).some((candidate) => candidate.name === manifestName))
    problems.push(`${manifestName} is not an asset of release ${release.tag_name}`);
  if (asset && published.assetDigest !== `sha256:${local.sha256}`)
    problems.push(`SHA-256 ${local.sha256} differs from the release asset digest ${published.assetDigest}`);
  if (asset && published.assetSize !== local.bytes)
    problems.push(`${local.bytes} bytes differs from the release asset size ${published.assetSize}`);
  if (published.manifestVersion !== version)
    problems.push(`${manifestName} version ${published.manifestVersion} differs from ${version}`);
  if (!listed) problems.push(`${name} has no entry in ${manifestName}`);
  else {
    if (published.manifestSha512 !== local.sha512)
      problems.push(`SHA-512 ${local.sha512} differs from ${manifestName} ${published.manifestSha512}`);
    if (published.manifestSize !== local.bytes)
      problems.push(`${local.bytes} bytes differs from ${manifestName} size ${published.manifestSize}`);
  }
  return {
    ok: problems.length === 0,
    record: {
      release: release.tag_name,
      releasePage: release.html_url,
      file: name,
      manifest: manifestName,
      manifestUrl: (release.assets ?? []).find((candidate) => candidate.name === manifestName)?.browser_download_url ?? null,
      local,
      published,
      problems,
    },
  };
}

if (import.meta.main ?? process.argv[1]?.endsWith("verify-installer.mjs")) {
  const [releaseFile, manifestFile, file, version] = ["--release", "--manifest", "--file", "--version"].map(option);
  if (!releaseFile || !manifestFile || !file || !version) {
    console.error("usage: verify-installer.mjs --release <release.json> --manifest <manifest.yml> --file <installer> --version <x.y.z>");
    process.exit(2);
  }
  const { ok, record } = verifyInstaller({
    release: JSON.parse(readFileSync(releaseFile, "utf8")),
    manifestText: readFileSync(manifestFile, "utf8"),
    manifestName: basename(manifestFile),
    file,
    bytes: readFileSync(file),
    version,
  });
  record.checkedAt = new Date().toISOString();
  record.fileModifiedAt = statSync(file).mtime.toISOString();
  console.log(JSON.stringify(record, null, 2));
  console.log(ok ? "INSTALLER VERIFIED" : "INSTALLER REFUSED: do not install");
  process.exit(ok ? 0 : 1);
}
