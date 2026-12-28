// Asks the plugins about a message as the stock composer sends it, and keeps the draft when one of them
// wants the person to choose. derivation/message-check-changes.mjs calls this from the stock send, after
// everything that can refuse the message there and before anything that cannot be taken back.
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import * as Equal from "effect/Equal";

import type { ComposerSubmissionIntent } from "../../composer-logic";
import { composerTargetKey, useComposerDraftStore, type ComposerThreadDraftState, type ComposerThreadTarget } from "../../composerDraftStore";
import { draftFanoutSelectionsAtom } from "../../components/chat/chatViewSend";
import { composerDraftContentChanged } from "../../components/chat/composerSend.logic";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { askMessageChecks, createCheckedMessage, type MessageDelivery, type MessageQuestion, type RegisteredMessageCheck, type ThreadRef } from "../frontend-extensions/index.ts";
import { getKiroshiActivation } from "../host/activation.ts";
import { getKiroshiRegistry } from "../host/registry-store.ts";
import { askedMessage, clearComposerState, setComposerState } from "./state.ts";

/** One message of a send. Several models at once send one each, to threads of their own. */
export interface PlannedMessage {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly selection: ModelSelection;
}

/** What sends a kept message the way the person pressed it. */
export interface SendPlan {
  readonly messages: readonly PlannedMessage[];
  /** The checks the person has answered, each for one message. They are not asked again. */
  readonly answered: ReadonlySet<string>;
  /** Whether the message takes the composer's own model, which a choice then changes there. */
  readonly usesComposerModel: boolean;
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
  /** The approvals that were open when the person sent it. Sending declines them, as in stock. */
  readonly approvalIds: readonly string[];
}

/** A send that a plugin's choice began. */
export interface ChosenSend extends Pick<SendPlan, "messages" | "answered"> {
  /** Called once the message is on its way. */
  readonly onTaken: () => void;
}

export const answerKey = (check: RegisteredMessageCheck, messageId: string): string => `${check.qualifiedId} ${messageId}`;

/** Checks whose view failed cannot ask anybody. Each composer's region keeps its own here. */
const broken = new Map<string, Set<string>>();
export function setCheckBroken(composer: string, qualifiedId: string, isBroken: boolean): void {
  const ids = broken.get(composer) ?? new Set();
  if (isBroken) ids.add(qualifiedId);
  else ids.delete(qualifiedId);
  if (ids.size > 0) broken.set(composer, ids);
  else broken.delete(composer);
}

let settingModel = false;
/** Changes the draft's model for the message that is about to go, which is not the person's edit. */
export function setModelForSend(change: () => void): void {
  settingModel = true;
  try {
    change();
  } finally {
    settingModel = false;
  }
}

/** The draft can also lose its pick, when T3 Code has saved it for the thread. That changes nothing. */
function settingsChanged(before: ComposerThreadDraftState | null, after: ComposerThreadDraftState | null): boolean {
  const pick = (draft: ComposerThreadDraftState | null) => (draft?.activeProvider ? (draft.modelSelectionByProvider[draft.activeProvider] ?? null) : null);
  const picked = pick(after);
  return (picked !== null && !Equal.equals(pick(before), picked)) || (Boolean(after?.runtimeMode) && before?.runtimeMode !== after?.runtimeMode);
}

/** Calls `changed` once, when the person edits the draft or what it is sent with. */
function watchDraft(target: ComposerThreadTarget, routeThreadKey: string, changed: () => void): () => void {
  let draft = useComposerDraftStore.getState().getComposerDraft(target);
  const stopDraft = useComposerDraftStore.subscribe((state) => {
    const before = draft;
    draft = state.getComposerDraft(target);
    if (before !== draft && !settingModel && (composerDraftContentChanged(before, draft) || settingsChanged(before, draft))) end();
  });
  const models = draftFanoutSelectionsAtom(routeThreadKey);
  const selected = appAtomRegistry.get(models);
  const stopModels = appAtomRegistry.subscribe(models, (next) => {
    if (!Equal.equals(selected, next)) end();
  });
  const stop = () => {
    stopDraft();
    stopModels();
  };
  const end = () => {
    stop();
    changed();
  };
  return stop;
}

export interface CheckInput {
  readonly draftTarget: ComposerThreadTarget;
  readonly routeThreadKey: string;
  readonly writtenIn: ThreadRef;
  readonly projectId: string;
  readonly messages: readonly PlannedMessage[];
  /** False when each message begins a thread of its own. */
  readonly isServerThread: boolean;
  readonly delivery: MessageDelivery;
  readonly usesComposerModel: boolean;
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
  readonly approvalIds: readonly string[];
  readonly chosen: ChosenSend | undefined;
  /** The text of a message that is not in the draft, as one that was dictated after leaving the thread. */
  readonly detachedPrompt: string | undefined;
  readonly isOnScreen: () => boolean;
  /** Says that the message did not go because it was edited meanwhile. */
  readonly onEdited: () => void;
  readonly openThread: () => void;
}

