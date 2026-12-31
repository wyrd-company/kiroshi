import type { ContextMenuItem, ContextMenuSource, LocalApi } from "@t3tools/contracts/ipc";
import { useRouter } from "@tanstack/react-router";
import { useLayoutEffect, useState } from "react";
import { MenuSeparator } from "../../components/ui/menu";
import { readThreadShells } from "../../state/entities";
import { createComposerButtonScope, createThreadRef, type ContributionHost, type MenuAction, type MenuItem as Entry, type MenuPoint, type RegisteredMenu, type ScopeByPoint, type ThreadRef } from "../frontend-extensions/index.ts";
import { useContributionHostFactory, useVisibleContributions } from "./activation-react.ts";
import { MenuEntries } from "./view-parts.tsx";
import { getKiroshiRegistry } from "./registry-store.ts";
import { getKiroshiActivation } from "./activation.ts";
import { viewNavigation } from "./ThreadContributions.tsx";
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
    const actions = new Map<string, MenuAction>();
    let next = 0;
    function native(item: Entry): ContextMenuItem {
      const id = "kiroshi:" + next++;
      // T3 Code's thread menu is text-only, both here and on Desktop.
      const entry = { id, label: item.title };
      if (item.items) return { ...entry, children: item.items.map(native) };
      actions.set(id, item);
      return item.checked === undefined ? entry : { ...entry, checked: item.checked };
    }
    async function choose(): Promise<T | null> {
      const extra = opened.flatMap(({ entries }) => entries.map(native));
      if (!extra.length) return menu.show(stock, position, source, options);
      extra[0]!.separatorBefore = true;
      const items: ContextMenuItem[] = [...stock];
      items.splice(items.findIndex((item) => item.id === "archive"), 0, ...extra);
      const pick = await menu.show(items, position, source, options);
      if (!pick) return null;
      const action = actions.get(pick);
      if (!action) return pick as T;
      await action.run();
      return null;
    }
    return choose().finally(() => {
      for (const item of opened) item.dismiss();
    });
  };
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
