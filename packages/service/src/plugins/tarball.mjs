// Deterministic, zero-dependency POSIX USTAR/PAX gzipped tarball packer and safe extractor with
// SHA-512 Subresource Integrity hashing. Strictly rejects symlinks, hardlinks, device nodes,
// absolute paths, and `..` path traversal, and never executes any package scripts.
import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

const BLOCK = 512;
const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules"]);
const EXCLUDED_CREDENTIAL_FILES = new Set([".npmrc", "npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmrc", ".netrc"]);

/** Returns true for package-manager credential or local environment files excluded from local archives. */
export function isExcludedLocalFile(basename) {
  const lower = String(basename).toLowerCase();
  if (EXCLUDED_CREDENTIAL_FILES.has(lower)) return true;
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  return false;
}

/** Computes the npm-compatible Subresource Integrity SHA-512 hash (`sha512-<base64>`). */
export function sha512Integrity(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return `sha512-${createHash("sha512").update(buf).digest("base64")}`;
}

/** Constant-time verification of a buffer against an expected `sha512-...` SRI integrity hash. */
export function verifyIntegrity(bytes, expectedIntegrity) {
  if (typeof expectedIntegrity !== "string" || !expectedIntegrity.startsWith("sha512-")) return false;
  const actual = Buffer.from(sha512Integrity(bytes), "utf8");
  const expected = Buffer.from(expectedIntegrity, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/** Safe filename key derived from an integrity hash for on-disk tarball storage. */
export function integrityFileKey(integrity) {
  const b64 = integrity.slice("sha512-".length);
  return Buffer.from(b64, "base64").toString("hex");
}

function writeOctal(header, offset, length, value) {
  const octal = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0");
  header.write(`${octal}\0`, offset, length, "ascii");
}

function writeString(header, offset, length, text) {
  const buf = Buffer.from(text, "utf8");
  if (buf.length > length) throw new Error(`Tar header field overflow for ${text}`);
  buf.copy(header, offset);
}

function createTarHeader(entryPath, size, typeFlag = "0", mode = 0o644) {
  const header = Buffer.alloc(BLOCK, 0);
  const pathBytes = Buffer.from(entryPath, "utf8");
  let name = entryPath;
  let prefix = "";
  if (pathBytes.length > 100) {
    // Split into POSIX USTAR prefix (<=155) + name (<=100) at a `/` boundary.
    const slash = entryPath.lastIndexOf("/", 155);
    if (slash > 0 && Buffer.byteLength(entryPath.slice(slash + 1), "utf8") <= 100 && Buffer.byteLength(entryPath.slice(0, slash), "utf8") <= 155) {
      prefix = entryPath.slice(0, slash);
      name = entryPath.slice(slash + 1);
    } else {
      throw new Error(`Path too long for USTAR header: ${entryPath}`);
    }
  }
  writeString(header, 0, 100, name);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0); // deterministic mtime = 0
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header.write(typeFlag, 156, 1, "ascii");
  writeString(header, 257, 6, "ustar\0");
  writeString(header, 263, 2, "00");
  if (prefix) writeString(header, 345, 155, prefix);

  let checksum = 0;
  for (let i = 0; i < BLOCK; i += 1) checksum += header[i];
  const chk = checksum.toString(8).padStart(6, "0");
  header.write(`${chk}\0 `, 148, 8, "ascii");
  return header;
}

function createPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const candidate = `${len}${body}`;
    const actual = Buffer.byteLength(candidate, "utf8");
    if (actual === len) return candidate;
    len = actual;
  }
}

