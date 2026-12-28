// The example plugin for messages: a daily allowance for each coding agent. When it is used, the plugin
// keeps the message and offers another agent, a few more messages, or to send it and wait. The browser
// tests run it. Its allowances live in this file, where a real plugin asks its backend.
import type { CheckedMessage, FrontendPluginDefinition, MessageCheckContext, MessageCheckHost, MessageCheckScope, MessageVerdict } from "../frontend-extensions/index.ts";

export const ALLOWANCE = "example.allowance/messages";

interface Agent {
  readonly name: string;
  readonly model: string;
  /** Messages left today, or null without an allowance. */
  left: number | null;
}

export interface ExampleState {
  readonly agents: Record<string, Agent>;
  /** Threads whose last turn was refused, and by whom. */
  readonly held: Map<string, "allowance" | "provider">;
  /** Threads whose choices the person has folded away. */
  readonly waiting: Set<string>;
}

export interface Example {
  readonly definition: FrontendPluginDefinition;
  /** The messages the plugin was asked about, in order. */
  readonly checked: CheckedMessage[];
  /** What each press that sends came to. */
  readonly results: Awaited<ReturnType<MessageCheckHost["send"]>>[];
  /** The threads that the plugin's own service moved to another agent. */
  readonly moved: string[];
  /** Changes what the allowances are, as the backend would while the window is open. */
  change(edit: (state: ExampleState) => void): void;
  /** Answers instead of the allowances. */
  answer: ((message: CheckedMessage, context: MessageCheckContext) => MessageVerdict | Promise<MessageVerdict>) | null;
  /** Gives more messages. A test can make it slow or refuse. */
  give: (amount: number) => Promise<boolean>;
  /** Fails the choices on screen. */
  fail(message: string): void;
}

