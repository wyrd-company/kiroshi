// The comparison scenario: the issue's acceptance scenario for stock Desktop with plugins off, run
// the same way in each arm. Every step does what a user does through the window's own controls and
// Desktop's menus, then records its own checks and the facts parity compares. Steps run in order
// and share the state they make, such as the threads, in `context.state`.
//
// Both arms start alike in the bundled frontend: welcome, a project, a paired second server, a
// shortcut configured in Settings, an earlier finished thread and two pending approvals. Then the
// Kiroshi arm chooses the signed service and the bundled arm reloads, so each continues in a new
// document of its frontend. See README.md in this folder.
import { runInTerminal } from "../outage-check/terminal.mjs";
import { VIEW } from "../signed-check/desktop.mjs";
import { sleep, waitFor } from "../signed-check/lib.mjs";
import { go, keys, PAGE_VIEWS, SETTINGS_VIEWS } from "../signed-check/walk.mjs";
import { closeDialogs, desktopFiles, newThread } from "../signed-check/work.mjs";
import { surface, split } from "./surface.mjs";
import { brandOccurrences, diagnosticsView, normalizeText, NOTICE, volatileView } from "./verdict.mjs";

const REPLAY_MODELS = ["Showcase", "Plan and reads", "Write approval", "Question", "Multi turn", "Command output", "Heavy turn", "Long stream"];
export const PROJECT = "/home/t3/project";
export const REMOTE_PROJECT = "/home/t3/remote-sandbox";
export const PREVIEW_URL = "http://127.0.0.1:8000/";
export const PREVIEW_URL_FRAME2 = "http://127.0.0.1:8000/?frame=2";

const PREVIEW_HTML_FRAME1 = '<!doctype html><title>Synthetic preview</title><body style="margin:0;background:#ffffff;color:#000000;font-family:sans-serif"><div style="width:100%;height:120px;background:#0066cc"></div><h1 id="synthetic-preview" style="margin:24px;font-size:36px;font-weight:900">Synthetic preview page (frame 1)</h1></body>\n';
const PREVIEW_HTML_FRAME2 = '<!doctype html><title>Synthetic preview</title><body style="margin:0;background:#ffffff;color:#000000;font-family:sans-serif"><div style="width:100%;height:120px;background:#008844"></div><h1 id="synthetic-preview" style="margin:24px;font-size:36px;font-weight:900">Synthetic preview page (frame 2)</h1></body>\n';

/**
 * Classifies an RGBA sample from the active preview canvas against the two synthetic fixture
 * markers (frame 1 blue band #0066cc, frame 2 green band #008844, each over a white page with
 * dark heading pixels). Blank, transparent, or non-fixture frames classify as "blank" or "other".
 */
export function classifyPreviewPixels(pixels, width, height, { stride = 4 } = {}) {
  const total = width * height;
  const channelBytes = stride === 3 && pixels?.length === total * 6 ? 2 : 1;
  const step = stride * channelBytes;
  if (!(total > 0) || !pixels || pixels.length < total * step) return { marker: "blank", blueRatio: 0, greenRatio: 0, whiteRatio: 0, darkRatio: 0 };
  let blue = 0;
  let green = 0;
  let white = 0;
  let dark = 0;
  for (let i = 0; i < total * step; i += step) {
    const r = pixels[i];
    const g = pixels[i + channelBytes];
    const b = pixels[i + 2 * channelBytes];
    const a = stride >= 4 ? pixels[i + 3 * channelBytes] : 255;
    if (a < 200) continue;
    if (r < 70 && g >= 60 && g <= 155 && b > 155 && b - r >= 90) blue += 1;
    else if (r < 70 && g > 95 && b >= 25 && b <= 115 && g - r >= 50) green += 1;
    else if (r > 220 && g > 220 && b > 220) white += 1;
    else if (r < 70 && g < 70 && b < 70) dark += 1;
  }
  const round = (n) => Number((n / total).toFixed(4));
  const blueRatio = round(blue);
  const greenRatio = round(green);
  const whiteRatio = round(white);
  const darkRatio = round(dark);
  let marker = "other";
  if (blueRatio >= 0.05 && greenRatio < 0.01 && whiteRatio >= 0.25 && darkRatio >= 0.002) marker = "frame1";
  else if (greenRatio >= 0.05 && blueRatio < 0.01 && whiteRatio >= 0.25 && darkRatio >= 0.002) marker = "frame2";
  else if (blueRatio < 0.01 && greenRatio < 0.01 && darkRatio < 0.002) marker = "blank";
  return { marker, blueRatio, greenRatio, whiteRatio, darkRatio };
}

async function samplePreviewSurface(context) {
  const { page, environment } = context;
  const located = await page.evaluate(() => {
    const visibleRect = (el) => {
      if (!el || el.getClientRects().length === 0 || getComputedStyle(el).visibility === "hidden") return null;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= window.innerWidth || rect.top >= window.innerHeight) return null;
      const left = Math.max(0, Math.round(rect.left));
      const top = Math.max(0, Math.round(rect.top));
      const right = Math.min(window.innerWidth, Math.round(rect.right));
      const bottom = Math.min(window.innerHeight, Math.round(rect.bottom));
      return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    };
    const canvas = [...document.querySelectorAll("[data-server-browser-surface] canvas")].find((el) => visibleRect(el) && el.width > 0 && el.height > 0) ?? null;
    if (canvas) {
      const sampleW = Math.min(320, canvas.width);
      const sampleH = Math.min(240, canvas.height);
      const scratch = document.createElement("canvas");
      scratch.width = sampleW;
      scratch.height = sampleH;
      const ctx = scratch.getContext("2d");
      ctx.drawImage(canvas, 0, 0, sampleW, sampleH);
      const { data } = ctx.getImageData(0, 0, sampleW, sampleH);
      return { source: "canvas", width: canvas.width, height: canvas.height, sampleW, sampleH, rgba: Array.from(data) };
    }
    const slot = [...document.querySelectorAll("[data-browser-surface-slot], webview")].map((el) => ({ box: visibleRect(el) })).find((item) => item.box && item.box.width >= 32 && item.box.height >= 32) ?? null;
    if (slot) {
      return {
        source: "webview-slot",
        box: {
          x: Math.max(0, Math.round((window.screenX ?? 0) + slot.box.x)),
          y: Math.max(0, Math.round((window.screenY ?? 0) + slot.box.y)),
          width: slot.box.width,
          height: slot.box.height,
        },
      };
    }
    return { source: null };
  });
  if (located.source === "canvas") {
    return { found: true, source: "canvas", width: located.width, height: located.height, ...classifyPreviewPixels(located.rgba, located.sampleW, located.sampleH, { stride: 4 }) };
  }
  if (located.source === "webview-slot" && typeof environment?.region === "function") {
    const { x, y, width, height } = located.box;
    const rgb = environment.region(x, y, width, height);
    return { found: true, source: "webview-slot", width, height, ...classifyPreviewPixels(rgb, width, height, { stride: 3 }) };
  }
  return { found: false, source: located.source, width: 0, height: 0, marker: "blank", blueRatio: 0, greenRatio: 0, whiteRatio: 0, darkRatio: 0 };
}
const SETTINGS_REGION = '[role="dialog"][aria-label="Settings"] [role="region"]';
const TITLES = {
  existing: "Synthetic existing thread",
  pending: "Synthetic pending approval",
  answer: "Synthetic approval to answer",
  stream: "Synthetic worktree stream",
  question: "Synthetic question",
};
const DRAFT = "Unsent draft that must survive";
const FEEDBACK = "Synthetic line feedback: rename farewell";
// Settings and pages whose numbers change from one moment to the next: storage sizes and usage.
// Their lines with numbers are recorded but not compared; see volatileView. Settings → Diagnostics,
// a live view of the machine, is compared by its structure; see diagnosticsView.
const VOLATILE = new Set(["maintenance", "usage"]);

