import * as DateTime from "effect/DateTime";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import type { FakeDriver } from "../../../test/fakeEnvironment";
import type { PageDotContext } from "../frontend-extensions/index.ts";
import { openTeamApp } from "./app.fixture.ts";
import { expectFooter, icon, names, STOCK_ICONS } from "./footer.fixture.ts";
import { setKiroshiDefinitions } from "../host/registry-store.ts";
import { getKiroshiActivation } from "../host/activation.ts";
import { TEAM, teamExample } from "./team.fixture.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("./team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const rocket = teamExample().definition.contributions.find((item) => item.point === "sidebar-page")!;
const releases = (observeDot: (context: PageDotContext) => void) => ({
  pluginId: "releases", contractVersion: "1.4", contributions: [{ ...rocket, observeDot }],
});
const label = "Releases — 2 ready to ship";
const dot = "[data-kiroshi-dot]";

function measure(button: Element, selector = dot) {
  const mark = button.querySelector(selector)!;
  const { x, y, width, height } = mark.getBoundingClientRect();
  const glyph = button.querySelector("svg")!.getBoundingClientRect();
  return { width, height, color: getComputedStyle(mark).backgroundColor, right: x + width / 2 - glyph.right, top: y + height / 2 - glyph.top };
}

for (const width of [1280, 390]) {
  it.each(["light", "dark"] as const)(`matches the gift dot at ${width}px in %s`, async (theme) => {
    using _theme = { [Symbol.dispose]: () => document.documentElement.classList.remove("dark") };
    document.documentElement.classList.toggle("dark", theme === "dark");
    const observeDot = vi.fn(({ setDot }: PageDotContext) => setDot(true, "2 ready to ship"));
    const definition = releases(observeDot);
    // Wrapped only marks a year with a thread before its December cutoff.
    const threads = TEAM.map((thread) => ({ ...thread, shell: { ...thread.shell, createdAt: DateTime.makeUnsafe("2026-03-17T19:12:28Z") } }));
    await using _app = await openTeamApp({ plugins: [definition], threads, width, height: 844 });
    if (width === 390) await page.getByRole("button", { name: "Toggle main sidebar" }).first().click();
    await expectFooter(label);
    const gift = icon("Wrapped 2026").element();
    await expect.poll(() => gift.querySelector("span.bg-primary")).not.toBeNull();
    const reference = measure(gift, "span.bg-primary");
    const direct = measure(icon(label).element());
    expect(direct).toEqual(reference);
    const capture = async (name: string) => {
      if (!import.meta.env.VITE_KIROSHI_PICTURES) return;
      await commands.resetPointer();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await page.screenshot({ path: `./pictures/${name}-${width}-${theme}.png` });
    };
    await capture("dot");
    const runs = observeDot.mock.calls.length;
    const titles = ["Issues", "Hosts", "Reviews", "Notes", "Calendar", "Logs", "Tasks"];
    const more = { pluginId: "more", contractVersion: "1.0", contributions: titles.map((title, index) => ({
      point: "sidebar-page", id: title.toLowerCase(), title, order: index - titles.length, mount() {},
    })) };
    setKiroshiDefinitions([{ source: "plugin-0", definition }, { source: "more", definition: more }]);
    const menu = icon("Kiroshi plugins");
    await expect.poll(() => names().slice(0, STOCK_ICONS.length)).toEqual(STOCK_ICONS);
    await expect.element(menu).toBeVisible();
    await expect.poll(() => menu.element().querySelector(dot)).not.toBeNull();
    const trigger = measure(menu.element());
    expect(trigger).toEqual(reference);
    await menu.click();
    const entry = page.getByRole("menuitem", { name: label });
    await expect.element(entry).toBeVisible();
    await capture("menu");
    const item = measure(entry.element());
    expect(entry.element().getAttribute("title")).toBe(label);
    if (import.meta.env.VITE_KIROSHI_PICTURES) console.log(JSON.stringify({ width, theme, reference, direct, trigger, item }));
    expect(item).toEqual(reference);
    expect(observeDot).toHaveBeenCalledTimes(runs);
    await userEvent.keyboard("{Escape}");
  });
}

