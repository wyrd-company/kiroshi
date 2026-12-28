// Takes the pictures of what plugins ask about a message, for the documentation and for a pull request that
// changes it. It runs only when asked, as derivation/README.md says, and writes to `pictures/` beside this file.
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { cdp, commands, page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { CLAUDE_PROVIDER, CODEX_PROVIDER, ENVIRONMENT_ID, PROJECT_ID, threadWithHistory, type FakeDriver, type FakeThread } from "../../../test/fakeEnvironment";
import { openTeamApp } from "../sidebar/app.fixture.ts";
import { TEAM } from "../sidebar/team.fixture.ts";
import { createExample, type ExampleState } from "./example.fixture.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../sidebar/team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const editor = () => page.getByTestId("composer-editor");
const choices = () => page.getByRole("group", { name: "Allowance" });

async function take(name: string) {
  await commands.resetPointer();
  await new Promise((resolve) => setTimeout(resolve, 500));
  await page.screenshot({ path: `./pictures/${name}.png` });
}

/** A thread people would have, instead of the numbered questions of the upstream harness. */
const talk = (question: string, answer: string, more: Partial<FakeThread["runs"][number]> = {}): Partial<FakeThread> => {
  const { runs, items } = threadWithHistory("shipping", 1);
  return { runs: [{ ...runs[0]!, ...more }], items: items.map((item) => (item.type === "user_message" ? { ...item, text: question } : item.type === "assistant_message" ? { ...item, text: answer } : item)) };
};
const DONE = talk("Move the shipping step in front of payment, and run the tests.", "The shipping step now comes before payment, so a wrong address is caught before the card is charged. The tests for both paths pass.\n\nThe settings page still shows the old order. I would change that next.");
const RUNNING = talk("Move the shipping step in front of payment, and run the tests.", "I am moving the step and its tests.", { status: "running", completedAt: null, startedAt: DateTime.makeUnsafe(Date.now() - 190_000), requestedAt: DateTime.makeUnsafe(Date.now() - 191_000) });

function limited() {
  const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const failed = { ...DONE.items!.at(-1)!, id: TurnItemId.make("limit"), type: "error", status: "failed", ordinal: 2, failure: { class: "usage_limit", message: "The usage limit is reached.", code: null, retryable: null, resetAt } } as never;
  return {
    threads: TEAM.map((thread) => (thread.id === "shipping" ? { ...thread, shell: { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: resetAt } as never } : thread)),
    histories: { shipping: { runs: [{ ...DONE.runs![0]!, status: "failed" as const }], items: [...DONE.items!, failed] } },
  };
}

async function open(edit: (state: ExampleState) => void = () => {}, options: Partial<Parameters<typeof openTeamApp>[0] & object> = {}) {
  if (!options.at?.startsWith("/draft/")) useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  const example = createExample();
  example.change((state) => {
    state.agents.codex!.left = 0;
    edit(state);
  });
  const app = await openTeamApp({ plugins: [example.definition], granted: ["message.check"], histories: { shipping: DONE }, server: { acceptCommands: true, providers: [CODEX_PROVIDER, CLAUDE_PROVIDER] }, width: 1160, height: 660, ...options });
  return { example, [Symbol.asyncDispose]: () => app[Symbol.asyncDispose]() };
}
async function send(text: string, keys = "{Enter}") {
  await userEvent.click(editor());
  await cdp().send("Input.insertText", { text });
  await userEvent.keyboard(keys);
}

const PICTURES = import.meta.env.VITE_KIROSHI_PICTURES;
const PHONE = { width: 390, height: 844 };
const TEXT = "Now fix the settings page and run the tests again.";

it.runIf(PICTURES).each(["light", "dark"])("takes the pictures in %s", { timeout: 90_000 }, async (theme) => {
  using _theme = { [Symbol.dispose]: () => document.documentElement.classList.remove("dark") };
  document.documentElement.classList.toggle("dark", theme === "dark");
  {
    await using app = await open();
    app.example.answer = () => new Promise(() => {});
    await send(TEXT);
    await expect.element(page.getByText("Checking the allowance")).toBeVisible();
    await take(`checking-${theme}`);
  }
  {
    await using _app = await open();
    await send(TEXT);
    await expect.element(choices()).toBeVisible();
    await take(`kept-${theme}`);
  }
  {
    await using _app = await open(undefined, { histories: { shipping: RUNNING } });
    await send("Keep the old name for now.");
    await expect.element(choices()).toBeVisible();
    await take(`running-${theme}`);
  }
  {
    await using _app = await open(undefined, limited());
    await expect.element(page.getByText("Usage limit reached")).toBeVisible();
    await take(`held-before-${theme}`);
  }
  {
    await using _app = await open(({ held }) => void held.set("shipping", "allowance"), limited());
    await expect.element(choices()).toBeVisible();
    await take(`held-${theme}`);
  }
});

it.runIf(PICTURES)("takes the other pictures", { timeout: 90_000 }, async () => {
  {
    await using _app = await open(({ held }) => void held.set("shipping", "provider"), limited());
    await expect.element(choices()).toBeVisible();
    await take("held-provider");
  }
  {
    await using _app = await open(undefined, { histories: { shipping: RUNNING } });
    await send("Then update the changelog.", "{Control>}{Enter}{/Control}");
    await expect.element(choices()).toBeVisible();
    await take("queued");
  }
  {
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    await using app = await open();
    await send(TEXT);
    await expect.element(choices()).toBeVisible();
    app.example.fail("Out of order");
    await take("broken");
  }
  {
    const draftId = DraftId.make("draft-picture");
    useComposerDraftStore.getState().setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId: ThreadId.make("thread-picture"), envMode: "local" });
    await using _app = await open(undefined, { at: `/draft/${draftId}` });
    await send(TEXT);
    await expect.element(choices()).toBeVisible();
    await take("new-thread");
  }
});

it.runIf(PICTURES)("takes the pictures on a phone", { timeout: 90_000 }, async () => {
  {
    await using _app = await open(undefined, PHONE);
    await page.getByRole("button", { name: "Expand composer" }).click();
    await send(TEXT);
    await expect.element(choices()).toBeVisible();
    await take("phone-kept");
  }
  {
    await using _app = await open(({ held }) => void held.set("shipping", "allowance"), { ...limited(), ...PHONE });
    await expect.element(choices()).toBeVisible();
    await take("phone-held");
  }
  {
    const draftId = DraftId.make("draft-phone");
    useComposerDraftStore.getState().setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId: ThreadId.make("thread-phone"), envMode: "local" });
    await using _app = await open(undefined, { at: `/draft/${draftId}`, ...PHONE });
    await send(TEXT);
    await expect.element(choices()).toBeVisible();
    await take("phone-new-thread");
  }
});
