// Live check of a stock reference build in unmodified T3 Code Desktop, run in the container
// that Dockerfile and start.sh in this folder describe. See release-inputs/README.md.
//
//   node scripts/desktop-check/live-check.mjs --playwright <dir> --container <name> \
//     --cdp <url> --evidence <dir> --reference-index <reference build>/index.html
//
// It sets up a synthetic project, saved settings, a second paired server and a terminal session
// in the bundled frontend, switches to the reference build folder through View → Use Custom
// Frontend…, checks that the settings, both connections and the terminal session carry over and
// that a reload keeps the hash route, then restores the bundled frontend from the View menu.
// It writes results.json and screenshots to the evidence directory, and starts failed.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    playwright: { type: "string" },
    container: { type: "string" },
    cdp: { type: "string" },
    evidence: { type: "string" },
    "reference-index": { type: "string" },
    "reference-path": { type: "string", default: "/reference/dist" },
  },
});
for (const name of ["playwright", "container", "cdp", "evidence", "reference-index"]) {
  if (!options[name]) {
    process.stderr.write(`live-check needs --${name}. See the usage at the top of this file.\n`);
    process.exit(2);
  }
}
const { chromium } = await import(join(options.playwright, "index.mjs"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = { result: "failed", startedAt: new Date().toISOString(), steps: [] };
const save = () => writeFileSync(join(options.evidence, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
save();

const inContainer = (script) =>
  execFileSync("docker", ["exec", options.container, "bash", "-c", `export DISPLAY=:99; ${script}`], { encoding: "utf8" }).trim();
const screenshot = (name) => {
  inContainer(`import -window root /evidence/${name}.png`);
  return `${name}.png`;
};
const xdo = (args) => inContainer(`W=$(xdotool search --onlyvisible --name "T3 Code" | head -1); xdotool windowactivate --sync $W >/dev/null 2>&1; xdotool windowfocus --sync $W; ${args}`);
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

let browser;
let page;
async function connect() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      browser = await chromium.connectOverCDP(options.cdp);
      page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith("t3code://app"));
      if (page) return;
    } catch {}
    await sleep(1000);
  }
  throw new Error(`No T3 Code window at ${options.cdp}`);
}

let switched = false;
async function step(name, run, { needsReference = false } = {}) {
  process.stderr.write(`==> ${name}\n`);
  if (needsReference && !switched) {
    results.steps.push({ step: name, result: "skipped", observed: "The window never switched to the reference" });
    save();
    return;
  }
  try {
    const observed = await run();
    results.steps.push({ step: name, result: "passed", observed });
  } catch (error) {
    results.steps.push({ step: name, result: "failed", observed: error.message, screenshot: screenshot(`failed-${results.steps.length}`) });
  }
  save();
}

const state = () =>
  page.evaluate(() => ({
    href: location.href,
    customFrontend: window.desktopBridge?.isCustomFrontend?.() ?? null,
    entryScript: document.querySelector('script[type="module"][src]')?.getAttribute("src") ?? null,
    colorScheme: document.documentElement.classList.contains("dark") ? "dark" : "light",
    themeId: document.documentElement.dataset.themeId ?? null,
  }));

const text = () => page.evaluate(() => document.body.innerText);

async function waitFor(predicate, message, timeout = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      if (await predicate()) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(message);
}

// Opens View in the Desktop application menu and clicks the item at the given row.
// Rows: 0 Reload, 1 Force Reload, 2 Toggle Developer Tools, 3 Use Custom Frontend…, then the
// saved source (disabled) and Restore Bundled Frontend when a custom frontend is saved.
async function viewMenu(row, shot) {
  xdo("xdotool key alt");
  await sleep(800);
  inContainer("xdotool mousemove 36 127 click 1");
  await sleep(800);
  const evidence = shot ? screenshot(shot) : undefined;
  inContainer(`xdotool mousemove 229 ${127 + row * 29} click 1`);
  await sleep(1000);
  return evidence;
}

