// The work a Kiroshi window holds through each part: a pending approval, a running turn, an unsent
// draft and a terminal command that keeps running, all made through the window's own controls
// with the stock Replay agent. checkWork reads each item back from the window and the backend.
import { openNewTerminal, runInTerminal, terminalFocused } from "../outage-check/terminal.mjs";
import { CheckFailure, expect, sleep, waitFor } from "./lib.mjs";

const REPLAY_MODELS = ["Showcase", "Plan and reads", "Write approval", "Question", "Multi turn", "Command output", "Heavy turn", "Long stream"];

/** Reads a file in the Desktop container, as the terminal helpers expect of a server. */
export const desktopFiles = (environment) => ({ read: (path) => environment.desktopShell(`cat ${path} 2>/dev/null || true`) });

async function pickModel(page, model) {
  await waitFor(async () => {
    const chip = await page.evaluate((models) => [...document.querySelectorAll("button[aria-label]")].find((button) => button.offsetParent && models.includes(button.getAttribute("aria-label")))?.getAttribute("aria-label") ?? null, REPLAY_MODELS);
    if (!chip) return false;
    if (chip === model) return true;
    await page.click(`button[aria-label="${chip}"]`);
    await sleep(600);
    await page.keyboard.type(model, { delay: 10 });
    await sleep(500);
    await page.keyboard.press("Enter");
    await sleep(400);
    await page.keyboard.press("Escape");
    await sleep(300);
    return (await page.locator(`button[aria-label="${model}"]`).count()) > 0;
  }, `The Replay scenario ${model} never appeared in the model picker`, 40_000, 1000);
}

async function setPermissions(page, mode) {
  if ((await page.locator(`[aria-label="Permissions: ${mode}"]`).count()) > 0) return;
  await page.locator('[aria-label^="Permissions: "]').first().click();
  await sleep(600);
  await page.locator(`[aria-label="${mode}"]`).first().click();
  await sleep(400);
  await page.keyboard.press("Escape");
  await waitFor(async () => (await page.locator(`[aria-label="Permissions: ${mode}"]`).count()) > 0, `Permissions are not ${mode}`, 5000);
}

async function compose(page, text) {
  await page.locator("[contenteditable=true]").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text, { delay: 8 });
}

/**
 * Starts a new thread in the synthetic project. With more than one project, New thread first asks
 * which one, with the current project selected.
 */
/**
 * Closes open dialogs, menus and notifications. Escape is pressed only while one is open; in a
 * thread with a running turn it would stop the turn.
 */
export async function closeDialogs(page) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const open = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"], [role="menu"], [role="listbox"]')].some((element) => element.getClientRects().length > 0 && !element.closest("[data-slot=toast-portal]")));
    if (!open) break;
    await page.keyboard.press("Escape");
    await sleep(300);
  }
  for (const dismiss of await page.locator('button[aria-label="Dismiss notification"]:visible').all()) await dismiss.click().catch(() => {});
}

export async function newThread(page, project = "project") {
  const before = await page.evaluate(() => location.hash);
  await page.locator('button[aria-label="New thread"]').first().click();
  await sleep(800);
  const asks = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].some((dialog) => /Projects/u.test(dialog.innerText) && /\bproject\b/u.test(dialog.innerText)));
  if (asks) {
    await page.keyboard.type(project, { delay: 20 });
    await sleep(400);
    await page.keyboard.press("Enter");
  }
  await waitFor(async () => {
    const state = await page.evaluate(() => ({ hash: location.hash, dialog: [...document.querySelectorAll('[role="dialog"]')].some((dialog) => dialog.getClientRects().length > 0) }));
    return /^#\/draft\//u.test(state.hash) && !state.dialog;
  }, `New thread did not open a draft (from ${before})`, 10_000);
  await sleep(800);
}

const backendThread = (environment, title) => environment.backendThreads().find((thread) => thread.title === title) ?? null;

/**
 * Makes the work for `label` in the loaded window and returns what checkWork needs. The terminal
 * command runs in the background of the stream thread's terminal, so its shell keeps taking input.
 */
