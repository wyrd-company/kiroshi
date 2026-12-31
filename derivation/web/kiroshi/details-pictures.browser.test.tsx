// Opt-in Chromium pictures for Kiroshi and plugin repositories. See frontend-extensions/AUTHORING.md.
import { afterEach, expect, it, vi } from "vite-plus/test";
import { commands, page } from "vite-plus/test/browser";
import "../../index.css";
import { budget, center, choose, details, type DrawWidget } from "./details.fixture.tsx";
import { setKiroshiDefinitions } from "./registry-store.ts";

interface Picture {
  mount: DrawWidget;
  /** Drive a control or wait for the plugin to finish drawing. */
  show?: (element: HTMLElement) => void | Promise<void>;
}

const press = (element: HTMLElement) => element.querySelector("button")!.click();
const examples: Record<string, Picture> = {
  closed: { mount: budget("Checkout") },
  open: { mount: budget("Checkout"), show: press },
  long: { mount: budget("Storefront and international delivery") },
  action: { mount: budget("Checkout", "action") },
  warning: { mount: budget("Checkout", "warning") },
  error: { mount: budget("Checkout", "error") },
  empty: { mount() {} },
  menu: {
    mount: choose,
    async show(element) {
      press(element);
      await page.getByRole("menuitem", { name: "Storefront" }).hover();
      await expect.element(page.getByRole("menuitemcheckbox", { name: "Shipping" })).toBeVisible();
    },
  },
  popup: {
    mount({ host, element }) {
      const parts = host.parts!;
      const field = element.ownerDocument.createElement("input");
      field.placeholder = "Find a budget";
      field.ariaLabel = field.placeholder;
      const anchor = parts.row({ label: "Find a budget", activate() { parts.popup(anchor, field); } });
      element.append(anchor);
    },
    show: press,
  },
};

afterEach(() => {
  setKiroshiDefinitions([]);
  document.documentElement.classList.remove("dark");
});

it.runIf(import.meta.env.VITE_KIROSHI_PICTURES).each(["dark", "light"])("pictures widgets in %s", { timeout: 60_000 }, async (theme) => {
  document.documentElement.classList.toggle("dark", theme === "dark");
  // A narrow viewport switches stock menus to mobile type and touch targets.
  await page.viewport(1024, 720);
  const external = import.meta.glob<{ default: Record<string, Picture> }>("./widget-pictures/*.mjs");
  if (import.meta.env.VITE_KIROSHI_PICTURES === "plugin") {
    expect(Object.keys(external).length, "Supply at least one module in widget-pictures/").toBeGreaterThan(0);
  }
  const cases = { ...examples };
  for (const load of Object.values(external)) {
    const states = (await load()).default;
    expect(Object.keys(states).length).toBeGreaterThan(0);
    for (const [name, picture] of Object.entries(states)) {
      expect(name).toMatch(/^[a-z][a-z0-9-]*$/u);
      expect(cases).not.toHaveProperty(name);
      cases[name] = picture;
    }
  }
  for (const [name, { mount, show }] of Object.entries(cases)) {
    await using screen = await details(mount);
    screen.container.dataset.testid = "picture";
    screen.container.className = "mx-auto bg-background pt-6 text-foreground";
    screen.container.style.width = name === "menu" ? "512px" : "340px";
    const element = screen.container.querySelector<HTMLElement>("[data-kiroshi-contribution]")!;
    await expect.element(screen.getByTestId("workspace")).toBeVisible();
    await vi.waitFor(() => expect(screen.container.querySelector('[data-kiroshi-details-widget] p[role="status"]')?.textContent).not.toBe("Loading Example…"));
    expect(element.isConnected).toBe(true);
    await commands.resetPointer();
    await show?.(element);
    await document.fonts.ready;
    // Allow the stock popup and disclosure transitions to finish.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(element.isConnected).toBe(true);
    const card = screen.container.querySelector<HTMLElement>("[data-thread-details-card]")!;
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    const branch = screen.getByTestId("branch").element();
    const icon = branch.querySelector("[data-slot=select-label] svg")!;
    const arrow = branch.querySelector("[data-slot=select-icon] svg")!;
    const left = (node: Element) => node.getBoundingClientRect().left;
    const row = element.querySelector("[data-kiroshi-row]");
    if (name in examples && name !== "empty") expect(row).not.toBeNull();
    if (name in examples && row) {
      const trigger = row.matches("[aria-expanded]") ? row : row.querySelector("[aria-expanded]");
      const label = row.querySelector("span[title]")!;
      if (name === "popup") {
        expect(left(label)).toBe(left(icon));
        expect(getComputedStyle(page.getByRole("textbox").element()).fontSize).toBe("14px");
      } else {
        expect(left(label)).toBe(left(screen.getByText("main").element()));
        expect(center(trigger?.lastElementChild ?? row.querySelector("button")!)).toBe(center(arrow));
      }
      if (name === "open") expect(left(screen.getByText("Resets Friday at noon").element())).toBe(left(label));
      if (name === "menu") {
        expect(document.querySelectorAll('[role="menu"]')).toHaveLength(2);
        expect(left(document.querySelector('[role="menu"]')!)).toBe(left(branch));
      }
    }
    if (name === "empty") expect(element.closest("[data-kiroshi-details-widget]")!.getBoundingClientRect().height).toBe(0);
    const overlays = [...document.querySelectorAll('[role="menu"], [data-slot="popover-popup"]')];
    const bottom = Math.max(...[card, ...overlays].map((node) => node.getBoundingClientRect().bottom));
    screen.container.style.height = `${Math.ceil(bottom + 32)}px`;
    await page.getByTestId("picture").screenshot({ path: `./pictures/${name}-${theme}.png` });
  }
});
