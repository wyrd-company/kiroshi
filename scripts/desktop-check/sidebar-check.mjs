// Replays sidebar contributions and empty-registry parity in the unmodified Desktop check image.
// See derivation/README.md for the build and mount layout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { upstreamCiRecord } from "../upstream-build.mjs";

const { values: options } = parseArgs({
  options: {
    container: { type: "string" },
    cdp: { type: "string" },
    "stock-build": { type: "string" },
    "fixture-build": { type: "string" },
    "empty-build": { type: "string" },
    evidence: { type: "string" },
    input: { type: "string", default: "release-inputs/v0.1.16.json" },
    // How the ungrouped remote row is opened right after a stock group is created.
    activation: { type: "string", default: "keyboard" },
  },
});
for (const name of ["container", "cdp", "stock-build", "fixture-build", "empty-build", "evidence"]) {
  assert(options[name], `--${name} is required`);
}
assert(["keyboard", "pointer"].includes(options.activation), "--activation must be keyboard or pointer");

const source = join(resolve(options["fixture-build"]), "source");
const { chromium } = await import(join(source, "apps/web/node_modules/playwright/index.mjs"));
const input = JSON.parse(readFileSync(resolve(fileURLToPath(new URL("../..", import.meta.url)), options.input), "utf8"));
const git = (...args) => execFileSync("git", args, { encoding: "utf8", cwd: new URL("../..", import.meta.url) }).trim();
const revision = git("rev-parse", "HEAD");
const evidence = resolve(options.evidence);
mkdirSync(evidence, { recursive: true });
const results = { result: "failed", revision, input: options.input, activation: options.activation, versions: {}, builds: {}, steps: [] };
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
  return {
    upstream: report.upstream.commit,
    revision: report.kiroshi.revision,
    canonicalSha256: report.output.canonicalSha256,
    entry: anchor,
    checks: report.checks.map(({ name, result }) => ({ name, result })),
    upstreamCi: upstreamCiRecord(report.upstreamCi),
  };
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

const renderedThreadKeys = () => stockSidebar.locator("[data-thread-item]").evaluateAll(
  (nodes) => nodes.map((node) => node.getAttribute("data-thread-item")),
);
const lifecycle = () => page.evaluate(() => window.__KIROSHI_SIDEBAR_FIXTURE__.lifecycle());
const listed = () => page.evaluate(() => window.__KIROSHI_SIDEBAR_FIXTURE__.listed());
const threadRef = ({ environmentId, threadId }) => ({ environmentId, threadId });

async function expectListed(keys, { ordered = true } = {}) {
  const expected = ordered ? keys : [...keys].sort();
  await waitFor(async () => {
    const actual = (await listed()).map(rowKey);
    return JSON.stringify(ordered ? actual : actual.sort()) === JSON.stringify(expected);
  },
    `Observer scope did not match stock row keys ${JSON.stringify(keys)}`);
  return listed();
}

function assertUpdate(before, after) {
  assert.equal(after.mounts, before.mounts, "A scope change remounted its contribution");
  assert(after.updates > before.updates, "The existing contribution did not receive an update");
  assert.equal(after.disposals, before.disposals, "A scope change disposed its contribution");
}

async function unloadFromPage() {
  const before = await lifecycle();
  await page.evaluate(() => window.__KIROSHI_FIXTURES__.setEnabled([]));
  await page.getByRole("heading", { name: "Extension page unavailable" }).waitFor();
  await expectListed([]);
  const after = await lifecycle();
  for (const point of ["widget", "page", "field"]) {
    assert.deepEqual(after[point], { ...before[point], disposals: before[point].disposals + 1 },
      `Unloading must dispose the current ${point} exactly once`);
  }
  assert.equal(await page.locator("[data-kiroshi-sidebar], [data-kiroshi-field-controls], [data-kiroshi-field]").count(), 0);
  return { before, after, listed: await listed() };
}

