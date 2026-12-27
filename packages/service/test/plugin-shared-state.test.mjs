// Data a plugin's users share: the store's own rules, then two people and a plugin on a running
// Controller and through an Agent.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { createSharedStore, SHARED_STATE_FILE } from "../src/plugins/shared-store.mjs";
import { signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-shared-state-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("the shared store", () => {
  const P = "example.prompts";
  const open = (options = {}) => createSharedStore({ dir: mkdtempSync(join(scratch, "store-")), ...options });
  const add = (store, key, value, pluginId = P) => store.write(pluginId, { key, value, expectedRevision: null, userId: "ana" });

  test("a key deleted and created again never matches a revision read before", () => {
    const store = open();
    const first = add(store, "a", 1).entry.revision;
    assert.equal(store.delete(P, { key: "a", expectedRevision: first }).outcome, "deleted");
    const second = add(store, "a", 2).entry.revision;
    assert.ok(second > first);
    assert.equal(store.write(P, { key: "a", value: 3, expectedRevision: first, userId: "ben" }).outcome, "conflict");
    assert.equal(store.delete(P, { key: "a", expectedRevision: first }).current.value, 2);
  });

  test("keeps plugins apart, takes keys an object inherits, and reads it all back from disk", () => {
    const dir = mkdtempSync(join(scratch, "store-"));
    const store = createSharedStore({ dir });
    for (const key of ["__proto__", "constructor", "b"]) add(store, key, key);
    add(store, "b", "other", "example.other");
    const reopened = createSharedStore({ dir });
    assert.deepEqual(reopened.list(P, {}).entries.map(({ key, value }) => [key, value]), [["__proto__", "__proto__"], ["b", "b"], ["constructor", "constructor"]]);
    assert.equal(reopened.read("example.other", "b").value, "other");
    assert.equal(reopened.read(P, "toString"), null);
  });

  test("lists every entry once, in key order, in pages a worker message can hold", () => {
    const store = open();
    const keys = Array.from({ length: 9 }, (_, index) => `p/${index}`);
    for (const key of keys.toReversed()) add(store, key, "x".repeat(60_000));
    add(store, "other", 1);
    const seen = [];
    let after;
    do {
      const page = store.list(P, { prefix: "p/", after });
      assert.ok(JSON.stringify(page).length < 256 * 1024 - 8_192);
      seen.push(...page.entries.map(({ key }) => key));
      after = page.next ?? undefined;
    } while (after);
    assert.deepEqual(seen, keys);
  });

  test("sizes a page by the entries the plugin gets, not the ones on disk", () => {
    const store = open();
    for (let index = 0; index < 100; index += 1) add(store, `p/${index}`, index);
    const page = store.list(P, {}, ({ userId, ...entry }) => ({ ...entry, updatedBy: { name: "n".repeat(5_000) } }));
    assert.ok(JSON.stringify(page).length < 256 * 1024 - 8_192);
    assert.equal(page.next, page.entries.at(-1).key);
  });

  test("a full plugin refuses growth, still accepts tidying, and never limits another plugin", () => {
    const store = open({ maxPluginBytes: 1_000 });
    const { entry } = add(store, "a", "x".repeat(800));
    assert.equal(add(store, "b", "x".repeat(200)).outcome, "full");
    assert.equal(store.read(P, "b"), null);
    assert.equal(add(store, "b", "x".repeat(200), "example.other").outcome, "written");
    assert.equal(store.write(P, { key: "a", value: "x", expectedRevision: entry.revision, userId: "ana" }).outcome, "written");
    assert.equal(add(store, "b", "x".repeat(200)).outcome, "written");
  });

  test("a change that cannot be saved is not kept", () => {
    const dir = mkdtempSync(join(scratch, "store-"));
    const store = createSharedStore({ dir });
    const { entry } = add(store, "a", 1);
    rmSync(dir, { recursive: true });
    assert.throws(() => store.write(P, { key: "a", value: 2, expectedRevision: entry.revision, userId: "ana" }));
    assert.throws(() => store.delete(P, { key: "a", expectedRevision: entry.revision }));
    assert.equal(store.read(P, "a").value, 1);
  });
});

describe("shared data between people", () => {
  const PLUGIN = "example.prompts";
  const OPERATION = `${PLUGIN}/v1/shared`;
  const SERVER = "http://127.0.0.1:45921";
  const TARGETS = { controller: { kind: "controller" }, agent: { kind: "server", environmentId: "env-a" } };
  const sessions = {};
  let provider;
  let controller;
  let agent;
  let calls = 0;

  /** `valueLength` has the backend write a string that long, as a request cannot carry the largest values. */
  const call = async (person, operation, input, target = TARGETS.controller, valueLength = undefined) =>
    (await controller.v1("calls", { method: "POST", session: sessions[person], body: { callId: `shared-${(calls += 1)}`, operation: OPERATION, target, input: { operation, input, valueLength } } })).body;
  /** What the host operation answered the backend. */
  const shared = async (...args) => {
    const body = await call(...args);
    assert.ok(body.result, JSON.stringify(body));
    return body.result;
  };
  const allow = (person, access) => controller.api(`plugins/${PLUGIN}/grants`, { method: "POST", session: sessions[person], body: { access } });

  before(async () => {
    provider = await startOidcProvider();
    const servers = createFakeServers();
    servers.add(SERVER, "env-a", { label: "Server A" });
    controller = await startController({ scratch, provider, connector: servers.connector });
    for (const [person, name] of [["ana", "Ana Owner"], ["ben", "Ben Member"], ["cara", "Cara Member"], ["dan", undefined], ["eve", "eve@example.com"]]) {
      provider.setUser({ sub: person === "ana" ? "owner-1" : person, name, email: `${person}@example.com` });
      provider.state.tamper = { preferred_username: `${person}@example.com` };
      sessions[person] = (await signIn(controller, provider)).done.body.session;
    }
    agent = await enrollAndApproveAgent({ scratch, controller, ownerSession: sessions.ana, serverUrl: SERVER, connector: servers.connector, name: "agent-a" });
    assert.equal((await controller.api("pairings", { method: "POST", session: sessions.ben, body: { link: servers.link(SERVER), environmentId: "env-a" } })).status, 201);

    await installLocalPlugin(controller, sessions.ana, writePluginPackage(
      join(scratch, "prompts"),
      {
        name: "@example/prompts",
        version: "1.0.0",
        type: "module",
        kiroshi: {
          pluginId: PLUGIN,
          hostApi: "^1.0.0",
          access: { required: [], optional: ["shared.read", "shared.write"] },
          backend: {
            runtime: "javascript",
            module: "backend.mjs",
            backendContract: "1.2",
            operations: [{ name: OPERATION, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" }],
          },
        },
      },
      {
        "backend.mjs": `
export const invoke = ({ input: { operation, input, valueLength } }) => [1, { operation, input: valueLength ? { ...input, value: "x".repeat(valueLength) } : input }];
export const resume = (outcome) => [0, outcome];
`,
      },
    ));
    await applyOwnerChange(controller, sessions.ana, { kind: "policy.put", policy: "prompts", plugins: [PLUGIN] });
    await applyOwnerChange(controller, sessions.ana, { kind: "binding.create", policy: "prompts", selector: { kind: "controller" } });
    await applyOwnerChange(controller, sessions.ana, { kind: "binding.create", policy: "prompts", selector: { kind: "agent", agentId: agent.agentId } });
    for (const person of Object.keys(sessions)) {
      const saved = await controller.api("configuration/personal", { method: "PUT", session: sessions[person], body: { expectedRevision: 0, layers: [{ id: "personal", name: "Personal", plugins: { [PLUGIN]: { enabled: true, settings: {} } } }] } });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
    }
    await waitFor(async () => {
      const { body } = await controller.api("plugins", { session: sessions.ben });
      return body.plugins[0].assignedTargets.length === 2 && body.plugins[0].assignedTargets.every(({ status }) => status === "active");
    }, { label: "the plugin active on both targets" });
    assert.equal((await allow("ana", ["shared.read", "shared.write"])).status, 200);
    assert.equal((await allow("ben", ["shared.read", "shared.write"])).status, 200);
  });

  after(async () => {
    await agent?.agent.stop();
    await controller?.stop();
    await provider?.close();
  });

  test("one person's entry reaches another through an Agent, and a change to an unseen version is refused", async () => {
    const added = await shared("ana", "shared.write", { key: "review", value: { text: "Review this" }, expectedRevision: null });
    assert.equal(added.result.written, true, JSON.stringify(added));
    assert.deepEqual(added.result.entry.updatedBy, { name: "Ana Owner" });

    const seen = (await shared("ben", "shared.list", {}, TARGETS.agent)).result;
    assert.deepEqual(seen, { entries: [added.result.entry], next: null });
    // Ben gets Ana's name and nothing else about her.
    assert.deepEqual(Object.keys(seen.entries[0]).sort(), ["key", "revision", "updatedAt", "updatedBy", "value"]);

    const edited = await shared("ben", "shared.write", { key: "review", value: { text: "Review carefully" }, expectedRevision: seen.entries[0].revision }, TARGETS.agent);
    assert.deepEqual(edited.result.entry.updatedBy, { name: "Ben Member" });

    for (const [operation, change, flag] of [["shared.write", { value: "mine" }, "written"], ["shared.delete", {}, "deleted"]]) {
      const refused = await shared("ana", operation, { key: "review", expectedRevision: added.result.entry.revision, ...change });
      assert.deepEqual(refused.result, { [flag]: false, current: edited.result.entry });
    }
    const other = await shared("ana", "shared.write", { key: "other", value: 1, expectedRevision: null });
    assert.equal(other.result.written, true);
    assert.deepEqual((await shared("ana", "shared.delete", { key: "review", expectedRevision: edited.result.entry.revision })).result, { deleted: true });
    assert.deepEqual((await shared("ben", "shared.read", { key: "review" }, TARGETS.agent)).result, { entry: null });
  });

  test("a person who has not allowed it cannot read or change shared data", async () => {
    const reads = [["shared.list", {}], ["shared.read", { key: "other" }]];
    const changes = [["shared.write", { key: "other", value: 2, expectedRevision: null }], ["shared.delete", { key: "other", expectedRevision: 1 }]];
    for (const [operation, input] of [...reads, ...changes]) {
      const body = await call("cara", operation, input);
      assert.equal(body.error?.reason, "access_revoked", `${operation} ${JSON.stringify(body)}`);
    }
    assert.equal((await allow("cara", ["shared.read"])).status, 200);
    for (const [operation, input] of reads) assert.ok((await shared("cara", operation, input)).result, operation);
    for (const [operation, input] of changes) assert.equal((await call("cara", operation, input)).error?.reason, "access_revoked", operation);
  });

  test("a person whose sign-in gives no name is unnamed, never shown by username or email", async () => {
    for (const person of ["dan", "eve"]) {
      assert.equal((await allow(person, ["shared.write"])).status, 200);
      assert.equal((await shared(person, "shared.write", { key: person, value: 1, expectedRevision: null })).result.written, true);
      for (const target of Object.values(TARGETS)) {
        const { entry } = (await shared("ben", "shared.read", { key: person }, target)).result;
        assert.deepEqual(entry.updatedBy, { name: null });
      }
    }
  });

  test("a plugin cannot name who made a change, and an oversized value is refused", async () => {
    const forged = await shared("ben", "shared.write", { key: "forged", value: 1, expectedRevision: null, userId: "x", updatedBy: { name: "Ana Owner" } });
    assert.deepEqual(forged.result.entry.updatedBy, { name: "Ben Member" });
    for (const target of Object.values(TARGETS)) {
      // The limit counts the value's JSON, so a string's two quotes.
      const [fits, large] = [64 * 1024 - 2, 64 * 1024 - 1];
      const key = `large-${target.kind}`;
      assert.equal((await shared("ben", "shared.write", { key, expectedRevision: null }, target, large)).error?.code, "invalid_input");
      assert.equal((await shared("ben", "shared.write", { key, expectedRevision: null }, target, fits)).result?.written, true);
    }
    const file = readFileSync(join(controller.state, "controller", SHARED_STATE_FILE), "utf8");
    assert.doesNotMatch(file, /example\.com|Ben Member/u);
  });
});
