// Draws what plugins ask about a message, above the stock composer: a line while a message is being
// checked, and each plugin's choices. The choices use the stock notices' surface, and a plugin that has
// nothing to ask leaves the composer as it is.
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createModelSelection, normalizeSelectionOptions } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";
import { CircleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";

import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { getTriggerDisplayModelName } from "../../components/chat/providerIconUtils";
import { rememberedModelOptions } from "../../components/chat/useComposerSelection";
import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import type { ComposerSubmissionIntent } from "../../composer-logic";
import { composerTargetKey, useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useThreadStructureValue } from "../../state/entities";
import {
  createMessageCheckScope,
  sameThread,
  type ContributionState,
  type ModelChoice,
  type RegisteredMessageCheck,
  type SendMessageOptions,
  type SendMessageResult,
  type ShowChoicesOptions,
} from "../frontend-extensions/index.ts";
import { useKiroshiRegistry } from "../host/registry.ts";
import { ContributionView, UNAVAILABLE_TEXT } from "../host/ThreadContributions.tsx";
import { onActivation } from "./activation.ts";
import { activeTurnOf, AFTER_WAITING } from "./delivery.ts";
import { answerKey, pickedModel, setCheckBroken, setModelForSend, type ChosenSend, type SendOutcome } from "./send.ts";
import { askedMessage, clearComposerState, replaceLimitNotice, useComposerMessage, type AskedMessage } from "./state.ts";

/** A check that answers at once shows no line, which would only flash. */
const PROGRESS_DELAY_MS = 150;

interface ComposerProps {
  readonly composerRef: ComposerHandleRef;
  readonly draftTarget: ComposerThreadTarget;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly isServerThread: boolean;
  /** Whether T3 Code says that the thread's last turn ended at a usage limit. */
  readonly limitReached: boolean;
  readonly providers: readonly ServerProvider[];
  readonly getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  readonly hasSoftwareKeyboard: boolean;
  readonly onSend: (event: undefined, dispatchMode: ComposerDispatchMode, intent: ComposerSubmissionIntent, annotation: undefined, detached: undefined, chosen: ChosenSend) => unknown;
}

export function KiroshiMessageChecks({ threadId, ...composer }: ComposerProps & { readonly threadId: ThreadId | null }) {
  const checks = useKiroshiRegistry().contributions("message-check");
  const { asked } = useComposerMessage(composerTargetKey(composer.draftTarget));
  if (threadId === null || (checks.length === 0 && asked === null)) return null;
  // A thread's choices are its own. A draft keeps its thread's ID when the thread begins.
  return <ChecksOfThread key={`${composer.environmentId} ${threadId}`} {...composer} threadId={threadId} checks={checks} />;
}

function ChecksOfThread({ checks, ...composer }: ComposerProps & { readonly threadId: ThreadId; readonly checks: readonly RegisteredMessageCheck[] }) {
  const target = composerTargetKey(composer.draftTarget);
  const { checking, asked } = useComposerMessage(target);
  const { environmentId, threadId } = composer;
  const turn = useThreadStructureValue(composer.isServerThread ? scopeThreadRef(environmentId, threadId) : null, activeTurnOf);

  // A draft can move to another T3 Code server, and what the person was asked is about this one. A
  // message for the turn in progress is asked about for as long as that turn runs.
  const over = asked !== null && (!sameThread(asked.writtenIn, { environmentId, threadId }) || (asked.plan === null && asked.turn !== turn));
  useEffect(() => {
    if (over) clearComposerState(target);
  }, [over, target]);

  const current = over ? null : asked;
  // What a plugin asked outlives the plugin, because the draft is still kept.
  const gone = current?.plan && !checks.some(({ qualifiedId }) => qualifiedId === current.check.qualifiedId) ? [current.check] : [];
  return (
    <>
      {checking === null ? null : <CheckingLine progress={checking} />}
      {[...checks, ...gone].map((check) => (
        <Choices
          key={check.qualifiedId}
          {...composer}
          target={target}
          check={check}
          asked={current?.check.qualifiedId === check.qualifiedId ? current : null}
          waiting={checking !== null}
          gone={gone.includes(check)}
        />
      ))}
    </>
  );
}

function CheckingLine({ progress }: { readonly progress: string }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), PROGRESS_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!late) return null;
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root density="comfortable" data-chat-composer-collapsed-controls="true" data-kiroshi-checking="">
        <ComposerBanner.Row>
          <ComposerBanner.Icon>
            <Spinner size="xs" aria-hidden="true" />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span role="status" className="min-w-0 truncate font-medium">{progress}</span>
          </ComposerBanner.Content>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}

