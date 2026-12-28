import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createRegistry,
  fieldDisplayText,
  fieldFilterChoices,
  fieldFilterKey,
  fieldKeepsThread,
  groupHostedField,
  groupThreadsByField,
  hostThreadField,
  isValidFieldValue,
  threadKey,
} from "../src/index.ts";
import type { FieldContext, FieldValue, RegisteredField, ThreadRef } from "../src/index.ts";

function field(extra: Record<string, unknown>): RegisteredField {
  const registry = createRegistry([
    {
      source: "test",
      definition: {
        pluginId: "test.plugin",
        contractVersion: "1.0",
        contributions: [{ point: "thread-field", id: "probe", title: "Probe", capabilities: ["display", "group", "filter"], observe() {}, ...extra }],
      },
    },
  ]);
  const entry = registry.contributions("thread-field")[0];
  assert.ok(entry, JSON.stringify(registry.diagnostics));
  return entry;
}

const text = field({ valueType: "text" });
const number = field({ valueType: "number" });
const boolean = field({ valueType: "boolean", title: "Flagged" });
const choice = field({
  valueType: "choice",
  choices: [
    { value: "open", label: "Open" },
    { value: "review", label: "In review" },
    { value: "done", label: "Done" },
  ],
});

const thread = (environmentId: string, threadId: string): ThreadRef => ({ environmentId, threadId });
const a1 = thread("env-a", "1");
const b1 = thread("env-b", "1");
const a2 = thread("env-a", "2");
const a3 = thread("env-a", "3");

describe("field values", () => {
  it("validate by value type", () => {
    assert.equal(isValidFieldValue(text, "x".repeat(200)), true);
    assert.equal(isValidFieldValue(text, "x".repeat(201)), false);
    assert.equal(isValidFieldValue(number, 3.5), true);
    assert.equal(isValidFieldValue(number, Number.NaN), false);
    assert.equal(isValidFieldValue(number, Number.POSITIVE_INFINITY), false);
    assert.equal(isValidFieldValue(boolean, false), true);
    assert.equal(isValidFieldValue(boolean, "true"), false);
    assert.equal(isValidFieldValue(choice, "review"), true);
    assert.equal(isValidFieldValue(choice, "Review"), false);
    for (const candidate of [text, number, boolean, choice]) assert.equal(isValidFieldValue(candidate, null), true);
    assert.equal(isValidFieldValue(text, undefined), false);
  });

  it("count text in Unicode code points, as the schema does", () => {
    const twoHundred = `${"A".repeat(199)}🛠`;
    assert.equal([...twoHundred].length, 200);
    assert.equal(isValidFieldValue(text, twoHundred), true);
    assert.equal(isValidFieldValue(text, `A${twoHundred}`), false);
    let sink: FieldContext["sink"] | undefined;
    const target = field({ valueType: "text", observe: ({ sink: given }: FieldContext) => {
      sink = given;
    } });
    const hosted = hostThreadField(target, { threads: [a1], onError: () => {} });
    sink?.set([{ thread: a1, value: twoHundred }]);
    assert.equal(hosted.state.status, "mounted");
    assert.equal(hosted.value(a1), twoHundred);
  });

  it("display as rows show them", () => {
    assert.equal(fieldDisplayText(text, "synthetic"), "synthetic");
    assert.equal(fieldDisplayText(number, 1234.5, { locale: "en-US" }), "1,234.5");
    assert.equal(fieldDisplayText(number, 1234.5, { locale: "de-DE" }), "1.234,5");
    assert.equal(fieldDisplayText(boolean, true), "Flagged");
    assert.equal(fieldDisplayText(boolean, false), null);
    assert.equal(fieldDisplayText(choice, "review"), "In review");
    assert.equal(fieldDisplayText(choice, null), null);
    assert.equal(fieldDisplayText(choice, undefined), null);
    assert.equal(fieldDisplayText(choice, "unknown"), null);
  });
});

