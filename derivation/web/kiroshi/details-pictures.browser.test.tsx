// Opt-in Chromium pictures for Kiroshi and plugin repositories. See frontend-extensions/AUTHORING.md.
import { afterEach, expect, it, vi } from "vite-plus/test";
import { commands, page } from "vite-plus/test/browser";
import "../../index.css";
import { budget, choose, details, type DrawWidget } from "./details.fixture.tsx";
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
  failed: { mount: budget("Checkout", true) },
  empty: { mount() {} },
  menu: { mount: choose, show: press },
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
  await page.viewport(340, 340);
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
    screen.container.className = "min-h-screen bg-background pt-6 text-foreground";
    const element = screen.container.querySelector<HTMLElement>("[data-kiroshi-contribution]")!;
    await expect.element(screen.getByTestId("workspace")).toBeVisible();
    await vi.waitFor(() => expect(screen.container.querySelector('[data-kiroshi-details-widget] p[role="status"]')?.textContent).not.toBe("Loading Example…"));
    expect(element.isConnected).toBe(true);
    await show?.(element);
    await commands.resetPointer();
    await document.fonts.ready;
    // Allow the stock popup and disclosure transitions to finish.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(element.isConnected).toBe(true);
    const card = screen.container.querySelector<HTMLElement>("[data-thread-details-card]")!;
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    await page.viewport(340, Math.max(340, card.offsetHeight + 48));
    await page.screenshot({ path: `./pictures/${name}-${theme}.png` });
  }
});
