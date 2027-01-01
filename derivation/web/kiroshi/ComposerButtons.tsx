// The `composer-button` extension point: plugin buttons beside the stock attach button, a Kiroshi
// menu for those that do not fit, and the one popup they open.
import type { ProjectId, ThreadId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";

import { ComposerHandleContext, type ComposerHandleRef } from "../../composerHandleContext";
import { composerFloatingLayerProps, isInsideComposerFloatingLayer } from "../../components/chat/composerEventScope";
import { measureRestingComposerControls } from "../../components/chat/restingComposerControlsMeasurement";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { Popover, PopoverPopup } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { observeResize } from "../../lib/observeResize";
import { isElementOfAnyWindow } from "../../lib/ownerWindow";
import { useThreadShell } from "../../state/entities";
import { compareContributions, createComposerButtonScope, type ComposerButtonScope, type RegisteredContribution } from "../frontend-extensions/index.ts";
import type { SuspendedContributionNotice } from "./activation.ts";
import { useContributionVisibility, useSuspendedContributions, useVisibleContributions } from "./activation-react.ts";
import { iconMask, visibleComposerButtons, type ComposerButtonWidths } from "./composer-buttons.ts";
import { KiroshiMark } from "./identity.tsx";
import type { PanelFocusRequest } from "./panel-focus.ts";
import { ContributionView, unavailableText } from "./ThreadContributions.tsx";

const CONTROLS = '[data-chat-composer-footer-controls="true"]';
/** The parts of the stock controls whose size can change on its own, as the stock layout observes them. */
const CONTROL_PARTS = "[data-resting-block], [data-composer-control-label], [data-chat-provider-model-picker-label]";

/** Keeps an event in the popup. React would carry it on to the composer's form and the chat around it. */
const keep = (event: SyntheticEvent) => event.stopPropagation();

type FocusRequest = Pick<PanelFocusRequest, "take" | "cancel">;

type ComposerButton = RegisteredContribution<"composer-button"> | SuspendedContributionNotice;

/** One opening focuses the plugin's content once, unless the user has moved focus elsewhere by then. */
export function requestPopupFocus(region: HTMLElement): FocusRequest {
  let pending = true;
  return {
    cancel() {
      pending = false;
    },
    take() {
      const active = region.ownerDocument.activeElement;
      const take = pending && (active === region.ownerDocument.body || region.contains(active) || isInsideComposerFloatingLayer(active));
      pending = false;
      return take;
    },
  };
}

const pixels = (value: string) => Number.parseFloat(value) || 0;

function measure(region: HTMLElement, controls: HTMLElement): ComposerButtonWidths | null {
  const stock = measureRestingComposerControls(controls);
  const button = region.querySelector("button");
  if (!stock || !button) return null;
  const style = getComputedStyle(region);
  const margins = pixels(style.marginInlineStart) + pixels(style.marginInlineEnd);
  return {
    controls: controls.clientWidth,
    controlsNatural: stock.naturalFixedWidth + stock.blockWidths.reduce((sum, width) => sum + stock.gap + width, 0),
    region: region.getBoundingClientRect().width + margins,
    button: button.getBoundingClientRect().width,
    gap: pixels(style.columnGap),
    margins,
  };
}

/** How many of `count` buttons fit in the room the stock controls leave at their full size. */
function useVisibleButtons(region: HTMLElement | null, count: number): number {
  const [visible, setVisible] = useState(0);
  useLayoutEffect(() => {
    const controls = region?.parentElement?.querySelector<HTMLElement>(CONTROLS);
    if (!region || !controls) return;
    const update = () => setVisible(visibleComposerButtons(count, measure(region, controls)));
    let stopObserving = () => {};
    const observe = () => {
      stopObserving();
      stopObserving = observeResize([region, controls, ...controls.querySelectorAll<HTMLElement>(CONTROL_PARTS)], update);
      update();
    };
    observe();
    const mutations = new MutationObserver(observe);
    mutations.observe(controls, { childList: true, subtree: true, characterData: true });
    return () => {
      stopObserving();
      mutations.disconnect();
    };
  }, [region, count]);
  // A change in the number of buttons renders once before the measurement catches up.
  return count === 1 ? 1 : Math.min(count, visible);
}

function ContributionIcon({ icon }: { icon: string | undefined }) {
  const mask = icon === undefined ? undefined : iconMask(icon);
  return (
    <span
      aria-hidden
      className="size-4.5 shrink-0 bg-(--control-icon-color,currentColor) mask-contain mask-center mask-no-repeat sm:size-4"
      style={{ maskImage: mask }}
    />
  );
}

export function KiroshiComposerButtons({
  composerRef,
  environmentId,
  threadId,
  projectId,
}: {
  composerRef: ComposerHandleRef;
  environmentId: EnvironmentId;
  threadId: ThreadId | null;
  projectId: ProjectId | null;
}) {
  const contributions = useVisibleContributions("composer-button");
  const visible = useContributionVisibility();
  // A plugin that is paused comes back by itself. One that is turned off leaves like everything else of it.
  const suspended = useSuspendedContributions("composer-button").filter((button) => button.reason !== "plugin-disabled" && visible(button));
  if (threadId === null || contributions.length + suspended.length === 0) return null;
  return (
    <ComposerButtonRegion
      buttons={[...contributions, ...suspended].sort(compareContributions)}
      composerRef={composerRef}
      environmentId={environmentId}
      threadId={threadId}
      projectId={projectId}
    />
  );
}

function ComposerButtonRegion({
  buttons,
  composerRef,
  environmentId,
  threadId,
  projectId,
}: {
  buttons: readonly ComposerButton[];
  composerRef: ComposerHandleRef;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId | null;
}) {
  const [region, setRegion] = useState<HTMLDivElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  /** Whether the Kiroshi menu closed because the user chose an item, whose popup takes the focus. */
  const chosen = useRef(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [focusRequest, setFocusRequest] = useState<FocusRequest>();
  const threadRef = useMemo(() => ({ environmentId, threadId }), [environmentId, threadId]);
  const isServerThread = useThreadShell(threadRef) !== null;
  const scope = useMemo(
    () => createComposerButtonScope({ thread: threadRef, project: projectId === null ? null : { environmentId, projectId }, isServerThread }),
    [threadRef, environmentId, projectId, isServerThread],
  );
  const visible = useVisibleButtons(region, buttons.length);
  const overflow = buttons.slice(visible);
  const open = buttons.find((button) => button.qualifiedId === openId) ?? null;

  // The control that stands for the open contribution: its own button, or the Kiroshi menu. It can
  // change while the popup is open, and the popup needs it once more to return focus as it closes.
  useLayoutEffect(() => {
    if (!region || openId === null) return;
    setAnchor(region.querySelector(`[data-kiroshi-composer-button="${openId}"]`) ?? region.querySelector("[data-kiroshi-composer-menu]"));
  }, [region, openId, visible]);
  const show = (id: string) => {
    setOpenId(id);
    if (region) setFocusRequest(requestPopupFocus(region));
  };

  // An insert focuses the message in the next frame. Closing in the frame's next callback lets a plugin
  // that inserts and closes at once leave the focus there.
  const close = () => window.requestAnimationFrame(() => setOpenId(null));

  return (
    <div ref={setRegion} className="me-2 flex shrink-0 items-center gap-1" data-kiroshi-composer-buttons="">
      {buttons.slice(0, visible).map((button) => (
        <SharedTooltipTrigger
          key={button.qualifiedId}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={button.title}
              aria-haspopup="dialog"
              aria-expanded={openId === button.qualifiedId}
              data-kiroshi-composer-button={button.qualifiedId}
              onClick={() => (openId === button.qualifiedId ? setOpenId(null) : show(button.qualifiedId))}
            />
          }
          label={button.title}
        >
          <ContributionIcon icon={button.icon} />
        </SharedTooltipTrigger>
      ))}
      {overflow.length > 0 ? (
        <Menu
          onOpenChange={(menuOpen) => {
            if (!menuOpen) return;
            chosen.current = false;
            setOpenId(null);
          }}
        >
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={<Button type="button" variant="ghost" size="icon-sm" aria-label="Kiroshi plugins" data-kiroshi-composer-menu="" />}
              />
            }
            label="Kiroshi plugins"
          >
            <KiroshiMark />
          </SharedTooltipTrigger>
          <MenuPopup align="start" {...composerFloatingLayerProps} finalFocus={() => !chosen.current}>
            {overflow.map((button) => (
              <MenuItem
                key={button.qualifiedId}
                onClick={() => {
                  chosen.current = true;
                  show(button.qualifiedId);
                }}
              >
                <ContributionIcon icon={button.icon} />
                {button.title}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : null}
      <Popover
        open={open !== null}
        onOpenChange={(next, details) => {
          if (next) return;
          // Pressing or tabbing to the region's own controls is theirs to handle, and an insert moves
          // focus to the message without ending the popup.
          const event = details.event;
          const to = /^(focus|blur)/.test(event.type) ? (event as FocusEvent).relatedTarget : event.target;
          if (
            isElementOfAnyWindow(to) &&
            (region?.contains(to) || (details.reason === "focus-out" && to.closest('[data-testid="composer-editor"]')))
          ) {
            details.cancel();
            return;
          }
          setOpenId(null);
        }}
      >
        <PopoverPopup
          ref={popup}
          anchor={anchor}
          side="top"
          align="start"
          padding="compact"
          aria-label={open?.title}
          data-kiroshi-composer-popup={openId ?? ""}
          initialFocus={popup}
          finalFocus={() => {
            // Focus the user or an insert already moved elsewhere stays there. The stock menus' close
            // handler would move the cursor to the end of the message.
            const active = region?.ownerDocument.activeElement ?? null;
            return active === region?.ownerDocument.body || isInsideComposerFloatingLayer(active) ? anchor : false;
          }}
          // Outside, a submit sends the message and a dropped file is attached to it.
          onSubmit={(event) => {
            event.preventDefault();
            keep(event);
          }}
          onDragEnter={keep}
          onDragOver={keep}
          onDragLeave={keep}
          onDrop={keep}
          {...composerFloatingLayerProps}
        >
          {open ? <PopupContent button={open} scope={scope} composerRef={composerRef} focusRequest={focusRequest} onClose={close} /> : null}
        </PopoverPopup>
      </Popover>
    </div>
  );
}

function PopupContent({
  button,
  scope,
  composerRef,
  focusRequest,
  onClose,
}: {
  button: ComposerButton;
  scope: ComposerButtonScope;
  composerRef: ComposerHandleRef;
  focusRequest: FocusRequest | undefined;
  onClose: () => void;
}) {
  if ("reason" in button) {
    return (
      <p role="status" data-kiroshi-unavailable={button.reason}>
        {unavailableText(button.title, button.reason, button.detail)}
      </p>
    );
  }
  return (
    <ComposerHandleContext value={composerRef}>
      <ContributionView<"composer-button">
        key={button.qualifiedId}
        contribution={button}
        scope={scope}
        focusRequest={focusRequest}
        onClose={onClose}
      />
    </ComposerHandleContext>
  );
}
