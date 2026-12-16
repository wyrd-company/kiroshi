const folder = "/home/t3/projects/synthetic-notes";
const panel = '[data-workspace-area="panel"][data-preview-panel-mode="inline"]';
const pluginTab = "Synthetic thread panel";
const fixture = "thread-panels";
const storageKey = "kiroshi:right-panel-tabs:v1";
const detailsSelector = "[data-kiroshi-test-details-scope]";
const pluginSelector = "[data-kiroshi-test-panel-scope]";

const panelContent = "[data-right-panel-surface-content]";
const detailsToggle = "Toggle thread details panel";

function panelUI(page) {
  const strip = page.locator("[data-right-panel-tab-list]");
  return {
    root: page.locator(panel),
    active: strip.locator(
      '[data-active-tab="true"] button[aria-pressed="true"]',
    ),
    tab: (name) => strip.getByRole("button", { name, exact: true }),
    views: page.locator(panelContent),
  };
}

async function clickMenu(page, name) {
  const ui = panelUI(page);
  await ui.root.getByRole("button", { name: "Add panel surface" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  await ui.active.waitFor();
}

async function resize(page, distance) {
  const handle = await page
    .locator(`${panel} > [role="separator"]`)
    .boundingBox();
  if (!handle)
    throw new Error("The stock panel resize separator did not render");
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - distance, y, { steps: 8 });
  await page.mouse.up();
}

async function width(locator) {
  return Math.round((await locator.boundingBox())?.width ?? 0);
}

async function activate(page, name) {
  const tab = panelUI(page).tab(name);
  await tab.focus();
  await page.keyboard.press("Enter");
  await tab.and(page.locator('[aria-pressed="true"]')).waitFor();
}

export async function capturePanelParity(context) {
  const {
    page,
    go,
    xdo,
    expect,
    waitFor,
    inContainer,
    screenshot,
    route,
    isRendered,
    reload,
    name,
  } = context;
  const ui = panelUI(page);
  inContainer(
    `cd "${folder}" && grep -q 'synthetic panel diff' README.md || printf '\nsynthetic panel diff\n' >>"${folder}/README.md"`,
  );
  await go(route, isRendered, "The local synthetic draft did not render");
  const card = page.locator("[data-thread-details-panel]:visible");
  if (!(await card.count())) {
    await page
      .getByRole("button", { name: detailsToggle, exact: true })
      .first()
      .click();
  }
  await card.waitFor();
  await card.getByRole("button", { name: "Commit", exact: true }).waitFor();
  const detailsControls = await card
    .getByRole("button")
    .evaluateAll((controls) =>
      controls
        .map(
          (control) =>
            control.getAttribute("aria-label") ?? control.textContent.trim(),
        )
        .filter(Boolean),
    );
  expect(
    detailsControls.length > 0,
    "The stock details controls did not render",
  );
  const detailsScreenshot = screenshot(`${name}-details`);
  if ((await card.getAttribute("data-thread-details-panel")) === "popover") {
    await page.keyboard.press("Escape");
    await card.waitFor({ state: "hidden" });
  }




  if (!(await ui.root.isVisible())) xdo("xdotool key ctrl+alt+b");
  await ui.root.waitFor();
  await waitFor(
    async () => (await width(ui.root)) > 250,
    "The registered keyboard shortcut did not open the panel",
  );

  await ui.root.getByRole("button", { name: "Add panel surface" }).focus();
  xdo("xdotool key ctrl+t");
  const diff = page.getByRole("menuitem", { name: /^Diff(?:\s+D)?$/ });
  await diff.waitFor();
  await diff.press("Enter");
  await ui.tab("Diff").and(page.locator('[aria-pressed="true"]')).waitFor();
  await ui.views.getByText("README.md", { exact: true }).first().waitFor();

  const original = await width(ui.root);
  await resize(page, 72);
  const resized = await width(ui.root);
  expect(
    resized - original >= 35,
    `Dragging the stock separator changed width from ${original} to ${resized}`,
  );
  await reload(
    route,
    async () =>
      (await ui.root.isVisible()) &&
      (await ui.tab("Diff").getAttribute("aria-pressed")) === "true",
    `${name}-reload`,
  );
  await waitFor(
    async () => Math.abs((await width(ui.root)) - resized) <= 2,
    "Reload did not restore panel width",
  );
  const restored = await width(ui.root);

  await clickMenu(page, /^Terminal(?:\s+T)?$/);
  const terminalName = (await ui.active.innerText()).trim();
  const terminal = ui.views
    .locator('textarea[aria-label="Terminal input"]')
    .first();
  await terminal.waitFor();
  await terminal.focus();
  const terminalFocused = await terminal.evaluate(
    (node) => node.ownerDocument.activeElement === node,
  );
  expect(terminalFocused, "The stock terminal input did not take focus");

  await activate(page, "Diff");
  const diffFocused = await page.evaluate(() => {
    const active = document.activeElement;
    if (!active?.closest('[data-workspace-area="panel"]')) return null;
    return active.getAttribute("aria-label") ?? active.textContent.trim() ?? active.tagName;
  });
  expect(diffFocused, "Stock keyboard activation did not focus the Diff workspace");
  const shot = screenshot(`${name}-diff-terminal`);
  xdo("xdotool key ctrl+alt+b");
  await waitFor(
    async () =>
      (await ui.root
        .getAttribute("data-workspace-unavailable", { timeout: 500 })
        .catch(() => "true")) === "true",
    "Keyboard close did not hide the panel",
    3000,
  );
  const focusReturned = await page.evaluate(() => {
    const active = document.activeElement;
    if (!active || active === document.body || active.closest('[data-workspace-area="panel"]')) return null;
    return active.closest("[data-right-panel-toggle]") ? "panel toggle"
      : active.closest('[data-workspace-area="composer"]') ? "composer"
      : (active.getAttribute("aria-label") ?? active.tagName);
  });
  expect(focusReturned, "Keyboard close did not return focus outside the panel");

  xdo("xdotool key ctrl+alt+b");
  await ui.tab("Diff").and(page.locator('[aria-pressed="true"]')).waitFor();
  await resize(page, -72);
  await ui.root
    .getByRole("button", { name: "Close Diff", exact: true })
    .click();
  await ui.root
    .getByRole("button", { name: `Close ${terminalName}`, exact: true })
    .click();
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await ui.root.waitFor({ state: "hidden" });
  return {
    keyboardLauncher: true,
    keyboardTab: true,
    keyboardToggle: true,
    diffRendered: true,
    terminalFocused,
    diffFocused,
    focusReturned,
    widths: { original, resized, restored },
    screenshot: shot,
    detailsScreenshot,
    detailsControls,
  };
}

export async function checkEmptyPanels(context, baseline, mode) {
  const { page, expect } = context;
  const hasFixtureAPI = await page.evaluate(
    () => typeof window.__KIROSHI_FIXTURES__ !== "undefined",
  );
  expect(
    hasFixtureAPI === (mode === "synthetic"),
    "The fixture control must exist only in the synthetic build",
  );
  const observed = await capturePanelParity(context);
  for (const [check, value] of Object.entries(baseline)) {
    if (typeof value === "boolean")
      expect(observed[check] === value, `Empty registry changed ${check}`);
  }
  expect(
    Math.abs(
      observed.widths.resized -
        observed.widths.original -
        (baseline.widths.resized - baseline.widths.original),
    ) <= 2,
    "Empty registry changed the effect of dragging the stock resize handle",
  );
  expect(observed.focusReturned === baseline.focusReturned, "Empty registry changed the keyboard close focus target");
  expect(observed.diffFocused === baseline.diffFocused, "Empty registry changed the keyboard activation focus target");
  expect(
    JSON.stringify(observed.detailsControls) ===
      JSON.stringify(baseline.detailsControls),
    `Empty registry changed the stock details controls or their order: ${JSON.stringify({ bundled: baseline.detailsControls, derived: observed.detailsControls })}`,
  );
  const empty = await page.evaluate(
    (key) => ({
      details: document.querySelectorAll("[data-kiroshi-details-widgets]")
        .length,
      panels: document.querySelectorAll("[data-kiroshi-panel-view]").length,
      storage: localStorage.getItem(key),
    }),
    storageKey,
  );
  expect(
    empty.details === 0 && empty.panels === 0 && empty.storage === null,
    "Empty registry contributed markup or saved panel state",
  );
  return { ...observed, hasFixtureAPI, empty };
}

const scope = async (locator) =>
  locator.evaluate((node) => ({ ...node.dataset }));
const count = (page, name) =>
  page.locator("html").getAttribute(`data-kiroshi-test-${name}`).then(Number);
const toggleFixture = (page, enabled) =>
  page.evaluate(
    ({ name, enabled }) =>
      window.__KIROSHI_FIXTURES__.setEnabled(enabled ? [name] : []),
    { name: fixture, enabled },
  );

export async function checkSyntheticPanels(context) {
  const {
    page,
    go,
    xdo,
    inContainer,
    expect,
    waitFor,
    screenshot,
    route,
    remoteRoute,
    isRendered,
    reload,
  } = context;
  const ui = panelUI(page);
  const details = page.locator(detailsSelector);
  const plugin = page.locator(pluginSelector);
  const note = page.getByRole("textbox", {
    name: "Synthetic panel note",
    exact: true,
  });
  const showDetails = async () => {
    if (
      !(await page.locator("[data-thread-details-panel]").first().isVisible())
    ) {
      await page
        .getByRole("button", { name: detailsToggle, exact: true })
        .first()
        .click();
    }
    await details.waitFor();
    return scope(details);
  };
  const expectFocus = () =>
    waitFor(
      async () =>
        (await note.count()) === 1 &&
        (await note.evaluate(
          (node) => node.ownerDocument.activeElement === node,
        )),
      "Opening the contributed tab did not focus its input",
    );
  await go(
    route,
    isRendered,
    "The local draft did not render for the synthetic fixture",
  );
  await toggleFixture(page, true);
  const local = await showDetails();
  expect(
    local.environment &&
      local.thread &&
      local.project &&
      local.serverThread === "false",
    "The local draft's scope is incomplete",
  );
  const localShot = screenshot("thread-details-local");

  xdo("xdotool key ctrl+alt+b");
  await ui.root.waitFor();
  await clickMenu(page, /^Diff(?:\s+D)?$/);
  await clickMenu(page, /^Terminal(?:\s+T)?$/);
  const terminalName = (await ui.active.innerText()).trim();
  // A real panel terminal must run in the local project, with its own focused input.
  const terminal = ui.views
    .locator('textarea[aria-label="Terminal input"]')
    .first();
  await terminal.waitFor();
  await terminal.focus();
  await page.keyboard.type('echo "$PWD" > /tmp/kiroshi-panel-shell', {
    delay: 25,
  });
  await page.keyboard.press("Enter");
  await waitFor(
    () =>
      inContainer("cat /tmp/kiroshi-panel-shell 2>/dev/null || true") ===
      folder,
    "The stock panel terminal did not execute in the local project",
    12000,
  );

  await clickMenu(page, pluginTab);
  await expectFocus();
  const localPanel = await scope(plugin);
  for (const field of ["environment", "thread", "project", "serverThread"]) {
    expect(
      localPanel[field] === local[field],
      `Details and right panel disagree on ${field}`,
    );
  }
  const labels = await ui.root
    .locator("[data-right-panel-tab-list] button[aria-pressed]")
    .allTextContents();
  expect(
    labels.map((label) => label.trim()).join(",") ===
      `Diff,${terminalName},${pluginTab}`,
    `Unexpected tab order: ${labels}`,
  );
  await note.fill("discard on navigation");
  const pluginShot = screenshot("thread-panel-coexists");
  await activate(page, "Diff");
  await ui.views.getByText("README.md", { exact: true }).first().waitFor();
  await waitFor(
    async () =>
      (await page
        .locator("html")
        .getAttribute("data-kiroshi-test-panel-visibility")) === "false",
    "Inactive plugin tab did not get visible=false",
  );
  await activate(page, pluginTab);
  await expectFocus();
  expect(
    (await note.inputValue()) === "discard on navigation",
    "Selecting a stock sibling disposed the open plugin tab",
  );

  const before = await count(page, "panelsDisposed");
  await go(
    remoteRoute,
    async () =>
      (await page.locator("body").innerText()).includes(
        "What should we build in\nremote-sandbox",
      ),
    "The paired draft did not render",
  );
  const remote = await showDetails();
  const expectedRemote = JSON.parse(
    inContainer("curl -fsS http://127.0.0.1:3790/.well-known/t3/environment"),
  ).environmentId;
  expect(
    remote.environment === expectedRemote &&
      remote.environment !== local.environment &&
      remote.thread !== local.thread &&
      remote.project !== local.project,
    `The details widget did not follow the paired draft: ${JSON.stringify(remote)}`,
  );
  expect(
    !(await note.count()),
    "The local plugin tab leaked into the paired draft",
  );
  await waitFor(
    async () => (await count(page, "panelsDisposed")) > before,
    "Navigation did not abort and dispose the previous plugin instance",
  );
  const remoteShot = screenshot("thread-details-paired");
  await go(route, isRendered, "The local draft did not return");
  await note.waitFor();
  expect(
    (await note.inputValue()) === "",
    "A stale instance carried its state across navigation",
  );
  expect(
    (await scope(plugin)).thread === local.thread,
    "The restored tab received the wrong thread",
  );

  // The stock terminal keeps Ctrl+R for shell history while its input has focus.
  await ui.tab(pluginTab).focus();
  await reload(
    route,
    async () =>
      (await ui.tab(pluginTab).getAttribute("aria-pressed")) === "true",
    "thread-panel-restored",
  );
  await ui.views
    .getByText(`${pluginTab} is no longer installed.`, { exact: true })
    .waitFor();
  const unavailableShot = screenshot("thread-panel-unavailable");
  await toggleFixture(page, true);
  await note.waitFor();
  const beforeUnload = await count(page, "panelsDisposed");
  await note.focus();
  await toggleFixture(page, false);
  await ui.views
    .getByText(`${pluginTab} is no longer installed.`, { exact: true })
    .waitFor();
  await waitFor(
    async () => (await count(page, "panelsDisposed")) > beforeUnload,
    "Unloading did not abort and dispose the visible tab",
  );
  expect(
    (await details.count()) === 0,
    "Unloading did not remove the details widget",
  );
  const focusedNotice = await page.evaluate(
    () => document.activeElement?.getAttribute("role") === "status",
  );
  expect(
    focusedNotice,
    "Unloading a focused tab did not move focus to its notice",
  );
  const written = await page.evaluate(
    (key) => ({
      stock: localStorage.getItem("t3code:right-panel-state:v2"),
      plugin: localStorage.getItem(key),
    }),
    storageKey,
  );
  expect(
    written.plugin?.includes("kiroshi.thread-panels") &&
      !written.stock?.includes("kiroshi.thread-panels"),
    "Plugin tabs leaked into the stock panel snapshot",
  );
  await ui.views
    .getByRole("button", { name: "Close tab", exact: true })
    .click();
  expect(
    (await page.evaluate((key) => localStorage.getItem(key), storageKey)) ===
      null,
    "Closing the last plugin tab left saved state",
  );
  await activate(page, "Diff");
  await ui.views.getByText("README.md", { exact: true }).first().waitFor();
  return {
    local,
    localPanel,
    remote,
    labels,
    focusedNotice,
    screenshots: [localShot, pluginShot, remoteShot, unavailableShot],
  };
}