describe("grouping", () => {
  const groups = (target: RegisteredField, values: Map<ThreadRef, FieldValue>, options = {}) =>
    groupThreadsByField(target, [...values.keys()], (row) => values.get(row), options).map((group) => [
      group.key,
      group.label,
      group.threads.map(threadKey),
    ]);

  it("orders choices as declared and puts rows without a value last", () => {
    const values = new Map<ThreadRef, FieldValue>([
      [a1, "done"],
      [b1, null],
      [a2, "open"],
      [a3, "done"],
    ]);
    assert.deepEqual(groups(choice, values), [
      ['value:"open"', "Open", [threadKey(a2)]],
      ['value:"done"', "Done", [threadKey(a1), threadKey(a3)]],
      ["none", "None", [threadKey(b1)]],
    ]);
  });

  it("puts true before false and uses the integration's labels", () => {
    const values = new Map<ThreadRef, FieldValue>([
      [a1, false],
      [a2, true],
      [a3, null],
    ]);
    assert.deepEqual(groups(boolean, values, { labels: { yes: "Ja", no: "Nein", none: "Ohne" } }), [
      ["value:true", "Ja", [threadKey(a2)]],
      ["value:false", "Nein", [threadKey(a1)]],
      ["none", "Ohne", [threadKey(a3)]],
    ]);
  });

  it("orders numbers ascending and text by collation", () => {
    assert.deepEqual(
      groups(number, new Map<ThreadRef, FieldValue>([[a1, 10], [a2, -2], [a3, 3]]), { locale: "en-US" }).map(([key]) => key),
      ["value:-2", "value:3", "value:10"],
    );
    assert.deepEqual(
      groups(text, new Map<ThreadRef, FieldValue>([[a1, "beta"], [a2, "Alpha"], [a3, "alpha"]]), { locale: "en-US" }).map(([key]) => key),
      ['value:"alpha"', 'value:"Alpha"', 'value:"beta"'],
    );
  });

  it("keeps rows with the same thread ID in different environments apart", () => {
    const values = new Map<ThreadRef, FieldValue>([
      [a1, "open"],
      [b1, "done"],
    ]);
    assert.deepEqual(groups(choice, values), [
      ['value:"open"', "Open", [threadKey(a1)]],
      ['value:"done"', "Done", [threadKey(b1)]],
    ]);
  });

  it("treats missing and invalid values as no value", () => {
    assert.deepEqual(groups(choice, new Map<ThreadRef, FieldValue>([[a1, "bogus"]])), [["none", "None", [threadKey(a1)]]]);
    assert.deepEqual(groupThreadsByField(choice, [a1], () => undefined).map((group) => group.key), ["none"]);
  });
});

