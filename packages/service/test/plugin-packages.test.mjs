// Integration tests for Kiroshi plugin package installation, approval, trust,
// refusal of older versions, registry-free Agent sync, and startup validation before activation.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  createAgentPackageStore,
  createPluginManager,
  createPluginRunner,
  packTarball,
  PackageSourceError,
  PluginLifecycleError,
  sha512Integrity,
} from "../src/plugins/index.mjs";
import { createWorkerHost } from "../src/runtime/index.mjs";
import { buildEchoResultWasm } from "./support/wasm-builder.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-pkg-"));

const CONTROLLER_RUNTIME = {
  platform: "linux",
  arch: "x64",
  node: "26.14.0",
  kiroshi: "1.0.0",
  hostApi: "1.2.0",
  backendContracts: ["1.0"],
};

const OWNER = { userId: "ana", owner: true };
const USER_BEN = { userId: "ben", owner: false };

function makeJsPluginFiles({
  name = "@example/notes",
  version = "1.0.0",
  pluginId = "example.notes",
  hostApi = "^1.0.0",
  os,
  cpu,
  dependencies,
  access = { required: ["state.read"], optional: ["state.write"] },
  canaryFile,
  backendCode,
  extraManifest,
  extraFiles = [],
} = {}) {
  const pkg = {
    name,
    version,
    type: "module",
    ...(os ? { os } : {}),
    ...(cpu ? { cpu } : {}),
    scripts: canaryFile
      ? {
          preinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(canaryFile)}, 'ran-preinstall')"`,
          install: `node -e "require('node:fs').writeFileSync(${JSON.stringify(canaryFile)}, 'ran-install')"`,
          postinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(canaryFile)}, 'ran-postinstall')"`,
          prepare: `node -e "require('node:fs').writeFileSync(${JSON.stringify(canaryFile)}, 'ran-prepare')"`,
        }
      : {},
    kiroshi: {
      pluginId,
      hostApi,
      ...(dependencies ? { dependencies } : {}),
      ...(extraManifest ?? {}),
      access,
      backend: {
        runtime: "javascript",
        module: "backend.mjs",
        backendContract: "1.0",
        operations: [
          {
            name: `${pluginId}/v1/echo`,
            input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
            result: { type: "object", properties: { echoed: { type: "string" } }, required: ["echoed"], additionalProperties: false },
            access: ["state.read"],
            thread: "none",
          },
        ],
      },
    },
  };
  const code =
    backendCode ??
    `export function invoke(msg) { return [0, { echoed: msg.input.text }]; }
export function resume(outcome) { return [0, outcome]; }`;
  return [
    { path: "package.json", content: JSON.stringify(pkg, null, 2) },
    { path: "backend.mjs", content: code },
    ...extraFiles,
  ];
}

function makeWasmPluginFiles({
  name = "@example/notes",
  version = "1.0.0",
  pluginId = "example.notes",
  hostApi = "^1.0.0",
  os,
  dependencies,
  access = { required: ["state.read"] },
} = {}) {
  const pkg = {
    name,
    version,
    ...(os ? { os } : {}),
    kiroshi: {
      pluginId,
      hostApi,
      ...(dependencies ? { dependencies } : {}),
      access,
      backend: {
        runtime: "wasm",
        module: "backend.wasm",
        backendContract: "1.0",
        operations: [
          {
            name: `${pluginId}/v1/echo`,
            input: { type: "object" },
            result: { type: "object" },
            access: ["state.read"],
            thread: "none",
          },
        ],
      },
    },
  };
  return [
    { path: "package.json", content: JSON.stringify(pkg, null, 2) },
    { path: "backend.wasm", content: buildEchoResultWasm({ initial: 1, max: 4 }) },
  ];
}

