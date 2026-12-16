// Replays sidebar contributions and empty-registry parity in the unmodified Desktop check image.
// See derivation/README.md for the build and mount layout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
  options: {
    container: { type: "string" },
    cdp: { type: "string" },
    "stock-build": { type: "string" },
    "fixture-build": { type: "string" },
    "empty-build": { type: "string" },
    evidence: { type: "string" },
  },
});
for (const name of ["container", "cdp", "stock-build", "fixture-build", "empty-build", "evidence"]) {
  assert(options[name], `--${name} is required`);
}

const source = join(resolve(options["fixture-build"]), "source");
const { chromium } = await import(join(source, "apps/web/node_modules/playwright/index.mjs"));
const input = JSON.parse(readFileSync(new URL("../../release-inputs/v0.1.16.json", import.meta.url), "utf8"));
const git = (...args) => execFileSync("git", args, { encoding: "utf8", cwd: new URL("../..", import.meta.url) }).trim();
const revision = git("rev-parse", "HEAD");
const evidence = resolve(options.evidence);
mkdirSync(evidence, { recursive: true });
const results = { result: "failed", revision, versions: {}, builds: {}, steps: [] };
const save = () => writeFileSync(join(evidence, "sidebar-results.json"), JSON.stringify(results, null, 2) + "\n");
save();

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const inside = (script, opts) => execFileSync("docker", ["exec", "-i", options.container, "bash", "-c", `export DISPLAY=:99; ${script}`], { encoding: "utf8", ...opts }).trim();
const xdo = (args) => inside(`W=$(xdotool search --onlyvisible --classname "com.t3tools.t3code" | head -1); xdotool windowactivate --sync "$W"; xdotool windowfocus --sync "$W"; ${args}`);
const browser = await chromium.connectOverCDP(options.cdp);
const page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => candidate.url().startsWith("t3code://app/"));
assert(page, "The container must have an open Desktop window");
page.setDefaultTimeout(15000);

async function waitFor(check, message, duration = 20000) {
  const deadline = Date.now() + duration;
  do {
    try {
      if (await check()) return;
    } catch (error) {
      // Changing the frontend or route can replace the renderer context mid-read.
      if (!String(error).includes("Execution context was destroyed")) throw error;
    }
    await sleep(150);
  } while (Date.now() < deadline);
  assert.fail(message);
}

const hash = () => page.evaluate(() => location.hash);
const search = page.getByRole("combobox", { name: "Search threads" });
const rowKey = ({ environmentId, threadId }) => `${environmentId}:${threadId}`;
const threadRoute = ({ environmentId, threadId }) => `#/${environmentId}/${threadId}`;
const stockSidebar = page.locator('[data-sidebar="sidebar"]:visible').first();
const row = (ref) => stockSidebar.locator(`[data-sidebar-row="${rowKey(ref)}"]`);
const fieldValue = (ref) => stockSidebar.locator(`[data-thread-item="${rowKey(ref)}"] [data-kiroshi-field]`);
const focus = () => page.evaluate(() => {
  const active = document.activeElement;
  return {
    row: active?.getAttribute("data-sidebar-row"),
    label: active?.getAttribute("aria-label"),
    tag: active?.tagName,
  };
});
const screenshot = async (name) => {
  await page.screenshot({ path: join(evidence, name) });
  return name;
};

async function step(name, run) {
  process.stderr.write(`==> ${name}\n`);
  try {
    const observed = await run();
    results.steps.push({ name, result: "passed", observed });
  } catch (error) {
    results.steps.push({ name, result: "failed", error: error.message, screenshot: await screenshot("sidebar-failure.png").catch(() => undefined) });
    throw error;
  } finally {
    save();
  }
}

const mounts = {
  stock: "/stock",
  fixture: "/fixture",
  empty: "/empty",
};

async function seedThread(input) {
  let thread;
  await waitFor(async () => {
    try {
      [thread] = await page.evaluate((input) => window.__KIROSHI_SIDEBAR_SEED__([input]), input);
      return Boolean(thread);
    } catch (error) {
      // The project cache can render before the authenticated RPC connection finishes reconnecting.
      // These errors occur before dispatch. Never retry a command with an uncertain outcome.
      if (!/EnvironmentRpcUnavailableError: .* is not connected|Expected one project titled/.test(String(error))) throw error;
      return false;
    }
  }, `The stock connection for ${input.project} did not become ready`);
  return thread;
}

