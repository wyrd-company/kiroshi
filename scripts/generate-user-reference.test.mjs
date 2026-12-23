import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { generateCliReference } from "./generate-user-reference.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-gen-ref-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("cli-and-configuration.md matches docs/specifications/configuration.yml and detects specification drift", () => {
  const committed = readFileSync(resolve(REPO_ROOT, "docs/user/cli-and-configuration.md"), "utf8");
  const rendered = generateCliReference();
  assert.equal(rendered, committed);

  // Mutating configuration.yml changes the generated page so `--check` catches drift.
  const specRaw = readFileSync(resolve(REPO_ROOT, "docs/specifications/configuration.yml"), "utf8");
  const mutatedSpec = specRaw.replaceAll("/etc/kiroshi/config.yml", "/etc/kiroshi/custom-system.yml");
  assert.notEqual(mutatedSpec, specRaw);
  const tempSpecPath = join(scratch, "configuration.yml");
  writeFileSync(tempSpecPath, mutatedSpec, "utf8");
  const drifted = generateCliReference({ specPath: tempSpecPath });
  assert.notEqual(drifted, committed);
  assert.match(drifted, /\/etc\/kiroshi\/custom-system\.yml/);
});
