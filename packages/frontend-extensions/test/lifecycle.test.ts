import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createRegistry, createScope, createSettingsSectionScope, hostView } from "../src/index.ts";
import type {
  ContributionErrorEvent,
  ContributionHost,
  ContributionState,
  HostedView,
  MountContext,
  SidebarWidgetScope,
  SettingsSectionHost,
  SettingsUpdateResult,
  ViewInstance,
  ViewParts,
} from "../src/index.ts";
import { fakeContainer } from "./support/fake-dom.ts";

type Mount = (context: MountContext<"sidebar-widget">) => unknown;

function registered(mount: Mount) {
  const registry = createRegistry([
    {
      source: "test",
      definition: { pluginId: "test.plugin", contractVersion: "1.0", contributions: [{ point: "sidebar-widget", id: "probe", title: "Probe", mount }] },
    },
  ]);
  const entry = registry.contributions("sidebar-widget")[0];
  assert.ok(entry, JSON.stringify(registry.diagnostics));
  return entry;
}

const scopeA: SidebarWidgetScope = { activeThread: { environmentId: "env", threadId: "a" }, activeProject: null };
const scopeB: SidebarWidgetScope = { activeThread: { environmentId: "env", threadId: "b" }, activeProject: null };
const scopeC: SidebarWidgetScope = { activeThread: null, activeProject: null };

interface Harness {
  readonly view: HostedView<"sidebar-widget">;
  readonly states: string[];
  readonly errors: ContributionErrorEvent[];
  readonly calls: string[];
  readonly focusLeaves: number[];
  readonly container: ReturnType<typeof fakeContainer>;
}

function start(mount: Mount, options: { mountTimeoutMs?: number; host?: Partial<ContributionHost> } = {}): Harness {
  const container = fakeContainer();
  const states: string[] = [];
  const errors: ContributionErrorEvent[] = [];
  const calls: string[] = [];
  const focusLeaves: number[] = [];
  const host: ContributionHost = {
    reportError: () => calls.push("integration reportError"),
    openThread: (thread) => calls.push(`openThread ${thread.threadId}`),
    openPage: (pageId) => calls.push(`openPage ${pageId}`),
    ...options.host,
  };
  const describe = (state: ContributionState): string =>
    state.status === "failed"
      ? `failed:${state.code}${state.message === undefined ? "" : `:${state.message}`}`
      : state.status === "unavailable"
        ? `unavailable:${state.reason}`
        : state.status;
  const view = hostView(registered(mount), {
    element: container.element,
    scope: scopeA,
    host,
    ...(options.mountTimeoutMs === undefined ? {} : { mountTimeoutMs: options.mountTimeoutMs }),
    onStateChange: (state) => states.push(describe(state)),
    onError: (event) => errors.push(event),
    onFocusLeave: () => focusLeaves.push(1),
  });
  return { view, states, errors, calls, focusLeaves, container };
}

/** A contribution that records every lifecycle call and renders its scope. */
type Overrides = { readonly [K in keyof ViewInstance<"sidebar-widget">]?: ViewInstance<"sidebar-widget">[K] | undefined };

