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
import { AlertDialog, AlertDialogClose, AlertDialogPopup, AlertDialogTitle } from "../../components/ui/alert-dialog";
import { render } from "../../../test/render";
import { dispatchMenuAction, registerCommands, registerMenuAction } from "../../shortcuts/dispatcher";
import { activation, announce, CODE, controller, ended, ID, KEY, plugin, startOver } from "./setup.fixture.ts";
import { pluginSettings } from "./settings-parts.tsx";
import { KiroshiPopoutCover, KiroshiSetup } from "./setup-first.tsx";

const memory = `kiroshi:controller:v1:http://127.0.0.1:3780`;
const asksForKey = { settings: ["sshPublicKey"] };
const screenOf = () => page.getByRole("dialog");
const heading = (name: string) => page.getByRole("heading", { name, level: 1 });
const finish = () => page.getByRole("button", { name: "Continue" });
const isOpen = () => document.querySelector("dialog[data-kiroshi-first][open]") !== null;
/** Waits until the app is there again. */
const uncovered = () => vi.waitFor(() => expect(isOpen()).toBe(false));

/** Notes what the window shows whenever nothing covers it. */
function watchGaps() {
  const gaps: string[] = [];
  const watcher = new MutationObserver(() => isOpen() || gaps.push(document.body.innerText));
  watcher.observe(document.body, { childList: true, subtree: true });
  return { gaps, [Symbol.dispose]: () => watcher.disconnect() };
}

const outage = () => page.getByText(/^(Kiroshi does not answer|The plugins could not be loaded)$/u);
/** Shortens the time that the Controller has for an answer. */
function hurry() {
  const { timeout } = AbortSignal;
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout.call(AbortSignal, 200));
  return { spy, [Symbol.dispose]: () => spy.mockRestore() };
}

/** A window on a thread, with a message that is not sent. */
function showWindow(popout?: Window) {
  const root = createRootRoute({
    component: () => (
      <div className="bg-background text-foreground">
        <textarea aria-label="Message" />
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
  controller.world.required = { [ID]: asksForKey, "branch-names-2": { settings: ["style"] } };
  controller.world.signInRequired = true;
  announce("configuration");
  await expect.element(heading("Set up Branch Style")).toHaveFocus();
  await expect.element(screenOf()).toHaveAccessibleDescription("What Branch Style does.");
  document.querySelector("textarea")!.focus();
  await expect.element(heading("Set up Branch Style")).toHaveFocus();

  // What the app adds later stays beneath it as well.
  const later = document.body.appendChild(Object.assign(document.createElement("button"), { textContent: "Later" }));
  stops.defer(() => later.remove());
  later.style.cssText = "position:fixed;inset:0;z-index:2147483647";
  later.focus();
  await expect.element(heading("Set up Branch Style")).toHaveFocus();
  expect(screenOf().element().contains(document.elementFromPoint(640, 450))).toBe(true);

  // Keys are for the screen, wherever the focus is. What listens before the screen hears only those that a
  // control can take, so an overlay of the app that Escape closes stays open.
  const early = vi.fn();
  const listen = ({ key }: KeyboardEvent) => void early(key);
  document.addEventListener("keydown", listen, true);
  await userEvent.keyboard("a{Escape}{Control>}k{/Control}");
  expect(early.mock.calls).toEqual([["a"]]);
  document.removeEventListener("keydown", listen, true);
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
  await page.getByRole("button", { name: "Continue", exact: true }).click();

  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  await expect.element(screenOf()).toHaveAccessibleDescription("What Git Identity does.");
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

  controller.world.required[ID] = { settings: ["sshPublicKey", "signCommits"] };
  announce("configuration");
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  // An owner who takes it back frees the window.
  controller.world.required = {};
  announce("configuration");
  await uncovered();
});

async function lastSignedInAsAna() {
  await startOver((world) => (world.required = {}));
  await activation.signOut();
}

it("asks before switching from Ana to Bea and goes on with the setup", async () => {
  await lastSignedInAsAna();
  await startOver((world) => {
    world.required = { [ID]: { settings: ["defaultEmail", "sshPublicKey"] } };
    Object.assign(world.user, { userId: "bea", name: "Bea Lin", email: "bea@example.com" });
  }, { signedIn: false });
  await using screen = await showWindow();
  await uncovered();
  // An owner's choice reaches a window without a session when it comes to the front.
  controller.world.signInRequired = true;
  window.dispatchEvent(new Event("focus"));
  await expect.element(heading("Kiroshi")).toHaveFocus();

  // It never shows the app between its steps.
  using stops = new DisposableStack();
  const watched = stops.use(watchGaps());
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  stops.defer(() => open.mockRestore());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: /Enter the code from the browser/u }).click();
  await page.getByRole("textbox", { name: "Code from the browser" }).fill("ZZZZ-ZZZZ");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.element(page.getByText(/That is not the code on the page/u)).toBeVisible();
  await page.getByRole("textbox", { name: "Code from the browser" }).fill(CODE);
  await userEvent.keyboard("{Enter}");
  await expect.element(heading("Continue as Bea Lin?")).toHaveFocus();
  expect(page.getByRole("alertdialog").elements()).toHaveLength(0);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  await expect.element(page.getByText(/Not Bea Lin/u)).toBeVisible();
  const email = screen.getByRole("textbox", { name: "Default email" });
  const emailRow = () => email.element().closest("[data-kiroshi-setting]")!;
  expect(emailRow().textContent).toContain("From your sign-in.");
  await email.fill("bea@work.example");
  expect(emailRow().textContent).not.toContain("From your sign-in.");
  await userEvent.tab();
  expect(emailRow().textContent).not.toContain("From your sign-in.");
  await email.fill("bea@example.com");
  expect(emailRow().textContent).toContain("From your sign-in.");
  await userEvent.tab();
  expect(emailRow().textContent).toContain("From your sign-in.");

  // Signing out leads back to signing in.
  await page.getByRole("button", { name: /^Not /u }).click();
  await expect.element(heading("Kiroshi")).toHaveFocus();
  expect(watched.gaps).toEqual([]);

  // Somebody who has finished elsewhere only signs in.
  controller.world.required = {};
  expect(await activation.setSession("a-session")).toBe(true);
  await uncovered();
});