const STYLE = `
.al { --al-edge: color-mix(in srgb, var(--foreground) 26%, transparent); display: grid; gap: 9px; padding: 5px 6px; font-size: 13px; line-height: 18px; color: var(--foreground); }
.al p { margin: 0; } .al b { font-weight: 600; } .al button b { white-space: nowrap; } .al-dim { color: var(--muted-foreground); }
.al-head { display: flex; gap: 9px; padding-inline-start: 4px; } .al-head > div { flex: 1; min-inline-size: 0; } .al svg { inline-size: 16px; block-size: 16px; flex: none; margin-block-start: 1px; color: var(--warning-foreground); }
.al button { font: inherit; color: inherit; cursor: pointer; border-radius: 10px; border: 1px solid var(--al-edge); background: var(--background); }
.al button:hover { background: color-mix(in srgb, var(--foreground) 6%, var(--background)); } .al button:focus-visible, .al input:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
.al button[aria-disabled] { opacity: .5; cursor: default; }
.al .al-close { align-self: flex-start; inline-size: 28px; block-size: 28px; margin-block: -4px; border-color: transparent; background: transparent; display: grid; place-items: center; } .al .al-close svg { margin: 0; color: inherit; }
.al-choices { display: flex; flex-wrap: wrap; gap: 8px; align-items: stretch; } .al-more { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)) max-content; gap: 6px; flex: 1 1 300px; }
.al-choices button { min-block-size: 44px; padding: 4px 10px; display: grid; place-content: center; justify-items: center; line-height: 17px; } .al-more button { padding-inline: 6px; } .al-more button:last-child { padding-inline: 9px; }
.al-choices small { font-size: 12px; color: var(--muted-foreground); white-space: nowrap; } .al .al-plain { background: transparent; padding-inline: 14px; } .al .al-plain b { white-space: normal; }
.al-other { display: flex; gap: 8px; align-items: center; padding-inline: 4px; } .al-other input { inline-size: 72px; min-block-size: 30px; padding: 4px 9px; border: 1px solid var(--al-edge); border-radius: 8px; background: var(--background); font: inherit; } .al-other button { min-block-size: 30px; padding: 3px 12px; border-radius: 8px; }
.al-fold { display: flex; align-items: center; gap: 9px; padding-inline-start: 4px; } .al-fold button { margin-inline-start: auto; min-block-size: 28px; padding: 3px 10px; border-radius: 8px; }
.al-error { color: var(--error-foreground); padding-inline: 4px; }
@media (width < 640px) { .al-choices { gap: 6px; } .al-go { flex: 1 1 100%; } .al-more { display: contents; } .al-more button, .al .al-plain { flex: 1 1 30%; } .al-other input { font-size: 16px; } }
`;
const svg = (paths: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const LOCK = svg('<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>');
const CROSS = svg('<path d="M18 6 6 18M6 6l12 12"/>');
const OPENS = "tomorrow 9:00 AM";

export function createExample(): Example {
  const state: ExampleState = {
    agents: { codex: { name: "Codex", model: "gpt-5.4", left: null }, claudeAgent: { name: "Claude", model: "claude-opus-4-6", left: 12 } },
    held: new Map(),
    waiting: new Set(),
  };
  const redraws = new Set<() => void>();
  const failures = new Set<(message: string) => void>();
  const used = (instance: string) => state.agents[instance]?.left === 0;
  const elsewhere = (instance: string) => Object.entries(state.agents).find(([id, { left }]) => id !== instance && left !== null && left > 0);

  const example: Example = {
    checked: [],
    results: [],
    moved: [],
    answer: null,
    give: async () => true,
    change(edit) {
      edit(state);
      for (const redraw of [...redraws]) redraw();
    },
    fail(message) {
      for (const fail of [...failures]) fail(message);
    },
    definition: {
      pluginId: "example.allowance",
      contractVersion: "1.3",
      contributions: [
        {
          point: "message-check",
          id: "messages",
          title: "Allowance",
          progress: "Checking the allowance",
          tone: "warning",
          check(message, context) {
            example.checked.push(message);
            return example.answer?.(message, context) ?? { action: used(message.providerInstanceId) ? "ask" : "send" };
          },
          mount({ element, scope, host, signal }) {
            let now = scope;
            let busy: string | null = null;
            let error: string | null = null;
            let other = false;
            const document = element.ownerDocument;
            const style = document.createElement("style");
            style.textContent = STYLE;
            const root = document.createElement("div");
            root.className = "al";
            element.append(style, root);

            const button = (label: string, note: string, press: () => void, className = "") => {
              // Without a type, as an author can forget it.
              const made = document.createElement("button");
              made.className = className;
              made.append(Object.assign(document.createElement("b"), { textContent: label }));
              if (note !== "") made.append(" ", Object.assign(document.createElement("small"), { textContent: note }));
              if (busy !== null) made.setAttribute("aria-disabled", "true");
              if (busy === label) made.setAttribute("aria-busy", "true");
              made.addEventListener("click", () => {
                if (busy === null) press();
              });
              return made;
            };
            const line = (text: string, className = "") => Object.assign(document.createElement("p"), { textContent: text, className });
            const box = (className: string, ...children: (Node | string)[]) => {
              const made = document.createElement("div");
              made.className = className;
              made.append(...children);
              return made;
            };

            /** Sends the kept message, or lets the plugin's service go on with the thread. */
            const go = async (label: string, before: () => Promise<boolean>, instance?: string) => {
              const { message, thread } = now;
              busy = label;
              error = null;
              draw();
              const given = await before().catch(() => false);
              if (given && message !== null && message.delivery !== "running-turn") {
                const agent = instance === undefined ? undefined : state.agents[instance];
                const result = await host.send({ messageId: message.messageId, ...(agent && instance ? { model: { providerInstanceId: instance, model: agent.model } } : {}) });
                example.results.push(result);
                if (!result.ok && result.reason !== "no-message" && result.reason !== "kept") error = "Not sent";
              } else if (given) {
                state.held.delete(thread.threadId);
                if (instance !== undefined) example.moved.push(thread.threadId);
                host.close();
              } else error = "Not given. The allowance does not answer.";
              busy = null;
              if (!signal.aborted) draw();
            };

            const draw = () => {
              const { message, thread } = now;
              const held = state.held.get(thread.threadId);
              if (message === null && held === undefined) {
                root.replaceChildren();
                host.close();
                return;
              }
              // The provider's own refusal keeps T3 Code's notice, because this plugin has nothing to do with it.
              host.show({ replacesLimitNotice: held === "allowance" });
              const instance = message?.providerInstanceId ?? "codex";
              const agent = state.agents[instance]!;
              if (message === null && state.waiting.has(thread.threadId)) {
                const fold = box("al-fold", line(`Waits until ${OPENS}`), button("Options", "", () => {
                  state.waiting.delete(thread.threadId);
                  draw();
                }));
                fold.insertAdjacentHTML("afterbegin", LOCK);
                root.replaceChildren(fold);
                return;
              }
              const inTurn = message?.delivery === "running-turn";
              const own = message === null && held === "provider";
              const reason = document.createElement("div");
              const what = own ? `${agent.name}’s own limit is reached` : `${agent.name} has had its 40 messages of today`;
              reason.append(box("", Object.assign(document.createElement("b"), { textContent: what })));
              const kept = message?.delivery === "queue" ? "Not queued. " : message !== null && !inTurn ? "Not sent. " : "";
              reason.append(line(inTurn ? `Message is in the running turn. Next turn: ${OPENS}` : `${kept}Opens ${OPENS}`, "al-dim"));
              const head = box("al-head", reason);
              head.insertAdjacentHTML("afterbegin", LOCK);
              if (message !== null) {
                const close = button("", "", () => host.close(), "al-close");
                close.innerHTML = CROSS;
                close.setAttribute("aria-label", inTurn ? "Hide" : "Back to the message");
                head.append(close);
              }
              const choices = box("al-choices");
              const next = elsewhere(instance);
              if (next && !inTurn) choices.append(button(`Continue with ${next[1].name}`, `${host.modelName({ providerInstanceId: next[0], model: next[1].model }) ?? next[1].model} · ${next[1].left} left`, () => void go(`Continue with ${next[1].name}`, async () => true, next[0]), "al-go"));
              if (!own) {
                const more = (amount: number) => async () => {
                  if (!(await example.give(amount))) return false;
                  agent.left = amount;
                  return true;
                };
                choices.append(
                  box("al-more",
                    ...[5, 10, 20].map((amount) => button(`+${amount}`, "", () => void go(`+${amount}`, more(amount)))),
                    button("Other", "", () => {
                      other = !other;
                      draw();
                      root.querySelector("input")?.focus();
                    }),
                    button("No limit", "today", () => void go("No limit", more(Number.POSITIVE_INFINITY)))),
                );
              }
              if (message === null) choices.append(button("Wait", "", () => {
                state.waiting.add(thread.threadId);
                draw();
              }, "al-plain"));
              else if (!inTurn) choices.append(button(message.delivery === "queue" ? "Queue and wait" : "Send and wait", "", () => void go("Send and wait", async () => true), "al-plain"));
              const parts: Node[] = [head, choices];
              if (other && !own) {
                const field = document.createElement("input");
                field.value = "8";
                field.inputMode = "numeric";
                field.setAttribute("aria-label", "Messages");
                parts.push(box("al-other", field, button("Give", "", () => void go("Give", async () => {
                  agent.left = Number(field.value);
                  return example.give(Number(field.value));
                }))));
              }
              if (error !== null) {
                const alert = line(error, "al-error");
                alert.setAttribute("role", "alert");
                parts.push(alert);
              }
              // Drawing everything again keeps the person where they were.
              const at = root.contains(document.activeElement) ? document.activeElement?.textContent : undefined;
              root.replaceChildren(...parts);
              if (at !== undefined) [...root.querySelectorAll("button")].find(({ textContent }) => textContent === at)?.focus();
            };

            const fail = (message: string) => host.reportError(message);
            redraws.add(draw);
            failures.add(fail);
            draw();
            return {
              update(next: MessageCheckScope) {
                if (next.message?.messageId !== now.message?.messageId) {
                  busy = null;
                  error = null;
                  other = false;
                }
                now = next;
                draw();
              },
              dispose() {
                redraws.delete(draw);
                failures.delete(fail);
              },
            };
          },
        },
      ],
    },
  };
  return example;
}
