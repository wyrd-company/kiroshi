// The scenes of the user documentation, in the order in which one window plays them. Each scene takes the
// pictures that its first line names. `node scenes.mjs <scene>…` plays only those, in a window that has
// played what stands before them.
import { ask, closePanel, detailsToggle, emptyComposer, openSurface, openWindow, page, record, rest, send, settleIn, signIn, sleep, useModel } from "./window.mjs";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExample ben@laptop";
const shot = (p, name, options = {}) => p.screenshot({ path: `/out/${name}.png`, ...options });
const newThread = async (p) => {
  await p.getByRole("button", { name: "New thread" }).first().click();
  await sleep(1_200);
};
/** The smallest box around some elements, with room around it. */
async function around(p, locators, { left = 12, top = left, right = left, bottom = top } = {}) {
  const boxes = await Promise.all(locators.map((each) => each.boundingBox()));
  const x = Math.min(...boxes.map((box) => box.x)) - left;
  const y = Math.min(...boxes.map((box) => box.y)) - top;
  return { x, y, width: Math.max(...boxes.map((box) => box.x + box.width)) + right - x, height: Math.max(...boxes.map((box) => box.y + box.height)) + bottom - y };
}
const card = (p) => p.locator("[data-thread-details-card]").last();
async function openDetails(p) {
  if (!(await card(p).isVisible().catch(() => false))) await detailsToggle(p).click();
  await sleep(600);
}

