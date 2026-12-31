// Draws each part beside T3 Code's own control of the same kind and compares what the browser made of both.
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
import "../../index.css";
import { ClipboardListIcon } from "lucide-react";
import { render } from "../../../test/render";
import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "../../components/chat/threadDetailsPanelStyles";
import { FieldProblem } from "../../components/settings/SettingsItemRow";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import type { ContributionHost, RowOptions, TextField, ViewParts } from "../frontend-extensions/index.ts";
import { details } from "./details.fixture.tsx";
import { setKiroshiDefinitions } from "./registry-store.ts";

const browser = vi.hoisted(() => ({
  target: "app",
  inApp: true,
  openLink: vi.fn(async () => {}),
  openExternal: vi.fn(async () => {}),
  openPullRequest: vi.fn(() => false),
  menu: vi.fn(async () => null),
}));
vi.mock("../../browser/useOpenLink", () => ({ useOpenLink: () => browser.openLink }));
vi.mock(import("../../browser/useOpenInSystemBrowser"), async (original) => ({ ...await original(), useOpenInSystemBrowser: () => browser.openExternal }));
vi.mock(import("../../browser/browserLinkTarget"), async (original) => ({ ...await original(), canOpenLinksInApp: () => browser.inApp }));
vi.mock(import("../../lib/openPullRequestLink"), async (original) => ({ ...await original(), useOpenChangeRequestLink: () => browser.openPullRequest }));
vi.mock(import("../../localApi"), async (original) => ({ ...await original(), readLocalApi: () => ({ contextMenu: { show: browser.menu } }) as never }));
vi.mock(import("../../hooks/useSettings"), async (original) => {
  const stock = await original();
  return { ...stock, useClientSettings: ((select: (settings: object) => unknown) => stock.useClientSettings((settings) => select({ ...settings, browserLinkTarget: browser.target }))) as never };
});

const list = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2M12 11h4M12 16h4M8 11h.01M8 16h.01"/></svg>';
const address = "https://example.com/checkout";
const hint = "People see it in the list.";
const problem = "An address starts with https:// or http://.";

beforeEach(async () => {
  Object.assign(browser, { target: "app", inApp: true });
  vi.clearAllMocks();
  await page.viewport(1280, 800);
});
afterEach(() => {
  setKiroshiDefinitions([]);
  document.documentElement.classList.remove("dark");
});

/** Mounts a widget in the thread details and hands its host to the test. */
async function mounted(draw: (parts: ViewParts, element: HTMLElement) => void) {
  let host!: ContributionHost;
  const screen = await details((context) => {
    host = context.host;
    draw(host.parts!, context.element);
  });
  const element = screen.container.querySelector<HTMLElement>("[data-kiroshi-contribution]")!;
  await vi.waitFor(() => expect(element.childElementCount).toBeGreaterThan(0));
  return { screen, element, host };
}

const STYLES = [
  "height", "color", "backgroundColor", "borderTopColor", "borderTopWidth", "borderTopLeftRadius", "boxShadow", "opacity",
  "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "textDecorationLine", "cursor", "outlineStyle",
  "paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "columnGap", "display", "alignItems", "justifyContent",
] as const;
function look(node: Element, before?: string) {
  const style = getComputedStyle(node, before);
  return Object.fromEntries(STYLES.map((name) => [name, style[name]]));
}

const WEIGHTS = [["main", "default", "Save"], ["normal", "outline", "Find"], ["quiet", "ghost", "Cancel"]] as const;

function Stock() {
  return (
    <div className="grid gap-4">
      <ThreadDetailsControl render={<a href={address} target="_blank" rel="noopener noreferrer" />}>
        <ClipboardListIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className="min-w-0 flex-1 truncate">Checkout plan</span>
      </ThreadDetailsControl>
      <div className="flex gap-2">{WEIGHTS.map(([, variant, label]) => <Button key={label} size="sm" variant={variant}>{label}</Button>)}</div>
      <div className="grid gap-1.5">
        <Label htmlFor="stock-name">Name</Label>
        <Input id="stock-name" size="sm" placeholder="Checkout plan" />
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="stock-address">Address</Label>
        <Input id="stock-address" size="sm" defaultValue="example.com" aria-invalid />
        <FieldProblem>{problem}</FieldProblem>
      </div>
    </div>
  );
}

