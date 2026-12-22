const SETTINGS = "apps/web/src/components/settings/";
const ROUTER = "apps/web/src/router.ts";
const NAV = `${SETTINGS}SettingsSidebarNav.tsx`;

function hook(id, file, reason, anchor, mode, text) {
  return { id: `settings-section/${id}`, purpose: "extension-point", point: "settings-section", contractVersion: "1.1", kind: "edit", file, reason, anchor, mode, text };
}

// Settings → Plugins, without touching the generated route tree or the stock section lists.
export const settingsChanges = [
  hook("route-import", ROUTER, "Define the page beneath the stock Settings layout.",
    'import { KiroshiSidebarPage } from "./kiroshi/sidebar/views";\n', "after", `import { Route as settingsLayout } from "./routes/_chat.settings";
import { KiroshiPluginsSettingsPage } from "./kiroshi/host/settings-page";

const kiroshiPluginsPage = createRoute({
  getParentRoute: () => settingsLayout,
  path: "/plugins",
  component: KiroshiPluginsSettingsPage,
});
`),
  hook("route", ROUTER, "Attach the page without editing the generated route tree.",
    "export function getRouter(history: RouterHistory) {\n", "after", `
  const stockSettingsChildren = settingsLayout.children as AnyRoute[];
  if (!stockSettingsChildren.includes(kiroshiPluginsPage)) {
    settingsLayout.addChildren([...stockSettingsChildren, kiroshiPluginsPage]);
  }
`),
  hook("nav-import", NAV, "Import the Plugins entry.",
    'import { handleSettingsSectionKeyDown } from "./settingsSectionNavigation";\n', "after",
    'import { KiroshiPluginsNavItem } from "../../kiroshi/host/settings-page";\n'),
  hook("nav", NAV, "Place the entry after the stock groups, inside the list the arrow keys move through. It renders nothing without a Kiroshi service.",
    "                      </div>\n                    </div>\n                  ))}\n                </div>\n", "replace",
    "                      </div>\n                    </div>\n                  ))}\n                  <KiroshiPluginsNavItem labelHidden={!compactSearchOpen} onOpen={() => setCompactSearchOpen(false)} />\n                </div>\n"),
  hook("scope", `${SETTINGS}SettingsScopeSentence.tsx`, "Plugin settings belong to the Kiroshi account, so no machine or project scope applies and a disconnected server never blocks the page.",
    '  "/settings/about",\n  "/settings/open-source-licenses",\n]);\n', "before", '  "/settings/plugins",\n'),
  hook("breadcrumb", `${SETTINGS}SettingsBreadcrumb.tsx`, "Name the page in the Settings header.",
    '  "/settings/diagnostics": msg("Diagnostics"),\n', "before", '  "/settings/plugins": msg("Plugins"),\n'),
];
