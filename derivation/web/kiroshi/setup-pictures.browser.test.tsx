// End-to-end inside the derived web app, with synthetic server and Controller replies.
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent } from "vite-plus/test/browser";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

import "../../index.css";
import "../../components/ChatView";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { answerRpc, CODEX_PROVIDER, ENVIRONMENT_ID, threadWithHistory, type FakeDriver } from "../../../test/fakeEnvironment";
import { TEAM } from "../sidebar/team.fixture.ts";
import { openTeamApp } from "../sidebar/app.fixture.ts";
import { turnInProgress } from "../message-check/delivery.ts";
import { activation, CODE, controller, KEY, startOver } from "./setup.fixture.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../sidebar/team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const icon = '<svg xmlns="http://www.w3.org/2000/svg" class="i pic" width="44" height="44" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="11" fill="#ea580c"/><g transform="translate(12 12)" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><line x1="3" x2="9" y1="12" y2="12"/><line x1="15" x2="21" y1="12" y2="12"/></g></svg>';
const button = (name: string | RegExp) => page.getByRole("button", { name, exact: true });
const heading = (name: string) => page.getByRole("heading", { name, level: 1 });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function take(name: string) {
  await commands.resetPointer();
  await wait(400);
  await page.screenshot({ path: `./pictures/${name}.png` });
}

async function compare(step: string) {
  const root = document.documentElement;
  for (const [width, height] of [[1280, 800], [1440, 900], [390, 844]] as const) {
    await page.viewport(width, height);
    for (const theme of ["dark", "light"]) {
      root.classList.toggle("dark", theme === "dark");
      await take(`${step}-${theme}-${width}`);
      const dialog = document.querySelector("dialog[open]")!;
      const controls = [...dialog.querySelectorAll("h1,button,input,textarea,img,svg")].map((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return [el.tagName, x, y, width, height, getComputedStyle(el).fontSize];
      });
      console.log("MEASURE", step, theme, width, JSON.stringify(controls));
      expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    }
  }
  root.classList.add("dark");
  await page.viewport(1280, 800);
}

async function access() {
  const { frameTree } = await cdp().send("Page.getFrameTree");
  const { nodes } = await cdp().send("Accessibility.getFullAXTree", { frameId: frameTree.childFrames?.[0]?.frame.id ?? frameTree.frame.id });
  const names = nodes.filter((node) => !node.ignored && node.name?.value).map((node) => node.name?.value);
  console.log("ACCESS", JSON.stringify(names));
  expect(names).toContain("Use the standard T3 Code");
  expect(names.join(" ")).not.toMatch(/Shipping step before payment|Search threads|address form|Shipping rates|Terminal 1/u);
  expect(nodes.filter(({ ignored, role }) => !ignored && ["main", "navigation"].includes(role?.value))).toEqual([]);
  const dialog = document.querySelector("dialog[open]")!;
  for (let i = 0; i < 10; i++) {
    await userEvent.tab();
    expect(dialog.contains(document.activeElement) || document.activeElement === document.body).toBe(true);
  }
}

