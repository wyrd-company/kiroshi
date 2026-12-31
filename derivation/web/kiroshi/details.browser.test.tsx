import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import { setKiroshiDefinitions } from "./registry-store.ts";
import { budget, choose, details } from "./details.fixture.tsx";

afterEach(() => setKiroshiDefinitions([]));

it("gives custom content both stock edges and removes all space when it empties, including shadow DOM", async () => {
  const custom = document.createElement("div");
  const shadow = document.createElement("div");
  await using screen = await details(
    ({ element }) => { element.append(custom); },
    ({ element }) => { element.attachShadow({ mode: "open" }).append(shadow); },
  );
  const region = screen.container.querySelector<HTMLElement>("[data-kiroshi-details-widgets]")!;
  const stock = screen.getByTestId("workspace").element();
  const inset = parseFloat(getComputedStyle(stock).paddingLeft) + stock.clientLeft;
  const { left, right } = stock.getBoundingClientRect();
  expect(region.offsetHeight).toBe(0);
  for (const node of [custom, shadow]) {
    node.textContent = "Ready";
    const { left: start, right: end } = node.getBoundingClientRect();
    expect([start, end]).toEqual([left + inset, right - inset]);
  }
  await vi.waitFor(() => expect([...region.children].map((block) => getComputedStyle(block).borderTopWidth)).toEqual(["1px", "1px"]));
  custom.replaceChildren();
  shadow.replaceChildren();
  await vi.waitFor(() => expect(region.offsetHeight).toBe(0));
});

it("aligns both ends of a long disclosure, preserves its value and turns only its last arrow", async () => {
  const name = "A very long name for the storefront and its checkout";
  await using screen = await details(budget(name));
  const stock = screen.getByTestId("workspace").element();
  const row = screen.getByRole("button", { name: /very long/u }).element() as HTMLElement;
  const label = row.querySelector<HTMLElement>("[title]")!;
  const arrow = row.lastElementChild!;
  const box = (node: Element) => {
    const { left, right, height } = node.getBoundingClientRect();
    return [left, right, height];
  };
  expect(box(row)).toEqual(box(stock));
  expect(box(row.firstElementChild!)).toEqual(box(stock.firstElementChild!));
  expect(label.title).toBe(name);
  expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
  expect(arrow.getBoundingClientRect().right).toBe(stock.getBoundingClientRect().right - stock.clientLeft - parseFloat(getComputedStyle(stock).paddingRight));
  expect(row.ariaExpanded).toBe("false");
  expect(getComputedStyle(arrow).rotate).toBe("-90deg");
  row.focus();
  await userEvent.keyboard("{Enter}");
  expect(row.ariaExpanded).toBe("true");
  await expect.element(screen.getByText("Resets Friday at noon")).toBeVisible();
  await vi.waitFor(() => expect(getComputedStyle(arrow).rotate).toBe("0deg"));
});

it("opens a stock menu, keeps its arrow down and returns focus on Escape", async () => {
  await using screen = await details(choose);
  const trigger = screen.container.querySelector<HTMLElement>("[aria-haspopup=menu]")!;
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const item = page.getByRole("menuitem", { name: "Billing" });
  await expect.element(item).toBeVisible();
  expect(trigger.ariaExpanded).toBe("true");
  expect(getComputedStyle(trigger.lastElementChild!).rotate).toBe("none");
  await userEvent.keyboard("{Escape}");
  await expect.element(item).not.toBeInTheDocument();
  expect(trigger.ariaExpanded).toBe("false");
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  await userEvent.keyboard("{Enter}{ArrowDown}{Enter}");
  await expect.element(screen.getByText(/Billing|Upkeep/u)).toBeVisible();
});

it("restores focus from a popup, closes on disposal and ignores a stale opener", async () => {
  let open!: () => void;
  const field = document.createElement("input");
  await using screen = await details(({ element, host }) => {
    open = () => host.parts!.popup(action, field);
    const action = host.parts!.iconButton("Find budget", "<svg/>", () => open());
    element.append(action);
  });
  const action = screen.getByRole("button", { name: "Find budget" });
  await action.click();
  await vi.waitFor(() => expect(document.activeElement).toBe(field));
  await userEvent.keyboard("{Escape}");
  await expect.element(action).toHaveFocus();
  await action.click();
  await vi.waitFor(() => expect(field.isConnected).toBe(true));
  setKiroshiDefinitions([]);
  await expect.element(action).not.toBeInTheDocument();
  open();
  await vi.waitFor(() => expect(field.isConnected).toBe(false));
});

it("insets the host's loading notice and collapses the block when a slow mount draws nothing", async () => {
  const ready = Promise.withResolvers<void>();
  await using screen = await details(() => ready.promise);
  const notice = screen.getByRole("status").element();
  const stock = screen.getByTestId("workspace").element();
  expect(notice.getBoundingClientRect().left).toBe(stock.firstElementChild!.getBoundingClientRect().left);
  ready.resolve();
  await expect.element(screen.getByRole("status")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(screen.container.querySelector<HTMLElement>("[data-kiroshi-details-widgets]")!.offsetHeight).toBe(0));
});

it("keeps a retry action separate from the text and operable by keyboard", async () => {
  await using screen = await details(budget("Checkout", true));
  const retry = screen.getByRole("button", { name: "Try again" }).element() as HTMLButtonElement;
  expect(retry.title).toBe("Try again");
  expect(retry.parentElement!.closest("button")).toBeNull();
  retry.focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByText("Checkout")).toBeVisible();
});