type ChoicesProps = ComposerProps & {
  readonly threadId: ThreadId;
  readonly target: string;
  readonly check: RegisteredMessageCheck;
  readonly asked: AskedMessage | null;
  /** Another message is being checked, so nothing here can be pressed. */
  readonly waiting: boolean;
  /** The plugin was turned off while it asked. */
  readonly gone: boolean;
};

function Choices({ target, check, asked, waiting, gone, ...composer }: ChoicesProps) {
  const { composerRef, environmentId, threadId, projectId, isServerThread, limitReached, hasSoftwareKeyboard } = composer;
  const [shown, setShown] = useState<ShowChoicesOptions | null>(null);
  const [state, setState] = useState<ContributionState>({ status: "mounting" });
  const slot = useViewSlot();
  const row = useRow(target, () => {
    if (!hasSoftwareKeyboard) composerRef.current?.focusAtEnd();
  });
  const works = !gone && (state.status === "mounted" || state.status === "mounting");
  const kept = asked?.plan ? asked : null;
  const visible = kept !== null || (works && (asked !== null || shown !== null));
  const message = asked?.message ?? null;
  const scope = useMemo(
    () => createMessageCheckScope({ thread: { environmentId, threadId }, project: projectId === null ? null : { environmentId, projectId }, isServerThread, limitReached, message }),
    [environmentId, threadId, projectId, isServerThread, limitReached, message],
  );

  useLayoutEffect(() => {
    setCheckBroken(target, check.qualifiedId, !works);
    return () => setCheckBroken(target, check.qualifiedId, false);
  }, [target, check, works]);
  // An empty view stands for nothing, neither for the stock notice nor for a frame of its own.
  const replaces = visible && works && shown?.replacesLimitNotice === true && slot.filled === true;
  const blank = kept === null && slot.filled !== true;
  useLayoutEffect(() => (replaces ? replaceLimitNotice(target) : undefined), [replaces, target]);

  const close = useStableCallback(() => {
    setShown(null);
    if (askedMessage(target) === asked && asked !== null) clearComposerState(target);
  });
  const send = useSendKept(composer, target, check);
  /** The message that the person has activated a control for, until that sends it. */
  const chosenFor = useRef<string | null>(null);
  const { element } = slot;
  useLayoutEffect(() => {
    if (!element) return undefined;
    return onActivation(element, () => (chosenFor.current = message?.messageId ?? null));
  }, [element, message]);
  const { providers } = composer;
  const modelName = useStableCallback(({ providerInstanceId, model }: ModelChoice) => {
    const provider = providers.find(({ instanceId }) => instanceId === providerInstanceId);
    const known = provider?.models.find(({ slug }) => slug === model);
    return known ? getTriggerDisplayModelName(known, provider?.driver) : null;
  });
  const calls = useMemo(
    () => ({
      show: (options?: ShowChoicesOptions) => setShown({ replacesLimitNotice: options?.replacesLimitNotice === true }),
      modelName,
      send: (options: SendMessageOptions): Promise<SendMessageResult> => {
        if (askedMessage(target)?.message.messageId === options.messageId) {
          if (chosenFor.current !== options.messageId) return Promise.resolve({ ok: false, reason: "no-choice" });
          chosenFor.current = null;
        }
        return send(options);
      },
    }),
    [modelName, send, target],
  );
  const onStateChange = useStableCallback((next: ContributionState) => {
    setState(next);
    // What an instance showed ends with it.
    if (next.status !== "mounted" && next.status !== "mounting") setShown(null);
  });

  return (
    <>
      {visible ? (
        <ComposerBanner.Attachment {...(blank ? { className: "absolute h-0 overflow-hidden", "data-slot": undefined } : {})}>
          <ComposerBanner.Root
            role="group"
            aria-label={check.title}
            variant={check.tone === "warning" ? "warning" : "default"}
            density="comfortable"
            inert={waiting || blank}
            data-chat-composer-collapsed-controls="true"
            data-kiroshi-message-check={blank ? undefined : check.qualifiedId}
          >
            {kept ? <p role="alert" className="sr-only">Message not sent</p> : null}
            {works ? (
              <ComposerBanner.Scroll className="max-h-[min(32rem,60dvh)]">
                <div ref={row}>
                  <div ref={slot.attach} />
                </div>
              </ComposerBanner.Scroll>
            ) : null}
            {kept && (!works || slot.filled === false) ? (
              <div ref={row}>
                <OwnChoices check={check} state={state} gone={gone} send={() => void send({ messageId: kept.message.messageId })} close={close} />
              </div>
            ) : null}
          </ComposerBanner.Root>
        </ComposerBanner.Attachment>
      ) : null}
      {slot.element && !gone
        ? createPortal(<ContributionView<"message-check"> quiet contribution={check} scope={scope} onClose={close} onStateChange={onStateChange} checkCalls={calls} />, slot.element)
        : null}
    </>
  );
}

