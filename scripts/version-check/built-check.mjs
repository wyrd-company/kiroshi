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
const cases = [
  { name: "matching Desktop", version, starts: true },
  { name: "another Desktop release in light theme", version: otherVersion, keyboard: true, channel: "Nightly", platform: "linux" },
  { name: "another Desktop release in dark theme", version: otherVersion, keyboard: true, colorScheme: "dark", platform: "darwin" },
  { name: "a different release with a matching version prefix", version: nearVersion },
  { name: "Desktop with no version" },
  { name: "Desktop with a blank version", version: " ", unknown: true },
  { name: "Desktop without a version method", missingMethod: true },
  { name: "Desktop whose version read rejects", rejects: true },
  { name: "Desktop whose version read never returns", hangs: true },
  { name: "Desktop without a restore action at 400×360", version: otherVersion, noRestore: true, platform: "win32", viewport: { width: 400, height: 360 } },
  { name: "production Desktop scheme without a bridge", noBridge: true, protocol: "t3code:" },
  { name: "development Desktop scheme without a bridge", noBridge: true, protocol: "t3code-dev:" },
  { name: "browser without a Desktop bridge", noBridge: true, starts: true },
];

const browser = await chromium.launch();
try {
  for (const fixture of cases) {
    const page = await browser.newPage({ viewport: fixture.viewport ?? { width: 1280, height: 800 }, colorScheme: fixture.colorScheme ?? "light" });
    try {
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const requested = new Set();
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        requested.add(file);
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
      if (fixture.starts) {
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
        assert.equal(await page.evaluate(() => document.scrollingElement.scrollHeight), await page.evaluate(() => innerHeight), "Recovery must not overflow the document");
        assert.equal(await page.evaluate(() => document.querySelector("#boot-shell").scrollWidth), await page.evaluate(() => document.querySelector("#boot-shell").clientWidth), "Recovery must fit the window width");
        assert.equal(await recovery.locator("[data-build-version]").textContent(), version);
        assert.equal(await recovery.locator("[data-desktop-version]").textContent(), fixture.unknown ? "Unknown" : fixture.version ?? "Unknown");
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
          await recovery.getByText("Desktop couldn’t restore the bundled frontend from this page.").waitFor();
          assert.equal(await page.locator("html").getAttribute("data-restore-invoked"), "true");
          assert.ok(await menuHint.isVisible(), "Failed restore must show the native menu hint");
          assert.ok(await restore.isEnabled(), "Restore can be retried");
        }
        if (fixture.platform) {
          assert.equal(await menuHint.locator("[data-menu-shortcut]").isVisible(), fixture.platform !== "darwin");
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
