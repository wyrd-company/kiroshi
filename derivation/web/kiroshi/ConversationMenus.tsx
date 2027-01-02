import type { ContextMenuItem, ContextMenuSource, LocalApi } from "@t3tools/contracts/ipc";
import { useRouter } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MenuSeparator } from "../../components/ui/menu";
import { readThreadShells } from "../../state/entities";
import { createComposerButtonScope, createThreadRef, type ContributionHost, type MenuAction, type MenuItem as Entry, type MenuPoint, type RegisteredMenu, type ScopeByPoint, type ThreadRef, type ThreadScope } from "../frontend-extensions/index.ts";
import { useContributionHostFactory, useVisibleContributions } from "./activation-react.ts";
import { MenuEntries } from "./view-parts.tsx";
import { getKiroshiRegistry } from "./registry-store.ts";
import { getKiroshiActivation } from "./activation.ts";
import { viewNavigation } from "./ThreadContributions.tsx";
import { LinkMenu, type ShowLinkMenu } from "./link-menu.ts";
import { useWebLinks } from "./web-links.ts";

// Capture both the subject and the actions at opening. Closing abandons unchosen entries.
// A chosen action keeps its signal until its work finishes.
function entriesFor<P extends MenuPoint>(menu: RegisteredMenu<P>, scope: ScopeByPoint[P], host: ContributionHost) {
  const controller = new AbortController();
  const signal = controller.signal;
  let running = false;
  const dismiss = () => { if (!running) controller.abort(); };
  const action = (item: MenuAction): MenuAction => {
    const run = item.run;
    return { ...item, async run() {
      if (signal.aborted || running) return;
      const activation = getKiroshiActivation();
      if (activation.isContributionHidden(menu.qualifiedId) || activation.suspensionReason(menu.pluginId) ||
          getKiroshiRegistry().find(menu.point, menu.pluginId, menu.id) !== menu) return;
      running = true;
      try {
        await run.call(item);
      } catch {
        host.reportError(`Could not run ${item.title}.`);
      } finally {
        controller.abort();
      }
    } };
  };
  let entries: Entry[] = [];
  try {
    // As a view gets it, so that a plugin can keep what it knows for one sign-in.
    const own = menu.signInSignal ? { ...host, signInSignal: menu.signInSignal } : host;
    entries = menu.items.call(menu.contribution, { scope, host: own, signal })
      .filter((item) => !item.items || item.items.length)
      .map((item) => {
        if (!item.items) return action(item);
        // Only actions can be checked. A parent just opens its submenu.
        const { checked: _checked, ...parent } = item;
        return { ...parent, items: item.items.map(action) };
      });
  } catch {
    host.reportError(`Could not load ${menu.title}.`);
  }
  if (!entries.length) dismiss();
  return { entries, dismiss };
}

function useMenuHost() {
  const bridge = useContributionHostFactory();
  const router = useRouter();
  const links = useWebLinks();
  return (pluginId: string, thread?: ThreadRef): ContributionHost => {
    const host = bridge(pluginId);
    return {
      ...host, ...viewNavigation(router, pluginId),
      openLink: (url) => links.open(url, thread),
      reportError: (title) => host.notify({ title, type: "error" }),
    };
  };
}

type Opened = ReturnType<typeof entriesFor>;

/**
 * Shows T3 Code's context menu with the plugins' entries at `at`, and runs the one chosen. Without any, the
 * menu is the stock one. Both of its forms, on the web and on Desktop, have text only.
 */
async function showWithEntries<T extends string>(
  opened: readonly Opened[],
  stock: readonly ContextMenuItem<T>[],
  at: number,
  show: <Id extends string>(items: readonly ContextMenuItem<Id>[]) => Promise<Id | null>,
): Promise<T | null> {
  const actions = new Map<string, MenuAction>();
  let next = 0;
  function native(item: Entry): ContextMenuItem {
    const id = "kiroshi:" + next++;
    const entry = { id, label: item.title };
    if (item.items) return { ...entry, children: item.items.map(native) };
    actions.set(id, item);
    return item.checked === undefined ? entry : { ...entry, checked: item.checked };
  }
  try {
    const extra = opened.flatMap(({ entries }) => entries.map(native));
    if (!extra.length) return await show(stock);
    extra[0]!.separatorBefore = true;
    const pick = await show<string>([...stock.slice(0, at), ...extra, ...stock.slice(at)]);
    const action = pick === null ? undefined : actions.get(pick);
    if (!action) return pick as T | null;
    await action.run();
    return null;
  } finally {
    for (const item of opened) item.dismiss();
  }
}

export function useThreadMenu() {
  const menus = useVisibleContributions("thread-menu");
  const host = useMenuHost();
  return async <T extends string,>(
    menu: LocalApi["contextMenu"],
    thread: { environmentId: string; id: string; projectId: string },
    stock: readonly ContextMenuItem<T>[],
    position: { x: number; y: number },
    source: ContextMenuSource,
    options: { minWidth: number },
  ): Promise<T | null> => {
    if (!menus.length) return menu.show(stock, position, source, options);
    const { environmentId, id: threadId, projectId } = thread;
    const scope = createComposerButtonScope({ thread: { environmentId, threadId }, project: { environmentId, projectId }, isServerThread: true });
    const opened = menus.map((item) => entriesFor(item, scope, host(item.pluginId, scope.thread)));
    return showWithEntries(opened, stock, stock.findIndex((item) => item.id === "archive"), (items) => menu.show(items, position, source, options));
  };
}

/** Gives the links in `children` their plugin entries. A link outside a conversation has no thread. */
export function LinkMenus({ scope, children }: { scope: ThreadScope | null; children: ReactNode }) {
  const menus = useVisibleContributions("link-menu");
  const host = useMenuHost();
  const now: ShowLinkMenu = (menu, link) => {
    if (!menus.length || !link) return menu;
    return {
      show(stock, position, source, options) {
        const about = Object.freeze({ link: Object.freeze(link), thread: scope?.thread ?? null, project: scope?.project ?? null, isServerThread: scope?.isServerThread ?? false });
        const opened = menus.map((item) => entriesFor(item, about, host(item.pluginId, scope?.thread)));
        return showWithEntries(opened, stock, stock.length, (items) => menu.show(items, position, source, options));
      },
    };
  };
  // A conversation has many links. What they get stays the same, so that they do not draw again with the plugins.
  const latest = useRef(now);
  useLayoutEffect(() => {
    latest.current = now;
  });
  const [open] = useState(() => (...args: Parameters<ShowLinkMenu>) => latest.current(...args));
  return <LinkMenu value={open}>{children}</LinkMenu>;
}

export function GroupMenuItems({ groupId, close }: { groupId: string; close: () => void }) {
  const menus = useVisibleContributions("group-menu");
  const host = useMenuHost();
  const [entries, setEntries] = useState<Entry[]>([]);
  useLayoutEffect(() => {
    if (!menus.length) return;
    // The same group can be split across shelves. Filtering or collapsing the sidebar cannot change it.
    const threads = readThreadShells().filter((thread) => thread.group?.id === groupId)
      .map(({ environmentId, id }) => createThreadRef({ environmentId, threadId: id }));
    const scope = Object.freeze({ groupId, threads: Object.freeze(threads) });
    const opened = menus.map((item) => entriesFor(item, scope, host(item.pluginId)));
    setEntries(opened.flatMap((item) => item.entries));
    return () => { for (const item of opened) item.dismiss(); };
  }, [groupId, menus]);
  if (!menus.length || !entries.length) return null;
  return <>
    <MenuSeparator />
    <MenuEntries items={entries} close={close} />
  </>;
}
