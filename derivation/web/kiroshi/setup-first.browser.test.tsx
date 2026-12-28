// What comes before everything else: the screen over a window in the middle of work, a person who is signed
// out, every way out, and a thread in its own window. It runs with upstream's browser suite.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createPortal } from "react-dom";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// Without this, the stock settings scope keeps looking for a T3 Code server.
vi.mock(import("../../state/environments"), async (original) => ({ ...(await original()), useEnvironments: (() => ({ environments: [] })) as never }));

import "../../index.css";
import { render } from "../../../test/render";
import { dispatchMenuAction, registerCommands, registerMenuAction } from "../../shortcuts/dispatcher";
import { activation, announce, CODE, controller, ID, KEY, plugin, startOver } from "./setup.fixture.ts";
import { KiroshiPopoutCover, KiroshiSetup } from "./setup-first.tsx";
import { KiroshiAccountDialog } from "./sign-in.tsx";

const memory = `kiroshi:controller:v1:http://127.0.0.1:3780`;
const setFirst = { settings: ["sshPublicKey"], first: true };
const screenOf = () => page.getByRole("dialog");
const heading = (name: string) => page.getByRole("heading", { name, level: 1 });
const finish = () => page.getByRole("button", { name: "Allow and finish" });
const isOpen = () => document.querySelector("dialog[data-kiroshi-first]") !== null;
/** Waits until the app is there again. */
const uncovered = () => vi.waitFor(() => expect(isOpen()).toBe(false));

/** Notes what the window shows whenever nothing covers it. */
function watchGaps() {
  const gaps: string[] = [];
  const watcher = new MutationObserver(() => isOpen() || gaps.push(document.body.innerText));
  watcher.observe(document.body, { childList: true, subtree: true });
  return { gaps, [Symbol.dispose]: () => watcher.disconnect() };
}

/** A window on a thread, with a message that is not sent. */
function showWindow(popout?: Window) {
  const root = createRootRoute({
    component: () => (
      <div className="bg-background text-foreground">
        <textarea aria-label="Message" />
        <KiroshiAccountDialog />
        <KiroshiSetup />
        {popout ? createPortal(<><KiroshiPopoutCover view={popout} /><textarea aria-label="Message there" /></>, popout.document.body) : null}
      </div>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ["/"] }), disableGlobalCatchBoundary: true });
  return render(<StrictMode><RouterProvider router={router as never} /></StrictMode>, { router: false });
}

afterEach(async () => {
  controller.world.down = false;
  delete (window as { desktopBridge?: unknown }).desktopBridge;
  await activation.signOut();
  localStorage.removeItem(memory);
});

it("covers a window in the middle of work, keeps its keys from the app, and gives everything back", async () => {
  await startOver((world) => (world.required = {}));
  await using screen = await showWindow();
  const message = screen.getByRole("textbox", { name: "Message" });
  await message.fill("Make the front page faster");
  const app = vi.fn();
  using stops = new DisposableStack();
  for (const capture of [true, false]) stops.defer(registerCommands({}, { capture, onKeyDown: ({ key }) => app(key) }));
  stops.defer(registerMenuAction("open-settings", () => app("settings")));
  await userEvent.keyboard("{Escape}");
  expect(app).toHaveBeenCalledTimes(2);
  app.mockClear();

  // The owner puts two plugins first.
  controller.world.plugins.push(plugin("branch-names-2", "Branch Style", { style: { type: "string", title: "Style", own: true, enum: ["Short", "Long"] } }) as never);
  controller.world.required = { [ID]: setFirst, "branch-names-2": { settings: ["style"], first: true } };
  controller.world.signInRequired = true;
  announce("configuration");
  await expect.element(heading("Set up Branch Style")).toHaveFocus();
  await expect.element(screenOf()).toHaveAccessibleDescription("What Branch Style does. Your team put this before everything else. 2 plugins are left.");
  document.querySelector("textarea")!.focus();
  await expect.element(heading("Set up Branch Style")).toHaveFocus();

  // What the app adds later stays beneath it as well.
  const later = document.body.appendChild(Object.assign(document.createElement("button"), { textContent: "Later" }));
  stops.defer(() => later.remove());
  later.style.cssText = "position:fixed;inset:0;z-index:2147483647";
  later.focus();
  await expect.element(heading("Set up Branch Style")).toHaveFocus();
  expect(screenOf().element().contains(document.elementFromPoint(640, 450))).toBe(true);

  // Keys are for the screen, wherever the focus is.
  await userEvent.keyboard("a{Escape}{Control>}k{/Control}");
  (document.activeElement as HTMLElement).blur();
  await userEvent.keyboard("a{Escape}{Control>}k{/Control}");
  dispatchMenuAction("open-settings");
  expect(isOpen()).toBe(true);
  expect(document.activeElement).toBe(document.body);
  await userEvent.keyboard("{Tab}");
  expect(screenOf().element().contains(document.activeElement)).toBe(true);
  await screen.getByRole("combobox", { name: "Style" }).click();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  await expect.element(page.getByRole("combobox", { name: "Style" })).toHaveTextContent("Long");
  await page.getByRole("button", { name: "Finish", exact: true }).click();

  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  await expect.element(screenOf()).toHaveAccessibleDescription("What Git Identity does. Your team put this before everything else.");
  await page.getByRole("textbox", { name: "SSH public key" }).fill(KEY);
  await finish().click();
  await expect.element(message).toHaveFocus();
  await expect.element(message).toHaveValue("Make the front page faster");
  expect(isOpen()).toBe(false);
  expect(controller.settingsOf(ID)).toMatchObject({ sshPublicKey: KEY });
  expect(controller.settingsOf("branch-names-2")).toEqual({ style: "Long" });
  expect(app).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(app).toHaveBeenCalledTimes(2);

  // Taking a permission back asks again, and so does an owner who asks for more.
  await activation.request(`plugins/${ID}/grants`, { method: "DELETE", body: { access: ["config.read"] } });
  announce("availability");
  await finish().click();
  await expect.element(message).toHaveFocus();
  controller.world.required[ID] = { settings: ["sshPublicKey", "signCommits"], first: true };
  announce("configuration");
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  // An owner who takes it back frees the window.
  controller.world.required[ID]!.first = false;
  announce("configuration");
  await uncovered();
});