async function setLab(name, enabled, returnTo) {
  await page.evaluate(() => { location.hash = "#/settings/labs"; });
  const control = page.getByRole("switch", { name, exact: true });
  // Releases after v0.1.16 cover Labs with a one-time warning until the user accepts it.
  const warning = page.getByRole("dialog", { name: "Labs features are not stable", exact: true });
  await waitFor(async () => (await control.isVisible()) || (await warning.isVisible()), "Labs settings did not render");
  if (await warning.isVisible()) {
    await warning.getByRole("button", { name: "I understand", exact: true }).click();
    results.labsWarningAccepted = true;
  }
  await control.waitFor();
  const expected = String(enabled);
  if (await control.getAttribute("aria-checked") !== expected) await control.click();
  await waitFor(async () => await control.getAttribute("aria-checked") === expected, `Stock setting ${name} did not change`);
  await page.evaluate((route) => { location.hash = route; }, threadRoute(returnTo));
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

let local, remote, unset, first, second, stock, stockThreadKeys;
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
    stockThreadKeys = await renderedThreadKeys();
    assert.deepEqual([...stockThreadKeys].sort(), seeded.map(rowKey).sort());
    [first, second] = stockThreadKeys.slice(0, 2).map((key) => seeded.find((thread) => rowKey(thread) === key));
    assert(first && second, "Two seeded rows must be first in the stock list");
    stock = await sidebarSnapshot(first, second);
    return { ...stock, screenshot: await screenshot("sidebar-stock.png") };
  });

  await step("start the ordinary build with an empty registry and match stock behavior", async () => {
    await switchFrontend("empty");
    await waitFor(() => page.evaluate(() => window.__KIROSHI__ !== undefined), "Kiroshi did not start");
    assert.equal(await page.evaluate(() => "__KIROSHI_FIXTURES__" in window || "__KIROSHI_SIDEBAR_SEED__" in window || "__KIROSHI_SIDEBAR_FIXTURE__" in window || "__KIROSHI_SIDEBAR_GROUP__" in window), false);
    assert.deepEqual(Object.values(await page.evaluate(() => window.__KIROSHI__.contributions())), [0, 0, 0, 0, 0]);
    assert.equal(await page.locator("[data-kiroshi-sidebar], [data-kiroshi-field-controls], [data-kiroshi-page]").count(), 0);
    const observed = await sidebarSnapshot(first, second);
    assert.deepEqual(observed, stock);
    return { ...observed, screenshot: await screenshot("sidebar-empty.png") };
  });

  await step("mount sidebar scope and distinct live field values across environments", async () => {
    await switchFrontend("fixture");
    for (const thread of [local, remote, unset]) await row(thread).waitFor();
    await row(unset).click();
    await waitFor(async () => (await hash()) === threadRoute(unset), "The widget's starting thread did not open");
    await page.evaluate(({ local, remote }) => {
      window.__KIROSHI_SIDEBAR_FIXTURE__.set([{ thread: local, value: "ready" }, { thread: remote, value: "draft" }]);
      window.__KIROSHI_FIXTURES__.setEnabled(["sidebar"]);
    }, { local, remote });
    await waitFor(async () => (await fieldValue(local).textContent())?.endsWith("Ready to ship"), "The local row did not display its field");
    assert((await fieldValue(remote).textContent())?.endsWith("Draft review"));
    assert.equal(await fieldValue(unset).count(), 0);
    const widgetScope = page.locator("[data-fixture-sidebar-scope]");
    const initial = await lifecycle();
    for (const point of ["widget", "field"]) {
      assert.equal(initial[point].mounts, 1);
      assert.equal(initial[point].disposals, 0);
    }
    const scopes = [];
    for (const thread of [local, remote]) {
      const before = (await lifecycle()).widget;
      await row(thread).click();
      await waitFor(async () => (await hash()) === threadRoute(thread), "The stock row did not navigate");
      await waitFor(async () => JSON.parse(await widgetScope.getAttribute("data-scope")).activeProject?.projectId === thread.projectId, "The sidebar widget did not follow the active project");
      assert.deepEqual(JSON.parse(await widgetScope.getAttribute("data-scope")), {
        activeThread: { environmentId: thread.environmentId, threadId: thread.threadId },
        activeProject: { environmentId: thread.environmentId, projectId: thread.projectId },
      });
      const after = (await lifecycle()).widget;
      assertUpdate(before, after);
      assert.equal(after.mounts, 1);
      scopes.push({ thread: threadRef(thread), before, after });
    }
    const rows = await expectListed(stockThreadKeys);
    return { local: await fieldValue(local).textContent(), remote: await fieldValue(remote).textContent(), scopes, listed: rows };
  });

  await step("the field observer updates to stock search subsets without remounting", async () => {
    const before = (await lifecycle()).field;
    const subsets = [];
    for (const [query, expected] of [["Collision local", local], ["Collision remote", remote]]) {
      await search.fill(query);
      const options = page.getByRole("listbox", { name: "Thread search results" }).getByRole("option");
      await options.getByText(query, { exact: true }).waitFor();
      assert.equal(await options.count(), 1);
      const observed = await expectListed([rowKey(expected)]);
      assert.deepEqual(observed, [threadRef(expected)]);
      const counts = (await lifecycle()).field;
      assertUpdate(before, counts);
      assert.equal(counts.mounts, 1);
      subsets.push({ query, listed: observed, counts });
    }
    await search.press("Escape");
    const restored = await expectListed(stockThreadKeys);
    return { before, subsets, restored, after: (await lifecycle()).field };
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
    const rows = renderedThreadKeys;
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
    await search.fill("Collision local");
    await page.getByText("No threads found", { exact: true }).waitFor();
    await expectListed([rowKey(local)]);
    await search.fill("Collision remote");
    const options = page.getByRole("listbox", { name: "Thread search results" }).getByRole("option");
    await options.first().waitFor();
    assert.equal(await options.count(), 1);
    assert((await options.first().innerText()).includes("Collision remote"));
    await search.press("Escape");
    await expectListed(stockThreadKeys);
    const beforeFailure = (await lifecycle()).field;
    await page.evaluate(() => window.__KIROSHI_SIDEBAR_FIXTURE__.fail());
    await page.getByText(/Synthetic field failure/).waitFor();
    assert.equal(await headings.count(), 0);
    assert.deepEqual(await rows(), stockThreadKeys);
    await expectListed([]);
    assert.deepEqual((await lifecycle()).field, { ...beforeFailure, disposals: beforeFailure.disposals + 1 });
    await page.getByRole("button", { name: "Retry" }).click();
    await waitFor(async () => (await rows()).length === 1, "Retry did not restore the chosen field filter");
    await expectListed(stockThreadKeys);
    const afterRetry = (await lifecycle()).field;
    assert.equal(afterRetry.mounts, beforeFailure.mounts + 1);
    assert.equal(afterRetry.disposals, beforeFailure.disposals + 1);
    await page.getByLabel("Filter by field").selectOption("");
    return { groupScreenshot, failurePreservedStockRows: true, beforeFailure, afterRetry };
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
    const initial = (await lifecycle()).page;
    assert.deepEqual(initial, { mounts: 1, updates: 0, disposals: 0 });
    const transitions = [];
    let before = initial;
    for (const [button, path] of [
      ["Open synthetic subpage", "weekly notes/café"],
      ["Replace synthetic location", "replacement"],
      ["Go back", ""],
      ["Go forward", "replacement"],
    ]) {
      await page.getByRole("button", { name: button, exact: true }).click();
      await waitFor(async () => (await readLocation()).path === path, `${button} did not set the expected page path`);
      const location = await readLocation();
      if (path === "weekly notes/café") assert.deepEqual(location.search, { tab: "1", view: "a+b" });
      const after = (await lifecycle()).page;
      assertUpdate(before, after);
      assert.equal(after.mounts, 1);
      transitions.push({ button, location, counts: after });
      before = after;
    }
    await page.getByRole("button", { name: "Open first listed thread" }).click();
    await waitFor(async () => (await hash()) === threadRoute(local), "The plugin did not open its scoped stock thread");
    await body.waitFor({ state: "hidden" });
    const after = (await lifecycle()).page;
    assert.deepEqual(after, { ...before, disposals: before.disposals + 1 });
    return { shot, initial, transitions, after, destination: await hash() };
  });

  await step("unloading while typing preserves stock search focus and subsequent keystrokes", async () => {
    await page.getByRole("button", { name: "Open synthetic page", exact: true }).click();
    await page.locator("[data-fixture-sidebar-page]").waitFor();
    await search.fill("Collision");
    await search.focus();
    await search.press("End");
    const before = await focus();
    assert.equal(before.label, "Search threads");
    const disposed = await unloadFromPage();
    assert.deepEqual(await focus(), before, "Unloading stole focus from stock search");
    await page.keyboard.type(" remote");
    assert.equal(await search.inputValue(), "Collision remote");
    assert.deepEqual(await focus(), before);
    const matches = page.getByRole("listbox", { name: "Thread search results" }).getByRole("option");
    await matches.getByText("Collision remote", { exact: true }).waitFor();
    assert.equal(await matches.count(), 1);
    const shot = await screenshot("sidebar-search-after-unload.png");
    await search.press("Enter");
    await waitFor(async () => (await hash()) === threadRoute(remote), "Stock search stopped navigating after unload");
    // Stock search retains its query after selecting a result. Clear it for the next parity pass.
    await search.press("Escape");
    assert.equal(await search.inputValue(), "");
    return { focus: before, typed: "Collision remote", destination: await hash(), screenshot: shot, ...disposed };
  });

  await step("unloading a focused page transfers focus to recovery and restores stock parity", async () => {
    await page.evaluate(() => window.__KIROSHI_FIXTURES__.setEnabled(["sidebar"]));
    await page.getByRole("button", { name: "Open synthetic page", exact: true }).click();
    const focused = page.getByRole("button", { name: "Open synthetic subpage", exact: true });
    await focused.focus();
    assert.equal(await focused.evaluate((button) => button.ownerDocument.activeElement === button), true);
    const disposed = await unloadFromPage();
    const back = page.getByRole("button", { name: "Back to threads", exact: true });
    assert.equal(await back.evaluate((button) => button.ownerDocument.activeElement === button), true);
    const recovery = await screenshot("sidebar-page-recovery.png");
    await page.keyboard.press("Enter");
    await waitFor(async () => !(await hash()).includes("/kiroshi/"), "The missing page did not lead back into stock navigation");
    // Selecting a stock thread closes any empty composer draft the home route started.
    await row(first).click();
    const observed = await sidebarSnapshot(first, second);
    assert.deepEqual(observed, stock);
    return { ...observed, ...disposed, recovery, screenshot: await screenshot("sidebar-unloaded.png") };
  });

  await step("stock thread group controls change which rows the field groups can show", async () => {
    await row(local).click();
    await waitFor(async () => (await hash()) === threadRoute(local), "The local server's thread did not open");
    await setLab("Thread groups", true, local);
    const group = { id: "sidebar-review-group", name: "Synthetic review group" };
    await page.evaluate(({ threads, group }) => window.__KIROSHI_SIDEBAR_GROUP__(threads, group), { threads: [local, unset], group });
    const stockGroup = page.locator("[data-sidebar-row][aria-expanded]").filter({ hasText: group.name });
    await stockGroup.waitFor();
    assert.equal(await stockGroup.getAttribute("aria-expanded"), "true");
    // Open the ungrouped remote row right after creating the group, by --activation.
    if (options.activation === "pointer") await row(remote).click();
    else await row(remote).press("Enter");
    await waitFor(async () => (await hash()) === threadRoute(remote), "The ungrouped remote thread did not open");
    const open = await renderedThreadKeys();
    assert.deepEqual([...open].sort(), [local, remote, unset].map(rowKey).sort());
    await page.evaluate(() => window.__KIROSHI_FIXTURES__.setEnabled(["sidebar"]));
    const controls = page.getByText("Thread fields", { exact: true });
    await controls.click();
    const groupBy = page.getByLabel("Group by field");
    await groupBy.selectOption("kiroshi.synthetic-sidebar/stage");
    const visibility = page.getByRole("region", { name: "Stock list controls", exact: true });
    const groupToggle = visibility.locator("[data-sidebar-row][aria-expanded]").filter({ hasText: group.name });
    await groupToggle.waitFor();
    assert.equal(await visibility.locator("[data-thread-item]").count(), 0);
    const expanded = await expectListed(open);
    await groupToggle.click();
    assert.equal(await groupToggle.getAttribute("aria-expanded"), "false");
    await row(local).waitFor({ state: "hidden" });
    await row(unset).waitFor({ state: "hidden" });
    await row(remote).waitFor();
    const collapsed = await expectListed([rowKey(remote)]);
    await groupToggle.press("ArrowRight");
    assert.equal(await groupToggle.getAttribute("aria-expanded"), "true");
    await row(local).waitFor();
    await row(unset).waitFor();
    const reopened = await expectListed(open);
    return { activation: options.activation, expanded, collapsed, reopened, screenshot: await screenshot("sidebar-stock-group.png") };
  });

  await step("project folder collapse, expand and Show more still control the grouped list", async () => {
    await setLab("Boring sidebar (group by project)", true, remote);
    const extra = [];
    for (let index = 0; index < 5; index += 1) {
      extra.push(await seedThread({ project: "synthetic-notes", threadId: `folder-extra-${index}`, title: `Folder thread ${index}` }));
    }
    const projectThreads = [local, unset, ...extra];
    const visibility = page.getByRole("region", { name: "Stock list controls", exact: true });
    const folder = visibility.locator("[data-project-folder]").filter({ hasText: "synthetic-notes" });
    await folder.waitFor();
    assert.equal(await folder.getAttribute("aria-expanded"), "true");
    const showMore = visibility.getByRole("button", { name: "Show 1 more", exact: true });
    await showMore.waitFor();
    assert.equal(await visibility.locator("[data-thread-item]").count(), 0);
    const preview = await renderedThreadKeys();
    assert.equal(preview.length, 7);
    assert(preview.includes(rowKey(remote)));
    assert(preview.every((key) => [remote, ...projectThreads].map(rowKey).includes(key)));
    const listedPreview = await expectListed(preview, { ordered: false });
    await folder.click();
    await waitFor(async () => await folder.getAttribute("aria-expanded") === "false", "The stock project folder did not collapse after the click");
    await waitFor(async () => (await renderedThreadKeys()).length === 1, "Collapsed project rows remained in their field groups");
    const collapsed = await expectListed([rowKey(remote)]);
    await folder.press("ArrowRight");
    await waitFor(async () => await folder.getAttribute("aria-expanded") === "true", "The stock project folder did not expand on ArrowRight");
    await showMore.waitFor();
    const reopened = await expectListed(preview, { ordered: false });
    await showMore.click();
    await visibility.getByRole("button", { name: "Show less", exact: true }).waitFor();
    for (const thread of projectThreads) await row(thread).waitFor();
    const expanded = await renderedThreadKeys();
    assert.deepEqual([...expanded].sort(), [remote, ...projectThreads].map(rowKey).sort());
    const listedExpanded = await expectListed(expanded, { ordered: false });
    await visibility.getByRole("button", { name: "Show less", exact: true }).click();
    await showMore.waitFor();
    return { listedPreview, collapsed, reopened, listedExpanded, screenshot: await screenshot("sidebar-project-folders.png") };
  });
  results.result = "passed";
} finally {
  save();
  await browser.close();
}
