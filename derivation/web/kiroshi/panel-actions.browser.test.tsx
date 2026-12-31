import "../../index.css";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { RightPanelTabs, type RightPanelTabsProps } from "../../components/RightPanelTabs";
import { kiroshiPanelSurface } from "./panel-storage";
import { getKiroshiRegistry, setKiroshiDefinitions } from "./registry-store";

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6 3h12v18l-6-4-6 4z"/></svg>';
const bookmarks = kiroshiPanelSurface("example", "links", "Bookmarks");
const diff = { kind: "diff", id: "diff" } as const;

function panel(overrides: Partial<RightPanelTabsProps>) {
  const noop = () => {};
  return <RightPanelTabs
    mode="inline" keybindings={[]} environmentId={null} surfaces={[]} activeSurfaceId={null}
    getShortcutContext={() => ({ terminalFocus: false, terminalOpen: false, previewFocus: false, previewOpen: false, isWeb: true, isDesktop: false })}
    pendingSurfaceIds={new Set()} previewSessions={{}} desktopByTabId={{}} terminalLabelsById={new Map()}
    onActivate={noop} onCloseSurface={noop} onCloseSelectedSurfaces={noop} onCloseOtherSurfaces={noop}
    onCloseSurfacesToRight={noop} onCloseAllSurfaces={noop} onCopyFilePath={noop}
    onAddBrowser={noop} onAddBrowserInProfile={noop} onAddTerminal={noop} onAddDiff={noop}
    onAddFiles={noop} onAddPullRequest={noop} onAddPullRequests={noop} onAddDevice={noop}
    browserAvailable terminalAvailable diffAvailable filesAvailable pullRequestAvailable pullRequestsAvailable deviceAvailable
    {...overrides}
  >{null}</RightPanelTabs>;
}

afterEach(() => {
  document.documentElement.classList.remove("dark");
  setKiroshiDefinitions([]);
});

function metrics(row: Element) {
  const svg = row.querySelector("svg")!;
  const { height, left } = row.getBoundingClientRect();
  const box = svg.getBoundingClientRect();
  const style = getComputedStyle(row);
  const image = getComputedStyle(svg);
  return [height, box.left - left, box.width, box.height, style.gap, style.padding, style.fontSize, style.color, image.color, image.opacity];
}

it.each(["dark", "light"])("matches stock rows, menu items and tabs in %s", async (theme) => {
  await page.viewport(1440, 900);
  document.documentElement.classList.toggle("dark", theme === "dark");
  setKiroshiDefinitions([{ source: "example", definition: {
    pluginId: "example", contractVersion: "1.4",
    contributions: [{ point: "right-panel-tab", id: "links", title: "Bookmarks", icon, letter: "k", mount() {} }],
  } }]);
  const open = vi.fn();
  const kiroshiTabs = getKiroshiRegistry().contributions("right-panel-tab").map((tab) => ({
    id: tab.qualifiedId, title: tab.title, icon: tab.icon, letter: tab.letter, open,
  }));
  await using screen = await render(panel({ kiroshiTabs }));
  const button = (name: RegExp) => screen.getByRole("button", { name }).element();
  const row = button(/^Bookmarks/);
  expect(row.querySelector("kbd")?.textContent).toBe("K");
  expect(metrics(row)).toEqual(metrics(button(/^Terminal/)));
  expect(row.parentElement?.nextElementSibling).toBeNull();
  const field = document.createElement("input");
  screen.container.append(field);
  field.focus();
  await userEvent.keyboard("k");
  expect(field.value).toBe("k");
  expect(open).not.toHaveBeenCalled();
  field.remove();
  await userEvent.keyboard("k");
  expect(open).toHaveBeenCalledTimes(1);
  await userEvent.click(button(/Add panel surface/));
  const item = (name: RegExp) => page.getByRole("menuitem", { name });
  await expect.element(item(/^Bookmarks/)).toBeVisible();
  expect(metrics(item(/^Bookmarks/).element())).toEqual(metrics(item(/^Terminal/).element()));
  await userEvent.keyboard("k");
  expect(open).toHaveBeenCalledTimes(2);
  await screen.rerender(panel({ kiroshiTabs, surfaces: [{ id: "files", kind: "files" }, diff, bookmarks], activeSurfaceId: "files" }));
  await userEvent.hover(button(/Add panel surface/));
  const close = button(/^Close Bookmarks/);
  const tab = (node: Element) => node.closest("[data-active-tab]")!;
  expect(metrics(tab(close))).toEqual(metrics(tab(button(/^Close Diff/))));
  expect(getComputedStyle(close.querySelector("svg")!).maskImage).toContain("data:image/svg+xml");
});

it("reserves even disabled stock letters and gives the first plugin its requested letter", async () => {
  const open = vi.fn();
  const browser = vi.fn();
  const kiroshiTabs = ["b", "d", "K", "k", undefined].map((letter, index) => ({
    letter, id: String(index), title: "Tool " + index, icon: undefined, open: () => open(index),
  }));
  await using screen = await render(panel({ kiroshiTabs, diffAvailable: false, onAddBrowser: browser }));
  const tools = screen.getByRole("button", { name: /^Tool/ }).elements();
  expect(tools.map((row) => row.querySelector("kbd")?.textContent)).toEqual([undefined, undefined, "K", undefined, undefined]);
  await userEvent.keyboard("{Shift>}k{/Shift}bdk");
  expect(browser).toHaveBeenCalledTimes(1);
  expect(open.mock.calls).toEqual([[2]]);
});