it("signs a person in on the screen, asks whose account it is, and goes on with the setup", async () => {
  await startOver((world) => {
    world.required = { [ID]: setFirst };
    Object.assign(world.user, { userId: "bea", name: "Bea Lin", email: "bea@example.com" });
  }, { signedIn: false });
  await using screen = await showWindow();
  await uncovered();
  // An owner's choice reaches a window without a session when it comes to the front.
  controller.world.signInRequired = true;
  window.dispatchEvent(new Event("focus"));
  await expect.element(heading("Sign in to start")).toHaveFocus();

  // It never shows the app between its steps.
  using stops = new DisposableStack();
  const watched = stops.use(watchGaps());
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  stops.defer(() => open.mockRestore());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: /Enter a code/u }).click();
  await page.getByRole("textbox", { name: "Code from the browser" }).fill("ZZZZ-ZZZZ");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.element(page.getByText(/That is not the code on the page/u)).toBeVisible();
  await page.getByRole("textbox", { name: "Code from the browser" }).fill(CODE);
  await userEvent.keyboard("{Enter}");
  await expect.element(heading("Continue as Bea Lin?")).toHaveFocus();
  expect(page.getByRole("alertdialog").elements()).toHaveLength(0);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  await expect.element(page.getByText(/Signed in as Bea Lin/u)).toBeVisible();

  // Signing out leads back to signing in.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect.element(heading("Sign in to start")).toHaveFocus();
  expect(watched.gaps).toEqual([]);

  // Somebody who has finished elsewhere only signs in.
  controller.world.required = {};
  expect(await activation.setSession("a-session")).toBe(true);
  await uncovered();
});

it("leads back to signing in when the owner's choice is newer than the window", async () => {
  await startOver((world) => (world.required = {}));
  await using _screen = await showWindow();
  controller.world.required = { [ID]: setFirst };
  controller.world.signInRequired = true;
  announce("configuration");
  await expect.element(heading("Set up Git Identity")).toBeVisible();
  using watched = watchGaps();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect.element(heading("Sign in to start")).toHaveFocus();
  expect(watched.gaps).toEqual([]);
});

it("lets a person go on while the Controller does not answer, with what they typed, and comes back", async () => {
  await startOver((world) => {
    world.required = { [ID]: setFirst };
    world.signInRequired = true;
  });
  const welcome = await showWindow();
  await page.viewport(1280, 400);
  // Every way out stays in view beside a long form.
  await expect.element(page.getByRole("button", { name: "Sign out" })).toBeInViewport();
  await page.getByRole("textbox", { name: "SSH public key" }).fill(KEY);
  controller.world.down = true;
  await finish().click();
  await expect.element(page.getByText("Kiroshi does not answer")).toBeInViewport();
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  await expect.element(finish()).toBeDisabled();
  await page.getByRole("button", { name: "Go on without it" }).click();
  await uncovered();
  // T3 Code draws its parts anew after its welcome.
  await welcome[Symbol.asyncDispose]();
  await using _screen = await showWindow();
  expect(isOpen()).toBe(false);
  controller.world.down = false;
  await activation.refresh();
  await expect.element(page.getByRole("textbox", { name: "SSH public key" })).toHaveValue(KEY);

  // The same without a session.
  await page.getByRole("button", { name: "Sign out" }).click();
  controller.world.down = true;
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.element(page.getByText("Kiroshi does not answer")).toBeVisible();
  expect(page.getByText(/Everything else in T3 Code works/u).elements()).toHaveLength(0);
  await page.getByRole("button", { name: "Go on without it" }).click();
  await uncovered();
  controller.world.down = false;
  window.dispatchEvent(new Event("focus"));
  await expect.element(heading("Sign in to start")).toBeVisible();
});

