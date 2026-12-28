// Verifies the layered configuration JSON Schema 2020-12 contract and pure rules: explicit
// enablement, ordered layering, inheritance, whole-value replacement, field provenance, timing,
// combined per-user validation, invalid revision rollback, visible conflict details, two-user
// isolation, and separation from permission grants and target placement.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";

import {
  BASE_LAYER_ID,
  decideCall,
  emptyBaseRevision,
  emptyPersonalState,
  enabledPluginIds,
  evaluateSessionConfiguration,
  mergeConfigurationSchemas,
  pluginConfigurationSchemaProblems,
  publishBaseRevision as publishBase,
  resolveEffectiveConfiguration,
  SYNTHETIC_CONFIGURATION_EXAMPLES,
  teamBaseConflicts,
  updatePersonalConfiguration,
  visibleBaseRevision,
} from "../src/index.ts";
import { decidedBase } from "../conformance/index.ts";
import type { BaseConfigurationRevision, CallerModel, ConfigurationLayer, ControllerModel, PatternMatcher, PluginConfigurationSchema } from "../src/index.ts";

const SCHEMA_FILE = fileURLToPath(new URL("../../../docs/specifications/layered-configuration.schema.v1.json", import.meta.url));
const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8")) as { readonly $id: string };
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(schema);

const assertSchema = (definition: string, value: unknown): void => {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  assert.ok(validate, `schema definition ${definition} must exist`);
  assert.ok(validate(value), `${definition} rejected ${JSON.stringify(value)}: ${JSON.stringify(validate.errors)}`);
};

/** A publish on a Controller whose installed plugins all declare settings, unless a test names them. */
const publishBaseRevision = (input: Omit<Parameters<typeof publishBase>[0], "installed"> & { readonly installed?: readonly string[] }) => publishBase({ installed: Object.keys(input.manifestSchemas ?? {}), ...input });

const owner = { userId: "user-ana", name: "Ana Example", email: "ana@example.invalid", subject: "ana" };

