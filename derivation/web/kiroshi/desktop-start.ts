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
  page.id = "kiroshi-desktop-recovery";
  page.innerHTML = `
    <img src="/apple-touch-icon.png" alt="" width="40" height="40">
    <h1 tabindex="-1">Kiroshi couldn’t start</h1>
    <p data-reason></p>
    <dl>
      <div><dt>Kiroshi build</dt><dd data-build-version></dd></div>
      <div><dt>T3 Code Desktop</dt><dd data-desktop-version></dd></div>
    </dl>
    <button type="button" hidden>Restore Bundled Frontend</button>
    <p data-restore-status role="status"></p>
    <p data-native-recovery hidden>Choose <strong>View → Restore Bundled Frontend</strong> in the Desktop menu.</p>
    <p data-notice></p>
  `;
  page.querySelector<HTMLElement>("[data-reason]")!.textContent = version === null
    ? "Kiroshi couldn’t read the installed Desktop version. Restore the bundled frontend to continue using T3 Code."
    : "This Kiroshi build requires a different Desktop release. Restore the bundled frontend to continue using T3 Code.";
  page.querySelector<HTMLElement>("[data-build-version]")!.textContent = RELEASE_VERSION;
  page.querySelector<HTMLElement>("[data-desktop-version]")!.textContent = version ?? "Unknown";
  page.querySelector<HTMLElement>("[data-notice]")!.textContent = KIROSHI_UNOFFICIAL_NOTICE;

  const restore = page.querySelector<HTMLButtonElement>("button")!;
  const nativeRecovery = page.querySelector<HTMLElement>("[data-native-recovery]")!;
  const status = page.querySelector<HTMLElement>("[data-restore-status]")!;
  const restoreBundledFrontend = bridge?.restoreBundledFrontend;
  if (typeof restoreBundledFrontend === "function") {
    restore.hidden = false;
    restore.addEventListener("click", async () => {
      restore.disabled = true;
      status.textContent = "Restoring the bundled frontend…";
      try {
        await restoreBundledFrontend();
      } catch {
        status.textContent = "Desktop couldn’t restore the bundled frontend from this page.";
        nativeRecovery.hidden = false;
        restore.disabled = false;
        restore.focus();
      }
    });
  } else {
    nativeRecovery.hidden = false;
  }

  document.title = "Kiroshi couldn’t start";
  document.getElementById("root")!.replaceChildren(page);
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
