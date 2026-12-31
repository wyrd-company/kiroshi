import { useState, type ReactElement } from "react";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_ACTION_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { CheckIcon } from "lucide-react";
import { Menu, MenuCheckboxItem, MenuItem, MenuPopup, MenuSub, MenuSubPopup, MenuSubTrigger } from "../../components/ui/menu";
import { Popover, PopoverPopup } from "../../components/ui/popover";
import { cn } from "../../lib/utils";
import { composerControlClassName } from "../../components/chat/ComposerControl";
import { buttonVariants } from "../../components/ui/button";
import { toggleVariants } from "../../components/ui/toggle";
import type { MenuAction, MenuItem as Entry, RowOptions, ViewParts, ViewPointId } from "../frontend-extensions/index.ts";
import { iconMask } from "./composer-buttons.ts";

const control = "flex shrink-0 cursor-pointer items-center border outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64";
const down = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';

function glyph(doc: Document, svg: string, classes: string) {
  const icon = doc.createElement("span");
  icon.ariaHidden = "true";
  icon.className = cn("bg-current mask-contain mask-center mask-no-repeat", classes);
  icon.style.maskImage = iconMask(svg);
  return icon;
}

function text(doc: Document, value: string, classes: string) {
  const span = doc.createElement("span");
  span.className = classes;
  span.textContent = span.title = value;
  return span;
}

function button(doc: Document, activate: () => void, signal: AbortSignal) {
  const node = doc.createElement("button");
  node.type = "button";
  node.addEventListener("click", activate, { signal });
  return node;
}

function makeRow(doc: Document, signal: AbortSignal, options: RowOptions) {
  const { action, details, expanded, menu, icon, label, value, tone } = options;
  const color = tone === "warning" ? "text-warning-foreground" : tone === "error" ? "text-destructive-foreground" : undefined;
  const arrow = menu || details !== undefined || expanded !== undefined;
  const body = details && doc.createElement("div");
  const activate = body ? () => {
    body.hidden = !body.hidden;
    row.ariaExpanded = String(!body.hidden);
  } : options.activate;
  const row = activate ? button(doc, activate, signal) : doc.createElement("div");
  row.className = cn(
    activate ? [control, THREAD_DETAILS_PANEL_ROW_CLASS] : ["flex items-center", THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS],
    "group/row",
    !action && "empty:hidden",
    arrow && "pe-0",
    action && !arrow && "pe-8",
    !activate && "[&>button:last-child]:-me-[calc(--spacing(1.5)+1px)]",
  );
  if (icon) row.append(glyph(doc, icon, cn(THREAD_DETAILS_PANEL_ICON_CLASS, color)));
  if (label !== undefined) row.append(text(doc, label, cn("min-w-0 flex-1 truncate", value === undefined && color)));
  if (value !== undefined) row.append(text(doc, value, cn("ms-auto max-w-1/2 truncate text-xs font-normal text-muted-foreground", color)));
  if (arrow) {
    if (menu) row.ariaHasPopup = "menu";
    row.ariaExpanded = String(expanded ?? false);
    // Match ThreadDetailsControl's select-icon column, including its transparent end border.
    const slot = doc.createElement("span");
    slot.className = cn("order-last -me-px ms-auto flex w-8 shrink-0 justify-center", action && "ms-6");
    slot.append(glyph(doc, down, cn(
      THREAD_DETAILS_PANEL_CHEVRON_CLASS,
      !menu && "-rotate-90 transition-transform group-aria-expanded/row:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/row:rotate-90",
    )));
    row.append(slot);
  }

  // The action sits over its reserved space in the primary control, as a sibling button.
  const block = action || body ? doc.createElement("div") : row;
  block.dataset.kiroshiRow = "";
  if (block !== row) {
    block.className = "relative";
    block.append(row);
  }
  if (action) {
    action.className = cn(action.className, "absolute top-1", arrow ? "end-8" : "end-1");
    block.append(action);
  }
  if (body && details) {
    body.hidden = !expanded;
    body.className = cn("mx-px px-2.5 py-1 text-xs text-muted-foreground", icon && "ps-9");
    body.append(details);
    block.append(body);
  }
  return block;
}

function menuLabel(item: Entry) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {item.icon && <span aria-hidden className="-mx-0.5 size-4.5 shrink-0 bg-current text-muted-foreground mask-contain mask-center mask-no-repeat opacity-80 sm:size-4" style={{ maskImage: iconMask(item.icon) }} />}
      {item.title}
      {item.items && item.checked && <CheckIcon aria-label="Selected" />}
    </span>
  );
}

function menuAction(item: MenuAction, index: number, close: () => void) {
  const activate = () => {
    close();
    void item.run();
  };
  return item.checked === undefined
    ? <MenuItem key={index} onClick={activate}>{menuLabel(item)}</MenuItem>
    : <MenuCheckboxItem key={index} checked={item.checked} indicatorPlacement="end" onClick={activate}>{menuLabel(item)}</MenuCheckboxItem>;
}

