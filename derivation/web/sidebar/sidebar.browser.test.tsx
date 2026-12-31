// What plugins add to the sidebar, in the whole app: pages in the stock row of icons, and thread fields
// in the stock filter menu. It runs with upstream's browser suite.
import type * as Context from "effect/Context";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { useThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { ENVIRONMENT_ID, type FakeDriver } from "../../../test/fakeEnvironment";
import type { FieldContext, FieldValue, FrontendPluginDefinition, ThreadRef } from "../frontend-extensions/index.ts";
import { getKiroshiActivation } from "../host/activation.ts";
import { setKiroshiDefinitions } from "../host/registry-store.ts";
import { openTeamApp } from "./app.fixture.ts";
import { expectFooter, footer, icon, icons, names, STOCK_ICONS } from "./footer.fixture.ts";
import { useFieldView } from "./fields.tsx";
import { RELEASES, TEAM, teamExample } from "./team.fixture.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const VIEW_KEY = "kiroshi:thread-fields:v1";
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>';
const thread = (id: string) => `/${ENVIRONMENT_ID}/${id}`;
const places = () => icons().slice(0, STOCK_ICONS.length).map((button) => button.getBoundingClientRect()).map(({ left, width }) => [left, width]);
const filterButton = () => page.getByRole("combobox", { name: /^Projects/u });
const section = (name: string) => page.getByRole("button", { name, exact: true });
/** The chip below the search. Its name goes on with what it filters by, as the stock chip's does. */
const chip = (field: string) => page.getByRole("button", { name: new RegExp(`^${field}: Show all`, "u") });
const tick = (name: string) => page.getByRole("checkbox", { name, exact: true });
/** The titles of the listed threads and the headings of field groups, from top to bottom. */
const list = () =>
  [...document.querySelectorAll<HTMLElement>("[data-kiroshi-field-group], [data-thread-item]")].map((item) =>
    item.dataset.kiroshiFieldGroup === undefined ? TEAM.find(({ id }) => item.dataset.threadItem!.endsWith(id))!.id : `# ${item.innerText.replaceAll("\n", " ")}`);
const shelf = (name: string) => document.querySelector<HTMLElement>(`[data-testid="sidebar-${name}-header"]`)?.innerText.replaceAll("\n", " ");
const onRow = (id: string) => document.querySelector<HTMLElement>(`[data-thread-item$="${id}"] [data-kiroshi-field]`)?.title;

const plugin = (pluginId: string, contributions: readonly unknown[], contractVersion = "1.0") => ({ pluginId, contractVersion, contributions }) as FrontendPluginDefinition;
const pageOf = (id: string, title: string, extra: object = {}) => ({ point: "sidebar-page", id, title, mount: ({ element }: { element: HTMLElement }) => void element.append(`The ${title} page`), ...extra });
/** `onRun` gets what makes the field read its values again, and what makes it fail. */
const field = (extra: object, valueOf: (thread: ThreadRef) => FieldValue, onRun: (readAgain: () => void, fail: () => void) => void = () => {}) => ({
  point: "thread-field", id: "field", title: "Reviewer", valueType: "text", capabilities: ["display", "group", "filter"], ...extra,
  observe({ threads, sink }: FieldContext) {
    let listed = threads;
    const show = () => sink.set(listed.map((entry) => ({ thread: entry, value: valueOf(entry) })));
    show();
    onRun(show, () => sink.fail("No answer from the tracker."));
    return {
      update(next: readonly ThreadRef[]) {
        listed = next;
        show();
      },
    };
  },
});
const ticks = (group: string) => page.getByRole("group", { name: group }).getByRole("checkbox").elements().map((box) => `${box.getAttribute("aria-checked") === "true" ? "x" : "-"} ${box.closest("label")!.textContent}`);
const dot = () => (filterButton().element() as HTMLElement).querySelector(".bg-warning");
const setSidebarWidth = (width: number) => document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!.style.setProperty("--sidebar-width", `${width}px`);

beforeEach(() => {
  localStorage.removeItem(VIEW_KEY);
});

describe("without a plugin that uses them", () => {
  it("leaves the icon row, the filter menu and the storage to T3 Code", async () => {
    await using _app = await openTeamApp({ plugins: [plugin("widgets", [{ point: "sidebar-widget", id: "hello", title: "Hello", mount: ({ element }: { element: HTMLElement }) => void element.append("Hello") }])] });
    await expectFooter();
    expect(page.getByText("Hello").elements()).toHaveLength(0);
    await filterButton().click();
    await expect.element(page.getByRole("combobox", { name: "Search projects" })).toBeVisible();
    // With one environment, the stock menu has no section below its projects.
    expect(document.querySelectorAll('[data-slot="combobox-popup"] [aria-expanded]:not([role="combobox"])')).toHaveLength(0);
    expect(document.querySelector("[data-kiroshi-field-menu], [data-kiroshi-page-item], [data-kiroshi-field-filters], [data-kiroshi-field]")).toBeNull();
    expect(localStorage.getItem(VIEW_KEY)).toBeNull();
  });
});

it.each(["dark", "light"])("puts legacy plugins beside stock details items in %s", async (theme) => {
  const retired = vi.fn();
  const plugins = [{
    pluginId: "issues", contractVersion: "1.3", contributions: [
      { point: "sidebar-widget", id: "recent", title: "Recent issues", mount: retired },
      { point: "thread-details-widget", id: "linked", title: "Issue Links", mount: ({ element }: { element: HTMLElement }) => void element.append("Issue 42") },
    ],
  }, {
    pluginId: "bookmarks", contractVersion: "1.4", contributions: [
      { point: "thread-details-widget", id: "pins", title: "Bookmarks", startsHidden: true, mount: vi.fn() },
    ],
  }];
  await using _app = await openTeamApp({ plugins, width: 1600, height: 1000 });
  document.documentElement.classList.toggle("dark", theme === "dark");
  const issue = page.getByText("Issue 42");
  await expect.element(issue).toBeVisible();
  expect(retired).not.toHaveBeenCalled();
  const card = issue.element().closest("[data-thread-details-card]")!;
  expect(card.querySelector("button[aria-label='Hide Issue Links']")).toBeNull();
  const picture = async (node: Element, name: string) => {
    if (!import.meta.env.VITE_KIROSHI_PICTURES) return;
    node.setAttribute("data-testid", name);
    await page.getByTestId(name).screenshot({ path: `./pictures/${name}-${theme}.png` });
  };
  await picture(card, "details");
  await issue.click({ button: "right" });
  const item = page.getByRole("menuitemcheckbox", { name: "Issue Links" });
  await expect.element(item).toBeChecked();
  await expect.element(page.getByRole("menuitemcheckbox", { name: "Bookmarks" })).not.toBeChecked();
  const metrics = (element: Element) => {
    const { fontSize, lineHeight, paddingInlineStart, columnGap, height } = getComputedStyle(element);
    return { fontSize, lineHeight, paddingInlineStart, columnGap, height };
  };
  expect(metrics(item.element())).toEqual(metrics(page.getByRole("menuitemcheckbox", { name: "Environment" }).element()));
  const reset = page.getByRole("menuitem", { name: "Reset to default" });
  const pins = page.getByRole("menuitemcheckbox", { name: "Bookmarks" });
  const activation = getKiroshiActivation();
  activation.hideContribution("issues/other");
  await expect.element(reset).toHaveAttribute("aria-disabled", "true");
  await picture(item.element().closest('[role="menu"]')!, "menu");
  await item.click();
  await expect.element(issue).not.toBeInTheDocument();
  await expect.element(reset).not.toHaveAttribute("aria-disabled", "true");
  await pins.click();
  await expect.element(pins).toBeChecked();
  await picture(item.element().closest('[role="menu"]')!, "reset");
  await reset.click();
  await expect.element(issue).toBeVisible();
  await issue.click({ button: "right" });
  await expect.element(pins).not.toBeChecked();
  await expect.element(reset).toHaveAttribute("aria-disabled", "true");
  expect(activation.isContributionHidden("issues/other")).toBe(true);
  await pins.click();
  await expect.element(reset).not.toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitemcheckbox", { name: "Environment" }).click();
  await reset.click();
  await issue.click({ button: "right" });
  await expect.element(page.getByRole("menuitemcheckbox", { name: "Environment" })).toBeChecked();
  await expect.element(reset).toHaveAttribute("aria-disabled", "true");
  expect(activation.getState().shownContributions).not.toContain("bookmarks/pins");
  activation.showContribution("issues/other");
  document.documentElement.classList.remove("dark");
});

describe("a plugin's page", () => {
  it("opens from the icon row and only from there, and leaves to the last thread", async () => {
    await using app = await openTeamApp({ plugins: [teamExample().definition] });
    await expect.element(icon("Releases")).toBeVisible();
    await expectFooter("Releases");
    expect([...document.querySelectorAll('[data-sidebar="sidebar"] *')].filter((node) => node.children.length === 0 && node.textContent === "Releases")).toEqual([]);
    const button = icon("Releases").element() as HTMLElement;
    // It takes its size and color from the stock rules, as the icon beside it does.
    const drawn = button.querySelector("svg")!;
    const beside = icons()[0]!.querySelector("svg")!;
    expect([drawn.getBoundingClientRect().width, getComputedStyle(drawn).color]).toEqual([beside.getBoundingClientRect().width, getComputedStyle(beside).color]);
    expect(getComputedStyle(drawn).backgroundColor).toBe(getComputedStyle(drawn).color);
    expect(getComputedStyle(drawn).maskImage).toContain("data:image/svg+xml");

    await icon("Releases").hover();
    await expect.element(page.getByRole("tooltip").or(page.getByText("Releases", { exact: true }))).toBeVisible();
    await expect.element(icon("Releases")).not.toHaveAttribute("aria-current");
    await icon("Releases").click();
    await expect.element(page.getByText("Spring: 3 threads")).toBeVisible();
    expect(app.router.state.location.pathname).toBe("/kiroshi/example.releases/plan");
    // The row stays, unlike on a stock page such as Pull requests.
    await expectFooter("Releases");
    await expect.element(icon("Releases")).toHaveAttribute("aria-current", "page");
    await expect.element(icon("Releases")).toHaveAttribute("data-active", "true");

    await icon("Releases").click();
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(thread("shipping")));
    await expect.element(icon("Releases")).not.toHaveAttribute("aria-current");
  });

  it("returns to the last thread from a stock page that was opened over it", async () => {
    await using app = await openTeamApp({ plugins: [teamExample().definition], at: "invoice" });
    await icon("Releases").click();
    await icon("Pull requests").click();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(thread("invoice")));
  });

  it("gets a general icon when it was written before pages had one", async () => {
    await using _app = await openTeamApp({ plugins: [plugin("older", [pageOf("board", "Board")])] });
    await expect.element(icon("Board")).toBeVisible();
    expect(icon("Board").element().querySelector("svg.lucide-blocks")).not.toBeNull();
    await icon("Board").click();
    await expect.element(page.getByText("The Board page")).toBeVisible();
  });

  it("goes into one menu with the others that do not fit, and moves no stock icon", async () => {
    await using app = await openTeamApp();
    await expectFooter();
    const stock = places();
    const titles = Array.from({ length: 6 }, (_, index) => `Page ${index + 1}`);
    setKiroshiDefinitions([{ source: "many", definition: plugin("many", titles.map((title, index) => pageOf(`p-${index}`, title, { order: index }))) }]);
    await expect.element(icon("Kiroshi plugins")).toBeVisible();
    expect(places()).toEqual(stock);
    await expectFooter("Page 1", "Kiroshi plugins");
    expect(footer().scrollWidth).toBeLessThanOrEqual(footer().clientWidth);

    await icon("Kiroshi plugins").click();
    const menu = page.getByRole("menu");
    expect(menu.getByRole("menuitem").elements().map((item) => item.textContent)).toEqual(titles.slice(1));
    await menu.getByRole("menuitem", { name: "Page 5" }).click();
    await expect.element(page.getByText("The Page 5 page")).toBeVisible();
    await expect.element(icon("Kiroshi plugins")).toHaveAttribute("data-active", "true");
    expect(places()).toEqual(stock);
    await icon("Kiroshi plugins").click();
    await expect.element(menu.getByRole("menuitem", { name: "Page 5" })).toHaveAttribute("aria-current", "page");
    await menu.getByRole("menuitem", { name: "Page 5" }).click();
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(thread("shipping")));
  });

  it("shows as many as fit when the sidebar changes its width", async () => {
    await using _app = await openTeamApp({ plugins: [plugin("many", Array.from({ length: 4 }, (_, index) => pageOf(`p-${index}`, `Page ${index + 1}`)))] });
    const shown = async (width: number, expected: readonly string[]) => {
      setSidebarWidth(width);
      await expectFooter(...expected);
      expect(footer().scrollWidth).toBeLessThanOrEqual(footer().clientWidth);
    };
    await shown(420, ["Page 1", "Page 2", "Page 3", "Page 4"]);
    await shown(300, ["Page 1", "Page 2", "Kiroshi plugins"]);
    await shown(208, ["Kiroshi plugins"]);
    await shown(420, ["Page 1", "Page 2", "Page 3", "Page 4"]);
  });

  it("takes the keyboard's focus along into the menu's button, and back", async () => {
    await using _app = await openTeamApp({ plugins: [plugin("many", Array.from({ length: 4 }, (_, index) => pageOf(`p-${index}`, `Page ${index + 1}`)))] });
    setSidebarWidth(420);
    await expect.element(icon("Page 4")).toBeVisible();
    (icon("Page 4").element() as HTMLElement).focus();
    setSidebarWidth(208);
    await expect.element(icon("Kiroshi plugins")).toHaveFocus();
    setSidebarWidth(420);
    await expect.element(icon("Page 4")).toHaveFocus();

    setSidebarWidth(208);
    await expect.element(icon("Kiroshi plugins")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menu")).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Page 1" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("menuitem", { name: "Page 2" })).toHaveFocus();
    setSidebarWidth(420);
    await expect.element(icon("Page 2")).toHaveFocus();
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

    // The menu's own button stands for the first page in it. Focus that is elsewhere stays there.
    setSidebarWidth(300);
    await expect.element(icon("Kiroshi plugins")).toBeVisible();
    (icon("Kiroshi plugins").element() as HTMLElement).focus();
    setSidebarWidth(420);
    await expect.element(icon("Page 3")).toHaveFocus();
    (icon("Settings").element() as HTMLElement).focus();
    setSidebarWidth(208);
    await expect.element(icon("Kiroshi plugins")).toBeVisible();
    await expect.element(icon("Settings")).toHaveFocus();
  });

  it("makes room for what T3 Code adds to the row, and keeps its undo button in reach", async () => {
    await using _app = await openTeamApp({ plugins: [plugin("two", [pageOf("one", "One"), pageOf("two", "Two")])] });
    await expectFooter("One", "Two");
    useThreadUndoNotice.setState({ notice: { action: "Settled", count: 1 } as never });
    const undo = page.getByRole("button", { name: /undo/iu });
    await expect.element(undo).toBeVisible();
    expect(names().slice(0, STOCK_ICONS.length + 2)).toEqual([...STOCK_ICONS, "One", "Two"]);
    const { left, right } = undo.element().getBoundingClientRect();
    expect([right - left >= 16, right <= footer().getBoundingClientRect().right]).toEqual([true, true]);
    useThreadUndoNotice.setState({ notice: null });

    // Stands in for the stock warnings and updates, which come and go at the end of the row.
    const warning = document.createElement("li");
    warning.style.cssText = "flex-shrink: 0; margin-inline-start: auto; inline-size: 48px; block-size: 32px";
    const before = places();
    footer().append(warning);
    await vi.waitFor(() => expect(names().slice(STOCK_ICONS.length, STOCK_ICONS.length + 1)).toEqual(["Kiroshi plugins"]));
    expect(places()).toEqual(before);
    warning.remove();
    // The undo notice may still fade out behind them.
    await vi.waitFor(() => expect(names().slice(STOCK_ICONS.length, STOCK_ICONS.length + 2)).toEqual(["One", "Two"]));
  });

  it("closes the sidebar on a phone, both ways", async () => {
    await using app = await openTeamApp({ plugins: [teamExample().definition], width: 390, height: 844 });
    const toggle = page.getByRole("button", { name: "Toggle main sidebar" }).first();
    await toggle.click();
    await icon("Releases").click();
    await expect.element(page.getByText("Spring: 3 threads")).toBeVisible();
    await vi.waitFor(() => expect(document.querySelector('[data-mobile="true"]:not([data-closed])')).toBeNull());
    // The page leaves the button that opens the sidebar its place.
    expect(page.getByRole("heading", { level: 1 }).element().getBoundingClientRect().top).toBeGreaterThanOrEqual(toggle.element().getBoundingClientRect().bottom);
    await toggle.click();
    await expect.element(icon("Releases")).toHaveAttribute("aria-current", "page");
    await icon("Releases").click();
    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe(thread("shipping")));
    await vi.waitFor(() => expect(document.querySelector('[data-mobile="true"]:not([data-closed])')).toBeNull());
  });
});

