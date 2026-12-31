#!/usr/bin/env node
// Renders Kiroshi's icons from the mark in derivation/web/kiroshi/brand.ts: the favicons, the
// touch and install icons, and the web app manifest that names them. The derivation replaces
// the stock T3 Code icons with these files. Run it after changing the mark, then commit the
// results; scripts/identity.test.mjs checks that the committed files match the mark.
//
//   node scripts/identity.mjs [--out derivation/identity]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync, inflateSync } from "node:zlib";

import { KIROSHI_MARK, KIROSHI_MARK_SMALL, KIROSHI_NAME, KIROSHI_PINK } from "../derivation/web/kiroshi/brand.ts";

const BACKGROUND = "#010108";
const LETTER = "#f7f3ef";
const SUBSAMPLES = 8;

const rgb = (hex) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));

function insidePolygon(polygon, x, y) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function insideRoundedSquare(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

/**
 * Renders the icon as RGBA pixels: the logo on its dark square. `rounded` gives the square round
 * corners and a transparent outside; otherwise the square fills the image.
 */
export function renderIcon(size, { rounded = true } = {}) {
  const pixels = Buffer.alloc(size * size * 4);
  const drawing = size <= 48 ? KIROSHI_MARK_SMALL : KIROSHI_MARK;
  const shapes = [...drawing.letter.map((polygon) => ({ polygon, color: rgb(LETTER) })), { polygon: drawing.slash, color: rgb(KIROSHI_PINK) }];
  const background = rgb(BACKGROUND);
  const scale = size / drawing.size;
  const radius = size * 0.22;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let square = 0;
      const sum = [0, 0, 0];
      for (let sy = 0; sy < SUBSAMPLES; sy += 1) {
        for (let sx = 0; sx < SUBSAMPLES; sx += 1) {
          const x = px + (sx + 0.5) / SUBSAMPLES;
          const y = py + (sy + 0.5) / SUBSAMPLES;
          if (rounded && !insideRoundedSquare(x, y, size, radius)) continue;
          square += 1;
          const mx = x / scale;
          const my = y / scale;
          const color = shapes.find((shape) => insidePolygon(shape.polygon, mx, my))?.color ?? background;
          for (let channel = 0; channel < 3; channel += 1) sum[channel] += color[channel];
        }
      }
      const offset = (py * size + px) * 4;
      for (let channel = 0; channel < 3; channel += 1) pixels[offset + channel] = square === 0 ? background[channel] : Math.round(sum[channel] / square);
      pixels[offset + 3] = Math.round((255 * square) / SUBSAMPLES ** 2);
    }
  }
  return pixels;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** Encodes RGBA pixels as a PNG. */
export function encodePng(pixels, size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA, no interlace
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row += 1) pixels.copy(rows, row * (size * 4 + 1) + 1, row * size * 4, (row + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** Decodes a PNG this module wrote back to its size and RGBA pixels, to compare images. */
export function decodePng(png) {
  const size = png.readUInt32BE(16);
  let offset = 8;
  const data = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    if (type === "IDAT") data.push(png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const rows = inflateSync(Buffer.concat(data));
  const pixels = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row += 1) {
    if (rows[row * (size * 4 + 1)] !== 0) throw new Error("only unfiltered rows are supported");
    rows.copy(pixels, row * size * 4, row * (size * 4 + 1) + 1, (row + 1) * (size * 4 + 1));
  }
  return { size, pixels };
}

/** Packs PNG images into an ICO file. */
export function encodeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + 16 * images.length;
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.png)]);
}

/**
 * The NOTICE.txt the derivation adds to the build: the unofficial-build statement, where the build
 * came from, how Kiroshi refers to T3 Code, and T3 Code's MIT License as the release ships it.
 */
export function noticeText({ input, upstreamLicense, notice }) {
  return [
    KIROSHI_NAME,
    "",
    notice,
    "",
    `This build was made from T3 Code ${input.tag} (commit ${input.commit}) in ${input.upstream.replace(/\.git$/u, "")}, with the changes Kiroshi applies. Kiroshi publishes them at https://github.com/wyrd-company/kiroshi under the Apache License, Version 2.0.`,
    "",
    '"T3 Code" and "T3 Connect" are marks of T3 Tools, Inc. Kiroshi uses them only to refer to the T3 Code Desktop app, servers and services it works with.',
    "",
    "The notices for the web app's third-party dependencies are in third-party-licenses.json.",
    "",
    "T3 Code is licensed under the MIT License:",
    "",
    upstreamLicense.trimEnd(),
    "",
  ].join("\n");
}

