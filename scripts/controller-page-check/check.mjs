#!/usr/bin/env node
// Walks the Controller's pages about plugins in Chromium, as the README beside it describes:
//
//   node scripts/controller-page-check/check.mjs --out <new evidence folder> [--only places|plugins|updates|settings|people|checks|sources|source-failures|servers] [--docs]
import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { GITHUB_TOKEN } from "../../packages/service/test/support/github.mjs";
import { waitFor } from "../../packages/service/test/support/policy-helpers.mjs";
import { PEOPLE, startWorld } from "./world.mjs";

const { values } = parseArgs({ options: { out: { type: "string" }, docs: { type: "boolean", default: false }, only: { type: "string" } } });
if (!values.out) throw new Error("usage: check.mjs --out <new evidence folder> [--only places|plugins|updates|settings|people|checks|sources|source-failures|servers] [--docs]");
const out = resolve(values.out);
const assets = fileURLToPath(new URL("../../docs/user/assets/", import.meta.url));
mkdirSync(out, { recursive: true });

const SIZES = { computer: [1280, 720], phone: [390, 844] };
const RULES = "wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa,best-practice";
/** Internal terms that do not belong on the page. */
const INTERNAL_WORDS = "polic(?:y|ies)|bindings?|pin(?:s|ned)?|layers?|revisions?";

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
  const settled = (text) => waitFor(() => evaluate(`document.body?.innerText.includes(${JSON.stringify(text)}) === true`), { timeoutMs: 15_000, intervalMs: 60, label: `“${text}” on the page of ${name}` });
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
    async shoot(page, { full = true } = {}) {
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
      const words = await evaluate(`[...new Set((document.querySelector("main").innerText + document.title).match(/\\b(?:${INTERNAL_WORDS})\\b/giu) ?? [])]`);
      record(`${page}: no internal terms`, words.length === 0, words);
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

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** Records what `run` does with the pointer from one page on, as a GIF. */
async function recordWalk({ ab, evaluate, settled }, name, [address, text], run) {
  const press = async (selector, text) => {
    await waitFor(() => evaluate(`document.querySelector(${JSON.stringify(selector)}) !== null`), { timeoutMs: 15_000, label: `${selector} on the page` });
    const [x, y] = await evaluate(`(({ x, y, width, height }) => [x + width / 2, y + height / 2])(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`);
    await ab("mouse", "move", String(Math.round(x)), String(Math.round(y)));
    await pause(700);
    await ab("click", selector);
    await settled(text);
  };
  const video = join(out, `${name}.webm`);
  await ab("set", "viewport", "1280", "800");
  await ab("open", address);
  await settled(text);
  await evaluate(POINTER);
  await ab("record", "start", video, "--fps", "12");
  await pause(1000);
  await run(press);
  await pause(2500);
  await ab("record", "stop");
  await evaluate(`(document.getElementById("pointer").remove(), true)`);
  gifFrom(video, name);
}

/** Types a command into a terminal in front of the page, runs it with `run` and shows what it really answered. */
async function inTerminal({ evaluate }, title, command, run) {
  const write = (text) => evaluate(`(document.getElementById("terminal").lastChild.append(${JSON.stringify(text)}), true)`);
  await evaluate(`(() => {
    const terminal = Object.assign(document.createElement("div"), { id: "terminal", popover: "manual" });
    terminal.style.cssText = "position:fixed;inset:auto 24px 24px auto;width:660px;margin:0;padding:0;border:1px solid #475569;border-radius:8px;background:#0f172a;color:#e2e8f0;font:14px/1.6 monospace;box-shadow:0 12px 32px rgb(0 0 0/.4)";
    const bar = Object.assign(document.createElement("div"), { textContent: ${JSON.stringify(title)} });
    bar.style.cssText = "padding:6px 14px;border-bottom:1px solid #475569;color:#94a3b8";
    const lines = Object.assign(document.createElement("pre"), { textContent: "$ " });
    lines.style.cssText = "margin:0;padding:12px 14px 16px;min-height:104px;background:none;color:inherit;font:inherit;white-space:pre-wrap";
    terminal.append(bar, lines);
    document.body.append(terminal);
    terminal.showPopover();
    return true;
  })()`);
  await pause(700);
  for (const part of command.match(/.{1,6}/gu)) await write(part);
  await pause(500);
  await write("\n");
  const { stdout } = await run(command);
  await write(`${stdout.trim()}\n$ `);
  await pause(2200);
  await evaluate(`(document.getElementById("terminal").remove(), true)`);
}

function gifFrom(video, name) {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-threads", "2", "-i", video, "-filter_complex_threads", "2", "-filter_complex", "fps=8,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle", join(out, `${name}.gif`)]);
}

async function main(world, ana, ben) {
  const { origin } = world;
  const go = async (path, text, browser = ana) => {
    await browser.ab("open", `${origin}${path}`);
    await browser.settled(text);
  };

  await go("/controller/servers", "No servers yet");
  record("an owner without servers sees the start command and fingerprint help", await ana.evaluate(`(() => {
    const view = document.querySelector("#management-view");
    return view.innerText.includes(\`kiroshi agent --agent-controller \${location.origin} --agent-server http://127.0.0.1:3773\`)
      && view.innerText.includes("kiroshi fingerprint") && view.innerText.includes("--state");
  })()`));
  await ana.shoot("servers-empty");
  await world.addServer("studio");
  await go("/controller", "No plugins yet");
  await ana.shoot("start-empty");
  await ana.evaluate(`(() => { const bad = document.createElement("div"); bad.id = "planted"; bad.append(document.createElement("button"), Object.assign(document.createElement("p"), { textContent: "Hard to read" })); bad.lastChild.style.color = "#bbb"; document.querySelector("main").append(bad); return true; })()`);
  const planted = (await ana.violations()).map(({ id }) => id).sort();
  record("a planted button without a name and pale text are found", planted.includes("button-name") && planted.includes("color-contrast"), planted);

  await go("/controller/plugins/add", "Standup Notes");
  record("the catalog shows the package image and what the plugin uses", await ana.evaluate(`document.querySelector(".item-catalog img.mark")?.naturalWidth > 0 && document.querySelector(".item-catalog .uses").innerText.includes("Call a service that you name")`));
  record("an unreadable icon falls back to the initial in both sizes", await ana.evaluate(`import("/controller/pieces.js").then(async ({ mark }) => {
    const sample = document.createElement("div");
    document.body.append(sample);
    try {
      for (const large of [false, true]) {
        const image = mark({ title: "broken", icon: '<svg xmlns="http://www.w3.org/2000/svg"><broken' }, large);
        sample.replaceChildren(image);
        await new Promise(resolve => { image.onload = image.onerror = resolve; });
        const initial = sample.firstElementChild;
        const size = large ? 44 : 36;
        if (initial.textContent !== "B" || initial.offsetWidth !== size || initial.offsetHeight !== size || initial.getAttribute("aria-hidden") !== "true") return false;
      }
      return true;
    } finally {
      sample.remove();
    }
  })`));
  record("catalog descriptions fit in two lines on a computer", await ana.evaluate(`[...document.querySelectorAll(".item-catalog h2 + p")].every(p => p.offsetHeight <= 2 * parseFloat(getComputedStyle(p).lineHeight) + 1)`));
  record("an entry opens from its far edge and keeps the warning for unproven code", await ana.evaluate(`(() => {
    const row = document.querySelector(".item-catalog");
    const { right, top } = row.getBoundingClientRect();
    return document.elementFromPoint(right - 5, top + 5).closest("a") === row.querySelector("h2 a") && document.querySelector(".item-catalog .tone-warning") !== null;
  })()`));
  await ana.shoot("add-list");
  await ana.ab("fill", "#search", "no-such-plugin");
  await ana.settled("Nothing matches");
  await ana.shoot("add-list-no-match");
  await go("/controller/plugins/add/npm/@northwind/kiroshi-issue-links", "What it uses");
  record("Optional is selected before adding", await ana.evaluate("document.querySelector('#use-off').checked"));
  await ana.shoot("add-one");
  await ana.ab("click", "#places-chosen");
  await ana.shoot("add-one-chosen-places");
  await go("/controller/plugins/add/npm/kiroshi-standup-notes", "What it uses");
  await ana.shoot("add-one-unproven");

  await recordWalk(ana, "adding", [`${origin}/controller`, "No plugins yet"], async (press) => {
    await press("#plugins-view .btn-primary", "Standup Notes");
    await pause(1500);
    await press("#plugins-view .item-catalog h2 a", "What it uses");
    await pause(2500);
    await ana.ab("scrollintoview", "#add");
    await press("#add", "Issue Links is added");
  });
  record("a plugin from the list runs on the Controller and the server, with nothing typed", (await ana.evaluate(`document.querySelector(".places").innerText.match(/Running/gu)?.length`)) === 2, await ana.evaluate(`document.querySelector(".places").innerText`));
  await go("/controller/plugins/northwind.issue-links", "Who uses it");
  await ana.shoot("plugin-overview");
  await ana.look("light", "phone");
  record("the tabs of a plugin stand in one line on a phone", await ana.evaluate('new Set([...document.querySelectorAll(".tabs-line a")].map((tab) => tab.getBoundingClientRect().top)).size') === 1);
  await ana.look("light", "computer");
  await go("/controller/plugins/add", "Added");
  record("what each listed plugin uses starts at the same edge, and the link below stands apart", await ana.evaluate(`(() => {
    const starts = new Set([...document.querySelectorAll(".item-catalog > :nth-child(3)")].map((uses) => uses.getBoundingClientRect().left));
    const list = document.querySelector(".list").getBoundingClientRect();
    return starts.size === 1 && document.getElementById("package-add").getBoundingClientRect().top - list.bottom >= 12;
  })()`));
  await go("/controller/plugins/northwind.issue-links", "Who uses it");
  await ana.press("link", "Versions", "Remove it");
  await ana.settled("Built from");
  await ana.shoot("plugin-versions");
  await ana.press("button", "Remove Issue Links", "Remove Issue Links?");
  await ana.shoot("plugin-remove", { full: false });

  await go("/controller", "Working");
  for (const [label, text] of [["Add plugin", "Standup Notes"], ["Host Monitor", "What it uses"], ["Add Host Monitor", "Change where it runs"]]) {
    await byKeyboard(ana, label);
    await ana.settled(text);
  }
  record("a plugin is added with the keyboard alone", (await ana.evaluate("location.pathname")) === "/controller/plugins/acme.host-monitor", await ana.evaluate("location.pathname"));
  await go("/controller/plugins/add/npm/@northwind/kiroshi-deploy-status", "What it uses");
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
  record("the Controller has no Advanced page", await ana.evaluate('!document.querySelector("nav").innerText.includes("Advanced")'));

  const waiting = await world.requestServer("build box");
  await ana.press("link", "Servers", "A server asks to join");
  record("the navigation counts waiting servers", await ana.evaluate('document.getElementById("servers-waiting").textContent') === "1");
  record("Servers warns that the request replaces build box", await ana.evaluate('document.querySelector(".box-warning").innerText.includes("This replaces build box")'));
  await ana.shoot("servers");
  for (const size of ["computer", "phone"]) {
    await ana.look("light", size);
    record(`the waiting server title is above its text on a ${size}`, await ana.evaluate(`(() => {
      const box = document.querySelector(".box-warning .box-words");
      return box.querySelector("strong").getBoundingClientRect().bottom <= box.querySelector("p").getBoundingClientRect().top;
    })()`));
    await ana.press("button", "Approve build box", "What will run here");
    const found = await ana.evaluate(`(() => {
      const dialog = document.querySelector("dialog");
      const bounds = dialog.getBoundingClientRect();
      const visible = (element) => {
        const rect = element?.getBoundingClientRect();
        return rect && rect.top >= bounds.top && rect.bottom <= Math.min(innerHeight, bounds.bottom);
      };
      return {
        atTop: dialog.scrollTop === 0 && (dialog.querySelector(".dialog-content")?.scrollTop ?? 0) === 0,
        title: visible(dialog.querySelector("h2")),
        fingerprint: visible(dialog.querySelector("code")),
        replacement: visible([...dialog.querySelectorAll("p")].find((node) => node.textContent.startsWith("This replaces build box"))),
        actions: visible(dialog.querySelector(".dialog-actions")),
        twoPlugins: dialog.innerText.includes("Issue Links") && dialog.innerText.includes("Host Monitor"),
      };
    })()`);
    record(`replacement approval opens with its title, fingerprint and warning at ${size} width`, Object.values(found).every(Boolean), found);
    if (size === "phone") await ana.shoot("server-approval", { full: false });
    await ana.press("button", "Cancel", "A server asks to join");
  }
  const approvalVideo = join(out, "server-approval.webm");
  await ana.ab("record", "start", approvalVideo, "--fps", "12");
  await pause(800);
  await ana.press("button", "Approve build box", "What will run here");
  const preview = await ana.evaluate('document.querySelector("dialog").innerText');
  record("approval shows the fingerprint and says once what the code of the plugins can do",
    preview.includes(waiting.fingerprint) && preview.includes("Issue Links") &&
    preview.split("Their code runs with Kiroshi's own rights.").length === 2, preview);
  await pause(2800);
  await ana.press("button", "Approve server", "Not paired yet");
  await pause(1800);
  await ana.ab("record", "stop");
  gifFrom(approvalVideo, "server-approval");
  record("approval clears the waiting count", await ana.evaluate('document.getElementById("servers-waiting").hidden'));
  await ana.shoot("servers-approved");
  await world.requestServer("lab-pc");
  await ana.settled("A server asks to join");
  await ana.press("button", "Reject lab-pc", "Reject lab-pc?");
  await ana.press("button", "Reject server", "Rejected lab-pc");
  await ana.press("link", "Activity", "Approved build box");
  record("rejecting a pending server is recorded as a rejection",
    await ana.evaluate('document.querySelector("#management-view").innerText.includes("Rejected lab-pc")'));
  record("activity entries without confirmed access show no stray zero",
    await ana.evaluate('!document.querySelector("#management-view").innerText.split("\\n").some((line) => line.trim() === "0")'));
  await ana.shoot("activity");
  record("every arrow in Activity stands at the same edge, at the end of its row", await ana.evaluate(`(() => {
    const ends = [...document.querySelectorAll(".activity-row")].flatMap((row) => [...row.querySelectorAll("summary > .icon")].map((icon) => Math.round(row.getBoundingClientRect().right - icon.getBoundingClientRect().right)));
    return ends.length > 1 && new Set(ends).size === 1 && ends[0] < 24;
  })()`));
  const changed = '.activity-row details';
  record("Activity keeps confirmed access collapsed until requested", await ana.evaluate(`(() => {
    const details = [...document.querySelectorAll(${JSON.stringify(changed)})].find((row) => row.querySelector("summary").textContent.includes("Approved build box"));
    if (!details || details.open) return false;
    details.querySelector("summary").click();
    return details.open && details.innerText.includes("Issue Links") && details.innerText.includes("Host Monitor");
  })()`));
  await ana.shoot("activity-expanded");

  world.provider.setUser(PEOPLE.ben);
  await go("/controller", "Service owners manage", ben);
  await ben.shoot("start-member");
  await world.pair("studio", "ben");
  await go("/controller/servers", "studio", ben);
  record("a member sees only their paired servers and no owner pages", await ben.evaluate(`(() => {
    const page = document.querySelector("main").innerText;
    const nav = document.querySelector("nav").innerText;
    return !/build box|lab-pc|Approve/.test(page) && !/People|Activity/.test(nav);
  })()`));
  await ben.shoot("servers-member");
  await go("/controller/people", "Service owners manage", ben);
  await ben.ab("click", "#team-settings");
  record("a member can export team settings without publishing them", await ben.evaluate('document.querySelector(".options").innerText.trim() === "Export team settings"'));
  await ana.press("link", "People", "Ben Ortiz");
  record("an account without a last visit since the upgrade has an explanation", await ana.evaluate('document.querySelector("#management-view").innerText.includes("Has not been here since Kiroshi was upgraded.")'));
  record("People aligns the desktop buttons at the right edge", await ana.evaluate(`(() => {
    const ends = [...document.querySelectorAll(".person-state button")].map((button) => button.getBoundingClientRect().right);
    return ends.length > 1 && Math.max(...ends) - Math.min(...ends) <= 1;
  })()`));
  await ana.shoot("people");
  await ana.press("button", "Sign Ben Ortiz out everywhere", "They can sign in again");
  await ana.shoot("people-confirm", { full: false });
  await ana.press("button", "Cancel", "Ben Ortiz");
  record("cancelling sign-out restores the trigger's focus", await ana.evaluate('document.activeElement.getAttribute("aria-label")') === "Sign Ben Ortiz out everywhere");
  await ana.press("button", "Sign Ben Ortiz out everywhere", "They can sign in again");
  await ana.press("button", "Sign out everywhere", "Signed Ben Ortiz out everywhere.");
  await ben.settled("Your session ended. Sign in again.");
  record("the member's open page signs out without a reload", true);
  await ana.press("link", "Activity", "Signed Ben Ortiz out everywhere");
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
  await go("/controller/plugins/add", "npm is not available right now");
  await ana.shoot("add-list-no-npm");
}

const NOTES = `# Changelog

## 1.3.0

- Closed issues are struck through.
- A link can open the issue in a panel beside the conversation.
- Fixes titles that stayed empty in long conversations.

## 1.2.1

- Links work in every conversation.
`;

/** Updates three plugins: one fits, one cannot run on a server, and one does not accept a team setting. */
async function updates(world, ana) {
  const { origin } = world;
  const go = async (path, text) => {
    await ana.ab("open", `${origin}${path}`);
    await ana.settled(text);
  };
  const places = () => ana.evaluate(`document.querySelector(".places").innerText`);
  await world.addServer("build box", { node: "24.2.0" });
  await world.install("northwind.issue-links");
  await world.install("northwind.deploy-status");
  await world.install("acme.host-monitor");
  await world.setForEveryone("northwind.deploy-status", { place: "header" });
  world.release("northwind.issue-links", "1.3.0", { access: ["config.read", "connection.call", "thread.read"], settings: { handle: { type: "string", title: "Your name at the tracker" } }, notes: NOTES });
  world.release("acme.host-monitor", "0.2.0", { node: ">=26.10", notes: "## 0.2.0\n\n- Shows the temperature of each processor.\n" });
  world.release("northwind.deploy-status", "2.1.0", { settings: { place: { type: "string", title: "Where it shows", enum: ["sidebar", "footer"] } }, notes: "## 2.1.0\n\n- Moves from the header to the sidebar or the footer.\n" });

  const updateCount = () => ana.evaluate(`document.querySelectorAll('.item-installed a[href$="/update"]').length`);
  await go("/controller", "to 1.3.0");
  record("each update appears on its own plugin row without a summary", await updateCount() === 3 && await ana.evaluate('!document.body.innerText.includes("updates are available")'));
  await ana.shoot("start-updates");
  record("the plugin row opens the plugin and its update link opens the update", await ana.evaluate(`(() => {
    const row = document.querySelector(".item-installed");
    row.scrollIntoView({ block: "center" });
    const { left, top } = row.getBoundingClientRect();
    const update = row.querySelector(".btn").getBoundingClientRect();
    return document.elementFromPoint(left + 5, top + 5).closest("a") === row.querySelector("h2 a") &&
      document.elementFromPoint(update.left + 5, update.top + 5).closest("a") === row.querySelector(".btn");
  })()`));
  await go("/controller/plugins/northwind.issue-links", "1.3.0 is available");
  await ana.shoot("plugin-update-available");
  await ana.press("link", "Versions", "Newest");
  await ana.shoot("plugin-versions-update");

  world.npm.setDown(true);
  await go("/controller/plugins/northwind.issue-links/update", "npm is not available right now");
  await ana.shoot("update-no-npm");
  world.npm.setDown(false);
  await ana.press("button", "Try again", "Closed issues are struck through.");
  record("the update names the new use before installation", await ana.evaluate(`document.querySelector(".changes").innerText.includes("New: Read the thread it runs in")`));
  await ana.shoot("update");
  await recordWalk(ana, "updating", [`${origin}/controller`, "to 1.3.0"], async (press) => {
    await press('a[href$="northwind.issue-links/update"]', "What's new");
    await pause(2000);
    await ana.ab("scroll", "down", "400");
    await pause(2500);
    await press("#update", "Issue Links 1.3.0 is installed");
  });
  record("the new version runs on the Controller and both servers", (await places()).match(/Running/gu)?.length === 3, await places());
  await ana.shoot("plugin-updated");

  await go("/controller", "to 0.2.0");
  record("only the two outstanding updates remain", await updateCount() === 2);
  await byKeyboard(ana, "Update Host Monitor to 0.2.0");
  await ana.settled("0.2.0 cannot run on build box");
  // The heading has the focus, with its ring, after a page is opened with the keyboard.
  await ana.evaluate("(document.activeElement.blur(), true)");
  await ana.shoot("update-unfit");
  await byKeyboard(ana, "Stop on build box and update");
  await ana.settled("Host Monitor 0.2.0 is installed");
  record("an update leaves the server that cannot run it, with the keyboard alone", !(await places()).includes("build box"), await places());

  await go("/controller/plugins/northwind.deploy-status/update", "2.1.0 does not accept some of them");
  await ana.shoot("update-team-settings");
  await ana.ab("click", "#correct-value-place-replace");
  await ana.ab("select", "#correct-value-place-value", "footer", "--by", "label");
  await ana.shoot("update-team-settings-corrected");
  await ana.press("button", "Update to 2.1.0", "Deploy Status 2.1.0 is installed");
  const team = await ana.evaluate(`fetch("/api/configuration", { headers: { Authorization: "Bearer " + sessionStorage.getItem("kiroshi.controller.session") } }).then((answer) => answer.json()).then(({ base }) => base.latest.layer.plugins["northwind.deploy-status"].settings)`);
  record("the update corrects the team setting that the new version does not accept", team.place === "footer", team);
}

/** Every kind of setting with a value for everyone. */
const EVERY_KIND = {
  place: "sidebar",
  preview: true,
  greeting: "Thank you for the review",
  contact: "ben@example.com",
  handbook: "https://handbook.example.com/reviews",
  reviewers: 2,
  share: 0.25,
  notice: "Be kind.\nSay what to do next.",
  labels: ["needs review", "storefront"],
  days: ["Monday", "Thursday"],
  meetings: [true, false],
  owners: { "storefront/": "chloe@example.com", "payments/": "dev@example.com" },
  queues: [{ title: "Security", hours: 4, order: "oldest first", urgent: true }, { title: "Everything else", hours: 48 }],
  advancedRules: { skip: ["docs"] },
};

/** Sets a plugin's values for everyone: every kind of setting, a locked one, a service with its credential, and two owners at once. */
async function settings(world, ana) {
  const { origin } = world;
  const desk = "northwind.review-desk";
  const go = async (id, text) => {
    await ana.ab("open", `${origin}/controller/plugins/${id}/settings`);
    await ana.settled(text);
  };
  const valueOf = (id) => ana.evaluate(`document.getElementById(${JSON.stringify(id)}).value`);
  const team = async () => (await world.configuration("ana")).base.latest;
  for (const id of [desk, "northwind.commit-identity", "northwind.prompts"]) await world.install(id);

  await go(desk, "Save connection");
  await ana.shoot("settings-empty");
  await recordWalk(ana, "settings", [`${origin}/controller/plugins/${desk}`, "Who uses it"], async (press) => {
    await press('.tabs-line a[href$="/settings"]', "Save connection");
    await pause(1200);
    await press("#connection-tracker-address", "Address");
    await ana.ab("keyboard", "type", "https://issues.example.com");
    await press("#connection-tracker-credential", "Credential");
    await ana.ab("keyboard", "type", "made-up-token");
    await pause(600);
    await press("#connection-tracker-title ~ .actions .btn-primary", "Kept in OpenBao at");
    await pause(1800);
    await ana.ab("scrollintoview", "#team-share");
    await press("#team-reviewers", "Reviewers for each change");
    await ana.ab("keyboard", "type", "2");
    await pause(600);
    await ana.ab("select", "#team-reviewers-lock", "No, same for all", "--by", "label");
    await pause(1500);
    await ana.ab("scrollintoview", "#save-settings");
    await pause(500);
    await press("#save-settings", "Saved. It applies to everyone now.");
  });
  const { layer, locked } = await team();
  record("the form sets and locks a value for everyone", layer.plugins[desk].settings.reviewers === 2 && locked[desk].includes("reviewers"), { settings: layer.plugins[desk].settings, locked });
  record("the credential is nowhere on the page", !(await ana.evaluate(`document.documentElement.outerHTML + [...document.querySelectorAll("input")].map(({ value }) => value).join()`)).includes("made-up-token"));
  const reaches = (await world.configuration("dev")).effective.plugins[desk].settings;
  record("somebody else has the value at once", reaches.reviewers === 2, reaches);

  await world.setForEveryone(desk, EVERY_KIND);
  await go(desk, "Kept in OpenBao at");
  await ana.shoot("settings");
  await ana.press("button", "Remove the connection to Issue tracker", "Remove the connection to Issue tracker?");
  await ana.shoot("settings-remove-connection", { full: false });
  await ana.press("button", "Cancel", "Kept in OpenBao at");
  await ana.ab("click", "#connection-tracker-replace");
  await ana.ab("click", "#connection-tracker-named");
  await ana.shoot("settings-credential-in-openbao");

  // What somebody types stays under their hands while another owner changes something else.
  await go(desk, "Kept in OpenBao at");
  await ana.ab("click", "#team-greeting");
  await ana.ab("press", "Home");
  await ana.ab("keyboard", "type", "Hello. ");
  await world.setForEveryone(desk, { ...EVERY_KIND, share: 0.5 }, "ben");
  await waitFor(async () => (await valueOf("team-share")) === "0.5", { label: "the page shows the other owner's change" });
  await ana.ab("keyboard", "type", "And ");
  record("typing goes on where it was while the page takes a change of another owner", (await valueOf("team-greeting")) === "Hello. And Thank you for the review", await valueOf("team-greeting"));

  // The other owner saves the same setting in the moment before this one does.
  await ana.evaluate(`(() => {
    const own = window.fetch;
    window.fetch = async (path, options) => {
      if (path !== "/api/configuration/base") return own(path, options);
      window.fetch = own;
      const { expectedRevision, layer } = JSON.parse(options.body);
      layer.plugins[${JSON.stringify(desk)}].settings.greeting = "Thanks from all of us";
      layer.plugins[${JSON.stringify(desk)}].settings.reviewers = 3;
      await own(path, { ...options, headers: { ...options.headers, Authorization: ${JSON.stringify(`Bearer ${world.sessions.ben}`)} }, body: JSON.stringify({ expectedRevision, layer }) });
      return own(path, options);
    };
    return true;
  })()`);
  await ana.press("button", "Save", "Another owner saved first");
  record("the second owner keeps their edit and sees the newer values", (await valueOf("team-greeting")).startsWith("Hello.") && (await valueOf("team-reviewers")) === "3" && (await ana.evaluate("document.body.innerText")).includes("Another owner changed this to “Thanks from all of us” meanwhile."));
  await ana.shoot("settings-two-owners");
  await ana.evaluate(`(document.getElementById("team-greeting").scrollIntoView({ block: "center" }), true)`);
  await ana.ab("screenshot", join(out, "settings-two-owners-closer.png"));
  await ana.press("button", "Save", "Saved. It applies to everyone now.");
  const merged = (await team()).layer.plugins[desk].settings;
  record("saving again keeps what the other owner changed", merged.greeting.startsWith("Hello.") && merged.reviewers === 3 && merged.share === 0.5, merged);

  // Another owner changes what the setting takes while this one is typing in it.
  await ana.ab("fill", "#team-reviewers", "5");
  await ana.ab("click", "#team-labels");
  await ana.ab("keyboard", "type", "half ty");
  await world.describe(desk, { reviewers: { type: "integer", maximum: 4 } }, "ben");
  await ana.settled("What this setting takes has changed meanwhile.");
  await ana.ab("keyboard", "type", "ped");
  record("an edit and what is half typed stay when a setting takes something else", (await valueOf("team-reviewers")) === "5" && (await valueOf("team-labels")) === "half typed", [await valueOf("team-reviewers"), await valueOf("team-labels")]);
  await ana.ab("fill", "#team-labels", "");
  await ana.press("button", "Save", "Correct what is marked above, then save again.");
  record("the Controller's refusal is beside the setting, and nothing says that it was saved", (await ana.evaluate(`document.getElementById("team-reviewers-problem").textContent`)) === "This value must be at most 4." && !(await ana.evaluate("document.body.innerText")).includes("Saved. It applies"));
  await ana.ab("press", "Tab");
  await ana.evaluate("(document.activeElement.blur(), true)");
  record("the refusal stays when the owner goes on", (await ana.evaluate(`document.getElementById("team-reviewers-problem").textContent`)) === "This value must be at most 4.");
  await ana.shoot("settings-changed-meanwhile");
  await ana.press("button", "Drop my change of Reviewers for each change", "1 to 4.");

  await ana.ab("fill", "#owner-project", "kiroshi");
  await ana.ab("fill", "#team-contact", "ben");
  await ana.ab("click", "#team-queues");
  await ana.ab("select", "#team-preview-lock", "No, same for all", "--by", "label");
  await ana.ab("click", "#team-preview-label");
  await ana.evaluate(`(document.querySelector(".switch:has(#team-preview) .btn-quiet").click(), true)`);
  await ana.press("button", "Save", "An item that says nothing is not saved. Fill it in, or remove it.");
  record("the focus is on the first setting that is wrong", (await ana.evaluate("document.activeElement.id")) === "owner-project", await ana.evaluate("document.activeElement.id"));
  await ana.evaluate("(document.activeElement.blur(), true)");
  await ana.shoot("settings-wrong");

  await go("northwind.commit-identity", "Each person's own");
  await ana.shoot("settings-own");
  for (let step = 0; (await ana.evaluate("document.activeElement.id")) !== "team-when" && step < 40; step += 1) await ana.ab("press", "Tab");
  await ana.ab("press", "ArrowDown");
  await byKeyboard(ana, "Save");
  await ana.settled("Saved. It applies to everyone now.");
  const byKeys = (await team()).layer.plugins["northwind.commit-identity"].settings;
  record("a value is set with the keyboard alone", byKeys.when === "When I open them", byKeys);
  await go("northwind.prompts", "Quick Prompts has no settings.");
  await ana.shoot("settings-none");
}

async function people(world, ana) {
  const pluginId = "northwind.commit-identity";
  const add = `${world.origin}/controller/plugins/add/npm/@northwind/kiroshi-commit-identity`;
  const address = `${world.origin}/controller/plugins/${pluginId}/people`;
  const requirement = async () => (await world.configuration("ana")).base.latest.required?.[pluginId];
  const checked = (id) => ana.evaluate(`document.getElementById(${JSON.stringify(id)}).checked`);

  await ana.ab("open", add);
  await ana.settled("What it uses");
  await ana.ab("focus", "#use-on");
  await ana.ab("press", "ArrowUp");
  record("the keyboard can choose Required when adding a plugin", await checked("use-required"));
  await ana.shoot("add-required");

  await recordWalk(ana, "requiring", [add, "What it uses"], async (press) => {
    await press("#use-required", "On for everyone, and nobody can turn it off.");
    await ana.ab("scrollintoview", "#add");
    await pause(1200);
    await press("#add", "Commit Identity is added");
    const initial = await requirement();
    record("adding as Required starts with setup first and no individual fields", initial?.settings.length === 0 && initial.first === true, initial);

    await ana.ab("scrollintoview", '.tabs-line a[href$="/people"]');
    await press('.tabs-line a[href$="/people"]', "Needs setup");
    await pause(1500);
    for (const [who, name] of [["ana", "Ana Lee"], ["ben", "Ben Ortiz"]]) await world.setUp(who, pluginId, { name });
    // The table reads again by itself after half a minute. Opening it again is faster.
    await press('.tabs-line a:first-child', "Where it runs");
    await press('.tabs-line a[href$="/people"]', "Finished");
    await pause(2000);
  });

  const states = await ana.evaluate('[...document.querySelectorAll(".plugin-people tbody tr")].map((row) => row.innerText.match(/Finished|Needs setup/u)?.[0]).join()');
  record("People says who has finished and who still needs setup", states === "Finished,Finished,Needs setup,Needs setup", states);
  await ana.shoot("plugin-people");
  record("the plugin reports readiness without field or reminder choices", await ana.evaluate(`
    document.querySelectorAll(".plugin-people tbody tr").length === 4 &&
    !document.querySelector("#setup-remind, #setup-first, #require-name")`));
  await ana.ab("open", address.replace(/\/people$/u, ""));
  await ana.settled("Who uses it");
  record("Overview shows the saved choice", await checked("use-required"));
  await ana.ab("click", "#use-off");
  await world.makeOptional(pluginId, "ben", true);
  await ana.settled("Another owner saved first");
  record("another owner's choice leaves the draft intact", await checked("use-off") && await ana.evaluate(`document.querySelector(".box-warning").innerText.includes("On by default.")`));
  await ana.ab("screenshot", join(out, "plugin-people-concurrent.png"), "--full");

  // Throw away the answer to one successful publication. The page has to read back the result.
  await ana.evaluate(`(() => {
    const own = window.fetch;
    window.fetch = async (path, options) => {
      const response = await own(path, options);
      if (path === "/api/configuration/base" && response.ok) {
        window.fetch = own;
        throw new TypeError("The response was lost");
      }
      return response;
    };
    return true;
  })()`);
  await ana.ab("focus", "#save-people");
  await ana.ab("press", "Enter");
  await ana.settled("Saved. It applies to everyone now.");
  record("a lost save answer is recovered", !(await requirement()) && !(await world.configuration("ana")).base.latest.layer.plugins[pluginId].enabled && await checked("use-off"));
  record("focus stays beside Save on its result after saving by keyboard", (await ana.evaluate("document.activeElement.id")) === "people-save-status");
}

/** Does what a plugin needs on a server, with the server's own `kiroshi agent`, and shows every other answer of a check. */
async function checks(world, ana) {
  const { origin } = world;
  const page = "/controller/plugins/northwind.commit-identity";
  const go = async (path, text) => {
    await ana.ab("open", `${origin}${path}`);
    await ana.settled(text);
  };
  const places = () => ana.evaluate(`document.querySelector(".places").innerText`);
  const studio = await world.addMachine("studio");
  await world.install("northwind.commit-identity");

  await go(page, "One step left");
  record("a server without the program has one step left, and the Controller nothing", /The service itself[^]*Running[^]*studio[^]*Install the Git helper[^]*One step left/u.test(await places()), await places());
  await ana.shoot("step-left");
  await go("/controller", "On studio");
  await ana.shoot("start-step-left");
  await go(page, "One step left");
  await ana.press("button", "Show it studio", "Run this yourself on studio");
  await ana.shoot("step", { full: false });
  await ana.evaluate(`(() => { const own = navigator.clipboard.writeText.bind(navigator.clipboard); navigator.clipboard.writeText = (text) => ((window.copied = text), own(text)); return true; })()`);
  await ana.press("button", "Copy command", "Copied.");
  record("the command is copied as the page shows it", await ana.evaluate(`window.copied === document.querySelector("dialog .command").textContent`));
  await ana.press("button", "Check again", "This step is still left.");
  await ana.shoot("step-still-left", { full: false });
  await ana.press("button", "Close", "Who uses it");
  // The text above is on the page behind the dialog too, so it does not say that the dialog is gone.
  await waitFor(() => ana.evaluate(`document.querySelector("dialog") === null`), { label: "the step to close" });
  record("closing the step returns to its button", (await ana.evaluate("document.activeElement.textContent")) === "Show it studio");

  let ran = "";
  await recordWalk(ana, "step", [`${origin}${page}`, "One step left"], async (press) => {
    await press('[id^="step-"]', "Run this yourself on studio");
    await pause(1500);
    await press("#copy-command", "Copied.");
    await pause(700);
    await inTerminal(ana, "studio", await ana.evaluate(`document.querySelector("dialog .command").textContent`), async (command) => studio.run((ran = command)));
    await press('dialog [type="submit"]', "Nothing is left to do on studio.");
  });
  record("the command of the step ran on the server, and nothing is left there", ran.startsWith("npm install --global") && !(await places()).includes("One step left"), await places());
  await ana.shoot("step-done");

  // The other answers, each on a server of its own. One Agent speaks the protocol from before checks.
  const buildBox = await world.addServer("build box");
  await world.addServer("render farm");
  await world.addServer("old mill", { contract: "1.3" });
  await world.addServer("lab-pc", { agentRuntimeOptions: { protocolVersion: "1.3" } });
  await world.addServer("test rig");
  await world.install("acme.tool-shelf");
  await go("/controller/plugins/acme.tool-shelf", "has not checked yet");
  for (const [scheme, size] of [["light", "computer"], ["dark", "phone"]]) {
    await ana.look(scheme, size);
    await ana.ab("screenshot", join(out, `step-not-checked-${size}-${scheme}.png`), "--full");
  }
  await ana.look("light", "computer");
  await ana.settled("gave no answer in 10 seconds");
  const answers = await places();
  record("a server whose Kiroshi is too old is named with what helps", answers.includes("The plugin needs another version of Kiroshi than this place has. Update Kiroshi on old mill."), answers);
  record("each place says why it is not known", ["The plugin's check failed.", "gave no answer in 10 seconds", "does not understand the answer of the plugin's check", "too old for it"].every((why) => answers.includes(why)) && answers.match(/Running, not checked/gu)?.length === 4, answers);
  await ana.shoot("step-not-known");
  await ana.evaluate(`(() => { const own = window.fetch; window.fetch = (path, options) => (path.endsWith("/check") ? new Promise(() => {}) : own(path, options)); return true; })()`);
  await ana.press("button", "Check again test rig", "Checking…");
  await ana.shoot("step-checking");
  await go("/controller/plugins/acme.tool-shelf", "gave no answer in 10 seconds");
  await go("/controller", "Kiroshi cannot tell what is left to do on");
  await ana.shoot("start-not-known");
  await go("/controller/plugins/acme.tool-shelf", "gave no answer in 10 seconds");
  await byKeyboard(ana, "Check again build box");
  await ana.settled("Kiroshi cannot tell what is left to do here. The plugin's check failed.");
  await waitFor(() => ana.evaluate(`document.activeElement.textContent === "Check again build box"`), { label: "the button keeps the focus" });
  record("a place is checked again with the keyboard, and the focus stays", true);
  await buildBox.stop();
  await go("/controller", "build box is offline. One step is left on");
  record("an outage comes before a step that is left, and hides it no more", true);
  await ana.shoot("start-outage-and-step");
}

/** Adds two organizations on GitHub and a plugin of one, and removes the other. */
async function sources(world, ana) {
  const list = `${world.origin}/controller/plugins/add`;
  const open = async (text) => {
    await ana.ab("open", list);
    await ana.settled(text);
  };
  const holds = (text) => ana.evaluate(`(document.documentElement.outerHTML + [...document.querySelectorAll("input")].map(({ value }) => value).join()).includes(${JSON.stringify(text)})`);

  await open("Standup Notes");
  await ana.press("button", "Add GitHub organization", "Create one on GitHub");
  record("the dialog starts in the organization's name", (await ana.evaluate("document.activeElement.id")) === "source-organization");
  await ana.shoot("source-add", { full: false });
  await ana.ab("fill", "#source-organization", "acme-robotics");
  await ana.ab("fill", "#source-token", "wrong-token");
  await ana.press("button", "Add organization", "this token cannot read its packages");
  await ana.shoot("source-refused", { full: false });
  await ana.press("button", "Cancel", "Add GitHub organization");

  await recordWalk(ana, "sources", [list, "Standup Notes"], async (press) => {
    await press("#add-source", "Create one on GitHub");
    await pause(1500);
    await ana.ab("keyboard", "type", "acme-robotics");
    await pause(500);
    await press("#source-token", "acme-robotics");
    await ana.ab("keyboard", "type", GITHUB_TOKEN);
    await pause(900);
    await press("dialog .btn-primary", "Robot Logs");
    await pause(2200);
    await press('a[href$="/kiroshi-robot-logs"]', "What it uses");
    await pause(2200);
    await press("#add", "Robot Logs is added");
  });
  record("the plugin of the organization runs on the Controller and the server", (await ana.evaluate(`document.querySelector(".places").innerText.match(/Running/gu)?.length`)) === 2);
  await ana.shoot("source-plugin");
  await ana.press("link", "Versions", "Remove it");
  await ana.settled("while acme-robotics is among the organizations");
  await ana.shoot("source-plugin-versions");
  await open("Parts List");
  record("the token is nowhere on the page", !(await holds(GITHUB_TOKEN)));
  await ana.shoot("sources");
  await ana.ab("open", `${list}/github:acme-robotics/@acme-robotics/kiroshi-parts-list`);
  await ana.settled("Add it only if you trust acme-robotics.");
  await ana.shoot("source-add-one");

  // The second one has packages and no plugin, and is added with the keyboard alone.
  await open("Parts List");
  await byKeyboard(ana, "Add GitHub organization");
  await ana.settled("Create one on GitHub");
  await ana.ab("keyboard", "type", "https://github.com/Acme-Labs");
  for (let step = 0; (await ana.evaluate("document.activeElement.id")) !== "source-token" && step < 6; step += 1) await ana.ab("press", "Tab");
  await ana.ab("keyboard", "type", GITHUB_TOKEN);
  await ana.ab("press", "Enter");
  await ana.settled("acme-labs has no plugin to list");
  record("an organization is added with the keyboard alone, from its address", (await ana.evaluate("document.activeElement.id")) === "add-source", await ana.evaluate("document.activeElement.id"));
  await ana.shoot("sources-none");
  await ana.press("button", "Remove acme-labs", "Remove acme-labs?");
  await ana.shoot("source-remove", { full: false });
  await ana.ab("find", "role", "button", "click", "--name", "Remove acme-labs", "--exact");
  await waitFor(() => ana.evaluate(`!document.querySelector(".sources").innerText.includes("acme-labs")`), { label: "acme-labs leaves the page" });
}

/** Shows what the page says when a source does not answer or refuses its token, and the dialogs of a Controller that keeps tokens in OpenBao. */
async function sourceFailures(world, ana) {
  const { origin, github } = world;
  const open = async (text) => {
    await ana.ab("open", `${origin}/controller/plugins/add`);
    await ana.settled(text);
  };
  await open("Standup Notes");
  await ana.press("button", "Add GitHub organization", "Kiroshi keeps it in OpenBao at");
  await ana.ab("fill", "#source-organization", "acme-robotics");
  record("the dialog names the place in OpenBao", (await ana.evaluate(`document.querySelector("dialog").innerText`)).includes("kv/kiroshi/github/acme-robotics"));
  await ana.shoot("source-add-openbao", { full: false });
  await ana.ab("click", "#source-named");
  await ana.shoot("source-add-named", { full: false });
  await ana.ab("click", "#source-enter");
  await ana.ab("fill", "#source-token", GITHUB_TOKEN);
  await ana.press("button", "Add organization", "Parts List");

  github.isDown = true;
  world.later();
  await open("acme-robotics on GitHub is not available right now");
  record("a source that does not answer leaves the others listed", await ana.evaluate(`(({ innerText }) => innerText.includes("Issue Links") && !innerText.includes("Parts List"))(document.querySelector("main"))`));
  await ana.shoot("sources-down");
  github.isDown = false;
  await ana.press("button", "Try again", "Parts List");
  world.npm.setDown(true);
  world.later();
  await open("npm is not available right now");
  record("npm that does not answer leaves the organization's plugins listed", await ana.evaluate(`(({ innerText }) => !innerText.includes("Issue Links") && innerText.includes("Parts List"))(document.querySelector("main"))`));
  await ana.ab("fill", "#search", "@acme-robotics/kiroshi-arm-control");
  await ana.settled("Look at “@acme-robotics/kiroshi-arm-control” on GitHub");
  await ana.shoot("sources-lookup");
  world.npm.setDown(false);

  world.changeOnGithub("acme.parts-list", { id: "acme.parts-order", title: "Parts Order" });
  await ana.ab("open", `${origin}/controller/plugins/add/github:acme-robotics/@acme-robotics/kiroshi-parts-list`);
  await ana.settled("Look at this once more");
  record("the page shows the plugin that the package holds", (await ana.evaluate(`document.getElementById("page-title").textContent`)) === "Parts Order");
  await ana.shoot("source-changed");
  world.changeOnGithub("acme.parts-list", {});

  github.tokens.clear();
  github.tokens.add("another-made-up-token");
  world.later();
  await open("GitHub needs another token for acme-robotics");
  await ana.shoot("sources-token-refused");
  await ana.ab("screenshot", join(out, "sources-token-refused-closer.png"));
  await ana.press("button", "Enter another token for acme-robotics", "It stays in use until the other one works.");
  await ana.shoot("source-token", { full: false });
  await ana.ab("fill", "#source-token", "another-made-up-token");
  await ana.press("button", "Save token", "Parts List");
  record("another token brings the organization's plugins back", !(await ana.evaluate(`document.querySelector("main").innerText.includes("needs another token")`)));
}

/** Each walk with the world that it starts in. */
async function places(world, ana) {
  const { ab, evaluate, settled, press, shoot } = ana;
  const go = async (path, text) => {
    await ab("open", `${world.origin}/controller${path}`);
    await settled(text);
  };
  const id = "northwind.issue-links";
  const plugin = `/plugins/${id}`;
  // The page can draw itself again between the look and the click.
  const click = (selector) => waitFor(() => ab("click", selector).then(() => true, () => false), { timeoutMs: 15_000, intervalMs: 100, label: `a click on ${selector}` });
  const dialog = (page) => shoot(page, { full: false });
  await world.install(id);
  await world.setForEveryone(id, { shown: true });
  await go("", "Issue Links");
  await click("#team-settings");
  await shoot("team-menu");
  await press("button", "Import team settings", "Review changes");
  const { layer, schemas } = (await world.configuration("ana")).base.latest;
  layer.plugins[id].settings.shown = false;
  const file = join(out, "team-settings.json");
  writeFileSync(file, JSON.stringify({ layer, schemas }));
  await ab("upload", "#team-file", file);
  await press("button", "Review changes", "Change for everyone");
  await dialog("import");
  await press("button", "Change for everyone", "Saved team settings");
  const value = async () => (await world.configuration("ana")).base.latest.layer.plugins[id].settings.shown;
  record("import changes what the team uses", await value() === false);
  await go(`${plugin}/settings`, "Show it");
  await click("#source-team-shown");
  await settled("Earlier values");
  await dialog("setting-source");
  await press("link", "Earlier values", "Changed team settings");
  await click(".activity-row details summary");
  await settled("Go back to before this change");
  await shoot("history");
  await press("button", "Go back to before this change", "Restore for everyone");
  await dialog("restore");
  await press("button", "Restore for everyone", "Saved team settings");
  record("restoring the preceding settings puts the value back", await value() === true);
  await go("/plugins/add", "Standup Notes");
  await click("#package-add");
  await dialog("package");
  await ab("fill", "#package-folder", world.folder("mira.standup-notes"));
  await press("button", "Review package", "Where it runs");
  await shoot("package-page");
  await click("#add");
  await settled("Standup Notes is added");
  record("a plugin from a folder works when it is added", await evaluate('document.querySelector(".places").innerText.includes("Running")'));
  await shoot("package-added");
  const fromFolder = async (path, button, folder, text) => {
    await go(path, "from a folder or registry");
    await click(button);
    await ab("fill", "#package-folder", folder);
    await press("button", "Review package", text);
  };
  await fromFolder("/plugins/add", "#package-add", world.folder("mira.standup-notes"), "The folder holds nothing new.");
  await shoot("package-unchanged");
  const changed = world.folder("mira.standup-notes", { description: "Writes a short summary of what your threads did yesterday, by project." });
  await fromFolder("/plugins/add", "#package-add", changed, "Review it again");
  await shoot("package-same");
  await press("button", "Review it again", "Install Standup Notes again");
  await shoot("package-again");
  await press("button", "Install again", "Standup Notes 0.0.9+2 is installed");
  await fromFolder("/plugins/add", "#package-add", world.folder("mira.standup-notes", { version: "0.1.0" }), "and this package holds 0.1.0.");
  await shoot("package-newer");
  await press("button", "Update to 0.1.0", "Its author wrote no notes for this version.");
  await shoot("package-update");
  await fromFolder("/plugins/mira.standup-notes/versions", "#package-version-add", "/srv/plugins/not-there", "There is no folder /srv/plugins/not-there");
  await shoot("package-missing");
  await go("/plugins/mira.standup-notes", "Change where it runs");
  await click("#change-places");
  await click("#places-chosen");
  await click("#place-controller");
  await press("button", "Save", "It runs nowhere.");
  await go(`${plugin}/versions`, "Remove it");
  await shoot("versions");
  const gone = await world.addServer("build box");
  await waitFor(() => gone.status().activePlugins.length > 0, { label: "the plugin runs on build box" });
  await gone.stop();
  await go("/servers", "Offline");
  await click("#more-agent-1");
  await press("button", "Groups", "Save groups");
  await ab("fill", "#groups", "engineering");
  await dialog("groups");
  await press("button", "Save groups", "engineering");
  await go(plugin, "Change where it runs");
  await click("#change-places");
  await click("#places-chosen");
  await click("#place-agent-1");
  await click("#group-engineering");
  record("a selected group includes its server", await evaluate('document.querySelector("#place-agent-1:checked:disabled") !== null'));
  await shoot("places");
  await press("button", "Save", "Saved where it runs");
  await go("/servers", "Offline");
  await click("#more-agent-2");
  record("Remove on the first server is above the next server’s menu", await evaluate(`(() => {
    const rows = document.querySelectorAll(".item-server");
    const remove = rows[0].querySelector(".more[open] .options button:last-child");
    const { left, right, top, bottom } = remove.getBoundingClientRect();
    return rows.length > 1 && [left + 5, (left + right) / 2, right - 5].every(x =>
      document.elementFromPoint(x, (top + bottom) / 2) === remove);
  })()`));
  await press("button", "Remove", "Remove build box?");
  record("the removal names the affected plugin and the need for a new identity", await evaluate('["Issue Links", "new Kiroshi Agent identity"].every(text => document.querySelector("dialog").innerText.includes(text))'));
  await dialog("remove-offline");
  await press("button", "Remove build box", "Removed build box");
  record("the offline server leaves Servers", await evaluate('!document.getElementById("management-view").innerText.includes("build box")'));
  const waiting = await world.requestServer("lab-pc");
  await settled("A server asks to join");
  await press("button", "Reject lab-pc", "Reject lab-pc?");
  await press("button", "Reject server", "Rejected requests");
  await shoot("rejected");
  await press("button", "Allow it to ask again", "Allow another request");
  await dialog("retry");
  await press("button", "Allow another request", "A server asks to join");
  await press("button", "Approve lab-pc", "Approve server");
  record("the returning request shows the same fingerprint", await evaluate(`document.querySelector("dialog code").textContent === ${JSON.stringify(waiting.fingerprint)}`));
  await dialog("returned");
  await press("button", "Approve server", "Approved lab-pc");
  await settled("Ready for plugins");
  record("a server without plugins is ready and its row opens the details", await evaluate(`(() => {
    const row = [...document.querySelectorAll(".item-server")].find(item => item.innerText.includes("lab-pc"));
    row.scrollIntoView({ block: "center" });
    const { left, top } = row.getBoundingClientRect();
    const target = document.elementFromPoint(left + 5, top + 5);
    target.click();
    const opened = row.querySelector(".server-details").open;
    target.click();
    return opened && !row.querySelector(".server-details").open && !row.innerText.includes("Not paired yet");
  })()`));
  await shoot("approved");
  await click("details.panel summary");
  await settled("Mark revoked on server");
  await shoot("ended");
  await go("/activity", "Removed build box");
  await settled("Approved lab-pc");
  await shoot("decisions");
  await world.sharedRule(id);
  await go(plugin, "Change plugins");
  await shoot("rule");
  await press("button", "Change plugins", "Plugins in");
  await click("dialog .choice input:not(:checked)");
  await dialog("rule-plugins");
  await click("dialog button[type=submit]");
  await settled("Run these plugins here?");
  await press("button", "Save and run", "Standup Notes");
  await waitFor(() => evaluate('!document.querySelector("dialog") && document.querySelector(".rule").innerText.includes("Standup Notes")'), { label: "the rule runs both plugins" });
  await press("button", "Remove Kiroshi Controller from editors", "Remove place");
  await press("button", "Remove place", "Delete rule");
  await press("button", "Delete rule", "Delete “editors”?");
  await click("dialog button[type=submit]");
  await waitFor(() => evaluate('!document.body.innerText.includes("editors")'), { label: "the rule disappears" });
  record("changing and deleting an existing rule leaves the plugin’s own places intact", await evaluate('document.querySelector(".places").innerText.includes("studio")'));
}

/** Updates the servers of a team from the Controller: one goes first and fails, goes first again and works, and the rest follow. */
async function serverUpdates(world, ana) {
  const { origin } = world;
  const { ab, evaluate, settled, shoot, press } = ana;
  const click = (selector) => ab("click", selector);
  const names = ["atelier", "bakery", "build box", "render farm", "studio"];
  const servers = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await world.addDevContainer(name, "0.8.0")])));
  await (await world.addDevContainer("test rig", "0.8.0")).stop();
  await world.addDevContainer("lab-pc", "0.8.1");
  await world.addServer("old mill");
  for (const id of ["northwind.issue-links", "acme.host-monitor"]) await world.install(id);

  await ab("open", `${origin}/controller/servers`);
  await settled("Update 5 servers");
  const row = (name) => evaluate(`[...document.querySelectorAll(".item-server")].find(item => item.querySelector("strong").textContent === ${JSON.stringify(name)}).innerText`);
  record("an offline server and one that cannot be updated from here are named and not counted", /1 offline\. 1 needs an update on the server itself\./u.test(await evaluate('document.querySelector(".update-bar").innerText')), await evaluate('document.querySelector(".update-bar").innerText'));
  record("the server to update by hand says how", (await row("old mill")).includes("How to update a server"), await row("old mill"));
  await shoot("server-updates");
  await click("#server-agent-1");
  await click("#more-agent-1");
  await settled("Update to 0.8.1");
  await ab("screenshot", join(out, "server-updates-menu.png"));
  await ab("press", "Escape");

  servers.atelier.ends("Kiroshi 0.8.1 exited with code 3 while it started. See the container log.");
  await press("button", "Update 5 servers", "atelier could not be updated to 0.8.1");
  record("a first server that fails stops the rest, and says what it does now", /Went back to 0\.8\.0/u.test(await row("atelier")) && /Still on Kiroshi 0\.8\.0/u.test(await row("bakery")), [await row("atelier"), await row("bakery")]);
  record("an opened row stays open while the page follows the update", await evaluate('document.querySelector("#server-agent-1").parentElement.open'));
  await shoot("server-updates-failed");

  servers.atelier.ends("succeeded");
  const finishWork = servers.atelier.holdWork();
  const downloads = servers.bakery.holdDownload();
  const buildWork = servers["build box"].holdWork();
  const farmDownload = servers["render farm"].holdDownload();
  await press("button", "Update 5 servers again", "Waiting for a plugin to finish");
  record("the others wait for the first", (await row("studio")).includes("Waits its turn"), await row("studio"));
  await shoot("server-updates-waiting");
  finishWork();
  await settled("atelier works on 0.8.1");
  await waitFor(async () => (await row("build box")).includes("Waiting for a plugin to finish"), { label: "build box waits" });
  await shoot("server-updates-rest");
  await click("#stop-updates");
  await settled("Update 3 servers");
  record("stopping leaves servers that had not restarted on their release", (await row("bakery")).includes("Still on Kiroshi 0.8.0") && !(await row("studio")).includes("Still on"), [await row("bakery"), await row("studio")]);
  downloads();
  farmDownload();
  buildWork();
  await pause(300);
  await recordWalk(ana, "updating-servers", [`${origin}/controller/servers`, "Update 3 servers"], async (pressAt) => {
    await pressAt("#update-servers", "bakery works on 0.8.1");
    await waitFor(() => evaluate('document.getElementById("update-servers") === null && document.getElementById("stop-updates") === null'), { timeoutMs: 20_000, label: "every server is updated" });
  });
  await shoot("server-updates-done");
  await ab("open", `${origin}/controller/activity`);
  await settled("Tried to update 5 servers to 0.8.1");
  await click(".activity-row summary");
  await settled("bakery: updated");
  await shoot("server-updates-activity");
}

