import { expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

// The pinned app always labels the gift "Wrapped 2026". Only its unread dot is conditional.
export const STOCK_ICONS = ["Settings", "Pull requests", "Usage", "Wrapped 2026"];
export const footer = () => document.querySelector<HTMLElement>('[data-sidebar="footer"] [data-sidebar="menu"]')!;
export const icons = () => [...footer().querySelectorAll<HTMLElement>("button")];
export const names = () => icons().map((button) => button.getAttribute("aria-label"));
export const icon = (name: string) => page.getByRole("button", { name, exact: true });

// Pull requests appears when the first environment's config arrives, independently of plugin startup.
export async function expectFooter(...plugins: string[]) {
  await expect.poll(names).toEqual([...STOCK_ICONS, ...plugins]);
}
