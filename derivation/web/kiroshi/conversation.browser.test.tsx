import { EventId } from "@t3tools/contracts/baseSchemas";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import "../../components/ChatView";
import { useComposerDraftStore } from "../../composerDraftStore";
import { persistClientSettingsPatch } from "../../hooks/useSettings";
import { answerRpc, pushThreadEvent, threadWithHistory, type FakeDriver } from "../../../test/fakeEnvironment";
import type { FrontendPluginDefinition } from "../frontend-extensions/index.ts";
import { openTeamApp } from "../sidebar/app.fixture.ts";
import { getKiroshiActivation } from "./activation.ts";
import { setKiroshiDefinitions } from "./registry-store.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../sidebar/team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

// Include the compact microphone in pictures so the citation action has an icon-sized neighbour.
vi.mock("../../speech/useTextFieldSpeech", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../speech/useTextFieldSpeech")>();
  return { ...actual, useTextFieldSpeech: (...args: Parameters<typeof actual.useTextFieldSpeech>) => {
    const speech = actual.useTextFieldSpeech(...args);
    return import.meta.env.VITE_KIROSHI_PICTURES ? { ...speech, available: true } : speech;
  } };
});

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linejoin="round"><path d="M6 3h12v18l-6-4-6 4Z"/></svg>';
const promptIcon = icon.replace("M6 3h12v18l-6-4-6 4Z", "M4 6l6 6-6 6M12 18h8");
const budgetIcon = icon.replace("M6 3h12v18l-6-4-6 4Z", "M11 3a9 9 0 1 0 10 10H11ZM15 3v6h6a9 9 0 0 0-6-6Z");
const picked = vi.fn();
const plugin = {
  pluginId: "example.links",
  contractVersion: "1.4",
  contributions: [
    { point: "cite-button", id: "prompt", title: "Quick prompts", icon: promptIcon,
      mount({ element, host }) {
        const pick = element.ownerDocument.createElement("button");
        pick.type = "button";
        pick.textContent = "Explain this";
        pick.onclick = () => {
          picked(host.readComposerText!());
          if (host.insertComposerText!("Explain this").ok) host.close();
        };
        element.append(pick);
        return { focus: () => pick.focus() };
      } },
    { point: "message-action", id: "save", title: "Save message",
      mount({ element, host, scope: { message, thread } }) {
        const title = message.role === "assistant" ? "Save answer" : "Save question";
        element.append(host.parts!.iconButton(title, icon, () => picked(thread.threadId, message)));
      } },
    { point: "thread-header", id: "open", title: "Bookmarks",
      mount({ element, host }) { element.append(host.parts!.iconButton("Bookmarks", icon, () => picked("open"))); } },
    { point: "composer-below", id: "left", side: "left", title: "Budget",
      mount({ element }) { element.append("2 turns left"); } },
    { point: "composer-below", id: "right", side: "right", title: "Identity",
      mount({ element }) { element.append("Alex"); } },
    { point: "composer-above", id: "notice", title: "Notice",
      mount({ element }) { element.append("The next turn will use the team budget."); } },
  ],
} satisfies FrontendPluginDefinition;

/** Whether the project's folder is a repository. The app reads it once for all tests here, so they share the answers. */
const repository = Effect.runSync(SubscriptionRef.make(true));
const folderStatus = SubscriptionRef.changes(repository).pipe(Stream.map((isRepo) => ({
  _tag: "snapshot", remote: null,
  local: { isRepo, hasPrimaryRemote: false, isDefaultRef: isRepo, refName: isRepo ? "main" : null, hasWorkingTreeChanges: false, workingTree: { files: [], insertions: 0, deletions: 0 } },
})));
answerRpc("subscribeVcsStatus", () => folderStatus);
answerRpc("vcs.listRefs", () => Effect.succeed({ refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }], isRepo: true, hasPrimaryRemote: false, nextCursor: null, totalCount: 1 }));

const button = (name: string) => page.getByRole("button", { name, exact: true });
const box = (node: Element) => {
  const { width, height, y } = node.getBoundingClientRect();
  const { color, backgroundColor, borderRadius } = getComputedStyle(node);
  return { width, height, y, color, backgroundColor, borderRadius };
};

