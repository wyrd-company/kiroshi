#!/usr/bin/env node
// Walks the Controller's pages about plugins in Chromium, as the README beside it describes:
//
//   node scripts/controller-page-check/check.mjs --out <new evidence folder> [--docs]
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { waitFor } from "../../packages/service/test/support/policy-helpers.mjs";
import { PEOPLE, startWorld } from "./world.mjs";

const { values } = parseArgs({ options: { out: { type: "string" }, docs: { type: "boolean", default: false } } });
if (!values.out) throw new Error("usage: check.mjs --out <new evidence folder> [--docs]");
const out = resolve(values.out);
const assets = fileURLToPath(new URL("../../docs/user/assets/", import.meta.url));
mkdirSync(out, { recursive: true });

const SIZES = { computer: [1280, 900], phone: [390, 844] };
const RULES = "wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa,best-practice";
/** Words that belong to **Advanced** alone. */
const ADVANCED_WORDS = "polic(?:y|ies)|bindings?|pin(?:s|ned)?|layers?|revisions?";

const report = { status: "failed", commit: execFileSync("git", ["-C", import.meta.dirname, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), checks: [] };
function record(name, ok, details) {
  report.checks.push({ name, ok, details });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(details)}`}`);
}

/** One browser window of a person. */
function openBrowser(name) {
  const session = `kiroshi-page-${process.pid}-${name}`;
  const ab = async (...args) => (await promisify(execFile)("agent-browser", ["--session", session, ...args], { encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
  const evaluate = async (script) => JSON.parse(await ab("eval", script));
  const settled = (text) => waitFor(() => evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`), { timeoutMs: 15_000, intervalMs: 60, label: `“${text}” on the page of ${name}` });
  const violations = async () => JSON.parse(await ab("a11y", "--tags", RULES, "--json")).data.violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ html, failureSummary }) => ({ html, failureSummary })) }));
  const look = async (scheme, size) => {
    await ab("set", "media", scheme);
    await ab("set", "viewport", ...SIZES[size].map(String));
  };
  return {
    ab,
    evaluate,
    settled,
    violations,
    look,
    /** Follows a link or presses a button by what it says, and waits for the page that follows to say something. */
    async press(role, label, text) {
      await ab("find", "role", role, "click", "--name", label);
      await settled(text);
    },
    /** Takes a page's four screenshots and checks it: accessibility in both schemes, its width on a phone and its words. */
    async shoot(page, { full = true, advanced = false } = {}) {
      for (const [scheme, size] of [["light", "computer"], ["light", "phone"], ["dark", "phone"], ["dark", "computer"]]) {
        await look(scheme, size);
        await ab("screenshot", join(out, `${page}-${size}-${scheme}.png`), ...(full ? ["--full"] : []));
        // The colours differ between the schemes and the layout between the sizes, so two of the four cover both.
        if ((scheme === "light") === (size === "computer")) {
          const found = await violations();
          record(`${page}: no accessibility violation, ${size}, ${scheme}`, found.length === 0, found);
        }
        if (size === "phone" && scheme === "light") {
          const width = await evaluate("document.documentElement.scrollWidth");
          record(`${page}: nothing is wider than a phone`, width <= SIZES.phone[0], width);
        }
      }
      const words = await evaluate(`[...new Set((document.querySelector("main").innerText + document.title).match(/\\b(?:${ADVANCED_WORDS})\\b/giu) ?? [])]`);
      if (!advanced) record(`${page}: no word that belongs under Advanced`, words.length === 0, words);
      await look("light", "computer");
    },
    close: () => ab("close").catch(() => {}),
  };
}

/** Moves through a page with Tab alone until something has the focus, and presses it with Enter. */
async function byKeyboard({ ab, evaluate }, label) {
  for (let step = 0; step < 40; step += 1) {
    await ab("press", "Tab");
    if (await evaluate(`document.activeElement.textContent.replace(/\\s+/gu, " ").trim() === ${JSON.stringify(label)}`)) return ab("press", "Enter");
  }
  throw new Error(`Tab never reaches “${label}”.`);
}

/** Shows where the pointer is, which a recording leaves out. The page's content policy stops the recorder's own. */
const POINTER = `(() => {
  const pointer = Object.assign(document.createElement("div"), { id: "pointer" });
  pointer.style.cssText = "position:fixed;z-index:9;left:640px;top:600px;width:22px;height:22px;margin:-11px;border-radius:50%;background:rgb(37 99 235/.35);border:2px solid rgb(37 99 235);pointer-events:none;transition:left .5s,top .5s";
  addEventListener("mousemove", ({ clientX, clientY }) => Object.assign(pointer.style, { left: clientX + "px", top: clientY + "px" }), true);
  document.body.append(pointer);
  return true;
})()`;

async function recordAdding({ ab, evaluate, settled }, origin) {
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const press = async (selector, text) => {
    const [x, y] = await evaluate(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
    await ab("mouse", "move", String(Math.round(x)), String(Math.round(y)));
    await pause(700);
    await ab("click", selector);
    await settled(text);
  };
  const video = join(out, "adding.webm");
  await ab("set", "viewport", "1280", "800");
  await ab("open", `${origin}/controller`);
  await settled("No plugins yet");
  await evaluate(POINTER);
  await ab("record", "start", video, "--fps", "12");
  await pause(1000);
  await press("#plugins-view .btn-primary", "Standup Notes");
  await pause(1500);
  await press('#plugins-view .item .btn', "What it can do");
  await pause(2500);
  await press("#add", "Issue Links is added");
  await pause(2500);
  await ab("record", "stop");
  await evaluate(`(document.getElementById("pointer").remove(), true)`);
  const gif = join(out, "adding.gif");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", video, "-filter_complex", "fps=8,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle", gif]);
}

async function main(world, ana, ben) {
  const { origin } = world;
  const go = async (path, text, browser = ana) => {
    await browser.ab("open", `${origin}${path}`);
    await browser.settled(text);
  };

  await go("/controller", "No plugins yet");
  await ana.shoot("start-empty");
  await ana.evaluate(`(() => { const bad = document.createElement("div"); bad.id = "planted"; bad.append(document.createElement("button"), Object.assign(document.createElement("p"), { textContent: "Hard to read" })); bad.lastChild.style.color = "#bbb"; document.querySelector("main").append(bad); return true; })()`);
  const planted = (await ana.violations()).map(({ id }) => id).sort();
  record("a planted button without a name and pale text are found", planted.includes("button-name") && planted.includes("color-contrast"), planted);

  await go("/controller/plugins/add", "Standup Notes");
  await ana.shoot("add-list");
  await ana.ab("fill", "#search", "no-such-plugin");
  await ana.settled("Nothing matches");
  await ana.shoot("add-list-no-match");
  await go("/controller/plugins/add/npm/@northwind/kiroshi-issue-links", "What it can do");
  await ana.shoot("add-one");
  await ana.ab("click", "#places-chosen");
  await ana.shoot("add-one-chosen-places");
  await go("/controller/plugins/add/npm/kiroshi-standup-notes", "What it can do");
  await ana.shoot("add-one-unproven");

  await recordAdding(ana, origin);
  record("a plugin from the list runs on the Controller and the server, with nothing typed", (await ana.evaluate(`document.querySelector(".places").innerText.match(/Running/gu)?.length`)) === 2, await ana.evaluate(`document.querySelector(".places").innerText`));
  await ana.shoot("plugin-overview");
  await ana.press("link", "Versions", "Remove it");
  await ana.settled("Built from");
  await ana.shoot("plugin-versions");
  await ana.press("button", "Remove Issue Links", "Remove Issue Links?");
  await ana.shoot("plugin-remove", { full: false });

  await go("/controller", "Working");
  for (const [label, text] of [["Add plugin", "Standup Notes"], ["View Host Monitor", "What it can do"], ["Add Host Monitor", "Change where it runs"]]) {
    await byKeyboard(ana, label);
    await ana.settled(text);
  }
  record("a plugin is added with the keyboard alone", (await ana.evaluate("location.pathname")) === "/controller/plugins/acme.host-monitor", await ana.evaluate("location.pathname"));
  await go("/controller/plugins/add/npm/@northwind/kiroshi-deploy-status", "What it can do");
  await ana.ab("click", "#use-off");
  await ana.press("button", "Add Deploy Status", "Deploy Status is added");

  const box = await world.addServer("build box");
  await waitFor(() => box.status().activePlugins.length === 2, { label: "the second server runs its plugins" });
  await box.stop();
  await go("/controller", "Partly working");
  await ana.shoot("start-installed");
  await go("/controller/plugins/acme.host-monitor", "Offline");
  await ana.shoot("plugin-offline");
  await ana.press("button", "Change where it runs", "Only where I choose");
  await ana.ab("click", "#places-chosen");
  await ana.shoot("plugin-change-places");
  for (const place of await ana.evaluate(`[...document.querySelectorAll(".nested input:checked")].map(({ id }) => id)`)) await ana.ab("click", `#${place}`);
  await ana.settled("The plugin stays installed and runs nowhere.");
  await ana.press("button", "Save", "It runs nowhere.");
  await ana.shoot("plugin-runs-nowhere");
  await ana.press("button", "Change where it runs", "The plugin stays installed and runs nowhere.");
  await ana.ab("click", "#places-everywhere");
  await ana.settled("What its code can read in the added places");
  await ana.shoot("plugin-add-places");
  await ana.press("button", "Save", "Change where it runs");
  await go("/controller/advanced", "Effective Configuration");
  await ana.shoot("advanced", { advanced: true });

  world.provider.setUser(PEOPLE.ben);
  await go("/controller", "Service owners manage", ben);
  await ben.shoot("start-member");
  world.provider.setUser(PEOPLE.ana);

  await world.becomeCombined();
  await go("/controller/plugins/northwind.issue-links", "Waiting for you");
  await ana.shoot("plugin-waiting");
  await ana.press("button", "Review Kiroshi Controller", "Run Issue Links on Kiroshi Controller?");
  await ana.shoot("plugin-allow", { full: false });
  await ana.press("button", "Run it on Kiroshi Controller", "Change where it runs");
  await waitFor(() => ana.evaluate(`document.querySelector(".place").innerText.includes("Running")`), { label: "the allowed place runs" });
  record("a place that waited runs once the owner allows it", true);
  world.npm.setDown(true);
  await go("/controller/plugins/add", "npm cannot be reached");
  await ana.shoot("add-list-no-npm");
}

const world = await startWorld();
const browsers = [openBrowser("ana"), openBrowser("ben")];
try {
  await main(world, ...browsers);
  report.status = report.checks.every(({ ok }) => ok) ? "passed" : "failed";
  if (values.docs && report.status === "passed") {
    for (const [from, to] of [["start-installed-computer-light.png", "controller-plugins.png"], ["add-one-computer-light.png", "controller-add-plugin.png"], ["plugin-overview-computer-light.png", "controller-plugin.png"], ["adding.gif", "controller-add-plugin.gif"]]) copyFileSync(join(out, from), join(assets, to));
  }
} catch (error) {
  report.error = error.message;
  console.error(error);
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
  await world.stop();
  writeFileSync(join(out, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
}
console.log(`${report.status}: ${report.checks.filter(({ ok }) => ok).length} of ${report.checks.length} checks passed, in ${out}`);
process.exit(report.status === "passed" ? 0 : 1);
