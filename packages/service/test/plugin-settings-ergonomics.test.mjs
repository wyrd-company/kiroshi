// End-to-end service tests for target display labels, worker invocation target/thread context,
// and server-side `thread.created` triggers, once for each thread, on both Agent-held and Controller-held pairings.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { threadEvents } from "../src/extensions/pairings.mjs";
import { signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, startController, startOidcProvider, waitFor, writePluginPackage } from "./support/policy-helpers.mjs";

const PLUGIN = "example.git-identity";
const OP_INSPECT = `${PLUGIN}/v1/inspect`;
const OP_ON_THREAD = `${PLUGIN}/v1/on-thread-created`;
const OP_ON_CONTROLLER = `${PLUGIN}/v1/on-thread-controller`;
const AGENT_SERVER = "http://127.0.0.1:45921";
const DIRECT_SERVER = "http://127.0.0.1:45922";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-ergonomics-"));
let provider;
let servers;
let controller;
let agent;
let owner;
let member;
let disabledMember;

function writePlugin() {
  return writePluginPackage(
    join(scratch, "git-identity-1.0.0"),
    {
      name: "@example/git-identity",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: PLUGIN,
        hostApi: "^1.0.0",
        uses: ["config.read", "state.read", "state.write"],
        configuration: {
          title: "Git Identity",
          settings: {
            defaultIdentity: { type: "string", title: "Default identity" },
          },
        },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.6",
          operations: [
            { name: OP_INSPECT, input: { type: "object" }, result: { type: "object" }, access: ["config.read"], thread: "none" },
            { name: OP_ON_THREAD, input: { type: "object" }, result: { type: "object" }, access: ["config.read", "state.write"], thread: "required" },
            { name: OP_ON_CONTROLLER, input: { type: "object" }, result: { type: "object" }, access: ["config.read", "state.write"], thread: "required" },
          ],
          triggers: [
            { name: "apply-on-server", event: "thread.created", operation: OP_ON_THREAD, target: "thread-server" },
            { name: "record-on-controller", event: "thread.created", operation: OP_ON_CONTROLLER, target: "controller" },
          ],
        },
      },
    },
    {
      "backend.mjs": `
let stage = null;
let captured = null;

export function invoke(message) {
  captured = {
    operation: message.operation,
    target: message.target ?? null,
    thread: message.thread ?? null,
    input: message.input,
  };
  if (message.operation === ${JSON.stringify(OP_INSPECT)}) {
    stage = "inspect";
    return [1, { operation: "config.read", input: {} }];
  }
  stage = "trigger_read_config";
  return [1, { operation: "config.read", input: {} }];
}

export function resume(outcome) {
  if (outcome.error) return [2, { code: "${PLUGIN}/host_error", message: String(outcome.error.message ?? "error") }];
  if (stage === "inspect") {
    return [0, { ...captured, settings: outcome.result.settings }];
  }
  if (stage === "trigger_read_config") {
    stage = "trigger_write_state";
    const key = captured.operation === ${JSON.stringify(OP_ON_THREAD)} ? "agent" : "controller";
    return [1, {
      operation: "state.write",
      input: {
        owner: "thread",
        key,
        value: {
          target: captured.target,
          thread: captured.thread,
          event: captured.input.event,
          input: captured.input,
          defaultIdentity: outcome.result.settings.defaultIdentity ?? null,
        },
      },
    }];
  }
  return [0, { recorded: true, target: captured.target, thread: captured.thread }];
}
`,
    },
  );
}

const getConfig = async (session) => (await controller.api("configuration", { session })).body;
async function savePersonal(session, plugins) {
  const { personal } = await getConfig(session);
  return controller.api("configuration/personal", {
    method: "PUT",
    session,
    body: { expectedRevision: personal.revision, layers: [{ id: "personal", name: "Personal", plugins }] },
  });
}

let callSeq = 0;
const callOp = (session, operation, target, input = {}, extra = {}) =>
  controller.v1("calls", { method: "POST", session, body: { callId: `erg-${(callSeq += 1)}`, operation, target, input, ...extra } });

