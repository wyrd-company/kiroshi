// The stock composer's part of the `message-check` extension point. derivation/web/message-check/send.ts
// asks the plugins and keeps the draft, derivation/web/message-check/delivery.ts says which turn a message
// goes to, and derivation/web/message-check/MessageChecks.tsx draws the choices.
const CHAT = "apps/web/src/components/chat/";
const SEND = `${CHAT}useComposerSend.ts`;
const MODELS = `${CHAT}useMultipleModelSend.ts`;
const FANOUT = `${CHAT}chatViewSend.ts`;
const SIDE = `${CHAT}useSideChat.ts`;
const HELD = `${CHAT}preparingComposerImages.ts`;
const COMPOSER = `${CHAT}ChatComposer.tsx`;
const COMMENT = `${CHAT}AssistantCitationCommentEditor.tsx`;
const ACTIONS = "apps/web/src/components/composerContextActions.ts";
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
    'import { AFTER_WAITING, deliveryOf, messagesAreChecked, turnInProgress } from "../../kiroshi/message-check/delivery";\nimport { checkBeforeSend, planMessage, runSend, type ChosenSend, type PlannedMessage, type SendRun } from "../../kiroshi/message-check/send";\nimport { readSideChatTry } from "./useSideChat";\nimport { fanoutRetryKey } from "./chatViewSend";\n'),
  edit("send-run", SEND, "Know the turn in progress when the person presses, and what becomes of the message.",
    "  const onSend = async (\n", "replace",
    `  const kiroshiTurn = () =>
    activeThread && isServerThread
      ? turnInProgress({ environmentId, threadId: activeThread.id })
      : null;
  const kiroshiSend = async (
    kiroshi: SendRun,
`),
  edit("send-press", SEND, "Run the stock send for one press. Whatever ends it, the message has one outcome.",
    "  const onSendLatest = useStableCallback(onSend);\n", "before",
    `  type KiroshiSendInput = typeof kiroshiSend extends (run: SendRun, ...input: infer Input) => unknown
    ? Input
    : never;
  const onSend = (...input: KiroshiSendInput) =>
    runSend(kiroshiTurn(), input[5], (run) => kiroshiSend(run, ...input));
`),
  edit("send-argument", SEND, "Take the send that a plugin's choice began.",
    "    detachedOverride?: {\n      readonly prompt: string;\n      readonly sendContext: ReturnType<NonNullable<ComposerHandleRef[\"current\"]>[\"getSendContext\"]>;\n    },\n", "after",
    "    kiroshiChosen?: ChosenSend,\n"),
  edit("send-asks", SEND, "Say once what the check needs from the stock send.",
    "    const heldForImages = directAnnotation ? null : holdComposerSend(composerDraftTarget);\n", "before",
    `    /** Whether the message waited for a check or for the person, who sent it to the turn they saw. */
    let kiroshiWaited = kiroshiChosen !== undefined;
    const checkMessages = (
      input: Pick<Parameters<typeof checkBeforeSend>[0], "messages" | "delivery" | "isServerThread" | "usesComposerModel">,
    ) => {
      const checking = checkBeforeSend({
        ...input,
        draftTarget: composerDraftTarget,
        routeThreadKey,
        writtenIn: { environmentId, threadId: activeThread.id },
        projectId: activeThread.projectId,
        submissionIntent,
        approvalIds: sendCtx?.shownPendingApprovalIds ?? [],
        run: kiroshi,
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
      kiroshiWaited = true;
      sendInFlightRef.current = true;
      return checking.finally(() => {
        sendInFlightRef.current = false;
      });
    };
`),
  edit("side-chat", SEND, "Check a side chat's first message, for the thread T3 Code sends it to. Text that stands in a question's answer is no draft that could be kept.",
    "      const sendsDraft = hasSendableContent && !sendCtx.answeringPendingUserInput;\n", "after",
    `      const kiroshiSide =
        sendsDraft && (kiroshiChosen || messagesAreChecked())
          ? planMessage(
              kiroshiChosen?.messages[0],
              sendCtx.selectedModelSelection,
              readSideChatTry(scopeThreadRef(environmentId, activeThread.id), {
                attachments: snapshot.attachments,
                draftAttachments: snapshot.attachments.map((attachment) =>
                  attachment.type === "image"
                    ? { id: composerImageDedupKey(attachment) }
                    : attachment,
                ),
                ...withMessageContext({
                  text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
                  context: buildMessageContext({
                    ...snapshot,
                    attachments: snapshot.attachments.map((attachment) => ({
                      attachment,
                      attachmentId: attachment.id,
                    })),
                  }),
                }),
              }),
            )
          : undefined;
      if (kiroshiSide) {
        const checking = checkMessages({
          messages: [kiroshiSide],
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
          ...(kiroshiSide && kiroshiWaited ? { kiroshi: kiroshiSide } : {}),
        });
      }).finally(() => {
`),
  edit("side-chat-sent", SEND, "Say that the side chat has the message.",
    '      const startedOk = started._tag === "Success" && started.value;\n', "after",
    '      if (startedOk) kiroshi.settle("sent");\n'),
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
        : multipleTargets.map((target, index) => {
            const triedThreadId = draftSendState(routeThreadKey).uncertainSubmissions.current.get(
              fanoutRetryKey(
                routeThreadKey,
                target.selection,
                messageTextForSend,
                outgoingMessageContext,
              ),
            );
            return planMessage(
              kiroshiChosen?.messages[index],
              target.selection,
              triedThreadId === undefined ? null : { threadId: triedThreadId, onlyConfirms: true },
            );
          });
    if (approvalFeedbackTarget === undefined) {
      const checking = checkMessages({
        messages: kiroshiMessages,
        delivery:
          multipleModelSelections === null
            ? deliveryOf(turnDispatchMode, kiroshi.turn, kiroshiTurn())
            : "new-turn",
        isServerThread: isServerThread && multipleModelSelections === null,
        usesComposerModel: multipleModelSelections === null,
      });
      if (checking !== null && !(await checking)) return;
    } else if (kiroshiChosen) return;

