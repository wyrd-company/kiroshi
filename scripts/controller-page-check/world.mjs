// A Controller with made-up people, servers and published plugins, for looking at its page in a browser.
// Run it alone to keep one running and open the address it prints:
//
//   node scripts/controller-page-check/world.mjs
import { exec, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { resolveAgentConfiguration } from "../../packages/service/src/agent/config.mjs";
import { KIROSHI_BACKEND_CONTRACTS } from "../../packages/service/src/agent/crypto.mjs";
import { startAgent } from "../../packages/service/src/agent/runtime.mjs";
import { signIn } from "../../packages/service/test/support/extensions.mjs";
import { createFakeServers } from "../../packages/service/test/support/fake-t3.mjs";
import { startGithub } from "../../packages/service/test/support/github.mjs";
import { startNpm } from "../../packages/service/test/support/npm.mjs";
import { add, requestFor, stage } from "../../packages/service/test/support/adding.mjs";
import { OPENBAO_TOKEN, startOpenBao } from "../../packages/service/test/support/openbao.mjs";
import { applyOwnerChange, enrollAndApproveAgent, startController, startOidcProvider, waitFor, writePluginPackage } from "../../packages/service/test/support/policy-helpers.mjs";
import { startSyntheticT3Server } from "../packaging/synthetic-t3-server.mjs";

export const PEOPLE = {
  ana: { sub: "owner-1", name: "Ana Lee", email: "ana@example.com" },
  ben: { sub: "ben", name: "Ben Ortiz", email: "ben@example.com" },
  chloe: { sub: "chloe", name: "Chloe Park", email: "chloe@example.com" },
  dev: { sub: "dev", name: "Dev Rao", email: "dev@example.com" },
};
const environment = (name) => `env-${name.replace(" ", "-")}`;
const SERVERS = { studio: "http://127.0.0.1:46201", "build box": "http://127.0.0.1:46202", "lab-pc": "http://127.0.0.1:46203", "test rig": "http://127.0.0.1:46204", "render farm": "http://127.0.0.1:46205", "old mill": "http://127.0.0.1:46206", atelier: "http://127.0.0.1:46207", bakery: "http://127.0.0.1:46208" };
const KIROSHI = fileURLToPath(new URL("../../packages/service/bin/kiroshi-service.mjs", import.meta.url));

/** The program that Commit Identity needs on each server, and the check that looks for it there. */
const HELPER = "@northwind/commit-identity-helper";
const HELPER_CHECK = `target.kind === "controller" || (process.env.PATH ?? "").split(delimiter).some((folder) => existsSync(join(folder, "commit-identity")))
    ? { state: "ready" }
    : { state: "action-needed", title: "Install the Git helper", text: "Commit Identity works through a small helper that runs in front of git.", command: "npm install --global ${HELPER}" }`;
/** A check that does something else on each server: it fails, gives no answer, and answers nonsense. */
const MOODY_CHECK = `target.environmentId === "env-build-box" ? null.nothing : target.environmentId === "env-test-rig" ? (() => { for (;;); })() : target.environmentId === "env-render-farm" ? { ready: true } : { state: "ready" }`;

/** A plugin with every kind of setting, each kind that only owners see, and a service with a credential beside one without. */
const REVIEW_DESK = {
  name: "@northwind/kiroshi-review-desk",
  id: "northwind.review-desk",
  title: "Review Desk",
  version: "1.0.0",
  contract: "1.5",
  access: ["config.read", "connection.call:northwind.review-desk.tracker", "connection.call:northwind.review-desk.builds"],
  description: "Collects what waits for a review and asks the right people for it.",
  settings: {
    shown: undefined,
    place: { type: "string", title: "Where it shows", enum: ["header", "sidebar", "footer"] },
    preview: { type: "boolean", title: "Show a preview", description: "People see it when they point at a review." },
    greeting: { type: "string", title: "Greeting", maxLength: 60 },
    contact: { type: "string", title: "Who to ask", description: "Shown when a review fails.", format: "email" },
    handbook: { type: "string", title: "Review handbook", format: "uri" },
    reviewers: { type: "integer", title: "Reviewers for each change", minimum: 1, maximum: 5 },
    share: { type: "number", title: "Share of changes to sample", minimum: 0, maximum: 1 },
    notice: { type: "string", title: "Notice above each review", format: "multiline" },
    labels: { type: "array", title: "Labels", description: "Added to each new review.", items: { type: "string" }, maxItems: 8 },
    days: { type: "array", title: "Review days", items: { type: "string", enum: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] } },
    meetings: { type: "array", title: "Rounds with a meeting", description: "One for each round, in order.", items: { type: "boolean" } },
    owners: { type: "object", title: "Reviewers for folders", entries: { key: { title: "Folder" }, value: { title: "Email", format: "email" } } },
    queues: {
      type: "array",
      title: "Queues",
      items: { type: "object", properties: { title: { type: "string", title: "Name", minLength: 1 }, hours: { type: "integer", title: "Answer within hours", minimum: 1 }, order: { type: "string", title: "Order", enum: ["oldest first", "smallest first"] }, urgent: { type: "boolean", title: "Ring for it" } } },
    },
    advancedRules: { type: "object", title: "More rules", description: "As the plugin's own documentation describes them." },
    handle: { type: "string", title: "Your handle", own: true },
    signature: { type: "string", title: "Your signature", own: true, format: "multiline" },
  },
  ownerSettings: {
    project: { type: "string", title: "Project key", description: "Reviews are filed there.", pattern: "[A-Z]{2,5}", patternHint: "Two to five capital letters, such as KIR." },
    budget: { type: "integer", title: "Calls each hour", minimum: 1 },
    archive: { type: "boolean", title: "Keep finished reviews" },
  },
  connections: [
    { name: "tracker", title: "Issue tracker", actions: ["issues.read", "issues.comment"], credential: true, signed: true, personOnly: true, controllerOnly: true },
    { name: "builds", title: "Build server", actions: ["status"], credential: false },
  ],
  daysAgo: 12,
  weekly: 410,
};