before(async () => {
  provider = await startOidcProvider();
  servers = createFakeServers();
  servers.add(AGENT_SERVER, "env-devbox", { label: "Devbox Workspace" });
  servers.add(DIRECT_SERVER, "env-direct", { label: "Direct Server" });
  controller = await startController({ scratch, provider, connector: servers.connector });

  provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
  owner = (await signIn(controller, provider)).done.body.session;
  provider.setUser({ sub: "member-1", name: "Ben Member", email: "ben@example.com" });
  const memberSignIn = await signIn(controller, provider);
  member = memberSignIn.done.body.session;
  provider.setUser({ sub: "member-2", name: "Cam Disabled", email: "cam@example.com" });
  const disabledSignIn = await signIn(controller, provider);
  disabledMember = disabledSignIn.done.body.session;

  agent = await enrollAndApproveAgent({
    scratch,
    controller,
    ownerSession: owner,
    serverUrl: AGENT_SERVER,
    connector: servers.connector,
    name: "Bob Devbox",
  });

  // Pair member with both Agent-hosted and direct servers; pair disabledMember with Agent-hosted server.
  assert.equal((await controller.api("pairings", { method: "POST", session: member, body: { link: servers.link(AGENT_SERVER), environmentId: "env-devbox" } })).status, 201);
  assert.equal((await controller.api("pairings", { method: "POST", session: member, body: { link: servers.link(DIRECT_SERVER), environmentId: "env-direct" } })).status, 201);
  assert.equal((await controller.api("pairings", { method: "POST", session: disabledMember, body: { link: servers.link(AGENT_SERVER), environmentId: "env-devbox" } })).status, 201);

  await installLocalPlugin(controller, owner, writePlugin());
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "git", plugins: [PLUGIN] });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "git", selector: { kind: "controller" } });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "git", selector: { kind: "agent", agentId: agent.agentId } });

  await waitFor(async () => {
    const { body } = await controller.api("plugins", { session: member });
    return body.plugins[0].assignedTargets.length === 2 && body.plugins[0].assignedTargets.every((entry) => entry.status === "active");
  }, { label: "plugin active on controller and agent" });

  // The team's own settings, with the plugin off for everyone who does not turn it on.
  const { base } = await getConfig(owner);
  const team = { id: "base", name: "Team", plugins: { [PLUGIN]: { enabled: false, settings: { defaultIdentity: "the-team" } } } };
  assert.equal((await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: base.latest.revision, summary: "Team settings", layer: team } })).status, 201);

  // Enable and grant for member; leave disabled for disabledMember.
  assert.equal((await controller.api(`plugins/${PLUGIN}/grants`, { method: "POST", session: member, body: { access: ["config.read", "state.read", "state.write"] } })).status, 200);
  assert.equal((await savePersonal(member, { [PLUGIN]: { enabled: true, settings: { defaultIdentity: "boblangley" } } })).status, 200);
  assert.equal((await controller.api(`plugins/${PLUGIN}/grants`, { method: "POST", session: disabledMember, body: { access: ["config.read", "state.read", "state.write"] } })).status, 200);
  assert.equal((await savePersonal(disabledMember, { [PLUGIN]: { enabled: false, settings: { defaultIdentity: "cam" } } })).status, 200);
});

after(async () => {
  await agent?.agent.stop();
  await controller?.stop();
  await provider?.close();
  rmSync(scratch, { recursive: true, force: true });
});

test("agent targets carry human-readable labels across plugins, availability, and assignment, and update on rename", async () => {
  const { body: pluginsBody } = await controller.api("plugins", { session: member });
  const agentEntry = pluginsBody.plugins[0].assignedTargets.find((entry) => entry.target.kind === "agent");
  assert.equal(agentEntry.target.label, "Bob Devbox");

  const { body: availBody } = await controller.v1("availability", { session: member });
  const availAgent = availBody.plugins[0].targets.find((t) => t.kind === "agent");
  assert.equal(availAgent.label, "Bob Devbox");

  const { body: assignBody } = await controller.v1("assignment", { session: member });
  const assignAgent = assignBody.targets.find((entry) => entry.target.kind === "agent");
  assert.equal(assignAgent.target.label, "Bob Devbox");

  // Rename Agent and verify updated label flows immediately.
  const rename = await controller.api(`agents/${agent.agentId}`, { method: "PATCH", session: owner, body: { name: "Workstation 1" } });
  assert.equal(rename.status, 200);
  const { body: afterRename } = await controller.v1("availability", { session: member });
  assert.equal(afterRename.plugins[0].targets.find((t) => t.kind === "agent").label, "Workstation 1");

  // Confirmations must reject labeled targets and accept canonical targets only.
  const rejectedConfirm = await controller.v1("changes", {
    method: "POST",
    session: owner,
    body: {
      change: {
        kind: "reach.confirm",
        target: { kind: "agent", agentId: agent.agentId, environmentId: "env-devbox", label: "Workstation 1" },
        stores: ["agent"],
      },
    },
  });
  assert.equal(rejectedConfirm.status, 400);
});