it("updates a closed page, keeps the title without text and starts afresh when shown again", async () => {
  let current!: PageDotContext;
  const definition = releases((context) => {
    current = context;
    current.setDot(true);
  });
  await using _app = await openTeamApp({ plugins: [definition] });
  await expectFooter("Releases");
  await expect.poll(() => icon("Releases").element().querySelector(dot)).not.toBeNull();
  current.setDot(true, "2 ready to ship");
  await expectFooter(label);
  await icon(label).hover();
  await expect.element(page.getByText(label, { exact: true })).toBeVisible();
  current.setDot(false);
  await expectFooter("Releases");
  expect(icon("Releases").element().querySelector(dot)).toBeNull();
  const old = current;
  old.setDot(true);
  const activation = getKiroshiActivation();
  try {
    activation.hideContribution("releases/plan");
    await expectFooter();
    expect(old.signal.aborted).toBe(true);
  } finally {
    activation.showContribution("releases/plan");
  }
  await expectFooter("Releases");
  old.setDot(false);
  expect(current).not.toBe(old);
  expect(icon("Releases").element().querySelector(dot)).not.toBeNull();
  setKiroshiDefinitions([]);
  await expectFooter();
  expect(current.signal.aborted).toBe(true);
});

it("clears on sign-out, ignores late writes and asks again on the next sign-in", async () => {
  await using _app = await openTeamApp();
  await expectFooter();
  let current!: PageDotContext;
  const definition = releases((context) => {
    current = context;
    current.setDot(true, "2 ready to ship");
  });
  const signIn = new AbortController();
  setKiroshiDefinitions([{ source: "test", definition, signInSignal: signIn.signal }]);
  await expectFooter(label);
  const old = current;
  signIn.abort();
  await expectFooter("Releases");
  expect(old.signal.aborted).toBe(true);
  setKiroshiDefinitions([{ source: "test", definition, signInSignal: new AbortController().signal }]);
  await expectFooter(label);
  old.setDot(true, "Stale");
  expect(current).not.toBe(old);
  await expectFooter(label);
});

it("removes a failing observer's dot and leaves its page usable", async () => {
  const failure = Promise.withResolvers<void>();
  let current!: PageDotContext;
  const definition = releases((context) => {
    current = context;
    current.setDot(true, "2 ready to ship");
    return failure.promise;
  });
  await using _app = await openTeamApp({ plugins: [definition] });
  await expectFooter(label);
  failure.reject(new Error("Cannot read releases"));
  await expectFooter("Releases");
  expect(current.signal.aborted).toBe(true);
  current.setDot(true);
  await icon("Releases").click();
  await expect.element(page.getByRole("heading", { name: "Releases" })).toBeVisible();
  expect(icon("Releases").element().querySelector(dot)).toBeNull();
});

it("reads current state on each startup without storing a dot", async () => {
  let ready = true;
  const definition = releases(({ setDot }) => setDot(ready));
  for (const value of [true, false, true]) {
    ready = value;
    await using _app = await openTeamApp({ plugins: [definition] });
    await expectFooter("Releases");
    await expect.poll(() => Boolean(icon("Releases").element().querySelector(dot))).toBe(value);
  }
});

it("stops the dot after a page failure until Retry succeeds", async () => {
  let failed = true;
  const definition = releases(({ setDot }) => setDot(true, "2 ready to ship"));
  Object.assign(definition.contributions[0]!, {
    mount() {
      if (failed) throw new Error("Unavailable");
    },
  });
  await using _app = await openTeamApp({ plugins: [definition] });
  await expectFooter(label);
  await icon(label).click();
  await expectFooter("Releases");
  expect(icon("Releases").element().querySelector(dot)).toBeNull();
  failed = false;
  await icon("Retry").click();
  await expectFooter(label);
});
