// Conformance for the Agent protocol and the ordered lifecycles: transcripts, a holder's
// sessions, worker journals, job records, event delivery and connection routing.
import assert from "node:assert/strict";

import { AGENT_PROTOCOL_VERSION, checkTranscript, completeDeletion, emptyRouter } from "../src/index.ts";
import type {
  AgentMessage,
  AvailabilitySubscription,
  EventMessage,
  CallerModel,
  ConnectionChange,
  ControllerModel,
  DeletionAck,
  Delivery,
  HeldSession,
  JobRecord,
  JournalEntry,
  JournalReport,
  NamedTarget,
  PairingHolder,
  PairingModel,
  RecordEvent,
  Recovery,
  RouteDecision,
  Router,
  ServerFailure,
  ServerFailureEffect,
  ServerObservation,
  SessionEvent,
  SessionState,
  SourceLoss,
  SubscribeAvailability,
  SubscribeConfiguration,
  SubscribePlugins,
  SubscribeServers,
  PluginsEvent,
  PluginsSubscription,
  SubscribeThread,
  SubscriptionDecision,
  SubscriptionEnded,
  ThreadEvent,
  ThreadSubscription,
  WorkerOwner,
} from "../src/index.ts";
import {
  delivery,
  endingCases,
  endPairingOrder,
  failureCases,
  journalCases,
  observationCases,
  pendingRecord,
  recordCases,
  recoveryCases,
  redelivery,
  routing,
  secondCrash,
  sessionCases,
  startWorkerOrder,
  subscriptionCases,
  subscriptions,
} from "./lifecycle.ts";
import { transcripts } from "./transcripts.ts";
import { availabilityEventCase } from "./scope.ts";
import { pluginsEventCases, pluginsSubscriptions } from "./team.ts";
import { errorShape } from "./run-decisions.ts";
import type { Register } from "./run-decisions.ts";
import { pairings } from "./world.ts";

/** The protocol and lifecycle rules an implementation provides. */
export interface LifecycleRules {
  decideSubscription(state: ControllerModel, caller: CallerModel, request: SubscribeThread | SubscribeAvailability | SubscribeConfiguration | SubscribePlugins | SubscribeServers, options?: { readonly apiVersion: string }): SubscriptionDecision;
  classifyServerFailure(failure: ServerFailure): ServerFailureEffect;
  observeServer(approved: string, sessions: readonly HeldSession[]): ServerObservation;
  recordSession(current: SessionState | undefined, event: SessionEvent): SessionState;
  endPairing(holder: PairingHolder, pairingId: string, sessionId: string): Promise<DeletionAck>;
  startWorker(owner: WorkerOwner, entryId: string, invocationId: string): Promise<JournalEntry>;
  recoverJournal(entries: readonly JournalEntry[], isRunning: (pid: number, startTime: string) => boolean): Recovery;
  acknowledgeReports(entries: readonly JournalEntry[], acknowledged: readonly string[]): readonly JournalEntry[];
  recordReports(recorded: readonly JournalReport[], delivered: readonly JournalReport[]): { readonly recorded: readonly JournalReport[]; readonly acknowledged: readonly string[] };
  transitionRecord(record: JobRecord, event: RecordEvent): JobRecord;
  recoverRecord(record: JobRecord, target: NamedTarget): JobRecord;
  deliverThreadEvent(subscriptions: readonly ThreadSubscription[], pairing: PairingModel, event: ThreadEvent): Delivery;
  endSubscriptions(subscriptions: readonly ThreadSubscription[], pairings: readonly PairingModel[], loss: SourceLoss): { readonly ended: readonly SubscriptionEnded[]; readonly subscriptions: readonly ThreadSubscription[] };
  openAvailability(state: ControllerModel, subscriptionId: string, enabled: readonly string[], pairings: readonly PairingModel[]): AvailabilitySubscription;
  deliverAvailability(state: ControllerModel, subscriptions: readonly AvailabilitySubscription[]): { readonly messages: readonly EventMessage[]; readonly subscriptions: readonly AvailabilitySubscription[] };
  deliverPluginsEvent(subscriptions: readonly PluginsSubscription[], event: PluginsEvent): { readonly messages: readonly EventMessage[]; readonly subscriptions: readonly PluginsSubscription[] };
  connectAgent(router: Router, agentId: string, connectionId: string): ConnectionChange;
  disconnectAgent(router: Router, connectionId: string): ConnectionChange;
  dispatchTo(router: Router, agentId: string, invocationId: string): { readonly router: Router; readonly connectionId: string } | { readonly refused: "agent_disconnected" };
  routeFromAgent(router: Router, agentId: string, connectionId: string, message: AgentMessage, pairings: readonly PairingModel[]): RouteDecision;
  stopInvocation(router: Router, invocationId: string): Router;
}

