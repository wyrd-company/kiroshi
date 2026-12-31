// Conformance for the access decision and placement: every call fixture, the walkthrough's
// effective assignment, owner changes, visibility and availability.
import assert from "node:assert/strict";

import { API_VERSION, pinnedRelease } from "../src/index.ts";
import type {
  ApiError,
  AssignmentView,
  Availability,
  CallDecision,
  CallDecisionOptions,
  CallerModel,
  ChangeActor,
  ChangeOutcome,
  ChangeRequest,
  ControllerModel,
  AgentModel,
  BackendOutcome,
  CallLedger,
  CancelResult,
  AuthSessionId,
  EnvironmentId,
  Identifier,
  OperationDescriptor,
  PairingModel,
  ReadDecision,
  ReadResource,
  RecordedSession,
  Admission,
  Release,
  ResolvedTarget,
  SessionEvent,
  SessionMarking,
  Submission,
  AddContext,
  AddOutcome,
  LiveSession,
  PluginAddRequest,
  PluginRelease,
  PolicyList,
  SignInAttempt,
  SignInProof,
  SignInStep,
  SignOutOutcome,
  PlaceOption,
  ConfigReadResult,
  BaseConfigurationRevision,
  PluginConfigurationSchema,
  BlockedTarget,
  PluginUpdateRequest,
  PluginCatalog,
  PluginConnection,
  PluginStageRequest,
  PluginUpdateStageRequest,
  EarlierPublishedPlugin,
  EarlierStagedPlugin,
  StagedPlugin,
  UpdateContext,
  SetupInput,
  SetupProgress,
  LabeledTarget,
  UpdateOffer,
} from "../src/index.ts";
import { emptyLedger } from "../src/index.ts";
import { addCases, addContext, confirmationStates, placeOptionCases, stagedPlugin } from "./adding.ts";
import { earlierCases, everywhereSteps, placementCases } from "./placement.ts";
import { finishCases, signOutCases, signOutState } from "./signin.ts";
import { admitCases, ledgerCases, markCases, markSessions, readCases, releaseCases, sessionChangeCase, viewCases } from "./scope.ts";
import { configRead, configReadCases, decidedBase, identitySchema, setupCases, signInCases } from "./team.ts";
import { earlierConnectionCases, earlierPluginsCases, earlierReasons, earlierRequests, signedConnection, sourceRefusals, teamCatalog } from "./sources.ts";
import { blockedCases, offerCases, offerReleases, offerStates, updateCases, updateContext } from "./updates.ts";
import { availabilityCases, changeCases, identityCases, pairingEnds, placementState, table, visibilityCases, walkthrough } from "./assignment.ts";
import { callCases } from "./calls.ts";
import { ana, settle } from "./world.ts";

/** Registers a named check; `node:test`'s `test` fits. */
export type Register = (name: string, check: () => void | Promise<void>) => void;

export interface ConformanceOptions {
  /** A JSON Schema 2020-12 validator, which result checks use for each operation's result schema. */
  readonly validate: (schema: Readonly<Record<string, unknown>>, value: unknown) => boolean;
}