it("stays between two states until an answer says that it may go", async () => {
  await startOver((world) => (world.required = {}));
  await using screen = await showWindow();
  await screen.getByRole("textbox", { name: "Message" }).fill("Make the front page faster");
  controller.world.required = { [ID]: asksForKey };
  announce("configuration");
  await expect.element(heading("Set up Git Identity")).toBeVisible();
  const focused = vi.fn();
  document.querySelector("textarea")!.addEventListener("focus", focused);

  // The window has read the signed configuration before the owner chose this.
  using watched = watchGaps();
  let release = controller.hold("kiroshi-config.json");
  controller.world.signInRequired = true;
  await page.getByRole("button", { name: /^Not /u }).click();
  await expect.element(heading("Kiroshi")).toHaveFocus();
  release();
  await vi.waitFor(() => expect(activation.getState().outdated).toBe(false));
  expect(isOpen()).toBe(true);

  // The plugins of the next session are not known at first, and then they cannot be loaded.
  release = controller.hold("plugins");
  controller.world.broken = true;
  expect(await activation.setSession("a-session")).toBe(true);
  await vi.waitFor(() => expect(isOpen()).toBe(true));
  await expect.element(heading("Loading your plugins")).toHaveFocus();
  release();
  await expect.element(page.getByText("The plugins could not be loaded")).toBeVisible();
  await expect.element(heading("Your plugins are not loaded")).toHaveFocus();
  // It asks again by itself.
  controller.world.broken = false;
  window.dispatchEvent(new Event("focus"));
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  expect(watched.gaps).toEqual([]);
  expect(focused).not.toHaveBeenCalled();

  // The same when nothing is required any more.
  release = controller.hold("kiroshi-config.json");
  Object.assign(controller.world, { required: {}, signInRequired: false });
  await page.getByRole("button", { name: /^Not /u }).click();
  await expect.element(heading("Kiroshi")).toHaveFocus();
  release();
  await uncovered();
  await expect.element(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
});

/** Everything that happens to a request when the Controller is away. The last five are what a gateway before it says. */
const SILENCES: Record<string, (signal?: AbortSignal | null) => Response | Promise<Response>> = {
  "no network": () => Promise.reject(new TypeError("Failed to fetch")),
  "a request that hangs": ended,
  "a 502 with a page": () => new Response("<h1>Bad Gateway</h1>", { status: 502, headers: { "Content-Type": "text/html" } }),
  "a 503 without a body": () => new Response(null, { status: 503 }),
  "a 504 in JSON": () => new Response('{"message":"Endpoint request timed out"}', { status: 504, headers: { "Content-Type": "application/json" } }),
  "an answer that is cut off": () => new Response('{"revision":1,"plugins":[', { headers: { "Content-Type": "application/json" } }),
  "a page of somebody else": () => new Response("<!doctype html><title>Back soon</title>", { headers: { "Content-Type": "text/html" } }),
};

it.each(Object.entries(SILENCES))("keeps the thread covered, a way out and what was typed on every step: %s", async (kind, silence) => {
  await lastSignedInAsAna();
  const userId = `eva-${Object.keys(SILENCES).indexOf(kind)}`;
  await startOver((world) => {
    Object.assign(world, { required: { [ID]: asksForKey }, signInRequired: true });
    Object.assign(world.user, { userId, name: "Eva Sand", email: "eva@example.com" });
  }, { signedIn: false });
  await using _screen = await showWindow();
  using watched = watchGaps();
  using _hurried = hurry();
  using stops = new DisposableStack();
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  stops.defer(() => open.mockRestore());
  /** From now on, the named requests get this instead of an answer, and all others an answer. */
  const silent = (...names: string[]) => (controller.world.instead = Object.fromEntries(names.map((name) => [name, silence])));
  const signIn = page.getByRole("button", { name: "Sign in", exact: true });
  const back = async () => {
    // The automatic reconnect can remove the button as soon as the Controller starts answering.
    const retry = page.getByRole("button", { name: "Try again" });
    await expect.element(retry).toBeEnabled();
    silent();
    (retry.element() as HTMLButtonElement).click();
    await expect.element(outage()).not.toBeInTheDocument();
  };

  silent("kiroshi-config.json");
  window.dispatchEvent(new Event("focus"));
  await expect.element(outage()).toBeVisible();
  // A press that nobody answers either does not take the way out away.
  silent("kiroshi-config.json", "sign-in");
  await signIn.click();
  await expect.element(signIn).not.toHaveAttribute("aria-disabled");
  await expect.element(outage()).toBeVisible();
  silent("sign-in");
  await signIn.click();
  await expect.element(signIn).not.toHaveAttribute("aria-disabled");
  await expect.element(outage()).toBeVisible();
  await back();

  await signIn.click();
  await page.getByRole("button", { name: /Enter the code from the browser/u }).click();
  const code = page.getByRole("textbox", { name: "Code from the browser" });
  await code.fill(CODE);
  silent("kiroshi-config.json", "attempt");
  window.dispatchEvent(new Event("focus"));
  await expect.element(outage()).toBeVisible();
  silent("attempt");
  await code.click();
  await userEvent.keyboard("{Enter}");
  await expect.element(signIn).not.toHaveAttribute("aria-disabled");
  await expect.element(outage()).toBeVisible();
  await expect.element(code).toHaveValue(CODE);
  await back();
  await code.click();
  await userEvent.keyboard("{Enter}");
  await expect.element(heading("Continue as Eva Sand?")).toBeVisible();

  // What the person has to do is not known yet.
  silent("activation", "configuration", "plugins");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect.element(outage()).toBeVisible();
  silent("configuration");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.element(page.getByText("The plugins could not be loaded")).toBeVisible();
  await expect.element(outage()).toBeVisible();
  await back();

  // The form is open. Its list, then a save fail, one after another.
  const key = page.getByRole("textbox", { name: "SSH public key" });
  await key.fill(KEY);
  silent("plugins");
  announce("configuration");
  await expect.element(outage()).toBeVisible();
  await expect.element(key).toHaveValue(KEY);
  expect(watched.gaps).toEqual([]);
  await back();
  // Alone, the form says so.
  silent("personal");
  finish().element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("The Kiroshi service could not be reached.")).toBeVisible();
  expect(isOpen()).toBe(true);
  await activation.refresh();
  await expect.element(finish()).toBeEnabled();
  silent("personal", "activation");
  finish().element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(outage()).toBeVisible();
  await expect.element(key).toHaveValue(KEY);
  await back();
  await expect.element(finish()).toBeEnabled();
  await finish().click();
  await uncovered();
  expect(controller.settingsOf(ID)).toMatchObject({ sshPublicKey: KEY });
});

