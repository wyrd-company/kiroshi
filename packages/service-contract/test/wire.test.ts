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
      if (entry.request.target !== undefined) apiValue("CallRequest", entry.request);
      const decision = decideCall(entry.state, entry.caller, entry.request, { apiVersion: entry.apiVersion ?? API_VERSION, validateInput: () => entry.inputValid ?? true });
      if (decision.outcome === "error") {
        apiValue("ApiError", decision.error);
        apiValue("ErrorResponse", { error: decision.error });
      } else apiValue("CallResult", { callId: entry.request.callId, operation: entry.request.operation, target: decision.target, result: {} });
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
    for (const entry of changeCases) {
      apiValue("ChangeRequest", entry.request);
      const outcome = applyChange(entry.state, { userId: entry.actor }, entry.request);
      if (outcome.outcome === "error") apiValue("ErrorResponse", { error: outcome.error });
      else apiValue("ChangeResult", outcome.result);
    }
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