async function startSyntheticRegistry({ authToken = null } = {}) {
  const packages = new Map(); // `${name}@${version}` -> { tarball, integrity, lockedDependencies }
  const tarballs = new Map(); // path -> Buffer
  let lastAuthHeader = null;

  const server = createServer((req, res) => {
    lastAuthHeader = req.headers.authorization ?? null;
    if (authToken !== null && req.headers.authorization !== `Bearer ${authToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/-/tarballs/")) {
      const buf = tarballs.get(url.pathname);
      if (!buf) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/gzip" }).end(buf);
      return;
    }
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const version = decodeURIComponent(parts.pop());
    const name = parts.map(decodeURIComponent).join("/");
    const entry = packages.get(`${name}@${version}`);
    if (!entry) {
      res.writeHead(404).end();
      return;
    }
    const base = `http://127.0.0.1:${server.address().port}`;
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        name,
        version,
        dist: {
          tarball: `${base}${entry.tarballPath}`,
          integrity: entry.integrity,
        },
        lockedDependencies: entry.lockedDependencies.map((dep) => ({
          name: dep.name,
          version: dep.version,
          tarball: `${base}${dep.tarballPath}`,
          integrity: dep.integrity,
        })),
      }),
    );
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const registryUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    registryUrl,
    getLastAuthHeader: () => lastAuthHeader,
    publish(name, version, tarballBytes, lockedDependencies = []) {
      const integrity = sha512Integrity(tarballBytes);
      const tarballPath = `/-/tarballs/${encodeURIComponent(name)}-${version}.tgz`;
      tarballs.set(tarballPath, tarballBytes);
      const deps = lockedDependencies.map((dep) => {
        const depIntegrity = sha512Integrity(dep.tarballBytes);
        const depPath = `/-/tarballs/${encodeURIComponent(dep.name)}-${dep.version}.tgz`;
        tarballs.set(depPath, dep.tarballBytes);
        return { name: dep.name, version: dep.version, tarballPath: depPath, integrity: depIntegrity };
      });
      packages.set(`${name}@${version}`, { tarballPath, integrity, lockedDependencies: deps });
      return integrity;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("a package that calls itself something else than it was asked for is refused, from every registry", async (t) => {
  const dir = scratch();
  const [open, closed] = [await startSyntheticRegistry(), await startSyntheticRegistry({ authToken: "a-token" })];
  t.after(() => Promise.all([open.close(), closed.close()]));
  const manager = createPluginManager({ storeDir: join(dir, "controller-plugins"), controllerRuntime: CONTROLLER_RUNTIME });
  const [asked, version] = ["@ex/links", "1.0.0"];
  const other = packTarball(makeJsPluginFiles({ name: "@ex/other", version, pluginId: "ex.links" }));
  for (const registry of [open, closed]) registry.publish(asked, version, other);
  const integrity = sha512Integrity(other);
  t.mock.method(globalThis, "fetch", ((real) => (url, options) => (new URL(url).hostname === "127.0.0.1" ? real(url, options) : Promise.resolve(new Response(other))))(globalThis.fetch));
  const listed = (tarball) => ({ metadata: { name: asked, version, kiroshi: { pluginId: "ex.links" }, dist: { tarball, integrity } } });
  const cases = [
    [{ kind: "public-registry", registryUrl: open.registryUrl }],
    [{ kind: "private-registry", registryUrl: closed.registryUrl, authToken: "a-token" }],
    [{ kind: "public-registry", registryUrl: "https://registry.npmjs.org" }, listed("https://registry.npmjs.org/links.tgz")],
    [{ kind: "github-organization", organization: "ex" }, listed("https://npm.pkg.github.com/links.tgz")],
  ];
  for (const [source, more] of cases) {
    await assert.rejects(manager.stagePackage(OWNER, { ...source, packageName: asked, version }, more), (error) => {
      assert.deepEqual([error.code, error.details.reason, error.details.names], ["refused", "invalid_package", [asked]], error.message);
      assert.match(error.message, /`@ex\/links` calls itself `@ex\/other`/u);
      return true;
    });
  }

  // The same identity checks hold when the package also carries an unknown manifest field.
  const futureOther = packTarball(makeJsPluginFiles({ name: "@ex/other", version, pluginId: "ex.links", extraManifest: { futureField: true } }));
  open.publish(asked, "1.1.0", futureOther);
  await assert.rejects(manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: open.registryUrl, packageName: asked, version: "1.1.0" }), (error) => {
    assert.deepEqual([error.code, error.details.reason, error.details.names], ["refused", "invalid_package", [asked]], error.message);
    assert.match(error.message, /`@ex\/links` calls itself `@ex\/other`/u);
    return true;
  });

  // A listed release whose tarball disagrees on version or pluginId is refused as invalid_package even with an unknown manifest field.
  const wrongListed = [
    packTarball(makeJsPluginFiles({ name: asked, version: "1.0.1", pluginId: "ex.links", extraManifest: { futureField: true } })),
    packTarball(makeJsPluginFiles({ name: asked, version, pluginId: "ex.other", extraManifest: { futureField: true } })),
  ];
  for (const tarball of wrongListed) {
    const mockFetch = t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response(tarball)));
    try {
      await assert.rejects(
        manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: "https://registry.npmjs.org", packageName: asked, version }, { metadata: { name: asked, version, kiroshi: { pluginId: "ex.links" }, dist: { tarball: "https://registry.npmjs.org/links.tgz", integrity: sha512Integrity(tarball) } } }),
        (error) => error instanceof PackageSourceError && error.code === "invalid_package",
      );
    } finally {
      mockFetch.mock.restore();
    }
  }
  assert.deepEqual(readdirSync(join(dir, "controller-plugins", "staging")), [], "nothing of it stays");
});

