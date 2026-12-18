// The views and features the service-outage part uses while the service is unreachable. Every
// step does what a user does and then asserts the view's own content and a working control; a
// step that cannot show that fails. A kept document or a screenshot alone is never a pass.
//
// VIEW_STEPS open previously unused stock views in a window that holds the part's work.
// AT_USE_STEPS each use, for the first time in the document, a feature the build report lists as
// fetching assets at use, and say which assets may fail in it and what the user then sees.
import { openNewTerminal, runInTerminal } from "../outage-check/terminal.mjs";
import { closeDialogs, desktopFiles, newThread, terminalTakesInput } from "./work.mjs";
import { distinctColours, sleep } from "./lib.mjs";

export const result = (ok, observed) => ({ ok: Boolean(ok), observed });

/** Text of the page including shadow roots, where the diff and code views render. */
export const deepText = (page) =>
  page.evaluate(() => {
    const walk = (node) => [...node.childNodes].map((child) => (child.nodeType === 3 ? child.textContent : `${child.shadowRoot ? walk(child.shadowRoot) : ""}${walk(child)}`)).join(" ");
    return walk(document.body);
  });

const visible = (page, selector) => page.evaluate((target) => [...document.querySelectorAll(target)].some((element) => element.getClientRects().length > 0), selector);
const errorText = async (page) => (/(Unable to load[^\n]{0,80}|Setting up fake worker failed[^\n]{0,80}|[^\n]{0,40}unavailable[^\n]{0,60}|could not[^\n]{0,60}|failed to[^\n]{0,60}|Something went wrong\.)/iu.exec(await deepText(page)) ?? [null])[0];

/** Presses a shortcut with nothing focused, after closing any open dialog. */
export async function keys(page, combo) {
  await closeDialogs(page);
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await page.keyboard.press(combo);
}

export const go = (page, hash) =>
  page.evaluate((target) => {
    location.hash = target;
  }, hash);

async function openFile(page, query) {
  await keys(page, "Control+p");
  await sleep(800);
  await page.keyboard.type(query, { delay: 30 });
  await sleep(1200);
  await page.keyboard.press("Enter");
}

async function poll(check, attempts = 12, interval = 500) {
  let last = result(false, "not checked");
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await check();
    if (last.ok) return last;
    await sleep(interval);
  }
  return last;
}

const filePanel = (name, test) => async ({ page }) =>
  poll(async () => {
    const open = await visible(page, `[aria-label="Close ${name}"]`);
    const text = await deepText(page);
    const ok = open && (await test(page, text));
    return result(ok, ok ? `${name} opened with its content` : (await errorText(page)) ?? (open ? "content missing" : "tab missing"));
  });

/**
 * Counts the colours an element shows on screen, from the display. The window sits at the
 * screen's origin, so its page coordinates are screen coordinates.
 */
async function renderedColours(context, locator) {
  const box = await locator.boundingBox();
  if (!box || box.width < 4 || box.height < 4) return 0;
  return distinctColours(context.environment.region(Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)));
}

// ---- Views ----
//
// Each view the walks open has its own check: the view's title, text only that view shows, and one
// of its controls used with a result the window shows. Controls are chosen so that using them
// changes no setting, or changes one and puts it back. A route that renders the surrounding app,
// an empty panel or an error fails.

