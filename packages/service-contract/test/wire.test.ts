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
  configReadCases,
  malformedTeam,
  pluginsEventCases,
  pluginsSubscriptions,
  setupCases,
  subscriptionCases,
  teamExamples,
  teamRefusals,
  blockedCases,
  quietUpdate,
  stagedUpdate,
  updateCases,
  updateContext,
  updateStageRefusals,
  updateStageRequest,
  malformedUpdates,
  earlierPluginsCases,
  earlierReasons,
  earlierRequests,
  malformedSources,
  sourceExamples,
  sourceRefusals,
  addCases,
  addContext,
  catalogs,
  confirmationStates,
  earlierCases,
  everywhereSteps,
  finishCases,
  malformedSignIn,
  placementCases,
  signInExamples,
  signOutCases,
  signOutState,
  placeOptionCases,
  stagedPlugin,
  stageRefusals,
  stageRequest,
} from "../conformance/index.ts";
import {
  addPlugin,
  API_VERSION,
  applyChange,
  assignmentIn,
  finishSignIn,
  isEverywhereBinding,
  placeOptions,
  policyList,
  signOutPerson,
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
  isAgentValue,
  isApiValue,
  submitCall,
  cancelCall,
  emptyLedger,
  authorizeRead,
  deliverAvailability,
  deliverPluginsEvent,
  updatePlugin,
  openAvailability,
} from "../src/index.ts";
import type { ApiError, RefusedError } from "../src/index.ts";
import { readSchemas } from "../tools/generate-contract.ts";

const { api, agent, layered } = readSchemas();
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(layered);
ajv.addSchema(api);
ajv.addSchema(agent);

/** Members named like what every object inherits, which a membership check through the prototype would take for defined ones. */
const INHERITED_NAMES = ["toString", "constructor", "hasOwnProperty", "valueOf", "__proto__"] as const;

/**
 * Broken and extended copies of a value: an extra member, an extra member under each inherited
 * name (decoded from JSON, so `__proto__` is an ordinary own member), and each member removed or
 * replaced by another type.
 */
function variants(value: unknown): readonly unknown[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [null, 7, "x", [value]];
  const record = value as Record<string, unknown>;
  const withInherited = INHERITED_NAMES.map((name) => JSON.parse(`{${JSON.stringify(name)}:"metadata",${JSON.stringify(record).slice(1)}`) as unknown);
  return [
    { ...record, laterMember: true },
    ...withInherited,
    ...Object.keys(record).flatMap((key) => {
      const { [key]: _removed, ...rest } = record;
      return [rest, { ...record, [key]: null }, { ...record, [key]: 7 }, { ...record, [key]: "x" }, { ...record, [key]: {} }];
    }),
  ];
}

/** Comparisons of the package's own checker with Ajv, counted across the file. */
export const compared = { values: 0, variants: 0 };

/**
 * Checks a value against the published schema with Ajv and with the package's own checker, which
 * the client and the Controller use at their boundaries, and checks that both give the same
 * answer for every broken or extended copy of it.
 */
function check(file: typeof api, definition: string, value: unknown, version?: string): void {
  const validate = ajv.getSchema(`${file.$id}#/$defs/${definition}`);
  assert.ok(validate, `the schema defines ${definition}`);
  const json = JSON.parse(JSON.stringify(value)) as unknown;
  const valid = validate(json);
  assert.ok(valid, `${definition}: ${JSON.stringify(validate.errors)} for ${JSON.stringify(value)}`);
  const own = file === api ? isApiValue : isAgentValue;
  assert.equal(own(definition, json, version), true, `the package's checker accepts this ${definition}`);
  compared.values += 1;
  for (const variant of variants(json)) {
    assert.equal(own(definition, variant, version), validate(variant) === true, `${definition}: the package's checker and Ajv disagree on ${JSON.stringify(variant).slice(0, 200)}`);
    compared.variants += 1;
  }
}
const apiValue = (definition: string, value: unknown): void => check(api, definition, value);
const agentValue = (definition: string, value: unknown, version?: string): void => check(agent, definition, value, version);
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
    for (const step of [...walkthrough, ...everywhereSteps]) {
      apiValue("AssignmentView", computeAssignment(step.state));
      apiValue("PolicyList", { revision: step.state.revision, policies: step.state.policies, bindings: step.state.bindings });
    }
    for (const entry of availabilityCases) apiValue("Availability", availability(placementState, entry.enabled, entry.pairings));
    for (const plugin of placementState.plugins) for (const release of plugin.releases) for (const operation of release.operations) apiValue("OperationDescriptor", operation);
  });

  it("validate every change request and its result or refusal", () => {
    for (const entry of [...changeCases, ...identityCases, ...placementCases]) {
      apiValue("ChangeRequest", entry.request);
      const outcome = applyChange(entry.state, { userId: entry.actor }, entry.request, { apiVersion: entry.apiVersion ?? API_VERSION });
      if (outcome.outcome === "error") apiValue("ErrorResponse", { error: outcome.error });
      else apiValue("ChangeResult", outcome.result);
    }
  });
});

