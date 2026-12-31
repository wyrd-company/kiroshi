// Unmodified T3 Code Desktop in a container, for connect-server.mjs. Desktop starts a T3 Code server of its
// own on the host's network. Beside another one, run this in a container and name that container's network
// with `--network container:<id>`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { freePort } from "../../packages/service/test/support/extensions.mjs";
import { waitFor } from "../../packages/service/test/support/policy-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({ strict: false, options: { build: { type: "string" }, input: { type: "string", default: join(root, "release-inputs/v0.1.18.json") }, network: { type: "string", default: "host" } } });
if (!values.build) throw new Error("usage: connect-server.mjs --build <out> [--input <release input>] [--network <docker network>]");
const web = join(resolve(values.build), "source/apps/web");
const { chromium } = createRequire(join(web, "package.json"))("playwright");
export const PEOPLE = {
  ana: { sub: "owner-1", name: "Ana Lee", email: "ana@example.com" },
  ben: { sub: "ben", name: "Ben Ortiz", email: "ben@example.com" },
};

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-capture-"));
export const cleanups = [() => rmSync(scratch, { recursive: true, force: true })];
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const docker = (args, options) => execFileSync("docker", args, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"], ...options }).trim();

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
