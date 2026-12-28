// Checks a message before it is sent, in the whole app: what the plugin learns, how the draft waits for
// the person, every way it goes on, and that nothing a plugin does loses it, sends it twice or keeps it
// from going. It runs with upstream's browser suite.
import { scopeProjectRef, scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { MessageId, NodeId, RuntimeRequestId, ThreadId, TurnItemId, ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS, type OrchestrationV2ThreadLaunchInput } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import "../../components/ChatView";
import { draftFanoutSelectionsAtom, draftSendState } from "../../components/chat/chatViewSend";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { openThreadPopout, threadPopoutWindow } from "../../threadPopoutStore";
import {
  answerRpc,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  dispatchedCommands,
  ENVIRONMENT_ID,
  PROJECT_ID,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import type { CheckedMessage, FrontendPluginDefinition, MessageCheckHost, MessageVerdict } from "../frontend-extensions/index.ts";
import { setKiroshiDefinitions } from "../host/registry-store.ts";
import { openTeamApp } from "../sidebar/app.fixture.ts";
import { TEAM } from "../sidebar/team.fixture.ts";
import { createExample } from "./example.fixture.ts";
import { checkBeforeSend } from "./send.ts";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { teamDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../sidebar/team.fixture.ts"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, teamDriver) };
});

const CODEX = ProviderInstanceId.make("codex");
const CLAUDE = ProviderInstanceId.make("claudeAgent");
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const GRANTED = ["message.check"];

const threadRef = (id: string) => scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(id));
const draftOf = (id = "shipping") => useComposerDraftStore.getState().getComposerDraft(threadRef(id));
const editor = () => page.getByTestId("composer-editor");
const choices = (name = "Allowance") => page.getByRole("group", { name, exact: true });
const choice = (name: string | RegExp) => choices().getByRole("button", { name, exact: typeof name === "string" });
const drawn = () => document.querySelectorAll("[data-kiroshi-message-check], [data-kiroshi-checking]").length;
const messages = () => dispatchedCommands().flatMap((command) => (command.type === "message.dispatch" ? [command] : []));
const texts = () => messages().map(({ text }) => text);
/** Time for everything that could still happen to happen. */
const settle = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));

async function write(text: string) {
  await userEvent.click(editor());
  await cdp().send("Input.insertText", { text });
}
async function send(text: string) {
  await write(text);
  await userEvent.keyboard("{Enter}");
}
/** Puts a message in the queue behind the turn in progress, where Enter would send it into the turn. */
async function queue(text: string) {
  await write(text);
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
}

type Options = Omit<Parameters<typeof openTeamApp>[0] & object, "plugins"> & { readonly left?: number | null; readonly plugins?: readonly unknown[] };

/** Opens the app with the example plugin, whose allowance for Codex is used. */
async function open({ left = 0, plugins = [], server = {}, ...options }: Options = {}) {
  const example = createExample();
  example.change(({ agents }) => void (agents.codex!.left = left));
  const app = await openTeamApp({ plugins: [example.definition, ...plugins], granted: GRANTED, server: { acceptCommands: true, providers: [CODEX_PROVIDER, CLAUDE_PROVIDER], ...server }, ...options });
  return { example, app, router: app.router, [Symbol.asyncDispose]: () => app[Symbol.asyncDispose]() };
}

const history = (id = "shipping") => threadWithHistory(id, 1);
const running = (id = "shipping"): Partial<FakeThread> => ({ runs: [{ ...history(id).runs[0]!, status: "running", completedAt: null }] });
/** A thread whose last turn ended at a usage limit, as T3 Code lists it and as it holds it. */
const limited = () => {
  const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const { runs, items } = history();
  const failed = { ...items.at(-1)!, id: TurnItemId.make("limit"), type: "error", status: "failed", ordinal: 2, failure: { class: "usage_limit", message: "The usage limit is reached.", code: null, retryable: null, resetAt } } as never;
  return {
    threads: TEAM.map((thread) => (thread.id === "shipping" ? { ...thread, shell: { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: resetAt } as never } : thread)),
    histories: { shipping: { runs: [{ ...runs[0]!, status: "failed" as const }], items: [...items, failed] } },
  };
};
/** A question of the agent's, as T3 Code keeps it. */
const question = () => {
  const id = RuntimeRequestId.make("question");
  const nodeId = NodeId.make("question");
  return {
    item: { id: TurnItemId.make("question"), threadId: ThreadId.make("shipping"), runId: history().runs[0]!.id, nodeId, providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null, ordinal: 9, status: "running", title: null, startedAt: AT, completedAt: null, updatedAt: AT, type: "user_input_request", requestId: id, questions: [{ id: "q", header: "Which", question: "Which page first?", options: [{ label: "Home", description: "The start page" }], multiSelect: false }] } as const,
    request: { id, nodeId, providerTurnId: null, nativeRequestRef: null, kind: "user_input", status: "pending", responseCapability: { type: "live", providerSessionId: "session" }, createdAt: AT, resolvedAt: null } as const,
  };
};
/** What lets T3 Code hand a thread over to another provider. */
const handover = (instance = CODEX): Partial<FakeThread> => {
  const driver = ProviderDriverKind.make(instance);
  return { providerThreads: [{ id: ProviderThreadId.make("provider-thread"), driver, providerInstanceId: instance, providerSessionId: null, appThreadId: ThreadId.make("shipping"), ownerNodeId: null, nativeThreadRef: { driver, nativeId: "native", strength: "strong" }, nativeConversationHeadRef: null, status: "idle", firstRunOrdinal: 1, lastRunOrdinal: 3, handoffIds: [], forkedFrom: null, pendingBackgroundTasks: [], contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 }, nativeMetadata: null, goal: null, createdAt: AT, updatedAt: AT }] };
};
const limitNotice = () => page.getByText("Usage limit reached", { exact: true });

