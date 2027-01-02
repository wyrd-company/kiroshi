import type * as Context from "effect/Context";
import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import "../../components/ChatView";
import { PullRequestDetailCrumbs } from "../../components/pullRequest/PullRequestDetailCrumbs";
import { PullRequestRow } from "../../components/pullRequest/PullRequestRow";
import { threadWithHistory, type FakeDriver } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import type { FrontendPluginDefinition, LinkMenuScope, ThreadHoverWidgetHost } from "../frontend-extensions/index.ts";
import { openTeamApp } from "../sidebar/app.fixture.ts";
import { getKiroshiActivation } from "./activation.ts";
import { ConversationScope } from "./ConversationPlaces.tsx";
import { LinkMenus } from "./ConversationMenus.tsx";
import { setKiroshiDefinitions } from "./registry-store.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../sidebar/team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const svg = (path: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
const bookmarkIcon = svg("M6 3h12v18l-6-4-6 4Z");
const budgetIcon = svg("M11 3a9 9 0 1 0 10 10H11ZM15 3v6h6a9 9 0 0 0-6-6Z");
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const picked = vi.fn();

// ---- The popup of a thread in the sidebar

const BUDGETS: Record<string, { value: string; tone?: "warning" | "error" }> = {
  shipping: { value: "Checkout · 64% used" },
  address: { value: "Payments · 94% used", tone: "warning" },
  refunds: { value: "Refunds · no money left", tone: "error" },
};
const SAVED: Record<string, string> = { shipping: "3 saved" };
type Draw = Extract<FrontendPluginDefinition["contributions"][number], { point: "thread-hover-widget" }>["mount"];
const hoverPlugin = (pluginId: string, title: string, mount: Draw) => ({
  pluginId, contractVersion: "1.5", contributions: [{ point: "thread-hover-widget", id: "hover", title, mount }],
}) satisfies FrontendPluginDefinition;
const budgets = hoverPlugin("example.budget", "Budget", ({ element, scope, host }) => {
  const budget = BUDGETS[scope.thread.threadId];
  if (budget) element.append(host.parts!.hoverRow!({ icon: budgetIcon, label: "Budget", ...budget }));
});
const bookmarks = hoverPlugin("example.bookmarks", "Bookmarks", ({ element, scope, host }) => {
  const value = SAVED[scope.thread.threadId];
  if (value) element.append(host.parts!.hoverRow!({ icon: bookmarkIcon, label: "Bookmarks", value }));
});
const register = (...plugins: readonly FrontendPluginDefinition[]) =>
  setKiroshiDefinitions(plugins.map((definition) => ({ source: definition.pluginId, definition })));

const TITLES = { shipping: "Shipping step before payment", address: "Address form validation", dates: "Update the date library" } as const;
const threadRow = (id: keyof typeof TITLES) => page.getByText(TITLES[id], { exact: true }).first();
const popup = () => document.querySelector<HTMLElement>('[data-slot="tooltip-popup"][data-open]');
const section = () => popup()?.querySelector<HTMLElement>("[data-kiroshi-hover-widgets]") ?? null;
/** The popup is over the thread's row, and its opening has ended. */
async function rest(id: keyof typeof TITLES) {
  await threadRow(id).hover();
  await vi.waitFor(() => expect(popup()?.textContent).toContain(TITLES[id]), { timeout: 3000 });
  await vi.waitFor(() => expect(popup()!.getAnimations().filter(({ playState }) => playState === "running")).toEqual([]));
  return popup()!;
}
async function leave() {
  await commands.resetPointer();
  await vi.waitFor(() => expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull(), { timeout: 3000 });
}

it("adds the plugins' lines after T3 Code's in the popup of a thread, and nothing for a thread without any", async () => {
  await using _app = await openTeamApp();
  const stock = (await rest("dates")).offsetHeight;
  expect(section()).toBeNull();
  await leave();

  register(budgets, bookmarks);
  const filled = await rest("shipping");
  const rows = [...filled.querySelectorAll<HTMLElement>("[data-kiroshi-hover-row]")];
  expect(rows.map((row) => [...row.children].map((part) => part.textContent).filter(Boolean))).toEqual([["Bookmarks", "3 saved"], ["Budget", "Checkout · 64% used"]]);
  // One line above both, and the distance, height and icon of the lines above it.
  expect(getComputedStyle(section()!).borderTopWidth).toBe("1px");
  const line = filled.querySelector<HTMLElement>("[data-slot=tooltip-viewport] .grid > div:has(svg, img)")!;
  const [first, second] = rows.map((row) => row.getBoundingClientRect());
  expect(second!.top - first!.bottom).toBe(6);
  expect(first!.height).toBe(line.getBoundingClientRect().height);
  expect(rows[0]!.firstElementChild!.getBoundingClientRect().left).toBe(line.firstElementChild!.getBoundingClientRect().left);
  expect(rows[0]!.firstElementChild!.getBoundingClientRect().width).toBe(12);
  expect(rows[0]!.children[1]!.getBoundingClientRect().left).toBe(line.children[1]!.getBoundingClientRect().left);

  // From row to row in the one popup.
  await rest("address");
  expect(section()!.textContent).toBe("BudgetPayments · 94% used");
  expect(getComputedStyle(section()!.querySelector("[data-kiroshi-hover-row]")!).color).not.toBe(getComputedStyle(section()!).color);
  const empty = await rest("dates");
  expect(section()!.offsetHeight).toBe(0);
  expect(empty.offsetHeight).toBe(stock);
});

