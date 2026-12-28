// A Controller with made-up people, servers and published plugins, for looking at its page in a browser.
// Run it alone to keep one running and open the address it prints:
//
//   node scripts/controller-page-check/world.mjs
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveAgentConfiguration } from "../../packages/service/src/agent/config.mjs";
import { startAgent } from "../../packages/service/src/agent/runtime.mjs";
import { signIn } from "../../packages/service/test/support/extensions.mjs";
import { createFakeServers } from "../../packages/service/test/support/fake-t3.mjs";
import { startNpm } from "../../packages/service/test/support/npm.mjs";
import { add, requestFor, stage } from "../../packages/service/test/support/adding.mjs";
import { enrollAndApproveAgent, startController, startOidcProvider, waitFor, writePluginPackage } from "../../packages/service/test/support/policy-helpers.mjs";

export const PEOPLE = {
  ana: { sub: "owner-1", name: "Ana Lee", email: "ana@example.com" },
  ben: { sub: "ben", name: "Ben Ortiz", email: "ben@example.com" },
  chloe: { sub: "chloe", name: "Chloe Park", email: "chloe@example.com" },
  dev: { sub: "dev", name: "Dev Rao", email: "dev@example.com" },
};
const environment = (name) => `env-${name.replace(" ", "-")}`;
const SERVERS = { studio: "http://127.0.0.1:46201", "build box": "http://127.0.0.1:46202", "lab-pc": "http://127.0.0.1:46203" };

/** The published plugins. `servers` runs on servers, `both` on the Controller too, and the others on the Controller alone. */
const PLUGINS = [
  { name: "@northwind/kiroshi-issue-links", id: "northwind.issue-links", title: "Issue Links", version: "1.2.1", where: "both", access: ["config.read", "connection.call"], description: "Turns issue numbers in a conversation into links with the issue's title and state.", daysAgo: 21, weekly: 2310 },
  { name: "@northwind/kiroshi-deploy-status", id: "northwind.deploy-status", title: "Deploy Status", version: "2.0.0", access: ["config.read", "thread.read", "connection.call"], optional: ["thread.command"], description: "Shows whether the branch of the open thread is deployed, and where.", settings: { place: { type: "string", title: "Where it shows", enum: ["header", "sidebar"] } }, daysAgo: 6, weekly: 640 },
  { name: "@acme-robotics/kiroshi-host-monitor", id: "acme.host-monitor", title: "Host Monitor", version: "0.1.3", where: "servers", access: ["state.write"], description: "Shows how busy each server is beside your threads: processor, memory and disk.", daysAgo: 34, weekly: 145 },
  { name: "@acme-robotics/kiroshi-release-train", id: "acme.release-train", title: "Release Train", version: "3.1.0", access: ["thread.read"], description: "Shows which release your change will be in, and what still blocks it.", daysAgo: 1, weekly: 88 },
  { name: "kiroshi-standup-notes", id: "mira.standup-notes", title: "Standup Notes", version: "0.0.9", access: ["thread.read", "state.write"], description: "Writes a short summary of what your threads did yesterday.", daysAgo: 120, weekly: 12, maintainers: ["mira-k"] },
];

const REPOSITORIES = { "@northwind": "https://github.com/northwind", "@acme-robotics": "https://github.com/acme-robotics" };

/** `settings` adds to the plugin's settings, `node` is the Node.js that it needs, and `notes` its changelog. */
function writePackage(scratch, { name, id, title, version, where = "controller", access, optional = [], description, settings = {}, node, notes }) {
  const kiroshi = {
    pluginId: id,
    hostApi: "^1.0.0",
    places: { controller: ["controller"], both: ["controller", "server"], servers: ["server"] }[where],
    access: { required: access, optional },
    configuration: { title, description, settings: { shown: { type: "boolean", title: "Show it" }, ...settings } },
    frontend: { module: "frontend.mjs" },
    backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.3", ...(where === "servers" && { requires: ["server-host"] }), operations: [{ name: `${id}/v1/read`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" }] },
  };
  const directory = writePluginPackage(join(scratch, `${id}-${version}`), { name, version, description, type: "module", keywords: ["kiroshi-plugin"], ...(node && { engines: { node } }), kiroshi }, { "backend.mjs": "export const invoke = () => [0, {}];\nexport const resume = (outcome) => [0, outcome];\n", "frontend.mjs": "export default { register() {} };\n" });
  if (notes) writeFileSync(join(directory, "CHANGELOG.md"), notes);
  return directory;
}

