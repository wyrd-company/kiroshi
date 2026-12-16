// Decides the outage check's results from what the walks recorded. It is separate from the walk so
// it can be tested with recorded and altered results. See outage-check.mjs.

const CSS_FAILURE = /^Unable to preload CSS for (\S+)$/u;
const pathOf = (url) => {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};

/**
 * Returns `[{ name, result, detail }]` for a finished run. `retained` holds the build's retained
 * chunk and stylesheet paths. Results are "passed", "failed" or "recorded", which reports a fact
 * the operator judges without failing the run.
 */
export function summarize(results, retained) {
  const checks = [];
  const add = (name, passed, detail, recordOnly = false) => checks.push({ name, result: recordOnly ? "recorded" : passed ? "passed" : "failed", detail });
  const kiroshi = results.builds.kiroshi;
  const stock = results.builds.stock;
  const walk = kiroshi.walks.outage;
  const reference = stock.walks.up;

  const before = walk.retentionBefore;
  const complete =
    before?.state === "complete" && before.js.retained === before.js.total && before.css.retained === before.css.total && before.js.failed.length + before.css.failed.length === 0;
  add("kiroshi: retention completed before the outage", complete, before ? `${before.state}: ${before.js.retained}/${before.js.total} scripts, ${before.css.retained}/${before.css.total} stylesheets` : "no status");

  const referenceFailures = reference.steps.filter((step) => !step.check?.ok).map((step) => `${step.id}: ${step.check?.observed ?? "no check"}`);
  add("stock reference: every route and panel opens with its intended content while assets are served", referenceFailures.length === 0, referenceFailures.join("; ") || `${reference.steps.length} steps`);

  const lost = walk.steps.filter((step) => step.documentLoads !== 0 || !step.windowKept);
  add("kiroshi: the window stayed loaded through every route and panel", walk.windowLostAt === null && lost.length === 0, lost.map((step) => step.id).join(", ") || `${walk.steps.length} steps`);
  const errorPages = walk.steps.filter((step) => step.errorPage || step.unavailablePage);
  add("kiroshi: no step showed the stock error or unavailable page", errorPages.length === 0, errorPages.map((step) => step.id).join(", "));

  // Each preload error must be a held stylesheet's failure that its fallback answered in that step.
  const unanswered = [];
  for (const step of walk.steps) {
    for (const message of step.preloadErrors) {
      const failed = CSS_FAILURE.exec(message)?.[1];
      if (!failed || !step.fallbacksApplied.includes(pathOf(failed))) unanswered.push(`${step.id}: ${message}`);
    }
  }
  const fallbacks = walk.steps.flatMap((step) => step.fallbacksApplied.map((path) => `${step.id}: ${path}`));
  add("kiroshi: every preload error was a held stylesheet's failure that its copy answered", unanswered.length === 0, unanswered.join("; ") || `answered: ${fallbacks.join(", ") || "none"}`);

  // A retained chunk must never be requested; a held stylesheet only when its copy answered the failure.
  const retainedRequests = walk.steps.flatMap((step) =>
    step.failedRequests.filter((request) => retained.has(request.path) && !(request.path.endsWith(".css") && step.fallbacksApplied.includes(request.path))).map((request) => `${step.id}: ${request.path}`),
  );
  add("kiroshi: no retained chunk or stylesheet was requested during the outage", retainedRequests.length === 0, retainedRequests.join("; "));

  const imports = walk.importAll;
  const importsOk = imports !== null && imports.imported === imports.chunks && imports.fetchFailures.length === 0 && imports.evaluationErrors.length === 0 && imports.requests === 0 && imports.windowKept;
  add(
    "kiroshi: every retained chunk imports and evaluates during the outage with no request",
    importsOk,
    imports ? `${imports.imported}/${imports.chunks} imported, ${imports.fetchFailures.length} fetch failures, ${imports.evaluationErrors.length} evaluation errors, ${imports.requests} frontend requests` : "not run",
  );

  // A step whose feature did not work during the outage is an exception only when an asset fetched
  // at use failed in it; otherwise retention or the build broke it.
  const exceptions = [];
  const broken = [];
  for (const step of walk.steps) {
    if (step.check?.ok) continue;
    const atUse = step.failedRequests.filter((request) => !retained.has(request.path));
    if (atUse.length > 0) exceptions.push(`${step.id}: ${[...new Set(atUse.map((request) => request.path))].join(", ")}`);
    else broken.push(`${step.id}: ${step.check?.observed ?? "no check"}`);
  }
  add("kiroshi: every route and panel works during the outage, except where an asset fetched at use failed", broken.length === 0, broken.join("; ") || `${walk.steps.length - exceptions.length} of ${walk.steps.length} steps worked`);
  add("kiroshi: features that failed during the outage because an asset fetched at use failed", true, exceptions.join("; ") || "none", true);

  const mismatched = walk.steps
    .filter((step) => step.kind === "route")
    .map((step) => [step, reference.steps.find((other) => other.id === step.id)])
    .filter(([step, other]) => !other || other.signature?.path !== step.signature?.path || JSON.stringify(other.signature?.headings) !== JSON.stringify(step.signature?.headings))
    .map(([step, other]) => `${step.id}: Kiroshi ${JSON.stringify(step.signature)} stock ${JSON.stringify(other?.signature)}`);
  add("kiroshi: every route shows the same path and headings as stock", mismatched.length === 0, mismatched.join("; "));

  const unrecovered = walk.steps.filter((step) => !step.check?.ok && !step.recovery?.ok).map((step) => `${step.id}: ${step.recovery?.observed ?? "no retry"}`);
  add("kiroshi: every feature that failed during the outage works again once assets return", unrecovered.length === 0 && walk.recovery?.windowKept === true, unrecovered.join("; ") || JSON.stringify(walk.recovery));

  const reloaded = walk.steps.filter((step) => step.recovery?.afterReload).map((step) => `${step.id}: ${step.recovery.ok ? "works after a reload" : "still broken after a reload"}; in the loaded window: ${step.recovery.inPlace}`);
  add("kiroshi: features that work again only after reloading the window once assets return", true, reloaded.join("; ") || "none", true);

  const attribution = kiroshi.measurements.map((entry) => entry.attribution);
  add(
    "kiroshi: the splash screen and every window's sidebar say the build is unofficial",
    attribution.length > 0 && attribution.every((entry) => entry?.splash && entry?.sidebarLabel && entry?.sidebarDescription),
    JSON.stringify(attribution[0] ?? null),
  );

  const boot = kiroshi.bootError;
  add(
    "kiroshi: a failed start shows Kiroshi's name, the notice and native recovery",
    Boolean(boot?.heading === "Kiroshi failed to start" && boot.notice && boot.reload),
    JSON.stringify(boot ?? null),
  );

  const terminal = kiroshi.terminal;
  const stockTerminal = stock.terminal;
  // The stock comparison means something only when stock's terminal worked with assets served.
  add("stock reference: a terminal runs a command before the outage", stockTerminal?.before === true, JSON.stringify(stockTerminal ?? null));
  add("kiroshi: a terminal opened before the outage keeps working during it", terminal?.running === true, JSON.stringify(terminal ?? null));
  add("kiroshi: a new terminal during the outage behaves as in stock", terminal?.opened === stockTerminal?.opened, `Kiroshi ${terminal?.opened}, stock ${stockTerminal?.opened}`);
  return checks;
}