function drawParts(parts: ViewParts, element: HTMLElement) {
  const grid = document.createElement("div");
  grid.className = "grid gap-4";
  const buttons = document.createElement("div");
  buttons.className = "flex gap-2";
  buttons.append(...WEIGHTS.map(([weight, , label]) => parts.button({ label, weight, activate() {} })));
  const name = parts.textField({ label: "Name", hint });
  name.input.placeholder = "Checkout plan";
  const url = parts.textField({ label: "Address", value: "example.com" });
  url.setError(problem);
  grid.append(parts.row({ icon: list, label: "Checkout plan", href: address }), buttons, name.element, url.element);
  element.append(grid);
}

const pieces = (root: ParentNode) => ({
  link: root.querySelector("a")!,
  icon: root.querySelector("a")!.firstElementChild!,
  ...Object.fromEntries([...root.querySelectorAll("button")].map((node) => [node.textContent, node])),
  label: root.querySelector("label")!,
  field: root.querySelector("[data-slot=input-control]")!,
  input: root.querySelector("input")!,
  hint: root.querySelector("p:not([role])")!,
  wrongField: root.querySelectorAll("[data-slot=input-control]")[1]!,
  error: root.querySelector("[role=alert]")!,
}) as unknown as Record<string, HTMLElement>;

it.each([1280, 390].flatMap((width) => ["dark", "light"].map((theme) => [width, theme] as const)))("looks like T3 Code's own at %i px in %s", async (width, theme) => {
  await page.viewport(width, 900);
  document.documentElement.classList.toggle("dark", theme === "dark");
  await using screen = await render(
    <div data-testid="picture" className="grid gap-6 bg-background p-6 text-foreground" style={{ gridTemplateColumns: width === 390 ? "minmax(0,1fr)" : "320px 320px" }}>
      <section data-testid="stock"><h2 className="mb-3 text-xs text-muted-foreground">T3 Code</h2><Stock /></section>
      <section><h2 className="mb-3 text-xs text-muted-foreground">Parts for plugins</h2><div data-testid="parts" /></section>
    </div>,
  );
  const { element, screen: source } = await mounted(drawParts);
  await using _source = source;
  const target = screen.getByTestId("parts").element();
  target.append(element.firstElementChild!);
  source.container.hidden = true;
  await commands.resetPointer();

  const stock = pieces(screen.getByTestId("stock").element()), ours = pieces(target);
  const measured: object[] = [];
  const compare = (name: string, state: string) => {
    const node = name === "field" || name === "wrongField" ? ["", "::before"] : [""];
    for (const pseudo of node) {
      const [a, b] = [stock[name]!, ours[name]!].map((part) => look(part, pseudo || undefined));
      // A plugin's icon is a mask that lets this background through.
      if (name === "icon") {
        expect(b!.backgroundColor).toBe(a!.color);
        b!.backgroundColor = a!.backgroundColor!;
      }
      expect(b, `${name} ${state}`).toEqual(a);
    }
    const [a, b] = [stock[name]!, ours[name]!].map((part) => part.getBoundingClientRect());
    expect([b!.width, b!.height], `${name} ${state}`).toEqual([a!.width, a!.height]);
    measured.push({ part: name, state, stock: `${a!.width} x ${a!.height}`, part_of_plugin: `${b!.width} x ${b!.height}`, color: look(ours[name]!).color, font: look(ours[name]!).fontSize });
  };
  expect(Object.keys(ours)).toEqual(Object.keys(stock));
  for (const name of Object.keys(stock)) compare(name, "at rest");

  const settled = () => Promise.all(document.getAnimations().map((animation) => animation.finished));
  const both = async (name: string, state: string, act: (node: HTMLElement) => Promise<unknown>) => {
    const looks = [];
    for (const side of [stock, ours]) {
      await act(side[name]!);
      await settled();
      looks.push([look(side[name]!), look(side.field!)]);
    }
    expect(looks[1], `${name} ${state}`).toEqual(looks[0]);
    measured.push({ part: name, state, background: looks[1]![0]!.backgroundColor, shadow: looks[1]![name === "input" ? 1 : 0]!.boxShadow });
  };
  for (const name of ["link", "Save", "Find", "Cancel"]) {
    await both(name, "pointed at", (node) => userEvent.hover(node));
    await commands.resetPointer();
  }
  for (const name of ["link", "Save", "Find", "Cancel", "input"]) await both(name, "focused by keyboard", async (node) => {
    const all = [...screen.container.querySelectorAll<HTMLElement>("a, button, input")];
    all[all.indexOf(node) + 1]!.focus();
    await userEvent.tab({ shift: true });
    expect(document.activeElement === node).toBe(true);
  });
  (document.activeElement as HTMLElement).blur();
  if (import.meta.env.VITE_KIROSHI_PICTURES) {
    await settled();
    await page.getByTestId("picture").screenshot({ path: `./pictures/form-parts-${width}-${theme}.png` });
    await commands.writeFile(`./src/kiroshi/host/pictures/form-parts-${width}-${theme}.json`, JSON.stringify(measured, null, 1));
  }
});

