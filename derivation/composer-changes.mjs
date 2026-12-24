// The stock composer's part of the `insertComposerText` host call. derivation/web/kiroshi/composer.ts
// holds the rest, and derivation/web/kiroshi/activation-react.ts gives it to contributions.
const edit = (id, anchor, text, reason, mode = "after") => ({
  id: `composer/${id}`,
  purpose: "runtime",
  kind: "edit",
  file: "apps/web/src/components/chat/ChatComposer.tsx",
  anchor,
  text,
  reason,
  mode,
});

export const composerEdits = [
  edit("import",
    'import { ComposerStashBadge } from "./ComposerStashBadge";\n',
    'import { withTrailingBoundary, type KiroshiComposerHandle } from "../../kiroshi/host/composer";\n',
    "Loads the type and spacing rule of the insert call from Kiroshi."),
  edit("handle-type",
    "export interface ChatComposerHandle {\n",
    "export interface ChatComposerHandle extends KiroshiComposerHandle {\n",
    "Adds the insert call to the handle the stock app already shares with views beside the composer.", "replace"),
  edit("insert",
    "  const insertComposerTextAtEndStable = useStableCallback(insertComposerTextAtEnd);\n",
    `  const insertComposerTextAtCursorStable = useStableCallback((text: string) => {
    const next = promptRef.current.charAt(readLiveComposerSelection().start);
    const inserted = insertComposerText(withTrailingBoundary(text, next), "cursor", {
      ensureLeadingBoundary: !/^\\s/.test(text),
    });
    if (inserted && isComposerCollapsedMobile) expandMobileComposer();
    return inserted;
  });
`,
    "Inserts through the stock cursor insertion, which refuses during dictation and keeps selected text."),
  edit("handle",
    "      insertTextAtEnd: insertComposerTextAtEndStable,\n",
    `      insertTextAtCursor: (text, thread) => {
        if (thread && (thread.environmentId !== environmentId || thread.threadId !== activeThreadId))
          return "other-thread";
        return insertComposerTextAtCursorStable(text) ? null : "not-accepting";
      },
`,
    "Refuses a thread other than the one this composer shows."),
  edit("handle-dependency",
    "      insertComposerTextStable,\n      insertComposerTextAtEndStable,\n",
    "      insertComposerTextAtCursorStable,\n",
    "Lists the callback with the stock handle's other dependencies."),
];
