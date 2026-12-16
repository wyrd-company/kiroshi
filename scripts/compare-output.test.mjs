// Tests for scripts/compare-output.mjs with synthetic build folders. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { compareTrees, withoutHashes } from "./compare-output.mjs";

const scratch = mkdtempSync(join(tmpdir(), "compare-output-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function folder(name, files) {
  const root = join(scratch, name);
  const lines = [];
  for (const [path, content] of Object.entries(files).sort()) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    lines.push(`${createHash("sha256").update(content).digest("hex")}  ${path}`);
  }
  return [root, `${lines.join("\n")}\n`];
}

test("removes output hashes from names and references only", () => {
  assert.equal(withoutHashes('import{t as e}from"./ChatView-CL1iaRup.js";new URL("assets/pdf.worker.min-CjEcRF4W.mjs")'), 'import{t as e}from"./ChatView.js";new URL("assets/pdf.worker.min.mjs")');
  assert.equal(withoutHashes("favicon-16x16.png icon-192x192.png assets/pdfjs-6.4.299/jbig2.wasm"), "favicon-16x16.png icon-192x192.png assets/pdfjs-6.4.299/jbig2.wasm");
});

test("separates real changes from renamed chunks and minified names", () => {
  const stock = folder("stock", {
    "index.html": '<script src="/assets/index-AAAAAAAA.js"></script><title>T3 Code</title>',
    "assets/index-AAAAAAAA.js": 'import{t as e}from"./shared-BBBBBBBB.js";e()',
    "assets/index-AAAAAAAA.js.map": "{}",
    "assets/shared-BBBBBBBB.js": "export const t=()=>1",
    "assets/view-CCCCCCCC.js": 'import{H as a,W as b}from"./shared-BBBBBBBB.js";a(b)',
    "assets/same-DDDDDDDD.js": "same",
    "assets/logo-EEEEEEEE.png": "T3",
  });
  const derived = folder("derived", {
    "index.html": '<script src="/assets/index-ZZZZZZZZ.js"></script><title>Kiroshi</title>',
    "assets/index-ZZZZZZZZ.js": 'import{t as e}from"./shared-YYYYYYYY.js";e()',
    "assets/index-ZZZZZZZZ.js.map": "{changed}",
    "assets/shared-YYYYYYYY.js": "export const t=()=>2",
    "assets/view-XXXXXXXX.js": 'import{J as b,K as a}from"./shared-YYYYYYYY.js";a(b)',
    "assets/same-DDDDDDDD.js": "same",
    "NOTICE.txt": "Kiroshi",
  });
  assert.deepEqual(compareTrees(...stock, ...derived), {
    stockFiles: 6,
    derivedFiles: 6,
    onlyStock: ["assets/logo.png"],
    onlyDerived: ["NOTICE.txt"],
    changed: ["assets/shared.js", "index.html"],
    renamedOnly: ["assets/view.js"],
    unchanged: 2,
  });
});
