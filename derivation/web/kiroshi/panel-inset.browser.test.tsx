// Puts a plugin's surface beside T3 Code's Linked items and compares where their rows begin and end.
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../../index.css";
import { render } from "../../../test/render";
import { ThreadPullRequestsPanel } from "../../components/pullRequest/ThreadPullRequestsPanel";
import type { MountContext } from "../frontend-extensions/index.ts";
import { kiroshiPanelSurface } from "./panel-storage.ts";
import { setKiroshiDefinitions } from "./registry-store.ts";
import { KiroshiPanelSlot, useKiroshiPanelViews } from "./ThreadContributions.tsx";

const linked = vi.hoisted(() => ({
  thread: {
    projectId: "shop", issues: [],
    pullRequests: [{
      host: "github.com", repository: "example/shop", number: 12, url: "https://github.com/example/shop/pull/12",
      source: "manual", linkedAt: "2026-12-01T10:00:00.000Z", snapshot: null, stack: null,
    }],
  },
  configs: new Map([["studio", { environment: { capabilities: {} } }]]),
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...await original(), useQuietThreadShell: () => linked.thread as never, useServerConfigs: () => linked.configs as never, useProjects: () => [],
}));

const thread = { environmentId: "studio", threadId: "shipping" } as never;
const surface = kiroshiPanelSurface("example", "list", "Example");
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>';

function Surface() {
  const { attach, views } = useKiroshiPanelViews(document, thread, null, true, [surface] as never, surface.id);
  return <><KiroshiPanelSlot attach={attach} />{views}</>;
}

afterEach(() => {
  setKiroshiDefinitions([]);
  document.documentElement.classList.remove("dark");
});

it.each([1280, 390].flatMap((width) => ["dark", "light"].map((theme) => [width, theme] as const)))("lines rows up with Linked items at %i px in %s", async (width, theme) => {
  await page.viewport(width, 700);
  document.documentElement.classList.toggle("dark", theme === "dark");
  setKiroshiDefinitions([{ source: "example", definition: { pluginId: "example", contractVersion: "1.4", contributions: [{
    point: "right-panel-tab", id: "list", title: "Example",
    mount({ element, host }: MountContext<"right-panel-tab">) {
      const more = document.createElement("div");
      more.textContent = "Opened yesterday";
      element.append(
        host.parts!.row({ icon, label: "Preview of the payment step", href: "https://preview.example.com/pay" }),
        host.parts!.row({ icon, label: "Test report", details: more, expanded: true }),
      );
    },
  }] } }]);
  await using screen = await render(
    <div data-testid="picture" className="grid gap-4 bg-background text-foreground" style={{ gridTemplateColumns: width === 390 ? "minmax(0,1fr)" : "360px 360px" }}>
      <div data-testid="stock" className="h-60"><ThreadPullRequestsPanel threadRef={thread} /></div>
      <div data-testid="plugin" className="flex h-60 flex-col"><Surface /></div>
    </div>,
  );
  await expect.element(screen.getByText("Preview of the payment step")).toBeVisible();
  const stock = screen.getByTestId("stock").element(), plugin = screen.getByTestId("plugin").element();
  await vi.waitFor(() => expect(stock.querySelector("[class*='group/pr-row'] a")).not.toBeNull());
  const from = (root: Element, node: Element) => {
    const { left, right } = node.getBoundingClientRect(), edge = root.getBoundingClientRect();
    return { start: left - edge.left, end: edge.right - right };
  };
  const theirs = stock.querySelector("[class*='group/pr-row']")!, ours = plugin.querySelector("a")!;
  expect(from(plugin, ours)).toEqual(from(stock, theirs));
  expect(from(plugin, ours)).toEqual({ start: 6, end: 6 });
  expect(from(plugin, ours.firstElementChild!).start).toBe(from(stock, theirs.querySelector("svg")!).start);
  expect(from(plugin, ours.lastElementChild!).start).toBe(from(stock, theirs.querySelector("a")!).start);
  // What a row opens stands beneath its text.
  const [label, details] = [screen.getByText("Test report"), screen.getByText("Opened yesterday")].map((node) => node.element());
  expect(from(plugin, details!).start).toBe(from(plugin, label!).start);
  if (import.meta.env.VITE_KIROSHI_PICTURES) await page.getByTestId("picture").screenshot({ path: `./pictures/panel-inset-${width}-${theme}.png` });
});
