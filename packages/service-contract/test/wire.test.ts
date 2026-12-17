// Checks every wire value in the conformance fixtures, and every value the rules produce from
// them, against the contract's JSON Schemas.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";

import {
  availabilityCases,
  callCases,
  changeCases,
  delivery,
  endingCases,
  journalCases,
  pairings,
  pendingRecord,
  placementState,
  recordCases,
  secondCrash,
  subscriptions,
  transcripts,
  walkthrough,
  readCases,
  viewCases,
  identityCases,
  markCases,
  markSessions,
  releaseCases,
  availabilityEventCase,
} from "../conformance/index.ts";
import {
  API_VERSION,
  applyChange,
  availability,
  computeAssignment,
  decideCall,
  deliverThreadEvent,
  endSubscriptions,
  recoverJournal,
  recoverRecord,
  transitionRecord,
  releaseOutcome,
  markSessionRevoked,
  submitCall,
  cancelCall,
  emptyLedger,
  authorizeRead,
  deliverAvailability,
  openAvailability,
} from "../src/index.ts";
import type { ApiError } from "../src/index.ts";
import { readSchemas } from "../tools/generate-contract.ts";

const { api, agent } = readSchemas();
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(api);
ajv.addSchema(agent);

function check(file: typeof api, definition: string, value: unknown): void {
  const validate = ajv.getSchema(`${file.$id}#/$defs/${definition}`);
  assert.ok(validate, `the schema defines ${definition}`);
  const valid = validate(JSON.parse(JSON.stringify(value)));
  assert.ok(valid, `${definition}: ${JSON.stringify(validate.errors)} for ${JSON.stringify(value)}`);
}
const apiValue = (definition: string, value: unknown): void => check(api, definition, value);
const agentValue = (definition: string, value: unknown): void => check(agent, definition, value);
const withMessage = (error: Readonly<Record<string, unknown>>): ApiError => ({ message: "A caller-safe message.", ...error }) as ApiError;

describe("decision values", () => {
  it("validate every call request, decision and error in the call fixtures", () => {
    for (const entry of callCases) {
      if (entry.malformed === true) assert.equal(ajv.getSchema(`${api.$id}#/$defs/CallRequest`)!(entry.request), false, `${entry.name}: the 1.0 schema rejects this request, so the version check must come first`);
      else if (entry.request.target !== undefined) apiValue("CallRequest", entry.request);
      const decision = decideCall(entry.state, entry.caller, entry.request, { apiVersion: entry.apiVersion ?? API_VERSION, validateRequest: (request) => ajv.getSchema(`${api.$id}#/$defs/CallRequest`)!(request) === true, validateInput: () => entry.inputValid ?? true });
      if (decision.outcome === "error") {
        apiValue("ApiError", decision.error);
        apiValue("ErrorResponse", { error: decision.error });
      } else {
        // The result each synthetic backend returns, released only through the operation's own result schema.
        const result = decision.operation.name === "example.notes/v1/summarize" ? { summary: "Notes." } : { files: 3 };
        const release = releaseOutcome({ callId: entry.request.callId, operation: decision.operation, target: decision.target }, { result }, (operation, value) => ajv.validate(operation.result, value));
        assert.equal(release.outcome, "result");
        if (release.outcome === "result") apiValue("CallResult", release.result);
      }
      if (entry.expect.outcome === "error") apiValue("ApiError", withMessage(entry.expect.error));
    }
  });

  it("validate the effective assignment, availability and the policies of every walkthrough state", () => {
    for (const step of walkthrough) {
      apiValue("AssignmentView", computeAssignment(step.state));
      apiValue("PolicyList", { revision: step.state.revision, policies: step.state.policies, bindings: step.state.bindings });
    }
    for (const entry of availabilityCases) apiValue("Availability", availability(placementState, entry.enabled, entry.pairings));
    for (const plugin of placementState.plugins) for (const release of plugin.releases) for (const operation of release.operations) apiValue("OperationDescriptor", operation);
  });

  it("validate every change request and its result or refusal", () => {
    for (const entry of [...changeCases, ...identityCases]) {
      apiValue("ChangeRequest", entry.request);
      const outcome = applyChange(entry.state, { userId: entry.actor }, entry.request);
      if (outcome.outcome === "error") apiValue("ErrorResponse", { error: outcome.error });
      else apiValue("ChangeResult", outcome.result);
    }
  });
});

