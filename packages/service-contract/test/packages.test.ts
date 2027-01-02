// Verifies the plugin package JSON Schema 2020-12 contract and pure rules: manifest compatibility,
// lifecycle script detection, dependency & cycle validation, single-pin upgrades & offline/never-reported
// Agent refusals, removal refusals, fresh trust assessment on runtime changes, startup validation,
// and host operation input and access checks.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";

import {
  assessTrustChange,
  checkManifestCompatibility,
  checkPinCompatibility,
  checkPluginRemoval,
  describeBackendExposure,
  declaresHostOperation,
  hasHostOperationAccess,
  pluginRelease,
  validateDependencyGraph,
  validateHostOperationRequest,
  validateInstalledSet,
  validatePluginManifest,
} from "../src/index.ts";
import type { ControllerModel, InstalledPackageState, Runtime } from "../src/index.ts";

const SCHEMA_FILE = fileURLToPath(new URL("../../../docs/specifications/plugin-packages.schema.v1.json", import.meta.url));
const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8")) as { readonly $id: string };
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(schema);
// The manifest's `configuration` is the layered configuration contract's own schema.
ajv.addSchema(JSON.parse(readFileSync(fileURLToPath(new URL("../../../docs/specifications/layered-configuration.schema.v1.json", import.meta.url)), "utf8")));

const assertSchema = (definition: string, value: unknown): void => {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  assert.ok(validate, `schema definition ${definition} must exist`);
  assert.ok(validate(value), `${definition} rejected ${JSON.stringify(value)}: ${JSON.stringify(validate.errors)}`);
};

const controllerRuntime: Runtime = {
  platform: "linux",
  arch: "x64",
  node: "26.14.0",
  kiroshi: "1.0.0",
  hostApi: "1.2.0",
  backendContracts: ["1.0"],
};

const validPkg = (overrides: Record<string, unknown> = {}) => ({
  name: "@example/notes",
  version: "1.0.0",
  engines: { node: ">=26.0.0" },
  os: ["linux", "darwin"],
  cpu: ["x64", "arm64"],
  scripts: { postinstall: "echo should-never-run" },
  kiroshi: {
    pluginId: "example.notes",
    hostApi: "^1.0.0",
    access: { required: ["state.read"], optional: ["state.write"] },
    backend: {
      runtime: "javascript",
      module: "dist/backend.mjs",
      backendContract: "1.0",
      operations: [
        {
          name: "example.notes/v1/echo",
          input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
          result: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"], additionalProperties: false },
          access: ["state.read"],
          thread: "none",
        },
      ],
    },
  },
  ...overrides,
});

