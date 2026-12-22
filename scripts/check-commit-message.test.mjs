import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateCommitMessage } from "./check-commit-message.mjs";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "check-commit-message.mjs");

test("accepts valid Conventional Commit headers and Git-generated headers", () => {
  for (const header of [
    "feat: add plugin discovery",
    "fix(service): preserve session expiry on reload",
    "chore(release)!: drop legacy manifest field",
    "Merge branch 'main' into feat/example",
    'Revert "feat: add plugin discovery"',
    "fixup! feat: add plugin discovery",
    "squash! fix(service): preserve session expiry",
    "amend! chore: tidy taskfile",
  ]) {
    assert.equal(validateCommitMessage(`${header}\n\nOptional body.\n`).ok, true, header);
  }
});

test("rejects non-conventional commit headers", () => {
  for (const header of [
    "",
    "Update readme",
    "Feat: capitalized type",
    "feat:missing space",
    "feat(): empty scope",
    "feat(scope): ",
  ]) {
    assert.equal(validateCommitMessage(`${header}\n`).ok, false, JSON.stringify(header));
  }
});

test("CLI exits 0 for valid message file and non-zero for invalid message file", () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-commit-msg-"));
  try {
    const validFile = join(scratch, "valid.txt");
    writeFileSync(validFile, "chore(repo): add lefthook configuration\n", "utf8");
    execFileSync(process.execPath, [SCRIPT, validFile], { stdio: "pipe" });

    const invalidFile = join(scratch, "invalid.txt");
    writeFileSync(invalidFile, "not a conventional commit\n", "utf8");
    assert.throws(() => {
      execFileSync(process.execPath, [SCRIPT, invalidFile], { stdio: "pipe" });
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
