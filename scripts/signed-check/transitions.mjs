// Rules the cross-release parts apply to what they recorded, apart from the live run so that the
// tests can exercise them. See cross-release.mjs and README.md in this folder.

/**
 * Whether one watching Desktop's handover held the prescribed order: the replacement released,
 * then a watch accepted, then this Desktop's new document. Before the release only a Reload
 * probe's unavailable page may load. Times are host milliseconds; the document's start and the
 * service's log share the host's clock, and 1 ms covers the log's whole milliseconds.
 */
export function landingInOrder({ releasedMs, watchAcceptedMs, documentMs, documentsBeforeRelease, reloadProbe = false }) {
  return typeof watchAcceptedMs === "number" && watchAcceptedMs >= releasedMs && typeof documentMs === "number" && documentMs >= watchAcceptedMs - 1 && documentsBeforeRelease === (reloadProbe ? 1 : 0);
}

/**
 * What a window's Kiroshi mismatch page fails to show, as the version-match design requires: the
 * build's release and the installed Desktop's version, the Restore Bundled Frontend action, and
 * neither the stock app nor the extension runtime started. Empty when it shows all of it.
 */
export function mismatchProblems(page, { builtFor, installed }) {
  if (!page) return ["the window does not show Kiroshi's mismatch page"];
  const problems = [];
  if (page.builtFor !== builtFor) problems.push(`it names the build's release as ${JSON.stringify(page.builtFor)}, not ${builtFor}`);
  if (page.installed !== installed) problems.push(`it names the installed Desktop as ${JSON.stringify(page.installed)}, not ${installed}`);
  if (page.action !== "Restore Bundled Frontend") problems.push(`its action is ${JSON.stringify(page.action)}, not Restore Bundled Frontend`);
  if (page.stockApp) problems.push("the stock app started behind it");
  if (page.extensionRuntime) problems.push("the extension runtime started");
  return problems;
}

/**
 * The work items a window on the mismatch page can show. The stock app is not running there, so
 * the unsent draft is not on screen; the route stays in the address, and the turn, approval and
 * terminal command run in Desktop's backend. The draft is checked again once the bundled frontend
 * or a matching build shows it.
 */
export const MISMATCH_WORK = ["route", "turn", "approval", "terminalCommand"];

/** The items of a work check that `keys` names, and whether each passed. */
export function workItems(items, keys = Object.keys(items ?? {})) {
  const picked = Object.fromEntries(keys.map((key) => [key, items?.[key] ?? "not checked"]));
  return { items: picked, passed: keys.length > 0 && Object.values(picked).every((value) => value === "pass") };
}

/** Desktop's fingerprint of a saved public key, grouped as its trust dialog shows it. */
export const fingerprintOf = (createHash, publicKey) => createHash("sha256").update(publicKey).digest("hex").slice(0, 24).replace(/.{4}(?=.)/gu, "$& ");
