// Tests for scripts/branding.mjs against a synthetic checkout. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { compareBranding, reviewedFor, scanBranding } from "./branding.mjs";

const scratch = mkdtempSync(join(tmpdir(), "branding-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("finds shipped lines that name T3 Code and leaves out comments, tests, translations and Kiroshi's files", () => {
  const files = {
    "apps/web/index.html": "<title>T3 Code</title>\n",
    "apps/web/src/App.tsx": '// T3 Code comment\n  {/* T3 Code in JSX */}\n  const label = "T3 Code";\n * T3 Code doc\n',
    "apps/web/src/App.test.tsx": 'expect("T3 Code")\n',
    "apps/web/src/i18n/translations/fr.json": '{"a": "T3 Code"}\n',
    "apps/web/src/kiroshi/host/brand.ts": 'export const notice = "built on T3 Code";\n',
    "apps/web/public/manifest.webmanifest": '{"name": "T3 Code"}\n',
    "apps/web/public/NOTICE.txt": "T3 Code is licensed under the MIT License\n",
    "apps/web/src/Other.tsx": "export const other = 1;\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(scratch, path)), { recursive: true });
    writeFileSync(join(scratch, path), text);
  }
  assert.deepEqual(scanBranding(scratch), [
    { file: "apps/web/index.html", text: "<title>T3 Code</title>" },
    { file: "apps/web/src/App.tsx", text: 'const label = "T3 Code";' },
    { file: "apps/web/public/manifest.webmanifest", text: '{"name": "T3 Code"}' },
  ]);
});

test("reports each new line and each reviewed line that is gone, counting repeats", () => {
  const line = (text, file = "a.ts") => ({ file, text });
  const result = compareBranding([line("x"), line("x"), line("y")], [line("x"), line("z")]);
  assert.deepEqual(result, { unreviewed: [line("x"), line("y")], stale: [line("z")] });
  assert.deepEqual(compareBranding([line("x")], [{ ...line("x"), reason: "desktop" }]), { unreviewed: [], stale: [] });
});

test("applies a reviewed line to the releases it lists and an unscoped line to every release", () => {
  const every = { file: "a.ts", text: "x", reason: "server" };
  const older = { file: "a.ts", text: "y", reason: "server", releases: ["v1.0.0"] };
  const newer = { file: "a.ts", text: "z", reason: "server", releases: ["v1.1.0", "v1.2.0"] };
  assert.deepEqual(reviewedFor([every, older, newer], "v1.0.0"), [every, older]);
  assert.deepEqual(reviewedFor([every, older, newer], "v1.2.0"), [every, newer]);
  assert.deepEqual(reviewedFor([every, older, newer], "v2.0.0"), [every]);
  const found = [{ file: "a.ts", text: "x" }, { file: "a.ts", text: "z" }];
  assert.deepEqual(compareBranding(found, reviewedFor([every, older, newer], "v1.1.0")), { unreviewed: [], stale: [] });
  assert.deepEqual(compareBranding(found, reviewedFor([every, older, newer], "v1.0.0")), { unreviewed: [{ file: "a.ts", text: "z" }], stale: [{ file: "a.ts", text: "y" }] });
});