const SETTINGS_ROOT = '[role="dialog"][aria-label="Settings"] [role="region"]';
const visibleCount = (locator) => locator.evaluateAll((elements) => elements.filter((element) => element.getClientRects().length > 0).length);
const POPUP = '[role="listbox"], [role="menu"]';
const popupItems = (page) => page.locator(POPUP).evaluateAll((popups) => popups.filter((popup) => popup.getClientRects().length > 0).flatMap((popup) => [...popup.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]')].map((item) => item.innerText.trim())));

/** Controls, each returning what the window showed after using it. */
export const control = {
  /** A list of choices opens and closes again without a choice. */
  list: (label) => async (page, root) => {
    const trigger = root.locator(`[aria-label="${label}"]`).first();
    const value = (await trigger.innerText({ timeout: 5000 })).trim();
    await trigger.click({ timeout: 5000 });
    const items = await poll(async () => {
      const shown = await popupItems(page);
      return result(shown.length > 0, shown);
    }, 8, 250);
    await page.keyboard.press("Escape");
    await sleep(300);
    const after = (await trigger.innerText({ timeout: 5000 })).trim();
    const closed = (await page.locator(POPUP).evaluateAll((popups) => popups.filter((popup) => popup.getClientRects().length > 0).length)) === 0;
    return result(items.ok && closed && after === value, `"${label}" listed ${JSON.stringify(items.observed)} and closed on ${after}`);
  },
  /** A menu opens with an expected item and closes again. */
  menu: (name, item) => async (page, root) => {
    await root.getByRole("button", { name }).first().click({ timeout: 5000 });
    const items = await poll(async () => {
      const shown = await popupItems(page);
      return result(shown.some((text) => text.includes(item)), shown);
    }, 8, 250);
    await page.keyboard.press("Escape");
    await sleep(300);
    return result(items.ok, `the ${name} menu listed ${JSON.stringify(items.observed)}`);
  },
  /** A switch changes and is put back. */
  toggle: (label) => async (page, root) => {
    const toggle = root.locator(`[role=switch][aria-label="${label}"]`).first();
    const before = await toggle.getAttribute("aria-checked", { timeout: 5000 });
    await toggle.click({ timeout: 5000 });
    await sleep(600);
    const flipped = await toggle.getAttribute("aria-checked", { timeout: 5000 });
    await toggle.click({ timeout: 5000 });
    await sleep(600);
    const restored = await toggle.getAttribute("aria-checked", { timeout: 5000 });
    return result(flipped !== before && restored === before, `"${label}" ${before} → ${flipped} → ${restored}`);
  },
  /** A disclosure opens and closes. */
  expand: (name) => async (page, root) => {
    const button = root.getByRole("button", { name }).first();
    const before = await button.getAttribute("aria-expanded", { timeout: 5000 });
    await button.click({ timeout: 5000 });
    await sleep(500);
    const opened = await button.getAttribute("aria-expanded", { timeout: 5000 });
    await button.click({ timeout: 5000 });
    await sleep(500);
    const closed = await button.getAttribute("aria-expanded", { timeout: 5000 });
    return result(before === "false" && opened === "true" && closed === "false", `"${name}" expanded ${before} → ${opened} → ${closed}`);
  },
  /** A button relabels itself, as a tree row's Collapse and Expand do, and is put back. */
  relabel: (from, to) => async (page, root) => {
    await root.getByRole("button", { name: from, exact: true }).first().click({ timeout: 5000 });
    const changed = await poll(async () => result((await visibleCount(root.getByRole("button", { name: to, exact: true }))) > 0, null), 8, 250);
    if (changed.ok) await root.getByRole("button", { name: to, exact: true }).first().click({ timeout: 5000 });
    await sleep(400);
    const back = (await visibleCount(root.getByRole("button", { name: from, exact: true }))) > 0;
    return result(changed.ok && back, `"${from}" became "${changed.ok ? to : "unchanged"}"${back ? " and back" : ""}`);
  },
  /** A button opens a dialog with this name, which closes again. */
  dialog: (name, title) => async (page, root) => {
    await root.getByRole("button", { name, exact: true }).first().click({ timeout: 5000 });
    const opened = await poll(async () => {
      const titles = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter((dialog) => dialog.getClientRects().length > 0 && dialog.getAttribute("aria-label", { timeout: 5000 }) !== "Settings").map((dialog) => dialog.getAttribute("aria-label", { timeout: 5000 }) ?? dialog.querySelector("h1, h2, [role=heading]")?.innerText.trim() ?? ""));
      return result(titles.some((text) => text.includes(title)), titles);
    }, 10, 300);
    await page.keyboard.press("Escape");
    await sleep(400);
    return result(opened.ok, `"${name}" opened ${JSON.stringify(opened.observed)}`);
  },
  /** A button reveals text the view did not show before. */
  reveal: (name, pattern) => async (page, root) => {
    const before = await root.innerText();
    await root.getByRole("button", { name }).first().click({ timeout: 5000 });
    const shown = await poll(async () => {
      const text = await root.innerText();
      const found = pattern.exec(text)?.[0];
      return result(Boolean(found) && !pattern.test(before), found ?? null);
    }, 10, 300);
    return result(shown.ok, shown.ok ? `"${name}" showed "${shown.observed}"` : `"${name}" showed no ${pattern}`);
  },
  /** One of a pair of view buttons is pressed and shows its content, then the other again. */
  segment: (name, back, pattern) => async (page, root) => {
    const button = root.getByRole("button", { name, exact: true }).first();
    await button.click({ timeout: 5000 });
    const shown = await poll(async () => {
      const pressed = (await button.getAttribute("aria-pressed", { timeout: 5000 })) === "true";
      const found = pattern.exec(await root.innerText())?.[0];
      return result(pressed && Boolean(found), found ?? null);
    }, 10, 300);
    const other = root.getByRole("button", { name: back, exact: true }).first();
    await other.click({ timeout: 5000 });
    await sleep(400);
    const restored = (await other.getAttribute("aria-pressed", { timeout: 5000 })) === "true";
    return result(shown.ok && restored, `"${name}" pressed and showed ${shown.observed ? `"${shown.observed}"` : `no ${pattern}`}, then "${back}" again ${restored}`);
  },
  /** A search field narrows the view's list. */
  filter: (label, query, count) => async (page, root) => {
    const field = root.locator(`input[aria-label="${label}"], input[placeholder="${label}"]`).first();
    const matches = async () => ((await root.innerText()).match(count) ?? []).length;
    const before = await matches();
    await field.fill(query);
    await sleep(800);
    const narrowed = await matches();
    await field.fill("");
    await sleep(500);
    const restored = await matches();
    return result(narrowed > 0 && narrowed < before && restored === before, `"${query}" in ${label}: ${before} → ${narrowed} → ${restored} rows matching ${count}`);
  },
  /** One of a group of pressed buttons is chosen, then the first choice again. */
  pressed: (names) => async (page, root) => {
    const states = async () => Promise.all(names.map(async (name) => (await root.getByRole("button", { name, exact: true }).first().getAttribute("aria-pressed", { timeout: 5000 })) === "true"));
    const before = await states();
    const original = names[before.indexOf(true)];
    const other = names.find((name, index) => !before[index]);
    await root.getByRole("button", { name: other, exact: true }).first().click({ timeout: 5000 });
    await sleep(800);
    const chosen = await states();
    if (original) await root.getByRole("button", { name: original, exact: true }).first().click({ timeout: 5000 });
    await sleep(500);
    const restored = await states();
    return result(chosen[names.indexOf(other)] && JSON.stringify(restored) === JSON.stringify(before), `${other} pressed ${chosen[names.indexOf(other)]}, back to ${original ?? "none"} ${JSON.stringify(restored) === JSON.stringify(before)}`);
  },
  /** A switch the view disables, with the reason it gives, stays off when clicked. */
  disabled: (label) => async (page, root) => {
    const toggle = root.locator(`[role=switch][aria-label="${label}"]`).first();
    const disabled = (await toggle.getAttribute("aria-disabled", { timeout: 5000 })) === "true" || (await toggle.isDisabled());
    await toggle.click({ force: true, timeout: 5000 }).catch(() => {});
    await sleep(500);
    const checked = await toggle.getAttribute("aria-checked", { timeout: 5000 });
    return result(disabled && checked === "false", `"${label}" disabled ${disabled}, still ${checked} after a click`);
  },
};

const settings = (title, text, use) => ({ root: SETTINGS_ROOT, title, text, use });
// What each settings route of the stock release shows. A route the stock router redirects has the
// page it redirects to.
export const SETTINGS_VIEWS = {
  general: settings("General", "Thread notifications", control.toggle("Confirm thread archiving")),
  appearance: settings("Appearance", "Color scheme", control.list("Chat width")),
  chat: settings("Chat", "Rich text composer", control.toggle("Screen reader window title")),
  threads: settings("Threads", "Add project starts in", control.list("Default workspace")),
  connections: settings("Environments", "Local environment", control.segment("List", "Map", /synthetic-remote|No saved remote environments/u)),
  projects: settings("Projects", "Choose a project", control.reveal(/\/home\/t3\/project/u, /Project icon/u)),
  providers: settings("Providers", "Replay (dev)", control.list("Compact idle threads")),
  keybindings: settings("Keybindings", "Command Palette: Toggle", control.filter("Search keybindings", "Command Palette", /Toggle/gu)),
  archived: settings("Archive", "No archived threads", control.menu(/^Project scope/u, "All projects")),
  about: settings("About", "Version", control.list("Update track")),
  access: settings("Sharing & access", "Network access", control.expand(/^Authorized clients/u)),
  beta: { redirect: "labs" },
  browser: settings("Browser", "Agent browser access", control.list("Search engine")),
  devices: settings("Devices", "Use devices", control.menu(/^Project scope/u, "All projects")),
  diagnostics: settings("Diagnostics", "Resource monitor", control.relabel("Collapse t3", "Expand t3")),
  diffs: settings("Diffs & pull requests", "Diff layout", control.list("Diff colors")),
  integrations: { redirect: "browser" },
  labs: settings("Labs", "Boring sidebar", control.list("Agent feedback")),
  maintenance: settings("Maintenance", "Provider update checks", control.list("Background activity profile")),
  // With one environment the empty list says "No scheduled tasks yet", with several "No scheduled
  // tasks"; the examples show in both.
  "scheduled-tasks": settings("Scheduled tasks", "Start from an example", control.dialog("New task", "New task")),
  secrets: { redirect: "general" },
  // Under X11 the stock view disables capture and says why; the Wayland trial covers capture.
  "snap-shot": settings("SnapShots", "SnapShots require a Wayland session", control.disabled("Enable snapshots")),
  "source-control": settings("Source control & issues", "Automatically pull", control.expand("Toggle GitHub details")),
  storage: { redirect: "maintenance" },
  tools: settings("Tools", "MCP servers", control.dialog("Add server", "Add an MCP server")),
  voice: settings("Voice", "Transcription", control.list("Transcription language")),
  worktrees: settings("Worktrees", "Worktree location", control.list("Worktree branch naming")),
};

// Pages outside Settings. Workflows are off in a new profile, and the stock page then shows only
// its notice, with no control to use; its check is its content alone, and says so.
export const PAGE_VIEWS = {
  issues: { root: "main", title: "Issues", text: "No trackers to read", use: control.menu(/^Sort issues/u, "Recently updated") },
  "pull-requests": { root: "main", title: "Pull requests", text: "No pull requests", use: control.menu(/^Sort pull requests/u, "Merge readiness") },
  usage: { root: '[role="dialog"][aria-label="Usage"]', title: "Usage", text: "Limits", use: control.pressed(["Cost", "Tokens", "Limits"]) },
  workflows: { root: "main", title: "Workflows", text: "Workflows are off", use: null },
};

/** Closes menus, lists and dialogs other than the Settings and Usage views themselves. */
async function closePopups(page) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const open = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')].some((element) => element.getClientRects().length > 0 && !["Settings", "Usage"].includes(element.getAttribute("aria-label", { timeout: 5000 })) && !element.closest("[data-slot=toast-portal]")));
    if (!open) break;
    await page.keyboard.press("Escape");
    await sleep(300);
  }
}

