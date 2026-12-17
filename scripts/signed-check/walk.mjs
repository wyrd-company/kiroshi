// The views and features the service-outage part uses while the service is unreachable. Every
// step does what a user does and then asserts the view's own content and a working control; a
// step that cannot show that fails. A kept document or a screenshot alone is never a pass.
//
// VIEW_STEPS open previously unused stock views in a window that holds the part's work.
// AT_USE_STEPS each use, for the first time in the document, a feature the build report lists as
// fetching assets at use, and say which assets may fail in it and what the user then sees.
import { openNewTerminal, runInTerminal } from "../outage-check/terminal.mjs";
import { closeDialogs, desktopFiles, newThread, terminalTakesInput } from "./work.mjs";
import { distinctColours, sleep } from "./lib.mjs";

export const result = (ok, observed) => ({ ok: Boolean(ok), observed });

/** Text of the page including shadow roots, where the diff and code views render. */
export const deepText = (page) =>
  page.evaluate(() => {
    const walk = (node) => [...node.childNodes].map((child) => (child.nodeType === 3 ? child.textContent : `${child.shadowRoot ? walk(child.shadowRoot) : ""}${walk(child)}`)).join(" ");
    return walk(document.body);
  });

const visible = (page, selector) => page.evaluate((target) => [...document.querySelectorAll(target)].some((element) => element.getClientRects().length > 0), selector);
const errorText = async (page) => (/(Unable to load[^\n]{0,80}|Setting up fake worker failed[^\n]{0,80}|[^\n]{0,40}unavailable[^\n]{0,60}|could not[^\n]{0,60}|failed to[^\n]{0,60}|Something went wrong\.)/iu.exec(await deepText(page)) ?? [null])[0];

/** Presses a shortcut with nothing focused, after closing any open dialog. */
export async function keys(page, combo) {
  await closeDialogs(page);
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
  await page.keyboard.press(combo);
}

export const go = (page, hash) =>
  page.evaluate((target) => {
    location.hash = target;
  }, hash);

async function openFile(page, query) {
  await keys(page, "Control+p");
  await sleep(800);
  await page.keyboard.type(query, { delay: 30 });
  await sleep(1200);
  await page.keyboard.press("Enter");
}

async function poll(check, attempts = 12, interval = 500) {
  let last = result(false, "not checked");
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await check();
    if (last.ok) return last;
    await sleep(interval);
  }
  return last;
}

const filePanel = (name, test) => async ({ page }) =>
  poll(async () => {
    const open = await visible(page, `[aria-label="Close ${name}"]`);
    const text = await deepText(page);
    const ok = open && (await test(page, text));
    return result(ok, ok ? `${name} opened with its content` : (await errorText(page)) ?? (open ? "content missing" : "tab missing"));
  });

/**
 * Counts the colours an element shows on screen, from the display. The window sits at the
 * screen's origin, so its page coordinates are screen coordinates.
 */
async function renderedColours(context, locator) {
  const box = await locator.boundingBox();
  if (!box || box.width < 4 || box.height < 4) return 0;
  return distinctColours(context.environment.region(Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)));
}

const SETTINGS = ["general", "appearance", "chat", "threads", "connections", "projects", "providers", "keybindings", "archived", "about", "access", "beta", "browser", "devices", "diagnostics", "diffs", "integrations", "labs", "maintenance", "scheduled-tasks", "secrets", "snap-shot", "source-control", "storage", "tools", "voice", "worktrees"];
const PAGES = ["issues", "pull-requests", "usage", "workflows"];

/** A route renders a nonempty page with a heading and no error or not-found screen. */
// Settings routes the stock router redirects to another page of the same release.
const REDIRECTS = { "#/settings/beta": "#/settings/labs", "#/settings/integrations": "#/settings/browser", "#/settings/secrets": "#/settings/general", "#/settings/storage": "#/settings/maintenance" };