function recorder(log: string[], instance: Overrides = {}): Mount {
  return ({ element, scope, signal }) => {
    log.push(`mount ${scope.activeThread?.threadId ?? "none"}`);
    signal.addEventListener("abort", () => log.push("abort"));
    const line = element.ownerDocument.createElement("p");
    line.textContent = scope.activeThread?.threadId ?? "none";
    element.append(line);
    return {
      update(next: SidebarWidgetScope) {
        log.push(`update ${next.activeThread?.threadId ?? "none"}`);
        line.textContent = next.activeThread?.threadId ?? "none";
      },
      dispose() {
        log.push("dispose");
      },
      ...instance,
    };
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("mount, update and dispose", () => {
  it("mounts once with the scope, updates in place and disposes once", () => {
    const log: string[] = [];
    const { view, states, container } = start(recorder(log));
    assert.equal(container.fake.textContent, "a");
    view.update(scopeB);
    assert.equal(container.fake.textContent, "b");
    view.dispose();
    view.dispose();
    view.update(scopeC);
    assert.deepEqual(log, ["mount a", "update b", "abort", "dispose"]);
    assert.deepEqual(states, ["mounting", "mounted", "disposed"]);
    assert.equal(container.fake.children.length, 0, "the host empties its element");
  });

  it("remounts a contribution that has no update", () => {
    const log: string[] = [];
    const { view, container } = start(recorder(log, { update: undefined }));
    view.update(scopeB);
    assert.deepEqual(log, ["mount a", "abort", "dispose", "mount b"]);
    assert.equal(container.fake.textContent, "b");
  });

  it("accepts a mount that returns nothing", () => {
    const { view, states } = start(({ element }) => {
      element.textContent = "static";
    });
    view.update(scopeB);
    view.dispose();
    assert.deepEqual(states, ["mounting", "mounted", "mounting", "mounted", "disposed"]);
  });

  it("delivers the latest scope once an asynchronous mount settles", async () => {
    const log: string[] = [];
    let resolve: (instance: ViewInstance<"sidebar-widget">) => void = () => {};
    const { view, states } = start(({ scope }) => {
      log.push(`mount ${scope.activeThread?.threadId}`);
      return new Promise((done) => {
        resolve = done;
      });
    });
    view.update(scopeB);
    view.update(scopeC);
    assert.deepEqual(states, ["mounting"]);
    resolve({ update: (next) => log.push(`update ${next.activeThread?.threadId ?? "none"}`) });
    await tick();
    assert.deepEqual(log, ["mount a", "update none"]);
    assert.deepEqual(states, ["mounting", "mounted"]);
  });

  it("disposes an instance that settles after the view was disposed", async () => {
    const log: string[] = [];
    let resolve: (instance: ViewInstance<"sidebar-widget">) => void = () => {};
    const { view, states } = start(({ signal }) => {
      signal.addEventListener("abort", () => log.push("abort"));
      return new Promise((done) => {
        resolve = done;
      });
    });
    view.dispose();
    resolve({ update: () => log.push("update"), dispose: () => log.push("late dispose") });
    await tick();
    assert.deepEqual(log, ["abort", "late dispose"]);
    assert.deepEqual(states, ["mounting", "disposed"]);
  });
});

describe("validated callbacks", () => {
  it("calls the mount the registry validated, with the contribution as its receiver", () => {
    const log: string[] = [];
    const contribution = {
      point: "sidebar-widget",
      id: "probe",
      title: "Probe",
      mount(this: { mounted?: boolean }) {
        this.mounted = true;
        log.push("validated mount");
      },
    } as Record<string, unknown>;
    const registry = createRegistry([{ source: "test", definition: { pluginId: "test.plugin", contractVersion: "1.0", contributions: [contribution] } }]);
    const entry = registry.contributions("sidebar-widget")[0];
    assert.ok(entry);
    contribution.mount = () => log.push("replacement mount");
    hostView(entry, { element: fakeContainer().element, scope: scopeA, host: { reportError() {}, openThread() {}, openPage() {} } });
    assert.deepEqual(log, ["validated mount"]);
    assert.equal(contribution.mounted, true, "the validated mount ran with the contribution as this");
  });
});

describe("failures", () => {
  it("fails a mount that throws, without throwing to the caller", () => {
    const { view, states, errors, container } = start(({ element }) => {
      element.textContent = "partial";
      throw new Error("synthetic mount error");
    });
    assert.deepEqual(states, ["mounting", "failed:mount-failed"]);
    assert.equal(errors[0]?.phase, "mount");
    assert.equal(errors[0]?.qualifiedId, "test.plugin/probe");
    assert.equal(container.fake.textContent, "", "the host empties a failed contribution's element");
    view.update(scopeB);
    assert.deepEqual(states, ["mounting", "failed:mount-failed"]);
  });

  it("fails a mount that rejects", async () => {
    const { states } = start(() => Promise.reject(new Error("synthetic rejection")));
    await tick();
    assert.deepEqual(states, ["mounting", "failed:mount-failed"]);
  });

  it("fails a mount that does not settle in time and disposes it if it settles later", async () => {
    const log: string[] = [];
    let resolve: (instance: ViewInstance<"sidebar-widget">) => void = () => {};
    const { states } = start(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
      { mountTimeoutMs: 5 },
    );
    await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(states, ["mounting", "failed:mount-timeout"]);
    resolve({ dispose: () => log.push("late dispose") });
    await tick();
    assert.deepEqual(log, ["late dispose"]);
  });

  it("fails and disposes an instance whose update throws", () => {
    const log: string[] = [];
    const { view, states, errors } = start(
      recorder(log, {
        update() {
          throw new Error("synthetic update error");
        },
      }),
    );
    view.update(scopeB);
    assert.deepEqual(log, ["mount a", "abort", "dispose"]);
    assert.deepEqual(states, ["mounting", "mounted", "failed:update-failed"]);
    assert.equal(errors[0]?.phase, "update");
  });

  it("records a dispose that throws and still disposes", () => {
    const { view, states, errors } = start(() => ({
      dispose() {
        throw new Error("synthetic dispose error");
      },
    }));
    view.dispose();
    assert.deepEqual(states, ["mounting", "mounted", "disposed"]);
    assert.deepEqual(errors.map((event) => event.phase), ["dispose"]);
  });

  it("shows a message the plugin reports, trimmed and bounded", () => {
    let host: ContributionHost | undefined;
    const { states, calls } = start((context) => {
      host = context.host;
    });
    host?.reportError(`  ${"x".repeat(250)}  `);
    assert.equal(states[2], `failed:reported:${"x".repeat(199)}…`);
    assert.deepEqual(calls, [], "reportError is handled by the host, not passed to the integration");
  });

  it("shortens a reported message to 200 whole code points", () => {
    let host: ContributionHost | undefined;
    const { states } = start((context) => {
      host = context.host;
    });
    host?.reportError("🛠".repeat(300));
    const message = states[2]?.replace(/^failed:reported:/, "") ?? "";
    assert.equal([...message].length, 200);
    assert.equal(message.isWellFormed(), true, "no surrogate pair is split");
    assert.equal(message, `${"🛠".repeat(199)}…`);
  });

  it("mounts again on retry", () => {
    let attempts = 0;
    const { view, states } = start(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("first attempt");
      return {};
    });
    view.update(scopeB);
    view.retry();
    assert.deepEqual(states, ["mounting", "failed:mount-failed", "mounting", "mounted"]);
    assert.equal(view.scope, scopeB, "retry uses the latest scope");
  });

  it("contains an error from the integration's host call", () => {
    let host: ContributionHost | undefined;
    const { errors } = start(
      (context) => {
        host = context.host;
      },
      {
        host: {
          openThread() {
            throw new Error("integration error");
          },
        },
      },
    );
    assert.doesNotThrow(() => host?.openThread({ environmentId: "env", threadId: "x" }));
    assert.equal(errors[0]?.phase, "host");
  });
});

describe("availability", () => {
  it("suspends with a reason and mounts again on resume", () => {
    const log: string[] = [];
    const { view, states } = start(recorder(log));
    view.suspend("grant-revoked");
    view.update(scopeB);
    view.resume();
    assert.deepEqual(log, ["mount a", "abort", "dispose", "mount b"]);
    assert.deepEqual(states, ["mounting", "mounted", "unavailable:grant-revoked", "mounting", "mounted"]);
  });

  it("ignores host calls after disposal, failure or suspension", () => {
    let host: ContributionHost | undefined;
    const { view, calls } = start((context) => {
      host = context.host;
    });
    host?.openThread({ environmentId: "env", threadId: "x" });
    view.suspend("signed-out");
    host?.openThread({ environmentId: "env", threadId: "y" });
    host?.reportError("late");
    view.resume();
    view.dispose();
    host?.openPage("notes");
    assert.deepEqual(calls, ["openThread x"]);
    assert.equal(view.state.status, "disposed");
  });
});

describe("focus", () => {
  it("delegates focus to the instance", () => {
    const { view, container } = start(({ element }) => {
      const button = element.ownerDocument.createElement("button");
      element.append(button);
      return { focus: () => button.focus() };
    });
    view.focus();
    assert.equal(container.document.activeElement?.tagName, "BUTTON");
  });

  it("focuses the element when the instance has no focus", () => {
    const { view, container } = start(() => ({}));
    view.focus();
    assert.equal(container.document.activeElement, container.fake);
    assert.equal(container.fake.getAttribute("tabindex"), "-1");
  });

  it("does not move focus while mounting or failed", () => {
    const { view, container } = start(() => {
      throw new Error("failed");
    });
    view.focus();
    assert.equal(container.document.activeElement, null);
  });

  it("asks the integration to move focus when focus was inside a disposed or failed contribution", () => {
    const withFocus = (): Mount => ({ element }) => {
      const button = element.ownerDocument.createElement("button");
      element.append(button);
      button.focus();
      return { update() {
        throw new Error("update error");
      } };
    };
    const disposed = start(withFocus());
    disposed.view.dispose();
    assert.equal(disposed.focusLeaves.length, 1);
    const failed = start(withFocus());
    failed.view.update(scopeB);
    assert.equal(failed.focusLeaves.length, 1);
    const suspended = start(withFocus());
    suspended.view.suspend("signed-out");
    assert.equal(suspended.focusLeaves.length, 1);
    const unfocused = start(() => ({}));
    unfocused.view.dispose();
    assert.equal(unfocused.focusLeaves.length, 0);
  });

  it("reports focus leaving after the new state", () => {
    const order: string[] = [];
    const { element } = fakeContainer();
    const view = hostView(
      registered(({ element: target }) => {
        const button = target.ownerDocument.createElement("button");
        target.append(button);
        button.focus();
      }),
      {
        element,
        scope: scopeA,
        host: { reportError() {}, openThread() {}, openPage() {} },
        onStateChange: (state) => order.push(state.status),
        onFocusLeave: () => order.push("focus leaves"),
      },
    );
    view.dispose();
    assert.deepEqual(order, ["mounting", "mounted", "disposed", "focus leaves"]);
  });
});

/** Collects unhandled rejections while `run` executes and for a few turns after it. */
async function unhandledDuring(run: () => Promise<void> | void): Promise<unknown[]> {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await run();
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return seen;
}

describe("obsolete asynchronous work", () => {
  it("keeps a late write from a suspended mount out of its replacement", async () => {
    const log: string[] = [];
    let release: () => void = () => {};
    let attempts = 0;
    const { view, states, container } = start(({ element, signal }) => {
      attempts += 1;
      if (attempts === 1) {
        signal.addEventListener("abort", () => log.push("first aborted"));
        return new Promise<ViewInstance<"sidebar-widget">>((resolve) => {
          release = () => {
            element.textContent = "first";
            resolve({ dispose: () => log.push("first disposed") });
          };
        });
      }
      element.textContent = "second";
      return { dispose: () => log.push("second disposed") };
    });
    view.suspend("signed-out");
    view.resume();
    assert.equal(container.fake.textContent, "second");
    release();
    await tick();
    assert.equal(container.fake.textContent, "second", "the host element shows only the current mount");
    assert.deepEqual(log, ["first aborted", "first disposed"]);
    assert.deepEqual(states, ["mounting", "unavailable:signed-out", "mounting", "mounted"]);
    view.dispose();
    assert.deepEqual(log, ["first aborted", "first disposed", "second disposed"]);
    assert.equal(container.fake.textContent, "");
  });

  it("logs, and does not fail the replacement, when a suspended mount rejects late", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    let attempts = 0;
    const unhandled = await unhandledDuring(async () => {
      const { view, states, errors, container } = start(({ element }) => {
        attempts += 1;
        if (attempts === 1) return new Promise<ViewInstance<"sidebar-widget">>((_, reject) => (rejectFirst = reject));
        element.textContent = "second";
        return {};
      });
      view.suspend("signed-out");
      view.resume();
      rejectFirst(new Error("late mount"));
      await tick();
      assert.deepEqual(states, ["mounting", "unavailable:signed-out", "mounting", "mounted"]);
      assert.equal(container.fake.textContent, "second");
      assert.deepEqual(errors.map((event) => event.phase), ["mount"]);
    });
    assert.deepEqual(unhandled, []);
  });

  it("logs, and does not fail the replacement, when a replaced instance's update rejects late", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    let attempts = 0;
    const unhandled = await unhandledDuring(async () => {
      const { view, states, errors } = start(() => {
        attempts += 1;
        return attempts === 1
          ? { update: () => new Promise<void>((_, reject) => (rejectFirst = reject)) }
          : { update() {} };
      });
      view.update(scopeB);
      view.suspend("plugin-disabled");
      view.resume();
      rejectFirst(new Error("late update"));
      await tick();
      assert.deepEqual(states, ["mounting", "mounted", "unavailable:plugin-disabled", "mounting", "mounted"]);
      assert.deepEqual(errors.map((event) => event.phase), ["update"]);
    });
    assert.deepEqual(unhandled, []);
  });
});

