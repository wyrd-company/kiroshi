import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { moduleReferences, namesAndText } from "../tools/imports.ts";

const found = (source: string) => moduleReferences(source).map(({ specifier, kind, line }) => `${line}:${kind}:${specifier ?? "(computed)"}`);

describe("module references", () => {
  it("finds every import and re-export form by syntax", () => {
    const source = [
      'import a from "a"; import type { B } from "b";',
      "import {",
      "  c,",
      '} from "c";',
      'import "d"; export * from "e"; export * as f from "f"; export { g } from "g"; export type { H } from "h";',
      'const i = await import("i"); type J = import("j").J; type K = typeof import("k");',
      'const l = require("l"); import m = require("m");',
      "const meta = import.meta.url; export const n = 1; export { n as o };",
    ].join("\n");
    assert.deepEqual(found(source), [
      "1:import:a",
      "1:type-import:b",
      "2:import:c",
      "5:side-effect:d",
      "5:re-export:e",
      "5:re-export:f",
      "5:re-export:g",
      "5:type-re-export:h",
      "6:import-call:i",
      "6:import-call:j",
      "6:import-call:k",
      "7:require:l",
      "7:require:m",
    ]);
  });

  it("reads a template without substitutions as a specifier and anything else as computed", () => {
    const source = [
      "const a = import(`a`);",
      "const b = import(`b${suffix}`);",
      "const c = import(name);",
      'const d = import("d" + suffix);',
      'const e = import("e", { with: { type: "json" } });',
      "const f = require(`f`); const g = require(name);",
    ].join("\n");
    assert.deepEqual(found(source), [
      "1:import-call:a",
      "2:import-call:(computed)",
      "3:import-call:(computed)",
      "4:import-call:(computed)",
      "5:import-call:e",
      "6:require:f",
      "6:require:(computed)",
    ]);
  });

  it("treats a default import named type as an ordinary import", () => {
    assert.deepEqual(found('import type from "x";'), ["1:import:x"]);
    assert.deepEqual(found('import type, { y } from "x";'), ["1:import:x"]);
  });

  it("skips comments, strings, template text and regular expressions", () => {
    const source = [
      '// import a from "a";',
      '/* import("b") */',
      "const c = 'import c from \"c\"';",
      'const d = `import("d") ${"text"} require("d")`;',
      'const e = /import\\("[^"]*"\\)/g.test(c);',
      'const f = 4 / 2 / 1; import g from "g";',
      'const h = `${`${import("h")}`}`;',
    ].join("\n");
    assert.deepEqual(found(source), ["6:import:g", "7:import-call:h"]);
  });

  it("reads names and literal text but not comments", () => {
    assert.deepEqual(namesAndText('// bearerToken\nconst secret = "x"; const t = `a${"b"}c`;'), ["const", "secret", "x", "const", "t", "a", "b", "c"]);
  });
});
