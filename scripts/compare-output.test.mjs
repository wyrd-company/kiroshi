// Tests for scripts/compare-output.mjs with synthetic build folders. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { compareTrees, differsOnlyInMinifiedNames, tokenize, withoutHashes } from "./compare-output.mjs";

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
    "assets/view-XXXXXXXX.js": 'import{J as b,K as a}from"./shared-YYYYYYYY.js";b(a)',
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

test("counts a script as renamed only when its names map one to one and everything else matches", () => {
  const same = (a, b) => differsOnlyInMinifiedNames(a, b);
  assert.equal(same('import{H as a,W as b}from"./x.js";a(b)', 'import{J as b,K as a}from"./x.js";b(a)'), true, "consistent renames");
  assert.equal(same('import{H as a,W as b}from"./x.js";a(b)', 'import{J as b,K as a}from"./x.js";a(b)'), false, "the call now passes the other binding");
  assert.equal(same('export const state="on";', 'export const state="off";'), false, "a string literal changed");
  assert.equal(same("const a=1;", "const a=2;"), false, "a number changed");
  assert.equal(same("const a=/on/g;", "const a=/of/g;"), false, "a regular expression changed");
  assert.equal(same("const a=`on ${b}`;", "const a=`of ${b}`;"), false, "template text changed");
  assert.equal(same("const a=`on ${b}`;", "const c=`on ${d}`;"), true, "names inside a substitution can be renamed");
  assert.equal(same("let a=1;", "var a=1;"), false, "a keyword changed");
  assert.equal(same("a.on=1;", "a.ob=1;"), true, "a short property name is renamed too, which is why this is a heuristic");
  assert.equal(same("const longName=1;", "const otherName=1;"), false, "only short, minified names are renamed");
  assert.equal(same('const a="unterminated;', 'const a="unterminated;'), false, "a file it cannot read counts as changed");
});

test("reads strings, templates, comments and regular expressions as single tokens", () => {
  assert.deepEqual(
    tokenize('/*! c */a=b/2;c=/[/]x/g.test("a/b");d=`x${e+`y${f}`}z`').map((token) => `${token.type}:${token.value}`),
    ["name:a", "punct:=", "name:b", "punct:/", "number:2", "punct:;", "name:c", "punct:=", "regex:/[/]x/g", "punct:.", "name:test", "punct:(", 'string:"a/b"', "punct:)", "punct:;", "name:d", "punct:=", "template:x${", "name:e", "punct:+", "template:y${", "name:f", "template:", "template:z"],
  );
});

test("lists a semantic change in a script as changed, not renamed", () => {
  const stock = folder("stock-state", { "assets/state-AAAAAAAA.js": 'export const state="on";' });
  const derived = folder("derived-state", { "assets/state-BBBBBBBB.js": 'export const state="off";' });
  const compared = compareTrees(...stock, ...derived);
  assert.deepEqual([compared.changed, compared.renamedOnly], [["assets/state.js"], []]);
});
