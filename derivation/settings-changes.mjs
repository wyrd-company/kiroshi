const SETTINGS = "apps/web/src/components/settings/";
const ROUTER = "apps/web/src/router.ts";
const NAV = `${SETTINGS}SettingsSidebarNav.tsx`;
const BREADCRUMB = `${SETTINGS}SettingsBreadcrumb.tsx`;

function hook(id, file, reason, anchor, mode, text) {
  return { id: `settings-section/${id}`, purpose: "extension-point", point: "settings-section", contractVersion: "1.1", kind: "edit", file, reason, anchor, mode, text };
}

// Settings → Plugins and a page beneath it for each plugin, without touching the generated route tree or
// the stock section lists.
export const settingsChanges = [
  hook("route-import", ROUTER, "Define the pages beneath the stock Settings layout.",
    'import { KiroshiSidebarPage } from "./kiroshi/sidebar/views";\n', "after", `import { Route as settingsLayout } from "./routes/_chat.settings";
import { KiroshiPluginsSettingsPage } from "./kiroshi/host/settings-page";

const kiroshiPluginsPages = ["/plugins", "/plugins/$pluginId"].map((path) =>
  createRoute({ getParentRoute: () => settingsLayout, path, component: KiroshiPluginsSettingsPage }),
);
`),
  hook("route", ROUTER, "Attach the pages without editing the generated route tree.",
    "export function getRouter(history: RouterHistory) {\n", "after", `
  const stockSettingsChildren = settingsLayout.children as AnyRoute[];
  if (!stockSettingsChildren.includes(kiroshiPluginsPages[0]!)) {
    settingsLayout.addChildren([...stockSettingsChildren, ...kiroshiPluginsPages]);
  }
`),
  hook("nav-import", NAV, "Import the Plugins entry and search.",
    'import { handleSettingsSectionKeyDown } from "./settingsSectionNavigation";\n', "after",
    'import { KiroshiPluginsNavItem } from "../../kiroshi/host/settings-page";\nimport { usePluginSearch } from "../../kiroshi/host/settings-search";\n'),
  hook("search-icon", NAV, "Use the Plugins sidebar icon in its search results.",
    "  ArchiveIcon,\n", "after", "  BlocksIcon,\n"),
  hook("search-results", NAV, "Add matching Plugins pages to the stock list and its keyboard navigation.",
    "  const results = searchSettings(query, searchableItems, m);\n", "replace",
    "  const results = [...searchSettings(query, searchableItems, m), ...usePluginSearch(query)];\n"),
  hook("search-open", NAV, "Open Plugins results at the page itself, without a row anchor.",
    "  const handleSearchResultClick = (item: SettingsSearchItem) => {\n", "replace",
    `  const handleSearchResultClick = (item: SettingsSearchItem | ReturnType<typeof usePluginSearch>[number]) => {
    if ("sectionLabel" in item) {
      handleSectionClick(item.to);
      return;
    }
`),
  hook("search-result-icon", NAV, "Draw the Plugins icon for results outside the stock section list.",
    "icon={<SettingsSectionIcon to={item.to} />}", "replace",
    'icon={"sectionLabel" in item ? <BlocksIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" /> : <SettingsSectionIcon to={item.to} />}'),
  hook("search-result-title", NAV, "Render plugin titles as text using the stock result row.",
    "{m(item.title)}", "replace", '{"sectionLabel" in item ? item.title : m(item.title)}'),
  hook("search-result-section", NAV, "Name each Plugins result’s section in the stock result row.",
    "{m(SETTINGS_SECTION_LABELS[item.to])}", "replace",
    '{"sectionLabel" in item ? item.sectionLabel : m(SETTINGS_SECTION_LABELS[item.to])}'),
  hook("nav", NAV, "Place the entry after the stock groups, inside the list the arrow keys move through. It renders nothing without a Kiroshi service.",
    "                      </div>\n                    </div>\n                  ))}\n                </div>\n", "replace",
    "                      </div>\n                    </div>\n                  ))}\n                  <KiroshiPluginsNavItem labelHidden={!compactSearchOpen} onOpen={() => setCompactSearchOpen(false)} />\n                </div>\n"),
  hook("scope", `${SETTINGS}SettingsScopeSentence.tsx`, "Plugin settings belong to the Kiroshi account, so no machine or project scope applies and a disconnected server never blocks the pages.",
    "export const SETTINGS_DEVICE_ONLY_PATHS: ReadonlySet<string> = new Set([\n", "replace",
    `export const SETTINGS_DEVICE_ONLY_PATHS: ReadonlySet<string> = new (class extends Set<string> {
  // Each plugin has a page beneath Settings → Plugins.
  override has(path: string) {
    return super.has(path.startsWith("/settings/plugins/") ? "/settings/plugins" : path);
  }
})([
  "/settings/plugins",
`),
  hook("breadcrumb", BREADCRUMB, "Name the list in the Settings header.",
    '  "/settings/diagnostics": msg("Diagnostics"),\n', "before", '  "/settings/plugins": msg("Plugins"),\n'),
  hook("breadcrumb-import", BREADCRUMB, "Import where a plugin's page is.",
    'import { SETTINGS_SECTION_LABELS } from "./settingsSearch";\n', "after",
    'import { KiroshiPluginBreadcrumb } from "../../kiroshi/host/settings-page";\n'),
  hook("breadcrumb-plugin", BREADCRUMB, "Name a plugin's page after the way back to the list, and every other page as before.",
    '      <WorkspaceBreadcrumbItem current className="truncate">\n        {m(sectionLabel ?? SETTINGS_LABEL)}\n      </WorkspaceBreadcrumbItem>\n', "replace",
    '      <KiroshiPluginBreadcrumb pathname={pathname}>\n        <WorkspaceBreadcrumbItem current className="truncate">\n          {m(sectionLabel ?? SETTINGS_LABEL)}\n        </WorkspaceBreadcrumbItem>\n      </KiroshiPluginBreadcrumb>\n'),
];