describe("field host", () => {
  function observing(observe: (context: FieldContext) => unknown, threads: readonly ThreadRef[] = [a1, b1]) {
    const target = field({ valueType: "choice", choices: [{ value: "open", label: "Open" }, { value: "done", label: "Done" }], observe });
    const states: string[] = [];
    const published: string[][] = [];
    const errors: string[] = [];
    const hosted = hostThreadField(target, {
      threads,
      onStateChange: (state) => states.push(state.status === "failed" ? `failed:${state.code}` : state.status === "unavailable" ? `unavailable:${state.reason}` : state.status),
      onValues: (values) => published.push([...values].map(([key, value]) => `${key}=${String(value)}`)),
      onError: (event) => errors.push(event.phase),
    });
    return { hosted, states, published, errors };
  }

  it("observes the listed rows, accepts values and updates with the list", () => {
    const log: string[] = [];
    let sink: FieldContext["sink"] | undefined;
    const { hosted, states, published } = observing(({ threads, sink: given, signal }) => {
      sink = given;
      log.push(`observe ${threads.map(threadKey).join(" ")}`);
      signal.addEventListener("abort", () => log.push("abort"));
      given.set([
        { thread: a1, value: "open" },
        { thread: b1, value: "done" },
        { thread: a2, value: "open" },
      ]);
      return {
        update: (next: readonly ThreadRef[]) => log.push(`update ${next.map(threadKey).join(" ")}`),
        dispose: () => log.push("dispose"),
      };
    });
    assert.equal(hosted.value(a1), "open");
    assert.equal(hosted.value(b1), "done");
    assert.equal(hosted.value(a2), undefined, "entries for rows that are not listed are ignored");
    hosted.update([b1, a2]);
    assert.equal(hosted.value(a1), undefined, "values for rows no longer listed are dropped");
    sink?.set([{ thread: a2, value: null }]);
    assert.equal(hosted.value(a2), null);
    hosted.dispose();
    sink?.set([{ thread: b1, value: "open" }]);
    assert.equal(hosted.values.size, 0);
    assert.deepEqual(log, [`observe ${threadKey(a1)} ${threadKey(b1)}`, `update ${threadKey(b1)} ${threadKey(a2)}`, "abort", "dispose"]);
    assert.deepEqual(states, ["mounting", "mounted", "disposed"]);
    assert.deepEqual(published.at(-1), []);
  });

  it("observes again when the field has no update", () => {
    const log: string[] = [];
    const { hosted } = observing(({ threads }) => {
      log.push(`observe ${threads.length}`);
    });
    hosted.update([a1, b1, a2]);
    assert.deepEqual(log, ["observe 2", "observe 3"]);
  });

  it("fails on an invalid value and clears every value", () => {
    let sink: FieldContext["sink"] | undefined;
    const { hosted, states } = observing(({ sink: given }) => {
      sink = given;
      given.set([{ thread: a1, value: "open" }]);
    });
    sink?.set([{ thread: b1, value: "unknown-choice" }]);
    assert.deepEqual(states, ["mounting", "mounted", "failed:invalid-field-value"]);
    assert.equal(hosted.values.size, 0);
    hosted.retry();
    assert.deepEqual(states.slice(-2), ["mounting", "mounted"]);
    assert.equal(hosted.value(a1), "open");
  });

  it("ignores a stale value of the wrong type for a thread that left the list", () => {
    let sink: FieldContext["sink"] | undefined;
    const flagged = field({ valueType: "boolean", observe: ({ sink: given }: FieldContext) => {
      sink = given;
      return { update() {} };
    } });
    const states: string[] = [];
    const hosted = hostThreadField(flagged, { threads: [a1, b1], onStateChange: (state) => states.push(state.status), onError: () => {} });
    sink?.set([{ thread: a1, value: false }, { thread: b1, value: true }]);
    hosted.update([a1]);
    sink?.set([
      { thread: a1, value: true },
      { thread: b1, value: "stale value of another type" as never },
    ]);
    assert.deepEqual(states, ["mounting", "mounted"]);
    assert.equal(hosted.value(a1), true, "the listed thread keeps its new value");
    assert.equal(hosted.value(b1), undefined, "the unlisted thread's entry is ignored");
  });

  it("fails on a malformed entry", () => {
    for (const entries of [[{ thread: { environmentId: "env" }, value: "open" }], "not entries", [null]]) {
      let sink: FieldContext["sink"] | undefined;
      const { states } = observing(({ sink: given }) => {
        sink = given;
      });
      sink?.set(entries as never);
      assert.deepEqual(states, ["mounting", "mounted", "failed:invalid-field-value"], JSON.stringify(entries));
    }
  });

  it("fails when observe or update throws, or the plugin reports", () => {
    const thrown = observing(() => {
      throw new Error("synthetic");
    });
    assert.deepEqual(thrown.states, ["mounting", "failed:mount-failed"]);
    assert.deepEqual(thrown.errors, ["observe"]);
    const updating = observing(() => ({
      update() {
        throw new Error("synthetic");
      },
    }));
    updating.hosted.update([a1]);
    assert.deepEqual(updating.states, ["mounting", "mounted", "failed:update-failed"]);
    const reported = observing(({ sink }) => sink.fail("synthetic report"));
    assert.deepEqual(reported.hosted.state, { status: "failed", code: "reported", message: "synthetic report" });
  });

  it("suspends, clears values and observes again on resume", () => {
    const { hosted, states } = observing(({ threads, sink }) => {
      sink.set(threads.map((row) => ({ thread: row, value: "open" })));
    });
    hosted.suspend("plugin-disabled");
    assert.equal(hosted.values.size, 0);
    hosted.resume();
    assert.equal(hosted.value(b1), "open");
    assert.deepEqual(states, ["mounting", "mounted", "unavailable:plugin-disabled", "mounting", "mounted"]);
  });
});

describe("validated observe", () => {
  it("calls the observe the registry validated, with the contribution as its receiver", () => {
    const log: string[] = [];
    const contribution: Record<string, unknown> = {
      point: "thread-field",
      id: "probe",
      title: "Probe",
      valueType: "text",
      capabilities: ["display"],
      observe(this: { sink?: FieldContext["sink"] }, { sink }: FieldContext) {
        this.sink = sink;
        log.push("validated observe");
      },
    };
    const registry = createRegistry([{ source: "test", definition: { pluginId: "test.plugin", contractVersion: "1.0", contributions: [contribution] } }]);
    const entry = registry.contributions("thread-field")[0];
    assert.ok(entry);
    contribution.observe = () => log.push("replacement observe");
    const hosted = hostThreadField(entry, { threads: [a1], onError: () => {} });
    assert.deepEqual(log, ["validated observe"]);
    (contribution.sink as FieldContext["sink"]).set([{ thread: a1, value: "kept on this" }]);
    assert.equal(hosted.value(a1), "kept on this", "state the callback kept on its receiver still works");
  });
});

