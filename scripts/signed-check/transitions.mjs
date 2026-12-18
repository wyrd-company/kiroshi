// Rules the cross-release parts apply to what they recorded, apart from the live run so that the
// tests can exercise them. See cross-release.mjs and README.md in this folder.
import { WATCH_PATH } from "../../packages/service/src/protocol.mjs";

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

/** The work items every check of a user's work reports, as work.mjs's checkWork names them. */
export const WORK = ["route", "draft", "turn", "approval", "terminalCommand"];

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

// ---- Each Desktop's own watch ----
//
// Desktop opens its watch with Electron's net.fetch, so each Desktop's network log
// (`--log-net-log`) shows its own watch requests: when each started, when its response headers
// arrived and when it ended. A watch counts as accepted once a 200 response's headers arrived, and
// as held until its request ended. The service logs only how many watches it answered, not whose,
// so each Desktop's own log attributes them.

/** A Desktop's watch requests among its network log's fetches, oldest first. */
export const watchRequests = (fetches) => fetches.filter((fetch) => fetch.path === WATCH_PATH).map(({ startMs, headersMs, endMs, status, netError }) => ({ startMs, headersMs: headersMs ?? null, endMs: endMs ?? null, status: status ?? null, netError: netError ?? null })).sort((a, b) => a.startMs - b.startMs);

const answered = (watch) => watch.status === 200 && typeof watch.headersMs === "number";

/** How many watches a Desktop held at `atMs`: answered by then and not yet ended. */
export const watchesHeldAt = (watches, atMs) => watches.filter((watch) => answered(watch) && watch.headersMs <= atMs && (watch.endMs === null || watch.endMs > atMs)).length;

/** The watches a Desktop had answered between `fromMs` and `toMs`, oldest first. */
export const watchesAcceptedIn = (watches, fromMs, toMs) => watches.filter((watch) => answered(watch) && watch.headersMs >= fromMs && watch.headersMs <= toMs).map(({ startMs, headersMs }) => ({ startMs, headersMs }));

/**
 * A Desktop's watches over a window, from its network log: those it accepted in the window, how many
 * watch requests it started in it, and at the window's end how many it held and how many of those
 * it had accepted before its last Restore Bundled Frontend (`restoredAtMs`). Restore stops Desktop's
 * watcher, but stock Desktop leaves that watcher's stream open until the serving process ends it; such
 * a lingering stream is held but followed by nothing.
 */
export function watchState(watches, { fromMs, toMs, restoredAtMs = null }) {
  return {
    accepted: watchesAcceptedIn(watches, fromMs, toMs),
    requested: watches.filter((watch) => watch.startMs >= fromMs && watch.startMs <= toMs).length,
    held: watchesHeldAt(watches, toMs),
    lingering: restoredAtMs === null ? 0 : watches.filter((watch) => answered(watch) && watch.headersMs < restoredAtMs && (watch.endMs === null || watch.endMs > toMs)).length,
  };
}

const counted = (desk) => Array.isArray(desk?.accepted) && ["requested", "held", "lingering"].every((key) => typeof desk[key] === "number");

/**
 * What one transition's watch evidence fails to show. The evidence covers the window from the
 * release, or the user's choice of the service, to the moment the transition settled:
 *
 *   { fromMs, toMs, service: { accepted, open }, desktops: { <side>: { follows, documentMs,
 *     expectedHeld, restoredAtMs, accepted: [{ startMs, headersMs }], requested, held, lingering } } }
 *
 * A Desktop that follows the service must have accepted exactly one watch of its own in the window,
 * and its new document must start after that watch was accepted (1 ms covers the logs' whole
 * milliseconds). A Desktop that does not follow must neither ask for a watch nor accept one. At the
 * end each Desktop must hold the watches the case expects it to follow, `expectedHeld`, besides any
 * stream it left open at its last Restore Bundled Frontend, and the service's counts must equal the
 * Desktops' sums, so no watch is missing, attributed to the wrong Desktop or late. Empty when all
 * of it holds.
 */