it("puts only applicable actions beside the stock buttons and removes empty mounts", async () => {
  await using _app = await openTeamApp({ plugins: [plugin] });
  await expect.element(button("Save answer")).toBeVisible();
  await expect.element(button("Save question")).toBeVisible();
  await expect.element(page.getByText("2 turns left")).toBeVisible();
  await expect.element(page.getByText("Alex")).toBeVisible();
  await expect.element(page.getByText("The next turn will use the team budget.")).toBeVisible();
  await expect.element(button("Bookmarks")).toBeVisible();
  for (const [name, stock] of [["Save answer", "Copy message"], ["Save question", "Copy message"], ["Bookmarks", "Toggle thread details panel"]] as const) {
    const action = button(name).element();
    const row = action.closest("[data-kiroshi-filled]")!.parentElement!;
    const other = (name === "Bookmarks" ? row.parentElement! : row).querySelector(`button[aria-label="${stock}"]`)!;
    expect(box(action)).toEqual(box(other));
    (action as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
  }
  expect(picked).toHaveBeenCalledWith("shipping", expect.objectContaining({ role: "user", text: "shipping: question 0" }));
  expect(picked).toHaveBeenCalledWith("shipping", expect.objectContaining({ role: "assistant", text: expect.stringContaining("Answer 0 for shipping") }));
  expect(picked).toHaveBeenCalledWith("open");
  const activation = getKiroshiActivation();
  activation.hideContribution("example.links/save");
  await expect.element(button("Save answer")).not.toBeInTheDocument();
  activation.showContribution("example.links/save");
  await expect.element(button("Save answer")).toBeVisible();
  setKiroshiDefinitions([{ source: "hidden", definition: { ...plugin, contributions: plugin.contributions.map((item) => ({ ...item, startsHidden: true })) } }]);
  await expect.element(button("Bookmarks")).not.toBeInTheDocument();
  // A choice in Settings still wins when the plugin changes its default.
  await expect.element(button("Save question")).toBeVisible();
  activation.resetContributionVisibility(["example.links/save"]);
  await expect.element(button("Save question")).not.toBeInTheDocument();
  setKiroshiDefinitions([{ source: "empty", definition: { ...plugin, contributions: plugin.contributions.map((item) => ({ ...item, mount() {} })) } }]);
  await vi.waitFor(() => expect(document.querySelector("[data-kiroshi-filled]")).toBeNull());
  const positions = () => [...document.querySelectorAll('button[aria-label="Copy message"], [data-panel-layout-controls], [data-slot="composer-host"]')].map((node) => ({ ...box(node), x: node.getBoundingClientRect().x }));
  const empty = positions();
  setKiroshiDefinitions([]);
  await vi.waitFor(() => expect(document.querySelector("[data-kiroshi-contribution]")).toBeNull());
  expect(positions()).toEqual(empty);
});

/** The strip below the message box from left to right, with the space before each item and after the last. */
function strip() {
  const row = document.querySelector('[data-slot="composer-context-strip"]')!;
  const items = [...row.querySelectorAll("button, [data-kiroshi-filled]")].flatMap((node) => {
    const { left, right, width } = node.getBoundingClientRect();
    return width > 0 ? [{ name: (node.getAttribute("aria-label") ?? node.textContent).trim(), left, right }] : [];
  });
  const end = row.getBoundingClientRect().right - parseFloat(getComputedStyle(row).paddingRight);
  return { names: items.map(({ name }) => name), spaces: [...items.slice(1).map(({ left }, index) => left - items[index]!.right), end - items.at(-1)!.right] };
}

it.each([
  ["a new thread", "/", ["Permissions: Full access"]],
  ["a thread that has started", "shipping", []],
] as const)("keeps what stands at the right end below the message box together in %s", { timeout: 40_000 }, async (_name, at, stock) => {
  await using _app = await openTeamApp({ at });
  // A thread that has started shows the strip only when the person keeps it.
  await persistClientSettingsPatch({ persistComposerContextStrip: true }, async () => {});
  for (const isRepo of [true, false]) {
    Effect.runSync(SubscriptionRef.set(repository, isRepo));
    for (const [sides, own] of [[["left", "right"], ["Alex"]], [["right"], ["Alex"]], [["left"], []]] as const) {
      setKiroshiDefinitions([{ source: `${sides}`, definition: { ...plugin, contributions: plugin.contributions.filter((entry) => "side" in entry && (sides as readonly string[]).includes(entry.side)) } }]);
      const last = [...own, ...(isRepo ? ["Branch: main"] : []), ...stock];
      for (const width of [1280, 700, 390]) {
        await page.viewport(width, 860);
        await vi.waitFor(() => {
          const { names, spaces } = strip();
          if (last.length === 0) return expect(names.at(-1)).toBe("2 turns left");
          expect(names.slice(-last.length)).toEqual(last);
          // The space of the row, and what T3 Code's own controls keep around their text.
          for (const space of spaces.slice(-last.length)) expect(space, `${width} ${JSON.stringify({ names, spaces })}`).toBeLessThanOrEqual(12);
          // A label is whole, or gone when the row is too narrow for all of them.
          for (const label of document.querySelectorAll<HTMLElement>('[data-slot="composer-context-strip"]:not([data-compact]) [data-composer-label-motion]')) {
            expect(label.scrollWidth, `${width} ${label.textContent}`).toBeLessThanOrEqual(label.clientWidth);
          }
        }, { timeout: 3000 });
      }
    }
  }
  Effect.runSync(SubscriptionRef.set(repository, true));
});

it("keeps the streaming action visible over its tooltip and uses the growing answer", async () => {
  const thread = threadWithHistory("shipping", 1);
  const run = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  const answer = thread.items[1]!;
  if (answer.type !== "assistant_message") throw new Error("Expected an assistant message");
  const first = { ...answer, status: "running" as const, completedAt: null, streaming: true, text: "Checking" };
  await using _app = await openTeamApp({ plugins: [plugin], histories: {
    shipping: { runs: [run], items: [thread.items[0]!, first] },
  } });
  await expect.element(page.getByText(first.text, { exact: true })).toBeVisible();
  const latest = { ...first, text: "Checking the delivery date" };
  pushThreadEvent({
    id: EventId.make("answer-grew"), type: "turn-item.updated",
    threadId: thread.id, occurredAt: latest.updatedAt, payload: latest,
  });
  await expect.element(page.getByText(latest.text, { exact: true })).toBeVisible();
  const save = button("Save answer");
  await expect.element(save).toBeVisible();
  const row = save.element().closest("[data-kiroshi-filled]")!.parentElement!;
  expect(row.querySelector('button[aria-label="Copy message"]')).toBeNull();
  await commands.resetPointer();
  await save.hover();
  const tip = page.getByText("Save answer", { exact: true });
  await expect.element(tip).toBeVisible();
  await tip.hover();
  await wait(300);
  await expect.element(tip).toBeVisible();
  expect(row.matches(":hover")).toBe(false);
  expect(getComputedStyle(row).opacity).toBe("1");
  await save.click();
  expect(picked).toHaveBeenCalledWith("shipping", expect.objectContaining({ messageId: first.messageId, text: latest.text }));
});

async function cite() {
  await page.getByRole("region", { name: "Conversation" }).getByText("Answer 0 for shipping.").tripleClick();
  await button("Cite selection in composer").click();
  return page.getByRole("textbox", { name: "Comment on selected text" });
}

it("keeps inserts in the citation comment and returns to its caret", async () => {
  await using _app = await openTeamApp({ plugins: [plugin] });
  const editor = page.getByTestId("composer-editor");
  await editor.click();
  await userEvent.keyboard("Original draft");
  const input = await cite();
  await input.fill("Please again");
  const draft = editor.element().textContent;
  (input.element() as HTMLTextAreaElement).setSelectionRange(7, 12);
  await button("Quick prompts").click();
  await expect.element(button("Explain this")).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("{Tab}{Enter}");
  await expect.element(button("Explain this")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(input).toHaveFocus();
  expect(picked).toHaveBeenCalledWith({ ok: true, text: "Please again" });
  await expect.element(input).toHaveValue("Please Explain this again");
  expect((input.element() as HTMLTextAreaElement).selectionStart).toBe(20);
  expect(editor.element().textContent).toBe(draft);
  await userEvent.keyboard("{Enter}");
  await expect.element(input).not.toBeInTheDocument();
  await button("Edit citation comment").click();
  await expect.element(input).toHaveValue("Please Explain this again");
});

it("gives the popup of a button in the message box the space around its content that the cite window's has", async () => {
  const cited = plugin.contributions.find(({ point }) => point === "cite-button")!;
  await using _app = await openTeamApp({ plugins: [{ ...plugin, contributions: [{ ...cited, point: "composer-button", id: "write", title: "Write" }, cited] }] });
  /** From the edge of the open popup to what the plugin draws. */
  const inset = async () => {
    await expect.element(button("Explain this")).toBeVisible();
    await wait(300);
    const content = button("Explain this").element();
    const outer = content.closest("[data-slot=popover-popup]")!.getBoundingClientRect();
    const inner = content.getBoundingClientRect();
    return [inner.left - outer.left, inner.top - outer.top];
  };
  await button("Write").click();
  const box = await inset();
  await userEvent.keyboard("{Escape}");
  await cite();
  await button("Quick prompts").click();
  expect(box).toEqual(await inset());
});

const group = { id: "shop", name: "Shop" };
const threads = [
  { id: "shipping", title: "Shipping step before payment", project: "storefront", shell: { group } },
  { id: "address", title: "Address form validation", project: "storefront", shell: { group } },
];
const menus = {
  pluginId: "example.budget",
  contractVersion: "1.4",
  contributions: [
    { point: "thread-menu", id: "one", title: "Budget",
      items({ scope, host, signal }) {
        if (scope.thread.threadId !== "address") return [];
        return [
          { title: "Set budget", checked: true, icon: budgetIcon, items: [{ title: "Small", checked: true, run() { picked(scope.thread, signal, host.signInSignal); } }] },
          { title: "Use my Git identity", icon, run() { picked(scope.thread, signal, host.signInSignal); } },
        ];
      } },
    { point: "group-menu", id: "all", title: "Group budget",
      items({ scope, host, signal }) {
        return [{ title: "Set budget for the group", checked: true, icon: budgetIcon, items: [
          { title: "Small", checked: true, run() { picked(scope, signal, host.signInSignal); } },
          { title: "Large", checked: false, run() { picked(scope, signal, host.signInSignal); } },
        ] }];
      } },
  ],
} satisfies FrontendPluginDefinition;

const threadMenu = async () => page.getByText("Address form validation", { exact: true }).first().click({ button: "right" });
const groupMenu = () => button("Group actions for Shop");
const item = (name: string) => page.getByRole("menuitem", { name, exact: true });

function threadLabels() {
  const offset = (name: string) => {
    const entry = item(name).element();
    expect(entry.querySelector("img, svg:not([data-context-menu-chevron])")).toBeNull();
    expect(entry.firstElementChild?.textContent).toBe(name);
    return entry.firstElementChild!.getBoundingClientRect().left - entry.getBoundingClientRect().left;
  };
  const stock = offset("Copy link");
  const action = offset("Use my Git identity");
  const submenu = offset("Set budget");
  expect(action).toBe(stock);
  expect(submenu).toBe(stock);
  return { stock, action, submenu };
}

it("uses the clicked thread, and captures the threads of a group on opening", async () => {
  await using _app = await openTeamApp({ threads, settings: { threadGroupsEnabled: true } });
  const signIn = new AbortController().signal;
  setKiroshiDefinitions([{ source: "menus", definition: menus, signInSignal: signIn }]);
  picked.mockClear();
  await threadMenu();
  await expect.element(item("Use my Git identity")).toBeVisible();
  threadLabels();
  await item("Set budget").hover();
  await expect.element(page.getByRole("menuitemradio", { name: "Small" })).toBeChecked();
  await page.getByRole("menuitemradio", { name: "Small" }).click();
  await vi.waitFor(() => expect(picked).toHaveBeenCalledWith(expect.objectContaining({ threadId: "address" }), expect.objectContaining({ aborted: true }), signIn));
  (groupMenu().element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(item("Set budget for the group")).toBeVisible();
  await userEvent.keyboard("{End}{ArrowRight}");
  await expect.element(page.getByRole("menuitemcheckbox", { name: "Small" })).toBeChecked();
  await userEvent.keyboard("{End}{Enter}");
  await vi.waitFor(() => expect(picked).toHaveBeenCalledTimes(2));
  expect(picked.mock.calls[1]![0].groupId).toBe("shop");
  expect(picked.mock.calls[1]![0].threads.map((thread: { threadId: string }) => thread.threadId).sort()).toEqual(["address", "shipping"]);
  expect(picked.mock.calls[1]![1].aborted).toBe(true);
  // The sign-in outlives both menus.
  expect(picked.mock.calls.map(([, , signal]) => signal === signIn)).toEqual([true, true]);
  expect(signIn.aborted).toBe(false);
});

function tooltip() {
  const tip = document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]')!;
  const { color, backgroundColor, fontSize, lineHeight, borderRadius, padding } = getComputedStyle(tip);
  return { color, backgroundColor, fontSize, lineHeight, borderRadius, padding, side: tip.dataset.side };
}

function iconStyle(node: Element) {
  const { width, height, y, color } = box(node);
  return { width, height, y, color, opacity: getComputedStyle(node).opacity };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const shots = [1120, 390].flatMap((width) => ["light", "dark"].map((theme) => ({ width, theme })));

it.runIf(import.meta.env.VITE_KIROSHI_PICTURES).each(shots)("pictures the conversation at $width in $theme", { timeout: 120_000 }, async ({ width, theme }) => {
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  const root = document.documentElement;
  using _theme = { [Symbol.dispose]() { root.classList.remove("dark"); } };
  root.classList.toggle("dark", theme === "dark");
  await using _app = await openTeamApp({ threads, settings: { threadGroupsEnabled: true }, width, height: 844 });
  await persistClientSettingsPatch({ persistComposerContextStrip: true }, async () => {});
  await expect.element(button("Copy message").first()).toBeInTheDocument();
  for (const enabled of [false, true]) {
    const prefix = `${theme}-${width}-${enabled ? "with" : "without"}`;
    const snap = async (name: string) => {
      await document.fonts.ready;
      await wait(400);
      await page.screenshot({ path: `./pictures/${prefix}-${name}.png` });
    };
    setKiroshiDefinitions(enabled ? [{ source: "views", definition: plugin }, { source: "menus", definition: menus }] : []);
    if (enabled) await expect.element(button("Save question")).toBeVisible();
    await commands.resetPointer();
    await wait(450);
    for (const [name, stock] of [["Save answer", "Copy message"], ["Save question", "Copy message"], ["Bookmarks", "Toggle thread details panel"]] as const) {
      const title = name.replace(" ", "-").toLowerCase();
      const own = enabled ? button(name).element() : null;
      const row = own?.closest("[data-kiroshi-filled]")?.parentElement;
      const target = row
        ? (name === "Bookmarks" ? row.parentElement! : row).querySelector<HTMLElement>(`button[aria-label="${stock}"]`)!
        : button(stock).nth(name === "Save answer" ? 1 : 0).element();
      await page.elementLocator(target).hover();
      await wait(850);
      if (own) {
        const stockTip = tooltip();
        const stockGlyph = iconStyle(target.querySelector("svg")!);
        const hover = box(target);
        const idle = box(own);
        await page.elementLocator(own).hover();
        await wait(850);
        const header = name === "Bookmarks";
        const parent = header ? row!.parentElement! : row!;
        const buttons = [...parent.querySelectorAll("button")];
        const before = header ? own : buttons[buttons.indexOf(own as HTMLButtonElement) - 1]!;
        const after = header ? target : own;
        const gap = after.getBoundingClientRect().left - before.getBoundingClientRect().right;
        const stockGap = parseFloat(getComputedStyle(parent).columnGap);
        const glyph = own.querySelector("span")!;
        const tip = document.querySelector('[data-slot="tooltip-popup"]');
        console.log("MEASURE", JSON.stringify({ prefix, title, idle, hover, own: box(own), other: box(target), gap, stockGap, glyph: iconStyle(glyph), stockGlyph, tooltip: tooltip(), stockTip, tip: tip?.textContent }));
        expect(box(own)).toEqual(hover);
        expect(box(target)).toEqual(idle);
        expect(iconStyle(glyph)).toEqual(stockGlyph);
        expect(gap).toBe(stockGap);
        expect(tooltip()).toEqual(stockTip);
        expect(tip?.textContent).toContain(name);
      }
      await snap(title);
    }
    await commands.resetPointer();
    const field = await cite();
    await expect.element(field).toBeVisible();
    await snap("cite");
    if (enabled) {
      const prompt = button("Quick prompts").element();
      const microphone = button("Start voice input").element();
      expect(box(prompt)).toEqual(box(microphone));
      await page.elementLocator(microphone).hover();
      await wait(850);
      const stockTip = tooltip();
      const hover = box(microphone);
      const stockGlyph = iconStyle(microphone.querySelector("svg")!);
      await page.elementLocator(prompt).hover();
      await wait(850);
      const glyph = iconStyle(prompt.querySelector("span")!);
      const gap = microphone.getBoundingClientRect().left - prompt.getBoundingClientRect().right;
      const stockGap = parseFloat(getComputedStyle(prompt.parentElement!.parentElement!).columnGap);
      expect(gap).toBeGreaterThanOrEqual(stockGap);
      expect(box(prompt.querySelector("span")!).backgroundColor).toBe(stockGlyph.color);
      console.log("CITE", JSON.stringify({ prefix, gap, stockGap, prompt: box(prompt), microphone: box(microphone), hover, glyph, stockGlyph, tooltip: tooltip(), stockTip, popup: field.element().closest("[data-citation-comment-editor]")?.parentElement?.getBoundingClientRect() }));
      expect(box(prompt)).toEqual(hover);
      expect(glyph).toEqual(stockGlyph);
      expect(tooltip()).toEqual(stockTip);
      await snap("cite-hover");
      await button("Quick prompts").click();
      await snap("picker");
      await userEvent.keyboard("{Escape}");
    }
    await field.click();
    await userEvent.keyboard("{Escape}");
    await expect.element(field).not.toBeInTheDocument();
    if (width < 600) await button("Toggle main sidebar").first().click();
    await threadMenu();
    await expect.element(item("Copy link")).toBeVisible();
    if (enabled) console.log("THREAD", JSON.stringify({ prefix, ...threadLabels() }));
    await snap("thread");
    await userEvent.keyboard("{Escape}");
    await groupMenu().click();
    await expect.element(item("Ungroup threads")).toBeVisible();
    await snap("group");
    if (enabled) {
      const menuStyle = (entry: Element, icon: Element) => {
        const { height, color, borderRadius } = box(entry);
        const { padding, columnGap, fontSize } = getComputedStyle(entry);
        const { width, height: iconHeight, color: iconColor, opacity } = iconStyle(icon);
        const offset = icon.getBoundingClientRect().left - entry.getBoundingClientRect().left;
        return { height, color, borderRadius, padding, columnGap, fontSize, width, iconHeight, iconColor, opacity, offset };
      };
      const budget = item("Set budget for the group").element();
      const snooze = item("Snooze group").element();
      const pluginEntry = menuStyle(budget, budget.querySelector("span[aria-hidden]")!);
      const stockEntry = menuStyle(snooze, snooze.querySelector("svg")!);
      console.log("GROUP", JSON.stringify({ prefix, pluginEntry, stockEntry }));
      expect(pluginEntry).toEqual(stockEntry);
      await item("Set budget for the group").hover();
      await wait(450);
      await snap("choice");
      await userEvent.keyboard("{Escape}");
    }
    await userEvent.keyboard("{Escape}");
    if (width < 600) await userEvent.keyboard("{Escape}");
    await wait(450);
    if (enabled) {
      const longName = "Alexandra García Fernández, storefront release coordinator";
      setKiroshiDefinitions([{ source: "long", definition: { ...plugin, contributions: [
        { point: "composer-below", side: "right", id: "long", title: "Identity", mount({ element }) { element.append(longName); } },
        { point: "message-action", id: "failed", title: "Save link", mount({ host }) { host.reportError("Could not save a link."); } },
      ] } satisfies FrontendPluginDefinition }]);
      await expect.element(page.getByText(longName)).toBeVisible();
      const label = page.getByText(longName).element().parentElement!;
      expect(label.scrollWidth).toBeGreaterThan(label.clientWidth);
      await page.elementLocator(label).hover();
      await wait(850);
      await vi.waitFor(() => expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(longName));
      await snap("long");
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      expect(document.querySelectorAll("[data-kiroshi-filled]")).toHaveLength(1);
    }
  }
});