describe("thenables and asynchronous callbacks", () => {
  it("fails a mount whose then getter throws, without throwing to the caller", async () => {
    let started: ReturnType<typeof start> | undefined;
    assert.doesNotThrow(() => {
      started = start(() =>
        Object.defineProperty({}, "then", {
          get() {
            throw new Error("synthetic then getter");
          },
        }),
      );
    });
    await tick();
    assert.deepEqual(started?.states, ["mounting", "failed:mount-failed"]);
    assert.deepEqual(started?.errors.map((event) => event.phase), ["mount"]);
  });

  it("fails a mount whose then method throws", async () => {
    const { states } = start(() => ({
      then() {
        throw new Error("synthetic then call");
      },
    }));
    await tick();
    assert.deepEqual(states, ["mounting", "failed:mount-failed"]);
  });

  it("fails on an asynchronous update that rejects, with no unhandled rejection", async () => {
    let states: string[] = [];
    let errors: ContributionErrorEvent[] = [];
    const unhandled = await unhandledDuring(async () => {
      const started = start(() => ({
        async update() {
          throw new Error("synthetic async update");
        },
      }));
      states = started.states;
      errors = started.errors;
      started.view.update(scopeB);
    });
    assert.deepEqual(unhandled, []);
    assert.deepEqual(states, ["mounting", "mounted", "failed:update-failed"]);
    assert.deepEqual(errors.map((event) => event.phase), ["update"]);
  });

  it("logs asynchronous focus and dispose rejections, with no unhandled rejection", async () => {
    let errors: ContributionErrorEvent[] = [];
    const unhandled = await unhandledDuring(async () => {
      const started = start(() => ({
        async focus() {
          throw new Error("synthetic async focus");
        },
        async dispose() {
          throw new Error("synthetic async dispose");
        },
      }));
      errors = started.errors;
      started.view.focus();
      started.view.dispose();
    });
    assert.deepEqual(unhandled, []);
    assert.deepEqual(errors.map((event) => event.phase).sort(), ["dispose", "focus"]);
  });
});

