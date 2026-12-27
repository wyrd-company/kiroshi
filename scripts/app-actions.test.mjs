import assert from "node:assert/strict";
import test from "node:test";
import { fileLocation, notificationContent, startThread } from "../derivation/web/kiroshi/app-actions.ts";

const project = { environmentId: "env", projectId: "p" };
const thread = { environmentId: "env", threadId: "t" };

test("shows plain, bounded notification text only", () => {
  assert.deepEqual(notificationContent({ title: " Saved " }), { type: "info", title: "Saved" });
  assert.deepEqual(notificationContent({ type: "error", title: "No", description: "Why" }), { type: "error", title: "No", description: "Why" });
  const long = notificationContent({ title: "😀".repeat(201), description: "x".repeat(1_001) });
  assert.equal(long.title, `${"😀".repeat(199)}…`);
  assert.equal(long.description, `${"x".repeat(999)}…`);
  for (const bad of [undefined, {}, { title: " " }, { title: { props: {} } }, { title: "Saved", type: "loading" }])
    assert.throws(() => notificationContent(bad), TypeError);
});

test("opens files inside the workspace only", () => {
  assert.deepEqual(fileLocation("./src//a.ts", { thread }), { path: "src/a.ts" });
  assert.deepEqual(fileLocation("src\\a.ts", { thread, line: 12 }), { path: "src/a.ts", line: 12 });
  for (const path of ["", ".", "/etc/passwd", "\\\\host\\share", "C:\\a", "~/a", "../a", "src/../../a", "./C:/a", ".\\C:\\a", "./~/a", "././/~", undefined])
    assert.throws(() => fileLocation(path, { thread }), TypeError, String(path));
  for (const line of [0, -1, 1.5, Number.NaN, "3"]) assert.throws(() => fileLocation("a", { thread, line }), TypeError, String(line));
});

test("starts a thread and says whether its prompt was used", async () => {
  const opened = [];
  const threads = (draft, result = { draftId: "d", threadId: "t" }) => ({
    hasProject: (ref) => ref.projectId === "p",
    open: async (...args) => (opened.push(args), result),
    draftText: () => draft,
  });
  assert.deepEqual(await startThread(threads("Review this"), project, { prompt: "Review this" }), { ok: true, thread, promptUsed: true });
  assert.deepEqual(await startThread(threads("The user's text"), project, { prompt: "Review this" }), { ok: true, thread, promptUsed: false });
  for (const options of [undefined, { prompt: " " }]) assert.deepEqual(await startThread(threads(""), project, options), { ok: true, thread, promptUsed: false });
  assert.deepEqual(opened.map(([, prompt]) => prompt), ["Review this", "Review this", undefined, undefined]);
  assert.deepEqual(await startThread(threads("", null), project), { ok: false, reason: "failed" });
  opened.length = 0;
  assert.deepEqual(await startThread(threads(""), { ...project, projectId: "x" }), { ok: false, reason: "unknown-project" });
  assert.equal(opened.length, 0);
});