async function switches() {
  await page.evaluate(() => {
    location.hash = "#/settings/general";
  });
  await waitFor(async () => (await page.locator('[role=switch][aria-label="Confirm thread archiving"]').count()) > 0, "General settings did not render");
  return page.evaluate(() =>
    Object.fromEntries(
      ["In-app notifications", "Confirm thread archiving"].map((label) => [label, document.querySelector(`[role=switch][aria-label="${label}"]`)?.getAttribute("aria-checked")]),
    ),
  );
}

async function environments() {
  await page.evaluate(() => {
    location.hash = "#/settings/connections";
  });
  const summary = /\d+ machines?, [^\n]+/;
  await waitFor(async () => summary.test(await text()), "Settings → Environments did not render");
  await sleep(1500);
  const body = await text();
  const start = body.indexOf("Environments\nMap");
  const end = body.search(summary);
  return body.slice(start, end + body.slice(end).match(summary)[0].length).trim();
}

// Lists the projects of every connected environment from Settings → Projects.
async function projectList() {
  await page.evaluate(() => {
    location.hash = "#/settings/projects";
  });
  await waitFor(async () => (await text()).includes("Your projects"), "Settings → Projects did not render");
  await sleep(1500);
  const body = await text();
  const start = body.indexOf("Your projects");
  return body.slice(start, body.indexOf("Default actions", start)).trim();
}

async function runInTerminal(marker) {
  await page.evaluate(() => {
    location.hash = "#/";
  });
  await sleep(2000);
  if ((await page.locator('textarea[aria-label="Terminal input"]').count()) === 0) {
    await page.getByRole("button", { name: "Toggle terminal drawer" }).click();
  }
  const input = page.locator('textarea[aria-label="Terminal input"]').first();
  await input.waitFor({ timeout: 15000 });
  await input.focus();
  await sleep(1500);
  await page.keyboard.type(`echo "${marker} $((6*7)) $(pwd)" | tee /tmp/${marker}.txt`, { delay: 15 });
  await page.keyboard.press("Enter");
  await waitFor(() => inContainer(`cat /tmp/${marker}.txt 2>/dev/null || true`).length > 0, `The terminal did not run the ${marker} command`, 20000);
  return inContainer(`cat /tmp/${marker}.txt`);
}

async function reloadKeepsRoute(hash, shot) {
  await page.evaluate((target) => {
    location.hash = target;
  }, hash);
  await sleep(2500);
  const before = await state();
  const marker = await page.evaluate(() => {
    window.__liveCheckMarker = Math.random().toString(36).slice(2);
    return window.__liveCheckMarker;
  });
  xdo("xdotool key ctrl+r");
  await waitFor(async () => (await page.evaluate(() => window.__liveCheckMarker ?? null)) !== marker, "Ctrl+R did not reload the document", 20000);
  await page.waitForLoadState("load");
  await sleep(4000);
  const after = await state();
  expect(after.href === before.href, `The route changed on reload: ${before.href} -> ${after.href}`);
  expect(after.customFrontend === before.customFrontend, "The frontend changed on reload");
  return { before: before.href, after: after.href, reloaded: true, screenshot: screenshot(shot) };
}

await connect();
// The application menu opens at the window's top-left corner; place the window there.
xdo("xdotool windowmove $W 0 0 windowsize $W 1440 900");
await sleep(1000);
const referenceEntry = readFileSync(options["reference-index"], "utf8").match(/<script type="module"[^>]*src="([^"]+)"/)?.[1];
results.referenceEntryScript = referenceEntry;

await step("bundled frontend starts", async () => {
  await waitFor(async () => (await state()).href.includes("#/welcome"), "Desktop did not open the welcome route");
  const current = await state();
  expect(current.customFrontend === false, "Desktop reports a custom frontend at first start");
  expect(current.entryScript !== referenceEntry, "The bundled entry script matches the reference; the check could not tell them apart");
  return { ...current, version: inContainer("cat ~/.t3/userdata/desktop-last-started-version"), screenshot: screenshot("01-bundled-welcome") };
});