it.runIf(import.meta.env.VITE_KIROSHI_PICTURES)("records first sign-in, setup and expiry while working", { timeout: 45_000 }, async () => {
  const history = threadWithHistory("shipping", 1);
  const now = DateTime.makeUnsafe(Date.now() - 25_000);
  const run = { ...history.runs[0]!, status: "running" as const, requestedAt: now, startedAt: now, completedAt: null };
  const items = history.items.map((item) => {
    if (item.type === "user_message") return { ...item, text: "Check the shipping rates before we show the payment step." };
    if (item.type === "assistant_message") return { ...item, text: "I’ll run the checkout tests for both delivery options.", streaming: true, status: "running" as const, startedAt: now, completedAt: null };
    return item;
  });
  const thread = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("shipping"));
  const draft = "Keep the address form open while I check the shipping rates.";
  const events = Effect.runSync(Queue.unbounded<unknown>());
  const snapshot = { threadId: "shipping", terminalId: "default", cwd: "/storefront", worktreePath: null, status: "running", pid: 123, history: "$ pnpm test shipping\r\nChecking shipping rates...\r\n", label: "Terminal 1", exitCode: null, exitSignal: null, updatedAt: new Date().toISOString(), sessionGeneration: "one", sequence: 1 };
  let attached = 0;
  using _terminal = answerRpc("terminal.attach", () => {
    attached++;
    return Stream.make({ type: "snapshot", snapshot }).pipe(Stream.concat(Stream.fromQueue(events)));
  });
  using _resize = answerRpc("terminal.resize", () => Effect.void);
  using _open = answerRpc("terminal.open", () => Effect.succeed(snapshot));
  using _browser = vi.spyOn(window, "open").mockReturnValue(null);
  await startOver((world) => {
    world.signInRequired = false;
    Object.assign(world.user, { name: "Ben Ortiz", email: "ben@example.com" });
    const git = world.plugins[0]!;
    Object.assign(git, { icon });
    git.configuration.description = "Commits and pushes in a thread carry a person's name and key.";
    git.configuration.settings = {
      name: { title: "Name", type: "string", own: true, suggest: "account.name" },
      defaultEmail: { title: "Email", type: "string", own: true, format: "email", suggest: "account.email" },
      emailOverrides: { title: "Email for specific owners or hosts", type: "object", own: true, entries: { key: { title: "Owner or host" }, value: { title: "Email", format: "email" } } },
      sshPublicKey: { title: "SSH public key", type: "string", own: true, format: "multiline", pattern: "ssh-ed25519 \\S+( .*)?" },
      autoApplyMode: { title: "Give threads an identity", type: "string", enum: ["On opening", "By hand"] },
    };
  }, { signedIn: false });
  await using _app = await openTeamApp({
    threads: TEAM.map((entry) => entry.id === "shipping" ? { ...entry, shell: { status: "running" as const } } : entry),
    histories: { shipping: { runs: [run], items } },
    server: { providers: [CODEX_PROVIDER] },
    width: 1280, height: 800,
  });
  await vi.waitFor(() => expect(document.querySelector('[data-testid="composer-editor"]')).not.toBeNull(), { timeout: 10_000 });
  const previous = window.desktopBridge;
  const subscribe = () => () => {};
  Object.assign(window, { desktopBridge: {
    ...previous,
    getWindowZoomFactor: () => 1,
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => true,
    onMenuAction: subscribe,
    onTrackpadScrollBegin: subscribe,
    onTrackpadScrollEnd: subscribe,
    onNotificationBadgeClear: subscribe,
    onQuitShortcut: subscribe,
    restoreBundledFrontend: async () => {},
  } });
  try {
    controller.world.signInRequired = true;
    await activation.readConfiguration();
    await expect.element(heading("Kiroshi")).toBeVisible();
    await expect.element(button("Use the standard T3 Code")).toBeVisible();
    await compare("signin");
    await access();
    const signIn = async (prefix = "") => {
      await button("Sign in").click();
      await take(prefix + "pending");
      await button(/Enter the code from the browser/u).click();
      await page.getByRole("textbox", { name: "Code from the browser" }).fill(CODE);
      await take(prefix + "code");
      await userEvent.keyboard("{Enter}");
    };
    await signIn();
    await expect.element(heading("Set up Git Identity")).toBeVisible();
    expect(page.getByText("Fill this in.").elements()).toHaveLength(0);
    await take("setup");
    const key = page.getByRole("textbox", { name: "SSH public key" });
    await key.fill("-----BEGIN OPENSSH PRIVATE KEY-----");
    const message = "This is your private key. Keep it, and paste the line from the file whose name ends in .pub.";
    controller.world.checkSetup = ({ sshPublicKey }) => sshPublicKey === "-----BEGIN OPENSSH PRIVATE KEY-----" ? { ready: false, problem: { sshPublicKey: message } } : null;
    await button("Continue").click();
    await expect.element(key).toHaveAccessibleDescription(message);
    await compare("setup");
    await access();
    await key.fill(KEY.replace("ana@", "ben@"));
    await userEvent.tab();
    await take("corrected");
    await button("Continue").click();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor, { timeout: 4000 }).toBeVisible();
    await take("thread");
    useTerminalUiStateStore.getState().setTerminalOpen(thread, true);
    await wait(1300);
    await userEvent.click(editor);
    await cdp().send("Input.insertText", { text: draft });
    await take("working");
    const canvas = document.querySelector("[data-thread-terminal-drawer] canvas");
    const connections = attached;
    expect(connections).toBeGreaterThan(0);
    expect(canvas).not.toBeNull();
    const current = () => turnInProgress({ environmentId: ENVIRONMENT_ID, threadId: "shipping" });
    expect(current()).toBe(run.id);
    controller.world.instead.activation = () => new Response(JSON.stringify({ error: { code: "unauthenticated" } }), { status: 401 });
    await activation.refresh();
    delete controller.world.instead.activation;
    await expect.element(heading("Kiroshi")).toHaveFocus();
    await take("expired");
    await access();
    Effect.runSync(Queue.offer(events, { type: "output", threadId: "shipping", terminalId: "default", data: "Shipping rates passed.\r\n$ ", sequence: 2 }));
    expect(current()).toBe(run.id);
    await userEvent.keyboard("{Escape}{Control>}k{/Control}");
    await signIn("again-");
    await vi.waitFor(() => expect(document.querySelector("dialog[open]")).toBeNull());
    await take("returned");
    expect(document.querySelector("[data-thread-terminal-drawer] canvas")).toBe(canvas);
    expect(attached).toBe(connections);
    expect(current()).toBe(run.id);
    expect(useComposerDraftStore.getState().getComposerDraft(thread)?.prompt).toBe(draft);
    expect(editor.element().textContent).toContain(draft);
  } finally {
    Object.assign(window, { desktopBridge: previous });
    await activation.signOut();
    localStorage.clear();
  }
});
