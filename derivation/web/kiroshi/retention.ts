// Retains the build's on-demand JavaScript and CSS once the stock app has rendered, so the loaded
// window can open stock views it has not opened yet while the Kiroshi service is unreachable.
//
// - JavaScript: a `modulepreload` link per chunk fetches and compiles the module into the
//   document's module map without running it. A later dynamic import of the same URL takes the
//   module from the map and makes no request. The links stay in the head, so Vite's preload
//   helper sees them and adds no duplicates.
// - CSS: the text of each on-demand stylesheet is fetched and held without applying it. When the
//   preload helper later fails to load that stylesheet, the fallback applies the held copy in a
//   `<style>` element and stops the failure from reaching the stock chunk guard, so the import
//   goes on and the view renders as it would with the service up. Listeners on one target run in
//   the order they were added, so an inline script the derivation adds to index.html, which runs
//   before the stock bootstrap starts the chunk guard, listens for the failures and hands them to
//   the fallback that watchHeldStylesheets installs.
//
// The derivation fills the list of assets into index.html after the build; see
// scripts/retention.mjs and derivation/README.md.

export const BUILD_DATA_ELEMENT_ID = "kiroshi-build";
const CSS_PRELOAD_FAILURE = /^Unable to preload CSS for (\S+)$/u;
const CSS_URL = /url\(\s*(["']?)([^"')]*)\1\s*\)/gu;
const CONCURRENCY = 6;

export interface BuildData {
  readonly version: 1;
  /** The upstream release tag the build came from. */
  readonly release: string;
  readonly retain: {
    readonly js: readonly string[];
    readonly css: readonly string[];
  };
}

export type RetentionState = "waiting" | "retaining" | "complete" | "incomplete" | "unavailable";

export interface RetentionCounts {
  readonly total: number;
  readonly retained: number;
  readonly failed: readonly string[];
}

export interface RetentionStatus {
  readonly state: RetentionState;
  readonly release: string | null;
  readonly js: RetentionCounts;
  readonly css: RetentionCounts;
  /** On-demand stylesheets applied from the held copy after their own request failed. */
  readonly fallbacks: readonly string[];
  /** `performance.now()` when retention started and finished. */
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

const isPathList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item.startsWith("/assets/"));

/** Reads the build data the derivation wrote into index.html, or null when it is absent or malformed. */
export function parseBuildData(text: string | null | undefined): BuildData | null {
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const data = value as { version?: unknown; release?: unknown; retain?: { js?: unknown; css?: unknown } };
  if (data.version !== 1 || typeof data.release !== "string" || !data.retain) return null;
  if (!isPathList(data.retain.js) || !isPathList(data.retain.css)) return null;
  return { version: 1, release: data.release, retain: { js: [...data.retain.js], css: [...data.retain.css] } };
}

/** The absolute URL of the stylesheet a `vite:preloadError` payload says failed, or null. */
export function failedStylesheetUrl(payload: unknown): string | null {
  const message = payload instanceof Error ? payload.message : null;
  return message ? (CSS_PRELOAD_FAILURE.exec(message)?.[1] ?? null) : null;
}

/** Resolves relative `url()` references against the stylesheet's own URL, as its link would. */
export function absoluteCssUrls(text: string, stylesheetUrl: string): string {
  return text.replace(CSS_URL, (whole, quote: string, reference: string) => {
    const trimmed = reference.trim();
    if (trimmed === "" || /^(?:[a-z][a-z0-9+.-]*:|#|\/)/iu.test(trimmed)) return whole;
    return `url(${quote}${new URL(trimmed, stylesheetUrl).href}${quote})`;
  });
}

let status: RetentionStatus = {
  state: "waiting",
  release: null,
  js: { total: 0, retained: 0, failed: [] },
  css: { total: 0, retained: 0, failed: [] },
  fallbacks: [],
  startedAt: null,
  finishedAt: null,
};

/** A copy of the current retention status, for checks and diagnostics. */
export function retentionStatus(): RetentionStatus {
  return structuredClone(status);
}

const update = (next: Partial<RetentionStatus>) => {
  status = { ...status, ...next };
};

function idle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(() => resolve(), { timeout: 1000 });
    else setTimeout(resolve, 0);
  });
}

/** Stylesheets the document has applied: a link whose sheet loaded. A failed or pending link has none. */
function appliedStylesheets(): Set<string> {
  return new Set(
    Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
      .filter((link) => link.sheet !== null)
      .map((link) => link.href),
  );
}

function preloadModule(href: string): Promise<boolean> {
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "modulepreload";
    link.crossOrigin = "";
    link.href = href;
    link.dataset["kiroshiRetained"] = "";
    link.addEventListener("load", () => resolve(true), { once: true });
    link.addEventListener("error", () => resolve(false), { once: true });
    document.head.appendChild(link);
  });
}

