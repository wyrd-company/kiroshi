// What each composer knows about its messages that plugins check: whether one is being checked, and the
// one the person was asked about. It lives outside the composer, so a kept message waits while the person
// is in another thread.
import { create } from "zustand";

import type { CheckedMessage, RegisteredMessageCheck, ThreadRef } from "../frontend-extensions/index.ts";
import type { SendPlan } from "./send.ts";

export interface AskedMessage {
  readonly check: RegisteredMessageCheck;
  readonly message: CheckedMessage;
  /** The thread of the composer the message was written in. */
  readonly writtenIn: ThreadRef;
  /** How the kept message is sent. Null for one that has gone already, into the turn in progress. */
  readonly plan: SendPlan | null;
}

interface ComposerState {
  /** What the composer says while a message is being checked. */
  readonly checking: string | null;
  readonly asked: AskedMessage | null;
}

const NOTHING: ComposerState = { checking: null, asked: null };

const useStates = create<{ readonly composers: Readonly<Record<string, ComposerState>>; readonly replacing: ReadonlyMap<symbol, string> }>(() => ({ composers: {}, replacing: new Map() }));

/** Ends what runs for a composer: a check under way, or the watch over a kept message. */
const endings = new Map<string, () => void>();

function write(composer: string, next: ComposerState): void {
  useStates.setState(({ composers }) => {
    const { [composer]: _before, ...others } = composers;
    return { composers: next === NOTHING ? others : { ...others, [composer]: next } };
  });
}

/** Ends what the composer had and starts with something else. `onEnd` runs once, when that ends in turn. */
export function setComposerState(composer: string, next: Partial<ComposerState>, onEnd: () => void = () => {}): void {
  const end = endings.get(composer);
  endings.set(composer, onEnd);
  end?.();
  write(composer, { ...NOTHING, ...next });
}

export function clearComposerState(composer: string): void {
  const end = endings.get(composer);
  if (end === undefined) return;
  endings.delete(composer);
  write(composer, NOTHING);
  end();
}

const stateOf = (composer: string) => useStates.getState().composers[composer] ?? NOTHING;
export const askedMessage = (composer: string): AskedMessage | null => stateOf(composer).asked;
export const useComposerMessage = (composer: string): ComposerState => useStates(({ composers }) => composers[composer] ?? NOTHING);
export const useMessageBeingChecked = (composer: string): boolean => useComposerMessage(composer).checking !== null;

/** Takes a message back that has not gone, as when the person changes the model. The draft stays. */
export function takeMessageBack(composer: string): void {
  const { checking, asked } = stateOf(composer);
  if (checking !== null || (asked !== null && asked.plan !== null)) clearComposerState(composer);
}

/** Ends the message the person was asked about, for Escape. Returns whether there was one. */
export function endAskedMessage(composer: string): boolean {
  if (askedMessage(composer) === null) return false;
  clearComposerState(composer);
  return true;
}

/** Forgets a message that did not reach the turn in progress after all. */
export function forgetSentMessage(messageId: string): void {
  for (const [composer, { asked }] of Object.entries(useStates.getState().composers)) {
    if (asked?.plan === null && asked.message.messageId === messageId) clearComposerState(composer);
  }
}

/** Takes the stock notice of a reached limit away for a composer, until the returned function is called. */
export function replaceLimitNotice(composer: string): () => void {
  const token = Symbol(composer);
  useStates.setState(({ replacing }) => ({ replacing: new Map([...replacing, [token, composer]]) }));
  return () => useStates.setState(({ replacing }) => ({ replacing: new Map([...replacing].filter(([key]) => key !== token)) }));
}

export const useLimitNoticeReplaced = (composer: string): boolean => useStates(({ replacing }) => [...replacing.values()].includes(composer));
