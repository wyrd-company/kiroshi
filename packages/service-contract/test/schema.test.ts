// Checks the JSON Schemas that define the contract's values: that both are valid JSON Schema
// 2020-12 documents, that the generated types match them, and that the patterns accept and
// reject what they must.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";

import { AGENT_PROTOCOL_VERSION, API_VERSION, formatOperationName, isAgentValue, isApiValue, parseOperationName } from "../src/index.ts";
import { GENERATED_FILE, generate, readSchemas } from "../tools/generate-contract.ts";

const { api, agent, layered } = readSchemas();
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(layered);
ajv.addSchema(api);
ajv.addSchema(agent);

const valid = (definition: string, value: unknown): void => {
  const validate = ajv.getSchema(`${api.$id}#/$defs/${definition}`);
  assert.ok(validate?.(value), `${definition} must accept ${JSON.stringify(value)}: ${JSON.stringify(validate?.errors)}`);
};
const rejects = (definition: string, value: unknown): void => {
  const validate = ajv.getSchema(`${api.$id}#/$defs/${definition}`);
  assert.ok(validate && !validate(value), `${definition} must reject ${JSON.stringify(value)}`);
};

describe("the schemas", () => {
  it("compile as strict JSON Schema 2020-12 and the generated types match them", () => {
    assert.ok(ajv.getSchema(api.$id!) && ajv.getSchema(agent.$id!));
    assert.equal(readFileSync(GENERATED_FILE, "utf8"), generate(api, agent, layered));
  });

  it("name the versions this package speaks, which the user documentation copies", () => {
    assert.deepEqual([api.title, agent.title], [`Kiroshi service API ${API_VERSION}`, `Kiroshi Agent protocol ${AGENT_PROTOCOL_VERSION}`]);
  });

  it("accept exactly one root definition for each API value", () => {
    const root = ajv.getSchema(api.$id!)!;
    const values = [
      { callId: "call-1", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: {} },
      { error: { code: "denied", message: "No.", reason: "grant_missing" } },
      { type: "hello", apiVersion: "1.0", session: "s" },
      { callId: "call-1", outcome: "cancelled" },
      { outcome: "applied", revision: 3 },
    ];
    for (const value of values) assert.ok(root(value), JSON.stringify(root.errors));
  });

  it("tell a plugin's error codes from Kiroshi's and keep names in their forms", () => {
    valid("ApiError", { code: "example.notes/quota_exceeded", message: "Quota exceeded." });
    rejects("ApiError", { code: "quota_exceeded", message: "An unqualified code is not a plugin's." });
    rejects("ApiError", { code: "unavailable", message: "No reason.", target: { kind: "controller" } });
    rejects("ApiError", { code: "unavailable", message: "Unknown reason.", reason: "busy", target: { kind: "controller" } });
    rejects("QualifiedOperationName", "example.notes/summarize");
    rejects("QualifiedOperationName", "Example.notes/v1/summarize");
    rejects("BindingId", "team:everyone");
    valid("BindingId", "server-tools:tag:build");
    rejects("CallRequest", { callId: "c", operation: "example.notes/v1/summarize", target: { kind: "server" }, input: {} });
    rejects("CallRequest", { callId: "c", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: {}, credentials: "x" });
  });

  it("accepts ordinary and encoded delegated thread IDs across the API and Agent protocol", () => {
    const ordinary = "mcp:ccaf6865-ec91-4a1a-9b87-5e74071d4e97";
    const delegated = `thread:delegated-task:${encodeURIComponent(`command:mcp:${"a".repeat(36)}:delegate-task:${"b".repeat(36)}`)}`;
    assert.ok(delegated.length > 128);

    const environmentId = "env-a";
    const target = { kind: "server", environmentId };
    const call = { callId: "call-1", operation: "wyrd.git-identity/v1/get-thread-identity", target, input: {} };
    const dispatch = {
      type: "dispatch", invocationId: "i1", agentId: "agent-a", environmentId, revision: 8,
      plugin: { pluginId: "wyrd.git-identity", version: "0.3.0" }, operation: call.operation,
      input: {}, caller: { kind: "user", userId: "ana" }, deadlineAt: "2026-12-16T12:00:00Z",
    };
    const perform = { type: "thread_perform", requestId: "request-1", pairingId: "pairing-1", operation: "thread.read" };
    const subscription = { type: "subscribe", topic: "thread", subscriptionId: "s1", environmentId };
    const event = { topic: "thread", environmentId, kind: "thread.created", data: {} };

    const checkThread = (threadId: string, expected: boolean) => {
      const thread = { environmentId, threadId };
      for (const [definition, value] of [
        ["ThreadRef", thread],
        ["CallRequest", { ...call, thread }],
        ["ClientMessage", { ...subscription, threadId }],
        ["ThreadEvent", { ...event, threadId }],
      ] as const) {
        (expected ? valid : rejects)(definition, value);
        assert.equal(isApiValue(definition, value, "1.5"), expected, definition);
        assert.equal(isApiValue(definition, value, "1.4"), threadId === ordinary, definition);
      }
      const controllerMessage = ajv.getSchema(`${agent.$id}#/$defs/ControllerMessage`)!;
      for (const message of [{ ...dispatch, thread }, { ...perform, threadId }]) {
        assert.equal(controllerMessage(message), expected, JSON.stringify(controllerMessage.errors));
        assert.equal(isAgentValue("ControllerMessage", message, "1.5"), expected, message.type);
        assert.equal(isAgentValue("ControllerMessage", message, "1.4"), threadId === ordinary, message.type);
      }
    };

    checkThread(ordinary, true);
    checkThread(delegated, true);
    for (const invalid of [
      "", "a".repeat(129), "thread%3Aone", "thread:other-task:command%3Amcp",
      "xthread:delegated-task:a%3Ab", "thread:delegated-task:a%3A/b", "thread:delegated-task:bad%ZZ", `${delegated}\n`,
    ]) {
      checkThread(invalid, false);
    }
    for (const request of [
      { ...call, callId: delegated },
      { ...call, thread: { environmentId: delegated, threadId: ordinary } },
    ]) {
      rejects("CallRequest", request);
      assert.equal(isApiValue("CallRequest", request, "1.5"), false);
    }
  });

  it("preserves opaque T3 Code IDs in requests, dispatches and events from 1.6 only", () => {
    // v0.1.18 apps/server/src/mcp/threadAccess.ts and toolkits/thread/handlers.ts.
    const command = "mcp:ccaf6865-ec91-4a1a-9b87-5e74071d4e97";
    const delegated = `thread:delegated-task:${encodeURIComponent(`command:${command}:delegate-task:bookmarks`)}`;
    const future = " 途中/🧵?group=a,b#one%2F%ZZ ";
    const check = (environmentId: string, threadId: string, expected: boolean) => {
      const thread = { environmentId, threadId };
      const event = { topic: "thread", ...thread, kind: "thread.created", data: {} };
      const call = { callId: "call-1", operation: "wyrd.git-identity/v1/get-thread-identity", target: { kind: "server", environmentId }, thread, input: {} };
      const perform = { type: "thread_perform", requestId: "r", pairingId: "p", operation: "thread.read", threadId };
      const upstream = { type: "event", pairingId: "p", event };
      const downstream = { type: "event", subscriptionId: "s", seq: 1, event };
      const tool = { type: "tool_call", requestId: "r", thread, plugin: { pluginId: "wyrd.bookmarks", version: "1.0.0" }, tool: "add", input: {} };
      const dispatch = {
        type: "dispatch", invocationId: "i", agentId: "agent-a", environmentId, revision: 1, thread,
        plugin: tool.plugin, tool: tool.tool, input: {}, caller: { owner: "thread", origin: "agent" }, deadlineAt: "2026-12-16T12:00:00Z",
      };
      (expected ? valid : rejects)("T3CodeThreadRef", thread);
      for (const [name, value] of [["ToolCall", tool], ["ToolDispatch", dispatch]] as const) {
        assert.equal(ajv.getSchema(`${agent.$id}#/$defs/${name}`)!(value), expected, name);
        assert.equal(isAgentValue(name, value, "1.6"), expected, name);
      }
      assert.equal(isApiValue("CallRequest", call, "1.6"), expected);
      assert.equal(isApiValue("ServerMessage", downstream, "1.6"), expected);
      assert.equal(isAgentValue("AgentMessage", upstream, "1.6"), expected);
      if (environmentId === "env") assert.equal(isAgentValue("ControllerMessage", perform, "1.6"), expected);
      assert.equal(isApiValue("CallRequest", { ...call, callId: future }, "1.6"), false);
      assert.equal(isAgentValue("ToolCall", { ...tool, requestId: future }, "1.6"), false);
      if (environmentId === future || threadId === future) {
        for (const version of ["1.4", "1.5"]) {
          assert.equal(isApiValue("CallRequest", call, version), false);
          assert.equal(isApiValue("ServerMessage", downstream, version), false);
          assert.equal(isAgentValue("AgentMessage", upstream, version), false);
          if (threadId === future) assert.equal(isAgentValue("ControllerMessage", perform, version), false);
        }
      }
    };
    const record = { recordId: "rec-1", instanceId: "job-1", dueAt: "2026-12-16T12:00:00Z", targetKey: "a".repeat(129), revision: 8, state: "pending" };
    assert.equal(isApiValue("JobRecord", record, "1.5"), false);
    assert.equal(isApiValue("JobRecord", record, "1.6"), true);
    for (const id of [command, `${command}:fork`, delegated, future, "🧵".repeat(4096)]) {
      check("env", id, true);
      check(id, "thread", true);
    }
    for (const id of ["", "a\0b", "a\nb", "a\u007f", "a\u0085", "a\u009f", "🧵".repeat(4097)]) {
      check("env", id, false);
      check(id, "thread", false);
    }
  });

  it("uses opaque IDs only for T3 Code sessions from 1.6", () => {
    const environmentId = "env";
    const pairingId = "pair";
    const opaque = " session/🗝?%2f " + "x".repeat(128);
    for (const version of ["1.4", "1.5", "1.6"]) {
      for (const sessionId of ["old-session", opaque, "", "a\nb", "x".repeat(4097)]) {
        const expected = sessionId === "old-session" || (version === "1.6" && sessionId === opaque);
        const mark = { environmentId, sessionId };
        const recorded = { ...mark, userId: "ana", state: "deleted" };
        const paired = { type: "paired", pairingId, ...mark };
        const rejected = { type: "session_rejected", pairingId, sessionId, cause: "session_expired" };
        const ack = { pairingId, sessionId, steps: ["stop_requests", "stop_renewal", "close_transports", "delete_credentials"] };
        assert.equal(isApiValue("SessionMark", mark, version), expected);
        assert.equal(isApiValue("RecordedSession", recorded, version), expected);
        assert.equal(isApiValue("SessionList", { sessions: [recorded] }, version), expected);
        assert.equal(isAgentValue("AgentMessage", paired, version), expected);
        assert.equal(isAgentValue("AgentMessage", rejected, version), expected);
        assert.equal(isAgentValue("DeletionAck", ack, version), expected);
        assert.equal(isAgentValue("Paired", { ...paired, pairingId: opaque }, version), false);
      }
    }
  });

  it("never take a member named like an inherited property for a defined one", () => {
    const request = { callId: "c", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: {} };
    valid("CallRequest", request);
    assert.equal(isApiValue("CallRequest", request), true);
    for (const name of ["toString", "constructor", "hasOwnProperty", "valueOf", "__proto__"]) {
      const extended = JSON.parse(`{${JSON.stringify(name)}:"metadata",${JSON.stringify(request).slice(1)}`) as unknown;
      rejects("CallRequest", extended);
      assert.equal(isApiValue("CallRequest", extended), false, name);
      assert.equal(isApiValue("ServerWelcome", JSON.parse(`{${JSON.stringify(name)}:"metadata","type":"welcome","apiVersion":"1.0"}`)), false, name);
    }
    assert.throws(() => isApiValue("toString", {}), /unresolvable/, "a definition name is looked up among the schema's own definitions only");
  });

  it("hold the progress invariant of journal reports and the Agent's required members", () => {
    valid("JournalReport", { entryId: "e1", invocationId: "i1", outcome: "not_loaded", progress: "not_started" });
    valid("JournalReport", { entryId: "e1", invocationId: "i1", outcome: "ended_before_restart", progress: "unknown" });
    rejects("JournalReport", { entryId: "e1", invocationId: "i1", outcome: "ended_before_restart", progress: "not_started" });
    rejects("JournalReport", { entryId: "e1", invocationId: "i1", outcome: "terminated_at_restart", progress: "not_started" });
    rejects("JournalReport", { entryId: "e1", invocationId: "i1", outcome: "not_loaded", progress: "unknown" });
    const agentMessage = ajv.getSchema(`${agent.$id}#/$defs/AgentMessage`)!;
    const controllerMessage = ajv.getSchema(`${agent.$id}#/$defs/ControllerMessage`)!;
    assert.equal(agentMessage({ type: "heartbeat", seq: 1 }), false, "an Agent heartbeat carries its server observation");
    assert.equal(agentMessage({ type: "heartbeat", seq: 1, server: { state: "unavailable" } }), true);
    assert.equal(controllerMessage({ type: "heartbeat", seq: 1 }), true);
    const dispatch = { type: "dispatch", invocationId: "i1", agentId: "agent-a", environmentId: "env-a", revision: 8, plugin: { pluginId: "example.probe", version: "1.0.0" }, operation: "example.probe/v1/inspect", input: {}, caller: { kind: "user", userId: "ana" }, deadlineAt: "2026-12-16T12:00:00Z" };
    assert.equal(controllerMessage(dispatch), true);
    const byThread = { ...dispatch, caller: { owner: "thread", origin: "agent" }, thread: { environmentId: "env-a", threadId: "thread-1" } };
    assert.equal(controllerMessage(byThread), true);
    for (const [version, person, thread] of [["1.5", true, false], ["1.6", false, true]] as const) {
      assert.equal(isAgentValue("ControllerMessage", dispatch, version), person, `${version} with a person as the caller`);
      assert.equal(isAgentValue("ControllerMessage", byThread, version), thread, `${version} with a thread as the owner`);
    }
    const { agentId: _agentId, ...unaddressed } = dispatch;
    assert.equal(controllerMessage(unaddressed), false, "a dispatch names the Agent it addresses");
  });

  it("accepts exports and their settings on the wire only from 1.6", () => {
    const plugin = { pluginId: "example.notes", version: "1.0.0" };
    const thread = { environmentId: "dev", threadId: "one" };
    const earlier = { ...plugin, runtime: "javascript", reachConfirmed: true, packages: [{ name: "notes", version: "1.0.0", integrity: `sha512-${"N".repeat(86)}==` }] };
    const call = { thread, plugin, tool: "add", input: {} };
    for (const [definition, message] of [
      ["AgentMessage", { type: "tool_call", requestId: "r", ...call }],
      ["ControllerMessage", { type: "tool_result", requestId: "r", outcome: { result: "ok" } }],
      ["ControllerMessage", { type: "dispatch", invocationId: "i", agentId: "agent", environmentId: "dev", revision: 1, caller: { owner: "thread", origin: "agent" }, deadlineAt: "2026-12-16T12:00:00Z", ...call }],
      ["AssignedPlugin", { ...earlier, toolSettings: {} }],
      ["ServerObservation", { state: "confirmed", environmentId: "dev", ownSession: false }],
      ["AgentMessage", { type: "tool_cancel", requestId: "r" }],
      ["AgentMessage", { type: "event", event: { topic: "thread", ...thread, kind: "thread.created", data: {} } }],
    ] as const) {
      assert.equal(isAgentValue(definition, message, "1.6"), true, definition);
      assert.equal(isAgentValue(definition, message, "1.5"), false, definition);
    }
    assert.equal(isAgentValue("AssignedPlugin", earlier, "1.5"), true);
    assert.equal(isAgentValue("AssignedPlugin", earlier, "1.6"), false);
  });

  it("defines updates of servers and checks for plugin updates only from 1.7", () => {
    const attemptId = "6f0c2c0e-6b7e-4b0e-9c50-0a8f2f0d7e11";
    const updatedAt = "2027-01-02T09:00:00Z";
    const updateState = { phase: "staging", targetVersion: "0.8.1", attemptId, updatedAt };
    const counts = { total: 1, queued: 0, updating: 1, succeeded: 0, failed: 0, cancelled: 0 };
    const rollout = { rolloutId: "rollout-1", phase: "running", targetVersion: "0.8.1", canaryAgentId: "agent-a", counts, agents: [{ agentId: "agent-a", updateState }] };
    const earlierAgent = { agentId: "agent-a", name: "Devbox", state: "approved", server: { environmentId: "env-a", label: "Devbox", platform: "linux" }, fingerprint: "SHA256:x", tags: [], connected: true, ready: true };
    const earlierList = { revision: 1, agents: [earlierAgent] };
    const source = { source: "github:acme", state: "rate_limited", retryAt: updatedAt, message: "GitHub wants no more requests for now." };
    const runtime = { platform: "linux", arch: "x64", node: "26.15.1", kiroshi: "0.8.0", hostApi: "1.1.0", backendContracts: ["1.6"] };
    const earlierReport = { type: "report", runtime, reach: ["agent"], server: { state: "unconfirmed" }, installed: [], journal: [], terminated: [], deletions: [] };
    const outcome = { attemptId, targetVersion: "0.8.1", result: "rolled_back", reason: "The new release did not start.", runningVersion: "0.8.0" };
    const added: readonly (readonly ["api" | "agent", string, unknown])[] = [
      ["api", "ClientMessage", { type: "subscribe", subscriptionId: "s", topic: "servers" }],
      ["api", "ServerMessage", { type: "event", subscriptionId: "s", seq: 1, event: { topic: "servers", change: "rollout_updated", rolloutId: "rollout-1" } }],
      ["api", "AgentList", { ...earlierList, controllerVersion: "0.8.1" }],
      ["api", "AgentList", { ...earlierList, rollout }],
      ["api", "AgentList", { revision: 1, agents: [{ ...earlierAgent, updateSupport: "devcontainer-feature" }] }],
      ["api", "AgentList", { revision: 1, agents: [{ ...earlierAgent, updateState }] }],
      ["api", "ServerRollout", rollout],
      ["api", "ServerRollout", { ...rollout, phase: "interrupted", reason: "controller_restart" }],
      ["api", "ServerRolloutCancel", {}],
      ["api", "ServerRolloutCancel", { force: true }],
      ["api", "PluginUpdateStatus", { lastCheckedAt: null, updateSources: [] }],
      ["api", "PluginUpdateCheckResult", { checkedAt: updatedAt, updatesFound: 2, sources: [{ source: "npm", state: "checked" }, source] }],
      ["agent", "AgentMessage", { ...earlierReport, updateSupport: "none" }],
      ["agent", "AgentMessage", { ...earlierReport, lastUpdateOutcome: outcome }],
      ["agent", "AgentMessage", { type: "agent_update_status", attemptId, phase: "deferred", reason: "busy" }],
      ["agent", "ControllerMessage", { type: "agent_update", attemptId, targetVersion: "0.8.1", deadlineAt: updatedAt }],
      ["agent", "ControllerMessage", { type: "agent_update_cancel", attemptId }],
    ];
    const accepts = { api: isApiValue, agent: isAgentValue };
    const schemas = { api, agent };
    for (const [document, definition, value] of added) {
      assert.ok(ajv.getSchema(`${schemas[document].$id}#/$defs/${definition}`)!(value), `${definition}: ${JSON.stringify(value)}`);
      for (const version of ["1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6", "1.7"]) assert.equal(accepts[document](definition, value, version), version === "1.7", `${definition} in ${version}: ${JSON.stringify(value)}`);
    }
    for (const version of ["1.0", "1.6", "1.7"]) {
      assert.equal(isApiValue("AgentList", earlierList, version), true, `a list without the members of 1.7 in ${version}`);
      assert.equal(isAgentValue("AgentMessage", earlierReport, version), true, `a report without the members of 1.7 in ${version}`);
    }
  });

  it("refuses the refusal reasons of 1.7 in every earlier version", () => {
    const refused = (reason: string) => ({ code: "refused", message: "Refused.", reason, names: [] });
    for (const version of ["1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6", "1.7"]) {
      for (const reason of ["update_in_progress", "no_servers_to_update", "no_update_in_progress"]) {
        for (const [definition, value] of [["RefusedError", refused(reason)], ["ErrorResponse", { error: refused(reason) }]] as const) assert.equal(isApiValue(definition, value, version), version === "1.7", `${reason} as ${definition} in ${version}`);
      }
      assert.equal(isApiValue("ErrorResponse", { error: refused("policy_in_use") }, version), true, `policy_in_use in ${version}`);
    }
  });

  it("takes only a plain version and an attempt ID that no command reads as an option", () => {
    const update = { type: "agent_update", attemptId: "attempt-1", targetVersion: "0.8.1", deadlineAt: "2027-01-02T09:00:00Z" };
    assert.equal(isAgentValue("ControllerMessage", update), true);
    for (const attemptId of ["", "--stage-only", "a b", "a;b", "$(id)", "../a", "a".repeat(65)]) assert.equal(isAgentValue("ControllerMessage", { ...update, attemptId }), false, attemptId);
    for (const targetVersion of ["latest", "^0.8.0", "0.8", "v0.8.1", "0.8.1 --force", "https://example.com/kiroshi.tgz"]) assert.equal(isAgentValue("ControllerMessage", { ...update, targetVersion }), false, targetVersion);
  });

  it("keeps display labels on user-facing target views and rejects them in canonical confirmations", () => {
    const canonicalAgent = { kind: "agent", agentId: "agent-a", environmentId: "env-a" };
    const labeledAgent = { kind: "agent", agentId: "agent-a", environmentId: "env-a", label: "Devbox" };
    valid("Availability", { revision: 1, plugins: [{ pluginId: "example.probe", targets: [labeledAgent] }] });
    valid("AssignmentView", { revision: 1, targets: [{ target: labeledAgent, plugins: [] }] });
    valid("ReachConfirm", { kind: "reach.confirm", target: canonicalAgent, stores: ["agent"] });
    rejects("ReachConfirm", { kind: "reach.confirm", target: labeledAgent, stores: ["agent"] });
    assert.equal(isApiValue("ReachConfirm", { kind: "reach.confirm", target: labeledAgent, stores: ["agent"] }), false);
    const baseExposure = {
      pluginId: "example.probe",
      version: "1.0.0",
      target: canonicalAgent,
      runtime: "javascript",
      reach: { kind: "account", stores: ["agent"] },
    };
    valid("ExposureItem", baseExposure);
    rejects("ExposureItem", { ...baseExposure, target: labeledAgent });
    assert.equal(isApiValue("ExposureItem", { ...baseExposure, target: labeledAgent }), false);
  });
});

describe("qualified operation names", () => {
  it("round-trip and reject other forms", () => {
    assert.deepEqual(parseOperationName("example.notes/v1/summarize"), { pluginId: "example.notes", major: 1, operation: "summarize" });
    assert.equal(formatOperationName({ pluginId: "acme-tools.issues", major: 12, operation: "link-task" }), "acme-tools.issues/v12/link-task");
    assert.equal(parseOperationName("example.notes/v01/summarize"), undefined);
    assert.equal(parseOperationName("example.notes/v1/Summarize"), undefined);
    assert.throws(() => formatOperationName({ pluginId: "Example", major: 1, operation: "x" }));
  });
});
