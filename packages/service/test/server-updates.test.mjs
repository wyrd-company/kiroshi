// Which server the Controller updates when, and how an update ends, with Agents that are only told of.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { AGENT_PROTOCOL_VERSION, isAgentValue, isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createServerUpdates } from "../src/extensions/server-updates.mjs";

const OWNER = { userId: "ana", name: "Ana" };
const LONG = { staging: 60_000, waiting_idle: 60_000, restarting: 60_000 };

function world(t, names, { stepMs = LONG, dir = mkdtempSync(join(tmpdir(), "kiroshi-rollout-")) } = {}) {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const servers = names.map((name) => ({ agentId: `agent-${name}`, name, connected: true, reconciled: true, ready: true, protocol: AGENT_PROTOCOL_VERSION, version: "0.8.0", updateSupport: "devcontainer-feature" }));
  const sent = [];
  const events = [];
  const recorded = [];
  const open = () => {
    const updates = createServerUpdates({
      dir, version: "0.8.1", stepMs,
      servers: () => servers,
      send(agentId, message) {
        assert.ok(isAgentValue("ControllerMessage", message, AGENT_PROTOCOL_VERSION), JSON.stringify(message));
        sent.push({ agentId, ...message });
        return servers.find((server) => server.agentId === agentId).connected;
      },
      changed: (event) => events.push(event),
      record: (owner, rollout) => recorded.push({ owner, ...rollout }),
    });
    t.after(() => updates.close());
    return updates;
  };
  const updates = open();
  const server = (name) => servers.find((one) => one.name === name);
  const attempt = (name) => sent.findLast((message) => message.agentId === `agent-${name}` && message.type === "agent_update")?.attemptId;
  const says = (name, phase, more = {}) => updates.onStatus(`agent-${name}`, { attemptId: attempt(name), phase, ...more });
  const restarts = (name) => {
    says(name, "restarting");
    Object.assign(server(name), { connected: false, reconciled: false, ready: false });
    updates.onDisconnected(`agent-${name}`);
  };
  const returns = (name, version = "0.8.1") => {
    Object.assign(server(name), { connected: true, reconciled: true, ready: true, version });
    updates.onReady(`agent-${name}`);
  };
  return {
    updates, open, sent, events, recorded, server, says, attempt, restarts, returns,
    phase: () => updates.rollout().phase,
    /** What each server of the rollout does, by name. */
    phases: () => Object.fromEntries(updates.rollout().agents.map(({ agentId, updateState }) => [agentId.slice(6), updateState.phase])),
    asked: () => sent.filter(({ type }) => type === "agent_update").map(({ agentId }) => agentId.slice(6)),
    updated(name) {
      restarts(name);
      returns(name);
      says(name, "succeeded", { runningVersion: "0.8.1" });
    },
  };
}

test("one ready server goes first, and the others follow four at a time once it works", (t) => {
  const it = world(t, ["f", "e", "d", "c", "b", "a", "offline", "old", "elsewhere", "current"]);
  it.server("a").ready = false;
  Object.assign(it.server("offline"), { connected: false, reconciled: false, ready: false });
  it.server("old").protocol = "1.6";
  it.server("elsewhere").updateSupport = "none";
  it.server("current").version = "0.8.1";
  const { rollout } = it.updates.startAll(OWNER);
  assert.ok(isApiValue("ServerRollout", rollout, "1.7"), JSON.stringify(rollout));
  assert.equal(rollout.canaryAgentId, "agent-b", "the first by name of those that are ready");
  assert.deepEqual(rollout.counts, { total: 6, queued: 5, updating: 1, succeeded: 0, failed: 0, cancelled: 0 });
  assert.deepEqual(it.updates.startAll(OWNER), { refused: "update_in_progress" });
  assert.deepEqual(it.updates.startOne(OWNER, "agent-c"), { refused: "update_in_progress" });

  it.says("b", "waiting_idle");
  it.restarts("b");
  it.returns("b");
  assert.deepEqual(it.asked(), ["b"], "a server that is back has not shown yet that its release stays");
  it.says("b", "succeeded");
  assert.deepEqual(it.asked(), ["b", "a", "c", "d", "e"]);
  it.updated("c");
  assert.deepEqual(it.asked().at(-1), "f");
  for (const name of ["d", "e", "f"]) it.updated(name);
  // It was not ready before, so it does not have to be now.
  it.restarts("a");
  it.returns("a");
  it.server("a").ready = false;
  it.says("a", "succeeded");
  assert.equal(it.phase(), "completed");
  assert.equal(it.updates.rollout().counts.succeeded, 6);
  assert.deepEqual(it.recorded.map(({ owner, phase, targetVersion, agents }) => [owner.name, phase, targetVersion, agents.length]), [["Ana", "completed", "0.8.1", 6]]);
  assert.deepEqual(it.updates.startAll(OWNER), { refused: "no_servers_to_update" });
  for (const event of it.events) assert.ok(isApiValue("ServersEvent", { topic: "servers", ...event }, "1.7"), JSON.stringify(event));
});