/** Stands in for choices that are not drawn, so a kept message is never stuck. */
function OwnChoices({ check, state, gone, send, close }: {
  readonly check: RegisteredMessageCheck;
  readonly state: ContributionState;
  readonly gone: boolean;
  readonly send: () => void;
  readonly close: () => void;
}) {
  const what = state.status === "unavailable" ? UNAVAILABLE_TEXT[state.reason] : gone ? "is no longer active." : state.status === "failed" ? "stopped working." : "shows no choices.";
  return (
    <ComposerBanner.Row>
      <ComposerBanner.Icon>
        <CircleAlertIcon />
      </ComposerBanner.Icon>
      <ComposerBanner.Content>
        <span className="min-w-0 truncate font-medium">{`${check.title} ${what}`}</span>
      </ComposerBanner.Content>
      <ComposerBanner.Actions>
        <Button type="button" size="xs" variant="ghost" onClick={send}>
          Send
        </Button>
        <ComposerBanner.Dismiss type="button" aria-label="Back to the message" onClick={close} />
      </ComposerBanner.Actions>
    </ComposerBanner.Row>
  );
}

/**
 * A row above the message. The focus goes back to the message when the row goes while the person is in it,
 * and with Escape, which the composer also takes for putting a kept message back.
 */
function useRow(target: string, backToMessage: () => void) {
  const back = useStableCallback(backToMessage);
  return useCallback(
    (row: HTMLDivElement | null) => {
      if (!row) return undefined;
      const { ownerDocument } = row;
      /** Whether the person was last in here. A plugin that redraws takes the focus from the page, and not from them. */
      let inside = row.contains(ownerDocument.activeElement);
      const enter = () => void (inside = true);
      const leave = ({ target: from, relatedTarget }: FocusEvent) =>
        queueMicrotask(() => {
          if (relatedTarget !== null || (from as Node).isConnected) inside = row.contains(ownerDocument.activeElement);
        });
      const escape = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || askedMessage(target) !== null) return;
        event.preventDefault();
        back();
      };
      row.addEventListener("focusin", enter);
      row.addEventListener("focusout", leave);
      row.addEventListener("keydown", escape);
      return () => {
        row.removeEventListener("focusin", enter);
        row.removeEventListener("focusout", leave);
        row.removeEventListener("keydown", escape);
        if (!inside) return;
        // The page loses the focus with the row, and what the person focuses themselves stays.
        queueMicrotask(() => {
          if (ownerDocument.activeElement === ownerDocument.body) back();
        });
      };
    },
    [back, target],
  );
}

/**
 * An element that a plugin's view stays mounted in, whether or not it is on the page. It is a form of its
 * own, because the notices stand inside the composer's form, and what a plugin submits is not the message.
 */
function useViewSlot() {
  const { document } = useOwnerWindow();
  const [element, setElement] = useState<HTMLElement | null>(null);
  /** Whether the view shows something where it stands. Null until it was measured there. */
  const [filled, setFilled] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const form = document.createElement("form");
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    setElement(form);
    return () => form.remove();
  }, [document]);
  const attach = useMemo(
    () => (place: HTMLDivElement | null) => {
      if (!place || !element) return undefined;
      place.append(element);
      const stopMeasuring = observeResize([element], () => setFilled(element.offsetHeight > 0));
      return () => {
        stopMeasuring();
        setFilled(null);
        element.remove();
      };
    },
    [element],
  );
  return { element, attach, filled };
}