/**
 * Asks about the messages of a send. Null when there is nothing to wait for, and otherwise whether the
 * send goes on. A message for the turn in progress goes at once, and is asked about beside it.
 */
export function checkBeforeSend(input: CheckInput): Promise<boolean> | null {
  const composer = composerTargetKey(input.draftTarget);
  const { chosen, delivery, messages, writtenIn } = input;
  const answered = chosen?.answered ?? new Set<string>();
  // What the person was asked about before is over: this send is their answer, or one of its own.
  if (askedMessage(composer) !== null) clearComposerState(composer);
  chosen?.onTaken();

  const checks = getKiroshiRegistry().contributions("message-check").filter(({ qualifiedId }) => broken.get(composer)?.has(qualifiedId) !== true);
  const questions = messages.flatMap(({ threadId, messageId, selection }) => {
    const open = checks.filter((check) => !answered.has(answerKey(check, messageId)));
    if (open.length === 0) return [];
    const { environmentId } = writtenIn;
    const message = createCheckedMessage({
      messageId,
      thread: { environmentId, threadId },
      project: { environmentId, projectId: input.projectId },
      isServerThread: input.isServerThread,
      providerInstanceId: selection.instanceId,
      model: selection.model,
      delivery,
    });
    return open.map((check): MessageQuestion => ({ check, message }));
  });
  if (questions.length === 0) return null;

  const stop = new AbortController();
  const ask = async () => {
    const question = await askMessageChecks(questions, { contextFor: hostCallsOf, signal: stop.signal });
    // A plugin that was turned off meanwhile has nobody left to draw its choices.
    const stands = question !== null && getKiroshiRegistry().contributions("message-check").includes(question.check) && broken.get(composer)?.has(question.check.qualifiedId) !== true;
    return stands ? question : null;
  };

  if (delivery === "running-turn") {
    setComposerState(composer, {}, () => stop.abort());
    void ask().then((question) => {
      if (stop.signal.aborted) return;
      if (question === null) clearComposerState(composer);
      else setComposerState(composer, { asked: { ...question, writtenIn, plan: null } });
    });
    return null;
  }

  /** Puts a text that is not in the draft there, beside anything the person has written there meanwhile. */
  const draftPrompt = () => useComposerDraftStore.getState().getComposerDraft(input.draftTarget)?.prompt ?? "";
  const promptBefore = draftPrompt();
  const keepDetached = () => {
    const { detachedPrompt } = input;
    if (detachedPrompt === undefined) return;
    const now = draftPrompt();
    useComposerDraftStore.getState().setPrompt(input.draftTarget, now === promptBefore ? detachedPrompt : `${now}\n${detachedPrompt}`);
  };

  let edited = false;
  const stopWatching = watchDraft(input.draftTarget, input.routeThreadKey, () => {
    edited = true;
    clearComposerState(composer);
  });
  setComposerState(composer, { checking: questions[0]!.check.progress }, () => {
    stopWatching();
    stop.abort();
  });
  return ask().then((question) => {
    if (stop.signal.aborted) {
      keepDetached();
      if (edited) input.onEdited();
      return false;
    }
    if (question === null) {
      clearComposerState(composer);
      return true;
    }
    stopWatching();
    keepDetached();
    const plan: SendPlan = {
      messages,
      answered,
      usesComposerModel: input.usesComposerModel,
      dispatchMode: input.dispatchMode,
      submissionIntent: input.submissionIntent,
      approvalIds: input.approvalIds,
    };
    setComposerState(composer, { asked: { ...question, writtenIn, plan } }, watchDraft(input.draftTarget, input.routeThreadKey, () => clearComposerState(composer)));
    if (!input.isOnScreen()) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Message not sent",
          description: question.check.title,
          timeout: 0,
          actionProps: { children: "Open thread", onClick: input.openThread },
        }),
      );
    }
    return false;
  });
}

function hostCallsOf({ pluginId }: RegisteredMessageCheck) {
  const controller = getKiroshiActivation();
  return {
    callOperation: <Result = unknown>(operation: string, options: Parameters<typeof controller.callOperation>[2]) => controller.callOperation<Result>(pluginId, operation, options),
    activeTargets: () => controller.activeTargets(pluginId),
    getSettings: () => controller.pluginSettings(pluginId),
  };
}
