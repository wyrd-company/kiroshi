#!/usr/bin/env node
// Regenerates the Settings → Plugins media of the user documentation, in unmodified T3 Code Desktop:
//
//   node scripts/capture-docs/capture.mjs --build <out> --git-identity <package folder>
//
// writes settings-plugins.png, settings-plugins.gif and settings-plugin.png in docs/user/assets/. <out> is
// the `--out` folder of a finished `node scripts/kiroshi-build.mjs build`. The package folder is an
// unpacked `npm pack` of Git Identity 0.3.0 or later; derivation/README.md shows how to get it. This needs
// Docker and ffmpeg.
// Desktop starts a T3 Code server of its own on the host's network. Beside another one, run this in a
// container and name that container's network with `--network container:<id>`.
//
// Everything shown is made up: a Controller, two Agents and an identity provider from the service's test
// support, the package that docs/user/plugin-settings.md builds, and four that only declare what they are.
// The last picture shows the real Git Identity.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadIdentity } from "../../packages/service/src/identity.mjs";
import { freePort, readCallbackPage, signIn } from "../../packages/service/test/support/extensions.mjs";
import { createFakeServers } from "../../packages/service/test/support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, startController, startOidcProvider, waitFor, writePluginPackage } from "../../packages/service/test/support/policy-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ strict: false, options: { build: { type: "string" }, "git-identity": { type: "string" }, input: { type: "string", default: join(root, "release-inputs/v0.1.18.json") }, network: { type: "string", default: "host" } } });
if (!values.build) throw new Error("usage: capture.mjs --build <out> --git-identity <package folder> [--input <release input>] [--network <docker network>]");
const web = join(resolve(values.build), "source/apps/web");
const { chromium } = createRequire(join(web, "package.json"))("playwright");
const assets = join(root, "docs/user/assets");
const GIT_IDENTITY = "wyrd.git-identity";
const DETAILS = { name: "Ben Ortiz", defaultEmail: "ben@example.com", emailOverrides: { "acme-shop": "ben@acme-shop.example" }, sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExample ben@laptop" };
const SERVERS = { studio: "http://127.0.0.1:45977", "build box": "http://127.0.0.1:45978" };
export const PEOPLE = {
  ana: { sub: "owner-1", name: "Ana Lee", email: "ana@example.com" },
  ben: { sub: "ben", name: "Ben Ortiz", email: "ben@example.com" },
};

/** The team's plugins. `on` lists where a policy runs each, and `allowed` names what Ben allowed it. */
const PLUGINS = [
  { id: "example.identity", directory: guidePackage, on: ["studio"], settings: { signCommits: true, cacheMinutes: 15, cacheLimit: 60 }, allowed: ["config.read"] },
  { id: "northwind.deploy-status", title: "Deploy Status", version: "2.0.0", description: "Shows whether the branch of the open thread is deployed, and where.", access: ["config.read", "thread.read"], on: ["controller"], enabled: false },
  { id: "acme.host-monitor", title: "Host Monitor", version: "0.1.3", description: "Shows how busy each server is beside your threads: processor, memory and disk.", access: ["state.write"], on: ["build box"], allowed: ["state.write"] },
  { id: "northwind.issue-links", title: "Issue Links", version: "1.2.1", description: "Turns issue numbers in a conversation into links with the issue's title and state.", access: ["connection.call"], on: ["controller", "build box"], allowed: ["connection.call"] },
  { id: "acme.standup-notes", title: "Standup Notes", version: "0.0.9", description: "Writes a short summary of what your threads did yesterday.", access: ["thread.read", "state.write"], optional: ["thread.command"], on: ["controller"], settings: { time: "08:30" }, schema: { time: { type: "string", title: "Write it at", description: "When the summary of the day before is ready." } } },
];

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-capture-"));
export const cleanups = [() => rmSync(scratch, { recursive: true, force: true })];
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const docker = (args, options) => execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], ...options }).trim();

/** The guide's plugin, as docs/user/plugin-settings.md builds it. */
function guidePackage() {
  const guide = readFileSync(join(root, "docs/user/plugin-settings.md"), "utf8");
  const block = (start) => new RegExp("```(?:json|js)\\n(" + start + "[\\s\\S]*?)```", "u").exec(guide)[1];
  return writePluginPackage(join(scratch, "guide"), JSON.parse(block("\\{")), { "backend.mjs": block("// backend\\.mjs"), "frontend.mjs": block("// frontend\\.mjs") });
}

