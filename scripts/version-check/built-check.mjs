// Uses the emitted document and entry module with synthetic Desktop bridge responses. Stub the
// stock bootstrap so this check needs no server, user state, or Desktop installation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, version, playwright] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(join(playwright, "index.mjs")).href);
const manifest = JSON.parse(readFileSync(join(dist, ".vite", "manifest.json"), "utf8"));
const entry = manifest["index.html"]?.file;
const stock = manifest["src/bootstrap.ts"]?.file;
const main = manifest["src/main.tsx"]?.file;
assert.ok(entry && stock && main, "The built manifest must contain the document entry, stock bootstrap and main modules");

const origin = "http://kiroshi-version-check.invalid";
const recoverySelector = "#boot-shell > #boot-error[data-kiroshi-desktop-recovery]";
const otherVersion = version === "999.0.0" ? "998.0.0" : "999.0.0";
const nearVersion = version.includes("-") ? `${version}.1` : `${version}-nightly.1`;
const nightlyVersion = version === "0.1.17-nightly.20261215.6275"
  ? "0.1.18-nightly.20261215.6275"
  : "0.1.17-nightly.20261215.6275";
const cases = [
  { name: "matching Desktop", version, starts: true },
  { name: "another Desktop release in light theme", version: nightlyVersion, keyboard: true, channel: "Nightly", platform: "Linux x86_64" },
  { name: "another Desktop release in dark theme", version: nightlyVersion, keyboard: true, colorScheme: "dark", platform: "MacIntel" },
  { name: "a different release with a matching version prefix", version: nearVersion },
  { name: "a distant Desktop release", version: otherVersion },
  { name: "Desktop entry, styles and logo interrupted until reload", version, rejectEntry: true, platform: "Linux x86_64" },
  { name: "Desktop bootstrap rejected until reload", version, rejectBootstrap: true, platform: "Linux x86_64" },
  { name: "browser bootstrap rejected until reload", noBridge: true, rejectBootstrap: true },
  { name: "Desktop with no version" },
  { name: "Desktop with a blank version", version: " ", unknown: true },
  { name: "Desktop without a version method", missingMethod: true },
  { name: "Desktop whose version read rejects", rejects: true },
  { name: "Desktop whose version read never returns", hangs: true },
  { name: "Desktop without a restore action at 400×360", version: nightlyVersion, noRestore: true, platform: "Win32", viewport: { width: 400, height: 360 } },
  { name: "Desktop mismatch at 640×400", version: nightlyVersion, viewport: { width: 640, height: 400 } },
  { name: "production Desktop scheme without a bridge", noBridge: true, protocol: "t3code:" },
  { name: "development Desktop scheme without a bridge", noBridge: true, protocol: "t3code-dev:" },
  { name: "browser without a Desktop bridge", noBridge: true, starts: true },
];

async function assertRecoveryFits(page) {
  await page.evaluate(async () => { await document.fonts.ready; });
  const shell = await page.locator("#boot-shell").evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  assert.ok(shell.scrollHeight <= shell.clientHeight, `Recovery overflows the scrolling shell (${shell.scrollHeight}px in ${shell.clientHeight}px)`);
  assert.ok(shell.scrollWidth <= shell.clientWidth, "Recovery must fit the window width");
}

async function assertRenderedInter(page) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    const { root } = await session.send("DOM.getDocument");
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: `${recoverySelector} h1` });
    const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
    assert.ok(fonts.some((font) => font.isCustomFont && /^Inter(?: Variable)?$/u.test(font.familyName)), "Recovery heading must render in Inter on Linux");
  } finally {
    await session.detach();
  }
}