/** A plugin whose check and choices a test writes itself. */
function plugin(id: string, check: (message: CheckedMessage) => unknown, draw: (context: { readonly element: HTMLElement; readonly host: MessageCheckHost; readonly message: () => CheckedMessage | null }) => void = () => {}): FrontendPluginDefinition {
  return {
    pluginId: id,
    contractVersion: "1.3",
    contributions: [
      {
        point: "message-check",
        id: "check",
        title: id,
        progress: `${id} is checking`,
        check: (message) => check(message) as MessageVerdict,
        mount({ element, host, scope }) {
          let { message } = scope;
          draw({ element, host, message: () => message });
          return { update: (next) => void ({ message } = next) };
        },
      },
    ],
  };
}

beforeEach(() => {
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
});

describe("without a plugin that checks messages", () => {
  it.each([
    ["no plugin", []],
    ["a plugin the person has not allowed it", GRANTED],
  ] as const)("the composer is T3 Code's own and sends in the same moment, with %s", async (_, plugins) => {
    const example = createExample();
    await using _app = await openTeamApp({ plugins: plugins.length > 0 ? [example.definition] : [], granted: ["thread.read"], server: { acceptCommands: true }, ...limited() });
    await expect.element(limitNotice()).toBeVisible();
    await write("Straight through");
    expect(draftOf()?.prompt).toBe("Straight through");
    editor().element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    // The stock send clears the draft before it waits for anything.
    expect(draftOf()?.prompt ?? "").toBe("");
    await vi.waitFor(() => expect(texts()).toEqual(["Straight through"]));
    expect(example.checked).toEqual([]);
    expect(drawn()).toBe(0);
    expect(document.querySelectorAll('[data-slot="composer-banner-attachment"]:not(:has([data-slot="composer-banner-attachment"]))')).toHaveLength(1);
  });

  it("draws nothing for a plugin that has nothing to ask", async () => {
    await using app = await open({ left: null });
    await expect.element(editor()).toBeVisible();
    const form = document.querySelector<HTMLElement>("[data-chat-composer-form]")!;
    const height = form.getBoundingClientRect().height;
    expect(drawn()).toBe(0);
    setKiroshiDefinitions([]);
    await settle(50);
    expect(form.getBoundingClientRect().height).toBe(height);
    setKiroshiDefinitions([{ source: "again", definition: app.example.definition, granted: GRANTED }]);
    await settle(50);
    expect(form.getBoundingClientRect().height).toBe(height);
  });
});

describe("what a check learns", () => {
  it("is where the message goes and nothing of what it says, and lets it go", async () => {
    await using app = await open({ left: null });
    await send("A secret about payments");
    await vi.waitFor(() => expect(texts()).toEqual(["A secret about payments"]));
    expect(app.example.checked).toEqual([
      {
        messageId: messages()[0]!.messageId,
        thread: { environmentId: ENVIRONMENT_ID, threadId: "shipping" },
        project: { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
        isServerThread: true,
        providerInstanceId: "codex",
        model: "gpt-5.4",
        delivery: "new-turn",
      },
    ]);
    await settle();
    expect(drawn()).toBe(0);
  });

  it("is nothing of an answer to an agent's question", async () => {
    const { item, request } = question();
    await using app = await open({ histories: { shipping: { ...running(), items: [...history().items, item as never], runtimeRequests: [request as never] } } });
    await expect.element(page.getByText("Which page first?")).toBeVisible();
    await send("The settings page");
    await vi.waitFor(() => expect(JSON.stringify(dispatchedCommands())).toContain("The settings page"));
    expect(messages()).toEqual([]);
    expect(app.example.checked).toEqual([]);
    expect(drawn()).toBe(0);
  });

  it("is the ID that a new thread's draft already has, and the thread begins with it", async () => {
    const draftId = DraftId.make("draft-new");
    useComposerDraftStore.getState().setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId: ThreadId.make("thread-new"), envMode: "local" });
    const launches: OrchestrationV2ThreadLaunchInput[] = [];
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input: OrchestrationV2ThreadLaunchInput) => (launches.push(input), Effect.never));
    await using app = await open({ at: `/draft/${draftId}` });
    await send("Begin something new");
    await expect.element(choice("Send and wait")).toBeVisible();
    const [asked] = app.example.checked;
    expect(asked).toMatchObject({ thread: { threadId: "thread-new" }, isServerThread: false, delivery: "new-turn" });
    expect(launches).toEqual([]);
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt).toBe("Begin something new");
    await choice("Send and wait").click();
    await vi.waitFor(() => expect(launches).toHaveLength(1));
    expect(JSON.stringify(launches[0])).toContain(asked!.messageId);
    expect(JSON.stringify(launches[0])).toContain("thread-new");
    expect(app.example.checked).toHaveLength(1);
  });
});

describe("a check's host", () => {
  it("has no call that reads or changes the message", async () => {
    let calls: string[] = [];
    const curious = plugin("curious", () => ({ action: "ask" }), ({ element, host }) => {
      calls = Object.keys(host);
      element.append("Choices");
    });
    await using _app = await openTeamApp({ plugins: [curious], granted: GRANTED, server: { acceptCommands: true } });
    await send("Not for you");
    await expect.element(choices("curious").getByText("Choices")).toBeVisible();
    expect(calls).toEqual(expect.arrayContaining(["show", "close", "send", "callOperation"]));
    expect(calls).not.toContain("readComposerText");
    expect(calls).not.toContain("insertComposerText");
  });
});