it("names a field, describes it by its hint and says at the field what is wrong", async () => {
  let field!: TextField;
  const { screen, element } = await mounted((parts, into) => {
    field = parts.textField({ label: "Address", hint, value: "example.com" });
    into.append(field.element, parts.textField({ label: "Name" }).element);
  });
  await using _screen = screen;
  const input = screen.getByRole("textbox", { name: "Address" });
  await expect.element(input).toHaveValue("example.com");
  await expect.element(input).toHaveAccessibleDescription(hint);
  await expect.element(input).not.toHaveAttribute("aria-invalid");
  field.setError(problem);
  await expect.element(input).toHaveAttribute("aria-invalid", "true");
  await expect.element(input).toHaveAccessibleDescription(`${problem} ${hint}`);
  await expect.element(screen.getByRole("alert")).toHaveTextContent(problem);
  field.setError("");
  await expect.element(input).toHaveAccessibleDescription(hint);
  expect(element.querySelector("[role=alert]")).toBeNull();
  await expect.element(screen.getByRole("textbox", { name: "Name" })).not.toHaveAttribute("aria-describedby");
  await userEvent.click(screen.getByText("Name", { exact: true }));
  await expect.element(screen.getByRole("textbox", { name: "Name" })).toHaveFocus();
});

it("submits a form with the button that has no action, by Enter and by press, and never with the others", async () => {
  const saved = vi.fn(), cancelled = vi.fn();
  const { screen } = await mounted((parts, into) => {
    const form = document.createElement("form");
    form.addEventListener("submit", (event) => { event.preventDefault(); saved(new FormData(form).get("name")); });
    const name = parts.textField({ label: "Name" });
    name.input.name = "name";
    form.append(name.element, parts.button({ label: "Cancel", weight: "quiet", activate: cancelled }), parts.button({ label: "Save", weight: "main" }));
    into.append(form);
  });
  await using _screen = screen;
  await userEvent.type(screen.getByRole("textbox"), "Plan{Enter}");
  expect(saved.mock.calls).toEqual([["Plan"]]);
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(saved).toHaveBeenCalledTimes(2);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(saved).toHaveBeenCalledTimes(2);
  expect(cancelled).toHaveBeenCalledOnce();
});