describe("operation bridge and active targets", () => {
  it("guards callOperation, activeTargets and onActiveTargetsChange across disposal and suspension", async () => {
    const receivedSignals: AbortSignal[] = [];
    const targetListeners = new Set<(targets: readonly { readonly kind: "controller" }[]) => void>();
    let capturedHost: ContributionHost | undefined;
    let unsubscribedCount = 0;
    const seenTargetUpdates: number[] = [];

    const { view } = start(
      (context) => {
        capturedHost = context.host;
        context.host.onActiveTargetsChange?.((targets) => {
          seenTargetUpdates.push(targets.length);
        });
      },
      {
        host: {
          async callOperation<Result = unknown>(operation: string, opts: { readonly input: unknown; readonly signal?: AbortSignal }) {
            receivedSignals.push(opts.signal!);
            return { callId: `call:${operation}`, result: { echoed: opts.input } as Result };
          },
          activeTargets: () => [{ kind: "controller" }],
          onActiveTargetsChange: (listener) => {
            targetListeners.add(listener);
            return () => {
              targetListeners.delete(listener);
              unsubscribedCount += 1;
            };
          },
        },
      },
    );

    assert.deepEqual(capturedHost?.activeTargets?.(), [{ kind: "controller" }]);
    const reply = await capturedHost?.callOperation?.<{ echoed: unknown }>("example.notes/v1/list", {
      target: { kind: "controller" },
      input: { q: "all" },
    });
    assert.equal(reply?.callId, "call:example.notes/v1/list");
    assert.deepEqual(reply?.result, { echoed: { q: "all" } });
    assert.equal(receivedSignals[0]?.aborted, false);

    for (const notify of targetListeners) notify([{ kind: "controller" }]);
    assert.deepEqual(seenTargetUpdates, [1]);

    view.suspend("plugin-disabled");
    assert.equal(receivedSignals[0]?.aborted, true, "suspending aborts in-flight operation signals");
    assert.equal(unsubscribedCount, 1, "suspending cleans up target listeners");
    assert.deepEqual(capturedHost?.activeTargets?.(), []);
    await assert.rejects(
      () => capturedHost!.callOperation!("example.notes/v1/list", { target: { kind: "controller" }, input: {} }),
      (error: { code?: string }) => error.code === "cancelled",
    );
  });
});