export async function buildWork(desktop, label) {
  const { environment, page } = desktop;
  await closeDialogs(page);
  const approvalTitle = `Synthetic approval ${label}`;
  const streamTitle = `Synthetic stream ${label}`;
  await newThread(page);
  await pickModel(page, "Write approval");
  await setPermissions(page, "Supervised");
  await compose(page, approvalTitle);
  await page.keyboard.press("Enter");
  const approval = await waitFor(() => {
    const thread = backendThread(environment, approvalTitle);
    return thread?.waitingForInput ? thread : null;
  }, `The backend never reported ${approvalTitle} waiting for input`, 40_000, 500);
  await newThread(page);
  await pickModel(page, "Long stream");
  await setPermissions(page, "Full access");
  await compose(page, streamTitle);
  await page.keyboard.press("Enter");
  const stream = await waitFor(() => {
    const thread = backendThread(environment, streamTitle);
    return thread?.status === "running" && thread.itemCount > 2 ? thread : null;
  }, `The backend never reported ${streamTitle} running`, 40_000, 500);
  const route = await waitFor(async () => {
    const hash = await page.evaluate(() => location.hash);
    return hash.endsWith(`/${stream.threadId}`) ? hash : null;
  }, "The window did not open the stream thread", 10_000);
  const loopFile = `/tmp/loop-${label}.txt`;
  const inputFile = `/tmp/input-${label}.txt`;
  if ((await page.locator("textarea.t3-ghostty-input").count()) === 0) await page.keyboard.press("Control+j");
  await waitFor(() => terminalFocused(page), "The terminal did not open", 20_000);
  // The loop replaces the file whole each second, so a read never sees it half written.
  const started = await runInTerminal(page, desktopFiles(environment), `(while true; do date +%s%N > ${loopFile}.next; mv ${loopFile}.next ${loopFile}; sleep 1; done &) ; echo started-${label} > /tmp/started-${label}.txt`, `/tmp/started-${label}.txt`, `started-${label}`);
  expect(started.ok, `The terminal did not start the loop: ${started.observed}`);
  await page.keyboard.press("Control+j");
  await sleep(500);
  const draft = `Unsent draft ${label} keep me`;
  await compose(page, draft);
  await sleep(1500);
  return { label, approvalTitle, streamTitle, approvalId: approval.threadId, streamId: stream.threadId, route, draft, loopFile, inputFile };
}

/**
 * Reads the four items back, and the terminal command. `navigate` opens the stream thread first
 * when the window shows something else, as a user would to see the draft; the route is recorded
 * before that. Every item reads its own evidence: the window's route and composer, the backend's
 * turn and approval, and the file the background command keeps writing.
 */
export async function checkWork(desktop, work, { navigate = false } = {}) {
  const { environment, page } = desktop;
  const items = {};
  const before = { stream: backendThread(environment, work.streamTitle), loop: environment.desktopShell(`cat ${work.loopFile} 2>/dev/null || true`) };
  let shown = null;
  try {
    shown = await desktop.state();
  } catch (error) {
    shown = { error: error.message };
  }
  items.route = shown?.hash === work.route ? "pass" : `fail: ${shown?.hash ?? shown?.error}`;
  if (navigate && items.route !== "pass" && shown && !shown.unavailable && !shown.error) {
    await page.evaluate((route) => {
      location.hash = route;
    }, work.route);
    await sleep(2500);
    shown = await desktop.state().catch((error) => ({ error: error.message }));
  }
  items.draft = shown?.hash === work.route ? (shown.composer === work.draft ? "pass" : `fail: composer holds ${JSON.stringify(shown.composer)}`) : "not on the stream thread";
  await sleep(3000);
  const after = { stream: backendThread(environment, work.streamTitle), approval: backendThread(environment, work.approvalTitle), loop: environment.desktopShell(`cat ${work.loopFile} 2>/dev/null || true`) };
  items.turn = after.stream?.status === "running" && before.stream && after.stream.itemCount > before.stream.itemCount ? "pass" : `fail: ${after.stream?.status}, items ${before.stream?.itemCount} -> ${after.stream?.itemCount}`;
  items.approval = after.approval?.waitingForInput ? "pass" : `fail: ${after.approval?.status}, waitingForInput ${after.approval?.waitingForInput}`;
  items.terminalCommand = before.loop && after.loop && after.loop !== before.loop ? "pass" : `fail: ${before.loop} -> ${after.loop}`;
  const passed = Object.values(items).every((value) => value === "pass");
  return { passed, items, window: shown, backend: { stream: after.stream && { status: after.stream.status, itemCount: after.stream.itemCount }, approval: after.approval && { status: after.approval.status, waitingForInput: after.approval.waitingForInput } } };
}

/** Types into the terminal opened before the outage and proves its shell ran the command. */
export async function terminalTakesInput(desktop, work, tag) {
  const { environment, page } = desktop;
  if ((await page.locator("textarea.t3-ghostty-input").count()) === 0) await page.keyboard.press("Control+j");
  const expected = `${tag}-${work.label}`;
  const ran = await runInTerminal(page, desktopFiles(environment), `echo ${expected} > ${work.inputFile}`, work.inputFile, expected);
  await page.keyboard.press("Control+j");
  return ran;
}

export { openNewTerminal };
export const requireWork = (check, where) => {
  if (!check.passed) throw new CheckFailure(`${where}: ${JSON.stringify(check.items)}`);
};