/** Checks that the window shows a view: its title, its own text and a control's result. */
export const viewShows = (hash, spec) => async ({ page }) => {
  const shown = await poll(async () => {
    const state = await page.evaluate(({ root, title, text }) => {
      const element = [...document.querySelectorAll(root)].find((candidate) => candidate.getClientRects().length > 0);
      const body = document.body.innerText;
      if (!element) return { hash: location.hash, found: false, broken: /Something went wrong\.|doesn't point to a page in/u.exec(body)?.[0] ?? null };
      const titles = [element.getAttribute("aria-label", { timeout: 5000 }), ...[...element.querySelectorAll("h1, h2, h3, [role=heading], nav li")].map((item) => item.innerText.trim())].filter(Boolean);
      return { hash: location.hash, found: true, titled: titles.includes(title), titles: titles.slice(0, 4), hasText: element.innerText.includes(text), broken: /Something went wrong\.|doesn't point to a page in/u.exec(body)?.[0] ?? null };
    }, { root: spec.root, title: spec.title, text: spec.text });
    const ok = !state.broken && state.hash.startsWith(hash) && state.found && state.titled && state.hasText;
    return result(ok, state.broken ?? (ok ? `${state.hash} shows "${spec.title}" with "${spec.text}"` : `at ${state.hash}: view ${state.found ? "found" : "missing"}, titles ${JSON.stringify(state.titles ?? [])}, text "${spec.text}" ${state.hasText ? "shown" : "missing"}`));
  }, 16);
  if (!shown.ok) return shown;
  if (!spec.use) return result(true, `${shown.observed}; the view has no control in this state`);
  // A view that has just opened can still be animating over its controls, or be closing from an
  // Escape an earlier step pressed. One retry, after opening the view again, covers both.
  let used;
  for (let attempt = 0; attempt < 2 && !used?.ok; attempt += 1) {
    if (attempt) {
      await go(page, hash);
      await sleep(1500);
    }
    used = await spec.use(page, page.locator(`${spec.root}:visible`).first()).catch((error) => result(false, `control error: ${String(error.message).split("\n")[0].slice(0, 160)}`));
  }
  return result(used.ok, `${shown.observed}; ${used.observed}`);
};

/** The walk step that opens a settings route or page and checks it. */
export function viewStep(kind, name, view = kind === "settings" ? "settings" : "navigation") {
  const route = kind === "settings" ? `#/settings/${name}` : `#/${name}`;
  const specs = kind === "settings" ? SETTINGS_VIEWS : PAGE_VIEWS;
  const target = specs[name].redirect ?? name;
  const destination = kind === "settings" ? `#/settings/${target}` : `#/${target}`;
  const redirected = target !== name ? ` (the stock router redirects to ${destination})` : "";
  return {
    id: `${kind === "settings" ? "settings" : "page"} ${name}${redirected}`,
    view,
    action: async ({ page }) => {
      await closePopups(page);
      await go(page, route);
    },
    check: viewShows(destination, specs[target]),
  };
}

const GHOSTTY = /\/assets\/ghostty-vt-[\w-]{8}\.wasm$/u;

export function viewSteps({ work, previewUrl, marker }) {
  return [
    ...Object.keys(SETTINGS_VIEWS).map((name) => viewStep("settings", name)),
    ...Object.keys(PAGE_VIEWS).map((name) => viewStep("page", name)),
    {
      id: "new thread: compose in a new draft",
      view: "new thread",
      action: async ({ page }) => {
        await go(page, work.route);
        await sleep(1500);
        await newThread(page);
      },
      check: async ({ page }) => {
        const text = `Outage composer check ${marker}`;
        await page.locator("[contenteditable=true]").first().click();
        await page.keyboard.type(text, { delay: 8 });
        await sleep(500);
        const state = await page.evaluate(() => ({ hash: location.hash, composer: document.querySelector("[contenteditable=true]")?.innerText.trim() }));
        const models = await page.locator('button[aria-label="Long stream"], button[aria-label="Showcase"], button[aria-label="Write approval"]').count();
        await page.keyboard.press("Control+a");
        await page.keyboard.press("Backspace");
        return result(/^#\/draft\//u.test(state.hash) && state.composer === text && models > 0, `draft ${state.hash.slice(0, 20)}…, composer ${JSON.stringify(state.composer)}, model chip ${models > 0}`);
      },
    },
    {
      id: "terminal: the terminal opened before the outage takes input",
      view: "terminal",
      action: async ({ page }) => {
        await go(page, work.route);
        await sleep(1500);
      },
      check: (context) => terminalTakesInput(context.desktop, work, `outage-${marker}`),
    },
    {
      id: "terminal: a new terminal runs a command",
      view: "terminal",
      action: async ({ page }) => {
        await go(page, work.route);
        await sleep(1000);
        if ((await page.locator('button[aria-label="New Terminal (Ctrl+N)"]').count()) === 0) await page.locator('button[aria-label="Toggle terminal drawer"]').first().click();
        await sleep(800);
      },
      check: async ({ page, environment }) => {
        const opened = await openNewTerminal(page);
        if (!opened.ok) return opened;
        const expected = `new-terminal-${marker}`;
        const ran = await runInTerminal(page, desktopFiles(environment), `echo ${expected} > /tmp/${expected}.txt`, `/tmp/${expected}.txt`, expected);
        await page.locator('button[aria-label="Toggle terminal drawer"]').first().click().catch(() => {});
        return result(ran.ok, `${opened.observed}; ${ran.observed}`);
      },
    },
    { id: "files: preview a source file", view: "files", action: ({ page }) => openFile(page, "greeting.ts"), check: filePanel("greeting.ts", (page, text) => text.includes("farewell") && text.includes("goodbye")) },
    {
      id: "diff review: open the change and expand it",
      view: "diff review",
      action: async ({ page }) => {
        await keys(page, "Control+d");
        await page.locator('button[aria-label="Expand src/greeting.ts"]').first().click({ timeout: 10_000 });
      },
      check: ({ page }) =>
        poll(async () => {
          const text = await deepText(page);
          return result(text.includes("farewell") && text.includes("goodbye"), text.includes("farewell") ? "showed the change" : ((await errorText(page)) ?? "no diff body"));
        }),
    },
    {
      id: "browser preview: load a page",
      view: "browser preview",
      action: async (context) => {
        const { page, environment } = context;
        await keys(page, "Control+Shift+j");
        const field = page.getByPlaceholder("Search or enter URL").first();
        await field.waitFor({ state: "visible", timeout: 15_000 });
        for (let attempt = 0; attempt < 60 && !(await field.isEnabled()); attempt += 1) await sleep(500);
        context.previewBefore = environment.desktopShell("wc -l < /home/t3/preview/requests.log 2>/dev/null || echo 0");
        await field.fill(previewUrl);
        await field.press("Enter");
      },
      check: (context) =>
        poll(async () => {
          const after = context.environment.desktopShell("wc -l < /home/t3/preview/requests.log 2>/dev/null || echo 0");
          // Desktop shows the preview in its own web view; the page's server logs the load.
          const ok = Number(after) > Number(context.previewBefore) && (await visible(context.page, "webview, iframe, canvas"));
          return result(ok, ok ? "the server browser loaded the synthetic page" : ((await errorText(context.page)) ?? "no page load"));
        }, 30),
    },
    {
      // Stock Git refuses to switch the branch of a checkout where threads are working, and its
      // commit action writes the message with a text generation provider this check has no
      // account for. The branch is created in the paired server's project, where nothing runs.
      id: "Git action: create and switch to a branch in the paired project",
      view: "Git",
      action: async (context) => {
        const { page } = context;
        await closeDialogs(page);
        await go(page, work.route);
        await sleep(1500);
        await newThread(page, "remote-sandbox");
        context.branch = `synthetic-outage-${marker}`;
        await page.locator('button[aria-label^="Branch: "]:visible').last().click({ timeout: 10_000 });
        const search = page.getByPlaceholder("Search refs...").first();
        await search.waitFor({ timeout: 10_000 });
        await search.fill(context.branch);
        await sleep(800);
        await page.getByText(`Create new ref "${context.branch}"`).first().click({ timeout: 10_000 });
      },
      check: (context) =>
        poll(async () => {
          const current = context.environment.desktopShell("git -C /home/t3/remote-sandbox branch --show-current");
          const shown = await context.page.locator(`button[aria-label="Branch: ${context.branch}"]`).count();
          const error = await context.page.evaluate(() => document.body.innerText.match(/Failed to [^\n]*/u)?.[0] ?? null);
          return result(current === context.branch && shown > 0, `the paired project is on ${current}; the window ${shown ? `shows ${context.branch}` : `shows another branch${error ? `: ${error}` : ""}`}`);
        }, 20),
    },
  ];
}

// ---- First use of features that fetch assets at use ----
//
// The build report lists the files a feature fetches only when it is first used, by feature group.
// Each step below is the first use of the groups it covers, and names the files of each group it
// expects to fetch. The part that runs the steps compares the requests the window made with this:
// a group counts as exercised only when the step that covers it requested its files, during the
// outage and again, answered, after the service returned. A step that cannot reach its files says
// why in `blocked`, which keeps the part from passing.

const fileStep = (query, name, test) => ({ action: ({ page }) => openFile(page, query), check: filePanel(name, test) });
const retryPreview = (query) => async ({ page }) => {
  await openFile(page, query);
  await sleep(1500);
  const retry = page.getByRole("button", { name: "Try again" });
  if (await retry.count()) await retry.first().click();
};

/**
 * Chooses an option in a stock select by keyboard, as a user can: focus, open, type the option's
 * name, Enter. A list near the bottom of the window can open past its edge, where it cannot be
 * clicked.
 */
export async function chooseOption(page, field, option) {
  await field.waitFor({ timeout: 15_000 });
  if ((await field.innerText()).includes(option)) return;
  await field.focus();
  await page.keyboard.press("Enter");
  await sleep(500);
  await page.keyboard.type(option, { delay: 40 });
  await sleep(300);
  await page.keyboard.press("Enter");
  await sleep(800);
  const shown = (await field.innerText()).trim();
  if (!shown.includes(option)) throw new Error(`Choosing ${option} left the select on ${shown}`);
}

/** Requests the window made since `since`, and before `until`, other than for documents, with their outcome. */
export const requestsSince = (desktop, since, until = Infinity) =>
  desktop
    .since(since)
    .filter((event) => event.ms < until && ["response", "failed-response", "failed-request"].includes(event.kind) && !event.document)
    .map(({ url, status, failure, kind }) => ({ path: url.replace("t3code://app", "").replace(/[?#].*$/u, ""), status: status ?? null, failure: failure ?? null, answered: kind === "response" }));

async function paste(page, bytes, name, type) {
  await page.evaluate(
    ({ data, fileName, fileType }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], fileName, { type: fileType }));
      const composer = document.querySelector("[contenteditable=true]");
      composer.focus();
      composer.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    },
    { data: Buffer.from(bytes).toString("base64"), fileName: name, fileType: type },
  );
}

const composerImages = (page) => page.evaluate(() => [...document.querySelectorAll("img")].filter((image) => image.getClientRects().length > 0 && image.complete && image.naturalWidth > 0).map((image) => image.alt));
const removeAttachments = async ({ page }) => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const remove = page.locator('button[aria-label^="Remove"]:visible');
    if (!(await remove.count())) break;
    await remove.first().click().catch(() => {});
    await sleep(300);
  }
};

/**
 * The first-use steps. `fixtures` holds the bytes the steps paste: `png` and `heic`, the stock
 * release's own HEIC test image. `reply` is a finished reply with a formula, made before the outage.
 */
export function atUseSteps({ marker, fixtures }) {
  const cover = (group, files) => ({ group, files: files.source });
  return [
    {
      id: "terminal font preview: Settings → Appearance",
      covers: [cover("terminal", /ghostty-vt-[\w-]{8}\.wasm$|SymbolsNerdFontMono/u)],
      action: ({ page }) => go(page, "#/settings/appearance"),
      check: (context) =>
        poll(async () => {
          const preview = context.page.getByLabel("Terminal font preview", { exact: true }).first();
          if (!(await preview.isVisible().catch(() => false))) return result(false, "no terminal font preview");
          await preview.scrollIntoViewIfNeeded().catch(() => {});
          // Drawn, the preview shows hundreds of colours; without the engine it is nearly blank.
          const colours = await renderedColours(context, preview).catch(() => 0);
          return result(colours >= 200, `the terminal font preview shows ${colours} colours`);
        }, 10),
      recover: async ({ page }) => {
        await go(page, "#/settings/general");
        await sleep(800);
        await go(page, "#/settings/appearance");
      },
    },
    {
      id: "terminal: the first terminal in the window",
      covers: [cover("terminal", /ghostty-vt-[\w-]{8}\.wasm$/u)],
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        await page.locator('button[aria-label="Toggle terminal drawer"]').first().click();
      },
      check: async ({ page, environment }) => {
        const expected = `first-terminal-${marker}`;
        return runInTerminal(page, desktopFiles(environment), `echo ${expected} > /tmp/${expected}.txt`, `/tmp/${expected}.txt`, expected, { errorText });
      },
      recover: async ({ page }) => {
        if (!(await visible(page, 'button[aria-label="New Terminal (Ctrl+N)"]'))) await page.locator('button[aria-label="Toggle terminal drawer"]').first().click();
        const opened = await openNewTerminal(page);
        if (!opened.ok) throw new Error(opened.observed);
      },
      after: async ({ page }) => {
        await page.locator('button[aria-label="Toggle terminal drawer"]').first().click().catch(() => {});
      },
    },
    { id: "PDF preview", covers: [cover("PDF preview", /pdf\.worker\.min-[\w-]{8}\.mjs$/u)], ...fileStep("sample.pdf", "sample.pdf", (page, text) => text.includes("Synthetic PDF for Kiroshi")), recover: retryPreview("sample.pdf") },
    { id: "Office document preview: Word", covers: [cover("Office document preview", /officePreview\.worker|document\.worker|docx_[\w]+_bg/u)], ...fileStep("report.docx", "report.docx", (page, text) => text.includes("Synthetic Word document for Kiroshi")), recover: retryPreview("report.docx") },
    { id: "binary file preview: SQLite database", covers: [cover("binary file preview", /binaryPreview\.worker|sql-wasm/u)], ...fileStep("sample.db", "sample.db", (page, text) => /\balpha-row\b/u.test(text)), recover: retryPreview("sample.db") },
    {
      // The browser shows PNG itself; a TIFF is decoded by the preview's worker.
      id: "image file preview: TIFF",
      covers: [cover("image file preview", /imageDecode\.worker/u)],
      ...fileStep("mark.tiff", "mark.tiff", (page) => page.evaluate(() => [...document.querySelectorAll("img")].some((image) => image.getClientRects().length > 0 && image.src.startsWith("blob:") && image.naturalWidth === 16))),
      recover: retryPreview("mark.tiff"),
    },
    { id: "large text file preview: CSV table", covers: [cover("large text file preview", /largeText\.worker/u)], ...fileStep("table.csv", "table.csv", (page, text) => text.includes("alpha") && text.includes("beta")), recover: retryPreview("table.csv") },
    {
      // Desktop shows EPUB with the Office viewer; epub-preview.html is the mobile apps' page.
      id: "EPUB preview",
      covers: [cover("Office document preview", /officePreview\.worker/u)],
      ...fileStep("book.epub", "book.epub", async (page) => {
        for (const frame of page.frames()) {
          const text = await frame.evaluate(() => document.body?.innerText ?? "").catch(() => "");
          if (text.includes("Synthetic EPUB chapter for Kiroshi")) return true;
        }
        return false;
      }),
      recover: retryPreview("book.epub"),
    },
    {
      id: "diff rendering: open the change and expand it",
      covers: [cover("diff rendering", /\/worker-[\w-]{8}\.js$/u)],
      action: async ({ page }) => {
        await keys(page, "Control+d");
        await page.locator('button[aria-label="Expand src/greeting.ts"]').first().click({ timeout: 10_000 });
      },
      check: ({ page }) =>
        poll(async () => {
          const text = await deepText(page);
          return result(text.includes("farewell") && text.includes("goodbye"), text.includes("farewell") ? "showed the change" : ((await errorText(page)) ?? "no diff body"));
        }),
      after: ({ page }) => closeDialogs(page),
    },
    {
      // The composer draws in Inter, whose stylesheet loads each script's font when text first
      // needs it.
      id: "fonts for other scripts: type Cyrillic, Greek and Vietnamese in the composer",
      covers: [cover("stylesheet fonts for other scripts", /inter-(?:cyrillic|greek|vietnamese)/u)],
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        await page.locator("[contenteditable=true]").first().click();
        await page.keyboard.type("Кириллица синтетическая. Ελληνικά συνθετικά. Tiếng Việt tổng hợp.", { delay: 10 });
      },
      check: ({ page }) => poll(async () => {
        const state = await page.evaluate(() => ({
          composer: document.querySelector("[contenteditable=true]")?.innerText ?? "",
          faces: [...document.fonts].filter((face) => /Inter/u.test(face.family) && /U\+0400|U\+0370|U\+1EA0|U\+0460|U\+1F00/iu.test(face.unicodeRange)).map((face) => face.status),
        }));
        const shown = state.composer.includes("Кириллица");
        return result(shown && state.faces.includes("loaded") && !state.faces.includes("error"), `${shown ? "the composer shows the text" : "the text is missing"}; Inter faces for other scripts: ${state.faces.join(", ") || "none"}`);
      }, 16),
      after: async ({ page }) => {
        await page.locator("[contenteditable=true]").first().click().catch(() => {});
        await page.keyboard.press("Control+a");
        await page.keyboard.press("Backspace");
      },
    },
    // After the fonts step: the license list may show text in other scripts.
    {
      id: "licenses: Settings → Open source licenses",
      covers: [cover("open-source notices", /third-party-licenses\.json$/u)],
      action: ({ page }) => go(page, "#/settings/open-source-licenses"),
      check: ({ page }) =>
        poll(async () => {
          const text = await page.evaluate(() => document.body.innerText);
          if (/@babel\/runtime/u.test(text)) return result(true, "listed the third-party licenses");
          return result(false, /Open-source notices are unavailable/u.exec(text)?.[0] ?? "no license list");
        }, 10),
      recover: async ({ page }) => {
        const retry = page.getByRole("button", { name: "Try again" });
        if (await retry.count()) await retry.first().click();
      },
    },
    {
      id: "image attachment: paste a PNG into the composer",
      covers: [cover("app styles, image attachments and diff rendering", /imageCompression\.worker/u)],
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        await paste(page, fixtures.png, "synthetic-mark.png", "image/png");
      },
      check: ({ page }) => poll(async () => {
        const shown = (await composerImages(page)).includes("synthetic-mark.png");
        return result(shown, shown ? "the composer shows the attached image" : ((await errorText(page)) ?? "no attachment"));
      }, 16),
      after: removeAttachments,
    },
    {
      id: "image attachment: paste a HEIC photo into the composer",
      covers: [cover("image attachments", /heic-to/u), cover("app styles, image attachments and diff rendering", /heic-to/u)],
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        await paste(page, fixtures.heic, "photo.heic", "image/heic");
      },
      check: ({ page }) => poll(async () => {
        // The composer converts a HEIC photo before it attaches it.
        const shown = (await composerImages(page)).includes("photo.jpg");
        return result(shown, shown ? "the composer shows the converted photo" : ((await errorText(page)) ?? "no attachment"));
      }, 20),
      after: removeAttachments,
    },
    {
      id: "read aloud: a reply with a formula, with math rendering on",
      covers: [cover("read aloud", /\/assets\/[\w-]+\.json$/u)],
      action: async ({ page, reply }) => {
        await closeDialogs(page);
        await go(page, reply.route);
        // The stock markdown draws each formula as an SVG inside a [data-markdown-math] element.
        await page.locator("[data-markdown-math]").first().waitFor({ timeout: 15_000 });
        await page.locator('button[aria-label="Read aloud"]:visible').last().click({ timeout: 10_000 });
      },
      check: (context) => poll(async () => {
        const state = await context.page.evaluate(() => ({ speaking: speechSynthesis.speaking, stop: Boolean(document.querySelector('button[aria-label="Stop reading"]')), text: document.body.innerText.match(/Could not read aloud[^\n]*/u)?.[0] ?? null, voices: speechSynthesis.getVoices().length, formulas: document.querySelectorAll("[data-markdown-math]").length }));
        const maps = requestsSince(context.desktop, context.stepStarted).filter((request) => /\/assets\/[\w-]+\.json$/u.test(request.path));
        const failed = maps.filter((request) => !request.answered).map((request) => request.path.split("/").pop());
        if (state.voices === 0) return { ...result(false, "no system voices"), blocked: "Chromium listed no system voices; Desktop needs --enable-speech-dispatcher and a speech service" };
        const reading = state.speaking || state.stop;
        return result(reading && !state.text && maps.length > 0 && failed.length === 0, `${reading ? "reading aloud" : "not reading"} with ${state.voices} voices, ${state.formulas} formulas shown, ${maps.length - failed.length} of ${maps.length} speech rule maps loaded${failed.length ? ` (failed: ${[...new Set(failed)].join(", ")})` : ""}${state.text ? `; ${state.text}` : ""}`);
      }, 24),
      after: async ({ page }) => {
        const stop = page.locator('button[aria-label="Stop reading"]');
        if (await stop.count()) await stop.first().click().catch(() => {});
      },
    },
    {
      // The speech model was downloaded in an earlier document; the worklet loads on first use.
      id: "voice input: dictate from the synthetic microphone",
      covers: [cover("voice input", /pcmWorklet/u)],
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        await page.locator('button[aria-label="Start voice input"]').first().click({ timeout: 10_000 });
      },
      check: async ({ page }) => {
        const started = await poll(async () => {
          if (await visible(page, 'button[aria-label="Stop voice input"]')) return result(true, "listening");
          // Notifications and the composer only: thread titles in the sidebar can name a failure too.
          // The stock voice error pill is a status whose label holds the whole message.
          const text = await page.evaluate(() => [...document.querySelectorAll('[data-slot=toast-portal], [role=alert], [role=status], [contenteditable=true]')].map((element) => element.getAttribute("aria-label") || element.innerText).join("\n").match(/[^\n]*(?:Could not|Couldn't|Unable to|failed|microphone)[^\n]*/iu)?.[0] ?? null);
          return result(false, text ? `not listening: ${text}` : "not listening, with no message");
        }, 20);
        if (!started.ok) return started;
        await sleep(7000);
        await page.locator('button[aria-label="Stop voice input"]').first().click();
        return poll(async () => {
          const composer = await page.evaluate(() => document.querySelector("[contenteditable=true]")?.innerText.trim() ?? "");
          return result(/Kiroshi|quick check/iu.test(composer), composer ? `transcribed "${composer.slice(0, 80)}"` : ((await errorText(page)) ?? "no transcript"));
        }, 40);
      },
      after: async ({ page }) => {
        for (const label of ["Stop voice input", "Cancel voice input"]) {
          const button = page.locator(`button[aria-label="${label}"]:visible`);
          if (await button.count()) await button.first().click().catch(() => {});
        }
        await page.locator("[contenteditable=true]").first().click().catch(() => {});
        await page.keyboard.press("Control+a");
        await page.keyboard.press("Backspace");
      },
    },
    {
      // With a sound mode already on, Desktop fetches the sounds when a document loads. Their first
      // use is turning a sound mode on: the window fetches them then, and plays one when a turn
      // finishes.
      id: "notification sound: turn on Sound only, then a turn finishes",
      covers: [cover("notification and capture sounds", /notification-(?:completion|input)/u)],
      action: async (context) => {
        const { page, environment } = context;
        await closeDialogs(page);
        context.audio = { session: await page.context().newCDPSession(page), nodes: [] };
        context.audio.session.on("WebAudio.audioNodeCreated", (event) => context.audio.nodes.push({ at: Date.now(), type: event.node.nodeType }));
        await context.audio.session.send("WebAudio.enable");
        await go(page, "#/settings/general");
        const mode = page.locator('[aria-label="Thread notifications"]').first();
        await mode.waitFor({ timeout: 15_000 });
        context.audio.modeBefore = (await mode.innerText()).trim();
        await chooseOption(page, mode, "Sound only");
        await closeDialogs(page);
        environment.desktopShell(`timeout 240 /opt/t3-server/t3 thread start /home/t3/project 'Synthetic sound ${marker}' --title 'Synthetic sound ${marker}' --provider devReplay --model showcase --wait >/dev/null 2>&1 || true`);
      },
      check: (context) => poll(async () => {
        const sounds = requestsSince(context.desktop, context.stepStarted).filter((request) => /\.mp3$/u.test(request.path));
        const sources = context.audio.nodes.filter((node) => /AudioBufferSource/u.test(node.type)).length;
        const names = [...new Set(sounds.map((request) => `${request.path.split("/").pop()} ${request.status ?? request.failure}`))].join(", ");
        return result(sources > 0, `${sources ? `played ${sources} sound${sources > 1 ? "s" : ""}` : "played no sound"} when the turn finished; mode was ${context.audio.modeBefore}; sound requests in this step: ${names || "none, the document loaded them"}`);
      }, 20),
      after: async (context) => {
        await context.audio?.session.detach().catch(() => {});
      },
    },
    {
      id: "capture sounds: SnapShots",
      covers: [cover("notification and capture sounds", /snap-shot-(?:click|whoosh)/u)],
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/settings/snap-shot");
      },
      check: ({ page }) => poll(async () => {
        const text = await page.evaluate(() => document.body.innerText.match(/SnapShots require a Wayland session[^\n]*/u)?.[0] ?? null);
        return text ? { ...result(true, text), blocked: "capture and its sounds need a Wayland session; this check's desktop is X11, and the separate Wayland trial covers them" } : result(false, "no SnapShots view");
      }, 10),
      after: ({ page }) => closeDialogs(page),
    },
    {
      id: "Use in another app (MCP) dialog",
      covers: [cover("Use in another app (MCP) dialog", /\.png$/u)],
      action: async ({ page }) => {
        await keys(page, "Control+k");
        await sleep(600);
        await page.keyboard.type("in another app", { delay: 20 });
        await sleep(800);
        await page.keyboard.press("Enter");
      },
      check: ({ page }) => poll(async () => {
        const state = await page.evaluate(() => {
          const dialog = [...document.querySelectorAll('[role="dialog"]')].find((element) => /in another app/iu.test(element.innerText));
          return { text: dialog?.innerText.replace(/\s+/gu, " ").slice(0, 160) ?? null, signIn: Boolean(dialog && /Sign in to T3 Connect/u.test(dialog.innerText)), images: dialog ? [...dialog.querySelectorAll("img")].map((image) => image.complete && image.naturalWidth > 0) : [] };
        });
        if (state.text === null) return result(false, "no dialog");
        // Signed out of T3 Connect, the dialog shows only its sign-in step; the app images it
        // fetches at use appear after sign-in, which needs test access this check does not have.
        if (state.signIn && state.images.length === 0) return { ...result(true, `the dialog shows its T3 Connect sign-in step: ${state.text}`), blocked: "the dialog's app images appear only after T3 Connect sign-in, which needs test access" };
        return result(state.images.length > 0 && state.images.every(Boolean), `dialog with ${state.images.filter(Boolean).length} of ${state.images.length} images loaded`);
      }),
      after: ({ page }) => closeDialogs(page),
    },
    {
      id: "device previews: the Device panel",
      covers: [cover("device previews (phone and tablet frames)", /\.glb$/u)],
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        if ((await page.locator('button[aria-label="Add panel surface"]:visible').count()) === 0) await page.locator('button[aria-label="Toggle right panel"]').first().click();
        await sleep(800);
        await page.locator('button[aria-label="Add panel surface"]:visible').first().click({ timeout: 10_000 });
        await sleep(600);
        await page.locator('[role="menuitem"]', { hasText: "Device" }).first().click({ timeout: 10_000 });
        await sleep(2000);
      },
      check: ({ page }) => poll(async () => {
        const text = await page.evaluate(() => document.body.innerText.match(/Set up devices[\s\S]{0,120}|Device hub[^\n]*/u)?.[0]?.replace(/\s+/gu, " ") ?? null);
        // The frames draw only around a running iOS Simulator; stock resolves no model for another platform.
        if (text) return { ...result(true, `the Device panel shows: ${text}`), blocked: "the phone and tablet frames draw only around a running iOS Simulator of a matching device; stock v0.1.16 resolves no frame model for another platform, and this Linux container cannot run the simulator" };
        return result(false, "no Device panel");
      }, 10),
      after: ({ page }) => closeDialogs(page),
    },
  ];
}