test("installs from public registry, private registry and local directory with lifecycle scripts permanently disabled and zero automatic activation", async () => {
  const dir = scratch();
  const canary = join(dir, "script-canary.txt");
  const publicReg = await startSyntheticRegistry();
  const privateReg = await startSyntheticRegistry({ authToken: "secret-private-token-99" });
  const workerHost = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });

  try {
    await workerHost.recover();
    const manager = createPluginManager({
      storeDir: join(dir, "controller-plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost,
    });

    // 1. Public registry package with hostile install scripts.
    const pubTar = packTarball(makeJsPluginFiles({ name: "@pub/alpha", version: "1.0.0", pluginId: "pub.alpha", canaryFile: canary }));
    publicReg.publish("@pub/alpha", "1.0.0", pubTar);

    // Non-owner cannot stage packages.
    await assert.rejects(
      manager.stagePackage(USER_BEN, { kind: "public-registry", registryUrl: publicReg.registryUrl, packageName: "@pub/alpha", version: "1.0.0" }),
      (err) => err instanceof PluginLifecycleError && err.code === "denied" && err.details.reason === "not_owner",
    );

    const pubStaged = await manager.stagePackage(OWNER, {
      kind: "public-registry",
      registryUrl: publicReg.registryUrl,
      packageName: "@pub/alpha",
      version: "1.0.0",
    });
    assert.equal(pubStaged.lifecycleScriptsDisabled, true);
    assert.deepEqual(pubStaged.lifecycleScriptsDetected, ["install", "postinstall", "preinstall", "prepare"]);
    assert.deepEqual(pubStaged.activatedTargets, []);
    assert.equal(existsSync(canary), false, "public registry install script must never execute");

    const pubPinned = await manager.trustAndPin(OWNER, { stagedId: pubStaged.stagedId });
    assert.equal(pubPinned.version, "1.0.0");
    assert.deepEqual(pubPinned.activatedTargets, [], "installing and trusting activates nothing");
    assert.equal(existsSync(canary), false);

    // 2. Private registry package: fails without/wrong auth token, succeeds with Bearer token, strips credentials from stored state.
    const privTar = packTarball(makeJsPluginFiles({ name: "@priv/beta", version: "1.0.0", pluginId: "priv.beta", canaryFile: canary }));
    privateReg.publish("@priv/beta", "1.0.0", privTar);

    await assert.rejects(
      manager.stagePackage(OWNER, {
        kind: "private-registry",
        registryUrl: privateReg.registryUrl,
        packageName: "@priv/beta",
        version: "1.0.0",
        authToken: "wrong-token",
      }),
      (err) => err instanceof PackageSourceError && err.code === "registry_auth_failed",
    );

    const privStaged = await manager.stagePackage(OWNER, {
      kind: "private-registry",
      registryUrl: privateReg.registryUrl,
      packageName: "@priv/beta",
      version: "1.0.0",
      authToken: "secret-private-token-99",
    });
    assert.equal(privateReg.getLastAuthHeader(), "Bearer secret-private-token-99");
    await manager.trustAndPin(OWNER, { stagedId: privStaged.stagedId });
    assert.equal(existsSync(canary), false, "private registry install script must never execute");

    // Verify private auth token is NEVER persisted in plugins.json.
    const storedJson = readFileSync(join(dir, "controller-plugins", "plugins.json"), "utf8");
    assert.equal(storedJson.includes("secret-private-token-99"), false, "registry credentials must never persist");

    // 3. Local development directory source with hostile install scripts.
    const localDir = join(dir, "local-dev-plugin");
    mkdirSync(localDir, { recursive: true });
    for (const file of makeJsPluginFiles({ name: "@local/gamma", version: "0.2.0", pluginId: "local.gamma", canaryFile: canary })) {
      writeFileSync(join(localDir, file.path), file.content);
    }
    const localStaged = await manager.stagePackage(OWNER, { kind: "local", directory: localDir });
    assert.equal(localStaged.lifecycleScriptsDisabled, true);
    assert.ok(localStaged.lifecycleScriptsDetected.includes("postinstall"));
    const localPinned = await manager.trustAndPin(OWNER, { stagedId: localStaged.stagedId });
    assert.equal(localPinned.version, "0.2.0");
    assert.deepEqual(localPinned.activatedTargets, []);
    assert.equal(existsSync(canary), false, "local directory install script must never execute");
  } finally {
    await workerHost.close();
    await publicReg.close();
    await privateReg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("enforces manifest compatibility, dependencies, cycles, fresh trust on runtime change, upgrade refusals on offline/never-reported Agents, refusal of older versions and removal refusals", async () => {
  const dir = scratch();
  const reg = await startSyntheticRegistry();
  const workerHost = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });

  try {
    await workerHost.recover();
    const manager = createPluginManager({
      storeDir: join(dir, "controller-plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost,
    });

    // Rejects incompatible hostApi during staging.
    const badHostTar = packTarball(makeJsPluginFiles({ name: "@ex/badhost", version: "1.0.0", pluginId: "ex.badhost", hostApi: "^3.0.0" }));
    reg.publish("@ex/badhost", "1.0.0", badHostTar);
    await assert.rejects(
      manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: reg.registryUrl, packageName: "@ex/badhost", version: "1.0.0" }),
      (err) => err instanceof PluginLifecycleError && err.code === "refused",
    );

    // Install base plugin `ex.core@1.0.0` (wasm, supports linux + darwin).
    const coreV1Tar = packTarball(makeWasmPluginFiles({ name: "@ex/core", version: "1.0.0", pluginId: "ex.core", os: ["linux", "darwin"] }));
    reg.publish("@ex/core", "1.0.0", coreV1Tar);
    const coreV1Stage = await manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: reg.registryUrl, packageName: "@ex/core", version: "1.0.0" });
    await manager.trustAndPin(OWNER, { stagedId: coreV1Stage.stagedId });

    // Install dependent plugin `ex.consumer@1.0.0` depending on `ex.core@^1.0.0`.
    const consumerTar = packTarball(
      makeJsPluginFiles({ name: "@ex/consumer", version: "1.0.0", pluginId: "ex.consumer", dependencies: { "ex.core": "^1.0.0" } }),
    );
    reg.publish("@ex/consumer", "1.0.0", consumerTar);
    const consumerStage = await manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: reg.registryUrl, packageName: "@ex/consumer", version: "1.0.0" });
    await manager.trustAndPin(OWNER, { stagedId: consumerStage.stagedId });

    // Reject cycle: upgrading `ex.core` to depend back on `ex.consumer` is refused and keeps v1.0.0 pinned.
    const coreCycleTar = packTarball(
      makeWasmPluginFiles({ name: "@ex/core", version: "1.0.1", pluginId: "ex.core", dependencies: { "ex.consumer": "^1.0.0" } }),
    );
    reg.publish("@ex/core", "1.0.1", coreCycleTar);
    const cycleStage = await manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: reg.registryUrl, packageName: "@ex/core", version: "1.0.1" });
    await assert.rejects(
      manager.trustAndPin(OWNER, { stagedId: cycleStage.stagedId }),
      (err) => err instanceof PluginLifecycleError && err.code === "refused" && err.message.includes("cycle"),
    );
    assert.equal(manager.getInstalledPlugin("ex.core").version, "1.0.0", "working pin preserved after cycle refusal");

    // Removal refused when another installed plugin depends on it OR when a policy references it.
    assert.throws(
      () => manager.removePlugin(OWNER, { pluginId: "ex.core", policies: [] }),
      (err) => err instanceof PluginLifecycleError && err.code === "refused" && err.details.names.includes("ex.consumer"),
    );
    assert.throws(
      () => manager.removePlugin(OWNER, { pluginId: "ex.consumer", policies: [{ name: "team", plugins: ["ex.consumer"] }] }),
      (err) => err instanceof PluginLifecycleError && err.details.reason === "plugin_in_policy" && err.details.names.includes("team"),
    );
    assert.ok(manager.getInstalledPlugin("ex.core"));
    assert.ok(manager.getInstalledPlugin("ex.consumer"));

    // Remove consumer (no longer in policy) so we can test upgrading `ex.core` across targets and runtimes.
    manager.removePlugin(OWNER, { pluginId: "ex.consumer", policies: [] });
    assert.equal(manager.getInstalledPlugin("ex.consumer"), null);

    // Upgrade `ex.core` from wasm 1.0.0 -> javascript 1.1.0 (linux-only):
    // 1) Refused first when runtime change is NOT freshly confirmed.
    // 2) Refused when assigned offline macOS Agent would become incompatible.
    // 3) Refused when assigned never-reported Agent has unknown runtime.
    // 4) Succeeds once withdrawn from incompatible targets AND fresh runtime trust is confirmed.
    const coreV2JsTar = packTarball(makeJsPluginFiles({ name: "@ex/core", version: "1.1.0", pluginId: "ex.core", os: ["linux"] }));
    reg.publish("@ex/core", "1.1.0", coreV2JsTar);
    const coreV2Stage = await manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: reg.registryUrl, packageName: "@ex/core", version: "1.1.0" });
    assert.equal(coreV2Stage.trustChange.runtimeChanged, true);
    assert.equal(coreV2Stage.trustChange.previousRuntime, "wasm");
    assert.equal(coreV2Stage.trustChange.nextRuntime, "javascript");
    assert.equal(coreV2Stage.exposure.kind, "account");

    // Refused without confirmRuntimeChange.
    await assert.rejects(
      manager.trustAndPin(OWNER, { stagedId: coreV2Stage.stagedId, confirmRuntimeChange: false }),
      (err) => err instanceof PluginLifecycleError && err.details.runtimeChanged === true,
    );
    assert.equal(manager.getInstalledPlugin("ex.core").version, "1.0.0");

    // Refused against offline macOS Agent.
    const offlineMacModel = {
      controller: { runtime: CONTROLLER_RUNTIME, reach: ["controller"], active: [] },
      plugins: manager.toControllerPlugins(),
      policies: [{ name: "p", plugins: ["ex.core"] }],
      bindings: [{ id: "p:agent:agent-mac", policy: "p", selector: { kind: "agent", agentId: "agent-mac" } }],
      agents: [
        {
          agentId: "agent-mac",
          state: "approved",
          server: { environmentId: "env-mac", label: "Mac", platform: "darwin" },
          tags: [],
          connected: false,
          reconciled: false,
          serverState: "confirmed",
          runtime: { ...CONTROLLER_RUNTIME, platform: "darwin", arch: "arm64" },
          reach: ["agent"],
          active: [{ pluginId: "ex.core", version: "1.0.0" }],
        },
      ],
    };
    await assert.rejects(
      manager.trustAndPin(OWNER, { stagedId: coreV2Stage.stagedId, confirmRuntimeChange: true, controllerModel: offlineMacModel }),
      (err) => err instanceof PluginLifecycleError && err.details.reason === "incompatible_upgrade" && err.details.names.includes("agent-mac"),
    );
    assert.equal(manager.getInstalledPlugin("ex.core").version, "1.0.0", "working pin preserved on offline Agent incompatibility");

    // Refused against never-reported Agent.
    const unknownAgentModel = {
      ...offlineMacModel,
      agents: [{ ...offlineMacModel.agents[0], runtime: undefined }],
    };
    await assert.rejects(
      manager.trustAndPin(OWNER, { stagedId: coreV2Stage.stagedId, confirmRuntimeChange: true, controllerModel: unknownAgentModel }),
      (err) => err instanceof PluginLifecycleError && err.details.reason === "runtime_unknown" && err.details.names.includes("agent-mac"),
    );
    assert.equal(manager.getInstalledPlugin("ex.core").version, "1.0.0");

    // Withdrawn from agent-mac: upgrade succeeds with fresh runtime trust confirmation!
    const linuxOnlyModel = { ...offlineMacModel, bindings: [] };
    const upgraded = await manager.trustAndPin(OWNER, { stagedId: coreV2Stage.stagedId, confirmRuntimeChange: true, controllerModel: linuxOnlyModel });
    assert.equal(upgraded.version, "1.1.0");
    assert.deepEqual(upgraded.retainedVersions, ["1.0.0", "1.1.0"]);

    // No request goes back to 1.0.0: neither pinning the kept release nor staging and trusting it again.
    const older = (err) => err instanceof PluginLifecycleError && err.details.reason === "incompatible_upgrade" && err.details.names.includes("ex.core@1.1.0");
    assert.throws(() => manager.pinVersion(OWNER, { pluginId: "ex.core", version: "1.0.0" }), older, "the version comes before the change of runtime");
    const again = await manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: reg.registryUrl, packageName: "@ex/core", version: "1.0.0" });
    await assert.rejects(manager.trustAndPin(OWNER, { stagedId: again.stagedId }), older);
    assert.equal(manager.getInstalledPlugin("ex.core").version, "1.1.0", "the pinned version stays");
  } finally {
    await workerHost.close();
    await reg.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delivers hashed backend and locked dependency tarballs for registry-free Agent install, rejects tampered hashes, and validates startup set before activation", async () => {
  const dir = scratch();
  const canary = join(dir, "agent-canary.txt");
  const reg = await startSyntheticRegistry();
  const ctrlHost = createWorkerHost({ role: "controller", storeDir: join(dir, "ctrl-worker") });
  const agentHost = createWorkerHost({ role: "agent", storeDir: join(dir, "agent-worker"), target: { kind: "server", environmentId: "env-a" } });

  try {
    await ctrlHost.recover();
    await agentHost.recover();

    const manager = createPluginManager({
      storeDir: join(dir, "controller-plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost: ctrlHost,
    });

    // Locked helper dependency with its own hostile postinstall script.
    const depTar = packTarball([
      {
        path: "package.json",
        content: JSON.stringify({
          name: "@ex/helper",
          version: "2.1.0",
          type: "module",
          main: "index.mjs",
          scripts: { postinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(canary)}, 'dep-ran')"` },
        }),
      },
      { path: "index.mjs", content: `export const prefix = (s) => "helper:" + s;\n` },
    ]);

    const mainTar = packTarball(
      makeJsPluginFiles({
        name: "@ex/withdep",
        version: "1.0.0",
        pluginId: "ex.withdep",
        canaryFile: canary,
        backendCode: `import { prefix } from "@ex/helper";
export function invoke(msg) { return [0, { echoed: prefix(msg.input.text) }]; }
export function resume(outcome) { return [0, outcome]; }`,
      }),
    );

    reg.publish("@ex/withdep", "1.0.0", mainTar, [{ name: "@ex/helper", version: "2.1.0", tarballBytes: depTar }]);

    const staged = await manager.stagePackage(OWNER, {
      kind: "public-registry",
      registryUrl: reg.registryUrl,
      packageName: "@ex/withdep",
      version: "1.0.0",
    });
    assert.equal(staged.packages.length, 2);
    assert.ok(staged.lifecycleScriptsDetected.includes("@ex/helper:postinstall"));
    await manager.trustAndPin(OWNER, { stagedId: staged.stagedId });

    // Shut down registry: Agent installation must succeed completely registry-free from Controller tarballs!
    await reg.close();
    const assignmentEntry = manager.buildAgentAssignmentEntry("ex.withdep");
    assert.equal(assignmentEntry.packages.length, 2);

    const agentStore = createAgentPackageStore({ storeDir: join(dir, "agent-store"), workerHost: agentHost });

    // 1. Tampered tarball bytes rejected by Agent hash check.
    const tamperedSync = await agentStore.syncAssignment([assignmentEntry], async (integrity) => {
      const real = Buffer.from(manager.getTarballBytes(integrity));
      real[real.length - 1] ^= 0xff;
      return real;
    });
    assert.deepEqual(tamperedSync.active, []);
    assert.equal(tamperedSync.rejected[0]?.reason, "integrity_mismatch");

    // 2. Authentic hashed tarballs install cleanly on Agent without registry and execute with locked dependency.
    const cleanSync = await agentStore.syncAssignment([assignmentEntry], async (integrity) => manager.getTarballBytes(integrity));
    assert.deepEqual(cleanSync.active, [{ pluginId: "ex.withdep", version: "1.0.0" }]);
    assert.deepEqual(cleanSync.rejected, []);
    assert.equal(existsSync(canary), false, "Agent install must never run lifecycle scripts");

    const backend = agentStore.resolveBackend("ex.withdep", "1.0.0");
    assert.ok(backend);
    const inv = await agentHost.invoke({
      userId: "ana",
      pluginId: "ex.withdep",
      runtime: backend.runtime,
      packageDir: backend.packageDir,
      modulePath: backend.modulePath,
      operation: backend.manifest.backend.operations[0],
      input: { text: "café" },
    });
    assert.equal(inv.outcome, "result");
    assert.deepEqual(inv.result.result, { echoed: "helper:café" });

    // 3. Removing from Agent assignment deletes cached package.
    const withdrawnSync = await agentStore.syncAssignment([], async () => null);
    assert.deepEqual(withdrawnSync.active, []);
    assert.equal(agentStore.resolveBackend("ex.withdep", "1.0.0"), null);

    // 4. Startup validation on a fresh Controller restart validates installed set before activation and catches tampering.
    const restarted = createPluginManager({
      storeDir: join(dir, "controller-plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost: ctrlHost,
    });
    assert.equal(restarted.isStartupValidated(), false);

    // Runner refuses to execute before startup validation completes.
    const runner = createPluginRunner({
      pluginManager: restarted,
      workerHost: ctrlHost,
      getControllerModel: () => ({
        revision: 1,
        owners: ["ana"],
        controller: { runtime: CONTROLLER_RUNTIME, reach: ["controller"], active: [{ pluginId: "ex.withdep", version: "1.0.0" }] },
        confirmedReach: {},
        plugins: restarted.toControllerPlugins(),
        policies: [{ name: "p", plugins: ["ex.withdep"] }],
        bindings: [{ id: "p:controller", policy: "p", selector: { kind: "controller" } }],
        agents: [],
        pairings: [],
        sessions: [],
      }),
      getUserEnabled: () => ["ex.withdep"],
    });
    const beforeStartup = await runner.invoke({
      caller: { userId: "ana" },
      request: { callId: "c-pre", operation: "ex.withdep/v1/echo", target: { kind: "controller" }, input: { text: "hi" } },
    });
    assert.equal(beforeStartup.outcome, "error");
    assert.equal(beforeStartup.error.code, "unavailable");

    const startupOk = await restarted.validateStartup();
    assert.equal(startupOk.ok, true);
    assert.deepEqual(startupOk.validatedPlugins, ["ex.withdep"]);
    assert.deepEqual(startupOk.activatedTargets, []);

    // Tamper with an installed package.json on disk -> startup validation catches tree mismatch BEFORE loading!
    writeFileSync(join(dir, "controller-plugins", "installed", "ex.withdep", "1.0.0", "package.json"), "{broken json");
    const startupTampered = await restarted.validateStartup();
    assert.equal(startupTampered.ok, false);
    assert.equal(startupTampered.issues[0]?.code, "integrity_mismatch");
  } finally {
    await agentHost.close();
    await ctrlHost.close();
    await reg.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trust revocation interrupts active calls and blocks new ones for everyone", async () => {
  const dir = scratch();
  const workerHost = createWorkerHost({ role: "controller", storeDir: join(dir, "worker") });
  let manager;
  try {
    await workerHost.recover();
    manager = createPluginManager({
      storeDir: join(dir, "controller-plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost,
      onAccessRevoked(userId, pluginId) {
        workerHost.interruptWhere((h) => h.userId === userId && h.pluginId === pluginId, "access_revoked");
      },
      onTrustRevoked(pluginId) {
        workerHost.interruptWhere((h) => h.pluginId === pluginId, "access_revoked");
      },
    });

    // Local plugin that yields a slow `state.read` host op.
    const localDir = join(dir, "slow-plugin");
    mkdirSync(localDir, { recursive: true });
    for (const file of makeJsPluginFiles({
      name: "@ex/grants",
      version: "1.0.0",
      pluginId: "ex.grants",
      backendCode: `export function invoke(msg) {
  return [1, { operation: "state.read", input: { key: msg.input.text } }];
}
export function resume(outcome) {
  return [0, { echoed: String(outcome.result?.value ?? "") }];
}`,
    })) {
      writeFileSync(join(localDir, file.path), file.content);
    }

    const staged = await manager.stagePackage(OWNER, { kind: "local", directory: localDir });
    await manager.trustAndPin(OWNER, { stagedId: staged.stagedId });

    const model = () => ({
      revision: 1,
      owners: ["ana"],
      controller: { runtime: CONTROLLER_RUNTIME, reach: ["controller"], active: [{ pluginId: "ex.grants", version: "1.0.0" }] },
      confirmedReach: {},
      plugins: manager.toControllerPlugins(),
      policies: [{ name: "team", plugins: ["ex.grants"] }],
      bindings: [{ id: "team:controller", policy: "team", selector: { kind: "controller" } }],
      agents: [],
      pairings: [],
      sessions: [],
    });

    let releaseHostOp;
    let hostOpStarted;
    const hostOpStartedP = new Promise((r) => (hostOpStarted = r));
    const runner = createPluginRunner({
      pluginManager: manager,
      workerHost,
      getControllerModel: model,
      getUserEnabled: () => ["ex.grants"],
      hostHandlers: {
        "state.read": async ({ input, signal }) => {
          if (input.key === "slow") {
            hostOpStarted();
            await new Promise((resolve, reject) => {
              releaseHostOp = resolve;
              signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
            });
          }
          return { result: { value: `val:${input.key}` } };
        },
      },
    });

    const caraRes = await runner.invoke({
      caller: { userId: "cara" },
      request: { callId: "c3", operation: "ex.grants/v1/echo", target: { kind: "controller" }, input: { text: "fast" } },
    });
    assert.equal(caraRes.outcome, "result");
    assert.deepEqual(caraRes.result.result, { echoed: "val:fast" });
    const benCallP = runner.invoke({
      caller: { userId: "ben" },
      request: { callId: "c2", operation: "ex.grants/v1/echo", target: { kind: "controller" }, input: { text: "slow" } },
    });
    await hostOpStartedP;
    manager.revokeTrust(OWNER, { pluginId: "ex.grants" });
    releaseHostOp?.();
    const benRes = await benCallP;
    assert.equal(benRes.outcome, "error");
    assert.equal(benRes.error.code, "interrupted");
    assert.equal(benRes.error.reason, "access_revoked");

    const caraAfterTrustRevoke = await runner.invoke({
      caller: { userId: "cara" },
      request: { callId: "c4", operation: "ex.grants/v1/echo", target: { kind: "controller" }, input: { text: "fast" } },
    });
    assert.equal(caraAfterTrustRevoke.outcome, "error");
    assert.equal(caraAfterTrustRevoke.error.code, "unknown_operation");
  } finally {
    await workerHost.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Agent package store keeps retired package directories until in-flight holds release and cleans them up immediately after", async () => {
  const dir = scratch();
  const reg = await startSyntheticRegistry();
  const ctrlHost = createWorkerHost({ role: "controller", storeDir: join(dir, "ctrl-worker") });
  const agentHost = createWorkerHost({ role: "agent", storeDir: join(dir, "agent-worker"), target: { kind: "server", environmentId: "env-a" } });

  try {
    await ctrlHost.recover();
    await agentHost.recover();

    const manager = createPluginManager({
      storeDir: join(dir, "controller-plugins"),
      controllerRuntime: CONTROLLER_RUNTIME,
      workerHost: ctrlHost,
    });

    const publishVersion = (version, marker) => {
      const files = makeJsPluginFiles({
        name: "@ex/drain",
        version,
        pluginId: "ex.drain",
        backendCode: `import { readFileSync } from "node:fs";
export function invoke() {
  return [0, { echoed: readFileSync(new URL("./bundled.txt", import.meta.url), "utf8") }];
}
export function resume(outcome) { return [0, outcome]; }`,
      });
      files.push({ path: "bundled.txt", content: marker });
      reg.publish("@ex/drain", version, packTarball(files));
    };

    publishVersion("1.0.0", "marker-1.0.0");
    publishVersion("2.0.0", "marker-2.0.0");

    const stage1 = await manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: reg.registryUrl, packageName: "@ex/drain", version: "1.0.0" });
    await manager.trustAndPin(OWNER, { stagedId: stage1.stagedId });
    const assign1 = manager.buildAgentAssignmentEntry("ex.drain");

    const agentStore = createAgentPackageStore({ storeDir: join(dir, "agent-store"), workerHost: agentHost });
    const fetchBytes = async (integrity) => manager.getTarballBytes(integrity);

    const sync1 = await agentStore.syncAssignment([assign1], fetchBytes);
    assert.deepEqual(sync1.active, [{ pluginId: "ex.drain", version: "1.0.0" }]);

    // Hold two concurrent leases on 1.0.0 while upgrading to 2.0.0.
    const holdA = agentStore.acquireBackend("ex.drain", "1.0.0");
    const holdB = agentStore.acquireBackend("ex.drain", "1.0.0");
    assert.ok(holdA && holdB);
    const dirV1 = holdA.packageDir;
    assert.equal(readFileSync(join(dirV1, "bundled.txt"), "utf8"), "marker-1.0.0");

    const stage2 = await manager.stagePackage(OWNER, { kind: "public-registry", registryUrl: reg.registryUrl, packageName: "@ex/drain", version: "2.0.0" });
    await manager.trustAndPin(OWNER, { stagedId: stage2.stagedId });
    const assign2 = manager.buildAgentAssignmentEntry("ex.drain");

    const sync2 = await agentStore.syncAssignment([assign2], fetchBytes);
    assert.deepEqual(sync2.active, [{ pluginId: "ex.drain", version: "2.0.0" }]);
    assert.deepEqual(agentStore.activePlugins(), [{ pluginId: "ex.drain", version: "2.0.0" }]);
    assert.equal(agentStore.resolveBackend("ex.drain", "1.0.0"), null, "retired version is no longer resolvable for new calls");
    assert.equal(agentStore.acquireBackend("ex.drain", "1.0.0"), null);

    // Both directories exist on disk while 1.0.0 holds remain active.
    const backendV2 = agentStore.acquireBackend("ex.drain", "2.0.0");
    assert.ok(backendV2);
    assert.equal(readFileSync(join(dirV1, "bundled.txt"), "utf8"), "marker-1.0.0");
    assert.equal(readFileSync(join(backendV2.packageDir, "bundled.txt"), "utf8"), "marker-2.0.0");

    // Releasing the first hold (even twice) must keep 1.0.0 until the second hold finishes.
    holdA.release();
    holdA.release();
    assert.equal(existsSync(dirV1), true);
    assert.equal(readFileSync(join(dirV1, "bundled.txt"), "utf8"), "marker-1.0.0");

    // Releasing the last 1.0.0 hold removes 1.0.0 immediately while keeping 2.0.0 intact.
    holdB.release();
    assert.equal(existsSync(dirV1), false);
    assert.equal(existsSync(backendV2.packageDir), true);

    // Withdrawing 2.0.0 while held retains 2.0.0 until released, then removes both version and plugin dirs.
    const syncEmpty = await agentStore.syncAssignment([], fetchBytes);
    assert.deepEqual(syncEmpty.active, []);
    assert.deepEqual(agentStore.activePlugins(), []);
    assert.equal(existsSync(backendV2.packageDir), true);

    // Same-version reinstall with a different fingerprint while 2.0.0 is still held installs beside it.
    const altFiles = makeJsPluginFiles({
      name: "@ex/drain",
      version: "2.0.0",
      pluginId: "ex.drain",
      backendCode: `import { readFileSync } from "node:fs";
export function invoke() {
  return [0, { echoed: readFileSync(new URL("./bundled.txt", import.meta.url), "utf8") }];
}
export function resume(outcome) { return [0, outcome]; }`,
    });
    altFiles.push({ path: "bundled.txt", content: "marker-2.0.0-reinstalled" });
    const altTar = packTarball(altFiles);
    const altIntegrity = sha512Integrity(altTar);
    const assign2Alt = { ...assign2, packages: [{ ...assign2.packages[0], integrity: altIntegrity }] };

    const sync2Alt = await agentStore.syncAssignment([assign2Alt], async (integrity) => (integrity === altIntegrity ? altTar : null));
    assert.deepEqual(sync2Alt.active, [{ pluginId: "ex.drain", version: "2.0.0" }]);
    const backendV2Alt = agentStore.resolveBackend("ex.drain", "2.0.0");
    assert.ok(backendV2Alt);
    assert.notEqual(backendV2Alt.packageDir, backendV2.packageDir);
    assert.equal(readFileSync(join(backendV2.packageDir, "bundled.txt"), "utf8"), "marker-2.0.0");
    assert.equal(readFileSync(join(backendV2Alt.packageDir, "bundled.txt"), "utf8"), "marker-2.0.0-reinstalled");

    // Releasing the original 2.0.0 hold removes only the original directory, leaving the new one intact.
    backendV2.release();
    assert.equal(existsSync(backendV2.packageDir), false);
    assert.equal(existsSync(backendV2Alt.packageDir), true);

    // Final withdrawal with a held lease cleans up both the version directory and the empty plugin directory.
    const holdAlt = agentStore.acquireBackend("ex.drain", "2.0.0");
    assert.ok(holdAlt);
    await agentStore.syncAssignment([], fetchBytes);
    assert.equal(existsSync(holdAlt.packageDir), true);
    holdAlt.release();
    assert.equal(existsSync(holdAlt.packageDir), false);
    assert.equal(existsSync(join(dir, "agent-store", "agent-packages", "ex.drain")), false);
  } finally {
    await agentHost.close();
    await ctrlHost.close();
    await reg.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
