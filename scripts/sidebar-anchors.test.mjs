import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import changeSet from "../derivation/change-set.mjs";
import fixtureChangeSet from "../derivation/fixtures/sidebar-change-set.mjs";
import { planChangeSet, validateChangeSet } from "./change-set.mjs";

test("the sidebar fixture overlay adds no code to the production change set", () => {
  assert(!changeSet.changes.some(({ id }) => id.startsWith("fixture/")));
  const fixture = fixtureChangeSet.changes.filter(({ id }) => id.startsWith("fixture/"));
  assert(fixture.some(({ id }) => id === "fixture/sidebar"));
  assert(fixture.some(({ id }) => id === "fixture/desktop-control"));
  assert(fixture.some(({ id }) => id === "fixture/sidebar-seed"));
  assert.deepEqual(fixtureChangeSet.changes.filter(({ id }) => !id.startsWith("fixture/")), changeSet.changes);
});

for (const id of ["sidebar-widget/region", "sidebar-page/route", "sidebar-page/icons", "thread-field/filter", "thread-field/menu-sections"]) {
  test(`a dropped upstream sidebar hook rejects ${id}`, (t) => {
    const checkout = mkdtempSync(join(tmpdir(), "kiroshi-sidebar-anchor-"));
    t.after(() => rmSync(checkout, { recursive: true, force: true }));
    const hook = changeSet.changes.find((change) => change.id === id);
    const path = join(checkout, hook.file);
    const isolated = validateChangeSet({ schema: 1, changes: [hook] });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, hook.anchor);
    assert.deepEqual(planChangeSet(isolated, { checkout, kiroshiRoot: checkout }).diagnostics, []);
    writeFileSync(path, "// Upstream removed the integration location.\n");
    const { diagnostics } = planChangeSet(isolated, { checkout, kiroshiRoot: checkout });
    assert.deepEqual(diagnostics.map(({ change, code, file, point }) => ({ change, code, file, point })), [{
      change: id,
      code: "missing-anchor",
      file: hook.file,
      point: hook.point,
    }]);
  });
}
