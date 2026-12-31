import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { use, useRef, useState, type RefObject } from "react";
import { composerFloatingLayerProps } from "../../components/chat/composerEventScope";
import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import type { RegisteredContribution, ThreadScope } from "../frontend-extensions/index.ts";
import { insertComposerText, readComposerText, withTrailingBoundary } from "./composer.ts";
import { requestPopupFocus } from "./ComposerButtons.tsx";
import { iconMask } from "./composer-buttons.ts";
import { useVisibleContributions } from "./activation-react.ts";
import { Conversation } from "./ConversationPlaces.tsx";
import { ContributionView } from "./ThreadContributions.tsx";

interface Comment {
  textarea: RefObject<HTMLTextAreaElement | null>;
  update: (value: string) => void;
}

export function CiteButtons(props: Comment) {
  const scope = use(Conversation);
  const buttons = useVisibleContributions("cite-button");
  if (!scope || !buttons.length) return null;
  return (
    <div className="me-auto flex max-w-full flex-wrap items-center gap-2">
      {buttons.map((button) => <CiteButton key={button.qualifiedId} button={button} scope={scope} {...props} />)}
    </div>
  );
}

function CiteButton({ button, scope, textarea, update }: Comment & {
  button: RegisteredContribution<"cite-button">;
  scope: ThreadScope;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [focusRequest, setFocusRequest] = useState<ReturnType<typeof requestPopupFocus>>();
  // Like the main composer, keep the selected text and insert before it. The textarea retains
  // the selection while the picker has focus. Its own change handler updates the pending draft.
  const comment = {
    readSnapshot: () => ({ value: textarea.current!.value }),
    refuses: (thread?: ThreadScope["thread"]) => {
      if (!textarea.current) return "no-composer" as const;
      if (thread && (thread.threadId !== scope.thread.threadId || thread.environmentId !== scope.thread.environmentId)) return "other-thread" as const;
      return null;
    },
    insertTextAtCursor(text: string) {
      const input = textarea.current!;
      if (input.readOnly) return false;
      const cursor = input.selectionStart;
      const before = /^\s/.test(text) ? "" : leadingBoundary(input.value, cursor);
      input.setRangeText(before + withTrailingBoundary(text, input.value.charAt(cursor)), cursor, cursor, "end");
      update(input.value);
      input.focus();
      return true;
    },
  };
  return (
    <Popover open={open} onOpenChange={(next, details) => {
      if (!next && details.reason === "focus-out" && (details.event as FocusEvent).relatedTarget === textarea.current) {
        details.cancel();
        return;
      }
      if (next && trigger.current) setFocusRequest(requestPopupFocus(trigger.current));
      setOpen(next);
    }}>
      <SharedTooltipTrigger label={button.title} render={
        <PopoverTrigger render={<Button ref={trigger} type="button" variant="ghost" size="icon-xs" aria-label={button.title} />} />
      }>
        <span aria-hidden className="size-4 bg-current text-[var(--control-icon-color)] mask-contain mask-center mask-no-repeat sm:size-3.5"
          style={{ maskImage: iconMask(button.icon!) }} />
      </SharedTooltipTrigger>
      <PopoverPopup {...composerFloatingLayerProps} aria-label={button.title} side="top" align="start" padding="compact"
        initialFocus={false} finalFocus={() => textarea.current}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape" && !event.defaultPrevented) setOpen(false);
        }}
        onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); }}>
        {open ? (
          <ContributionView<"cite-button"> contribution={button} scope={scope} onClose={() => setOpen(false)}
            focusRequest={focusRequest}
            commentCalls={{
              readComposerText: (options) => readComposerText(comment, options),
              insertComposerText: (text, options) => insertComposerText(comment, text, options),
            }} />
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
