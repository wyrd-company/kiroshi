#!/usr/bin/env node
// Regenerates plugin-on-your-server.gif of the user documentation, in unmodified T3 Code Desktop:
//
//   node scripts/capture-docs/connect-server.mjs --build <out>
//
// It needs what capture.mjs needs, and takes the same options. The T3 Code server is Desktop's own, a real
// Kiroshi Agent runs beside it, and the window connects the two when Ben turns Host Monitor on. The people,
// the identity provider and the plugin are made up.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadIdentity } from "../../packages/service/src/identity.mjs";
import { readCallbackPage, signIn } from "../../packages/service/test/support/extensions.mjs";
import { enrollAndApproveAgent, startController, startOidcProvider, writePluginPackage } from "../../packages/service/test/support/policy-helpers.mjs";
import { cleanups, PEOPLE, record, run, showPointer, signInFromSettings, sleep, startDesktop } from "./capture.mjs";

const { values } = parseArgs({ strict: false, options: { build: { type: "string" }, out: { type: "string", default: fileURLToPath(new URL("../../docs/user/assets/plugin-on-your-server.gif", import.meta.url)) } } });
const ID = "acme.host-monitor";
export const MESSAGE = "Make the shop's front page load faster on phones";

/** A plugin that needs the server: it shows in the sidebar how busy the machine beside its backend is. */
function hostMonitor(scratch) {
  const kiroshi = {
    pluginId: ID,
    hostApi: "^1.0.0",
    places: ["server"],
    access: { required: ["state.write"], optional: [] },
    configuration: { title: "Host Monitor", description: "Shows how busy each server is beside your threads: processor and memory.", settings: {} },
    frontend: { module: "frontend.mjs" },
    backend: { runtime: "javascript", module: "backend.mjs", backendContract: "1.3", requires: ["server-host"], operations: [{ name: `${ID}/v1/read`, input: { type: "object" }, result: { type: "object" }, access: [], thread: "none" }] },
  };
  return writePluginPackage(join(scratch, "host-monitor"), { name: "@acme/kiroshi-host-monitor", version: "0.1.3", type: "module", kiroshi }, {
    "backend.mjs": `import os from "node:os";
export const invoke = () => [0, { busy: Math.min(99, Math.round((100 * os.loadavg()[0]) / os.cpus().length)), free: Math.round(os.freemem() / 2 ** 30) }];
export const resume = (outcome) => [0, outcome];
`,
    "frontend.mjs": `async function mount({ element, host, signal }) {
  element.dataset.hostMonitor = "";
  element.style.cssText = "font-size: 12px; line-height: 1.5; padding: 2px 8px";
  const read = async () => {
    const [server] = host.activeTargets();
    if (!server || signal.aborted) return;
    const { result } = await host.callOperation("${ID}/v1/read", { target: { kind: "server", environmentId: server.environmentId }, input: {} });
    element.textContent = server.label + " is " + result.busy + "% busy, " + result.free + " GB free";
  };
  await read();
  const timer = setInterval(read, 5000);
  return { dispose: () => clearInterval(timer) };
}
export default { pluginId: "${ID}", contractVersion: "1.1", contributions: [{ point: "sidebar-widget", id: "load", title: "Host Monitor", mount }] };
`,
  });
}

/** Opens a new thread in a fresh Desktop and writes a message there that is not sent. */
export async function writeMessage(page) {
  await page.getByText("Skip for now").click();
  await page.getByText("Start without an agent").click();
  await page.getByRole("button", { name: "Start without a project" }).click();
  const message = page.locator("[contenteditable=true]").last();
  await message.click();
  await page.keyboard.type(MESSAGE);
  return message;
}