/**
 * Compares the first-use walks with the build's inventory. `inventory` maps each group to its
 * files. Returns one record per group: which step covered it, the files requested during the
 * outage and after the service returned, and its status: exercised, blocked or failed.
 */
export function atUseCoverage({ inventory, steps, outage, afterReturn, afterReturnLoad = [] }) {
  // Every request a step made: those the window's DevTools saw, those Desktop's network log saw it
  // fetch from the service, and, after the return, those the service logged.
  const requestsOf = (record, { service = false } = {}) => [...(record?.requests ?? []), ...(record?.proxyRequests ?? []), ...(service ? (record?.serviceRequests ?? []) : [])];
  const firstRequest = new Map();
  for (const record of outage) for (const request of requestsOf(record)) if (!firstRequest.has(request.path)) firstRequest.set(request.path, record.id);
  return Object.entries(inventory).map(([group, files]) => {
    const paths = new Set(files.map((file) => `/${file}`));
    const covering = steps.flatMap((step) => (step.covers ?? []).filter((item) => item.group === group).map((item) => ({ step, pattern: new RegExp(item.files, "u") })));
    const record = { group, files: files.length, steps: [], status: "exercised", problems: [], unproven: [] };
    if (covering.length === 0) {
      record.status = "failed";
      record.problems.push("no step covers this group");
    }
    for (const { step, pattern } of covering) {
      const during = outage.find((item) => item.id === step.id);
      const after = afterReturn.find((item) => item.id === step.id);
      const pick = (requests) => requests.filter((request) => paths.has(request.path) && pattern.test(request.path));
      // Outage proof comes only from requests made during the outage by this step.
      const outageRequests = pick(requestsOf(during));
      // After the service returned, a file counts once the new document loaded it, while loading
      // or in any step up to this one: an earlier step may have needed it first.
      const upTo = afterReturn.findIndex((item) => item.id === step.id);
      const answered = (request) => request.answered;
      const returnRequests = pick([...afterReturnLoad, ...afterReturn.slice(0, upTo + 1).flatMap((item) => requestsOf(item, { service: true }))]).filter(answered);
      const entry = { step: step.id, during: { worked: during?.ok ?? null, observed: during?.observed ?? null, requested: [...new Set(outageRequests.map((request) => request.path))], answered: outageRequests.some(answered), seenBy: [...new Set(outageRequests.map((request) => request.seenBy ?? "window"))] }, afterReturn: { worked: after?.ok ?? null, observed: after?.observed ?? null, requested: [...new Set(returnRequests.map((request) => request.path))] }, blocked: during?.blocked ?? null };
      record.steps.push(entry);
      if (entry.blocked) {
        if (record.status === "exercised") record.status = "blocked";
        continue;
      }
      if (!during) record.problems.push(`${step.id} did not run during the outage`);
      else if (entry.during.requested.length === 0) record.unproven.push(`${step.id}: no request for the group's files was seen during the outage, by the window or in Desktop's network log; a request after the service returned does not show the outage's`);
      if (!entry.afterReturn.worked) record.problems.push(`${step.id} did not work after the service returned: ${entry.afterReturn.observed}`);
      if (entry.afterReturn.requested.length === 0) record.problems.push(`${step.id} loaded none of the group's files after the service returned`);
    }
    for (const path of paths) {
      const first = firstRequest.get(path);
      if (first && !covering.some(({ step }) => step.id === first)) record.problems.push(`${path} was first requested by "${first}", which does not cover this group`);
    }
    if (record.problems.length) record.status = "failed";
    else if (record.unproven.length && record.status === "exercised") record.status = "unproven";
    return record;
  });
}