/** The published plugins. `servers` runs on servers, `both` on the Controller too, and the others on the Controller alone. */
const PLUGINS = [
  { name: "@northwind/kiroshi-issue-links", id: "northwind.issue-links", title: "Issue Links", contract: "1.6", icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="11" fill="#4264cf"/><path d="M20 14l-4 20m16-20-4 20M14 20h22M12 28h22" fill="none" stroke="white" stroke-width="3" stroke-linecap="round"/></svg>', version: "1.2.1", where: "both", access: ["config.read", "connection.call"], description: "Turns issue numbers in a conversation into links with the issue's title and state.", daysAgo: 21, weekly: 2310 },
  { name: "@northwind/kiroshi-deploy-status", id: "northwind.deploy-status", title: "Deploy Status", version: "2.0.0", access: ["config.read", "thread.read", "connection.call"], optional: ["thread.command"], description: "Shows whether the branch of the open thread is deployed, and where.", settings: { place: { type: "string", title: "Where it shows", enum: ["header", "sidebar"] } }, daysAgo: 6, weekly: 640 },
  { name: "@acme-robotics/kiroshi-host-monitor", id: "acme.host-monitor", title: "Host Monitor", version: "0.1.3", where: "servers", access: ["state.write"], description: "Shows how busy each server is beside your threads: processor, memory and disk.", daysAgo: 34, weekly: 145 },
  { name: "@acme-robotics/kiroshi-release-train", id: "acme.release-train", title: "Release Train", version: "3.1.0", access: ["thread.read"], description: "Shows which release your change will be in, and what still blocks it.", daysAgo: 1, weekly: 88 },
  REVIEW_DESK,
  {
    name: "@northwind/kiroshi-commit-identity",
    id: "northwind.commit-identity",
    title: "Commit Identity",
    version: "1.4.0",
    contract: "1.6",
    where: "both",
    check: HELPER_CHECK,
    setup: 'settings.name ? true : { name: "Commits need a name." }',
    access: ["config.read"],
    description: "Commits and pushes from your threads use your own name, email and SSH key.",
    settings: {
      shown: undefined,
      when: { type: "string", title: "Give threads your identity", enum: ["When I open them", "When they are made", "When I ask"] },
      name: { type: "string", title: "Name", own: true, suggest: "account.name" },
      defaultEmail: { type: "string", title: "Default email", own: true, suggest: "account.email", format: "email" },
      sshPublicKey: { type: "string", title: "SSH public key", own: true, format: "multiline" },
    },
    daysAgo: 8,
    weekly: 1870,
  },
  { name: "@northwind/kiroshi-prompts", id: "northwind.prompts", title: "Quick Prompts", version: "0.4.0", access: ["state.read"], description: "Keeps the prompts you use often.", settings: { shown: undefined }, daysAgo: 40, weekly: 930 },
  { name: "@acme-robotics/kiroshi-tool-shelf", id: "acme.tool-shelf", title: "Tool Shelf", version: "0.2.0", contract: "1.4", where: "both", check: MOODY_CHECK, access: ["state.read"], description: "Shows the tools that each server has.", settings: { shown: undefined }, daysAgo: 60, weekly: 31 },
  { name: "kiroshi-standup-notes", id: "mira.standup-notes", title: "Standup Notes", version: "0.0.9", access: ["thread.read", "state.write"], description: "Writes a short summary of what your threads did yesterday.", daysAgo: 120, weekly: 12, maintainers: ["mira-k"] },
];

/** The packages that two organizations keep on GitHub. The last one is no plugin. */
const ON_GITHUB = [
  { name: "@acme-robotics/kiroshi-robot-logs", id: "acme.robot-logs", title: "Robot Logs", version: "0.8.4", where: "both", access: ["thread.read"], description: "Opens the log of a test robot in a panel beside the thread.", daysAgo: 14 },
  { name: "@acme-robotics/kiroshi-parts-list", id: "acme.parts-list", title: "Parts List", version: "1.4.0", access: ["config.read"], description: "Finds a part by its number and says how many are left.", daysAgo: 3 },
  { name: "@acme-labs/sensor-tools", id: "acme.sensor-tools", title: "Sensor Tools", version: "2.0.0", access: [], description: "Reads sensors.", keywords: [] },
];

const REPOSITORIES = { "@northwind": "https://github.com/northwind", "@acme-robotics": "https://github.com/acme-robotics" };

/** `settings` adds to the plugin's settings, `check` answers what is left to do on a `target`, `setup` whether a person with these `settings` is ready, `node` is the Node.js that it needs, and `notes` its changelog. */
function writePackage(scratch, { name, id, title, version, where = "controller", icon, access, optional = [], description, settings = {}, ownerSettings, connections, contract = "1.3", check, setup, keywords = ["kiroshi-plugin"], node, notes }) {
  const operation = (own) => ({ name: `${id}/v1/${own}`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" });
  const kiroshi = {
    pluginId: id,
    hostApi: "^1.0.0",
    places: { controller: ["controller"], both: ["controller", "server"], servers: ["server"] }[where],
    ...(icon && { icon }),
    ...(contract === "1.6" ? { uses: access } : { access: { required: access, optional } }),
    configuration: { title, description, settings: { shown: { type: "boolean", title: "Show it" }, ...settings }, ...(ownerSettings && { ownerSettings }) },
    ...(connections && { connections }),
    frontend: { module: "frontend.mjs" },
    backend: { runtime: "javascript", module: "backend.mjs", backendContract: contract, ...(where === "servers" && { requires: ["server-host"] }), operations: [operation("read"), ...(check ? [operation("left-to-do")] : [])], ...(check && { check: `${id}/v1/left-to-do` }) },
  };
  const directory = writePluginPackage(join(scratch, `${id}-${version}`), { name, version, description, type: "module", keywords, ...(node && { engines: { node } }), kiroshi }, { "backend.mjs": `import { existsSync } from "node:fs";\nimport { delimiter, join } from "node:path";\nexport const invoke = ({ operation, target }) => [0, operation.endsWith("/left-to-do") ? (${check ?? "{}"}) : {}];\nexport const resume = (outcome) => [0, outcome];\n${setup ? `export const checkSetup = ({ settings }) => ${setup};\n` : ""}`, "frontend.mjs": "export default { register() {} };\n" });
  if (notes) writeFileSync(join(directory, "CHANGELOG.md"), notes);
  return directory;
}

/**
 * Starts it. `servers` are the ones that joined and are paired. Everybody has signed in before, and each of
 * `owners` is a service owner. With `openBao`, the Controller keeps credentials in a made-up one. `version`
 * is the release that the Controller says it runs.
 */
export async function startWorld({ servers = ["studio"], owners = ["ana"], openBao = false, buildDir, version } = {}) {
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
    npm.publish(writePluginPackage(join(scratch, "helper"), { name: HELPER, version: "1.4.0", bin: { "commit-identity": "helper.mjs" } }, { "helper.mjs": "#!/usr/bin/env node\n" }));
    const github = await startGithub(t);
    for (const plugin of ON_GITHUB) github.publish(writePackage(scratch, plugin), plugin);
    /** How far the Controller's clock is ahead. It asks npm and GitHub again only after a while. */
    let ahead = 0;
    const fake = createFakeServers();
    for (const [name, url] of Object.entries(SERVERS)) fake.add(url, environment(name), { label: name });
    let vault = {};
    if (openBao) {
      const bao = await startOpenBao();
      t.after(() => bao.close());
      const tokenFile = join(scratch, "openbao-token");
      writeFileSync(tokenFile, OPENBAO_TOKEN, { mode: 0o600 });
      vault = { "vault-address": bao.address, "vault-mount": "kv", "vault-auth-mode": "token", "vault-auth-token-file": tokenFile };
    }
    const start = async (from = {}) => {
      const controller = await startController({ scratch, provider, owners: owners.map((who) => PEOPLE[who].sub), extraOptions: vault, connector: fake.connector, buildDir, ...(version && { agentOptions: { version } }), clock: () => Date.now() + ahead, ...from });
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

    /** A T3 Code server joins: an owner approves it, and somebody pairs it. `node` is the Node.js that it says it has, `contract` the newest backend contract of its Kiroshi, and `agentRuntimeOptions` are of its Agent. */
    async function addServer(name, { paired = true, node = process.versions.node, contract = KIROSHI_BACKEND_CONTRACTS[0], agentRuntimeOptions } = {}) {
      const own = Object.getOwnPropertyDescriptor(process.versions, "node");
      Object.defineProperty(process.versions, "node", { ...own, value: node });
      const contracts = KIROSHI_BACKEND_CONTRACTS.splice(0, 1, contract);
      const { agent } = await enrollAndApproveAgent({ scratch, controller, ownerSession: sessions.ana, serverUrl: SERVERS[name], connector: fake.connector, name, agentRuntimeOptions }).finally(() => (Object.defineProperty(process.versions, "node", own), KIROSHI_BACKEND_CONTRACTS.splice(0, 1, ...contracts)));
      t.after(() => agent.stop());
      if (!paired) return agent;
      await pair(name, "ana");
      await waitFor(() => agent.status().server.state === "confirmed", { label: `${name} is ready` });
      return agent;
    }

    /**
     * A server joins that runs its Agent in a Dev Container, on the release `from`. Its update command and
     * the launcher are made up, and the Agent itself is real. What comes back decides how its updates go.
     */
    async function addDevContainer(name, from, { paired = true } = {}) {
      const dir = join(scratch, `container-${name.replace(" ", "-")}`);
      const root = join(dir, "kiroshi");
      mkdirSync(root, { recursive: true });
      const updater = join(dir, "kiroshi-update");
      writeFileSync(updater, `#!/bin/sh\nwhile [ -e ${dir}/downloads ]; do sleep 0.1; done\nprintf '{"attemptId":"%s","targetVersion":"%s","originVersion":"${from}"}' "$2" "$4" > ${root}/staged.json\n`, { mode: 0o755 });
      const held = join(dir, "downloads");
      let outcome = "succeeded";
      let busy = null;
      let agent;
      const record = (file, value) => writeFileSync(join(root, `${file}.json`), JSON.stringify(value));
      const stateDir = join(dir, "state");
      const options = { installation: { root, updater }, updateOptions: { idleCheckMs: 50, busy: () => busy }, retryBaseMs: 50, retryMaxMs: 250, backoffBaseMs: 50, backoffMaxMs: 250, onRestart: () => void restart() };
      const begin = (version, more) => startAgent(resolveAgentConfiguration({ state: stateDir, "agent-controller": controller.origin, "agent-server": SERVERS[name] }, {}), { connector: fake.connector, ...options, version, ...more });
      async function restart() {
        const { attemptId, targetVersion } = JSON.parse(readFileSync(join(root, "pending.json"), "utf8"));
        await agent.stop();
        if (outcome === "succeeded") {
          agent = await begin(targetVersion, { trialAttemptId: attemptId });
          await new Promise((done) => setTimeout(done, 1_500));
          record("outcome", { attemptId, targetVersion, result: "succeeded", runningVersion: targetVersion });
          const socket = createConnection(join(root, "agent.sock"), () => socket.end(`${JSON.stringify({ type: "trial_committed", attemptId })}\n`));
        } else {
          record("outcome", { attemptId, targetVersion, result: "rolled_back", reason: outcome, runningVersion: from });
          agent = await begin(from);
        }
      }
      ({ agent } = await enrollAndApproveAgent({ scratch, controller, ownerSession: sessions.ana, serverUrl: SERVERS[name], connector: fake.connector, name, agentStateDir: stateDir, agentRuntimeOptions: { ...options, version: from } }));
      t.after(() => agent.stop());
      if (paired) {
        await pair(name, "ana");
        await waitFor(() => agent.status().server.state === "confirmed", { label: `${name} is ready` });
      }
      return {
        /** The next update ends like this: `succeeded`, or the reason why the release did not start. */
        ends: (how) => (outcome = how),
        /** Downloading goes on until the answer is called. */
        holdDownload() {
          writeFileSync(held, "");
          return () => rmSync(held, { force: true });
        },
        holdWork() {
          busy = "A plugin works on a call.";
          return () => (busy = null);
        },
        stop: () => agent.stop(),
      };
    }

    /**
     * A T3 Code server joins that has a home folder and programs of its own, with the `kiroshi agent` program
     * running beside it, or the `program` of another Kiroshi. `run` runs a command there, as somebody at its
     * terminal does.
     */
    async function addMachine(name, { program = KIROSHI } = {}) {
      const home = join(scratch, name);
      const programs = join(home, "programs");
      mkdirSync(join(programs, "bin"), { recursive: true });
      const server = await startSyntheticT3Server({ environmentId: environment(name), label: name });
      t.after(() => server.close());
      const env = { HOME: home, PATH: [join(programs, "bin"), dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), npm_config_prefix: programs, npm_config_registry: npm.address, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };
      const agent = spawn(process.execPath, [program, "agent", "--state", join(home, "agent"), "--agent-controller", controller.origin, "--agent-server", server.url], { env, stdio: "ignore" });
      t.after(() => agent.kill());
      const joined = await waitFor(async () => (await controller.v1("agents", { session: sessions.ana })).body.agents?.find(({ server: { environmentId } }) => environmentId === server.environmentId), { label: `${name} asks to join`, timeoutMs: 20_000 });
      await applyOwnerChange(controller, sessions.ana, { kind: "agent.approve", agentId: joined.agentId });
      await waitFor(async () => (await controller.api("pairings", { method: "POST", session: sessions.ana, body: { link: server.mintPairingLink(), environmentId: server.environmentId } })).status === 201, { label: `${name} is paired`, timeoutMs: 20_000, intervalMs: 300 });
      return { pid: agent.pid, run: (command) => promisify(exec)(command, { env, cwd: home }) };
    }
    for (const name of servers) await addServer(name);
    return {
      origin: controller.origin,
      state: controller.state,
      provider,
      npm,
      github,
      sessions,
      /** Puts something else into a version of an organization's package. */
      changeOnGithub(id, changes) {
        const plugin = ON_GITHUB.find((one) => one.id === id);
        github.publish(writePackage(scratch, { ...plugin, ...changes }), plugin);
      },
      /** Lets the Controller ask npm and GitHub again. */
      later: () => (ahead += 60 * 60 * 1000),
      addServer,
      addDevContainer,
      addMachine,
      pair,
      stop,
      /** A plugin's package in a folder, with `changes` when it is another version than the published one. */
      folder(id, changes) {
        const plugin = PLUGINS.find((item) => item.id === id);
        return changes ? writePackage(scratch, { ...plugin, ...changes }) : join(scratch, `${id}-${plugin.version}`);
      },
      async sharedRule(id) {
        await applyOwnerChange(controller, sessions.ana, { kind: "policy.put", policy: "editors", plugins: [id] });
        await applyOwnerChange(controller, sessions.ana, { kind: "binding.create", policy: "editors", selector: { kind: "controller" } });
      },
      /** Adds a published plugin everywhere, on for everyone. */
      async install(id) {
        const { name, version } = PLUGINS.find((plugin) => plugin.id === id);
        const staged = await stage(controller, sessions.ana, { source: "npm", packageName: name, version });
        const { status, body } = await add(controller, sessions.ana, requestFor(staged, `add-${id}`));
        if (status !== 201) throw new Error(`${name} was not added: ${JSON.stringify(body)}`);
      },
      /** Publishes a newer version of a plugin, with what is different in it, and lets the Controller ask npm again. */
      release(id, version, changes) {
        publish({ ...PLUGINS.find((plugin) => plugin.id === id), daysAgo: 1, version, ...changes });
        ahead += 60 * 60 * 1000;
      },
      /** What the Controller tells somebody about the settings. */
      configuration: async (who) => (await controller.api("configuration", { session: sessions[who] })).body,
      /** Somebody fills in what a plugin asks of them, in T3 Code. */
      async setUp(who, id, settings) {
        const session = sessions[who];
        const { personal } = (await controller.api("configuration", { session })).body;
        const { status, body } = await controller.api("configuration/personal", { method: "PUT", session, body: { expectedRevision: personal.revision, layers: [...personal.layers, { id: "personal", name: "Personal", plugins: { [id]: { enabled: true, settings } } }] } });
        if (status !== 200) throw new Error(`The settings were not saved: ${JSON.stringify(body)}`);
      },
      /** Makes a plugin optional as another owner while the first owner's page is still open. */
      async makeOptional(id, who, enabled) {
        const session = sessions[who];
        const { latest } = (await controller.api("configuration", { session })).body.base;
        const { [id]: previous, ...required } = latest.required ?? {};
        const layer = { ...latest.layer, plugins: { ...latest.layer.plugins, [id]: { ...latest.layer.plugins[id], enabled } } };
        const { status, body } = await controller.api("configuration/base", { method: "POST", session, body: { expectedRevision: latest.revision, layer, ...(previous && { required }) } });
        if (status !== 201) throw new Error(`The plugin could not be made optional: ${JSON.stringify(body)}`);
      },
      /** Changes the team settings of one plugin, as another owner when one is named. */
      async setForEveryone(id, settings, who = "ana") {
        const { layer, revision } = (await controller.api("configuration", { session: sessions[who] })).body.base.latest;
        const { status, body } = await controller.api("configuration/base", { method: "POST", session: sessions[who], body: { expectedRevision: revision, layer: { ...layer, plugins: { ...layer.plugins, [id]: { ...layer.plugins[id], settings } } } } });
        if (status !== 201) throw new Error(`The team settings were not published: ${JSON.stringify(body)}`);
      },
      /** Changes what one plugin's settings take, as another owner. */
      async describe(id, settings, who) {
        const { layer, revision } = (await controller.api("configuration", { session: sessions[who] })).body.base.latest;
        const { status, body } = await controller.api("configuration/base", { method: "POST", session: sessions[who], body: { expectedRevision: revision, layer, schemas: { [id]: { settings } } } });
        if (status !== 201) throw new Error(`The settings were not described: ${JSON.stringify(body)}`);
      },
      /** A fresh Agent asks to join and waits for the owner to compare its fingerprint. */
      async requestServer(name) {
        const config = resolveAgentConfiguration({ state: join(scratch, name), "agent-controller": controller.origin, "agent-server": SERVERS[name] }, {});
        const agent = await startAgent(config, { connector: fake.connector, backoffBaseMs: 50, backoffMaxMs: 250, rejectedRetryMs: 500 });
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
  const { origin, install, stop } = await startWorld({ owners: ["ana", "ben"], openBao: true });
  for (const id of [REVIEW_DESK.id, "northwind.commit-identity", "northwind.prompts"]) await install(id);
  console.log(`${origin}/controller`);
  process.once("SIGINT", () => void stop().then(() => process.exit(0)));
}
