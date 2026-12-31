// A made-up team inside the container: a stock T3 Code server with Claude Code, a Kiroshi Controller with
// an Agent beside that server, and the plugins of the pictures. It answers on port 4200 what the window needs.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const SERVICE = "/kiroshi/packages/service";
const { signIn, readCallbackPage } = await import(`${SERVICE}/test/support/extensions.mjs`);
const { startController, startOidcProvider, enrollAndApproveAgent, waitFor } = await import(`${SERVICE}/test/support/policy-helpers.mjs`);
const { stage, add, requestFor } = await import(`${SERVICE}/test/support/adding.mjs`);
const { loadIdentity } = await import(`${SERVICE}/src/identity.mjs`);

const PEOPLE = {
  ana: { sub: "owner-1", name: "Ana Lee", email: "ana@example.com" },
  ben: { sub: "ben", name: "Ben Ortiz", email: "ben@example.com" },
};
const T3 = "http://127.0.0.1:4310";
const data = "/tmp/server";
const project = "/tmp/shop";

mkdirSync(`${data}/userdata`, { recursive: true });
mkdirSync(project);
mkdirSync("/tmp/server-home");
execFileSync("bash", ["-c", `cd ${project} && git init -q -b main && git -c user.name=Ana -c user.email=ana@example.com commit -q --allow-empty -m Start`]);
writeFileSync(`${data}/userdata/settings.json`, JSON.stringify({ environmentName: "studio", providers: { claudeAgent: { binaryPath: "/claude" } } }));
// The Agent finds `t3` and its data folder as the service account does.
Object.assign(process.env, { T3CODE_HOME: data, PATH: `/t3:${process.env.PATH}` });
const log = openSync("/tmp/t3.log", "a");
spawn("t3", ["serve", "--mode", "web", "--host", "127.0.0.1", "--port", "4310", "--no-browser", project], {
  stdio: ["ignore", log, log],
  env: { ...process.env, HOME: "/tmp/server-home", ANTHROPIC_BASE_URL: "http://127.0.0.1:4100", ANTHROPIC_API_KEY: "made-up", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false" },
});
await waitFor(() => fetch(`${T3}/.well-known/t3/environment`).then(({ ok }) => ok, () => false), { timeoutMs: 60_000, intervalMs: 300, label: "T3 Code" });
execFileSync("t3", ["project", "add", project, "--title", "shop"], { stdio: "inherit" });

const provider = await startOidcProvider();
mkdirSync("/tmp/kiroshi");
const controller = await startController({ scratch: "/tmp/kiroshi", provider, buildDir: "/dist", stateDir: "/tmp/kiroshi/state" });
provider.setUser(PEOPLE.ana);
const owner = (await signIn(controller, provider)).done.body.session;
await enrollAndApproveAgent({ scratch: "/tmp/kiroshi", controller, ownerSession: owner, serverUrl: T3, name: "studio" });

/** Adds the plugin in a folder everywhere it can run, `on` for everyone unless `use` says otherwise. */
async function plugin({ name, use = "on" }) {
  const staged = await stage(controller, owner, { kind: "local", directory: `/plugins/${name}` });
  const { status, body } = await add(controller, owner, requestFor(staged, `add-${name}`, "everywhere", use));
  if (status !== 201) throw new Error(`${name} was not added: ${JSON.stringify(body)}`);
  return staged.manifest?.pluginId ?? name;
}
// Two come in a scene of their own.
for (const name of readdirSync("/plugins")) if (!["checks", "git-identity"].includes(name)) await plugin({ name });

// What the team wrote into Quick Prompts before.
for (const [index, [title, text]] of [
  ["Review the changes", "Look at the changes on this branch as a reviewer would. Say first what is wrong."],
  ["Plan before you build", "Read what is there, then write a short plan. Wait for my yes before you change a file."],
  ["Write the release notes", "Write what is new for the people who use the shop, in three short points."],
].entries()) {
  const input = { scope: "team", id: `${index}0000000-0000-4000-8000-000000000000`, title, text, revision: null };
  const { status, body } = await controller.v1("calls", { method: "POST", session: owner, body: { callId: `prompt-${index}`, operation: "wyrd.quick-prompts/v1/save", target: { kind: "controller" }, input } });
  if (status !== 200) throw new Error(`${title} was not saved: ${JSON.stringify(body)}`);
}

const actions = {
  plugin,
  link: () => JSON.parse(execFileSync("t3", ["auth", "pairing", "create", "--base-url", T3, "--json"], { encoding: "utf8" })).pairUrl,
  /** The browser's half of a sign-in that the window started. Answers the code that its page shows. */
  async code({ who, url }) {
    provider.setUser(PEOPLE[who]);
    return readCallbackPage(await (await fetch(await provider.authorize(url))).text()).typedCode;
  },
};
createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url, "http://stage");
  try {
    response.end(JSON.stringify(await actions[pathname.slice(1)](Object.fromEntries(searchParams))));
  } catch (error) {
    response.statusCode = 500;
    response.end(error.stack);
  }
}).listen(4200, "127.0.0.1");
writeFileSync("/tmp/world.json", JSON.stringify({ origin: controller.origin, publicKey: loadIdentity("/tmp/kiroshi/state").publicKey }));
console.log("ready");
