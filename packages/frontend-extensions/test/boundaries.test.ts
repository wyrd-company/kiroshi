import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const TOOL = fileURLToPath(new URL("../tools/check-boundaries.ts", import.meta.url));
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

function run(root: string): { readonly status: number; readonly output: string } {
  try {
    const output = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", TOOL, "--root", root], { encoding: "utf8" });
    return { status: 0, output };
  } catch (error) {
    const failed = error as { status: number; stdout: string };
    return { status: failed.status, output: failed.stdout };
  }
}

async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kiroshi-boundaries-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const cleanPackage = {
  "package.json": JSON.stringify({ name: "probe", devDependencies: { typescript: "7.0.2" } }),
  "src/index.ts": 'export * from "./contract.ts";\n',
  "src/contract.ts": "export interface ThreadRef {\n  readonly environmentId: string;\n  readonly threadId: string;\n}\n",
  "fixtures/plugin.ts": 'import type { ThreadRef } from "../src/index.ts";\nexport const describe = (thread: ThreadRef): string => thread.threadId;\n',
};

describe("boundary check", () => {
  it("passes on this package", () => {
    const { status, output } = run(PACKAGE);
    assert.equal(status, 0, output);
    assert.match(output, /ALL \d+ CHECKS PASSED/);
  });

  it("passes on a clean probe package", async () => {
    const root = await tree(cleanPackage);
    try {
      const { status, output } = run(root);
      assert.equal(status, 0, output);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails on each kind of dependency the contract must not have", async () => {
    const root = await tree({
      ...cleanPackage,
      "package.json": JSON.stringify({ name: "probe", dependencies: { "@t3tools/contracts": "0.1.16" }, peerDependencies: { react: "19" } }),
      "src/contract.ts":
        'import type { ScopedThreadRef } from "@t3tools/contracts";\nexport interface Scope {\n  readonly thread: ScopedThreadRef;\n  readonly bearerToken: string;\n}\nexport const outside = await import("../../outside.ts");\n',
      "src/extra.ts": 'export { x } from "../escape.ts";\nexport const key = "clerkPublishableKey";\n',
      "fixtures/runtime.ts": 'import { CONTRACT_VERSION } from "../src/index.ts";\nexport default { contractVersion: CONTRACT_VERSION };\n',
      "fixtures/upstream.ts": 'import type { ThreadId } from "~/types";\nimport type { Thread } from "../../t3code/apps/web/src/types.ts";\nexport const id = (value: ThreadId, thread: Thread) => [value, thread];\n',
      "fixtures/mixed.ts": 'import { type ThreadRef } from "../src/index.ts";\nexport const f = (thread: ThreadRef) => thread;\n',
    });
    try {
      const { status, output } = run(root);
      assert.equal(status, 1, output);
      const failures = output.split("\n").filter((line) => line.startsWith("FAIL "));
      assert.deepEqual(failures, [
        "FAIL package.json declares dependencies: @t3tools/contracts",
        "FAIL package.json declares peerDependencies: react",
        "FAIL src/contract.ts imports @t3tools/contracts, outside src/ (a private upstream module)",
        "FAIL src/contract.ts imports ../../outside.ts, outside src/",
        "FAIL src/contract.ts names a credential: bearerToken",
        "FAIL src/extra.ts imports ../escape.ts, outside src/",
        "FAIL src/extra.ts names a credential: clerkPublishableKey",
        "FAIL fixtures/mixed.ts imports ../src/index.ts at runtime",
        "FAIL fixtures/runtime.ts imports ../src/index.ts at runtime",
        "FAIL fixtures/upstream.ts imports types from ~/types, not ../src/index.ts (a private upstream module)",
        "FAIL fixtures/upstream.ts imports types from ../../t3code/apps/web/src/types.ts, not ../src/index.ts (a private upstream module)",
      ]);
      assert.match(output, /11 of \d+ checks failed/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds imports by syntax: import type expressions and imports after another statement on a line", async () => {
    const root = await tree({
      ...cleanPackage,
      "src/contract.ts":
        'export interface ThreadRef {\n  readonly environmentId: string;\n  readonly threadId: string;\n}\nexport const marker = 1; import { readFileSync } from "node:fs";\nexport type Parsed = import("node:path").ParsedPath;\n',
      "fixtures/type-expression.ts":
        'import type { ThreadRef } from "../src/index.ts";\nexport const parse = (thread: ThreadRef, path: import("node:path").ParsedPath): string => thread.threadId + path.base;\n',
      "fixtures/same-line.ts":
        'export const first = 1; import type { ThreadId } from "@t3tools/contracts";\nexport const second = (value: ThreadId) => value;\n',
      "fixtures/typeof-import.ts": 'export type Module = typeof import("@t3tools/client-runtime");\nexport const none = 0;\n',
    });
    try {
      const { status, output } = run(root);
      assert.equal(status, 1, output);
      const failures = output.split("\n").filter((line) => line.startsWith("FAIL "));
      assert.deepEqual(failures, [
        "FAIL src/contract.ts imports node:fs, outside src/",
        "FAIL src/contract.ts imports node:path, outside src/",
        "FAIL fixtures/same-line.ts imports types from @t3tools/contracts, not ../src/index.ts (a private upstream module)",
        "FAIL fixtures/type-expression.ts imports types from node:path, not ../src/index.ts",
        "FAIL fixtures/typeof-import.ts imports types from @t3tools/client-runtime, not ../src/index.ts (a private upstream module)",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects dynamic imports whose specifier is a template or an expression", async () => {
    const root = await tree({
      ...cleanPackage,
      "src/contract.ts":
        'export interface ThreadRef {\n  readonly environmentId: string;\n  readonly threadId: string;\n}\nexport const load = () => import(`node:path`);\nexport const named = (name: string) => import(name);\nexport const joined = () => import("node:" + "os");\nexport const local = () => import(`./index.ts`);\n',
      "fixtures/dynamic.ts": 'export const load = () => import(`node:path`);\nexport const named = (name: string) => require(`${name}`);\n',
    });
    try {
      const { status, output } = run(root);
      assert.equal(status, 1, output);
      const failures = output.split("\n").filter((line) => line.startsWith("FAIL "));
      assert.deepEqual(failures, [
        "FAIL src/contract.ts imports node:path, outside src/",
        "FAIL src/contract.ts imports a computed module specifier, which the check cannot keep inside src/",
        "FAIL src/contract.ts imports a computed module specifier, which the check cannot keep inside src/",
        "FAIL fixtures/dynamic.ts imports node:path at runtime",
        "FAIL fixtures/dynamic.ts imports a computed module specifier at runtime",
      ]);
      assert.match(output, /PASS src\/contract.ts imports \.\/index.ts/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores import text in comments, strings, templates and regular expressions", async () => {
    const root = await tree({
      ...cleanPackage,
      "src/contract.ts":
        'export interface ThreadRef {\n  readonly environmentId: string;\n  readonly threadId: string;\n}\n// import { x } from "node:fs";\n/* import("node:path") */\nexport const text = \'import { y } from "node:os"\';\nexport const pattern = /import\\("[^"]*"\\)/;\nexport const template = `import("${"node:net"}")`;\nexport const after = 1; // require("node:child_process")\n',
    });
    try {
      const { status, output } = run(root);
      assert.equal(status, 0, output);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails when there is nothing to check", async () => {
    const root = await tree({ "package.json": "{}" });
    try {
      const { status, output } = run(root);
      assert.equal(status, 1, output);
      assert.match(output, /FAIL src\/ has no TypeScript modules/);
      assert.match(output, /FAIL fixtures\/ has no plugin fixtures/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
