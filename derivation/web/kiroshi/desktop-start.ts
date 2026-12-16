// Document entry point. Keep stock bootstrap and the extension runtime behind the version check.
import { RELEASE_VERSION } from "../release-version.ts";
import { KIROSHI_UNOFFICIAL_NOTICE } from "./brand.ts";
import "./desktop-start.css";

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

function showRecovery(version: string | null, bridge: Window["desktopBridge"]): void {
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
      <button type="button">Restore Bundled Frontend</button>
    </div>
    <p data-restore-status role="status"></p>
    <p data-native-recovery hidden><span data-menu-shortcut hidden>Press <kbd>Alt</kbd> to show the menu bar. </span>Choose <strong>View → Restore Bundled Frontend</strong> in the Desktop menu.</p>
    <p data-notice></p>
  `;
  page.querySelector<HTMLElement>("[data-reason]")!.textContent = version === null
    ? "Kiroshi couldn’t read the installed Desktop version. Restore the bundled frontend to continue using T3 Code."
    : "This Kiroshi build needs the Desktop release shown below. Restore the bundled frontend to continue using T3 Code.";
  page.querySelector<HTMLElement>("[data-build-version]")!.textContent = RELEASE_VERSION;
  page.querySelector<HTMLElement>("[data-desktop-version]")!.textContent = version ?? "Unknown";
  page.querySelector<HTMLElement>("[data-notice]")!.textContent = KIROSHI_UNOFFICIAL_NOTICE;

  // Without a preload bridge the browser's platform still identifies the native menu behavior.
  page.querySelector<HTMLElement>("[data-menu-shortcut]")!.hidden = !/^(linux|win|x11)/iu.test(navigator.platform);

  const restore = page.querySelector<HTMLButtonElement>("button")!;
  const nativeRecovery = page.querySelector<HTMLElement>("[data-native-recovery]")!;
  const status = page.querySelector<HTMLElement>("[data-restore-status]")!;
  const restoreBundledFrontend = bridge?.restoreBundledFrontend;
  if (typeof restoreBundledFrontend === "function") {
    page.querySelector<HTMLElement>("#boot-error-actions")!.hidden = false;
    restore.addEventListener("click", async () => {
      if (restore.getAttribute("aria-disabled") === "true") return;
      restore.setAttribute("aria-disabled", "true");
      status.textContent = "Restoring the bundled frontend…";
      try {
        await restoreBundledFrontend();
      } catch {
        status.textContent = "Desktop couldn’t restore the bundled frontend from this page.";
        nativeRecovery.hidden = false;
        restore.removeAttribute("aria-disabled");
        restore.focus();
      }
    });
  } else {
    nativeRecovery.hidden = false;
  }

  document.getElementById("boot-shell")!.replaceChildren(page);
  page.querySelector("h1")!.focus();
}

async function start(): Promise<void> {
  const bridge = window.desktopBridge;
  // A regular browser has no Desktop release to compare. A Desktop document without its
  // preload bridge still needs recovery.
  if (bridge || location.protocol === "t3code:" || location.protocol === "t3code-dev:") {
    const version = await desktopVersion(bridge);
    if (version !== RELEASE_VERSION) {
      showRecovery(version, bridge);
      return;
    }
  }
  await import("../../bootstrap.ts");
}

void start();
