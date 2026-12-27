// The stock composer's part of the `composer-button` extension point and of the `insertComposerText` and
// `readComposerText` host calls. derivation/web/kiroshi/ComposerButtons.tsx draws the buttons.
// derivation/web/kiroshi/composer.ts holds the rest of the calls, and derivation/web/kiroshi/activation-react.ts
// gives them to contributions.
const edit = (id, anchor, text, reason, mode = "after", file = "ChatComposer.tsx") => ({
  id: `composer/${id}`,
  ...(id === "buttons" ? { point: "composer-button", contractVersion: "1.2", purpose: "extension-point" } : { purpose: "runtime" }),
  kind: "edit",
  file: `apps/web/src/components/chat/${file}`,
  anchor,
  text,
  reason,
  mode,
});

export const composerEdits = [
  edit("import",
    'import { ComposerStashBadge } from "./ComposerStashBadge";\n',
    'import { withTrailingBoundary, type KiroshiComposerHandle } from "../../kiroshi/host/composer";\nimport { KiroshiComposerButtons } from "../../kiroshi/host/ComposerButtons";\n',
    "Loads the button region, and the type and spacing rule of the insert call, from Kiroshi."),
  edit("handle-type",
    "export interface ChatComposerHandle {\n",
    "export interface ChatComposerHandle extends KiroshiComposerHandle {\n",
    "Adds the plugin calls to the handle the stock app already shares with views beside the composer.", "replace"),
  edit("insert",
    "  const insertComposerTextAtEndStable = useStableCallback(insertComposerTextAtEnd);\n",
    `  const insertComposerTextAtCursorStable = useStableCallback((text: string) => {
    if (!canInsertComposerText) return false;
    const prompt = promptRef.current;
    const cursor = readLiveComposerSelection().start;
    const before = /^\\s/.test(text) ? "" : leadingBoundary(prompt, cursor);
    const inserted = before + withTrailingBoundary(text, prompt.charAt(cursor));
    // Expanding focuses the end of the prompt, so it goes first and the insertion places the cursor.
    if (isComposerCollapsedMobile) expandMobileComposer();
    return applyPromptReplacement(cursor, cursor, inserted);
  });
`,
    "Inserts at the cursor without replacing anything, and refuses when the stock insertion would."),
  edit("handle",
    "      insertTextAtEnd: insertComposerTextAtEndStable,\n",
    `      refuses: (thread) => {
        // From the editor, not the form: a dialog leaves the parents of a live status message unhidden.
        const editor = composerSurfaceRef.current?.querySelector('[data-testid="composer-editor"]');
        if (editor?.closest('[inert], [aria-hidden="true"]')) return "no-composer";
        if (thread && (thread.environmentId !== environmentId || thread.threadId !== activeThreadId))
          return "other-thread";
        return null;
      },
      insertTextAtCursor: insertComposerTextAtCursorStable,
`,
    "Refuses while Settings, a maximized panel or a dialog covers the composer, by the test the stock composer uses for its own controls, and refuses a thread it does not show."),
  edit("handle-dependency",
    "      insertComposerTextStable,\n      insertComposerTextAtEndStable,\n",
    "      insertComposerTextAtCursorStable,\n",
    "Lists the callback with the stock handle's other dependencies."),
  edit("buttons",
    '                {composerAttachButton ? <div className="me-2">{composerAttachButton}</div> : null}\n',
    `                <KiroshiComposerButtons
                  composerRef={composerRef}
                  environmentId={environmentId}
                  threadId={activeThreadId}
                  projectId={activeProjectId}
                />
`,
    "Shows plugin buttons after the stock attach button, in the room the stock controls leave."),
  // The stock check for events from the composer's own popups uses `instanceof`, which is false for an
  // element a plugin parses from HTML in a popped-out window. The composer would take a drop on it.
  ...[
    ["popup-import", 'import { useMediaQuery } from "../../hooks/useMediaQuery";\n', 'import { isElementOfAnyWindow } from "../../lib/ownerWindow";\n', "after"],
    ["popup-scope",
      "  return target instanceof Element && target.closest(COMPOSER_FLOATING_LAYER_SELECTOR) !== null;\n",
      "  return isElementOfAnyWindow(target) && target.closest(COMPOSER_FLOATING_LAYER_SELECTOR) !== null;\n", "replace"],
    ["popup-controls-scope",
      "    target instanceof Element &&\n    (target.closest('[data-chat-composer-resting-controls=\"true\"]') !== null ||\n",
      "    isElementOfAnyWindow(target) &&\n    (target.closest('[data-chat-composer-resting-controls=\"true\"]') !== null ||\n", "replace"],
  ].map(([id, anchor, text, mode]) =>
    edit(id, anchor, text, "Recognizes a plugin's popup content in a popped-out window as part of the composer's popups.", mode, "composerEventScope.ts")),
];