it("does not cover a window whose plugins could not be loaded", async () => {
  await startOver((world) => (world.required = { [ID]: setFirst }), { signedIn: false });
  controller.world.signInRequired = true;
  await using screen = await showWindow();
  await activation.readConfiguration();
  await expect.element(heading("Sign in to start")).toBeVisible();
  controller.world.broken = true;
  await activation.setSession("a-session");
  await uncovered();
});

it("offers the bundled frontend in Desktop, and an owner the page where they change it", async () => {
  const restoreBundledFrontend = vi.fn(async () => {});
  Object.assign(window, { desktopBridge: { restoreBundledFrontend } });
  await startOver((world) => {
    world.required = { [ID]: setFirst };
    world.signInRequired = true;
    world.provider = false;
  }, { signedIn: false });
  await using _screen = await showWindow();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.element(page.getByText("Your identity provider cannot be reached. Try again in a few minutes.")).toBeVisible();
  const restore = page.getByRole("button", { name: "Restore Bundled Frontend" });
  await restore.click();
  expect(restoreBundledFrontend).toHaveBeenCalledOnce();
  restoreBundledFrontend.mockRejectedValue(new Error("no"));
  await restore.click();
  await expect.element(page.getByText(/Choose View → Restore Bundled Frontend/u)).toBeVisible();

  await activation.setSession("a-session");
  await expect.element(heading("Set up Git Identity")).toBeVisible();
  expect(page.getByRole("link", { name: "Change who uses it" }).elements()).toHaveLength(0);
  controller.world.user.owner = true;
  await activation.refresh();
  await expect.element(page.getByRole("link", { name: "Change who uses it" })).toHaveAttribute("href", `http://127.0.0.1:3780/controller/plugins/${ID}/people`);
});

it("covers a thread in its own window with the main one, and gives it back", async () => {
  const revealWindow = vi.fn(async () => {});
  Object.assign(window, { desktopBridge: { revealWindow } });
  await startOver((world) => (world.required = {}));
  using stops = new DisposableStack();
  const frame = document.body.appendChild(document.createElement("iframe"));
  stops.defer(() => frame.remove());
  const popout = frame.contentWindow!;
  await using _screen = await showWindow(popout);
  const theirs = popout.document.querySelector("textarea")!;
  const app = vi.fn();
  popout.addEventListener("keydown", app, true);
  popout.addEventListener("keydown", app);
  const press = (target: Element) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  theirs.focus();
  press(theirs);
  expect(app).toHaveBeenCalledTimes(2);
  app.mockClear();

  controller.world.required = { [ID]: setFirst };
  announce("configuration");
  const cover = await vi.waitFor(() => {
    const found = popout.document.querySelector("dialog");
    expect(found?.matches(":modal")).toBe(true);
    return found!;
  });
  expect(cover.querySelector("h1")!.textContent).toBe("Kiroshi's setup is open in the main window");
  expect(popout.document.activeElement).toBe(cover.querySelector("h1"));
  press(popout.document.body);
  expect(app).not.toHaveBeenCalled();
  cover.querySelector("button")!.click();
  expect(revealWindow).toHaveBeenCalledOnce();
  expect(popout.document.querySelector("textarea")).toBe(theirs);

  controller.world.required = {};
  announce("configuration");
  await vi.waitFor(() => expect(popout.document.querySelector("dialog")).toBeNull());
  press(theirs);
  expect(app).toHaveBeenCalledTimes(2);

  // One that opens meanwhile starts covered.
  controller.world.required = { [ID]: setFirst };
  announce("configuration");
  await expect.element(heading("Set up Git Identity")).toBeVisible();
  const late = document.body.appendChild(document.createElement("iframe"));
  stops.defer(() => late.remove());
  await using _late = await render(createPortal(<KiroshiPopoutCover view={late.contentWindow!} />, late.contentDocument!.body));
  expect(late.contentDocument!.querySelector("dialog")!.matches(":modal")).toBe(true);
});