test("worker invoke(message) receives resolved target and verified thread on both Controller and Agent", async () => {
  const onController = await callOp(
    member,
    OP_INSPECT,
    { kind: "controller" },
    { probe: true },
    { thread: { environmentId: "env-devbox", threadId: "thread-ctrl" } },
  );
  assert.equal(onController.status, 200);
  assert.deepEqual(onController.body.result.target, { kind: "controller" });
  assert.deepEqual(onController.body.result.thread, { environmentId: "env-devbox", threadId: "thread-ctrl" });
  assert.deepEqual(onController.body.result.settings, { defaultIdentity: "boblangley" });

  const onAgent = await callOp(
    member,
    OP_INSPECT,
    { kind: "server", environmentId: "env-devbox" },
    { probe: true },
    { thread: { environmentId: "env-devbox", threadId: "thread-agent" } },
  );
  assert.equal(onAgent.status, 200);
  assert.equal(onAgent.body.result.target.kind, "agent");
  assert.equal(onAgent.body.result.target.agentId, agent.agentId);
  assert.equal(onAgent.body.result.target.environmentId, "env-devbox");
  assert.equal(onAgent.body.result.target.label, "Devbox Workspace");
  assert.deepEqual(onAgent.body.result.thread, { environmentId: "env-devbox", threadId: "thread-agent" });
  assert.deepEqual(onAgent.body.result.settings, { defaultIdentity: "boblangley" });
});

test("a trigger runs once for a new thread that two people see, with the team's settings and without the thread's content", async () => {
  // Emit a thread.created event carrying stock shell content (title & message text); none of it may
  // reach the trigger. The Agent observes it through both people's pairings, and here a second time.
  const title = "Confidential thread title";
  for (const data of [{ kind: "thread.updated", thread: { id: "thread-new-1", title, latestVisibleMessage: { text: "Secret prompt text" } } }, { title }]) {
    servers.emit(AGENT_SERVER, { threadId: "thread-new-1", kind: "thread.created", data });
  }
  const agentFrames = () => controller.extensions.agents.transcripts().flatMap(({ frames }) => frames.map(({ message }) => message));
  await waitFor(() => agentFrames().filter(({ type, event }) => type === "event" && event.threadId === "thread-new-1").length === 4, { label: "each of the two pairings to report both events" });

  const handlers = controller.extensions.hostOperations.createHandlers({ callerContext: { backendContract: "1.6" } });
  const recorded = async (key, thread) => (await handlers["state.read"]({ pluginId: PLUGIN, thread, input: { owner: "thread", key } })).result;
  const ran = (threadId) => controller.events.filter((entry) => entry.trigger !== undefined && entry.threadId === threadId).map(({ trigger, outcome }) => [trigger, outcome]).sort();

  const thread = { environmentId: "env-devbox", threadId: "thread-new-1" };
  await waitFor(() => ran(thread.threadId).length >= 2, { label: "both triggers" });
  await controller.extensions.triggers.whenIdle();
  assert.deepEqual(ran(thread.threadId), [["apply-on-server", "result"], ["record-on-controller", "result"]]);

  for (const [key, kind] of [["agent", "agent"], ["controller", "controller"]]) {
    const { value } = await recorded(key, thread);
    assert.deepEqual(value.input, { event: "thread.created", thread });
    assert.deepEqual(value.thread, thread);
    assert.equal(value.target.kind, kind);
    assert.equal(value.defaultIdentity, "the-team", "nobody's own settings");
  }
  const dispatches = agentFrames().filter(({ type, thread: its }) => type === "dispatch" && its?.threadId === thread.threadId);
  assert.deepEqual(dispatches.map(({ caller }) => caller), [{ owner: "thread", origin: "trigger" }]);

  // A pairing that the Controller holds reports new threads too, and only for triggers that run there.
  await waitFor(() => servers.open(DIRECT_SERVER) >= 1, { label: "direct pairing watcher opened" });
  servers.emit(DIRECT_SERVER, { threadId: "thread-direct-1", kind: "thread.created", data: { title: "Direct thread" } });
  const direct = { environmentId: "env-direct", threadId: "thread-direct-1" };
  await waitFor(async () => (await recorded("controller", direct)).exists, { label: "direct server controller trigger recorded state" });
  assert.deepEqual((await recorded("controller", direct)).value.thread, direct);
});

