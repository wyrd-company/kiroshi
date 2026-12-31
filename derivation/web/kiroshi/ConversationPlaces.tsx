import { createContext, use, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ComposerHandleContext, type ComposerHandleRef } from "../../composerHandleContext";
import { ComposerBanner } from "../../components/chat/ComposerBanner";
import { ComposerSurface } from "../../components/chat/ComposerSurface";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { createComposerButtonScope, createMessageActionScope, type ExtensionPointId, type MessageActionScope, type ThreadScope } from "../frontend-extensions/index.ts";
import { useKiroshiActivationState } from "./activation-react.ts";
import { useKiroshiRegistry } from "./registry.ts";
import { ContributionView } from "./ThreadContributions.tsx";

export const Conversation = createContext<ThreadScope | null>(null);

export function ConversationScope({ environmentId, threadId, projectId, isServerThread, composerRef, children }: {
  environmentId: string;
  threadId: string;
  projectId: string | null;
  isServerThread: boolean;
  composerRef: ComposerHandleRef;
  children: ReactNode;
}) {
  const scope = useMemo(() => createComposerButtonScope({
    thread: { environmentId, threadId },
    project: projectId === null ? null : { environmentId, projectId },
    isServerThread,
  }), [environmentId, threadId, projectId, isServerThread]);
  return <Conversation value={scope}><ComposerHandleContext value={composerRef}>{children}</ComposerHandleContext></Conversation>;
}

export function usePlaces<P extends ExtensionPointId>(point: P) {
  const all = useKiroshiRegistry().contributions(point);
  const { hiddenContributions } = useKiroshiActivationState();
  return useMemo(() => all.filter((item) => !item.startsHidden && !hiddenContributions.includes(item.qualifiedId)), [all, hiddenContributions]);
}

// A mount can start empty and change its mind, including inside a shadow root.
// Keep measuring it while it takes no space in the row.
function Place({ children, bottom = false, strip = false, block = false }: { children: ReactNode; bottom?: boolean; strip?: boolean; block?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [filled, setFilled] = useState(false);
  const [plainText, setPlainText] = useState<string | null>(null);
  const [label, setLabel] = useState<string | null>(null);
  useLayoutEffect(() => {
    const node = ref.current!;
    const update = () => {
      setLabel(node.querySelector<HTMLElement>("[data-kiroshi-action]")?.ariaLabel ?? null);
      // Only shorten a bare status string. The plugin owns layout inside custom controls.
      if (strip) {
        const mount = node.querySelector("[data-kiroshi-contribution]");
        setPlainText(mount && !mount.childElementCount ? mount.textContent || null : null);
      }
    };
    const changes = new MutationObserver(update);
    changes.observe(node, { subtree: true, childList: true, characterData: strip, attributes: true, attributeFilter: ["aria-label"] });
    update();
    setFilled(node.getBoundingClientRect().height > 0);
    const stop = observeResize(node, ([entry]) => setFilled(entry!.contentRect.height > 0));
    return () => { stop(); changes.disconnect(); };
  }, [strip]);
  return (
    <SharedTooltipTrigger
      label={label ?? plainText}
      disabled={!label && !plainText}
      side={bottom ? "bottom" : "top"}
      render={<div ref={ref} data-kiroshi-filled={filled || undefined}
        className={cn(
          "min-w-0 max-w-full [overflow-wrap:anywhere] [&>div]:min-w-0",
          block ? "w-full" : "flex items-center",
          !block && (plainText ? "max-w-[min(15rem,45vw)] [&>div]:truncate" : "[&>div]:flex"),
          !filled && "invisible absolute",
        )} />}
    >
      {children}
    </SharedTooltipTrigger>
  );
}

export function MessageActions({ role, messageId, text, standalone }: MessageActionScope["message"] & { standalone?: boolean }) {
  const chat = use(Conversation);
  const actions = usePlaces("message-action");
  const scope = useMemo(() => chat && createMessageActionScope({ thread: chat.thread, message: { role, messageId, text } }), [chat, role, messageId, text]);
  if (!scope || !actions.length) return null;
  const items = actions.map((action) => (
    <Place key={action.qualifiedId}>
      <ContributionView<"message-action"> quiet contribution={action} scope={scope} />
    </Place>
  ));
  return standalone
    ? <div className="flex flex-wrap items-center gap-2 has-[[data-kiroshi-filled]]:mt-1.5 opacity-0 has-[[aria-describedby]]:opacity-100 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100">{items}</div>
    : items;
}

export function HeaderActions() {
  const scope = use(Conversation);
  const actions = usePlaces("thread-header");
  const row = useRef<HTMLDivElement>(null);
  const mounted = Boolean(scope && actions.length);
  useLayoutEffect(() => {
    const node = row.current;
    const header = node?.closest<HTMLElement>("[data-chat-header]");
    if (!node || !header) return;
    const stop = observeResize(node, ([entry]) => {
      const width = entry!.contentRect.width;
      const gap = parseFloat(getComputedStyle(node).columnGap);
      header.style.setProperty("--kiroshi-header-room", (width ? width + gap : 0) + "px");
    });
    return () => { stop(); header.style.removeProperty("--kiroshi-header-room"); };
  }, [mounted]);
  if (!scope || !actions.length) return null;
  return (
    <div ref={row} className="flex max-w-[20vw] items-center gap-1 overflow-x-auto [&>div]:shrink-0 [scrollbar-width:none] not-has-[[data-kiroshi-filled]]:absolute">
      {actions.map((action) => (
        <Place key={action.qualifiedId} bottom>
          <ContributionView<"thread-header"> quiet contribution={action} scope={scope} />
        </Place>
      ))}
    </div>
  );
}

export function AboveComposer() {
  const scope = use(Conversation);
  const views = usePlaces("composer-above");
  if (!scope || !views.length) return null;
  return (
    <div className="pointer-events-auto relative mx-auto max-w-(--chat-content-max-width) text-sm">
      {views.map((view) => (
        <ComposerBanner.Root key={view.qualifiedId} detached className="mb-1 max-h-[25dvh] overflow-auto px-3 not-has-[[data-kiroshi-filled]]:absolute not-has-[[data-kiroshi-filled]]:invisible">
          <Place block><ContributionView<"composer-above"> quiet contribution={view} scope={scope} /></Place>
        </ComposerBanner.Root>
      ))}
    </div>
  );
}

export function BelowSide({ side }: { side: "left" | "right" }) {
  const scope = use(Conversation);
  const views = usePlaces("composer-below").filter((view) => view.side === side);
  if (!scope || !views.length) return null;
  return (
    <div className={cn("flex max-w-full flex-wrap items-center gap-1 not-has-[[data-kiroshi-filled]]:absolute", side === "right" ? "ms-auto" : "me-auto")}>
      {views.map((view) => (
        <Place key={view.qualifiedId} strip>
          <ContributionView<"composer-below"> quiet contribution={view} scope={scope} />
        </Place>
      ))}
    </div>
  );
}

/** A conversation can have no stock context strip, even on a server thread. */
export function BelowComposer() {
  if (!usePlaces("composer-below").length) return null;
  return (
    <ComposerSurface.ContextStrip className="pointer-events-auto mx-auto max-w-(--chat-content-max-width) flex-wrap gap-1 text-xs font-normal text-foreground/70 dark:text-muted-foreground not-has-[[data-kiroshi-filled]]:absolute not-has-[[data-kiroshi-filled]]:invisible">
      <BelowSide side="left" />
      <BelowSide side="right" />
    </ComposerSurface.ContextStrip>
  );
}
