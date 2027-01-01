// Document entry point. Keep stock bootstrap and the extension runtime behind the version check.
import "@fontsource-variable/inter";
import { RELEASE_VERSION } from "../release-version.ts";
// Before the app, so that a covered window keeps its keys from the app.
import "./cover.ts";
import "./desktop-start.css";
import { openStandardFrontend } from "./standard-frontend.ts";

const VERSION_READ_TIMEOUT_MS = 5_000;

async function desktopVersion(bridge: Window["desktopBridge"]): Promise<string | null> {
  let timer: number | undefined;
  try {
    const state = await Promise.race([
      bridge?.getUpdateState?.(),
      new Promise<undefined>((resolve) => {
        timer = window.setTimeout(resolve, VERSION_READ_TIMEOUT_MS);
      }),
    ]);
    const version = state?.currentVersion;
    return typeof version === "string" && version.trim() !== "" ? version : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

type StartupFailure =
  | { kind: "release"; version: string | null; bridge: Window["desktopBridge"] }
  | { kind: "bootstrap"; desktop: boolean };

function showRecovery(failure: StartupFailure): void {
  const page = document.createElement("main");
  page.id = "boot-error";
  page.dataset.kiroshiDesktopRecovery = "";
  page.setAttribute("aria-labelledby", "kiroshi-recovery-heading");
  page.innerHTML = `
    <h1 id="kiroshi-recovery-heading" tabindex="-1">Kiroshi failed to start</h1>
    <p data-reason></p>
    <dl>
      <div><dt>Built for T3 Code Desktop</dt><dd data-build-version></dd></div>
      <div><dt>Installed T3 Code Desktop</dt><dd data-desktop-version></dd></div>
    </dl>
    <div id="boot-error-actions" hidden>
      <button type="button"></button>
    </div>
    <p data-restore-status role="status"></p>
    <p data-native-recovery hidden>${failure.kind === "bootstrap" ? "If it keeps failing, choose" : "Choose"} <strong>View → Restore Bundled Frontend</strong> in the Desktop menu.<span data-menu-shortcut hidden> Press <kbd>Alt</kbd> to show the menu bar.</span></p>
  `;
  page.querySelector<HTMLElement>("[data-menu-shortcut]")!.hidden = !/^(linux|win|x11)/iu.test(navigator.platform);

  const reason = page.querySelector<HTMLElement>("[data-reason]")!;
  const actions = page.querySelector<HTMLElement>("#boot-error-actions")!;
  const button = page.querySelector<HTMLButtonElement>("button")!;
  const nativeRecovery = page.querySelector<HTMLElement>("[data-native-recovery]")!;
  if (failure.kind === "bootstrap") {
    reason.textContent = "Kiroshi couldn’t load its startup files. Reload to try again.";
    page.querySelector("dl")!.remove();
    actions.hidden = false;
    button.textContent = "Reload";
    button.addEventListener("click", () => location.reload());
    nativeRecovery.hidden = !failure.desktop;
  } else {
    reason.textContent = failure.version === null
      ? "Kiroshi couldn’t read the installed Desktop version. Restore the bundled frontend to continue."
      : "This Kiroshi build needs the Desktop release shown below. Restore the bundled frontend to continue.";
    page.querySelector<HTMLElement>("[data-build-version]")!.textContent = RELEASE_VERSION;
    page.querySelector<HTMLElement>("[data-desktop-version]")!.textContent = failure.version ?? "Unknown";

    const restoreBundledFrontend = failure.bridge?.restoreBundledFrontend;
    if (typeof restoreBundledFrontend === "function") {
      const status = page.querySelector<HTMLElement>("[data-restore-status]")!;
      actions.hidden = false;
      button.textContent = "Restore Bundled Frontend";
      button.addEventListener("click", async () => {
        if (button.getAttribute("aria-disabled") === "true") return;
        button.setAttribute("aria-disabled", "true");
        status.textContent = "Restoring the bundled frontend…";
        try {
          await openStandardFrontend(restoreBundledFrontend);
        } catch {
          status.textContent = "Desktop couldn’t restore the bundled frontend from this page.";
          nativeRecovery.hidden = false;
          button.removeAttribute("aria-disabled");
          button.focus();
        }
      });
    } else {
      nativeRecovery.hidden = false;
    }
  }

  document.getElementById("boot-shell")!.replaceChildren(page);
  page.querySelector("h1")!.focus();
}

async function start(): Promise<void> {
  const bridge = window.desktopBridge;
  // A regular browser has no Desktop release to compare. A Desktop document without its
  // preload bridge still needs recovery.
  const desktop = Boolean(bridge) || location.protocol === "t3code:" || location.protocol === "t3code-dev:";
  if (desktop) {
    const version = await desktopVersion(bridge);
    if (version !== RELEASE_VERSION) {
      showRecovery({ kind: "release", version, bridge });
      return;
    }
  }
  try {
    await import("../../bootstrap.ts");
  } catch {
    showRecovery({ kind: "bootstrap", desktop });
  }
}

void start();