test("threadEvents synthesizes thread.created once for newly created threads and never for restored archived threads", async () => {
  async function* stream() {
    yield {
      kind: "item",
      value: {
        kind: "snapshot",
        snapshot: {
          threads: [{ id: "existing-1", createdAt: "2026-12-20T10:00:00Z", updatedAt: "2026-12-20T11:00:00Z" }],
          archivedThreads: [],
        },
      },
    };
    // Editing an existing active thread does not fire thread.created.
    yield { kind: "item", value: { kind: "thread.updated", location: "active", thread: { id: "existing-1", createdAt: "2026-12-20T10:00:00Z", updatedAt: "2026-12-20T11:05:00Z" } } };
    // Archiving (thread.removed) and restoring (thread.updated) an existing thread must NOT fire thread.created.
    yield { kind: "item", value: { kind: "thread.removed", location: "active", threadId: "existing-1" } };
    yield { kind: "item", value: { kind: "thread.updated", location: "active", thread: { id: "existing-1", createdAt: "2026-12-20T10:00:00Z", updatedAt: "2026-12-20T11:06:00Z", archivedAt: null } } };
    // Restoring a thread that was already archived before connection (from loadArchivedSnapshot) must NOT fire thread.created.
    yield { kind: "item", value: { kind: "thread.updated", location: "active", thread: { id: "archived-before-connect", createdAt: "2026-12-19T08:00:00Z", updatedAt: "2026-12-20T11:07:00Z", archivedAt: null } } };
    // Restoring an unlisted older thread whose createdAt predates the snapshot baseline must NOT fire thread.created.
    yield { kind: "item", value: { kind: "thread.updated", location: "active", thread: { id: "older-archived", createdAt: "2026-12-20T09:00:00Z", updatedAt: "2026-12-20T11:08:00Z", archivedAt: null } } };
    // A genuinely newly created thread after the baseline DOES fire thread.created once, even if later archived and restored.
    yield { kind: "item", value: { kind: "thread.updated", location: "active", thread: { id: "brand-new", createdAt: "2026-12-20T11:10:00Z", updatedAt: "2026-12-20T11:10:00Z", archivedAt: null } } };
    yield { kind: "item", value: { kind: "thread.updated", location: "active", thread: { id: "brand-new", createdAt: "2026-12-20T11:10:00Z", updatedAt: "2026-12-20T11:11:00Z", archivedAt: null } } };
    yield { kind: "item", value: { kind: "thread.removed", location: "active", threadId: "brand-new" } };
    yield { kind: "item", value: { kind: "thread.updated", location: "active", thread: { id: "brand-new", createdAt: "2026-12-20T11:10:00Z", updatedAt: "2026-12-20T11:12:00Z", archivedAt: null } } };
  }

  const emitted = [];
  for await (const event of threadEvents(stream(), {
    loadArchivedSnapshot: async () => ({
      threads: [{ id: "archived-before-connect", createdAt: "2026-12-19T08:00:00Z", updatedAt: "2026-12-19T09:00:00Z" }],
    }),
  })) {
    emitted.push(event);
  }

  assert.deepEqual(
    emitted.map((e) => (e.ready ? "ready" : `${e.kind}:${e.threadId}`)),
    [
      "ready",
      "thread.updated:existing-1",
      "thread.removed:existing-1",
      "thread.updated:existing-1",
      "thread.updated:archived-before-connect",
      "thread.updated:older-archived",
      "thread.created:brand-new",
      "thread.updated:brand-new",
      "thread.updated:brand-new",
      "thread.removed:brand-new",
      "thread.updated:brand-new",
    ],
  );
});

