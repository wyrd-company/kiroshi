// What this computer has asked each person to set up. T3 Code asks once for each required plugin, and
// again only when the owner requires something more.
import type { InstalledPlugin } from "./plugin-settings.ts";

export const ASKED_SETUPS_STORAGE_KEY = "kiroshi:asked-setups:v1";

/** The settings and permissions that each question stood for, by service, person and plugin. */
export type AskedSetups = Readonly<Record<string, readonly string[]>>;

export const askedKey = (origin: string, userId: string, pluginId: string): string => JSON.stringify([origin, userId, pluginId]);

export function readAskedSetups(): AskedSetups {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ASKED_SETUPS_STORAGE_KEY) ?? "{}");
    return typeof saved === "object" && saved !== null ? (saved as AskedSetups) : {};
  } catch {
    return {};
  }
}

/** Keeps that a question was asked, with everything it stood for. Another window can have asked others since. */
export function rememberAsked(asked: AskedSetups, key: string, requirement: readonly string[]): AskedSetups {
  const next = { ...asked, ...readAskedSetups(), [key]: requirement };
  try {
    localStorage.setItem(ASKED_SETUPS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Without storage, this window remembers it until it closes.
  }
  return next;
}

/** Whether something is missing that no question here has stood for. */
export function isUnasked(asked: AskedSetups, key: string, { missing }: NonNullable<InstalledPlugin["setup"]>): boolean {
  const before = Object.hasOwn(asked, key) ? asked[key] : undefined;
  return !Array.isArray(before) || [...missing.settings, ...missing.access].some((name) => !before.includes(name));
}