`),
  edit("models-ids", SEND, "Give each model's thread the IDs the check got.",
    "        targets: multipleTargets,\n", "after",
    "        kiroshiMessages,\n        kiroshiSettle: kiroshi.settle,\n"),
  edit("mode", SEND, "Never let a message that waited join a turn that began meanwhile.",
    "          dispatchMode: turnDispatchMode,\n", "replace",
    "          dispatchMode: kiroshiWaited ? AFTER_WAITING : turnDispatchMode,\n"),
  edit("sent", SEND, "Say that T3 Code has the message.",
    "        turnStartSucceeded = true;\n", "after",
    '        kiroshi.settle("sent");\n'),
  edit("send-chosen", SEND, "Send what a person chose as it is: the server was settled when they first sent it.",
    "    toastManager.close(notSentToastId);\n", "after",
    "    if (args[5]) return onSend(...args);\n"),
  edit("models-import", MODELS, "Import the type of the planned messages.",
    'import type { useLocalDispatchState } from "./useLocalDispatchState";\n', "after",
    'import type { PlannedMessage, SendRun } from "../../kiroshi/message-check/send";\nimport { fanoutRetryKey } from "./chatViewSend";\n'),
  edit("models-argument", MODELS, "Take the IDs the check got.",
    "    targets,\n    sendSnapshot,\n", "replace",
    "    targets,\n    kiroshiMessages,\n    kiroshiSettle,\n    sendSnapshot,\n"),
  edit("models-type", MODELS, "Take the IDs the check got.",
    "    readonly targets: ReadonlyArray<MultipleModelTarget>;\n", "after",
    '    readonly kiroshiMessages: ReadonlyArray<PlannedMessage>;\n    readonly kiroshiSettle: SendRun["settle"];\n'),
  edit("models-target", MODELS, "Know which planned message a target is.",
    "        targets.map(async (target) => {\n          const started = await startFanoutThread({\n", "replace",
    "        targets.map(async (target, index) => {\n          const planned = kiroshiMessages[index];\n          const started = await startFanoutThread({\n            kiroshiThreadId: planned?.threadId,\n"),
  edit("models-message", MODELS, "Send the message with the ID the check got.",
    "                    messageId: newMessageId(),\n", "replace",
    "                    messageId: planned?.messageId ?? newMessageId(),\n"),
  edit("models-sent", MODELS, "Say that a model's thread has its message.",
    "          if (started) startedCount += 1;\n", "before",
    '          if (started && planned) kiroshiSettle("sent", planned.messageId);\n'),
  edit("models-retry", MODELS, "Name a try the same way here and before the check.",
    `            retryKey: JSON.stringify([
              routeThreadKey,
              target.selection.instanceId,
              target.selection.model,
              sendSnapshot.messageText,
              // Context IDs survive draft restoration and attachment re-uploads.
              context?.records.map((record) => record.contextId) ?? [],
            ]),
`, "replace",
    `            retryKey: fanoutRetryKey(
              routeThreadKey,
              target.selection,
              sendSnapshot.messageText,
              context,
            ),
