import { useState, type ReactElement } from "react";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_ACTION_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { CheckIcon } from "lucide-react";
import { Menu, MenuCheckboxItem, MenuItem, MenuPopup, MenuSub, MenuSubPopup, MenuSubTrigger } from "../../components/ui/menu";
import { Popover, PopoverPopup } from "../../components/ui/popover";
import { cn } from "../../lib/utils";
import type { MenuAction, MenuItem as Entry, ViewParts } from "../frontend-extensions/index.ts";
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

function menuLabel(item: Entry) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {item.icon && <span aria-hidden className="size-4 shrink-0 bg-current text-muted-foreground mask-contain mask-center mask-no-repeat" style={{ maskImage: iconMask(item.icon) }} />}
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

function anchorName(anchor: HTMLElement) {
  return anchor.ariaLabel || anchor.textContent || anchor.title;
}

/** Keep the stock portal in the view's React tree, including in pop-out windows and nested popovers. */
export function useViewParts() {
  const [overlay, setOverlay] = useState<ReactElement | null>(null);

  function createParts(doc: Document, signal: AbortSignal): ViewParts {
    let dismiss: (() => void) | undefined;
    function show(anchor: HTMLElement, render: (close: () => void) => ReactElement) {
      if (signal.aborted) return () => {};
      dismiss?.();
      const close = () => {
        if (dismiss !== close) return;
        dismiss = undefined;
        signal.removeEventListener("abort", close);
        if (anchor.ariaHasPopup) anchor.ariaExpanded = "false";
        setOverlay(null);
      };
      dismiss = close;
      signal.addEventListener("abort", close, { once: true });
      if (anchor.ariaHasPopup) anchor.ariaExpanded = "true";
      setOverlay(render(close));
      return close;
    }

    return {
      row(options = {}) {
        const { activate, expanded, menu, icon, label, value } = options;
        const row = activate ? button(doc, activate, signal) : doc.createElement("div");
        row.dataset.kiroshiRow = "";
        row.className = cn(control, THREAD_DETAILS_PANEL_ROW_CLASS, "group/row empty:hidden", !activate && "cursor-default");
        if (icon) row.append(glyph(doc, icon, THREAD_DETAILS_PANEL_ICON_CLASS));
        if (label !== undefined) row.append(text(doc, label, "min-w-0 flex-1 truncate"));
        if (value !== undefined) row.append(text(doc, value, "ms-auto max-w-1/2 truncate text-xs font-normal text-muted-foreground"));
        if (menu || expanded !== undefined) {
          if (menu) row.ariaHasPopup = "menu";
          row.ariaExpanded = String(expanded ?? false);
          row.append(glyph(doc, down, cn(
            THREAD_DETAILS_PANEL_CHEVRON_CLASS,
            "order-last ms-auto",
            !menu && "-rotate-90 transition-transform group-aria-expanded/row:rotate-0 motion-reduce:transition-none rtl:group-aria-[expanded=false]/row:rotate-90",
          )));
        }
        return row;
      },
      iconButton(title, icon, activate) {
        const action = button(doc, activate, signal);
        action.className = cn(control, THREAD_DETAILS_PANEL_ICON_ACTION_CLASS);
        action.ariaLabel = action.title = title;
        action.append(glyph(doc, icon, THREAD_DETAILS_PANEL_ICON_CLASS));
        return action;
      },
      menu(anchor, items) {
        return show(anchor, (close) => (
          <Menu open onOpenChange={(open) => { if (!open) close(); }}>
            <MenuPopup aria-label={anchorName(anchor)} anchor={anchor} align="start" finalFocus={() => anchor}>
              {items.map((item, index) => item.items ? (
                <MenuSub key={index}>
                  <MenuSubTrigger>{menuLabel(item)}</MenuSubTrigger>
                  <MenuSubPopup>{item.items.map((child, i) => menuAction(child, i, close))}</MenuSubPopup>
                </MenuSub>
              ) : menuAction(item, index, close))}
            </MenuPopup>
          </Menu>
        ));
      },
      popup(anchor, content) {
        return show(anchor, (close) => (
          <Popover open onOpenChange={(open) => { if (!open) close(); }}>
            <PopoverPopup aria-label={anchorName(anchor)} anchor={anchor} finalFocus={() => anchor} padding="compact" className="max-w-[calc(100vw-2rem)]">
              <div className="max-h-(--available-height) overflow-auto" ref={(node) => { node?.append(content); }} />
            </PopoverPopup>
          </Popover>
        ));
      },
    };
  }

  return { createParts, overlay };
}