const WALKS = { places: [places, {}], plugins: [main, { servers: [] }], updates: [updates, {}], people: [people, { servers: [], owners: ["ana", "ben"] }], settings: [settings, { servers: [], owners: ["ana", "ben"], openBao: true }], checks: [checks, { servers: [] }], sources: [sources, {}], "source-failures": [sourceFailures, { servers: [], openBao: true }], servers: [serverUpdates, { servers: [], version: "0.8.1" }] };
let world = null;
const browsers = [openBrowser("ana"), openBrowser("ben")];
try {
  for (const [name, [walk, start]] of Object.entries(WALKS)) {
    if (values.only && values.only !== name) continue;
    await world?.stop();
    world = await startWorld(start);
    await walk(world, ...browsers);
  }
  report.status = report.checks.length > 0 && report.checks.every(({ ok }) => ok) ? "passed" : "failed";
  if (values.docs && report.status === "passed") {
    const captures = [
      ["places-computer-light.png", "controller-places.png"],
      ["groups-computer-light.png", "controller-server-groups.png"],
      ["history-computer-light.png", "controller-team-history.png"],
      ["import-computer-light.png", "controller-team-import.png"],
      ["retry-computer-light.png", "controller-server-retry.png"],
      ["add-list-computer-light.png", "controller-add-list.png"],
      ["add-one-computer-light.png", "controller-add-plugin.png"],
      ["plugin-overview-computer-light.png", "controller-plugin.png"],
      ["adding.gif", "controller-add-plugin.gif"],
      ["start-updates-computer-light.png", "controller-updates.png"],
      ["update-computer-light.png", "controller-update-plugin.png"],
      ["update-unfit-computer-light.png", "controller-update-unfit.png"],
      ["updating.gif", "controller-update-plugin.gif"],
      // Down to the first value that people cannot change. The rest of the page is every other kind of setting.
      ["settings-computer-light.png", "controller-plugin-settings.png", 1905],
      ["settings-two-owners-closer.png", "controller-plugin-settings-two-owners.png"],
      ["settings.gif", "controller-plugin-settings.gif"],
      ["step-computer-light.png", "controller-plugin-step.png"],
      ["step.gif", "controller-plugin-step.gif"],
      ["sources.gif", "controller-add-organization.gif"],
      ["sources-token-refused-closer.png", "controller-organization-token.png"],
      ["servers-computer-light.png", "controller-servers.png"],
      ["server-updates-computer-light.png", "controller-server-updates.png"],
      ["updating-servers.gif", "controller-server-updates.gif"],
      ["people-computer-light.png", "controller-people.png"],
      ["plugin-people-computer-light.png", "controller-plugin-people.png"],
      ["requiring.gif", "controller-plugin-people.gif"],
    ];
    for (const [from, to, height] of captures) {
      if (!existsSync(join(out, from))) continue;
      if (height) execFileSync("ffmpeg", ["-v", "error", "-y", "-i", join(out, from), "-vf", `crop=in_w:${height}:0:0`, join(assets, to)]);
      else copyFileSync(join(out, from), join(assets, to));
    }
  }
} catch (error) {
  report.error = error.message;
  console.error(error);
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
  await world?.stop();
  writeFileSync(join(out, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
}
console.log(`${report.status}: ${report.checks.filter(({ ok }) => ok).length} of ${report.checks.length} checks passed, in ${out}`);
process.exit(report.status === "passed" ? 0 : 1);