await step("add a synthetic project in the bundled frontend", async () => {
  await page.getByText("Skip for now").click();
  await page.getByRole("button", { name: "Start without an agent" }).click();
  await page.getByRole("button", { name: "Add project" }).first().click();
  await page.getByText("Local folder", { exact: true }).click();
  const input = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
  await input.fill("~/projects/synthetic-notes/");
  await sleep(800);
  await input.press("Enter");
  await waitFor(async () => (await text()).includes("synthetic-notes"), "The project did not appear");
  return { href: (await state()).href, screenshot: screenshot("02-bundled-project") };
});

await step("save settings in the bundled frontend", async () => {
  await page.evaluate(() => {
    location.hash = "#/settings/appearance";
  });
  await waitFor(async () => (await text()).includes("Color scheme"), "Appearance settings did not render");
  await page.getByText("Dark", { exact: true }).first().click();
  await page.getByText("Ocean", { exact: true }).first().click();
  await switches();
  for (const label of ["In-app notifications", "Confirm thread archiving"]) {
    await page.locator(`[role=switch][aria-label="${label}"]`).click();
  }
  await sleep(1000);
  const saved = await switches();
  const current = await state();
  expect(current.colorScheme === "dark" && current.themeId === "ocean", `Appearance is ${current.colorScheme}/${current.themeId}`);
  expect(saved["In-app notifications"] === "true" && saved["Confirm thread archiving"] === "true", `Switches are ${JSON.stringify(saved)}`);
  return { appearance: `${current.colorScheme}/${current.themeId}`, switches: saved, screenshot: screenshot("03-bundled-settings") };
});

await step("pair a second v0.1.16 server in the bundled frontend", async () => {
  const pairingUrl = inContainer("grep -o 'Pairing URL: [^ ]*' /tmp/remote-server.log | tail -1 | cut -d' ' -f3");
  expect(pairingUrl.startsWith("http://127.0.0.1:3790/pair#token="), "The second server printed no pairing URL");
  await environments();
  await page.getByText("Add environment", { exact: true }).first().click();
  await page.getByPlaceholder("backend.example.com").fill(pairingUrl);
  await sleep(800);
  await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
  await waitFor(async () => (await text()).includes("synthetic-remote"), "The second server did not appear among the environments", 20000).catch(async (error) => {
    throw new Error(`${error.message}: ${(await text()).match(/Could not[^\n]*/)?.[0] ?? "no error shown"}`);
  });
  await page.keyboard.press("Escape").catch(() => {});
  await sleep(2000);
  const listed = await environments();
  const projects = await projectList();
  expect(projects.includes("remote-sandbox") && projects.includes("synthetic-notes"), `Projects are ${projects}`);
  return { environments: listed, projects, screenshot: screenshot("04-bundled-environments") };
});

await step("run a command in a bundled terminal session", async () => {
  const output = await runInTerminal("bundled-terminal");
  expect(output.startsWith("bundled-terminal 42 /home/t3/projects/synthetic-notes"), `Unexpected terminal output: ${output}`);
  return { output, screenshot: screenshot("05-bundled-terminal") };
});

await step("switch to the reference through View → Use Custom Frontend…", async () => {
  const menu = await viewMenu(3, "06-view-menu");
  await waitFor(() => inContainer('xdotool search --onlyvisible --name "Custom frontend" || true').length > 0, "The custom frontend picker did not open", 10000);
  const picker = screenshot("07-picker");
  inContainer(`xdotool type --delay 20 "${options["reference-path"]}"`);
  const typed = screenshot("08-picker-filled");
  inContainer("xdotool key Return");
  await waitFor(async () => (await state()).customFrontend === true, "Desktop did not switch to the custom frontend");
  await page.waitForLoadState("load");
  await sleep(4000);
  const current = await state();
  expect(current.entryScript === referenceEntry, `The window loaded ${current.entryScript}, not the reference entry ${referenceEntry}`);
  const settingsFile = inContainer("cat ~/.t3/userdata/desktop-settings.json");
  expect(settingsFile.includes(`"directory":"${options["reference-path"]}"`), `Desktop did not save the reference folder: ${settingsFile}`);
  switched = true;
  return { ...current, savedSource: settingsFile, menu, picker, typed, screenshot: screenshot("09-reference-loaded") };
});

