// A pattern that is slow for one unlucky value: what the Controller does with that value, and with
// everybody else's requests.
import assert from "node:assert/strict";
import { test } from "node:test";

import { matchPatterns, PATTERN_LIMIT_MS } from "../src/extensions/patterns.mjs";
import { add, PLUGIN, requestFor, stage, world, writePlugin } from "./support/adding.mjs";
import { installLocalPlugin } from "./support/policy-helpers.mjs";

// This takes about two seconds without a limit, and each further letter doubles it.
const PATTERN = "(a+)+";
const SLOW = `${"a".repeat(27)}!`;

test("a value that is slow to match is refused, and other people are answered", { timeout: 60_000 }, async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "member-1", "Ben");
  const configuration = { settings: { code: { type: "string", pattern: PATTERN, patternHint: "The letter a." }, short: { type: "string", maxLength: 10, pattern: PATTERN } }, ownerSettings: { project: { type: "string", pattern: PATTERN } } };
  const staged = await stage(controller, owner, { kind: "local", directory: writePlugin(here.scratch, "1.0.0", { manifest: { configuration }, backend: { backendContract: "1.4" } }) });
  assert.equal((await add(controller, owner, requestFor(staged, "add-1"))).status, 201);
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0", { name: "@example/other", pluginId: "example.other", manifest: { configuration }, backend: { backendContract: "1.4" } }));

  const save = (settings, expectedRevision = 0) => controller.api("configuration/personal", { method: "PUT", session: member, body: { expectedRevision, layers: [{ id: "personal", name: "Personal", plugins: { [PLUGIN]: { enabled: true, settings } } }] } });
  const messages = ({ body }) => body.error.conflicts.map(({ setting, message }) => [setting, message.replace(/^.*?from layer "[^"]*" /u, "")]);
  const [slow, ...others] = await Promise.all([save({ code: SLOW }), ...Array.from({ length: 5 }, () => controller.api("configuration", { session: owner })), controller.api("people", { session: owner, headers: { "Kiroshi-Api-Version": "1.3" } })]);
  assert.equal(slow.status, 422);
  assert.deepEqual(messages(slow), [["code", "could not be checked in time. Use a shorter value."]]);
  assert.deepEqual(others.map(({ status }) => status), others.map(() => 200));

  // The team's own values are held to the same limit, each plugin's by themselves, and a value that is too long is not matched at all.
  const { layer, revision } = (await controller.api("configuration", { session: owner })).body.base.latest;
  const published = await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: revision, layer, owner: { [PLUGIN]: { project: `${SLOW}!` }, "example.other": { project: "aaa" } } } });
  assert.deepEqual([published.status, published.body.error.conflicts.map(({ decision, pluginId, setting }) => [decision, pluginId, setting])], [422, [["owner", PLUGIN, "project"]]]);
  assert.deepEqual(messages(await save({ short: `${SLOW}!!` })), [["short", "must be at most 10 characters."]]);
  assert.deepEqual(messages(await save({ code: "abc" })), [["code", "does not have the form it needs. The letter a."]]);
  assert.equal((await save({ code: "aaa" })).status, 200);
});

test("the values before a slow one are matched, and the slow one costs its time once", { timeout: 60_000 }, () => {
  const check = (value, pattern = PATTERN) => ({ expression: new RegExp(`^(?:${pattern})$`, "u"), value });
  const busy = (run) => {
    const before = process.threadCpuUsage();
    const result = run();
    const { user, system } = process.threadCpuUsage(before);
    return [result, (user + system) / 1000];
  };
  const list = [check("aaa"), check("b"), check(`b${SLOW}`, "b(a+)+"), check("aaa")];
  const [first, cost] = busy(() => matchPatterns(list));
  assert.deepEqual(first, [true, false]);
  assert.ok(cost >= PATTERN_LIMIT_MS, `${cost} ms`);
  const [again, less] = busy(() => matchPatterns(list));
  assert.deepEqual(again, [true, false]);
  assert.ok(less < PATTERN_LIMIT_MS / 2, `${less} ms`);
  // Many values that each take a while use up the time, and none of them is slow by itself.
  const many = Array.from({ length: 400 }, (_, index) => check(`${"a".repeat(18)}!${index}`));
  const answered = matchPatterns(many).length;
  assert.ok(answered > 0 && answered < many.length, `${answered} answers`);
  assert.deepEqual(matchPatterns([many[answered]]), [false], "the one it had no time left for is matched when it comes again");
});
