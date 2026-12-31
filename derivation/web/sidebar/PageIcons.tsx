// The `sidebar-page` extension point's part of the sidebar: an icon for each page after the stock
// ones in the footer's row, and one menu for the pages that do not fit.
import { useLocation, useRouter } from "@tanstack/react-router";
import { BlocksIcon, CheckIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { pageHref, parsePageHref, type RegisteredContribution } from "../frontend-extensions/index.ts";
import { visibleIcons } from "../host/composer-buttons.ts";
import { KiroshiMark } from "../host/identity.tsx";
import { useVisibleContributions } from "../host/activation-react.ts";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { cn } from "../../lib/utils";
import { observeResize } from "../../lib/observeResize";
import { ContributionIcon } from "./ContributionIcon.tsx";

type Page = RegisteredContribution<"sidebar-page">;

/** What stands for the focus on the menu's own button. No page has this name. */
const MENU = "menu";

type PageIconsProps = {
  readonly closeMobile: () => void;
  /** Returns to the last thread, and closes the sidebar where it covers the page. */
  readonly leave: () => void;
};

/** What stays free for the stock undo notice, which shrinks to its icon before it disappears. */
const UNDO_ROOM_PX = 20;

const isStock = (item: Element) => !item.hasAttribute("data-kiroshi-page-item");

/** What the stock items of the row leave. The undo notice fills free space, so it takes none of it. */
function roomFor(row: HTMLElement, gap: number): number {
  const stock = [...row.children].filter((item) => isStock(item) && getComputedStyle(item).flexGrow === "0");
  return stock.reduce((room, item) => room - item.getBoundingClientRect().width - gap, row.clientWidth - UNDO_ROOM_PX);
}

/** How many of `count` icons fit in the row. */
function useVisiblePages(row: HTMLElement | null, count: number): number {
  const [visible, setVisible] = useState(0);
  useLayoutEffect(() => {
    if (!row) return;
    const update = () => {
      const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
      setVisible(visibleIcons(count, roomFor(row, gap), row.firstElementChild!.getBoundingClientRect().width, gap));
    };
    let stopObserving = () => {};
    const observe = () => {
      stopObserving();
      stopObserving = observeResize([row, ...[...row.children].filter(isStock)], update);
      update();
    };
    observe();
    const mutations = new MutationObserver(observe);
    mutations.observe(row, { childList: true });
    return () => {
      stopObserving();
      mutations.disconnect();
    };
  }, [row, count]);
  // A change in the number of pages renders once before the measurement catches up.
  return count === 1 ? 1 : Math.min(count, visible);
}

/**
 * Takes the keyboard's focus along when the room changes: a page that moves into the menu leaves it on the
 * menu's button, and one that comes back takes it back. The page that had it is remembered meanwhile.
 */
function useFocusAlong(row: HTMLElement | null, pages: readonly Page[], visible: number) {
  const holder = useRef<string | null>(null);
  const shownBefore = useRef(visible);
  useLayoutEffect(() => {
    const firstInMenu = pages[shownBefore.current]?.qualifiedId;
    shownBefore.current = visible;
    if (!row || holder.current === null) return;
    const entry = (id: string | undefined) => row.querySelector<HTMLElement>(`[data-kiroshi-page-entry="${id}"]`);
    const menu = row.querySelector<HTMLElement>("[data-kiroshi-page-menu]");
    const active = row.ownerDocument.activeElement;
    // Its control is gone, or it waits on the menu's button. Focus the user moved elsewhere stays there.
    if (active !== row.ownerDocument.body && active !== menu) return;
    const page = holder.current;
    const next = page === MENU ? (menu ?? entry(firstInMenu)) : (entry(page) ?? menu);
    if (!next || next === active) return;
    next.focus();
    holder.current = page;
  }, [row, pages, visible]);
  return {
    // The menu's items are in here too: React carries their events along its own tree.
    onFocus({ target }: FocusEvent<HTMLElement>) {
      holder.current = target.closest<HTMLElement>("[data-kiroshi-page-entry]")?.dataset.kiroshiPageEntry ?? MENU;
    },
    onBlur({ target }: FocusEvent<HTMLElement>) {
      // The window losing its focus leaves the control the active one.
      if (target.ownerDocument.activeElement !== target) holder.current = null;
    },
  };
}

export function KiroshiPageIcons(props: PageIconsProps) {
  const pages = useVisibleContributions("sidebar-page");
  return pages.length === 0 ? null : <PageIcons {...props} pages={pages} />;
}

function PageIcons({ pages, closeMobile, leave }: PageIconsProps & { readonly pages: readonly Page[] }) {
  const router = useRouter();
  const openId = useLocation({
    select: ({ href }) => {
      const page = parsePageHref(href);
      return page && `${page.pluginId}/${page.pageId}`;
    },
  });
  const [row, setRow] = useState<HTMLElement | null>(null);
  const visible = useVisiblePages(row, pages.length);
  const focus = useFocusAlong(row, pages, visible);
  // Any item finds the row. Which items there are changes with the room, and the row stays.
  const findRow = (item: HTMLElement | null) => {
    if (item) setRow(item.parentElement);
  };
  const shown = pages.slice(0, visible);
  const rest = pages.slice(visible);
  const press = (page: Page) => {
    if (page.qualifiedId === openId) {
      leave();
      return;
    }
    closeMobile();
    void router.navigate({ href: pageHref(page.pluginId, page.id) });
  };
  // Until the measurement catches up with a narrower row, these give way before a stock icon does.
  const item = cn("min-w-0 *:max-w-full", pages.length > 1 && visible > 0 && "shrink-99");
  return (
    <>
      {shown.map((page) => {
        const isOpen = page.qualifiedId === openId;
        return (
          <SidebarMenuItem key={page.qualifiedId} ref={findRow} className={item} data-kiroshi-page-item="" {...focus}>
            <SharedTooltipTrigger
              render={
                <SidebarMenuButton
                  aria-label={page.title}
                  aria-current={isOpen ? "page" : undefined}
                  isActive={isOpen}
                  onClick={() => press(page)}
                  size="icon"
                  data-kiroshi-page-entry={page.qualifiedId}
                />
              }
              label={page.title}
            >
              <ContributionIcon icon={page.icon} general={BlocksIcon} />
            </SharedTooltipTrigger>
          </SidebarMenuItem>
        );
      })}
      {rest.length > 0 ? (
        <SidebarMenuItem key="menu" ref={findRow} className={item} data-kiroshi-page-item="" {...focus}>
          <Menu>
            <SharedTooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <SidebarMenuButton
                      aria-label="Kiroshi plugins"
                      isActive={rest.some((page) => page.qualifiedId === openId)}
                      size="icon"
                      data-kiroshi-page-menu=""
                    />
                  }
                />
              }
              label="Kiroshi plugins"
            >
              <KiroshiMark />
            </SharedTooltipTrigger>
            <MenuPopup side="top" align="start">
              {rest.map((page) => (
                <MenuItem
                  key={page.qualifiedId}
                  aria-current={page.qualifiedId === openId ? "page" : undefined}
                  onClick={() => press(page)}
                  data-kiroshi-page-entry={page.qualifiedId}
                >
                  <ContributionIcon icon={page.icon} general={BlocksIcon} />
                  {page.title}
                  {page.qualifiedId === openId ? <CheckIcon aria-hidden className="ms-auto" /> : null}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        </SidebarMenuItem>
      ) : null}
    </>
  );
}