describe("composer text insertion", () => {
  it("answers with the host's result, contains its errors and inserts nothing once the contribution ends", () => {
    let host: MountContext<"sidebar-widget">["host"] | undefined;
    const calls: unknown[] = [];
    const errors: ContributionErrorEvent[] = [];
    let broken = false;
    const view = hostView(
      createRegistry([
        {
          source: "test",
          definition: {
            pluginId: "test.plugin",
            contractVersion: "1.2",
            contributions: [{ point: "sidebar-widget", id: "probe", title: "Probe", mount: (context: MountContext<"sidebar-widget">) => void (host = context.host) }],
          },
        },
      ]).contributions("sidebar-widget")[0]!,
      {
        element: fakeContainer().element,
        scope: { activeThread: null, activeProject: null },
        host: {
          reportError() {},
          openThread() {},
          openPage() {},
          insertComposerText(...args) {
            if (broken) throw new Error("synthetic");
            calls.push(args);
            return { ok: false, reason: "other-thread" };
          },
        },
        onError: (event) => errors.push(event),
      },
    );
    const thread = { environmentId: "env", threadId: "thread" };
    assert.deepEqual(host!.insertComposerText!("Review this", { thread }), { ok: false, reason: "other-thread" });
    assert.deepEqual(calls, [["Review this", { thread }]]);
    broken = true;
    assert.deepEqual(host!.insertComposerText!("Review this"), { ok: false, reason: "not-accepting" });
    assert.equal(errors[0]?.phase, "host");
    broken = false;
    view.dispose();
    assert.deepEqual(host!.insertComposerText!("Review this"), { ok: false, reason: "disposed" });
    assert.equal(calls.length, 1);
  });
});