/** The decision and placement rules an implementation provides. */
export interface DecisionRules {
  decideCall(state: ControllerModel, caller: CallerModel, request: unknown, options: CallDecisionOptions): CallDecision;
  admitCall(ledger: CallLedger, caller: CallerModel, decoded: unknown, options: Pick<CallDecisionOptions, "apiVersion">, now: number): Admission;
  computeAssignment(state: ControllerModel): AssignmentView;
  visibleAssignment(state: ControllerModel, userId: string, pairings: readonly PairingModel[]): AssignmentView;
  availability(state: ControllerModel, enabled: readonly string[], pairings: readonly PairingModel[]): Availability;
  applyChange(state: ControllerModel, actor: ChangeActor, request: ChangeRequest, options?: { readonly apiVersion: string }): ChangeOutcome;
  policyList(state: ControllerModel, apiVersion: string): PolicyList;
  assignmentIn(view: AssignmentView, apiVersion: string): AssignmentView;
  catalogIn(catalog: PluginCatalog, apiVersion: string): Pick<PluginCatalog, "sources"> & { plugins: readonly EarlierPublishedPlugin[] };
  stagedPluginIn(staged: StagedPlugin, apiVersion: string): StagedPlugin | EarlierStagedPlugin;
  pluginConnectionIn(connection: PluginConnection, apiVersion: string): PluginConnection;
  errorIn(error: ApiError, apiVersion: string): ApiError;
  definesPluginRequest(apiVersion: string, request: PluginStageRequest | PluginUpdateStageRequest | PluginAddRequest): boolean;
  placeOptions(state: ControllerModel, pluginId: string, release: PluginRelease): readonly PlaceOption[];
  addPlugin(state: ControllerModel, actor: ChangeActor, request: PluginAddRequest, context: AddContext): AddOutcome;
  blockedTargets(state: ControllerModel, pluginId: string, release: PluginRelease): readonly BlockedTarget[];
  updateOffer(state: ControllerModel, pluginId: string, release: PluginRelease): UpdateOffer;
  updatePlugin(state: ControllerModel, actor: ChangeActor, request: PluginUpdateRequest, context: UpdateContext): AddOutcome;
  finishSignIn(attempt: SignInAttempt | undefined, proof: SignInProof, now: number): SignInStep;
  signOutPerson(owners: readonly Identifier[], accounts: readonly Identifier[], sessions: readonly LiveSession[], actor: ChangeActor, userId: Identifier): SignOutOutcome;
  configReadResult(values: Required<ConfigReadResult>, backendContract: string): ConfigReadResult;
  visibleBaseRevision(base: BaseConfigurationRevision, serviceOwner: boolean): BaseConfigurationRevision;
  visibleConfigurationSchema(schema: PluginConfigurationSchema, serviceOwner: boolean): PluginConfigurationSchema;
  setupProgress(input: SetupInput): SetupProgress;
  signInRequired(base: Pick<BaseConfigurationRevision, "required">): boolean;
  authorizeRead(state: ControllerModel, caller: CallerModel, resource: ReadResource): ReadDecision;
  visibleOperations(state: ControllerModel, caller: CallerModel): readonly OperationDescriptor[];
  visibleAgents(state: ControllerModel, caller: CallerModel): readonly AgentModel[];
  visibleSessions(state: ControllerModel, caller: CallerModel, sessions: readonly RecordedSession[]): readonly RecordedSession[];
  mayReadJob(state: ControllerModel, caller: CallerModel, instanceUserId: Identifier): boolean;
  submitCall(ledger: CallLedger, key: string, callId: Identifier, now: number): Submission;
  cancelCall(ledger: CallLedger, key: string, callId: Identifier, now: number): { readonly outcome: CancelResult["outcome"]; readonly ledger: CallLedger };
  finishCall(ledger: CallLedger, key: string, callId: Identifier, now: number): CallLedger;
  markSessionRevoked(sessions: readonly RecordedSession[], owners: readonly Identifier[], actor: { readonly userId: Identifier; readonly kind: CallerModel["kind"] }, request: { readonly environmentId: EnvironmentId; readonly sessionId: AuthSessionId }): SessionMarking;
  recordSession(current: RecordedSession["state"] | undefined, event: SessionEvent): RecordedSession["state"];
  releaseOutcome(call: { readonly callId: Identifier; readonly operation: OperationDescriptor; readonly target: ResolvedTarget }, outcome: BackendOutcome, validateResult: (operation: OperationDescriptor, result: unknown) => boolean): Release;
}

/** An error without its message, which is caller-safe prose rather than contract. */
export function errorShape(error: ApiError): Readonly<Record<string, unknown>> {
  const { message: _message, ...shape } = error;
  return shape;
}

function decisionShape(decision: CallDecision): unknown {
  return decision.outcome === "dispatch" ? { outcome: "dispatch", target: decision.target, plugin: decision.plugin } : { outcome: "error", error: errorShape(decision.error) };
}

