// Drives unmodified Desktop the way a user does: native menus and dialogs through the X server,
// and the window's own controls. DevTools is used to read the page, to type and click inside it,
// and to record its documents, responses and failed requests.
import { CheckFailure, distinctColours, expect, now, sleep, waitFor } from "./lib.mjs";

// Rows of Desktop v0.1.16's View menu, opened at the window's top-left corner.
export const VIEW = { reload: 0, forceReload: 1, devTools: 2, customFrontend: 3, savedSource: 4, restoreBundled: 5 };
const UNAVAILABLE_TITLE = "Custom frontend unavailable";

export class Desktop {
  /** `switches` are Chromium switches every launch passes to Desktop; the check records them. */
  constructor(environment, { cdp, chromium, switches = [] }) {
    Object.assign(this, { environment, cdp, chromium, switches });
    this.browser = null;
    this.page = null;
    this.events = [];
    // Keys the X server still held after one of this driver's own native key presses, released.
    this.releasedKeys = [];
    this.documents = [];
    this.launchedAt = null;
  }

  record(kind, fields) {
    const entry = { at: now(), ms: Date.now(), kind, ...fields };
    this.events.push(entry);
    return entry;
  }

  /** Events since `since` (a Date.now() value). */
  since(since, kind) {
    return this.events.filter((event) => event.ms >= since && (!kind || event.kind === kind));
  }