`),
  edit("models-retry-key", FANOUT, "Name a try, so that a check is not asked about a message that T3 Code will not send again.",
    `/**
 * Starts one thread of a multiple-model send.`, "before",
    `/** Context IDs survive draft restoration and attachment re-uploads. */
export const fanoutRetryKey = (
  routeThreadKey: string,
  selection: Pick<ModelSelection, "instanceId" | "model">,
  messageText: string,
  context: { readonly records: ReadonlyArray<{ readonly contextId: string }> } | undefined,
): string =>
  JSON.stringify([
    routeThreadKey,
    selection.instanceId,
    selection.model,
    messageText,
    context?.records.map((record) => record.contextId) ?? [],
  ]);

`),
  edit("models-thread-type", FANOUT, "Take the ID the check got for the thread.",
    "  readonly start: (threadId: ThreadId) => Promise<AtomCommandResult<unknown, unknown>>;\n", "before",
    "  readonly kiroshiThreadId?: ThreadId | undefined;\n"),
  edit("models-thread", FANOUT, "Begin the thread with the ID the check got.",
    "  const targetThreadId = uncertainThreadId ?? newThreadId();\n", "replace",
    "  const targetThreadId = uncertainThreadId ?? input.kiroshiThreadId ?? newThreadId();\n"),
  edit("side-chat-import", SIDE, "Import the type of the planned message.",
    'import { useOrchestrationCommand } from "../../state/use-orchestration-command";\n', "after",
    'import { AFTER_WAITING } from "../../kiroshi/message-check/delivery";\nimport type { EarlierTry, PlannedMessage } from "../../kiroshi/message-check/send";\n'),
  edit("side-chat-type", SIDE, "Take the IDs the check got.",
    "  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;\n};\n", "replace",
    "  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;\n  readonly kiroshi?: PlannedMessage;\n};\n"),
  edit("side-chat-model", SIDE, "Use the model of a choice.",
    "    const { runtimeMode, modelSelection } = input.readSettings();\n", "replace",
    "    const { runtimeMode, modelSelection: stockModelSelection } = input.readSettings();\n    const modelSelection = message?.kiroshi?.selection ?? stockModelSelection;\n"),
  edit("side-chat-thread", SIDE, "Begin the side chat with the ID the check got.",
    "      targetThreadId: newThreadId(),\n", "replace",
    "      targetThreadId: message?.kiroshi?.threadId ?? newThreadId(),\n"),
  edit("side-chat-started", SIDE, "Leave a checked message in the composer when its side chat turns out to be in use. T3 Code learns that only here, and would go on with another thread.",
    "    if (reused !== null && sideChatHasStarted(sideChat)) {\n", "after",
    `      if (message?.kiroshi) {
        input.onError(m(msg("The side chat is no longer available.")));
        return false;
      }
`),
  edit("side-chat-try", SIDE, "Say which thread an earlier try began, before the message is checked.",
    "/** What a new side chat starts with: a message it sends, or a prompt left unsent in its composer. */\n", "before",
    `/** The try of this message, or of a side chat without one, whose answer T3 Code never got. */
export function readSideChatTry(
  threadRef: ScopedThreadRef,
  message: Omit<SideChatMessage, "titleSeed">,
): EarlierTry | null {
  const tried = unconfirmedForks.readReusable(
    threadRef,
    (threadId) => readThreadShell(scopeThreadRef(threadRef.environmentId, threadId)),
    sideChatTurnKey(message),
  );
  return tried && { threadId: tried.targetThreadId, onlyConfirms: tried.messageId !== undefined };
}

