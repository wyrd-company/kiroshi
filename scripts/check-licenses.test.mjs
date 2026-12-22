import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkPackagesLicenses, isLicenseAllowed } from "./check-licenses.mjs";

test("isLicenseAllowed accepts permissive licenses and SPDX OR/AND expressions", () => {
  for (const license of [
    "MIT",
    "Apache-2.0",
    "BlueOak-1.0.0",
    "BSD-3-Clause",
    "ISC",
    "(MIT OR GPL-3.0-only)",
    "MIT AND BSD-3-Clause",
    "(ISC OR MIT) AND BSD-3-Clause",
    "MIT AND (GPL-3.0-only OR Apache-2.0)",
    "GPL-3.0-only OR MIT AND BSD-3-Clause",
  ]) {
    assert.equal(isLicenseAllowed(license), true, license);
  }
});

test("isLicenseAllowed rejects missing, unknown, malformed, and copyleft-required licenses", () => {
  for (const license of [
    "",
    "GPL-3.0-only",
    "AGPL-3.0-only",
    "SSPL-1.0",
    "MIT AND GPL-3.0-only",
    "(GPL-3.0-only OR MIT OR ISC) AND GPL-3.0-only",
    "MIT AND (GPL-3.0-only OR AGPL-3.0-only)",
    "MIT OR (unclosed",
    "(MIT))",
    "MIT WITH LLVM-exception",
    "UNLICENSED",
  ]) {
    assert.equal(isLicenseAllowed(license), false, JSON.stringify(license));
  }
});

test("checkPackagesLicenses passes for allowed manifests and reports violations", () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-licenses-"));
  try {
    const okPkg = join(scratch, "packages", "demo", "node_modules", ".pnpm", "foo@1.0.0", "node_modules", "foo");
    mkdirSync(okPkg, { recursive: true });
    writeFileSync(join(okPkg, "package.json"), JSON.stringify({ name: "foo", version: "1.0.0", license: "MIT" }), "utf8");

    const pass = checkPackagesLicenses(scratch, ["packages/demo"]);
    assert.equal(pass.checked, 1);
    assert.deepEqual(pass.violations, []);

    const badPkg = join(scratch, "packages", "demo", "node_modules", ".pnpm", "bar@2.0.0", "node_modules", "@scope", "bar");
    mkdirSync(badPkg, { recursive: true });
    writeFileSync(join(badPkg, "package.json"), JSON.stringify({ name: "@scope/bar", version: "2.0.0", license: "AGPL-3.0-only" }), "utf8");

    const fail = checkPackagesLicenses(scratch, ["packages/demo"]);
    assert.equal(fail.checked, 2);
    assert.equal(fail.violations.length, 1);
    assert.match(fail.violations[0], /@scope\/bar@2\.0\.0.*AGPL-3\.0-only/u);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
