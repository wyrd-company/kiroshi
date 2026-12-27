import assert from "node:assert/strict";
import test from "node:test";
import { insertComposerText, readComposerText, withTrailingBoundary } from "../derivation/web/kiroshi/composer.ts";

const thread = { environmentId: "env", threadId: "a" };

test("inserts through the composer and names the thread it was given", () => {
  const calls = [];
  const composer = { refuses: (thread) => (calls.push(thread), null), insertTextAtCursor: (text) => (calls.push(text), true) };
  assert.deepEqual(insertComposerText(composer, "Review this", { thread }), { ok: true });
  assert.deepEqual(insertComposerText(composer, "Review this"), { ok: true });
  assert.deepEqual(calls, [thread, "Review this", undefined, "Review this"]);
});

test("passes on the composer's refusal, for reading as for inserting, and touches nothing", () => {
  for (const reason of ["no-composer", "other-thread"]) {
    const composer = { refuses: () => reason, insertTextAtCursor: () => assert.fail("inserted"), readSnapshot: () => assert.fail("read") };
    assert.deepEqual(insertComposerText(composer, "Review this", { thread }), { ok: false, reason });
    assert.deepEqual(readComposerText(composer, { thread }), { ok: false, reason });
  }
  assert.deepEqual(insertComposerText({ refuses: () => null, insertTextAtCursor: () => false }, "Review this"), { ok: false, reason: "not-accepting" });
});

test("reads the unsent text, including an empty one", () => {
  for (const value of ["Review this", ""])
    assert.deepEqual(readComposerText({ refuses: () => null, readSnapshot: () => ({ value }) }), { ok: true, text: value });
  assert.deepEqual(readComposerText(null), { ok: false, reason: "no-composer" });
});

test("refuses without a composer and without text", () => {
  assert.deepEqual(insertComposerText(null, "Review this"), { ok: false, reason: "no-composer" });
  const composer = { refuses: () => null, insertTextAtCursor: () => assert.fail("inserted") };
  for (const text of ["", undefined, 7]) assert.deepEqual(insertComposerText(composer, text), { ok: false, reason: "empty-text" });
});

test("separates the text from a word after the cursor only", () => {
  assert.equal(withTrailingBoundary("Review", "x"), "Review ");
  assert.equal(withTrailingBoundary("Review", "é"), "Review ");
  for (const next of ["", " ", "\n", "."]) assert.equal(withTrailingBoundary("Review", next), "Review");
  assert.equal(withTrailingBoundary("Review\n", "x"), "Review\n");
});
