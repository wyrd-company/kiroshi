// Each place lives in the stock row it extends. The shared scope follows the chat, including in pop-outs.
const edit = (id, file, anchor, text, reason, point, mode = "after") => ({
  id: `conversation/${id}`, file: `apps/web/src/components/${file}.tsx`, kind: "edit", anchor, text, reason, mode,
  ...(point ? { point, purpose: "extension-point", contractVersion: "1.4" } : { purpose: "runtime" }),
});
const load = (file, names, anchor) => edit(file.split("/").pop().toLowerCase(), file, anchor,
  `import { ${names} } from "~/kiroshi/host/ConversationPlaces";\n`, "Load the views for this row.");

export const conversationChanges = [
  edit("cite-import", "chat/AssistantCitationCommentEditor", 'import { ComposerDictationLevel } from "./ComposerSpeechButton";\n',
    'import { CiteButtons } from "~/kiroshi/host/CiteButtons";\n', "Load the buttons for the citation comment."),
  edit("cite", "chat/AssistantCitationCommentEditor", '      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">\n',
    '        {!confirmingDiscard && !speech.freezesEditor ? <CiteButtons textarea={textareaRef} update={updateComment} /> : null}\n',
    "Use the comment field while the person can edit it, outside dictation and discard confirmation.", "cite-button"),
  load("ChatView", "ConversationScope, AboveComposer, BelowComposer", 'import { ChildThreadApprovals } from "./chat/ChildThreadApprovals";\n'),
  edit("scope", "ChatView", "      {content}\n    </FileMetadataThreadProvider>",
    `      <ConversationScope environmentId={activeThread.environmentId} threadId={activeThread.id} projectId={activeThread.projectId} isServerThread={isServerThread} composerRef={composerRef}>
        {content}
      </ConversationScope>
    </FileMetadataThreadProvider>`, "Give the views in this chat its thread and its own composer.", null, "replace"),
  load("chat/TimelineAssistantRows", "MessageActions", 'import { MessageCopyButton } from "./MessageCopyButton";\n'),
  edit("assistant", "chat/TimelineAssistantRows", "      {!message.streaming && (\n        <SharedTooltipTrigger\n",
    '      <MessageActions role="assistant" messageId={message.id} text={message.text} />\n',
    "Place actions before the timestamp, including when the whole row moves below a tool.", "message-action", "before"),
  edit("other-assistant", "chat/TimelineAssistantRows", "        {row.showAssistantMeta ? (\n",
    '        {!row.showAssistantMeta && !row.assistantMetaBelow ? <MessageActions role="assistant" messageId={row.message.id} text={text} standalone /> : null}\n',
    "Give intermediate and streaming messages their own actions as the text grows.", "message-action", "before"),
  load("chat/TimelineUserMessageRow", "MessageActions", 'import { MessageCopyButton } from "./MessageCopyButton";\n'),
  edit("user", "chat/TimelineUserMessageRow",
    '            icon={LinkIcon}\n            variant="ghost"\n          />\n        )}\n',
    '        <MessageActions role="user" messageId={row.message.id} text={row.message.text} />\n',
    "Follow the person's copy actions in both layouts.", "message-action"),
  load("chat/PanelLayoutControls", "HeaderActions", 'import { useOwnerWindow } from "~/lib/ownerWindow";\n'),
  edit("header", "chat/PanelLayoutControls", "      {showThreadPanelControl ? threadPanelControl : null}\n",
    "      {showThreadPanelControl ? <HeaderActions /> : null}\n",
    "Follow the thread details toggle when panel controls split across two headers.", "thread-header", "before"),
  edit("title", "chat/ChatHeader", '        rightPanelOpen ? "pr-10" : "pr-24",\n',
    '        "mr-(--kiroshi-header-room)",\n', "Let the breadcrumb shrink by the measured width of the extra controls."),
  edit("above", "ChatView", "                      <ComposerSurface.Shell contextRow={showComposerContextStrip}>\n",
    "                      <AboveComposer />\n", "Show notices ahead of the card, outside its form and send checks.", "composer-above", "before"),
  edit("below", "ChatView", "                      </ComposerSurface.Shell>\n",
    "                      {!showComposerContextStrip ? <BelowComposer /> : null}\n", "Leave the stock strip off when the person has hidden it.", "composer-below"),
  load("BranchToolbar", "BelowSide", 'import { ComposerContextLabel } from "./ComposerContextLabel";\n'),
  edit("below-sides", "BranchToolbar", "      {offersRepositoryChoice ? (\n        <WorktreeRepositoriesControl\n",
    '      <BelowSide side="left" />\n      <BelowSide side="right" />\n',
    "Put both sides between workspace and branch, including in the compact layout.", "composer-below", "before"),
  edit("strip", "BranchToolbar", 'className={cn("gap-1 text-xs font-normal text-foreground/70 dark:text-muted-foreground")}',
    'className={cn("gap-1 text-xs font-normal text-foreground/70 dark:text-muted-foreground has-[[data-kiroshi-filled]]:flex-wrap has-[[data-kiroshi-filled]]:[&>.flex-1]:flex-initial")}',
    "Keep all controls reachable when the stock labels have already collapsed.", null, "replace"),
  edit("control", "chat/ComposerControl", "function composerControlClassName(size: ComposerControlSize, className?: string) {",
    "export ", "Use the same class builder as the neighbouring context controls.", null, "before"),
];