type OpenChange = (open: boolean, details: { event: Event; reason: string; cancel(): void }) => void;

function primaryControl(target: HTMLElement) {
  return target.querySelector<HTMLElement>(":scope[data-kiroshi-row] > button:first-child") ?? target;
}

export function MenuEntries({ items, close }: { items: readonly Entry[]; close: () => void }) {
  return items.map((item, index) => item.items ? (
    <MenuSub key={index}>
      <MenuSubTrigger>{menuLabel(item)}</MenuSubTrigger>
      <MenuSubPopup>{item.items.map((child, i) => menuAction(child, i, close))}</MenuSubPopup>
    </MenuSub>
  ) : menuAction(item, index, close));
}

function anchorName(anchor: HTMLElement) {
  return anchor.ariaLabel || anchor.textContent || anchor.title;
}

/** Keep the stock portal in the view's React tree, including in pop-out windows and nested popovers. */
export function useViewParts(point?: ViewPointId) {
  const [overlay, setOverlay] = useState<ReactElement | null>(null);

  function createParts(doc: Document, signal: AbortSignal): ViewParts {
    let active: { anchor: HTMLElement; close: () => void } | undefined;
    function show(anchor: HTMLElement, render: (close: () => void, onChange: OpenChange) => ReactElement) {
      if (signal.aborted) return () => {};
      const toggle = active?.anchor === anchor;
      active?.close();
      if (toggle) return () => {};
      const close = () => {
        if (active?.close !== close) return;
        active = undefined;
        signal.removeEventListener("abort", close);
        if (anchor.ariaHasPopup) anchor.ariaExpanded = "false";
        setOverlay(null);
      };
      active = { anchor, close };
      signal.addEventListener("abort", close, { once: true });
      if (anchor.ariaHasPopup) anchor.ariaExpanded = "true";
      setOverlay(render(close, (open, details) => {
        if (open) return;
        // Let the trigger's click toggle the overlay after pointerdown and focus move.
        const event = details.event;
        const target = /^(focus|blur)/.test(event.type) ? (event as FocusEvent).relatedTarget : event.target;
        if ((details.reason === "outside-press" || details.reason === "focus-out") &&
            target instanceof doc.defaultView!.Node && anchor.contains(target)) {
          details.cancel();
          return;
        }
        close();
      }));
      return close;
    }

    return {
      row: (options = {}) => makeRow(doc, signal, options),
      iconButton(title, icon, activate) {
        const action = button(doc, activate, signal);
        if (point === "message-action" || point === "thread-header" || point === "composer-below") {
          action.dataset.kiroshiAction = "";
          action.ariaLabel = title;
          // Stock buttons apply their optical inset to svg children. The mask is a span.
          if (point === "thread-header") {
            action.className = cn(toggleVariants({ variant: "ghost", size: "sm" }));
            action.append(glyph(doc, icon, "-mx-0.5 size-4 opacity-80"));
          } else if (point === "composer-below") {
            action.className = composerControlClassName("xs");
            action.append(glyph(doc, icon, "size-3"));
          } else {
            action.className = cn(buttonVariants({ variant: "ghost-muted", size: "xs" }));
            action.append(glyph(doc, icon, "-mx-0.5 size-3"));
          }
          return action;
        }
        action.className = cn(control, THREAD_DETAILS_PANEL_ICON_ACTION_CLASS);
        action.ariaLabel = action.title = title;
        action.append(glyph(doc, icon, THREAD_DETAILS_PANEL_ICON_CLASS));
        return action;
      },
      menu(target, items) {
        const anchor = primaryControl(target);
        return show(anchor, (close, onChange) => (
          <Menu open modal={false} onOpenChange={onChange}>
            <MenuPopup aria-label={anchorName(anchor)} anchor={anchor} align="start" finalFocus={() => anchor}>
              <MenuEntries items={items} close={close} />
            </MenuPopup>
          </Menu>
        ));
      },
      popup(target, content) {
        const anchor = primaryControl(target);
        return show(anchor, (_, onChange) => (
          <Popover open onOpenChange={onChange}>
            <PopoverPopup
              aria-label={anchorName(anchor)}
              anchor={anchor}
              finalFocus={() => anchor}
              padding="compact"
              className="max-w-[calc(100vw-2rem)] text-sm has-[input:focus-visible]:border-ring"
            >
              <div
                className="[&_input:is(:not([type]),[type=text],[type=search])]:h-6.5 [&_input:is(:not([type]),[type=text],[type=search])]:border-0 [&_input:is(:not([type]),[type=text],[type=search])]:bg-transparent [&_input:is(:not([type]),[type=text],[type=search])]:outline-none"
                ref={(node) => { node?.append(content); }}
              />
            </PopoverPopup>
          </Popover>
        ));
      },
    };
  }

  return { createParts, overlay };
}
