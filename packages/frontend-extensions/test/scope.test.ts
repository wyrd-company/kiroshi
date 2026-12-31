import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createPageLocation,
  createProjectRef,
  createRightPanelTabScope,
  createScope,
  createSidebarPageScope,
  createSidebarWidgetScope,
  createThreadDetailsWidgetScope,
  createThreadRef,
  sameThread,
  threadKey,
} from "../src/index.ts";

// A stock-shaped object carrying things a contribution must never receive.
const leaky = {
  environmentId: "env-a",
  threadId: "thread-1",
  projectId: "project-1",
  bearerToken: "synthetic-bearer",
  clerkSession: { token: "synthetic-clerk" },
  desktopBridge: { getLocalEnvironmentBearerToken: () => "synthetic" },
  relayProofKey: "synthetic-proof",
};

function keysDeep(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => [`${prefix}${key}`, ...keysDeep(child, `${prefix}${key}.`)]);
}

function assertFrozenDeep(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  assert.ok(Object.isFrozen(value));
  for (const child of Object.values(value)) assertFrozenDeep(child);
}

describe("scopes", () => {
  it("copy only the members the contract names", () => {
    const thread = { ...leaky };
    const project = { ...leaky };
    const scopes = {
      "sidebar-widget": createSidebarWidgetScope({ activeThread: thread, activeProject: project, bridge: leaky.desktopBridge }),
      "sidebar-page": createSidebarPageScope({ location: { path: "a", search: { q: "1" } }, token: "x" }),
      "thread-details-widget": createThreadDetailsWidgetScope({ thread, project, isServerThread: true, session: "x" }),
      "right-panel-tab": createRightPanelTabScope({ thread, project, isServerThread: false, visible: true, credentials: "x" }),
    };
    assert.deepEqual(keysDeep(scopes["sidebar-widget"]), [
      "activeThread",
      "activeThread.environmentId",
      "activeThread.threadId",
      "activeProject",
      "activeProject.environmentId",
      "activeProject.projectId",
    ]);
    assert.deepEqual(keysDeep(scopes["sidebar-page"]), ["location", "location.path", "location.search", "location.search.q"]);
    const threadScopeKeys = ["thread", "thread.environmentId", "thread.threadId", "project", "project.environmentId", "project.projectId", "isServerThread"];
    assert.deepEqual(keysDeep(scopes["thread-details-widget"]), threadScopeKeys);
    assert.deepEqual(keysDeep(scopes["right-panel-tab"]), [...threadScopeKeys, "visible"]);
    for (const scope of Object.values(scopes)) {
      assertFrozenDeep(scope);
      assert.doesNotMatch(JSON.stringify(scope), /synthetic-(bearer|clerk|proof)/);
    }
  });

  it("dispatch by extension point", () => {
    assert.deepEqual(createScope("sidebar-widget", { activeThread: null }), { activeThread: null, activeProject: null });
    assert.deepEqual(createScope("right-panel-tab", { thread: leaky, project: null, isServerThread: true, visible: false }), {
      thread: { environmentId: "env-a", threadId: "thread-1" },
      project: null,
      isServerThread: true,
      visible: false,
    });
  });

  it("reject members of the wrong type", () => {
    assert.throws(() => createThreadRef({ environmentId: "env", threadId: "" }), /thread.threadId must be a non-empty string/);
    assert.throws(() => createProjectRef({ environmentId: 1, projectId: "p" }), /project.environmentId/);
    assert.throws(() => createThreadDetailsWidgetScope({ thread: leaky, project: null, isServerThread: "yes" }), /isServerThread must be a boolean/);
    assert.throws(() => createRightPanelTabScope({ thread: leaky, project: null, isServerThread: true }), /visible must be a boolean/);
    assert.throws(() => createSidebarWidgetScope(null), /scope must be an object/);
    assert.throws(() => createPageLocation({ search: { q: 1 } }), /location.search.q must be a string/);
  });
});

describe("thread identity", () => {
  it("distinguishes the same thread ID in two environments", () => {
    const a = { environmentId: "env-a", threadId: "shared" };
    const b = { environmentId: "env-b", threadId: "shared" };
    assert.notEqual(threadKey(a), threadKey(b));
    assert.equal(sameThread(a, b), false);
    assert.equal(sameThread(a, { ...a }), true);
    assert.equal(sameThread(null, null), true);
    assert.equal(sameThread(a, null), false);
  });

  it("keys cannot collide through separator characters", () => {
    assert.notEqual(threadKey({ environmentId: "a/b", threadId: "c" }), threadKey({ environmentId: "a", threadId: "b/c" }));
    assert.notEqual(threadKey({ environmentId: "a b", threadId: "c" }), threadKey({ environmentId: "a", threadId: "b c" }));
    assert.notEqual(threadKey({ environmentId: 'a","b', threadId: "c" }), threadKey({ environmentId: "a", threadId: 'b","c' }));
  });
});

describe("page locations", () => {
  it("normalize paths and sort search keys", () => {
    assert.deepEqual(createPageLocation(undefined), { path: "", search: {} });
    assert.deepEqual(createPageLocation({ path: "/a//b/", search: { z: "1", a: "2" } }), { path: "a/b", search: { a: "2", z: "1" } });
    assert.deepEqual(Object.keys(createPageLocation({ search: { z: "1", a: "2" } }).search), ["a", "z"]);
  });
});
