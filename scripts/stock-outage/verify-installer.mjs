#!/usr/bin/env node
// Checks a downloaded Desktop installer before anything installs it.
//
//   node verify-installer.mjs --baseline <baseline.json> --release <release.json> \
//                             --manifest <latest-linux.yml> --file <installer>
//
// The baseline pins the tag, installer name, byte count, SHA-256, SHA-512 and manifest version
// recorded for the observation. release.json is the GitHub API response for that tag. The check
// refuses unless all of these hold:
//   - the release is the baseline's tag, is not a draft, and serves both the installer and the
//     manifest from that tag's download path;
//   - the file has the baseline's name, size and digests (a replacement is refused even when the
//     current release records agree with it);
//   - the release asset's size and SHA-256 digest equal the local file's;
//   - the manifest's version is the baseline's and its entry for the file lists the same SHA-512
//     and size.
// SHA256SUMS is not used: it lists only the t3-* server archives. This is release-file integrity,
// not a publisher signature. Exits 1 on any missing or differing evidence and prints a JSON record.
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

const downloadUrl = (repository, tag, name) => `https://github.com/${repository}/releases/download/${tag}/${name}`;

export function verifyInstaller({ baseline, release, manifestText, manifestName, file, bytes }) {
  const name = basename(file);
  const problems = [];
  const differ = (what, actual, expected) => {
    if (actual !== expected) problems.push(`${what} ${actual} differs from ${expected}`);
  };
  const assets = release.assets ?? [];
  const asset = assets.find((candidate) => candidate.name === baseline.installer.name);
  const manifestAsset = assets.find((candidate) => candidate.name === baseline.manifest.name);
  const manifest = parseUpdateManifest(manifestText);
  const listed = manifest.files.find((candidate) => candidate.url === baseline.installer.name);
  const local = {
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sha512: createHash("sha512").update(bytes).digest("hex"),
  };
  const published = {
    tag: release.tag_name ?? null,
    draft: release.draft ?? null,
    assetUrl: asset?.browser_download_url ?? null,
    assetSize: asset?.size ?? null,
    assetDigest: asset?.digest ?? null,
    manifestUrl: manifestAsset?.browser_download_url ?? null,
    manifestVersion: manifest.version ?? null,
    manifestSize: listed?.size ?? null,
    manifestSha512: listed?.sha512 ? Buffer.from(listed.sha512, "base64").toString("hex") : null,
  };

  // The release records must belong to the pinned tag.
  differ("release tag", published.tag, baseline.tag);
  if (release.draft) problems.push(`release ${published.tag} is a draft`);
  if (!asset) problems.push(`${baseline.installer.name} is not an asset of release ${published.tag}`);
  else differ("installer download URL", published.assetUrl, downloadUrl(baseline.repository, baseline.tag, baseline.installer.name));
  if (!manifestAsset) problems.push(`${baseline.manifest.name} is not an asset of release ${published.tag}`);
  else differ("manifest download URL", published.manifestUrl, downloadUrl(baseline.repository, baseline.tag, baseline.manifest.name));
  differ("manifest file", manifestName, baseline.manifest.name);
  differ("manifest version", published.manifestVersion, baseline.manifest.version);

  // The file must be the recorded installer, not only consistent with today's records.
  differ("installer file name", name, baseline.installer.name);
  differ("local byte count (recorded baseline)", local.bytes, baseline.installer.bytes);
  differ("local SHA-256 (recorded baseline)", local.sha256, baseline.installer.sha256);
  differ("local SHA-512 (recorded baseline)", local.sha512, baseline.installer.sha512);

  // Both release records must describe the local file.
  if (asset) {
    differ("release asset digest", published.assetDigest, `sha256:${local.sha256}`);
    differ("release asset size", published.assetSize, local.bytes);
  }
  if (!listed) problems.push(`${baseline.installer.name} has no entry in ${manifestName}`);
  else {
    differ(`${manifestName} SHA-512`, published.manifestSha512, local.sha512);
    differ(`${manifestName} size`, published.manifestSize, local.bytes);
  }

  return {
    ok: problems.length === 0,
    record: {
      baselineTag: baseline.tag,
      releasePage: release.html_url ?? null,
      file: name,
      manifest: manifestName,
      local,
      published,
      problems,
    },
  };
}

if (import.meta.main ?? process.argv[1]?.endsWith("verify-installer.mjs")) {
  const [baselineFile, releaseFile, manifestFile, file] = ["--baseline", "--release", "--manifest", "--file"].map(option);
  if (!baselineFile || !releaseFile || !manifestFile || !file) {
    console.error("usage: verify-installer.mjs --baseline <baseline.json> --release <release.json> --manifest <manifest.yml> --file <installer>");
    process.exit(2);
  }
  const { ok, record } = verifyInstaller({
    baseline: JSON.parse(readFileSync(baselineFile, "utf8")),
    release: JSON.parse(readFileSync(releaseFile, "utf8")),
    manifestText: readFileSync(manifestFile, "utf8"),
    manifestName: basename(manifestFile),
    file,
    bytes: readFileSync(file),
  });
  record.checkedAt = new Date().toISOString();
  record.fileModifiedAt = statSync(file).mtime.toISOString();
  console.log(JSON.stringify(record, null, 2));
  console.log(ok ? "INSTALLER VERIFIED" : "INSTALLER REFUSED: do not install");
  process.exit(ok ? 0 : 1);
}