  async connect(timeout = 60_000) {
    await this.disconnect();
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        this.browser = await this.chromium.connectOverCDP(this.cdp, { timeout: 5000 });
        this.page = this.browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith("t3code://app"));
        if (this.page) break;
        await this.browser.close().catch(() => {});
        this.browser = null;
      } catch {
        this.browser = null;
      }
      await sleep(500);
    }
    if (!this.page) throw new CheckFailure(`No T3 Code window at ${this.cdp}`);
    const page = this.page;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) this.record("navigation", { url: frame.url() });
    });
    page.on("load", () => this.record("load", { url: page.url() }));
    page.on("response", (response) => {
      if (!response.url().startsWith("t3code://app")) return;
      // Only the window's own documents; a frame's document, such as the EPUB preview's, is an asset.
      const document = response.request().resourceType() === "document" && response.frame() === page.mainFrame();
      // Answered requests are kept too, so a check can show that a feature fetched its assets.
      this.record(response.status() >= 400 ? "failed-response" : "response", { url: response.url(), status: response.status(), document });
    });
    page.on("requestfailed", (request) => {
      if (request.url().startsWith("t3code://app")) this.record("failed-request", { url: request.url(), failure: request.failure()?.errorText ?? null, document: request.resourceType() === "document" && request.frame() === page.mainFrame() });
    });
    this.crashed = false;
    page.on("crash", () => {
      this.crashed = true;
      this.record("renderer-crash", {});
    });
    page.on("close", () => this.record("page-closed", {}));
    this.browser.on("disconnected", () => this.record("devtools-disconnected", {}));
    return page;
  }

  async disconnect() {
    if (this.browser) await this.browser.close().catch(() => {});
    this.browser = null;
    this.page = null;
  }

  /** Evaluates in the window with a time limit, so a stalled page cannot stall the check. */
  async evaluate(fn, arg, timeout = 8000) {
    // After a renderer crash Desktop gives the window a new renderer; reattach to it.
    if (!this.page || this.page.isClosed() || this.crashed) await this.connect(10_000);
    return Promise.race([this.page.evaluate(fn, arg), sleep(timeout).then(() => Promise.reject(new CheckFailure("The window did not answer within 8 seconds")))]).catch(async (error) => {
      if (!/crashed|closed|Target page|detached/iu.test(String(error.message))) throw error;
      await this.connect(10_000);
      return this.page.evaluate(fn, arg);
    });
  }

  async state() {
    return this.evaluate(() => {
      const composer = document.querySelector("[contenteditable=true]");
      return {
        href: location.href,
        hash: location.hash,
        title: document.title,
        timeOrigin: performance.timeOrigin,
        customFrontend: window.desktopBridge?.isCustomFrontend?.() ?? null,
        kiroshi: typeof window.__KIROSHI__ === "object" ? (window.__KIROSHI__.retention?.().state ?? "present") : null,
        unavailable: document.title === "Custom frontend unavailable",
        mismatch: Boolean(document.querySelector("#boot-error[data-kiroshi-desktop-recovery]")),
        bootShell: Boolean(document.getElementById("boot-shell")),
        composer: composer ? composer.innerText.trim() : null,
        marker: window.__signedCheckMarker ?? null,
      };
    });
  }

  /** Marks the loaded document, so a later reload is seen even if the route is unchanged. */
  async mark() {
    const marker = Math.random().toString(36).slice(2);
    await this.evaluate((value) => {
      window.__signedCheckMarker = value;
    }, marker);
    return marker;
  }

  /** Whether the app is usable: not Desktop's unavailable page, the sidebar and a main view rendered. */
  async appReady() {
    return this.evaluate(() => {
      if (document.title === "Custom frontend unavailable" || document.getElementById("boot-shell")) return false;
      const sidebar = document.querySelector('[aria-label="Search"], button[aria-label="New thread"]');
      const main = document.querySelector("[contenteditable=true], [role=switch], h1, h2");
      return Boolean(sidebar && main && document.body.innerText.trim().length > 0);
    }, undefined, 3000).catch(() => false);
  }

  /**
   * Waits for a usable window after `since` and reports how long it took: when the DOM check first
   * passed and when the display first showed the sidebar's text, which a screenshot of the window's
   * sidebar shows once it is painted. `kind` names what must have loaded.
   */
  async waitUsable(since, { kind = "kiroshi", timeout = 90_000, after = null } = {}) {
    let domAt = null;
    let state = null;
    const started = Date.now();
    while (Date.now() - started < timeout) {
      try {
        if (!this.page || this.page.isClosed()) await this.connect(5000).catch(() => {});
        state = await this.state();
        // `after` is the document the window held before: only a new document counts.
        const fresh = after === null || state.timeOrigin !== after;
        const loaded = fresh && (kind === "kiroshi" ? state.kiroshi !== null && state.customFrontend === true : kind === "bundled" ? state.customFrontend === false : state.customFrontend === true);
        if (loaded && !state.unavailable && !state.mismatch && (await this.appReady())) {
          domAt = Date.now();
          break;
        }
      } catch {}
      await sleep(100);
    }
    if (domAt === null) return { usable: false, kind, state, waitedMs: Date.now() - since };
    // The sidebar region holds text once painted; the startup splash leaves it almost blank.
    let visibleAt = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const colours = distinctColours(this.environment.region(0, 50, 250, 120));
      if (colours >= 12) {
        visibleAt = Date.now();
        break;
      }
      await sleep(250);
    }
    const timing = await this.evaluate(() => ({
      firstContentfulPaint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null,
      retention: window.__KIROSHI__?.retention?.() ?? null,
    })).catch(() => ({}));
    return { usable: true, kind, domReadyMs: domAt - since, visibleMs: visibleAt === null ? null : visibleAt - since, state, ...timing };
  }

  async waitRetention(timeout = 60_000) {
    return waitFor(async () => {
      const status = await this.evaluate(() => window.__KIROSHI__?.retention?.() ?? null);
      return status?.state === "complete" ? status : null;
    }, "Retention did not complete", timeout, 500);
  }

  // ---- Native input ----

  placeWindow() {
    this.environment.xdo("xdotool windowmove $W 0 0 windowsize $W 1440 900");
  }

  /** Whether Desktop's application menu is open: its top-level list opens at the window's left edge. */
  menuOpen() {
    const text = this.environment.desktopShell('for w in $(xdotool search --onlyvisible --name "" 2>/dev/null); do xdotool getwindowgeometry "$w" 2>/dev/null | tr "\\n" " "; echo; done');
    return /Position: 0,52 /u.test(text);
  }

  /**
   * Opens View in the application menu, as a user does with Alt and a click. Right after Desktop
   * starts the menu bar can ignore Alt until F10 and Escape reset it, so each try checks that the
   * menu opened.
   */
  async openViewMenu() {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      this.environment.xdo("xdotool keydown Alt_L; sleep 0.3; xdotool keyup Alt_L");
      await sleep(700);
      this.environment.desktopShell("xdotool mousemove 36 127 click 1");
      await sleep(700);
      if (this.menuOpen()) return;
      this.environment.log("menu-retry", { detail: `attempt ${attempt}` });
      this.environment.xdo("xdotool key F10; sleep 0.5; xdotool key Escape; sleep 0.3");
    }
    throw new CheckFailure("Desktop's View menu did not open");
  }

  /** Opens View in the application menu and activates a row. */
  async viewMenu(row, shot) {
    await this.openViewMenu();
    const evidence = shot ? this.environment.screenshot(shot) : undefined;
    this.environment.desktopShell(`xdotool mousemove 229 ${127 + row * 29} click 1`);
    this.environment.log("view-menu", { row, detail: Object.keys(VIEW).find((key) => VIEW[key] === row) });
    await sleep(500);
    this.releaseHeldKeys(`View menu row ${row}`);
    return evidence;
  }

  /** Opens View, takes a screenshot of the menu and closes it without choosing anything. */
  async peekViewMenu(shot) {
    await this.openViewMenu();
    const evidence = this.environment.screenshot(shot);
    // Two presses close the menu and leave the menu bar; a third would reach the page.
    this.environment.desktopShell("xdotool key Escape; sleep 0.2; xdotool key Escape");
    await sleep(400);
    this.releaseHeldKeys("closing the View menu");
    return evidence;
  }

  keys(combo) {
    this.environment.xdo(`xdotool key ${combo}`);
    this.environment.log("key", { detail: combo });
    this.releaseHeldKeys(`key ${combo}`);
  }

  /** The keys the X server holds down, by keysym name, from its keymap. */
  heldKeys() {
    const script = `python3 - <<'PY'
import ctypes, ctypes.util
x = ctypes.cdll.LoadLibrary(ctypes.util.find_library("X11"))
x.XOpenDisplay.restype = ctypes.c_void_p
display = ctypes.c_void_p(x.XOpenDisplay(b":99"))
keys = (ctypes.c_ubyte * 32)()
x.XQueryKeymap(display, keys)
x.XKeysymToString.restype = ctypes.c_char_p
x.XKeycodeToKeysym.restype = ctypes.c_ulong
names = [x.XKeysymToString(x.XKeycodeToKeysym(display, i * 8 + b, 0)) for i in range(32) for b in range(8) if keys[i] >> b & 1]
print(" ".join(name.decode() for name in names if name))
PY`;
    return this.environment.desktopShell(script).split(/\s+/u).filter(Boolean);
  }

  /**
   * Releases any key the X server still holds after this driver's native input and records it.
   * A key left down auto-repeats into whatever window has focus: a held Escape closes every menu
   * and dialog the window opens and reaches the terminal as a Meta prefix.
   */
  releaseHeldKeys(after) {
    const held = this.heldKeys();
    if (held.length === 0) return [];
    this.environment.desktopShell(`xdotool keyup ${held.join(" ")}`);
    const entry = { at: now(), after, keys: held, releasedNow: this.heldKeys().length === 0 };
    this.releasedKeys.push(entry);
    this.environment.log("held-keys-released", { detail: `${held.join(" ")} after ${after}` });
    return held;
  }

  /** The name of the active window that is not the main window, such as a dialog, or null. */
  activeDialog() {
    const id = this.environment.desktopShell("xdotool getactivewindow 2>/dev/null || true");
    const main = this.environment.desktopShell('xdotool search --onlyvisible --classname "com.t3tools.t3code" | head -1');
    if (!id || id === main) return null;
    return { id, name: this.environment.desktopShell(`xdotool getwindowname ${id} 2>/dev/null || true`) };
  }

  /** Whether Desktop's picker window is open. Its title is exactly "Custom frontend"; the main
   * window's title can start with the same words on the unavailable page. */
  pickerOpen() {
    return this.environment.desktopShell('xdotool search --onlyvisible --name "^Custom frontend$" || true').length > 0;
  }

  /**
   * Chooses a frontend through View → Use Custom Frontend…. `decision` answers Desktop's trust
   * dialog when it appears: "trust" or "cancel". Returns what the picker and dialog showed.
   */
  async choose(origin, { decision = "trust", shot }) {
    // Right after a start the menu bar can miss the first Alt; open the menu again if needed.
    for (let attempt = 1; ; attempt += 1) {
      await this.viewMenu(VIEW.customFrontend);
      const opened = await waitFor(() => this.pickerOpen(), "The custom frontend picker did not open", 6000).then(() => true, () => false);
      if (opened) break;
      if (attempt === 3) throw new CheckFailure("The custom frontend picker did not open after three tries of View → Use Custom Frontend…");
      this.environment.log("picker-retry", { detail: `attempt ${attempt}` });
      await sleep(1500);
    }
    const prefilled = this.environment.screenshot(`${shot}-picker`);
    this.environment.desktopShell(`xdotool key ctrl+a; xdotool type --delay 15 '${origin}'`);
    this.environment.log("picker-entered", { detail: origin });
    this.environment.desktopShell("xdotool key Return");
    await sleep(2500);
    const result = { origin, prefilled, dialog: null, pickerError: null };
    const dialog = this.activeDialog();
    const pickerOpen = this.environment.desktopShell('xdotool search --onlyvisible --name "^Custom frontend$" || true').length > 0;
    if (dialog && dialog.name !== "Custom frontend") {
      result.dialog = { screenshot: this.environment.screenshot(`${shot}-trust-dialog`), decision };
      // Desktop's dialog focuses Cancel; Tab moves to Trust and Use.
      this.environment.desktopShell(decision === "trust" ? `xdotool windowactivate --sync ${dialog.id}; xdotool key Tab Return` : `xdotool windowactivate --sync ${dialog.id}; xdotool key Escape`);
      this.environment.log("trust-dialog", { detail: decision });
      await sleep(1500);
      if (decision === "cancel" && this.environment.desktopShell('xdotool search --onlyvisible --name "^Custom frontend$" || true').length > 0) {
        result.pickerAfterCancel = this.environment.screenshot(`${shot}-picker-after-cancel`);
        this.environment.desktopShell('xdotool search --onlyvisible --name "^Custom frontend$" windowactivate --sync 2>/dev/null && xdotool key Escape || true');
      }
    } else if (pickerOpen) {
      // The picker stayed open: it shows why it refused the value.
      result.pickerError = this.environment.screenshot(`${shot}-picker-refused`);
      this.environment.desktopShell('xdotool search --onlyvisible --name "^Custom frontend$" windowactivate --sync 2>/dev/null && xdotool key Escape || true');
      await sleep(800);
      if (this.environment.desktopShell('xdotool search --onlyvisible --name "^Custom frontend$" || true').length > 0) this.environment.desktopShell('xdotool search --onlyvisible --name "^Custom frontend$" windowclose 2>/dev/null || true');
      await waitFor(() => this.environment.desktopShell('xdotool search --onlyvisible --name "^Custom frontend$" || true').length === 0, "The picker did not close", 10_000);
    }
    this.releaseHeldKeys(`View → Use Custom Frontend… ${origin}`);
    return result;
  }

  savedSource() {
    const text = this.environment.desktopShell("cat ~/.t3/userdata/desktop-settings.json 2>/dev/null || echo '{}'");
    return JSON.parse(text).customFrontend ?? null;
  }

  // ---- Process ----

  async launch(switches = this.switches) {
    this.launchedAt = Date.now();
    this.environment.log("desktop-launch", { detail: `${this.environment.desktopShell(`/harness/desktop.sh launch ${switches.join(" ")}`)} ${switches.join(" ")}`.trim() });
    await this.connect(60_000);
    // DevTools can answer before the X server shows the window, which placing it needs.
    await waitFor(() => this.environment.desktopShell('xdotool search --onlyvisible --classname "com.t3tools.t3code" | head -1 || true') !== "", "Desktop's window did not appear on the display", 30_000, 250);
    this.placeWindow();
    this.releaseHeldKeys("Desktop start");
    return this.launchedAt;
  }

  async quit() {
    await this.disconnect();
    const out = this.environment.desktopShell("/harness/desktop.sh quit || true");
    this.environment.log("desktop-quit", { detail: out });
    expect(this.environment.desktopShell("/harness/desktop.sh running") === "0", `Desktop did not quit: ${out}`);
  }

  /** The proportional set size, in kB, of each renderer process. */
  rendererMemory() {
    const text = this.environment.desktopShell("for p in $(pgrep -f -- '--type=renderer'); do printf '%s %s\\n' $p $(awk '/^Pss:/ {print $2}' /proc/$p/smaps_rollup 2>/dev/null); done");
    return text.split("\n").filter(Boolean).map((line) => line.split(" ").map(Number)).map(([pid, pss]) => ({ pid, pssKb: pss }));
  }
}

/** Raises on a window that reloaded, showed Desktop's unavailable page or left the build. */
export function sameDocument(before, after) {
  return before.timeOrigin === after.timeOrigin && after.marker === before.marker && !after.unavailable;
}

export const UNAVAILABLE = UNAVAILABLE_TITLE;