describe("app actions", () => {
  it("pass through while mounted, contain the host's errors and do nothing once the contribution ends", async () => {
    let host: MountContext<"sidebar-widget">["host"] | undefined;
    const calls: unknown[][] = [];
    const errors: ContributionErrorEvent[] = [];
    let broken = false;
    const record = (name: string, args: unknown[]) => {
      if (broken) throw new Error("synthetic");
      calls.push([name, ...args]);
    };
    const thread = { environmentId: "env", threadId: "thread" };
    const project = { environmentId: "env", projectId: "project" };
    const started = { ok: true, thread, promptUsed: true } as const;
    const view = hostView(
      createRegistry([
        {
          source: "test",
          definition: {
            pluginId: "test.plugin",
            contractVersion: "1.2",
            contributions: [{ point: "sidebar-widget", id: "probe", title: "Probe", mount: (context: MountContext<"sidebar-widget">) => void (host = context.host) }],
          },
        },
      ]).contributions("sidebar-widget")[0]!,
      {
        element: fakeContainer().element,
        scope: { activeThread: null, activeProject: null },
        host: {
          reportError() {},
          openThread() {},
          openPage() {},
          openPanelTab: (...args) => record("openPanelTab", args),
          openFile: (...args) => record("openFile", args),
          openLink: (...args) => record("openLink", args),
          notify: (...args) => record("notify", args),
          readComposerText: (...args) => (record("readComposerText", args), { ok: true, text: "Draft" }),
          startThread: async (...args) => (record("startThread", args), started),
        },
        onError: (event) => errors.push(event),
      },
    );
    const act = async () => {
      host!.openPanelTab!("notes", { thread });
      host!.openFile!("src/a.ts", { thread, line: 3 });
      host!.openLink!("https://example.com/");
      host!.notify!({ title: "Saved" });
      return [host!.readComposerText!({ thread }), await host!.startThread!(project, { prompt: "Review this" })];
    };
    assert.deepEqual(await act(), [{ ok: true, text: "Draft" }, started]);
    assert.deepEqual(calls, [
      ["openPanelTab", "notes", { thread }],
      ["openFile", "src/a.ts", { thread, line: 3 }],
      ["openLink", "https://example.com/"],
      ["notify", { title: "Saved" }],
      ["readComposerText", { thread }],
      ["startThread", project, { prompt: "Review this" }],
    ]);
    broken = true;
    assert.deepEqual(await act(), [{ ok: false, reason: "no-composer" }, { ok: false, reason: "failed" }]);
    assert.deepEqual(errors.map((event) => event.phase), Array(6).fill("host"));
    broken = false;
    view.dispose();
    assert.deepEqual(await act(), [{ ok: false, reason: "disposed" }, { ok: false, reason: "disposed" }]);
    assert.equal(calls.length, 6);
  });
});