/** The `send` of a check's host: the stock send again, for the message as it was kept. */
function useSendKept(composer: ComposerProps, target: string, check: RegisteredMessageCheck) {
  const { composerRef, draftTarget, onSend } = composer;
  const [underWay] = useState(() => new WeakMap<AskedMessage, Promise<SendMessageResult>>());

  const run = async (kept: AskedMessage, model: ModelChoice | undefined): Promise<SendMessageResult> => {
    // React cannot commit the model while it is telling the plugin something, which is when a plugin can call this.
    await Promise.resolve();
    const plan = kept.plan!;
    if (askedMessage(target) !== kept) return { ok: false, reason: "no-message" };
    const handle = composerRef.current;
    const context = handle?.getSendContext();
    // With another thread or an agent's question in it, the composer holds another draft. An approval that came up meanwhile was not seen with this message.
    if (!context || handle?.getAttachmentTargetKey() !== target || context.shownPendingApprovalIds.some((id) => !plan.approvalIds.includes(id))) {
      return { ok: false, reason: "not-sent" };
    }
    const { messageId } = kept.message;
    let messages = plan.messages;
    let putBack = () => {};
    if (model !== undefined) {
      const selection = selectionOf(composer, model, !plan.usesComposerModel);
      if (selection === null) return { ok: false, reason: "model-unavailable" };
      messages = messages.map((message) => (message.messageId === messageId ? { ...message, selection } : message));
      if (plan.usesComposerModel) {
        putBack = pickModel(draftTarget, selection);
        const picked = composerRef.current?.getSendContext();
        if (!picked?.providerAvailable || picked.selectedModelSelection.instanceId !== selection.instanceId || picked.selectedModelSelection.model !== selection.model) {
          putBack();
          return { ok: false, reason: "model-unavailable" };
        }
      }
    }
    const { promise: outcome, resolve } = Promise.withResolvers<SendOutcome>();
    const chosen: ChosenSend = { messageId, messages, turn: kept.turn, answered: new Set([...plan.answered, answerKey(check, messageId)]), onOutcome: resolve };
    void Promise.resolve(onSend(undefined, AFTER_WAITING, plan.submissionIntent, undefined, undefined, chosen)).finally(() => resolve("not-sent"));
    const became = await outcome;
    if (became === "sent") return { ok: true };
    if (became === "not-sent") putBack();
    return { ok: false, reason: became };
  };

  return useStableCallback(({ messageId, model }: SendMessageOptions): Promise<SendMessageResult> => {
    const kept = askedMessage(target);
    if (!kept?.plan || kept.check.qualifiedId !== check.qualifiedId || kept.message.messageId !== messageId) return Promise.resolve({ ok: false, reason: "no-message" });
    // A second press waits for the first.
    const before = underWay.get(kept);
    if (before) return before;
    const result = run(kept, model).finally(() => underWay.delete(kept));
    underWay.set(kept, result);
    return result;
  });
}

/**
 * The model a choice names, with the options the person last used for it, or null when T3 Code cannot use
 * it here. `needsReady` is for a message that the composer does not hold to its own rule for a provider.
 */
function selectionOf({ providers, getModelDisabledReason }: ComposerProps, { providerInstanceId, model }: ModelChoice, needsReady: boolean): ModelSelection | null {
  const instanceId = ProviderInstanceId.make(providerInstanceId);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  const known = provider?.models.find(({ slug }) => slug === model);
  if (!provider?.enabled || !known || (needsReady && provider.status !== "ready") || getModelDisabledReason(instanceId, model) !== null) return null;
  return normalizeSelectionOptions(createModelSelection(instanceId, model, rememberedModelOptions(instanceId, model)), provider.driver, known.capabilities);
}

/**
 * Picks a model in the composer as the person would, so everything that follows from it does. Returns what
 * undoes it, unless the person has picked another one since.
 */
function pickModel(target: ComposerThreadTarget, selection: ModelSelection): () => void {
  const store = useComposerDraftStore;
  const before = store.getState().getComposerDraft(target);
  setModelForSend(() => flushSync(() => store.getState().setModelSelection(target, selection, { explicit: true, replaceOptions: true })));
  const picked = pickedModel(store.getState().getComposerDraft(target));
  return () => {
    if (!Equal.equals(pickedModel(store.getState().getComposerDraft(target)), picked)) return;
    setModelForSend(() =>
      flushSync(() =>
        store.setState(({ draftsByThreadKey }) => {
          const now = store.getState().getComposerDraft(target);
          const key = Object.keys(draftsByThreadKey).find((candidate) => draftsByThreadKey[candidate] === now);
          if (!now || !before || key === undefined) return {};
          const { modelSelectionExplicit: _picked, ...draft } = now;
          const { activeProvider, modelSelectionByProvider, modelSelectionExplicit } = before;
          return { draftsByThreadKey: { ...draftsByThreadKey, [key]: { ...draft, activeProvider, modelSelectionByProvider, ...(modelSelectionExplicit ? { modelSelectionExplicit } : {}) } } };
        }),
      ),
    );
  };
}
