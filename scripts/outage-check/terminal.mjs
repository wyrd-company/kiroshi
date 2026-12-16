// Terminal steps of the outage check, kept apart from the walk so they can be tested with fake
// pages. See outage-check.mjs.

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
export const result = (ok, observed) => ({ ok: Boolean(ok), observed });

/** Waits for a terminal's input to take focus, so nothing typed can reach the composer. */
export async function terminalFocused(page, { timeout = 8000, wait = pause } = {}) {
  for (const started = Date.now(); Date.now() - started < timeout; await wait(250)) {
    // The active terminal's input, as a click on the terminal would focus it.
    const focused = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll("textarea.t3-ghostty-input")].filter((input) => input.parentElement?.getClientRects().length);
      if (document.activeElement?.classList?.contains("t3-ghostty-input")) return true;
      inputs.at(-1)?.focus();
      return document.activeElement?.classList?.contains("t3-ghostty-input") === true;
    });
    if (focused) return true;
  }
  return false;
}

/**
 * Runs a shell command in the focused terminal and reads the file it writes on the server. A new
 * terminal's input takes focus before its shell reads, and keys typed then are lost, so a command
 * that wrote nothing is typed again on a cleared line, up to three times. Commands must be safe
 * to repeat. The file must hold exactly `expected`, so a command that ran in another shell, with
 * other variables, does not count.
 */
export async function runInTerminal(page, server, command, file, expected, { wait = pause, errorText = async () => null } = {}) {
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (!(await terminalFocused(page, { wait }))) return result(false, (await errorText(page)) ?? "terminal input not available");
    if (attempt > 1) {
      await page.keyboard.press("Control+c");
      await wait(1000);
    }
    await page.keyboard.type(command, { delay: 8 });
    await page.keyboard.press("Enter");
    for (let poll = 0; poll < 20; poll += 1) {
      last = server.read(file);
      if (last === expected) return result(true, `ran a command on the server${attempt > 1 ? ` (typed ${attempt} times)` : ""}`);
      await wait(250);
    }
  }
  const wrote = last ? `the command wrote ${JSON.stringify(last.slice(0, 80))}, not ${JSON.stringify(expected)}` : null;
  return result(false, wrote ?? (await errorText(page)) ?? "no command output after typing it 3 times");
}

/**
 * Opens a new terminal with the New Terminal button and proves a distinct terminal is active
 * before anything is typed. It marks every terminal input present before the click; a visible
 * input without the mark must then take focus. It fails, without typing, when the click fails or
 * no new terminal becomes active, so a command cannot land in the terminal that was already open.
 */
export async function openNewTerminal(page, { timeout = 10_000, wait = pause } = {}) {
  const before = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll("textarea.t3-ghostty-input")];
    for (const input of inputs) input.dataset.outageEarlier = "";
    return inputs.length;
  });
  try {
    await page.locator('button[aria-label="New Terminal (Ctrl+N)"]').first().click({ timeout });
  } catch (error) {
    return result(false, `the New Terminal click failed: ${String(error?.message ?? error).split("\n")[0].slice(0, 120)}`);
  }
  for (const started = Date.now(); Date.now() - started < timeout; await wait(250)) {
    const state = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll("textarea.t3-ghostty-input")];
      inputs.filter((input) => !("outageEarlier" in input.dataset) && input.parentElement?.getClientRects().length).at(-1)?.focus();
      const active = document.activeElement;
      return { count: inputs.length, active: Boolean(active?.classList?.contains("t3-ghostty-input") && !("outageEarlier" in active.dataset)) };
    });
    if (state.active) return result(true, `a new terminal is active, ${before} terminal inputs before and ${state.count} after`);
  }
  return result(false, `no new terminal became active after the click; ${before} terminal inputs before`);
}