describe("hosted field grouping and filtering", () => {
  const rows = [a1, b1, a2];
  const start = (extra: Record<string, unknown>, observe: (context: FieldContext) => unknown) =>
    hostThreadField(field({ valueType: "choice", choices: [{ value: "open", label: "Open" }, { value: "done", label: "Done" }], ...extra, observe }), {
      threads: rows,
      onError: () => {},
    });
  const supply = ({ sink }: FieldContext) => sink.set([{ thread: a1, value: "open" }, { thread: b1, value: "done" }]);
  const kept = (hosted: ReturnType<typeof start>, leftOut: readonly string[]) => rows.filter((row) => fieldKeepsThread(hosted, row, new Set(leftOut)));
  const labels = (hosted: ReturnType<typeof start>, leftOut: readonly string[] = []) => fieldFilterChoices(hosted, new Set(leftOut), { locale: "en-US" }).map((choice) => [choice.value, choice.label]);

  it("groups and filters while the field is mounted", () => {
    const hosted = start({}, supply);
    assert.deepEqual(groupHostedField(hosted, rows)?.map((group) => [group.label, group.threads.map(threadKey)]), [
      ["Open", [threadKey(a1)]],
      ["Done", [threadKey(b1)]],
      ["None", [threadKey(a2)]],
    ]);
    assert.deepEqual(labels(hosted), [["open", "Open"], ["done", "Done"], ["", "None"]]);
    assert.deepEqual(kept(hosted, []), rows);
    assert.deepEqual(kept(hosted, ["open"]), [b1, a2]);
    assert.deepEqual(kept(hosted, ["done", ""]), [a1]);
  });

  it("offers yes and no for a boolean, and what the threads have for a text", () => {
    const flagged = start({ valueType: "boolean", choices: undefined }, ({ sink }) => sink.set(rows.map((thread) => ({ thread, value: thread !== b1 }))));
    assert.deepEqual(labels(flagged), [["true", "Yes"], ["false", "No"]]);
    assert.deepEqual(kept(flagged, ["true"]), [b1]);
    const named = start({ valueType: "text", choices: undefined }, ({ sink }) => sink.set([{ thread: a1, value: "Zoe" }, { thread: b1, value: "alex" }, { thread: a2, value: "" }]));
    assert.deepEqual(labels(named), [["alex", "alex"], ["Zoe", "Zoe"], ["", "None"]]);
    assert.deepEqual(kept(named, ["Zoe", fieldFilterKey(null)]), [b1]);
  });

  it("keeps offering what the user left out when no thread has it", () => {
    const named = start({ valueType: "text", choices: undefined }, ({ sink }) => sink.set(rows.map((thread) => ({ thread, value: "Zoe" }))));
    assert.deepEqual(labels(named), [["Zoe", "Zoe"]]);
    assert.deepEqual(labels(named, ["Ana", ""]), [["Ana", "Ana"], ["Zoe", "Zoe"], ["", "None"]]);
    // A choice field says itself what its choices are.
    assert.deepEqual(labels(start({}, supply), ["gone"]), [["open", "Open"], ["done", "Done"], ["", "None"]]);
  });

  it("offers no choice for threads without a value until one has a value", () => {
    assert.deepEqual(labels(start({}, () => {})), [["open", "Open"], ["done", "Done"]]);
    assert.deepEqual(labels(start({ valueType: "text", choices: undefined }, () => {})), []);
  });

  it("keeps stock grouping and every row while the field is failed, unavailable or disposed", () => {
    const failed = start({}, ({ sink }) => sink.fail("synthetic"));
    const suspended = start({}, supply);
    suspended.suspend("grant-revoked");
    const disposed = start({}, supply);
    disposed.dispose();
    for (const hosted of [failed, suspended, disposed]) {
      assert.equal(groupHostedField(hosted, rows), null, hosted.state.status);
      assert.deepEqual(labels(hosted), [], hosted.state.status);
      assert.deepEqual(kept(hosted, ["open", "done", ""]), rows, hosted.state.status);
    }
  });

  it("offers nothing for a number, or for a capability the field does not have", () => {
    const displayOnly = start({ capabilities: ["display"] }, supply);
    assert.equal(groupHostedField(displayOnly, rows), null);
    assert.deepEqual(labels(displayOnly), []);
    assert.deepEqual(kept(displayOnly, ["open"]), rows);
    assert.deepEqual(labels(start({ valueType: "number", choices: undefined }, ({ sink }) => sink.set([{ thread: a1, value: 3 }]))), []);
  });
});

