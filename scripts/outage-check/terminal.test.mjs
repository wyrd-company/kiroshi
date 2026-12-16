// Tests for scripts/outage-check/terminal.mjs with fake pages. No browser.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { test } from "node:test";

import { openNewTerminal, runInTerminal } from "./terminal.mjs";

const wait = async () => undefined;

/** A page whose evaluate returns the given answers in turn, then the last one again. */
function fakePage({ answers, click = async () => undefined }) {
  const typed = [];
  let call = 0;
  return {
    typed,
    evaluate: async () => answers[Math.min(call++, answers.length - 1)],
    locator: () => ({ first: () => ({ click }) }),
    keyboard: { type: async (text) => typed.push(text), press: async () => undefined },
  };
}

test("a new terminal counts only once a distinct terminal input is active", async () => {
  const page = fakePage({ answers: [1, { count: 2, active: true }] });
  const opened = await openNewTerminal(page, { wait });
  assert.equal(opened.ok, true);
  assert.match(opened.observed, /1 terminal inputs before and 2 after/);
});

test("fails without typing when the New Terminal click fails", async () => {
  const page = fakePage({ answers: [1], click: async () => Promise.reject(new Error("Timeout 10000ms exceeded")) });
  const opened = await openNewTerminal(page, { wait });
  assert.deepEqual(opened, { ok: false, observed: "the New Terminal click failed: Timeout 10000ms exceeded" });
  assert.deepEqual(page.typed, []);
});

test("fails when the click works but the terminal that was open stays the active one", async () => {
  const page = fakePage({ answers: [1, { count: 1, active: false }] });
  const opened = await openNewTerminal(page, { timeout: 50, wait });
  assert.equal(opened.ok, false);
  assert.match(opened.observed, /no new terminal became active/);
  assert.deepEqual(page.typed, []);
});

test("a command that ran in the shell that was already open does not count for a new one", async () => {
  // The new terminal's command writes its shell's KIROSHI_MARK, which only the earlier shell set.
  const page = fakePage({ answers: [true] });
  const server = { read: () => "mark-new:mark" };
  const ran = await runInTerminal(page, server, 'echo "mark-new:${KIROSHI_MARK:-unset}" > /tmp/new.txt', "/tmp/new.txt", "mark-new:unset", { wait });
  assert.equal(ran.ok, false);
  assert.equal(ran.observed, 'the command wrote "mark-new:mark", not "mark-new:unset"');
  assert.equal(page.typed.length, 3, "it retried, then gave up");
});

test("a command that wrote the expected value counts, and says how many times it was typed", async () => {
  let reads = 0;
  const page = fakePage({ answers: [true] });
  const server = { read: () => (++reads > 20 ? "mark-new:unset" : null) };
  const ran = await runInTerminal(page, server, "cmd", "/tmp/new.txt", "mark-new:unset", { wait });
  assert.deepEqual(ran, { ok: true, observed: "ran a command on the server (typed 2 times)" });
});
