// Uses the emitted document and entry module with synthetic Desktop bridge responses. Stub the
// stock bootstrap so this check needs no server, user state, or Desktop installation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, version, playwright] = process.argv.slice(2);
const { chromium } = await import(pathToFileURL(join(playwright, "index.mjs")).href);
const manifest = JSON.parse(readFileSync(join(dist, ".vite", "manifest.json"), "utf8"));
const stock = manifest["src/bootstrap.ts"]?.file;
const main = manifest["src/main.tsx"]?.file;
assert.ok(stock && main, "The built manifest must contain the stock bootstrap and main modules");

const origin = "http://kiroshi-version-check.invalid";
const otherVersion = version === "999.0.0" ? "998.0.0" : "999.0.0";
const cases = [
  { name: "matching Desktop", version, starts: true },
  { name: "another Desktop release", version: otherVersion },
  { name: "Desktop with no version" },
  { name: "Desktop with a blank version", version: " ", unknown: true },
  { name: "Desktop without a version method", missingMethod: true },
  { name: "Desktop whose version read rejects", rejects: true },
  { name: "Desktop whose version read never returns", hangs: true },
  { name: "browser without a Desktop bridge", browser: true, starts: true },
];

const browser = await chromium.launch();
try {
  for (const fixture of cases) {
    const page = await browser.newPage();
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
        await route.fulfill({ path: join(dist, file) }).catch(() => route.abort());
      });
      if (!fixture.browser) {
        await page.addInitScript(({ version, missingMethod, rejects, hangs, starts }) => {
          window.desktopBridge = {
            restoreBundledFrontend: async () => {
              document.documentElement.dataset.restoreInvoked = "true";
              throw new Error("Synthetic restore failure");
            },
          };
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

      if (fixture.starts) {
        if (!fixture.browser) {
          await page.waitForFunction(() => typeof window.resolveVersionRead === "function");
          assert.ok(!requested.has(stock) && !requested.has(main), "Stock was requested before the Desktop version resolved");
          await page.evaluate(() => window.resolveVersionRead());
        }
        await page.waitForFunction(() => document.documentElement.dataset.stockBootstrapRan === "true");
        assert.equal(await page.locator("#kiroshi-desktop-recovery").count(), 0);
      } else {
        const recovery = page.locator("#kiroshi-desktop-recovery");
        await page.waitForFunction(() => document.getElementById("kiroshi-desktop-recovery") || document.documentElement.dataset.stockBootstrapRan, null, { timeout: 10_000 });
        assert.ok(!requested.has(stock) && !requested.has(main), "Stock was requested on a blocked Desktop");
        await recovery.getByRole("heading", { name: "Kiroshi couldn’t start" }).waitFor();
        assert.equal(await recovery.locator("[data-build-version]").textContent(), version);
        assert.equal(await recovery.locator("[data-desktop-version]").textContent(), fixture.unknown ? "Unknown" : fixture.version ?? "Unknown");
        assert.equal(await page.evaluate(() => typeof window.__KIROSHI__), "undefined");
        if (fixture.version === otherVersion) {
          const restore = recovery.getByRole("button", { name: "Restore Bundled Frontend" });
          await page.keyboard.press("Tab");
          assert.ok(await restore.evaluate((button) => document.activeElement === button), "Restore must be reachable from the recovery heading");
          await page.keyboard.press("Enter");
          await recovery.getByText("Desktop couldn’t restore the bundled frontend from this page.").waitFor();
          assert.equal(await page.locator("html").getAttribute("data-restore-invoked"), "true");
          assert.ok(await recovery.getByText("View → Restore Bundled Frontend").isVisible());
          assert.ok(await restore.isEnabled(), "Restore can be retried");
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