describe("changing choices", () => {
  const declared = [{ value: "open", label: "Open" }, { value: "done", label: "Done" }];
  const running = (extra: Record<string, unknown> = {}) => {
    let sink: FieldContext["sink"] | undefined;
    let published = 0;
    const hosted = hostThreadField(field({ valueType: "choice", choices: declared, ...extra, observe: (context: FieldContext) => {
      sink = context.sink;
      return { update() {} };
    } }), { threads: [a1, b1], onError: () => {}, onValues: () => (published += 1) });
    return { hosted, sink: () => sink!, published: () => published };
  };
  const groups = (hosted: ReturnType<typeof running>["hosted"]) => groupHostedField(hosted, [a1, b1])?.map((group) => [group.label, group.threads.length]);

  it("replaces the choices while the field runs, and drops the values that are gone", () => {
    const { hosted, sink, published } = running();
    sink().set([{ thread: a1, value: "open" }, { thread: b1, value: "done" }]);
    const before = published();
    sink().setChoices!([{ value: "next", label: "Next" }, { value: "open", label: "In progress" }]);
    assert.equal(published(), before + 1, "the sidebar hears of it");
    assert.deepEqual(groups(hosted), [["In progress", 1], ["None", 1]]);
    assert.equal(fieldDisplayText(hosted.current, hosted.value(a1)), "In progress");
    sink().set([{ thread: b1, value: "next" }]);
    assert.deepEqual(groups(hosted), [["Next", 1], ["In progress", 1]]);
    sink().set([{ thread: b1, value: "done" }]);
    assert.deepEqual(hosted.state, { status: "failed", code: "invalid-field-value" });
    hosted.retry();
    assert.deepEqual(hosted.current.choices, declared, "a new observation starts from the declaration");
  });

  it("copies the list, so the plugin's later changes to it change nothing", () => {
    const { hosted, sink } = running();
    const list = [{ value: "one", label: "One" }];
    sink().setChoices!(list);
    list[0]!.label = "Changed";
    list.push({ value: "two", label: "Two" });
    assert.deepEqual(hosted.current.choices, [{ value: "one", label: "One" }]);
  });

  for (const [label, choices, extra] of [
    ["an empty list", []],
    ["51 choices", Array.from({ length: 51 }, (_, index) => ({ value: `v${index}`, label: `V${index}` }))],
    ["a repeated value", [{ value: "a", label: "A" }, { value: "a", label: "B" }]],
    ["a blank label", [{ value: "a", label: " " }]],
    ["something else than a list", "open"],
    ["a list that throws", new Proxy([], { get() { throw new Error("synthetic"); } })],
    ["choices of a text field", declared, { valueType: "text", choices: undefined }],
  ] as const) {
    it(`fails the field on ${label}`, () => {
      const { hosted, sink } = running(extra);
      sink().setChoices!(choices as never);
      assert.deepEqual(hosted.state, { status: "failed", code: "invalid-field-value" });
    });
  }

  it("does nothing once the observation has ended", () => {
    const { hosted, sink } = running();
    hosted.suspend("signed-out");
    sink().setChoices!([{ value: "late", label: "Late" }]);
    assert.deepEqual(hosted.current.choices, declared);
  });
});