it("lets no answer from before a change undo it", async () => {
  await startOver((world) => (world.required = {}), { signedIn: false });
  await using screen = await showWindow();
  await screen.getByRole("textbox", { name: "Message" }).click();
  /** Asks and keeps the answer back, and only this one. */
  const early = (name: string, ask: () => void) => {
    const release = controller.hold(name);
    ask();
    delete controller.world.held[name];
    return async () => {
      release();
      await new Promise((done) => setTimeout(done, 100));
    };
  };
  const look = () => window.dispatchEvent(new Event("focus"));

  // The window asks what comes first, and the owner chooses it before the answer is there.
  let old = early("kiroshi-config.json", look);
  Object.assign(controller.world, { signInRequired: true, required: { [ID]: asksForKey } });
  look();
  await expect.element(heading("Kiroshi")).toBeVisible();
  using watched = watchGaps();
  await old();
  expect(isOpen()).toBe(true);

  // The same, and the person signs in and out again before it is there.
  controller.world.signInRequired = false;
  old = early("kiroshi-config.json", look);
  controller.world.signInRequired = true;
  expect(await activation.setSession("a-session")).toBe(true);
  await expect.element(heading("Set up Git Identity")).toBeVisible();
  const release = controller.hold("kiroshi-config.json");
  await page.getByRole("button", { name: /^Not /u }).click();
  await expect.element(heading("Kiroshi")).toBeVisible();
  await old();
  expect([isOpen(), activation.getState().outdated]).toEqual([true, true]);
  release();
  await vi.waitFor(() => expect(activation.getState().outdated).toBe(false));
  expect(isOpen()).toBe(true);

  // What is left to do: an older list, and what was asked for in a session that has ended.
  expect(await activation.setSession("a-session")).toBe(true);
  await expect.element(heading("Set up Git Identity")).toBeVisible();
  controller.world.required = {};
  old = early("plugins", () => announce("configuration"));
  controller.world.required = { [ID]: asksForKey };
  announce("configuration");
  await vi.waitFor(() => expect(pluginSettings().getState().loading).toBe(false));
  await old();
  expect(isOpen()).toBe(true);
  controller.world.required = {};
  old = early("plugins", () => announce("configuration"));
  const oldActivation = early("activation", () => void activation.refresh());
  controller.world.required = { [ID]: asksForKey };
  await page.getByRole("button", { name: /^Not /u }).click();
  await old();
  await oldActivation();
  await expect.element(heading("Kiroshi")).toBeVisible();
  expect(activation.getState().user).toBeNull();
  expect(watched.gaps).toEqual([]);
});

