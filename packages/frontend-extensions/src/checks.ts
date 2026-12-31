// Asks message checks about the messages a person sends. A slow or broken check never keeps a message:
// without an answer in time, or with a wrong one, the message goes. A check that works without a pause also
// holds up the timer, so an answer is measured when it comes.
import { MESSAGE_CHECK_TIMEOUT_MS } from "./contract.ts";
import type { CheckedMessage, MessageCheckContext } from "./contract.ts";
import { promiseOf } from "./internal.ts";
import { defaultErrorHandler, type ContributionErrorEvent } from "./lifecycle.ts";
import type { RegisteredMessageCheck } from "./registry.ts";

export interface MessageQuestion {
  readonly check: RegisteredMessageCheck;
  readonly message: CheckedMessage;
}

export interface AskMessageChecksOptions {
  /** The host calls a plugin's check can make. */
  readonly contextFor: (check: RegisteredMessageCheck) => Omit<MessageCheckContext, "signal">;
  /** Ends the questions, as when the user takes the message back. */
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  /** Receives contribution errors. Defaults to console.error. */
  readonly onError?: (event: ContributionErrorEvent) => void;
}

/** Reads a verdict's action once. */
function actionOf(verdict: unknown): "send" | "ask" {
  const action = typeof verdict === "object" && verdict !== null ? (verdict as { readonly action?: unknown }).action : undefined;
  if (action !== "send" && action !== "ask") throw new TypeError("a check must answer { action: \"send\" } or { action: \"ask\" }");
  return action;
}

/** The first question whose check asks the person, or null when every message goes. It never rejects. */
export function askMessageChecks(questions: readonly MessageQuestion[], options: AskMessageChecksOptions): Promise<MessageQuestion | null> {
  const { contextFor, signal, timeoutMs = MESSAGE_CHECK_TIMEOUT_MS, onError = defaultErrorHandler } = options;
  const controller = new AbortController();
  const deadline = performance.now() + timeoutMs;
  const isLate = (): boolean => performance.now() >= deadline;
  return new Promise((resolve) => {
    let open = questions.length;
    const settle = (answer: MessageQuestion | null): void => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      controller.abort();
      resolve(answer);
    };
    const stop = (): void => settle(null);
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });
    if (open === 0 || signal.aborted) stop();

    const fail = ({ check }: MessageQuestion, error: unknown): void => {
      // An answer that no longer counts can fail because its signal was aborted.
      if (controller.signal.aborted) return;
      try {
        onError({ qualifiedId: check.qualifiedId, phase: "check", error });
      } catch {
        // A failing error handler must not keep the message.
      }
      pass();
    };
    const pass = (): void => {
      open -= 1;
      if (open === 0) settle(null);
    };
    const take = (question: MessageQuestion, verdict: unknown): void => {
      if (isLate()) return stop();
      try {
        if (actionOf(verdict) === "ask") settle(question);
        else pass();
      } catch (error) {
        fail(question, error);
      }
    };
    for (const question of questions) {
      if (isLate()) stop();
      if (controller.signal.aborted) break;
      const { check, message } = question;
      try {
        const verdict: unknown = check.check.call(check.contribution, message, Object.freeze({
          ...contextFor(check),
          ...(check.signInSignal && { signInSignal: check.signInSignal }),
          signal: controller.signal,
        }));
        const pending = promiseOf(verdict);
        if (pending === null) take(question, verdict);
        else pending.then((answer) => take(question, answer), (error: unknown) => fail(question, error));
      } catch (error) {
        fail(question, error);
      }
    }
  });
}