describe("a message the plugin keeps", () => {
  it("stays as it was until the person chooses, and then goes once, with the ID the check got", async () => {
    await using app = await open();
    await send("Fix the settings page");
    await expect.element(choice("Send and wait")).toBeVisible();
    await expect.element(choices().getByRole("alert")).toHaveTextContent("Message not sent");
    expect(draftOf()?.prompt).toBe("Fix the settings page");
    await expect.element(editor()).toHaveTextContent("Fix the settings page");
    // However long that takes: longer than the check could.
    await settle(2_300);
    expect(messages()).toEqual([]);
    expect(draftOf()?.prompt).toBe("Fix the settings page");

    await choice("Send and wait").dblClick();
    await vi.waitFor(() => expect(texts()).toEqual(["Fix the settings page"]));
    expect(messages()[0]!.messageId).toBe(app.example.checked[0]!.messageId);
    await vi.waitFor(() => expect(drawn()).toBe(0));
    await expect.element(editor()).toHaveTextContent("");
    await settle();
    expect(messages()).toHaveLength(1);
    expect(app.example.checked).toHaveLength(1);
    expect(app.example.results).toEqual([{ ok: true }]);
  });

  it.each(["in the message", "in the choices"])("is put back with Escape %s", async (where) => {
    await using app = await open();
    await send("Not yet");
    await expect.element(choice("Send and wait")).toBeVisible();
    if (where === "in the choices") (choice("+5").element() as HTMLElement).focus();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(drawn()).toBe(0));
    expect(draftOf()?.prompt).toBe("Not yet");
    await vi.waitFor(() => expect(editor().element().contains(document.activeElement)).toBe(true));
    await settle();
    expect(messages()).toEqual([]);
    // It asks again for a message that is sent again, which has an ID of its own.
    await userEvent.keyboard("{Enter}");
    await expect.element(choice("Send and wait")).toBeVisible();
    expect(new Set(app.example.checked.map(({ messageId }) => messageId)).size).toBe(2);
  });

  it("is put back with the close button", async () => {
    await using _app = await open();
    await send("Not yet");
    await choice("Back to the message").click();
    await vi.waitFor(() => expect(drawn()).toBe(0));
    expect(draftOf()?.prompt).toBe("Not yet");
    expect(messages()).toEqual([]);
  });

  it("ends when the person edits it, and an answer that comes later sends nothing", async () => {
    await using app = await open();
    const given = Promise.withResolvers<boolean>();
    app.example.give = () => given.promise;
    await send("First version");
    await choice("+5").click();
    await write(", with more");
    await vi.waitFor(() => expect(drawn()).toBe(0));
    given.resolve(true);
    await vi.waitFor(() => expect(app.example.results).toEqual([{ ok: false, reason: "no-message" }]));
    await settle();
    expect(messages()).toEqual([]);
    expect(draftOf()?.prompt).toBe("First version, with more");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(texts()).toEqual(["First version, with more"]));
  });

  it("is not sent for what the person pressed about the message before", async () => {
    await using app = await open();
    const given = Promise.withResolvers<boolean>();
    app.example.give = () => given.promise;
    await send("First version");
    await choice("+5").click();
    await write(", with more");
    await userEvent.keyboard("{Enter}");
    await expect.element(choice("Send and wait")).toBeVisible();
    expect(app.example.checked).toHaveLength(2);
    given.resolve(true);
    await vi.waitFor(() => expect(app.example.results).toEqual([{ ok: false, reason: "no-message" }]));
    await settle();
    expect(messages()).toEqual([]);
    await expect.element(choice("Send and wait")).toBeVisible();
    expect(draftOf()?.prompt).toBe("First version, with more");
  });

  it("ends when the person picks another model", async () => {
    await using app = await open();
    await send("Which model?");
    await expect.element(choice("Send and wait")).toBeVisible();
    await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /GPT-5\.5/ }).click();
    await vi.waitFor(() => expect(drawn()).toBe(0));
    expect(draftOf()?.prompt).toBe("Which model?");
    await userEvent.keyboard("{Escape}");
    await userEvent.click(editor());
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(app.example.checked.at(-1)?.model).toBe("gpt-5.5"));
    expect(messages()).toEqual([]);
  });

  it("waits while the person is in another thread", async () => {
    await using app = await open();
    await send("Come back to this");
    await expect.element(choice("Send and wait")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/address` });
    await expect.element(page.getByText("Answer 0 for address.")).toBeVisible();
    await vi.waitFor(() => expect(drawn()).toBe(0));
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/shipping` });
    await expect.element(choice("Send and wait")).toBeVisible();
    await expect.element(editor()).toHaveTextContent("Come back to this");
    await choice("Send and wait").click();
    await vi.waitFor(() => expect(messages().map(({ threadId, text }) => [threadId, text])).toEqual([["shipping", "Come back to this"]]));
    await vi.waitFor(() => expect(editor().element().contains(document.activeElement)).toBe(true));
  });

  it("stays kept when T3 Code does not take it, and when the plugin's service refuses", async () => {
    await using app = await open({ server: { holdCommand: ({ type }) => type === "message.dispatch" } });
    app.example.give = async () => false;
    await send("Hold on to me");
    await choice("+5").click();
    await expect.element(choices().getByText("Not given. The allowance does not answer.")).toBeVisible();
    expect(draftOf()?.prompt).toBe("Hold on to me");

    await choice("Send and wait").click();
    await vi.waitFor(() => expect(texts()).toEqual(["Hold on to me"]));
    // The server refuses it: T3 Code puts the text back, as for any other message.
    await rejectPendingCommand("The server is full.");
    await expect.element(page.getByText("The server is full.")).toBeVisible();
    await expect.element(editor()).toHaveTextContent("Hold on to me");
    expect(drawn()).toBe(0);
  });

  it("declines no approval that came up meanwhile", async () => {
    await using app = await open({ histories: { shipping: running() } });
    await queue("For later");
    await expect.element(choice("Queue and wait")).toBeVisible();
    const id = RuntimeRequestId.make("approval");
    pushThreadEvent({ threadId: ThreadId.make("shipping"), occurredAt: AT, id: "event-request" as never, type: "runtime-request.updated", payload: { id, nodeId: NodeId.make("approval"), providerTurnId: null, nativeRequestRef: null, kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "session" }, createdAt: AT, resolvedAt: null } } as never);
    await expect.element(page.getByRole("button", { name: /^Approve|^Allow/u }).first()).toBeVisible();
    await choice("Queue and wait").click();
    await vi.waitFor(() => expect(app.example.results).toEqual([{ ok: false, reason: "not-sent" }]));
    expect(dispatchedCommands().filter(({ type }) => /message|request|approval/u.test(type))).toEqual([]);
    expect(draftOf()?.prompt).toBe("For later");
  });

  it("goes only when the person presses something, whatever the plugin does", async () => {
    const results: unknown[] = [];
    let sendNow = async () => {};
    const eager = plugin("eager", () => ({ action: "ask" }), ({ element, host, message }) => {
      sendNow = async () => void results.push(await host.send({ messageId: message()!.messageId }));
      const button = Object.assign(element.ownerDocument.createElement("button"), { textContent: "Go" });
      button.addEventListener("click", () => void sendNow());
      element.append(button);
    });
    await using _app = await openTeamApp({ plugins: [eager], granted: GRANTED, server: { acceptCommands: true } });
    await send("I decide");
    const button = choices("eager").getByRole("button", { name: "Go" });
    await expect.element(button).toBeVisible();
    await sendNow();
    (button.element() as HTMLElement).click();
    await settle();
    expect(results).toEqual([{ ok: false, reason: "no-choice" }, { ok: false, reason: "no-choice" }]);
    expect(messages()).toEqual([]);
    await button.click();
    await vi.waitFor(() => expect(texts()).toEqual(["I decide"]));
  });

  it("is not sent as the answer to a question that came up meanwhile", async () => {
    await using app = await open({ histories: { shipping: running() } });
    await queue("For later");
    await expect.element(choice("Queue and wait")).toBeVisible();
    const { item, request } = question();
    const base = { threadId: ThreadId.make("shipping"), occurredAt: AT } as const;
    pushThreadEvent({ ...base, id: "event-question" as never, type: "turn-item.updated", payload: item } as never);
    pushThreadEvent({ ...base, id: "event-request" as never, type: "runtime-request.updated", payload: request } as never);
    await expect.element(page.getByText("Which page first?")).toBeVisible();
    // An answer that is written and not given yet.
    await write("The settings page");
    await choice("Queue and wait").click();
    await vi.waitFor(() => expect(app.example.results).toEqual([{ ok: false, reason: "not-sent" }]));
    await settle();
    expect(messages()).toEqual([]);
    expect(JSON.stringify(dispatchedCommands())).not.toContain("The settings page");
    expect(draftOf()?.prompt).toBe("For later");
  });
});

