// What T3 Code's links need to offer the entries of plugins. It loads none of Kiroshi's views, which draw links themselves.
import type { LocalApi } from "@t3tools/contracts/ipc";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { createContext } from "react";
import type { MenuLink } from "../frontend-extensions/index.ts";
import { fileLocation } from "./app-actions.ts";

type Menu = Pick<LocalApi["contextMenu"], "show">;

/** The context menu for a link: T3 Code's own, with the entries of plugins after its entries. */
export type ShowLinkMenu = (menu: Menu, link: MenuLink | null) => Menu;

export const LinkMenu = createContext<ShowLinkMenu>((menu) => menu);

export function webLink(href: string, text: string): MenuLink {
  // T3 Code's links can leave out the protocol.
  return { kind: "web", url: /^https?:\/\//.test(href) ? href : new URL(href, "https://localhost").href, text };
}

/** Null for a file outside the workspace, which no plugin hears about. */
export function fileLink(relativePath: string | null, targetPath: string, text: string): MenuLink | null {
  if (relativePath === null) return null;
  const { line, column } = splitFilePathPosition(targetPath);
  try {
    const { path } = fileLocation(relativePath, { thread: { environmentId: "", threadId: "" } });
    return { kind: "file", path, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }), text };
  } catch {
    return null;
  }
}
