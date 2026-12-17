// The client's package boundary: it depends on the published service contract alone, reaches
// it only through the contract's public entry, and needs nothing from the stock T3 Code web app,
// Node.js or any other package.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const contract = realpathSync(join(root, "node_modules", "@wyrd-company", "kiroshi-service-contract"));
const CONTRACT = "@wyrd-company/kiroshi-service-contract";
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
const sources = readdirSync(join(root, "src")).filter((name) => name.endsWith(".ts"));
const inside = (file: string, directory: string): boolean => !relative(directory, file).startsWith("..");

describe("the client's package boundary", () => {
  it("declares the service contract as its only dependency", () => {
    assert.deepEqual(manifest.dependencies, { [CONTRACT]: "link:../service-contract" });
    for (const field of ["peerDependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"]) assert.equal(manifest[field], undefined, field);
  });

  it("imports only its own modules and the contract's entry", () => {
    for (const name of sources) {
      const text = readFileSync(join(root, "src", name), "utf8");
      assert.doesNotMatch(text, /\b(?:import|require)\s*\(/, `${name} loads a module dynamically`);
      const specifiers = [...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']/gms)].map((match) => match[1] ?? match[2]);
      assert.ok(specifiers.length > 0, `${name} imports nothing the check can see`);
      for (const specifier of specifiers) assert.ok(specifier === CONTRACT || specifier?.startsWith("./"), `${name} imports ${specifier}`);
    }
  });

  it("compiles with no ambient types, and resolves only itself and the contract's sources", () => {
    const scratch = mkdtempSync(join(tmpdir(), "kiroshi-client-boundary-"));
    try {
      const config = join(scratch, "tsconfig.json");
      writeFileSync(config, JSON.stringify({ extends: join(root, "tsconfig.json"), compilerOptions: { types: [], typeRoots: [], noEmit: true }, include: [join(root, "src")] }));
      const tsc = join(root, "node_modules", ".bin", "tsc");
      execFileSync(tsc, ["-p", config], { cwd: root, stdio: "pipe" });
      const files = execFileSync(tsc, ["-p", config, "--listFilesOnly"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean).map((file) => realpathSync(file));
      const library = (file: string): boolean => /[\\/]typescript[^\\/]*[\\/]lib[\\/]lib\.[^\\/]+\.d\.ts$/.test(file);
      const outside = files.filter((file) => !library(file) && !inside(file, join(root, "src")) && !inside(file, join(contract, "src")));
      assert.deepEqual(outside.map((file) => relative(root, file).split(sep).join("/")), []);
      assert.ok(files.some((file) => file === join(contract, "src", "index.ts")), "the program reaches the contract through its entry");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("reaches the contract only through the paths the contract exports", () => {
    assert.equal(fileURLToPath(import.meta.resolve(CONTRACT)), join(contract, "src", "index.ts"));
    assert.throws(() => import.meta.resolve(`${CONTRACT}/src/decide.ts`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    assert.throws(() => import.meta.resolve(`${CONTRACT}/package.json`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  });

  it("names no module of the stock web app", () => {
    for (const name of sources) assert.doesNotMatch(readFileSync(join(root, "src", name), "utf8"), /@t3tools\/|apps\/web|~\//, name);
  });
});