describe("a plugin's field in the filter menu", () => {
  it("filters together with a project, and everything stock counts the same threads", async () => {
    await using _app = await openTeamApp({ plugins: [teamExample().definition] });
    await vi.waitFor(() => expect(list()).toHaveLength(4));
    expect([shelf("working"), shelf("settled")]).toEqual(["Working 2", "Settled 2"]);
    await filterButton().click();
    // The sections stand below the projects, each closed, with grouping last.
    expect(page.getByRole("button", { expanded: false }).elements().map((button) => button.textContent).slice(-3)).toEqual(["All releases", "All types of work", "Not grouped"]);
    await section("Release: All releases").click();
    expect(page.getByRole("group", { name: "Release" }).getByRole("checkbox").elements().map((box) => box.closest("label")!.textContent)).toEqual(["All releases", "Spring", "Invoices", "Unplanned", "Show the release on each thread"]);
    await tick("Unplanned").click();
    await expect.element(section("Release: 2 releases")).toBeVisible();
    await vi.waitFor(() => expect(list()).toEqual(["shipping", "address", "invoice"]));
    // Their shelves are closed, and still count.
    expect([shelf("working"), shelf("settled")]).toEqual(["Working 1", "Settled 2"]);

    await page.getByRole("option", { name: "billing" }).click();
    await vi.waitFor(() => expect(list()).toEqual(["invoice"]));
    expect([shelf("working"), shelf("settled")]).toEqual(["Working 1", "Settled 1"]);
    await expect.element(filterButton()).toHaveAttribute("aria-label", "Projects: billing · Release: 2 releases");
    await expect.element(page.getByRole("button", { name: /^Show all projects/u })).toBeVisible();
    await expect.element(chip("Release")).toHaveTextContent("Release: Show all releasesSpring, Invoices");

    await chip("Release").click();
    await expect.element(chip("Release")).not.toBeInTheDocument();
    await expect.element(filterButton()).toHaveAttribute("aria-label", "Projects: billing");
    expect(list()).toEqual(["invoice"]);
  });

  it("shows on the button as a stock filter does, and one press clears it", async () => {
    await using _app = await openTeamApp({ plugins: [teamExample().definition] });
    expect(dot()).toBeNull();
    await filterButton().click();
    await section("Release: All releases").click();
    // All of them off, then one on: only its threads.
    await tick("All releases").click();
    await expect.element(section("Release: No releases")).toBeVisible();
    await expect.element(page.getByRole("status").getByText("No threads found")).toBeVisible();
    await tick("Spring").click();
    await vi.waitFor(() => expect(list()).toEqual(["shipping", "address"]));
    await expect.element(tick("All releases")).toHaveAttribute("aria-checked", "mixed");
    await userEvent.keyboard("{Escape}");
    expect(dot()).not.toBeNull();
    await expect.element(filterButton()).toHaveAttribute("aria-label", "Projects · Release: Spring");

    useThreadSelectionStore.getState().toggleThread(`${ENVIRONMENT_ID}:shipping` as never);
    (chip("Release").element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(list()).toHaveLength(4));
    expect(dot()).toBeNull();
    await expect.element(filterButton()).toHaveFocus();
    expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);
  });

  it("finds only what the filter leaves, and asks the plugin about no more threads than it needs", async () => {
    const example = teamExample();
    await using _app = await openTeamApp({ plugins: [example.definition] });
    await vi.waitFor(() => expect(example.threads("release")).toHaveLength(4));
    await filterButton().click();
    await section("Release: All releases").click();
    await tick("Spring").click();
    // The closed shelves count, so the plugin is asked about their threads too.
    await vi.waitFor(() => expect(example.threads("release")).toHaveLength(TEAM.length));
    expect(example.threads("work").length).toBeLessThan(TEAM.length);
    await userEvent.keyboard("{Escape}");
    await page.getByRole("combobox", { name: "Search threads" }).fill("export");
    await expect.element(page.getByRole("option", { name: /Invoice PDF export/u })).toBeVisible();
    await page.getByRole("combobox", { name: "Search threads" }).fill("address");
    await expect.element(page.getByRole("option", { name: /Invoice PDF export/u })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /Address form validation/u })).not.toBeInTheDocument();
  });

  it("follows choices that change while the window is open", async () => {
    const example = teamExample();
    await using _app = await openTeamApp({ plugins: [example.definition] });
    await filterButton().click();
    await section("Release: All releases").click();
    await tick("Unplanned").click();
    await vi.waitFor(() => expect(list()).toHaveLength(3));
    example.setReleases([{ value: "summer", label: "Summer" }, ...RELEASES.map((release) => (release.value === "spring" ? { ...release, label: "Spring fair" } : release))]);
    await expect.element(tick("Summer")).toBeChecked();
    await expect.element(tick("Spring fair")).toBeChecked();
    await expect.element(tick("Unplanned")).not.toBeChecked();
    example.assign("release", "address", "summer");
    await vi.waitFor(() => expect(onRow("address")).toBe("Release · Summer"));
    expect(list()).toEqual(["shipping", "address", "invoice"]);
    // A release that is gone leaves its threads without one.
    example.assign("release", "address", null);
    await expect.element(tick("None")).toBeChecked();
    await tick("None").click();
    await vi.waitFor(() => expect(list()).toEqual(["shipping", "invoice"]));
  });

  it("forgets the filter on a choice that the plugin takes away", async () => {
    const example = teamExample();
    await using _app = await openTeamApp({ plugins: [example.definition] });
    await filterButton().click();
    await section("Release: All releases").click();
    await tick("Spring").click();
    await expect.element(chip("Release")).toBeVisible();
    for (const id of ["shipping", "address", "coupons"]) example.assign("release", id, "none");
    // No thread has it now, and it is still a choice.
    await expect.element(chip("Release")).toBeVisible();
    expect(dot()).not.toBeNull();
    example.setReleases(RELEASES.slice(1));
    await expect.element(chip("Release")).not.toBeInTheDocument();
    expect(dot()).toBeNull();
    example.setReleases(RELEASES);
    example.assign("release", "shipping", "spring");
    await expect.element(tick("Spring")).toBeChecked();
    await expect.element(tick("All releases")).toBeChecked();
    await vi.waitFor(() => expect(list()).toHaveLength(4));
    await expect.element(chip("Release")).not.toBeInTheDocument();
  });

  it("shows a filter from before until the plugin has said what the choices are, and then applies it", async () => {
    let say = () => {};
    const slow = { point: "thread-field", id: "release", title: "Release", icon: ICON, singular: "release", plural: "releases", valueType: "choice", choices: [{ value: "none", label: "Unplanned" }], capabilities: ["filter"], observe({ threads, sink }: FieldContext) {
      let listed = threads;
      const show = () => sink.set(listed.map((entry) => ({ thread: entry, value: ["shipping", "address"].includes(entry.threadId) ? "spring" : "none" })));
      let isReady = false;
      say = () => {
        isReady = true;
        sink.setChoices!(RELEASES);
        show();
      };
      return { update: (next: readonly ThreadRef[]) => { listed = next; if (isReady) show(); } };
    } };
    useFieldView.setState({ leftOut: { "slow/release": ["spring"] } });
    await using _app = await openTeamApp({ plugins: [plugin("slow", [slow], "1.3")] });
    await expect.element(chip("Release")).toBeVisible();
    expect(dot()).not.toBeNull();
    expect(list()).toHaveLength(4);
    say();
    await vi.waitFor(() => expect(list()).toEqual(["dates", "invoice"]));
    await expect.element(chip("Release")).toHaveTextContent("Release: Show all releasesInvoices, Unplanned");
  });

  it("names the field of a section that shows one choice", async () => {
    const twin = plugin("twin", [field({ title: "Branch", icon: ICON, singular: "branch", plural: "branches" }, ({ threadId }) => (threadId === "shipping" ? "Spring" : "Main"))], "1.3");
    useFieldView.setState({ leftOut: { "example.releases/release": ["invoices", "none"], "twin/field": ["Main"] } });
    await using _app = await openTeamApp({ plugins: [teamExample().definition, twin] });
    await expect.element(filterButton()).toHaveAttribute("aria-label", "Projects · Release: Spring · Branch: Spring");
    await filterButton().click();
    await expect.element(section("Release: Spring")).toHaveTextContent("Spring");
    await expect.element(section("Branch: Spring")).toHaveTextContent("Spring");
    await expect.element(section("Spring")).not.toBeInTheDocument();
  });

  it("begins every name with the field's title, also where two fields count the same things", async () => {
    const reviewer = (id: string, title: string, offset: number) => field({ id, title, icon: ICON, singular: "reviewer", plural: "reviewers" }, ({ threadId }) => ["Ana", "Ben", "Cleo"][(TEAM.findIndex((entry) => entry.id === threadId) + offset) % 3]!);
    useFieldView.setState({ leftOut: { "review/backup": ["Ana"], "review/primary": ["Ben"] } });
    await using _app = await openTeamApp({ plugins: [plugin("review", [reviewer("backup", "Backup reviewer", 1), reviewer("primary", "Primary reviewer", 0)], "1.3")] });
    await expect.element(filterButton()).toHaveAttribute("aria-label", "Projects · Backup reviewer: 2 reviewers · Primary reviewer: 2 reviewers");
    await expect.element(chip("Backup reviewer")).toHaveAccessibleName("Backup reviewer: Show all reviewers Ben, Cleo");
    await expect.element(chip("Primary reviewer")).toHaveAccessibleName("Primary reviewer: Show all reviewers Ana, Cleo");
    await filterButton().click();
    await expect.element(section("Backup reviewer: 2 reviewers")).toHaveTextContent("2 reviewers");
    await expect.element(section("Primary reviewer: 2 reviewers")).toHaveTextContent("2 reviewers");
    await page.getByRole("group", { name: "Primary reviewer" }).getByRole("checkbox", { name: "All reviewers" }).click();
    await expect.element(section("Primary reviewer: All reviewers")).toHaveTextContent("All reviewers");
  });

  it("groups by any field that can, above the stock shelves", async () => {
    await using _app = await openTeamApp({ plugins: [teamExample().definition] });
    await filterButton().click();
    await section("Not grouped").click();
    expect(page.getByRole("radio").elements().map((radio) => radio.closest("label")!.textContent)).toEqual(["Not grouped", "By release", "By type of work"]);
    await page.getByRole("radio", { name: "By release" }).click();
    await expect.element(section("Grouped by release")).toBeVisible();
    // The threads at work are in their groups, so their shelf is not there, and the heading says what the rows would repeat.
    await vi.waitFor(() => expect(list().filter((item) => item.startsWith("#"))).toEqual(["# Spring 2", "# Invoices 2", "# Unplanned 2"]));
    expect(list().slice(0, 3)).toEqual(["# Spring 2", "shipping", "address"]);
    expect([shelf("working"), shelf("settled"), onRow("shipping")]).toEqual([undefined, "Settled 2", undefined]);

    await page.getByRole("radio", { name: "By type of work" }).click();
    await vi.waitFor(() => expect(list().filter((item) => item.startsWith("#"))).toEqual(["# Feature 2", "# Fix 2", "# Upkeep 2"]));
    expect(onRow("shipping")).toBe("Release · Spring");
    await page.getByRole("radio", { name: "Not grouped" }).click();
    await vi.waitFor(() => expect(list()).toHaveLength(4));
    expect(shelf("working")).toBe("Working 2");
  });

  it("groups and filters where T3 Code lists threads in project folders and in groups of the user", async () => {
    const together = { group: { id: "launch", name: "Launch" } } as never;
    const threads = TEAM.map((entry) => (entry.id === "shipping" || entry.id === "invoice" ? { ...entry, shell: together } : entry));
    await using _app = await openTeamApp({ plugins: [teamExample().definition], threads, settings: { threadGroupsEnabled: true } });
    await expect.element(page.getByText("Launch")).toBeVisible();
    useFieldView.setState({ groupBy: "example.releases/release" });
    await vi.waitFor(() => expect(list().filter((item) => item.startsWith("#"))).toEqual(["# Spring 2", "# Invoices 2", "# Unplanned 2"]));
    await expect.element(page.getByText("Launch")).not.toBeInTheDocument();
    // Each thread is there once.
    expect(list().filter((item) => !item.startsWith("#")).toSorted()).toEqual(["address", "dates", "guide", "invoice", "refunds", "shipping"]);

    __setClientSettingsForTests({ ...getClientSettings(), boringSidebarEnabled: true });
    await vi.waitFor(() => expect(list()[0]).toBe("# Spring 2"));
    useFieldView.setState({ leftOut: { "example.releases/release": ["none"] }, groupBy: null });
    await vi.waitFor(() => expect(list().toSorted()).toEqual(["address", "invoice", "refunds", "shipping"]));
    await expect.element(page.getByRole("button", { name: /^docs/u })).not.toBeInTheDocument();
  });

  it("shows search results in the same groups", async () => {
    await using _app = await openTeamApp({ plugins: [teamExample().definition] });
    useFieldView.setState({ groupBy: "example.releases/work" });
    await page.getByRole("combobox", { name: "Search threads" }).fill("export");
    await expect.element(page.getByRole("option", { name: /Ledger export/u })).toBeVisible();
    const results = [...document.querySelectorAll<HTMLElement>('[data-kiroshi-field-group], [role="option"]')].map((item) => item.dataset.kiroshiFieldGroup ?? item.getAttribute("aria-label")!.split(",")[0]);
    expect(results).toEqual(['value:"feature"', expect.stringContaining("Invoice PDF export"), 'value:"upkeep"', expect.stringContaining("Ledger export for March")]);
  });

  it("is reached and used from the keyboard", async () => {
    await using _app = await openTeamApp({ plugins: [teamExample().definition] });
    (filterButton().element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("combobox", { name: "Search projects" })).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(section("Release: All releases")).toHaveFocus();
    await userEvent.keyboard("{Enter}{Tab}{Tab}{Tab}");
    await expect.element(tick("Invoices")).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect.element(section("Release: 2 releases")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(filterButton()).toHaveFocus();
  });

  it("moves through the groups with the keyboard in the order they are shown", async () => {
    await using _app = await openTeamApp({ plugins: [teamExample().definition] });
    useFieldView.setState({ groupBy: "example.releases/release" });
    await vi.waitFor(() => expect(list()[0]).toBe("# Spring 2"));
    const rows = [...document.querySelectorAll<HTMLElement>("[data-sidebar-row]")].filter((row) => row.closest("[data-thread-item]"));
    rows[0]!.focus();
    for (const row of rows.slice(1)) {
      await userEvent.keyboard("{ArrowDown}");
      expect(document.activeElement).toBe(row);
    }
  });

  it("shows one field on each row, the one the user chooses", async () => {
    const other = plugin("review", [field({ order: 5 }, ({ threadId }) => (threadId === "shipping" ? "Ana" : null)), field({ id: "size", title: "Changed files", order: 6, valueType: "number", capabilities: ["display", "filter"] }, () => 1200)]);
    await using _app = await openTeamApp({ plugins: [teamExample().definition, other] });
    await vi.waitFor(() => expect(onRow("shipping")).toBe("Release · Spring"));
    expect(document.querySelectorAll('[data-thread-item$="shipping"] [data-kiroshi-field]')).toHaveLength(1);
    await filterButton().click();
    await section("Reviewer").click();
    await tick("Show the Reviewer on each thread").click();
    await vi.waitFor(() => expect(onRow("shipping")).toBe("Reviewer · Ana"));
    expect(onRow("address")).toBeUndefined();
    // A number has no section, so its tick stands at the end of the menu.
    await expect.element(section("Changed files")).not.toBeInTheDocument();
    await tick("Show the Changed files on each thread").click();
    await vi.waitFor(() => expect(onRow("shipping")).toBe("Changed files · 1,200"));
    await expect.element(tick("Show the Reviewer on each thread")).not.toBeChecked();
    await tick("Show the Changed files on each thread").click();
    await vi.waitFor(() => expect(onRow("shipping")).toBeUndefined());
  });

  it("keeps what the user chose for the next window", async () => {
    {
      await using _app = await openTeamApp({ plugins: [teamExample().definition] });
      await filterButton().click();
      await section("Release: All releases").click();
      await tick("Invoices").click();
      await vi.waitFor(() => expect(JSON.parse(localStorage.getItem(VIEW_KEY)!).state.leftOut).toEqual({ "example.releases/release": ["invoices"] }));
    }
    localStorage.setItem(VIEW_KEY, JSON.stringify({ state: { leftOut: { "example.releases/release": ["invoices", "none"] }, groupBy: null }, version: 0 }));
    await useFieldView.persist.rehydrate();
    await using _app = await openTeamApp({ plugins: [teamExample().definition] });
    await vi.waitFor(() => expect(list()).toEqual(["shipping", "address"]));
    // Something else under the key counts as nothing chosen.
    useFieldView.setState(useFieldView.getInitialState(), true);
    localStorage.setItem(VIEW_KEY, JSON.stringify({ state: { leftOut: "everything", groupBy: 3 }, version: 0 }));
    await useFieldView.persist.rehydrate();
    await vi.waitFor(() => expect(list()).toHaveLength(4));
  });
});

