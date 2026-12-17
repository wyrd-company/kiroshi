#!/usr/bin/env node
// Checks the contract package's dependency boundary:
//   - the package declares no runtime, peer, optional or bundled dependencies, and exports only
//     its entry and its conformance suite;
//   - src/ compiles with no ambient types and no DOM, and the program the compiler resolves from
//     it holds only src/ and the compiler's own ECMAScript library, so the rules depend on
//     nothing, not even Node.js;
//   - conformance/ resolves only src/, itself and Node.js's types, so an implementation can run
//     it with the package alone;
//   - neither loads a module by `import(…)` or `require(…)`, which the resolved program would not show.
//
//   node tools/check-boundaries.ts
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = join(root, "node_modules", ".bin", "tsc");

let checks = 0;
const failures: string[] = [];
const pass = (message: string): void => {
  checks += 1;
  console.log(`PASS ${message}`);
};
const fail = (message: string): void => {
  checks += 1;
  failures.push(message);
  console.log(`FAIL ${message}`);
};

const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"]) {
  const value = manifest[field];
  if (value === undefined || (typeof value === "object" && value !== null && Object.keys(value).length === 0)) pass(`package.json declares no ${field}`);
  else fail(`package.json declares ${field}: ${JSON.stringify(value)}`);
}
const exportsField = JSON.stringify(manifest.exports);
const expectedExports = JSON.stringify({ ".": "./src/index.ts", "./conformance": "./conformance/index.ts" });
if (exportsField === expectedExports) pass("package.json exports only the contract entry and the conformance suite");
else fail(`package.json exports ${exportsField}, expected ${expectedExports}`);

const isCompilerLibrary = (file: string): boolean => /[\\/]typescript[^\\/]*[\\/]lib[\\/]lib\.[^\\/]+\.d\.ts$/.test(file);

/** Compiles one directory alone and returns every file of the program the compiler resolves from it. */
function program(directory: string, types: readonly string[]): readonly string[] | undefined {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-contract-boundary-"));
  try {
    const config = join(scratch, "tsconfig.json");
    writeFileSync(config, JSON.stringify({ extends: join(root, "tsconfig.json"), compilerOptions: { lib: ["es2024"], types, typeRoots: [join(root, "node_modules", "@types")], noEmit: true }, include: [join(root, directory)] }));
    try {
      execFileSync(tsc, ["-p", config], { cwd: root, stdio: "pipe", encoding: "utf8" });
    } catch (error) {
      fail(`${directory}/ does not compile on its own: ${String((error as { stdout?: string }).stdout ?? error).trim()}`);
      return undefined;
    }
    return execFileSync(tsc, ["-p", config, "--listFilesOnly"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const inside = (file: string, directory: string): boolean => !relative(join(root, directory), file).startsWith("..");
const name = (file: string): string => relative(root, file).split(sep).join("/");

const source = program("src", []);
if (source !== undefined) {
  const outside = source.filter((file) => !isCompilerLibrary(file) && !inside(file, "src"));
  if (outside.length === 0) pass(`src/ resolves only itself and the ECMAScript library (${source.filter((file) => !isCompilerLibrary(file)).length} modules)`);
  else for (const file of outside) fail(`src/ reaches ${name(file)}`);
}

const conformance = program("conformance", ["node"]);
if (conformance !== undefined) {
  // Node.js's types are @types/node and the undici types it depends on.
  const nodeTypes = /[\\/]node_modules[\\/](?:@types[\\/]node|undici-types)[\\/]/;
  const outside = conformance.filter((file) => !isCompilerLibrary(file) && !inside(file, "src") && !inside(file, "conformance") && !nodeTypes.test(file));
  if (outside.length === 0) pass("conformance/ resolves only src/, itself and Node.js's types");
  else for (const file of outside) fail(`conformance/ reaches ${name(file)}`);
}

const DYNAMIC = /\b(?:import|require)\s*\(/;
for (const directory of ["src", "conformance"]) {
  for (const file of readdirSync(join(root, directory)).filter((entry) => entry.endsWith(".ts"))) {
    const text = readFileSync(join(root, directory, file), "utf8");
    if (DYNAMIC.test(text)) fail(`${directory}/${file} loads a module dynamically`);
    else pass(`${directory}/${file} loads no module dynamically`);
  }
}

if (checks === 0 || failures.length > 0) {
  console.log(`\n${failures.length} of ${checks} boundary checks failed`);
  process.exit(1);
}
console.log(`\nALL ${checks} BOUNDARY CHECKS PASSED`);