async function assertReloadsStartup(page, recovery, desktop) {
  await recovery.getByRole("heading", { name: "Kiroshi failed to start" }).waitFor({ timeout: 8_000 });
  const heading = recovery.getByRole("heading");
  assert.ok(await heading.evaluate((element) => document.activeElement === element));
  assert.equal(await heading.evaluate((element) => getComputedStyle(element).outlineStyle), "none");
  await assertRecoveryFits(page);
  assert.equal(await recovery.locator("[data-reason]").textContent(), "Kiroshi couldn’t load its startup files. Reload to try again.");
  assert.equal(await recovery.locator("[data-desktop-version]").count(), 0, "A bootstrap failure must not show a version mismatch");
  assert.equal(await recovery.locator("[data-native-recovery]").isVisible(), desktop);
  if (desktop) {
    assert.match(await recovery.locator("[data-native-recovery]").innerText(), /^If it keeps failing,/u);
    assert.ok(await recovery.locator("[data-menu-shortcut]").isVisible());
  }
  const before = await page.evaluate(() => performance.timeOrigin);
  const reload = recovery.getByRole("button", { name: "Reload" });
  await page.keyboard.press("Tab");
  assert.ok(await reload.evaluate((button) => document.activeElement === button), "Reload must be reachable from the recovery heading");
  await Promise.all([page.waitForEvent("domcontentloaded", { timeout: 8_000 }), page.keyboard.press("Enter")]);
  await page.waitForFunction(() => document.documentElement.dataset.stockBootstrapRan === "true");
  assert.notEqual(await page.evaluate(() => performance.timeOrigin), before, "Reload must create a new document");
  assert.equal(await recovery.count(), 0);
}