/** Desktop on a new thread with a message that is not sent, and a Controller with an Agent beside Desktop's own server. */
export async function startHere() {
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-connect-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const provider = await startOidcProvider();
  cleanups.push(() => provider.close());
  const controller = await startController({ scratch, provider, buildDir: join(resolve(values.build), "source/apps/web/dist"), stateDir: join(scratch, "state") });
  cleanups.push(() => controller.stop());
  provider.setUser(PEOPLE.ana);
  const owner = (await signIn(controller, provider)).done.body.session;

  const page = await startDesktop({ origin: controller.origin, publicKey: loadIdentity(join(scratch, "state")).publicKey }, { environmentName: "studio" });
  page.setDefaultTimeout(15_000);
  const serverUrl = await page.evaluate(() => window.desktopBridge.getLocalEnvironmentBootstraps()[0].httpBaseUrl);
  const { agent, agentId } = await enrollAndApproveAgent({ scratch, controller, ownerSession: owner, serverUrl, name: "studio" });
  cleanups.push(() => agent.stop());

  /** Adds the plugin everywhere it can run, on for everyone or until each person turns it on. */
  async function install(use) {
    const call = async (path, body) => {
      const answer = await controller.api(path, { method: "POST", session: owner, body, headers: { "Kiroshi-Api-Version": "1.2" } });
      if (answer.status !== 201) throw new Error(`${path} was refused: ${JSON.stringify(answer.body)}`);
      return answer.body;
    };
    const { stagedId, places, revision, baseRevision } = await call("plugins/stage", { kind: "local", directory: hostMonitor(scratch) });
    await call("plugins/add", { requestId: "add-host-monitor", stagedId, places: "everywhere", use, confirm: places.flatMap(({ exposure }) => (exposure ? [exposure] : [])), expectedRevision: revision, expectedBaseRevision: baseRevision });
  }
  const team = {
    async signInInBrowser(who, authorizationUrl) {
      provider.setUser(PEOPLE[who]);
      return readCallbackPage(await (await fetch(await provider.authorize(authorizationUrl))).text()).typedCode;
    },
  };
  const message = await writeMessage(page);
  return { page, message, controller, owner, agentId, agent, install, signIn: (who) => signInFromSettings(page, team, who) };
}

async function main() {
  const here = await startHere();
  const { page, message } = here;
  const closeSettings = page.getByRole("dialog").getByRole("button", { name: "Close", exact: true });
  await here.install("off");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Plugins" }).click();
  await here.signIn("ben");
  await page.locator(`[data-kiroshi-plugin="${ID}"]`).getByText("Off", { exact: true }).waitFor();
  await closeSettings.click();
  await closeSettings.waitFor({ state: "detached" });
  await sleep(6_000); // The question about the account leaves a message for a few seconds.
  const loaded = await page.evaluate(() => performance.timeOrigin);
  const address = page.url();

  const click = await showPointer(page);
  await record(page, values.out, async () => {
    await sleep(1_500);
    await click(page.getByRole("button", { name: "Settings", exact: true }));
    await click(page.getByRole("dialog").getByRole("button", { name: "Plugins" }));
    await sleep(600);
    await click(page.getByRole("link", { name: "Settings: Host Monitor" }));
    await sleep(1_200);
    await click(page.getByRole("switch", { name: "Use Host Monitor" }));
    await page.getByText("Host Monitor wants to").waitFor();
    await sleep(1_500);
    await click(page.getByRole("button", { name: "Allow", exact: true }));
    await page.getByText("You allowed this").waitFor();
    await sleep(1_800);
    await click(closeSettings);
    await page.locator("[data-host-monitor]").getByText("studio is").waitFor();
    await sleep(3_000);
  });
  const after = { loaded: await page.evaluate(() => performance.timeOrigin), address: page.url(), message: await message.innerText() };
  if (after.loaded !== loaded || after.address !== address || after.message.trim() !== MESSAGE) throw new Error(`The window did not stay as it was: ${JSON.stringify(after)}`);
  const { pairings } = (await here.controller.api("pairings", { session: JSON.parse(await page.evaluate((origin) => localStorage.getItem(`kiroshi:controller:v1:${origin}`), here.controller.origin)).session })).body;
  if (pairings.length !== 1) throw new Error("Kiroshi is not connected to the server.");
  console.log(`Wrote ${values.out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await run(main);