describe("a field written before fields said how they are shown", () => {
  const reviewers: Record<string, string> = { shipping: "Ana", address: "Ben", refunds: "Ana" };
  const older = (extra: object = {}) => plugin("older", [field(extra, ({ threadId }) => reviewers[threadId] ?? null)], "1.1");

  it("keeps its filter, with the values its threads have, its group and its place on the rows", async () => {
    await using _app = await openTeamApp({ plugins: [older()] });
    await vi.waitFor(() => expect(onRow("shipping")).toBe("Reviewer · Ana"));
    await filterButton().click();
    await section("Reviewer").click();
    expect(page.getByRole("group", { name: "Reviewer" }).getByRole("checkbox").elements().map((box) => box.closest("label")!.textContent)).toEqual(["All", "Ana", "Ben", "None", "Show the Reviewer on each thread"]);
    await tick("None").click();
    await expect.element(section("Reviewer: 2 of 3")).toBeVisible();
    await vi.waitFor(() => expect(list()).toEqual(["shipping", "address"]));
    expect(shelf("working")).toBe("Working 1");
    await tick("Ben").click();
    await expect.element(chip("Reviewer")).toHaveTextContent("Reviewer: Show allAna");
    await chip("Reviewer").click();
    await filterButton().click();
    await section("Not grouped").click();
    await page.getByRole("radio", { name: "By Reviewer" }).click();
    await vi.waitFor(() => expect(list().filter((item) => item.startsWith("#"))).toEqual(["# Ana 2", "# Ben 1", "# None 3"]));
  });

  it("keeps a filter in sight while no thread has what it leaves out", async () => {
    const people = new Map<string, string | null>([...Object.entries(reviewers), ["dates", null], ["invoice", null]]);
    let readAgain = () => {};
    await using _app = await openTeamApp({ plugins: [plugin("older", [field({}, ({ threadId }) => people.get(threadId) ?? null, (next) => (readAgain = next))])] });
    await filterButton().click();
    await section("Reviewer").click();
    await tick("Ana").click();
    await tick("None").click();
    await vi.waitFor(() => expect(list()).toEqual(["address"]));
    for (const { id } of TEAM) people.set(id, "Ben");
    readAgain();
    await vi.waitFor(() => expect(list()).toHaveLength(4));
    expect(ticks("Reviewer")).toEqual(["- All", "- Ana", "x Ben", "- None", "x Show the Reviewer on each thread"]);
    await expect.element(chip("Reviewer")).toHaveTextContent("Reviewer: Show allBen");
    expect(dot()).not.toBeNull();
    people.set("shipping", "Ana");
    people.set("dates", null);
    readAgain();
    await vi.waitFor(() => expect(list()).toEqual(["address", "invoice"]));
    await chip("Reviewer").click();
    await vi.waitFor(() => expect(list()).toHaveLength(4));
    expect(dot()).toBeNull();
  });

  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `many-${index}`, title: `Thread ${index}`, project: "storefront" }));

  it("counts 50 values without the choice for threads that have none", async () => {
    await using _app = await openTeamApp({ plugins: [plugin("older", [field({}, ({ threadId }) => (threadId === "many-50" ? null : threadId))])], threads: many(51), at: "many-0" });
    await vi.waitFor(() => expect(document.querySelectorAll("[data-kiroshi-field]")).toHaveLength(50));
    await filterButton().click();
    await section("Reviewer").click();
    expect(ticks("Reviewer")).toHaveLength(53);
    expect(ticks("Reviewer").at(-2)).toBe("x None");
  });

  it("keeps its section as it was when a filter is on and the values pass 50", async () => {
    let isMany = false;
    let readAgain = () => {};
    // In one update, Cleo and the threads without a value are gone, and 58 new values are there.
    const valueOf = ({ threadId }: ThreadRef) => {
      const index = Number(threadId.slice(5));
      return isMany && index > 1 ? threadId : ["Ana", "Ben", "Cleo", null][index % 4]!;
    };
    await using _app = await openTeamApp({ plugins: [plugin("older", [field({}, valueOf, (next) => (readAgain = next))])], threads: many(60), at: "many-1" });
    const rows = () => document.querySelectorAll("[data-thread-item]").length;
    await filterButton().click();
    await section("Reviewer").click();
    await tick("Ana").click();
    await expect.element(section("Reviewer: 3 of 4")).toBeVisible();
    await vi.waitFor(() => expect(rows()).toBe(45));
    isMany = true;
    readAgain();
    // Only the first thread still has Ana. The new values are not listed, and show.
    await vi.waitFor(() => expect(rows()).toBe(59));
    expect(ticks("Reviewer")).toEqual(["- All", "- Ana", "x Ben", "x Cleo", "x None", "x Show the Reviewer on each thread"]);
    await expect.element(section("Reviewer: 59 of 60")).toBeVisible();
    await expect.element(chip("Reviewer")).toHaveTextContent("Reviewer: Show allReviewer: 59 of 60");
    // What is listed can still be left out, and it stays listed when it is not.
    await tick("Cleo").click();
    await tick("Ben").click();
    await vi.waitFor(() => expect(rows()).toBe(58));
    await tick("Cleo").click();
    await tick("Ana").click();
    await vi.waitFor(() => expect(rows()).toBe(59));
    expect(ticks("Reviewer")).toEqual(["- All", "x Ana", "- Ben", "x Cleo", "x None", "x Show the Reviewer on each thread"]);
    await tick("All").click();
    await vi.waitFor(() => expect(rows()).toBe(60));
    await expect.element(page.getByRole("group", { name: "Reviewer" })).not.toBeInTheDocument();
    expect(dot()).toBeNull();
  });

  it("has no section for a text with more than 50 values", async () => {
    const threads = many(51);
    await using _app = await openTeamApp({ plugins: [plugin("older", [field({}, ({ threadId }) => threadId)])], threads, at: "many-0" });
    await vi.waitFor(() => expect(document.querySelectorAll("[data-kiroshi-field]")).toHaveLength(51));
    await filterButton().click();
    await expect.element(section("Not grouped")).toBeVisible();
    await expect.element(section("Reviewer")).not.toBeInTheDocument();
    await expect.element(tick("Show the Reviewer on each thread")).toBeChecked();
  });
});

