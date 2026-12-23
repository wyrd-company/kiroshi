#!/usr/bin/env node
// Regenerates the Settings → Plugins media of the user documentation, in unmodified T3 Code Desktop:
//
//   node scripts/capture-docs/capture.mjs --build <out>
//
// writes docs/user/assets/settings-plugins.png and docs/user/assets/settings-plugins.gif. <out> is the
// `--out` folder of a finished `node scripts/kiroshi-build.mjs build`. It needs Docker and ffmpeg.
//
// Everything shown is synthetic: a Controller, an Agent and an identity provider from the service's
// test support, and the package that docs/user/plugin-settings.md builds.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { loadIdentity } from "../../packages/service/src/identity.mjs";
import { extractConfirmToken, freePort, signIn } from "../../packages/service/test/support/extensions.mjs";
import { createFakeServers } from "../../packages/service/test/support/fake-t3.mjs";
import { applyOwnerChange, enrollAndApproveAgent, installLocalPlugin, startController, startOidcProvider, waitFor, writePluginPackage } from "../../packages/service/test/support/policy-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ options: { build: { type: "string" }, input: { type: "string", default: join(root, "release-inputs/v0.1.17.json") } } });
if (!values.build) throw new Error("usage: capture.mjs --build <out> [--input <release input>]");
const web = join(resolve(values.build), "source/apps/web");
const { chromium } = createRequire(join(web, "package.json"))("playwright");
const assets = join(root, "docs/user/assets");
const PLUGIN = "example.identity";
const IDENTITY = "Ana <ana@work.example.com>";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-capture-"));
const cleanups = [() => rmSync(scratch, { recursive: true, force: true })];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const docker = (args, options) => execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], ...options }).trim();

/** The service, with the guide's plugin installed for everyone and switched off by the team base. */
async function startFixture() {
  const provider = await startOidcProvider();
  cleanups.push(() => provider.close?.());
  const servers = createFakeServers();
  const serverUrl = "http://127.0.0.1:45977";
  servers.add(serverUrl, "env-a", { label: "Workstation" });
  const controller = await startController({ scratch, provider, connector: servers.connector, buildDir: join(web, "dist"), stateDir: join(scratch, "state") });
  cleanups.push(() => controller.stop());
  const ana = { sub: "ana", name: "Ana", email: "ana@example.com" };
  const sessionOf = async (user) => (provider.setUser(user), (await signIn(controller, provider)).done.body.session);
  const owner = await sessionOf({ sub: "owner-1", name: "Owner", email: "owner@example.com" });
  const { agent, agentId } = await enrollAndApproveAgent({ scratch, controller, ownerSession: owner, serverUrl, connector: servers.connector, name: "workstation" });
  cleanups.push(() => agent.stop());
  await controller.api("pairings", { method: "POST", session: await sessionOf(ana), body: { link: servers.link(serverUrl), environmentId: "env-a" } });

  const guide = readFileSync(join(root, "docs/user/plugin-settings.md"), "utf8");
  const block = (start) => new RegExp("```(?:json|js)\\n(" + start + "[\\s\\S]*?)```", "u").exec(guide)[1];
  const directory = writePluginPackage(join(scratch, "plugin"), JSON.parse(block("\\{")), { "backend.mjs": block("// backend\\.mjs"), "frontend.mjs": block("// frontend\\.mjs") });
  await installLocalPlugin(controller, owner, directory);
  await applyOwnerChange(controller, owner, { kind: "policy.put", policy: "everyone", plugins: [PLUGIN] });
  await applyOwnerChange(controller, owner, { kind: "binding.create", policy: "everyone", selector: { kind: "agent", agentId } });
  const { status } = await controller.api("configuration/base", {
    method: "POST",
    session: owner,
    body: {
      expectedRevision: (await controller.api("configuration", { session: owner })).body.base.latest.revision,
      summary: "Defaults",
      layer: { id: "base", name: "Team base", plugins: { [PLUGIN]: { enabled: false, settings: { signCommits: true, cacheMinutes: 15, cacheLimit: 60 } } } },
    },
  });
  if (status !== 201) throw new Error(`The team base was not published (HTTP ${status}).`);

  return {
    origin: controller.origin,
    publicKey: loadIdentity(join(scratch, "state")).publicKey,
    /** The browser's half of a sign-in that Desktop started. */
    async confirmSignIn(authorizationUrl, code) {
      provider.setUser(ana);
      const callback = new URL(await provider.authorize(authorizationUrl));
      const token = extractConfirmToken(await (await fetch(callback)).text());
      const response = await fetch(`${callback.origin}${callback.pathname}`, { method: "POST", headers: { Origin: callback.origin, "Sec-Fetch-Site": "same-origin" }, body: new URLSearchParams({ token, code, action: "confirm" }) });
      if (!response.ok) throw new Error(`The sign-in was not confirmed (HTTP ${response.status}).`);
    },
  };
}