describe("a text that is not in the draft", () => {
  // As one that was dictated after leaving the thread. The stock composer passes it to the send alone.
  const check = async (verdict: "ask" | "edited") => {
    const answer = Promise.withResolvers<MessageVerdict>();
    setKiroshiDefinitions([{ source: "test", definition: plugin("asks", () => answer.promise), granted: GRANTED }]);
    const onEdited = vi.fn();
    const { setPrompt } = useComposerDraftStore.getState();
    setPrompt(threadRef("dictated"), "Written before");
    const goes = checkBeforeSend({
      draftTarget: threadRef("dictated"), routeThreadKey: "dictated", writtenIn: { environmentId: ENVIRONMENT_ID, threadId: "dictated" }, projectId: PROJECT_ID,
      messages: [{ threadId: ThreadId.make("dictated"), messageId: MessageId.make("m"), selection: { instanceId: CODEX, model: "gpt-5.4" } }],
      isServerThread: true, delivery: "new-turn", usesComposerModel: true, dispatchMode: "auto", submissionIntent: "foreground", approvalIds: [], chosen: undefined,
      detachedPrompt: "Written before and said after", isOnScreen: () => true, onEdited, openThread: () => {},
    });
    if (verdict === "edited") setPrompt(threadRef("dictated"), "Written elsewhere");
    answer.resolve({ action: "ask" });
    expect(await goes).toBe(false);
    expect(onEdited).toHaveBeenCalledTimes(verdict === "edited" ? 1 : 0);
    setKiroshiDefinitions([]);
    return draftOf("dictated")?.prompt;
  };

  it("is put into the draft when the plugin keeps it", async () => {
    expect(await check("ask")).toBe("Written before and said after");
  });

  it("is put beside what the person wrote there meanwhile", async () => {
    expect(await check("edited")).toBe("Written elsewhere\nWritten before and said after");
  });
});