describe("plugin package schema and rules", () => {
  it("compiles as strict JSON Schema 2020-12 and validates manifest, trust and startup records", () => {
    const pkg = validPkg();
    assertSchema("KiroshiManifest", pkg.kiroshi);
    assertSchema("PackageSourceDescriptor", {
      kind: "private-registry",
      registryUrl: "https://registry.internal.invalid",
      packageName: "@example/notes",
      version: "1.0.0",
    });
    assertSchema("PackageSourceDescriptor", { kind: "github-organization", organization: "acme-robotics", packageName: "@acme-robotics/notes", version: "1.0.0" });
    assertSchema("TrustRecord", {
      pluginId: "example.notes",
      version: "1.0.0",
      integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      runtime: "javascript",
      hasFrontend: false,
      trustedBy: "user-ana",
      trustedAt: "2026-12-20T00:00:00Z",
      runtimeChanged: false,
      revokedAt: null,
      revokedBy: null,
    });
    assertSchema("StartupValidationResult", {
      ok: true,
      validatedPlugins: ["example.notes"],
      activatedTargets: [],
      issues: [],
    });
  });

  it("validates manifests, combines locked dependency os/cpu constraints, detects lifecycle scripts, and rejects bad manifests", () => {
    const ok = validatePluginManifest(validPkg(), [
      { name: "native-helper", version: "1.0.0", os: ["linux"], cpu: ["x64"], scripts: { install: "node evil.js" } },
    ]);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.manifest.requirements.os, ["linux"]);
    assert.deepEqual(ok.manifest.requirements.cpu, ["x64"]);
    assert.deepEqual(ok.manifest.lifecycleScriptsDetected, ["native-helper:install", "postinstall"]);
    assert.equal(ok.manifest.release?.operations.length, 1);

    // Rejects missing entry point.
    const noEntry = validatePluginManifest({
      name: "@example/empty",
      version: "1.0.0",
      kiroshi: { pluginId: "example.empty", hostApi: "^1.0.0" },
    });
    assert.equal(noEntry.ok, false);

    // Rejects path traversal in backend/frontend module paths.
    const traversal = validatePluginManifest({
      name: "@example/bad",
      version: "1.0.0",
      kiroshi: {
        pluginId: "example.bad",
        hostApi: "^1.0.0",
        backend: { runtime: "wasm", module: "../escape.wasm", backendContract: "1.0", operations: [] },
      },
    });
    assert.equal(traversal.ok, false);

    // Rejects operation requiring undeclared access or belonging to another plugin.
    const undeclared = validatePluginManifest({
      name: "@example/bad",
      version: "1.0.0",
      kiroshi: {
        pluginId: "example.bad",
        hostApi: "^1.0.0",
        access: { required: ["state.read"] },
        backend: {
          runtime: "javascript",
          module: "index.mjs",
          backendContract: "1.0",
          operations: [
            { name: "other.plugin/v1/op", input: {}, result: {}, access: ["state.write"], thread: "none" },
          ],
        },
      },
    });
    assert.equal(undeclared.ok, false);
    assert.ok(undeclared.issues.some((i) => i.message.includes("does not belong")));
    assert.ok(undeclared.issues.some((i) => i.message.includes("undeclared access")));
  });

  it("detects missing dependencies, unsatisfied ranges, and dependency cycles", () => {
    const missing = validateDependencyGraph([
      { pluginId: "a", version: "1.0.0", dependencies: { b: "^1.0.0" } },
    ]);
    assert.equal(missing.ok, false);
    assert.equal(missing.issues[0]?.code, "missing_dependency");

    const mismatched = validateDependencyGraph([
      { pluginId: "a", version: "1.0.0", dependencies: { b: "^2.0.0" } },
      { pluginId: "b", version: "1.4.0", dependencies: {} },
    ]);
    assert.equal(mismatched.ok, false);
    assert.equal(mismatched.issues[0]?.code, "incompatible_dependency");

    const cyclic = validateDependencyGraph([
      { pluginId: "a", version: "1.0.0", dependencies: { b: "^1.0.0" } },
      { pluginId: "b", version: "1.0.0", dependencies: { c: "^1.0.0" } },
      { pluginId: "c", version: "1.0.0", dependencies: { a: "^1.0.0" } },
    ]);
    assert.equal(cyclic.ok, false);
    assert.equal(cyclic.issues[0]?.code, "dependency_cycle");
    assert.deepEqual([...cyclic.issues[0]!.affected].sort(), ["a", "b", "c"]);
  });

  it("checks single-pin upgrades against assigned connected, offline and never-reported Agents and blocks incompatible removals", () => {
    const v1 = validatePluginManifest(validPkg({ version: "1.0.0", os: ["linux", "darwin"] }));
    const v2LinuxOnly = validatePluginManifest(validPkg({ version: "2.0.0", os: ["linux"] }));
    assert.ok(v1.ok);
    assert.ok(v2LinuxOnly.ok);

    const modelWithOfflineMac: ControllerModel = {
      revision: 1,
      owners: ["ana"],
      controller: { runtime: controllerRuntime, reach: ["controller"], active: [] },
      confirmedReach: {},
      plugins: [{ pluginId: "example.notes", version: "1.0.0", releases: [v1.manifest.release!] }],
      policies: [{ name: "team", plugins: ["example.notes"] }],
      bindings: [{ id: "team:agent:agent-mac", policy: "team", selector: { kind: "agent", agentId: "agent-mac" } }],
      agents: [
        {
          agentId: "agent-mac",
          state: "approved",
          server: { environmentId: "env-mac", label: "Mac", platform: "darwin" },
          tags: [],
          connected: false, // OFFLINE!
          reconciled: false,
          serverState: "confirmed",
          runtime: { ...controllerRuntime, platform: "darwin", arch: "arm64" },
          reach: ["agent"],
          active: [{ pluginId: "example.notes", version: "1.0.0" }],
        },
      ],
      pairings: [],
      sessions: [],
    };

    const offlineRefusal = checkPinCompatibility({
      controllerRuntime,
      installed: [{ pluginId: "example.notes", version: "1.0.0", dependencies: {} }],
      candidate: v2LinuxOnly.manifest,
      controllerModel: modelWithOfflineMac,
    });
    assert.equal(offlineRefusal.ok, false);
    assert.equal(offlineRefusal.error.code, "refused");
    if ("reason" in offlineRefusal.error && "names" in offlineRefusal.error) {
      assert.equal(offlineRefusal.error.reason, "incompatible_upgrade");
      assert.deepEqual(offlineRefusal.error.names, ["agent-mac"]);
    } else {
      assert.fail("expected RefusedError");
    }

    // Never-reported Agent runtime refuses with runtime_unknown.
    const { runtime: _omitRuntime, ...agentWithoutRuntime } = modelWithOfflineMac.agents[0]!;
    const modelUnknown: ControllerModel = {
      ...modelWithOfflineMac,
      agents: [agentWithoutRuntime],
    };
    const unknownRefusal = checkPinCompatibility({
      controllerRuntime,
      installed: [{ pluginId: "example.notes", version: "1.0.0", dependencies: {} }],
      candidate: v2LinuxOnly.manifest,
      controllerModel: modelUnknown,
    });
    assert.equal(unknownRefusal.ok, false);
    if ("reason" in unknownRefusal.error && "names" in unknownRefusal.error) {
      assert.equal(unknownRefusal.error.reason, "runtime_unknown");
      assert.deepEqual(unknownRefusal.error.names, ["agent-mac"]);
    } else {
      assert.fail("expected RefusedError");
    }

    // An upgrade without a backend runs no code, so each target that reported its host API can take it.
    const frontendOnlyV2 = validatePluginManifest({
      name: "@example/notes",
      version: "2.0.0",
      kiroshi: {
        pluginId: "example.notes",
        hostApi: "^1.0.0",
        frontend: { module: "ui.mjs" },
      },
    });
    assert.ok(frontendOnlyV2.ok);
    const withoutBackend = (model: typeof modelWithOfflineMac) =>
      checkPinCompatibility({ controllerRuntime, installed: [{ pluginId: "example.notes", version: "1.0.0", dependencies: {} }], candidate: frontendOnlyV2.manifest, controllerModel: model });
    assert.deepEqual(withoutBackend(modelWithOfflineMac), { ok: true });
    const neverReported = withoutBackend(modelUnknown);
    assert.ok(!neverReported.ok && "names" in neverReported.error);
    assert.deepEqual([neverReported.error.reason, neverReported.error.names], ["runtime_unknown", ["agent-mac"]]);

    // Removal refused when in policy or depended on by another plugin.
    const inPolicy = checkPluginRemoval({
      pluginId: "example.notes",
      installed: [{ pluginId: "example.notes", version: "1.0.0", dependencies: {} }],
      policies: [{ name: "team", plugins: ["example.notes"] }],
    });
    assert.equal(inPolicy.ok, false);
    if ("reason" in inPolicy.error && "names" in inPolicy.error) {
      assert.equal(inPolicy.error.reason, "plugin_in_policy");
      assert.deepEqual(inPolicy.error.names, ["team"]);
    } else {
      assert.fail("expected RefusedError");
    }

    const dependedOn = checkPluginRemoval({
      pluginId: "example.notes",
      installed: [
        { pluginId: "example.notes", version: "1.0.0", dependencies: {} },
        { pluginId: "example.consumer", version: "1.0.0", dependencies: { "example.notes": "^1.0.0" } },
      ],
      policies: [],
    });
    assert.equal(dependedOn.ok, false);
    if ("names" in dependedOn.error) {
      assert.deepEqual(dependedOn.error.names, ["example.consumer"]);
    } else {
      assert.fail("expected RefusedError");
    }
  });

  it("flags fresh trust on runtime changes, describes OS account vs Wasm exposure, and validates startup set", () => {
    const wasmPkg = validatePluginManifest(
      validPkg({
        version: "1.0.0",
        kiroshi: {
          ...validPkg().kiroshi,
          backend: { ...validPkg().kiroshi.backend, runtime: "wasm", module: "backend.wasm" },
        },
      }),
    );
    const jsPkg = validatePluginManifest(validPkg({ version: "1.1.0" }));
    assert.ok(wasmPkg.ok);
    assert.ok(jsPkg.ok);

    const trustChange = assessTrustChange(wasmPkg.manifest, jsPkg.manifest);
    assert.equal(trustChange.requiresFreshTrust, true);
    assert.equal(trustChange.runtimeChanged, true);
    assert.equal(trustChange.previousRuntime, "wasm");
    assert.equal(trustChange.nextRuntime, "javascript");

    assert.equal(describeBackendExposure("wasm", ["controller", "agent"]).kind, "host-operations");
    assert.deepEqual(describeBackendExposure("javascript", ["controller", "agent"]).stores, ["controller", "agent"]);

    const entry: InstalledPackageState = {
      pluginId: "example.notes",
      version: "1.0.0",
      dependencies: {},
      manifest: wasmPkg.manifest,
      integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      packages: [{ name: "@example/notes", version: "1.0.0", integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==" }],
      trust: {
        pluginId: "example.notes",
        version: "1.0.0",
        integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
        runtime: "wasm",
        hasFrontend: false,
        trustedBy: "ana",
        trustedAt: "2026-12-20T00:00:00Z",
        runtimeChanged: false,
        revokedAt: null,
        revokedBy: null,
      },
    };

    const okStartup = validateInstalledSet({ installed: [entry], controllerRuntime, verifyPackageRef: () => "ok" });
    assertSchema("StartupValidationResult", okStartup);
    assert.equal(okStartup.ok, true);
    assert.deepEqual(okStartup.activatedTargets, []);

    const tamperedStartup = validateInstalledSet({ installed: [entry], controllerRuntime, verifyPackageRef: () => "integrity_mismatch" });
    assertSchema("StartupValidationResult", tamperedStartup);
    assert.equal(tamperedStartup.ok, false);
    assert.equal(tamperedStartup.issues[0]?.code, "integrity_mismatch");
  });

  it("requires the declared operation even when the input is malformed", () => {
    for (const input of [{}, []]) {
      assert.equal(declaresHostOperation("thread.read", input, []), false);
      assert.equal(declaresHostOperation("thread.read", input, ["thread.read"]), true);
      assert.equal(declaresHostOperation("shared.list", input, ["shared.read"]), true);
      assert.equal(declaresHostOperation("shared.delete", input, ["shared.read"]), false);
      assert.equal(declaresHostOperation("shared.delete", input, ["shared.write"]), true);
    }
    for (const input of [{}, [], { connection: "", operation: "" }, { connection: "bad name", operation: "bad name" }]) {
      assert.equal(declaresHostOperation("connection.call", input, []), false);
      assert.equal(declaresHostOperation("connection.call", input, ["connection.call:issues"]), true);
      assert.equal(validateHostOperationRequest("connection.call", input, "1.6").ok, false);
      assert.equal(declaresHostOperation("plugin.invoke", input, []), false);
      assert.equal(declaresHostOperation("plugin.invoke", input, ["plugin.invoke:example.notes"]), true);
      assert.equal(validateHostOperationRequest("plugin.invoke", input, "1.6").ok, false);
    }
    assert.equal(declaresHostOperation("connection.call", { connection: "other" }, ["connection.call:issues"]), false);
    assert.equal(declaresHostOperation("connection.call", { connection: "issues" }, ["connection.call:issues"]), true);
    assert.equal(declaresHostOperation("plugin.invoke", { operation: "example.notes/v1/add" }, ["plugin.invoke:example.other"]), false);
  });

  it("validates host operation request inputs and access matching", () => {
    const readOk = validateHostOperationRequest("state.read", { key: "prefs" }, "1.5");
    assert.equal(readOk.ok, true);
    assert.equal(readOk.requiredAccess, "state.read");

    const connOk = validateHostOperationRequest("connection.call", { connection: "issues", action: "list" }, "1.5");
    assert.equal(connOk.ok, true);
    assert.equal(connOk.requiredAccess, "connection.call:issues");
    assert.equal(hasHostOperationAccess(connOk.requiredAccess, ["connection.call:issues"]), true);
    assert.equal(hasHostOperationAccess(connOk.requiredAccess, ["connection.call"]), true);
    assert.equal(hasHostOperationAccess(connOk.requiredAccess, ["connection.call:other"]), false);

    const config = validateHostOperationRequest("config.read", {}, "1.5");
    assert.deepEqual(config, { ok: true, operation: "config.read", requiredAccess: "config.read" });
    for (const input of [{ key: "limit" }, [], null, "all"]) assert.equal(validateHostOperationRequest("config.read", input, "1.5").ok, false, JSON.stringify(input));

    assert.equal(validateHostOperationRequest("state.read", { key: "" }, "1.5").ok, false);

    // From 1.6 each value names its owner, and a value never has a silent one.
    for (const owner of ["thread", "team", "person"]) {
      assert.deepEqual(validateHostOperationRequest("state.read", { owner, key: "a" }, "1.6"), { ok: true, operation: "state.read", requiredAccess: "state.read" });
      assert.equal(validateHostOperationRequest("state.write", { owner, key: "a", value: null }, "1.6").ok, true);
    }
    for (const input of [{ key: "a" }, { owner: "user", key: "a" }, { owner: "thread", key: "" }, { owner: "thread", key: "a", threadId: "other" }]) {
      assert.equal(validateHostOperationRequest("state.read", input, "1.6").ok, false, JSON.stringify(input));
      assert.equal(validateHostOperationRequest("state.write", { ...input, value: 1 }, "1.6").ok, false, JSON.stringify(input));
    }
    assert.equal(validateHostOperationRequest("state.write", { owner: "team", key: "a" }, "1.6").ok, false);

    for (const [operation, input, requiredAccess] of [
      ["shared.list", {}, "shared.read"],
      ["shared.list", { prefix: "prompt/", after: "prompt/a" }, "shared.read"],
      ["shared.read", { key: "a" }, "shared.read"],
      ["shared.write", { key: "a", value: null, expectedRevision: null }, "shared.write"],
      ["shared.write", { key: "a", value: 1, expectedRevision: 3 }, "shared.write"],
      ["shared.delete", { key: "a", expectedRevision: 3 }, "shared.write"],
    ] as const) {
      assert.deepEqual(validateHostOperationRequest(operation, input, "1.5"), { ok: true, operation, requiredAccess });
    }
    for (const [operation, input] of [
      ["shared.list", { prefix: 1 }],
      ["shared.list", { after: "" }],
      ["shared.read", { key: "k".repeat(129) }],
      ["shared.write", { key: "a", value: 1 }],
      ["shared.write", { key: "a", expectedRevision: null }],
      ["shared.write", { key: "a", value: 1, expectedRevision: 0 }],
      ["shared.delete", { key: "a" }],
      ["shared.delete", { key: "a", expectedRevision: null }],
    ] as const) {
      assert.equal(validateHostOperationRequest(operation, input, "1.5").ok, false, `${operation} ${JSON.stringify(input)}`);
    }
    assert.equal(validateHostOperationRequest("unknown.op", {}, "1.5").ok, false);
  });

  it("agrees with the published schema on overlapping legacy access, config.read and thread.created", () => {
    const pkg = validPkg();
    const { backend, ...frontend } = pkg.kiroshi;
    const accepts = ajv.getSchema(`${schema.$id}#/$defs/KiroshiManifest`)!;
    const check = (manifest: object, expected: boolean) => {
      const result = validatePluginManifest({ ...pkg, kiroshi: manifest });
      assert.deepEqual([accepts(manifest), result.ok], [expected, expected], JSON.stringify(manifest));
    };
    for (const name of ["agent.tools", "state.read", "state.write", "config.read", "shared.read", "shared.write", "thread.read", "thread.command", "connection.call", "plugin.invoke", "message.check"]) {
      check({ ...frontend, access: { required: [...new Set(["state.read", name])], optional: [name] }, backend: { ...backend, backendContract: "1.2" } }, false);
    }
    for (const backendContract of ["1.0", "1.1", "1.10"]) {
      const current = { ...backend, backendContract };
      const triggers = [{ name: "created", event: "thread.created", operation: "example.notes/v1/echo", target: "thread-server" }];
      check({ ...frontend, backend: { ...current, triggers } }, backendContract !== "1.0");
      for (const access of [{ required: ["state.read", "config.read"] }, { required: ["state.read"], optional: ["config.read"] }]) {
        check({ ...frontend, access, backend: current }, backendContract !== "1.0");
        check({ ...frontend, access, frontend: { module: "index.js" } }, true);
      }
    }
  });

  it("reads the single list of uses with backend contract 1.6 alone", () => {
    const { access: _access, ...kiroshi } = validPkg().kiroshi as Record<string, unknown> & { readonly backend: object };
    const listed = (backendContract: string, more: object = {}) => {
      const manifest = { ...kiroshi, uses: ["state.read", "state.write"], backend: { ...kiroshi.backend, backendContract, operations: [] }, ...more };
      return validatePluginManifest({ ...validPkg(), kiroshi: manifest });
    };
    const valid = listed("1.6");
    assert.ok(valid.ok);
    assert.deepEqual(valid.manifest.uses, ["state.read", "state.write"]);
    const icon = '<svg xmlns="http://www.w3.org/2000/svg"/>';
    const frontend = { frontend: { module: "index.js" }, backend: undefined };
    assert.equal(listed("1.6", { ...frontend, uses: ["agent.tools"] }).ok, false);
    assert.equal(listed("1.6", { ...frontend, uses: ["message.check"] }).ok, true);
    assert.equal(listed("1.6", { uses: ["agent.tools"] }).ok, true);
    const withIcon = listed("1.6", { icon });
    assert.ok(withIcon.ok);
    assert.equal(withIcon.manifest.icon, icon);
    assert.equal(listed("1.6", { icon: icon.replace("/>", `>${"é".repeat(4096)}</svg>`) }).ok, false);
    const operation = { ...validPkg().kiroshi.backend.operations[0], tool: { name: "echo", target: "controller" } };
    assert.equal(listed("1.6", { backend: { ...kiroshi.backend, backendContract: "1.6", operations: [operation] } }).ok, false);
    assert.equal(listed("1.5").ok, false);
    assert.equal(listed("1.6", { access: { required: [] } }).ok, false);
  });

  it("validates a plugin's settings schema and the backend contract config.read needs", () => {
    const pkg = validPkg();
    const configuration = { settings: { limit: { type: "integer", title: "Limit", minimum: 1 } } };
    const withConfiguration = { ...pkg.kiroshi, configuration };
    assertSchema("KiroshiManifest", withConfiguration);
    const valid = validatePluginManifest({ ...pkg, kiroshi: withConfiguration });
    assert.ok(valid.ok);
    assert.deepEqual(valid.manifest.configuration, configuration);

    const invalid = validatePluginManifest({ ...pkg, kiroshi: { ...pkg.kiroshi, configuration: { settings: { limit: { type: "integer", min: 1 } } } } });
    assert.ok(!invalid.ok);
    assert.deepEqual(invalid.issues, [{ field: "kiroshi.configuration.settings.limit.min", message: 'Unknown configuration schema member "min".' }]);

    const reading = (backendContract: string) =>
      validatePluginManifest({ ...pkg, kiroshi: { ...pkg.kiroshi, access: { required: ["state.read"], optional: ["config.read"] }, backend: { ...pkg.kiroshi.backend, backendContract } } });
    const old = reading("1.0");
    assert.ok(!old.ok);
    assert.equal(old.issues[0]!.field, "kiroshi.backend.backendContract");
    const current = reading("1.1");
    assert.ok(current.ok);
    // The published schema and the validator agree on what a package that shares data has to declare.
    const accepts = ajv.getSchema(`${schema.$id}#/$defs/KiroshiManifest`)!;
    const { backend: _, ...frontendOnly } = { ...pkg.kiroshi, frontend: { module: "frontend.mjs" } };
    for (const access of ["shared.read", "shared.write"]) {
      for (const requested of [{ required: ["state.read", access] }, { required: ["state.read"], optional: [access] }]) {
        const withBackend = (backendContract: string) => ({ ...pkg.kiroshi, access: requested, backend: { ...pkg.kiroshi.backend, backendContract } });
        for (const [manifest, expected, field] of [
          [withBackend("1.1"), false, "kiroshi.backend.backendContract"],
          [{ ...frontendOnly, access: requested }, false, "kiroshi.backend"],
          [withBackend("1.2"), true],
          [withBackend("1.10"), true],
        ] as const) {
          const result = validatePluginManifest({ ...pkg, kiroshi: manifest });
          assert.deepEqual([accepts(manifest), result.ok], [expected, expected], JSON.stringify(manifest.access));
          if (!result.ok) assert.deepEqual(result.issues.map((issue) => issue.field), [field]);
        }
      }
    }
    const readingConfiguration = { ...frontendOnly, access: { required: ["config.read"] } };
    assert.deepEqual([accepts(readingConfiguration), validatePluginManifest({ ...pkg, kiroshi: readingConfiguration }).ok], [true, true]);
    // A Controller or Agent that speaks backend contract 1.0 cannot run it.
    const pin = checkPinCompatibility({ controllerRuntime, installed: [], candidate: current.manifest });
    assert.ok(!pin.ok);
    assert.equal(pin.error.code, "refused");
  });

  it("takes the kinds of target a plugin is meant to run on from its manifest, or from what its backend needs and addresses", () => {
    const pkg = validPkg();
    const { backend } = pkg.kiroshi;
    const [operation] = backend.operations;
    const accepts = ajv.getSchema(`${schema.$id}#/$defs/KiroshiManifest`)!;
    const places = (manifest: Record<string, unknown>): readonly string[] => {
      const result = validatePluginManifest({ ...pkg, kiroshi: { ...pkg.kiroshi, ...manifest } });
      assert.ok(result.ok && accepts({ ...pkg.kiroshi, ...manifest }), JSON.stringify(manifest));
      return pluginRelease(result.manifest).places;
    };
    const job = (target: string) => ({ backend: { ...backend, jobs: [{ name: "digest", operation: operation!.name, schedule: { intervalMs: 60_000 }, scope: "shared", target }] } });
    assert.deepEqual(places({}), ["controller"]);
    assert.deepEqual(places({ backend: { ...backend, requires: ["server-host"] } }), ["server"]);
    assert.deepEqual(places(job("controller")), ["controller"]);
    assert.deepEqual(places(job("server")), ["controller", "server"]);
    assert.deepEqual(places({ backend: { ...backend, backendContract: "1.1", triggers: [{ name: "greet", event: "thread.created", operation: operation!.name, target: "thread-server" }] } }), ["controller", "server"]);
    assert.deepEqual(places({ backend: { ...backend, operations: [{ ...operation, tool: { name: "echo", target: "thread-server" } }] } }), ["controller", "server"], "a 0.6 plugin with a tool beside the server still runs there");
    assert.deepEqual(places({ backend: { ...backend, operations: [{ ...operation, tool: { name: "echo", target: "controller" } }] } }), ["controller"]);
    assert.deepEqual(places({ backend: { ...backend, requires: ["server-host"], operations: [{ ...operation, tool: { name: "echo", target: "thread-server" } }] } }), ["server"]);
    const current = { backend: { ...backend, backendContract: "1.3" } };
    assert.deepEqual(places({ ...current, places: ["server"] }), ["server"], "what the manifest says wins");
    const bundle = validatePluginManifest({ ...pkg, kiroshi: { pluginId: "example.notes", hostApi: "^1.0.0", frontend: { module: "ui.mjs" } } });
    assert.ok(bundle.ok);
    assert.deepEqual([bundle.manifest.release.runtime, bundle.manifest.release.places], [null, ["controller"]]);

    for (const refused of [[], ["laptop"], ["server", "server"], "server"]) {
      const manifest = { ...pkg.kiroshi, ...current, places: refused };
      assert.deepEqual([validatePluginManifest({ ...pkg, kiroshi: manifest }).ok, accepts(manifest)], [false, false], JSON.stringify(refused));
    }
  });

  it("refuses an upgrade that says where it runs while an Agent it runs on would reject its manifest", () => {
    const pkg = validPkg({ version: "1.1.0" });
    const says = (backendContract: string) => ({ ...pkg, kiroshi: { ...pkg.kiroshi, places: ["server"], backend: { ...pkg.kiroshi.backend, backendContract } } });
    const accepts = ajv.getSchema(`${schema.$id}#/$defs/KiroshiManifest`)!;
    for (const [contract, valid] of [["1.2", false], ["1.3", true], ["1.10", true]] as const) {
      const result = validatePluginManifest(says(contract));
      assert.deepEqual([result.ok, accepts(says(contract).kiroshi)], [valid, valid], contract);
      if (!result.ok) assert.deepEqual(result.issues.map((issue) => issue.field), ["kiroshi.backend.backendContract"]);
    }
    const [candidate, working] = [validatePluginManifest(says("1.3")), validatePluginManifest(validPkg())];
    assert.ok(candidate.ok && working.ok);
    const current: Runtime = { ...controllerRuntime, backendContracts: ["1.3"] };
    // The last release before `kiroshi.places` reports backend contract 1.2, connected or not.
    const agent = (agentId: string, backendContracts: readonly string[]) => ({ agentId, state: "approved", server: { environmentId: `env-${agentId}`, label: agentId, platform: "linux" }, tags: [], connected: false, reconciled: false, serverState: "confirmed", runtime: { ...controllerRuntime, backendContracts }, reach: ["agent"], active: [] }) as const;
    const controllerModel: ControllerModel = {
      revision: 1,
      owners: ["ana"],
      controller: { runtime: current, reach: ["controller"], active: [] },
      confirmedReach: {},
      plugins: [{ pluginId: "example.notes", version: "1.0.0", releases: [working.manifest.release!] }],
      policies: [{ name: "team", plugins: ["example.notes"] }],
      bindings: ["released", "updated"].map((agentId) => ({ id: `team:agent:${agentId}`, policy: "team", selector: { kind: "agent", agentId } })),
      agents: [agent("released", ["1.2"]), agent("updated", ["1.3"])],
      pairings: [],
      sessions: [],
    };
    const pin = checkPinCompatibility({ controllerRuntime: current, installed: [{ pluginId: "example.notes", version: "1.0.0", dependencies: {} }], candidate: candidate.manifest, controllerModel });
    assert.ok(!pin.ok && "names" in pin.error);
    assert.deepEqual([pin.error.reason, pin.error.names], ["incompatible_upgrade", ["released"]]);
  });

  it("needs backend contract 1.4 for each member that an Agent of an earlier one rejects", () => {
    const pkg = validPkg();
    const { backend } = pkg.kiroshi;
    const accepts = ajv.getSchema(`${schema.$id}#/$defs/KiroshiManifest`)!;
    const check = { name: "example.notes/v1/helper", input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" };
    const setting = (rules: Record<string, unknown>) => ({ configuration: { settings: { one: rules } } });
    for (const [manifest, inBackend] of [
      [{ connections: [{ name: "issues", title: "Issue tracker", actions: ["list", "read"], credential: true }] }, {}],
      [{}, { operations: [...backend.operations, check], check: check.name }],
      [setting({ type: "string", own: true }), {}],
      [setting({ type: "string", pattern: "[a-z]+" }), {}],
      [setting({ type: "object", entries: { key: { title: "Host" }, value: { title: "Email" } } }), {}],
      [setting({ type: "array", items: { type: "object", properties: {} } }), {}],
      [{ configuration: { settings: {}, suggestedRequired: [] } }, {}],
      [{ configuration: { settings: {}, ownerSettings: { project: { type: "string" } } } }, {}],
    ] as const) {
      for (const [backendContract, valid] of [["1.3", false], ["1.4", true], ["1.10", true]] as const) {
        const kiroshi = { ...pkg.kiroshi, ...manifest, backend: { ...backend, ...inBackend, backendContract } };
        const result = validatePluginManifest({ ...pkg, kiroshi });
        assert.deepEqual([result.ok, accepts(kiroshi)], [valid, valid], `${backendContract} ${JSON.stringify([manifest, inBackend])}`);
        if (!result.ok) assert.deepEqual(result.issues.map((issue) => issue.field), ["kiroshi.backend.backendContract"]);
        else assert.deepEqual([result.manifest.connections, result.manifest.backend!.check], ["connections" in manifest ? manifest.connections : undefined, "check" in inBackend ? inBackend.check : undefined]);
      }
    }
    // A package without a backend is installed on no Agent, and one with the members of before needs nothing new.
    const bundle = { pluginId: "example.notes", hostApi: "^1.0.0", ...setting({ type: "string", own: true }), frontend: { module: "ui.mjs" } };
    const earlier = { ...pkg.kiroshi, ...setting({ type: "array", title: "Tags", maxItems: 3, items: { type: "string", enum: ["a"] } }) };
    for (const kiroshi of [bundle, earlier]) assert.deepEqual([validatePluginManifest({ ...pkg, kiroshi }).ok, accepts(kiroshi)], [true, true]);
  });

  it("describes the outside services a plugin calls", () => {
    const pkg = validPkg();
    const accepts = ajv.getSchema(`${schema.$id}#/$defs/KiroshiManifest`)!;
    const issues = { name: "issues", title: "Issue tracker", actions: ["list"], credential: false };
    const declares = (connections: unknown, backendContract = "1.4") => {
      const kiroshi = { ...pkg.kiroshi, connections, backend: { ...pkg.kiroshi.backend, backendContract } };
      const result = validatePluginManifest({ ...pkg, kiroshi });
      return { accepted: accepts(kiroshi) === true, fields: result.ok ? [] : result.issues.map((issue) => issue.field) };
    };
    for (const connections of [[], [issues], [issues, { ...issues, name: "build-log", credential: true }]]) assert.deepEqual(declares(connections), { accepted: true, fields: [] });
    for (const [connections, field] of [
      [{ issues }, ""],
      [["issues"], "[0]"],
      [[{ ...issues, name: "issues.main" }], "[0].name"],
      [[{ ...issues, title: "" }], "[0].title"],
      [[{ ...issues, actions: [] }], "[0].actions"],
      [[{ ...issues, actions: ["list", "list"] }], "[0].actions"],
      [[{ ...issues, credential: "yes" }], "[0].credential"],
      [[{ ...issues, url: "https://issues.example.invalid" }], "[0].url"],
    ] as const) assert.deepEqual(declares(connections), { accepted: false, fields: [`kiroshi.connections${field}`] }, JSON.stringify(connections));
    // Backend contract 1.5 adds who may begin a call, and that it is signed.
    const rules = { signed: true, personOnly: true, controllerOnly: true };
    assert.deepEqual(declares([issues, { ...issues, name: "votes", ...rules }], "1.5"), { accepted: true, fields: [] });
    for (const rule of Object.keys(rules)) {
      assert.deepEqual(declares([{ ...issues, [rule]: false }], "1.4"), { accepted: false, fields: ["kiroshi.backend.backendContract"] }, rule);
      assert.deepEqual(declares([{ ...issues, [rule]: false }], "1.10"), { accepted: true, fields: [] }, rule);
      assert.deepEqual(declares([{ ...issues, [rule]: "yes" }], "1.5"), { accepted: false, fields: [`kiroshi.connections[0].${rule}`] }, rule);
    }
    // Rules the published schema cannot express.
    assert.deepEqual(declares([issues, { ...issues, title: "Other" }]), { accepted: true, fields: ["kiroshi.connections[1].name"] });
    const long = validatePluginManifest({ ...pkg, kiroshi: { pluginId: "a".repeat(60), hostApi: "^1.0.0", connections: [issues], frontend: { module: "ui.mjs" } } });
    assert.deepEqual(long.ok ? [] : long.issues.map((issue) => issue.field), ["kiroshi.connections[0].name"]);
  });

  it("keeps the operation that checks a target for the Controller alone", () => {
    const pkg = validPkg();
    const [echo] = pkg.kiroshi.backend.operations;
    const helper = { name: "example.notes/v1/helper", input: { type: "object" }, result: { type: "object" }, access: [] as string[], thread: "none" };
    const checks = (operation: Record<string, unknown>, more: Record<string, unknown> = {}) =>
      validatePluginManifest({ ...pkg, kiroshi: { ...pkg.kiroshi, backend: { ...pkg.kiroshi.backend, backendContract: "1.4", operations: [echo, operation], check: helper.name, ...more } } });
    const valid = checks(helper);
    assert.ok(valid.ok);
    assert.deepEqual(valid.manifest.backend!.operations.map(({ name }) => name), ["example.notes/v1/echo", helper.name]);
    assert.deepEqual(valid.manifest.release.operations.map(({ name }) => name), ["example.notes/v1/echo"], "no caller can name it");
    for (const refused of [
      checks({ ...helper, access: ["state.read"] }),
      checks({ ...helper, thread: "required" }),
      checks(helper, { check: "example.notes/v1/other" }),
      checks(helper, { check: true }),
      checks(helper, { jobs: [{ name: "hourly", operation: helper.name, schedule: { intervalMs: 3_600_000 }, scope: "shared", target: "controller" }] }),
      checks(helper, { triggers: [{ name: "created", event: "thread.created", operation: helper.name, target: "controller" }] }),
    ]) assert.deepEqual(refused.ok ? [] : refused.issues.filter(({ field }) => field === "kiroshi.backend.check").length, 1);
  });

  it("takes shared reads that name the plugin's own operations, from backend contract 1.6", () => {
    const pkg = validPkg();
    const { access: _access, ...kiroshi } = pkg.kiroshi as Record<string, unknown> & typeof pkg.kiroshi;
    const accepts = ajv.getSchema(`${schema.$id}#/$defs/KiroshiManifest`)!;
    const echo = { ...pkg.kiroshi.backend.operations[0], access: [] };
    const reads = (sharedReads: unknown, backendContract = "1.6") => {
      const manifest = { ...kiroshi, uses: [], backend: { ...pkg.kiroshi.backend, operations: [echo], backendContract, sharedReads } };
      const result = validatePluginManifest({ ...pkg, kiroshi: manifest });
      return [accepts(manifest), result.ok ? result.manifest.backend!.sharedReads : result.issues.map(({ field }) => field)];
    };
    assert.deepEqual(reads([echo.name]), [true, [echo.name]]);
    assert.deepEqual(reads([echo.name, echo.name]), [false, ["kiroshi.backend.sharedReads"]]);
    assert.deepEqual(reads(true), [false, ["kiroshi.backend.sharedReads"]]);
    assert.deepEqual(reads(["example.notes/v1/other"]), [true, ["kiroshi.backend.sharedReads"]], "which operations there are is not for the schema");
    assert.equal(reads([echo.name], "1.5")[0], false);
  });

  it("refuses a candidate older than the pinned version before it checks anything else", () => {
    const candidate = validatePluginManifest({ ...validPkg({ version: "1.4.0" }), kiroshi: { ...validPkg().kiroshi, hostApi: "^9.0.0" } });
    assert.ok(candidate.ok);
    const check = (version: string) => checkPinCompatibility({ controllerRuntime, installed: [{ pluginId: "example.notes", version, dependencies: {} }], candidate: candidate.manifest });
    const older = check("1.5.0");
    assert.ok(!older.ok && older.error.code === "refused" && "names" in older.error);
    assert.deepEqual([older.error.reason, older.error.names], ["incompatible_upgrade", ["example.notes@1.5.0"]]);
    const same = check("1.4.0");
    assert.ok(!same.ok && "names" in same.error);
    assert.deepEqual(same.error.names, ["example.notes"], "the pinned version again meets the other checks");
  });

  it("removes a plugin whose only policy is the one the Controller manages for it", () => {
    const installed = [{ pluginId: "example.notes", version: "1.0.0", dependencies: {} }];
    const managed = { name: "managed-1", plugins: ["example.notes"], managedFor: "example.notes" };
    assert.deepEqual(checkPluginRemoval({ pluginId: "example.notes", installed, policies: [managed] }), { ok: true });
    const shared = checkPluginRemoval({ pluginId: "example.notes", installed, policies: [managed, { name: "team", plugins: ["example.notes"] }] });
    assert.ok(!shared.ok && "names" in shared.error);
    assert.deepEqual(shared.error.names, ["team"]);
  });

  it("validates optional backend job declarations against schema and operation references", () => {
    const withJobs = validPkg();
    const backendWithJobs = {
      ...withJobs.kiroshi.backend,
      jobs: [
        {
          name: "sync-notes",
          operation: "example.notes/v1/echo",
          schedule: { intervalMs: 60_000 },
          scope: "user",
          target: "controller",
          input: { text: "scheduled" },
        },
        {
          name: "agent-sweep",
          operation: "example.notes/v1/echo",
          schedule: { intervalMs: 30_000 },
          scope: "shared",
          target: "assigned-agents",
        },
      ],
    };
    const manifestWithJobs = { ...withJobs.kiroshi, backend: backendWithJobs };
    assertSchema("KiroshiManifest", manifestWithJobs);

    const parsed = validatePluginManifest({ ...withJobs, kiroshi: manifestWithJobs });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.manifest.backend?.jobs?.length, 2);
      assert.deepEqual(parsed.manifest.backend?.jobs?.[0]?.input, { text: "scheduled" });
      assert.deepEqual(parsed.manifest.backend?.jobs?.[1]?.input, {});
    }

    const badOpJob = validatePluginManifest({
      ...withJobs,
      kiroshi: {
        ...withJobs.kiroshi,
        backend: {
          ...withJobs.kiroshi.backend,
          jobs: [
            {
              name: "dangling",
              operation: "example.notes/v1/nonexistent",
              schedule: { intervalMs: 5_000 },
              scope: "user",
              target: "server",
            },
          ],
        },
      },
    });
    assert.equal(badOpJob.ok, false);
  });

  it("rejects registered MCP tools whose input schema does not declare an object root", () => {
    const scalarTool = validPkg();
    const res = validatePluginManifest({
      ...scalarTool,
      kiroshi: {
        ...scalarTool.kiroshi,
        backend: {
          ...scalarTool.kiroshi.backend,
          operations: [
            {
              name: "example.notes/v1/scalar",
              input: { type: "string" },
              result: { type: "object" },
              access: ["state.read"],
              thread: "none",
              tool: { name: "scalar", target: "controller" },
            },
          ],
        },
      },
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.issues.some((issue) => issue.field === "kiroshi.backend.operations[0].input"));
    }
  });

  it("validates optional backend trigger declarations against schema, backendContract 1.1, and operation references", () => {
    const withTriggers = validPkg();
    const manifestWithTriggers = {
      ...withTriggers.kiroshi,
      backend: {
        ...withTriggers.kiroshi.backend,
        backendContract: "1.1",
        triggers: [
          {
            name: "on-new-thread",
            event: "thread.created",
            operation: "example.notes/v1/echo",
            target: "thread-server",
          },
        ],
      },
    };
    assertSchema("KiroshiManifest", manifestWithTriggers);
    const parsed = validatePluginManifest({ ...withTriggers, kiroshi: manifestWithTriggers });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.deepEqual(parsed.manifest.backend?.triggers, [
        {
          name: "on-new-thread",
          event: "thread.created",
          operation: "example.notes/v1/echo",
          target: "thread-server",
        },
      ]);
    }

    const oldContract = validatePluginManifest({
      ...withTriggers,
      kiroshi: {
        ...withTriggers.kiroshi,
        backend: {
          ...withTriggers.kiroshi.backend,
          backendContract: "1.0",
          triggers: [{ name: "on-new-thread", event: "thread.created", operation: "example.notes/v1/echo", target: "controller" }],
        },
      },
    });
    assert.equal(oldContract.ok, false);

    const unknownOp = validatePluginManifest({
      ...withTriggers,
      kiroshi: {
        ...withTriggers.kiroshi,
        backend: {
          ...withTriggers.kiroshi.backend,
          backendContract: "1.1",
          triggers: [{ name: "on-new-thread", event: "thread.created", operation: "example.notes/v1/missing", target: "controller" }],
        },
      },
    });
    assert.equal(unknownOp.ok, false);
    if (!unknownOp.ok) {
      assert.ok(unknownOp.issues.some((issue) => issue.field === "kiroshi.backend.triggers[0].operation"));
    }
  });

  it("classifies unknown manifest fields, newer hostApi/backendContract versions, and future values under newer backendContract as requiring a newer Kiroshi without weakening malformed checks", () => {
    const base = validPkg();
    const currentRuntime: Runtime = { ...controllerRuntime, hostApi: "1.0.0", backendContracts: ["1.6"] };
    const { access: _oldAccess, ...baseKiroshi } = base.kiroshi;
    const usesManifest = (extra: Record<string, unknown> = {}, backendExtra: Record<string, unknown> = {}, pkgExtra: Record<string, unknown> = {}) => ({
      ...base,
      ...pkgExtra,
      kiroshi: {
        ...baseKiroshi,
        uses: ["state.read"],
        backend: { ...base.kiroshi.backend, backendContract: "1.6", ...backendExtra },
        ...extra,
      },
    });
    const accessManifest = (extra: Record<string, unknown> = {}, backendExtra: Record<string, unknown> = {}, pkgExtra: Record<string, unknown> = {}) => ({
      ...base,
      ...pkgExtra,
      kiroshi: {
        ...base.kiroshi,
        backend: { ...base.kiroshi.backend, backendContract: "1.6", ...backendExtra },
        ...extra,
      },
    });

    const newerCases: readonly [string, unknown][] = [
      ["unknown top-level manifest field", usesManifest({ commands: [{ name: "open" }] })],
      ["unknown backend field", usesManifest({}, { sandbox: "strict" })],
      ["unknown frontend field", usesManifest({ frontend: { module: "ui.mjs", extensionPoints: ["link-menu"] } })],
      ["unknown configuration schema member", usesManifest({ configuration: { title: "Notes", settings: { limit: { type: "integer", futureHint: "x" } } } })],
      ["unknown operation field", usesManifest({}, { operations: [{ ...base.kiroshi.backend.operations[0], streaming: true }] })],
      ["unknown connection field", usesManifest({ connections: [{ name: "issues", title: "Issues", actions: ["read"], credential: false, retries: 2 }] })],
      ["newer hostApi minor range", usesManifest({ hostApi: "^1.1.0" })],
      ["newer hostApi major range", usesManifest({ hostApi: "^2.0.0" })],
      ["newer minor backendContract", usesManifest({}, { backendContract: "1.7" })],
      ["newer major backendContract with 1.6 members", usesManifest({ places: ["controller"] }, { backendContract: "2.0", sharedReads: ["example.notes/v1/echo"] })],
      ["unknown top-level access replacement", { ...base, kiroshi: { ...baseKiroshi, permissions: ["state.read"], backend: { ...base.kiroshi.backend, backendContract: "2.0" } } }],
    ];
    for (const [label, pkg] of newerCases) {
      const compat = checkManifestCompatibility(pkg, currentRuntime);
      assert.equal(compat.status, "requires_newer_kiroshi", `${label}: ${JSON.stringify(compat)}`);
      assert.equal(compat.pluginId, "example.notes", label);
    }

    // Well-formed unknown values classify as requiring a newer Kiroshi only when backendContract is newer,
    // and stay strictly invalid under contract 1.6.
    const futureValueCases: readonly [string, (backendContract: string) => unknown][] = [
      ["setting type", (backendContract) => usesManifest({ configuration: { settings: { token: { type: "secret" } } } }, { backendContract })],
      ["string format", (backendContract) => usesManifest({ configuration: { settings: { due: { type: "string", format: "date" } } } }, { backendContract })],
      ["suggest", (backendContract) => usesManifest({ configuration: { settings: { handle: { type: "string", own: true, suggest: "account.login" } } } }, { backendContract })],
      ["constraint kind", (backendContract) => usesManifest({ configuration: { settings: { a: { type: "string" } }, constraints: [{ kind: "unique_in", setting: "a" }] } }, { backendContract })],
      ["backend runtime", (backendContract) => usesManifest({}, { backendContract, runtime: "deno" })],
      ["connection credential identifier", (backendContract) => usesManifest({ connections: [{ name: "issues", title: "Issues", actions: ["read"], credential: "oauth" }] }, { backendContract })],
      ["connection credential object", (backendContract) => usesManifest({ connections: [{ name: "issues", title: "Issues", actions: ["read"], credential: { kind: "oauth" } }] }, { backendContract })],
      ["tool target", (backendContract) => accessManifest({}, { backendContract, operations: [{ ...base.kiroshi.backend.operations[0], tool: { name: "echo", target: "desktop" } }] })],
      ["places", (backendContract) => usesManifest({ places: ["desktop"] }, { backendContract })],
      ["capability", (backendContract) => usesManifest({}, { backendContract, requires: ["project-host"] })],
      ["operation thread", (backendContract) => usesManifest({}, { backendContract, operations: [{ ...base.kiroshi.backend.operations[0], thread: "optional" }] })],
      ["operation thread referenced by job, trigger, check, and sharedReads", (backendContract) => usesManifest({}, {
        backendContract,
        operations: [
          { ...base.kiroshi.backend.operations[0], thread: "optional" },
          { ...base.kiroshi.backend.operations[0], name: "example.notes/v1/health", access: [], thread: "optional" },
        ],
        jobs: [{ name: "sync", operation: "example.notes/v1/echo", schedule: { intervalMs: 60_000 }, scope: "shared", target: "controller" }],
        triggers: [{ name: "on-new", event: "thread.created", operation: "example.notes/v1/echo", target: "controller" }],
        check: "example.notes/v1/health",
        sharedReads: ["example.notes/v1/echo"],
      })],
      ["job scope and target", (backendContract) => usesManifest({}, { backendContract, jobs: [{ name: "sync", operation: "example.notes/v1/echo", schedule: { intervalMs: 60_000 }, scope: "project", target: "desktop" }] })],
      ["trigger event and target", (backendContract) => usesManifest({}, { backendContract, triggers: [{ name: "closed", event: "thread.closed", operation: "example.notes/v1/echo", target: "desktop" }] })],
    ];
    for (const [label, build] of futureValueCases) {
      const newer = checkManifestCompatibility(build("1.7"), currentRuntime);
      assert.equal(newer.status, "requires_newer_kiroshi", `${label} under 1.7: ${JSON.stringify(newer)}`);
      assert.equal(newer.pluginId, "example.notes", label);
      const current = checkManifestCompatibility(build("1.6"), currentRuntime);
      assert.equal(current.status, "invalid", `${label} under 1.6 must stay invalid: ${JSON.stringify(current)}`);
    }

    // A check that Kiroshi could not run stays damaged when its operation, or what else starts it, has a value of a later contract.
    const health = { ...base.kiroshi.backend.operations[0], name: "example.notes/v1/health", access: [], thread: "none" };
    const withCheck = (operation: object, more: object = {}) => usesManifest({}, { backendContract: "1.7", operations: [base.kiroshi.backend.operations[0], { ...health, ...operation }], check: health.name, ...more });
    assert.equal(checkManifestCompatibility(withCheck({ thread: "optional" }), currentRuntime).status, "requires_newer_kiroshi");
    const checkCases: readonly [string, unknown][] = [
      ["a check with access under newer backendContract", withCheck({ access: ["state.read"], thread: "optional" })],
      ["a check that a job with a future target starts", withCheck({ thread: "optional" }, { jobs: [{ name: "sync", operation: health.name, schedule: { intervalMs: 60_000 }, scope: "shared", target: "desktop" }] })],
      ["a check that a trigger with a future event starts", withCheck({}, { triggers: [{ name: "closed", event: "thread.closed", operation: health.name, target: "controller" }] })],
      ["a check that names no operation under newer backendContract", withCheck({}, { check: "example.notes/v1/other" })],
    ];

    const malformedCases: readonly [string, unknown][] = [
      ["non-object package", null],
      ["missing kiroshi object", { name: "@example/notes", version: "1.0.0" }],
      ["typo hiding missing entry point", { name: "@example/notes", version: "1.0.0", kiroshi: { pluginId: "example.notes", hostApi: "^1.0.0", bakcend: {} } }],
      ["invalid pluginId with unknown field", usesManifest({ pluginId: "INVALID ID", futureField: true })],
      ["path traversal in frontend module alongside unknown field", usesManifest({ frontend: { module: "../escape.mjs", extensionPoints: ["link-menu"] } })],
      ["path traversal in backend module alongside newer backendContract", usesManifest({}, { module: "../escape.mjs", backendContract: "2.0" })],
      ["unknown field combined with invalid backendContract", usesManifest({ futureField: true }, { backendContract: "invalid" })],
      ["uses with older backendContract 1.5", usesManifest({}, { backendContract: "1.5" })],
      ["undeclared operation access when uses is present", usesManifest({ uses: [] })],
      ["unknown configuration member combined with invalid type", usesManifest({ configuration: { settings: { bad: { type: "not-a-type", futureHint: "x" } } } })],
      ["malformed os list alongside unknown field", usesManifest({ futureField: true }, {}, { os: [123] })],
      ["malformed cpu list alongside unknown field", usesManifest({ futureField: true }, {}, { cpu: [""] })],
      ["malformed access list alongside unknown field", accessManifest({ futureField: true, access: { required: ["state.read", "BAD ACCESS"] } })],
      ["malformed uses list alongside unknown field", usesManifest({ futureField: true, uses: ["state.read", "BAD ACCESS"] })],
      ["malformed operation access list alongside unknown field", usesManifest({ futureField: true }, { operations: [{ ...base.kiroshi.backend.operations[0], access: ["BAD ACCESS"] }] })],
      ["non-identifier runtime under newer backendContract", usesManifest({}, { backendContract: "1.7", runtime: 123 })],
      ["empty credential object under newer backendContract", usesManifest({ connections: [{ name: "issues", title: "Issues", actions: ["read"], credential: {} }] }, { backendContract: "1.7" })],
      ...checkCases,
      ["non-identifier setting type under newer backendContract", usesManifest({ configuration: { settings: { bad: { type: "BAD TYPE" } } } }, { backendContract: "1.7" })],
    ];
    for (const [label, pkg] of malformedCases) {
      const compat = checkManifestCompatibility(pkg, currentRuntime);
      assert.equal(compat.status, "invalid", `${label}: ${JSON.stringify(compat)}`);
    }
  });
});
