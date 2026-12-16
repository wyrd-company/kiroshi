// Kiroshi's host entry point in the stock T3 Code web app. The derivation adds an import and a call
// to the stock app's main module, which starts this with the stock startup promise. It holds the
// extension registry, which base Kiroshi leaves empty, installs the stylesheet fallback and starts
// retention of on-demand assets after the stock app's first render. See derivation/README.md.
import { CONTRACT_VERSION, createRegistry, EXTENSION_POINTS } from "../frontend-extensions/index.ts";
import { BUILD_DATA_ELEMENT_ID, parseBuildData, retentionStatus, startRetention, watchHeldStylesheets } from "./retention.ts";

/**
 * The extension registry. Base Kiroshi registers no plugin definitions, so every extension point
 * is empty and renders nothing.
 */
export const kiroshiRegistry = createRegistry([]);

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** Resolves true once React has replaced the boot shell, or false when the stock app failed to start. */
async function firstRender(): Promise<boolean> {
  for (;;) {
    if (document.getElementById("boot-error")) return false;
    if (!document.getElementById("boot-shell")) return true;
    await nextFrame();
  }
}

/** Starts Kiroshi's runtime. `stockStartup` settles when the stock app has started rendering. */
export function startKiroshi(stockStartup: Promise<unknown>): void {
  // Tests that import the stock modules without a document have nothing to retain.
  if (typeof window === "undefined" || typeof document === "undefined") return;
  watchHeldStylesheets();
  Object.defineProperty(window, "__KIROSHI__", {
    value: Object.freeze({
      contractVersion: CONTRACT_VERSION,
      /** Contributions per extension point; all zero in base Kiroshi. */
      contributions: () => Object.fromEntries(EXTENSION_POINTS.map((point) => [point, kiroshiRegistry.contributions(point).length])),
      retention: retentionStatus,
    }),
  });
  void stockStartup
    .then(firstRender, () => false)
    .then((rendered) => (rendered ? startRetention(parseBuildData(document.getElementById(BUILD_DATA_ELEMENT_ID)?.textContent)) : undefined))
    .catch((error: unknown) => console.error("Kiroshi could not retain the build's on-demand assets.", error));
}