`),
  edit("side-chat-wire", SIDE, "Keep the planned message out of what is sent.",
    "      const { titleSeed, draftAttachments: _draftAttachments, ...turnMessage } = message;\n", "replace",
    "      const { titleSeed, draftAttachments: _draftAttachments, kiroshi, ...turnMessage } = message;\n"),
  edit("side-chat-id", SIDE, "Send the message with the ID the check got.",
    "      const messageId = newMessageId();\n", "replace",
    "      const messageId = kiroshi?.messageId ?? newMessageId();\n"),
  edit("side-chat-mode", SIDE, "Never let a message that waited join a turn that another client began in this side chat.",
    "          resendAfterSocketLoss: false,\n", "before",
    '          ...(kiroshi ? { dispatchMode: AFTER_WAITING } : {}),\n'),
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
    'import { KiroshiMessageChecks } from "../../kiroshi/message-check/MessageChecks";\nimport { modeOfComment, whileDictating } from "../../kiroshi/message-check/delivery";\nimport type { ChosenSend } from "../../kiroshi/message-check/send";\nimport { endAskedMessage, useMessageBeingChecked } from "../../kiroshi/message-check/state";\n'),
  edit("composer-send-type", COMPOSER, "Let a choice send the message it was made for.",
    "  onSend: (\n    e?: { preventDefault: () => void },\n    dispatchMode?: ComposerDispatchMode,\n    submissionIntent?: ComposerSubmissionIntent,\n  ) => void;\n", "replace",
    "  onSend: (\n    e?: { preventDefault: () => void },\n    dispatchMode?: ComposerDispatchMode,\n    submissionIntent?: ComposerSubmissionIntent,\n    directAnnotation?: undefined,\n    detachedOverride?: undefined,\n    kiroshiChosen?: ChosenSend,\n  ) => void;\n"),
  edit("composer-dictating", COMPOSER, "Remember the turn that a message was sent to while it is still being dictated.",
    "      const capturedSubmissionTarget = submissionTarget;\n", "after",
    "      const kiroshiMode = kiroshiDictates();\n"),
  edit("composer-dictates", COMPOSER, "Read the turn in progress for a message, or a comment that is sent with one, that is still being dictated.",
    "  const composerContextActionsBase = {\n", "before",
    `  const kiroshiDictates = () =>
    whileDictating(
      routeKind === "server" && activeThreadId ? { environmentId, threadId: activeThreadId } : null,
    );
`),
  edit("composer-comment", COMPOSER, "Give the editor of a comment on a quoted answer the turn it is sent to.",
    "    projectId: activeProjectId ?? undefined,\n    openFile: (fileId: string) => {\n", "replace",
    "    projectId: activeProjectId ?? undefined,\n    kiroshiDictates,\n    openFile: (fileId: string) => {\n"),
  edit("composer-comment-send", COMPOSER, "Never let a message with a dictated comment join a turn that began meanwhile.",
    `  const submitCitationAndSend = () => {
    return submitComposer(
      undefined,
      resolveComposerDispatchMode({
        running: phase === "running" || phase === "connecting",
        alternateModifier: false,
        activeTurnDefault: followUpBehavior,
        canSteer,
      }),
    );
`, "replace",
    `  const submitCitationAndSend = () => {
    return submitComposer(
      undefined,
      modeOfComment(
        resolveComposerDispatchMode({
          running: phase === "running" || phase === "connecting",
          alternateModifier: false,
          activeTurnDefault: followUpBehavior,
          canSteer,
        }),
      ),
    );
`),
  edit("comment-actions-import", ACTIONS, "Import the type of what keeps a comment's turn.",
    'import { createContext, type MouseEvent } from "react";\n', "after",
    '\nimport type { ModeOnceWritten } from "../kiroshi/message-check/delivery";\n'),
  edit("comment-actions", ACTIONS, "Pass what keeps the turn that a comment is sent to.",
    "  projectId?: ProjectId | undefined;\n", "after",
    "  kiroshiDictates?: () => ModeOnceWritten;\n"),
  edit("comment-import", COMMENT, "Import what keeps a comment's turn.",
    'import { ComposerContextActionsContext } from "../composerContextActions";\n', "after",
    'import { sendComment } from "../../kiroshi/message-check/delivery";\n'),
  edit("comment-context", COMMENT, "Read what keeps the turn that the comment is sent to.",
    "  const { environmentId, projectId } = use(ComposerContextActionsContext);\n", "replace",
    "  const { environmentId, projectId, kiroshiDictates } = use(ComposerContextActionsContext);\n"),
  edit("comment-press", COMMENT, "Remember the turn when the person presses Send, before the last words are there.",
    "  const submitAndSend = () => {\n", "after",
    "    const kiroshiMode = kiroshiDictates?.();\n"),
  edit("comment-send", COMMENT, "Send the message to the turn the person sent it to.",
    "        (onSubmitAndSend ?? onSubmit)(text);\n", "replace",
    "        sendComment(kiroshiMode, () => (onSubmitAndSend ?? onSubmit)(text));\n"),
  edit("composer-dictated", COMPOSER, "Never let a dictated message join a turn that began meanwhile.",
    "          submitComposerRef.current(dispatchMode, sendIntent, { afterDictation: true });\n", "replace",
    "          submitComposerRef.current(kiroshiMode(dispatchMode), sendIntent, { afterDictation: true });\n"),
  edit("composer-dictated-elsewhere", COMPOSER, "Never let a dictated message join a turn that began meanwhile, after the person left the thread.",
    "            capturedDetachedSend(sendEvent, resolvedDispatchMode, sendIntent, undefined, {\n", "replace",
    "            capturedDetachedSend(sendEvent, kiroshiMode(resolvedDispatchMode), sendIntent, undefined, {\n"),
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
