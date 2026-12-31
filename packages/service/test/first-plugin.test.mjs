// The plugin that docs/user/first-plugin.md builds, taken from the page as a reader copies it: people and
// a coding agent write one list of a thread, and its frontend shows what the backend answers.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

import { createRegistry } from "../../frontend-extensions/src/index.ts";
import { fakeContainer } from "../../frontend-extensions/test/support/fake-dom.ts";
import { useLines } from "../src/extensions/ui/plugin-uses.js";
import { add, requestFor, stage, world } from "./support/adding.mjs";
import { waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const page = readFileSync(new URL("../../../docs/user/first-plugin.md", import.meta.url), "utf8");
const block = (start) => new RegExp(`\`\`\`(?:json|js)\\n(${start}[\\s\\S]*?)\`\`\``, "u").exec(page)?.[1] ?? assert.fail(`the page has no block that starts with ${start}`);

/** The tool as T3 Code runs it for an agent in a thread. */
async function agentIn(t, { command, args }, threadId) {
  const process = spawn(command, args, { env: { T3CODE_THREAD_ID: threadId }, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => process.kill());
  const replies = createInterface({ input: process.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return async (method, params) => {
    process.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    for (;;) {
      const reply = JSON.parse((await replies.next()).value);
      if (reply.id === id) return reply.result;
    }
  };
}

test("the plugin of the published tutorial installs, and people and agents share a thread's decisions", async (t) => {
  const here = await world(t);
  let entry;
  here.servers.connector.localSession = async () => ({
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    environmentId: async () => "env-a",
    async *watchThreads(signal) {
      yield { ready: true };
      await once(signal, "abort");
    },
    toolEntry: async () => entry,
    setToolEntry: async (value) => void (entry = value),
    close: async () => {},
    readThread: async (id) => ({ id }),
  });
  const controller = await here.start();
  const ana = await here.session(controller, "owner-1", "Ana");
  await here.agent(controller, ana, "a");
  const ben = await here.session(controller, "person-2", "Ben");
  for (const session of [ana, ben]) await controller.api("pairings", { method: "POST", session, body: { link: here.servers.link("http://127.0.0.1:46101"), environmentId: "env-a" } });

  const directory = writePluginPackage(join(here.scratch, "decisions"), JSON.parse(block("\\{")), { "backend.mjs": block("// backend\\.mjs"), "frontend.mjs": block("// frontend\\.mjs") });
  const added = await add(controller, ana, requestFor(await stage(controller, ana, { kind: "local", directory }), "add-decisions"));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  await waitFor(() => entry, { label: "the tool", timeoutMs: 15_000 });

  let calls = 0;
  const call = async (session, threadId, operation, input) => {
    const { status, body } = await controller.v1("calls", { method: "POST", session, body: { callId: `call-${++calls}`, operation, target: { kind: "controller" }, thread: { environmentId: "env-a", threadId }, input } });
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  const agent = await agentIn(t, entry.transport, "one");
  const { tools } = await agent("tools/list");
  assert.deepEqual(tools.map(({ name }) => name), ["decisions_add"]);
  const recorded = await agent("tools/call", { name: "decisions_add", arguments: { text: "We ship on Friday" } });
  assert.deepEqual([recorded.isError, recorded.content[0].text], [undefined, "Recorded."]);
  await Promise.all([
    call(ana, "one", "example.decisions/v1/add", { text: "Ana decides" }),
    call(ben, "one", "example.decisions/v1/add", { text: "Ben decides" }),
    agent("tools/call", { name: "decisions_add", arguments: { text: "The agent decides" } }),
  ]);
  const { result } = await call(ben, "one", "example.decisions/v1/list", {});
  assert.deepEqual(result.decisions.toSorted(), ["Ana decides", "Ben decides", "The agent decides", "We ship on Friday"]);
  assert.deepEqual((await call(ana, "two", "example.decisions/v1/list", {})).result, { decisions: [] });

  // The row of the thread details, with the host's parts replaced by plain elements.
  const registry = createRegistry([{ source: "page", definition: (await import(join(directory, "frontend.mjs"))).default }]);
  assert.deepEqual(registry.diagnostics, []);
  assert.equal(registry.contributions("right-panel-tab").length, 1);
  const [widget] = registry.contributions("thread-details-widget");
  const { fake, element } = fakeContainer();
  let changed;
  const scope = { thread: { environmentId: "env-a", threadId: "two" } };
  const host = {
    parts: { row: ({ label }) => Object.assign(element.ownerDocument.createElement("div"), { textContent: label }) },
    callOperation: (operation, { thread, input }) => call(ben, thread.threadId, operation, input),
    onDataChange: (_of, listener) => void (changed = listener),
    reportError: (message) => assert.fail(message),
  };
  (widget.contribution ?? widget).mount({ element, scope, host, signal: new AbortController().signal });
  await new Promise((done) => setTimeout(done, 200));
  const rows = () => fake.descendants().filter(({ tagName }) => tagName === "DIV").map(({ textContent }) => textContent);
  assert.deepEqual(rows(), [], "a thread without decisions has no row");
  await call(ana, "two", "example.decisions/v1/add", { text: "Use the small form" });
  changed();
  await waitFor(() => rows().includes("Use the small form"), { label: "the row" });
});

test("the authors' guide says of each use what an owner reads", () => {
  const guide = readFileSync(new URL("../../../docs/user/author-plugins.md", import.meta.url), "utf8");
  const table = guide.slice(guide.indexOf("| Entry of `uses` |"), guide.indexOf("## Answer an operation"));
  const rows = [...table.matchAll(/^\| (`[^|]+) \| ([^|]+) \|$/gmu)].map(([, names, words]) => [[...names.matchAll(/`([^`]+)`/gu)].map(([, name]) => name), words]);
  assert.ok(rows.length > 8, "the table is there");
  for (const [uses, words] of rows) {
    // These two show the title of a service and the ID of a plugin.
    if (/^(?:connection\.call|plugin\.invoke):/u.test(uses[0])) continue;
    const lines = useLines({ uses, pluginId: "example.guide", connections: [] });
    assert.deepEqual(lines, words.startsWith("Nothing.") ? [] : [words], uses.join());
  }
});