it("covers the first render during discovery and leaves a failed startup to Desktop", async () => {
  const state = activation.getState();
  const read = vi.spyOn(activation, "getState").mockReturnValue({ ...state, status: "idle", config: null, user: null });
  vi.stubGlobal("__KIROSHI__", {});
  const error = document.createElement("div");
  error.id = "boot-error";
  try {
    {
      await using _screen = await showWindow();
      expect(isOpen()).toBe(true);
      await expect.element(heading("Kiroshi")).toHaveFocus();
    }
    document.body.append(error);
    await using _screen = await showWindow();
    expect(isOpen()).toBe(false);
  } finally {
    error.remove();
    vi.unstubAllGlobals();
    read.mockRestore();
  }
});

it("keeps reading the signed configuration in a window that got none, and in no other", async () => {
  await startOver(() => {}, { signedIn: false });
  const read = vi.spyOn(activation, "readConfiguration").mockResolvedValue();
  const state = activation.getState();
  using stops = new DisposableStack();
  stops.defer(() => read.mockRestore());
  for (const unanswered of [true, false]) {
    const now = { ...state, status: "unavailable", config: null, unanswered } as const;
    const got = vi.spyOn(activation, "getState").mockReturnValue(now);
    await using _screen = await showWindow();
    expect(isOpen()).toBe(unanswered);
    read.mockClear();
    window.dispatchEvent(new Event("focus"));
    expect(read).toHaveBeenCalledTimes(unanswered ? 1 : 0);
    got.mockRestore();
  }
});