test("a server that was ready has to be ready again", (t) => {
  const it = world(t, ["a", "b"]);
  it.updates.startAll(OWNER);
  it.restarts("a");
  it.returns("a");
  it.server("a").ready = false;
  // The report says that the release stays, as after a lost connection.
  it.updates.onReport("agent-a", { attemptId: it.attempt("a"), targetVersion: "0.8.1", result: "succeeded", runningVersion: "0.8.1" });
  assert.deepEqual(it.phases(), { a: "restarting", b: "queued" });
  it.returns("a");
  assert.deepEqual(it.phases(), { a: "succeeded", b: "staging" });
});

for (const [phase, end] of [
  ["rolled_back", (it) => { it.restarts("a"); it.updates.onReport("agent-a", { attemptId: it.attempt("a"), targetVersion: "0.8.1", result: "rolled_back", reason: "It exited with code 3.", runningVersion: "0.8.0" }); }],
  ["failed", (it) => it.says("a", "failed", { reason: "npm did not answer." })],
  ["deferred", (it) => { it.says("a", "waiting_idle"); it.says("a", "deferred", { reason: "busy" }); }],
  ["disconnected", (it) => { it.server("a").connected = false; it.updates.onDisconnected("agent-a"); }],
]) {
  test(`when the first server is ${phase}, no other is touched`, (t) => {
    const it = world(t, ["a", "b", "c"]);
    it.updates.startAll(OWNER);
    end(it);
    assert.equal(it.phase(), "halted");
    assert.deepEqual(it.phases(), { a: phase, b: "cancelled", c: "cancelled" });
    assert.deepEqual(it.asked(), ["a"]);
    assert.equal(it.updates.stateOf("agent-a").phase, phase);
    assert.equal(it.updates.stateOf("agent-b"), undefined, "an untouched server shows no update");
    assert.equal(it.recorded[0].phase, "halted");
    Object.assign(it.server("a"), { connected: true, reconciled: true, ready: true });
    assert.equal(it.updates.startAll(OWNER).rollout.phase, "running", "an owner can try again");
  });
}

test("a later server that fails stops no other one", (t) => {
  const it = world(t, ["a", "b", "c"]);
  it.updates.startAll(OWNER);
  it.updated("a");
  it.says("b", "failed", { reason: "The disk is full." });
  assert.equal(it.phase(), "running");
  it.updated("c");
  assert.equal(it.phase(), "completed_with_failures");
});

