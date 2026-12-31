// Drives the unmodified T3 Code Desktop on the stage, over Chrome's debugging port.
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";

import { chromium } from "/node_modules/playwright-core/index.mjs";

const PORT = 9301;
const HOME = "/tmp/person";
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Asks the made-up team for something, such as the code of a sign-in. */
export async function ask(path, query = {}) {
  const response = await fetch(`http://127.0.0.1:4200/${path}?${new URLSearchParams(query)}`);
  const text = await response.text();
  if (!response.ok) throw new Error(text);
  return JSON.parse(text);
}

function environment() {
  const env = { ...process.env, HOME, T3CODE_DISABLE_AUTO_UPDATE: "1" };
  delete env.T3CODE_HOME;
  for (const pair of readFileSync("/tmp/session.env", "utf8").replace(/^export /u, "").trim().split(/ (?=[A-Z_]+=)/u)) {
    const at = pair.indexOf("=");
    env[pair.slice(0, at)] = pair.slice(at + 1).replace(/\\(.)/gu, "$1").replace(/^'|'$/gu, "");
  }
  return env;
}

/** Starts Desktop in a fresh profile that has chosen and trusted this Kiroshi, or takes the one that runs. */
export async function openWindow() {
  const running = await page(1).catch(() => null);
  if (running) return running;
  const { origin, publicKey } = JSON.parse(readFileSync("/tmp/world.json", "utf8"));
  mkdirSync(`${HOME}/.t3/userdata`, { recursive: true });
  writeFileSync(`${HOME}/.t3/userdata/desktop-settings.json`, JSON.stringify({ customFrontend: { server: origin, publicKey }, mainWindowBounds: { x: 0, y: 0, width: 1440, height: 900 } }));
  writeFileSync(`${HOME}/.t3/userdata/settings.json`, JSON.stringify({ environmentName: "laptop" }));
  // Ben has used T3 Code before, so it does not begin with its own first steps.
  writeFileSync(`${HOME}/.t3/userdata/client-settings.json`, JSON.stringify({ onboardingCompletedAt: "2026-12-01T09:00:00.000Z" }));
  const log = openSync("/tmp/desktop.log", "a");
  spawn("/opt/t3code-desktop/AppRun", ["--no-sandbox", `--remote-debugging-port=${PORT}`], { env: environment(), detached: true, stdio: ["ignore", log, log] }).unref();
  return page();
}

export async function page(timeout = 40_000) {
  for (const end = Date.now() + timeout; ; await sleep(400)) {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null);
    const found = browser?.contexts().flatMap((context) => context.pages()).find((each) => each.url().startsWith("t3code://app"));
    if (found && (await found.evaluate(() => typeof window.__KIROSHI__ === "object" && !document.getElementById("boot-shell")).catch(() => false))) {
      found.setDefaultTimeout(8_000);
      return found;
    }
    await browser?.close();
    if (Date.now() > end) throw new Error("The window did not open.");
  }
}

/** Signs a person in with the code from the browser, as when no link comes back. */
export async function signIn(p, who) {
  await p.getByRole("button", { name: "Sign in", exact: true }).first().click();
  const code = await ask("code", { who, url: await p.locator('a:has-text("Open the page again")').getAttribute("href") });
  await p.locator("[data-kiroshi-signin-enter-code]").click();
  await p.getByLabel("Code from the browser").fill(code);
  await p.getByRole("button", { name: "Sign in", exact: true }).last().click();
}

/** Adds the team's server. */
export async function settleIn(p) {
  await p.getByText("What should we work on?").waitFor({ timeout: 20_000 });
  await p.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = p.getByRole("dialog");
  await settings.getByRole("button", { name: "Environments" }).click();
  await p.getByRole("button", { name: "Add environment" }).click();
  const dialog = p.getByRole("dialog").last();
  await dialog.locator("input").first().fill(await ask("link"));
  await dialog.getByRole("button", { name: "Add environment" }).click();
  await dialog.waitFor({ state: "detached" }).catch(() => {});
  await sleep(1_500);
  await settings.getByRole("button", { name: "Close", exact: true }).click();
}

const composer = (p) => p.locator("[contenteditable=true]").last();
/** Writes into the message box, without sending. */
export async function write(p, text) {
  await composer(p).click();
  await p.keyboard.type(text);
}
export async function emptyComposer(p) {
  await composer(p).click();
  await p.keyboard.press("ControlOrMeta+a");
  await p.keyboard.press("Delete");
}
export async function send(p, text) {
  await write(p, text);
  await p.keyboard.press("Enter");
}
/** Chooses the model for the thread by what somebody would type to find it. */
export async function useModel(p, query) {
  await p.locator("button").filter({ hasText: /Astra|Sol|Opus|Sonnet|Haiku/u }).last().click();
  await sleep(600);
  await p.keyboard.type(query);
  await sleep(500);
  await p.keyboard.press("Enter");
  await sleep(400);
  await p.keyboard.press("Escape");
}

export const panelToggle = (p) => p.getByRole("button", { name: "Toggle right panel" }).last();
export const detailsToggle = (p) => p.getByRole("button", { name: "Toggle thread details panel" }).last();
export async function closePanel(p) {
  if ((await panelToggle(p).getAttribute("aria-pressed")) !== "true") return;
  await panelToggle(p).click();
  await sleep(600);
}
/** Opens a surface of the side panel by its name in the list. */
export async function openSurface(p, name) {
  if ((await panelToggle(p).getAttribute("aria-pressed")) !== "true") {
    await panelToggle(p).click();
    await sleep(800);
  }
  const tab = p.getByRole("tab", { name, exact: true });
  if (await tab.count()) return tab.click();
  if (!(await p.getByText("Open a surface", { exact: true }).isVisible().catch(() => false))) await p.getByRole("button", { name: "Add panel surface" }).click();
  await sleep(400);
  await p.getByRole("button", { name: new RegExp(`^${name}`, "u") }).or(p.getByRole("menuitem", { name: new RegExp(`^${name}`, "u") })).last().click();
  await sleep(600);
}

/** Takes the pointer and the focus off everything, so that nothing looks pointed at. */
export async function rest(p) {
  await p.mouse.move(5, 500);
  await p.evaluate(() => document.activeElement?.blur());
  await sleep(500);
}

/** Records the window while `run` runs, as frames with their times. capture.mjs makes a GIF of them. */
export async function record(p, name, run) {
  const folder = `/out/${name}.frames`;
  mkdirSync(folder, { recursive: true });
  const cdp = await p.context().newCDPSession(p);
  const frames = [];
  let size;
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    void cdp.send("Page.screencastFrameAck", { sessionId });
    const frame = Buffer.from(data, "base64");
    // A picture of a part of the window, taken meanwhile, sends a frame of that size.
    size ??= frame.readBigUInt64BE(16);
    if (frame.readBigUInt64BE(16) !== size) return;
    const file = `${String(frames.length).padStart(5, "0")}.png`;
    writeFileSync(`${folder}/${file}`, frame);
    frames.push({ file, at: metadata.timestamp });
  });
  await cdp.send("Page.startScreencast", { format: "png" });
  await run();
  await cdp.send("Page.stopScreencast");
  writeFileSync(`${folder}/frames.json`, JSON.stringify(frames));
}