const browser = await chromium.launch();
try {
  for (const fixture of cases) {
    const page = await browser.newPage({ viewport: fixture.viewport ?? { width: 1280, height: 800 }, colorScheme: fixture.colorScheme ?? "light" });
    try {
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const requested = new Set();
      let refusedStartup = 0;
      let retryStartup = false;
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        requested.add(file);
        if (!retryStartup && fixture.rejectEntry && (file === "apple-touch-icon.png" || file.endsWith(".css"))) return route.abort();
        if (!retryStartup && ((fixture.rejectEntry && file === entry) || (fixture.rejectBootstrap && file === stock))) {
          refusedStartup += 1;
          return route.abort();
        }
        if (file === stock) {
          return route.fulfill({
            contentType: "text/javascript",
            body: 'document.documentElement.dataset.stockBootstrapRan = "true"; export const boot = Promise.resolve();',
          });
        }
        if (file === entry && fixture.protocol) {
          // Chromium does not register Electron's private schemes. Shadow only the emitted entry's
          // location binding, so its real protocol condition runs with each Desktop scheme.
          const built = readFileSync(join(dist, file), "utf8");
          return route.fulfill({
            contentType: "text/javascript",
            body: `const location = { protocol: ${JSON.stringify(fixture.protocol)} };\n${built}`,
          });
        }
        await route.fulfill({ path: join(dist, file) }).catch(() => route.abort());
      });
      if (!fixture.noBridge) {
        await page.addInitScript(({ version, missingMethod, rejects, hangs, starts, noRestore, channel, platform }) => {
          if (platform) Object.defineProperty(navigator, "platform", { value: platform });
          window.desktopBridge = {
            getAppBranding: () => channel ? { stageLabel: channel } : null,
          };
          if (!noRestore) {
            window.desktopBridge.restoreBundledFrontend = async () => {
              document.documentElement.dataset.restoreInvoked = "true";
              throw new Error("Synthetic restore failure");
            };
          }
          if (!missingMethod) {
            window.desktopBridge.getUpdateState = async () => {
              if (rejects) throw new Error("Synthetic version read failure");
              if (hangs) return new Promise(() => {});
              if (starts) await new Promise((resolve) => { window.resolveVersionRead = resolve; });
              return { currentVersion: version };
            };
          }
        }, fixture);
      }
      await page.goto(origin);

      const recovery = page.locator(recoverySelector);
      if (fixture.rejectBootstrap || fixture.rejectEntry) {
        await recovery.getByRole("heading").waitFor({ timeout: 8_000 });
        assert.ok(refusedStartup > 0, "The startup request must actually be refused");
        if (fixture.rejectEntry) assert.ok(!requested.has(stock), "A failed entry cannot start the bootstrap");
        assert.ok(!requested.has(main), "A startup failure cannot start the main module");
        retryStartup = true;
        await assertReloadsStartup(page, recovery, !fixture.noBridge);
      } else if (fixture.starts) {
        if (!fixture.noBridge) {
          await page.waitForFunction(() => typeof window.resolveVersionRead === "function");
          assert.ok(!requested.has(stock) && !requested.has(main), "Stock was requested before the Desktop version resolved");
          await page.evaluate(() => window.resolveVersionRead());
        }
        await page.waitForFunction(() => document.documentElement.dataset.stockBootstrapRan === "true");
        assert.equal(await recovery.count(), 0);
      } else {
        await page.waitForFunction((selector) => document.querySelector(selector) || document.documentElement.dataset.stockBootstrapRan, recoverySelector, { timeout: 10_000 });
        assert.ok(!requested.has(stock) && !requested.has(main), "Stock was requested on a blocked Desktop");
        const heading = recovery.getByRole("heading", { name: "Kiroshi failed to start" });
        await heading.waitFor();
        assert.ok(await heading.evaluate((element) => document.activeElement === element), "Recovery must focus its heading");
        assert.equal(await heading.evaluate((element) => getComputedStyle(element).outlineStyle), "none");
        await assertRecoveryFits(page);
        if (process.platform === "linux" && fixture.keyboard) await assertRenderedInter(page);
        assert.equal(await recovery.locator("[data-build-version]").textContent(), version);
        const installed = recovery.locator("[data-desktop-version]");
        const known = !fixture.unknown && fixture.version !== undefined;
        assert.equal(await installed.textContent(), known ? fixture.version : "Unknown");
        assert.equal(
          await recovery.locator("[data-reason]").textContent(),
          known
            ? "This Kiroshi build needs the Desktop release shown below. Restore the bundled frontend to continue."
            : "Kiroshi couldn’t read the installed Desktop version. Restore the bundled frontend to continue.",
        );
        if (fixture.version === nightlyVersion) {
          const lines = await installed.evaluate((element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return Array.from(range.getClientRects()).filter((rect) => rect.width > 0).length;
          });
          assert.equal(lines, 1, "The installed nightly version must stay on one line");
        }
        assert.equal(await page.evaluate(() => typeof window.__KIROSHI__), "undefined");
        if (fixture.channel) assert.equal(await page.title(), `Kiroshi (${fixture.channel})`);
        const restore = recovery.locator("button");
        const menuHint = recovery.locator("[data-native-recovery]");
        if (fixture.noRestore || fixture.noBridge) {
          assert.equal(await restore.isVisible(), false, "Restore button must be hidden without a bridge action");
          assert.ok(await menuHint.isVisible(), "The native menu hint must be visible without a restore action");
          if (fixture.viewport) {
            const hint = await menuHint.boundingBox();
            assert.ok(hint && hint.y + hint.height <= fixture.viewport.height, "The native recovery action must be in view in a small window");
          }
        }
        if (fixture.keyboard) {
          await page.keyboard.press("Tab");
          assert.ok(await restore.evaluate((button) => document.activeElement === button && button.matches(":focus-visible")), "Restore must be reachable from the recovery heading");
          const contrast = await restore.evaluate((button) => {
            const luminance = (color) => {
              const [red, green, blue] = color.match(/\d+/g).map((component) => {
                const value = Number(component) / 255;
                return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
            };
            const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(button);
            if (outlineStyle === "none" || parseFloat(outlineWidth) === 0) return 0;
            const ring = luminance(outlineColor);
            const shellBackground = getComputedStyle(document.querySelector("#boot-shell")).backgroundColor;
            const paintedBackground = shellBackground === "rgba(0, 0, 0, 0)" ? getComputedStyle(document.body).backgroundColor : shellBackground;
            const canvas = luminance(paintedBackground);
            return (Math.max(ring, canvas) + 0.05) / (Math.min(ring, canvas) + 0.05);
          });
          assert.ok(contrast >= 3, `Restore focus ring contrast is ${contrast.toFixed(2)}:1; expected at least 3:1`);
          process.stdout.write(`Restore focus contrast (${fixture.colorScheme ?? "light"}): ${contrast.toFixed(2)}:1\n`);
          await page.keyboard.press("Enter");
          const status = recovery.getByText("Desktop couldn’t restore the bundled frontend from this page.");
          await status.waitFor();
          const statusGap = await status.evaluate((element) => {
            const actions = element.previousElementSibling;
            return element.getBoundingClientRect().top - actions.getBoundingClientRect().bottom;
          });
          assert.equal(Math.round(statusGap), 8, "Failed restore status must have the stock 8px action gap");
          assert.equal(await page.locator("html").getAttribute("data-restore-invoked"), "true");
          assert.ok(await menuHint.isVisible(), "Failed restore must show the native menu hint");
          assert.ok(await restore.isEnabled(), "Restore can be retried");
        }
        if (fixture.platform) {
          assert.equal(await menuHint.locator("[data-menu-shortcut]").isVisible(), fixture.platform !== "MacIntel");
        }
      }
      assert.deepEqual(errors, []);
      process.stdout.write(`PASS ${fixture.name}\n`);
    } catch (error) {
      throw new Error(`${fixture.name}: ${error.message}`, { cause: error });
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