async function runLimited(items: readonly string[], work: (item: string) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as string;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
}

const heldStylesheets = new Map<string, string>();
const appliedFallbacks = new Set<string>();

function onPreloadError(event: Event): void {
  const url = failedStylesheetUrl((event as Event & { payload?: unknown }).payload);
  const text = url === null ? undefined : heldStylesheets.get(url);
  if (url === null || text === undefined) return;
  if (!appliedFallbacks.has(url)) {
    const style = document.createElement("style");
    style.dataset["kiroshiRetainedCss"] = new URL(url).pathname;
    style.textContent = absoluteCssUrls(text, url);
    document.head.appendChild(style);
    appliedFallbacks.add(url);
    update({ fallbacks: [...status.fallbacks, new URL(url).pathname] });
  }
  // The held copy replaces the failed request, so the import goes on and the chunk guard, whose
  // listener was added after the one in index.html, never sees this failure.
  event.preventDefault();
  event.stopImmediatePropagation();
}

/** The global the listener in index.html calls with each preload failure. */
export const PRELOAD_ERROR_HOOK = "__kiroshiPreloadError";

/**
 * Installs the stylesheet fallback where the listener index.html adds before the stock chunk guard
 * calls it. That listener runs first, so the fallback stops the failures it answers from reaching
 * the guard. It does nothing until retention holds a stylesheet.
 */
export function watchHeldStylesheets(): void {
  if (Object.hasOwn(window, PRELOAD_ERROR_HOOK)) return;
  Object.defineProperty(window, PRELOAD_ERROR_HOOK, { value: onPreloadError });
}

/** Retains every listed asset the document has not loaded yet. Resolves with the final status. */
export async function startRetention(data: BuildData | null): Promise<RetentionStatus> {
  if (status.state !== "waiting") return retentionStatus();
  if (data === null) {
    update({ state: "unavailable" });
    return retentionStatus();
  }
  const absolute = (path: string) => new URL(path, document.baseURI).href;
  update({
    state: "retaining",
    release: data.release,
    js: { total: data.retain.js.length, retained: 0, failed: [] },
    css: { total: data.retain.css.length, retained: 0, failed: [] },
    startedAt: performance.now(),
  });
  watchHeldStylesheets();

  // A stylesheet counts as retained only when the document has applied it or a copy is held.
  const applied = appliedStylesheets();
  await runLimited(data.retain.css, async (path) => {
    const url = absolute(path);
    if (applied.has(url)) {
      update({ css: { ...status.css, retained: status.css.retained + 1 } });
      return;
    }
    try {
      const response = await fetch(url, { credentials: "same-origin" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      heldStylesheets.set(url, await response.text());
      update({ css: { ...status.css, retained: status.css.retained + 1 } });
    } catch {
      update({ css: { ...status.css, failed: [...status.css.failed, path] } });
    }
  });

  // Every chunk gets its own preload, whatever links the document already has: a link that failed
  // or is still pending holds nothing. A module already in the map loads again without a request,
  // and a chunk counts as retained only when its own preload loads.
  const pending = data.retain.js;
  for (let start = 0; start < pending.length; start += CONCURRENCY * 4) {
    await idle();
    await runLimited(pending.slice(start, start + CONCURRENCY * 4), async (path) => {
      const ok = await preloadModule(absolute(path));
      update({ js: ok ? { ...status.js, retained: status.js.retained + 1 } : { ...status.js, failed: [...status.js.failed, path] } });
    });
  }
  update({
    state: status.js.failed.length + status.css.failed.length === 0 ? "complete" : "incomplete",
    finishedAt: performance.now(),
  });
  return retentionStatus();
}