describe("asynchronous field callbacks", () => {
  async function settled(run: () => void): Promise<unknown[]> {
    const seen: unknown[] = [];
    const listener = (reason: unknown) => seen.push(reason);
    process.on("unhandledRejection", listener);
    try {
      run();
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("unhandledRejection", listener);
    }
    return seen;
  }

  const hosted = (observe: (context: FieldContext) => unknown) => {
    const states: string[] = [];
    const errors: string[] = [];
    const target = hostThreadField(field({ valueType: "text", observe }), {
      threads: [a1, b1],
      onStateChange: (state) => states.push(state.status === "failed" ? `failed:${state.code}` : state.status),
      onError: (event) => errors.push(event.phase),
    });
    return { target, states, errors };
  };

  it("fails on an observer update that rejects, with no unhandled rejection", async () => {
    let started: ReturnType<typeof hosted> | undefined;
    const unhandled = await settled(() => {
      started = hosted(() => ({
        async update() {
          throw new Error("synthetic async field update");
        },
      }));
      started.target.update([a1]);
    });
    assert.deepEqual(unhandled, []);
    assert.deepEqual(started?.states, ["mounting", "mounted", "failed:update-failed"]);
    assert.deepEqual(started?.errors, ["update"]);
  });

  it("fails on an observe that rejects, with no unhandled rejection", async () => {
    let started: ReturnType<typeof hosted> | undefined;
    const unhandled = await settled(() => {
      started = hosted(() => Promise.reject(new Error("synthetic async observe")));
    });
    assert.deepEqual(unhandled, []);
    assert.deepEqual(started?.states.at(-1), "failed:mount-failed");
    assert.deepEqual(started?.errors, ["observe"]);
  });

  it("keeps the replacement when a suspended observe rejects late", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    let attempts = 0;
    let started: ReturnType<typeof hosted> | undefined;
    const unhandled = await settled(() => {
      started = hosted(({ sink }) => {
        attempts += 1;
        if (attempts === 1) return new Promise((_, reject) => (rejectFirst = reject));
        sink.set([{ thread: a1, value: "current" }]);
        return {};
      });
      started.target.suspend("signed-out");
      started.target.resume();
      rejectFirst(new Error("late observe"));
    });
    assert.deepEqual(unhandled, []);
    assert.equal(started?.target.state.status, "mounted");
    assert.equal(started?.target.value(a1), "current");
    assert.deepEqual(started?.errors, ["observe"]);
  });

  it("disposes an observer that settles after the field was suspended, and keeps the replacement", async () => {
    const log: string[] = [];
    let release: () => void = () => {};
    let attempts = 0;
    let started: ReturnType<typeof hosted> | undefined;
    const unhandled = await settled(() => {
      started = hosted(({ sink }) => {
        attempts += 1;
        if (attempts === 1) {
          return new Promise((resolve) => {
            release = () => {
              sink.set([{ thread: a1, value: "stale" }]);
              resolve({ dispose: () => log.push("first disposed") });
            };
          });
        }
        sink.set([{ thread: a1, value: "current" }]);
        return { dispose: () => log.push("second disposed") };
      });
      started.target.suspend("signed-out");
      started.target.resume();
      release();
    });
    assert.deepEqual(unhandled, []);
    assert.deepEqual(log, ["first disposed"]);
    assert.equal(started?.target.value(a1), "current");
    assert.equal(started?.target.state.status, "mounted");
  });
});

describe("field operation bridge and active targets", () => {
  it("guards callOperation and activeTargets and aborts on disposal", async () => {
    const signals: AbortSignal[] = [];
    let captured: FieldContext | undefined;
    let unsubscribed = 0;

    const hosted = hostThreadField(
      field({
        valueType: "text",
        observe(context: FieldContext) {
          captured = context;
          context.onActiveTargetsChange?.(() => {});
        },
      }),
      {
        threads: [a1],
        async callOperation<Result = unknown>(operation: string, opts: { readonly signal?: AbortSignal }) {
          signals.push(opts.signal!);
          return { callId: `field:${operation}`, result: { label: "ok" } as Result };
        },
        activeTargets: () => [{ kind: "controller" }],
        onActiveTargetsChange: () => () => {
          unsubscribed += 1;
        },
      },
    );

    assert.deepEqual(captured?.activeTargets?.(), [{ kind: "controller" }]);
    const reply = await captured?.callOperation?.("example.notes/v1/status", { target: { kind: "controller" }, input: {} });
    assert.equal(reply?.callId, "field:example.notes/v1/status");
    assert.equal(signals[0]?.aborted, false);

    hosted.dispose();
    assert.equal(signals[0]?.aborted, true);
    assert.equal(unsubscribed, 1);
    assert.deepEqual(captured?.activeTargets?.(), []);
    await assert.rejects(
      () => captured!.callOperation!("example.notes/v1/status", { target: { kind: "controller" }, input: {} }),
      (error: { code?: string }) => error.code === "cancelled",
    );
  });
});