await step("saved settings carry over to the reference", async () => {
  const current = await state();
  const saved = await switches();
  expect(current.colorScheme === "dark" && current.themeId === "ocean", `Appearance is ${current.colorScheme}/${current.themeId}`);
  expect(saved["In-app notifications"] === "true" && saved["Confirm thread archiving"] === "true", `Switches are ${JSON.stringify(saved)}`);
  return { appearance: `${current.colorScheme}/${current.themeId}`, switches: saved, screenshot: screenshot("10-reference-settings") };
}, { needsReference: true });

await step("both connections work in the reference", async () => {
  const listed = await environments();
  const shot = screenshot("11-reference-environments");
  expect(listed.includes("synthetic-remote"), "The second server is missing from the environments");
  const projects = await projectList();
  expect(projects.includes("synthetic-notes"), "The local project is missing from the reference");
  expect(projects.includes("remote-sandbox"), "The second server's project is missing from the reference");
  return { environments: listed, projects, screenshot: shot, projectsScreenshot: screenshot("12-reference-projects") };
}, { needsReference: true });

await step("run a command in a reference terminal session", async () => {
  const output = await runInTerminal("reference-terminal");
  expect(output.startsWith("reference-terminal 42 /home/t3/projects/synthetic-notes"), `Unexpected terminal output: ${output}`);
  const sidebar = await text();
  expect(sidebar.includes("Terminal 1") && !sidebar.includes("Terminal 2"), "The reference opened a new terminal instead of the bundled session");
  return { output, session: "Terminal 1, holding the bundled command's output above this one", screenshot: screenshot("13-reference-terminal") };
}, { needsReference: true });

await step("hash reload keeps the settings route in the reference", () => reloadKeepsRoute("#/settings/appearance", "14-reference-reload-settings"), { needsReference: true });

await step("hash reload keeps the thread route in the reference", async () => {
  await page.evaluate(() => {
    location.hash = "#/";
  });
  await sleep(2500);
  const thread = (await state()).href.split("#")[1];
  expect(/^\/draft\/[0-9a-f-]{36}$/.test(thread), `The project did not open a thread route: ${thread}`);
  return reloadKeepsRoute(`#${thread}`, "15-reference-reload-thread");
}, { needsReference: true });

await step("restore the bundled frontend from the View menu", async () => {
  const menu = await viewMenu(5, "16-view-menu-restore");
  await waitFor(async () => (await state()).customFrontend === false, "Desktop did not restore the bundled frontend");
  await page.waitForLoadState("load");
  await sleep(4000);
  const current = await state();
  expect(current.entryScript !== referenceEntry, "The bundled frontend still loads the reference entry");
  const saved = await switches();
  expect(current.colorScheme === "dark" && current.themeId === "ocean", `Appearance is ${current.colorScheme}/${current.themeId}`);
  expect(saved["In-app notifications"] === "true" && saved["Confirm thread archiving"] === "true", `Switches are ${JSON.stringify(saved)}`);
  return { ...current, switches: saved, savedSource: inContainer("cat ~/.t3/userdata/desktop-settings.json"), menu, screenshot: screenshot("17-bundled-restored") };
}, { needsReference: true });

results.finishedAt = new Date().toISOString();
results.result = results.steps.length > 0 && results.steps.every((item) => item.result === "passed") ? "passed" : "failed";
save();
process.stdout.write(`${results.result}: ${results.steps.filter((item) => item.result === "passed").length}/${results.steps.length} steps\n`);
process.exit(results.result === "passed" ? 0 : 1);