/** A plugin that only says what it is. */
function plainPackage({ id, title, version, description, access, optional = [], schema = {} }) {
  const [publisher, name] = id.split(".");
  const kiroshi = {
    pluginId: id,
    hostApi: "^1.0.0",
    access: { required: access, optional },
    configuration: { title, description, settings: schema },
    frontend: { module: "frontend.mjs" },
    backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.1", operations: [{ name: `${id}/v1/read`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" }] },
  };
  return writePluginPackage(join(scratch, id), { name: `@${publisher}/${name}`, version, description, type: "module", kiroshi }, {
    "backend.mjs": "export const invoke = () => [0, {}];\nexport const resume = (outcome) => [0, outcome];\n",
    "frontend.mjs": `export default { pluginId: "${id}", contractVersion: "1.1", contributions: [] };\n`,
  });
}

/** A Controller with an owner, a second person, two servers and five plugins: two work, one is off, one waits for a permission and one is offline. */
export async function startTeam(plugins = PLUGINS) {
  const provider = await startOidcProvider();
  cleanups.push(() => provider.close?.());
  const servers = createFakeServers();
  for (const [name, url] of Object.entries(SERVERS)) servers.add(url, `env-${name.replace(" ", "-")}`, { label: name });
  const controller = await startController({ scratch, provider, connector: servers.connector, buildDir: join(web, "dist"), stateDir: join(scratch, "state") });
  cleanups.push(() => controller.stop());
  const sessions = {};
  for (const [who, user] of Object.entries(PEOPLE)) {
    provider.setUser(user);
    sessions[who] = (await signIn(controller, provider)).done.body.session;
  }
  const agents = {};
  /** Pairs a server for a person, which starts its plugins for them. */
  const pair = async (who, name) => {
    const { status, body } = await controller.api("pairings", { method: "POST", session: sessions[who], body: { link: servers.link(SERVERS[name]), environmentId: `env-${name.replace(" ", "-")}` } });
    if (status !== 201) throw new Error(`${name} was not paired: ${JSON.stringify(body)}`);
  };
  for (const name of Object.keys(SERVERS)) {
    agents[name] = await enrollAndApproveAgent({ scratch, controller, ownerSession: sessions.ana, serverUrl: SERVERS[name], connector: servers.connector, name });
    cleanups.push(() => agents[name].agent.stop());
    await pair("ben", name);
  }

  const change = async (request) => {
    const { status, body } = await applyOwnerChange(controller, sessions.ana, request);
    if (status !== 200) throw new Error(`${request.kind} was refused: ${JSON.stringify(body)}`);
  };
  const base = {};
  /** Installs a plugin, runs it in the named places and turns it on or leaves it off for everyone. */
  async function install({ id, on, enabled = true, settings = {}, allowed, directory = plainPackage, ...plugin }) {
    await installLocalPlugin(controller, sessions.ana, directory({ id, ...plugin }));
    const policy = id.split(".")[1];
    await change({ kind: "policy.put", policy, plugins: [id] });
    for (const place of on) await change({ kind: "binding.create", policy, selector: place === "controller" ? { kind: "controller" } : { kind: "agent", agentId: agents[place].agentId } });
    if (allowed) await controller.api(`plugins/${id}/grants`, { method: "POST", session: sessions.ben, body: { access: allowed } });
    base[id] = { enabled, settings };
  }
  for (const plugin of plugins) await install(plugin);
  /** Publishes the team's choices. */
  async function publish(schemas) {
    const { status, body } = await controller.api("configuration/base", {
      method: "POST",
      session: sessions.ana,
      body: { expectedRevision: (await controller.api("configuration", { session: sessions.ana })).body.base.latest.revision, summary: "Defaults", layer: { id: "base", name: "Team base", plugins: base }, ...(schemas ? { schemas } : {}) },
    });
    if (status !== 201) throw new Error(`The team's choices were not published: ${JSON.stringify(body)}`);
  }
  await publish();
  await agents["build box"].agent.stop();

  return {
    controller,
    sessions,
    install,
    publish,
    pair,
    /** Saves a person's own settings of a plugin, as their window does. */
    async saveOwn(who, id, settings) {
      const { personal } = (await controller.api("configuration", { session: sessions[who] })).body;
      const { status, body } = await controller.api("configuration/personal", { method: "PUT", session: sessions[who], body: { expectedRevision: personal.revision, layers: [...personal.layers, { id: "details", name: "Details", plugins: { [id]: { enabled: true, settings } } }] } });
      if (status !== 200) throw new Error(`The settings were not saved: ${JSON.stringify(body)}`);
    },
    origin: controller.origin,
    publicKey: loadIdentity(join(scratch, "state")).publicKey,
    /** The browser's half of a sign-in that Desktop started. Returns the code its page shows. */
    async signInInBrowser(who, authorizationUrl) {
      provider.setUser(PEOPLE[who]);
      return readCallbackPage(await (await fetch(await provider.authorize(authorizationUrl))).text()).typedCode;
    },
  };
}