test("a step that takes too long ends, and what the server says later still shows without opening the update again", async (t) => {
  const it = world(t, ["a", "b"], { stepMs: { staging: 60, waiting_idle: 60, restarting: 60 } });
  it.updates.startAll(OWNER);
  await sleep(120);
  assert.deepEqual(it.phases(), { a: "timed_out", b: "cancelled" });
  assert.equal(it.sent.at(-1).type, "agent_update_cancel");
  it.says("a", "cancelled");
  assert.equal(it.updates.stateOf("agent-a").phase, "timed_out");

  it.updates.startAll(OWNER);
  const attemptId = it.attempt("a");
  it.restarts("a");
  await sleep(120);
  assert.equal(it.phase(), "halted");
  assert.equal(it.sent.at(-1).type, "agent_update", "a server that restarts is not told to give up");
  it.updates.onReport("agent-a", { attemptId, targetVersion: "0.8.1", result: "succeeded", runningVersion: "0.8.1" });
  assert.equal(it.updates.stateOf("agent-a").phase, "succeeded");
  assert.equal(it.updates.stateOf("agent-a").reason, undefined);
  assert.equal(it.phase(), "halted");
  assert.equal(it.recorded.length, 2);
});

test("stopping spares the servers that wait, lets one that restarts finish, and a second stop waits for nobody", (t) => {
  const it = world(t, ["a", "b", "c", "d", "e", "f", "g"]);
  it.updates.startAll(OWNER);
  it.updated("a");
  it.restarts("b");
  assert.equal(it.updates.cancel().rollout.phase, "cancelling");
  assert.deepEqual(it.phases(), { a: "succeeded", b: "restarting", c: "staging", d: "staging", e: "staging", f: "cancelled", g: "cancelled" });
  assert.deepEqual(it.sent.filter(({ type }) => type === "agent_update_cancel").map(({ agentId }) => agentId), ["agent-c", "agent-d", "agent-e"]);
  it.says("c", "cancelled");
  // The Agent had begun to restart before it heard of the stop.
  it.updated("d");
  it.returns("b");
  it.says("b", "succeeded");
  assert.equal(it.phase(), "cancelling");
  assert.equal(it.updates.cancel().rollout.phase, "cancelled");
  assert.deepEqual(it.phases(), { a: "succeeded", b: "succeeded", c: "cancelled", d: "succeeded", e: "cancelled", f: "cancelled", g: "cancelled" });
  assert.deepEqual(it.updates.cancel(), { refused: "no_update_in_progress" });
});

test("a single server updates alone, and only when it can", (t) => {
  const it = world(t, ["a", "b"]);
  it.server("a").updateSupport = undefined;
  assert.deepEqual(it.updates.startOne(OWNER, "agent-a"), { refused: "no_servers_to_update" });
  it.updates.startOne(OWNER, "agent-b");
  it.updated("b");
  assert.equal(it.phase(), "completed");
  assert.deepEqual(it.asked(), ["b"]);
});

test("a Controller that restarts ends the update it was in, and hears of the server that restarted meanwhile", (t) => {
  const it = world(t, ["a", "b", "c"]);
  it.updates.startAll(OWNER);
  it.updated("a");
  const attemptId = it.attempt("b");
  it.restarts("b");
  it.updates.close();
  assert.deepEqual(it.sent.slice(-1).map(({ agentId, type }) => [agentId, type]), [["agent-c", "agent_update_cancel"]], "a server that waits is told to give up, and one that restarts is not");
  const next = it.open();
  next.recover();
  const rollout = next.rollout();
  assert.ok(isApiValue("ServerRollout", rollout, "1.7"), JSON.stringify(rollout));
  assert.deepEqual([rollout.phase, rollout.reason], ["interrupted", "controller_restart"]);
  assert.deepEqual(rollout.agents.map(({ updateState }) => updateState.phase), ["succeeded", "timed_out", "disconnected"]);
  assert.equal(it.recorded.at(-1).phase, "interrupted");
  next.onReport("agent-b", { attemptId, targetVersion: "0.8.1", result: "rolled_back", reason: "It exited.", runningVersion: "0.8.0" });
  assert.equal(next.stateOf("agent-b").phase, "rolled_back");
  assert.equal(next.startAll(OWNER).rollout.phase, "running");
});
