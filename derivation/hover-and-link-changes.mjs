// The popup of a thread in the sidebar, and the right-click menu of a link.
const edit = (point, id, file, anchor, text, reason, mode = "after") => ({
  id: `${point}/${id}`, file: `apps/web/src/${file}`, kind: "edit", anchor, text, reason, mode,
  ...(id.endsWith("import") || id.endsWith("read") || id.endsWith("text") ? { purpose: "runtime" } : { point, purpose: "extension-point", contractVersion: "1.5" }),
});
const hover = (...args) => edit("thread-hover-widget", ...args);
const link = (...args) => edit("link-menu", ...args);

const ROW = "components/sidebar/SidebarThreadRow.tsx";
const MARKDOWN = "components/ChatMarkdown.tsx";
const FILE = "components/chat/MarkdownFileLink.tsx";
const PULL_REQUEST = "components/pullRequest/pullRequestLinkContextMenu.ts";
const PULL_REQUEST_ROW = "components/pullRequest/PullRequestRow.tsx";
const PULL_REQUEST_CRUMBS = "components/pullRequest/PullRequestDetailCrumbs.tsx";
const ROOT = "routes/__root.tsx";

export const hoverAndLinkChanges = [
  hover("import", ROW, 'import { ThreadHoverCard, ThreadHoverCardTrigger } from "../ThreadHoverCard";\n',
    'import { HoverWidgets } from "~/kiroshi/host/HoverWidgets";\n', "Load the views of the popup."),
  hover("section", ROW, "      </ThreadHoverCard>\n", "      <HoverWidgets thread={thread} />\n",
    "Follow T3 Code's lines and pull requests in the one popup that all rows of the sidebar share, and in no other hover card."),

  link("root-import", ROOT, 'import { SharedTooltipProvider } from "../components/ui/shared-tooltip";\n',
    'import { LinkMenus } from "../kiroshi/host/ConversationMenus";\n', "Load the menu for links outside a conversation."),
  link("outside", ROOT, "          <RootRouteBranch />\n",
    "          <LinkMenus scope={null}>\n            <RootRouteBranch />\n          </LinkMenus>\n",
    "A link outside a conversation has no thread. Each conversation gives its own links theirs.", "replace"),

  link("markdown-import", MARKDOWN, 'import { thrownErrorMessage } from "@t3tools/client-runtime/errors";\n',
    'import { LinkMenu, webLink } from "~/kiroshi/host/link-menu";\n', "Load the menu for links."),
  link("markdown-read", MARKDOWN, "    const citation = href ? parseAssistantCitationHref(href) : null;\n",
    "    const kiroshiLinkMenu = use(LinkMenu);\n", "Read the menu from the conversation.", "before"),
  link("markdown-text", MARKDOWN, "            const source = contextMenuSourceOf(event);\n            const threadLinkAction",
    "            const linkMenu = kiroshiLinkMenu(api.contextMenu, webLink(href, event.currentTarget.textContent));\n",
    "Read the text of the link while its event is being handled.", "before"),
  link("markdown", MARKDOWN, "              showContextMenu: (items, position) => api.contextMenu.show(items, position, source),\n",
    "              showContextMenu: (items, position) => linkMenu.show(items, position, source),\n",
    "Add entries after T3 Code's own for a web address, with those of pull requests and issues.", "replace"),

  link("file-import", FILE, 'import { readLocalApi } from "../../localApi";\n',
    'import { fileLink, LinkMenu } from "../../kiroshi/host/link-menu";\n', "Load the menu for links."),
  link("file-react-import", FILE, "import { memo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from \"react\";\n",
    "import { memo, use, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from \"react\";\n", "Read the menu from the conversation.", "replace"),
  link("file-read", FILE, "  const nativeDrag = useNativeFileDrag(environmentId, resolveDragPath);\n",
    "  const linkMenu = use(LinkMenu);\n", "Read the menu from the conversation."),
  link("file-parameter-text", FILE, "    source: ContextMenuSource,\n  ) => {\n",
    "    source: ContextMenuSource,\n    linkText: string,\n  ) => {\n", "Take the text of the link with its event.", "replace"),
  link("file-text", FILE, "    void showFileContextMenu(position, contextMenuSourceOf(event));\n",
    "    void showFileContextMenu(position, contextMenuSourceOf(event), event.currentTarget.textContent);\n", "Take the text of the link with its event.", "replace"),
  link("file", FILE, "      const clicked = await api.contextMenu.show(\n",
    "      const clicked = await linkMenu(api.contextMenu, fileLink(workspaceRelativePath, targetPath, linkText)).show(\n",
    "Add entries after T3 Code's own for a file of the workspace.", "replace"),

  link("pull-request-import", PULL_REQUEST, 'import { readLocalApi } from "~/localApi";\n',
    'import { webLink, type ShowLinkMenu } from "~/kiroshi/host/link-menu";\n', "Load the menu for links."),
  link("pull-request-argument-text", PULL_REQUEST, "  position,\n  source,\n}: {\n",
    "  position,\n  source,\n  text,\n  linkMenu,\n}: {\n  readonly text: string;\n  readonly linkMenu: ShowLinkMenu;\n", "Take the text of the link and the menu of its conversation.", "replace"),
  link("pull-request", PULL_REQUEST, "    action = await api.contextMenu.show(\n",
    "    action = await linkMenu(api.contextMenu, webLink(url, text)).show(\n",
    "Add entries after T3 Code's own for the number of a pull request.", "replace"),

  link("row-import", PULL_REQUEST_ROW, 'import { memo, type ReactNode, type RefCallback } from "react";\n',
    'import { memo, use, type ReactNode, type RefCallback } from "react";\nimport { LinkMenu } from "~/kiroshi/host/link-menu";\n', "Load the menu for links.", "replace"),
  link("row-read", PULL_REQUEST_ROW, "  const m = useMessages();\n", "  const linkMenu = use(LinkMenu);\n", "Read the menu from where the row is."),
  link("row-text", PULL_REQUEST_ROW, "                  source: contextMenuSourceOf(event),\n",
    "                  text: event.currentTarget.textContent,\n                  linkMenu,\n", "Pass the text of the link and the menu of its conversation."),

  link("crumbs-import", PULL_REQUEST_CRUMBS, 'import type { MouseEvent as ReactMouseEvent } from "react";\n',
    'import { use, type MouseEvent as ReactMouseEvent } from "react";\nimport { LinkMenu, type ShowLinkMenu } from "~/kiroshi/host/link-menu";\n', "Load the menu for links.", "replace"),
  link("crumbs-argument-text", PULL_REQUEST_CRUMBS, "const openNumberContextMenu = (event: ReactMouseEvent, detail: CrumbsPullRequest, m: M): void => {\n",
    "const openNumberContextMenu = (event: ReactMouseEvent, detail: CrumbsPullRequest, m: M, linkMenu: ShowLinkMenu): void => {\n", "Take the menu of the conversation.", "replace"),
  link("crumbs-text", PULL_REQUEST_CRUMBS, "    source: contextMenuSourceOf(event),\n",
    "    text: event.currentTarget.textContent ?? \"\",\n    linkMenu,\n", "Pass the text of the link and the menu of its conversation."),
  link("crumbs-read", PULL_REQUEST_CRUMBS, "  const m = useMessages();\n", "  const linkMenu = use(LinkMenu);\n", "Read the menu from the conversation."),
  link("crumbs-call-text", PULL_REQUEST_CRUMBS, "onContextMenu={(event) => openNumberContextMenu(event, detail, m)}",
    "onContextMenu={(event) => openNumberContextMenu(event, detail, m, linkMenu)}", "Pass the menu of the conversation.", "replace"),
];
