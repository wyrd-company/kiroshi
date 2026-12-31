import type { ContextMenuItem, ContextMenuSource, LocalApi } from "@t3tools/contracts/ipc";
import { useRouter } from "@tanstack/react-router";
import { useLayoutEffect, useState } from "react";
import { MenuCheckboxItem, MenuItem, MenuSeparator, MenuSub, MenuSubPopup, MenuSubTrigger } from "../../components/ui/menu";
import { readThreadShells } from "../../state/entities";
import { createComposerButtonScope, createThreadRef, type ContributionHost, type MenuAction, type MenuItem as Entry, type MenuPoint, type RegisteredMenu, type ScopeByPoint } from "../frontend-extensions/index.ts";
import { useContributionHostFactory } from "./activation-react.ts";
import { iconMask } from "./composer-buttons.ts";
import { usePlaces } from "./ConversationPlaces.tsx";
import { viewNavigation } from "./ThreadContributions.tsx";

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
    entries = menu.items.call(menu.contribution, { scope, host, signal })
      .filter((item) => !item.items || item.items.length)
      .map((item) => item.items ? { ...item, items: item.items.map(action) } : action(item));
  } catch {
    host.reportError(`Could not load ${menu.title}.`);
  }
  if (!entries.length) dismiss();
  return { entries, dismiss };
}

function useMenuHost() {
  const bridge = useContributionHostFactory();
  const router = useRouter();
  return (pluginId: string): ContributionHost => {
    const host = bridge(pluginId);
    return {
      ...host, ...viewNavigation(router, pluginId),
      reportError: (title) => host.notify({ title, type: "error" }),
    };
  };
}

// Desktop takes a 32px PNG, the same representation as the editor icons in its Open with menu.
async function menuIcon(svg: string) {
  const image = new Image();
  image.src = "data:image/svg+xml," + encodeURIComponent(svg);
  try {
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0, 32, 32);
    context.globalCompositeOperation = "source-in";
    context.fillStyle = getComputedStyle(document.body).color;
    context.fillRect(0, 0, 32, 32);
    return canvas.toDataURL("image/png");
  } catch {
    return undefined;
  }
}

export function useThreadMenu() {
  const menus = usePlaces("thread-menu");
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
    const opened = menus.map((item) => entriesFor(item, scope, host(item.pluginId)));
    const actions = new Map<string, MenuAction>();
    let next = 0;
    async function native(item: Entry): Promise<ContextMenuItem> {
      const id = "kiroshi:" + next++;
      const iconImage = item.icon ? await menuIcon(item.icon) : undefined;
      if (!item.items) actions.set(id, item);
      return {
        id, label: item.title,
        ...(iconImage ? { iconImage } : {}),
        ...(item.checked === undefined ? {} : { checked: item.checked }),
        ...(item.items ? { children: await Promise.all(item.items.map(native)) } : {}),
      };
    }
    try {
      const extra = await Promise.all(opened.flatMap(({ entries }) => entries.map(native)));
      if (!extra.length) return await menu.show(stock, position, source, options);
      extra[0]!.separatorBefore = true;
      const items: ContextMenuItem[] = [...stock];
      items.splice(items.findIndex((item) => item.id === "archive"), 0, ...extra);
      const pick = await menu.show(items, position, source, options);
      if (!pick) return null;
      const action = actions.get(pick);
      if (!action) return pick as T;
      await action.run();
      return null;
    } finally {
      for (const item of opened) item.dismiss();
    }
  };
}

function label(item: Entry) {
  return <>
    {item.icon ? <span aria-hidden className="-mx-0.5 size-4.5 shrink-0 bg-muted-foreground mask-contain mask-center mask-no-repeat opacity-80 sm:size-4" style={{ maskImage: iconMask(item.icon) }} /> : null}
    <span className="truncate">{item.title}</span>
  </>;
}

function groupAction(item: MenuAction, index: number) {
  return item.checked === undefined
    ? <MenuItem key={index} onClick={() => void item.run()}>{label(item)}</MenuItem>
    : <MenuCheckboxItem key={index} closeOnClick checked={item.checked} onClick={() => void item.run()}>{label(item)}</MenuCheckboxItem>;
}

export function GroupMenuItems({ groupId }: { groupId: string }) {
  const menus = usePlaces("group-menu");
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
  }, [groupId]);
  if (!entries.length) return null;
  return <>
    <MenuSeparator />
    {entries.map((entry, index) => entry.items ? (
      <MenuSub key={index}>
        <MenuSubTrigger>{label(entry)}</MenuSubTrigger>
        <MenuSubPopup>{entry.items.map(groupAction)}</MenuSubPopup>
      </MenuSub>
    ) : groupAction(entry, index))}
  </>;
}
