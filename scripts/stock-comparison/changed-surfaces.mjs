// Where each change in derivation/change-set.mjs reaches what a user sees, and what compares that
// surface with stock. `steps` are the stock comparison's own steps in scenario.mjs; `elsewhere`
// names other checks, by the keys of EVIDENCE. A change with neither is reviewed from source only,
// which the evidence index lists. stock-comparison.test.mjs fails when a change in the change set has
// no entry here, an entry matches no change, or a step or evidence key does not exist.

export const EVIDENCE = {
  "upstream-tests": "the release's own type check, boot, unit and browser tests on the changed source (kiroshi-build.mjs --checks typecheck,boot,unit,browser)",
  "build-checks": "kiroshi-build.mjs output checks: no protected brand file, NOTICE.txt and its statement, title and manifest, the branding review",
  "version-check": "the built document's Desktop release gate in Chromium (scripts/version-check/built-check.mjs) and the live mismatch run (scripts/desktop-check/live-check.mjs --desktop-input)",
  "outage-check": "the on-demand asset check in a browser (scripts/outage-check/outage-check.mjs), including the failed start page",
  "live-check": "the live Desktop check of a Kiroshi build (scripts/desktop-check/live-check.mjs): title, empty registry, retention, sidebar name and notice",
  "sidebar-check": "the sidebar extension check against the stock reference (scripts/desktop-check/sidebar-check.mjs)",
  "thread-panels-empty": "the thread panel check with no plugins (scripts/desktop-check/live-check.mjs --thread-panels empty)",
  "signed-check": "the signed Desktop check (scripts/signed-check/signed-check.mjs): outage, first use, handovers, measurements",
};

export const CHANGED_SURFACES = [
  {
    changes: /^runtime\/(frontend-extensions|host|main-import|main-start)$/u,
    surface: "Startup and the extension runtime with an empty registry, in every Kiroshi document",
    steps: ["switch-frontend", "resume-thread", "reload-and-return"],
    elsewhere: ["upstream-tests", "live-check"],
  },
  {
    changes: /^retention\//u,
    surface: "Retention of on-demand scripts and stylesheets after first render",
    steps: ["switch-frontend"],
    elsewhere: ["outage-check", "signed-check"],
  },
  {
    changes: /^desktop\/(release-version|version-gate)$/u,
    surface: "The Desktop release check on each document load",
    steps: ["switch-frontend", "reload-and-return"],
    elsewhere: ["version-check"],
  },
  {
    changes: /^desktop\/bundled-dev-/u,
    surface: "None: an upstream test file, bundledDev.test.ts, which bundles the changed document",
    steps: [],
    elsewhere: ["upstream-tests"],
  },
  {
    changes: /^thread-details-widget\//u,
    surface: "The thread details panel with no widgets",
    steps: ["resume-thread"],
    elsewhere: ["thread-panels-empty"],
  },
  {
    changes: /^right-panel-tab\//u,
    surface: "The right panel: its tabs, launcher, order, closing and reopening and what it keeps across reloads",
    steps: ["review-file", "diff-feedback", "browser-preview", "shortcuts", "reload-and-return"],
    elsewhere: ["thread-panels-empty"],
  },
  {
    changes: /^(runtime\/sidebar|sidebar-widget\/|sidebar-page\/)/u,
    surface: "The sidebar and the router with no widgets or pages: navigation, back and forward, an unknown route",
    steps: ["bundled-setup", "switch-frontend", "answer-approval", "shortcuts", "identity-surfaces"],
    elsewhere: ["sidebar-check"],
  },
  {
    changes: /^thread-field\//u,
    surface: "The sidebar's thread rows, shelves, search and grouping controls with no fields",
    steps: ["switch-frontend", "switch-while-streaming", "answer-approval", "sidebar-search", "reload-and-return", "native-restore"],
    elsewhere: ["sidebar-check"],
  },
  {
    changes: /^identity\/(title|title-stamp|desktop-title|display-name|window-title)$/u,
    surface: "The window title and the app's name in the stock pages",
    steps: ["identity-surfaces", "settings-and-pages"],
    elsewhere: ["live-check", "build-checks"],
  },
  {
    changes: /^(identity\/(splash|sidebar-brand|sidebar-mark|sidebar-name|wordmark|app-icon)|notice\/(splash|sidebar-import|sidebar-label))$/u,
    surface: "The splash screen, the sidebar's name, mark and unofficial label, and the stock wordmark and app icon",
    steps: ["switch-frontend", "identity-surfaces"],
    elsewhere: ["live-check", "build-checks", "outage-check"],
  },
  {
    changes: /^identity\/(favicon|favicon-16|favicon-32|touch-icon|icon-192|icon-512|manifest)$/u,
    surface: "Icons and the web app manifest, which Desktop's window does not show",
    steps: [],
    elsewhere: ["build-checks"],
  },
  {
    changes: /^(notice\/(settings-import|settings-row|file))$/u,
    surface: "Settings → About → Legal's first row and NOTICE.txt",
    steps: ["identity-surfaces", "settings-and-pages"],
    elsewhere: ["live-check", "build-checks"],
  },
  {
    changes: /^identity\/(default-theme-label|read-aloud|welcome|standalone-label|standalone-name)$/u,
    surface: "The default theme's name, read aloud's preview, the welcome page and standalone pages",
    steps: ["settings-and-pages", "identity-surfaces", "bundled-setup"],
    elsewhere: ["build-checks"],
  },
  {
    changes: /^identity\/rose-theme-label$/u,
    surface: "The inherited theme preset renamed to Rose in Appearance (retaining id t3-chat and stock colors)",
    steps: ["switch-frontend", "settings-and-pages", "identity-surfaces"],
    elsewhere: ["build-checks"],
  },
  {
    changes: /^(identity\/boot-error|identity\/boot-error-log|identity\/boot-error-report|notice\/boot-error)$/u,
    surface: "The startup error page, shown only when the app fails to start",
    steps: [],
    elsewhere: ["outage-check", "version-check"],
  },
  {
    changes: /^identity\/(star-prompt-title|star-prompt-text|hidden-characters-one|hidden-characters-other|web-client-label)$/u,
    surface: "The star prompt, the notice about hidden characters removed from a linked prompt, and the client name a browser session reports: conditional text this scenario does not reach",
    steps: [],
    elsewhere: ["build-checks", "upstream-tests"],
  },
];

/** The entry that covers a change id, or null. */
export const surfaceOf = (id) => CHANGED_SURFACES.find((entry) => entry.changes.test(id)) ?? null;
