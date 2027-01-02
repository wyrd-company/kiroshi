import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createRegistry, createScope, hostView } from "../src/index.ts";
import type { ContributionErrorEvent, MountContext, ThreadHoverWidgetHost } from "../src/index.ts";
import { fakeContainer } from "./support/fake-dom.ts";

function hover(mount: (context: MountContext<"thread-hover-widget">) => unknown) {
  const registry = createRegistry([{ source: "test", definition: { pluginId: "test.plugin", contractVersion: "1.5", contributions: [{ point: "thread-hover-widget", id: "probe", title: "Probe", mount }] } }]);
  const [entry] = registry.contributions("thread-hover-widget");
  assert.ok(entry, JSON.stringify(registry.diagnostics));
  const errors: ContributionErrorEvent[] = [];
  const view = hostView(entry, {
    element: fakeContainer().element,
    scope: createScope("thread-hover-widget", { thread: { environmentId: "env", threadId: "a" }, project: null, isServerThread: true }),
    // The lifecycle supplies the wait itself.
    host: { reportError() {}, openThread() {}, openPage() {} } as unknown as ThreadHoverWidgetHost,
    onError: (event) => errors.push(event),
  });
  return { view, errors };
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("afterRest", () => {
  it("resolves 150 ms after the mount, however late it is asked", async () => {
    let host: ThreadHoverWidgetHost | undefined;
    const begun = performance.now();
    hover((context) => { host = context.host; });
    await wait(60);
    await host!.afterRest();
    const first = performance.now() - begun;
    assert.ok(first >= 149 && first < 200, `${first}`);
    assert.equal(await Promise.race([host!.afterRest().then(() => "now"), wait(20)]), "now");
  });

  it("rejects when the view ends first or has ended, without reporting a failed mount", async () => {
    let host: ThreadHoverWidgetHost | undefined;
    let asked = false;
    const { view, errors } = hover(async (context) => {
      host = context.host;
      await context.host.afterRest();
      asked = true;
    });
    view.dispose();
    await assert.rejects(host!.afterRest(), { name: "AbortError" });
    await wait(170);
    assert.equal(asked, false);
    assert.deepEqual(errors, []);
  });

  it("still reports a mount that fails for another reason", async () => {
    const { view, errors } = hover(async ({ host }) => {
      await host.afterRest();
      throw new Error("broken");
    });
    await wait(170);
    assert.equal(view.state.status, "failed");
    assert.deepEqual(errors.map(({ phase }) => phase), ["mount"]);
  });
});