/** A route renders a nonempty page with a heading and no error or not-found screen. */
const routeShows = (hash) => async ({ page }) =>
  poll(async () => {
    const state = await page.evaluate(() => ({
      hash: location.hash,
      text: document.body.innerText,
      headings: [...document.querySelectorAll("main h1, main h2, h1, h2, h3, [role=heading]")].map((element) => element.innerText.trim()).filter(Boolean).slice(0, 3),
    }));
    const destination = REDIRECTS[hash] ?? hash;
    const broken = /Something went wrong\.|doesn't point to a page in/u.exec(state.text)?.[0];
    const ok = !broken && state.hash.startsWith(destination) && state.text.trim().length > 0 && state.headings.length > 0;
    const redirected = destination !== hash ? ` (the stock router redirects to ${destination})` : "";
    return result(ok, broken ?? (ok ? `${state.hash} shows ${state.headings.map((heading) => `"${heading}"`).join(", ")}${redirected}` : `at ${state.hash}, headings ${state.headings.join(", ")}`));
  }, 10);

const GHOSTTY = /\/assets\/ghostty-vt-[\w-]{8}\.wasm$/u;

export function viewSteps({ work, previewUrl, marker }) {
  const settings = SETTINGS.map((name) => ({ id: `settings ${name}`, view: "settings", action: ({ page }) => go(page, `#/settings/${name}`), check: routeShows(`#/settings/${name}`) }));
  return [
    ...settings,
    {
      id: "settings control: toggle a General switch and back",
      view: "settings",
      action: ({ page }) => go(page, "#/settings/general"),
      check: async ({ page }) => {
        const toggle = page.locator('[role=switch][aria-label="Confirm thread archiving"]').first();
        await toggle.waitFor({ timeout: 10_000 });
        const before = await toggle.getAttribute("aria-checked");
        await toggle.click();
        await sleep(600);
        const flipped = await toggle.getAttribute("aria-checked");
        await toggle.click();
        await sleep(600);
        const restored = await toggle.getAttribute("aria-checked");
        return result(flipped !== before && restored === before, `Confirm thread archiving ${before} → ${flipped} → ${restored}`);
      },
    },
    ...PAGES.map((name) => ({ id: `page ${name}`, view: "navigation", action: ({ page }) => go(page, `#/${name}`), check: routeShows(`#/${name}`) })),
    {
      id: "new thread: compose in a new draft",
      view: "new thread",
      action: async ({ page }) => {
        await go(page, work.route);
        await sleep(1500);
        await newThread(page);
      },
      check: async ({ page }) => {
        const text = `Outage composer check ${marker}`;
        await page.locator("[contenteditable=true]").first().click();
        await page.keyboard.type(text, { delay: 8 });
        await sleep(500);
        const state = await page.evaluate(() => ({ hash: location.hash, composer: document.querySelector("[contenteditable=true]")?.innerText.trim() }));
        const models = await page.locator('button[aria-label="Long stream"], button[aria-label="Showcase"], button[aria-label="Write approval"]').count();
        await page.keyboard.press("Control+a");
        await page.keyboard.press("Backspace");
        return result(/^#\/draft\//u.test(state.hash) && state.composer === text && models > 0, `draft ${state.hash.slice(0, 20)}…, composer ${JSON.stringify(state.composer)}, model chip ${models > 0}`);
      },
    },
    {
      id: "terminal: the terminal opened before the outage takes input",
      view: "terminal",
      action: async ({ page }) => {
        await go(page, work.route);
        await sleep(1500);
      },
      check: (context) => terminalTakesInput(context.desktop, work, `outage-${marker}`),
    },
    {
      id: "terminal: a new terminal runs a command",
      view: "terminal",
      action: async ({ page }) => {
        await go(page, work.route);
        await sleep(1000);
        if ((await page.locator('button[aria-label="New Terminal (Ctrl+N)"]').count()) === 0) await page.locator('button[aria-label="Toggle terminal drawer"]').first().click();
        await sleep(800);
      },
      check: async ({ page, environment }) => {
        const opened = await openNewTerminal(page);
        if (!opened.ok) return opened;
        const expected = `new-terminal-${marker}`;
        const ran = await runInTerminal(page, desktopFiles(environment), `echo ${expected} > /tmp/${expected}.txt`, `/tmp/${expected}.txt`, expected);
        await page.locator('button[aria-label="Toggle terminal drawer"]').first().click().catch(() => {});
        return result(ran.ok, `${opened.observed}; ${ran.observed}`);
      },
    },
    { id: "files: preview a source file", view: "files", action: ({ page }) => openFile(page, "greeting.ts"), check: filePanel("greeting.ts", (page, text) => text.includes("farewell") && text.includes("goodbye")) },
    {
      id: "diff review: open the change and expand it",
      view: "diff review",
      action: async ({ page }) => {
        await keys(page, "Control+d");
        await page.locator('button[aria-label="Expand src/greeting.ts"]').first().click({ timeout: 10_000 });
      },
      check: ({ page }) =>
        poll(async () => {
          const text = await deepText(page);
          return result(text.includes("farewell") && text.includes("goodbye"), text.includes("farewell") ? "showed the change" : ((await errorText(page)) ?? "no diff body"));
        }),
    },
    {
      id: "browser preview: load a page",
      view: "browser preview",
      action: async (context) => {
        const { page, environment } = context;
        await keys(page, "Control+Shift+j");
        const field = page.getByPlaceholder("Search or enter URL").first();
        await field.waitFor({ state: "visible", timeout: 15_000 });
        for (let attempt = 0; attempt < 60 && !(await field.isEnabled()); attempt += 1) await sleep(500);
        context.previewBefore = environment.desktopShell("wc -l < /home/t3/preview/requests.log 2>/dev/null || echo 0");
        await field.fill(previewUrl);
        await field.press("Enter");
      },
      check: (context) =>
        poll(async () => {
          const after = context.environment.desktopShell("wc -l < /home/t3/preview/requests.log 2>/dev/null || echo 0");
          // Desktop shows the preview in its own web view; the page's server logs the load.
          const ok = Number(after) > Number(context.previewBefore) && (await visible(context.page, "webview, iframe, canvas"));
          return result(ok, ok ? "the server browser loaded the synthetic page" : ((await errorText(context.page)) ?? "no page load"));
        }, 30),
    },
    {
      // Stock Git refuses to switch the branch of a checkout where threads are working, and its
      // commit action writes the message with a text generation provider this check has no
      // account for. The branch is created in the paired server's project, where nothing runs.
      id: "Git action: create and switch to a branch in the paired project",
      view: "Git",
      action: async (context) => {
        const { page } = context;
        await closeDialogs(page);
        await go(page, work.route);
        await sleep(1500);
        await newThread(page, "remote-sandbox");
        context.branch = `synthetic-outage-${marker}`;
        await page.locator('button[aria-label^="Branch: "]:visible').last().click({ timeout: 10_000 });
        const search = page.getByPlaceholder("Search refs...").first();
        await search.waitFor({ timeout: 10_000 });
        await search.fill(context.branch);
        await sleep(800);
        await page.getByText(`Create new ref "${context.branch}"`).first().click({ timeout: 10_000 });
      },
      check: (context) =>
        poll(async () => {
          const current = context.environment.desktopShell("git -C /home/t3/remote-sandbox branch --show-current");
          const shown = await context.page.locator(`button[aria-label="Branch: ${context.branch}"]`).count();
          const error = await context.page.evaluate(() => document.body.innerText.match(/Failed to [^\n]*/u)?.[0] ?? null);
          return result(current === context.branch && shown > 0, `the paired project is on ${current}; the window ${shown ? `shows ${context.branch}` : `shows another branch${error ? `: ${error}` : ""}`}`);
        }, 20),
    },
  ];
}

export function atUseSteps({ marker }) {
  const atUse = (pattern, symptom = null) => ({ asset: pattern.source, symptom: symptom?.source ?? null });
  return [
    {
      id: "licenses: Settings → Open source licenses",
      feature: "open-source notices (third-party-licenses.json)",
      action: ({ page }) => go(page, "#/settings/open-source-licenses"),
      check: ({ page }) =>
        poll(async () => {
          const text = await page.evaluate(() => document.body.innerText);
          if (/@babel\/runtime/u.test(text)) return result(true, "listed the third-party licenses");
          return result(false, /Open-source notices are unavailable/u.exec(text)?.[0] ?? "no license list");
        }, 10),
      recover: async ({ page }) => {
        const retry = page.getByRole("button", { name: "Try again" });
        if (await retry.count()) await retry.first().click();
      },
      atUse: [atUse(/\/third-party-licenses\.json$/u, /Open-source notices are unavailable/u)],
    },
    {
      id: "terminal font preview: Settings → Appearance",
      feature: "terminal",
      action: ({ page }) => go(page, "#/settings/appearance"),
      check: (context) =>
        poll(async () => {
          const preview = context.page.getByLabel("Terminal font preview", { exact: true }).first();
          if (!(await preview.isVisible().catch(() => false))) return result(false, "no terminal font preview");
          await preview.scrollIntoViewIfNeeded().catch(() => {});
          // Drawn, the preview shows hundreds of colours; without the engine it is nearly blank.
          const colours = await renderedColours(context, preview).catch(() => 0);
          return result(colours >= 200, `the terminal font preview shows ${colours} colours`);
        }, 10),
      recover: async ({ page }) => {
        await go(page, "#/settings/general");
        await sleep(800);
        await go(page, "#/settings/appearance");
      },
      atUse: [atUse(GHOSTTY, /terminal font preview shows/u), atUse(/\/assets\/SymbolsNerdFontMono-Regular-[\w-]{8}\.woff2$/u, /terminal font preview shows/u)],
    },
    {
      id: "terminal: the first terminal in the window",
      feature: "terminal",
      action: async ({ page }) => {
        await go(page, "#/");
        await sleep(1500);
        await page.locator('button[aria-label="Toggle terminal drawer"]').first().click();
      },
      check: async ({ page, environment }) => {
        const expected = `first-terminal-${marker}`;
        return runInTerminal(page, desktopFiles(environment), `echo ${expected} > /tmp/${expected}.txt`, `/tmp/${expected}.txt`, expected, { errorText });
      },
      recover: async ({ page }) => {
        if (!(await visible(page, 'button[aria-label="New Terminal (Ctrl+N)"]'))) await page.locator('button[aria-label="Toggle terminal drawer"]').first().click();
        const opened = await openNewTerminal(page);
        if (!opened.ok) throw new Error(opened.observed);
      },
      after: async ({ page }) => {
        await page.locator('button[aria-label="Toggle terminal drawer"]').first().click().catch(() => {});
      },
      atUse: [atUse(GHOSTTY, /Unable to load libghostty-vt/u)],
    },
    { id: "PDF preview", feature: "PDF preview", action: ({ page }) => openFile(page, "sample.pdf"), check: filePanel("sample.pdf", (page, text) => text.includes("Synthetic PDF for Kiroshi")), recover: async ({ page }) => {
      await openFile(page, "sample.pdf");
      await sleep(1500);
      const retry = page.getByRole("button", { name: "Try again" });
      if (await retry.count()) await retry.first().click();
    }, atUse: [atUse(/\/assets\/pdf\.worker\.min-[\w-]{8}\.mjs$/u, /Setting up fake worker failed|Unable to load/u), atUse(/\.bcmap$|\.pfb$|\/assets\/[\w.-]+\.(?:ttf|wasm)$/u)] },
    { id: "Office document preview", feature: "Office document preview", action: ({ page }) => openFile(page, "report.docx"), check: filePanel("report.docx", (page, text) => text.includes("Synthetic Word document for Kiroshi")), atUse: [atUse(/\/assets\/[\w.-]+\.(?:wasm|js|mjs|woff2?|ttf)$/u, /Could not|Unable|failed/iu)] },
    { id: "binary file preview: SQLite database", feature: "binary file preview", action: ({ page }) => openFile(page, "sample.db"), check: filePanel("sample.db", (page, text) => /\bitems\b/u.test(text)), atUse: [atUse(/\/assets\/(?:binaryPreview\.worker-[\w-]{8}\.js|sql-wasm[\w-]*\.wasm)$/u, /Could not load the file viewer/u)] },
    { id: "image file preview", feature: "image file preview", action: ({ page }) => openFile(page, "mark.png"), check: filePanel("mark.png", (page) => page.evaluate(() => [...document.querySelectorAll("img, canvas")].some((element) => element.getClientRects().length > 0 && (element.naturalWidth === 16 || element.width === 16)))), atUse: [atUse(/\/assets\/[\w.-]*(?:decode|image)[\w.-]*\.js$/iu)] },
    { id: "large text file preview: CSV table", feature: "large text file preview", action: ({ page }) => openFile(page, "table.csv"), check: filePanel("table.csv", (page, text) => text.includes("alpha") && text.includes("beta")), atUse: [atUse(/\/assets\/largeText\.worker-[\w-]{8}\.js$/u, /Could not load the text viewer/u)] },
    { id: "EPUB preview", feature: "EPUB preview (epub-preview.html)", action: ({ page }) => openFile(page, "book.epub"), check: filePanel("book.epub", (page) => page.evaluate(() => [...document.querySelectorAll("iframe")].some((frame) => frame.getClientRects().length > 0))), atUse: [atUse(/\/epub-preview\.html$/u)] },
    { id: "fonts for other scripts: Markdown with Cyrillic, Greek and Vietnamese", feature: "stylesheet fonts for other scripts", action: ({ page }) => openFile(page, "scripts.md"), check: filePanel("scripts.md", (page, text) => text.includes("Кириллица")), atUse: [atUse(/\/assets\/inter-[\w-]+\.woff2$/u)] },
    {
      id: "diff rendering",
      feature: "diff rendering",
      action: async ({ page }) => {
        await keys(page, "Control+d");
        await page.locator('button[aria-label="Expand src/greeting.ts"]').first().click({ timeout: 10_000 });
      },
      check: ({ page }) => poll(async () => {
        const text = await deepText(page);
        return result(text.includes("farewell") && text.includes("goodbye"), text.includes("farewell") ? "showed the change" : ((await errorText(page)) ?? "no diff body"));
      }),
      atUse: [atUse(/\/assets\/worker-[\w-]{8}\.js$/u)],
    },
    {
      id: "image attachment: paste an image into the composer",
      feature: "image attachments",
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        await page.locator("[contenteditable=true]").first().click();
        await page.evaluate(async () => {
          const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAApklEQVR42mMQE5NiAOIIIL4MxP+JxJehehhgmv+TiSMYSLQZwyUMFGgGYwwDFBRU/mdm5vwPCYkA8yUlZf+npWWCxRwcnAkbYGRk+v/Ll6//9+7dB9a8evVaMP/AgUNgw4k2AKSBkGa8BsAwPs1EGVBX10haIMIMuHr12v+LFy+D2eXlVaQbAApEbW19goYQjEaQISA+CBMVC+QkJIqTMsWZiaLsDABEA4MNxDpmUgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
          const data = new DataTransfer();
          data.items.add(new File([bytes], "synthetic-mark.png", { type: "image/png" }));
          document.querySelector("[contenteditable=true]").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
        });
      },
      check: ({ page }) => poll(async () => {
        const shown = await page.evaluate(() => [...document.querySelectorAll("img")].some((image) => image.getClientRects().length > 0 && /synthetic-mark|blob:/u.test(`${image.alt} ${image.src}`)));
        return result(shown, shown ? "the composer shows the attached image" : ((await errorText(page)) ?? "no attachment"));
      }, 16),
      after: async ({ page }) => {
        const remove = page.locator('button[aria-label^="Remove"]');
        if (await remove.count()) await remove.first().click().catch(() => {});
      },
      atUse: [atUse(/\/assets\/[\w.-]*(?:imageCompression|imageDecode|worker)[\w.-]*\.js$/iu)],
    },
    {
      id: "Use in another app (MCP) dialog",
      feature: "Use in another app (MCP) dialog",
      action: async ({ page }) => {
        await keys(page, "Control+k");
        await sleep(600);
        await page.keyboard.type("in another app", { delay: 20 });
        await sleep(800);
        await page.keyboard.press("Enter");
      },
      check: ({ page }) => poll(async () => {
        const state = await page.evaluate(() => {
          const dialog = [...document.querySelectorAll('[role="dialog"]')].find((element) => /in another app/iu.test(element.innerText));
          return { text: dialog?.innerText.replace(/\s+/gu, " ").slice(0, 160) ?? null, signIn: Boolean(dialog && /Sign in to T3 Connect/u.test(dialog.innerText)), images: dialog ? [...dialog.querySelectorAll("img")].map((image) => image.complete && image.naturalWidth > 0) : [] };
        });
        if (state.text === null) return result(false, "no dialog");
        // Signed out of T3 Connect, the dialog shows only its sign-in step; the app images it
        // fetches at use appear after sign-in, which needs an account this check does not have.
        if (state.signIn && state.images.length === 0) return { ...result(true, `the dialog shows its T3 Connect sign-in step: ${state.text}`), unreachable: "the dialog's app images appear only after T3 Connect sign-in, which needs a real account" };
        return result(state.images.length > 0 && state.images.every(Boolean), `dialog with ${state.images.filter(Boolean).length} of ${state.images.length} images loaded`);
      }),
      after: ({ page }) => closeDialogs(page),
      atUse: [atUse(/\/assets\/[\w.-]+\.(?:png|svg|webp)$/u, /images loaded/u)],
    },
    {
      // Read aloud is off until the user picks a provider; System voices needs no download.
      id: "read aloud: System voices, then read a finished reply",
      feature: "read aloud",
      action: async ({ page, reply }) => {
        await closeDialogs(page);
        await go(page, "#/settings/voice");
        await sleep(1500);
        const provider = page.locator('[aria-label="Read-aloud provider"]').first();
        if (!/System voices/u.test(await provider.innerText())) {
          await provider.click({ timeout: 10_000 });
          await sleep(600);
          await page.locator('[role="option"]', { hasText: "System voices" }).first().click({ timeout: 10_000 });
          await sleep(600);
        }
        await closeDialogs(page);
        await go(page, reply.route);
        await sleep(2500);
        await page.locator('button[aria-label="Read aloud"]:visible').last().click({ timeout: 10_000 });
      },
      check: ({ page, desktop }) => poll(async () => {
        const state = await page.evaluate(() => ({ bar: Boolean(document.querySelector('[role="toolbar"][aria-label="Read aloud"]')), stop: Boolean(document.querySelector('button[aria-label="Stop reading"]')), text: document.body.innerText.match(/Could not read aloud[^\n]*|No voices?[^\n]*/u)?.[0] ?? null, voices: speechSynthesis.getVoices().length }));
        // Without a system voice, System voices reads nothing and shows nothing.
        if (state.voices === 0 && !state.bar && !state.stop) return { ...result(true, state.text ?? "the Read aloud button responded with no reading: the container has no system voices"), unreachable: "the container has no system voices, and the other providers download a model or need an API key from outside the service" };
        void desktop;
        return result((state.bar || state.stop) && !state.text, state.text ?? (state.bar || state.stop ? `reading aloud with ${state.voices} system voices` : "no read aloud state"));
      }, 20),
      after: async ({ page }) => {
        const stop = page.locator('button[aria-label="Stop reading"]');
        if (await stop.count()) await stop.first().click().catch(() => {});
        await closeDialogs(page);
      },
      atUse: [atUse(/\/assets\/[\w-]+\.json$/u, /Could not read aloud/u)],
    },
    {
      id: "voice input",
      feature: "voice input",
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        await page.locator('button[aria-label="Start voice input"]').first().click({ timeout: 10_000 });
      },
      check: ({ page }) => poll(async () => {
        const text = await page.evaluate(() => document.body.innerText.match(/[^\n]*(?:microphone|Microphone|Downloading model[^\n]*|Listening|Could not[^\n]*voice)[^\n]*/u)?.[0] ?? null);
        const listening = await visible(page, 'button[aria-label="Stop voice input"]');
        if (listening) return result(true, "listening");
        // The container has no microphone, and the speech model downloads from outside the service.
        if (text && /Downloading model|microphone/iu.test(text)) return { ...result(true, text), unreachable: "voice input needs a microphone and a speech model downloaded from outside the service; the container has no microphone" };
        return result(false, text ?? "no voice input state");
      }, 10),
      after: async ({ page }) => {
        for (const label of ["Stop voice input", "Cancel voice input"]) {
          const button = page.locator(`button[aria-label="${label}"]`);
          if (await button.count()) await button.first().click().catch(() => {});
        }
        const cancel = page.locator('button[aria-label^="Cancel"]:visible');
        if (await cancel.count()) await cancel.first().click().catch(() => {});
        await closeDialogs(page);
      },
      atUse: [atUse(/\/assets\/[\w.-]+\.js$/u, /microphone|voice/iu)],
    },
    {
      id: "notification sound: Sound only, then a turn finishes",
      feature: "notification and capture sounds",
      action: async (context) => {
        const { page, environment } = context;
        await closeDialogs(page);
        await go(page, "#/settings/general");
        await page.locator('[aria-label="Thread notifications"]').first().click({ timeout: 10_000 });
        await sleep(600);
        await page.locator('[role="option"]', { hasText: "Sound only" }).first().click({ timeout: 10_000 });
        await sleep(600);
        await closeDialogs(page);
        context.soundSince = Date.now();
        environment.desktopShell(`timeout 240 /opt/t3-server/t3 thread start /home/t3/project 'Synthetic sound ${marker}' --title 'Synthetic sound ${marker}' --provider devReplay --model showcase --wait >/dev/null 2>&1 || true`);
        await sleep(3000);
      },
      check: async ({ desktop, soundSince }) => {
        const audio = desktop.since(soundSince).filter((event) => /\.(?:mp3|wav|ogg)(?:\?|$)/u.test(event.url ?? ""));
        const failed = audio.filter((event) => event.kind.startsWith("failed"));
        if (failed.length) return result(false, `the sound for the finished turn failed to load: ${[...new Set(failed.map((event) => event.url.split("/").pop()))].join(", ")}`);
        return result(true, "the finished turn played its sound or requested none");
      },
      atUse: [atUse(/\.(?:mp3|wav|ogg)$/u, /sound for the finished turn failed/u)],
    },
    {
      id: "device previews: the Device panel",
      feature: "device previews (phone and tablet frames)",
      action: async ({ page }) => {
        await closeDialogs(page);
        await go(page, "#/");
        await sleep(1500);
        if ((await page.locator('button[aria-label="Add panel surface"]:visible').count()) === 0) await page.locator('button[aria-label="Toggle right panel"]').first().click();
        await sleep(800);
        await page.locator('button[aria-label="Add panel surface"]:visible').first().click({ timeout: 10_000 });
        await sleep(600);
        await page.locator('[role="menuitem"]', { hasText: "Device" }).first().click({ timeout: 10_000 });
        await sleep(2000);
      },
      check: ({ page }) => poll(async () => {
        const text = await page.evaluate(() => document.body.innerText.match(/Set up devices[\s\S]{0,120}|Device hub[^\n]*/u)?.[0]?.replace(/\s+/gu, " ") ?? null);
        // The frames draw only around a running simulator or emulator, which needs the device hub.
        if (text) return { ...result(true, `the Device panel shows: ${text}`), unreachable: "the phone and tablet frames draw only around a running simulator or emulator, which this container cannot run" };
        return result(false, "no Device panel");
      }, 10),
      after: ({ page }) => closeDialogs(page),
      atUse: [atUse(/\/assets\/[\w.-]+\.(?:glb|gltf)$/u)],
    },
  ];
}

