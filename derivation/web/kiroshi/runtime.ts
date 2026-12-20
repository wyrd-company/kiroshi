// Kiroshi's host entry point in the stock T3 Code web app. The derivation adds an import and a call
// to the stock app's main module, which starts this with the stock startup promise. It holds the
// extension registry, which base Kiroshi leaves empty, installs the stylesheet fallback and starts
// retention of on-demand assets after the stock app's first render. See derivation/README.md.
import { CONTRACT_VERSION, EXTENSION_POINTS } from "../frontend-extensions/index.ts";
import { getKiroshiActivation, startKiroshiActivation } from "./activation.ts";
import { BUILD_DATA_ELEMENT_ID, parseBuildData, retentionStatus, startRetention, watchHeldStylesheets } from "./retention.ts";
import { getKiroshiRegistry } from "./registry.ts";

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
  const activation = getKiroshiActivation();
  Object.defineProperty(window, "__KIROSHI__", {
    value: Object.freeze({
      contractVersion: CONTRACT_VERSION,
      /** Contributions per extension point; all zero when signed out or with no active plugins. */
      contributions: () => Object.fromEntries(EXTENSION_POINTS.map((point) => [point, getKiroshiRegistry().contributions(point).length])),
      retention: retentionStatus,
      activation: Object.freeze({
        state: () => activation.getState(),
        beginSignIn: () => activation.beginSignIn(),
        cancelSignIn: () => activation.cancelSignIn(),
        setSession: (token: string) => activation.setSession(token),
        signOut: () => activation.signOut(),
        refresh: () => activation.refresh(),
        activeTargets: (pluginId: string) => activation.activeTargets(pluginId),
        suspensionReason: (pluginId: string) => activation.suspensionReason(pluginId),
        hideContribution: (qualifiedId: string) => activation.hideContribution(qualifiedId),
        showContribution: (qualifiedId: string) => activation.showContribution(qualifiedId),
      }),
    }),
  });
  void stockStartup
    .then(firstRender, () => false)
    .then((rendered) => {
      if (!rendered) return undefined;
      void startKiroshiActivation().catch((error: unknown) =>
        console.error("Kiroshi could not start live plugin activation.", error),
      );
      return startRetention(parseBuildData(document.getElementById(BUILD_DATA_ELEMENT_ID)?.textContent));
    })
    .catch((error: unknown) => console.error("Kiroshi could not retain the build's on-demand assets.", error));
}
