import { beforeEach, afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import { setKiroshiDefinitions } from "./registry-store.ts";
import { budget, center, choose, details, type DrawWidget } from "./details.fixture.tsx";

beforeEach(async () => { await page.viewport(1024, 720); });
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
  const arrow = row.lastElementChild!.firstElementChild!;
  const box = (node: Element) => {
    const { left, right, height } = node.getBoundingClientRect();
    return [left, right, height];
  };
  expect(box(row)).toEqual(box(stock));
  expect(box(row.firstElementChild!)).toEqual(box(stock.firstElementChild!));
  expect(label.title).toBe(name);
  expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
  const branch = screen.getByTestId("branch").element();
  expect(center(arrow)).toBe(center(branch.querySelector("[data-slot=select-icon] svg")!));
  expect(row.ariaExpanded).toBe("false");
  expect(getComputedStyle(arrow).rotate).toBe("-90deg");
  row.focus();
  await userEvent.keyboard("{Enter}");
  expect(row.ariaExpanded).toBe("true");
  const detailsText = screen.getByText("Resets Friday at noon");
  await expect.element(detailsText).toBeVisible();
  expect(detailsText.element().getBoundingClientRect().left).toBe(label.getBoundingClientRect().left);
  await vi.waitFor(() => expect(getComputedStyle(arrow).rotate).toBe("0deg"));
});

it("opens a stock menu, keeps its arrow down and returns focus on Escape", async () => {
  await using screen = await details(choose);
  const trigger = screen.container.querySelector<HTMLElement>("[aria-haspopup=menu]")!;
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  const item = page.getByRole("menuitemcheckbox", { name: "Billing" });
  await expect.element(item).toBeVisible();
  expect(trigger.ariaExpanded).toBe("true");
  expect(getComputedStyle(trigger.lastElementChild!.firstElementChild!).rotate).toBe("none");
  await vi.waitFor(() => expect(page.getByRole("menu").element().getBoundingClientRect().left).toBe(trigger.getBoundingClientRect().left));
  expect(getComputedStyle(item.element()).fontSize).toBe("14px");
  expect(item.element().getBoundingClientRect().height).toBe(28);
  await userEvent.keyboard("{Escape}");
  await expect.element(item).not.toBeInTheDocument();
  expect(trigger.ariaExpanded).toBe("false");
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  await userEvent.keyboard("{Enter}");
  await expect.element(item).toBeVisible();
  await page.getByRole("menuitem", { name: "Storefront" }).hover();
  const selected = page.getByRole("menuitemcheckbox", { name: "Checkout" });
  await expect.element(selected).toBeVisible();
  expect(selected.element().getAttribute("aria-checked")).toBe("true");
  await page.getByRole("menuitemcheckbox", { name: "Shipping" }).click();
  await expect.element(screen.getByText("Shipping")).toBeVisible();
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
  await using screen = await details(budget("Checkout", "error"));
  const retry = screen.getByRole("button", { name: "Try again" }).element() as HTMLButtonElement;
  expect(retry.title).toBe("Try again");
  expect(retry.parentElement!.closest("button")).toBeNull();
  expect(center(retry)).toBe(center(screen.getByTestId("branch").element().querySelector("[data-slot=select-icon] svg")!));
  const label = screen.getByText("Budget not saved");
  await label.hover();
  expect(getComputedStyle(label.element().parentElement!).backgroundColor).toBe("rgba(0, 0, 0, 0)");
  retry.focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByText("Checkout")).toBeVisible();
});

it("keeps a disclosure's action beside its primary button, before the arrow", async () => {
  await using screen = await details(budget("Checkout", "action"));
  const trigger = screen.getByRole("button", { name: "Checkout" });
  const action = screen.getByRole("button", { name: "Pin budget" });
  expect(trigger.element().parentElement).toBe(action.element().parentElement);
  expect(center(action.element())).toBeLessThan(center(trigger.element().lastElementChild!));
  await trigger.click();
  await expect.element(screen.getByText("Resets Friday at noon")).toBeVisible();
  await action.click();
  await expect.element(action).not.toBeInTheDocument();
});

it("toggles each overlay closed on a second pointer press on the anchor", async () => {
  await using screen = await details(choose, ({ element, host }) => {
    const anchor = host.parts!.row({ label: "Search", activate() { host.parts!.popup(anchor, document.createElement("input")); } });
    element.append(anchor);
  });
  for (const [name, role] of [["Choose budget", "menu"], ["Search", "textbox"]] as const) {
    const trigger = screen.getByRole("button", { name });
    await trigger.click();
    const overlay = page.getByRole(role);
    await expect.element(overlay).toBeVisible();
    if (role === "textbox") {
      const style = getComputedStyle(overlay.element());
      expect([style.fontSize, style.borderTopWidth, style.outlineStyle]).toEqual(["14px", "0px", "none"]);
    }
    await trigger.click();
    await expect.element(overlay).not.toBeInTheDocument();
  }
});

