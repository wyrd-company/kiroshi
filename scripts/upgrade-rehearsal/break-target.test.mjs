// Tests for the upgrade rehearsal's failure fixture. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { test } from "node:test";

import { breakTarget, judgeRefusal } from "./break-target.mjs";

const anchor = "          {rightPanelContent}\n        </ChatRightPanel>\n";
const text = `<Layout>\n${anchor}</Layout>\n`;

test("removes or duplicates the one occurrence of a target", () => {
  assert.equal(breakTarget(text, anchor, "remove"), "<Layout>\n</Layout>\n");
  assert.equal(breakTarget(text, anchor, "duplicate"), `<Layout>\n${anchor}${anchor}</Layout>\n`);
  assert.throws(() => breakTarget("<Layout />\n", anchor, "remove"), /occurs 0 times/);
  assert.throws(() => breakTarget(`${text}${text}`, anchor, "duplicate"), /occurs 2 times/);
  assert.throws(() => breakTarget(text, anchor, "rename"), /Unknown mode/);
  const template = "label={`${name} $& $'`}\n";
  assert.equal(breakTarget(`<a>\n${template}</a>\n`, template, "duplicate"), `<a>\n${template}${template}</a>\n`);
});

const change = { id: "right-panel-tab/chat-content", point: "right-panel-tab", file: "apps/web/src/components/ChatView.tsx" };
const refused = (code, overrides = {}) => ({
  status: 4,
  report: { result: "rejected", integration: { diagnostics: [{ change: change.id, point: change.point, file: change.file, code }] } },
  outputPresent: [],
  change,
  ...overrides,
});

test("passes only a refusal that names the change, its point, its file and the reason, with no output", () => {
  assert.deepEqual(judgeRefusal({ ...refused("missing-anchor"), mode: "remove" }), []);
  assert.deepEqual(judgeRefusal({ ...refused("ambiguous-anchor"), mode: "duplicate" }), []);
  assert.deepEqual(judgeRefusal({ ...refused("missing-anchor"), mode: "duplicate" }), ["The diagnostic code is missing-anchor, not ambiguous-anchor"]);
  assert.deepEqual(judgeRefusal({ ...refused("missing-anchor", { status: 0 }), mode: "remove" }), ["The build exited with 0, not 4"]);
  assert.deepEqual(judgeRefusal({ ...refused("missing-anchor", { outputPresent: ["dist.sha256"] }), mode: "remove" }), ["The refused build left output: dist.sha256"]);
  const elsewhere = refused("missing-anchor");
  elsewhere.report.integration.diagnostics[0] = { ...elsewhere.report.integration.diagnostics[0], point: "sidebar-widget", file: "apps/web/src/components/Sidebar.tsx" };
  assert.deepEqual(judgeRefusal({ ...elsewhere, mode: "remove" }), [
    "The diagnostic names extension point sidebar-widget, not right-panel-tab",
    "The diagnostic names apps/web/src/components/Sidebar.tsx, not apps/web/src/components/ChatView.tsx",
  ]);
  assert.deepEqual(judgeRefusal({ status: 1, report: null, outputPresent: [], change, mode: "remove" }), [
    "The build exited with 1, not 4",
    "The report result is missing, not rejected",
    "No diagnostic names right-panel-tab/chat-content",
  ]);
});