/** Every identity file, by name, as the derivation replaces the stock files with them. */
export function identityFiles() {
  const png = (size, rounded = true) => encodePng(renderIcon(size, { rounded }), size);
  const manifest = {
    id: "/",
    name: KIROSHI_NAME,
    short_name: KIROSHI_NAME,
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: BACKGROUND,
    theme_color: BACKGROUND,
    icons: [
      { src: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
      { src: "/icon-192x192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512x512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
  return {
    "favicon.ico": encodeIco([16, 32, 48].map((size) => ({ size, png: png(size) }))),
    "favicon-16x16.png": png(16),
    "favicon-32x32.png": png(32),
    "apple-touch-icon.png": png(180, false),
    "icon-192x192.png": png(192),
    "icon-512x512.png": png(512),
    "manifest.webmanifest": Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
  };
}

// The T3 wordmark's outline, which no file of a Kiroshi build may carry.
const WORDMARK_PATH = "M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509Z";
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

/**
 * Checks a built folder: no file may be one of the protected upstream brand files, which are the
 * stock files the change set replaces for identity and everything in upstream's assets/ folder;
 * no script, page or stylesheet may draw the T3 wordmark; NOTICE.txt must carry the
 * unofficial-build statement and the upstream license; and the title and web app manifest must
 * name Kiroshi.
 */
export function checkIdentity(dist, checkout, changeSet) {
  const problems = [];
  const protectedDigests = new Map();
  for (const change of changeSet.changes) if (change.kind === "replace" && change.purpose === "identity") protectedDigests.set(change.sha256, change.file);
  const brandDirectory = join(checkout, "assets");
  const walk = (directory) => readdirSync(directory).flatMap((name) => (statSync(join(directory, name)).isDirectory() ? walk(join(directory, name)) : [join(directory, name)]));
  if (existsSync(brandDirectory)) for (const file of walk(brandDirectory)) protectedDigests.set(sha256(readFileSync(file)), relative(checkout, file));
  const files = walk(dist);
  let scanned = 0;
  for (const file of files) {
    const content = readFileSync(file);
    const digest = sha256(content);
    if (protectedDigests.has(digest)) problems.push(`${relative(dist, file)} is the protected upstream file ${protectedDigests.get(digest)}`);
    if (/\.(?:m?js|html|css|svg)$/u.test(file) && content.includes(WORDMARK_PATH)) problems.push(`${relative(dist, file)} draws the T3 wordmark`);
    scanned += 1;
  }
  const notice = existsSync(join(dist, "NOTICE.txt")) ? readFileSync(join(dist, "NOTICE.txt"), "utf8") : "";
  const upstreamLicense = existsSync(join(checkout, "LICENSE")) ? readFileSync(join(checkout, "LICENSE"), "utf8").trimEnd() : null;
  if (!notice.includes("unofficial build of the T3 Code web app") || !notice.includes("not affiliated with, endorsed by, or maintained by T3 Tools, Inc.")) problems.push("NOTICE.txt lacks the unofficial-build statement");
  if (!upstreamLicense || !notice.includes(upstreamLicense)) problems.push("NOTICE.txt lacks the upstream LICENSE text");
  const index = readFileSync(join(dist, "index.html"), "utf8");
  const title = index.match(/<title>([^<]*)<\/title>/u)?.[1] ?? "";
  if (!title.startsWith("Kiroshi")) problems.push(`index.html is titled ${JSON.stringify(title)}, not Kiroshi`);
  const manifest = existsSync(join(dist, "manifest.webmanifest")) ? JSON.parse(readFileSync(join(dist, "manifest.webmanifest"), "utf8")) : {};
  if (manifest.name !== "Kiroshi" || manifest.short_name !== "Kiroshi") problems.push("manifest.webmanifest does not name Kiroshi");
  return { scanned, protectedFiles: protectedDigests.size, title, problems };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf("--out");
  const out = resolve(index === -1 ? join(dirname(fileURLToPath(import.meta.url)), "..", "derivation", "identity") : process.argv[index + 1]);
  mkdirSync(out, { recursive: true });
  for (const [name, content] of Object.entries(identityFiles())) {
    writeFileSync(join(out, name), content);
    process.stdout.write(`wrote ${join(out, name)} (${content.length} bytes)\n`);
  }
}
