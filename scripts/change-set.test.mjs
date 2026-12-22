// Tests for scripts/change-set.mjs against synthetic upstream files. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";

import actualChangeSet from "../derivation/change-set.mjs";

import { ChangeSetError, formatDiagnostic, IntegrationError, planChangeSet, undoWrites, validateChangeSet, writePlan } from "./change-set.mjs";

const scratch = mkdtempSync(join(tmpdir(), "change-set-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
function fixture(files) {
  const root = join(scratch, `case-${(counter += 1)}`);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const upstream = () =>
  fixture({
    "apps/web/src/bootstrap.ts": 'import { a } from "./a";\n\nexport const boot = start();\n',
    "apps/web/index.html": "<title>Stock</title>\n<body></body>\n",
    "apps/web/public/icon.png": "STOCK-ICON",
    "apps/web/src/twice.ts": "same\nsame\n",
  });
const kiroshi = () =>
  fixture({
    "derivation/web/kiroshi/runtime.ts": "export const runtime = 1;\n",
    "derivation/web/kiroshi/nested/mark.tsx": "export const mark = 2;\n",
    "derivation/identity/icon.png": "KIROSHI-ICON",
    "derivation/notes.txt": "added\n",
  });

const base = { purpose: "runtime", reason: "test" };
const goodSet = () => ({
  schema: 1,
  changes: [
    { ...base, id: "runtime/import", kind: "edit", file: "apps/web/src/bootstrap.ts", anchor: 'import { a } from "./a";\n', mode: "after", text: 'import { start as startKiroshi } from "./kiroshi/runtime";\n' },
    { ...base, id: "runtime/call", kind: "edit", file: "apps/web/src/bootstrap.ts", anchor: "export const boot = start();\n", mode: "after", text: "startKiroshi(boot);\n" },
    { ...base, purpose: "identity", id: "identity/title", kind: "edit", file: "apps/web/index.html", anchor: "<title>Stock</title>", mode: "replace", text: "<title>Kiroshi</title>" },
    { ...base, purpose: "identity", id: "identity/before", kind: "edit", file: "apps/web/index.html", anchor: "<body>", mode: "before", text: "<!-- kiroshi -->\n" },
    { ...base, purpose: "identity", id: "identity/icon", kind: "replace", file: "apps/web/public/icon.png", sha256: sha256("STOCK-ICON"), from: "derivation/identity/icon.png" },
    { ...base, id: "runtime/files", kind: "copy-tree", to: "apps/web/src/kiroshi", from: "derivation/web/kiroshi" },
    { ...base, purpose: "notice", id: "notice/notes", kind: "add", to: "apps/web/public/NOTES.txt", from: "derivation/notes.txt" },
    { ...base, purpose: "notice", id: "notice/generated", kind: "generate", to: "apps/web/public/NOTICE.txt", generator: "notice" },
  ],
});
const generators = { notice: (context) => `Notice for ${context.tag}\n` };

describe("change set validation", () => {
  test("accepts a well-formed change set", () => {
    assert.doesNotThrow(() => validateChangeSet(goodSet(), { generators }));
  });

  test("names every problem in one error", () => {
    const set = goodSet();
    set.changes.push({ ...base, id: "runtime/import", kind: "edit", file: "../outside.ts", anchor: "", mode: "sideways", text: "x", ordr: 1 });
    set.changes.push({ ...base, id: "no-reason", reason: "", kind: "add", to: "/abs", from: "x" });
    set.changes.push({ ...base, id: "point-only", kind: "edit", file: "a.ts", anchor: "a", mode: "after", text: "b", point: "sidebar-widget" });
    set.changes.push({ ...base, id: "dup-target", kind: "add", to: "apps/web/public/NOTES.txt", from: "derivation/notes.txt" });
    set.changes.push({ ...base, id: "gen", kind: "generate", to: "x.txt", generator: "unknown" });
    const error = (() => {
      try {
        validateChangeSet(set, { generators });
      } catch (caught) {
        return caught;
      }
    })();
    assert.ok(error instanceof ChangeSetError);
    for (const fragment of [
      "runtime/import: id is used by another change",
      "runtime/import: ordr is not a member of a edit change",
      "runtime/import: file must be a relative path inside the checkout",
      "runtime/import: anchor must be non-empty text",
      "runtime/import: mode must be one of replace, before, after",
      "no-reason: reason must say why the change exists",
      "no-reason: to must be a relative path inside the checkout",
      "point-only: point and contractVersion go together",
      "point-only: an extension-point change, and only one, names point and contractVersion",
      "dup-target: apps/web/public/NOTES.txt is already written by notice/notes",
      "gen: generator must be one of notice",
    ]) {
      assert.ok(error.message.includes(fragment), `missing: ${fragment}\n${error.message}`);
    }
  });
});

describe("planning and applying", () => {
  test("applies every kind of change in order", () => {
    const checkout = upstream();
    const plan = planChangeSet(goodSet(), { checkout, kiroshiRoot: kiroshi(), generators, context: { tag: "v1" } });
    assert.deepEqual(plan.diagnostics, []);
    writePlan(plan, checkout);
    assert.equal(
      readFileSync(join(checkout, "apps/web/src/bootstrap.ts"), "utf8"),
      'import { a } from "./a";\nimport { start as startKiroshi } from "./kiroshi/runtime";\n\nexport const boot = start();\nstartKiroshi(boot);\n',
    );
    assert.equal(readFileSync(join(checkout, "apps/web/index.html"), "utf8"), "<title>Kiroshi</title>\n<!-- kiroshi -->\n<body></body>\n");
    assert.equal(readFileSync(join(checkout, "apps/web/public/icon.png"), "utf8"), "KIROSHI-ICON");
    assert.equal(readFileSync(join(checkout, "apps/web/src/kiroshi/nested/mark.tsx"), "utf8"), "export const mark = 2;\n");
    assert.equal(readFileSync(join(checkout, "apps/web/public/NOTICE.txt"), "utf8"), "Notice for v1\n");
    assert.deepEqual(
      plan.results.map((result) => [result.id, result.result]),
      goodSet().changes.map((change) => [change.id, "applied"]),
    );
    assert.equal(plan.results.find((result) => result.id === "runtime/files").files, 2);
  });

  test("plans the same files from the same input every time", () => {
    const checkout = upstream();
    const root = kiroshi();
    const flatten = (plan) => [...plan.files.entries()].map(([path, entry]) => [path, entry.content.toString("base64"), entry.changes]);
    assert.deepEqual(flatten(planChangeSet(goodSet(), { checkout, kiroshiRoot: root, generators, context: { tag: "v1" } })), flatten(planChangeSet(goodSet(), { checkout, kiroshiRoot: root, generators, context: { tag: "v1" } })));
  });

  test("an applied checkout cannot take the change set again", () => {
    const checkout = upstream();
    const root = kiroshi();
    writePlan(planChangeSet(goodSet(), { checkout, kiroshiRoot: root, generators, context: { tag: "v1" } }), checkout);
    const again = planChangeSet(goodSet(), { checkout, kiroshiRoot: root, generators, context: { tag: "v1" } });
    assert.deepEqual(
      again.diagnostics.map((diagnostic) => [diagnostic.change, diagnostic.code]),
      [
        ["identity/title", "missing-anchor"],
        ["identity/icon", "changed-file"],
        ["runtime/files", "target-exists"],
        ["notice/notes", "target-exists"],
        ["notice/generated", "target-exists"],
      ],
    );
    // The insertions would accumulate, so the build always starts from a clean checkout and
    // refuses one with changes; see kiroshi-build.test.mjs.
  });

  test("reports every missing, ambiguous and changed location with its file", () => {
    const checkout = upstream();
    const set = goodSet();
    set.changes[0].anchor = "import { gone } from \"./gone\";\n";
    set.changes.push({ ...base, id: "runtime/twice", kind: "edit", file: "apps/web/src/twice.ts", anchor: "same\n", mode: "after", text: "x\n" });
    set.changes.push({ ...base, id: "runtime/absent", kind: "edit", file: "apps/web/src/absent.ts", anchor: "a", mode: "after", text: "b" });
    set.changes[4].sha256 = sha256("OLDER-ICON");
    const plan = planChangeSet(set, { checkout, kiroshiRoot: kiroshi(), generators, context: { tag: "v1" } });
    assert.deepEqual(
      plan.diagnostics.map((diagnostic) => [diagnostic.change, diagnostic.file, diagnostic.code]),
      [
        ["runtime/import", "apps/web/src/bootstrap.ts", "missing-anchor"],
        ["identity/icon", "apps/web/public/icon.png", "changed-file"],
        ["runtime/twice", "apps/web/src/twice.ts", "ambiguous-anchor"],
        ["runtime/absent", "apps/web/src/absent.ts", "missing-file"],
      ],
    );
    assert.match(formatDiagnostic(plan.diagnostics[2]), /^runtime\/twice \(apps\/web\/src\/twice\.ts\): ambiguous-anchor: the anchor "same" occurs 2 times/);
    assert.throws(() => writePlan(plan, checkout), (error) => error instanceof IntegrationError && error.diagnostics.length === 4);
    assert.equal(readFileSync(join(checkout, "apps/web/index.html"), "utf8"), "<title>Stock</title>\n<body></body>\n", "nothing is written when a location fails");
  });

  test("checks the extension point and contract version an integration edit declares", () => {
    const checkout = upstream();
    const point = (id, pointId, contractVersion) => ({ id, purpose: "extension-point", reason: "test", kind: "edit", file: "apps/web/index.html", anchor: "<body>", mode: "after", text: `<!-- ${id} -->`, point: pointId, contractVersion });
    const set = {
      schema: 1,
      changes: [point("ok", "sidebar-widget", "1.0"), point("unknown", "toolbar-widget", "1.0"), point("newer", "right-panel-tab", "1.9"), point("major", "thread-field", "2.0"), point("malformed", "sidebar-page", "v1")],
    };
    validateChangeSet(set);
    const plan = planChangeSet(set, { checkout, kiroshiRoot: kiroshi() });
    assert.deepEqual(
      plan.diagnostics.map((diagnostic) => [diagnostic.change, diagnostic.point, diagnostic.code]),
      [
        ["unknown", "toolbar-widget", "unknown-extension-point"],
        ["newer", "right-panel-tab", "incompatible-contract-version"],
        ["major", "thread-field", "incompatible-contract-version"],
        ["malformed", "sidebar-page", "invalid-contract-version"],
      ],
    );
    assert.match(formatDiagnostic(plan.diagnostics[0]), /^unknown \(extension point toolbar-widget, apps\/web\/index\.html\): unknown-extension-point: /);
  });

  test("refuses a path beneath a file and writes nothing", () => {
    const checkout = upstream();
    writeFileSync(join(checkout, "apps/web/src/kiroshi"), "an upstream file where the runtime folder would go\n");
    const set = goodSet();
    set.changes = set.changes.filter((change) => ["identity/title", "runtime/files"].includes(change.id)).map((change) => (change.id === "runtime/files" ? { ...change, to: "apps/web/src/kiroshi/host" } : change));
    const plan = planChangeSet(set, { checkout, kiroshiRoot: kiroshi(), generators, context: { tag: "v1" } });
    assert.deepEqual(
      plan.diagnostics.map((diagnostic) => [diagnostic.change, diagnostic.file, diagnostic.code]),
      [["runtime/files", "apps/web/src/kiroshi", "blocked-path"]],
    );
    assert.match(formatDiagnostic(plan.diagnostics[0]), /apps\/web\/src\/kiroshi is a file in this release, so apps\/web\/src\/kiroshi\/host\/(nested\/mark\.tsx|runtime\.ts) cannot be written beneath it/);
    assert.throws(() => writePlan(plan, checkout), IntegrationError);
    assert.equal(readFileSync(join(checkout, "apps/web/index.html"), "utf8"), "<title>Stock</title>\n<body></body>\n", "the title edit was not written");
  });

  test("refuses a path through a symbolic link, which could leave the checkout", () => {
    const checkout = upstream();
    const outside = mkdtempSync(join(scratch, "outside-"));
    symlinkSync(outside, join(checkout, "apps/web/src/kiroshi"));
    const set = { schema: 1, changes: [goodSet().changes.find((change) => change.id === "runtime/files")] };
    const plan = planChangeSet(set, { checkout, kiroshiRoot: kiroshi() });
    assert.deepEqual(plan.diagnostics.map((diagnostic) => [diagnostic.file, diagnostic.code]), [["apps/web/src/kiroshi", "target-exists"]]);
    const nested = { schema: 1, changes: [{ ...base, id: "runtime/nested", kind: "add", to: "apps/web/src/kiroshi/inner/file.ts", from: "derivation/notes.txt" }] };
    const nestedPlan = planChangeSet(nested, { checkout, kiroshiRoot: kiroshi() });
    assert.deepEqual(nestedPlan.diagnostics.map((diagnostic) => [diagnostic.file, diagnostic.code]), [["apps/web/src/kiroshi", "blocked-path"]]);
    assert.match(nestedPlan.diagnostics[0].message, /is a symbolic link in this release/);
  });

  test("refuses one planned path inside another", () => {
    const checkout = upstream();
    const set = {
      schema: 1,
      changes: [
        { ...base, id: "notice/a", kind: "add", to: "apps/web/public/extra", from: "derivation/notes.txt" },
        { ...base, id: "notice/b", kind: "add", to: "apps/web/public/extra/inner.txt", from: "derivation/notes.txt" },
      ],
    };
    const plan = planChangeSet(set, { checkout, kiroshiRoot: kiroshi() });
    assert.deepEqual(
      plan.diagnostics.map((diagnostic) => [diagnostic.change, diagnostic.file, diagnostic.code]),
      [
        ["notice/b", "apps/web/public/extra", "path-conflict"],
        ["notice/a", "apps/web/public/extra", "path-conflict"],
      ],
    );
  });

  test("restores the checkout when a write fails part way", { skip: process.getuid?.() === 0 ? "root ignores folder permissions" : false }, () => {
    const checkout = upstream();
    const plan = planChangeSet(goodSet(), { checkout, kiroshiRoot: kiroshi(), generators, context: { tag: "v1" } });
    assert.deepEqual(plan.diagnostics, []);
    // apps/web/index.html is written before apps/web/public/NOTICE.txt, which this refuses.
    chmodSync(join(checkout, "apps/web/public"), 0o555);
    try {
      assert.throws(() => writePlan(plan, checkout), /EACCES/);
    } finally {
      chmodSync(join(checkout, "apps/web/public"), 0o755);
    }
    assert.equal(readFileSync(join(checkout, "apps/web/index.html"), "utf8"), "<title>Stock</title>\n<body></body>\n");
    assert.equal(readFileSync(join(checkout, "apps/web/src/bootstrap.ts"), "utf8"), 'import { a } from "./a";\n\nexport const boot = start();\n');
    assert.equal(existsSync(join(checkout, "apps/web/public/NOTICE.txt")), false);
    assert.equal(existsSync(join(checkout, "apps/web/src/kiroshi")), false, "the folders it created are gone");
    assert.notEqual(plan.results[0].result, "applied");
  });

  test("keeps the write error and undoes every earlier write when an existing target is read-only", { skip: process.getuid?.() === 0 ? "root ignores file permissions" : false }, () => {
    const checkout = upstream();
    const plan = planChangeSet(goodSet(), { checkout, kiroshiRoot: kiroshi(), generators, context: { tag: "v1" } });
    assert.deepEqual(plan.diagnostics, []);
    // index.html and NOTICE.txt are written before bootstrap.ts, which refuses the write.
    const target = join(checkout, "apps/web/src/bootstrap.ts");
    chmodSync(target, 0o444);
    let thrown;
    try {
      writePlan(plan, checkout);
    } catch (error) {
      thrown = error;
    } finally {
      chmodSync(target, 0o644);
    }
    assert.equal(thrown?.code, "EACCES", "the write error itself is rethrown");
    assert.equal(thrown.path, target);
    assert.deepEqual(thrown.undoFailures, [], "the unchanged read-only target is not written again");
    assert.equal(readFileSync(join(checkout, "apps/web/index.html"), "utf8"), "<title>Stock</title>\n<body></body>\n");
    assert.equal(readFileSync(target, "utf8"), 'import { a } from "./a";\n\nexport const boot = start();\n');
    assert.equal(existsSync(join(checkout, "apps/web/public/NOTICE.txt")), false);
    assert.equal(existsSync(join(checkout, "apps/web/src/kiroshi")), false);
  });

  test("undoes every other write when one cannot be undone, and names it", { skip: process.getuid?.() === 0 ? "root ignores file permissions" : false }, () => {
    const dir = mkdtempSync(join(tmpdir(), "undo-"));
    const file = (name, content) => {
      writeFileSync(join(dir, name), content);
      return join(dir, name);
    };
    const replaced = file("replaced.txt", "changed");
    const stuck = file("stuck.txt", "changed");
    const created = file("created.txt", "new");
    mkdirSync(join(dir, "made", "deep"), { recursive: true });
    chmodSync(stuck, 0o444);
    let failures;
    try {
      // Written in this order, so undone from the last: created, stuck, replaced, then the folder.
      failures = undoWrites([{ folder: join(dir, "made") }, { file: replaced, original: Buffer.from("before") }, { file: stuck, original: Buffer.from("before") }, { file: created, original: null }]);
    } finally {
      chmodSync(stuck, 0o644);
    }
    assert.deepEqual(failures.map((failure) => [failure.path, failure.code]), [[stuck, "EACCES"]]);
    assert.equal(readFileSync(replaced, "utf8"), "before", "a write before the stuck one is still undone");
    assert.equal(existsSync(created), false);
    assert.equal(existsSync(join(dir, "made")), false);
    assert.equal(readFileSync(stuck, "utf8"), "changed");
  });
});


test("the derived inherited theme retains its identifier and uses Rose", () => {
  const path = "packages/shared/src/themePalettes.ts";
  const checkout = fixture({ [path]: 'export const theme = {\n  id: "t3-chat",\n  label: "T3 Chat",\n  colors: {}\n};\n' });
  const changes = actualChangeSet.changes.filter((change) => change.file === path);
  const plan = planChangeSet({ schema: 1, changes }, { checkout, kiroshiRoot: kiroshi() });
  assert.deepEqual(plan.diagnostics, []);
  writePlan(plan, checkout);
  assert.match(readFileSync(join(checkout, path), "utf8"), /id: "t3-chat",\n  label: "Rose",/u);
});

test("the derived Vite config disables source maps in build output", () => {
  const path = "apps/web/vite.config.ts";
  const checkout = fixture({
    [path]: [
      'const buildSourcemap: boolean | "hidden" =',
      '  sourcemapEnv === "0" || sourcemapEnv === "false"',
      "    ? false",
      '    : sourcemapEnv === "hidden"',
      '      ? "hidden"',
      "      : true;",
      'const title = formatAppDisplayName({ baseName: "T3 Code", stageLabel });',
      "",
    ].join("\n"),
  });
  const changes = actualChangeSet.changes.filter((change) => change.file === path);
  const plan = planChangeSet({ schema: 1, changes }, { checkout, kiroshiRoot: kiroshi() });
  assert.deepEqual(plan.diagnostics, []);
  writePlan(plan, checkout);
  const updated = readFileSync(join(checkout, path), "utf8");
  assert.match(updated, /const buildSourcemap: boolean \| "hidden" = false;/u);
  assert.match(updated, /baseName: "Kiroshi"/u);
});