function appendTarEntry(chunks, entryPath, contentBuffer) {
  const pathBytes = Buffer.byteLength(entryPath, "utf8");
  let headerPath = entryPath;
  if (pathBytes > 100) {
    const paxData = Buffer.from(createPaxRecord("path", entryPath), "utf8");
    const paxHeader = createTarHeader("PaxHeader/entry", paxData.length, "x", 0o644);
    chunks.push(paxHeader, paxData);
    const paxPad = (BLOCK - (paxData.length % BLOCK)) % BLOCK;
    if (paxPad > 0) chunks.push(Buffer.alloc(paxPad, 0));
    headerPath = entryPath.slice(0, 99);
  }
  chunks.push(createTarHeader(headerPath, contentBuffer.length, "0", 0o644));
  if (contentBuffer.length > 0) {
    chunks.push(contentBuffer);
    const pad = (BLOCK - (contentBuffer.length % BLOCK)) % BLOCK;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
}

/**
 * Packs a deterministic list of `{ path, content }` entries (prefixed with `package/`) into a
 * gzipped tarball buffer.
 */
export function packTarball(entries, { prefix = "package" } = {}) {
  const normalized = entries
    .map((entry) => {
      const rel = entry.path.replace(/^\/+/, "");
      if (rel.includes("\0") || rel.includes("\\") || rel.split("/").includes("..")) {
        throw new Error(`Unsafe tarball entry path: ${entry.path}`);
      }
      const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, "utf8");
      return { path: prefix ? `${prefix}/${rel}` : rel, content };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const chunks = [];
  for (const entry of normalized) {
    appendTarEntry(chunks, entry.path, entry.content);
  }
  chunks.push(Buffer.alloc(BLOCK * 2, 0)); // EOF marker
  return gzipSync(Buffer.concat(chunks), { level: 6, mtime: 0 });
}

/**
 * Packs a local package directory into a deterministic gzipped tarball without running any scripts.
 * Rejects symbolic links and special files inside the package directory. `version` takes the place of
 * the one in its package.json.
 */
export function packDirectoryToTarball(directoryPath, { version } = {}) {
  const root = resolve(directoryPath);
  const entries = [];

  const walk = (dir, relBase) => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      if (SKIP_DIRS.has(name) || isExcludedLocalFile(name)) continue;
      const full = join(dir, name);
      const stat = lstatSync(full);
      const rel = relBase ? `${relBase}/${name}` : name;
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to pack symbolic link in local package: ${rel}`);
      }
      if (stat.isDirectory()) {
        walk(full, rel);
      } else if (stat.isFile()) {
        const content = readFileSync(full);
        entries.push({ path: rel, content: version !== undefined && rel === "package.json" ? Buffer.from(`${JSON.stringify({ ...JSON.parse(content), version }, null, 2)}\n`) : content });
      } else {
        throw new Error(`Refusing to pack non-regular file in local package: ${rel}`);
      }
    }
  };

  walk(root, "");
  return packTarball(entries, { prefix: "package" });
}

function readCString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString("utf8");
}

function readOctal(buf, start, length) {
  const text = readCString(buf, start, length).trim();
  if (text === "") return 0;
  const value = Number.parseInt(text, 8);
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid tar octal field: ${text}`);
  return value;
}

function parsePaxHeaders(buf) {
  const result = {};
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space === -1) break;
    const len = Number.parseInt(buf.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isInteger(len) || len <= 0 || offset + len > buf.length) break;
    const record = buf.subarray(space + 1, offset + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) result[record.slice(0, eq)] = record.slice(eq + 1);
    offset += len;
  }
  return result;
}

function isZeroBlock(buf, offset) {
  for (let i = 0; i < BLOCK; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function normalizeEntryPath(rawPath, stripPrefix) {
  if (rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new Error(`Unsafe archive path: ${rawPath}`);
  }
  if (rawPath.startsWith("/")) {
    throw new Error(`Absolute archive path rejected: ${rawPath}`);
  }
  let cleaned = rawPath.replace(/^\.\//, "");
  if (stripPrefix && cleaned.startsWith(stripPrefix)) {
    cleaned = cleaned.slice(stripPrefix.length);
  }
  const segments = cleaned.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`Path traversal archive entry rejected: ${rawPath}`);
  }
  return segments.join("/");
}

/**
 * Extracts a gzipped tarball into `targetDir`, rejecting symlinks, hardlinks, device nodes,
 * absolute paths, path traversal, and oversized archives.
 */
export function extractTarball(gzipBytes, targetDir, { stripPrefix = "package/", maxFiles = DEFAULT_MAX_FILES, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  const tar = gunzipSync(gzipBytes, { maxOutputLength: maxTotalBytes + maxFiles * BLOCK * 2 });
  const root = resolve(targetDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });

  const extracted = [];
  let offset = 0;
  let totalBytes = 0;
  let nextPaxPath = null;
  let nextGnuLongName = null;

  while (offset + BLOCK <= tar.length) {
    if (isZeroBlock(tar, offset)) break;

    const header = tar.subarray(offset, offset + BLOCK);
    offset += BLOCK;

    const nameField = readCString(header, 0, 100);
    const prefixField = readCString(header, 345, 155);
    const typeFlag = String.fromCharCode(header[156] || 0x30);
    const size = readOctal(header, 124, 12);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (offset + padded > tar.length) {
      throw new Error("Truncated tar archive entry.");
    }
    const content = tar.subarray(offset, offset + size);
    offset += padded;

    if (typeFlag === "x") {
      const pax = parsePaxHeaders(content);
      if (typeof pax.path === "string") nextPaxPath = pax.path;
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "L") {
      nextGnuLongName = content.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const rawPath = nextPaxPath ?? nextGnuLongName ?? (prefixField ? `${prefixField}/${nameField}` : nameField);
    nextPaxPath = null;
    nextGnuLongName = null;

    if (typeFlag === "5") {
      // Directory entry: validate path safety even though parent dirs are created on file write.
      const dirRel = normalizeEntryPath(rawPath.replace(/\/+$/, ""), stripPrefix);
      if (dirRel) {
        const destDir = resolve(root, ...dirRel.split("/"));
        if (destDir !== root && !destDir.startsWith(root + sep)) {
          throw new Error(`Archive directory escapes target: ${rawPath}`);
        }
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
      }
      continue;
    }

    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(`Unsupported tar entry type \`${typeFlag}\` (links and special files are rejected): ${rawPath}`);
    }

    const rel = normalizeEntryPath(rawPath, stripPrefix);
    if (!rel) continue;

    extracted.push(rel);
    if (extracted.length > maxFiles) {
      throw new Error(`Archive exceeds maximum file count (${maxFiles}).`);
    }
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`Archive exceeds maximum extracted byte limit (${maxTotalBytes}).`);
    }

    const dest = resolve(root, ...posix.normalize(rel).split("/"));
    if (dest !== root && !dest.startsWith(root + sep)) {
      throw new Error(`Archive file escapes target: ${rawPath}`);
    }
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, content, { mode: 0o600 });
  }

  return extracted;
}