describe("layered configuration schema and rules", () => {
  it("compiles as strict JSON Schema 2020-12 and validates base, personal, effective and conflict values", () => {
    assert.ok(ajv.getSchema(schema.$id));
    const publishReq = {
      expectedRevision: 0,
      summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.summary,
      layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
      schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
    };
    assertSchema("PublishBaseRequest", publishReq);

    const published = publishBaseRevision({
      current: emptyBaseRevision(),
      request: publishReq,
      publisher: owner,
      now: "2026-12-18T10:00:00Z",
    });
    assert.equal(published.outcome, "published");
    assertSchema("BaseConfigurationRevision", published.base);

    const personalReq = {
      expectedRevision: 0,
      layers: SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers,
    };
    assertSchema("UpdatePersonalLayersRequest", personalReq);

    const updated = updatePersonalConfiguration({
      targetBase: published.base,
      currentPersonal: emptyPersonalState(),
      request: personalReq,
      now: "2026-12-18T10:01:00Z",
    });
    assert.equal(updated.outcome, "updated");
    assertSchema("PersonalConfigurationState", updated.personal);
    assertSchema("EffectiveConfiguration", updated.effective);
  });

  it("applies base then ordered personal layers with inheritance, last-declaration-wins, whole-value list replacement and exact provenance", () => {
    const published = publishBaseRevision({
      current: emptyBaseRevision(),
      request: {
        expectedRevision: 0,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
      publisher: owner,
      now: "2026-12-18T10:00:00Z",
    });
    assert.equal(published.outcome, "published");

    const updated = updatePersonalConfiguration({
      targetBase: published.base,
      currentPersonal: emptyPersonalState(),
      request: {
        expectedRevision: 0,
        layers: SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers,
      },
      now: "2026-12-18T10:02:00Z",
    });
    assert.equal(updated.outcome, "updated");

    const notes = updated.effective.plugins["example.notes"]!;
    const probe = updated.effective.plugins["example.probe"]!;

    // Last declaration wins for enabled.
    assert.equal(notes.enabled, true);
    assert.deepEqual(notes.provenance.enabled, { layerId: "focus", layerName: "Focus mode", layerKind: "personal", revision: 1 });
    assert.equal(probe.enabled, true);
    assert.deepEqual(probe.provenance.enabled, { layerId: "workstation", layerName: "Workstation defaults", layerKind: "personal", revision: 1 });

    // Omission inherits previous value (from base or earlier personal layer).
    assert.equal(notes.settings.strictMode, false);
    assert.deepEqual(notes.provenance.settings.strictMode, { layerId: BASE_LAYER_ID, layerName: "Team base", layerKind: "base", revision: 1 });
    assert.equal(notes.settings.defaultFormat, "plain");
    assert.deepEqual(notes.provenance.settings.defaultFormat, { layerId: "workstation", layerName: "Workstation defaults", layerKind: "personal", revision: 1 });
    assert.equal(probe.settings.timeoutMs, 5000);
    assert.deepEqual(probe.provenance.settings.timeoutMs, { layerId: BASE_LAYER_ID, layerName: "Team base", layerKind: "base", revision: 1 });
    assert.equal(probe.settings.verbosity, "verbose");
    assert.deepEqual(probe.provenance.settings.verbosity, { layerId: "workstation", layerName: "Workstation defaults", layerKind: "personal", revision: 1 });

    // Whole-value replacement for lists (never concatenated with base ["team", "daily"] or workstation ["local", "review"]).
    assert.deepEqual(notes.settings.tags, ["urgent"]);
    assert.deepEqual(notes.provenance.settings.tags, { layerId: "focus", layerName: "Focus mode", layerKind: "personal", revision: 1 });
    // Inherited list stays intact when omitted.
    assert.deepEqual(probe.settings.checks, ["status", "latency"]);
    assert.deepEqual(probe.provenance.settings.checks, { layerId: BASE_LAYER_ID, layerName: "Team base", layerKind: "base", revision: 1 });

    // Reordering personal layers changes which declaration wins.
    const reordered = updatePersonalConfiguration({
      targetBase: published.base,
      currentPersonal: updated.personal,
      request: {
        expectedRevision: 1,
        layers: [SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers[1]!, SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers[0]!],
      },
      now: "2026-12-18T10:03:00Z",
    });
    assert.equal(reordered.outcome, "updated");
    assert.deepEqual(reordered.effective.plugins["example.notes"]!.settings.tags, ["local", "review"]);
    assert.equal(reordered.effective.plugins["example.notes"]!.provenance.settings.tags!.layerId, "workstation");
  });

  it("requires explicit boolean enabled on every declared plugin entry and rolls back invalid revisions", () => {
    const v1 = publishBaseRevision({
      current: emptyBaseRevision(),
      request: {
        expectedRevision: 0,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
      publisher: owner,
      now: "2026-12-18T10:00:00Z",
    });
    assert.equal(v1.outcome, "published");

    // Missing enabled on base publish is rejected and keeps revision 1.
    const invalidBase = publishBaseRevision({
      current: v1.base,
      request: {
        expectedRevision: 1,
        layer: {
          id: BASE_LAYER_ID,
          name: "Team base",
          plugins: {
            "example.notes": { settings: { maxItems: 10 } } as unknown as { enabled: boolean },
          },
        },
      },
      publisher: owner,
      now: "2026-12-18T10:04:00Z",
    });
    assert.equal(invalidBase.outcome, "invalid");
    assert.equal(invalidBase.keptRevision, 1);
    assert.equal(invalidBase.conflicts[0]!.code, "missing_enabled");
    assert.equal(invalidBase.conflicts[0]!.pluginId, "example.notes");
    assertSchema("ConfigurationConflict", invalidBase.conflicts[0]);

    // Non-boolean enabled on personal layer is rejected and keeps personal revision 0.
    const invalidPersonal = updatePersonalConfiguration({
      targetBase: v1.base,
      currentPersonal: emptyPersonalState(),
      request: {
        expectedRevision: 0,
        layers: [
          {
            id: "broken",
            name: "Broken layer",
            plugins: {
              "example.notes": { enabled: "yes" as unknown as boolean },
            },
          },
        ],
      },
      now: "2026-12-18T10:05:00Z",
    });
    assert.equal(invalidPersonal.outcome, "invalid");
    assert.equal(invalidPersonal.keptRevision, 0);
    assert.equal(invalidPersonal.conflicts[0]!.code, "invalid_enabled");
    assert.equal(invalidPersonal.conflicts[0]!.layerId, "broken");
    assertSchema("ConfigurationConflict", invalidPersonal.conflicts[0]);

    // Reserved layer id "base" and duplicate personal layer ids are rejected.
    const reservedPersonal = updatePersonalConfiguration({
      targetBase: v1.base,
      currentPersonal: emptyPersonalState(),
      request: {
        expectedRevision: 0,
        layers: [
          { id: BASE_LAYER_ID, name: "Fake base", plugins: {} },
          { id: "dup", name: "First", plugins: {} },
          { id: "dup", name: "Second", plugins: {} },
        ],
      },
      now: "2026-12-18T10:06:00Z",
    });
    assert.equal(reservedPersonal.outcome, "invalid");
    assert.ok(reservedPersonal.conflicts.some((c) => c.code === "reserved_layer_id"));
    assert.ok(reservedPersonal.conflicts.some((c) => c.code === "duplicate_layer_id"));
  });

  it("enforces optimistic concurrency revision conflicts on both base and personal updates", () => {
    const v1 = publishBaseRevision({
      current: emptyBaseRevision(),
      request: {
        expectedRevision: 0,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
      publisher: owner,
      now: "2026-12-18T10:00:00Z",
    });
    assert.equal(v1.outcome, "published");

    const staleBase = publishBaseRevision({
      current: v1.base,
      request: {
        expectedRevision: 0,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
      },
      publisher: owner,
      now: "2026-12-18T10:01:00Z",
    });
    assert.equal(staleBase.outcome, "revision_conflict");
    assert.equal(staleBase.currentRevision, 1);
    assert.equal(staleBase.expectedRevision, 0);
    assertSchema("ConfigurationConflict", staleBase.conflicts[0]);

    const p1 = updatePersonalConfiguration({
      targetBase: v1.base,
      currentPersonal: emptyPersonalState(),
      request: { expectedRevision: 0, layers: [SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers[0]!] },
      now: "2026-12-18T10:02:00Z",
    });
    assert.equal(p1.outcome, "updated");

    const stalePersonal = updatePersonalConfiguration({
      targetBase: v1.base,
      currentPersonal: p1.personal,
      request: { expectedRevision: 0, layers: [] },
      now: "2026-12-18T10:03:00Z",
    });
    assert.equal(stalePersonal.outcome, "revision_conflict");
    assert.equal(stalePersonal.currentRevision, 1);
    assertSchema("ConfigurationConflict", stalePersonal.conflicts[0]);
  });

  it("applies published base at next sign-in, rolls back conflicting combined revisions with visible details, and resolves cleanly", () => {
    const v1 = publishBaseRevision({
      current: emptyBaseRevision(),
      request: {
        expectedRevision: 0,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
      publisher: owner,
      now: "2026-12-18T10:00:00Z",
    });
    assert.equal(v1.outcome, "published");

    // Ben saves personal layers valid under v1 (defaultFormat: "plain", maxItems: 40).
    const benPersonal = updatePersonalConfiguration({
      targetBase: v1.base,
      currentPersonal: emptyPersonalState(),
      request: { expectedRevision: 0, layers: SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers },
      now: "2026-12-18T10:01:00Z",
    });
    assert.equal(benPersonal.outcome, "updated");

    // Owner publishes v2 tightening allowedFormats to ["markdown"] and maxItemsLimit to 15.
    const v2 = publishBaseRevision({
      current: v1.base,
      request: {
        expectedRevision: 1,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
      },
      publisher: owner,
      now: "2026-12-18T10:02:00Z",
    });
    assert.equal(v2.outcome, "published");

    // Ben's existing session (pinned at v1) keeps v1 active and sees updatePending + pendingConflicts.
    const existingSession = evaluateSessionConfiguration({
      targetBase: v1.base,
      latestBase: v2.base,
      personal: benPersonal.personal,
      lastValidBase: v1.base,
    });
    assert.equal(existingSession.activeBaseRevision, 1);
    assert.equal(existingSession.updatePending, true);
    assert.equal(existingSession.rolledBack, false);
    assert.equal(existingSession.conflicts.length, 0);
    assert.equal(existingSession.pendingConflicts.length, 2);
    assert.equal(existingSession.effective.plugins["example.notes"]!.settings.defaultFormat, "plain");

    // Ben signs in again: new session targets v2 -> combined validation fails -> rolls back to v1 with visible conflicts!
    const nextSignIn = evaluateSessionConfiguration({
      targetBase: v2.base,
      latestBase: v2.base,
      personal: benPersonal.personal,
      lastValidBase: v1.base,
    });
    assert.equal(nextSignIn.rolledBack, true);
    assert.equal(nextSignIn.activeBaseRevision, 1);
    assert.equal(nextSignIn.targetBaseRevision, 2);
    assert.equal(nextSignIn.effective.baseRevision, 1);
    assert.equal(nextSignIn.conflicts.length, 2);
    for (const conflict of nextSignIn.conflicts) assertSchema("ConfigurationConflict", conflict);
    const formatConflict = nextSignIn.conflicts.find((c) => c.setting === "defaultFormat")!;
    assert.equal(formatConflict.layerId, "workstation");
    assert.equal(formatConflict.relatedLayerId, BASE_LAYER_ID);
    assert.equal(formatConflict.relatedSetting, "allowedFormats");
    const limitConflict = nextSignIn.conflicts.find((c) => c.setting === "maxItems")!;
    assert.equal(limitConflict.layerId, "workstation");
    assert.equal(limitConflict.relatedLayerId, BASE_LAYER_ID);
    assert.equal(limitConflict.relatedSetting, "maxItemsLimit");

    // Ben updates personal layer to satisfy v2 -> immediately valid and advances to v2.
    const fixed = updatePersonalConfiguration({
      targetBase: v2.base,
      currentPersonal: benPersonal.personal,
      request: {
        expectedRevision: 1,
        layers: [
          {
            id: "workstation",
            name: "Workstation defaults",
            plugins: {
              "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 12 } },
            },
          },
        ],
      },
      now: "2026-12-18T10:05:00Z",
    });
    assert.equal(fixed.outcome, "updated");
    assert.equal(fixed.effective.baseRevision, 2);
    assert.equal(fixed.effective.plugins["example.notes"]!.settings.maxItems, 12);
  });

  it("never advances an older pinned session forward during fallback when newer personal settings conflict", () => {
    const v1 = publishBaseRevision({
      current: emptyBaseRevision(),
      request: {
        expectedRevision: 0,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
      publisher: owner,
      now: "2026-12-18T10:00:00Z",
    });
    assert.equal(v1.outcome, "published");

    const v2 = publishBaseRevision({
      current: v1.base,
      request: {
        expectedRevision: 1,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
      },
      publisher: owner,
      now: "2026-12-18T10:01:00Z",
    });
    assert.equal(v2.outcome, "published");

    // v3 relaxes maxItemsLimit from 15 to 100.
    const v3 = publishBaseRevision({
      current: v2.base,
      request: {
        expectedRevision: 2,
        summary: "Relax maxItemsLimit to 100",
        layer: {
          ...v2.base.layer,
          plugins: {
            ...v2.base.layer.plugins,
            "example.notes": {
              enabled: true,
              settings: {
                ...v2.base.layer.plugins["example.notes"]!.settings,
                maxItemsLimit: 100,
              },
            },
          },
        },
      },
      publisher: owner,
      now: "2026-12-18T10:02:00Z",
    });
    assert.equal(v3.outcome, "published");

    // User previously had a valid configuration at base rev 2 (maxItems: 12).
    const v2Personal = updatePersonalConfiguration({
      targetBase: v2.base,
      currentPersonal: emptyPersonalState(),
      request: {
        expectedRevision: 0,
        layers: [{ id: "workstation", name: "Workstation", plugins: { "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 12 } } } }],
      },
      now: "2026-12-18T10:03:00Z",
    });
    assert.equal(v2Personal.outcome, "updated");

    // User then saves maxItems: 40 in a v3 session (valid on v3, conflicts with v2's limit of 15).
    const v3Personal = updatePersonalConfiguration({
      targetBase: v3.base,
      currentPersonal: v2Personal.personal,
      request: {
        expectedRevision: 1,
        layers: [{ id: "workstation", name: "Workstation", plugins: { "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 40 } } } }],
      },
      now: "2026-12-18T10:04:00Z",
    });
    assert.equal(v3Personal.outcome, "updated");

    // Evaluating the still-open v2 session must NEVER advance to v3 even if lastValidBase is v3.
    const oldSessionWithSnapshot = evaluateSessionConfiguration({
      targetBase: v2.base,
      latestBase: v3.base,
      personal: v3Personal.personal,
      lastValidBase: v3.base,
      rollbackSnapshots: [{ effective: v2Personal.effective, base: v2.base }],
    });
    assert.equal(oldSessionWithSnapshot.rolledBack, true);
    assert.equal(oldSessionWithSnapshot.activeBaseRevision, 2);
    assert.equal(oldSessionWithSnapshot.effective.baseRevision, 2);
    assert.equal(oldSessionWithSnapshot.effective.plugins["example.notes"]!.settings.maxItems, 12);
    assert.equal(oldSessionWithSnapshot.updatePending, true);
    assert.equal(oldSessionWithSnapshot.pendingConflicts.length, 0);
    assert.equal(oldSessionWithSnapshot.conflicts.length, 1);
    assert.equal(oldSessionWithSnapshot.conflicts[0]!.setting, "maxItems");

    // Even without a prior snapshot at <= 2, fallback stays <= 2 (rev 0), never advancing to v3.
    const oldSessionNoSnapshot = evaluateSessionConfiguration({
      targetBase: v2.base,
      latestBase: v3.base,
      personal: v3Personal.personal,
      lastValidBase: v3.base,
    });
    assert.equal(oldSessionNoSnapshot.rolledBack, true);
    assert.equal(oldSessionNoSnapshot.activeBaseRevision, 0);
    assert.equal(oldSessionNoSnapshot.effective.baseRevision, 0);
  });

  it("proves two-user isolation and that enabling a plugin never grants permission or assigns it to a target", () => {
    const v1 = publishBaseRevision({
      current: emptyBaseRevision(),
      request: {
        expectedRevision: 0,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
      publisher: owner,
      now: "2026-12-18T10:00:00Z",
    });
    assert.equal(v1.outcome, "published");

    // Ana disables example.notes in her personal layer; Ben enables example.probe in his personal layer.
    const anaEffective = resolveEffectiveConfiguration({
      base: v1.base,
      personal: {
        revision: 1,
        updatedAt: "2026-12-18T10:01:00Z",
        layers: [{ id: "ana-quiet", name: "Ana quiet", plugins: { "example.notes": { enabled: false } } }],
      },
    });
    const benEffective = resolveEffectiveConfiguration({
      base: v1.base,
      personal: {
        revision: 1,
        updatedAt: "2026-12-18T10:01:00Z",
        layers: [{ id: "ben-tools", name: "Ben tools", plugins: { "example.probe": { enabled: true } } }],
      },
    });
    assert.equal(anaEffective.outcome, "valid");
    assert.equal(benEffective.outcome, "valid");

    // Enabling never adds grants or target assignments.
    assert.deepEqual(benEffective.effective.plugins["example.probe"]!.grants, []);
    assert.deepEqual(benEffective.effective.plugins["example.probe"]!.assignedTargets, []);
    assert.deepEqual(benEffective.effective.plugins["example.notes"]!.grants, []);

    // Verify with decideCall from the service contract:
    const controllerModel: ControllerModel = {
      revision: 1,
      owners: ["user-ana"],
      controller: {
        runtime: { platform: "linux", arch: "x64", node: "26.14.0", kiroshi: "0.1.0", hostApi: "1.0.0", backendContracts: ["1.0"] },
        reach: ["controller"],
        active: [{ pluginId: "example.notes", version: "1.0.0" }, { pluginId: "example.probe", version: "1.0.0" }],
      },
      confirmedReach: { controller: ["controller"] },
      plugins: [
        {
          pluginId: "example.notes",
          version: "1.0.0",
          releases: [
            {
              version: "1.0.0",
              runtime: "javascript",
              requirements: { hostApi: "^1.0.0", backendContract: "1.0" },
              places: ["controller"],
              operations: [
                {
                  name: "example.notes/v1/summarize",
                  pluginId: "example.notes",
                  version: "1.0.0",
                  access: ["thread.read"],
                  thread: "none",
                  input: { type: "object" },
                  result: { type: "object" },
                },
              ],
            },
          ],
        },
        {
          pluginId: "example.probe",
          version: "1.0.0",
          releases: [
            {
              version: "1.0.0",
              runtime: "wasm",
              requirements: { hostApi: "^1.0.0", backendContract: "1.0" },
              places: ["server"],
              operations: [
                {
                  name: "example.probe/v1/inspect",
                  pluginId: "example.probe",
                  version: "1.0.0",
                  access: ["thread.read"],
                  thread: "none",
                  input: { type: "object" },
                  result: { type: "object" },
                },
              ],
            },
          ],
        },
      ],
      policies: [],
      bindings: [],
      agents: [],
      pairings: [],
      sessions: [],
    };

    const anaCaller: CallerModel = {
      kind: "user",
      userId: "user-ana",
      authentication: "ok",
      enabled: enabledPluginIds(anaEffective.effective),
      grants: {},
      pairings: [],
    };
    const benCaller: CallerModel = {
      kind: "user",
      userId: "user-ben",
      authentication: "ok",
      enabled: enabledPluginIds(benEffective.effective),
      grants: {},
      pairings: [],
    };

    // Ana disabled example.notes -> denied(plugin_disabled).
    const anaCall = decideCall(
      controllerModel,
      anaCaller,
      { callId: "call-ana-1", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: {} },
      { apiVersion: "1.0" },
    );
    assert.equal(anaCall.outcome, "error");
    assert.equal(anaCall.error.code, "denied");
    assert.equal("reason" in anaCall.error ? anaCall.error.reason : undefined, "plugin_disabled");

    // Ben enabled example.probe, but has NO grants -> denied(grant_missing)! Enabling never grants permission!
    const benProbeNoGrant = decideCall(
      controllerModel,
      benCaller,
      { callId: "call-ben-1", operation: "example.probe/v1/inspect", target: { kind: "controller" }, input: {} },
      { apiVersion: "1.0" },
    );
    assert.equal(benProbeNoGrant.outcome, "error");
    assert.equal(benProbeNoGrant.error.code, "denied");
    assert.equal("reason" in benProbeNoGrant.error ? benProbeNoGrant.error.reason : undefined, "grant_missing");

    // Ben STILL has example.notes enabled (unaffected by Ana disabling it), and even if Ben had grants,
    // enabling never assigned the plugin to a target -> unavailable(not_assigned).
    const benWithGrant: CallerModel = { ...benCaller, grants: { "example.notes": ["thread.read"] } };
    const benNotesUnassigned = decideCall(
      controllerModel,
      benWithGrant,
      { callId: "call-ben-2", operation: "example.notes/v1/summarize", target: { kind: "controller" }, input: {} },
      { apiVersion: "1.0" },
    );
    assert.equal(benNotesUnassigned.outcome, "error");
    assert.equal(benNotesUnassigned.error.code, "unavailable");
    assert.equal("reason" in benNotesUnassigned.error ? benNotesUnassigned.error.reason : undefined, "not_assigned");
  });
});

/** What the plugin settings design shows for a plugin that asks each person for their Git identity. */
const identity: PluginConfigurationSchema = {
  title: "Git Identity",
  suggestedRequired: ["name", "defaultEmail", "sshPublicKey"],
  settings: {
    name: { type: "string", title: "Name", own: true, suggest: "account.name", minLength: 1 },
    defaultEmail: { type: "string", title: "Default email", own: true, suggest: "account.email", format: "email" },
    emailOverrides: { type: "object", title: "Email for specific owners or hosts", own: true, entries: { key: { title: "Owner or host" }, value: { title: "Email", format: "email" } } },
    sshPublicKey: {
      type: "string",
      title: "SSH public key",
      own: true,
      format: "multiline",
      pattern: "(ssh-(ed25519|rsa)|ecdsa-\\S+|sk-\\S+) \\S+( .*)?",
      patternHint: "Paste the public key: the line in the file whose name ends in .pub.",
    },
  },
};
/** A made-up plugin with the kinds of settings that `identity` leaves out. */
const trackers: PluginConfigurationSchema = {
  title: "Trackers",
  settings: {
    trackers: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          address: { type: "string", title: "Address", format: "uri" },
          prefix: { type: "string", title: "Prefix", pattern: "[A-Z]+-", patternHint: "Capital letters and a dash." },
          pages: { type: "integer", minimum: 1, maximum: 20 },
          state: { type: "string", enum: ["open", "all"] },
        },
      },
    },
  },
  ownerSettings: { project: { type: "string", title: "Project", minLength: 2 }, retries: { type: "integer", maximum: 5 } },
};

describe("plugin manifest schemas", () => {
  const notes: PluginConfigurationSchema = {
    title: "Notes",
    settings: {
      format: { type: "string", title: "Format", enum: ["markdown", "plain", "summary"] },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      ceiling: { type: "integer" },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
    },
    constraints: [{ kind: "lte", setting: "limit", limitSetting: "ceiling" }],
  };
  const base = (revision: number, plugins: ConfigurationLayer["plugins"], schemas: BaseConfigurationRevision["schemas"] = {}): BaseConfigurationRevision => ({
    ...emptyBaseRevision(),
    revision,
    layer: { id: BASE_LAYER_ID, name: "Team base", plugins },
    schemas,
  });
  const personal = (plugins: ConfigurationLayer["plugins"], revision = 1) => ({ revision, updatedAt: null, layers: [{ id: "personal", name: "Personal", plugins }] });
  const publish = (schemas: unknown, layer: unknown = { id: "base", name: "Team base", plugins: {} }) =>
    publishBaseRevision({ current: emptyBaseRevision(), request: { expectedRevision: 0, layer, schemas }, publisher: owner, now: "2026-12-22T10:00:00Z", manifestSchemas: { "acme.notes": notes } });

  it("accepts and rejects the same schemas as the published JSON Schema", () => {
    const validate = ajv.getSchema(`${schema.$id}#/$defs/PluginConfigurationSchema`)!;
    const one = (setting: unknown) => ({ settings: { one: setting } });
    const cases: readonly unknown[] = [
      notes,
      ...Object.values(SYNTHETIC_CONFIGURATION_EXAMPLES.schemas),
      { settings: {} },
      {},
      null,
      { settings: [] },
      { settings: {}, extra: 1 },
      { settings: {}, title: "" },
      { settings: { "1bad": { type: "string" } } },
      one("string"),
      one({ type: "date" }),
      one({ type: "string", title: "" }),
      one({ type: "string", title: "x".repeat(101) }),
      one({ type: "string", description: "x".repeat(301) }),
      one({ type: "string", default: "x" }),
      one({ type: "string", enum: [] }),
      one({ type: "string", maxLength: -1 }),
      one({ type: "string", minLength: 1.5 }),
      one({ type: "integer", minimum: "1" }),
      one({ type: "array", items: { type: "string", minLength: 1 } }),
      one({ type: "array", items: "string" }),
      { settings: {}, constraints: {} },
      { settings: {}, constraints: [{ kind: "gte", setting: "a", limitSetting: "b" }] },
      { settings: {}, constraints: [{ kind: "lte", setting: "a" }] },
      { settings: {}, constraints: [{ kind: "in_list", setting: "a", listSetting: "b", equals: 1 }] },
      { settings: {}, constraints: [{ kind: "forbid_when", setting: "a", forbiddenValue: true, whenSetting: "b", equals: false, message: "" }] },
      identity,
      trackers,
      one({ type: "boolean", own: true }),
      one({ type: "string", own: "yes" }),
      one({ type: "string", suggest: "account.name" }),
      one({ type: "string", own: false, suggest: "account.name" }),
      one({ type: "string", own: true, suggest: "account.phone" }),
      one({ type: "array", own: true, suggest: "account.name" }),
      one({ type: "string", format: "date" }),
      one({ type: "integer", format: "email" }),
      one({ type: "string", pattern: "" }),
      one({ type: "string", pattern: "x".repeat(501) }),
      one({ type: "integer", pattern: "[0-9]" }),
      one({ type: "string", enum: ["a"], pattern: "a" }),
      one({ type: "string", patternHint: "Letters." }),
      one({ type: "string", pattern: "a", patternHint: "" }),
      one({ type: "string", entries: { key: { title: "Host" }, value: { title: "Email" } } }),
      one({ type: "object", entries: { key: { title: "Host" } } }),
      one({ type: "object", entries: { key: {}, value: { title: "Email" } } }),
      one({ type: "object", entries: { key: { title: "Host", format: "uri" }, value: { title: "Email" } } }),
      one({ type: "object", entries: { key: { title: "Host" }, value: { title: "Email", format: "phone" } } }),
      one({ type: "array", items: { type: "string", properties: {} } }),
      one({ type: "array", enum: [[{ name: "a" }]], items: { type: "object", properties: { name: { type: "string" } } } }),
      one({ type: "array", items: { type: "object", properties: { nested: { type: "object" } } } }),
      one({ type: "array", items: { type: "object", properties: { "1bad": { type: "string" } } } }),
      one({ type: "array", items: { type: "object", properties: { name: { type: "string", own: true } } } }),
      one({ type: "array", items: { type: "object", properties: { name: { type: "string", format: "email", title: "" } } } }),
      { settings: {}, ownerSettings: [] },
      { settings: {}, ownerSettings: { "1bad": { type: "string" } } },
      { settings: {}, ownerSettings: { project: { type: "string", own: true } } },
      { settings: {}, ownerSettings: { project: { type: "string", suggest: "account.name" } } },
      { settings: {}, suggestedRequired: [] },
      { settings: {}, suggestedRequired: "name" },
      { settings: { name: { type: "string", own: true } }, suggestedRequired: ["name", "name"] },
    ];
    for (const value of cases) {
      assert.equal(pluginConfigurationSchemaProblems(value).length === 0, validate(value), JSON.stringify(value));
    }
    // Rules no value can satisfy together, which JSON Schema accepts.
    const impossible = (setting: unknown, message: RegExp) => assert.match(pluginConfigurationSchemaProblems(one(setting))[0]?.message ?? "accepted", message);
    impossible({ type: "integer", minimum: 5, maximum: 1 }, /exceeds/u);
    impossible({ type: "integer", minimum: 1.2, maximum: 1.8 }, /no integer/u);
    impossible({ type: "integer", enum: [7, 14], minimum: 30 }, /every "enum" value/u);
    impossible({ type: "string", enum: ["ab"], maxLength: 1 }, /every "enum" value/u);
    impossible({ type: "array", enum: [["a"]], items: { type: "string", enum: ["b"] } }, /every "enum" value/u);
    assert.deepEqual(pluginConfigurationSchemaProblems(one({ type: "integer", enum: [7, 14], minimum: 10 })), []);
    assert.match(pluginConfigurationSchemaProblems(one({ type: "integer", enum: [1, "2"] }))[0]!.message, /must be of type integer/u);
    // Rules between members, which JSON Schema accepts too.
    for (const [value, path] of [
      [one({ type: "string", pattern: "(" }), ".settings.one.pattern"],
      [{ settings: { team: { type: "string" } }, suggestedRequired: ["team"] }, ".suggestedRequired[0]"],
      [{ settings: {}, suggestedRequired: ["gone"] }, ".suggestedRequired[0]"],
      [{ settings: { project: { type: "string" } }, ownerSettings: { project: { type: "string" } } }, ".ownerSettings.project"],
    ] as const) {
      assert.deepEqual([validate(value), pluginConfigurationSchemaProblems(value).map((problem) => problem.path)], [true, [path]], JSON.stringify(value));
    }
  });

  it("never runs a pattern of a schema that nobody has trusted yet", () => {
    // Each of these takes a second to match, and twice as long with each further letter.
    const [pattern, text] = ["(a+)+", `${"a".repeat(26)}!`];
    const started = performance.now();
    for (const settings of [
      { one: { type: "string", enum: [text], pattern } },
      { one: { type: "array", enum: [[{ name: text }]], items: { type: "object", properties: { name: { type: "string", pattern } } } } },
      { one: { type: "array", items: { type: "object", enum: [{ name: text }], properties: { name: { type: "string", pattern, enum: [text] } } } } },
    ]) assert.ok(pluginConfigurationSchemaProblems({ settings }).length > 0);
    assert.ok(performance.now() - started < 500);
  });

  it("refuses what a form refuses, for each kind of setting", () => {
    const save = (pluginId: string, settings: Record<string, unknown>) =>
      updatePersonalConfiguration({
        targetBase: emptyBaseRevision(),
        currentPersonal: emptyPersonalState(),
        request: { expectedRevision: 0, layers: personal({ [pluginId]: { enabled: true, settings } }).layers },
        now: "2026-12-22T10:00:00Z",
        manifestSchemas: { "example.identity": identity, "example.trackers": trackers },
      });
    const key = "ssh-ed25519 AAAAC3Nz ana@example.invalid";
    assert.equal(save("example.identity", { name: "Ana", defaultEmail: "ana@example.invalid", emailOverrides: { "github.com": "ana@work.invalid" }, sshPublicKey: key }).outcome, "updated");
    assert.equal(save("example.trackers", { trackers: [{ address: "https://issues.example.invalid", prefix: "ABC-", pages: 3, state: "open" }, { note: "not in the form" }] }).outcome, "updated");
    for (const [pluginId, setting, value, code, message] of [
      ["example.identity", "defaultEmail", "ana", "invalid_setting_value", /must be an email address\.$/u],
      ["example.identity", "defaultEmail", "ana @example.invalid", "invalid_setting_value", /must be an email address\.$/u],
      ["example.identity", "emailOverrides", { "github.com": "nobody" }, "invalid_setting_value", /^The value of "github\.com" in setting "emailOverrides" .* must be an email address\.$/u],
      ["example.identity", "emailOverrides", { "github.com": 1 }, "invalid_setting_type", /^The value of "github\.com" in setting/u],
      ["example.identity", "emailOverrides", { "": "ana@work.invalid" }, "invalid_setting_value", /no empty key/u],
      ["example.identity", "sshPublicKey", "-----BEGIN OPENSSH PRIVATE KEY-----", "invalid_setting_value", /Paste the public key/u],
      ["example.identity", "sshPublicKey", `${key}\n${key}`, "invalid_setting_value", /does not have the form it needs/u],
      ["example.trackers", "trackers", [{ address: "issues.example.invalid" }], "invalid_setting_value", /^"address" of item 0 of setting "trackers" .* must be an address with its scheme/u],
      ["example.trackers", "trackers", [{ prefix: "ABC-" }, { prefix: "abc-" }], "invalid_setting_value", /^"prefix" of item 1 .* Capital letters and a dash\.$/u],
      ["example.trackers", "trackers", [{ pages: 21 }], "invalid_setting_value", /^"pages" \(21\) of item 0 .* at most 20/u],
      ["example.trackers", "trackers", [{ state: "closed" }], "invalid_setting_value", /must be one of/u],
      ["example.trackers", "trackers", ["ABC-"], "invalid_setting_type", /^Item 0 of setting "trackers" .* must be of type object/u],
    ] as const) {
      const refused = save(pluginId, { [setting]: value });
      assert.ok(refused.outcome === "invalid", JSON.stringify(value));
      assert.deepEqual([refused.conflicts.length, refused.conflicts[0]!.code, refused.conflicts[0]!.setting], [1, code, setting], JSON.stringify(value));
      assert.match(refused.conflicts[0]!.message, message);
      assertSchema("ConfigurationConflict", refused.conflicts[0]);
    }
  });

  it("matches the patterns of a plugin last and together, and refuses what nobody could check in time", () => {
    const configuration: PluginConfigurationSchema = {
      settings: { short: { type: "string", maxLength: 3, pattern: "[a-z]+" }, code: { type: "string", pattern: "[a-z]+" }, list: { type: "array", items: { type: "object", properties: { name: { type: "string", pattern: "[a-z]+" } } } } },
      ownerSettings: { project: { type: "string", pattern: "[A-Z]+" } },
    };
    const asked: string[][] = [];
    // A Controller that has time for one value.
    const matchPatterns: PatternMatcher = (checks) => {
      asked.push(checks.map(({ value }) => value));
      return checks.slice(0, 1).map(({ expression, value }) => expression.test(value));
    };
    const save = (settings: Record<string, unknown>) =>
      updatePersonalConfiguration({ targetBase: emptyBaseRevision(), currentPersonal: emptyPersonalState(), request: { expectedRevision: 0, layers: personal({ "example.plugin": { enabled: true, settings } }).layers }, now: "2026-12-27T10:00:00Z", manifestSchemas: { "example.plugin": configuration }, matchPatterns });
    assert.equal(save({ short: "abc" }).outcome, "updated");
    const late = save({ short: "toolong", code: "ABC", list: [{ name: "abc" }] });
    assert.ok(late.outcome === "invalid");
    assert.deepEqual(late.conflicts.map(({ code, setting, layerKind }) => [code, setting, layerKind]), [["invalid_setting_value", "short", "personal"], ["invalid_setting_value", "code", "personal"], ["invalid_setting_value", "list", "personal"]]);
    for (const [index, message] of [/at most 3/u, /does not have the form/u, /^"name" of item 0 of setting "list" .* could not be checked in time\. Use a shorter value\.$/u].entries()) assert.match(late.conflicts[index]!.message, message);
    assert.deepEqual(asked, [["abc"], ["ABC", "abc"]], "a value that a cheaper rule refuses is not matched");
    // Two plugins, and no time for the value of the first one.
    const refused = publishBase({
      current: emptyBaseRevision(),
      request: { expectedRevision: 0, layer: { id: "base", name: "Team base", plugins: {} }, owner: { "example.plugin": { project: "SLOW" }, "example.other": { project: "KIR" } } },
      publisher: owner,
      now: "2026-12-27T10:00:00Z",
      manifestSchemas: { "example.plugin": configuration, "example.other": configuration },
      installed: ["example.plugin", "example.other"],
      matchPatterns: (checks) => (checks.some(({ value }) => value === "SLOW") ? [] : checks.map(({ expression, value }) => expression.test(value))),
    });
    assert.ok(refused.outcome === "invalid");
    assert.deepEqual(refused.conflicts.map(({ code, decision, pluginId, setting }) => [code, decision, pluginId, setting]), [["invalid_schema", "owner", "example.plugin", "project"]], "a slow value of one plugin takes no time from another");
    assert.match(refused.conflicts[0]!.message, /could not be checked in time/u);
  });

  it("tightens how a setting is asked for, and never whose it is", () => {
    const merge = (plugin: PluginConfigurationSchema, settings: PluginConfigurationSchema["settings"]) => mergeConfigurationSchemas({ "example.plugin": plugin }, { "example.plugin": { settings } });
    const stricter = merge(identity, {
      name: { type: "string", pattern: "\\S+ \\S+", patternHint: "First and last name." },
      defaultEmail: { type: "string", pattern: ".+@example\\.invalid" },
      emailOverrides: { type: "object", entries: { key: { title: "Host" }, value: { title: "Address" } } },
    });
    assert.deepEqual([stricter.contradictions, stricter.widenings], [[], []]);
    assert.deepEqual(stricter.schemas["example.plugin"], {
      ...identity,
      settings: {
        ...identity.settings,
        name: { ...identity.settings.name, pattern: "\\S+ \\S+", patternHint: "First and last name." },
        defaultEmail: { ...identity.settings.defaultEmail, pattern: ".+@example\\.invalid" },
        emailOverrides: { ...identity.settings.emailOverrides, entries: { key: { title: "Host" }, value: { title: "Address", format: "email" } } },
      },
    });
    const items = (properties: Record<string, unknown>) => ({ trackers: { type: "array", items: { type: "object", properties } } }) as unknown as PluginConfigurationSchema["settings"];
    const members = merge(trackers, items({ pages: { type: "integer", maximum: 5 }, note: { type: "string" } }));
    assert.deepEqual(members.schemas["example.plugin"]!.settings.trackers!.items!.properties, { ...trackers.settings.trackers!.items!.properties, pages: { type: "integer", minimum: 1, maximum: 5 }, note: { type: "string" } });
    assert.deepEqual(members.schemas["example.plugin"]!.ownerSettings, trackers.ownerSettings);
    for (const [plugin, settings, message] of [
      [identity, { name: { type: "string", own: false } }, /each person's own/u],
      [trackers, { trackers: { type: "array", own: true } }, /each person's own/u],
      [identity, { defaultEmail: { type: "string", format: "uri" } }, /another "format"/u],
      [identity, { sshPublicKey: { type: "string", pattern: "ssh-ed25519 .*" } }, /another "pattern"/u],
      [identity, { emailOverrides: { type: "object", entries: { key: { title: "Host" }, value: { title: "Page", format: "uri" } } } }, /another "format"/u],
      [trackers, items({ pages: { type: "string" } }), /"trackers\.pages" type string/u],
    ] as const) {
      const { contradictions, schemas } = merge(plugin, settings as PluginConfigurationSchema["settings"]);
      assert.equal(contradictions.length, 1, JSON.stringify(settings));
      assert.match(contradictions[0]!.message, message);
      assert.deepEqual(schemas["example.plugin"], plugin, "the plugin's own rule stands");
    }
    assert.match(merge(trackers, items({ pages: { type: "integer", maximum: 50 } })).widenings[0]!.message, /"trackers\.pages" to 50/u);
    // What is valid in each schema alone and in no schema together, which a publish refuses and a pin finds.
    const country: PluginConfigurationSchema = { settings: { country: { type: "string", pattern: "[A-Z]+" }, plan: { type: "string", enum: ["free", "team"] } } };
    for (const [plugin, settings, setting, message] of [
      [country, { country: { type: "string", enum: ["US", "UK"] } }, "country", /"enum" and a "pattern"/u],
      [country, { plan: { type: "string", pattern: "[a-z]+" } }, "plan", /"enum" and a "pattern"/u],
      [trackers, { trackers: { type: "array", enum: [[{ prefix: "ABC-" }]] } }, "trackers", /"enum" and items with "properties"/u],
      [trackers, { project: { type: "string" } }, "project", /name of an owner setting/u],
    ] as const) {
      const both = merge(plugin, settings as PluginConfigurationSchema["settings"]);
      assert.deepEqual(both.contradictions.map((conflict) => [conflict.code, conflict.pluginId, conflict.setting]), [["invalid_schema", "example.plugin", setting]]);
      assert.match(both.contradictions[0]!.message, message);
      assert.deepEqual(pluginConfigurationSchemaProblems(both.schemas["example.plugin"]), [], "the merged schema is one that a form can draw");
      const published = publishBaseRevision({ current: emptyBaseRevision(), request: { expectedRevision: 0, layer: { id: "base", name: "Team base", plugins: {} }, schemas: { "example.plugin": { settings } } }, publisher: owner, now: "2026-12-27T10:00:00Z", manifestSchemas: { "example.plugin": plugin } });
      assert.ok(published.outcome === "invalid");
      assert.deepEqual(published.conflicts, both.contradictions);
    }
    for (const member of ["suggestedRequired", "ownerSettings"] as const) {
      const refused = publish({ "acme.notes": { settings: {}, [member]: member === "ownerSettings" ? {} : [] } });
      assert.ok(refused.outcome === "invalid");
      assert.match(refused.conflicts[0]!.message, /only the plugin's own manifest declares/u);
    }
  });

  it("tightens a manifest schema with the team base schema", () => {
    const { schemas, contradictions, widenings } = mergeConfigurationSchemas(
      { "acme.notes": notes },
      {
        "acme.notes": {
          settings: {
            format: { type: "string", enum: ["plain", "markdown"] },
            limit: { type: "integer", maximum: 20 },
            tags: { type: "array", maxItems: 2, items: { type: "string", enum: ["b"] } },
            team: { type: "string" },
          },
          constraints: [{ kind: "lte", setting: "limit", limitSetting: "ceiling" }, { kind: "forbid_when", setting: "limit", forbiddenValue: 13, whenSetting: "team", equals: "x" }],
        },
        "acme.other": { settings: { a: { type: "boolean" } } },
      },
    );
    assert.deepEqual([contradictions, widenings], [[], []]);
    assert.deepEqual(schemas["acme.notes"], {
      title: "Notes",
      settings: {
        format: { type: "string", title: "Format", enum: ["markdown", "plain"] },
        limit: { type: "integer", minimum: 1, maximum: 20 },
        ceiling: { type: "integer" },
        tags: { type: "array", maxItems: 2, items: { type: "string", enum: ["b"] } },
        team: { type: "string" },
      },
      constraints: [...notes.constraints!, { kind: "forbid_when", setting: "limit", forbiddenValue: 13, whenSetting: "team", equals: "x" }],
    });
    assert.deepEqual(schemas["acme.other"], { settings: { a: { type: "boolean" } } });
  });

  it("refuses a published base schema that contradicts or widens a manifest schema", () => {
    const refused = (setting: string, value: unknown, message: RegExp) => {
      const result = publish({ "acme.notes": { settings: { [setting]: value } } });
      assert.equal(result.outcome, "invalid");
      assert.equal(result.conflicts[0]!.code, "invalid_schema");
      assert.equal(result.conflicts[0]!.setting, setting);
      assert.match(result.conflicts[0]!.message, message);
      for (const conflict of result.conflicts) assertSchema("ConfigurationConflict", conflict);
    };
    refused("limit", { type: "string" }, /type string/u);
    refused("tags", { type: "array", items: { type: "integer" } }, /items/u);
    refused("limit", { type: "integer", maximum: 200 }, /above the plugin's 100/u);
    refused("limit", { type: "integer", minimum: 0 }, /below the plugin's 1/u);
    refused("limit", { type: "integer", minimum: 101 }, /exceeds/u);
    refused("format", { type: "string", enum: ["markdown", "html"] }, /does not accept/u);
    refused("format", { type: "string", enum: ["html"] }, /allows no/u);
    refused("format", { type: "string", maxLenght: 3 }, /Unknown configuration schema member/u);
    refused("limit", { type: "integer", enum: [200] }, /every "enum" value/u);
    refused("format", { type: "string", minLength: 9 }, /every "enum" value/u);
    assert.equal(publish({ "acme.notes": { settings: { limit: { type: "integer", maximum: 50 } } } }).outcome, "published");
    // Only the choices the combined limits accept are left to offer.
    const { schemas, contradictions } = mergeConfigurationSchemas({ "acme.notes": notes }, { "acme.notes": { settings: { format: { type: "string", minLength: 6 } } } });
    assert.deepEqual([contradictions, schemas["acme.notes"]!.settings.format!.enum], [[], ["markdown", "summary"]]);
    // So are those of a setting only one of the two schemas declares.
    const days = { settings: { days: { type: "integer", enum: [7, 30], minimum: 30 } } } satisfies PluginConfigurationSchema;
    for (const [manifests, bases] of [[{ "acme.days": days }, {}], [{}, { "acme.days": days }], [{ "acme.days": days }, { "acme.days": { settings: {} } }], [{ "acme.days": { settings: {} } }, { "acme.days": days }]] as const) {
      assert.deepEqual(mergeConfigurationSchemas(manifests, bases).schemas["acme.days"]!.settings.days!.enum, [30]);
    }
    assert.deepEqual(days.settings.days.enum, [7, 30], "the declared schema stays as it was");
    const stale = { "acme.days": { settings: { days: { type: "integer", enum: [7], minimum: 30 } } } } satisfies Record<string, PluginConfigurationSchema>;
    assert.deepEqual(mergeConfigurationSchemas({}, stale).schemas, stale, "an impossible older base schema stays as published");
  });

  it("validates base values and personal values against the manifest schema", () => {
    const invalidBase = publish({}, { id: "base", name: "Team base", plugins: { "acme.notes": { enabled: true, settings: { limit: 101 } } } });
    assert.equal(invalidBase.outcome, "invalid");
    const update = updatePersonalConfiguration({
      targetBase: base(1, { "acme.notes": { enabled: true, settings: { ceiling: 10 } } }),
      currentPersonal: emptyPersonalState(),
      request: { expectedRevision: 0, layers: personal({ "acme.notes": { enabled: true, settings: { limit: 11 } } }).layers },
      now: "2026-12-22T10:00:00Z",
      manifestSchemas: { "acme.notes": notes },
    });
    assert.equal(update.outcome, "invalid");
    assert.equal(update.conflicts[0]!.code, "constraint_violation");
    assert.equal(update.conflicts[0]!.relatedSetting, "ceiling");
  });

  it("skips rollback snapshots an upgraded plugin no longer accepts, and isolates the plugin when none is left", () => {
    const target = base(2, { "acme.notes": { enabled: true, settings: { limit: 10 } }, "acme.other": { enabled: true, settings: { a: true } } });
    const layers = personal({ "acme.notes": { enabled: true, settings: { limit: 90 } }, "acme.other": { enabled: true, settings: { a: false } } });
    const snapshot = (baseRevision: number, settings: Record<string, unknown>, schemas: BaseConfigurationRevision["schemas"] = {}) => {
      const saved = base(baseRevision, { "acme.notes": { enabled: true, settings } }, schemas);
      const resolved = resolveEffectiveConfiguration({ base: saved, personal: emptyPersonalState() });
      assert.equal(resolved.outcome, "valid");
      return { effective: resolved.effective, base: saved };
    };
    const upgraded = { "acme.notes": { settings: { limit: { type: "integer", maximum: 50 } } } } satisfies Record<string, PluginConfigurationSchema>;
    const evaluate = (rollbackSnapshots: ReturnType<typeof snapshot>[], manifestSchemas: Record<string, PluginConfigurationSchema> = upgraded, targetBase = target) =>
      evaluateSessionConfiguration({ targetBase, latestBase: targetBase, personal: layers, lastValidBase: targetBase, rollbackSnapshots, manifestSchemas });

    const older = evaluate([snapshot(2, { limit: 90 }), snapshot(1, { limit: 40 })]);
    assert.equal(older.rolledBack, true);
    assert.equal(older.activeBaseRevision, 1);
    assert.equal(older.effective.plugins["acme.notes"]!.settings.limit, 40);

    // The empty first revision predates the plugin, so it is no rollback for it.
    const isolated = evaluate([snapshot(2, { limit: 90 }), { effective: { baseRevision: 0, personalRevision: 0, plugins: {} }, base: emptyBaseRevision() }]);
    assert.equal(isolated.rolledBack, true);
    assert.equal(isolated.activeBaseRevision, 2);
    assert.deepEqual(isolated.effective.plugins["acme.notes"]!.settings, { limit: 10 });
    assert.equal(isolated.effective.plugins["acme.notes"]!.enabled, true);
    assert.equal(isolated.effective.plugins["acme.notes"]!.provenance.settings.limit!.layerKind, "base");
    assert.deepEqual(isolated.effective.plugins["acme.other"]!.settings, { a: false }, "another plugin keeps its personal settings");
    assert.equal(isolated.conflicts[0]!.setting, "limit");
    assertSchema("EffectiveConfiguration", isolated.effective);

    // The base entry fails the upgraded schema too, so the plugin stops with no settings.
    const stopped = evaluate([snapshot(2, { limit: 90 })], { "acme.notes": { settings: { limit: { type: "integer", maximum: 5 } } } });
    assert.equal(stopped.effective.plugins["acme.notes"]!.enabled, false);
    assert.deepEqual(stopped.effective.plugins["acme.notes"]!.settings, {});
    assert.equal(stopped.effective.plugins["acme.other"]!.enabled, true);
    assertSchema("EffectiveConfiguration", stopped.effective);

    // An older pinned base whose schema the upgraded manifest contradicts affects only that plugin.
    // Its own snapshot sets no value for the setting, and is no rollback either.
    const textLimit = { "acme.notes": { settings: { limit: { type: "string" } } } } satisfies BaseConfigurationRevision["schemas"];
    const contradictory = evaluate([snapshot(2, {}, textLimit)], upgraded, { ...target, schemas: textLimit });
    assert.equal(contradictory.effective.plugins["acme.notes"]!.enabled, false);
    assert.equal(contradictory.conflicts[0]!.code, "invalid_schema");
    assert.equal(contradictory.effective.plugins["acme.other"]!.enabled, true);
  });
});

describe("what an owner decides, applied to a person", () => {
  const notes: PluginConfigurationSchema = {
    settings: { format: { type: "string", enum: ["plain", "rich"] }, limit: { type: "integer" }, ceiling: { type: "integer" }, name: { type: "string", own: true } },
    constraints: [{ kind: "lte", setting: "limit", limitSetting: "ceiling" }],
  };
  const manifestSchemas: Readonly<Record<string, PluginConfigurationSchema>> = { "example.notes": notes, "example.links": { settings: { label: { type: "string", maxLength: 20 } } } };
  type Plugins = ConfigurationLayer["plugins"];
  const team = (revision: number, plugins: Plugins, more: Partial<BaseConfigurationRevision> = {}): BaseConfigurationRevision => ({ ...emptyBaseRevision(), revision, layer: { id: BASE_LAYER_ID, name: "Team base", plugins }, ...more });
  const mine = (plugins: Plugins) => ({ revision: 1, updatedAt: null, layers: [{ id: "personal", name: "Personal", plugins }] });
  const evaluate = (targetBase: BaseConfigurationRevision, plugins: Plugins, more: Partial<Parameters<typeof evaluateSessionConfiguration>[0]> = {}) => {
    const evaluated = evaluateSessionConfiguration({ targetBase, latestBase: targetBase, personal: mine(plugins), manifestSchemas, ...more });
    assertSchema("EffectiveConfiguration", evaluated.effective);
    /** Each plugin as whether it is on, its settings and which of those are the person's own. */
    const seen = Object.fromEntries(Object.values(evaluated.effective.plugins).map(({ pluginId, enabled, settings, provenance }) => [pluginId, [enabled, settings, Object.keys(settings).filter((key) => provenance.settings[key]!.layerKind === "personal")]]));
    return { ...evaluated, seen };
  };
  const required = { "example.notes": { settings: ["name"], first: false } };
  /** What a save of theirs with the next revision refuses, so that the person stays on the one before. */
  const long = { "example.links": { enabled: true, settings: { label: "Longer than the team allows" } } };
  const shorter = { "example.links": { settings: { label: { type: "string", maxLength: 10 } } } } satisfies BaseConfigurationRevision["schemas"];
  const wide = { ...manifestSchemas, "example.links": { settings: { label: { type: "string" } } } } satisfies Record<string, PluginConfigurationSchema>;
  const rolledBack = (before: BaseConfigurationRevision, latest: BaseConfigurationRevision, plugins: Plugins) => {
    const evaluated = evaluate({ ...latest, schemas: shorter }, { ...long, ...plugins }, { lastValidBase: before, manifestSchemas: wide });
    assert.deepEqual([evaluated.rolledBack, evaluated.activeBaseRevision, evaluated.conflicts.map(({ pluginId }) => pluginId)], [true, before.revision, ["example.links"]]);
    return evaluated.seen["example.notes"];
  };

  it("keeps a required plugin on, and a person's own choice for when it is not required any more", () => {
    const off = { "example.notes": { enabled: false, settings: { name: "Ana" } } };
    for (const plugins of [{}, { "example.notes": { enabled: false } }]) {
      const { seen, conflicts, effective } = evaluate(team(1, plugins, { required }), off);
      assert.deepEqual([seen["example.notes"], conflicts], [[true, { name: "Ana" }, ["name"]], []]);
      assert.deepEqual(effective.plugins["example.notes"]!.provenance.enabled, { layerId: "base", layerName: "Team base", layerKind: "base", revision: 1 });
      assert.deepEqual(evaluate(team(1, plugins, { required }), {}).seen["example.notes"], [true, {}, []]);
      assert.deepEqual(evaluate(team(2, plugins), off).seen["example.notes"], [false, { name: "Ana" }, ["name"]]);
    }
  });

  it("holds a locked setting to the team's value, and a person's own for when the lock is lifted", () => {
    const plugins = { "example.notes": { enabled: true, settings: { format: "plain", limit: 5 } } };
    const locked = { "example.notes": ["format", "ceiling"] };
    const own = (format: string) => ({ "example.notes": { enabled: true, settings: { format, ceiling: 1, limit: 7 } } });
    const { seen, conflicts, rolledBack: back } = evaluate(team(1, plugins, { locked }), own("rich"));
    assert.deepEqual([seen["example.notes"], conflicts, back], [[true, { format: "plain", limit: 7 }, ["limit"]], [], false], "the team has no value for one of them, and neither has the person");
    assert.deepEqual(evaluate(team(1, plugins, { locked }), own("html")).conflicts, [], "a value that is not used is no conflict");
    assert.deepEqual(evaluate(team(2, plugins), { "example.notes": { enabled: true, settings: { format: "rich" } } }).seen["example.notes"], [true, { format: "rich", limit: 5 }, ["format"]]);
    // A plugin ID can be a name that every object has.
    assert.deepEqual(evaluate(team(1, plugins, { locked }), { constructor: { enabled: true, settings: { a: 1 } } }).seen.constructor, [true, { a: 1 }, ["a"]]);
  });

  it("applies the latest decisions to a person whose configuration is rolled back", () => {
    const before = team(1, { "example.notes": { enabled: true, settings: { format: "plain", limit: 5 } } });
    const off = { "example.notes": { enabled: false, settings: { format: "rich", name: "Ana" } } };
    const now = { "example.notes": { enabled: true, settings: { format: "plain", limit: 50 } } };
    assert.deepEqual(rolledBack(before, team(2, now), off), [false, { format: "rich", limit: 5, name: "Ana" }, ["format", "name"]]);
    assert.deepEqual(rolledBack(before, team(2, now, { required, locked: { "example.notes": ["format"] } }), off), [true, { format: "plain", limit: 5, name: "Ana" }, ["name"]]);
    assert.deepEqual(rolledBack(before, team(2, now, { locked: { "example.notes": ["limit"] } }), off), [false, { format: "rich", limit: 50, name: "Ana" }, ["format", "name"]], "the value is the latest one");
    // What only the earlier revision required and locked does not hold any more.
    assert.deepEqual(rolledBack({ ...before, required, locked: { "example.notes": ["format"] } }, team(2, now), off), [false, { format: "rich", limit: 5, name: "Ana" }, ["format", "name"]]);
    assert.deepEqual(rolledBack(emptyBaseRevision(), team(2, now, { required }), {}), [true, { format: "plain", limit: 50 }, []], "a plugin that is new to the person comes with the team's settings");
  });

  it("never combines a locked value with an earlier one that a rule refuses beside it", () => {
    const before = team(1, { "example.notes": { enabled: true, settings: { limit: 5, ceiling: 100 } } });
    const own = { "example.notes": { enabled: true, settings: { limit: 40, format: "rich" } } };
    const next = (ceiling: number) => team(2, { "example.notes": { enabled: true, settings: { limit: 3, ceiling } } }, { locked: { "example.notes": ["ceiling"] } });
    assert.deepEqual(rolledBack(before, next(50), own), [true, { limit: 40, format: "rich", ceiling: 50 }, ["limit", "format"]]);
    const evaluated = evaluate(next(10), own, { lastValidBase: before });
    assert.deepEqual([evaluated.seen["example.notes"], evaluated.conflicts.map(({ setting }) => setting)], [[true, { limit: 3, ceiling: 10 }, []], ["limit"]]);
  });

  it("takes no saved configuration that hides what a person chose beneath a lock", () => {
    // The lock hid a value that is refused once it is lifted.
    const own = { "example.notes": { enabled: false, settings: { format: "html" } }, "example.links": { enabled: true, settings: { label: "Mine" } } };
    const plugins = { "example.notes": { enabled: true, settings: { format: "plain" } }, "example.links": { enabled: false } };
    const saved = team(1, plugins, { required, locked: { "example.notes": ["format"] } });
    const { effective } = evaluate(saved, own);
    const lifted = evaluate(team(2, plugins), own, { lastValidBase: saved, rollbackSnapshots: [{ effective, base: saved }] });
    assert.deepEqual([lifted.activeBaseRevision, lifted.conflicts.map(({ setting }) => setting)], [2, ["format"]]);
    assert.deepEqual(lifted.seen, { "example.notes": [true, { format: "plain" }, []], "example.links": [true, { label: "Mine" }, ["label"]] });
    // The same with a schema that the team alone wrote.
    const schemas = { "example.notes": { settings: { format: notes.settings.format! } } };
    const [first, second] = [{ ...saved, schemas }, { ...team(2, plugins), schemas }];
    const without = { manifestSchemas: {} };
    const again = evaluate(second, own, { lastValidBase: first, rollbackSnapshots: [{ effective: evaluate(first, own, without).effective, base: first }], ...without });
    assert.deepEqual(again.seen, lifted.seen, "and nobody loses the settings of the other plugins");
  });

  it("keeps a required plugin on without settings when its version accepts neither the person's nor the team's", () => {
    const narrow = { "example.notes": { settings: { limit: { type: "integer", maximum: 1 } } } } satisfies Record<string, PluginConfigurationSchema>;
    const { seen, rolledBack: back } = evaluate(team(1, { "example.notes": { enabled: true, settings: { limit: 5 } } }, { required, locked: { "example.notes": ["limit"] } }), {}, { manifestSchemas: narrow });
    assert.deepEqual([seen["example.notes"], back], [[true, {}, []], true]);
  });
});

describe("what an owner decides beside the base layer", () => {
  const manifestSchemas = { "example.identity": identity, "example.trackers": trackers, "example.notes": { settings: { format: { type: "string" } } } } satisfies Record<string, PluginConfigurationSchema>;
  // `example.theme` declares no settings, and is installed all the same.
  const installed = [...Object.keys(manifestSchemas), "example.theme"];
  const layer: ConfigurationLayer = { id: BASE_LAYER_ID, name: "Team base", plugins: { "example.notes": { enabled: true, settings: { format: "plain" } } } };
  const publish = (current: BaseConfigurationRevision, request: Record<string, unknown>) => {
    const complete = { expectedRevision: current.revision, layer, ...request };
    const result = publishBaseRevision({ current, request: complete, publisher: owner, now: "2026-12-27T10:00:00Z", manifestSchemas, installed });
    if (result.outcome === "published") {
      assertSchema("PublishBaseRequest", complete);
      assertSchema("BaseConfigurationRevision", result.base);
    } else for (const conflict of result.conflicts) assertSchema("ConfigurationConflict", conflict);
    return result;
  };
  const decisions = {
    required: { "example.identity": { settings: ["name", "defaultEmail"], first: true }, "example.theme": { settings: [], first: false } },
    locked: { "example.notes": ["format"] },
    owner: { "example.trackers": { project: "KIR", retries: 3 } },
  };
  const first = publish(emptyBaseRevision(), decisions);
  assert.ok(first.outcome === "published");

  it("reads the same for a person who is no service owner, without the values of owner settings", () => {
    for (const serviceOwner of [true, false]) assertSchema("BaseConfigurationRevision", visibleBaseRevision(decidedBase, serviceOwner));
  });

  it("keeps each decision that a publish leaves out, and clears one that it gives as null", () => {
    const { required, locked, owner: values } = first.base;
    assert.deepEqual({ required, locked, owner: values }, decisions);
    const kept = publish(first.base, { summary: "Published by a client that knows none of them" });
    assert.ok(kept.outcome === "published");
    assert.deepEqual({ ...kept.base, revision: 1, summary: first.base.summary }, first.base);
    const cleared = publish(kept.base, { required: null, owner: null, locked: { "example.notes": [] } });
    assert.ok(cleared.outcome === "published");
    assert.deepEqual([Object.keys(cleared.base).filter((member) => member in decisions), cleared.base.locked], [["locked"], { "example.notes": [] }]);
  });

  it("refuses a decision that the installed plugins do not accept, and says which", () => {
    for (const [request, at, message] of [
      [{ required: { "example.gone": { settings: [], first: false } } }, { decision: "required", pluginId: "example.gone" }, /not installed/u],
      [{ required: { "example.notes": { settings: ["format"], first: false } } }, { decision: "required", pluginId: "example.notes", setting: "format" }, /not each person's own/u],
      [{ required: { "example.identity": { settings: ["surname"], first: false } } }, { decision: "required", pluginId: "example.identity", setting: "surname" }, /not each person's own/u],
      [{ required: { "example.identity": { settings: ["name", "name"], first: false } } }, { decision: "required", pluginId: "example.identity" }, /each once/u],
      [{ required: { "example.identity": { settings: ["name"] } } }, { decision: "required", pluginId: "example.identity" }, /true or false/u],
      [{ required: [] }, { decision: "required" }, /keyed by plugin ID/u],
      [{ locked: { "example.gone": [] } }, { decision: "locked", pluginId: "example.gone" }, /not installed/u],
      [{ locked: { "example.identity": ["name"] } }, { decision: "locked", pluginId: "example.identity", setting: "name" }, /cannot lock it/u],
      [{ locked: { "example.notes": "format" } }, { decision: "locked", pluginId: "example.notes" }, /each once/u],
      [{ owner: { "example.trackers": { project: "K" } } }, { decision: "owner", pluginId: "example.trackers", setting: "project" }, /at least 2 characters/u],
      [{ owner: { "example.trackers": { token: "KIR" } } }, { decision: "owner", pluginId: "example.trackers", setting: "token" }, /no owner setting/u],
      [{ owner: { "example.trackers": [] } }, { decision: "owner", pluginId: "example.trackers" }, /keyed by setting name/u],
      [{ layer: { ...layer, plugins: { "example.identity": { enabled: true, settings: { name: "Everyone" } } } } }, { pluginId: "example.identity", setting: "name" }, /cannot set it/u],
    ] as const) {
      const refused = publish(first.base, request);
      assert.ok(refused.outcome === "invalid", JSON.stringify(request));
      assert.equal(refused.keptRevision, 1);
      const [{ code, layerId, layerName, layerKind, message: said, ...where }, ...more] = refused.conflicts as [(typeof refused.conflicts)[number]];
      assert.deepEqual([code, where, more], ["invalid_schema", at, []], JSON.stringify(request));
      assert.match(said, message);
    }
  });

  it("finds what a new version of a plugin leaves invalid", () => {
    const { name: _name, ...settings } = identity.settings;
    const next = { ...manifestSchemas, "example.identity": { settings: { ...settings, defaultEmail: { type: "string" } } }, "example.notes": { settings: { format: { type: "string", own: true } } }, "example.trackers": { settings: {}, ownerSettings: { project: { type: "integer" } } } } satisfies Record<string, PluginConfigurationSchema>;
    assert.deepEqual(teamBaseConflicts(first.base, { manifestSchemas, installed }), []);
    assert.deepEqual(
      teamBaseConflicts(first.base, { manifestSchemas: next, installed }).map(({ decision, pluginId, setting }) => `${decision ?? "layer"} ${pluginId}.${setting}`),
      ["required example.identity.name", "required example.identity.defaultEmail", "locked example.notes.format", "owner example.trackers.project", "owner example.trackers.retries", "layer example.notes.format"],
    );
    // A schema that contradicts one plugin hides nothing about another.
    const contradicted = { ...first.base, schemas: { "example.trackers": { settings: { trackers: { type: "string" } } } } } satisfies BaseConfigurationRevision;
    const both = { ...manifestSchemas, "example.identity": next["example.identity"] };
    assert.deepEqual(teamBaseConflicts(contradicted, { manifestSchemas: both, installed }).map(({ pluginId, setting }) => `${pluginId}.${setting}`), ["example.trackers.trackers", "example.identity.name", "example.identity.defaultEmail"]);
    // A value that a tightened schema refuses is found in the same check, beside what the owner decides.
    const narrower = { ...manifestSchemas, "example.notes": { settings: { format: { type: "string", enum: ["markdown"] } } } } satisfies Record<string, PluginConfigurationSchema>;
    assert.deepEqual(teamBaseConflicts(first.base, { manifestSchemas: narrower, installed: installed.filter((pluginId) => pluginId !== "example.theme") }).map(({ code, decision, pluginId }) => [code, decision, pluginId]), [["invalid_setting_value", undefined, "example.notes"], ["invalid_schema", "required", "example.theme"]]);
  });
});