/** Desktop in a fresh profile that has already chosen and trusted the fixture's frontend. */
async function startDesktop({ origin, publicKey }) {
  const { tag, desktop } = JSON.parse(readFileSync(values.input, "utf8"));
  const { name, sha256 } = desktop.assets["linux-x64"];
  const url = `${desktop.release.replace("/tag/", "/download/")}/${name}`;
  const image = `kiroshi-capture-docs:${desktop.version}`;
  docker(["build", "--quiet", "--tag", image, "--build-arg", `DESKTOP_URL=${url}`, "--build-arg", `DESKTOP_SHA256=${sha256}`, fileURLToPath(new URL(".", import.meta.url))]);
  const container = docker(["run", "--detach", "--rm", "--network", "host", "--shm-size", "1g", image]);
  cleanups.push(() => docker(["rm", "--force", container]));
  const shell = (script, input = "") => docker(["exec", "--interactive", container, "bash", "-c", script], { input });
  await waitFor(() => shell("test -f /tmp/ready && echo yes || true"), { timeoutMs: 20_000, label: "the container's display" });
  shell("mkdir -p ~/.t3/userdata && cat > ~/.t3/userdata/desktop-settings.json", JSON.stringify({ customFrontend: { server: origin, publicKey }, mainWindowBounds: { x: 0, y: 0, width: 1440, height: 900 } }));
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
async function record(page, file, run) {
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

/** Shows where the pointer is, which a page capture leaves out. */
const showPointer = (page) =>
  page.evaluate(() => {
    const pointer = Object.assign(document.createElement("div"), { id: "capture-pointer" });
    pointer.style.cssText = "position:fixed;z-index:2147483647;left:0;top:0;width:22px;height:22px;margin:-11px;border-radius:50%;background:rgb(37 99 235/.35);border:2px solid rgb(37 99 235);pointer-events:none";
    addEventListener("mousemove", ({ clientX, clientY }) => Object.assign(pointer.style, { left: `${clientX}px`, top: `${clientY}px` }), true);
    document.body.append(pointer);
  });

async function main() {
  const fixture = await startFixture();
  const page = await startDesktop(fixture);
  page.setDefaultTimeout(10_000);
  await page.evaluate(() => (location.hash = "#/settings/plugins"));
  await page.locator("[data-kiroshi-signin-button]").click();
  const code = (await page.locator("[data-kiroshi-signin-code]").textContent()).trim();
  await fixture.confirmSignIn(await page.locator('a:has-text("Open the sign-in page again")').getAttribute("href"), code);

  const card = page.locator(`[data-kiroshi-plugin-card="${PLUGIN}"]`);
  const setting = (key) => card.locator(`[data-kiroshi-setting="${key}"]`);
  const badge = (text) =>
    card.getByText(text, { exact: true }).first().waitFor().catch(async (error) => {
      throw new Error(`The card never showed “${text}”:\n${await card.innerText()}`, { cause: error });
    });
  await badge("Off");
  await showPointer(page);
  await page.mouse.move(900, 500);
  const click = async (locator) => {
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
  await record(page, join(assets, "settings-plugins.gif"), async () => {
    await sleep(1200);
    await click(card.getByRole("switch", { name: "Enable Git identity" }));
    await badge("Needs permission");
    await sleep(1400);
    await click(card.locator('[data-kiroshi-grant="config.read"] [role=checkbox]'));
    await badge("On");
    await card.getByRole("button", { name: IDENTITY }).waitFor();
    await sleep(1400);
    const input = setting("cacheMinutes").locator("input");
    await click(input);
    await input.selectText();
    await input.pressSequentially("30", { delay: 200 });
    await input.press("Enter");
    await setting("cacheMinutes").locator('[data-kiroshi-setting-source]:has-text("Personal")').waitFor();
    await sleep(1800);
  });

  await card.getByRole("button", { name: IDENTITY }).click();
  await setting("defaultIdentity").locator('[data-kiroshi-setting-source]:has-text("Personal")').waitFor();
  await card.locator(`button[aria-pressed=true]:has-text("${IDENTITY}")`).waitFor();
  await page.evaluate(() => {
    document.getElementById("capture-pointer").remove();
    document.activeElement?.blur();
    document.querySelector("[data-settings-page-scroll]").scrollTop = 0;
  });
  await page.mouse.move(700, 5);
  await sleep(500);
  await page.screenshot({ path: join(assets, "settings-plugins.png") });
  console.log(`Wrote settings-plugins.gif and settings-plugins.png to ${assets}`);
}

let failure = null;
try {
  await main();
} catch (error) {
  failure = error;
}
for (const cleanup of cleanups.reverse()) await Promise.resolve().then(cleanup).catch((error) => console.error(`cleanup: ${error.message}`));
if (failure) console.error(failure);
process.exit(failure ? 1 : 0);