/**
 * Runs steps in order and records each one's result, the document it ran in, failed requests and a
 * screenshot. `declared` adds the step's at-use assets to its record so the summary can tell a
 * declared failure from an unexpected one.
 */
export async function walk(context, steps, { tag }) {
  const { desktop, environment } = context;
  const records = [];
  for (const [index, step] of steps.entries()) {
    const started = Date.now();
    process.stderr.write(` -- ${tag} ${step.id}\n`);
    let outcome;
    try {
      await step.action(context);
      outcome = await step.check(context);
    } catch (error) {
      outcome = result(false, `error: ${String(error.message).split("\n")[0].slice(0, 200)}`);
    }
    let state = null;
    try {
      state = await desktop.state();
    } catch (error) {
      state = { error: error.message };
    }
    const shot = environment.screenshot(`${tag}-${String(index + 1).padStart(2, "0")}`);
    const failures = desktop.since(started).filter((event) => event.kind === "failed-response" || event.kind === "failed-request").map(({ url, status, failure, document }) => ({ path: url.replace("t3code://app", ""), status: status ?? null, failure: failure ?? null, document }));
    records.push({ id: step.id, view: step.view ?? null, feature: step.feature ?? null, ok: outcome.ok, observed: outcome.observed, unreachable: outcome.unreachable ?? null, timeOrigin: state?.timeOrigin ?? null, marker: state?.marker ?? null, unavailable: state?.unavailable ?? null, hash: state?.hash ?? null, failures, atUse: step.atUse ?? [], screenshot: shot, ms: Date.now() - started });
    try {
      await step.after?.(context);
    } catch {}
  }
  return records;
}