/** Starts it. `servers` are the ones that joined and are paired. Everybody has signed in before. */
export async function startWorld({ servers = ["studio"], buildDir } = {}) {
  const cleanups = [];
  const t = { after: (cleanup) => cleanups.push(cleanup), mock: { method: (object, name, replacement) => (object[name] = replacement) } };
  const stop = async () => {
    for (const cleanup of cleanups.reverse()) await Promise.resolve().then(cleanup).catch(() => {});
  };
  try {
    const scratch = mkdtempSync(join(tmpdir(), "kiroshi-controller-page-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const provider = await startOidcProvider();
    t.after(() => provider.close());
    const npm = await startNpm(t);
    const publish = (plugin) => {
      const scope = REPOSITORIES[plugin.name.split("/")[0]];
      npm.publish(writePackage(scratch, plugin), { ...plugin, ...(scope && { repository: `${scope}/kiroshi-plugins` }) });
    };
    for (const plugin of PLUGINS) publish(plugin);
    /** How far the Controller's clock is ahead. It asks npm again only after a while. */
    let ahead = 0;
    const fake = createFakeServers();
    for (const [name, url] of Object.entries(SERVERS)) fake.add(url, environment(name), { label: name });
    const start = async (from = {}) => {
      const controller = await startController({ scratch, provider, connector: fake.connector, buildDir, clock: () => Date.now() + ahead, ...from });
      t.after(() => controller.stop());
      return controller;
    };
    let controller = await start();

    const sessions = {};
    for (const [who, user] of Object.entries(PEOPLE)) {
      provider.setUser(user);
      sessions[who] = (await signIn(controller, provider)).done.body.session;
    }
    provider.setUser(PEOPLE.ana);

    const pair = (name, who) => controller.api("pairings", { method: "POST", session: sessions[who], body: { link: fake.link(SERVERS[name]), environmentId: environment(name) } });

    /** A T3 Code server joins: an owner approves it, and somebody pairs it. `node` is the Node.js that it says it has. */
    async function addServer(name, { paired = true, node = process.versions.node } = {}) {
      const own = Object.getOwnPropertyDescriptor(process.versions, "node");
      Object.defineProperty(process.versions, "node", { ...own, value: node });
      const { agent } = await enrollAndApproveAgent({ scratch, controller, ownerSession: sessions.ana, serverUrl: SERVERS[name], connector: fake.connector, name }).finally(() => Object.defineProperty(process.versions, "node", own));
      t.after(() => agent.stop());
      if (!paired) return agent;
      await pair(name, "ana");
      await waitFor(() => agent.status().server.state === "confirmed", { label: `${name} is ready` });
      return agent;
    }
    for (const name of servers) await addServer(name);
    return {
      origin: controller.origin,
      state: controller.state,
      provider,
      npm,
      sessions,
      addServer,
      pair,
      stop,
      /** Adds a published plugin everywhere, on for everyone, and lets each of `people` use it. */
      async install(id, people = []) {
        const { name, version, access } = PLUGINS.find((plugin) => plugin.id === id);
        const staged = await stage(controller, sessions.ana, { source: "npm", packageName: name, version });
        const { status, body } = await add(controller, sessions.ana, requestFor(staged, `add-${id}`));
        if (status !== 201) throw new Error(`${name} was not added: ${JSON.stringify(body)}`);
        for (const who of people) await controller.api(`plugins/${id}/grants`, { method: "POST", session: sessions[who], body: { access } });
      },
      /** Publishes a newer version of a plugin, with what is different in it, and lets the Controller ask npm again. */
      release(id, version, changes) {
        publish({ ...PLUGINS.find((plugin) => plugin.id === id), daysAgo: 1, version, ...changes });
        ahead += 60 * 60 * 1000;
      },
      /** Changes the team settings of one plugin. */
      async setForEveryone(id, settings) {
        const { layer, revision } = (await controller.api("configuration", { session: sessions.ana })).body.base.latest;
        const { status, body } = await controller.api("configuration/base", { method: "POST", session: sessions.ana, body: { expectedRevision: revision, layer: { ...layer, plugins: { ...layer.plugins, [id]: { ...layer.plugins[id], settings } } } } });
        if (status !== 201) throw new Error(`The team settings were not published: ${JSON.stringify(body)}`);
      },
      /** A fresh Agent asks to join and waits for the owner to compare its fingerprint. */
      async requestServer(name) {
        const config = resolveAgentConfiguration({ state: join(scratch, name), "agent-controller": controller.origin, "agent-server": SERVERS[name] }, {});
        const agent = await startAgent(config, { connector: fake.connector, backoffBaseMs: 50, backoffMaxMs: 250 });
        t.after(() => agent.stop());
        return waitFor(() => agent.enrollment(), { label: `${name} asks to join` });
      },
      /** The Controller starts again and now also runs beside a T3 Code server, under the same account. */
      async becomeCombined() {
        await controller.stop();
        controller = await start({ stateDir: controller.state, listenPort: controller.port, combinedServer: SERVERS["build box"] });
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { origin, stop } = await startWorld();
  console.log(`${origin}/controller`);
  process.once("SIGINT", () => void stop().then(() => process.exit(0)));
}
