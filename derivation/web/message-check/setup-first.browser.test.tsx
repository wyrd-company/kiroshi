// A check of a message beside the screen that a service owner puts before everything else, in the whole
// app: what the screen covers, what stays beneath it, and what a plugin is asked before and after its setup.
// It runs with upstream's browser suite.
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as Context from "effect/Context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import "../../components/ChatView";
import { useComposerDraftStore } from "../../composerDraftStore";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { CLAUDE_PROVIDER, CODEX_PROVIDER, dispatchedCommands, ENVIRONMENT_ID, type FakeDriver } from "../../../test/fakeEnvironment";
import type { MessageVerdict } from "../frontend-extensions/index.ts";
import { activation, announce, controller, KEY, plugin, serveFrontends, startOver } from "../host/setup.fixture.ts";
import { openTeamApp } from "../sidebar/app.fixture.ts";
import { createExample } from "./example.fixture.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../sidebar/team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const ALLOWANCE = "example.allowance";
const WORDS = "See which thread and model a message goes to and hold it back before sending, without seeing its text";

const draft = () => useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("shipping")))?.prompt;
const editor = () => page.getByTestId("composer-editor");
const sendAndWait = () => page.getByRole("button", { name: "Send and wait" });
const heading = (name: string) => page.getByRole("heading", { name, level: 1 });
const finish = () => page.getByRole("button", { name: "Allow and finish" });
const screen = () => document.querySelector<HTMLDialogElement>("dialog[data-kiroshi-first][open]");
const texts = () => dispatchedCommands().flatMap((command) => (command.type === "message.dispatch" ? [command.text] : []));
const settle = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));
/** What a press at the middle of an element would reach. */
const isCovered = (element: Element) => {
  const { x, y, width, height } = element.getBoundingClientRect();
  return screen()!.contains(document.elementFromPoint(x + width / 2, y + height / 2));
};

async function write(text: string) {
  await userEvent.click(editor());
  await cdp().send("Input.insertText", { text });
}

/**
 * Opens the app for a person who is signed in to Kiroshi, with the example plugin, whose allowance for Codex
 * is used. `allowed` says whether the person has allowed it to check their messages.
 */
async function open({ allowed }: { allowed: boolean }) {
  const example = createExample();
  example.change(({ agents }) => void (agents.codex!.left = 0));
  const app = await openTeamApp({ server: { acceptCommands: true, providers: [CODEX_PROVIDER, CLAUDE_PROVIDER] } });
  await startOver((world) => {
    world.required = {};
    const entry = plugin(ALLOWANCE, "Allowance", {}, ["message.check"]);
    world.plugins.push({ ...entry, userGrants: allowed ? ["message.check"] : [] });
    serveFrontends(world, { [ALLOWANCE]: example.definition });
  });
  return { example, [Symbol.asyncDispose]: () => app[Symbol.asyncDispose]() };
}

/** A service owner puts the setup of a plugin before everything else. */
function putFirst(pluginId: string, settings: string[] = []) {
  controller.world.required = { [pluginId]: { settings, first: true } };
  announce("configuration");
}

beforeEach(() => useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true));
afterEach(async () => {
  await activation.signOut();
  localStorage.removeItem("kiroshi:controller:v1:http://127.0.0.1:3780");
});

it("asks a plugin about a message only once its setup before everything else has allowed it", async () => {
  await using app = await open({ allowed: false });
  await expect.element(editor()).toBeVisible();
  await write("Fix the settings page");

  putFirst(ALLOWANCE);
  await expect.element(heading("Set up Allowance")).toHaveFocus();
  await expect.element(page.getByText(WORDS)).toBeVisible();
  expect(isCovered(editor().element())).toBe(true);
  // Enter would send the message beneath.
  (document.activeElement as HTMLElement).blur();
  await userEvent.keyboard("{Enter}");
  await settle();
  expect([texts(), draft(), app.example.checked]).toEqual([[], "Fix the settings page", []]);

  await finish().click();
  await vi.waitFor(() => expect(screen()).toBeNull());
  await userEvent.click(editor());
  await userEvent.keyboard("{Enter}");
  await expect.element(sendAndWait()).toBeVisible();
  expect([texts(), draft(), app.example.checked.length]).toEqual([[], "Fix the settings page", 1]);
  await sendAndWait().click();
  await vi.waitFor(() => expect(texts()).toEqual(["Fix the settings page"]));
  await settle();
  expect([texts().length, app.example.checked.length]).toEqual([1, 1]);
});

it("covers what a check is offering, keeps the message, and gives both back as they were", async () => {
  await using app = await open({ allowed: true });
  await expect.element(editor()).toBeVisible();
  await write("Fix the settings page");
  await userEvent.keyboard("{Enter}");
  await expect.element(sendAndWait()).toBeVisible();

  putFirst("git-identity", ["sshPublicKey"]);
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  const choice = [...document.querySelectorAll("button")].find((button) => button.textContent!.startsWith("Send and wait"))!;
  expect([isCovered(choice), isCovered(editor().element())]).toEqual([true, true]);
  // No key reaches the choices or the message: Escape would put it back, and Enter send it.
  (document.activeElement as HTMLElement).blur();
  await userEvent.keyboard("{Escape}{Enter}");
  editor().element().focus();
  choice.focus();
  expect(screen()!.contains(document.activeElement) || document.activeElement === document.body).toBe(true);
  await settle();
  expect([texts(), draft(), document.body.contains(choice)]).toEqual([[], "Fix the settings page", true]);

  await page.getByRole("textbox", { name: "SSH public key" }).fill(KEY);
  await finish().click();
  await vi.waitFor(() => expect(screen()).toBeNull());
  await expect.element(sendAndWait()).toBeVisible();
  expect(draft()).toBe("Fix the settings page");
  await sendAndWait().click();
  await vi.waitFor(() => expect(texts()).toEqual(["Fix the settings page"]));
  await settle();
  expect([texts().length, app.example.checked.length, app.example.results]).toEqual([1, 1, [{ ok: true }]]);
});

it.each([
  ["asks", "ask"],
  ["lets the message go", "send"],
] as const)("leaves the focus on the screen when a check that runs beneath it %s", async (_, action) => {
  await using app = await open({ allowed: true });
  const answer = Promise.withResolvers<MessageVerdict>();
  app.example.answer = () => answer.promise;
  await expect.element(editor()).toBeVisible();
  await write("Fix the settings page");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(app.example.checked).toHaveLength(1));

  putFirst("git-identity", ["sshPublicKey"]);
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  answer.resolve({ action });
  // T3 Code goes on beneath the screen, as it does with its turns.
  if (action === "send") await vi.waitFor(() => expect(texts()).toEqual(["Fix the settings page"]));
  else await vi.waitFor(() => expect(document.querySelector("[data-kiroshi-message-check]")).not.toBeNull());
  await settle();
  await expect.element(heading("Set up Git Identity")).toHaveFocus();
  expect(texts()).toEqual(action === "send" ? ["Fix the settings page"] : []);
});