it("ends what a person decided with their session", async () => {
  await startOver((world) => (world.required = { [ID]: asksForKey }));
  await using _screen = await showWindow();
  await page.getByRole("textbox", { name: "SSH public key" }).fill(KEY);
  // The form saves, and then waits for what the Controller says is missing.
  const saved = Promise.withResolvers<() => void>();
  controller.world.after = { "PUT personal": () => saved.resolve(controller.hold("plugins")) };
  await finish().click();
  const release = await saved.promise;
  controller.world.after = {};
  await page.getByRole("button", { name: /^Not /u }).click();
  await vi.waitFor(() => expect(activation.getState().user).toBeNull());
  Object.assign(controller.world.user, { userId: "dina", name: "Dina Roth", email: "dina@example.com" });
  controller.world.layers = [];
  expect(await activation.setSession("another-session")).toBe(true);
  release();
  // The account that just signed in has its own settings.
  await expect.element(page.getByText(/Not Dina Roth/u)).toBeVisible();
  await expect.element(finish()).toBeVisible();
  await new Promise((done) => setTimeout(done, 300));
  expect(controller.world.requests).toEqual(["PUT personal"]);
  expect(controller.world.plugins[0]!.userGrants).toEqual([]);
});

it("leaves a dialog of the app that is open as it is, and is heard above it", async () => {
  await startOver((world) => (world.required = {}));
  const closed = vi.fn();
  const confirm = (name: string) => (
    <AlertDialog key={name} defaultOpen onOpenChange={closed}>
      <AlertDialogPopup>
        <AlertDialogTitle>{name}</AlertDialogTitle>
        <AlertDialogClose>Keep it</AlertDialogClose>
      </AlertDialogPopup>
    </AlertDialog>
  );
  await using _app = await render(confirm("Delete the thread?"));
  const keep = page.getByRole("alertdialog", { name: "Delete the thread?" }).getByRole("button", { name: "Keep it" });
  await expect.element(keep).toHaveFocus();
  await using _screen = await showWindow();
  const hidden = () => document.querySelector("dialog[data-kiroshi-first]")!.closest("[aria-hidden=true], [inert]");

  controller.world.plugins.push(plugin("branch-style", "Branch Style", { style: { type: "string", title: "Style", own: true, enum: ["Short", "Long"] } }) as never);
  controller.world.required = { "branch-style": { settings: ["style"] } };
  announce("configuration");
  await expect.element(heading("Set up Branch Style")).toHaveFocus();
  expect(hidden()).toBeNull();
  // One that opens meanwhile waits beneath, and does not hide it either.
  await using _later = await render(confirm("Connect the server?"));
  await vi.waitFor(() => expect(document.querySelectorAll("[role=alertdialog]")).toHaveLength(2));
  expect(hidden()).toBeNull();

  // Escape and presses are the screen's alone, also while one of its pickers is open.
  await userEvent.keyboard("{Escape}");
  const style = page.getByRole("combobox", { name: "Style" });
  await style.click();
  await expect.element(style).toHaveAttribute("aria-expanded", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(style).toHaveAttribute("aria-expanded", "false");
  await style.click();
  await page.getByRole("option", { name: "Long" }).click();
  await heading("Set up Branch Style").click();
  expect(closed).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await uncovered();
  expect(closed).not.toHaveBeenCalled();
  expect(document.activeElement!.closest("[role=alertdialog]")).not.toBeNull();
});

it("keeps the window covered if the first plugin list fails", async () => {
  await startOver((world) => (world.required = { [ID]: asksForKey }), { signedIn: false });
  await using _screen = await showWindow();
  controller.world.broken = true;
  await activation.setSession("a-session");
  await expect.element(outage()).toBeVisible();
  expect(isOpen()).toBe(true);
  // It asks again, so what comes first is not missed.
  controller.world.broken = false;
  window.dispatchEvent(new Event("focus"));
  await expect.element(heading("Set up Git Identity")).toBeVisible();
});

it("frees a person when the owner takes it back and the window cannot read that at first", async () => {
  await startOver((world) => (world.required = { [ID]: { settings: ["emailOverrides"] } }));
  await using _screen = await showWindow();
  await page.getByRole("button", { name: "Add an entry to Email for specific owners or hosts" }).click();
  const owner = page.getByRole("textbox", { name: "Owner or host" });
  await owner.fill("northwind");
  controller.world.required = {};
  controller.world.broken = true;
  announce("configuration");
  await expect.element(page.getByText("The plugins could not be loaded")).toBeVisible();
  await expect.element(outage()).toBeVisible();
  await expect.element(owner).toHaveValue("northwind");
  controller.world.broken = false;
  window.dispatchEvent(new Event("focus"));
  await uncovered();
});

it("offers the bundled frontend on both steps, including when the identity provider is away", async () => {
  const restoreBundledFrontend = vi.fn(async () => {});
  Object.assign(window, { desktopBridge: { restoreBundledFrontend } });
  await startOver((world) => {
    world.required = { [ID]: asksForKey };
    world.signInRequired = true;
    world.provider = false;
  }, { signedIn: false });
  await using _screen = await showWindow();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect.element(page.getByText("Your identity provider cannot be reached. Try again in a few minutes.")).toBeVisible();
  const restore = page.getByRole("button", { name: "Use the standard T3 Code" });
  // Desktop loads the same address again, and the standard T3 Code has no page for plugins.
  const addresses: string[] = [];
  restoreBundledFrontend.mockImplementation(async () => void addresses.push(location.hash));
  const before = location.href;
  for (const hash of ["#/settings/plugins", "#/settings/plugins/git-identity", "#/kiroshi/broam/budget?day=2", "#/settings/plugins#where", "#/settings/general", "#/env/thread"]) {
    history.replaceState(history.state, "", hash);
    await restore.click();
  }
  history.replaceState(history.state, "", before);
  expect(addresses).toEqual(["#/", "#/", "#/", "#/", "#/settings/general", "#/env/thread"]);
  restoreBundledFrontend.mockRejectedValue(new Error("no"));
  await restore.click();
  await expect.element(page.getByText(/Choose View → Restore Bundled Frontend/u)).toBeVisible();

  await activation.setSession("a-session");
  await expect.element(heading("Set up Git Identity")).toBeVisible();
  expect(page.getByRole("link", { name: "Change who uses it" }).elements()).toHaveLength(0);
  await expect.element(restore).toBeVisible();
  expect(page.getByRole("button", { name: "Go on without it" }).elements()).toHaveLength(0);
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

  controller.world.required = { [ID]: asksForKey };
  announce("configuration");
  const cover = await vi.waitFor(() => {
    const found = popout.document.querySelector("dialog");
    expect(found?.matches(":modal")).toBe(true);
    return found!;
  });
  expect(cover.querySelector("h1")!.textContent).toBe("Finish setting up Kiroshi in the main window");
  expect(cover.textContent).toContain("This thread keeps running and is here when you have finished.");
  expect(popout.document.activeElement).toBe(cover.querySelector("h1"));
  press(popout.document.body);
  // The stock shortcuts of a thread's own window, with the focus on the button of its cover.
  stops.defer(registerCommands({}, { view: popout, capture: true, onKeyDown: app }));
  stops.defer(registerCommands({}, { view: popout, onKeyDown: app }));
  cover.querySelector("button")!.focus();
  await userEvent.keyboard("{F6}{Control>}k{/Control}{Escape}x");
  expect(popout.document.activeElement).toBe(cover.querySelector("button"));
  expect(app).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  expect(revealWindow).toHaveBeenCalledOnce();
  expect(popout.document.querySelector("textarea")).toBe(theirs);

  controller.world.required = {};
  announce("configuration");
  await vi.waitFor(() => expect(popout.document.querySelector("dialog")).toBeNull());
  press(theirs);
  expect(app).toHaveBeenCalledTimes(4);

  // One that opens meanwhile starts covered.
  controller.world.required = { [ID]: asksForKey };
  announce("configuration");
  await expect.element(heading("Set up Git Identity")).toBeVisible();
  const late = document.body.appendChild(document.createElement("iframe"));
  stops.defer(() => late.remove());
  await using _late = await render(createPortal(<KiroshiPopoutCover view={late.contentWindow!} />, late.contentDocument!.body));
  const lateCover = late.contentDocument!.querySelector("dialog")!;
  expect(lateCover.matches(":modal")).toBe(true);
  controller.world.signInRequired = true;
  await activation.readConfiguration();
  await activation.signOut();
  await expect.element(heading("Kiroshi")).toBeVisible();
  for (const doc of [popout.document, late.contentDocument!]) {
    const title = doc.querySelector("dialog:modal h1")!;
    expect(title.textContent).toBe("Sign in to Kiroshi in the main window");
    // A frame can lose focus to the other window. The thread underneath must never receive it.
    doc.querySelector("textarea")?.focus();
    expect(doc.activeElement === doc.body || title.closest("dialog")!.contains(doc.activeElement)).toBe(true);
  }
  expect(lateCover.matches(":modal")).toBe(true);
});
