import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { createThreadDetailsWidgetScope, type RegisteredContribution, type ThreadScope } from "../frontend-extensions/index.ts";
import { useVisibleContributions } from "./activation-react.ts";
import { ContributionView } from "./ThreadContributions.tsx";

interface HoveredThread {
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
}

/** What plugins add below T3 Code's lines in the popup of a thread in the sidebar. */
export function HoverWidgets({ thread }: { thread: HoveredThread }) {
  const widgets = useVisibleContributions("thread-hover-widget");
  if (!widgets.length) return null;
  // One popup serves all rows. Another thread gets views of its own.
  return <Section key={`${thread.environmentId}/${thread.id}`} thread={thread} widgets={widgets} />;
}

function Section({ thread: { environmentId, id: threadId, projectId }, widgets }: { thread: HoveredThread; widgets: readonly RegisteredContribution<"thread-hover-widget">[] }) {
  const scope = useMemo(
    () => createThreadDetailsWidgetScope({ thread: { environmentId, threadId }, project: { environmentId, projectId }, isServerThread: true }),
    [environmentId, threadId, projectId],
  );
  const section = useRef<HTMLDivElement>(null);
  /** What the popup showed when it began to close. It fades out with a copy, because the views end at once. */
  const [closing, setClosing] = useState<readonly Node[] | null>(null);
  useLayoutEffect(() => {
    const node = section.current!;
    const popup = node.closest("[data-slot=tooltip-popup]");
    if (!popup) return;
    const changes = new MutationObserver(() => {
      const closed = popup.hasAttribute("data-closed");
      setClosing((copy) => (closed ? (copy ?? [...node.childNodes].map((child) => child.cloneNode(true))) : null));
    });
    changes.observe(popup, { attributes: true, attributeFilter: ["data-closed"] });
    return () => changes.disconnect();
  }, []);
  return (
    <div
      ref={section}
      data-kiroshi-hover-widgets=""
      // The line and the inset of T3 Code's list of pull requests. The card above ends with the space before the line.
      className="mx-1 min-w-0 text-xs text-muted-foreground has-[[data-kiroshi-filled]]:mb-2 has-[[data-kiroshi-filled]]:border-t has-[[data-kiroshi-filled]]:border-border/60 has-[[data-kiroshi-filled]]:pt-2 has-[[data-kiroshi-filled]]:pl-0.5"
    >
      {closing
        ? <div className="contents" ref={(node) => { node?.replaceChildren(...closing); }} />
        : widgets.map((widget) => <Widget key={widget.qualifiedId} widget={widget} scope={scope} />)}
    </div>
  );
}

function Widget({ widget, scope }: { widget: RegisteredContribution<"thread-hover-widget">; scope: ThreadScope }) {
  const content = useRef<HTMLDivElement>(null);
  const [filled, setFilled] = useState(false);
  // The view has mounted by now, so what a plugin knows already is in the first picture of the popup.
  useLayoutEffect(() => {
    const node = content.current!;
    const measure = () => setFilled(node.offsetHeight > 0);
    measure();
    return observeResize(node, measure);
  }, []);
  return (
    <div ref={content} data-kiroshi-filled={filled || undefined} className={cn("flow-root min-w-0", filled && "[[data-kiroshi-filled]~&]:mt-1.5")}>
      <ContributionView<"thread-hover-widget"> quiet contribution={widget} scope={scope} />
    </div>
  );
}