describe("caller scope values", () => {
  it("validate refusals, cancel answers, read denials, released outcomes and availability events", () => {
    const admitted = submitCall(emptyLedger, "user:ana", "c-1", 0);
    const duplicate = submitCall(admitted.ledger, "user:ana", "c-1", 1);
    assert.ok(duplicate.outcome === "error");
    apiValue("ErrorResponse", { error: duplicate.error });
    const early = cancelCall(emptyLedger, "user:ana", "c-2", 0);
    apiValue("CancelResult", { callId: "c-2", outcome: early.outcome });
    const refused = submitCall(early.ledger, "user:ana", "c-2", 1);
    assert.ok(refused.outcome === "error");
    apiValue("ErrorResponse", { error: refused.error });
    for (const entry of readCases) {
      const decision = authorizeRead(viewCases.state, entry.caller, entry.resource);
      if (decision.outcome === "error") apiValue("ErrorResponse", { error: decision.error });
    }
    for (const entry of markCases) {
      apiValue("SessionMark", entry.request);
      const marking = markSessionRevoked(markSessions, viewCases.state.owners, entry.actor, entry.request);
      if (marking.outcome === "recorded") {
        apiValue("RecordedSession", marking.session);
        apiValue("SessionList", { sessions: marking.sessions });
      } else apiValue("ErrorResponse", { error: marking.error });
    }
    for (const entry of releaseCases) {
      const plugin = placementState.plugins.find((candidate) => entry.operation.startsWith(`${candidate.pluginId}/`))!;
      const operation = plugin.releases.find((release) => release.version === plugin.version)!.operations.find((candidate) => candidate.name === entry.operation)!;
      const release = releaseOutcome({ callId: "c-3", operation, target: { kind: "controller" } }, entry.outcome, (declared, value) => ajv.validate(declared.result, value));
      if (release.outcome === "result") {
        apiValue("CallResult", release.result);
        assert.ok(ajv.validate(operation.result, release.result.result), "a released result matches its operation's result schema");
      } else apiValue("ErrorResponse", { error: release.error });
    }
    let open = availabilityEventCase.subscribers.map(({ subscriptionId, caller }) => openAvailability(availabilityEventCase.state, subscriptionId, caller.enabled, caller.pairings));
    let sent = 0;
    for (const step of availabilityEventCase.changes) {
      const result = deliverAvailability(step.state, open);
      open = [...result.subscriptions];
      for (const message of result.messages) apiValue("ServerMessage", message);
      sent += result.messages.length;
    }
    assert.equal(sent, 3);
  });
});

describe("protocol and lifecycle values", () => {
  it("validate every message of every Agent transcript, from the side that sends it", () => {
    let count = 0;
    for (const entry of transcripts) {
      for (const frame of entry.frames) {
        agentValue(frame.from === "agent" ? "AgentMessage" : "ControllerMessage", frame.message);
        count += 1;
      }
    }
    assert.ok(count > 100, `only ${count} messages`);
  });

  it("validate job records, journal reports and event messages the rules produce", () => {
    for (const entry of recordCases) {
      let record = pendingRecord;
      for (const event of entry.events) {
        try {
          record = transitionRecord(record, event);
        } catch {
          continue;
        }
        apiValue("JobRecord", record);
      }
    }
    for (const state of ["pending", "dispatching", "running"] as const) apiValue("JobRecord", recoverRecord({ ...pendingRecord, state }, { kind: "server", environmentId: "env-b" }));
    for (const entry of journalCases) {
      for (const kept of recoverJournal(entry.entries, (pid, startTime) => entry.running.includes(`${pid}@${startTime}`)).entries) apiValue("JournalReport", kept.report);
    }
    for (const kept of recoverJournal(secondCrash.entries, () => false).entries) apiValue("JournalReport", kept.report);
    for (const message of deliverThreadEvent(subscriptions, delivery.pairing, delivery.event).messages) apiValue("ServerMessage", message);
    for (const entry of endingCases) for (const ended of endSubscriptions(subscriptions, pairings, entry.loss).ended) apiValue("ServerMessage", ended);
  });
});