describe("values from API 1.2", () => {
  it("validate every sign-in example and answer, and signing a person out", () => {
    for (const [, definition, value] of signInExamples) apiValue(definition, value);
    for (const [name, definition, value] of malformedSignIn) assert.equal(isApiValue(definition, value), false, name);
    for (const entry of finishCases) {
      const step = finishSignIn(entry.attempt, entry.proof, entry.at);
      if (step.outcome === "answer") apiValue("SignInResult", step.result);
      if (step.outcome === "error") apiValue("ErrorResponse", { error: step.error });
    }
    for (const entry of signOutCases) {
      const outcome = signOutPerson(signOutState.owners, signOutState.accounts, signOutState.sessions, entry.actor, entry.userId);
      if (outcome.outcome === "error") apiValue("ErrorResponse", { error: outcome.error });
      else apiValue("SignedOutPerson", outcome.result);
    }
  });

  it("validate the list of plugins, a staged one with its refusals, and every request to add one", () => {
    for (const [, catalog] of catalogs) apiValue("PluginCatalog", catalog);
    apiValue("PluginStageRequest", stageRequest);
    apiValue("StagedPlugin", stagedPlugin);
    for (const entry of placeOptionCases) for (const place of entry.expect) apiValue("PlaceOption", place);
    for (const entry of confirmationStates) for (const place of placeOptions(entry.state, entry.pluginId, entry.release)) apiValue("PlaceOption", place);
    for (const [, error] of stageRefusals) apiValue("ErrorResponse", { error: withMessage(error) });
    for (const entry of addCases) {
      apiValue("PluginAddRequest", entry.request);
      const outcome = addPlugin(entry.state, entry.actor ?? { userId: "ana" }, entry.request, { ...addContext, ...entry.context });
      if (outcome.outcome === "error") apiValue("ErrorResponse", { error: outcome.error });
      else apiValue("PluginAddResult", outcome.result);
    }
  });

  it("give a caller of API 1.1 nothing that version does not define", () => {
    for (const entry of earlierCases) {
      const [list, view] = [policyList(entry.state, entry.apiVersion), assignmentIn(computeAssignment(entry.state), entry.apiVersion)];
      apiValue("PolicyList", list);
      apiValue("AssignmentView", view);
      const later = [list.policies.some((policy) => "managedFor" in policy), list.bindings.some(({ selector }) => selector.kind === "everywhere"), view.targets.some(({ plugins }) => plugins.some(({ bindings }) => bindings.some(isEverywhereBinding)))];
      assert.deepEqual(later, later.map(() => entry.apiVersion !== "1.1"), entry.name);
    }
    for (const entry of placementCases.filter(({ apiVersion }) => apiVersion === "1.1")) {
      const outcome = applyChange(entry.state, { userId: entry.actor }, entry.request, { apiVersion: "1.1" });
      if (outcome.outcome !== "error" || outcome.error.code !== "refused") continue;
      assert.deepEqual([(outcome.error as RefusedError).reason, "exposure" in outcome.error], ["policy_in_use", false], entry.name);
    }
  });
});

