// Shared by the tests that add plugins: a Controller with servers and people, a plugin that answers
// where it runs, the request that the Controller's page sends, and what that request changes.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveAgentConfiguration } from "../../src/agent/config.mjs";
import { startAgent } from "../../src/agent/runtime.mjs";
import { signIn } from "./extensions.mjs";
import { createFakeServers } from "./fake-t3.mjs";
import { CONTRACT_HEADERS, enrollAndApproveAgent, startController, startOidcProvider, waitFor, writePluginPackage } from "./policy-helpers.mjs";

export const PLUGIN = "example.links";
export const SERVERS = { a: "http://127.0.0.1:46101", b: "http://127.0.0.1:46102" };
export const OPERATION = `${PLUGIN}/v1/where`;

/** A scratch folder, a provider and servers, with everything that `open` received stopped at the end. */
export async function world(t) {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-adding-"));
  const provider = await startOidcProvider();
  const servers = createFakeServers();
  servers.add(SERVERS.a, "env-a", { label: "Server A" });
  servers.add(SERVERS.b, "env-b", { label: "Server B" });
  const running = new Set();
  t.after(async () => {
    for (const one of [...running].reverse()) await one.stop().catch(() => {});
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  });
  const stop = async (one) => {
    running.delete(one);
    await one.stop();
  };
  const start = async (from = {}) => {
    const controller = await startController({ scratch, provider, connector: servers.connector, ...from });
    running.add(controller);
    return controller;
  };
  return {
    scratch,
    servers,
    running,
    stop,
    start,
    /** The same Controller on the store it left, once this process has let go of its connections to the one before. */
    async again({ state, port, from = null, combinedServer = null }) {
      if (from) cpSync(from, state, { recursive: true });
      const controller = await start({ stateDir: state, listenPort: port, combinedServer });
      // Enough requests at once to use every idle connection, because one that is dead fails its request.
      const answered = async () => (await Promise.allSettled(Array.from({ length: 8 }, () => controller.api("auth/session")))).every(({ status }) => status === "fulfilled");
      await waitFor(answered, { label: "the Controller answers" });
      return controller;
    },
    async session(controller, sub, name) {
      provider.setUser({ sub, name, email: `${name.toLowerCase()}@example.com` });
      return (await signIn(controller, provider)).done.body.session;
    },
    async agent(controller, session, name, agentRuntimeOptions) {
      const enrolled = await enrollAndApproveAgent({ scratch, controller, ownerSession: session, serverUrl: SERVERS[name], connector: servers.connector, name: `server-${name}`, agentRuntimeOptions });
      running.add(enrolled.agent);
      return enrolled;
    },
    /** An Agent that asks to join and waits for approval. */
    async waiting(controller, name, options = {}) {
      const configuration = resolveAgentConfiguration({ state: join(scratch, `waiting-${name}`), "agent-controller": controller.origin, "agent-server": SERVERS[name] }, {});
      const agent = await startAgent(configuration, { connector: servers.connector, heartbeatMs: 5_000, retryBaseMs: 50, retryMaxMs: 250, ...options });
      running.add(agent);
      return { agent, agentId: agent.enrollment().agentId };
    },
  };
}

/** A backend that answers what `config.read` returns to it. */
export const READS_SETTINGS = "export const invoke = () => [1, { operation: \"config.read\", input: {} }];\nexport const resume = ({ result }) => [0, result];\n";

/** A plugin whose operation answers which version runs, unless `code` is another backend. `load` is code that runs when its module is loaded. */
export function writePlugin(scratch, version, { pluginId = PLUGIN, load = "", code = `export const invoke = () => [0, { version: ${JSON.stringify(version)} }];\nexport const resume = (outcome) => [0, outcome];\n`, manifest = {}, backend = {}, ...pkg } = {}) {
  return writePluginPackage(
    join(scratch, `links-${version}-${Math.random().toString(36).slice(2, 8)}`),
    {
      name: "@example/kiroshi-links",
      version,
      type: "module",
      ...pkg,
      kiroshi: {
        pluginId,
        hostApi: "^1.0.0",
        places: ["controller", "server"],
        access: { required: ["config.read"] },
        configuration: { settings: { label: { type: "string" } } },
        backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.3", operations: [{ name: `${pluginId}/v1/where`, input: { type: "object" }, result: { type: "object" }, access: ["config.read"], thread: "none" }], ...backend },
        ...manifest,
      },
    },
    { "backend.mjs": `${load}\n${code}` },
  );
}

export const stage = async (controller, session, body) => {
  const staged = await controller.api("plugins/stage", { method: "POST", session, body, headers: CONTRACT_HEADERS });
  assert.equal(staged.status, 201, JSON.stringify(staged.body));
  return staged.body;
};
export const add = (controller, session, body, headers = CONTRACT_HEADERS) => controller.api("plugins/add", { method: "POST", session, body, headers });

/** What the screen sends: the exposure of each place that is chosen or that an owner's policy keeps. */
export const requestFor = (staged, requestId, places = "everywhere", use = "on") => ({
  requestId,
  stagedId: staged.stagedId,
  places,
  use,
  confirm: staged.places.filter(({ target, byPolicy }) => byPolicy || places === "everywhere" || places.some(({ kind, agentId }) => kind === target.kind && agentId === target.agentId)).flatMap(({ exposure }) => (exposure ? [exposure] : [])),
  expectedRevision: staged.revision,
  expectedBaseRevision: staged.baseRevision,
});
/** What the update page sends for a plugin that runs everywhere, or in the `places` it names from now on. */
export const updateFor = (staged, requestId, more = {}) => {
  const { places: _places, use: _use, ...request } = requestFor(staged, requestId, more.places);
  return { ...request, ...more };
};
export const update = (controller, session, body, headers = CONTRACT_HEADERS) => controller.api("plugins/update", { method: "POST", session, body, headers });

/** Makes each Agent of this process that starts from now on report the platform it is given, and nothing else read it. */
export function reportPlatforms(t) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  let reported = platform.value;
  Object.defineProperty(process, "platform", { configurable: true, get: () => (new Error().stack.includes("/src/agent/runtime.mjs") ? reported : platform.value) });
  t.after(() => Object.defineProperty(process, "platform", platform));
  return { here: platform.value, other: platform.value === "darwin" ? "linux" : "darwin", report: (name) => (reported = name) };
}

export const refusalOf = ({ status, body }) => [status, body.error?.reason, body.error?.names];

/** Everything adding a plugin changes, as the owner's page reads it. */
export async function records(controller, session) {
  const [plugins, policies, configuration, history] = await Promise.all([controller.api("plugins", { session }), controller.v1("policies", { session }), controller.api("configuration", { session }), controller.api("controller/history", { session })]);
  const { base } = configuration.body;
  return {
    pins: plugins.body.plugins.map(({ pluginId, version, uses }) => [pluginId, version, uses]),
    bindings: policies.body.bindings.map(({ id }) => id),
    revision: policies.body.revision,
    base: [base.latest.revision, Object.fromEntries(Object.entries(base.latest.layer.plugins).map(([pluginId, { enabled }]) => [pluginId, enabled]))],
    added: history.body.history.filter(({ kind }) => kind === "plugin.add").length,
  };
}