describe("a message check's calls", () => {
  it("answer with the host's result, contain its errors and do nothing once the contribution ends", async () => {
    let host: MountContext<"message-check">["host"] | undefined;
    const calls: unknown[][] = [];
    const errors: ContributionErrorEvent[] = [];
    let broken = false;
    const definition = {
      pluginId: "test.plugin",
      contractVersion: "1.3",
      contributions: [{ point: "message-check", id: "check", title: "Check", progress: "Checking", check: () => ({ action: "ask" }), mount: (context: MountContext<"message-check">) => void (host = context.host) }],
    };
    const { element } = fakeContainer();
    const view = hostView(createRegistry([{ source: "test", definition, granted: ["message.check"] }]).contributions("message-check")[0]!, {
      element,
      scope: createScope("message-check", { thread: { environmentId: "env", threadId: "thread" }, project: null, isServerThread: true, limitReached: false, message: null }),
      host: {
        reportError() {},
        openThread() {},
        openPage() {},
        show: (...args) => void calls.push(["show", ...args]),
        close: () => void calls.push(["close"]),
        modelName: ({ model }) => {
          if (broken) throw new Error("synthetic");
          return `The ${model}`;
        },
        send: async (options) => {
          if (broken) throw new Error("synthetic");
          calls.push(["send", options]);
          return { ok: false, reason: "no-message" };
        },
      },
      onError: (event) => errors.push(event),
    });
    const act = () => {
      host!.show({ replacesLimitNotice: true });
      host!.close();
      return host!.send({ messageId: "m1" });
    };
    const expected = [["show", { replacesLimitNotice: true }], ["close"], ["send", { messageId: "m1" }]];
    assert.deepEqual(await act(), { ok: false, reason: "no-message" });
    assert.deepEqual(calls, expected);
    const model = { providerInstanceId: "codex", model: "gpt" };
    assert.equal(host!.modelName(model), "The gpt");
    broken = true;
    assert.deepEqual(await host!.send({ messageId: "m1" }), { ok: false, reason: "not-sent" });
    assert.equal(host!.modelName(model), null);
    assert.deepEqual(errors.map(({ phase }) => phase), ["host", "host"]);
    broken = false;
    view.dispose();
    assert.equal(host!.modelName(model), null);
    assert.deepEqual(await act(), { ok: false, reason: "disposed" });
    assert.deepEqual(calls, expected);
  });
});