export function watchProblems(evidence) {
  if (!evidence?.desktops || typeof evidence.fromMs !== "number") return ["no watch evidence was recorded"];
  const problems = [];
  let accepted = 0;
  let held = 0;
  for (const [side, desk] of Object.entries(evidence.desktops)) {
    if (!counted(desk)) {
      problems.push(`${side}: its network log was not read, so its own watches are unknown`);
      continue;
    }
    accepted += desk.accepted.length;
    held += desk.held;
    if (desk.follows) {
      const own = desk.accepted[0];
      if (!own) problems.push(`${side}: no watch of its own was accepted`);
      else {
        if (desk.accepted.length > 1) problems.push(`${side}: accepted ${desk.accepted.length} watches, not one`);
        if (own.headersMs < evidence.fromMs) problems.push(`${side}: its watch was accepted ${evidence.fromMs - own.headersMs} ms before the release`);
        if (typeof desk.documentMs !== "number") problems.push(`${side}: no new document was recorded`);
        else if (desk.documentMs < own.headersMs - 1) problems.push(`${side}: its document started ${(own.headersMs - desk.documentMs).toFixed(1)} ms before its own watch was accepted`);
      }
    } else {
      if (desk.accepted.length) problems.push(`${side}: accepted ${desk.accepted.length} watch${desk.accepted.length === 1 ? "" : "es"} though it does not follow the service`);
      if (desk.requested) problems.push(`${side}: asked for ${desk.requested} watch${desk.requested === 1 ? "" : "es"} though it does not follow the service`);
    }
    const following = desk.held - desk.lingering;
    if (following !== desk.expectedHeld) problems.push(`${side}: follows with ${following} watch${following === 1 ? "" : "es"} afterwards, not ${desk.expectedHeld}`);
  }
  if (evidence.service?.accepted !== accepted) problems.push(`the service accepted ${evidence.service?.accepted} watches and the Desktops ${accepted}`);
  if (evidence.service?.open !== held) problems.push(`the service holds ${evidence.service?.open} open watches and the Desktops ${held}`);
  return problems;
}

/**
 * What a watch checkpoint fails to show: from Restore Bundled Frontend (`fromMs`) to the checkpoint,
 * no Desktop asked for a watch, each follows with the watches the case expects, such as none on
 * the Desktop that restored, besides any stream it left open, and the service holds as many open
 * watches as the Desktops together.
 *
 *   { label, side, fromMs, atMs, expected: { <side>: n }, held: { <side>: n }, lingering: { <side>: n },
 *     requested: { <side>: n }, serviceOpen, quiet: { untilMs, requested } }
 *
 * `quiet` covers the restored Desktop from its restore until its user chose the service again, or
 * the run ended: it must ask for no watch in all that time, as it has no watcher.
 */
export function checkpointProblems(checkpoint) {
  if (!checkpoint?.expected) return ["no checkpoint was recorded"];
  const problems = [];
  let held = 0;
  for (const [side, expected] of Object.entries(checkpoint.expected)) {
    const [actual, lingering, requested] = [checkpoint.held?.[side], checkpoint.lingering?.[side], checkpoint.requested?.[side]];
    if (![actual, lingering, requested].every((value) => typeof value === "number")) {
      problems.push(`${side}: its network log was not read, so its watches are unknown`);
      continue;
    }
    held += actual;
    if (requested) problems.push(`${side} asked for ${requested} watch${requested === 1 ? "" : "es"} after the restore`);
    if (actual - lingering !== expected) problems.push(`${side} follows with ${actual - lingering} watch${actual - lingering === 1 ? "" : "es"}, not ${expected}`);
  }
  if (checkpoint.serviceOpen !== held) problems.push(`the service holds ${checkpoint.serviceOpen} open watches and the Desktops ${held}`);
  if (typeof checkpoint.quiet?.requested !== "number") problems.push(`${checkpoint.side ?? "the restored Desktop"}: whether it asked for a watch before its user chose the service again was not recorded`);
  else if (checkpoint.quiet.requested) problems.push(`${checkpoint.side} asked for ${checkpoint.quiet.requested} watch${checkpoint.quiet.requested === 1 ? "" : "es"} after its restore and before its user chose the service again`);
  return problems;
}

/** The loads whose automated page check or visible frame was not timed. */
export const untimedLoads = (loads) => loads.filter((load) => !load.usable || typeof load.domReadyMs !== "number" || typeof load.visibleMs !== "number").map((load) => `${load.trigger}: ${!load.usable ? "never shown" : typeof load.domReadyMs !== "number" ? "no DOM check time" : "no visible frame"}`);
