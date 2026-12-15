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