it("uses the semantic tone for the icon and the value or failure message", async () => {
  await using screen = await details(budget("Checkout", "warning"), budget("Checkout", "error"));
  const colors = ["Held until Fri", "Budget not saved"].map((title) => {
    const text = screen.getByText(title).element();
    const icon = text.parentElement!.firstElementChild!;
    const color = getComputedStyle(text).color;
    expect(getComputedStyle(icon).color).toBe(color);
    expect(color).not.toBe(getComputedStyle(text.parentElement!).color);
    return color;
  });
  expect(colors[0]).not.toBe(colors[1]);
});

it("aligns an icon button appended to a static row with the branch arrow", async () => {
  await using screen = await details(({ element, host }) => {
    const row = host.parts!.row({ label: "Not saved" });
    row.append(host.parts!.iconButton("Retry", "<svg/>", () => {}));
    element.append(row);
  });
  const retry = screen.getByRole("button", { name: "Retry" }).element();
  expect(center(retry)).toBe(center(screen.getByTestId("branch").element().querySelector("[data-slot=select-icon] svg")!));
});

it("opens a link row and openLink through T3 Code itself, and shows its menu for links", async () => {
  const address = "https://example.com/checkout";
  // T3 Code opens an empty tab and follows a link there. This one only notes the address.
  const opened: string[] = [];
  const open = vi.spyOn(window, "open").mockImplementation(() => {
    const tab = document.implementation.createHTMLDocument();
    tab.addEventListener("click", (event) => { event.preventDefault(); opened.push((event.target as HTMLAnchorElement).href); });
    return { document: tab } as unknown as Window;
  });
  let host!: Parameters<DrawWidget>[0]["host"];
  await using screen = await details((context) => {
    host = context.host;
    context.element.append(host.parts!.row({ label: "Checkout plan", href: address }));
  });
  host.openLink!(address);
  await vi.waitFor(() => expect(opened).toEqual([address]));
  await userEvent.click(screen.getByRole("link", { name: "Checkout plan" }), { button: "right" });
  await expect.element(page.getByText("Copy Link")).toBeVisible();
  await userEvent.click(page.getByText("Open in system browser"));
  await vi.waitFor(() => expect(opened).toEqual([address, address]));
  open.mockRestore();
});

it("leaves the focus where a menu's action put it, and gives it back to the anchor otherwise", async () => {
  let edit!: () => void;
  await using screen = await details(({ host, element }) => {
    const parts = host.parts!;
    const row = parts.row({ label: "Test report", menu: true, activate() {
      parts.menu(row, [{ title: "Edit", run: () => edit() }, { title: "Copy", run() {} }]);
    } });
    element.append(row);
  });
  const anchor = screen.getByRole("button", { name: "Test report" });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 400));
  for (const leave of ["{Escape}", "{ArrowDown}{ArrowDown}{Enter}"]) {
    await userEvent.click(anchor);
    await expect.element(page.getByRole("menuitem", { name: "Copy" })).toBeVisible();
    await userEvent.keyboard(leave);
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    await settled();
    await expect.element(anchor).toHaveFocus();
  }
  // The action replaces the row, as an inline form does, or leaves it in place.
  for (const replaces of [false, true]) {
    const input = document.createElement("input");
    input.ariaLabel = `Name ${replaces}`;
    edit = () => {
      const row = anchor.element();
      if (replaces) row.replaceWith(input);
      else row.after(input);
      input.focus();
    };
    await userEvent.click(anchor);
    await userEvent.click(page.getByRole("menuitem", { name: "Edit" }));
    await settled();
    expect(document.activeElement?.getAttribute("aria-label")).toBe(`Name ${replaces}`);
  }
});

it("says a row's own words in the tooltip and to assistive technology", async () => {
  const title = "Commits as Ana Lee";
  await using screen = await details(({ host, element }) => {
    const parts = host.parts!;
    const details = document.createElement("div");
    details.textContent = "ana@example.com";
    element.append(
      parts.row({ label: "Pressed", title, details }),
      parts.row({ label: "Linked", title, href: "https://example.com/" }),
      parts.row({ label: "Plain", title }),
      parts.row({ label: "Without", activate() {} }),
    );
  });
  const pressed = screen.getByRole("button", { name: "Pressed", exact: true });
  await expect.element(pressed).toHaveAccessibleDescription(title);
  await expect.element(screen.getByRole("link", { name: "Linked", exact: true })).toHaveAccessibleDescription(title);
  await expect.element(screen.getByRole("button", { name: "Without", exact: true })).not.toHaveAccessibleDescription();
  const tooltips = ["Pressed", "Linked", "Plain", "Without"].map((label) => screen.getByText(label, { exact: true }).element().getAttribute("title"));
  expect(tooltips).toEqual([title, `${title}\nhttps://example.com/`, title, "Without"]);
  const plain = screen.getByText("Plain", { exact: true }).element().parentElement!;
  expect(plain.textContent).toBe(`Plain${title}`);
  expect(plain.offsetHeight).toBe((pressed.element() as HTMLElement).offsetHeight);
  expect(plain.scrollWidth).toBeLessThanOrEqual(plain.clientWidth);
});