const scenes = {
  /** No picture. Ben signs in and adds the team's server. */
  async arrive() {
    const p = await openWindow();
    await signIn(p, "ben");
    await settleIn(p);
  },

  /** hero.gif and first-plugin.png. The threads that the other scenes use begin here. */
  async work() {
    const p = await page();
    for (const message of ["Why is the product search slow?", "Send receipts by email."]) {
      await newThread(p);
      await useModel(p, "opus");
      await send(p, message);
      await sleep(4_000);
    }
    await newThread(p);
    await useModel(p, "opus");
    await send(p, "How many fields does the checkout form have?");
    await sleep(5_000);
    await openSurface(p, "Decisions");
    await rest(p);
    await record(p, "hero", async () => {
      await sleep(800);
      await send(p, "Shorten the checkout, and record what we decide.");
      await p.getByText("I recorded what we decided").waitFor({ timeout: 25_000 });
      await sleep(1_500);
    });
    await openDetails(p);
    await rest(p);
    await shot(p, "first-plugin");
  },

  /** kiroshi-sign-in.png, kiroshi-required-setup.png and setup-first.gif. While Ben is signed out, the team begins to require Git Identity. */
  async again() {
    const p = await page();
    await closePanel(p);
    await p.getByText("Shorten the checkout", { exact: true }).first().click();
    await sleep(1_000);
    const thread = await p.evaluate(() => location.hash);
    await p.evaluate(() => void (location.hash = "#/settings/plugins"));
    await p.getByRole("button", { name: "Sign out", exact: true }).click();
    // The window has the thread open again, under the screen that asks for the sign-in.
    await p.evaluate((hash) => void (location.hash = hash), thread);
    await ask("plugin", { name: "git-identity", use: "required" });
    await sleep(1_500);
    await p.getByRole("button", { name: "Sign in", exact: true }).waitFor();
    await rest(p);
    await shot(p, "kiroshi-sign-in", { clip: { x: 360, y: 250, width: 720, height: 400 } });
    await record(p, "setup-first", async () => {
      await sleep(1_500);
      await signIn(p, "ben");
      const key = p.getByLabel("SSH public key");
      await key.waitFor();
      await sleep(2_500);
      await key.fill("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA…");
      await p.getByRole("button", { name: "Continue", exact: true }).click();
      await sleep(2_500);
      await shot(p, "kiroshi-required-setup", { clip: { x: 360, y: 120, width: 720, height: 660 } });
      await key.fill(KEY);
      await sleep(1_500);
      await p.getByRole("button", { name: "Continue", exact: true }).click();
      await key.waitFor({ state: "detached" });
      await sleep(2_000);
    });
  },

  /** details-widget.png, panel-surfaces.png and plugin-form.png */
  async parts() {
    const p = await page();
    await closePanel(p);
    await openDetails(p);
    const row = p.locator("[data-kiroshi-row]").filter({ hasText: "Storefront" }).last();
    await rest(p);
    // From the workspace rows of T3 Code to the budget, without what other plugins add below it.
    const clip = async () => ({ ...(await around(p, [card(p)], { left: 8 })), height: (await around(p, [row], { left: 8 })).y + (await row.boundingBox()).height + 16 - (await card(p).boundingBox()).y + 8 });
    await shot(p, "details-widget.part.closed", { clip: await clip() });
    await row.getByRole("button").first().click();
    await rest(p);
    await shot(p, "details-widget.part.open", { clip: await clip() });
    await row.getByRole("button").first().click();
    await openSurface(p, "Bookmarks");
    await p.getByRole("button", { name: "Add panel surface" }).click();
    await sleep(500);
    const menu = p.getByRole("menu").last();
    await shot(p, "panel-surfaces", { clip: await around(p, [menu], { left: 10 }) });
    await p.keyboard.press("Escape");
    await p.getByRole("button", { name: "Add a link" }).click();
    await p.getByLabel("Address").fill("preview.example.com");
    await p.getByRole("button", { name: "Save", exact: true }).click();
    await sleep(500);
    const form = p.locator("form").filter({ has: p.getByLabel("Address") });
    await p.mouse.move(5, 500);
    await shot(p, "plugin-form", { clip: await around(p, [form], { left: 10 }) });
    await p.getByRole("button", { name: "Cancel", exact: true }).click();
  },

  /** details-menu.png and composer-popup.png */
  async popups() {
    const p = await page();
    await closePanel(p);
    await openDetails(p);
    // Under remote control, the release of the right button closes the menu again. So only the event is sent.
    await card(p).getByText("Changes").evaluate((node) => {
      const { x, y } = node.getBoundingClientRect();
      node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: x - 60, clientY: y }));
    });
    await sleep(500);
    await shot(p, "details-menu", { clip: await around(p, [card(p), p.getByRole("menu").last()], { left: 10 }) });
    await p.keyboard.press("Escape");
    await p.getByRole("button", { name: "Quick Prompts" }).last().click();
    await sleep(900);
    await p.keyboard.press("ArrowDown");
    await sleep(500);
    await shot(p, "composer-popup", { clip: { x: 256, y: 330, width: 1_184, height: 570 } });
    await p.keyboard.press("Escape");
  },

  /** citation-comment.png */
  async cite() {
    const p = await page();
    await closePanel(p);
    const said = p.getByText("The checkout asks for the address first now").last();
    const box = await said.boundingBox();
    await p.mouse.move(box.x + 2, box.y + 10);
    await p.mouse.down();
    await p.mouse.move(box.x + 330, box.y + 10, { steps: 12 });
    await p.mouse.up();
    await sleep(500);
    await p.getByRole("button", { name: "Cite selection in composer" }).click();
    await sleep(700);
    await p.keyboard.type("Keep the old page for a month.");
    await sleep(300);
    const editor = p.getByRole("dialog").last();
    await shot(p, "citation-comment", { clip: await around(p, [editor], { left: 40, top: 60 }) });
    await editor.getByRole("button", { name: "Cancel", exact: true }).click();
    await emptyComposer(p);
  },

  /** sidebar-dot.png and sidebar-plugins.png */
  async sidebar() {
    const p = await page();
    await closePanel(p);
    const icon = p.getByRole("button", { name: /^Releases/u }).or(p.getByRole("link", { name: /^Releases/u })).last();
    await rest(p);
    const { y, height } = await icon.boundingBox();
    await shot(p, "sidebar-dot", { clip: { x: 0, y: y - 10, width: 256, height: height + 20 } });
    await p.locator('button[aria-label^="Projects"]').first().click();
    await sleep(500);
    await shot(p, "sidebar-plugins", { clip: { x: 0, y: 0, width: 720, height: 900 } });
    await p.keyboard.press("Escape");
  },

  /** message-check.png */
  async budget() {
    const p = await page();
    await closePanel(p);
    await newThread(p);
    await useModel(p, "sonnet");
    await send(p, "Write the notes for the new checkout.");
    await p.getByText("Not sent. The Storefront budget").waitFor();
    await p.mouse.move(5, 500);
    await sleep(600);
    await shot(p, "message-check", { clip: { x: 340, y: 360, width: 1_016, height: 290 } });
    await p.getByRole("button", { name: "Back to the message" }).click();
    await emptyComposer(p);
  },

  /** settings-plugins.png, settings-plugin.png and plugin-places.png */
  async settings() {
    const p = await page();
    await p.evaluate(() => void (location.hash = "#/settings/plugins"));
    await sleep(1_500);
    await p.locator('[data-kiroshi-plugin="wyrd.quick-prompts"]').click();
    await p.getByRole("switch", { name: "Use Quick Prompts" }).click();
    await sleep(900);
    const back = () => p.getByRole("navigation", { name: "Settings breadcrumb" }).getByRole("link", { name: "Plugins" }).click();
    await back();
    await sleep(700);
    await rest(p);
    await shot(p, "settings-plugins");
    await p.locator('[data-kiroshi-plugin="wyrd.git-identity"]').click();
    await sleep(900);
    await rest(p);
    await shot(p, "settings-plugin");
    await back();
    await p.locator('[data-kiroshi-plugin="wyrd.bookmarks"]').click();
    await sleep(900);
    const places = p.locator("section, [data-settings-section]").filter({ hasText: "Where it shows" }).last();
    await places.scrollIntoViewIfNeeded();
    await rest(p);
    await shot(p, "plugin-places", { clip: await around(p, [places], { left: 10 }) });
    await back();
    await p.locator('[data-kiroshi-plugin="wyrd.quick-prompts"]').click();
    await p.getByRole("switch", { name: "Use Quick Prompts" }).click();
    await sleep(700);
    await p.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  },

  /** plugin-places-map.png */
  async map() {
    const p = await page();
    await ask("plugin", { name: "checks" }).catch(() => {});
    await sleep(2_500);
    await p.getByText("Shorten the checkout", { exact: true }).first().click();
    await sleep(1_200);
    await openSurface(p, "Bookmarks");
    await openDetails(p);
    // The action under the message shows while it has the focus, and the popup while the pointer is on its thread.
    await p.locator("[data-kiroshi-action]").last().focus();
    await p.getByText("Faster product search", { exact: true }).first().hover();
    await p.locator("[data-kiroshi-hover-row]").waitFor();
    await sleep(600);
    const row = (text) => p.locator("[data-kiroshi-row]").filter({ hasText: text });
    const numbered = [
      [1, row("Ship the new checkout").last()],
      [2, p.getByText("Pinned", { exact: true }).last(), 78],
      [3, p.getByText(/Winter release/u).first()],
      [4, p.getByRole("button", { name: /^Releases/u }).or(p.getByRole("link", { name: /^Releases/u })).last()],
      [5, p.getByRole("button", { name: "Quick Prompts" }).last()],
      [6, row("12% left").last()],
      [7, row("The build of this branch failed").last()],
      [8, p.locator("[data-kiroshi-action]").last()],
      [9, p.getByRole("button", { name: "Checks", exact: true }).last()],
      [10, p.locator("[data-kiroshi-hover-row]").last()],
    ];
    for (const [number, place, right = 0] of numbered) {
      const { x, y, width } = await place.boundingBox();
      await p.evaluate(
        ({ number, x, y }) => {
          const mark = Object.assign(document.createElement("div"), { textContent: number, className: "capture-number", popover: "manual" });
          mark.style.cssText = `position:fixed;inset:auto;left:${x}px;top:${y}px;width:24px;height:24px;margin:0;padding:0;border:2px solid #fff;border-radius:50%;background:#d1004f;color:#fff;font:600 13px/20px system-ui;text-align:center;pointer-events:none`;
          document.body.append(mark);
          mark.showPopover();
        },
        { number, x: Math.max(2, (width > 60 ? x - 26 : x + width - 4) + right), y: Math.max(2, y - 14) },
      );
    }
    await shot(p, "plugin-places-map");
    await p.evaluate(() => document.querySelectorAll(".capture-number").forEach((mark) => mark.remove()));
  },
};

const chosen = process.argv.slice(2);
for (const [name, scene] of Object.entries(scenes)) {
  if (chosen.length > 0 && !chosen.includes(name)) continue;
  console.log(`scene ${name}`);
  await scene();
}
process.exit(0);