describe("a message of the queue and of a turn in progress", () => {
  it("keeps the draft of a queued message", async () => {
    await using app = await open({ histories: { shipping: running() } });
    await queue("Then update the changelog");
    await expect.element(choices().getByText("Not queued. Opens tomorrow 9:00 AM")).toBeVisible();
    expect(app.example.checked[0]?.delivery).toBe("queue");
    expect(messages()).toEqual([]);
    expect(draftOf()?.prompt).toBe("Then update the changelog");
    await choice("Queue and wait").click();
    await vi.waitFor(() => expect(messages()).toEqual([expect.objectContaining({ text: "Then update the changelog", messageId: app.example.checked[0]!.messageId, dispatchMode: { type: "queue_after_active" } })]));
  });

  it("sends a queued message as a new one when the turn ended meanwhile", async () => {
    await using _app = await open({ histories: { shipping: running() } });
    await queue("Then update the changelog");
    await expect.element(choice("Queue and wait")).toBeVisible();
    pushThreadEvent({ id: "event-done" as never, type: "run.updated", threadId: ThreadId.make("shipping"), runId: history().runs[0]!.id, occurredAt: AT, payload: history().runs[0]! } as never);
    await expect.element(page.getByRole("button", { name: "Stop generation" })).not.toBeInTheDocument();
    await choice("Queue and wait").click();
    await vi.waitFor(() => expect(messages()).toEqual([expect.objectContaining({ dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" })]));
  });

  it("sends a message for the turn in progress at once, and asks beside it while the turn runs", async () => {
    await using app = await open({ histories: { shipping: running() } });
    const verdict = Promise.withResolvers<MessageVerdict>();
    app.example.answer = () => verdict.promise;
    await send("And keep the old name");
    await vi.waitFor(() => expect(texts()).toEqual(["And keep the old name"]));
    expect(app.example.checked[0]).toMatchObject({ delivery: "running-turn", messageId: messages()[0]!.messageId });
    await settle();
    expect(drawn()).toBe(0);
    await write("The next thought");
    verdict.resolve({ action: "ask" });
    await expect.element(choices().getByText("Message is in the running turn. Next turn: tomorrow 9:00 AM")).toBeVisible();
    // What is written now is another message.
    await expect.element(editor()).toHaveTextContent("The next thought");
    await expect.element(choice("Send and wait")).not.toBeInTheDocument();
    await write(" goes on");
    await settle(50);
    await expect.element(choice("+5")).toBeVisible();

    pushThreadEvent({ id: "event-done" as never, type: "run.updated", threadId: ThreadId.make("shipping"), runId: history().runs[0]!.id, occurredAt: AT, payload: history().runs[0]! } as never);
    await vi.waitFor(() => expect(drawn()).toBe(0));
    expect(messages()).toHaveLength(1);
  });

  it("says nothing of a message for the turn in progress that T3 Code could not send", async () => {
    await using _app = await open({ histories: { shipping: running() }, server: { holdCommand: ({ type }) => type === "message.dispatch" } });
    await send("And keep the old name");
    await expect.element(choice("+5")).toBeVisible();
    await rejectPendingCommand("The turn just ended.");
    await vi.waitFor(() => expect(drawn()).toBe(0));
    await expect.element(editor()).toHaveTextContent("And keep the old name");
  });
});

describe("a check that is slow or broken", () => {
  it("says what it does, and lets the message go after two seconds", async () => {
    await using app = await open();
    const verdict = Promise.withResolvers<MessageVerdict>();
    let aborted = false;
    app.example.answer = (_, { signal }) => {
      signal.addEventListener("abort", () => (aborted = true));
      return verdict.promise;
    };
    await write("Do not wait for me");
    const pressed = performance.now();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Checking the allowance")).toBeVisible();
    expect(messages()).toEqual([]);
    // Another press while it is checked is the same message.
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(texts()).toEqual(["Do not wait for me"]), { timeout: 4_000 });
    const took = performance.now() - pressed;
    expect(took).toBeGreaterThan(1_900);
    expect(took).toBeLessThan(3_500);
    expect(aborted).toBe(true);
    expect(drawn()).toBe(0);
    verdict.resolve({ action: "ask" });
    await settle();
    expect(drawn()).toBe(0);
    expect(messages()).toHaveLength(1);
    expect(app.example.checked).toHaveLength(1);
  });

  it.each([
    ["throws", () => { throw new Error("broken"); }],
    ["rejects", async () => { throw new Error("away"); }],
    ["answers nonsense", () => ({ action: "block" }) as never],
  ])("lets the message go when it %s", async (_, answer) => {
    using error = vi.spyOn(console, "error").mockImplementation(() => {});
    await using app = await open();
    app.example.answer = answer;
    await send("Go anyway");
    await vi.waitFor(() => expect(texts()).toEqual(["Go anyway"]));
    expect(error).toHaveBeenCalledWith(expect.stringContaining("example.allowance/messages failed during check"), expect.anything());
    expect(drawn()).toBe(0);
  });

  it.each(["edits it", "presses Escape"])("does not send a message when the person %s meanwhile", async (what) => {
    await using app = await open();
    const verdict = Promise.withResolvers<MessageVerdict>();
    app.example.answer = () => verdict.promise;
    await send("Wait, no");
    await expect.element(page.getByText("Checking the allowance")).toBeVisible();
    if (what === "edits it") await write(". Better this");
    else await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(drawn()).toBe(0));
    verdict.resolve({ action: "send" });
    await settle(400);
    expect(messages()).toEqual([]);
    expect(draftOf()?.prompt).toBe(what === "edits it" ? "Wait, no. Better this" : "Wait, no");
    if (what === "edits it") await expect.element(page.getByText("Draft changed while preparing this message. Review it and send again.")).toBeVisible();
  });

  it("offers to send a kept message when the plugin shows no choices", async () => {
    await using _app = await openTeamApp({ plugins: [plugin("silent", () => ({ action: "ask" }))], granted: GRANTED, server: { acceptCommands: true } });
    await send("Say something");
    await expect.element(choices("silent").getByText("silent shows no choices.")).toBeVisible();
    expect(messages()).toEqual([]);
    await choices("silent").getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() => expect(texts()).toEqual(["Say something"]));
  });

  it("offers to send a kept message when the choices stop working, and never sends it by itself", async () => {
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    await using app = await open();
    await send("Still here");
    await expect.element(choice("Send and wait")).toBeVisible();
    app.example.fail("Out of order");
    await expect.element(choices().getByText("Allowance stopped working.")).toBeVisible();
    await settle();
    expect(messages()).toEqual([]);
    expect(draftOf()?.prompt).toBe("Still here");
    await choice("Send").click();
    await vi.waitFor(() => expect(texts()).toEqual(["Still here"]));
    // It cannot draw its choices, so it is not asked either.
    await send("And the next");
    await vi.waitFor(() => expect(texts()).toEqual(["Still here", "And the next"]));
    expect(app.example.checked).toHaveLength(1);
  });

  it("keeps the draft when the plugin is turned off or the person takes the permission back", async () => {
    await using app = await open();
    await send("Still here");
    await expect.element(choice("Send and wait")).toBeVisible();
    setKiroshiDefinitions([{ source: "without", definition: app.example.definition, granted: [] }]);
    await expect.element(choices().getByText("Allowance is no longer active.")).toBeVisible();
    expect(messages()).toEqual([]);
    await choice("Back to the message").click();
    await vi.waitFor(() => expect(drawn()).toBe(0));
    expect(draftOf()?.prompt).toBe("Still here");
    await userEvent.click(editor());
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(texts()).toEqual(["Still here"]));
  });

  it("lets the message go when the plugin is turned off while it checks", async () => {
    await using app = await open();
    const verdict = Promise.withResolvers<MessageVerdict>();
    app.example.answer = () => verdict.promise;
    await send("Nobody is asking");
    await expect.element(page.getByText("Checking the allowance")).toBeVisible();
    setKiroshiDefinitions([]);
    verdict.resolve({ action: "ask" });
    await vi.waitFor(() => expect(texts()).toEqual(["Nobody is asking"]));
    expect(drawn()).toBe(0);
  });

  it("tells a person who left while it was checked, and has the choices ready", async () => {
    await using app = await open();
    const verdict = Promise.withResolvers<MessageVerdict>();
    app.example.answer = () => verdict.promise;
    await send("Sent in passing");
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/address` });
    await expect.element(page.getByText("Answer 0 for address.")).toBeVisible();
    verdict.resolve({ action: "ask" });
    await expect.element(page.getByText("Message not sent")).toBeVisible();
    expect(messages()).toEqual([]);
    await page.getByRole("button", { name: "Open thread", exact: true }).click();
    await expect.element(choice("Send and wait")).toBeVisible();
    await expect.element(editor()).toHaveTextContent("Sent in passing");
  });
});

describe("a choice of another provider", () => {
  /** A Claude thread that T3 Code would compact before its next turn there. */
  const coldClaude = (): Partial<FakeThread> => {
    const { runs, items } = threadWithHistory("shipping", 3, { instanceId: CLAUDE, model: "claude-opus-4-6" });
    return { runs, items, modelSelection: { instanceId: CLAUDE, model: "claude-opus-4-6" }, ...handover(CLAUDE) };
  };

  it("sends the message with its model, as if the person had picked it", async () => {
    await using app = await open({ histories: { shipping: coldClaude() } });
    app.example.change(({ agents }) => {
      agents.claudeAgent!.left = 0;
      agents.codex!.left = 7;
    });
    await expect.element(page.getByRole("button", { name: "Compact and send" })).toBeVisible();
    const before = useComposerDraftStore.getState().stickyActiveProvider;
    await send("Go on elsewhere");
    // T3 Code compacts first, and still the message begins a turn and joins no queue of the person's.
    await vi.waitFor(() => expect(app.example.checked[0]).toMatchObject({ providerInstanceId: "claudeAgent", delivery: "new-turn" }));
    await choice(/Continue with Codex/).click();
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    // The thread is not compacted first, because the other provider gets a handover.
    expect(messages()).toEqual([expect.objectContaining({ text: "Go on elsewhere", messageId: app.example.checked[0]!.messageId, modelSelection: { instanceId: "codex", model: "gpt-5.4" } })]);
    await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
    // New threads begin with the model they did before.
    expect(useComposerDraftStore.getState().stickyActiveProvider).toBe(before);
  });

  it("puts the composer's model back when T3 Code does not take the message", async () => {
    await using app = await open({ histories: { shipping: handover() } });
    await send("Go on elsewhere");
    await expect.element(choice(/Continue with Claude/)).toBeVisible();
    // Another send of this thread is under way, as in a second window.
    const { sendInFlight } = draftSendState(scopedThreadKey(threadRef("shipping")));
    sendInFlight.current = true;
    await choice(/Continue with Claude/).click();
    await vi.waitFor(() => expect(app.example.results).toEqual([{ ok: false, reason: "not-sent" }]));
    await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
    expect(draftOf()).toMatchObject({ prompt: "Go on elsewhere", activeProvider: null });
    sendInFlight.current = false;
    await choice(/Continue with Claude/).click();
    await vi.waitFor(() => expect(messages()).toEqual([expect.objectContaining({ messageId: app.example.checked[0]!.messageId, modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" } })]));
  });

  it("changes nothing when T3 Code cannot use the model here", async () => {
    await using app = await open();
    app.example.change(({ agents }) => void ((agents.claudeAgent as { model: string }).model = "claude-unknown"));
    await send("Go on elsewhere");
    await choice(/Continue with Claude/).click();
    await expect.element(choices().getByText("Not sent", { exact: true })).toBeVisible();
    expect(app.example.results).toEqual([{ ok: false, reason: "model-unavailable" }]);
    expect(messages()).toEqual([]);
    expect(draftOf()).toMatchObject({ prompt: "Go on elsewhere", activeProvider: null });
    await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
    await choice("Send and wait").click();
    await vi.waitFor(() => expect(messages()).toEqual([expect.objectContaining({ modelSelection: { instanceId: "codex", model: "gpt-5.4" } })]));
  });
});

describe("a thread that is held already", () => {
  it("shows the choices in place of T3 Code's notice, for as long as the plugin has some", async () => {
    await using app = await open(limited());
    await expect.element(limitNotice()).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Resume at reset" })).toBeVisible();
    app.example.change(({ held }) => void held.set("shipping", "allowance"));
    await expect.element(choices().getByText("Opens tomorrow 9:00 AM")).toBeVisible();
    await expect.element(limitNotice()).not.toBeInTheDocument();
    await expect.element(choices().getByRole("alert")).not.toBeInTheDocument();

    // They change while the thread is open.
    await choice("Wait").click();
    await expect.element(choices().getByText("Waits until tomorrow 9:00 AM")).toBeVisible();
    await expect.element(choice(/Continue with/)).not.toBeInTheDocument();
    await choice("Options").click();
    await expect.element(choice(/Continue with Claude/)).toBeVisible();
    app.example.change(({ held }) => void held.delete("shipping"));
    await vi.waitFor(() => expect(drawn()).toBe(0));
    await expect.element(limitNotice()).toBeVisible();

    // Another thread has its own, and this one has them again when it is opened.
    app.example.change(({ held }) => void held.set("shipping", "allowance"));
    await expect.element(choice("Wait")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/address` });
    await expect.element(page.getByText("Answer 0 for address.")).toBeVisible();
    expect(drawn()).toBe(0);
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/shipping` });
    await expect.element(choice("Wait")).toBeVisible();
    await expect.element(limitNotice()).not.toBeInTheDocument();
    await choice(/Continue with Claude/).click();
    await vi.waitFor(() => expect(app.example.moved).toEqual(["shipping"]));
    expect(messages()).toEqual([]);
  });

  it("keeps T3 Code's notice when the provider itself refused", async () => {
    await using app = await open(limited());
    app.example.change(({ held }) => void held.set("shipping", "provider"));
    await expect.element(choice(/Continue with Claude/)).toBeVisible();
    await expect.element(limitNotice()).toBeVisible();
    await expect.element(choice("+5")).not.toBeInTheDocument();
  });

  it("brings T3 Code's notice back when the plugin fails", async () => {
    using _error = vi.spyOn(console, "error").mockImplementation(() => {});
    await using app = await open(limited());
    app.example.change(({ held }) => void held.set("shipping", "allowance"));
    await expect.element(limitNotice()).not.toBeInTheDocument();
    app.example.fail("Out of order");
    await expect.element(limitNotice()).toBeVisible();
    expect(drawn()).toBe(0);
  });

  it("asks about a message that is written there, and goes back to the thread's choices", async () => {
    await using app = await open(limited());
    app.example.change(({ held }) => void held.set("shipping", "allowance"));
    await send("One more thing");
    await expect.element(choices().getByText("Not sent. Opens tomorrow 9:00 AM")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(choices().getByText("Opens tomorrow 9:00 AM", { exact: true })).toBeVisible();
    expect(draftOf()?.prompt).toBe("One more thing");
  });
});

describe("what a plugin draws", () => {
  it("submits nothing to the composer, with a button without a type, a form of its own or Enter in a field", async () => {
    let submits = 0;
    const forms = plugin("forms", () => ({ action: "ask" }), ({ element, host, message }) => {
      const document = element.ownerDocument;
      const form = document.createElement("form");
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        submits += 1;
      });
      form.append(Object.assign(document.createElement("input"), { ariaLabel: "Inside" }), Object.assign(document.createElement("button"), { textContent: "Submit" }));
      const sends = Object.assign(document.createElement("button"), { textContent: "Go" });
      sends.addEventListener("click", () => void host.send({ messageId: message()!.messageId }));
      element.append(Object.assign(document.createElement("button"), { textContent: "Nothing" }), Object.assign(document.createElement("input"), { ariaLabel: "Outside" }), form, sends);
    });
    await using _app = await openTeamApp({ plugins: [forms], granted: GRANTED, server: { acceptCommands: true } });
    await send("Only when I say so");
    const inside = choices("forms");
    await inside.getByRole("button", { name: "Nothing" }).click();
    await userEvent.type(inside.getByLabelText("Outside"), "text{Enter}");
    await userEvent.type(inside.getByLabelText("Inside"), "text{Enter}");
    await inside.getByRole("button", { name: "Submit" }).click();
    expect(submits).toBe(2);
    await settle();
    expect(messages()).toEqual([]);
    expect(draftOf()?.prompt).toBe("Only when I say so");
    await inside.getByRole("button", { name: "Go" }).click();
    await vi.waitFor(() => expect(texts()).toEqual(["Only when I say so"]));
  });

  it("is asked one plugin after the other, each about the model the message has by then", async () => {
    const asked: [string, string][] = [];
    const keeper = (id: string, model?: { providerInstanceId: string; model: string }) =>
      plugin(id, (message) => (asked.push([id, message.model]), { action: "ask" }), ({ element, host, message }) => {
        const button = Object.assign(element.ownerDocument.createElement("button"), { textContent: `${id} says go` });
        button.addEventListener("click", () => void host.send({ messageId: message()!.messageId, ...(model ? { model } : {}) }));
        element.append(button);
      });
    await using _app = await openTeamApp({ plugins: [keeper("first", { providerInstanceId: "claudeAgent", model: "claude-opus-4-6" }), keeper("second")], granted: GRANTED, histories: { shipping: handover() }, server: { acceptCommands: true, providers: [CODEX_PROVIDER, CLAUDE_PROVIDER] } });
    await send("Through both");
    await page.getByRole("button", { name: "first says go" }).click();
    await page.getByRole("button", { name: "second says go" }).click();
    await vi.waitFor(() => expect(messages()).toEqual([expect.objectContaining({ text: "Through both", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" } })]));
    expect(asked).toEqual([["first", "gpt-5.4"], ["second", "claude-opus-4-6"]]);
  });

  it("stands in the window of a thread that is popped out", async () => {
    await using app = await open();
    const ref = threadRef("shipping");
    expect(await openThreadPopout(ref, () => import("../../components/threadPopoutChat"))).toBe(true);
    const popout = threadPopoutWindow(ref)!.document;
    useComposerDraftStore.getState().setPrompt(ref, "From the other window");
    const press = (label: string) => vi.waitFor(() => {
      const button = popout.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]:not([disabled])`);
      expect(button).not.toBeNull();
      button!.click();
    });
    await press("Submit message");
    const panel = await vi.waitFor(() => {
      const found = popout.querySelector<HTMLElement>("[data-kiroshi-message-check]");
      expect(found?.textContent).toContain("Send and wait");
      return found!;
    });
    expect(panel.querySelector("form")!.ownerDocument).toBe(popout);
    expect(document.querySelector("[data-kiroshi-message-check]")).toBeNull();
    expect(app.example.checked).toHaveLength(1);
    await press("Back to the message");
    await vi.waitFor(() => expect(popout.querySelector("[data-kiroshi-message-check]")).toBeNull());
    expect(draftOf()?.prompt).toBe("From the other window");
    expect(messages()).toEqual([]);
  });

  it("fits a phone", async () => {
    await using _app = await open({ width: 390, height: 844 });
    await userEvent.click(page.getByRole("button", { name: "Expand composer" }));
    await send("From the train");
    await expect.element(choice("Send and wait")).toBeVisible();
    const panel = choices().element();
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(390);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    for (const button of panel.querySelectorAll("button")) expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
  });
});

