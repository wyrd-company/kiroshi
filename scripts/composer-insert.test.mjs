import assert from "node:assert/strict";
import test from "node:test";
import { insertComposerText, withTrailingBoundary } from "../derivation/web/kiroshi/composer.ts";

const thread = { environmentId: "env", threadId: "a" };

test("inserts through the composer and names the thread it was given", () => {
  const calls = [];
  const composer = { insertTextAtCursor: (...args) => (calls.push(args), null) };
  assert.deepEqual(insertComposerText(composer, "Review this", { thread }), { ok: true });
  assert.deepEqual(insertComposerText(composer, "Review this"), { ok: true });
  assert.deepEqual(calls, [["Review this", thread], ["Review this", undefined]]);
});

test("passes on the composer's refusal", () => {
  for (const reason of ["other-thread", "not-accepting"])
    assert.deepEqual(insertComposerText({ insertTextAtCursor: () => reason }, "Review this", { thread }), { ok: false, reason });
});

test("refuses without a composer and without text", () => {
  assert.deepEqual(insertComposerText(null, "Review this"), { ok: false, reason: "no-composer" });
  const composer = { insertTextAtCursor: () => assert.fail("inserted") };
  for (const text of ["", undefined, 7]) assert.deepEqual(insertComposerText(composer, text), { ok: false, reason: "empty-text" });
});

test("separates the text from a word after the cursor only", () => {
  assert.equal(withTrailingBoundary("Review", "x"), "Review ");
  assert.equal(withTrailingBoundary("Review", "é"), "Review ");
  for (const next of ["", " ", "\n", "."]) assert.equal(withTrailingBoundary("Review", next), "Review");
  assert.equal(withTrailingBoundary("Review\n", "x"), "Review\n");
});