it("has what a plugin knows in the first picture of the popup and does not move after it", async () => {
  await using _app = await openTeamApp({ plugins: [budgets, bookmarks] });
  const heights = new Map<string, Set<number>>();
  let running = true;
  const sample = () => {
    const card = popup();
    if (card) {
      const id = Object.entries(TITLES).find(([, title]) => card.textContent.includes(title))?.[0] ?? card.textContent;
      heights.set(id, (heights.get(id) ?? new Set()).add(card.offsetHeight));
    }
    if (running) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
  for (const id of ["dates", "shipping", "address", "shipping", "dates"] as const) await rest(id);
  running = false;
  expect([...heights.keys()].sort()).toEqual(["address", "dates", "shipping"]);
  for (const [id, seen] of heights) expect(seen.size, id).toBe(1);
  expect([...heights.get("shipping")!][0]).toBeGreaterThan([...heights.get("dates")!][0]!);
});

it("asks a backend only for the thread the pointer rests on, and ends the view when the popup closes", async () => {
  const mounted: { id: string; signal: AbortSignal; host: ThreadHoverWidgetHost }[] = [];
  const asked: string[] = [];
  const errors = vi.spyOn(console, "error");
  const slow = hoverPlugin("example.slow", "Slow", async ({ element, scope, host, signal }) => {
    const id = scope.thread.threadId;
    mounted.push({ id, signal, host });
    await host.afterRest();
    asked.push(id);
    await wait(100);
    element.append(host.parts!.hoverRow!({ label: "Budget", value: "28% used" }));
  });
  await using _app = await openTeamApp({ plugins: [slow] });
  const stock = (await rest("dates")).offsetHeight;
  await expect.poll(() => section()?.textContent).toBe("Budget28% used");
  expect(popup()!.offsetHeight).toBeGreaterThan(stock);
  asked.length = 0;
  await threadRow("shipping").hover();
  await vi.waitFor(() => expect(mounted.at(-1)!.id).toBe("shipping"), { interval: 5 });
  // Nothing says that something is still to come.
  expect(section()!.offsetHeight).toBe(0);
  await threadRow("address").hover();
  await vi.waitFor(() => expect(asked).toEqual(["address"]));
  const passed = mounted.find(({ id }) => id === "shipping")!;
  expect(passed.signal.aborted).toBe(true);
  await expect(passed.host.afterRest()).rejects.toMatchObject({ name: "AbortError" });
  await expect.poll(() => section()?.textContent).toBe("Budget28% used");

  // The popup keeps its size while it fades out, with the view already over.
  const card = popup()!;
  const height = card.offsetHeight;
  const last = mounted.at(-1)!;
  await commands.resetPointer();
  await vi.waitFor(() => expect(card.hasAttribute("data-closed")).toBe(true), { interval: 5 });
  await vi.waitFor(() => expect(last.signal.aborted).toBe(true), { interval: 5 });
  if (card.isConnected) expect(card.offsetHeight).toBe(height);
  expect(errors.mock.calls.filter(([message]) => String(message).startsWith("Kiroshi"))).toEqual([]);
});

it("follows Where it shows, and leaves nothing where a widget fails", async () => {
  const failing = hoverPlugin("example.failing", "Failing", ({ host }) => host.reportError("Could not read."));
  await using _app = await openTeamApp({ plugins: [budgets, bookmarks, failing] });
  await rest("shipping");
  expect(section()!.textContent).toBe("Bookmarks3 savedBudgetCheckout · 64% used");
  const activation = getKiroshiActivation();
  activation.hideContribution("example.bookmarks/hover");
  await expect.poll(() => section()?.textContent).toBe("BudgetCheckout · 64% used");
  activation.hideContribution("example.budget/hover");
  await expect.poll(() => section()?.offsetHeight).toBe(0);
  activation.showContribution("example.budget/hover");
  activation.showContribution("example.bookmarks/hover");
  await expect.poll(() => section()?.textContent).toBe("Bookmarks3 savedBudgetCheckout · 64% used");
  register({ ...budgets, contributions: [{ ...budgets.contributions[0]!, startsHidden: true }] });
  activation.resetContributionVisibility(["example.budget/hover"]);
  await expect.poll(() => section()).toBeNull();
});

// ---- The right-click menu of a link

const ANSWER = "Read [the checklist](https://docs.example.com/release), review [the change](https://github.com/acme/storefront/pull/12), and look at [orders.ts](src/orders.ts:42:7) and [hosts](/etc/hosts).";
const scopes: LinkMenuScope[] = [];
const linkPlugin = {
  pluginId: "example.bookmarks",
  contractVersion: "1.5",
  contributions: [{
    point: "link-menu", id: "links", title: "Link menu",
    items({ scope, signal }) {
      scopes.push(scope);
      if (scope.link.kind === "file") return [{ title: "Pin file in thread", run() { picked(scope, signal.aborted); } }];
      if (scope.thread === null) return [];
      return [
        { title: "Add bookmark", icon: bookmarkIcon, run() { picked(scope, signal.aborted); } },
        { title: "Add to list", items: [{ title: "Release", checked: true, run() { picked("Release"); } }] },
      ];
    },
  }],
} satisfies FrontendPluginDefinition;

function history() {
  const thread = threadWithHistory("shipping", 1);
  const answer = thread.items[1]!;
  if (answer.type !== "assistant_message") throw new Error("Expected an assistant message");
  return { shipping: { runs: thread.runs, items: [thread.items[0]!, { ...answer, text: ANSWER }] } };
}
const link = (name: string) => page.getByRole("region", { name: "Conversation" }).getByRole("link", { name });
const entry = (name: string) => page.getByRole("menuitem", { name, exact: true });
/** The open menu from top to bottom, with a line for a separator. */
const menu = () => [...document.querySelectorAll('[role=menu] :is([role^=menuitem], [role=separator])')].map((node) => node.role === "separator" ? "—" : node.textContent.trim());
async function openMenu(name: string) {
  await link(name).click({ button: "right" });
  await vi.waitFor(() => expect(menu().length).toBeGreaterThan(0));
  return menu();
}
const closeMenu = async () => {
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(menu()).toEqual([]));
};