/** Presses the link and answers whether the browser would have followed it. Nothing is really opened. */
function press(link: Element, type: "click" | "auxclick", init: MouseEventInit = {}) {
  let followed = false;
  const listening = new AbortController();
  addEventListener(type, (event) => { followed = !event.defaultPrevented; event.preventDefault(); }, listening);
  link.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
  listening.abort();
  return followed;
}

async function linkRow(href: string, options: Partial<RowOptions> = {}) {
  const view = await mounted((parts, into) => { into.append(parts.row({ label: "Checkout plan", ...options, href } as RowOptions)); });
  return { ...view, link: view.element.querySelector("a")! };
}

it("opens a link where the person's T3 Code opens links, and leaves the rest to the browser", async () => {
  const { screen, link } = await linkRow(address);
  await using _screen = screen;
  await expect.element(screen.getByRole("link", { name: "Checkout plan", exact: true })).toHaveAttribute("href", address);
  expect([link.target, link.rel, link.querySelector("span")!.title]).toEqual(["_blank", "noopener noreferrer", `Checkout plan\n${address}`]);
  expect(press(link, "click")).toBe(false);
  expect(browser.openLink).toHaveBeenCalledTimes(1);
  for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) expect(press(link, "click", init)).toBe(true);
  expect(press(link, "auxclick", { button: 1 })).toBe(true);
  expect(browser.openLink).toHaveBeenCalledTimes(1);

  // A pull request opens beside the thread, as from a conversation.
  browser.openPullRequest.mockImplementationOnce(((event: Event) => { event.preventDefault(); return true; }) as never);
  press(link, "click");
  expect(browser.openLink).toHaveBeenCalledTimes(1);
});

it("gives a link to the browser when the person chose it, except for the environment's own localhost", async () => {
  browser.target = "system";
  await using outside = (await linkRow(address)).screen;
  expect(press(outside.container.querySelector("a[href^='https://example']")!, "click")).toBe(true);
  expect(browser.openLink).not.toHaveBeenCalled();
  const local = await linkRow("http://localhost:3000/");
  await using _local = local.screen;
  expect(press(local.link, "click")).toBe(false);
  expect(browser.openLink).toHaveBeenCalledOnce();
  expect(press(local.link, "auxclick", { button: 1 })).toBe(false);
  expect(browser.openExternal).toHaveBeenCalledWith("http://localhost:3000/");
});

it("has T3 Code's menu for links, by pointer and by keyboard", async () => {
  const { screen, link } = await linkRow(address, { action: Object.assign(document.createElement("button"), { textContent: "Pin" }) } as never);
  await using _screen = screen;
  const names = () => (browser.menu.mock.calls.at(-1) as unknown as [{ label: string }[]])[0].map((item) => item.label);
  await userEvent.click(link, { button: "right" });
  await vi.waitFor(() => expect(browser.menu).toHaveBeenCalledOnce());
  expect(names()).toEqual(["Open in integrated browser", "Open in system browser", "Copy Link"]);
  browser.inApp = false;
  link.focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await vi.waitFor(() => expect(browser.menu).toHaveBeenCalledTimes(2));
  expect(names()).toEqual(["Open in system browser", "Copy Link"]);
  expect((browser.menu.mock.calls[1] as unknown[])[2]).toBe("keyboard");
});

it.each(["javascript:alert(1)", "file:///etc/hosts", "mailto:ana@example.com", "/settings", ""])("makes no link of %j and does not open it", async (href) => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const { screen, element, host } = await mounted((parts, into) => { into.append(parts.row({ label: "Checkout plan", href })); });
  await using _screen = screen;
  expect(element.querySelector("a, button")).toBeNull();
  await expect.element(screen.getByText("Checkout plan")).toHaveAttribute("title", "Checkout plan");
  host.openLink!(href);
  expect(errors).toHaveBeenCalledOnce();
  errors.mockRestore();
  expect(browser.openLink).not.toHaveBeenCalled();
  host.openLink!(address);
  expect(browser.openLink).toHaveBeenCalledOnce();
});
