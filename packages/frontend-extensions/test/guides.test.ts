// Checks every frontend example of the published guides with the command that the guide gives authors,
// against this package as they install it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const guides = fileURLToPath(new URL("../../../docs/user/", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-guides-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const TYPE = '/** @type {import("@wyrd-company/kiroshi-frontend-extensions").FrontendPluginDefinition} */\n';

/** The JavaScript blocks of a page, without the indentation of a list around them. */
const blocksOf = (page: string): string[] =>
  [...page.matchAll(/^( *)```js\n([\s\S]*?)^\1```/gmu)].map(([, indent, code]) => code!.replaceAll(new RegExp(`^${indent}`, "gmu"), ""));

/** Whole modules as they stand, and a single contribution or a page's `observeDot` within the module that a reader puts it into. */
function moduleOf(block: string): string | undefined {
  if (block.includes("export default {")) return block.replace("export default {", `${TYPE}export default {`);
  if (block.startsWith("observeDot(")) return moduleOf(`{ point: "sidebar-page", id: "page", title: "Page", icon, mount,\n${block}}`);
  if (!/^\{\s*point: /u.test(block)) return undefined;
  // `cacheOf` is from the section on what to keep apart for each person.
  return `const icon = "", mount = () => {}, cacheOf = (host) => new Map([[host.signInSignal, undefined]]);\n${TYPE}export default { pluginId: "example.guide", contractVersion: "1.5", contributions: [\n${block}] };\n`;
}

function check(files: readonly string[]): string {
  const command = /^npx tsc (.*) frontend\.mjs$/mu.exec(readFileSync(join(guides, "author-plugins.md"), "utf8"));
  assert.ok(command, "the guide has a command that checks the types");
  try {
    return execFileSync(join(root, "node_modules/.bin/tsc"), [...command[1]!.split(" "), ...files], { cwd: scratch, encoding: "utf8" });
  } catch (error) {
    return (error as { stdout: string }).stdout;
  }
}

it("every frontend example of the guides passes the check that the guide gives authors", () => {
  mkdirSync(join(scratch, "node_modules/@wyrd-company"), { recursive: true });
  symlinkSync(root, join(scratch, "node_modules/@wyrd-company/kiroshi-frontend-extensions"));
  writeFileSync(join(scratch, "package.json"), '{ "type": "module" }\n');
  const files: string[] = [];
  for (const page of readdirSync(guides).filter((name) => name.endsWith(".md"))) {
    for (const [index, block] of blocksOf(readFileSync(join(guides, page), "utf8")).entries()) {
      const module = moduleOf(block);
      if (module === undefined) continue;
      const file = `${page.replace(".md", "")}-${index + 1}.mjs`;
      writeFileSync(join(scratch, file), module);
      files.push(file);
    }
  }
  assert.ok(files.length >= 9, `found only ${files.join(", ")}`);
  assert.equal(check(files), "");

  // The check finds a mistake, so an empty answer means something.
  writeFileSync(join(scratch, "wrong.mjs"), `${TYPE}export default { pluginId: "example.guide", contractVersion: "1.4", contributions: [{ point: "sidebar-page", id: "x", title: 1, mount() {} }] };\n`);
  assert.match(check(["wrong.mjs"]), /wrong\.mjs.*'number' is not assignable to type 'string'/u);
});
