const SIDEBAR = "apps/web/src/components/Sidebar.tsx";
const SEARCH_RESULTS = "apps/web/src/components/sidebar/SidebarSearchResults.tsx";
const ROW = "apps/web/src/components/sidebar/SidebarThreadRow.tsx";
const ROUTER = "apps/web/src/router.ts";
const CHROME = "apps/web/src/components/sidebar/SidebarChrome.tsx";
const MAIN_APP = "apps/web/src/components/sidebar/mainAppLocation.ts";
const SCOPE_MENU = "apps/web/src/components/sidebar/SidebarProjectScopeMenu.tsx";
const SIDEBAR_CONTRACT_VERSION = "1.3";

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
  hook("sidebar-page", "icons-import", CHROME, "Import the icons that open extension pages.",
    'import { SharedTooltipTrigger } from "../ui/shared-tooltip";\n', "after",
    'import { KiroshiPageIcons } from "../../kiroshi/sidebar/PageIcons";\n'),
  hook("sidebar-page", "icons", CHROME, "Show the icons after the stock ones, in the row they share, and leave a page the way the stock Back button does.",
    "        </>\n      )}\n      <SidebarThreadUndoNotice />\n", "before",
    "          <KiroshiPageIcons closeMobile={closeMobileSidebar} leave={handleBackClick} />\n"),
  hook("sidebar-page", "return", MAIN_APP, "Keep the last thread as the place to return to while an extension page is open.",
    "    if (!isSidebarUtilityPage(pathname)) mainAppHref = href;\n", "replace",
    '    if (!isSidebarUtilityPage(pathname) && !pathname.startsWith("/kiroshi/")) mainAppHref = href;\n'),
  hook("sidebar-widget", "import", SIDEBAR, "Import the Kiroshi sidebar region.",
    'plural, part } from "gt-react";\n', "after",
    'import { KiroshiSidebarRegion } from "../kiroshi/sidebar/views";\n'),
  hook("sidebar-widget", "region", SIDEBAR, "Place Kiroshi widgets after the stock navigation and pass the active route's scoped identifiers.",
    "    </SidebarFolderDrop>\n  );\n}\n", "before", `      <KiroshiSidebarRegion
        activeThread={routeThreadRef}
        draftProject={routeDraftThread}
        closeMobile={() => { if (isMobile) setOpenMobile(false); }}
      />
`),
  hook("thread-field", "import", SIDEBAR, "Import the fields, their menu and the stock header they group under.",
    'import { KiroshiSidebarRegion } from "../kiroshi/sidebar/views";\n', "after",
    `import { FieldFilterChips, fieldMenu, filterLabel } from "../kiroshi/sidebar/FieldMenu";
import { groupedOrder, useObservedThreads, useSidebarFields, type SidebarFields } from "../kiroshi/sidebar/fields";
import { CollapsibleSectionHeader } from "./ui/collapsible-section-header";
`),
  // The list. A field filter applies where the stock project filter does, so the shelves, their counts,
  // the search and the empty state all follow it.
  hook("thread-field", "fields", SIDEBAR, "Read the fields and what the user chose before the stock list is put together.",
    "  const {\n    environments,\n    projects,\n    serverConfigs,\n    projectGroups,\n", "before",
    "  const kiroshiFields = useSidebarFields();\n"),
  hook("thread-field", "threads-input", SIDEBAR, "Give the stock list the fields.",
    "  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;\n}) {\n", "replace",
    "  readonly keepEmptyFolders: (group: SidebarProjectSnapshot) => boolean;\n  readonly kiroshiFields: SidebarFields;\n}) {\n"),
  hook("thread-field", "threads-argument", SIDEBAR, "Give the stock list the fields, and leave project folders out while a field groups the threads.",
    "    folderGroups: boringSidebarEnabled\n", "replace",
    "    kiroshiFields,\n    folderGroups: boringSidebarEnabled && kiroshiFields.groupBy === null\n"),
  hook("thread-field", "working-shelf", SIDEBAR, "Leave the Working shelf out while a field groups the threads, as the stock list does for project folders.",
    "    useClientSettings((s) => s.sidebarWorkingShelfEnabled) && folderGroups === null;\n", "replace",
    "    useClientSettings((s) => s.sidebarWorkingShelfEnabled) && folderGroups === null && input.kiroshiFields.groupBy === null;\n"),
  hook("thread-field", "filter-start", SIDEBAR, "Name the stock partition, which the field filter narrows next.",
    "  const partition = partitionSidebarThreads({\n", "replace",
    "  const stockPartition = partitionSidebarThreads({\n"),
  hook("thread-field", "filter", SIDEBAR, "Apply the field filter to the threads the stock project filter leaves.",
    "    clockKey: `${snoozeWakeClock}:${inboxReturnsVersion}`,\n  });\n", "after",
    "  const partition = input.kiroshiFields.filter(stockPartition);\n"),
  hook("thread-field", "outline-order", SIDEBAR, "Keep the stock order at hand while a field orders the list.",
    "  const { outlines, groupOutlines, groupOutlinesByGroup, toggleGroup, orderedThreadKeys } =\n", "replace",
    "  const { outlines, groupOutlines, groupOutlinesByGroup, toggleGroup, orderedThreadKeys: stockOrderedThreadKeys } =\n"),
  hook("thread-field", "outline-sections", SIDEBAR, "Leave the user's thread groups out of the sections a field groups.",
    '        ["pinned", pinnedThreads],\n        ["active", projectFolders === null ? activeThreads : []],\n', "replace",
    '        ["pinned", kiroshiFields.groupBy === null ? pinnedThreads : []],\n        ["active", projectFolders === null && kiroshiFields.groupBy === null ? activeThreads : []],\n'),
  hook("thread-field", "search-order", SIDEBAR, "Name the stock search results, which a field can group.",
    "  const { results: threadSearchResults, contentMatches: threadContentResults } = searchThreadList(\n", "replace",
    "  const { results: stockSearchResults, contentMatches: threadContentResults } = searchThreadList(\n"),
  hook("thread-field", "groups", SIDEBAR, "Group the listed threads by the chosen field, and tell the fields which threads they are for.",
    "  // Only rows listed for their messages show one, and open find on it.\n", "before", `  useObservedThreads(kiroshiFields, () => ({
    listed: isSearchingThreads
      ? stockSearchResults
      : stockOrderedThreadKeys.flatMap((key) => threadByKey.get(key) ?? []),
    inScope: visibleThreads,
  }));
  const kiroshiGroups = kiroshiFields.group(
    isSearchingThreads ? stockSearchResults : [...pinnedThreads, ...activeThreads],
  );
  const threadSearchResults =
    isSearchingThreads && kiroshiGroups !== null
      ? kiroshiGroups.flatMap(({ rows }) => rows)
      : stockSearchResults;
  const kiroshiSearchGroups = new Map(
    isSearchingThreads && kiroshiGroups !== null
      ? kiroshiGroups.map((group) => [threadShellKey(group.rows[0]!), group] as const)
      : [],
  );
  const orderedThreadKeys =
    isSearchingThreads || kiroshiGroups === null
      ? stockOrderedThreadKeys
      : groupedOrder(kiroshiGroups, stockOrderedThreadKeys, threadShellKey);
`),
  hook("thread-field", "drag-view", SIDEBAR, "Keep threads from being reordered while a field groups or filters them.",
    "  const isContextDrag =\n    projectFolders !== null ||", "replace",
    "  const isContextDrag =\n    kiroshiFields.groupBy !== null ||\n    kiroshiFields.filters.length > 0 ||\n    projectFolders !== null ||"),
  hook("thread-field", "grouped-list", SIDEBAR, "Draw the field's groups above the stock shelves.",
    "                    for (const item of sidebarListItems) {\n", "before", `                    for (const group of kiroshiGroups ?? []) {
                      items.push(
                        <li key={"kiroshi-field-" + group.key} className="mx-0.5 list-none" data-kiroshi-field-group={group.key}>
                          <CollapsibleSectionHeader accessory={<span className="font-normal tabular-nums">{group.rows.length}</span>}>
                            {group.label}
                          </CollapsibleSectionHeader>
                        </li>,
                      );
                      for (const thread of group.rows) {
                        items.push(renderThreadRow(thread, sectionByThreadKey.get(threadShellKey(thread))!));
                      }
                    }
`),
  hook("thread-field", "grouped-rows", SIDEBAR, "Draw a thread that is in a field's group only there.",
    '                        if (projectFolders !== null && item.section === "active") continue;\n', "after",
    '                        if (kiroshiGroups !== null && (item.section === "pinned" || item.section === "active")) continue;\n'),
  hook("thread-field", "empty-filter", SIDEBAR, "Say that nothing matches when a field filter empties the list.",
    "          {showEmptyState ? (\n", "replace", `          {showEmptyState && kiroshiFields.filters.length > 0 ? (
            <p role="status" className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">No threads found</p>
          ) : showEmptyState ? (
`),
  // The filter menu.
  hook("thread-field", "filter-change", SIDEBAR, "Start the list at its top and clear the selection when a field filter changes, as the stock filters do.",
    "  const toggleProjectScopeKey = useStableCallback((key: string) =>\n", "before", `  const changeFieldFilter = useStableCallback(() => {
    clearSelection();
    clearSearchHighlight();
    scrollSidebarToTop(sidebarContentRef.current);
  });
`),
  hook("thread-field", "menu", SIDEBAR, "Give the stock filter menu the fields' sections.",
    "                  onOpenAddProject={openAddProjectCommandPalette}\n                />\n", "replace",
    "                  onOpenAddProject={openAddProjectCommandPalette}\n                  kiroshiFields={fieldMenu(kiroshiFields, changeFieldFilter)}\n                  kiroshiFilterLabel={filterLabel(kiroshiFields)}\n                />\n"),
  hook("thread-field", "filter-chips", SIDEBAR, "Show the field filters beside the stock chip for chosen projects, with the way to clear them.",
    "          </SidebarGroup>\n        }\n      >\n", "before",
    "            <FieldFilterChips fields={kiroshiFields} onFilterChange={changeFieldFilter} triggerRef={projectScopeTriggerRef} />\n"),
  hook("thread-field", "menu-import", SCOPE_MENU, "Import the type of what the fields add to the menu.",
    'import { SidebarHeaderIconButton } from "./SidebarThreadHeader";\n', "after",
    'import type { fieldMenu } from "../../kiroshi/sidebar/FieldMenu";\n'),
  hook("thread-field", "menu-props", SCOPE_MENU, "Accept what the fields add to the menu.",
    "  readonly onOpenAddProject: () => void;\n}\n", "replace",
    "  readonly onOpenAddProject: () => void;\n  readonly kiroshiFields: ReturnType<typeof fieldMenu>;\n  readonly kiroshiFilterLabel: string;\n}\n"),
  hook("thread-field", "menu-arguments", SCOPE_MENU, "Accept what the fields add to the menu.",
    "  onOpenAddProject,\n}: SidebarProjectScopeMenuProps) {\n", "replace",
    "  onOpenAddProject,\n  kiroshiFields,\n  kiroshiFilterLabel,\n}: SidebarProjectScopeMenuProps) {\n"),
  hook("thread-field", "menu-label", SCOPE_MENU, "Name the stock part of the filter button's label.",
    "  const projectLabel =\n", "replace", "  const stockProjectLabel =\n"),
  hook("thread-field", "menu-filter-label", SCOPE_MENU, "Name the field filters in the filter button's label.",
    "  const [menuState, dispatchMenu] = useReducer(", "before",
    '  const projectLabel = kiroshiFilterLabel === "" ? stockProjectLabel : `${stockProjectLabel} · ${kiroshiFilterLabel}`;\n'),
  hook("thread-field", "menu-dot", SCOPE_MENU, "Mark the filter button for a field filter with the stock dot.",
    "        {filtered ? (\n          <span\n            aria-hidden\n", "replace",
    "        {filtered || kiroshiFields?.filtering ? (\n          <span\n            aria-hidden\n"),
  hook("thread-field", "menu-height", SCOPE_MENU, "Let the menu use the height it has when fields add sections, as it does for environments.",
    'maxHeight={showEnvironmentFilter ? "available" : "default"}', "replace",
    'maxHeight={showEnvironmentFilter || kiroshiFields ? "available" : "default"}'),
  hook("thread-field", "menu-sections", SCOPE_MENU, "Place the fields' sections below the stock section for environments.",
    "            onChange={onChangeEnvironmentFilter}\n          />\n        ) : null}\n", "after",
    "        {kiroshiFields?.sections}\n"),
  // The rows.
  hook("thread-field", "search-props", SIDEBAR, "Pass the field on each row and the group headings to the stock search results.",
    "                  results={threadSearchResults}\n", "after",
    "                  kiroshiFieldOf={kiroshiFields.value}\n                  kiroshiGroupStarts={kiroshiSearchGroups}\n"),
  hook("thread-field", "search-results-import", SEARCH_RESULTS, "Import what the grouped search results need.",
    'import type { ComponentProps, RefObject } from "react";\n', "replace",
    'import { Fragment, type ComponentProps, type RefObject } from "react";\nimport type { SidebarFieldValue } from "../../kiroshi/sidebar/fields";\nimport { CollapsibleSectionHeader } from "../ui/collapsible-section-header";\n'),
  hook("thread-field", "search-results-props", SEARCH_RESULTS, "Accept the field on each row and the group headings.",
    '  onFileDropThreads: RowProps["onFileDropThreads"];\n', "after",
    "  kiroshiFieldOf: (thread: EnvironmentThreadShell) => SidebarFieldValue | undefined;\n  kiroshiGroupStarts: ReadonlyMap<string, { readonly key: string; readonly label: string; readonly rows: readonly unknown[] }>;\n"),
  hook("thread-field", "search-row", SEARCH_RESULTS, "Pass the field to a search result.",
    "        return (\n          <SidebarSearchResultRow\n            key={threadKey}\n            isSettled={props.settledThreadKeys.has(threadKey)}\n", "replace", `        const group = props.kiroshiGroupStarts.get(threadKey);
        const result = (
          <SidebarSearchResultRow
            key={threadKey}
            kiroshiField={props.kiroshiFieldOf(thread)}
            isSettled={props.settledThreadKeys.has(threadKey)}
`),
  hook("thread-field", "search-row-close", SEARCH_RESULTS, "Put a group's heading before its first result.",
    "            onFileDropThreads={props.onFileDropThreads}\n          />\n        );\n      })}\n    </ul>\n", "replace",
    `            onFileDropThreads={props.onFileDropThreads}
          />
        );
        return group ? (
          <Fragment key={threadKey}>
            <li role="presentation" data-kiroshi-field-group={group.key}>
              <CollapsibleSectionHeader accessory={<span className="font-normal tabular-nums">{group.rows.length}</span>}>
                {group.label}
              </CollapsibleSectionHeader>
            </li>
            {result}
          </Fragment>
        ) : result;
      })}
    </ul>
`),
  hook("thread-field", "render-field", SIDEBAR, "Pass the field to a thread's row.",
    "                          thread={thread}\n                          variant={rowVariant}\n", "after",
    "                          kiroshiField={kiroshiFields.value(thread)}\n"),
  hook("thread-field", "row-import", ROW, "Use one renderer for the field across the stock rows.",
    'import { ThreadSearchMatchExcerpt } from "../ThreadSearchMatch";\n', "after",
    'import { SidebarFieldText, type SidebarFieldValue } from "../../kiroshi/sidebar/fields";\n'),
  hook("thread-field", "row-prop", ROW, "Accept the field on a thread's row.",
    "type SidebarThreadRowProps = {\n", "after",
    "  kiroshiField?: SidebarFieldValue | undefined;\n"),
  hook("thread-field", "search-prop", ROW, "Accept the field on a search result.",
    "export const SidebarSearchResultRow = memo(function SidebarSearchResultRow(props: {\n", "after",
    "  kiroshiField?: SidebarFieldValue | undefined;\n"),
  hook("thread-field", "compact-row", ROW, "Show the field beside a one-line row's title.",
    "            {draftIndicator}\n            {title}\n", "after",
    "            <SidebarFieldText field={props.kiroshiField} />\n"),
  hook("thread-field", "card-row", ROW, "Show the field at the end of a card's first line, before its status, where it and the project's name shorten together.",
    '              {renderLine("top", topTokens.slice(leadingTopTokens))}\n', "after",
    '              <SidebarFieldText field={props.kiroshiField} className="ms-auto min-w-12 shrink" />\n'),
  hook("thread-field", "search-value", ROW, "Show the field beside a search result's title.",
    '            <span id={`${props.resultId}-pr`} className="contents">\n', "before",
    "            <SidebarFieldText field={props.kiroshiField} />\n"),
];