it("adds entries after T3 Code's own for the link that was clicked, and keeps the stock menu without any", async () => {
  await using _app = await openTeamApp({ histories: history() });
  await expect.element(link("the checklist")).toBeVisible();
  const links = ["the checklist", "the change", "orders.ts · L42:C7", "hosts"];
  const stock: Record<string, string[]> = {};
  for (const name of links) {
    stock[name] = await openMenu(name);
    await closeMenu();
  }
  const signInSignal = new AbortController().signal;
  setKiroshiDefinitions([{ source: "links", definition: linkPlugin, signInSignal }]);
  scopes.length = 0;
  picked.mockClear();
  const own = ["—", "Add bookmark", "Add to list"];
  for (const [name, added] of [["the checklist", own], ["the change", own], ["orders.ts · L42:C7", ["—", "Pin file in thread"]], ["hosts", []]] as const) {
    expect(await openMenu(name), name).toEqual([...stock[name]!, ...added]);
    await closeMenu();
  }
  const where = { thread: { environmentId: "environment-render", threadId: "shipping" }, project: { environmentId: "environment-render", projectId: "project-render" }, isServerThread: true };
  // A plugin hears nothing about the file outside the workspace.
  expect(scopes).toEqual([
    { ...where, link: { kind: "web", url: "https://docs.example.com/release", text: "the checklist" } },
    { ...where, link: { kind: "web", url: "https://github.com/acme/storefront/pull/12", text: "the change" } },
    { ...where, link: { kind: "file", path: "src/orders.ts", line: 42, column: 7, text: "orders.ts · L42:C7" } },
  ]);
  await openMenu("the checklist");
  await entry("Add bookmark").click();
  await vi.waitFor(() => expect(picked).toHaveBeenCalledWith(scopes.at(-1), false));
  await openMenu("the checklist");
  await entry("Add to list").hover();
  await page.getByRole("menuitemradio", { name: "Release" }).or(page.getByRole("menuitemcheckbox", { name: "Release" })).click();
  await vi.waitFor(() => expect(picked).toHaveBeenLastCalledWith("Release"));

  const activation = getKiroshiActivation();
  activation.hideContribution("example.bookmarks/links");
  expect(await openMenu("the checklist")).toEqual(stock["the checklist"]);
  await closeMenu();
  activation.showContribution("example.bookmarks/links");
  expect(await openMenu("the checklist")).toEqual([...stock["the checklist"]!, ...own]);
  await closeMenu();
  register({ ...linkPlugin, contributions: [{ ...linkPlugin.contributions[0]!, items: () => { throw new Error("broken"); } }] });
  expect(await openMenu("the checklist")).toEqual(stock["the checklist"]);
  await closeMenu();
});

