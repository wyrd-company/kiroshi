// The stock composer's part of the `message-check` extension point. derivation/web/message-check/send.ts
// asks the plugins and keeps the draft, and derivation/web/message-check/MessageChecks.tsx draws the choices.
const CHAT = "apps/web/src/components/chat/";
const SEND = `${CHAT}useComposerSend.ts`;
const MODELS = `${CHAT}useMultipleModelSend.ts`;
const FANOUT = `${CHAT}chatViewSend.ts`;
const SIDE = `${CHAT}useSideChat.ts`;
const HELD = `${CHAT}preparingComposerImages.ts`;
const COMPOSER = `${CHAT}ChatComposer.tsx`;
const VIEW = "apps/web/src/components/ChatView.tsx";

const edit = (id, file, reason, anchor, mode, text) => ({
  id: `message-check/${id}`,
  ...(["check", "choices"].includes(id) ? { purpose: "extension-point", point: "message-check", contractVersion: "1.3" } : { purpose: "runtime" }),
  kind: "edit",
  file,
  reason,
  anchor,
  mode,
  text,
});

export const messageCheckChanges = [
  {
    id: "runtime/message-check",
    purpose: "runtime",
    reason: "Kiroshi's part of checking a message before it is sent.",
    kind: "copy-tree",
    from: "derivation/web/message-check",
    to: "apps/web/src/kiroshi/message-check",
  },
  // The send. Everything that can refuse a message comes before the check, and everything that cannot be
  // taken back, such as declining an approval, comes after it.
  edit("send-import", SEND, "Import the check.",
    'import type { useWorktreeSetup } from "./useWorktreeSetup";\n', "after",
    'import { checkBeforeSend, type ChosenSend, type PlannedMessage } from "../../kiroshi/message-check/send";\nimport { forgetSentMessage } from "../../kiroshi/message-check/state";\n'),
  edit("send-argument", SEND, "Take the send that a plugin's choice began.",
    "    detachedOverride?: {\n      readonly prompt: string;\n      readonly sendContext: ReturnType<NonNullable<ComposerHandleRef[\"current\"]>[\"getSendContext\"]>;\n    },\n", "after",
    "    kiroshiChosen?: ChosenSend,\n"),
  edit("send-asks", SEND, "Say once what the check needs from the stock send.",
    "    const heldForImages = directAnnotation ? null : holdComposerSend(composerDraftTarget);\n", "before",
    `    const checkMessages = (
      input: Pick<Parameters<typeof checkBeforeSend>[0], "messages" | "delivery" | "isServerThread" | "usesComposerModel">,
    ) => {
      const checking = checkBeforeSend({
        ...input,
        draftTarget: composerDraftTarget,
        routeThreadKey,
        writtenIn: { environmentId, threadId: activeThread.id },
        projectId: activeThread.projectId,
        dispatchMode,
        submissionIntent,
        approvalIds: sendCtx?.shownPendingApprovalIds ?? [],
        chosen: kiroshiChosen,
        detachedPrompt: detachedOverride?.prompt,
        isOnScreen: isCurrentRouteThread,
        onEdited: () =>
          setThreadError(
            activeThread.id,
            m(msg("Draft changed while preparing this message. Review it and send again.")),
          ),
        openThread: () =>
          void (draftId
            ? navigate({ to: "/draft/$draftId", params: { draftId } })
            : navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, activeThread.id)),
              })),
      });
      if (checking === null) return null;
      sendInFlightRef.current = true;
      return checking.finally(() => {
        sendInFlightRef.current = false;
      });
    };
`),
  edit("side-chat", SEND, "Check a side chat's first message, for the thread it begins. Text that stands in a question's answer is no draft that could be kept.",
    "      const sendsDraft = hasSendableContent && !sendCtx.answeringPendingUserInput;\n", "after",
    `      const sideMessage: PlannedMessage | undefined = !sendsDraft
        ? undefined
        : (kiroshiChosen?.messages[0] ?? {
            threadId: newThreadId(),
            messageId: newMessageId(),
            selection: sendCtx.selectedModelSelection,
          });
      if (sideMessage) {
        const checking = checkMessages({
          messages: [sideMessage],
          delivery: "new-turn",
          isServerThread: false,
          usesComposerModel: false,
        });
        if (checking !== null && !(await checking)) return;
      }
`),
  edit("side-chat-message", SEND, "Give the side chat the IDs the check got, and the model of a choice.",
    "          titleSeed: deriveComposerSendTitle(snapshot, m),\n        });\n      }).finally(() => {\n", "replace",
    `          titleSeed: deriveComposerSendTitle(snapshot, m),
          ...(sideMessage ? { kiroshi: sideMessage } : {}),
        });
      }).finally(() => {
`),
  edit("models", SEND, "Send several models what the person chose for each.",
    "    const multipleModelSelections = sendCtx.multipleModelSelections;\n", "replace",
    `    const multipleModelSelections =
      sendCtx.multipleModelSelections !== null && kiroshiChosen
        ? kiroshiChosen.messages.map((message) => message.selection)
        : sendCtx.multipleModelSelections;
`),
  edit("message-id", SEND, "Keep the ID of a message that a plugin asked about.",
    "    const messageIdForSend = newMessageId();\n", "replace",
    "    const messageIdForSend = kiroshiChosen?.messages[0]?.messageId ?? newMessageId();\n"),
  edit("check", SEND, "Ask the plugins about the message once nothing here refuses it. Feedback on an approval is an answer and not a message.",
    "    const draftBeforePreparation = useComposerDraftStore\n", "before",
    `    const kiroshiMessages: ReadonlyArray<PlannedMessage> =
      multipleModelSelections === null
        ? [
            {
              threadId: threadIdForSend,
              messageId: messageIdForSend,
              selection: ctxSelectedModelSelection,
            },
          ]
        : (kiroshiChosen?.messages ??
          multipleTargets.map((target) => ({
            threadId: newThreadId(),
            messageId: newMessageId(),
            selection: target.selection,
          })));
    if (approvalFeedbackTarget === undefined) {
      const behindTurn = sendQueuesBehindSetup || phase === "running" || phase === "connecting";
      const checking = checkMessages({
        messages: kiroshiMessages,
        delivery:
          !behindTurn || turnDispatchMode === "restart"
            ? "new-turn"
            : turnDispatchMode === "queue"
              ? "queue"
              : "running-turn",
        isServerThread: isServerThread && multipleModelSelections === null,
        usesComposerModel: multipleModelSelections === null,
      });
      if (checking !== null && !(await checking)) return;
    } else if (kiroshiChosen) return;

`),
  edit("models-ids", SEND, "Give each model's thread the IDs the check got.",
    "        targets: multipleTargets,\n", "after",
    "        kiroshiMessages,\n"),
  edit("not-sent", SEND, "Forget a message for the turn in progress that did not reach T3 Code.",
    "      // Only an acknowledged send replaces its optimistic row, so a failed one leaves here.\n", "before",
    "      forgetSentMessage(messageIdForSend);\n"),
  edit("send-chosen", SEND, "Send what a person chose as it is: the server was settled when they first sent it.",
    "    toastManager.close(notSentToastId);\n", "after",
    "    if (args[5]) return onSend(...args);\n"),
  edit("models-import", MODELS, "Import the type of the planned messages.",
    'import type { useLocalDispatchState } from "./useLocalDispatchState";\n', "after",
    'import type { PlannedMessage } from "../../kiroshi/message-check/send";\n'),
  edit("models-argument", MODELS, "Take the IDs the check got.",
    "    targets,\n    sendSnapshot,\n", "replace",
    "    targets,\n    kiroshiMessages,\n    sendSnapshot,\n"),
  edit("models-type", MODELS, "Take the IDs the check got.",
    "    readonly targets: ReadonlyArray<MultipleModelTarget>;\n", "after",
    "    readonly kiroshiMessages: ReadonlyArray<PlannedMessage>;\n"),
  edit("models-target", MODELS, "Know which planned message a target is.",
    "        targets.map(async (target) => {\n          const started = await startFanoutThread({\n", "replace",
    "        targets.map(async (target, index) => {\n          const planned = kiroshiMessages[index];\n          const started = await startFanoutThread({\n            kiroshiThreadId: planned?.threadId,\n"),
  edit("models-message", MODELS, "Send the message with the ID the check got.",
    "                    messageId: newMessageId(),\n", "replace",
    "                    messageId: planned?.messageId ?? newMessageId(),\n"),
  edit("models-thread-type", FANOUT, "Take the ID the check got for the thread.",
    "  readonly start: (threadId: ThreadId) => Promise<AtomCommandResult<unknown, unknown>>;\n", "before",
    "  readonly kiroshiThreadId?: ThreadId | undefined;\n"),
  edit("models-thread", FANOUT, "Begin the thread with the ID the check got.",
    "  const targetThreadId = uncertainThreadId ?? newThreadId();\n", "replace",
    "  const targetThreadId = uncertainThreadId ?? input.kiroshiThreadId ?? newThreadId();\n"),
  edit("side-chat-import", SIDE, "Import the type of the planned message.",
    'import { useOrchestrationCommand } from "../../state/use-orchestration-command";\n', "after",
    'import type { PlannedMessage } from "../../kiroshi/message-check/send";\n'),
  edit("side-chat-type", SIDE, "Take the IDs the check got.",
    "  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;\n};\n", "replace",
    "  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;\n  readonly kiroshi?: PlannedMessage;\n};\n"),
  edit("side-chat-model", SIDE, "Use the model of a choice.",
    "    const { runtimeMode, modelSelection } = input.readSettings();\n", "replace",
    "    const { runtimeMode, modelSelection: stockModelSelection } = input.readSettings();\n    const modelSelection = message?.kiroshi?.selection ?? stockModelSelection;\n"),
  edit("side-chat-thread", SIDE, "Begin the side chat with the ID the check got. One that T3 Code tries again keeps its own.",
    "      targetThreadId: newThreadId(),\n", "replace",
    "      targetThreadId: message?.kiroshi?.threadId ?? newThreadId(),\n"),
  edit("side-chat-wire", SIDE, "Keep the planned message out of what is sent.",
    "      const { titleSeed, draftAttachments: _draftAttachments, ...turnMessage } = message;\n", "replace",
    "      const { titleSeed, draftAttachments: _draftAttachments, kiroshi, ...turnMessage } = message;\n"),
  edit("side-chat-id", SIDE, "Send the message with the ID the check got.",
    "      const messageId = newMessageId();\n", "replace",
    "      const messageId = kiroshi?.messageId ?? newMessageId();\n"),
  // The composer. While a message is checked, the composer looks and behaves as while it waits for images.
  edit("held-import", HELD, "Import what takes a message back.",
    'import { composerDraftContentChanged } from "./composerSend.logic";\n', "after",
    'import { takeMessageBack } from "../../kiroshi/message-check/state";\n'),
  edit("held-cancel", HELD, "Take a message back wherever the stock app cancels one that waits, as when the person picks another model.",
    "export function cancelHeldComposerSend(targetKey: string): void {\n", "after",
    "  takeMessageBack(targetKey);\n"),
  edit("held-image", HELD, "Take a message back when the person adds an image to it.",
    '  if (images.length > 0) {\n    heldSends.get(targetKey)?.({ status: "cancelled" });\n', "replace",
    '  if (images.length > 0) {\n    takeMessageBack(targetKey);\n    heldSends.get(targetKey)?.({ status: "cancelled" });\n'),
  edit("composer-import", COMPOSER, "Import the choices.",
    'import { KiroshiComposerButtons } from "../../kiroshi/host/ComposerButtons";\n', "after",
    'import { KiroshiMessageChecks } from "../../kiroshi/message-check/MessageChecks";\nimport type { ChosenSend } from "../../kiroshi/message-check/send";\nimport { endAskedMessage, useMessageBeingChecked } from "../../kiroshi/message-check/state";\n'),
  edit("composer-send-type", COMPOSER, "Let a choice send the message it was made for.",
    "  onSend: (\n    e?: { preventDefault: () => void },\n    dispatchMode?: ComposerDispatchMode,\n    submissionIntent?: ComposerSubmissionIntent,\n  ) => void;\n", "replace",
    "  onSend: (\n    e?: { preventDefault: () => void },\n    dispatchMode?: ComposerDispatchMode,\n    submissionIntent?: ComposerSubmissionIntent,\n    directAnnotation?: undefined,\n    detachedOverride?: undefined,\n    kiroshiChosen?: ChosenSend,\n  ) => void;\n"),
  edit("composer-held", COMPOSER, "Hold the composer while a message is checked, as the stock composer does while it waits for images.",
    "  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);\n", "replace",
    "  const kiroshiChecking = useMessageBeingChecked(composerDraftTargetKey);\n  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey) || kiroshiChecking;\n"),
  edit("composer-escape", COMPOSER, "Put the composer back with Escape in the message.",
    '    if (key === "Escape" && composerSendHeld && !event.isComposing) {\n', "before",
    '    if (key === "Escape" && !event.isComposing && endAskedMessage(composerDraftTargetKey)) {\n      return true;\n    }\n'),
  edit("composer-escape-outside", COMPOSER, "Put the composer back with Escape in the choices and the other controls.",
    '      onKeyDown={(event) => {\n        if (\n          event.key === "Escape" &&\n          composerSendHeld &&\n', "replace",
    `      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          endAskedMessage(composerDraftTargetKey)
        ) {
          event.preventDefault();
          return;
        }
        if (
          event.key === "Escape" &&
          composerSendHeld &&
`),
  edit("choices", COMPOSER, "Draw the choices below the stock notices, next to the message.",
    "          <ComposerBannerStack items={shelfItems} />\n", "after",
    `          <KiroshiMessageChecks
            composerRef={composerRef}
            draftTarget={composerDraftTarget}
            environmentId={environmentId}
            threadId={activeThreadId}
            projectId={activeProjectId}
            isServerThread={routeKind === "server"}
            limitReached={props.kiroshiLimitReached === true}
            phase={phase}
            defaultDispatchMode={resolveComposerDispatchMode({
              running: phase === "running" || phase === "connecting",
              alternateModifier: false,
              activeTurnDefault: followUpBehavior,
              canSteer,
            })}
            providers={providerStatuses}
            getModelDisabledReason={getModelDisabledReason}
            hasSoftwareKeyboard={hasSoftwareKeyboard}
            onSend={onSend}
          />
`),
  edit("limit-type", COMPOSER, "Take whether the thread's last turn ended at a usage limit.",
    "  bannerItems: readonly ComposerBannerStackItem[];\n", "after",
    "  kiroshiLimitReached?: boolean | undefined;\n"),
  edit("limit", VIEW, "Say whether the thread's last turn ended at a usage limit, which decides the stock notice.",
    "                                scrollToEndShown={showScrollToBottom && !isThreadFindActive}\n", "before",
    "                                kiroshiLimitReached={limitRecoveryRun !== null}\n"),
  edit("notice-import", VIEW, "Import what takes the stock notice away.",
    'import { heldComposerSendBannerItem } from "./chat/ComposerHeldSendBanner";\n', "after",
    'import { useLimitNoticeReplaced } from "../kiroshi/message-check/state";\n'),
  edit("notice-state", VIEW, "Know whether a plugin's choices stand in for the stock notice of a reached limit.",
    "  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);\n", "after",
    "  const kiroshiReplacesLimitNotice = useLimitNoticeReplaced(composerDraftTargetKey);\n"),
  edit("notice", VIEW, "Leave the stock notice out while a plugin's choices stand in for it.",
    "    const limitRecoveryItems = limitRecoveryBanner === null ? [] : [limitRecoveryBanner];\n", "replace",
    "    const limitRecoveryItems =\n      limitRecoveryBanner === null || kiroshiReplacesLimitNotice ? [] : [limitRecoveryBanner];\n"),
];
