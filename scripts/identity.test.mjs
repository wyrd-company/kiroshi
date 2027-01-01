// Tests for scripts/identity.mjs: the icons and manifest rendered from Kiroshi's mark, the notice
// the derivation adds to the build and the check of a build's identity. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";

import { KIROSHI_MARK, KIROSHI_MARK_SMALL, KIROSHI_UNOFFICIAL_NOTICE } from "../derivation/web/kiroshi/brand.ts";
import { checkIdentity, decodePng, identityFiles, noticeText } from "./identity.mjs";

const identityDir = new URL("../derivation/identity/", import.meta.url).pathname;

// Compressed bytes depend on the zlib a Node.js build links, so images are compared by their
// pixels: each PNG an ICO file holds, with its size.
function decodeIco(ico) {
  return Array.from({ length: ico.readUInt16LE(4) }, (_, index) => {
    const entry = 6 + index * 16;
    const png = ico.subarray(ico.readUInt32LE(entry + 12), ico.readUInt32LE(entry + 12) + ico.readUInt32LE(entry + 8));
    return { width: ico.readUInt8(entry) || 256, image: decodePng(png) };
  });
}

describe("Kiroshi identity files", () => {
  const files = identityFiles();

  test("the committed icons and manifest are the ones the mark renders", () => {
    for (const [name, rendered] of Object.entries(files)) {
      const committed = readFileSync(join(identityDir, name));
      if (name.endsWith(".png")) assert.deepEqual(decodePng(committed), decodePng(rendered), `${name} differs from the mark; run node scripts/identity.mjs`);
      else if (name.endsWith(".ico")) assert.deepEqual(decodeIco(committed), decodeIco(rendered), "favicon.ico differs from the mark; run node scripts/identity.mjs");
      else assert.equal(committed.toString(), rendered.toString(), `${name} differs; run node scripts/identity.mjs`);
    }
  });

  test("every other file with the logo draws the same shapes", () => {
    const large = ["docs/user/assets/brand/logo.svg", "docs/user/assets/brand/logo-dark.svg", "docs/user/assets/brand/mark-dark.svg", "docs/user/assets/brand/social-image.svg", "packages/service/src/extensions/controller-ui.mjs", "packaging/devcontainer-feature/src/kiroshi/logo.svg"];
    for (const [drawing, files] of [[KIROSHI_MARK, large], [KIROSHI_MARK_SMALL, ["docs/user/assets/brand/favicon.svg"]]]) {
      for (const file of files) {
        const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
        const shapes = [...text.matchAll(/\s(?:points|d)="([^"]+)"/gu)].flatMap(([, value]) => value.split("Z")).map((shape) => (shape.match(/\d+/gu) ?? []).join(" "));
        for (const polygon of [...drawing.letter, drawing.slash]) assert.ok(shapes.includes(polygon.flat().join(" ")), `${file} lacks the shape ${polygon.join(" ")}`);
      }
    }
  });

  test("renders a dark square with the logo, and rounds the corners except on the touch icon", () => {
    const pixel = (image, x, y) => [...image.pixels.subarray((y * image.size + x) * 4, (y * image.size + x) * 4 + 4)];
    const icon = decodePng(files["icon-192x192.png"]);
    assert.deepEqual(pixel(icon, 0, 0), [0x01, 0x01, 0x08, 0], "rounded corners are transparent");
    assert.deepEqual(pixel(icon, 96, 20), [0x01, 0x01, 0x08, 255], "the square is dark");
    assert.deepEqual(pixel(icon, 76, 61), [0xf7, 0xf3, 0xef, 255], "the letter is light");
    assert.deepEqual(pixel(icon, 122, 73), [0xfc, 0x03, 0x6a, 255], "the slash is pink");
    const touch = decodePng(files["apple-touch-icon.png"]);
    assert.equal(pixel(touch, 0, 0)[3], 255, "the touch icon fills its square");
  });
});

describe("the build's notice", () => {
  test("states the build is unofficial, where it came from, and carries the upstream license", () => {
    const text = noticeText({ input: { tag: "v9", commit: "c".repeat(40), upstream: "https://github.com/pingdotgg/t3code.git" }, upstreamLicense: "MIT License\n\nText\n", notice: "Kiroshi is an unofficial build." });
    assert.match(text, /^Kiroshi\n\nKiroshi is an unofficial build\.\n\nThis build was made from T3 Code v9 \(commit c{40}\) in https:\/\/github\.com\/pingdotgg\/t3code,/);
    assert.match(text, /"T3 Code" and "T3 Connect" are marks of T3 Tools, Inc\./);
    assert.ok(text.endsWith("T3 Code is licensed under the MIT License:\n\nMIT License\n\nText\n"));
  });
});

describe("the build's identity check", () => {
  const scratch = mkdtempSync(join(tmpdir(), "identity-check-"));
  after(() => rmSync(scratch, { recursive: true, force: true }));
  const changeSet = { changes: [{ kind: "replace", purpose: "identity", file: "apps/web/public/favicon.ico", sha256: createHash("sha256").update("T3-FAVICON").digest("hex") }] };

  function folders(files) {
    const root = mkdtempSync(join(scratch, "case-"));
    const write = (path, content) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    };
    write("checkout/LICENSE", "MIT License\n\nCopyright (c) Synthetic\n");
    write("checkout/assets/prod/logo.svg", "<svg>T3-LOGO</svg>");
    const notice = noticeText({ input: { tag: "v1", commit: "c".repeat(40), upstream: "https://example.invalid/t3code.git" }, upstreamLicense: "MIT License\n\nCopyright (c) Synthetic\n", notice: KIROSHI_UNOFFICIAL_NOTICE });
    const defaults = { "index.html": "<title>Kiroshi (Beta)</title>", "NOTICE.txt": notice, "manifest.webmanifest": JSON.stringify({ name: "Kiroshi", short_name: "Kiroshi" }) };
    for (const [path, content] of Object.entries({ ...defaults, ...files })) if (content !== null) write(`dist/${path}`, content);
    return { dist: join(root, "dist"), checkout: join(root, "checkout") };
  }

  test("passes a build with Kiroshi's identity and notices", () => {
    const { dist, checkout } = folders({});
    assert.deepEqual(checkIdentity(dist, checkout, changeSet).problems, []);
  });

  test("finds every protected file, the wordmark, a missing notice and the stock name", () => {
    const { dist, checkout } = folders({
      "favicon.ico": "T3-FAVICON",
      "assets/logo-a.svg": "<svg>T3-LOGO</svg>",
      "assets/mark-b.js": 'const d="M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509Z"',
      "NOTICE.txt": "Kiroshi",
      "index.html": "<title>T3 Code (Beta)</title>",
      "manifest.webmanifest": JSON.stringify({ name: "T3 Code", short_name: "T3 Code" }),
    });
    assert.deepEqual(checkIdentity(dist, checkout, changeSet).problems.sort(), [
      "NOTICE.txt lacks the unofficial-build statement",
      "NOTICE.txt lacks the upstream LICENSE text",
      "assets/logo-a.svg is the protected upstream file assets/prod/logo.svg",
      "assets/mark-b.js draws the T3 wordmark",
      "favicon.ico is the protected upstream file apps/web/public/favicon.ico",
      'index.html is titled "T3 Code (Beta)", not Kiroshi',
      "manifest.webmanifest does not name Kiroshi",
    ]);
  });
});