/** Runs the transcript and lifecycle fixtures against an implementation. Transcripts run through the contract's checker, and an implementation replays them. */
export function runLifecycle(implementation: LifecycleRules, register: Register): void {
  for (const entry of transcripts) {
    register(`transcript: ${entry.name}`, () => {
      const violations = checkTranscript(entry.frames, { controllerVersions: entry.controllerVersions ?? [AGENT_PROTOCOL_VERSION], ...(entry.complete && { complete: true }) });
      assert.deepEqual(violations.map((violation) => violation.rule), entry.violates, JSON.stringify(violations));
    });
  }

  for (const entry of failureCases) register(`server failure: ${entry.name}`, () => assert.deepEqual(implementation.classifyServerFailure(entry.failure), entry.expect));
  for (const entry of observationCases) register(`server observation: ${entry.name}`, () => assert.deepEqual(implementation.observeServer("env-a", entry.sessions), entry.expect));
  for (const entry of sessionCases) {
    register(`session: ${entry.name}`, () => {
      let state: SessionState | undefined;
      const seen = entry.events.map((event) => (state = implementation.recordSession(state, event)));
      assert.deepEqual(seen, entry.expect);
    });
  }
  register("session: a holder closes its transports before it deletes credentials, and acknowledges last", async () => {
    const steps: string[] = [];
    const step = (name: string) => async () => {
      steps.push(name);
    };
    const ack = await implementation.endPairing({ stopRequests: step("stopRequests"), stopRenewal: step("stopRenewal"), closeTransports: step("closeTransports"), deleteCredentials: step("deleteCredentials") }, "pair-1", "session-1");
    steps.push("acknowledge");
    assert.deepEqual(steps, endPairingOrder);
    assert.equal(completeDeletion(ack), true);
  });
  register("session: a holder whose transports fail to close sends no acknowledgement and keeps its credentials", async () => {
    const steps: string[] = [];
    const holder: PairingHolder = {
      stopRequests: async () => void steps.push("stopRequests"),
      stopRenewal: async () => void steps.push("stopRenewal"),
      closeTransports: async () => {
        throw new Error("the RPC connection did not close");
      },
      deleteCredentials: async () => void steps.push("deleteCredentials"),
    };
    await assert.rejects(implementation.endPairing(holder, "pair-1", "session-1"));
    assert.deepEqual(steps, ["stopRequests", "stopRenewal"]);
  });

  register("journal: a worker starts in the only allowed order, with no module before the running commit", async () => {
    const steps: string[] = [];
    const committed: JournalEntry[] = [];
    const entry = await implementation.startWorker(
      {
        createLifeline: async () => void steps.push("createLifeline"),
        spawnBootstrap: async () => void steps.push("spawnBootstrap"),
        awaitArmed: async () => {
          steps.push("awaitArmed");
          return { pid: 4242, startTime: "t0" };
        },
        commit: async (next) => {
          steps.push(`commit:${next.state}`);
          committed.push(next);
        },
        sendModule: async () => void steps.push("sendModule"),
      },
      "entry-1",
      "inv-1",
    );
    assert.deepEqual(steps, startWorkerOrder);
    assert.deepEqual(committed.map((next) => [next.pid, next.startTime, next.state]), [[4242, "t0", "starting"], [4242, "t0", "running"]]);
    assert.equal(entry.state, "running");
  });
  register("journal: an owner that dies before the running commit never sends the module", async () => {
    const steps: string[] = [];
    const owner: WorkerOwner = {
      createLifeline: async () => void steps.push("createLifeline"),
      spawnBootstrap: async () => void steps.push("spawnBootstrap"),
      awaitArmed: async () => ({ pid: 4243, startTime: "t0" }),
      commit: async (next) => {
        if (next.state === "running") throw new Error("the owner died");
        steps.push(`commit:${next.state}`);
      },
      sendModule: async () => void steps.push("sendModule"),
    };
    await assert.rejects(implementation.startWorker(owner, "entry-2", "inv-2"));
    assert.equal(steps.includes("sendModule"), false);
  });
  for (const entry of journalCases) {
    register(`journal: ${entry.name}`, () => {
      const recovery = implementation.recoverJournal(entry.entries, (pid, startTime) => entry.running.includes(`${pid}@${startTime}`));
      assert.deepEqual(recovery.terminate.map((worker) => `${worker.pid}@${worker.startTime}`), entry.expect.terminate);
      assert.deepEqual(recovery.entries.map((kept) => ({ entryId: kept.report?.entryId, outcome: kept.report?.outcome, progress: kept.report?.progress })), entry.expect.reports);
    });
  }
  register("journal: reports survive a second crash before delivery and keep progress unknown", () => {
    const first = implementation.recoverJournal(secondCrash.entries, (pid, startTime) => secondCrash.firstRunning.includes(`${pid}@${startTime}` as never));
    assert.deepEqual(first.entries.map((kept) => pick(kept.report)), secondCrash.first);
    const second = implementation.recoverJournal(first.entries, () => false);
    assert.deepEqual(second.terminate, []);
    assert.deepEqual(second.entries.map((kept) => pick(kept.report)), secondCrash.second);
    const remaining = implementation.acknowledgeReports(second.entries, secondCrash.acknowledged);
    assert.deepEqual(remaining.map((kept) => kept.entryId), secondCrash.remaining);
  });

  register("journal: a report delivered again after a lost acknowledgement and a second crash is recorded once, then deleted", () => {
    const first = implementation.recoverJournal(redelivery.entries, (pid, startTime) => redelivery.firstRunning.includes(`${pid}@${startTime}` as never));
    const delivered = first.entries.map((kept) => kept.report!);
    const recorded = implementation.recordReports([], delivered);
    assert.deepEqual(recorded.recorded.map(pick), redelivery.recordedAfterFirst);
    // The acknowledgement is lost: the Agent keeps its entries, crashes and recovers again.
    const second = implementation.recoverJournal(first.entries, () => false);
    const again = implementation.recordReports(recorded.recorded, second.entries.map((kept) => kept.report!));
    assert.deepEqual(again.recorded.map(pick), redelivery.recordedAfterSecond, "the Controller keeps one record of the entry");
    assert.deepEqual(again.acknowledged, redelivery.acknowledgedAfterSecond);
    assert.deepEqual(implementation.acknowledgeReports(second.entries, again.acknowledged), [], "the Agent deletes the entry only once it is acknowledged");
    assert.deepEqual(implementation.acknowledgeReports(second.entries, ["entry-never-reported"]).map((kept) => kept.entryId), ["e9"], "an acknowledgement of something else deletes nothing");
  });

  for (const entry of recordCases) {
    register(`job record: ${entry.name}`, () => {
      let record = pendingRecord;
      const seen = entry.events.map((event) => {
        try {
          record = implementation.transitionRecord(record, event);
          return record.state;
        } catch {
          return "error" as const;
        }
      });
      assert.deepEqual(seen, entry.expect);
    });
  }
  for (const entry of recoveryCases) {
    register(`job record: recovery leaves ${entry.from} as ${entry.expect}`, () => {
      const recovered = implementation.recoverRecord({ ...pendingRecord, state: entry.from }, { kind: "server", environmentId: "env-b" });
      assert.equal(recovered.state, entry.expect);
      const reason = recovered.state === "missed" ? recovered.missedReason : recovered.error !== undefined && "reason" in recovered.error ? recovered.error.reason : "";
      assert.equal(reason ?? "", entry.reason);
    });
  }

  for (const entry of subscriptionCases) {
    register(`subscription: ${entry.name}`, () => {
      const decision = implementation.decideSubscription(entry.state, entry.caller, entry.request, ...(entry.apiVersion === undefined ? [] : [{ apiVersion: entry.apiVersion }]));
      assert.deepEqual(decision.outcome === "error" ? { outcome: "error", error: errorShape(decision.error) } : decision, entry.expect);
    });
  }
  register("events: a thread event reaches only the subscriptions of the pairing's user, numbered without gaps", () => {
    const result = implementation.deliverThreadEvent(subscriptions, delivery.pairing, delivery.event);
    assert.deepEqual(result.messages.map((message) => ({ subscriptionId: message.subscriptionId, seq: message.seq })), delivery.expect);
    assert.ok(result.messages.every((message) => message.event === delivery.event));
  });
  for (const entry of endingCases) {
    register(`events: ${entry.name}`, () => {
      const result = implementation.endSubscriptions(subscriptions, pairings, entry.loss);
      assert.deepEqual(result.ended.map((ended) => ({ subscriptionId: ended.subscriptionId, reason: ended.error !== undefined && "reason" in ended.error ? ended.error.reason : undefined })), entry.expect);
      assert.equal(result.subscriptions.length + result.ended.length, subscriptions.length);
    });
  }

  register("events: each availability subscriber receives its own view, in its own sequence, only when it changes", () => {
    let open = availabilityEventCase.subscribers.map(({ subscriptionId, caller }) => implementation.openAvailability(availabilityEventCase.state, subscriptionId, caller.enabled, caller.pairings));
    for (const step of availabilityEventCase.changes) {
      const result = implementation.deliverAvailability(step.state, open);
      open = [...result.subscriptions];
      const seen = result.messages.map((message) => {
        assert.equal(message.event.topic, "availability");
        const plugins = message.event.topic === "availability" ? message.event.plugins : [];
        const notes = plugins.find((plugin) => plugin.pluginId === "example.notes")?.targets.map((target) => (target.kind === "controller" ? "controller" : target.agentId));
        return { subscriptionId: message.subscriptionId, seq: message.seq, notes };
      });
      assert.deepEqual(seen, step.expect, step.name);
    }
  });

  for (const entry of pluginsEventCases) {
    register(`events: ${entry.name}`, () => {
      const { messages, subscriptions: after } = implementation.deliverPluginsEvent(pluginsSubscriptions, { topic: "plugins", pluginId: "example.identity", change: entry.change });
      assert.deepEqual(messages.map(({ subscriptionId, seq }) => ({ subscriptionId, seq })), entry.expect);
      for (const { subscriptionId, seq } of messages) assert.equal(after.find((subscription) => subscription.subscriptionId === subscriptionId)?.seq, seq, "the next event takes the next number");
    });
  }

  register("routing: a dispatch goes only on the Agent's live connection, and results only come back on it", () => {
    const { agentId, first, second, invocationId } = routing;
    assert.deepEqual(implementation.dispatchTo(emptyRouter, agentId, invocationId), { refused: "agent_disconnected" });
    const connected = implementation.connectAgent(emptyRouter, agentId, first).router;
    const dispatched = implementation.dispatchTo(connected, agentId, invocationId);
    assert.ok("connectionId" in dispatched && dispatched.connectionId === first);
    const result: AgentMessage = { type: "result", invocationId, outcome: { result: {} } };
    assert.deepEqual(implementation.routeFromAgent(dispatched.router, agentId, first, result, pairings), { accept: true });
    assert.deepEqual(implementation.routeFromAgent(dispatched.router, "agent-b", first, result, pairings), { accept: false, reason: "not_live" });
    const other = implementation.connectAgent(dispatched.router, "agent-b", "conn-b").router;
    assert.deepEqual(implementation.routeFromAgent(other, "agent-b", "conn-b", result, pairings), { accept: false, reason: "other_connection" }, "another Agent cannot report an invocation it was not sent");
    const replaced = implementation.connectAgent(dispatched.router, agentId, second);
    assert.deepEqual(replaced.interrupted, [invocationId], "a newer connection interrupts invocations on the older one");
    assert.deepEqual(implementation.routeFromAgent(replaced.router, agentId, first, result, pairings), { accept: false, reason: "not_live" });
    assert.deepEqual(implementation.routeFromAgent(replaced.router, agentId, second, result, pairings), { accept: false, reason: "unknown_invocation" });
  });
  register("routing: after a cancel only the invocation's termination is accepted, and a crossing result is discarded", () => {
    const { agentId, first, invocationId } = routing;
    const connected = implementation.connectAgent(emptyRouter, agentId, first).router;
    const dispatched = implementation.dispatchTo(connected, agentId, invocationId);
    assert.ok("router" in dispatched);
    const stopped = implementation.stopInvocation(dispatched.router, invocationId);
    const late: AgentMessage = { type: "result", invocationId, outcome: { result: { files: 3 } } };
    assert.deepEqual(implementation.routeFromAgent(stopped, agentId, first, late, pairings), { accept: false, reason: "stopping" });
    assert.deepEqual(implementation.routeFromAgent(stopped, agentId, first, { type: "host_request", invocationId, requestId: "r", operation: "state.read", input: {} }, pairings), { accept: false, reason: "stopping" });
    assert.deepEqual(implementation.routeFromAgent(stopped, agentId, first, { type: "terminated", invocationId, progress: "ended" }, pairings), { accept: true });
  });

  register("routing: a lost connection interrupts its invocations and an event must come through a held pairing", () => {
    const { agentId, first, invocationId } = routing;
    const connected = implementation.connectAgent(emptyRouter, agentId, first).router;
    const dispatched = implementation.dispatchTo(connected, agentId, invocationId);
    assert.ok("router" in dispatched);
    const event = (pairingId: string): AgentMessage => ({ type: "event", pairingId, event: { topic: "thread", environmentId: "env-a", threadId: "thread-1", kind: "thread.updated", data: {} } });
    assert.deepEqual(implementation.routeFromAgent(dispatched.router, agentId, first, event("pair-ana-a"), pairings), { accept: true });
    assert.deepEqual(implementation.routeFromAgent(dispatched.router, agentId, first, event("pair-ben-b"), pairings), { accept: false, reason: "pairing_not_held" });
    const lost = implementation.disconnectAgent(dispatched.router, first);
    assert.deepEqual(lost.interrupted, [invocationId]);
    assert.deepEqual(implementation.dispatchTo(lost.router, agentId, "inv-2"), { refused: "agent_disconnected" });
  });
}

function pick(report: JournalEntry["report"]): unknown {
  return report && { entryId: report.entryId, outcome: report.outcome, progress: report.progress };
}