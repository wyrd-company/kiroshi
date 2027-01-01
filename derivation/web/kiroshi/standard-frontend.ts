/** The pages that only Kiroshi has: its own in Settings, and those of plugins. */
const OWN_PAGE = /^#\/(?:settings\/plugins|kiroshi)(?=[/?#]|$)/u;

/** Has Desktop open T3 Code without Kiroshi, which has nothing to show at the address of a page of Kiroshi. */
export function openStandardFrontend(restore: () => Promise<void>): Promise<void> {
  if (OWN_PAGE.test(location.hash)) history.replaceState(history.state, "", "#/");
  return restore();
}