/** Runs the call, placement and caller-scope fixtures against an implementation. */
export function runDecisions(implementation: DecisionRules, register: Register, options: ConformanceOptions): void {
  for (const entry of callCases) {
    register(`call: ${entry.name}`, () => {
      const decision = implementation.decideCall(entry.state, entry.caller, entry.request, { apiVersion: entry.apiVersion ?? API_VERSION, validateInput: () => entry.inputValid ?? true });
      assert.deepEqual(decisionShape(decision), entry.expect);
    });
  }

  for (const step of [...walkthrough, ...everywhereSteps]) {
    register(`assignment: ${step.name}`, () => assert.deepEqual(table(implementation.computeAssignment(step.state)), step.expect));
  }
  for (const entry of [...changeCases, ...identityCases, ...placementCases]) {
    register(`change: ${entry.name}`, () => {
      const outcome = implementation.applyChange(entry.state, { userId: entry.actor }, entry.request, { apiVersion: entry.apiVersion ?? API_VERSION });
      if (outcome.outcome === "error") assert.deepEqual({ error: errorShape(outcome.error) }, entry.expect);
      else {
        assert.deepEqual({ result: outcome.result }, entry.expect);
        if (entry.after !== undefined) assert.deepEqual(table(implementation.computeAssignment(settle(outcome.state))), entry.after);
        if (outcome.result.outcome !== "applied") assert.equal(outcome.state, entry.state, "a change that is not applied leaves the records as they were");
      }
    });
  }
  for (const entry of earlierCases) {
    register(`earlier version: ${entry.name}`, () => {
      assert.deepEqual(implementation.policyList(entry.state, entry.apiVersion), entry.policies);
      assert.deepEqual(table(implementation.assignmentIn(implementation.computeAssignment(entry.state), entry.apiVersion)), entry.assignment);
    });
  }
  for (const entry of earlierPluginsCases) {
    register(`earlier version: ${entry.name}`, () => {
      assert.deepEqual(implementation.catalogIn(teamCatalog, entry.apiVersion), entry.catalog);
      assert.deepEqual(implementation.stagedPluginIn(stagedPlugin, entry.apiVersion), entry.staged);
    });
  }
  for (const [apiVersion, connection] of earlierConnectionCases) {
    register(`earlier version: what API ${apiVersion} reads of a connection that signs and limits its calls`, () => assert.deepEqual(implementation.pluginConnectionIn(signedConnection, apiVersion), connection));
  }
  for (const [name, request, defined] of earlierRequests) {
    register(`earlier version: API 1.2 ${defined ? "defines" : "does not define"} ${name}`, () => assert.deepEqual(["1.2", "1.3"].map((apiVersion) => implementation.definesPluginRequest(apiVersion, request)), [defined, true]));
  }
  for (const [name, refusal] of sourceRefusals) {
    const error = { ...refusal, message: name } as ApiError;
    const earlier = earlierReasons.find(([reason]) => reason === refusal.reason)?.[1] ?? refusal.reason;
    register(`earlier version: a refusal it can read when ${name}`, () => {
      for (const apiVersion of ["1.0", "1.1", "1.2"]) assert.deepEqual(implementation.errorIn(error, apiVersion), { ...error, reason: earlier });
      assert.deepEqual(implementation.errorIn(error, "1.3"), error);
    });
  }
  for (const entry of placeOptionCases) {
    register(`place options: ${entry.name}`, () => assert.deepEqual(implementation.placeOptions(entry.state, entry.pluginId, entry.release), entry.expect));
  }
  for (const { name, state, pluginId, release } of confirmationStates) {
    register(`add: every choice of places is confirmed as it was listed: ${name}`, () => {
      const options = implementation.placeOptions(state, pluginId, release).filter((option) => option.state === "available");
      const selectors = options.map(({ target }) => (target.kind === "controller" ? ({ kind: "controller" } as const) : ({ kind: "agent", agentId: target.agentId } as const)));
      const choices = [options.map(() => true), ...Array.from({ length: 2 ** options.length }, (_, bits) => options.map((_option, index) => (bits & (1 << index)) !== 0))];
      for (const [index, chosen] of choices.entries()) {
        const confirm = options.flatMap((option, place) => ((chosen[place] || option.byPolicy) && option.exposure ? [option.exposure] : []));
        const places = index === 0 ? ("everywhere" as const) : selectors.filter((_selector, place) => chosen[place]);
        const outcome = implementation.addPlugin(state, { userId: "ana" }, { requestId: "add-1", stagedId: "stage-1", places, use: "on", confirm, expectedRevision: state.revision, expectedBaseRevision: 3 }, { ...addContext, staged: { pluginId, release } });
        assert.equal(outcome.outcome, "result", `${JSON.stringify(places)}: ${JSON.stringify(outcome)}`);
      }
    });
  }
  for (const entry of addCases) {
    register(`add: ${entry.name}`, () => {
      const outcome = implementation.addPlugin(entry.state, entry.actor ?? { userId: "ana" }, entry.request, { ...addContext, ...entry.context });
      if (outcome.outcome === "error") assert.deepEqual({ error: errorShape(outcome.error) }, entry.expect);
      else {
        assert.deepEqual({ result: outcome.result }, entry.expect);
        if (entry.context?.earlier !== undefined) assert.equal(outcome.state, entry.state, "a repeated request leaves the records as they were");
        if (entry.after !== undefined) assert.deepEqual(table(implementation.computeAssignment(settle(outcome.state))), entry.after);
      }
    });
  }
  for (const entry of blockedCases) register(`update: ${entry.name}`, () => assert.deepEqual(implementation.blockedTargets(entry.state, "example.links", entry.release), entry.expect));
  for (const entry of offerCases) register(`update: ${entry.name}`, () => assert.deepEqual(implementation.updateOffer(entry.state, "example.links", entry.release), entry.expect));
  for (const [name, state] of offerStates) {
    for (const [index, release] of offerReleases.entries()) {
      register(`update: what is offered is what the update does, for a plugin that runs ${name}, version ${index + 1}`, () => {
        const { places, adds, confirm } = implementation.updateOffer(state, "example.links", release);
        const blocked = implementation.blockedTargets(state, "example.links", release);
        const outcome = implementation.updatePlugin(state, { userId: "ana" }, { requestId: "update-1", stagedId: "stage-2", ...(places !== undefined && { places }), confirm, expectedRevision: state.revision, expectedBaseRevision: 3 }, { ...updateContext, staged: { pluginId: "example.links", release } });
        const keys = (targets: readonly { readonly target: LabeledTarget }[]): readonly string[] => targets.map(({ target }) => (target.kind === "controller" ? "controller" : target.agentId));
        const kept = blocked.filter(({ policies }) => policies.length > 0);
        if (outcome.outcome === "error") return assert.deepEqual(["names" in outcome.error && outcome.error.names, kept.length > 0], [keys(kept), true], JSON.stringify(outcome.error));
        const runsOn = (model: ControllerModel): readonly string[] => Object.entries(table(implementation.computeAssignment(model))).flatMap(([target, plugins]) => ("example.links" in plugins ? [target] : []));
        const [before, after] = [runsOn(state), runsOn(outcome.state)];
        assert.deepEqual([after.filter((target) => !before.includes(target)), before.filter((target) => !after.includes(target))], [keys(adds.map((target) => ({ target }))), keys(blocked)]);
      });
    }
  }
  for (const { name, state, pluginId, release } of confirmationStates.filter(({ state, pluginId }) => state.plugins.some((plugin) => plugin.pluginId === pluginId))) {
    register(`update: the exposure listed for each place where the plugin runs is what updating confirms: ${name}`, () => {
      const newer = { ...release, version: "9.0.0" };
      const runs = Object.entries(table(implementation.computeAssignment(state))).flatMap(([target, plugins]) => (pluginId in plugins ? [target] : []));
      const confirm = implementation.placeOptions(state, pluginId, newer).flatMap((option) => (option.state === "available" && option.exposure && runs.includes(option.target.kind === "controller" ? "controller" : option.target.agentId) ? [option.exposure] : []));
      const outcome = implementation.updatePlugin(state, { userId: "ana" }, { requestId: "update-1", stagedId: "stage-2", confirm, expectedRevision: state.revision, expectedBaseRevision: 3 }, { ...updateContext, staged: { pluginId, release: newer } });
      assert.equal(outcome.outcome, "result", JSON.stringify(outcome));
    });
  }
  for (const entry of updateCases) {
    register(`update: ${entry.name}`, () => {
      const outcome = implementation.updatePlugin(entry.state, entry.actor ?? { userId: "ana" }, entry.request, { ...updateContext, ...entry.context });
      if (outcome.outcome === "error") assert.deepEqual({ error: errorShape(outcome.error) }, entry.expect);
      else {
        assert.deepEqual({ result: outcome.result }, entry.expect);
        if (entry.context?.earlier !== undefined) assert.equal(outcome.state, entry.state, "a repeated request leaves the records as they were");
        if (entry.after !== undefined) assert.deepEqual(table(implementation.computeAssignment(settle(outcome.state))), entry.after);
      }
    });
  }
  for (const entry of finishCases) {
    register(`sign-in: ${entry.name}`, () => {
      const step = implementation.finishSignIn(entry.attempt, entry.proof, entry.at);
      if (step.outcome === "signed_in") return assert.equal("signed_in", entry.expect);
      if (step.outcome === "error") return assert.deepEqual(errorShape(step.error), entry.expect);
      assert.deepEqual(step.result, entry.expect);
      assert.equal(step.attempt === undefined ? "forgotten" : step.attempt.wrongValues, entry.keeps);
    });
  }
  for (const entry of signOutCases) {
    register(`people: ${entry.name}`, () => {
      const outcome = implementation.signOutPerson(signOutState.owners, signOutState.accounts, signOutState.sessions, entry.actor, entry.userId);
      if (outcome.outcome === "error") assert.deepEqual(errorShape(outcome.error), entry.expect);
      else assert.deepEqual(outcome.result, { userId: entry.userId, ended: entry.expect });
      assert.deepEqual((outcome.outcome === "error" ? signOutState.sessions : outcome.sessions).map((session) => session.sessionId), entry.left);
    });
  }
  for (const entry of configReadCases) {
    register(`config.read: ${entry.name}`, () => assert.deepEqual(implementation.configReadResult(configRead, entry.backendContract), entry.expect));
  }
  register("team base: an owner reads all of it, and anyone else reads it without the values of owner settings", () => {
    const { owner: _values, ...others } = decidedBase;
    assert.deepEqual([true, false].map((serviceOwner) => implementation.visibleBaseRevision(decidedBase, serviceOwner)), [decidedBase, others]);
  });
  register("settings schema: an owner reads all of it, and anyone else reads it without the plugin's owner settings", () => {
    const schema: PluginConfigurationSchema = { ...identitySchema, ownerSettings: { project: { type: "string", title: "Project" } } };
    assert.deepEqual([true, false].map((serviceOwner) => implementation.visibleConfigurationSchema(schema, serviceOwner)), [schema, identitySchema]);
  });
  for (const entry of setupCases) register(`setup: ${entry.name}`, () => assert.deepEqual(implementation.setupProgress(entry.input), entry.expect));
  for (const { name, required, expect } of signInCases) register(`setup: ${name}`, () => assert.equal(implementation.signInRequired(required === undefined ? {} : { required }), expect));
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

  for (const entry of pairingEnds) {
    register(`change: ${entry.name}`, () => {
      const outcome = implementation.applyChange(entry.state, { userId: "ana" }, entry.request);
      assert.ok(outcome.outcome === "result" && outcome.result.outcome === "applied", JSON.stringify(outcome));
      assert.deepEqual(outcome.state.pairings.map((pairing) => pairing.pairingId), entry.pairings);
      assert.deepEqual(outcome.state.sessions, entry.sessions);
      // The holder's later acknowledgement, such as at its next reconciliation, completes the record.
      const later = implementation.recordSession(outcome.state.sessions[0]!.state, { kind: "ack", ack: { pairingId: "p", sessionId: outcome.state.sessions[0]!.sessionId, steps: ["stop_requests", "stop_renewal", "close_transports", "delete_credentials"] } });
      assert.equal(later, "deleted");
    });
  }

  for (const entry of markCases) {
    register(`session mark: ${entry.name}`, () => {
      const marking = implementation.markSessionRevoked(markSessions, viewCases.state.owners, entry.actor, entry.request);
      if (marking.outcome === "recorded") {
        assert.equal(marking.session.state, entry.expect);
        assert.deepEqual(implementation.visibleSessions(viewCases.state, ana, marking.sessions).map((session) => session.sessionId).includes(entry.request.sessionId), false, "a session marked revoked leaves the list");
      } else assert.equal("reason" in marking.error ? marking.error.reason : marking.error.code, entry.expect);
    });
  }

  for (const entry of readCases) {
    register(`read: ${entry.name}`, () => {
      const decision = implementation.authorizeRead(viewCases.state, entry.caller, entry.resource);
      assert.equal(decision.outcome === "allowed" ? decision.scope : decision.error.code === "unauthenticated" ? "unauthenticated" : "reason" in decision.error ? decision.error.reason : decision.error.code, entry.expect);
    });
  }
  register("read: each caller sees only its own operations, Agents, sessions and job records", () => {
    for (const { caller, expect } of viewCases.operations) assert.deepEqual(implementation.visibleOperations(viewCases.state, caller).map((operation) => operation.name), expect);
    for (const { caller, expect } of viewCases.agents) assert.deepEqual(implementation.visibleAgents(viewCases.state, caller).map((agent) => agent.agentId), expect);
    for (const { caller, sessions } of viewCases.sessions.expect) assert.deepEqual(implementation.visibleSessions(viewCases.state, caller, viewCases.sessions.records).map((session) => session.sessionId), sessions);
    for (const { caller, instanceUser, expect } of viewCases.jobs) assert.equal(implementation.mayReadJob(viewCases.state, caller, instanceUser), expect);
  });
  register("change: an owner's thread session changes nothing", () => {
    const outcome = implementation.applyChange(sessionChangeCase.state, sessionChangeCase.actor, { change: { kind: "policy.put", policy: "team", plugins: [] } });
    assert.ok(outcome.outcome === "error");
    assert.deepEqual(errorShape(outcome.error), sessionChangeCase.expect);
  });

  for (const entry of ledgerCases) {
    register(`call ledger: ${entry.name}`, () => {
      let ledger: CallLedger = emptyLedger;
      for (const step of entry.steps) {
        if (step.action === "finish") {
          ledger = implementation.finishCall(ledger, step.caller, step.callId, step.at);
        } else if (step.action === "cancel") {
          const result = implementation.cancelCall(ledger, step.caller, step.callId, step.at);
          ledger = result.ledger;
          assert.equal(result.outcome, step.expect, `${step.caller} cancels ${step.callId} at ${step.at}`);
        } else {
          const result = implementation.submitCall(ledger, step.caller, step.callId, step.at);
          ledger = result.ledger;
          assert.equal(result.outcome === "admitted" ? "admitted" : "reason" in result.error ? result.error.reason : result.error.code, step.expect, `${step.caller} submits ${step.callId} at ${step.at}`);
        }
      }
    });
  }

  for (const entry of admitCases) {
    register(`call intake: ${entry.name}`, () => {
      const admission = implementation.admitCall(emptyLedger, entry.caller, entry.body, { apiVersion: entry.apiVersion }, 0);
      assert.equal(admission.outcome === "admitted" ? "admitted" : `${admission.error.code}/${"reason" in admission.error ? admission.error.reason : ""}`, entry.expect);
      if (admission.outcome === "error") {
        assert.deepEqual(admission.ledger, emptyLedger, "a refused request leaves the ledger as it was");
        const later = implementation.admitCall(admission.ledger, entry.caller.authentication === "ok" ? entry.caller : { ...entry.caller, authentication: "ok" }, { callId: "c-admit", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: {} }, { apiVersion: "1.0" }, 1);
        assert.equal(later.outcome, "admitted", "its call ID is still free");
      }
    });
  }

  for (const entry of releaseCases) {
    register(`release: ${entry.name}`, () => {
      const plugin = placementState.plugins.find((candidate) => entry.operation.startsWith(`${candidate.pluginId}/`))!;
      const operation = pinnedRelease(plugin).operations.find((candidate) => candidate.name === entry.operation)!;
      const release = implementation.releaseOutcome({ callId: "c-1", operation, target: { kind: "controller" } }, entry.outcome, (declared, value) => options.validate(declared.result, value));
      assert.equal(release.outcome === "result" ? "result" : release.error.code, entry.expect);
    });
  }
}