test("threadEvents handles startup snapshot boundaries consistently across restores and unrelated archives", async () => {
  // Sequence 1: server has no active threads and one archived thread restored between snapshots.
  let archivedCalls = 0;
  const openEmptyThenRestore = () => (async function* () {
    yield { kind: "item", value: { kind: "snapshot", snapshot: { snapshotSequence: 10, threads: [], archivedThreads: [] } } };
    // Restored pre-existing thread absent from active snapshot and post-snapshot archived list.
    yield {
      kind: "item",
      value: {
        kind: "thread.updated",
        location: "active",
        sequence: 11,
        thread: { id: "restored-between-snapshots", createdAt: "2026-12-20T09:00:00Z", updatedAt: "2026-12-20T11:00:00Z", archivedAt: null },
      },
    };
    // Also test a restore on a server with no archived snapshot support at all (still caught by updatedAt > createdAt).
    yield {
      kind: "item",
      value: {
        kind: "thread.updated",
        location: "active",
        sequence: 12,
        thread: { id: "restored-no-archived-rpc", createdAt: "2026-12-20T09:30:00Z", updatedAt: "2026-12-20T11:00:05Z", archivedAt: null },
      },
    };
  })();

  const seq1 = [];
  for await (const event of threadEvents(openEmptyThenRestore, {
    loadArchivedSnapshot: async () => {
      archivedCalls += 1;
      if (archivedCalls === 1) {
        return { snapshotSequence: 10, threads: [{ id: "restored-between-snapshots", createdAt: "2026-12-20T09:00:00Z", updatedAt: "2026-12-20T09:05:00Z" }] };
      }
      return { snapshotSequence: 11, threads: [] };
    },
  })) {
    seq1.push(event.ready ? "ready" : `${event.kind}:${event.threadId}`);
  }
  assert.deepEqual(seq1, [
    "ready",
    "thread.updated:restored-between-snapshots",
    "thread.updated:restored-no-archived-rpc",
  ]);

  // Sequence 2: an unrelated thread archived during startup (advancing updatedAt) must NOT suppress a real creation,
  // while an active thread archived in the narrow gap between archivedBefore (seq 10) and activeSnapshot (seq 11) is suppressed on later restore.
  let seq2ArchivedCalls = 0;
  const openWithArchiveAndNew = () => (async function* () {
    yield {
      kind: "item",
      value: {
        kind: "snapshot",
        snapshot: {
          snapshotSequence: 11,
          threads: [{ id: "active-1", createdAt: "2026-12-20T10:00:00Z", updatedAt: "2026-12-20T10:00:00Z" }],
          archivedThreads: [],
        },
      },
    };
    // Real new thread created at 11:01:00Z (before unrelated archive's updatedAt at 11:05:00Z).
    yield {
      kind: "item",
      value: {
        kind: "thread.updated",
        location: "active",
        sequence: 12,
        thread: { id: "real-new", createdAt: "2026-12-20T11:01:00Z", updatedAt: "2026-12-20T11:01:00Z", archivedAt: null },
      },
    };
    // Thread that was active at seq 10, archived at seq 11 (in archivedAfter), then restored later at seq 13.
    yield {
      kind: "item",
      value: {
        kind: "thread.updated",
        location: "active",
        sequence: 13,
        thread: { id: "archived-in-gap", createdAt: "2026-12-20T10:00:00Z", updatedAt: "2026-12-20T11:06:00Z", archivedAt: null },
      },
    };
  })();

  const seq2 = [];
  for await (const event of threadEvents(openWithArchiveAndNew, {
    loadArchivedSnapshot: async () => {
      seq2ArchivedCalls += 1;
      if (seq2ArchivedCalls === 1) {
        return {
          snapshotSequence: 10,
          threads: [{ id: "unrelated-archived", createdAt: "2026-12-20T09:00:00Z", updatedAt: "2026-12-20T11:05:00Z", archivedAt: "2026-12-20T11:05:00Z" }],
        };
      }
      return {
        snapshotSequence: 11,
        threads: [
          { id: "unrelated-archived", createdAt: "2026-12-20T09:00:00Z", updatedAt: "2026-12-20T11:05:00Z", archivedAt: "2026-12-20T11:05:00Z" },
          { id: "archived-in-gap", createdAt: "2026-12-20T10:00:00Z", updatedAt: "2026-12-20T11:05:30Z", archivedAt: "2026-12-20T11:05:30Z" },
        ],
      };
    },
  })) {
    seq2.push(event.ready ? "ready" : `${event.kind}:${event.threadId}`);
  }
  assert.deepEqual(seq2, [
    "ready",
    "thread.created:real-new",
    "thread.updated:real-new",
    "thread.updated:archived-in-gap",
  ]);
});