// ---- Helpers ----

const backendThreads = (context, project = PROJECT) => {
  const text = context.environment.desktopShell(`/opt/t3-server/t3 thread list --project ${project} --json 2>/dev/null || echo '[]'`);
  try {
    return JSON.parse(text);
  } catch {
    return [];
  }
};
const backendThread = (context, title, project) => backendThreads(context, project).find((thread) => thread.title === title) ?? null;
const routeOf = (thread) => `#/${new URL(thread.link).pathname.split("/").slice(-2).join("/")}`;

async function pickModel(page, model) {
  await waitFor(async () => {
    const chip = await page.evaluate((models) => [...document.querySelectorAll("button[aria-label]")].find((button) => button.offsetParent && models.includes(button.getAttribute("aria-label")))?.getAttribute("aria-label") ?? null, REPLAY_MODELS);
    if (!chip) return false;
    if (chip === model) return true;
    await page.click(`button[aria-label="${chip}"]`);
    await sleep(600);
    await page.keyboard.type(model, { delay: 10 });
    await sleep(500);
    await page.keyboard.press("Enter");
    await sleep(400);
    await page.keyboard.press("Escape");
    await sleep(300);
    return (await page.locator(`button[aria-label="${model}"]`).count()) > 0;
  }, `The Replay scenario ${model} never appeared in the model picker`, 40_000, 1000);
}

async function setPermissions(page, mode) {
  if ((await page.locator(`[aria-label="Permissions: ${mode}"]`).count()) > 0) return;
  await page.locator('[aria-label^="Permissions: "]').first().click();
  await sleep(600);
  await page.locator(`[aria-label="${mode}"]`).first().click();
  await sleep(400);
  await page.keyboard.press("Escape");
  await waitFor(async () => (await page.locator(`[aria-label="Permissions: ${mode}"]`).count()) > 0, `Permissions are not ${mode}`, 5000);
}

async function send(page, text) {
  await page.locator("[contenteditable=true]").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text, { delay: 8 });
  await page.keyboard.press("Enter");
}

/** Starts a thread in the synthetic project with a Replay scenario and waits for the backend. */
async function startThread(context, { title, model, permissions, until }) {
  const page = context.page;
  await closeDialogs(page);
  await newThread(page);
  await pickModel(page, model);
  await setPermissions(page, permissions);
  await send(page, title);
  return waitFor(() => {
    const thread = backendThread(context, title);
    return thread && until(thread) ? thread : null;
  }, `The backend never reported ${title} as expected`, 90_000, 500);
}

/**
 * Opens a thread from the sidebar, as a user does: its row, or after expanding the shelf that holds
 * it. Returns its route.
 */
async function openThread(context, title) {
  const page = context.page;
  await closeDialogs(page);
  const sidebar = page.locator('[data-slot="sidebar-container"]');
  const row = sidebar.getByText(title, { exact: true }).first();
  if (!(await row.isVisible().catch(() => false))) {
    for (const shelf of ["Working", "Settled"]) {
      const toggle = sidebar.getByText(shelf, { exact: true }).first();
      if (await toggle.isVisible().catch(() => false)) {
        await toggle.click();
        await sleep(700);
        if (await row.isVisible().catch(() => false)) break;
      }
    }
  }
  await row.click({ timeout: 10_000 });
  const thread = backendThreads(context).find((candidate) => candidate.title === title);
  await waitFor(async () => (await page.evaluate(() => location.hash)) === routeOf(thread), `${title} did not open`, 10_000);
  await sleep(1200);
  return routeOf(thread);
}

/**
 * Reads a surface into the step's facts and identity records once it has settled: two reads 700 ms
 * apart that agree, apart from what differs between runs, within 8 seconds. How long that took is
 * recorded for each arm, so a surface that settles later in one frontend shows in the report.
 */
async function read(context, step, surfaceName, options = {}) {
  const started = Date.now();
  const key = (raw) => normalizeText(JSON.stringify(raw), { hosts: [context.hostname] });
  let raw = await surface(context.page, { notice: NOTICE, ...options });
  let settled = false;
  while (Date.now() - started < 8000) {
    await sleep(700);
    const next = await surface(context.page, { notice: NOTICE, ...options });
    settled = key(next) === key(raw);
    raw = next;
    if (settled) break;
  }
  step.timing.push({ surface: surfaceName, settledMs: Date.now() - started, settled });
  const { facts, identity } = split(raw, { surfaceName, occurrences: brandOccurrences });
  step.identity.push(identity);
  return facts;
}

const lines = (facts, region) => (facts.regions[region] ?? []).flatMap((item) => item.lines);

const check = (step, name, ok, observed) => {
  step.checks.push({ name, ok: Boolean(ok), observed: typeof observed === "string" ? observed : JSON.stringify(observed) });
  return Boolean(ok);
};

const statusOf = (context) =>
  Object.fromEntries(
    backendThreads(context)
      .filter((thread) => Object.values(TITLES).includes(thread.title))
      .map((thread) => [thread.title, { waitingForInput: thread.waitingForInput, runtimeMode: thread.runtimeMode, model: thread.model }]),
  );

const THEME_COLOR_TOKENS = ["--background", "--foreground", "--primary", "--sidebar"];

