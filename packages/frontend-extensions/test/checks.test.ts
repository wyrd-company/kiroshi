import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { askMessageChecks, createCheckedMessage, createRegistry } from "../src/index.ts";
import type { CheckedMessage, ContributionErrorEvent, MessageCheckContext, MessageVerdict, RegisteredMessageCheck } from "../src/index.ts";

const thread = { environmentId: "env", threadId: "thread" };
const message = createCheckedMessage({ messageId: "m1", thread, project: { environmentId: "env", projectId: "project" }, isServerThread: true, providerInstanceId: "codex", model: "gpt", delivery: "new-turn" });

type Check = (message: CheckedMessage, context: MessageCheckContext) => unknown;

/** Registers a check for each function, in this order. */
function register(...checks: Check[]): readonly RegisteredMessageCheck[] {
  const contributions = checks.map((check, index) => ({ point: "message-check", id: `check-${index}`, title: "Check", order: index, progress: "Checking", check, mount() {} }));
  const registry = createRegistry([{ source: "test", definition: { pluginId: "test", contractVersion: "1.3", contributions }, granted: ["message.check"] }]);
  assert.deepEqual(registry.diagnostics, []);
  return registry.contributions("message-check");
}

async function ask(checks: Check[], options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}) {
  const errors: ContributionErrorEvent[] = [];
  const answer = await askMessageChecks(register(...checks).map((check) => ({ check, message })), {
    contextFor: () => ({}),
    signal: new AbortController().signal,
    onError: (event) => errors.push(event),
    ...options,
  });
  return { asks: answer?.check.id ?? null, errors: errors.map(({ phase, qualifiedId, error }) => [phase, qualifiedId, error instanceof Error ? error.message : error]) };
}

const send = (): MessageVerdict => ({ action: "send" });
const asks = (): MessageVerdict => ({ action: "ask" });
const never = () => new Promise<never>(() => {});

describe("askMessageChecks", () => {
  it("tells a check where a message goes and nothing else", async () => {
    let seen: unknown;
    let members: string[] = [];
    await ask([(given, context) => {
      seen = given;
      members = Object.keys(context);
      return send();
    }]);
    assert.deepEqual(seen, message);
    assert.ok(Object.isFrozen(seen));
    assert.deepEqual(members, ["signal"]);
  });

  it("lets the message go when every check does, at once or later", async () => {
    assert.deepEqual(await ask([send, async () => send()]), { asks: null, errors: [] });
    assert.deepEqual(await ask([]), { asks: null, errors: [] });
  });

  it("ends at the first check that asks, without waiting for the others", async () => {
    assert.equal((await ask([never, async () => asks(), send], { timeoutMs: 60_000 })).asks, "check-1");
    let second = false;
    assert.equal((await ask([asks, () => ((second = true), send())])).asks, "check-0");
    assert.equal(second, false);
  });

  it("lets the message go when a check throws, rejects or answers something else, and says so", async () => {
    const { asks: asking, errors } = await ask([
      () => { throw new Error("broken"); },
      async () => { throw new Error("away"); },
      () => undefined,
      async () => ({ action: "block" }),
      () => ({ get action() { throw new Error("getter"); } }),
      () => ({ get then() { throw new Error("then"); } }),
    ]);
    assert.equal(asking, null);
    const wrong = 'a check must answer { action: "send" } or { action: "ask" }';
    assert.deepEqual(errors.map(([, id, text]) => [id, text]).sort(), [
      ["test/check-0", "broken"],
      ["test/check-1", "away"],
      ["test/check-2", wrong],
      ["test/check-3", wrong],
      ["test/check-4", "getter"],
      ["test/check-5", "then"],
    ]);
    assert.ok(errors.every(([phase]) => phase === "check"));
    assert.equal((await ask([() => { throw new Error("broken"); }, asks])).asks, "check-1", "a broken check does not silence another");
  });

  it("lets the message go when a check is slow, and ignores what it says later", async () => {
    let answer: (verdict: MessageVerdict) => void = () => {};
    let signal: AbortSignal | undefined;
    const started = performance.now();
    const result = await ask([(_, context) => {
      signal = context.signal;
      return new Promise<MessageVerdict>((resolve) => (answer = resolve));
    }], { timeoutMs: 30 });
    assert.deepEqual(result, { asks: null, errors: [] });
    assert.ok(performance.now() - started < 1_000);
    assert.equal(signal?.aborted, true);
    answer(asks());
    await Promise.resolve();
  });

  it("ignores an answer that comes too late because a check held up the window", async () => {
    const work = (ms: number) => {
      const end = performance.now() + ms;
      while (performance.now() < end);
    };
    let next = false;
    const held = [
      [() => (work(40), asks())],
      [async () => (work(40), asks())],
      [async () => (await Promise.resolve(), work(40), asks())],
      [() => (work(40), send()), () => ((next = true), asks())],
    ];
    for (const checks of held) assert.deepEqual(await ask(checks, { timeoutMs: 20 }), { asks: null, errors: [] });
    assert.equal(next, false, "a check that could only answer too late is not asked");
    assert.equal((await ask([() => (work(5), asks())], { timeoutMs: 60_000 })).asks, "check-0");
  });

  it("stops asking when the user takes the message back, and does not report what that ends", async () => {
    const back = new AbortController();
    const asked = ask([(_, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))], { signal: back.signal, timeoutMs: 60_000 });
    back.abort();
    assert.deepEqual(await asked, { asks: null, errors: [] });
    let called = false;
    assert.equal((await ask([() => ((called = true), asks())], { signal: back.signal })).asks, null);
    assert.equal(called, false);
  });

  it("calls a check with the contribution as this", async () => {
    const contribution = { point: "message-check", id: "check", title: "Check", progress: "Checking", mount() {}, answer: () => "ask", check(this: { answer(): string }) { return { action: this.answer() }; } };
    const [check] = createRegistry([{ source: "test", definition: { pluginId: "test", contractVersion: "1.3", contributions: [contribution] }, granted: ["message.check"] }]).contributions("message-check");
    assert.equal((await askMessageChecks([{ check: check!, message }], { contextFor: () => ({}), signal: new AbortController().signal }))?.check, check);
  });
});
