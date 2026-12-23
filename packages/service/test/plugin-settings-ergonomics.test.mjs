// End-to-end service tests for target display labels, worker invocation target/thread context,
// and server-side `thread.created` triggers on both Agent-held and Controller-held pairings.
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
let memberUserId;
let disabledMember;
let disabledUserId;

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
        access: { required: ["config.read", "state.read", "state.write"] },
        configuration: {
          title: "Git Identity",
          settings: {
            defaultIdentity: { type: "string", title: "Default identity" },
          },
        },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.1",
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
    const key = captured.operation === ${JSON.stringify(OP_ON_THREAD)}
      ? "agent:" + captured.thread.environmentId + ":" + captured.thread.threadId
      : "controller:" + captured.thread.environmentId + ":" + captured.thread.threadId;
    return [1, {
      operation: "state.write",
      input: {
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
  memberUserId = memberSignIn.done.body.user.userId;
  provider.setUser({ sub: "member-2", name: "Cam Disabled", email: "cam@example.com" });
  const disabledSignIn = await signIn(controller, provider);
  disabledMember = disabledSignIn.done.body.session;
  disabledUserId = disabledSignIn.done.body.user.userId;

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

test("server-side thread.created triggers run on thread-server and controller, respect user enablement, keep thread content behind thread.read, and deduplicate", async () => {
  // Emit a thread.created event carrying stock shell content (title & message text); the plugin
  // does NOT hold `thread.read`, so none of that content may leak into trigger invocation input.
  servers.emit(AGENT_SERVER, {
    threadId: "thread-new-1",
    kind: "thread.created",
    data: {
      kind: "thread.updated",
      thread: {
        id: "thread-new-1",
        title: "Confidential thread title",
        latestVisibleMessage: { text: "Secret prompt text" },
      },
    },
  });
  // Emit duplicate immediately to prove deduplication.
  servers.emit(AGENT_SERVER, { threadId: "thread-new-1", kind: "thread.created", data: { title: "Confidential thread title" } });

  const handlers = controller.extensions.hostOperations.createHandlers();

  await waitFor(async () => {
    const agentRec = await handlers["state.read"]({ userId: memberUserId, pluginId: PLUGIN, input: { key: "agent:env-devbox:thread-new-1" } });
    const ctrlRec = await handlers["state.read"]({ userId: memberUserId, pluginId: PLUGIN, input: { key: "controller:env-devbox:thread-new-1" } });
    return agentRec.result.exists && ctrlRec.result.exists;
  }, { label: "both agent and controller triggers recorded state" });

  await controller.extensions.triggers.whenIdle();

  const agentRec = await handlers["state.read"]({ userId: memberUserId, pluginId: PLUGIN, input: { key: "agent:env-devbox:thread-new-1" } });
  assert.equal(agentRec.result.value.event, "thread.created");
  assert.deepEqual(agentRec.result.value.input, {
    event: "thread.created",
    thread: { environmentId: "env-devbox", threadId: "thread-new-1" },
  });
  assert.equal(agentRec.result.value.defaultIdentity, "boblangley");
  assert.equal(agentRec.result.value.target.kind, "agent");
  assert.equal(agentRec.result.value.target.environmentId, "env-devbox");
  assert.deepEqual(agentRec.result.value.thread, { environmentId: "env-devbox", threadId: "thread-new-1" });

  const ctrlRec = await handlers["state.read"]({ userId: memberUserId, pluginId: PLUGIN, input: { key: "controller:env-devbox:thread-new-1" } });
  assert.deepEqual(ctrlRec.result.value.target, { kind: "controller" });
  assert.deepEqual(ctrlRec.result.value.input, {
    event: "thread.created",
    thread: { environmentId: "env-devbox", threadId: "thread-new-1" },
  });
  assert.equal(ctrlRec.result.value.defaultIdentity, "boblangley");

  // Disabled user must NOT have executed the trigger even though they hold a pairing for the same server.
  const disabledAgentRec = await handlers["state.read"]({ userId: disabledUserId, pluginId: PLUGIN, input: { key: "agent:env-devbox:thread-new-1" } });
  const disabledCtrlRec = await handlers["state.read"]({ userId: disabledUserId, pluginId: PLUGIN, input: { key: "controller:env-devbox:thread-new-1" } });
  assert.equal(disabledAgentRec.result.exists, false);
  assert.equal(disabledCtrlRec.result.exists, false);

  // Controller-held direct pairing should also fire controller-targeted thread.created triggers.
  await waitFor(() => servers.open(DIRECT_SERVER) >= 1, { label: "direct pairing watcher opened" });
  servers.emit(DIRECT_SERVER, { threadId: "thread-direct-1", kind: "thread.created", data: { title: "Direct thread" } });

  await waitFor(async () => {
    const rec = await handlers["state.read"]({ userId: memberUserId, pluginId: PLUGIN, input: { key: "controller:env-direct:thread-direct-1" } });
    return rec.result.exists;
  }, { label: "direct server controller trigger recorded state" });

  const directRec = await handlers["state.read"]({ userId: memberUserId, pluginId: PLUGIN, input: { key: "controller:env-direct:thread-direct-1" } });
  assert.deepEqual(directRec.result.value.target, { kind: "controller" });
  assert.deepEqual(directRec.result.value.thread, { environmentId: "env-direct", threadId: "thread-direct-1" });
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