/** Desktop in a fresh profile that has already chosen and trusted the fixture's frontend. `serverSettings` are those of its own T3 Code server. */
export async function startDesktop({ origin, publicKey }, serverSettings = {}) {
  const { tag, desktop } = JSON.parse(readFileSync(values.input, "utf8"));
  const { name, sha256 } = desktop.assets["linux-x64"];
  const url = `${desktop.release.replace("/tag/", "/download/")}/${name}`;
  const image = `kiroshi-capture-docs:${desktop.version}`;
  docker(["build", "--quiet", "--tag", image, "--build-arg", `DESKTOP_URL=${url}`, "--build-arg", `DESKTOP_SHA256=${sha256}`, fileURLToPath(new URL(".", import.meta.url))]);
  const container = docker(["run", "--detach", "--rm", "--network", values.network, "--shm-size", "1g", image]);
  cleanups.push(() => docker(["rm", "--force", container]));
  const shell = (script, input = "") => docker(["exec", "--interactive", container, "bash", "-c", script], { input });
  await waitFor(() => shell("test -f /tmp/ready && echo yes || true"), { timeoutMs: 20_000, label: "the container's display" });
  shell("mkdir -p ~/.t3/userdata && cat > ~/.t3/userdata/desktop-settings.json", JSON.stringify({ customFrontend: { server: origin, publicKey }, mainWindowBounds: { x: 0, y: 0, width: 1440, height: 900 } }));
  shell("cat > ~/.t3/userdata/settings.json", JSON.stringify(serverSettings));
  const port = await freePort();
  shell(`. /tmp/session.env; T3CODE_DISABLE_AUTO_UPDATE=1 nohup /opt/t3code-desktop/AppRun --remote-debugging-port=${port} >/tmp/desktop.log 2>&1 &`);
  return waitFor(
    async () => {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null);
      const page = browser?.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith("t3code://app"));
      if (page && (await page.evaluate(() => typeof window.__KIROSHI__ === "object" && !document.getElementById("boot-shell")).catch(() => false))) return page;
      await browser?.close();
      return null;
    },
    { timeoutMs: 90_000, intervalMs: 500, label: `Kiroshi in Desktop ${tag ?? desktop.version}` },
  );
}

/** Records the window while `run` runs, as a GIF. Frames keep the time between them. */
export async function record(page, file, run) {
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    const path = join(scratch, `frame-${String(frames.length).padStart(5, "0")}.png`);
    writeFileSync(path, data, "base64");
    frames.push({ path, at: metadata.timestamp });
    void cdp.send("Page.screencastFrameAck", { sessionId });
  });
  await cdp.send("Page.startScreencast", { format: "png" });
  await run();
  await cdp.send("Page.stopScreencast");
  const end = frames.at(-1).at + 2;
  const list = join(scratch, "frames.txt");
  writeFileSync(list, [...frames.map(({ path, at }, index) => `file '${path}'\nduration ${((frames[index + 1]?.at ?? end) - at).toFixed(3)}`), `file '${frames.at(-1).path}'`].join("\n"));
  const filter = "fps=10,scale=1080:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-filter_complex", filter, file], { stdio: "inherit" });
}

