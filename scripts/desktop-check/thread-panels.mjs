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

export function preparePanelProject(inContainer) {
  inContainer(`printf '\nsynthetic panel diff\n' >>"${folder}/README.md"`);
}

export async function capturePanelParity(context) {
  const {
    page,
    go,
    xdo,
    expect,
    waitFor,
    screenshot,
    route,
    isRendered,
    reload,
    name,
  } = context;
  const ui = panelUI(page);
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
    return (
      active.getAttribute("aria-label") ??
      active.textContent.trim() ??
      active.tagName
    );
  });
  expect(
    diffFocused,
    "Stock keyboard activation did not focus the Diff workspace",
  );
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
    if (
      !active ||
      active === document.body ||
      active.closest('[data-workspace-area="panel"]')
    )
      return null;
    return active.closest("[data-right-panel-toggle]")
      ? "panel toggle"
      : active.closest('[data-workspace-area="composer"]')
        ? "composer"
        : (active.getAttribute("aria-label") ?? active.tagName);
  });
  expect(
    focusReturned,
    "Keyboard close did not return focus outside the panel",
  );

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
  expect(
    Math.abs(
      observed.widths.resized -
        observed.widths.original -
        (baseline.widths.resized - baseline.widths.original),
    ) <= 2,
    "Empty registry changed the effect of dragging the stock resize handle",
  );
  expect(
    observed.focusReturned === baseline.focusReturned,
    "Empty registry changed the keyboard close focus target",
  );
  expect(
    observed.diffFocused === baseline.diffFocused,
    "Empty registry changed the keyboard activation focus target",
  );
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

const routeOf = ({ environmentId, threadId }) =>
  `#/${environmentId}/${threadId}`;

async function seedPanelThreads({ page, waitFor }) {
  const refs = [];
  for (const [project, letter] of [
    ["synthetic-notes", "A"],
    ["synthetic-notes", "B"],
    ["remote-sandbox", "C"],
  ]) {
    const row = {
      project,
      threadId: `kiroshi-panel-${letter.toLowerCase()}`,
      title: `Panel fixture ${letter}`,
    };
    await waitFor(async () => {
      try {
        const [ref] = await page.evaluate(
          (input) => window.__KIROSHI_SIDEBAR_SEED__([input]),
          row,
        );
        refs.push({ ...ref, title: row.title });
        return true;
      } catch (error) {
        // These readiness errors precede dispatch. Do not retry a write with an uncertain outcome.
        if (
          !/EnvironmentRpcUnavailableError: .* is not connected|Expected one project titled/.test(
            String(error),
          )
        )
          throw error;
        return false;
      }
    }, `The stock connection for thread ${letter} did not become ready`);
  }
  return refs;
}

const panelNote = (page) =>
  page.getByRole("textbox", { name: "Synthetic panel note", exact: true });
const sidebarSearch = (page) =>
  page.getByRole("combobox", { name: "Search threads" }).first();
const threadTitle = (page, ref) =>
  page.locator("main").getByText(ref.title, { exact: true }).first();

async function openServerThread({ page, go }, ref) {
  await go(
    routeOf(ref),
    () => threadTitle(page, ref).isVisible(),
    `${ref.title} did not render`,
  );
}