/**
 * Reads all regular files in a gzipped tarball into a Map<relativePath, Buffer> without touching disk,
 * applying the exact same path and entry-type checks as `extractTarball`.
 */
export function readTarballEntries(gzipBytes, { stripPrefix = "package/", maxFiles = DEFAULT_MAX_FILES, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  const tar = gunzipSync(gzipBytes, { maxOutputLength: maxTotalBytes + maxFiles * BLOCK * 2 });
  const files = new Map();
  let offset = 0;
  let totalBytes = 0;
  let nextPaxPath = null;
  let nextGnuLongName = null;

  while (offset + BLOCK <= tar.length) {
    if (isZeroBlock(tar, offset)) break;
    const header = tar.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    const nameField = readCString(header, 0, 100);
    const prefixField = readCString(header, 345, 155);
    const typeFlag = String.fromCharCode(header[156] || 0x30);
    const size = readOctal(header, 124, 12);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (offset + padded > tar.length) throw new Error("Truncated tar archive entry.");
    const content = tar.subarray(offset, offset + size);
    offset += padded;

    if (typeFlag === "x") {
      const pax = parsePaxHeaders(content);
      if (typeof pax.path === "string") nextPaxPath = pax.path;
      continue;
    }
    if (typeFlag === "g") continue;
    if (typeFlag === "L") {
      nextGnuLongName = content.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const rawPath = nextPaxPath ?? nextGnuLongName ?? (prefixField ? `${prefixField}/${nameField}` : nameField);
    nextPaxPath = null;
    nextGnuLongName = null;

    if (typeFlag === "5") {
      normalizeEntryPath(rawPath.replace(/\/+$/, ""), stripPrefix);
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(`Unsupported tar entry type \`${typeFlag}\`: ${rawPath}`);
    }
    const rel = normalizeEntryPath(rawPath, stripPrefix);
    if (!rel) continue;
    if (files.size + 1 > maxFiles) throw new Error(`Archive exceeds maximum file count (${maxFiles}).`);
    totalBytes += size;
    if (totalBytes > maxTotalBytes) throw new Error(`Archive exceeds maximum extracted byte limit (${maxTotalBytes}).`);
    files.set(posix.normalize(rel), Buffer.from(content));
  }
  return files;
}

/**
 * Verifies that an extracted directory on disk matches an expected `Map<relativePath, Buffer>`
 * bit-for-bit: no missing files, no modified bytes, no extra files, and no symbolic links.
 */
export function verifyDirectoryMatchesEntries(directoryPath, expectedFiles) {
  const root = resolve(directoryPath);
  const actual = new Map();

  const walk = (dir, relBase) => {
    const names = readdirSync(dir);
    for (const name of names) {
      const full = join(dir, name);
      const stat = lstatSync(full);
      const rel = relBase ? `${relBase}/${name}` : name;
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory()) {
        if (!walk(full, rel)) return false;
      } else if (stat.isFile()) {
        actual.set(rel, readFileSync(full));
      } else {
        return false;
      }
    }
    return true;
  };

  try {
    if (!walk(root, "")) return false;
  } catch {
    return false;
  }

  if (actual.size !== expectedFiles.size) return false;
  for (const [rel, expectedBuf] of expectedFiles.entries()) {
    const actualBuf = actual.get(rel);
    if (!actualBuf || actualBuf.length !== expectedBuf.length || !actualBuf.equals(expectedBuf)) {
      return false;
    }
  }
  return true;
}