async function themeState(page) {
  return page.evaluate((tokens) => ({
    themeId: document.documentElement.dataset.themeId ?? null,
    storage: Object.fromEntries(
      Object.entries(localStorage)
        .filter(([key]) => /theme|appearance/iu.test(key))
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
    colors: Object.fromEntries(tokens.map((token) => [token, getComputedStyle(document.documentElement).getPropertyValue(token).trim()])),
  }), THEME_COLOR_TOKENS);
}

/** Reads the five Appearance preset contexts and checks whether any residual T3 Chat preset string remains. */
async function rosePresetObservation(page, expectedLabel) {
  return page.evaluate(
    ({ regionSelector, label }) => {
      const region = [...document.querySelectorAll(regionSelector)].find((element) => element.getClientRects().length > 0);
      if (!region) return { found: false, contexts: [], residualT3Chat: [], pressed: {} };
      const shown = (element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
      const lines = (region.innerText ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
      const buttons = [...region.querySelectorAll("button")].filter(shown);
      const ariaLabels = buttons.map((button) => button.getAttribute("aria-label") ?? "").filter(Boolean);
      const buttonByLabel = (target) => buttons.find((button) => button.getAttribute("aria-label") === target) ?? null;
      const expectedButtons = [`Use ${label} light mode`, `Use ${label} dark mode`, `Use ${label} theme`, `Duplicate ${label}`];
      const contexts = [
        lines.includes(label) ? label : null,
        ...expectedButtons.map((target) => (buttonByLabel(target) ? target : null)),
      ].filter(Boolean);
      const residualT3Chat = [
        ...lines.filter((line) => /\bT3 Chat\b/iu.test(line)),
        ...ariaLabels.filter((text) => /\bT3 Chat\b/iu.test(text)),
      ];
      return {
        found: contexts.length === 5,
        contexts,
        residualT3Chat,
        pressed: {
          light: buttonByLabel(`Use ${label} light mode`)?.getAttribute("aria-pressed") ?? null,
          dark: buttonByLabel(`Use ${label} dark mode`)?.getAttribute("aria-pressed") ?? null,
        },
      };
    },
    { regionSelector: SETTINGS_REGION, label: expectedLabel },
  );
}

// ---- Steps ----

export const STEPS = [
  {
    id: "bundled-setup",
    title: "Configure bundled Desktop: welcome, project, paired server, a shortcut, a finished thread and pending approvals",
    surfaces: ["welcome", "project", "environments", "keybindings", "thread list"],
    async run(context, step) {
      const { page, environment } = context;
      await waitFor(async () => (await page.evaluate(() => location.hash)) === "#/welcome", "Desktop did not open the welcome route");
      await read(context, step, "welcome", { regions: [] });
      step.facts.welcome = await page.evaluate(() => document.body.innerText.split("\n").map((line) => line.trim()).filter(Boolean));
      await page.getByText("Skip for now").click();
      await page.getByRole("button", { name: "Start without an agent" }).click();
      await page.getByRole("button", { name: "Add project" }).first().click();
      await page.getByText("Local folder", { exact: true }).click();
      const field = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
      await field.fill("~/project/");
      await sleep(800);
      await field.press("Enter");
      await waitFor(async () => /^#\/draft\//u.test(await page.evaluate(() => location.hash)), "The project did not open a draft");
      // Pair the second server, the existing remote connection.
      const pairingUrl = environment.desktopShell("grep -o 'Pairing URL: [^ ]*' /tmp/remote-server.log | tail -1 | cut -d' ' -f3");
      await go(page, "#/settings/connections");
      await waitFor(async () => /\d+ machines?/u.test(await page.evaluate(() => document.body.innerText)), "Settings → Connections did not render");
      await page.getByText("Add environment", { exact: true }).first().click();
      await page.getByPlaceholder("backend.example.com").fill(pairingUrl);
      await sleep(600);
      await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
      await waitFor(async () => (await page.evaluate(() => document.body.innerText)).includes("synthetic-remote"), "The second server was not paired", 30_000);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(800);
      // A shortcut configured in Settings → Keybindings: Ctrl+G toggles the terminal.
      await go(page, "#/settings/keybindings");
      const root = page.locator(`${SETTINGS_REGION}:visible`).first();
      await root.getByRole("button", { name: "Add keybinding" }).click({ timeout: 15_000 });
      await sleep(800);
      await page.getByRole("combobox", { name: "Command" }).first().click();
      await sleep(600);
      await page.keyboard.type("Terminal: Toggle", { delay: 20 });
      await sleep(600);
      await page.keyboard.press("Enter");
      await sleep(500);
      const binding = page.getByLabel("Keybinding for Terminal: Toggle").first();
      await binding.click();
      await sleep(300);
      await page.keyboard.press("Control+g");
      await sleep(500);
      step.facts.recordedShortcut = await binding.inputValue();
      await root.getByRole("button", { name: "Save", exact: true }).first().click();
      await sleep(1500);
      const saved = JSON.parse(environment.desktopShell("cat ~/.t3/userdata/keybindings.json"));
      step.facts.customShortcut = saved.filter((rule) => rule.key === "mod+g");
      check(step, "the shortcut is saved", step.facts.customShortcut.some((rule) => rule.command === "terminal.toggle"), step.facts.customShortcut);
      // Select the stock T3 Chat theme before switching frontends, so switch-frontend proves an
      // existing saved t3-chat selection survives into Kiroshi as Rose with identical colors.
      await go(page, "#/settings/appearance");
      const t3ChatTheme = page.getByRole("button", { name: "Use T3 Chat theme", exact: true }).first();
      await t3ChatTheme.waitFor({ state: "visible", timeout: 15_000 });
      await t3ChatTheme.click();
      await waitFor(async () => (await page.evaluate(() => document.documentElement.dataset.themeId)) === "t3-chat", "T3 Chat theme did not activate in bundled setup", 10_000);
      await sleep(500);
      context.state.themeBeforeSwitch = await themeState(page);
      step.facts.selectedTheme = context.state.themeBeforeSwitch;
      check(step, "existing t3-chat theme is selected in bundled Desktop", context.state.themeBeforeSwitch.themeId === "t3-chat", context.state.themeBeforeSwitch);
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(800);
      // An earlier, finished thread, and two approvals waiting for an answer.
      const existing = await startThread(context, { title: TITLES.existing, model: "Showcase", permissions: "Full access", until: (thread) => thread.status === "completed" || thread.status === "idle" });
      const pending = await startThread(context, { title: TITLES.pending, model: "Write approval", permissions: "Supervised", until: (thread) => thread.waitingForInput });
      const answer = await startThread(context, { title: TITLES.answer, model: "Write approval", permissions: "Supervised", until: (thread) => thread.waitingForInput });
      context.state.routes = { existing: routeOf(existing), pending: routeOf(pending), answer: routeOf(answer) };
      check(step, "the earlier thread finished", existing.status !== "running", existing.status);
      check(step, "both approvals wait for an answer", pending.waitingForInput && answer.waitingForInput, { pending: pending.waitingForInput, answer: answer.waitingForInput });
      await openThread(context, TITLES.existing);
      context.state.bridge = await context.bridge();
      step.facts.bridgeMethods = context.state.bridge.methods;
      step.facts.environments = await environmentsList(context);
      await openThread(context, TITLES.existing);
      step.facts.sidebar = lines(await read(context, step, "thread list", { regions: ["sidebar"] }), "sidebar");
      step.facts.backend = statusOf(context);
    },
  },
  {
    id: "switch-frontend",
    title: "Kiroshi: choose the signed service in View → Use Custom Frontend…; bundled: View → Reload",
    surfaces: ["frontend selection", "connections", "sign-in", "thread"],
    async run(context, step) {
      const { desktop } = context;
      const before = await desktop.state();
      const since = Date.now();
      if (context.arm === "kiroshi") {
        const picker = await desktop.choose(context.origin, { shot: `${context.arm}-switch` });
        check(step, "no trust prompt for a loopback service", picker.dialog === null, picker);
        const load = await desktop.waitUsable(since, { kind: "kiroshi", after: before.timeOrigin });
        check(step, "Kiroshi loaded from the service", load.usable, load);
        const retention = await desktop.waitRetention();
        check(step, "retention finished", retention.state === "complete", retention);
        const saved = desktop.savedSource();
        check(step, "Desktop saved the service as the frontend", saved?.server === context.origin, saved);
        context.loads.push({ step: step.id, ...load });
      } else {
        await desktop.viewMenu(VIEW.reload);
        const load = await desktop.waitUsable(since, { kind: "bundled", after: before.timeOrigin });
        check(step, "the bundled frontend loaded again", load.usable, load);
        context.loads.push({ step: step.id, ...load });
      }
      const after = await desktop.state();
      step.facts.route = after.hash;
      check(step, "the window kept its route", after.hash === before.hash, { before: before.hash, after: after.hash });
      const bridge = await context.bridge();
      step.facts.bridgeMethods = bridge.methods;
      check(step, "the desktop bridge and backend address are unchanged", JSON.stringify(bridge.methods) === JSON.stringify(context.state.bridge.methods) && bridge.localServer === context.state.bridge.localServer, { methods: bridge.methods.length, localServer: bridge.localServer === context.state.bridge.localServer });
      step.facts.environments = await environmentsList(context);
      check(step, "the paired server is still listed, with no second pairing", step.facts.environments.some((line) => line.includes("synthetic-remote")), step.facts.environments);
      const text = await context.page.evaluate(() => document.body.innerText);
      check(step, "no Kiroshi sign-in or pairing is asked for", !/Sign in to Kiroshi|Kiroshi sign-in|Pair with Kiroshi|Kiroshi account/iu.test(text), "searched the page for a Kiroshi sign-in or pairing prompt");
      // Verify the existing bundled t3-chat selection survived the switch into Kiroshi as Rose,
      // with matching light and dark palette colors, then return to the default theme for the rest
      // of the scenario.
      const themeAfter = await themeState(context.page);
      check(step, "existing t3-chat theme selection survived the switch", themeAfter.themeId === "t3-chat" && JSON.stringify(themeAfter.storage) === JSON.stringify(context.state.themeBeforeSwitch.storage), themeAfter);
      await closeDialogs(context.page);
      await go(context.page, "#/settings/appearance");
      const presetLabel = context.arm === "kiroshi" ? "Rose" : "T3 Chat";
      const defaultLabel = context.arm === "kiroshi" ? "Kiroshi" : "T3 Code";
      await context.page.getByRole("button", { name: `Use ${presetLabel} theme`, exact: true }).first().waitFor({ state: "visible", timeout: 15_000 });
      await sleep(500);
      const preset = await rosePresetObservation(context.page, presetLabel);
      check(step, context.arm === "kiroshi" ? "saved t3-chat selection shows as active Rose in all five contexts" : "saved t3-chat selection shows as active T3 Chat in all five contexts", preset.found && preset.pressed.light === "true" && preset.pressed.dark === "true" && (context.arm !== "kiroshi" || preset.residualT3Chat.length === 0), preset);
      await context.page.getByRole("button", { name: "Use light mode", exact: true }).first().click();
      await sleep(400);
      const lightColors = (await themeState(context.page)).colors;
      await context.page.getByRole("button", { name: "Use dark mode", exact: true }).first().click();
      await sleep(400);
      const darkColors = (await themeState(context.page)).colors;
      await context.page.getByRole("button", { name: "Follow the system appearance", exact: true }).first().click();
      await sleep(400);
      step.facts.preservedTheme = { themeId: themeAfter.themeId, storage: themeAfter.storage, pressed: preset.pressed, lightColors, darkColors, contexts: preset.contexts };
      step.facts._preservedThemeObserved = { label: presetLabel, contexts: preset.contexts, residualT3Chat: preset.residualT3Chat };
      await context.page.getByRole("button", { name: `Use ${defaultLabel} theme`, exact: true }).first().click();
      await waitFor(async () => (await context.page.evaluate(() => document.documentElement.dataset.themeId ?? null)) !== "t3-chat", "Default theme did not reactivate", 10_000);
      await sleep(400);
      await closeDialogs(context.page);
      await openThread(context, TITLES.existing);
      step.facts.sidebar = lines(await read(context, step, "thread list", { regions: ["sidebar"] }), "sidebar");
      step.facts.backend = statusOf(context);
    },
  },
  {
    id: "resume-thread",
    title: "Resume the earlier thread from the sidebar",
    surfaces: ["thread", "timeline", "composer"],
    async run(context, step) {
      await openThread(context, TITLES.existing);
      const facts = await read(context, step, "thread", { regions: ["main"], controlsIn: "main" });
      step.facts.route = facts.route;
      step.facts.thread = lines(facts, "main");
      step.facts.controls = facts.controls;
      step.facts.focus = facts.focus;
      check(step, "the history shows the request and the reply", step.facts.thread.some((line) => line.includes(TITLES.existing)) && step.facts.thread.some((line) => /Done/u.test(line)), step.facts.thread.slice(-6));
      // The thread details panel, where Kiroshi mounts its details widgets, with none registered.
      const page = context.page;
      await page.locator('button[aria-label="Toggle thread details panel"]').first().click();
      await sleep(1200);
      const details = await read(context, step, "thread details", { regions: ["main", "aside"] });
      step.facts.details = { regions: Object.keys(details.regions), lines: [...lines(details, "aside"), ...lines(details, "main")].filter((line) => !step.facts.thread.includes(line)), focus: details.focus };
      await page.locator('button[aria-label="Toggle thread details panel"]').first().click();
      await sleep(800);
    },
  },
  {
    id: "worktree-launch",
    title: "Launch a long streaming turn in a new worktree",
    surfaces: ["composer", "workspace picker", "streaming"],
    async run(context, step) {
      const page = context.page;
      const before = context.environment.desktopShell(`git -C ${PROJECT} worktree list --porcelain | grep -c '^worktree '`);
      await closeDialogs(page);
      await newThread(page);
      await page.locator('button[aria-label="Workspace"]').first().click();
      await sleep(600);
      step.facts.workspaceChoices = await page.evaluate(() => [...document.querySelectorAll('[role="listbox"] [role="option"], [role="menu"] [role^="menuitem"]')].filter((item) => item.getClientRects().length).map((item) => item.innerText.trim()));
      await page.getByRole("option", { name: "New worktree" }).first().click();
      await sleep(600);
      await pickModel(page, "Long stream");
      await setPermissions(page, "Full access");
      step.facts.composerBeforeSend = (await read(context, step, "composer", { regions: [], controlsIn: '[data-slot="composer-shell"]' })).controls;
      await send(page, TITLES.stream);
      const stream = await waitFor(() => {
        const thread = backendThread(context, TITLES.stream);
        return thread?.status === "running" && thread.itemCount > 2 ? thread : null;
      }, "The backend never reported the stream running", 60_000, 500);
      context.state.routes.stream = routeOf(stream);
      const worktrees = context.environment.desktopShell(`git -C ${PROJECT} worktree list`);
      step.facts.worktrees = worktrees.split("\n").map((line) => line.replace(/\s+[0-9a-f]{7,}\s+/u, " <commit> "));
      check(step, "a new worktree holds the thread", Number(context.environment.desktopShell(`git -C ${PROJECT} worktree list --porcelain | grep -c '^worktree '`)) === Number(before) + 1, worktrees);
      const facts = await read(context, step, "streaming thread", { regions: [], controlsIn: '[data-slot="composer-shell"]' });
      step.facts.composerWhileStreaming = facts.controls;
      step.facts.route = facts.route;
      check(step, "the window shows the turn running", facts.controls.some((control) => control.includes("Stop generation")), facts.controls);
    },
  },
  {
    id: "switch-while-streaming",
    title: "While the reply streams, switch to the earlier thread and back",
    surfaces: ["thread switching", "streaming", "timeline"],
    async run(context, step) {
      const items = backendThread(context, TITLES.stream).itemCount;
      await openThread(context, TITLES.existing);
      step.facts.other = lines(await read(context, step, "earlier thread while streaming", { regions: ["main"] }), "main");
      step.facts.otherRoute = await context.page.evaluate(() => location.hash);
      await sleep(3000);
      step.facts.backRoute = await openThread(context, TITLES.stream);
      const facts = await read(context, step, "streaming thread", { regions: [], controlsIn: '[data-slot="composer-shell"]' });
      step.facts.composer = facts.controls;
      const after = backendThread(context, TITLES.stream);
      check(step, "the turn kept streaming", after.status === "running" && after.itemCount > items, { status: after.status, items: `${items} -> ${after.itemCount}` });
      const shown = await context.page.evaluate(() => document.querySelector("main")?.innerText ?? "");
      check(step, "the stream's newest text is shown", /Step \d+: the next part of the change/u.test(shown), shown.slice(-200));
    },
  },
  {
    id: "answer-question",
    title: "Answer a question the agent asks",
    surfaces: ["question", "composer", "timeline"],
    async run(context, step) {
      const page = context.page;
      const asked = await startThread(context, { title: TITLES.question, model: "Question", permissions: "Full access", until: (thread) => thread.waitingForInput });
      context.state.routes.question = routeOf(asked);
      await waitFor(async () => (await page.evaluate(() => location.hash)) === routeOf(asked), "The question thread is not open", 10_000);
      await waitFor(async () => (await page.getByRole("button", { name: /UI flexibility/u }).count()) > 0, "The question did not show its choices", 20_000);
      const question = await read(context, step, "question", { regions: ["main"], controlsIn: "main" });
      step.facts.question = lines(question, "main").slice(-12);
      step.facts.questionControls = question.controls.filter((control) => !/Copy (message|prompt link)/u.test(control));
      await page.getByRole("button", { name: /UI flexibility/u }).first().click();
      const done = await waitFor(() => {
        const thread = backendThread(context, TITLES.question);
        return thread && !thread.waitingForInput && thread.status !== "running" ? thread : null;
      }, "The answer did not finish the turn", 30_000, 500);
      check(step, "the answer finished the turn", done.status === "completed", done.status);
      await sleep(1000);
      step.facts.answered = lines(await read(context, step, "answered question", { regions: ["main"] }), "main");
      check(step, "the history shows the answer", step.facts.answered.includes("UI flexibility"), step.facts.answered.slice(-8));
    },
  },
  {
    id: "answer-approval",
    title: "Approve a pending command and leave the other pending",
    surfaces: ["approval", "timeline", "thread list"],
    async run(context, step) {
      const page = context.page;
      await openThread(context, TITLES.answer);
      await waitFor(async () => (await page.getByRole("button", { name: "Approve", exact: true }).count()) > 0, "The approval is not shown", 15_000);
      const shown = await read(context, step, "approval", { regions: ["main"], controlsIn: "main" });
      step.facts.approval = lines(shown, "main").slice(-10);
      step.facts.approvalControls = shown.controls.filter((control) => !/Copy (message|prompt link)/u.test(control));
      await page.getByRole("button", { name: "Approve", exact: true }).first().click();
      const done = await waitFor(() => {
        const thread = backendThread(context, TITLES.answer);
        return thread && !thread.waitingForInput && thread.status !== "running" ? thread : null;
      }, "The approved command did not finish", 30_000, 500);
      // The Replay agent replays the approved command's result; it does not run it.
      check(step, "the approval let the turn finish", done.status === "completed", done.status);
      await sleep(1000);
      const answered = await read(context, step, "approved", { regions: ["main"], controlsIn: "main" });
      step.facts.afterApproval = lines(answered, "main").slice(-14);
      check(step, "the approval controls are gone", !answered.controls.some((control) => /^button: (Approve|Decline)$/u.test(control)), answered.controls.filter((control) => /Approve|Decline/u.test(control)));
      check(step, "the other approval still waits", backendThread(context, TITLES.pending)?.waitingForInput === true, "pending");
      step.facts.sidebar = lines(await read(context, step, "thread list", { regions: ["sidebar"] }), "sidebar");
    },
  },
  {
    id: "sidebar-search",
    title: "Search threads in the sidebar",
    surfaces: ["sidebar search", "thread rows"],
    async run(context, step) {
      const page = context.page;
      await closeDialogs(page);
      const search = page.locator('input[aria-label="Search threads"]').first();
      await search.click();
      step.facts.results = {};
      for (const query of ["Synthetic", "approval", "no such thread"]) {
        await search.fill(query);
        await sleep(1200);
        step.facts.results[query] = lines(await read(context, step, `sidebar search "${query}"`, { regions: ["sidebar", "popup", "dialog"] }), "sidebar").concat(lines(await read(context, step, `search results "${query}"`, { regions: ["popup", "dialog"] }), "popup"));
      }
      check(step, "searching narrowed the threads", step.facts.results.approval.length > 0, step.facts.results.approval.slice(0, 6));
      await search.fill("");
      await page.keyboard.press("Escape");
      await sleep(600);
    },
  },
  {
    id: "review-file",
    title: "Open a source file with Ctrl+P",
    surfaces: ["file picker", "file preview", "right panel"],
    async run(context, step) {
      const page = context.page;
      await openThread(context, TITLES.existing);
      await keys(page, "Control+p");
      await sleep(900);
      step.facts.picker = (await read(context, step, "file picker", { regions: ["dialog"] })).regions.dialog?.map((item) => item.lines) ?? null;
      await page.keyboard.type("greeting.ts", { delay: 30 });
      await sleep(1200);
      await page.keyboard.press("Enter");
      await waitFor(async () => (await page.locator('[aria-label="Close greeting.ts"]').count()) > 0, "The file did not open", 15_000);
      await sleep(1500);
      const facts = await read(context, step, "file preview", { regions: ["main"] });
      const text = await context.deepText();
      check(step, "the file shows its content", text.includes("farewell") && text.includes("goodbye"), "greeting.ts");
      step.facts.tabs = facts.controls.filter((control) => /greeting\.ts|Diff|Close /u.test(control));
      step.facts.focus = facts.focus;
      // The right panel's launcher, where Kiroshi adds plugin tabs, with none registered.
      await page.locator('button[aria-label="Add panel surface"]').first().click();
      await sleep(800);
      step.facts.launcher = (await read(context, step, "right panel launcher", { regions: ["popup", "dialog"] })).regions;
      await closeDialogs(page);
    },
  },
  {
    id: "diff-feedback",
    title: "Review the diff, comment on a line and send the feedback",
    surfaces: ["diff", "line comment", "composer chip", "timeline"],
    async run(context, step) {
      const page = context.page;
      await openThread(context, TITLES.existing);
      await keys(page, "Control+d");
      await sleep(1500);
      const expand = page.locator('button[aria-label="Expand src/greeting.ts"]');
      if (await expand.count()) await expand.first().click();
      await waitFor(async () => (await page.locator('diffs-container [data-column-number="2"]').count()) > 0, "The diff did not show its lines", 15_000);
      step.facts.diff = await page.evaluate(() => [...document.querySelectorAll("diffs-container")].map((host) => [...host.shadowRoot.querySelectorAll("[data-line]")].map((line) => `${line.getAttribute("data-line-type")}: ${line.textContent}`)));
      await page.locator('diffs-container [data-column-number="2"]').first().hover();
      await sleep(500);
      await page.locator("diffs-container button[data-utility-button]").first().click();
      const box = page.getByRole("textbox", { name: /^Comment on lines/u }).first();
      await box.waitFor({ timeout: 10_000 });
      step.facts.commentLabel = await box.getAttribute("aria-label");
      await box.fill(FEEDBACK);
      await page.getByRole("button", { name: "Comment", exact: true }).first().click();
      await sleep(1200);
      const chip = await page.evaluate(() => [...document.querySelectorAll('button[aria-label^="Review comment"]')].filter((button) => button.getClientRects().length).map((button) => button.getAttribute("aria-label")));
      step.facts.chip = chip;
      check(step, "the comment is attached to the composer", chip.length === 1, chip);
      const items = backendThread(context, TITLES.existing).itemCount;
      await send(page, "Please address the line comment");
      const sent = await waitFor(() => {
        const thread = backendThread(context, TITLES.existing);
        return thread && thread.itemCount > items && thread.status !== "running" ? thread : null;
      }, "The feedback turn did not finish", 90_000, 1000);
      check(step, "the feedback was sent and answered", sent.status === "completed", sent.status);
      await sleep(1000);
      const timeline = lines(await read(context, step, "feedback in the timeline", { regions: ["main"] }), "main");
      step.facts.sentMessage = timeline.filter((line) => /greeting\.ts|line comment|rename farewell/u.test(line));
      check(step, "the sent message carries the line reference", step.facts.sentMessage.some((line) => line.includes("greeting.ts L2")), step.facts.sentMessage);
    },
  },
  {
    id: "terminal-test",
    title: "Open the terminal with the configured Ctrl+G and run a test",
    surfaces: ["configured shortcut", "terminal", "focus"],
    async run(context, step) {
      const page = context.page;
      await openThread(context, TITLES.existing);
      await closeDialogs(page);
      const open = await page.locator("textarea.t3-ghostty-input").count();
      await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
      await page.keyboard.press("Control+g");
      await sleep(1500);
      const facts = await read(context, step, "terminal", { regions: [] });
      step.facts.focusAfterShortcut = facts.focus;
      check(step, "Ctrl+G opened the terminal", open === 0 && (await page.locator("textarea.t3-ghostty-input").count()) > 0, { before: open });
      const ran = await runInTerminal(page, desktopFiles(context.environment), `cd ${PROJECT} && /opt/node/bin/node --test --test-reporter=tap test/ > /tmp/compare-test.log 2>&1; echo "exit=$?" > /tmp/compare-test-exit.txt`, "/tmp/compare-test-exit.txt", "exit=0");
      check(step, "the test ran in the terminal and passed", ran.ok, ran.observed);
      const log = context.environment.desktopShell("cat /tmp/compare-test.log");
      step.facts.testSummary = log.split("\n").filter((line) => /^# (tests|pass|fail) /u.test(line));
      check(step, "the test summary reports passing tests and no failures", step.facts.testSummary.includes("# tests 1") && step.facts.testSummary.includes("# pass 1") && step.facts.testSummary.includes("# fail 0"), step.facts.testSummary);
      await page.keyboard.press("Control+g");
      await sleep(1000);
      step.facts.terminalAfterSecondPress = await page.locator("textarea.t3-ghostty-input:visible").count();
    },
  },
  {
    id: "browser-preview",
    title: "Load a page in the browser preview",
    surfaces: ["browser preview", "right panel"],
    async run(context, step) {
      const page = context.page;
      await openThread(context, TITLES.existing);
      await keys(page, "Control+Shift+j");
      const field = page.getByPlaceholder("Search or enter URL").first();
      await field.waitFor({ state: "visible", timeout: 15_000 });
      for (let attempt = 0; attempt < 60 && !(await field.isEnabled()); attempt += 1) await sleep(500);
      const writePreviewHtml = (html) => context.environment.desktopShell(`cat <<'KIROSHI_PREVIEW_EOF' > /home/t3/preview/index.html\n${html}KIROSHI_PREVIEW_EOF`);
      const navigateAndSample = async (url, html, expectedMarker) => {
        writePreviewHtml(html);
        const before = Number(context.environment.desktopShell("wc -l < /home/t3/preview/requests.log 2>/dev/null || echo 0"));
        await field.fill(url);
        await field.press("Enter");
        const loaded = await waitFor(() => Number(context.environment.desktopShell("wc -l < /home/t3/preview/requests.log 2>/dev/null || echo 0")) > before, `The preview did not request ${url}`, 30_000, 500).then(() => true, () => false);
        let sample = await samplePreviewSurface(context);
        if (loaded && sample.marker !== expectedMarker) {
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline && sample.marker !== expectedMarker) {
            await sleep(500);
            sample = await samplePreviewSurface(context);
          }
        }
        return { loaded, sample };
      };
      const first = await navigateAndSample(PREVIEW_URL, PREVIEW_HTML_FRAME1, "frame1");
      check(step, "the server browser loaded fixture frame 1", first.loaded, PREVIEW_URL);
      check(step, "the active preview painted fixture frame 1", first.sample.found && first.sample.marker === "frame1", first.sample);
      const second = await navigateAndSample(PREVIEW_URL_FRAME2, PREVIEW_HTML_FRAME2, "frame2");
      check(step, "the server browser loaded fixture frame 2", second.loaded, PREVIEW_URL_FRAME2);
      check(step, "the active preview updated to fixture frame 2 (not stale)", second.sample.found && second.sample.marker === "frame2", second.sample);
      await sleep(1000);
      step.facts.address = await field.inputValue();
      step.facts.previewMarkers = [first.sample.marker, second.sample.marker];
      step.facts._previewFrames = { frame1: first.sample, frame2: second.sample };
      const facts = await read(context, step, "browser preview", { regions: [] });
      step.facts.tabs = facts.controls.filter((control) => /Synthetic preview|127\.0\.0\.1|Browser|Close /u.test(control));
    },
  },
  {
    id: "git-and-remote",
    title: "In the paired server's project: create and switch to a branch, and run a command in its terminal",
    surfaces: ["remote environment", "branch picker", "terminal"],
    async run(context, step) {
      const page = context.page;
      await closeDialogs(page);
      await newThread(page, "remote-sandbox");
      const facts = await read(context, step, "remote draft", { regions: [], controlsIn: '[data-slot="composer-shell"]' });
      step.facts.composer = facts.controls;
      const branch = "synthetic-comparison";
      await page.locator('button[aria-label^="Branch: "]:visible').last().click({ timeout: 10_000 });
      const search = page.getByPlaceholder("Search refs...").first();
      await search.waitFor({ timeout: 10_000 });
      await search.fill(branch);
      await sleep(800);
      await page.getByText(`Create new ref "${branch}"`).first().click({ timeout: 10_000 });
      const current = await waitFor(() => (context.environment.desktopShell(`git -C ${REMOTE_PROJECT} branch --show-current`) === branch ? branch : null), "The branch was not created and checked out", 20_000).catch(() => context.environment.desktopShell(`git -C ${REMOTE_PROJECT} branch --show-current`));
      check(step, "the paired project is on the new branch", current === branch, current);
      await sleep(1500);
      step.facts.branchButtons = await page.evaluate((label) => [...document.querySelectorAll(`button[aria-label="${label}"]`)].filter((button) => button.getClientRects().length).map((button) => ({ within: button.closest("[data-slot]")?.getAttribute("data-slot") ?? button.closest("main, aside, [role=dialog]")?.tagName ?? "page", box: (({ x, y, width, height }) => [x, y, width, height].map(Math.round))(button.getBoundingClientRect()) })), `Branch: ${branch}`);
      if ((await page.locator("textarea.t3-ghostty-input").count()) === 0) await page.keyboard.press("Control+j");
      const ran = await runInTerminal(page, desktopFiles(context.environment), "pwd > /tmp/compare-remote-pwd.txt", "/tmp/compare-remote-pwd.txt", REMOTE_PROJECT);
      check(step, "the terminal runs in the paired server's project", ran.ok, ran.observed);
      await page.keyboard.press("Control+j");
      await sleep(600);
    },
  },
  {
    id: "reload-and-return",
    title: "Leave a draft, reload with View → Reload on the streaming thread and return",
    surfaces: ["native reload", "draft", "streaming", "pending approval", "thread list"],
    async run(context, step) {
      const { page, desktop } = context;
      await openThread(context, TITLES.existing);
      await page.locator("[contenteditable=true]").first().click();
      await page.keyboard.type(DRAFT, { delay: 8 });
      await sleep(1500);
      await openThread(context, TITLES.stream);
      const items = backendThread(context, TITLES.stream).itemCount;
      const before = await desktop.state();
      const since = Date.now();
      await desktop.viewMenu(VIEW.reload);
      const load = await desktop.waitUsable(since, { kind: context.arm === "kiroshi" ? "kiroshi" : "bundled", after: before.timeOrigin });
      context.loads.push({ step: step.id, ...load });
      check(step, "the window reloaded and is usable", load.usable, load);
      const after = await desktop.state();
      step.facts.route = after.hash;
      check(step, "the reload kept the route", after.hash === before.hash, { before: before.hash, after: after.hash });
      const first = lines(await read(context, step, "thread list after reload", { regions: ["sidebar"] }), "sidebar");
      step.facts.sidebar = await settledSidebar(context, step, first);
      const stream = backendThread(context, TITLES.stream);
      check(step, "the turn kept running", stream.status === "running" && stream.itemCount >= items, { status: stream.status, items: `${items} -> ${stream.itemCount}` });
      check(step, "the pending approval still waits", backendThread(context, TITLES.pending)?.waitingForInput === true, "pending");
      await openThread(context, TITLES.existing);
      const composer = await page.evaluate(() => document.querySelector("[contenteditable=true]")?.innerText.trim() ?? null);
      step.facts.draft = composer;
      check(step, "the draft survived", composer === DRAFT, composer);
      step.facts.backend = statusOf(context);
    },
  },
  {
    id: "shortcuts",
    title: "Default shortcuts: what each opens and where focus lands",
    surfaces: ["shortcuts", "focus", "command palette", "sidebar", "right panel"],
    async run(context, step) {
      const page = context.page;
      step.facts.shortcuts = {};
      const trials = [
        ["Control+k", "command palette"],
        ["Control+Shift+f", "project search"],
        ["Control+b", "sidebar"],
        ["Control+Alt+b", "right panel"],
        ["Control+j", "terminal"],
        ["Control+Shift+n", "new thread"],
        ["Control+[", "back"],
        ["Control+]", "forward"],
      ];
      for (const [combo, label] of trials) {
        await openThread(context, TITLES.question);
        await keys(page, combo);
        await sleep(1200);
        const facts = await read(context, step, `after ${combo}`, { regions: ["sidebar", "dialog", "popup"] });
        step.facts.shortcuts[`${combo} (${label})`] = {
          route: facts.route,
          focus: facts.focus,
          regions: Object.fromEntries(Object.entries(facts.regions).map(([name, items]) => [name, items.map((item) => (name === "sidebar" ? item.box : item.lines.slice(0, 12)))])),
          terminalOpen: (await page.locator("textarea.t3-ghostty-input:visible").count()) > 0,
        };
        // Put things back as a user would: close what opened, undo a toggle.
        await closeDialogs(page);
        if (combo === "Control+b" || combo === "Control+Alt+b" || combo === "Control+j") await keys(page, combo);
        await sleep(600);
      }
      check(step, "the command palette opened", Object.values(step.facts.shortcuts)[0].regions.dialog !== undefined, Object.keys(step.facts.shortcuts)[0]);
    },
  },
  {
    id: "settings-and-pages",
    title: "Every settings page, every top-level page and the command palette: content, controls and conditional features",
    surfaces: ["settings", "pages", "command palette", "conditional features"],
    async run(context, step) {
      const page = context.page;
      step.facts.settings = {};
      const missing = [];
      for (const [name, spec] of Object.entries(SETTINGS_VIEWS)) {
        await closeDialogs(page);
        await go(page, `#/settings/${name}`);
        const target = spec.redirect ?? name;
        const title = SETTINGS_VIEWS[target].title;
        await waitFor(async () => (await page.locator(`${SETTINGS_REGION}:visible`).count()) > 0 && (await page.locator(`${SETTINGS_REGION}:visible`).first().innerText()).includes(SETTINGS_VIEWS[target].text), `Settings ${name} did not show "${title}"`, 15_000).catch(() => {});
        await sleep(600);
        const facts = await read(context, step, `settings ${name}`, { regions: ["dialog"], controlsIn: SETTINGS_REGION });
        const entry = { route: facts.route, lines: lines(facts, "dialog"), controls: facts.controls };
        if (!entry.lines.join("\n").includes(SETTINGS_VIEWS[target].text)) missing.push(name);
        if (target === "diagnostics") {
          step.facts.settings[name] = diagnosticsView(entry, context.hostname);
          continue;
        }
        step.facts.settings[name] = VOLATILE.has(target) ? volatileView(entry, context.hostname) : entry;
      }
      await closeDialogs(page);
      step.facts.pages = {};
      for (const [name, spec] of Object.entries(PAGE_VIEWS)) {
        await closeDialogs(page);
        await go(page, `#/${name}`);
        await waitFor(async () => (await page.evaluate((text) => document.body.innerText.includes(text), spec.text)), `${name} did not show "${spec.text}"`, 15_000).catch(() => {});
        await sleep(600);
        const facts = await read(context, step, `page ${name}`, { regions: ["main", "dialog"], controlsIn: spec.root });
        const entry = { route: facts.route, lines: [...lines(facts, "main"), ...lines(facts, "dialog")], controls: facts.controls };
        step.facts.pages[name] = VOLATILE.has(name) ? volatileView(entry, context.hostname) : entry;
      }
      await closeDialogs(page);
      await go(page, context.state.routes.question);
      await sleep(1500);
      await closeDialogs(page);
      await keys(page, "Control+k");
      await sleep(1200);
      step.facts.commandPalette = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] [role="option"]')].filter((item) => item.getClientRects().length).map((item) => item.innerText.trim().replace(/\s*\n\s*/gu, " / ")));
      await closeDialogs(page);
      check(step, "every settings page showed its own content", missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : `${Object.keys(step.facts.settings).length} pages`);
      check(step, "the command palette listed actions", step.facts.commandPalette.length > 5, step.facts.commandPalette.length);
    },
  },
  {
    id: "identity-surfaces",
    title: "Where the app names itself: the window title, the sidebar, About, Appearance, the welcome route and a missing route",
    surfaces: ["window title", "sidebar brand", "about", "appearance", "welcome", "not found"],
    async run(context, step) {
      const page = context.page;
      for (const [route, name] of [["#/settings/about", "about"], ["#/settings/appearance", "appearance"], ["#/welcome", "welcome route"], ["#/no-such-page", "missing route"]]) {
        await closeDialogs(page);
        await go(page, route);
        await sleep(2000);
        const facts = await read(context, step, name, { regions: ["main", "dialog"] });
        step.facts[name] = { route: facts.route, title: facts.title, lines: [...lines(facts, "dialog"), ...lines(facts, "main")] };
        if (name === "appearance") {
          const expectedLabel = context.arm === "kiroshi" ? "Rose" : "T3 Chat";
          const preset = await rosePresetObservation(page, expectedLabel);
          step.facts.roseContexts = preset.contexts;
          step.facts._roseObserved = { label: expectedLabel, contexts: preset.contexts, residualT3Chat: preset.residualT3Chat };
          check(step, context.arm === "kiroshi" ? "Appearance uses Rose in all five preset contexts with no T3 Chat preset text" : "Appearance shows T3 Chat in all five preset contexts", preset.found && (context.arm !== "kiroshi" || preset.residualT3Chat.length === 0), preset);
        }
      }
      await closeDialogs(page);
      await openThread(context, TITLES.existing);
      // The build's notice file, as the window fetches it from its own origin.
      step.notice = await page.evaluate(async () => {
        const response = await fetch("/NOTICE.txt", { cache: "no-store" }).catch(() => null);
        return response ? { status: response.status, firstLine: (await response.text()).split("\n")[0] } : null;
      });
      if (context.arm === "kiroshi") check(step, "the build serves NOTICE.txt with the unofficial-build statement", step.notice?.status === 200, step.notice);
    },
  },
  {
    id: "native-restore",
    title: "Kiroshi: View → Restore Bundled Frontend; bundled: View → Reload; then the resulting state",
    surfaces: ["native restore", "thread list", "draft", "pending approval", "streaming", "configured shortcut", "connections"],
    async run(context, step) {
      const { page, desktop, environment } = context;
      await openThread(context, TITLES.existing);
      const before = await desktop.state();
      const since = Date.now();
      await desktop.viewMenu(context.arm === "kiroshi" ? VIEW.restoreBundled : VIEW.reload);
      const load = await desktop.waitUsable(since, { kind: "bundled", after: before.timeOrigin });
      context.loads.push({ step: step.id, ...load });
      check(step, "the bundled frontend is loaded", load.usable, load);
      check(step, "Desktop keeps no custom frontend", desktop.savedSource() === null, desktop.savedSource());
      const after = await desktop.state();
      step.facts.route = after.hash;
      check(step, "the window kept its route", after.hash === before.hash, { before: before.hash, after: after.hash });
      step.facts.draft = after.composer;
      check(step, "the draft survived", after.composer === DRAFT, after.composer);
      step.facts.sidebar = lines(await read(context, step, "thread list after restore", { regions: ["sidebar"] }), "sidebar");
      step.facts.backend = statusOf(context);
      const stream = backendThread(context, TITLES.stream);
      check(step, "the turn kept running or finished on its own", ["running", "completed"].includes(stream.status), stream.status);
      check(step, "the pending approval still waits", backendThread(context, TITLES.pending)?.waitingForInput === true, "pending");
      step.facts.environments = await environmentsList(context);
      step.facts.remoteBranch = environment.desktopShell(`git -C ${REMOTE_PROJECT} branch --show-current`);
      await openThread(context, TITLES.existing);
      await closeDialogs(page);
      await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
      const open = await page.locator("textarea.t3-ghostty-input:visible").count();
      await page.keyboard.press("Control+g");
      await sleep(1500);
      step.facts.shortcutAfterRestore = { before: open, after: await page.locator("textarea.t3-ghostty-input:visible").count() };
      check(step, "the configured shortcut still opens the terminal", open === 0 && step.facts.shortcutAfterRestore.after > 0, step.facts.shortcutAfterRestore);
      await page.keyboard.press("Control+g");
      await sleep(600);
    },
  },
];

/**
 * The sidebar's thread list once it stops changing, up to 20 seconds, as a user sees it settle
 * after a load. Records how long that took and what it showed first, which is not compared.
 */
async function settledSidebar(context, step, first) {
  const started = Date.now();
  let last = first;
  let stableSince = Date.now();
  while (Date.now() - started < 20_000) {
    await sleep(1000);
    const now = await context.page.evaluate(() => [...document.querySelectorAll('[data-slot="sidebar-container"]')].filter((element) => element.getClientRects().length).flatMap((element) => element.innerText.split("\n").map((line) => line.trim()).filter(Boolean)));
    if (JSON.stringify(now) !== JSON.stringify(last)) {
      last = now;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= 4000) break;
  }
  step.facts.sidebarFirst = first;
  step.facts._sidebarSettledMs = stableSince - started;
  return lines(await read(context, step, "thread list once settled", { regions: ["sidebar"] }), "sidebar");
}

/** The lines of Settings → Environments, then the route it left. */
async function environmentsList(context) {
  const page = context.page;
  await closeDialogs(page);
  await go(page, "#/settings/connections");
  await waitFor(async () => /\d+ machines?/u.test(await page.evaluate(() => document.body.innerText)), "Settings → Environments did not render", 15_000);
  await sleep(1500);
  const text = await page.locator(`${SETTINGS_REGION}:visible`).first().innerText();
  await closeDialogs(page);
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