/** The same assertions run on the reviewed host to reproduce the stale focus request. */
export async function checkServerPanelReturn(context, local, other) {
  const { page, expect } = context;
  const note = panelNote(page);
  const search = sidebarSearch(page);
  await openServerThread(context, other);
  expect(
    (await note.count()) === 0,
    "The plugin panel leaked into server thread B",
  );
  const disposedOnB = await count(page, "panelsDisposed");

  // On return one of the stock editors owns typing. Also catch transient focus that
  // the stock composer might recover before Playwright can inspect activeElement.
  await search.focus();
  await page.evaluate(() => {
    const record = { stolen: 0, target: null };
    const focus = (event) => {
      if (event.target.getAttribute?.("aria-label") === "Synthetic panel note")
        record.stolen += 1;
    };
    const typing = (event) => {
      const target = event.target;
      record.target = target.closest?.('[data-testid="composer-editor"]')
        ? "composer"
        : target.getAttribute?.("aria-label") === "Search threads"
          ? "sidebar search"
          : (target.getAttribute?.("aria-label") ?? target.tagName);
    };
    document.addEventListener("focusin", focus);
    document.addEventListener("input", typing);
    window.kiroshiPanelFocusProbe = () => {
      document.removeEventListener("focusin", focus);
      document.removeEventListener("input", typing);
      delete window.kiroshiPanelFocusProbe;
      return record;
    };
  });
  await openServerThread(context, local);
  await note.waitFor();
  await page.keyboard.type("unsent focus probe");
  const observed = await page.evaluate(() => window.kiroshiPanelFocusProbe());
  expect(
    observed.stolen === 0,
    `Returning to server thread A replayed plugin focus (${JSON.stringify(observed)})`,
  );
  expect(
    ["composer", "sidebar search"].includes(observed.target),
    `Typing missed the stock editor (${JSON.stringify(observed)})`,
  );
  expect(
    (await note.inputValue()) === "",
    "Typing or stale plugin state appeared in the returned tab",
  );
  if (observed.target === "sidebar search") await search.press("Escape");
  else {
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
  }
  return { ...observed, disposedOnB };
}

async function checkFailureFocus(region, outside, screenshot, label) {
  const trigger = region.getByRole("button", { name: "Trigger async failure" });
  const notice = region.getByRole("status").filter({ hasText: "Synthetic asynchronous failure." });
  const retry = notice.getByRole("button", { name: "Retry", exact: true });
  const isFocused = (locator) => locator.evaluate((node) => node === document.activeElement);

  await trigger.focus();
  await trigger.press("Enter");
  await notice.waitFor();
  // Let the stock popover run any focus restoration queued for the next frame.
  await notice.evaluate(() =>
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    ),
  );
  const failureFocusedNotice = await isFocused(notice);
  const shot = screenshot(`thread-${label}-failure`);

  await retry.focus();
  await retry.press("Enter");
  await trigger.waitFor();
  const retryFocusedHost = await trigger.evaluate(
    (button) =>
      document.activeElement ===
      button.closest("[data-kiroshi-contribution]").parentElement,
  );

  // Key activation starts a timer. Move to the other control in the same JS task
  // as the click so the timer cannot beat the focus change.
  const outsideControl = await outside.elementHandle();
  await trigger.focus();
  await trigger.evaluate((button, control) => {
    button.click();
    control.focus();
  }, outsideControl);
  await notice.waitFor();
  const failurePreservedFocus = await isFocused(outside);

  // Invoke Retry without moving focus to it, as an accessibility tool can.
  await retry.evaluate((button) => button.click());
  await trigger.waitFor();
  const retryPreservedFocus = await isFocused(outside);
  return { failureFocusedNotice, retryFocusedHost, failurePreservedFocus, retryPreservedFocus, screenshot: shot };
}