it("gives a link on a plugin's page no thread", async () => {
  const pages = { pluginId: "example.page", contractVersion: "1.5", contributions: [{ point: "sidebar-page", id: "page", title: "Releases", icon: bookmarkIcon,
    mount({ element, host }) { element.append(host.parts!.row({ label: "Release notes", href: "https://docs.example.com/notes" })); } }] } satisfies FrontendPluginDefinition;
  await using _app = await openTeamApp({ plugins: [linkPlugin, pages] });
  await page.getByRole("link", { name: "Releases" }).or(page.getByRole("button", { name: "Releases" })).first().click();
  scopes.length = 0;
  await page.getByText("Release notes", { exact: true }).click({ button: "right" });
  await vi.waitFor(() => expect(menu()).toContain("Copy Link"));
  expect(menu()).not.toContain("—");
  expect(scopes).toEqual([{ link: { kind: "web", url: "https://docs.example.com/notes", text: "Release notes" }, thread: null, project: null, isServerThread: false }]);
  await closeMenu();
});

it("adds entries to the number of a pull request, with the thread only in a conversation", async () => {
  register(linkPlugin);
  const pullRequest = { url: "https://github.com/acme/storefront/pull/12", provider: "github", number: 12, repository: "acme/storefront", title: "Ship it", state: "open", labels: [], host: "github.com", environmentId: "studio", projectId: "shop" };
  await using screen = await render(
    <>
      <ConversationScope environmentId="studio" threadId="shipping" projectId="shop" isServerThread composerRef={createRef()}>
        <PullRequestDetailCrumbs detail={pullRequest} threadRef={null} toneClassName="" condensed={false} repositoryUrl={null} openOnHostText="Open on GitHub" onBack={undefined} />
      </ConversationScope>
      <LinkMenus scope={null}>
        <PullRequestRow entry={pullRequest as never} selected={false} showProjectTitle={false} showProvider={false} onSelect={() => {}} hostActions={new Set()} onActed={() => {}} />
      </LinkMenus>
    </>,
  );
  const stock = ["Copy link", "Open on GitHub"];
  scopes.length = 0;
  await screen.getByRole("button", { name: "Open pull request #12 on host" }).first().click({ button: "right" });
  await vi.waitFor(() => expect(menu()).toEqual([...stock, "—", "Add bookmark", "Add to list"]));
  await closeMenu();
  await screen.getByText("#12", { exact: true }).last().click({ button: "right" });
  await vi.waitFor(() => expect(menu()).toEqual(stock));
  await closeMenu();
  const link = { kind: "web", url: pullRequest.url, text: "#12" };
  expect(scopes).toEqual([
    { link, thread: { environmentId: "studio", threadId: "shipping" }, project: { environmentId: "studio", projectId: "shop" }, isServerThread: true },
    { link, thread: null, project: null, isServerThread: false },
  ]);
  setKiroshiDefinitions([]);
});

// ---- Pictures of both places, with and without plugins

it.runIf(import.meta.env.VITE_KIROSHI_PICTURES).each(["dark", "light"])("pictures both places in %s", { timeout: 100_000 }, async (theme) => {
  const root = document.documentElement;
  using _theme = { [Symbol.dispose]() { root.classList.remove("dark"); } };
  root.classList.toggle("dark", theme === "dark");
  await using _app = await openTeamApp({ histories: history(), width: 1000, height: 620 });
  const snap = async (name: string) => {
    await wait(350);
    await page.screenshot({ path: `./pictures/places-${theme}-${name}.png` });
  };
  for (const state of ["without", "with"]) {
    if (state === "with") register(budgets, { ...linkPlugin, contributions: [...bookmarks.contributions, ...linkPlugin.contributions] });
    for (const id of ["shipping", "address", "dates"] as const) {
      await rest(id);
      await snap(`hover-${state}-${id}`);
    }
    await leave();
    for (const [name, file] of [["the checklist", "web"], ["the change", "pull-request"], ["orders.ts · L42:C7", "file"], ["hosts", "outside"]] as const) {
      const entries = await openMenu(name);
      expect(entries.includes("—")).toBe(state === "with" && file !== "outside");
      await snap(`link-${state}-${file}`);
      await closeMenu();
    }
  }
  // A long text on both sides is cut, and the popup stays as wide as T3 Code's.
  register(hoverPlugin("example.long", "Long", ({ element, host }) => {
    element.append(host.parts!.hoverRow!({ icon: budgetIcon, label: "Storefront release budget of the whole team", value: "Checkout and payments · 64% used since Monday" }), host.parts!.hoverRow!({ label: "No icon and no value" }));
  }));
  const card = await rest("shipping");
  expect(card.offsetWidth).toBeLessThanOrEqual(320);
  expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  await snap("hover-long");
  await leave();
});