describe("settings section writes", () => {
  const failure = { ok: false, code: "validation_failed", message: "Too high.", conflicts: [{ code: "invalid_setting_value" }] } as const;

  it("answer with the host's result, contain its errors and send nothing once the section ends", async () => {
    let host: SettingsSectionHost | undefined;
    const registry = createRegistry([
      {
        source: "test",
        definition: {
          pluginId: "test.plugin",
          contractVersion: "1.1",
          contributions: [{ point: "settings-section", id: "probe", title: "Probe", mount: (context: MountContext<"settings-section">) => void (host = context.host) }],
        },
      },
    ]);
    const calls: unknown[] = [];
    const errors: ContributionErrorEvent[] = [];
    const view = hostView(registry.contributions("settings-section")[0]!, {
      element: fakeContainer().element,
      scope: createSettingsSectionScope({
        pluginId: "test.plugin",
        settings: { effective: {}, provenance: { enabled: null, settings: {} }, conflicts: [], revisions: { baseRevision: 0, personalRevision: 0 } },
        targets: [],
      }),
      host: {
        reportError() {},
        openThread() {},
        openPage() {},
        async updateSettings(...args): Promise<SettingsUpdateResult> {
          calls.push(args);
          return failure;
        },
        resetSetting() {
          throw new Error("synthetic");
        },
      },
      onError: (event) => errors.push(event),
    });
    assert.deepEqual(await host!.updateSettings({ limit: 9 }, { reset: ["other"] }), failure);
    assert.deepEqual(calls, [[{ limit: 9 }, { reset: ["other"] }]]);
    const thrown = await host!.resetSetting("limit");
    assert.equal(!thrown.ok && thrown.code, "request_failed");
    assert.equal(errors[0]?.phase, "host");

    view.suspend("server-unreachable");
    const late = await host!.updateSettings({ limit: 1 });
    assert.equal(!late.ok && late.code, "disposed");
    assert.equal(calls.length, 1);
  });

  it("guards openSettings, getSettings and onSettingsChange on non-settings contributions", () => {
    let capturedHost: ContributionHost | undefined;
    const settingsListeners = new Set<(snapshot: unknown) => void>();
    const seen: unknown[] = [];
    let openedSettings = 0;
    let unsubscribed = 0;
    const initial = {
      effective: { defaultIdentity: "bob" },
      provenance: { enabled: null, settings: {} },
      conflicts: [],
      revisions: { baseRevision: 1, personalRevision: 2 },
    };

    const { view } = start(
      (context) => {
        capturedHost = context.host;
        context.host.onSettingsChange?.((snapshot) => seen.push(snapshot?.effective));
      },
      {
        host: {
          openSettings: () => {
            openedSettings += 1;
          },
          getSettings: () => initial,
          onSettingsChange: (listener) => {
            settingsListeners.add(listener as (snapshot: unknown) => void);
            return () => {
              settingsListeners.delete(listener as (snapshot: unknown) => void);
              unsubscribed += 1;
            };
          },
        },
      },
    );

    capturedHost?.openSettings?.();
    assert.equal(openedSettings, 1);
    assert.deepEqual(capturedHost?.getSettings?.(), initial);

    for (const notify of settingsListeners) notify({ ...initial, effective: { defaultIdentity: "ira" } });
    assert.deepEqual(seen, [{ defaultIdentity: "ira" }]);

    view.suspend("plugin-disabled");
    capturedHost?.openSettings?.();
    assert.equal(openedSettings, 1, "openSettings is dropped after suspension");
    assert.equal(capturedHost?.getSettings?.(), null, "getSettings returns null after suspension");
    assert.equal(unsubscribed, 1, "suspending unsubscribes settings listeners");
  });

  it("lets a view hear of its data until it ends, and catches what the listener throws", () => {
    const asked: unknown[] = [];
    const heard = new Set<() => void>();
    let reads = 0;
    const { view, errors } = start(
      ({ host }) => {
        host.onDataChange?.({ owner: "team" }, () => {
          reads += 1;
          if (reads === 2) throw new Error("the view's own");
        });
      },
      {
        host: {
          onDataChange: (of, listener) => {
            asked.push(of);
            heard.add(listener);
            return () => heard.delete(listener);
          },
        },
      },
    );
    assert.deepEqual(asked, [{ owner: "team" }]);
    const [change] = heard;
    change!();
    change!();
    assert.deepEqual([reads, errors.map(({ phase }) => phase)], [2, ["update"]]);
    view.dispose();
    assert.equal(heard.size, 0);
    change!();
    assert.equal(reads, 2);
  });
});

describe("view parts", () => {
  const fallback = {} as ViewParts;
  const host = { parts: fallback, reportError() {}, openThread() {}, openPage() {} };

  it("uses the host's parts when no factory is supplied", () => {
    let received: ViewParts | undefined;
    const { view } = start(({ host }) => { received = host.parts; }, { host });
    assert.equal(received, fallback);
    view.dispose();
  });

  it("binds parts to each attempt's document and aborts the previous signal on remount", () => {
    const { element } = fakeContainer();
    const attempts: { doc: Document; signal: AbortSignal; parts: ViewParts }[] = [];
    const mounts: MountContext<"sidebar-widget">[] = [];
    const view = hostView(registered((context) => { mounts.push(context); }), {
      element, scope: scopeA, host,
      createParts(doc, signal) {
        const parts = {} as ViewParts;
        attempts.push({ doc, signal, parts });
        return parts;
      },
    });
    view.update(scopeB);
    assert.equal(attempts.length, 2);
    assert.equal(mounts.length, 2);
    for (const [index, attempt] of attempts.entries()) {
      assert.equal(attempt.doc, element.ownerDocument);
      assert.equal(attempt.signal, mounts[index]!.signal);
      assert.equal(attempt.parts, mounts[index]!.host.parts);
    }
    assert.deepEqual(attempts.map(({ signal }) => signal.aborted), [true, false]);
    view.dispose();
    assert.equal(attempts[1]!.signal.aborted, true);
  });
});