describe("values from API 1.3", () => {
  it("validate who has set up a plugin, what is left to do on a target, and what each is refused with", () => {
    for (const [, definition, value] of teamExamples) apiValue(definition, value);
    for (const [name, definition, value] of malformedTeam) assert.equal(isApiValue(definition, value), false, name);
    for (const [, error] of teamRefusals) apiValue("ErrorResponse", { error: withMessage(error) });
    for (const { expect } of setupCases) apiValue("RequiredSetup", { first: false, finished: expect.finished, missing: expect.missing });
  });

  it("validate a staged update with its refusals, and every request to update", () => {
    apiValue("PluginUpdate", { version: "1.3.0", publishedAt: "2026-12-27T08:00:00Z" });
    apiValue("PluginUpdateStageRequest", updateStageRequest);
    for (const staged of [stagedUpdate, quietUpdate]) apiValue("StagedUpdate", staged);
    for (const { expect } of blockedCases) for (const target of expect) apiValue("BlockedTarget", target);
    for (const [name, definition, value] of malformedUpdates) {
      assert.equal(isApiValue(definition, value), false, name);
      assert.equal(ajv.getSchema(`${api.$id}#/$defs/${definition}`)!(value), false, `${name}, by Ajv`);
    }
    for (const [, error] of updateStageRefusals) apiValue("ErrorResponse", { error: withMessage(error) });
    for (const entry of updateCases) {
      apiValue("PluginUpdateRequest", entry.request);
      const outcome = updatePlugin(entry.state, entry.actor ?? { userId: "ana" }, entry.request, { ...updateContext, ...entry.context });
      if (outcome.outcome === "error") apiValue("ErrorResponse", { error: outcome.error });
      else apiValue("PluginAddResult", outcome.result);
    }
  });

  it("validate the plugin sources, the connections and the secrets entered for them", () => {
    for (const [, definition, value] of sourceExamples) apiValue(definition, value);
    for (const [name, definition, value] of malformedSources) assert.equal(isApiValue(definition, value), false, name);
    for (const [, error] of sourceRefusals) apiValue("ErrorResponse", { error: withMessage(error) });
    for (const [reason, earlier] of earlierReasons) for (const each of [reason, earlier]) apiValue(reason === "secrets_unreachable" ? "UnavailableReason" : "RefusalReason", each);
    for (const { apiVersion, catalog, staged } of earlierPluginsCases) {
      assert.ok(isApiValue("PluginCatalog", catalog, apiVersion));
      assert.ok(isApiValue("StagedPlugin", staged, apiVersion));
      assert.equal(isApiValue("PluginCatalog", catalog), false);
      assert.equal(isApiValue("StagedPlugin", stagedPlugin, apiVersion), false);
      apiValue("EarlierStagedPlugin", staged);
      assert.equal(isApiValue("StagedPlugin", staged), false);
    }
    for (const [, request] of earlierRequests) apiValue("stagedId" in request ? "PluginAddRequest" : "source" in request ? "PluginStageRequest" : "PluginUpdateStageRequest", request);
  });

  it("validate each subscription and each change of a plugin", () => {
    for (const { request } of subscriptionCases) apiValue("ClientMessage", request);
    for (const { change } of pluginsEventCases) for (const message of deliverPluginsEvent(pluginsSubscriptions, { topic: "plugins", pluginId: "example.identity", change }).messages) apiValue("ServerMessage", message);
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
  it("validate what config.read returns for each backend contract", () => {
    for (const { expect } of configReadCases) agentValue("ConfigReadResult", expect);
  });

  it("validate every message of every Agent transcript, from the side that sends it", () => {
    let count = 0;
    for (const entry of transcripts) {
      for (const frame of entry.frames) {
        // The published schema has both forms of a dispatch's caller, and a connection only the one of its version.
        const isEarlier = frame.message.type === "dispatch" && "kind" in frame.message.caller;
        agentValue(frame.from === "agent" ? "AgentMessage" : "ControllerMessage", frame.message, ...(isEarlier ? ["1.5"] : []));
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

describe("the package's own checker", () => {
  it("agreed with Ajv on every value above and every broken or extended copy", () => {
    assert.ok(compared.values > 400 && compared.variants > 4000, JSON.stringify(compared));
    console.log(`compared ${compared.values} values and ${compared.variants} variants with Ajv`);
  });
});
