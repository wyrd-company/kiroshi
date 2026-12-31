// The `sidebar-page` extension point's part of the sidebar: an icon for each page after the stock
// ones in the footer's row, and one menu for the pages that do not fit.
import { useLocation, useRouter } from "@tanstack/react-router";
import { BlocksIcon, CheckIcon } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { defaultErrorHandler, MOUNT_TIMEOUT_MS, observerHost, pageHref, parsePageHref, type RegisteredContribution } from "../frontend-extensions/index.ts";
import { visibleIcons } from "../host/composer-buttons.ts";
import { KiroshiMark } from "../host/identity.tsx";
import { useContributionHostBridge, usePluginSuspensionReason, useVisibleContributions } from "../host/activation-react.ts";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../../components/ui/sidebar";
import { cn } from "../../lib/utils";
import { observeResize } from "../../lib/observeResize";
import { useStore } from "zustand";
import { pageFailed } from "./page-health.ts";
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

/** Keep observing while an icon moves into or out of the menu, even when the menu is closed. */
function ObserveDot({ page, publish }: { page: Page; publish: (page: Page, text?: string) => void }) {
  const failed = useStore(pageFailed(page));
  const host = useContributionHostBridge(page.pluginId);
  const suspended = usePluginSuspensionReason(page.pluginId);
  useLayoutEffect(() => {
    const { observeDot, signInSignal } = page;
    if (!observeDot || failed || suspended || signInSignal?.aborted) return;
    const owner = new AbortController();
    const { signal } = owner;
    const stop = () => {
      if (signal.aborted) return;
      owner.abort();
      clearTimeout(timer);
      publish(page);
    };
    const fail = (error: unknown) => {
      if (signal.aborted) return;
      stop();
      defaultErrorHandler({ qualifiedId: page.qualifiedId, phase: "observe", error });
    };
    const timer = setTimeout(() => fail(new Error("The dot observer took too long to start.")), MOUNT_TIMEOUT_MS);
    signInSignal?.addEventListener("abort", stop, { signal });
    try {
      const ready = observeDot.call(page.contribution, {
        ...observerHost(host, signal, (phase, error) => {
          stop();
          defaultErrorHandler({ qualifiedId: page.qualifiedId, phase, error });
        }),
        ...(signInSignal && { signInSignal }),
        setDot(visible, text) {
          if (!signal.aborted) publish(page, visible ? (typeof text === "string" ? text.trim() : "") : undefined);
        },
      });
      void Promise.resolve(ready).then(() => clearTimeout(timer), fail);
    } catch (error) {
      fail(error);
    }
    return stop;
  }, [page, host, suspended, failed, publish]);
  return null;
}

// The gift in SidebarChrome. In the popup the icon itself anchors the dot.
function Dot({ menu = false }: { menu?: boolean }) {
  return <span aria-hidden data-kiroshi-dot="" className={cn("pointer-events-none absolute size-2 rounded-full bg-primary ring-2", menu ? "-right-1 -top-1 ring-popover" : "right-1 top-1 ring-sidebar")} />;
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
  // An empty string is a dot with just the page title. A missing key means no dot.
  const [dots, setDots] = useState(() => new Map<Page, string>());
  const publish = useCallback((page: Page, text?: string) => {
    setDots((current) => {
      if (current.get(page) === text) return current;
      const next = new Map(current);
      if (text === undefined) next.delete(page);
      else next.set(page, text);
      return next;
    });
  }, []);
  const label = (page: Page) => dots.get(page) ? `${page.title} — ${dots.get(page)}` : page.title;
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
      {pages.map((page) => page.observeDot ? <ObserveDot key={page.qualifiedId} page={page} publish={publish} /> : null)}
      {shown.map((page) => {
        const isOpen = page.qualifiedId === openId;
        return (
          <SidebarMenuItem key={page.qualifiedId} ref={findRow} className={item} data-kiroshi-page-item="" {...focus}>
            <SharedTooltipTrigger
              render={
                <SidebarMenuButton
                  aria-label={label(page)}
                  aria-current={isOpen ? "page" : undefined}
                  isActive={isOpen}
                  onClick={() => press(page)}
                  size="icon"
                  data-kiroshi-page-entry={page.qualifiedId}
                />
              }
              label={label(page)}
            >
              <ContributionIcon icon={page.icon} general={BlocksIcon} />
              {dots.has(page) ? <Dot /> : null}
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
              {rest.some((page) => dots.has(page)) ? <Dot /> : null}
            </SharedTooltipTrigger>
            <MenuPopup side="top" align="start">
              {rest.map((page) => (
                <MenuItem
                  key={page.qualifiedId}
                  aria-label={label(page)}
                  title={dots.has(page) ? label(page) : undefined}
                  aria-current={page.qualifiedId === openId ? "page" : undefined}
                  onClick={() => press(page)}
                  data-kiroshi-page-entry={page.qualifiedId}
                >
                  {dots.has(page) ? (
                    <span className="relative -mx-0.5 size-4.5 shrink-0 sm:size-4">
                      <ContributionIcon icon={page.icon} general={BlocksIcon} className="size-full text-muted-foreground opacity-80" />
                      <Dot menu />
                    </span>
                  ) : <ContributionIcon icon={page.icon} general={BlocksIcon} />}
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
