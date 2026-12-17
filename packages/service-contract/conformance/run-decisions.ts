// Conformance for the access decision and placement: every call fixture, the walkthrough's
// effective assignment, owner changes, visibility and availability.
import assert from "node:assert/strict";

import { API_VERSION } from "../src/index.ts";
import type {
  ApiError,
  AssignmentView,
  Availability,
  CallDecision,
  CallDecisionOptions,
  CallerModel,
  CallInput,
  ChangeActor,
  ChangeOutcome,
  ChangeRequest,
  ControllerModel,
  PairingModel,
} from "../src/index.ts";
import { availabilityCases, changeCases, placementState, table, visibilityCases, walkthrough } from "./assignment.ts";
import { callCases } from "./calls.ts";
import { settle } from "./world.ts";

/** Registers a named check; `node:test`'s `test` fits. */
export type Register = (name: string, check: () => void | Promise<void>) => void;

/** The decision and placement rules an implementation provides. */
export interface DecisionRules {
  decideCall(state: ControllerModel, caller: CallerModel, request: CallInput, options: CallDecisionOptions): CallDecision;
  computeAssignment(state: ControllerModel): AssignmentView;
  visibleAssignment(state: ControllerModel, userId: string, pairings: readonly PairingModel[]): AssignmentView;
  availability(state: ControllerModel, enabled: readonly string[], pairings: readonly PairingModel[]): Availability;
  applyChange(state: ControllerModel, actor: ChangeActor, request: ChangeRequest): ChangeOutcome;
}

/** An error without its message, which is caller-safe prose rather than contract. */
export function errorShape(error: ApiError): Readonly<Record<string, unknown>> {
  const { message: _message, ...shape } = error;
  return shape;
}

function decisionShape(decision: CallDecision): unknown {
  return decision.outcome === "dispatch" ? { outcome: "dispatch", target: decision.target, plugin: decision.plugin } : { outcome: "error", error: errorShape(decision.error) };
}

/** Runs the call and placement fixtures against an implementation. */
export function runDecisions(implementation: DecisionRules, register: Register): void {
  for (const entry of callCases) {
    register(`call: ${entry.name}`, () => {
      const decision = implementation.decideCall(entry.state, entry.caller, entry.request, { apiVersion: entry.apiVersion ?? API_VERSION, validateInput: () => entry.inputValid ?? true });
      assert.deepEqual(decisionShape(decision), entry.expect);
    });
  }

  for (const step of walkthrough) {
    register(`assignment: ${step.name}`, () => assert.deepEqual(table(implementation.computeAssignment(step.state)), step.expect));
  }
  for (const entry of changeCases) {
    register(`change: ${entry.name}`, () => {
      const outcome = implementation.applyChange(entry.state, { userId: entry.actor }, entry.request);
      if (outcome.outcome === "error") assert.deepEqual({ error: errorShape(outcome.error) }, entry.expect);
      else {
        assert.deepEqual({ result: outcome.result }, entry.expect);
        if (entry.after !== undefined) assert.deepEqual(table(implementation.computeAssignment(settle(outcome.state))), entry.after);
        if (outcome.result.outcome !== "applied") assert.equal(outcome.state, entry.state, "a change that is not applied leaves the records as they were");
      }
    });
  }
  for (const entry of visibilityCases) {
    register(`visibility: ${entry.name}`, () => {
      const view = implementation.visibleAssignment(placementState, entry.userId, entry.pairings);
      assert.deepEqual(Object.keys(table(view)), entry.expect);
    });
  }
  for (const entry of availabilityCases) {
    register(`availability: ${entry.name}`, () => {
      const result = implementation.availability(placementState, entry.enabled, entry.pairings);
      assert.deepEqual(Object.fromEntries(result.plugins.map((plugin) => [plugin.pluginId, plugin.targets.map((target) => (target.kind === "controller" ? "controller" : target.agentId))])), entry.expect);
    });
  }
}
