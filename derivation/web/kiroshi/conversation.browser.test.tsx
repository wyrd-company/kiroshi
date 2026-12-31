import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import "../../components/ChatView";
import { useComposerDraftStore } from "../../composerDraftStore";
import { persistClientSettingsPatch } from "../../hooks/useSettings";
import { type FakeDriver } from "../../../test/fakeEnvironment";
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
  await expect.element(button("Save question")).not.toBeInTheDocument();
  setKiroshiDefinitions([{ source: "empty", definition: { ...plugin, contributions: plugin.contributions.map((item) => ({ ...item, mount() {} })) } }]);
  await vi.waitFor(() => expect(document.querySelector("[data-kiroshi-filled]")).toBeNull());
  const positions = () => [...document.querySelectorAll('button[aria-label="Copy message"], [data-panel-layout-controls], [data-slot="composer-host"]')].map((node) => ({ ...box(node), x: node.getBoundingClientRect().x }));
  const empty = positions();
  setKiroshiDefinitions([]);
  await vi.waitFor(() => expect(document.querySelector("[data-kiroshi-contribution]")).toBeNull());
  expect(positions()).toEqual(empty);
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
      items({ scope, signal }) {
        if (scope.thread.threadId !== "address") return [];
        return [
          { title: "Set budget", icon: budgetIcon, items: [{ title: "Small", checked: true, run() { picked(scope.thread, signal); } }] },
          { title: "Use my Git identity", run() { picked(scope.thread, signal); } },
        ];
      } },
    { point: "group-menu", id: "all", title: "Group budget",
      items({ scope, signal }) {
        return [{ title: "Set budget for the group", icon: budgetIcon, items: [
          { title: "Small", checked: true, run() { picked(scope, signal); } },
          { title: "Large", checked: false, run() { picked(scope, signal); } },
        ] }];
      } },
  ],
} satisfies FrontendPluginDefinition;

const threadMenu = async () => page.getByText("Address form validation", { exact: true }).first().click({ button: "right" });
const groupMenu = () => button("Group actions for Shop");
const item = (name: string) => page.getByRole("menuitem", { name, exact: true });

it("uses the clicked thread, and captures the threads of a group on opening", async () => {
  await using _app = await openTeamApp({ plugins: [menus], threads, settings: { threadGroupsEnabled: true } });
  picked.mockClear();
  await threadMenu();
  await expect.element(item("Use my Git identity")).toBeVisible();
  await item("Set budget").hover();
  await page.getByRole("menuitemradio", { name: "Small" }).click();
  await vi.waitFor(() => expect(picked).toHaveBeenCalledWith(expect.objectContaining({ threadId: "address" }), expect.objectContaining({ aborted: true })));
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