function verifyBuild(kind) {
  const folder = resolve(options[`${kind}-build`]);
  const dist = join(folder, "source/apps/web/dist");
  const report = JSON.parse(readFileSync(join(folder, "report.json"), "utf8"));
  const listing = readFileSync(join(folder, "dist.sha256"), "utf8");
  assert.equal(report.result, "passed");
  assert.equal(report.upstream.commit, input.commit);
  if (kind === "stock") {
    assert.equal(report.kind, "stock-reference");
    assert.equal(report.output.canonicalSha256, input.reference.canonicalSha256);
  } else {
    assert.equal(report.kind, "kiroshi-build");
    assert.equal(report.kiroshi.dirty, false);
    const builtRevision = report.kiroshi.revision;
    assert.match(builtRevision, /^[a-f0-9]{40}$/);
    if (builtRevision !== revision) {
      // A correction to this proof runner does not change the build it exercises.
      assert.equal(git("diff", "--name-only", builtRevision, revision, "--", ".", ":(exclude)scripts/desktop-check/sidebar-check.mjs"), "");
    }
  }
  assert.equal(createHash("sha256").update(listing).digest("hex"), report.output.sha256);
  const anchor = readFileSync(join(dist, "index.html"), "utf8").match(/<script type="module"[^>]* src="([^"]+)"/)?.[1];
  assert(anchor, `The ${kind} build has no entry script`);
  inside(`cd ${mounts[kind]} && sha256sum --check --strict --quiet`, { input: listing });
  return { upstream: report.upstream.commit, revision: report.kiroshi.revision, canonicalSha256: report.output.canonicalSha256, entry: anchor };
}

async function switchFrontend(kind) {
  const directory = mounts[kind];
  const previousLoad = await page.evaluate(() => performance.timeOrigin);
  xdo("xdotool key alt");
  await sleep(700);
  inside("xdotool mousemove 36 127 click 1");
  await sleep(700);
  inside("xdotool mousemove 229 214 click 1");
  await waitFor(() => inside('xdotool search --onlyvisible --name "Custom frontend" || true').length > 0, "The native frontend picker did not open");
  inside(`xdotool key ctrl+a; xdotool type --delay 20 "${directory}"; xdotool key Return`);
  await waitFor(() => {
    const settings = JSON.parse(inside("cat ~/.t3/userdata/desktop-settings.json"));
    return settings.customFrontend?.directory === directory;
  }, `Desktop did not save ${kind} as the custom frontend`);
  await waitFor(() => page.evaluate(({ previousLoad, entry }) => (
    performance.timeOrigin !== previousLoad &&
    window.desktopBridge?.isCustomFrontend?.() === true &&
    document.querySelector('script[type="module"][src]')?.getAttribute("src") === entry
  ), { previousLoad, entry: results.builds[kind].entry }), `Desktop did not load the ${kind} build's entry script`);
  await search.waitFor();
}

async function sidebarSnapshot(first, second) {
  await row(first).waitFor();
  await row(second).waitFor();
  await search.focus();
  const before = await focus();
  assert.equal(before.label, "Search threads");
  await search.fill("collision");
  await page.getByRole("listbox", { name: "Thread search results" }).getByRole("option").nth(1).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await search.inputValue(), "");
  assert.deepEqual(await focus(), before);
  // Clearing a search saves it in stock Desktop and makes Recent searches available.
  const snapshot = await stockSidebar.evaluate((sidebar) => {
    // This stock warning follows host load, which can change between renderer launches.
    const pressureNotice = sidebar.querySelector("[data-host-pressure]")?.parentElement;
    return {
      controls: [...sidebar.querySelectorAll("button[aria-label], a[aria-label], input[aria-label]")]
        .filter((element) => !element.closest("[data-thread-item]") && !pressureNotice?.contains(element))
        .map((element) => element.getAttribute("aria-label"))
        .filter((label) => label !== "Kiroshi home" && label !== "T3 Code home"),
      rows: [...sidebar.querySelectorAll("[data-sidebar-row]")].map((element) => element.getAttribute("data-sidebar-row")),
    };
  });
  await row(first).focus();
  await page.keyboard.press("ArrowDown");
  const next = await focus();
  assert(next.row && next.row !== rowKey(first), "ArrowDown must move to another sidebar row");
  await row(second).click();
  await waitFor(async () => (await hash()) === threadRoute(second), "The second stock row did not navigate");
  // A thread navigation focuses its composer, which can consume shortcut events before they bubble.
  await row(second).focus();
  await page.keyboard.press("Control+1");
  await waitFor(async () => (await hash()) === threadRoute(first), "The stock first-thread shortcut did not navigate");
  await row(first).focus();
  await page.keyboard.press("Control+2");
  await waitFor(async () => (await hash()) === threadRoute(second), "The stock second-thread shortcut did not navigate");
  return { ...snapshot, focusAfterSearch: before, focusAfterArrowDown: next, shortcutRoutes: [threadRoute(first), await hash()] };
}