export async function checkSyntheticPanels(context) {
  const { page, xdo, inContainer, expect, waitFor, screenshot, reload } =
    context;
  const ui = panelUI(page);
  const details = page.locator(detailsSelector);
  const plugin = page.locator(pluginSelector);
  const note = panelNote(page);
  const showDetails = async () => {
    if (!(await page.locator("[data-thread-details-panel]:visible").count())) {
      await page
        .getByRole("button", { name: detailsToggle, exact: true })
        .first()
        .click();
    }
    await details.waitFor();
    return scope(details);
  };
  const checkScope = (observed, expected) => {
    for (const field of ["environment", "project", "thread", "serverThread"]) {
      expect(
        observed[field] === expected[field],
        `Unexpected ${field} in contribution scope: ${JSON.stringify(observed)}`,
      );
    }
  };
  const expectedScope = ({ environmentId, projectId, threadId }) => ({
    environment: environmentId,
    project: projectId,
    thread: threadId,
    serverThread: "true",
  });
  const expectFocus = () =>
    waitFor(
      async () =>
        (await note.count()) === 1 &&
        (await note.evaluate(
          (node) => node.ownerDocument.activeElement === node,
        )),
      "Explicit activation did not focus the plugin input",
    );
  const [local, other, paired] = await seedPanelThreads(context);
  const environmentOn = (port) =>
    JSON.parse(
      inContainer(
        `curl -fsS http://127.0.0.1:${port}/.well-known/t3/environment`,
      ),
    ).environmentId;
  expect(
    local.environmentId === environmentOn(3773) &&
      other.environmentId === local.environmentId &&
      paired.environmentId === environmentOn(3790) &&
      paired.environmentId !== local.environmentId,
    "The three fixture threads did not seed on the intended stock servers",
  );
  // Leave C's details closed so navigating there ends the mounted card from B.
  const stockCard = page.locator("[data-thread-details-panel]:visible");
  await openServerThread(context, paired);
  if (await stockCard.count()) {
    await page
      .getByRole("button", { name: detailsToggle, exact: true })
      .first()
      .click();
    await stockCard.waitFor({ state: "hidden" });
  }

  await openServerThread(context, local);
  await toggleFixture(page, true);
  const firstDetails = await showDetails();
  checkScope(firstDetails, expectedScope(local));
  const localShot = screenshot("thread-details-local");
  const updatesBefore = await count(page, "detailsUpdated");
  const disposalsBefore = await count(page, "detailsDisposed");
  await openServerThread(context, other);
  await waitFor(
    async () => (await scope(details)).thread === other.threadId,
    "The details card did not follow server thread B",
  );
  const secondDetails = await scope(details);
  checkScope(secondDetails, expectedScope(other));
  const updated = await count(page, "detailsUpdated");
  expect(
    secondDetails.instance === firstDetails.instance &&
      updated > updatesBefore &&
      (await count(page, "detailsDisposed")) === disposalsBefore,
    "The mounted details widget did not update in place on server-thread navigation",
  );

  await openServerThread(context, paired);
  await details.waitFor({ state: "detached" });
  const disposedOnNavigation = await count(page, "detailsDisposed");
  expect(
    disposedOnNavigation === disposalsBefore + 1,
    "Navigating to a thread with details closed did not dispose the preceding card's instance",
  );
  const pairedDetails = await showDetails();
  checkScope(pairedDetails, expectedScope(paired));
  expect(
    pairedDetails.instance !== secondDetails.instance,
    "Reopening details reused a disposed widget",
  );
  const pairedShot = screenshot("thread-details-paired");

  await openServerThread(context, local);
  if (
    await page.locator('[data-thread-details-panel="popover"]:visible').count()
  ) {
    await page.keyboard.press("Escape");
  }
  xdo("xdotool key ctrl+alt+b");
  await ui.root.waitFor();
  await clickMenu(page, /^Diff(?:\s+D)?$/);
  await clickMenu(page, /^Terminal(?:\s+T)?$/);
  const terminalName = (await ui.active.innerText()).trim();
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
  const firstPanel = await scope(plugin);
  checkScope(firstPanel, expectedScope(local));
  const labels = (
    await ui.root
      .locator("[data-right-panel-tab-list] button[aria-pressed]")
      .allTextContents()
  ).map((label) => label.trim());
  expect(
    labels.join(",") === `Diff,${terminalName},${pluginTab}`,
    `Unexpected tab order: ${labels}`,
  );
  await note.fill("discard on navigation");
  const pluginShot = screenshot("thread-panel-coexists");
  const panelUpdates = await count(page, "panelsUpdated");
  await activate(page, "Diff");
  await ui.views.getByText("README.md", { exact: true }).first().waitFor();
  await waitFor(
    async () =>
      (await page
        .locator("html")
        .getAttribute("data-kiroshi-test-panel-visibility")) === "false" &&
      (await count(page, "panelsUpdated")) > panelUpdates,
    "Inactive plugin tab did not get a visible=false update",
  );
  await activate(page, pluginTab);
  await expectFocus();
  expect(
    (await note.inputValue()) === "discard on navigation",
    "Selecting Diff disposed the open plugin tab",
  );

  const panelsBeforeNavigation = await count(page, "panelsDisposed");
  const mountsBeforeReturn = await count(page, "panelsMounted");
  const typing = await checkServerPanelReturn(context, local, other);
  const disposedPanels = await count(page, "panelsDisposed");
  expect(
    typing.disposedOnB === panelsBeforeNavigation + 1,
    "Server-thread navigation did not dispose the previous tab instance",
  );
  expect(
    disposedPanels === typing.disposedOnB &&
      (await count(page, "panelsMounted")) === mountsBeforeReturn + 1,
    "Returning mounted a tab instance in a detached panel container",
  );
  const returnedPanel = await scope(plugin);
  checkScope(returnedPanel, expectedScope(local));
  expect(
    returnedPanel.instance !== firstPanel.instance,
    "The returned tab reused a disposed instance",
  );

  // With terminal focus, Ctrl+R belongs to the shell.
  await ui.tab(pluginTab).focus();
  await reload(
    routeOf(local),
    async () =>
      (await ui.tab(pluginTab).getAttribute("aria-pressed")) === "true",
    "thread-panel-restored",
  );
  const unavailable = ui.views.getByText(
    `${pluginTab} is no longer installed.`,
    { exact: true },
  );
  await unavailable.waitFor();
  const unavailableShot = screenshot("thread-panel-unavailable");

  await toggleFixture(page, true);
  await note.waitFor();
  const tabFailure = await checkFailureFocus(
    ui.views, ui.tab(pluginTab), screenshot, "tab",
  );
  await showDetails();
  const widgetFailure = {
    ...await checkFailureFocus(
      stockCard,
      stockCard.getByRole("button", { name: "Commit", exact: true }),
      screenshot,
      "widget",
    ),
    layout: await stockCard.getAttribute("data-thread-details-panel"),
  };
  for (const [label, observed] of [["tab", tabFailure], ["widget", widgetFailure]]) {
    expect(
      observed.failureFocusedNotice && observed.retryFocusedHost &&
        observed.failurePreservedFocus && observed.retryPreservedFocus,
      `Unexpected focus on asynchronous ${label} failure or Retry: ${JSON.stringify({ tabFailure, widgetFailure })}`,
    );
  }
  const beforeUnloadDetails = await count(page, "detailsDisposed");
  const beforeUnloadPanels = await count(page, "panelsDisposed");
  await toggleFixture(page, false);
  await unavailable.waitFor();
  await details.waitFor({ state: "detached" });
  const afterUnloadDetails = await count(page, "detailsDisposed");
  const afterUnloadPanels = await count(page, "panelsDisposed");
  expect(
    afterUnloadDetails === beforeUnloadDetails + 1,
    "Unloading did not dispose the mounted details widget",
  );
  expect(
    afterUnloadPanels === beforeUnloadPanels + 1,
    "Unloading did not dispose the mounted tab",
  );

  // Check focus restoration separately so the stock details popover can own focus above.
  if (
    await page.locator('[data-thread-details-panel="popover"]:visible').count()
  )
    await page.keyboard.press("Escape");
  await toggleFixture(page, true);
  await note.waitFor();
  await note.focus();
  await toggleFixture(page, false);
  await unavailable.waitFor();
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
    serverThreads: [local, other, paired],
    details: {
      first: firstDetails,
      updated: secondDetails,
      paired: pairedDetails,
      updateCounts: [updatesBefore, updated],
      disposedOnNavigation,
      beforeUnload: beforeUnloadDetails,
      afterUnload: afterUnloadDetails,
    },
    panels: {
      first: firstPanel,
      returned: returnedPanel,
      labels,
      disposedOnNavigation: disposedPanels,
      beforeUnload: beforeUnloadPanels,
      afterUnload: afterUnloadPanels,
    },
    typing,
    failures: { tab: tabFailure, widget: widgetFailure },
    focusedNotice,
    screenshots: [localShot, pluginShot, pairedShot, unavailableShot],
  };
}