describe("a field that stops working", () => {
  it("keeps the dot with the chip when it was the only one", async () => {
    let fail = () => {};
    await using _app = await openTeamApp({ plugins: [plugin("only", [field({}, ({ threadId }) => (threadId === "shipping" ? "Ana" : "Ben"), (_, next) => (fail = next))])] });
    await filterButton().click();
    await section("Reviewer").click();
    await tick("Ana").click();
    await vi.waitFor(() => expect(list()).toHaveLength(3));
    expect(dot()).not.toBeNull();
    fail();
    await vi.waitFor(() => expect(list()).toHaveLength(4));
    expect(document.querySelector("[data-kiroshi-field-menu]")).toBeNull();
    expect(dot()).not.toBeNull();
    await expect.element(filterButton()).toHaveAttribute("aria-label", "Projects · Reviewer");
    await expect.element(chip("Reviewer")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await chip("Reviewer").click();
    await expect.element(chip("Reviewer")).not.toBeInTheDocument();
    expect(dot()).toBeNull();
  });

  it("hides no thread, and keeps its filter in sight for when it is back", async () => {
    const example = teamExample();
    await using _app = await openTeamApp({ plugins: [example.definition] });
    useFieldView.setState({ leftOut: { "example.releases/release": ["invoices", "none"] }, groupBy: "example.releases/release" });
    await vi.waitFor(() => expect(list()[0]).toBe("# Spring 2"));
    example.fail("release", "The plan did not load.");
    await vi.waitFor(() => expect(list()).toHaveLength(4));
    await expect.element(chip("Release")).toHaveTextContent("Release: Show all releasesRelease");
    expect(dot()).not.toBeNull();
    await filterButton().click();
    await expect.element(section("Type of work: All types of work")).toBeVisible();
    expect(page.getByRole("button", { expanded: false }).elements().filter((button) => /release/iu.test(button.textContent!))).toEqual([]);
  });
});