/** Shows where the pointer is, which a page capture leaves out, and answers how to press something with it. */
export async function showPointer(page) {
  await page.evaluate(() => {
    // A popover, because a modal dialog lies above every other element. One that opens later needs it raised again.
    const pointer = Object.assign(document.createElement("div"), { id: "capture-pointer", popover: "manual" });
    pointer.style.cssText = "position:fixed;inset:auto;left:0;top:0;width:22px;height:22px;margin:-11px;padding:0;border-radius:50%;background:rgb(37 99 235/.35);border:2px solid rgb(37 99 235);pointer-events:none";
    addEventListener("mousemove", ({ clientX, clientY }) => Object.assign(pointer.style, { left: `${clientX}px`, top: `${clientY}px` }), true);
    document.body.append(pointer);
    const raise = () => (pointer.hidePopover(), pointer.showPopover());
    pointer.showPopover();
    new MutationObserver((changes) => changes.some(({ target }) => target.localName === "dialog") && pointer.isConnected && raise()).observe(document.body, { subtree: true, attributeFilter: ["open"] });
  });
  await page.mouse.move(900, 500);
  return async (locator) => {
    await locator.scrollIntoViewIfNeeded();
    // An answer from the service can move the control while the pointer is on its way.
    for (let at = null; ; ) {
      const box = await locator.boundingBox();
      if (at?.x === box.x && at.y === box.y) break;
      at = box;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 25 });
      await sleep(350);
    }
    await page.mouse.down();
    await page.mouse.up();
  };
}

/** Signs a person in from Settings with the code from the browser, as when no link comes back. */
export async function signInFromSettings(page, team, who) {
  await page.locator("[data-kiroshi-signin-button]").click();
  const code = await team.signInInBrowser(who, await page.locator('a:has-text("Open the page again")').getAttribute("href"));
  await page.locator("[data-kiroshi-signin-enter-code]").click();
  await page.getByLabel("Code from the browser").fill(code);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const question = page.locator("[data-kiroshi-account-dialog]");
  await question.getByRole("button", { name: "Continue" }).click();
  await question.waitFor({ state: "detached" });
}

/** The row of a plugin in the list, once it says what state the plugin is in. */
export async function listed(page, id, state) {
  const row = page.locator(`[data-kiroshi-plugin="${id}"]`);
  await row.getByText(state, { exact: true }).waitFor().catch(async (error) => {
    throw new Error(`The list never said that ${id} is “${state}”:\n${await page.locator("[data-settings-page-scroll]").innerText()}`, { cause: error });
  });
  return row;
}

async function main() {
  if (!values["git-identity"]) throw new Error("--git-identity <package folder> is missing");
  const team = await startTeam();
  const page = await startDesktop(team);
  page.setDefaultTimeout(10_000);
  await page.evaluate(() => (location.hash = "#/settings/plugins"));
  await signInFromSettings(page, team, "ben");

  const waiting = await listed(page, "acme.standup-notes", "Needs permission");
  await listed(page, "acme.host-monitor", "Offline");
  await listed(page, "example.identity", "On");
  await page.mouse.move(700, 5);
  await sleep(6_000); // The question about the account leaves a message for a few seconds.
  await page.screenshot({ path: join(assets, "settings-plugins.png") });

  const click = await showPointer(page);
  await record(page, join(assets, "settings-plugins.gif"), async () => {
    await sleep(1_600);
    await click(waiting.getByRole("link"));
    await page.getByText("Standup Notes wants to").waitFor();
    await sleep(2_000);
    await click(page.getByRole("button", { name: "Allow", exact: true }));
    await page.getByText("You allowed this").waitFor();
    await sleep(1_600);
    await click(page.getByRole("navigation", { name: "Settings breadcrumb" }).getByRole("link", { name: "Plugins" }));
    await listed(page, "acme.standup-notes", "On");
    await sleep(2_000);
  });
  await page.evaluate(() => document.getElementById("capture-pointer").remove());

  await team.install({ id: GIT_IDENTITY, directory: () => resolve(values["git-identity"]), on: ["studio"], allowed: ["config.read"] });
  await team.publish();
  await team.saveOwn("ben", GIT_IDENTITY, DETAILS);
  await (await listed(page, GIT_IDENTITY, "On")).getByRole("link").click();
  await page.locator('[data-kiroshi-setting="sshPublicKey"]').getByText("Changed by you").waitFor();
  await page.evaluate(() => {
    document.activeElement?.blur();
    document.querySelector("[data-settings-page-scroll]").scrollTop = 0;
  });
  await page.mouse.move(700, 5);
  await sleep(500);
  await page.screenshot({ path: join(assets, "settings-plugin.png") });
  console.log(`Wrote settings-plugins.png, settings-plugins.gif and settings-plugin.png to ${assets}`);
}

/** Runs a capture and removes what it started, whatever happens. */
export async function run(capture) {
  let failure = null;
  try {
    await capture();
  } catch (error) {
    failure = error;
  }
  for (const cleanup of cleanups.reverse()) await Promise.resolve().then(cleanup).catch((error) => console.error(`cleanup: ${error.message}`));
  if (failure) console.error(failure);
  process.exit(failure ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(main);