/** Desktop's fetches from the service in a step's time, from its network log, as requests. */
export function proxyRequestsIn(fetches, from, to) {
  return fetches.filter((fetch) => fetch.startMs >= from && fetch.startMs <= to).map((fetch) => ({ path: fetch.path, status: fetch.status, failure: fetch.netError, answered: !fetch.netError && fetch.status !== null && fetch.status < 400, seenBy: "Desktop's network log" }));
}

/**
 * Runs steps in order and records each one's result, the document it ran in, the requests it made
 * and a screenshot.
 */
export async function walk(context, steps, { tag }) {
  const { desktop, environment } = context;
  const records = [];
  for (const [index, step] of steps.entries()) {
    const started = Date.now();
    context.stepStarted = started;
    process.stderr.write(` -- ${tag} ${step.id}\n`);
    let outcome;
    try {
      await step.action(context);
      outcome = await step.check(context);
    } catch (error) {
      outcome = result(false, `error: ${String(error.message).split("\n")[0].slice(0, 200)}`);
    }
    let state = null;
    try {
      state = await desktop.state();
    } catch (error) {
      state = { error: error.message };
    }
    const shot = environment.screenshot(`${tag}-${String(index + 1).padStart(2, "0")}`);
    const requests = requestsSince(desktop, started);
    const failures = requests.filter((request) => !request.answered).map(({ path, status, failure }) => ({ path, status, failure }));
    records.push({ id: step.id, startedMs: started, endedMs: Date.now(), view: step.view ?? null, covers: step.covers ?? [], ok: outcome.ok, observed: outcome.observed, blocked: outcome.blocked ?? null, timeOrigin: state?.timeOrigin ?? null, marker: state?.marker ?? null, unavailable: state?.unavailable ?? null, hash: state?.hash ?? null, failures, requests, screenshot: shot, ms: Date.now() - started });
    try {
      await step.after?.(context);
    } catch {}
  }
  return records;
}
