const SIDEBAR = "apps/web/src/components/Sidebar.tsx";
const SEARCH_RESULTS = "apps/web/src/components/sidebar/SidebarSearchResults.tsx";
const ROW = "apps/web/src/components/sidebar/SidebarThreadRow.tsx";
const ROUTER = "apps/web/src/router.ts";
const SIDEBAR_CONTRACT_VERSION = "1.0";

function hook(point, id, file, reason, anchor, mode, text) {
  return { id: `${point}/${id}`, purpose: "extension-point", point, contractVersion: SIDEBAR_CONTRACT_VERSION, kind: "edit", file, reason, anchor, mode, text };
}

export const sidebarChanges = [
  {
    id: "runtime/sidebar",
    purpose: "runtime",
    reason: "Kiroshi's adapters for sidebar widgets, pages and thread fields.",
    kind: "copy-tree",
    from: "derivation/web/sidebar",
    to: "apps/web/src/kiroshi/sidebar",
  },
  hook("sidebar-page", "import", ROUTER, "Use the stock router and hash or browser history for extension pages.",
    'import { routeTree } from "./routeTree.gen";\n', "after", `
import { createRoute, type AnyRoute } from "@tanstack/react-router";
import { Route as chatLayout } from "./routes/_chat";
import { KiroshiSidebarPage } from "./kiroshi/sidebar/views";

const kiroshiSidebarPage = createRoute({
  getParentRoute: () => chatLayout,
  path: "/kiroshi/$",
  component: KiroshiSidebarPage,
});
`),
  hook("sidebar-page", "route", ROUTER, "Attach the page beneath the authenticated stock layout without editing its generated route tree.",
    "export function getRouter(history: RouterHistory) {\n", "after", `
  // The generated tree has initialized these file-route children at module load.
  const stockChatChildren = chatLayout.children as AnyRoute[];
  if (!stockChatChildren.includes(kiroshiSidebarPage)) {
    chatLayout.addChildren([...stockChatChildren, kiroshiSidebarPage]);
  }
`),
  hook("sidebar-widget", "import", SIDEBAR, "Import the Kiroshi sidebar region.",
    'plural, part } from "gt-react";\n', "after",
    'import { KiroshiSidebarRegion } from "../kiroshi/sidebar/views";\n'),
  hook("sidebar-widget", "region", SIDEBAR, "Place Kiroshi widgets and page entries after the stock navigation and pass the active route's scoped identifiers.",
    "    </SidebarFolderDrop>\n  );\n}\n", "before", `      <KiroshiSidebarRegion
        activeThread={routeThreadRef}
        draftProject={routeDraftThread}
        closeMobile={() => { if (isMobile) setOpenMobile(false); }}
      />
`),
  hook("thread-field", "import", SIDEBAR, "Import the field projection and controls.",
    'import { KiroshiSidebarRegion } from "../kiroshi/sidebar/views";\n', "after",
    'import { useSidebarFields } from "../kiroshi/sidebar/fields";\n'),
  hook("thread-field", "stock-order", SIDEBAR, "Retain the exact stock thread ordering for the empty and unmodified field views.",
    "const { outlines, groupOutlines, groupOutlinesByGroup, toggleGroup, orderedThreadKeys } =", "replace",
    "const { outlines, groupOutlines, groupOutlinesByGroup, toggleGroup, orderedThreadKeys: stockOrderedThreadKeys } ="),
  hook("thread-field", "list", SIDEBAR, "Observe rows visible under stock project, group, shelf and search rules, then project their display order.",
    [
      "  const { results: threadSearchResults, contentMatches: threadContentResults } = searchThreadList(",
      "    searchCandidates,",
      "    threadSearchQuery,",
      "    new Map(messageOrder.keys.map((key) => [key, { leads: key === leadKey }])),",
      "    undefined,",
      "    {",
      "      projectTitleOf: searchProjectTitleOf,",
      "      ...(searchEnvironmentLabelOf === undefined",
      "        ? {}",
      "        : { environmentLabelOf: searchEnvironmentLabelOf }),",
      "      // Keep the unvirtualized sidebar search list bounded when a query matches a large project name.",
      "      titleLimit: 50,",
      "    },",
      "  );\n",
    ].join("\n"), "replace", `  const { results: stockSearchResults, contentMatches: threadContentResults } = searchThreadList(
    searchCandidates,
    threadSearchQuery,
    new Map(messageOrder.keys.map((key) => [key, { leads: key === leadKey }])),
    undefined,
    {
      projectTitleOf: searchProjectTitleOf,
      ...(searchEnvironmentLabelOf === undefined
        ? {}
        : { environmentLabelOf: searchEnvironmentLabelOf }),
      // Keep the unvirtualized sidebar search list bounded when a query matches a large project name.
      titleLimit: 50,
    },
  );
  const kiroshiFields = useSidebarFields(() => isSearchingThreads
    ? stockSearchResults
    : stockOrderedThreadKeys.flatMap((key) => {
        const row = threadByKey.get(key);
        return row ? [row] : [];
      }));
  const fieldProjection = kiroshiFields.groups != null || kiroshiFields.filtering;
  const threadSearchResults = isSearchingThreads && fieldProjection ? kiroshiFields.shown : stockSearchResults;
  const threadSearchGroupStarts = new Map(
    (isSearchingThreads ? kiroshiFields.groups ?? [] : []).flatMap((group) =>
      group.rows[0] ? [[threadShellKey(group.rows[0]), group] as const] : [],
    ),
  );
  const orderedThreadKeys = !isSearchingThreads && fieldProjection
    ? kiroshiFields.shown.map(threadShellKey)
    : stockOrderedThreadKeys;
`),
  hook("thread-field", "controls", SIDEBAR, "Show display, grouping and filtering controls next to the stock thread search.",
    "              onClearSearch={clearThreadSearch}\n            />\n", "after",
    "            {kiroshiFields.controls}\n"),
  hook("thread-field", "search-props", SIDEBAR, "Pass field values and group headings to the sidebar search result list.",
    "                  results={threadSearchResults}\n", "after",
    "                  kiroshiFieldValues={kiroshiFields.values}\n                  kiroshiGroupStarts={threadSearchGroupStarts}\n"),
  hook("thread-field", "search-results-import", SEARCH_RESULTS, "Import Fragment and field value types for grouped search results.",
    'import type { ComponentProps, RefObject } from "react";\n', "replace",
    'import { Fragment, type ComponentProps, type RefObject } from "react";\nimport type { SidebarFieldValue } from "../../kiroshi/sidebar/fields";\n'),
  hook("thread-field", "search-results-props", SEARCH_RESULTS, "Accept optional field values and group headings on the search results list.",
    '  onFileDropThreads: RowProps["onFileDropThreads"];\n', "after",
    "  kiroshiFieldValues?: (thread: EnvironmentThreadShell) => readonly SidebarFieldValue[] | undefined;\n  kiroshiGroupStarts?: ReadonlyMap<string, { readonly key: string; readonly label: string }>;\n"),
  hook("thread-field", "search-row", SEARCH_RESULTS, "Show field values and group headings in the ranked stock search result list.",
    "        return (\n          <SidebarSearchResultRow\n            key={threadKey}\n            isSettled={props.settledThreadKeys.has(threadKey)}\n", "replace", `        const group = props.kiroshiGroupStarts?.get(threadKey);
        const result = (
          <SidebarSearchResultRow
            key={threadKey}
            kiroshiFields={props.kiroshiFieldValues?.(thread)}
            isSettled={props.settledThreadKeys.has(threadKey)}
`),
  hook("thread-field", "search-row-close", SEARCH_RESULTS, "Append a heading only to the start of a field group and retain the stock row otherwise.",
    "            onFileDropThreads={props.onFileDropThreads}\n          />\n        );\n      })}\n    </ul>\n", "replace",
    `            onFileDropThreads={props.onFileDropThreads}
          />
        );
        return group ? (
          <Fragment key={threadKey}>
            <li role="presentation" className="px-2 py-1 text-sm font-medium" data-kiroshi-field-group={group.key}>{group.label}</li>
            {result}
          </Fragment>
        ) : result;
      })}
    </ul>
`),
  hook("thread-field", "drag-view", SIDEBAR, "Treat a field-projected list as a stock context-only drag surface instead of reordering its filtered rows.",
    "  const isContextDrag =\n    projectFolders !== null ||", "replace",
    "  const isContextDrag =\n    fieldProjection ||\n    projectFolders !== null ||"),
  hook("thread-field", "empty-filter", SIDEBAR, "Explain when an active field filter excludes every visible row.",
    "          {showThreadList ? (\n            <DndContext\n", "before", `          {showThreadList && kiroshiFields.filtering && kiroshiFields.shown.length === 0 ? (
            <p role="status" className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">No threads match the field filter.</p>
          ) : null}
`),
  hook("thread-field", "render-fields", SIDEBAR, "Render field values inside the stock thread row and preserve its own click and keyboard actions.",
    "                          thread={thread}\n                          variant={rowVariant}\n", "after",
    "                          kiroshiFields={kiroshiFields.values(thread)}\n"),
  hook("thread-field", "grouped-row", SIDEBAR, "Avoid stock outline decorations on rows drawn under a field heading.",
    "                      const outline = outlines.get(threadKey);\n                      const rowVariant", "replace",
    "                      const outline = kiroshiFields.groups != null ? undefined : outlines.get(threadKey);\n                      const rowVariant"),
  hook("thread-field", "grouped-parent", SIDEBAR, "Use the visible group projection for keyboard traversal without inheriting a displaced stock parent.",
    "                          navigationParent={\n                            outline?.id ??", "replace",
    "                          navigationParent={\n                            kiroshiFields.groups != null ? undefined : outline?.id ??"),
  hook("thread-field", "grouped-list", SIDEBAR, "Render field groups after draft rows, keeping all stock section, folder, and outline controls available.",
    "                    for (const item of sidebarListItems) {\n", "before", `                    for (const group of kiroshiFields.groups ?? []) {
                      items.push(
                        <li key={"kiroshi-field-" + group.key} className="px-2 py-1 text-sm font-medium" data-kiroshi-field-group={group.key}>{group.label}</li>,
                      );
                      for (const thread of group.rows) {
                        items.push(renderThreadRow(thread, sectionByThreadKey.get(threadShellKey(thread))!));
                      }
                    }
                    const stockControlsStart = items.length;
`),
  hook("thread-field", "grouped-controls", SIDEBAR, "Place stock visibility controls in a labeled region after field groups so they remain available without an empty stock outline.",
    "                    return items;\n                  })()}\n", "replace", `                    if (kiroshiFields.groups != null && items.length > stockControlsStart) {
                      const stockControls = items.splice(stockControlsStart);
                      items.push(
                        <li key="kiroshi-stock-list-controls" className="list-none border-t border-sidebar-border pt-2">
                          <section aria-label="Stock list controls">
                            <p className="px-2 py-1 text-xs font-medium text-sidebar-muted-foreground">Stock list controls</p>
                            <ul role="presentation" className="flex flex-col gap-px">{stockControls}</ul>
                          </section>
                        </li>,
                      );
                    }
                    return items;
                  })()}
`),
  hook("thread-field", "filter-row", SIDEBAR, "Apply the field filter to stock rows without changing the stock partition or persisted settings.",
    "                        if (!item.hidden)\n                          items.push(renderThreadRow(threadByKey.get(item.key)!, item.section));", "replace", `                        const thread = threadByKey.get(item.key)!;
                        if (!item.hidden && kiroshiFields.groups == null && kiroshiFields.keeps(thread))
                          items.push(renderThreadRow(thread, item.section));`),
  hook("thread-field", "filter-folder", SIDEBAR, "Apply the same field projection to the visible stock project folder rows.",
    '                          for (const thread of folder.threads) {\n                            items.push(renderThreadRow(thread, "active", folderRow));\n                          }', "replace", `                          if (kiroshiFields.groups == null) {
                            for (const thread of folder.threads) {
                              if (kiroshiFields.keeps(thread)) items.push(renderThreadRow(thread, "active", folderRow));
                            }
                          }`),
  hook("thread-field", "row-import", ROW, "Use a single field value renderer across thread list and search rows.",
    'import { ThreadSearchMatchExcerpt } from "../ThreadSearchMatch";\n', "after",
    'import { SidebarFieldValues, type SidebarFieldValue } from "../../kiroshi/sidebar/fields";\n'),
  hook("thread-field", "row-prop", ROW, "Pass field values to the stock sidebar thread row.",
    "type SidebarThreadRowProps = {\n", "after",
    "  kiroshiFields?: readonly SidebarFieldValue[] | undefined;\n"),
  hook("thread-field", "search-prop", ROW, "Pass field values to the stock sidebar search row.",
    "export const SidebarSearchResultRow = memo(function SidebarSearchResultRow(props: {\n", "after",
    "  kiroshiFields?: readonly SidebarFieldValue[] | undefined;\n"),
  hook("thread-field", "compact-row", ROW, "Display the field values next to the compact row's title.",
    "            {draftIndicator}\n            {title}\n", "after",
    "            <SidebarFieldValues values={props.kiroshiFields} />\n"),
  hook("thread-field", "card-row", ROW, "Display the field values in the card layout without displacing its action controls.",
    '              {renderLine("top", topTokens.slice(leadingTopTokens))}\n', "after",
    "              <SidebarFieldValues values={props.kiroshiFields} />\n"),
  hook("thread-field", "search-value", ROW, "Display the field values beside the title in search.",
    '            <span id={`${props.resultId}-pr`} className="contents">\n', "before",
    "            <SidebarFieldValues values={props.kiroshiFields} />\n"),
];