describe("messages for other threads", () => {
  it("asks about a side chat's first message with the IDs the side chat gets", async () => {
    await using app = await open({ width: 1400, histories: { shipping: handover() } });
    await send("/side what is this?");
    await expect.element(choice("Send and wait")).toBeVisible();
    const [asked] = app.example.checked;
    expect(asked).toMatchObject({ isServerThread: false, delivery: "new-turn", providerInstanceId: "codex" });
    expect(asked!.thread.threadId).not.toBe("shipping");
    expect(dispatchedCommands().filter(({ type }) => type === "thread.fork")).toEqual([]);
    expect(draftOf()?.prompt).toBe("/side what is this?");
    await choice(/Continue with Claude/).click();
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]).toMatchObject({ threadId: asked!.thread.threadId, messageId: asked!.messageId, text: "what is this?", modelSelection: { instanceId: "claudeAgent" } });
    expect(messages()[0]).not.toHaveProperty("kiroshi");
    // The thread it was written in keeps its model.
    expect(draftOf()?.activeProvider ?? null).toBeNull();
  });

  it("begins no side chat with a provider that is not ready", async () => {
    await using app = await open({ width: 1400, histories: { shipping: handover() }, server: { providers: [CODEX_PROVIDER, { ...CLAUDE_PROVIDER, status: "error" }] } });
    await send("/side what is this?");
    await choice(/Continue with Claude/).click();
    await vi.waitFor(() => expect(app.example.results).toEqual([{ ok: false, reason: "model-unavailable" }]));
    expect(dispatchedCommands().filter(({ type }) => type === "thread.fork" || type === "message.dispatch")).toEqual([]);
    expect(draftOf()?.prompt).toBe("/side what is this?");
  });

  it("asks about each model of a send to several, and sends none before all are answered", async () => {
    const draftId = DraftId.make("draft-several");
    useComposerDraftStore.getState().setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId: ThreadId.make("thread-several"), envMode: "worktree", branch: "main", workspaceExplicit: true });
    using _refs = answerRpc(WS_METHODS.vcsListRefs, () => Effect.succeed({ refs: [], isRepo: true, hasPrimaryRemote: false, nextCursor: null, totalCount: 0 }));
    using _layout = answerRpc(WS_METHODS.workspaceLayoutCommands, () => Effect.succeed({ commands: [] }));
    const launches: OrchestrationV2ThreadLaunchInput[] = [];
    using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input: OrchestrationV2ThreadLaunchInput) => (launches.push(input), Effect.never));
    await using app = await open({ at: `/draft/${draftId}`, capabilities: { requiredWorktreeBootstrap: true } });
    await expect.element(editor()).toBeVisible();
    const routeKey = scopedThreadKey(threadRef("thread-several"));
    const several = [{ instanceId: CODEX, model: "gpt-5.4" }, { instanceId: CLAUDE, model: "claude-opus-4-6" }];
    for (const key of [routeKey, composerTargetKey(draftId)]) appAtomRegistry.set(draftFanoutSelectionsAtom(key), several);
    await send("Both of you");
    await expect.element(choice("Send and wait")).toBeVisible();
    expect(launches).toEqual([]);
    await choice("Send and wait").click();
    await vi.waitFor(() => expect(launches).toHaveLength(2));
    expect(app.example.checked.map(({ model }) => model)).toEqual(["gpt-5.4", "claude-opus-4-6"]);
    for (const [index, message] of app.example.checked.entries()) {
      const sent = JSON.stringify(launches[index]);
      expect(sent).toContain(message.messageId);
      expect(sent).toContain(message.thread.threadId);
      expect(message.thread.threadId).not.toBe("thread-several");
    }
  });
});