let local, remote, unset, first, second, stock;
try {
  xdo('xdotool windowmove "$W" 0 0; xdotool windowsize "$W" 1440 900');
  await step("verify the two builds, stock reference and unmodified Desktop and servers", async () => {
    for (const kind of Object.keys(mounts)) results.builds[kind] = verifyBuild(kind);
    results.versions.desktop = (await page.evaluate(() => navigator.userAgent)).match(/ T3Code[A-Za-z]*\/(\S+) /)?.[1];
    for (const [key, port] of [["bundled", 3773], ["paired", 3790]]) {
      await waitFor(() => inside(`curl -fsS http://127.0.0.1:${port}/.well-known/t3/environment || true`).length > 0, `${key} server did not start`);
      results.versions[key] = JSON.parse(inside(`curl -fsS http://127.0.0.1:${port}/.well-known/t3/environment`)).serverVersion;
    }
    assert.deepEqual(Object.values(results.versions), [input.version, input.version, input.version]);
    return { versions: results.versions, builds: results.builds };
  });

  await step("set up two projects and pair the second unmodified server through Desktop", async () => {
    await page.getByText("Skip for now").click();
    await page.getByRole("button", { name: "Start without an agent" }).click();
    await page.getByRole("button", { name: "Add project" }).first().click();
    await page.getByText("Local folder", { exact: true }).click();
    const folder = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
    await folder.fill("~/projects/synthetic-notes/");
    await sleep(800);
    await folder.press("Enter");
    await search.waitFor();
    await page.evaluate(() => { location.hash = "#/settings/connections"; });
    await page.getByText("Add environment", { exact: true }).first().click();
    const pairing = JSON.parse(inside("/opt/t3-server/t3 auth pairing create --base-dir /home/t3/remote-env --base-url http://127.0.0.1:3790 --ttl 5m --json")).pairUrl;
    assert(pairing.startsWith("http://127.0.0.1:3790/pair#token="), "The isolated server did not issue a pairing URL");
    await page.getByPlaceholder("backend.example.com").fill(pairing);
    await sleep(800);
    await page.getByRole("dialog").getByRole("button", { name: "Add environment" }).click();
    await page.getByText("synthetic-remote", { exact: true }).first().waitFor();
    await page.keyboard.press("Escape");
    await page.evaluate(() => { location.hash = "#/"; });
    return ["synthetic-notes", "remote-sandbox"];
  });

  await step("seed the same thread ID on both stock servers", async () => {
    await switchFrontend("fixture");
    local = await seedThread({ project: "synthetic-notes", threadId: "sidebar-shared", title: "Collision local" });
    remote = await seedThread({ project: "remote-sandbox", threadId: "sidebar-shared", title: "Collision remote" });
    unset = await seedThread({ project: "synthetic-notes", threadId: "sidebar-unset", title: "No stage assigned" });
    assert.equal(local.threadId, remote.threadId);
    assert.notEqual(local.environmentId, remote.environmentId);
    assert.notEqual(local.projectId, remote.projectId);
    for (const ref of [local, remote, unset]) await row(ref).waitFor();
    return { local, remote, unset };
  });

  await step("measure stock controls, order, shortcuts and keyboard focus", async () => {
    await switchFrontend("stock");
    const seeded = [local, remote, unset];
    for (const ref of seeded) await row(ref).waitFor();
    const keys = await stockSidebar.locator("[data-thread-item]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-thread-item")));
    assert.deepEqual([...keys].sort(), seeded.map(rowKey).sort());
    [first, second] = keys.slice(0, 2).map((key) => seeded.find((thread) => rowKey(thread) === key));
    assert(first && second, "Two seeded rows must be first in the stock list");
    stock = await sidebarSnapshot(first, second);
    return { ...stock, screenshot: await screenshot("sidebar-stock.png") };
  });

  await step("start the ordinary build with an empty registry and match stock behavior", async () => {
    await switchFrontend("empty");
    await waitFor(() => page.evaluate(() => window.__KIROSHI__ !== undefined), "Kiroshi did not start");
    assert.equal(await page.evaluate(() => "__KIROSHI_FIXTURES__" in window || "__KIROSHI_SIDEBAR_SEED__" in window || "__KIROSHI_SIDEBAR_FIXTURE__" in window), false);
    assert.deepEqual(Object.values(await page.evaluate(() => window.__KIROSHI__.contributions())), [0, 0, 0, 0, 0]);
    assert.equal(await page.locator("[data-kiroshi-sidebar], [data-kiroshi-field-controls], [data-kiroshi-page]").count(), 0);
    const observed = await sidebarSnapshot(first, second);
    assert.deepEqual(observed, stock);
    return { ...observed, screenshot: await screenshot("sidebar-empty.png") };
  });

  await step("mount sidebar scope and distinct live field values across environments", async () => {
    await switchFrontend("fixture");
    await page.evaluate(({ local, remote }) => {
      window.__KIROSHI_SIDEBAR_FIXTURE__.set([{ thread: local, value: "ready" }, { thread: remote, value: "draft" }]);
      window.__KIROSHI_FIXTURES__.setEnabled(["sidebar"]);
    }, { local, remote });
    await waitFor(async () => (await fieldValue(local).textContent())?.endsWith("Ready to ship"), "The local row did not display its field");
    assert((await fieldValue(remote).textContent())?.endsWith("Draft review"));
    assert.equal(await fieldValue(unset).count(), 0);
    const widgetScope = page.locator("[data-fixture-sidebar-scope]");
    for (const thread of [local, remote]) {
      await row(thread).click();
      await waitFor(async () => (await hash()) === threadRoute(thread), "The stock row did not navigate");
      await waitFor(async () => JSON.parse(await widgetScope.getAttribute("data-scope")).activeProject?.projectId === thread.projectId, "The sidebar widget did not follow the active project");
      assert.deepEqual(JSON.parse(await widgetScope.getAttribute("data-scope")), {
        activeThread: { environmentId: thread.environmentId, threadId: thread.threadId },
        activeProject: { environmentId: thread.environmentId, projectId: thread.projectId },
      });
    }
    return { local: await fieldValue(local).textContent(), remote: await fieldValue(remote).textContent() };
  });

  await step("group, search and filter the stock rows including updates and field failure", async () => {
    await page.getByText("Thread fields", { exact: true }).click();
    const display = page.getByRole("checkbox", { name: "Synthetic stage" });
    await display.uncheck();
    assert.equal(await page.locator("[data-kiroshi-field]").count(), 0);
    await display.check();
    await fieldValue(local).waitFor();
    await page.getByLabel("Group by field").selectOption("kiroshi.synthetic-sidebar/stage");
    const headings = page.locator("[data-kiroshi-field-group]");
    assert.deepEqual(await headings.allTextContents(), ["Draft review", "Ready to ship", "No value"]);
    const rows = () => stockSidebar.locator("[data-thread-item]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-thread-item")));
    assert.deepEqual(await rows(), [rowKey(remote), rowKey(local), rowKey(unset)]);
    await page.evaluate(({ local, remote }) => {
      window.__KIROSHI_SIDEBAR_FIXTURE__.set([{ thread: local, value: "draft" }, { thread: remote, value: "draft" }]);
    }, { local, remote });
    await waitFor(async () => (await headings.count()) === 2, "Two threads did not join the same field group");
    const stockCollisionOrder = stock.rows.filter((key) => key === rowKey(local) || key === rowKey(remote));
    assert.deepEqual(await rows(), [...stockCollisionOrder, rowKey(unset)]);
    await page.evaluate(({ local, remote }) => {
      window.__KIROSHI_SIDEBAR_FIXTURE__.set([{ thread: local, value: "draft" }, { thread: remote, value: "ready" }]);
    }, { local, remote });
    await waitFor(async () => (await rows())[0] === rowKey(local), "The field update did not move the thread into its new group");
    const groupScreenshot = await screenshot("sidebar-groups.png");
    await page.getByLabel("Filter by field").selectOption("kiroshi.synthetic-sidebar/stage");
    await page.getByLabel("Filter condition").selectOption("in");
    await page.getByLabel("Ready to ship", { exact: true }).check();
    await row(remote).waitFor();
    assert.deepEqual(await rows(), [rowKey(remote)]);
    await search.fill("local");
    await page.getByText("No threads found", { exact: true }).waitFor();
    await search.fill("remote");
    const options = page.getByRole("listbox", { name: "Thread search results" }).getByRole("option");
    await options.first().waitFor();
    assert.equal(await options.count(), 1);
    assert((await options.first().innerText()).includes("Collision remote"));
    await search.press("Escape");
    await page.evaluate(() => window.__KIROSHI_SIDEBAR_FIXTURE__.fail());
    await page.getByText(/Synthetic field failure/).waitFor();
    assert.equal(await headings.count(), 0);
    assert.deepEqual(await rows(), stock.rows.filter((key) => [local, remote, unset].some((thread) => rowKey(thread) === key)));
    await page.getByRole("button", { name: "Retry" }).click();
    await waitFor(async () => (await rows()).length === 1, "Retry did not restore the chosen field filter");
    await page.getByLabel("Filter by field").selectOption("");
    return { groupScreenshot, failurePreservedStockRows: true };
  });

  await step("open a page, navigate with stock history, and return to a real thread", async () => {
    await page.getByRole("button", { name: "Synthetic sidebar page", exact: true }).click();
    const body = page.locator("[data-fixture-sidebar-page]");
    const readLocation = async () => JSON.parse(await body.getAttribute("data-location"));
    await body.waitFor();
    assert.equal(await hash(), "#/kiroshi/kiroshi.synthetic-sidebar/page");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Open synthetic subpage");
    await search.waitFor();
    const shot = await screenshot("sidebar-page.png");
    await page.getByRole("button", { name: "Open synthetic subpage" }).click();
    await waitFor(async () => (await readLocation()).path === "weekly notes/café", "The synthetic page location did not update");
    assert.deepEqual(await readLocation(), { path: "weekly notes/café", search: { tab: "1", view: "a+b" } });
    await page.getByRole("button", { name: "Replace synthetic location" }).click();
    await waitFor(async () => (await readLocation()).path === "replacement", "Page replace navigation did not update");
    await page.getByRole("button", { name: "Go back" }).click();
    await waitFor(async () => (await readLocation()).path === "", "Going back did not restore the page home");
    await page.getByRole("button", { name: "Go forward" }).click();
    await waitFor(async () => (await readLocation()).path === "replacement", "Going forward did not restore the replacement location");
    await page.getByRole("button", { name: "Open first listed thread" }).click();
    await waitFor(async () => (await hash()) === threadRoute(local), "The plugin did not open its scoped stock thread");
    return { shot, destination: await hash() };
  });

  await step("unload contributions on their page and match stock after returning", async () => {
    await page.getByRole("button", { name: "Open synthetic page", exact: true }).click();
    await page.locator("[data-fixture-sidebar-page]").waitFor();
    await page.evaluate(() => window.__KIROSHI_FIXTURES__.setEnabled([]));
    await page.getByRole("heading", { name: "Extension page unavailable" }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Back to threads");
    assert.equal(await page.locator("[data-kiroshi-sidebar], [data-kiroshi-field-controls], [data-kiroshi-field]").count(), 0);
    await page.getByRole("button", { name: "Back to threads" }).click();
    await waitFor(async () => !(await hash()).includes("/kiroshi/"), "The missing page did not lead back into stock navigation");
    // Selecting a stock thread closes any empty composer draft the home route started.
    await row(first).click();
    const observed = await sidebarSnapshot(first, second);
    assert.deepEqual(observed, stock);
    return { ...observed, screenshot: await screenshot("sidebar-unloaded.png") };
  });
  results.result = "passed";
} finally {
  save();
  await browser.close();
}
