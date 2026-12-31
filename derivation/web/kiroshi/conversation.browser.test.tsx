import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import "../../components/ChatView";
import { type FakeDriver } from "../../../test/fakeEnvironment";
import type { FrontendPluginDefinition } from "../frontend-extensions/index.ts";
import { openTeamApp } from "../sidebar/app.fixture.ts";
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

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linejoin="round"><path d="M6 3h12v18l-6-4-6 4Z"/></svg>';
const picked = vi.fn();
const plugin = {
  pluginId: "example.links",
  contractVersion: "1.4",
  contributions: [
    { point: "message-action", id: "save", title: "Save message",
      mount({ element, host, scope: { message, thread } }) {
        const title = message.role === "assistant" ? "Save answer" : "Save question";
        element.append(host.parts!.iconButton(title, icon, () => picked(thread.threadId, message)));
      } },
    { point: "thread-header", id: "open", title: "Bookmarks",
      mount({ element, host }) { element.append(host.parts!.iconButton("Bookmarks", icon, () => picked("open"))); } },
    { point: "composer-below", id: "left", side: "left", title: "Budget",
      mount({ element }) { element.append("2 turns left"); } },
    { point: "composer-below", id: "right", side: "right", title: "Identity",
      mount({ element }) { element.append("Alex"); } },
    { point: "composer-above", id: "notice", title: "Notice",
      mount({ element }) { element.append("The next turn will use the team budget."); } },
  ],
} satisfies FrontendPluginDefinition;

const button = (name: string) => page.getByRole("button", { name, exact: true });
const box = (node: Element) => {
  const { width, height, y } = node.getBoundingClientRect();
  const { color, backgroundColor, borderRadius } = getComputedStyle(node);
  return { width, height, y, color, backgroundColor, borderRadius };
};

it("puts only applicable actions beside the stock buttons and removes empty mounts", async () => {
  await using _app = await openTeamApp({ plugins: [plugin] });
  await expect.element(button("Save answer")).toBeVisible();
  await expect.element(button("Save question")).toBeVisible();
  await expect.element(page.getByText("2 turns left")).toBeVisible();
  await expect.element(page.getByText("Alex")).toBeVisible();
  await expect.element(page.getByText("The next turn will use the team budget.")).toBeVisible();
  await expect.element(button("Bookmarks")).toBeVisible();
  for (const [name, stock] of [["Save answer", "Copy message"], ["Save question", "Copy message"], ["Bookmarks", "Toggle thread details panel"]] as const) {
    const action = button(name).element();
    const row = action.closest("[data-kiroshi-filled]")!.parentElement!;
    const other = (name === "Bookmarks" ? row.parentElement! : row).querySelector(`button[aria-label="${stock}"]`)!;
    expect(box(action)).toEqual(box(other));
    (action as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
  }
  expect(picked).toHaveBeenCalledWith("shipping", expect.objectContaining({ role: "user", text: "shipping: question 0" }));
  expect(picked).toHaveBeenCalledWith("shipping", expect.objectContaining({ role: "assistant", text: expect.stringContaining("Answer 0 for shipping") }));
  expect(picked).toHaveBeenCalledWith("open");
  setKiroshiDefinitions([{ source: "empty", definition: { ...plugin, contributions: plugin.contributions.map((item) => ({ ...item, mount() {} })) } }]);
  await vi.waitFor(() => expect(document.querySelector("[data-kiroshi-filled]")).toBeNull());
  const positions = () => [...document.querySelectorAll('button[aria-label="Copy message"], [data-panel-layout-controls], [data-slot="composer-host"]')].map(box);
  const empty = positions();
  setKiroshiDefinitions([]);
  await vi.waitFor(() => expect(document.querySelector("[data-kiroshi-contribution]")).toBeNull());
  expect(positions()).toEqual(empty);
});
